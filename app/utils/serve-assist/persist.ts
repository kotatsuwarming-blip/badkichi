/**
 * 候補への判断を DB に書く (serve-start-assist REQ-006 / 007 / 010 / 011 / 105 / 106 / 108)
 *
 * 利用者の権限 (RLS) で動く。画面の composable (useRallyReview) が呼ぶが、Vue に依存しないので統合テストが直接呼べる。
 * 順序 (REQ-011、ai-draft-loop REQ-026):
 *   1. 直前ラリーの得点者を確定 (rallies.point_winner)
 *   2. rally 行 + 1 打目 (shots.shot_number = 1) を作る。レットは is_let = true・point_winner = NULL
 *   3. (入替) position_overrides
 *   4. 候補の予測を新しい rally に写す (ai_draft_copy_prediction、SECURITY DEFINER)。server_slot は serving_team / server_position の 2 項目に分ける
 *   5. human_resolutions に候補 2 項目 + 写し 3 項目の判断を追記 (resolve_ai_drafts)
 * 取り消し (REQ-010) は判断に void を追記してから shot → rally を物理削除し、直前ラリーの得点者を外す (ADL-5 #177)。
 * human_resolutions と写しは追記のみなので残るが、最新が void の判断は書き出しに出ず、候補は未判断 (draft) に戻る
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database } from '../../types/supabase'
import type { Team, GameState } from '../rule-engine/types.ts'
import type { ReviewCandidate } from './queue.ts'
import { buildManualItems, buildRejectItems, buildResolutionItems, buildVoidItems, copyValuesFor, shotInputSource, type ServeDecision } from './decision.ts'

type Client = SupabaseClient<Database>

export interface PersistServeInput {
  matchId: string
  setId: string
  rallyNumber: number
  candidate: ReviewCandidate
  decision: ServeDecision
  /** rally k+1 が始まる時点の状態 (stateForNextRally の結果)。denormalize 列はここから */
  state: GameState
  cameraNearTeam: Team
  /** 候補の時刻 → 再生時刻の修正量 (REQ-113)。写しの start_ms に使う */
  offsetMs: number | null
  /** 直前ラリー。得点者を書く対象 (無い / レット / 確定済みなら null) */
  prevRallyId: string | null
  prevPointWinner: Team | null
  /** 入替 (REQ-108) の override_type。override しないなら null */
  overrideType: 'swapped' | 'restored' | null
  leadTimeMs: number
}

export interface PersistServeResult {
  rallyId: string
  shotId: string
  overrideId: string | null
  resolutionIds: string[]
}

export type PersistResult<T> = { ok: true, data: T } | { ok: false, step: string, error: unknown }

const fail = (step: string, error: unknown): PersistResult<never> => ({ ok: false, step, error })

