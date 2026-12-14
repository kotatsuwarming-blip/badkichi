/**
 * 抜けの検知の純関数 (gaps.ts) の単体テスト — SSA-3 (#118)
 * TC-102-01 / 02 / 03 (間隔としきい値)、TC-107-01 / 02 (同じ構え: レット既定 / 2 本抜け既定)、TC-009-01 (本数の突き合わせ)、
 * TC-111-01 (差の本数だけ区間、未解決が先頭)、TC-103-01 (区間内の候補だけ)、TC-101-E01 (2 連勝の 2 本抜けは間隔でも出ない)、
 * TC-102-E01 (インターバルの位置は長いしきい値、閉じた疑いは再提示しない)、TC-204-01 (未解決は残る)。境界値と分岐だけ
 */
import { describe, it, expect } from 'vitest'
import {
  DEFAULT_GAP_SETTINGS, gapPosition, intervalPoint, measureGap, exceedsGap, intervalSuspicion, duplicateSetup, duplicateSuspicion,
  countCheck, rankGaps, candidatesIn, addSuspicion, setSuspicionStatus, closeSuspicionsCovering, openSuspicionAt, mismatchSuspicion
} from '~/utils/serve-assist/gaps'
import type { ReviewCandidate } from '~/utils/serve-assist/queue'

const score = (a: number, b: number) => ({ teamA: a, teamB: b })

describe('gaps: 間隔としきい値 (REQ-102)', () => {
  it('TC-102-01 / 02: 30 秒超は疑い、29 秒は疑わない。区間は前 + 5 秒 〜 候補 − 5 秒', () => {
    const over = measureGap({ prevServeMs: 100_000, prevEndMs: null, nextMs: 131_000, position: 'normal' })
    expect(over).toMatchObject({ gapMs: 31_000, basis: 'serve', expectedMs: 30_000, fromMs: 105_000, toMs: 126_000 })
    expect(exceedsGap(over)).toBe(true)
    const s = intervalSuspicion(over, 3)!
    expect(s).toMatchObject({ id: 'interval:3', kind: 'interval', afterRallyNumber: 3, status: 'open' })
    expect(s.reason).toEqual({ key: 'review.gap.reason.interval', params: { sec: 31, expected: 30 } })
    const under = measureGap({ prevServeMs: 100_000, prevEndMs: null, nextMs: 129_000, position: 'normal' })
    expect(exceedsGap(under)).toBe(false)
    expect(intervalSuspicion(under, 3)).toBeNull()
  })

  it('TC-102-03: しきい値を 40 秒にすると 35 秒は疑わない。終了の参考値があれば 終了 → 次サーブ で測り 25 秒', () => {
    const settings = { ...DEFAULT_GAP_SETTINGS, normalMs: 40_000 }
    expect(exceedsGap(measureGap({ prevServeMs: 0, prevEndMs: null, nextMs: 35_000, position: 'normal', settings }))).toBe(false)
    const end = measureGap({ prevServeMs: 0, prevEndMs: 20_000, nextMs: 46_000, position: 'normal' })
    expect(end).toMatchObject({ basis: 'end', gapMs: 26_000, expectedMs: 25_000 })
    expect(intervalSuspicion(end, 1)!.reason.key).toBe('review.gap.reason.intervalEnd')
    // 終了の参考値が前のサーブより前 / 候補より後なら使わない
    expect(measureGap({ prevServeMs: 10_000, prevEndMs: 5_000, nextMs: 30_000, position: 'normal' }).basis).toBe('serve')
    // 余白で区間が潰れる短い間隔は前後をそのまま
    expect(measureGap({ prevServeMs: 0, prevEndMs: null, nextMs: 8_000, position: 'normal' })).toMatchObject({ fromMs: 0, toMs: 8_000 })
  })

  it('TC-102-E01: インターバルの位置 (11 点の前後) は 125 秒まで疑わない。15 点ゲームは 8 点', () => {
    expect(intervalPoint(21)).toBe(11)
    expect(intervalPoint(15)).toBe(8)
    expect(gapPosition(score(11, 7), 21)).toBe('interval')
    expect(gapPosition(score(9, 4), 21)).toBe('interval') // 到達点 − 2
    expect(gapPosition(score(12, 4), 21)).toBe('interval') // 到達点 + 1
    expect(gapPosition(score(8, 13), 21)).toBe('normal') // 到達点 + 2 は通常
    expect(gapPosition(score(8, 2), 21)).toBe('normal')
    expect(gapPosition(score(3, 8), 15)).toBe('interval')
    const m = measureGap({ prevServeMs: 0, prevEndMs: null, nextMs: 70_000, position: 'interval' })
    expect(m).toMatchObject({ expectedMs: 125_000, position: 'interval' })
    expect(exceedsGap(m)).toBe(false)
    expect(exceedsGap(measureGap({ prevServeMs: 0, prevEndMs: null, nextMs: 130_000, position: 'interval' }))).toBe(true)
  })
})

