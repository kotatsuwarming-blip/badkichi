<script setup lang="ts">
/**
 * StatsUnconfirmedBadge — 統計チャートの「未確認 n 件 (うちショット候補 m 本)」(ai-draft-loop REQ-023 / REQ-024、ADL-4 #115)
 *
 * 集計に入るのは確定した値だけなので、未確認は「チャートに混ざっていない母数の不足」。注釈率バッジの隣に出す。
 * 割合が 50% を超えたら注意 (REQ-024)。下書きの無い試合では親が出さない。
 */
import { computed } from 'vue'
import type { DraftUnconfirmedRow } from '~/types/shot-stats'
import { shouldWarn, unconfirmedRatio, unconfirmedTotal } from '~/utils/shot-stats/unconfirmed'

const props = defineProps<{ summary: DraftUnconfirmedRow }>()

const total = computed(() => unconfirmedTotal(props.summary))
const warn = computed(() => shouldWarn(props.summary))
const pct = computed(() => {
  const r = unconfirmedRatio(props.summary)
  return r === null ? null : Math.round(r * 100)
})
</script>

<template>
  <div
    class="unconfirmed"
    :class="{ warn }"
    data-testid="unconfirmed-badge"
  >
    <span
      class="badge"
      data-testid="unconfirmed-count"
    >
      {{ $t('shotStats.unconfirmed.count', { n: total }) }}
      <template v-if="summary.shot_candidates > 0 || summary.rally_candidates > 0">
        ({{ $t('shotStats.unconfirmed.candidates', { shots: summary.shot_candidates, rallies: summary.rally_candidates }) }})
      </template>
    </span>
    <span
      v-if="warn"
      class="warn-note"
      data-testid="unconfirmed-warn"
    >
      {{ $t('shotStats.unconfirmed.warn', { pct }) }}
    </span>
  </div>
</template>

<style scoped>
.unconfirmed { display: flex; flex-wrap: wrap; gap: 0.375rem; align-items: center; }
.badge {
  font-size: 0.75rem;
  padding: 0.125rem 0.5rem;
  border-radius: 9999px;
  background: var(--ui-bg-elevated, rgba(128, 128, 128, 0.12));
  color: var(--ui-text-muted, inherit);
  white-space: nowrap;
}
.unconfirmed.warn .badge { background: var(--ui-color-warning-100, #fef3c7); color: var(--ui-color-warning-700, #b45309); }
.warn-note { font-size: 0.75rem; color: var(--ui-color-warning-700, #b45309); }
</style>