export async function persistServeDecision(client: Client, input: PersistServeInput): Promise<PersistResult<PersistServeResult>> {
  const { candidate: c, decision: d, state } = input
  const isLet = d.kind === 'let'

  // 1. 直前ラリーの得点者 (REQ-006)
  if (input.prevRallyId && input.prevPointWinner && !isLet) {
    const { error } = await client.from('rallies')
      .update({ point_winner: input.prevPointWinner, is_point_confirmed: true })
      .eq('id', input.prevRallyId)
    if (error) return fail('prev_rally', error)
  }

  // 2. rally + 1 打目 (REQ-007 / 106)
  const rallyIns = await client.from('rallies').insert({
    set_id: input.setId,
    rally_number: input.rallyNumber,
    serving_team: state.servingTeam,
    server_position: state.serverPosition,
    server_player_id: state.server,
    receiver_player_id: state.receiver,
    camera_near_team: input.cameraNearTeam,
    video_start_timestamp_ms: d.playbackMs,
    is_let: isLet,
    point_winner: null,
    is_point_confirmed: isLet
  }).select('id').single()
  if (rallyIns.error || !rallyIns.data) return fail('rally', rallyIns.error)
  const rallyId = rallyIns.data.id

  const shotIns = await client.from('shots').insert({
    rally_id: rallyId,
    shot_number: 1,
    video_timestamp_ms: d.playbackMs,
    hit_player_id: state.server,
    input_source: shotInputSource(d.timeMs, c.startMs)
  }).select('id').single()
  if (shotIns.error || !shotIns.data) return fail('shot', shotIns.error)
  const shotId = shotIns.data.id

  // 3. 入替 (REQ-108)
  let overrideId: string | null = null
  if (input.overrideType) {
    const ov = await client.from('position_overrides').insert({ rally_id: rallyId, team: state.servingTeam, override_type: input.overrideType }).select('id').single()
    if (ov.error || !ov.data) return fail('override', ov.error)
    overrideId = ov.data.id
  }

  // 4. 写し (ai-draft-loop REQ-026)
  const values = copyValuesFor(c, input.cameraNearTeam, input.offsetMs)
  const copyStart = await client.rpc('ai_draft_copy_prediction', { p_source_prediction_id: c.startPredictionId, p_target_type: 'rally', p_target_id: rallyId, p_field: 'start_ms', p_value: values.startMs })
  if (copyStart.error || !copyStart.data) return fail('copy_start', copyStart.error)
  const copyTeam = await client.rpc('ai_draft_copy_prediction', { p_source_prediction_id: c.slotPredictionId, p_target_type: 'rally', p_target_id: rallyId, p_field: 'serving_team', p_value: values.servingTeam })
  if (copyTeam.error || !copyTeam.data) return fail('copy_team', copyTeam.error)
  const copySide = await client.rpc('ai_draft_copy_prediction', { p_source_prediction_id: c.slotPredictionId, p_target_type: 'rally', p_target_id: rallyId, p_field: 'server_position', p_value: values.serverPosition })
  if (copySide.error || !copySide.data) return fail('copy_side', copySide.error)

  // 5. 判断 (REQ-011)
  const items = buildResolutionItems({
    candidate: c,
    decision: d,
    actual: { team: state.servingTeam, side: state.serverPosition },
    cameraNearTeam: input.cameraNearTeam,
    rallyId,
    copies: { startMs: copyStart.data, servingTeam: copyTeam.data, serverPosition: copySide.data },
    leadTimeMs: input.leadTimeMs
  })
  const res = await client.rpc('resolve_ai_drafts', { p_match_id: input.matchId, p_items: items as unknown as Database['public']['Functions']['resolve_ai_drafts']['Args']['p_items'] })
  if (res.error) return fail('resolve', res.error)

  return { ok: true, data: { rallyId, shotId, overrideId, resolutionIds: res.data ?? [] } }
}

/** 「サーブではない」(REQ-105): ラリーは作らず、候補単位で rejected */
export async function persistReject(client: Client, input: { matchId: string, candidate: ReviewCandidate, leadTimeMs: number }): Promise<PersistResult<string[]>> {
  const items = buildRejectItems(input.candidate, input.leadTimeMs)
  const res = await client.rpc('resolve_ai_drafts', { p_match_id: input.matchId, p_items: items as unknown as Database['public']['Functions']['resolve_ai_drafts']['Args']['p_items'] })
  if (res.error) return fail('resolve', res.error)
  return { ok: true, data: res.data ?? [] }
}

export interface PersistManualServeInput {
  matchId: string
  setId: string
  rallyNumber: number
  /** 再生 (YouTube) 基準のサーブ時刻 */
  playbackMs: number
  /** rally が始まる時点の状態 (stateForNextRally の結果) */
  state: GameState
  cameraNearTeam: Team
  prevRallyId: string | null
  prevPointWinner: Team | null
  leadTimeMs: number
}

/**
 * 手動追加 (REQ-104): 疑い区間に候補が無い / どれも採らないとき、再生位置をサーブとして rally + 1 打目を作る。
 * 候補が無いので写しは無く、判断は prediction_id = null の corrected 3 行 (start_ms / serving_team / server_position、REQ-011)。
 * 1 打目の input_source は 'manual' (REQ-007)
 */
