/**
 * 抜けの検知 — 3 つの網 (serve-start-assist REQ-101 / 102 / 107 / 009 / 111 / 204、note.md §3、純関数)
 *
 * (a) 予測との食い違い: slot.ts の compareServe が出す。ここでは「検出が正しい (前に抜けている)」を選んだときの疑い区間を作る
 * (b) 間隔: 直前の確定サーブ (終了の参考値があればそこ) から候補までの間隔を、**その位置で期待される間隔**で割る。
 *     インターバルの位置 (21 点ゲームで 11 点、15 点ゲームで 8 点の前後) は長いしきい値。ゲーム間は候補にしない (別のセット)
 * (c) 最終得点との本数の差: 得点の合計 + レット = 必要な本数。差の本数だけ、比の大きい区間を出す。未解決の疑いが先頭
 * 時刻はすべて再生 (YouTube) 基準 ms。候補の時刻 (ファイル基準) は呼び出し側が toPlaybackMs で直してから渡す
 */
import type { Team, CourtSide, Score } from '../rule-engine/types.ts'
import type { ReviewCandidate } from './queue.ts'
import type { TeamSide } from './slot.ts'
import { toPlaybackMs } from './offset.ts'

export interface GapSettings {
  /** サーブ → 次のサーブの通常のしきい値 (REQ-102、設定可能)。既定 30 秒 */
  normalMs: number
  /** ラリー終了の参考値 → 次のサーブで測るときの通常のしきい値。既定 25 秒 */
  normalEndMs: number
  /** インターバルの位置のしきい値。既定 125 秒 (期待値 78 秒 × 1.6、HANDOFF §9-17) */
  intervalMs: number
  /** 疑い区間の内側の余白 (前の確定サーブ + 5 秒 〜 候補 − 5 秒) */
  marginMs: number
  /** インターバルの位置とみなす得点の幅: 到達点の (before) 点前 〜 (after) 点後 */
  intervalWindow: { before: number, after: number }
}

export const DEFAULT_GAP_SETTINGS: GapSettings = {
  normalMs: 30_000,
  normalEndMs: 25_000,
  intervalMs: 125_000,
  marginMs: 5_000,
  intervalWindow: { before: 2, after: 1 }
}

export type GapPosition = 'normal' | 'interval'

/** インターバルの到達点: 21 点なら 11、15 点なら 8 (= ceil(target / 2)) */
export function intervalPoint(targetPoints: number): number {
  return Math.ceil(targetPoints / 2)
}

/**
 * 直前のラリーが終わった時点の得点から、次のサーブまでの間がインターバルの位置か (REQ-102)。
 * 確定の進み具合で得点は ±1〜2 ぶれるので、到達点の前後を幅で見る
 */
export function gapPosition(scoreAfterPrev: Score, targetPoints: number, settings: GapSettings = DEFAULT_GAP_SETTINGS): GapPosition {
  const mid = intervalPoint(targetPoints)
  const lead = Math.max(scoreAfterPrev.teamA, scoreAfterPrev.teamB)
  return lead >= mid - settings.intervalWindow.before && lead <= mid + settings.intervalWindow.after ? 'interval' : 'normal'
}

export type GapBasis = 'serve' | 'end'

export interface GapMeasure {
  /** 測った間隔 (ms) */
  gapMs: number
  /** 前のサーブから測ったか、終了の参考値から測ったか */
  basis: GapBasis
  /** その位置で期待される間隔 (しきい値、ms) */
  expectedMs: number
  /** gapMs / expectedMs。1 を超えたら疑い */
  ratio: number
  position: GapPosition
  /** 疑い区間 (前の確定サーブ + 余白 〜 候補 − 余白)。余白で潰れたら前後をそのまま */
  fromMs: number
  toMs: number
}

export interface MeasureGapInput {
  prevServeMs: number
  /** 直前ラリーの終了の参考値 (再生基準)。無ければ null */
  prevEndMs: number | null
  nextMs: number
  position: GapPosition
  settings?: GapSettings
}

export function measureGap(input: MeasureGapInput): GapMeasure {
  const s = input.settings ?? DEFAULT_GAP_SETTINGS
  const useEnd = input.prevEndMs != null && input.prevEndMs > input.prevServeMs && input.prevEndMs < input.nextMs
  const basis: GapBasis = useEnd ? 'end' : 'serve'
  const start = useEnd ? input.prevEndMs! : input.prevServeMs
  const gapMs = Math.max(0, input.nextMs - start)
  const expectedMs = input.position === 'interval' ? s.intervalMs : (useEnd ? s.normalEndMs : s.normalMs)
  const from = input.prevServeMs + s.marginMs
  const to = input.nextMs - s.marginMs
  return {
    gapMs, basis, expectedMs, ratio: expectedMs > 0 ? gapMs / expectedMs : 0, position: input.position,
    fromMs: from < to ? from : input.prevServeMs,
    toMs: from < to ? to : input.nextMs
  }
}

