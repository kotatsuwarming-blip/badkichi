<script setup lang="ts">
/**
 * ReviewCandidateCard — ラリー確認の 1 候補の表示と操作 (serve-start-assist REQ-003 / 004 / 005 / 101 / 102 / 107 / 108、NFR-202)
 * 予測 (rule-engine) と検出 (スロット → チーム・左右) を並べ、食い違いを強調する。操作はボタンとキー (NFR-201、キーは親で捕まえる)。
 * 抜けの疑い (SSA-3): 間隔の理由、同じ構え、「抜けを探す」。区間の中身は ReviewSuspicionPanel。
 * 質問は常に 1 つ (REQ-115 / 116、SSA-14 #369): 段階 1 抜け → 段階 2 左右・サーブ側 → 段階 3 レット。順序は stages.ts
 */
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import type { Team, PlayerId } from '~/utils/rule-engine/types'
import type { ReviewCandidate } from '~/utils/serve-assist/queue'
import type { TeamSide, ServeMismatch } from '~/utils/serve-assist/slot'
import type { GapMeasure } from '~/utils/serve-assist/gaps'
import type { ReviewStage } from '~/utils/serve-assist/stages'

const props = defineProps<{
  candidate: ReviewCandidate
  remaining: number
  detected: TeamSide | null
  expected: TeamSide | null
  mismatch: ServeMismatch
  servingTeam: Team | null
  canChooseTeam: boolean
  override: boolean
  playbackMs: number | null
  candidatePlaybackMs: number | null
  serverName: string
  receiverName: string
  names: Record<PlayerId, string>
  pending: boolean
  canUndo: boolean
  disabled: boolean
  /** 直前の確定サーブからの間隔 (SSA-3) */
  gap: GapMeasure | null
  intervalNote: boolean
  /** いま出す質問 (REQ-115) */
  stage: ReviewStage
  /** 疑い区間から選んだ候補を見ている */
  pinned: boolean
}>()

const emit = defineEmits<{
  'confirm': []
  'let': []
  'reject': []
  'undo': []
  'replay': []
  'still': []
  'nudge': [deltaMs: number]
  'resetTime': []
  'update:servingTeam': [team: Team]
  'update:override': [value: boolean]
  'findGap': []
  'answerNoGap': []
  'answerMismatch': [detectionRight: boolean]
}>()

const { t } = useI18n()

const movedMs = computed(() => (props.playbackMs != null && props.candidatePlaybackMs != null) ? props.playbackMs - props.candidatePlaybackMs : 0)

function fmt(ms: number | null): string {
  if (ms == null) return '-'
  const total = Math.floor(ms / 1000)
  const m = Math.floor(total / 60)
  const s = total % 60
  const frac = Math.floor((ms % 1000) / 10)
  return `${m}:${String(s).padStart(2, '0')}.${String(frac).padStart(2, '0')}`
}
/** 段階 1 の理由 (NFR-202)。重なった疑いを 1 行に */
const gapReasonText = computed(() => {
  if (props.stage.kind !== 'gap') return ''
  const parts: string[] = []
  for (const r of props.stage.reasons) {
    if (r === 'interval') {
      if (props.gap) parts.push(t(props.gap.basis === 'end' ? 'review.gap.reason.intervalEnd' : 'review.gap.reason.interval', { sec: Math.round(props.gap.gapMs / 1000), expected: Math.round(props.gap.expectedMs / 1000) }))
    } else {
      parts.push(t(`review.stage.reason.${r}`))
    }
  }
  return parts.join(t('review.stage.reason.sep'))
})
function teamSide(ts: TeamSide | null): string {
  if (!ts) return '-'
  return `${t(`record.team.${ts.team}`)} ${t(`review.side.${ts.side}`)}`
}
</script>