export async function persistManualServe(client: Client, input: PersistManualServeInput): Promise<PersistResult<PersistServeResult>> {
  const { state } = input
  if (input.prevRallyId && input.prevPointWinner) {
    const { error } = await client.from('rallies')
      .update({ point_winner: input.prevPointWinner, is_point_confirmed: true })
      .eq('id', input.prevRallyId)
    if (error) return fail('prev_rally', error)
  }
  const rallyIns = await client.from('rallies').insert({
    set_id: input.setId,
    rally_number: input.rallyNumber,
    serving_team: state.servingTeam,
    server_position: state.serverPosition,
    server_player_id: state.server,
    receiver_player_id: state.receiver,
    camera_near_team: input.cameraNearTeam,
    video_start_timestamp_ms: input.playbackMs,
    is_let: false,
    point_winner: null,
    is_point_confirmed: false
  }).select('id').single()
  if (rallyIns.error || !rallyIns.data) return fail('rally', rallyIns.error)
  const rallyId = rallyIns.data.id

  const shotIns = await client.from('shots').insert({
    rally_id: rallyId,
    shot_number: 1,
    video_timestamp_ms: input.playbackMs,
    hit_player_id: state.server,
    input_source: 'manual'
  }).select('id').single()
  if (shotIns.error || !shotIns.data) return fail('shot', shotIns.error)

  const items = buildManualItems(rallyId, input.playbackMs, { team: state.servingTeam, side: state.serverPosition }, input.leadTimeMs)
  const res = await client.rpc('resolve_ai_drafts', { p_match_id: input.matchId, p_items: items as unknown as Database['public']['Functions']['resolve_ai_drafts']['Args']['p_items'] })
  if (res.error) return fail('resolve', res.error)
  return { ok: true, data: { rallyId, shotId: shotIns.data.id, overrideId: null, resolutionIds: res.data ?? [] } }
}

export interface UndoServeInput {
  matchId: string
  rallyId: string
  shotId: string
  overrideId: string | null
  /** 得点者を外す直前ラリー (確定時に書いたなら)。無ければ null */
  prevRallyId: string | null
  /** 確定した候補。手動追加 (REQ-104) なら null */
  candidate: { id: string, startPredictionId: string, slotPredictionId: string } | null
}

/**
 * 取り消し (REQ-010): まず判断に void を追記し (ai-draft-loop REQ-002 / 003 追補、ADL-5。学習用の書き出しから消え、候補は未判断に戻る)、
 * shot → override → rally を物理削除、直前ラリーの得点者を未確定に戻す。human_resolutions と写し (ai_predictions) は残る (追記のみ)
 */
export async function undoServe(client: Client, input: UndoServeInput): Promise<PersistResult<true>> {
  // 0. 無効 (void): rally への写しの予測 id を引き、候補 2 項目 + rally 3 項目 (手動追加は rally 3 項目、prediction_id null)
  const copyRows = await client.from('ai_predictions').select('id, field').eq('match_id', input.matchId).eq('target_type', 'rally').eq('target_id', input.rallyId)
  if (copyRows.error) return fail('void_copies', copyRows.error)
  const byField = new Map((copyRows.data ?? []).map(r => [r.field, r.id]))
  const items = buildVoidItems({
    candidate: input.candidate,
    rallyId: input.rallyId,
    copies: { startMs: byField.get('start_ms') ?? null, servingTeam: byField.get('serving_team') ?? null, serverPosition: byField.get('server_position') ?? null }
  })
  const voided = await client.rpc('resolve_ai_drafts', { p_match_id: input.matchId, p_items: items as unknown as Database['public']['Functions']['resolve_ai_drafts']['Args']['p_items'] })
  if (voided.error) return fail('void', voided.error)

  const s = await client.from('shots').delete().eq('id', input.shotId)
  if (s.error) return fail('shot', s.error)
  if (input.overrideId) {
    const o = await client.from('position_overrides').delete().eq('id', input.overrideId)
    if (o.error) return fail('override', o.error)
  }
  const r = await client.from('rallies').delete().eq('id', input.rallyId)
  if (r.error) return fail('rally', r.error)
  if (input.prevRallyId) {
    const p = await client.from('rallies').update({ point_winner: null, is_point_confirmed: false }).eq('id', input.prevRallyId)
    if (p.error) return fail('prev_rally', p.error)
  }
  return { ok: true, data: true }
}

