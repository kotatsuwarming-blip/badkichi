/** 解析が区間の途中で終わっているか (SSA-13 #295)。境界値と分岐だけ */
import { describe, expect, it } from 'vitest'
import { COVERAGE_TOLERANCE_MS, formatMinSec, parseSegmentCap, partialCoverage } from '~/utils/video-analysis-job/coverage'

const done = (seg: { from_ms: number, to_ms: number } | null, warnings: string[] = []) => ({ stage: 'serve', status: 'done', input: { segment: seg }, outputs: { warnings } })

describe('parseSegmentCap', () => {
  it('segment_capped:<秒> の秒を返し、無ければ null', () => {
    expect(parseSegmentCap(['segment_capped:600'])).toBe(600)
    expect(parseSegmentCap(['union failed', 'segment_capped:60'])).toBe(60)
    expect(parseSegmentCap(['segment_capped:x'])).toBeNull()
    expect(parseSegmentCap(undefined)).toBeNull()
  })
})

describe('partialCoverage', () => {
  const video = { meta: { duration_ms: 2_700_000 }, match_end_ms: null }

  it('打ち切り (dev の 600 秒) は from + 上限 までで、試合の終わりより手前なら途中', () => {
    const r = partialCoverage(done({ from_ms: 89_000, to_ms: 2_700_000 }, ['segment_capped:600']), video)
    expect(r).toEqual({ analyzedUntilMs: 689_000, matchEndMs: 2_700_000, capSec: 600 })
  })

  it('区間の指定が短い (match_end_ms が試合の途中) ときも途中。上限は null', () => {
    const r = partialCoverage(done({ from_ms: 89_000, to_ms: 1_200_000 }), { meta: { duration_ms: 2_700_000 }, match_end_ms: 1_200_000 })
    expect(r).toBeNull()
    expect(partialCoverage(done({ from_ms: 89_000, to_ms: 1_200_000 }), video)).toEqual({ analyzedUntilMs: 1_200_000, matchEndMs: 2_700_000, capSec: null })
  })

  it('末尾まで解析していれば null (許容差の内側も含む)', () => {
    expect(partialCoverage(done({ from_ms: 0, to_ms: 2_700_000 }), video)).toBeNull()
    expect(partialCoverage(done({ from_ms: 0, to_ms: 2_700_000 - COVERAGE_TOLERANCE_MS }), video)).toBeNull()
    expect(partialCoverage(done({ from_ms: 0, to_ms: 2_700_000 - COVERAGE_TOLERANCE_MS - 1 }), video)).not.toBeNull()
  })

  it('1 段目の done 以外、区間や動画が無ければ null', () => {
    expect(partialCoverage({ ...done({ from_ms: 0, to_ms: 1000 }), status: 'running' }, video)).toBeNull()
    expect(partialCoverage({ ...done({ from_ms: 0, to_ms: 1000 }), stage: 'shots' }, video)).toBeNull()
    expect(partialCoverage(done(null), video)).toBeNull()
    expect(partialCoverage(done({ from_ms: 0, to_ms: 1000 }), null)).toBeNull()
  })
})

describe('formatMinSec', () => {
  it('m:ss (切り捨て)', () => {
    expect(formatMinSec(689_000)).toBe('11:29')
    expect(formatMinSec(59_999)).toBe('0:59')
  })
})
