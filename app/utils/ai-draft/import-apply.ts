/**
 * 下書き JSON の取り込みを DB に適用する (service role のクライアントで動く)。
 *
 * 入口は video-analysis-job のジョブ完了処理 (サーバー側、VAJ-3 / VAJ-4) だけ。運営が手で取り込む経路 (CLI・管理 API) は作らない
 * (作者決定 2026-12-08: 推論と取り込みと確認への誘導は利用者から見て全自動。運営が入る隙間を無くす)。
 * ここまでは統合テストから直接呼んで検証する。
 *
 * 流れ: 状態を読む → planImport → ai_predictions を追記 (一意制約で冪等) → matches の下書き状態と eval_holdout を更新 (REQ-009 / REQ-019)。
 * **rallies / shots の現在の値は書かない** (REQ-007 改訂 2026-12-08)。現在の値が変わるのは人の確定 (resolve_ai_drafts /
 * confirm_rally_drafts、ADL-2) だけで、行の無いショットは shot_candidate として置き、ラリーの一括確認が行を作る (REQ-008 改訂)。
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { DraftJsonV1 } from './draft-json.ts'
import { planImport, type ImportContext, type ImportPlan } from './import-plan.ts'

export interface ImportSummary {
  status: 'imported' | 'duplicate' | 'hash_mismatch'
  predictions: number
  skipped: Array<{ index: number, reason: string }>
  evalHoldout: boolean | null
  draftStatus: string | null
}

/** 評価専用の自動付与 (REQ-019 🟡): グループ内で下書きを初めて取り込んだ試合の順で 5 試合に 1 */
export const EVAL_HOLDOUT_EVERY = 5

/** 原本の学習同意 (video-upload REQ-009)。eval の判定に要る列だけ */
export interface VideoConsentRow {
  learning_consent_at: string | null
  learning_consent_revoked_at: string | null
}

/**
 * 評価専用の自動付与の判定 (REQ-019 追補 2026-12-14、純関数)。
 * 「取り込み順で 5 試合に 1」に当たり、かつ**学習同意のある原本がある試合、または原本の無い試合**だけ true。
 * 学習同意の無い (取り消した) 原本が 1 本でもあれば付けない (video-upload REQ-106 のトリガが例外を投げ、取り込み全体が失敗するため)。
 * 当たらなかった分は次に送らない (評価セットの比率は多少下がってよい、作者決定 2026-12-14 inbox #170)
 */
export function decideEvalHoldout(draftedCountBefore: number, videos: VideoConsentRow[], every = EVAL_HOLDOUT_EVERY): boolean {
  if ((draftedCountBefore + 1) % every !== 0) return false
  return videos.every(v => v.learning_consent_at !== null && v.learning_consent_revoked_at === null)
}

const fail = (where: string, err: { message: string } | null) => new Error(`${where}: ${err?.message ?? 'unknown error'}`)

export async function loadImportContext(client: SupabaseClient, json: DraftJsonV1): Promise<ImportContext> {
  const batch = await client
    .from('ai_predictions')
    .select('input_hash')
    .eq('batch_id', json.batch_id)
    .limit(1)
    .maybeSingle()
  if (batch.error) throw fail('read batch', batch.error)

  const rallies = await client
    .from('rallies')
    .select('id, sets!inner(match_id)')
    .eq('sets.match_id', json.match_id)
    .is('deleted_at', null)
  if (rallies.error) throw fail('read rallies', rallies.error)
  const rallyIds = new Set<string>((rallies.data ?? []).map((r: { id: string }) => r.id))

  const shots = new Map<string, Map<number, string>>()
  if (rallyIds.size > 0) {
    const sh = await client
      .from('shots')
      .select('id, rally_id, shot_number')
      .in('rally_id', [...rallyIds])
      .is('deleted_at', null)
    if (sh.error) throw fail('read shots', sh.error)
    for (const s of (sh.data ?? []) as Array<{ id: string, rally_id: string, shot_number: number }>) {
      if (!shots.has(s.rally_id)) shots.set(s.rally_id, new Map())
      shots.get(s.rally_id)!.set(s.shot_number, s.id)
    }
  }

  return { existingBatchHash: batch.data?.input_hash ?? null, rallyIds, shots }
}

export async function applyImport(client: SupabaseClient, json: DraftJsonV1): Promise<ImportSummary> {
  const match = await client.from('matches').select('id, group_id, draft_status').eq('id', json.match_id).is('deleted_at', null).maybeSingle()
  if (match.error) throw fail('read match', match.error)
  if (!match.data) throw new Error(`match ${json.match_id} not found`)

  const ctx = await loadImportContext(client, json)
  const plan: ImportPlan = planImport(json, ctx)
  const empty = { predictions: 0, skipped: [], evalHoldout: null, draftStatus: match.data.draft_status as string }
  if (plan.status === 'duplicate') return { status: 'duplicate', ...empty }
  if (plan.status === 'hash_mismatch') return { status: 'hash_mismatch', ...empty }

  // 1. ai_predictions への追記 (一意制約 batch_id + target + field で冪等、REQ-006)。現在の値は書かない (REQ-007)
  if (plan.predictions.length > 0) {
    const rows = plan.predictions.map(p => ({
      match_id: json.match_id,
      target_type: p.target_type,
      target_id: p.target_id,
      field: p.field,
      value: p.value,
      ai_model_version: json.ai_model_version,
      score: p.score,
      batch_id: json.batch_id,
      input_hash: json.input_hash,
      anchor: p.anchor
    }))
    const up = await client.from('ai_predictions').upsert(rows, { onConflict: 'batch_id,target_type,target_id,field', ignoreDuplicates: true })
    if (up.error) throw fail('insert predictions', up.error)
  }

  // 2. 試合の下書き状態 (REQ-009) と評価専用の自動付与 (REQ-019)。予測の取り込みだけでは in_review / reviewed を変えない (REQ-030)
  const first = match.data.draft_status === 'none'
  let evalHoldout: boolean | null = null
  if (first) {
    const cnt = await client
      .from('matches')
      .select('id', { count: 'exact', head: true })
      .eq('group_id', match.data.group_id)
      .not('draft_imported_at', 'is', null)
    if (cnt.error) throw fail('count drafted matches', cnt.error)
    // 有効な原本の学習同意 (REQ-019 追補): 同意の無い原本があれば評価専用にしない (video-upload REQ-106 と衝突するため)
    const videos = await client.from('match_videos').select('learning_consent_at, learning_consent_revoked_at').eq('match_id', json.match_id).is('deleted_at', null)
    if (videos.error) throw fail('read match videos', videos.error)
    evalHoldout = decideEvalHoldout(cnt.count ?? 0, (videos.data ?? []) as VideoConsentRow[])
  }
  const patch: Record<string, unknown> = { draft_model_version: json.ai_model_version, draft_imported_at: new Date().toISOString() }
  if (first) {
    patch.draft_status = 'imported'
    patch.eval_holdout = evalHoldout
  }
  const m = await client.from('matches').update(patch).eq('id', json.match_id)
  if (m.error) throw fail('update match', m.error)

  return {
    status: 'imported',
    predictions: plan.predictions.length,
    skipped: plan.skipped,
    evalHoldout,
    draftStatus: first ? 'imported' : (match.data.draft_status as string)
  }
}