/** 候補の列を組む材料を読む (queue.ts の入力)。RLS でメンバーの試合だけ */
export async function loadReviewSource(client: Client, matchId: string) {
  const [states, imports, copies, liveRallies, reviewed] = await Promise.all([
    client.rpc('ai_draft_field_states', { p_match_id: matchId }),
    client.from('rally_candidate_imports').select('id, batch_id, candidates, offset_ms, camera_near_team, source_duration_ms, counts, created_at').eq('match_id', matchId).order('created_at', { ascending: false }).limit(1),
    client.from('ai_predictions').select('source_prediction_id, target_id').eq('match_id', matchId).eq('target_type', 'rally').not('source_prediction_id', 'is', null),
    // 試合全体の生きている rally (全セット)。前のセットで確定した候補を confirmed のままにする (SSA-4: セットをまたいで再提示しない)
    client.from('rallies').select('id, sets!inner(match_id)').eq('sets.match_id', matchId).is('deleted_at', null),
    // ラリー確認が作ったラリーには serving_team の判断が必ずある (候補の写し、または手動追加の corrected)。無いラリーはライブ記録 (REQ-205)
    client.from('human_resolutions').select('target_id').eq('match_id', matchId).eq('target_type', 'rally').eq('field', 'serving_team')
  ])
  if (states.error) throw states.error
  if (imports.error) throw imports.error
  if (copies.error) throw copies.error
  if (liveRallies.error) throw liveRallies.error
  if (reviewed.error) throw reviewed.error
  return {
    states: states.data ?? [],
    latestImport: imports.data?.[0] ?? null,
    copies: (copies.data ?? []).map(c => ({ sourcePredictionId: c.source_prediction_id as string, rallyId: c.target_id })),
    /** 試合全体の生きている rally id */
    matchRallyIds: (liveRallies.data ?? []).map(r => r.id),
    /** ラリー確認の判断がある rally id */
    reviewedRallyIds: [...new Set((reviewed.data ?? []).map(r => r.target_id))]
  }
}

// ---- セット終了・再取り込み (SSA-4 #119) ----

export interface CloseSetInput {
  setId: string
  /** 最後のラリー (得点者が未確定なら書く。REQ-110) */
  lastRallyId: string | null
  lastWinner: Team | null
  setWinner: Team
}

/** セットを閉じる (REQ-203 / 110): 最後のラリーの得点者と、sets.winner。既存の列だけ (additive の変更なし) */
export async function closeSet(client: Client, input: CloseSetInput): Promise<PersistResult<true>> {
  if (input.lastRallyId && input.lastWinner) {
    const r = await client.from('rallies').update({ point_winner: input.lastWinner, is_point_confirmed: true }).eq('id', input.lastRallyId)
    if (r.error) return fail('last_rally', r.error)
  }
  const s = await client.from('sets').update({ winner: input.setWinner }).eq('id', input.setId)
  if (s.error) return fail('set', s.error)
  return { ok: true, data: true }
}

/**
 * 再取り込みでセットの記録をやり直す (REQ-112): そのセットのラリー・ショット・入替を論理削除 (deleted_at)。
 * 判断 (human_resolutions) と予測は追記のみなので残る。候補の列は写し先のラリーが消えるので open に戻る (queue.ts)
 */
export async function archiveSetRallies(client: Client, input: { setId: string }): Promise<PersistResult<{ rallies: number }>> {
  const now = new Date().toISOString()
  const ids = await client.from('rallies').select('id').eq('set_id', input.setId).is('deleted_at', null)
  if (ids.error) return fail('select', ids.error)
  const rallyIds = (ids.data ?? []).map(r => r.id)
  if (rallyIds.length === 0) return { ok: true, data: { rallies: 0 } }
  const sh = await client.from('shots').update({ deleted_at: now }).in('rally_id', rallyIds).is('deleted_at', null)
  if (sh.error) return fail('shots', sh.error)
  const ov = await client.from('position_overrides').update({ deleted_at: now }).in('rally_id', rallyIds).is('deleted_at', null)
  if (ov.error) return fail('overrides', ov.error)
  const ra = await client.from('rallies').update({ deleted_at: now }).in('id', rallyIds)
  if (ra.error) return fail('rallies', ra.error)
  return { ok: true, data: { rallies: rallyIds.length } }
}
