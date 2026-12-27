/**
 * 候補への判断 → 保存する内容 (serve-start-assist REQ-005 / 006 / 007 / 011 / 106、純関数)
 *
 * - 得点者は入力しない: 候補 k+1 で確定したサーブ側チーム = 直前ラリー k の得点者 (REQ-006)。直前がレットなら得点者は無い
 * - 1 打目の input_source: 候補の時刻をそのまま使えば 'ai'、人が動かせば 'manual' (REQ-007)
 * - human_resolutions の行 (REQ-011): 候補の 2 項目 (start_ms / server_slot) と、rally への写し 3 項目 (start_ms / serving_team / server_position)。
 *   時刻を動かした → start_ms は corrected、サーブ側または左右が検出と違う → server_slot と該当の rally 項目が corrected。他は confirmed
 */
import type { Team, CourtSide, GameState } from '../rule-engine/types.ts'
import { applyRally } from '../rule-engine/apply-rally.ts'
import type { ReviewCandidate } from './queue.ts'
import { slotToTeamSide, teamSideToSlot, type TeamSide } from './slot.ts'
import { toPlaybackMs } from './offset.ts'

export type DecisionKind = 'confirm' | 'let'

export interface ServeDecision {
  kind: DecisionKind
  /** 確定するサーブの時刻 (ファイル基準 ms = 候補と同じ基準)。候補の時刻と同じなら 'ai' */
  timeMs: number
  /** 同じ瞬間の再生 (YouTube) の時刻 (ms) = toPlaybackMs(timeMs, offset)。rallies / shots にはこれを書く (既存の注釈・統計と同じ基準) */
  playbackMs: number
  /** 確定したサーブ側チーム (直前ラリーの得点者)。直前が無い / レットのときは現在の状態のサーブ側 */
  servingTeam: Team
  /** 左右の食い違いで「検出が正しい (入替)」を選んだ (REQ-108) */
  override: boolean
}

export type InputSource = 'ai' | 'manual'

export function shotInputSource(decisionMs: number, candidateMs: number): InputSource {
  return decisionMs === candidateMs ? 'ai' : 'manual'
}

/**
 * 直前ラリーの得点者 (REQ-006 / 110): 直前ラリーがあり、レットでなく、未確定なら確定したサーブ側。
 * 直前ラリーが無い (セットの最初) / レット / 既に確定済み → null (更新しない)
 */
export function previousPointWinner(prev: { isLet: boolean, pointWinner: Team | null } | null, servingTeam: Team): Team | null {
  if (!prev || prev.isLet || prev.pointWinner !== null) return null
  return servingTeam
}

/**
 * 候補 k+1 の確定で rally k+1 が始まる時点の状態を求める。
 * 直前ラリー k が未確定なら、確定したサーブ側を得点者として applyRally。レット / 無し / 確定済みなら現在の状態のまま
 */
export function stateForNextRally(state: GameState, prev: { isLet: boolean, pointWinner: Team | null } | null, servingTeam: Team): GameState {
  const winner = previousPointWinner(prev, servingTeam)
  return winner ? applyRally(state, { pointWinner: winner, isLet: false }) : state
}

/**
 * 候補を提示するときのサーブ側 (SSA-12 #294)。
 * 同じ候補に留まったまま状態が変わる操作 (手動のサーブ追加・疑いの開閉・候補の固定解除) では人が選んだサーブ側 (chosen) を保ち、
 * 候補が別のものに進んだときだけ検出チーム (無ければ状態のサーブ側) に戻す。
 * 直前のラリーの得点者が決まっていて選べないとき (canChoose = false) は常に状態のサーブ側
 */
export function servingTeamOnPresent(input: { sameCandidate: boolean, chosen: Team | null, detected: Team | null, stateTeam: Team | null, canChoose: boolean }): Team | null {
  if (!input.canChoose && input.stateTeam) return input.stateTeam
  if (input.sameCandidate && input.chosen) return input.chosen
  return input.detected ?? input.stateTeam
}

export interface ResolutionItem {
  prediction_id: string | null
  target_type: 'rally_candidate' | 'rally'
  target_id: string
  field: 'start_ms' | 'server_slot' | 'serving_team' | 'server_position'
  kind: 'confirmed' | 'corrected'
  value: unknown
  lead_time_ms: number
}

export interface CopiedPredictionIds {
  startMs: string
  servingTeam: string
  serverPosition: string
}

export interface BuildResolutionInput {
  candidate: ReviewCandidate
  decision: ServeDecision
  /** 実際に rally に書いた値 (rule-engine の結果) */
  actual: TeamSide
  cameraNearTeam: Team
  rallyId: string
  copies: CopiedPredictionIds
  leadTimeMs: number
}

