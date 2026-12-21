/**
 * decideEvalHoldout — 評価専用の自動付与の判定 (ai-draft-loop REQ-019 追補 2026-12-14、ADL-6 #176)。境界値と分岐だけ
 */
import { describe, it, expect } from 'vitest'
import { decideEvalHoldout, EVAL_HOLDOUT_EVERY } from '~/utils/ai-draft/import-apply'

const consented = { learning_consent_at: '2026-12-14T00:00:00Z', learning_consent_revoked_at: null }
const notConsented = { learning_consent_at: null, learning_consent_revoked_at: null }
const revoked = { learning_consent_at: '2026-12-14T00:00:00Z', learning_consent_revoked_at: '2026-12-15T00:00:00Z' }

describe('decideEvalHoldout', () => {
  it('取り込み順で 5 試合に 1 (これまで 4 試合なら 5 試合目)。原本が無ければそのまま true、当たらなければ false', () => {
    expect(EVAL_HOLDOUT_EVERY).toBe(5)
    expect(decideEvalHoldout(4, [])).toBe(true)
    expect(decideEvalHoldout(9, [])).toBe(true)
    expect(decideEvalHoldout(0, [])).toBe(false)
    expect(decideEvalHoldout(3, [])).toBe(false)
    expect(decideEvalHoldout(5, [])).toBe(false) // 6 試合目
  })

  it('順番に当たっても、同意の無い (または取り消した) 原本が 1 本でもあれば付けない。全部同意なら付ける', () => {
    expect(decideEvalHoldout(4, [consented])).toBe(true)
    expect(decideEvalHoldout(4, [notConsented])).toBe(false)
    expect(decideEvalHoldout(4, [revoked])).toBe(false)
    expect(decideEvalHoldout(4, [consented, notConsented])).toBe(false)
    // 当たらない試合は原本の同意に関わらず false (次に送らない)
    expect(decideEvalHoldout(3, [consented])).toBe(false)
  })
})