/** 間隔がしきい値を超えたか (REQ-102)。インターバルの位置で超えなければ「インターバル (抜けの可能性は低い)」の注記だけ */
export function exceedsGap(m: GapMeasure): boolean {
  return m.gapMs > m.expectedMs
}

export type SuspicionKind = 'mismatch' | 'interval' | 'duplicate' | 'count'
export type SuspicionStatus = 'open' | 'closed_none' | 'closed_found'

export interface Suspicion {
  id: string
  kind: SuspicionKind
  /** 区間 (再生基準 ms) */
  fromMs: number
  toMs: number
  /** 区間の直前のラリー番号 (セットの最初の前なら 0) */
  afterRallyNumber: number
  /** なぜ疑うか (NFR-202)。i18n のキーと値 */
  reason: { key: string, params: Record<string, string | number> }
  status: SuspicionStatus
}

export function suspicionId(kind: SuspicionKind, afterRallyNumber: number): string {
  return `${kind}:${afterRallyNumber}`
}

/** 同じ区間 (直前のラリー番号) に open な疑いがあればそれ、無ければ null */
export function openSuspicionAt(list: Suspicion[], afterRallyNumber: number): Suspicion | null {
  return list.find(s => s.afterRallyNumber === afterRallyNumber && s.status === 'open') ?? null
}

/** 疑いを足す。同じ id があれば (閉じていても) 置き換えない */
export function addSuspicion(list: Suspicion[], s: Suspicion): Suspicion[] {
  return list.some(x => x.id === s.id) ? list : [...list, s]
}

export function setSuspicionStatus(list: Suspicion[], id: string, status: SuspicionStatus): Suspicion[] {
  return list.map(s => s.id === id ? { ...s, status } : s)
}

/** 区間に入った確定で、その区間の open な疑いを closed_found にする (手動追加・低しきい値の確定) */
export function closeSuspicionsCovering(list: Suspicion[], confirmedMs: number): Suspicion[] {
  return list.map(s => (s.status === 'open' && confirmedMs >= s.fromMs && confirmedMs <= s.toMs) ? { ...s, status: 'closed_found' as const } : s)
}

/** 間隔の疑い (REQ-102)。超えていなければ null。force なら超えていなくても区間として作る (人が「抜けを探す」を押したとき) */
export function intervalSuspicion(m: GapMeasure, afterRallyNumber: number, force = false): Suspicion | null {
  if (!force && !exceedsGap(m)) return null
  return {
    id: suspicionId('interval', afterRallyNumber),
    kind: 'interval',
    fromMs: m.fromMs,
    toMs: m.toMs,
    afterRallyNumber,
    reason: { key: m.basis === 'end' ? 'review.gap.reason.intervalEnd' : 'review.gap.reason.interval', params: { sec: Math.round(m.gapMs / 1000), expected: Math.round(m.expectedMs / 1000) } },
    status: 'open'
  }
}

/** 食い違いで「検出が正しい (前に抜けている)」を選んだときの疑い (REQ-101) */
export function mismatchSuspicion(m: GapMeasure, afterRallyNumber: number, expected: TeamSide, detected: TeamSide, label: (ts: TeamSide) => string): Suspicion {
  return {
    id: suspicionId('mismatch', afterRallyNumber),
    kind: 'mismatch',
    fromMs: m.fromMs,
    toMs: m.toMs,
    afterRallyNumber,
    reason: { key: 'review.gap.reason.mismatch', params: { expected: label(expected), detected: label(detected) } },
    status: 'open'
  }
}

export interface DuplicateSetup {
  /** 既定: 間隔がしきい値を超えていれば 2 本抜け、そうでなければレット (REQ-107) */
  defaultChoice: 'let' | 'two_missing'
}

/**
 * 直前の確定ラリーと同じサーバー・同じ左右の構えか (REQ-107)。
 * 検出のチームが直前のサーブ側と同じで、その左右にいま立っている選手が直前のサーバーなら「同じ構え」。
 * 却下した候補はラリーにならないので対象外 (EDGE-103)。直前がレットなら構えは当然同じなので対象外 (レットの連続は人が C で入れる)
 */
