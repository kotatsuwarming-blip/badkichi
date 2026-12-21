<script setup lang="ts">
/**
 * ReviewCountCheck — セット終了: 最終得点との本数の突き合わせ (serve-start-assist REQ-009 / 111 / 204)
 * 必要な本数 = 得点の合計 + レット。差の本数だけ「抜けの可能性が高い区間」を比の順に出す (未解決の疑いが先頭)。
 * セットを閉じる (勝者の確定、REQ-203 / 110) は SSA-4。
 */
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { Score } from '~/utils/rule-engine/types'
import type { CountCheck, RankedGap } from '~/utils/serve-assist/gaps'

const props = defineProps<{
  finalScore: Score | null
  count: CountCheck | null
  ranges: RankedGap[]
  /** セットを閉じられるか (SSA-4 REQ-203 / 110)。閉じられないときは理由のキー */
  closePlan?: { ok: true } | { ok: false, reason: string } | null
  pending?: boolean
}>()

const emit = defineEmits<{
  'update:finalScore': [score: Score | null]
  'openRange': [range: RankedGap]
  'closeSet': []
}>()

const { t } = useI18n()
const a = ref<number | null>(props.finalScore?.teamA ?? null)
const b = ref<number | null>(props.finalScore?.teamB ?? null)
watch([a, b], ([x, y]) => {
  emit('update:finalScore', (x != null && y != null && x >= 0 && y >= 0) ? { teamA: Number(x), teamB: Number(y) } : null)
})
const points = computed(() => (props.finalScore?.teamA ?? 0) + (props.finalScore?.teamB ?? 0))

function fmt(ms: number): string {
  const total = Math.floor(ms / 1000)
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`
}
</script>

<template>
  <section
    class="count-check"
    data-testid="count-check"
  >
    <h3>{{ t('review.count.heading') }}</h3>
    <div class="score-inputs">
      <span class="label">{{ t('review.count.finalScore') }}</span>
      <label>{{ t('record.team.A') }}
        <UInput
          v-model.number="a"
          type="number"
          min="0"
          size="sm"
          class="num"
          data-testid="final-a"
        /></label>
      <span>-</span>
      <label>{{ t('record.team.B') }}
        <UInput
          v-model.number="b"
          type="number"
          min="0"
          size="sm"
          class="num"
          data-testid="final-b"
        /></label>
    </div>
    <template v-if="count">
      <p data-testid="count-required">
        {{ t('review.count.required', { required: count.required, points, lets: count.lets }) }}
        / {{ t('review.count.confirmed', { confirmed: count.confirmed }) }}
      </p>
      <UAlert
        v-if="count.diff === 0"
        color="success"
        variant="soft"
        icon="i-lucide-check"
        :title="t('review.count.ok')"
        data-testid="count-ok"
      />
      <UAlert
        v-else-if="count.diff > 0"
        color="warning"
        variant="soft"
        icon="i-lucide-search"
        :title="t('review.count.missing', { n: count.diff })"
        data-testid="count-missing"
      />
      <UAlert
        v-else
        color="error"
        variant="soft"
        icon="i-lucide-alert-triangle"
        :title="t('review.count.extra', { n: -count.diff })"
        data-testid="count-extra"
      />
      <ul
        v-if="ranges.length"
        class="ranges"
      >
        <li
          v-for="g in ranges"
          :key="g.afterRallyNumber"
          data-testid="count-range"
        >
          <span class="time">{{ fmt(g.fromMs) }} 〜 {{ fmt(g.toMs) }}</span>
          <small>{{ t('review.count.ratio', { ratio: g.measure.ratio.toFixed(1) }) }}</small>
          <UBadge
            v-if="g.suspicionId"
            size="xs"
            color="warning"
            variant="subtle"
          >
            {{ t('review.gap.status.open') }}
          </UBadge>
          <UButton
            size="xs"
            variant="outline"
            data-testid="open-range"
            @click="emit('openRange', g)"
          >
            {{ t('review.count.openRange') }}
          </UButton>
        </li>
      </ul>
      <!-- セットを閉じる (SSA-4 REQ-203 / 110): 本数が一致したら最後のラリーの得点者と勝者を確定 -->
      <div class="close-row">
        <UButton
          size="sm"
          color="primary"
          icon="i-lucide-flag-triangle-right"
          :disabled="!props.closePlan?.ok || props.pending"
          data-testid="close-set"
          @click="emit('closeSet')"
        >
          {{ t('review.count.close') }}
        </UButton>
        <p
          v-if="props.closePlan && !props.closePlan.ok"
          class="hint"
          data-testid="close-reason"
        >
          {{ t(`review.count.cannot.${props.closePlan.reason}`) }}
        </p>
        <p
          v-else
          class="hint"
        >
          {{ t('review.count.closeHint') }}
        </p>
      </div>
    </template>
  </section>
</template>

<style scoped>
.count-check { display: flex; flex-direction: column; gap: 0.5rem; padding: 0.75rem; border: 1px solid var(--ui-border); border-radius: 0.5rem; }
.count-check h3 { font-weight: 600; }
.score-inputs { display: flex; align-items: center; gap: 0.5rem; flex-wrap: wrap; }
.score-inputs label { display: inline-flex; align-items: center; gap: 0.25rem; }
.close-row { display: flex; align-items: center; gap: 0.75rem; flex-wrap: wrap; }
.num { width: 5rem; }
.label, .hint, small { font-size: 0.75rem; color: var(--ui-text-muted); }
.ranges { display: flex; flex-direction: column; gap: 0.25rem; }
.ranges li { display: flex; align-items: center; gap: 0.5rem; flex-wrap: wrap; }
.time { font-variant-numeric: tabular-nums; }
</style>
