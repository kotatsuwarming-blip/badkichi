/**
 * lead_time_ms の計測 (ai-draft-loop REQ-016 / REQ-017 / EDGE-002、AC-018 / AC-019)。境界値と分岐だけ。
 */
import { describe, expect, it } from 'vitest'
import { leadTimeMs, splitRallyLeadTime } from '~/utils/ai-draft/lead-time'

describe('leadTimeMs', () => {
  it('焦点から確定までを数える。閾値ちょうどの無操作は含み、超えた区間は捨てる (REQ-017)', () => {
    expect(leadTimeMs([{ t: 0, kind: 'focus' }], 5000)).toBe(5000)
    expect(leadTimeMs([{ t: 0, kind: 'focus' }, { t: 60_000, kind: 'activity' }], 61_000)).toBe(61_000)
    expect(leadTimeMs([{ t: 0, kind: 'focus' }, { t: 60_001, kind: 'activity' }], 61_001)).toBe(1000)
    expect(leadTimeMs([{ t: 0, kind: 'focus' }, { t: 2000, kind: 'activity' }], 2500, { idleThresholdMs: 1000 })).toBe(500)
  })

  it('タブ非表示から表示までは捨てる (EDGE-002)。focus より前のイベントは無視、空なら 0', () => {
    expect(leadTimeMs([{ t: 0, kind: 'focus' }, { t: 1000, kind: 'hidden' }, { t: 31_000, kind: 'visible' }], 32_000)).toBe(2000)
    expect(leadTimeMs([{ t: 0, kind: 'focus' }, { t: 1000, kind: 'hidden' }], 5000)).toBe(1000) // 非表示のまま確定
    expect(leadTimeMs([{ t: -500, kind: 'activity' }, { t: 0, kind: 'focus' }], 100)).toBe(100)
    expect(leadTimeMs([], 100)).toBe(0)
  })
})

describe('splitRallyLeadTime', () => {
  it('一括確認ではラリー属性に経過、ショットと候補に 0 (AC-018)', () => {
    const out = splitRallyLeadTime([
      { targetType: 'rally' as const }, { targetType: 'shot' as const }, { targetType: 'shot_candidate' as const }
    ], 4200)
    expect(out.map(o => o.leadTimeMs)).toEqual([4200, 0, 0])
  })
})
