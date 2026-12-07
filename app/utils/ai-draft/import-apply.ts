/**
 * 下書き JSON の取り込みを DB に適用する (service role のクライアントで動く)。
 *
 * 入口は video-analysis-job のジョブ完了処理 (サーバー側、VAJ-3 / VAJ-4) だけ。運営が手で取り込む経路 (CLI・管理 API) は作らない
 * (作者決定 2026-12-08: 推論と取り込みと確認への誘導は利用者から見て全自動。運営が入る隙間を無くす)。
 * ここまでは統合テストから直接呼んで検証する。
 * 流れ: 状態を読む → planImport → shots を生成 → ai_predictions を追記 (一意制約で冪等) → 現在の値を更新 →
 * matches の下書き状態と eval_holdout を更新 (REQ-009 / REQ-019)。
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { DraftJsonV1 } from './draft-json.ts'
import { planImport, newShotKey, type ImportContext, type ImportPlan } from './import-plan.ts'

export interface ImportSummary {
  status: 'imported' | 'duplicate' | 'hash_mismatch'
  predictions: number
  newShots: number
  rallyUpdates: number
  shotUpdates: number
  skipped: Array<{ index: number, reason: string }>
  evalHoldout: boolean | null
  draftStatus: string | null
}

/** 評価専用の自動付与 (REQ-019 🟡): グループ内で下書きを初めて取り込んだ試合の順で 5 試合に 1 */
export const EVAL_HOLDOUT_EVERY = 5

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

  const res = await client
    .from('human_resolutions')
    .select('target_type, target_id, field')
    .eq('match_id', json.match_id)
  if (res.error) throw fail('read resolutions', res.error)
  const resolvedKeys = new Set<string>((res.data ?? []).map((r: { target_type: string, target_id: string, field: string }) => `${r.target_type}:${r.target_id}:${r.field}`))

  return { existingBatchHash: batch.data?.input_hash ?? null, rallyIds, shots, resolvedKeys }
}

export async function applyImport(client: SupabaseClient, json: DraftJsonV1): Promise<ImportSummary> {
  const match = await client.from('matches').select('id, group_id, draft_status').eq('id', json.match_id).is('deleted_at', null).maybeSingle()
  if (match.error) throw fail('read match', match.error)
  if (!match.data) throw new Error(`match ${json.match_id} not found`)

  const ctx = await loadImportContext(client, json)
  const plan: ImportPlan = planImport(json, ctx)
  const empty = { predictions: 0, newShots: 0, rallyUpdates: 0, shotUpdates: 0, skipped: [], evalHoldout: null, draftStatus: match.data.draft_status as string }
  if (plan.status === 'duplicate') return { status: 'duplicate', ...empty }
  if (plan.status === 'hash_mismatch') return { status: 'hash_mismatch', ...empty }

  // 1. shots の生成 (REQ-008)。id を得て予測の target に使う
  const newShotIds = new Map<string, string>()
  if (plan.newShots.length > 0) {
    const ins = await client
      .from('shots')
      .insert(plan.newShots.map(s => ({ rally_id: s.rally_id, shot_number: s.shot_number, input_source: 'ai', annotation_source: 'ai', ai_model_version: json.ai_model_version })))
      .select('id, rally_id, shot_number')
    if (ins.error) throw fail('insert shots', ins.error)
    for (const s of ins.data as Array<{ id: string, rally_id: string, shot_number: number }>) newShotIds.set(newShotKey(s.rally_id, s.shot_number), s.id)
  }
  const resolveTarget = (t: { kind: 'id', id: string } | { kind: 'new_shot', rally_id: string, shot_number: number }) =>
    t.kind === 'id' ? t.id : newShotIds.get(newShotKey(t.rally_id, t.shot_number))!

  // 2. ai_predictions への追記 (一意制約 batch_id + target + field で冪等、REQ-006)
  if (plan.predictions.length > 0) {
    const rows = plan.predictions.map(p => ({
      match_id: json.match_id,
      target_type: p.target_type,
      target_id: resolveTarget(p.target),
      field: p.field,
      value: p.value,
      ai_model_version: json.ai_model_version,
      score: p.score,
      batch_id: json.batch_id,
      input_hash: json.input_hash
    }))
    const up = await client.from('ai_predictions').upsert(rows, { onConflict: 'batch_id,target_type,target_id,field', ignoreDuplicates: true })
    if (up.error) throw fail('insert predictions', up.error)
  }

  // 3. 現在の値の更新 (REQ-007: 確定の無い項目だけ。計画の段階で除外済み)
  for (const [rallyId, cols] of plan.rallyUpdates) {
    const u = await client.from('rallies').update(cols).eq('id', rallyId)
    if (u.error) throw fail(`update rally ${rallyId}`, u.error)
  }
  for (const [key, cols] of plan.shotUpdates) {
    const id = key.startsWith('new:') ? newShotIds.get(key)! : key
    const u = await client.from('shots').update(cols).eq('id', id)
    if (u.error) throw fail(`update shot ${id}`, u.error)
  }

  // 4. 試合の下書き状態 (REQ-009) と評価専用の自動付与 (REQ-019)。予測の取り込みだけでは in_review / reviewed を変えない (REQ-030)
  const first = match.data.draft_status === 'none'
  let evalHoldout: boolean | null = null
  if (first) {
    const cnt = await client
      .from('matches')
      .select('id', { count: 'exact', head: true })
      .eq('group_id', match.data.group_id)
      .not('draft_imported_at', 'is', null)
    if (cnt.error) throw fail('count drafted matches', cnt.error)
    evalHoldout = ((cnt.count ?? 0) + 1) % EVAL_HOLDOUT_EVERY === 0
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
    newShots: plan.newShots.length,
    rallyUpdates: plan.rallyUpdates.size,
    shotUpdates: plan.shotUpdates.size,
    skipped: plan.skipped,
    evalHoldout,
    draftStatus: first ? 'imported' : (match.data.draft_status as string)
  }
}
