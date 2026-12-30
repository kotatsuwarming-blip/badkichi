/**
 * 完了処理 (video-analysis-job REQ-004 / 005 / 105 / 303、NFR-301、EDGE-204、設計 §起動と完了の経路 3、VAJ-3 #138)。
 * 1. 版の検査 → 2. 要求した成果物が揃っているか → 3. 成果物を読んで sha256 を照合 → 4. 取り込み (1 段目: importCandidates、2 段目: applyImport)
 * → 5. done。成果物は本体が読む (利用者に URL を渡さない)。キーは analysis/<job_id>/ の下だけを受け付ける。
 */
import { createHash } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database } from '../../../app/types/supabase'
import type { AnalysisJob, AnalysisOutputManifest, CompleteJobResult, OutputFileRef, RequestedOutput, WorkerFailureKind } from '../../../app/types/video-analysis-job'
import { WORKER_CONTRACT_VERSION } from '../../../app/types/video-analysis-job'
import { transitionJob } from '../../../app/utils/video-analysis-job/jobs'
import { importCandidates } from '../../../app/utils/serve-assist/import-candidates'
import { applyImport } from '../../../app/utils/ai-draft/import-apply'
import { parseDraftJson } from '../../../app/utils/ai-draft/draft-json'
import type { VideoStorage } from '../video-storage'
import { outputPrefix } from './start'

type ServiceClient = SupabaseClient<Database>

export const WORKER_ACTOR = 'worker'
const KNOWN_FILE_VERSIONS: Record<'candidates' | 'draft' | 'features', number[]> = { candidates: [1], draft: [1], features: [1] }

export type ManifestProblem = { kind: 'contract_mismatch' | 'internal', detail: string }

/** 純関数: マニフェストの版・揃い・キーの検査 (手順 1〜2 とキーの範囲) */
export function checkManifest(job: Pick<AnalysisJob, 'id' | 'requested_outputs'>, m: AnalysisOutputManifest): ManifestProblem | null {
  if (m.contract_version !== WORKER_CONTRACT_VERSION) return { kind: 'contract_mismatch', detail: `contract_version ${String(m.contract_version)}` }
  if (m.job_id !== job.id) return { kind: 'internal', detail: 'job_id mismatch' }
  for (const name of ['candidates', 'draft', 'features'] as const) {
    const f = m.files[name]
    if (f && f.version !== undefined && !KNOWN_FILE_VERSIONS[name].includes(f.version)) return { kind: 'contract_mismatch', detail: `${name} version ${f.version}` }
  }
  const need: Record<RequestedOutput, OutputFileRef | null> = { candidates: m.files.candidates, draft: m.files.draft, features: m.files.features }
  for (const r of job.requested_outputs) if (!need[r]) return { kind: 'internal', detail: `missing output: ${r}` }
  const prefix = outputPrefix(job.id)
  for (const f of [m.files.candidates, m.files.draft, m.files.features, m.files.log]) {
    if (f && !f.key.startsWith(prefix)) return { kind: 'internal', detail: `key outside job prefix: ${f.key}` }
  }
  return null
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

export interface CompleteDeps {
  service: ServiceClient
  storage: VideoStorage
  gpuPricePerSec: number
}

async function fail(deps: CompleteDeps, job: AnalysisJob, kind: WorkerFailureKind, detail: string): Promise<never> {
  await transitionJob(deps.service, job.id, 'failed', WORKER_ACTOR, { error_kind: kind, error_detail: detail.slice(0, 500) })
  const err = new Error(detail) as Error & { statusCode: number, statusMessage: string, data: { code: string } }
  err.statusCode = 422
  err.statusMessage = `analysis.${kind}`
  err.data = { code: `analysis.${kind}` }
  throw err
}

async function readVerified(deps: CompleteDeps, job: AnalysisJob, f: OutputFileRef): Promise<string> {
  const text = await deps.storage.getObjectText(f.key)
  if (sha256Hex(text) !== f.sha256) return fail(deps, job, 'internal', `sha256 mismatch: ${f.key}`)
  return text
}

async function addEvent(deps: CompleteDeps, job: AnalysisJob, kind: 'output_received' | 'imported', payload: Record<string, unknown>) {
  await deps.service.from('analysis_job_events').insert({ job_id: job.id, match_id: job.match_id, kind, actor: WORKER_ACTOR, payload: payload as never })
}

/** 完了コールバックの本体。job は running であること (ルートが確かめる) */
export async function completeJob(deps: CompleteDeps, job: AnalysisJob, manifest: AnalysisOutputManifest): Promise<CompleteJobResult> {
  const problem = checkManifest(job, manifest)
  if (problem) return fail(deps, job, problem.kind, problem.detail)
  await addEvent(deps, job, 'output_received', { files: Object.fromEntries(Object.entries(manifest.files).map(([k, v]) => [k, v ? { key: v.key, bytes: v.bytes } : null])), warnings: manifest.warnings })

  let imported: Record<string, unknown> | null = null
  if (job.stage === 'serve' && manifest.files.candidates) {
    const text = await readVerified(deps, job, manifest.files.candidates)
    const file = parseJson(text)
    if (file === undefined) return fail(deps, job, 'internal', 'candidates.json is not JSON')
    const r = await importCandidates(deps.service, { matchId: job.match_id, batchId: job.id, file, aiModelVersion: manifest.worker_version })
    if (!r.ok) return fail(deps, job, 'internal', `importCandidates: ${r.errors.join('; ')}`)
    imported = { status: r.status, counts: r.counts, predictions: r.predictions, import_id: r.importId }
  } else if ((job.stage === 'shots' || job.stage === 'shots_refine') && manifest.files.draft) { // shots_refine (ADL-21b) も同じ draft v1。anchor は既存の shot 行に解決される
    const text = await readVerified(deps, job, manifest.files.draft)
    const raw = parseJson(text)
    if (raw === undefined) return fail(deps, job, 'internal', 'draft.json is not JSON')
    const parsed = parseDraftJson(raw)
    if (!parsed.ok) return fail(deps, job, 'internal', `draft.json: ${parsed.errors.join('; ')}`)
    // ワーカーが書いた match_id / batch_id は信用しない: このジョブの試合・ジョブ id と一致するものだけ取り込む (別の試合へ書けないように)
    if (parsed.json.match_id !== job.match_id || parsed.json.batch_id !== job.id) {
      return fail(deps, job, 'internal', 'draft.json match_id/batch_id does not match the job')
    }
    const s = await applyImport(deps.service, parsed.json)
    imported = { status: s.status, predictions: s.predictions, skipped: s.skipped.length }
  }
  if (imported) await addEvent(deps, job, 'imported', imported)

  const gpu = manifest.gpu_sec ?? null
  const t = await transitionJob(deps.service, job.id, 'done', WORKER_ACTOR, {
    outputs: manifest,
    worker_version: manifest.worker_version,
    duration_sec: Math.round(manifest.duration_sec),
    gpu_sec: gpu === null ? undefined : Math.round(gpu),
    cost_estimate: gpu === null ? undefined : Math.round(gpu * deps.gpuPricePerSec * 100) / 100 // 円 (numeric(10,2))
  })
  if (!t.ok) {
    const err = new Error(String(t.detail)) as Error & { statusCode: number, statusMessage: string, data: { code: string } }
    err.statusCode = 409
    err.statusMessage = 'analysis.invalid_transition'
    err.data = { code: 'analysis.invalid_transition' }
    throw err
  }
  return { status: 'done', imported }
}
