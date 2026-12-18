/**
 * セット終了・再取り込み・ライブ記録との排他の純関数 (serve-start-assist SSA-4 #119)
 *
 * - REQ-110: セットの最後のラリーの得点者は次のサーブが無いので最終得点から導く
 * - REQ-203: 決着済みのセットには確定できない (勝者は determineSetWinner で最終得点から)
 * - REQ-112: 解析ジョブの再実行で候補が置き換わったとき、記録を始めた後なら判断を捨てるか確認する
 * - REQ-205: ライブ記録で記録済みのセットはラリー確認で開かない (判断の行が無いラリー = ライブ記録)
 * - EDGE-108: 最初の候補が続けてチーム違いなら、カメラの手前チームの設定を疑う
 */
import type { Score, Team, SetConfig } from '../rule-engine/types.ts'
import { determineSetWinner } from '../rule-engine/determine-set-winner.ts'
import type { RallyHistoryItem } from '../../types/match-recording'
import type { ReviewCandidate } from './queue.ts'
import type { CountCheck } from './gaps.ts'

/** 最終得点と「最後のラリーの前の得点」から最後のラリーの得点者 (REQ-110)。ちょうど 1 点差でなければ null (最終得点が合わない) */
export function lastRallyWinner(finalScore: Score, scoreBefore: Score): Team | null {
  const dA = finalScore.teamA - scoreBefore.teamA
  const dB = finalScore.teamB - scoreBefore.teamB
  if (dA === 1 && dB === 0) return 'A'
  if (dB === 1 && dA === 0) return 'B'
  return null
}

export type CloseSetBlock = 'no_final_score' | 'count_mismatch' | 'no_rally' | 'last_is_let' | 'winner_unknown' | 'score_not_final' | 'score_mismatch'

export interface CloseSetPlan {
  /** 最後のラリーに書く得点者 (既に確定済みなら null) */
  lastWinner: Team | null
  setWinner: Team
}

/**
 * セットを閉じられるか (REQ-203 / 110 / 009)。閉じられないときは理由を 1 つ返す。
 * scoreBefore = 確定済みラリーを適用した得点 (最後の未確定ラリーは含まない)
 */
export function planCloseSet(input: {
  finalScore: Score | null
  count: CountCheck | null
  last: RallyHistoryItem | null
  scoreBefore: Score
  config: SetConfig
}): { ok: true, plan: CloseSetPlan } | { ok: false, reason: CloseSetBlock } {
  const { finalScore, count, last } = input
  if (!finalScore) return { ok: false, reason: 'no_final_score' }
  if (!count || count.diff !== 0) return { ok: false, reason: 'count_mismatch' }
  if (!last) return { ok: false, reason: 'no_rally' }
  const setWinner = determineSetWinner(finalScore, input.config)
  if (!setWinner) return { ok: false, reason: 'score_not_final' }
  if (last.isPointConfirmed) {
    // 最後のラリーが確定済み (得点者が既に入っている場合)。全ラリーを適用した得点が最終得点と一致しなければ閉じない
    if (last.isLet) return { ok: false, reason: 'last_is_let' }
    if (input.scoreBefore.teamA !== finalScore.teamA || input.scoreBefore.teamB !== finalScore.teamB) return { ok: false, reason: 'score_mismatch' }
    return { ok: true, plan: { lastWinner: null, setWinner } }
  }
  if (last.isLet) return { ok: false, reason: 'last_is_let' }
  const lastWinner = lastRallyWinner(finalScore, input.scoreBefore)
  if (!lastWinner) return { ok: false, reason: 'winner_unknown' }
  return { ok: true, plan: { lastWinner, setWinner } }
}

/**
 * 再取り込みで判断が古くなっているか (REQ-112 の「記録を始めた後」)。
 * 候補の写し (copies) が過去にあるのに、いまの候補の列に confirmed が 1 つも無い = 候補が新しい版に置き換わり、ラリーだけ残っている
 */
export function staleJudgments(history: RallyHistoryItem[], queue: ReviewCandidate[], copiesCount: number): boolean {
  if (history.length === 0 || copiesCount === 0) return false
  return !queue.some(c => c.status === 'confirmed')
}

/**
 * ライブ記録で作られたラリー (REQ-205)。ラリー確認で作ったラリーには必ず判断 (human_resolutions → ai_draft_field_states の rally 行) がある
 * @param resolvedRallyIds 判断のある rally id
 */
export function liveRecordedRallies(history: RallyHistoryItem[], rallyIdOf: (rallyNumber: number) => string | undefined, resolvedRallyIds: Set<string>): RallyHistoryItem[] {
  return history.filter((h) => {
    const id = rallyIdOf(h.rallyNumber)
    return !!id && !resolvedRallyIds.has(id)
  })
}

export const CAMERA_SUSPECT_STREAK = 3

/** 続けてチーム違いの候補が出た回数が閾値以上 → カメラの手前チームの設定を疑う (EDGE-108) */
export function cameraSuspect(teamMismatchStreak: number, threshold = CAMERA_SUSPECT_STREAK): boolean {
  return teamMismatchStreak >= threshold
}