describe('gaps: 同じ構え (REQ-107)', () => {
  const prev = { servingTeam: 'A' as const, serverPlayerId: 'p1', isLet: false }
  const positions = { right: 'p1', left: 'p2' }
  it('TC-107-01: 同じサーバー・同じ左右で間隔 15 秒 → レットが既定。TC-107-02: 45 秒 → 2 本抜けが既定', () => {
    const short = measureGap({ prevServeMs: 0, prevEndMs: null, nextMs: 15_000, position: 'normal' })
    expect(duplicateSetup(prev, { team: 'A', side: 'right' }, positions, short)).toEqual({ defaultChoice: 'let' })
    const long = measureGap({ prevServeMs: 0, prevEndMs: null, nextMs: 45_000, position: 'normal' })
    expect(duplicateSetup(prev, { team: 'A', side: 'right' }, positions, long)).toEqual({ defaultChoice: 'two_missing' })
    expect(duplicateSuspicion(long, 2)).toMatchObject({ id: 'duplicate:2', kind: 'duplicate', reason: { params: { sec: 45 } } })
  })
  it('違うチーム / 違う左右 / 直前がレット / 直前なし → 対象外 (TC-105-E01: 却下はラリーにならないので元から対象外)', () => {
    const m = measureGap({ prevServeMs: 0, prevEndMs: null, nextMs: 15_000, position: 'normal' })
    expect(duplicateSetup(prev, { team: 'B', side: 'right' }, positions, m)).toBeNull()
    expect(duplicateSetup(prev, { team: 'A', side: 'left' }, positions, m)).toBeNull()
    expect(duplicateSetup({ ...prev, isLet: true }, { team: 'A', side: 'right' }, positions, m)).toBeNull()
    expect(duplicateSetup(null, { team: 'A', side: 'right' }, positions, m)).toBeNull()
  })
})

describe('gaps: 最終得点との本数 (REQ-009 / 111)', () => {
  it('TC-009-01: 21-15・レット 1・確定 37 本 → 必要 37、差 0。TC-111-01: 確定 35 本 → 差 2', () => {
    const rallies = (n: number, lets: number) => Array.from({ length: n }, (_, i) => ({ isLet: i < lets }))
    expect(countCheck(score(21, 15), rallies(37, 1))).toEqual({ required: 37, confirmed: 37, lets: 1, diff: 0 })
    expect(countCheck(score(21, 15), rallies(35, 1))).toMatchObject({ required: 37, confirmed: 35, diff: 2 })
    expect(countCheck(score(21, 15), rallies(38, 1)).diff).toBe(-1) // 余分
  })

  it('区間は比の大きい順。未解決の疑いが先頭。閉じた区間は出さない。位置込みでインターバルの箱は下がる (TC-101-E01 は間隔でも本数でしか出ない)', () => {
    // r1 → r2: 20 秒 (通常、比 0.67)、r2 → r3: 40 秒 (通常、比 1.33、2 連勝の 2 本抜け = 予測は矛盾しない)、
    // r3 → r4: 75 秒だがインターバルの位置 (11 点、比 0.6)、r4 → r5: 28 秒 (終了の参考値から 15 秒、比 0.6)
    const rallies = [
      { rallyNumber: 1, startMs: 0, endMs: null, scoreAfter: score(1, 0) },
      { rallyNumber: 2, startMs: 20_000, endMs: null, scoreAfter: score(2, 0) },
      { rallyNumber: 3, startMs: 60_000, endMs: null, scoreAfter: score(11, 0) },
      { rallyNumber: 4, startMs: 135_000, endMs: 148_000, scoreAfter: score(13, 1) },
      { rallyNumber: 5, startMs: 163_000, endMs: null, scoreAfter: score(14, 1) }
    ]
    const ranked = rankGaps({ rallies, targetPoints: 21, suspicions: [] })
    expect(ranked.map(g => [g.afterRallyNumber, Number(g.measure.ratio.toFixed(2))])).toEqual([[2, 1.33], [1, 0.67], [3, 0.6], [4, 0.6]])
    expect(ranked[2]!.measure.position).toBe('interval')
    expect(ranked[3]!.measure.basis).toBe('end')
    // 未解決の疑い (r4 の後) は先頭、閉じた区間 (r2 の後) は出ない
    const sus = [
      { id: 'mismatch:4', kind: 'mismatch' as const, fromMs: 0, toMs: 0, afterRallyNumber: 4, reason: { key: 'k', params: {} }, status: 'open' as const },
      { id: 'interval:2', kind: 'interval' as const, fromMs: 0, toMs: 0, afterRallyNumber: 2, reason: { key: 'k', params: {} }, status: 'closed_none' as const }
    ]
    const withSus = rankGaps({ rallies, targetPoints: 21, suspicions: sus })
    expect(withSus.map(g => g.afterRallyNumber)).toEqual([4, 1, 3])
    expect(withSus[0]!.suspicionId).toBe('mismatch:4')
    // 差 2 本なら上位 2 区間 (呼び出し側が slice)
    expect(withSus.slice(0, 2).map(g => g.afterRallyNumber)).toEqual([4, 1])
    // 時刻の無いラリー (ライブ記録) は区間に使わない
    expect(rankGaps({ rallies: [{ rallyNumber: 1, startMs: null, endMs: null, scoreAfter: score(1, 0) }, rallies[1]!], targetPoints: 21, suspicions: [] })).toEqual([])
  })
})

