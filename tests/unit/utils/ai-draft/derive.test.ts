/**
 * 下書き状態の導出 (deriveFieldState / countUnconfirmed) と作業時間 (leadTimeMs / splitRallyLeadTime) の単体テスト — ADL-2 (#113)
 * AC-002 (REQ-003)、AC-018 / AC-019 (REQ-016 / 017 / EDGE-002)。境界値と分岐だけ。
 */
import { describe, it, expect } from 'vitest'
import { deriveFieldState, countUnconfirmed } from '~/utils/ai-draft/derive'
import { leadTimeMs, splitRallyLeadTime } from '~/utils/ai-draft/lead-time'

const p = (id: string, value: unknown, createdAt: string) => ({ id, value, createdAt })
const r = (id: string, predictionId: string | null, kind: 'confirmed' | 'corrected' | 'rejected', value: unknown, createdAt: string) => ({ id, predictionId, kind, value, createdAt })

describe('deriveFieldState (AC-002)', () => {
  const p1 = p('p1', 'smash', '2026-12-06T10:00:00Z')

  it('確定なし → draft、現在の値は予測', () => {
    expect(deriveFieldState([p1], [])).toMatchObject({ state: 'draft', currentValue: 'smash' })
  })

  it('confirmed / corrected はその kind、rejected は現在の値 null', () => {
    expect(deriveFieldState([p1], [r('r1', 'p1', 'confirmed', 'smash', '2026-12-06T10:01:00Z')])).toMatchObject({ state: 'confirmed', currentValue: 'smash' })
    expect(deriveFieldState([p1], [r('r1', 'p1', 'corrected', 'drop', '2026-12-06T10:01:00Z')])).toMatchObject({ state: 'corrected', currentValue: 'drop' })
    expect(deriveFieldState([p1], [r('r1', 'p1', 'rejected', null, '2026-12-06T10:01:00Z')])).toMatchObject({ state: 'rejected', currentValue: null })
  })

  it('予測が 2 版あるとき、最新版に対する確定だけを見る (古い版の確定は無視 → draft)', () => {
    const p2 = p('p2', 'clear_high', '2026-12-06T11:00:00Z')
    const oldRes = r('r1', 'p1', 'confirmed', 'smash', '2026-12-06T10:30:00Z')
    expect(deriveFieldState([p1, p2], [oldRes])).toMatchObject({ state: 'draft', latestPrediction: p2, currentValue: 'clear_high' })
    // 予測を参照しない人の入力は、最新の予測より後なら有効
    const manual = r('r2', null, 'corrected', 'drop', '2026-12-06T11:30:00Z')
    expect(deriveFieldState([p1, p2], [oldRes, manual])).toMatchObject({ state: 'corrected', currentValue: 'drop' })
  })

  it('予測の無い項目は確定の kind、何も無ければ draft', () => {
    expect(deriveFieldState([], [])).toMatchObject({ state: 'draft', currentValue: null })
    expect(deriveFieldState([], [r('r1', null, 'corrected', 'x', '2026-12-06T10:00:00Z')])).toMatchObject({ state: 'corrected', currentValue: 'x' })
  })

  it('countUnconfirmed: draft だけを未確認に数える (rejected は人が見たので確認済み)', () => {
    expect(countUnconfirmed(['draft', 'confirmed', 'rejected', 'draft'])).toEqual({ unconfirmed: 2, total: 4 })
  })
})

describe('leadTimeMs (AC-018 / AC-019)', () => {
  it('操作対象になってから確定までの時間が入る', () => {
    expect(leadTimeMs([{ t: 1000, kind: 'focus' }, { t: 3000, kind: 'activity' }], 5000)).toBe(4000)
  })

  it('60 秒を超える無操作の区間は含まない (境界: ちょうど 60 秒は含む)', () => {
    expect(leadTimeMs([{ t: 0, kind: 'focus' }, { t: 60_000, kind: 'activity' }], 61_000)).toBe(61_000)
    expect(leadTimeMs([{ t: 0, kind: 'focus' }, { t: 60_001, kind: 'activity' }], 61_001)).toBe(1_000)
    // 閾値は設定値
    expect(leadTimeMs([{ t: 0, kind: 'focus' }, { t: 5_000, kind: 'activity' }], 6_000, { idleThresholdMs: 4_000 })).toBe(1_000)
  })

  it('タブ非表示から表示までの区間は含まない (EDGE-002)。focus 前のイベントは数えない', () => {
    const events = [
      { t: 0, kind: 'activity' as const }, // focus 前
      { t: 10_000, kind: 'focus' as const },
      { t: 12_000, kind: 'hidden' as const },
      { t: 40_000, kind: 'visible' as const },
      { t: 41_000, kind: 'activity' as const }
    ]
    expect(leadTimeMs(events, 42_000)).toBe(2_000 + 1_000 + 1_000)
    expect(leadTimeMs([], 1000)).toBe(0)
  })

  it('splitRallyLeadTime: 一括確認ではラリー属性に経過時間、ショット (候補含む) に 0', () => {
    const out = splitRallyLeadTime([{ targetType: 'rally' as const, field: 'start_ms' }, { targetType: 'shot' as const, field: 'shot_type' }, { targetType: 'shot_candidate' as const, field: 'timestamp_ms' }], 8_000)
    expect(out.map(o => o.leadTimeMs)).toEqual([8_000, 0, 0])
  })
})