<template>
  <section
    class="candidate-card"
    data-testid="candidate-card"
  >
    <header class="card-head">
      <h2>{{ t('review.candidate.heading') }} <span class="time">{{ fmt(candidatePlaybackMs) }}</span></h2>
      <span
        class="remaining"
        data-testid="remaining"
      >{{ t('review.remaining', { n: remaining }) }}</span>
    </header>

    <dl class="facts">
      <dt>{{ t('review.candidate.decisionTime') }}</dt>
      <dd data-testid="decision-time">
        {{ fmt(playbackMs) }}
        <small
          v-if="movedMs !== 0"
          data-testid="moved"
        >({{ t('review.candidate.moved', { ms: movedMs > 0 ? `+${movedMs}` : movedMs }) }})</small>
      </dd>
      <dt>{{ t('review.candidate.detected') }}</dt>
      <dd
        :class="{ mismatch: mismatch !== 'none' }"
        data-testid="detected"
      >
        {{ teamSide(detected) }}
        <small v-if="candidate.score != null">({{ t('review.candidate.score') }} {{ Math.round(candidate.score * 100) }}%)</small>
      </dd>
      <dt>{{ t('review.candidate.expected') }}</dt>
      <dd data-testid="expected">
        {{ teamSide(expected) }}
        <small>{{ t('review.candidate.serverReceiver', { server: serverName, receiver: receiverName }) }}</small>
      </dd>
    </dl>

    <p
      v-if="pinned"
      class="pinned-note"
      data-testid="pinned"
    >
      {{ t('review.gap.pinned') }}
      <UBadge
        v-if="candidate.tier === 'low'"
        size="xs"
        color="neutral"
        variant="subtle"
      >
        {{ t('review.gap.low') }}
      </UBadge>
    </p>

    <!-- 質問は常に 1 つ (REQ-115 / 116、SSA-14 #369)。答えなくても下の主な操作で確定できる -->
    <div
      v-if="stage.kind === 'gap'"
      class="question"
      data-testid="stage-gap"
    >
      <p class="question-title">
        {{ t('review.stage.gap.question') }}
      </p>
      <p
        v-if="gapReasonText"
        class="question-reason"
        data-testid="stage-reason"
      >
        {{ gapReasonText }}
      </p>
      <div class="choice">
        <UButton
          size="sm"
          color="warning"
          :variant="stage.defaultAnswer === 'look' ? 'solid' : 'outline'"
          icon="i-lucide-search"
          :disabled="!gap"
          data-testid="stage-look"
          @click="emit('findGap')"
        >
          {{ t('review.stage.gap.look') }} <kbd>G</kbd>
          <small v-if="stage.defaultAnswer === 'look'">({{ t('review.stage.default') }})</small>
        </UButton>
        <UButton
          size="sm"
          :variant="stage.defaultAnswer === 'none' ? 'solid' : 'outline'"
          data-testid="stage-no-gap"
          @click="emit('answerNoGap')"
        >
          {{ t('review.stage.gap.none') }} <kbd>N</kbd>
          <small v-if="stage.defaultAnswer === 'none'">({{ t('review.stage.default') }})</small>
        </UButton>
      </div>
    </div>
    <div
      v-else-if="stage.kind === 'mismatch' && stage.mismatch === 'side'"
      class="question"
      data-testid="stage-side"
    >
      <p class="question-title">
        {{ t('review.stage.side.question', { expected: teamSide(expected), detected: teamSide(detected) }) }}
      </p>
      <div class="choice">
        <UButton
          size="sm"
          :variant="override ? 'outline' : 'solid'"
          data-testid="prediction-right"
          @click="emit('answerMismatch', false)"
        >
          {{ t('review.mismatch.predictionRight') }} <kbd>1</kbd>
        </UButton>
        <UButton
          size="sm"
          :variant="override ? 'solid' : 'outline'"
          data-testid="detection-right"
          @click="emit('answerMismatch', true)"
        >
          {{ t('review.mismatch.detectionRight') }} <kbd>2</kbd>
        </UButton>
      </div>
    </div>
    <div
      v-else-if="stage.kind === 'mismatch'"
      class="question"
      data-testid="stage-team"
    >
      <p class="question-title">
        {{ t('review.stage.team.question') }}
      </p>
      <p class="question-reason">
        {{ t('review.mismatch.team') }}
      </p>
    </div>
    <div
      v-else-if="stage.kind === 'let'"
      class="question"
      data-testid="stage-let"
    >
      <p class="question-title">
        {{ t('review.stage.let.note') }}
      </p>
    </div>
    <p
      v-else-if="intervalNote && gap"
      class="interval-note"
      data-testid="interval-note"
    >
      {{ t('review.gap.intervalNote', { sec: Math.round(gap.gapMs / 1000) }) }}
    </p>

    <div class="team-choice">
      <span class="label">{{ t('review.servingTeam.label') }}</span>
      <div class="choice">
        <UButton
          v-for="team in (['A', 'B'] as Team[])"
          :key="team"
          size="sm"
          :variant="servingTeam === team ? 'solid' : 'outline'"
          :disabled="!canChooseTeam"
          :data-testid="`team-${team}`"
          @click="emit('update:servingTeam', team)"
        >
          {{ t(`record.team.${team}`) }}
        </UButton>
      </div>
      <small
        v-if="!canChooseTeam"
        data-testid="team-locked"
      >{{ t('review.servingTeam.locked') }}</small>
    </div>

    <div class="frame-controls">
      <UButton
        size="xs"
        variant="ghost"
        icon="i-lucide-chevron-left"
        :title="t('review.buttons.prevFrame')"
        data-testid="prev-frame"
        @click="emit('nudge', -33)"
      />
      <UButton
        size="xs"
        variant="ghost"
        icon="i-lucide-chevron-right"
        :title="t('review.buttons.nextFrame')"
        data-testid="next-frame"
        @click="emit('nudge', 33)"
      />
      <UButton
        size="xs"
        variant="ghost"
        icon="i-lucide-rotate-ccw"
        :disabled="movedMs === 0"
        data-testid="reset-time"
        @click="emit('resetTime')"
      >
        {{ t('review.buttons.resetTime') }}
      </UButton>
      <UButton
        size="xs"
        variant="ghost"
        icon="i-lucide-repeat"
        data-testid="replay"
        @click="emit('replay')"
      >
        {{ t('review.buttons.replay') }}
      </UButton>
      <UButton
        size="xs"
        variant="ghost"
        icon="i-lucide-image"
        data-testid="still"
        @click="emit('still')"
      >
        {{ t('review.buttons.still') }}
      </UButton>
    </div>

    <div class="actions">
      <!-- 段階 3 (REQ-115-4): 主な操作が「レットとして確定」に変わる。質問が出ている間の Enter は既定の答え、Shift+Enter はいつでもサーブとして確定 (REQ-116) -->
      <template v-if="stage.kind === 'let'">
        <UButton
          color="primary"
          icon="i-lucide-redo-dot"
          :disabled="disabled || pending"
          :loading="pending"
          data-testid="let"
          @click="emit('let')"
        >
          {{ t('review.stage.let.confirmLet') }} <kbd>Enter</kbd>
        </UButton>
        <UButton
          color="neutral"
          variant="outline"
          icon="i-lucide-check"
          :disabled="disabled || pending"
          data-testid="confirm"
          @click="emit('confirm')"
        >
          {{ t('review.stage.let.confirmServe') }} <kbd>Shift+Enter</kbd>
        </UButton>
      </template>
      <template v-else>
        <UButton
          color="primary"
          icon="i-lucide-check"
          :disabled="disabled || pending"
          :loading="pending"
          data-testid="confirm"
          @click="emit('confirm')"
        >
          {{ t('review.buttons.confirm') }} <kbd>{{ stage.kind === 'none' ? 'Enter' : 'Shift+Enter' }}</kbd>
        </UButton>
        <UButton
          color="neutral"
          variant="outline"
          icon="i-lucide-redo-dot"
          :disabled="disabled || pending"
          data-testid="let"
          @click="emit('let')"
        >
          {{ t('review.buttons.let') }} <kbd>C</kbd>
        </UButton>
      </template>
      <UButton
        color="error"
        variant="outline"
        icon="i-lucide-x"
        :disabled="disabled || pending"
        data-testid="reject"
        @click="emit('reject')"
      >
        {{ t('review.buttons.reject') }} <kbd>X</kbd>
      </UButton>
      <UButton
        color="neutral"
        variant="ghost"
        icon="i-lucide-undo-2"
        :disabled="!canUndo || pending"
        data-testid="undo"
        @click="emit('undo')"
      >
        {{ t('review.buttons.undo') }} <kbd>⌫</kbd>
      </UButton>
    </div>
    <p class="hint">
      {{ t('review.candidate.stillHint') }}
    </p>
  </section>
</template>

<style scoped>
.candidate-card { display: flex; flex-direction: column; gap: 0.75rem; padding: 1rem; border: 1px solid var(--ui-border); border-radius: 0.5rem; }
.card-head { display: flex; align-items: baseline; justify-content: space-between; }
.card-head h2 { font-weight: 600; }
.time { font-variant-numeric: tabular-nums; margin-left: 0.5rem; }
.remaining { color: var(--ui-text-muted); font-size: 0.875rem; }
.facts { display: grid; grid-template-columns: auto 1fr; gap: 0.25rem 0.75rem; }
.facts dt { color: var(--ui-text-muted); }
.facts dd.mismatch { color: var(--ui-color-warning-600, #b45309); font-weight: 600; }
.mismatch-note { color: var(--ui-color-warning-600, #b45309); font-size: 0.875rem; }
.interval-note, .pinned-note { font-size: 0.75rem; color: var(--ui-text-muted); }
.question { display: flex; flex-direction: column; gap: 0.375rem; padding: 0.5rem 0.75rem; border-left: 3px solid var(--ui-color-warning-500, #f59e0b); background: var(--ui-bg-elevated); border-radius: 0.25rem; }
.question-title { font-weight: 600; }
.question-reason { font-size: 0.8125rem; color: var(--ui-text-muted); }
.choice { display: flex; gap: 0.5rem; flex-wrap: wrap; }
.team-choice { display: flex; flex-direction: column; gap: 0.25rem; }
.team-choice .label { font-size: 0.875rem; color: var(--ui-text-muted); }
.frame-controls { display: flex; gap: 0.25rem; flex-wrap: wrap; align-items: center; }
.actions { display: flex; gap: 0.5rem; flex-wrap: wrap; }
kbd { font-size: 0.7rem; padding: 0 0.25rem; border: 1px solid var(--ui-border); border-radius: 0.25rem; margin-left: 0.25rem; }
.hint { font-size: 0.75rem; color: var(--ui-text-muted); }
</style>