describe('gaps: 疑いの一覧と区間内の候補 (REQ-101 / 103 / 204)', () => {
  const cand = (id: string, startMs: number, tier: 'normal' | 'low', status: ReviewCandidate['status'] = 'open'): ReviewCandidate =>
    ({ id, startMs, slot: 'nearR', slotRanked: null, score: 0.4, tier, status, startPredictionId: `${id}-s`, slotPredictionId: `${id}-p`, endHintMs: null, box: null, rallyId: null })

  it('TC-103-01: 区間内の open な候補だけ (低しきい値を含む)。却下・確定済み・区間外は出ない。修正量を加味する', () => {
    const queue = [cand('a', 10_000, 'low'), cand('b', 20_000, 'low', 'rejected'), cand('c', 25_000, 'normal'), cand('d', 40_000, 'low'), cand('e', 15_000, 'low', 'confirmed')]
    expect(candidatesIn(queue, 5_000, 30_000, null).map(c => c.id)).toEqual(['a', 'c'])
    expect(candidatesIn(queue, 5_000, 30_000, 20_000).map(c => c.id)).toEqual(['a']) // 再生基準 = 候補 + 20 秒
  })

  it('TC-204-01 / TC-102-E01: 足す・閉じる・区間に入った確定で closed_found。同じ id は重複しない。open だけを「その区間の疑い」とみなす', () => {
    const m = measureGap({ prevServeMs: 0, prevEndMs: null, nextMs: 40_000, position: 'normal' })
    let list = addSuspicion([], intervalSuspicion(m, 1)!)
    list = addSuspicion(list, intervalSuspicion(m, 1)!)
    expect(list).toHaveLength(1)
    const mm = mismatchSuspicion(m, 2, { team: 'A', side: 'right' }, { team: 'B', side: 'left' }, ts => `${ts.team}${ts.side}`)
    expect(mm.reason).toEqual({ key: 'review.gap.reason.mismatch', params: { expected: 'Aright', detected: 'Bleft' } })
    list = addSuspicion(list, mm)
    expect(openSuspicionAt(list, 1)?.id).toBe('interval:1')
    list = setSuspicionStatus(list, 'interval:1', 'closed_none')
    expect(openSuspicionAt(list, 1)).toBeNull()
    expect(closeSuspicionsCovering(list, 20_000).find(s => s.id === 'mismatch:2')?.status).toBe('closed_found')
    expect(closeSuspicionsCovering(list, 39_000).find(s => s.id === 'mismatch:2')?.status).toBe('open') // 区間外 (toMs = 35 秒)
  })
})
