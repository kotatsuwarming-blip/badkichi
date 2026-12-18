<script setup lang="ts">
/**
 * ReviewSuspicionPanel — 抜けの疑い区間 (serve-start-assist REQ-101 / 102 / 103 / 104 / 107 / 204、NFR-202)
 * いま開いている疑い (理由・区間) と、区間内の候補 (低しきい値を含む)。候補が無ければ手動追加 (「ここをサーブにする」)。
 * 「抜けなし」で閉じると本数の突き合わせで再提示しない (EDGE-102)。未解決の一覧も出す。
 */
import { useI18n } from 'vue-i18n'
import type { Suspicion } from '~/utils/serve-assist/gaps'
import type { ReviewCandidate } from '~/utils/serve-assist/queue'
import type { Team } from '~/utils/rule-engine/types'

defineProps<{
  active: Suspicion | null
  unresolved: Suspicion[]
  candidates: ReviewCandidate[]
  /** 候補の時刻 → 再生時刻 */
  toPlayback: (fileMs: number) => number
  servingTeam: Team | null
  canChooseTeam: boolean
  pending: boolean
  disabled: boolean
}>()

const emit = defineEmits<{
  'activate': [id: string | null]
  'inspect': [candidateId: string]
  'manual': []
  'closeNone': [id: string]
  'update:servingTeam': [team: Team]
}>()

const { t } = useI18n()

function fmt(ms: number): string {
  const total = Math.floor(ms / 1000)
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`
}
</script>

<template>
  <section
    class="suspicion-panel"
    data-testid="suspicion-panel"
  >
    <header class="panel-head">
      <h3>{{ t('review.gap.heading') }}</h3>
      <span
        v-if="unresolved.length"
        class="unresolved"
        data-testid="unresolved-count"
      >{{ t('review.gap.unresolved', { n: unresolved.length }) }}</span>
    </header>

    <template v-if="active">
      <p
        class="reason"
        data-testid="suspicion-reason"
      >
        {{ t(active.reason.key, active.reason.params) }}
      </p>
      <p
        class="range"
        data-testid="suspicion-range"
      >
        {{ t('review.gap.range', { from: fmt(active.fromMs), to: fmt(active.toMs) }) }}
      </p>

      <template v-if="candidates.length">
        <p class="label">
          {{ t('review.gap.candidates', { n: candidates.length }) }}
        </p>
        <ul class="cands">
          <li
            v-for="c in candidates"
            :key="c.id"
            data-testid="range-candidate"
          >
            <span class="time">{{ fmt(toPlayback(c.startMs)) }}</span>
            <span class="slot">{{ c.slot }}</span>
            <UBadge
              v-if="c.tier === 'low'"
              size="xs"
              color="neutral"
              variant="subtle"
            >
              {{ t('review.gap.low') }}
            </UBadge>
            <small v-if="c.score != null">{{ Math.round(c.score * 100) }}%</small>
            <UButton
              size="xs"
              variant="outline"
              :disabled="pending"
              data-testid="inspect"
              @click="emit('inspect', c.id)"
            >
              {{ t('review.gap.inspect') }}
            </UButton>
          </li>
        </ul>
      </template>
      <p
        v-else
        class="hint"
        data-testid="no-range-candidates"
      >
        {{ t('review.gap.noCandidates') }}
      </p>

      <div class="manual">
        <p class="hint">
          {{ t('review.gap.manualHint') }}
        </p>
        <div class="choice">
          <UButton
            v-for="team in (['A', 'B'] as Team[])"
            :key="team"
            size="xs"
            :variant="servingTeam === team ? 'solid' : 'outline'"
            :disabled="!canChooseTeam"
            :data-testid="`manual-team-${team}`"
            @click="emit('update:servingTeam', team)"
          >
            {{ t(`record.team.${team}`) }}
          </UButton>
          <UButton
            size="sm"
            color="primary"
            icon="i-lucide-plus"
            :disabled="disabled || pending"
            data-testid="manual-add"
            @click="emit('manual')"
          >
            {{ t('review.gap.manual') }} <kbd>M</kbd>
          </UButton>
        </div>
      </div>

      <div class="actions">
        <UButton
          size="sm"
          variant="outline"
          color="neutral"
          icon="i-lucide-check"
          :disabled="pending"
          data-testid="close-none"
          @click="emit('closeNone', active.id)"
        >
          {{ t('review.gap.closeNone') }} <kbd>N</kbd>
        </UButton>
        <UButton
          size="sm"
          variant="ghost"
          data-testid="deactivate"
          @click="emit('activate', null)"
        >
          {{ t('review.gap.deactivate') }}
        </UButton>
      </div>
    </template>

    <ul
      v-else-if="unresolved.length"
      class="list"
    >
      <li
        v-for="s in unresolved"
        :key="s.id"
        data-testid="unresolved-item"
      >
        <span>{{ fmt(s.fromMs) }} 〜 {{ fmt(s.toMs) }}</span>
        <small>{{ t(s.reason.key, s.reason.params) }}</small>
        <UButton
          size="xs"
          variant="ghost"
          @click="emit('activate', s.id)"
        >
          {{ t('review.count.openRange') }}
        </UButton>
      </li>
    </ul>
  </section>
</template>

<style scoped>
.suspicion-panel { display: flex; flex-direction: column; gap: 0.5rem; padding: 0.75rem; border: 1px solid var(--ui-color-warning-400, #f59e0b); border-radius: 0.5rem; }
.panel-head { display: flex; justify-content: space-between; align-items: baseline; }
.panel-head h3 { font-weight: 600; }
.unresolved, .hint, .label, small { font-size: 0.75rem; color: var(--ui-text-muted); }
.reason { font-size: 0.875rem; }
.range { font-variant-numeric: tabular-nums; font-size: 0.875rem; }
.cands, .list { display: flex; flex-direction: column; gap: 0.25rem; }
.cands li, .list li { display: flex; align-items: center; gap: 0.5rem; flex-wrap: wrap; }
.time { font-variant-numeric: tabular-nums; }
.choice, .actions { display: flex; gap: 0.5rem; flex-wrap: wrap; align-items: center; }
.manual { display: flex; flex-direction: column; gap: 0.25rem; }
kbd { font-size: 0.7rem; padding: 0 0.25rem; border: 1px solid var(--ui-border); border-radius: 0.25rem; margin-left: 0.25rem; }
</style>
