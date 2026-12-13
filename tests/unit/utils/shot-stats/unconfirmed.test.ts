/**
 * unconfirmed — 未確認の件数と割合 (ai-draft-loop REQ-023 / REQ-024、ADL-4 #115)。境界値と分岐だけ
 */
import { describe, it, expect } from 'vitest'
import { sumUnconfirmed, unconfirmedTotal, unconfirmedRatio, shouldWarn } from '~/utils/shot-stats/unconfirmed'
import type { DraftUnconfirmedRow } from '~/types/shot-stats'

const row = (u: number, s: number, r: number, c: number): DraftUnconfirmedRow => ({ match_id: 'm', unconfirmed_fields: u, shot_candidates: s, rally_candidates: r, resolved_fields: c })

describe('unconfirmed', () => {
  it('合計は試合ごとの行を足す。n = 項目 + ショット候補 + サーブ候補', () => {
    const s = sumUnconfirmed([row(3, 2, 1, 4), row(1, 0, 0, 6)])
    expect(s).toEqual({ match_id: '', unconfirmed_fields: 4, shot_candidates: 2, rally_candidates: 1, resolved_fields: 10 })
    expect(unconfirmedTotal(s)).toBe(7)
  })

  it('割合は未確認 / (未確認 + 人が見た)。下書きが無ければ null、50% ちょうどは注意しない、超えたら注意 (REQ-024)', () => {
    expect(unconfirmedRatio(row(0, 0, 0, 0))).toBeNull()
    expect(shouldWarn(row(0, 0, 0, 0))).toBe(false)
    expect(unconfirmedRatio(row(5, 0, 0, 5))).toBe(0.5)
    expect(shouldWarn(row(5, 0, 0, 5))).toBe(false)
    expect(shouldWarn(row(5, 1, 0, 5))).toBe(true)
    expect(shouldWarn(row(1, 0, 0, 9), 0.05)).toBe(true) // しきい値は設定値
    expect(unconfirmedRatio(row(0, 0, 0, 3))).toBe(0) // 全部確認済み
  })
})
