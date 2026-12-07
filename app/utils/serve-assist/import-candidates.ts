/**
 * 候補ファイルの取り込み (service role のクライアントで動く) — serve-start-assist REQ-001 / 112 / NFR-301 / EDGE-001 / 002 / 203
 *
 * 入口は video-analysis-job の 1 段目のジョブ完了処理 (サーバー側、VAJ-3 #138) だけ。運営が手で取り込む経路は作らない
 * (作者決定 2026-12-08。VAJ REQ-302 不採用)。ここまでは統合テストから直接呼んで検証する。
 *
 * 流れ: 検査 (版) → 正規化 (範囲外・畳み・6 秒) → 下書き JSON v1 (rally_candidate) → applyImport (ai_predictions に追記、冪等)
 *      → rally_candidate_imports に台帳 (付帯情報・件数・source) を 1 行。
 * 再実行 (別の batch_id) は新しい台帳の行が最新になる。前の候補の判断を捨てて置き換える処理 (REQ-112) は SSA-2 / SSA-4 の責務。
 */
import { createHash } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import { applyImport, type ImportSummary } from '../ai-draft/import-apply.ts'
import { parseCandidateFile, type CandidateFileV1 } from './candidate-file.ts'
import { normalizeCandidates } from './normalize.ts'
import { toDraftJson } from './to-draft-json.ts'

export interface ImportCandidatesInput {
  matchId: string
  /** 解析ジョブ ID (= ai_predictions.batch_id) */
  batchId: string
  /** 候補ファイルの中身 (JSON をパースしたもの) */
  file: unknown
  /** ファイルに model_version が無いときの版 (ジョブの台帳から) */
  aiModelVersion?: string
}

export type ImportCandidatesResult
  = { ok: false, errors: string[] }
    | {
      ok: true
      status: ImportSummary['status']
      importId: string | null
      counts: { normal: number, low: number, skipped: number }
      skipped: Array<{ index: number, reason: string }>
      predictions: number
    }

export function candidateFileHash(file: CandidateFileV1): string {
  return createHash('sha256').update(JSON.stringify(file)).digest('hex')
}

export async function importCandidates(client: SupabaseClient, input: ImportCandidatesInput): Promise<ImportCandidatesResult> {
  const parsed = parseCandidateFile(input.file)
  if (!parsed.ok) return { ok: false, errors: parsed.errors }
  const file = parsed.file
  const aiModelVersion = file.source.model_version ?? input.aiModelVersion
  if (!aiModelVersion) return { ok: false, errors: ['ai_model_version is required (source.model_version or input.aiModelVersion)'] }

  const normalized = normalizeCandidates(file)
  const inputHash = candidateFileHash(file)
  const { json, meta } = toDraftJson(normalized.candidates, { matchId: input.matchId, batchId: input.batchId, aiModelVersion, inputHash })

  const summary = await applyImport(client, json)
  const counts = { ...normalized.counts, skipped: normalized.skipped.length }
  if (summary.status !== 'imported') {
    // 同じ batch_id の再取り込み (duplicate) か、中身違い (hash_mismatch)。台帳は増やさない
    const existing = await client.from('rally_candidate_imports').select('id').eq('batch_id', input.batchId).maybeSingle()
    return { ok: true, status: summary.status, importId: existing.data?.id ?? null, counts, skipped: normalized.skipped, predictions: 0 }
  }

  const ins = await client.from('rally_candidate_imports').insert({
    match_id: input.matchId,
    batch_id: input.batchId,
    file_version: file.version,
    ai_model_version: aiModelVersion,
    input_hash: inputHash,
    source_duration_ms: Math.round(file.source.duration_ms),
    source_fps: file.source.fps ?? null,
    source_video_sha256: file.source.video_sha256 ?? null,
    camera_near_team: file.camera_near_team ?? null,
    counts: { normal: counts.normal, low: counts.low, skipped: normalized.skipped },
    candidates: meta
  }).select('id').single()
  if (ins.error) throw new Error(`insert rally_candidate_imports: ${ins.error.message}`)

  return { ok: true, status: 'imported', importId: ins.data.id as string, counts, skipped: normalized.skipped, predictions: summary.predictions }
}