export function buildResolutionItems(input: BuildResolutionInput): ResolutionItem[] {
  const { candidate: c, decision: d, actual, cameraNearTeam, rallyId, copies, leadTimeMs } = input
  const detected = slotToTeamSide(c.slot, cameraNearTeam)
  const timeKind = d.timeMs === c.startMs ? 'confirmed' : 'corrected'
  const teamKind = detected.team === actual.team ? 'confirmed' : 'corrected'
  const sideKind = detected.side === actual.side ? 'confirmed' : 'corrected'
  const slotKind = teamKind === 'confirmed' && sideKind === 'confirmed' ? 'confirmed' : 'corrected'
  const slotValue = slotKind === 'confirmed' ? c.slot : teamSideToSlot(actual, cameraNearTeam)
  return [
    { prediction_id: c.startPredictionId, target_type: 'rally_candidate', target_id: c.id, field: 'start_ms', kind: timeKind, value: d.timeMs, lead_time_ms: leadTimeMs },
    { prediction_id: c.slotPredictionId, target_type: 'rally_candidate', target_id: c.id, field: 'server_slot', kind: slotKind, value: slotValue, lead_time_ms: leadTimeMs },
    { prediction_id: copies.startMs, target_type: 'rally', target_id: rallyId, field: 'start_ms', kind: timeKind, value: d.playbackMs, lead_time_ms: 0 },
    { prediction_id: copies.servingTeam, target_type: 'rally', target_id: rallyId, field: 'serving_team', kind: teamKind, value: actual.team, lead_time_ms: 0 },
    { prediction_id: copies.serverPosition, target_type: 'rally', target_id: rallyId, field: 'server_position', kind: sideKind, value: actual.side, lead_time_ms: 0 }
  ]
}

/** 手動追加 (REQ-104 / REQ-011): 候補が無いので prediction_id = null の corrected。rally の 3 項目 */
export function buildManualItems(rallyId: string, playbackMs: number, actual: TeamSide, leadTimeMs: number): ResolutionItem[] {
  return [
    { prediction_id: null, target_type: 'rally', target_id: rallyId, field: 'start_ms', kind: 'corrected', value: playbackMs, lead_time_ms: leadTimeMs },
    { prediction_id: null, target_type: 'rally', target_id: rallyId, field: 'serving_team', kind: 'corrected', value: actual.team, lead_time_ms: 0 },
    { prediction_id: null, target_type: 'rally', target_id: rallyId, field: 'server_position', kind: 'corrected', value: actual.side, lead_time_ms: 0 }
  ]
}

export interface VoidItem {
  prediction_id: string | null
  target_type: 'rally_candidate' | 'rally'
  target_id: string
  field: 'start_ms' | 'server_slot' | 'serving_team' | 'server_position'
  kind: 'void'
  value: null
  lead_time_ms: 0
}

/**
 * 取り消し (REQ-010) の「無効」(ai-draft-loop REQ-002 / 003 追補 2026-12-14、ADL-5): 候補の 2 項目と rally への写し 3 項目の判断に void を追記する。
 * 候補が無い (手動追加) なら rally の 3 項目だけ、prediction_id は null。rally の写しの prediction_id は呼ぶ側が ai_predictions から引く
 */
export function buildVoidItems(input: {
  candidate: { id: string, startPredictionId: string, slotPredictionId: string } | null
  rallyId: string
  copies: { startMs: string | null, servingTeam: string | null, serverPosition: string | null }
}): VoidItem[] {
  const v = (prediction_id: string | null, target_type: VoidItem['target_type'], target_id: string, field: VoidItem['field']): VoidItem =>
    ({ prediction_id, target_type, target_id, field, kind: 'void', value: null, lead_time_ms: 0 })
  const items: VoidItem[] = []
  if (input.candidate) {
    items.push(v(input.candidate.startPredictionId, 'rally_candidate', input.candidate.id, 'start_ms'))
    items.push(v(input.candidate.slotPredictionId, 'rally_candidate', input.candidate.id, 'server_slot'))
  }
  items.push(v(input.copies.startMs, 'rally', input.rallyId, 'start_ms'))
  items.push(v(input.copies.servingTeam, 'rally', input.rallyId, 'serving_team'))
  items.push(v(input.copies.serverPosition, 'rally', input.rallyId, 'server_position'))
  return items
}

/** 「サーブではない」(REQ-105): 候補単位の却下。両項目に rejected を書く (学習用の負例は start_ms の行、ai-draft-loop REQ-027) */
export function buildRejectItems(c: ReviewCandidate, leadTimeMs: number): Array<{ prediction_id: string, target_type: 'rally_candidate', target_id: string, field: 'start_ms' | 'server_slot', kind: 'rejected', value: null, lead_time_ms: number }> {
  return [
    { prediction_id: c.startPredictionId, target_type: 'rally_candidate', target_id: c.id, field: 'start_ms', kind: 'rejected', value: null, lead_time_ms: leadTimeMs },
    { prediction_id: c.slotPredictionId, target_type: 'rally_candidate', target_id: c.id, field: 'server_slot', kind: 'rejected', value: null, lead_time_ms: leadTimeMs }
  ]
}

/**
 * 写しの値: 検出のスロットをチームと左右に分けた値を rally の語彙で (ai-draft-loop REQ-026、SSA #117 コメント 2026-12-06)。
 * start_ms は rally の基準 (再生時刻) に直す (REQ-113 の修正量)
 */
export function copyValuesFor(c: ReviewCandidate, cameraNearTeam: Team, offsetMs: number | null): { startMs: number, servingTeam: Team, serverPosition: CourtSide } {
  const ts = slotToTeamSide(c.slot, cameraNearTeam)
  return { startMs: toPlaybackMs(c.startMs, offsetMs), servingTeam: ts.team, serverPosition: ts.side }
}
