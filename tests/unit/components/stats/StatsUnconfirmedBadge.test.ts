// @vitest-environment happy-dom
/**
 * StatsUnconfirmedBadge 単体テスト (ADL-4 #115、ai-draft-loop AC-025 / AC-026)
 * 「未確認 n 件 (うちショット候補 m 本)」と、50% 超の注意表示。
 */
import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import StatsUnconfirmedBadge from '~/components/stats/StatsUnconfirmedBadge.vue'
import type { DraftUnconfirmedRow } from '~/types/shot-stats'

const global = { mocks: { $t: (k: string, p?: Record<string, unknown>) => `${k}${p ? ' ' + JSON.stringify(p) : ''}` } }

describe('StatsUnconfirmedBadge', () => {
  it('AC-025: 件数と候補の内訳を出す。候補が 0 なら内訳は出ない', () => {
    const summary: DraftUnconfirmedRow = { match_id: '', unconfirmed_fields: 3, shot_candidates: 2, rally_candidates: 1, resolved_fields: 20 }
    const w = mount(StatsUnconfirmedBadge, { props: { summary }, global })
    expect(w.find('[data-testid="unconfirmed-count"]').text()).toContain('shotStats.unconfirmed.count {"n":6}')
    expect(w.find('[data-testid="unconfirmed-count"]').text()).toContain('shotStats.unconfirmed.candidates {"shots":2,"rallies":1}')
    expect(w.find('[data-testid="unconfirmed-warn"]').exists()).toBe(false)

    const noCand = mount(StatsUnconfirmedBadge, { props: { summary: { ...summary, shot_candidates: 0, rally_candidates: 0 } }, global })
    expect(noCand.find('[data-testid="unconfirmed-count"]').text()).not.toContain('candidates')
  })

  it('AC-026: 未確認が 50% を超えると注意表示が出る', () => {
    const summary: DraftUnconfirmedRow = { match_id: '', unconfirmed_fields: 6, shot_candidates: 0, rally_candidates: 0, resolved_fields: 4 }
    const w = mount(StatsUnconfirmedBadge, { props: { summary }, global })
    expect(w.find('[data-testid="unconfirmed-warn"]').text()).toContain('{"pct":60}')
    expect(w.find('[data-testid="unconfirmed-badge"]').classes()).toContain('warn')
  })
})