export function duplicateSetup(
  prev: { servingTeam: Team, serverPlayerId: string, isLet: boolean } | null,
  detected: TeamSide,
  positions: Record<CourtSide, string> | null,
  gap: GapMeasure | null
): DuplicateSetup | null {
  if (!prev || prev.isLet || !positions) return null
  if (detected.team !== prev.servingTeam) return null
  if (positions[detected.side] !== prev.serverPlayerId) return null
  return { defaultChoice: gap && exceedsGap(gap) ? 'two_missing' : 'let' }
}

/** 2 本抜けの疑い (REQ-107) */
export function duplicateSuspicion(m: GapMeasure, afterRallyNumber: number): Suspicion {
  return {
    id: suspicionId('duplicate', afterRallyNumber),
    kind: 'duplicate',
    fromMs: m.fromMs,
    toMs: m.toMs,
    afterRallyNumber,
    reason: { key: 'review.gap.reason.duplicate', params: { sec: Math.round(m.gapMs / 1000) } },
    status: 'open'
  }
}

// ---- (c) 最終得点との本数 (REQ-009 / 111) ----

export interface CountCheck {
  required: number
  confirmed: number
  lets: number
  /** required − confirmed。正なら抜け、負なら余分 */
  diff: number
}

export function countCheck(finalScore: Score, confirmedRallies: Array<{ isLet: boolean }>): CountCheck {
  const lets = confirmedRallies.filter(r => r.isLet).length
  const required = finalScore.teamA + finalScore.teamB + lets
  return { required, confirmed: confirmedRallies.length, lets, diff: required - confirmedRallies.length }
}

export interface RallyGapSource {
  rallyNumber: number
  /** サーブの時刻 (再生基準)。無ければ区間に使えない */
  startMs: number | null
  /** 終了の参考値 (再生基準)。無ければ null */
  endMs: number | null
  /** このラリーが終わった時点の得点 */
  scoreAfter: Score
}

export interface RankedGap {
  afterRallyNumber: number
  fromMs: number
  toMs: number
  measure: GapMeasure
  /** 既にある疑い (open) を指す。無ければ null */
  suspicionId: string | null
}

export interface RankGapsInput {
  rallies: RallyGapSource[]
  targetPoints: number
  suspicions: Suspicion[]
  settings?: GapSettings
}

/**
 * 確定サーブ間の区間を「間隔 ÷ その位置で期待される間隔」の比の大きい順に並べる (REQ-111)。
 * 未解決の疑い (open) の区間を先頭に置き、「抜けなし」で閉じた区間は出さない (EDGE-102)。
 * 同じゲーム (= 同じセット) の中だけで比べる。セットの最初の前は区間にしない (REQ-109 / 114 で別に扱う)
 */
export function rankGaps(input: RankGapsInput): RankedGap[] {
  const s = input.settings ?? DEFAULT_GAP_SETTINGS
  const sorted = [...input.rallies].sort((a, b) => a.rallyNumber - b.rallyNumber)
  const out: RankedGap[] = []
  for (let i = 0; i + 1 < sorted.length; i++) {
    const prev = sorted[i]!
    const next = sorted[i + 1]!
    if (prev.startMs == null || next.startMs == null) continue
    const position = gapPosition(prev.scoreAfter, input.targetPoints, s)
    const measure = measureGap({ prevServeMs: prev.startMs, prevEndMs: prev.endMs, nextMs: next.startMs, position, settings: s })
    const existing = input.suspicions.find(x => x.afterRallyNumber === prev.rallyNumber)
    if (existing?.status === 'closed_none' || existing?.status === 'closed_found') continue
    out.push({ afterRallyNumber: prev.rallyNumber, fromMs: measure.fromMs, toMs: measure.toMs, measure, suspicionId: existing?.id ?? null })
  }
  return out.sort((a, b) => {
    const ao = a.suspicionId ? 0 : 1
    const bo = b.suspicionId ? 0 : 1
    if (ao !== bo) return ao - bo
    return b.measure.ratio - a.measure.ratio
  })
}

/** 疑い区間の中にある open な候補 (低しきい値を含む)。通常の列には混ぜない (REQ-103) */
export function candidatesIn(queue: ReviewCandidate[], fromMs: number, toMs: number, offsetMs: number | null): ReviewCandidate[] {
  return queue.filter((c) => {
    if (c.status !== 'open') return false
    const ms = toPlaybackMs(c.startMs, offsetMs)
    return ms >= fromMs && ms <= toMs
  })
}
