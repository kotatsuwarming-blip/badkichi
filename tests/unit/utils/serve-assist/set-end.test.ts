/**
 * セット終了・再取り込み・排他の純関数 (SSA-4 #119)。REQ-110 / 203 / 112 / 205、EDGE-108。境界値と分岐だけ
 */
import { describe, expect, it } from 'vitest'
import { cameraSuspect, lastRallyWinner, liveRecordedRallies, planCloseSet, staleJudgments } from '~/utils/serve-assist/set-end'
import type { RallyHistoryItem } from '~/types/match-recording'
import type { ReviewCandidate } from '~/utils/serve-assist/queue'

function rally(rallyNumber: number, over: Partial<RallyHistoryItem> = {}): RallyHistoryItem {
  return { rallyNumber, servingTeam: 'A', serverPlayerId: 'a1', receiverPlayerId: 'b1', pointWinner: null, isLet: false, isPointConfirmed: false, shotCount: 1, overrideCount: 0, videoStartTimestampMs: rallyNumber * 1000, ...over }
}
const config = { targetPoints: 21, enableDeuce: true, deucePointCap: 30, firstServingTeam: 'A' as const }
const count0 = { required: 36, confirmed: 36, lets: 0, diff: 0 }

describe('lastRallyWinner (REQ-110)', () => {
  it('ちょうど 1 点差のチームが得点者。それ以外は null', () => {
    expect(lastRallyWinner({ teamA: 21, teamB: 15 }, { teamA: 20, teamB: 15 })).toBe('A')
    expect(lastRallyWinner({ teamA: 15, teamB: 21 }, { teamA: 15, teamB: 20 })).toBe('B')
    expect(lastRallyWinner({ teamA: 21, teamB: 15 }, { teamA: 19, teamB: 15 })).toBeNull()
    expect(lastRallyWinner({ teamA: 21, teamB: 15 }, { teamA: 20, teamB: 14 })).toBeNull()
  })
})

describe('planCloseSet (REQ-203 / 009)', () => {
  const last = rally(36)
  it('最終得点・本数一致・最後のラリーが揃えば勝者と最後の得点者が決まる', () => {
    expect(planCloseSet({ finalScore: { teamA: 21, teamB: 15 }, count: count0, last, scoreBefore: { teamA: 20, teamB: 15 }, config }))
      .toEqual({ ok: true, plan: { lastWinner: 'A', setWinner: 'A' } })
  })
  it('止める理由を 1 つずつ返す', () => {
    expect(planCloseSet({ finalScore: null, count: count0, last, scoreBefore: { teamA: 20, teamB: 15 }, config })).toEqual({ ok: false, reason: 'no_final_score' })
    expect(planCloseSet({ finalScore: { teamA: 21, teamB: 15 }, count: { ...count0, diff: 1 }, last, scoreBefore: { teamA: 20, teamB: 15 }, config })).toEqual({ ok: false, reason: 'count_mismatch' })
    expect(planCloseSet({ finalScore: { teamA: 21, teamB: 15 }, count: count0, last: null, scoreBefore: { teamA: 20, teamB: 15 }, config })).toEqual({ ok: false, reason: 'no_rally' })
    expect(planCloseSet({ finalScore: { teamA: 21, teamB: 20 }, count: count0, last, scoreBefore: { teamA: 20, teamB: 20 }, config })).toEqual({ ok: false, reason: 'score_not_final' }) // デュースで 2 点差なし
    expect(planCloseSet({ finalScore: { teamA: 21, teamB: 15 }, count: count0, last: rally(36, { isLet: true, isPointConfirmed: true }), scoreBefore: { teamA: 20, teamB: 15 }, config })).toEqual({ ok: false, reason: 'last_is_let' })
    expect(planCloseSet({ finalScore: { teamA: 21, teamB: 15 }, count: count0, last, scoreBefore: { teamA: 19, teamB: 15 }, config })).toEqual({ ok: false, reason: 'winner_unknown' })
  })
  it('最後のラリーの得点者が既に入っていれば勝者だけ書く。確定済みの得点と最終得点が違えば閉じない', () => {
    expect(planCloseSet({ finalScore: { teamA: 21, teamB: 15 }, count: count0, last: rally(36, { pointWinner: 'A', isPointConfirmed: true }), scoreBefore: { teamA: 21, teamB: 15 }, config }))
      .toEqual({ ok: true, plan: { lastWinner: null, setWinner: 'A' } })
    expect(planCloseSet({ finalScore: { teamA: 21, teamB: 15 }, count: count0, last: rally(36, { pointWinner: 'A', isPointConfirmed: true }), scoreBefore: { teamA: 20, teamB: 16 }, config }))
      .toEqual({ ok: false, reason: 'score_mismatch' })
  })
})

describe('staleJudgments (REQ-112) / liveRecordedRallies (REQ-205) / cameraSuspect (EDGE-108)', () => {
  const cand = (status: ReviewCandidate['status']): ReviewCandidate => ({ id: 'c', startMs: 0, slot: 'nearR', slotRanked: null, score: 0.9, tier: 'normal', status, startPredictionId: 'p1', slotPredictionId: 'p2', endHintMs: null, box: null, rallyId: null })
  it('ラリーがあり、過去の写しがあり、いまの列に confirmed が無ければ古い。始める前 (ラリー無し) や写し無しは古くない', () => {
    expect(staleJudgments([rally(1)], [cand('open')], 2)).toBe(true)
    expect(staleJudgments([rally(1)], [cand('confirmed')], 2)).toBe(false)
    expect(staleJudgments([], [cand('open')], 2)).toBe(false)
    expect(staleJudgments([rally(1)], [cand('open')], 0)).toBe(false)
  })
  it('判断の無いラリーだけがライブ記録', () => {
    const ids = new Map([[1, 'r1'], [2, 'r2']])
    expect(liveRecordedRallies([rally(1), rally(2)], n => ids.get(n), new Set(['r1'])).map(r => r.rallyNumber)).toEqual([2])
    expect(liveRecordedRallies([rally(3)], n => ids.get(n), new Set())).toEqual([]) // id が引けないラリーは数えない
  })
  it('3 回続けてチーム違いで疑う', () => {
    expect(cameraSuspect(2)).toBe(false)
    expect(cameraSuspect(3)).toBe(true)
    expect(cameraSuspect(1, 1)).toBe(true)
  })
})
