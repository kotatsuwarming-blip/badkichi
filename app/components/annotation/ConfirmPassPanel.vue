<script setup lang="ts">
/**
 * 【機能概要】: 確認モードの入力パネル (ADL-3 #114、REQ-010 / 012 / 013 / 014 / 015)。
 *   ラリーの全項目 (ラリー属性 + ショット列 + 行の無い候補) を記録 (行の値、無ければ人の判断の値)・AI の予測・状態・確信度つきで一覧し、
 *   焦点の項目に応じた訂正の手段 (キー / フレーム送り / コート図) と、一括確認・一括却下・キー一覧を出す。
 *   操作の本体は useConfirmPass。動画は page。
 */
import { computed, nextTick, ref, watch } from 'vue'
import type { AnnotationRosterEntry, CourtPoint } from '~/types/shot-annotation'
import type { UseConfirmPassReturn } from '~/composables/useConfirmPass'
import type { DraftField, FocusTarget, HitterChoice, ShotTypeChoice } from '~/utils/ai-draft/confirm'
import { scrollFieldIntoView } from '~/utils/annotation/scroll-into-view'
import { CONFIRM_PASSES, draftShotOrdinal, hitterChoices as hitterChoicesOf, scalarOf, shotTypeChoices as shotTypeChoicesOf } from '~/utils/ai-draft/confirm'

const props = defineProps<{
  confirm: UseConfirmPassReturn
  roster: AnnotationRosterEntry[]
  /** 作り直し (shots_refine、ADL-21b #426) の状態: 最新のジョブの status (無ければ none) と起動中か */
  refine?: { status: 'none' | 'queued' | 'running' | 'done' | 'failed', pending: boolean }
}>()

const emit = defineEmits<{
  /** 却下後に既存の決まり方パスへ (REQ-012) */
  goQuick: [rallyId: string]
  /** 動画の現在のフレームにショットを足す (段 2 / 全部。REQ-037 の手動追加、ADL-22 #432) */
  addShot: []
  undoReject: []
  /** 段 3: 焦点のショットの打球窓 (直前の打 〜 打球の後) をもう一度流す (ADL-27 #444) */
  replay: []
  /** 作り直し (段 2 の出口、REQ-039): いまのラリーのセットで shots_refine を起こす */
  refine: [setId: string]
}>()

const refineStatus = computed(() => props.refine?.status ?? 'none')
const refineBusy = computed(() => (props.refine?.pending ?? false) || refineStatus.value === 'queued' || refineStatus.value === 'running')

const { t, te } = useI18n()
const showKeys = ref(false)
/** 項目名。訳が無い項目 (将来の field) はそのまま出す */
/** ショット列の見出し。軌跡のヒント (ML-16 #435) は時刻で示す (打順は持たない) */
function groupLabel(g: { kind: 'shot' | 'candidate', shotNumber: number, hint?: boolean, fields: Array<{ predicted: unknown }> }): string {
  if (g.hint) {
    const v = scalarOf(g.fields[0]?.predicted)
    return t('annotation.confirm.hintGroup', { t: typeof v === 'number' ? (v / 1000).toFixed(2) : '?' })
  }
  return g.kind === 'shot' ? t('annotation.confirm.shot', { n: g.shotNumber }) : t('annotation.confirm.candidate', { n: g.shotNumber })
}
const fieldLabel = (field: string): string => (te(`annotation.confirm.field.${field}`) ? t(`annotation.confirm.field.${field}`) : field)

const nameOf = computed(() => new Map(props.roster.map(p => [p.playerId, p.name])))

function display(value: unknown, field: string): string {
  const s = scalarOf(value)
  if (s === null) return '—'
  if (field === 'hit_player_id' || field === 'server_player_id') return nameOf.value.get(String(s)) ?? String(s)
  if ((field === 'timestamp_ms' || field === 'start_ms' || field === 'end_ms') && typeof s === 'number') return `${(s / 1000).toFixed(2)} s`
  return String(s)
}

function scoreLabel(f: DraftField): string {
  return f.score === null ? t('annotation.confirm.scoreUnknown') : `${Math.round(f.score * 100)}%`
}

/** 焦点が動いたら、その行を見える位置へ (ADL-18 #367)。描画後に引くので nextTick */
const panelRoot = ref<HTMLElement | null>(null)
watch(() => props.confirm.focused.value, async (f) => {
  if (!f) return
  await nextTick()
  scrollFieldIntoView(panelRoot.value, f)
})

function isFocused(target: FocusTarget): boolean {
  const f = props.confirm.focused.value
  return !!f && f.targetType === target.targetType && f.targetId === target.targetId && f.field === target.field
}

function indexOfTarget(target: FocusTarget): number {
  return props.confirm.targets.value.findIndex(x => x.targetType === target.targetType && x.targetId === target.targetId && x.field === target.field)
}

const focusedKind = computed<'type' | 'hitter' | 'reason' | 'frame' | 'court' | null>(() => {
  const f = props.confirm.focused.value
  if (!f) return null
  if (f.field === 'shot_type') return 'type'
  if (f.field === 'hit_player_id') return 'hitter'
  if (f.field === 'end_reason') return 'reason'
  if (f.field === 'timestamp_ms' || f.field === 'start_ms' || f.field === 'end_ms') return 'frame'
  if (f.field === 'hit' || f.field === 'land') return 'court'
  return null
})

/**
 * 「記録」の列 (ADL-13 #325): rallies / shots の行の値。行や列が無い項目 (候補、終了時刻) は人の判断の値 (確認・訂正) を出す。
 * 「予測」の列は AI の予測値だけで、訂正しても変えない (作者の指摘 2026-12-27)
 */
function recordedOf(f: DraftField, shotNumber: number | null): string | number | null {
  if (f.state === 'server') return scalarOf(f.resolved) // 1 打目の打者はサーバーで埋める (ADL-17 #357)
  const cur = props.confirm.currentValueOf({ targetType: f.targetType, targetId: f.targetId, field: f.field, shotNumber })
  if (cur !== null) return cur
  return (f.state === 'corrected' || f.state === 'confirmed') ? scalarOf(f.resolved) : null
}

/** 打者の二択 (1 / 2) に名前 (ADL-13 #325)、サーブ時点のコート位置と AI の予測の印 (ADL-16 #349) を添える */
const hitterChoices = computed(() => {
  const f = props.confirm.focused.value
  const rally = props.confirm.currentRally.value
  if (!f || f.field !== 'hit_player_id' || f.shotNumber === null || !rally) return []
  const predicted = scalarOf(props.confirm.focusedField.value?.predicted)
  // 何打目かは生きているショットの並び順 (ADL-34 #469: 却下で番号に穴が空いても 2 打目はレシーブ側)
  const ordinal = draftShotOrdinal(props.confirm.currentDraft.value, f) ?? f.shotNumber
  return hitterChoicesOf(props.roster, rally, ordinal, predicted === null ? null : String(predicted))
})
/** 「1: 名前 (奥・左) ★AI」 */
function choiceLabel(c: HitterChoice): string {
  const slot = c.slot ? ` (${t(`annotation.confirm.slotName.${c.slot}`)})` : ''
  const mark = c.predicted ? ` ${t('annotation.confirm.predictedMark')}` : ''
  return `${c.key}: ${c.name}${slot}${mark}`
}

/** 球種の候補 3 つ (VAJ-7c #415)。予測が候補形のときだけ。キーは種別パスと同じ (候補外のキーも今までどおり通る) */
const shotTypeChoices = computed<ShotTypeChoice[]>(() => {
  const f = props.confirm.focused.value
  if (!f || f.field !== 'shot_type' || f.shotNumber === null) return []
  return shotTypeChoicesOf(props.confirm.focusedField.value?.predicted, draftShotOrdinal(props.confirm.currentDraft.value, f) ?? f.shotNumber)
})
/** 「2: スマッシュ 64% ★AI」 */
function typeChoiceLabel(c: ShotTypeChoice): string {
  const key = c.key ? `${c.key}: ` : ''
  const mark = c.top ? ` ${t('annotation.confirm.predictedMark')}` : ''
  return `${key}${t(`annotation.shotType.${c.type}`)} ${Math.round(c.score * 100)}%${mark}`
}

const courtMarker = computed<CourtPoint | null>(() => {
  const f = props.confirm.focusedField.value
  const v = f?.resolved ?? f?.predicted
  if (v && typeof v === 'object' && 'x' in v && 'y' in v) {
    const c = v as { x: number, y: number }
    return { x: c.x, y: c.y }
  }
  return null
})

const stateColor: Record<string, 'neutral' | 'success' | 'info' | 'warning'> = {
  draft: 'neutral', confirmed: 'success', corrected: 'info', rejected: 'warning', manual: 'neutral', server: 'neutral'
}
</script>

<template>
  <div
    ref="panelRoot"
    class="space-y-3"
    data-testid="confirm-pass-panel"
  >
    <!-- 下書きなし (AC-017) -->
    <UAlert
      v-if="confirm.loaded.value && !confirm.hasDrafts.value"
      color="neutral"
      variant="subtle"
      icon="i-lucide-info"
      :title="t('annotation.confirm.noDrafts')"
    />
    <div
      v-else-if="!confirm.loaded.value"
      class="text-sm text-neutral-500"
    >
      {{ t('annotation.confirm.loading') }}
    </div>

    <template v-else-if="confirm.currentRally.value">
      <!-- 段 (ADL-21a #425、REQ-036): 1 ラリー / 2 時刻 / 3 球種 / 全部。[ ] でも切り替える -->
      <div
        class="flex flex-wrap items-center gap-1 text-xs"
        data-testid="pass-selector"
      >
        <span class="opacity-60">{{ t('annotation.confirm.passLabel') }}</span>
        <UButton
          v-for="p in CONFIRM_PASSES"
          :key="p"
          size="xs"
          :variant="confirm.pass.value === p ? 'solid' : 'ghost'"
          :color="confirm.pass.value === p ? 'primary' : 'neutral'"
          :data-testid="`pass-${p}`"
          @click="confirm.setPass(p)"
        >
          {{ t(`annotation.confirm.pass.${p}`) }}
        </UButton>
        <span class="opacity-60">([ ])</span>
        <UButton
          v-if="confirm.canAddShot.value"
          size="xs"
          variant="outline"
          icon="i-lucide-plus"
          :disabled="confirm.pending.value"
          :title="t('annotation.confirm.addShotHint')"
          data-testid="add-shot"
          @click="emit('addShot')"
        >
          {{ t('annotation.confirm.addShot') }} (A)
        </UButton>
        <UButton
          v-if="confirm.pass.value === 'time' || confirm.pass.value === 'type'"
          size="xs"
          variant="outline"
          icon="i-lucide-refresh-cw"
          :loading="refineBusy"
          :disabled="refineBusy || !confirm.currentRally.value"
          :title="t('annotation.confirm.refineHint')"
          data-testid="refine"
          @click="emit('refine', confirm.currentRally.value!.setId)"
        >
          {{ refineStatus === 'queued' || refineStatus === 'running' ? t('annotation.confirm.refineRunning') : t('annotation.confirm.refine') }}
        </UButton>
        <span
          v-if="confirm.pass.value === 'type' && refineStatus !== 'done'"
          class="text-warning-600 dark:text-warning-400"
          data-testid="refine-before"
        >{{ t('annotation.confirm.refineBefore') }}</span>
      </div>

      <!-- ラリーの見出し -->
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="font-medium">
          {{ t('annotation.confirm.rally', { set: confirm.currentRally.value.setNumber, rally: confirm.currentRally.value.rallyNumber }) }}
        </div>
        <div class="flex items-center gap-2 text-xs">
          <UBadge
            v-if="confirm.currentDraft.value && confirm.pass.value !== 'all'"
            :color="confirm.passUnconfirmed.value === 0 ? 'success' : 'primary'"
            variant="subtle"
            data-testid="pass-unconfirmed"
          >
            {{ confirm.passUnconfirmed.value === 0 ? t('annotation.confirm.passDone') : t('annotation.confirm.passUnconfirmed', { n: confirm.passUnconfirmed.value }) }}
          </UBadge>
          <UBadge
            v-if="confirm.currentDraft.value"
            :color="confirm.currentDraft.value.unconfirmed === 0 ? 'success' : 'neutral'"
            variant="subtle"
          >
            {{ confirm.currentDraft.value.unconfirmed === 0 ? t('annotation.confirm.allConfirmed') : t('annotation.confirm.unconfirmed', { n: confirm.currentDraft.value.unconfirmed }) }}
          </UBadge>
          <UBadge
            v-if="confirm.currentDraft.value && confirm.currentDraft.value.low > 0"
            color="warning"
            variant="subtle"
          >
            {{ t('annotation.confirm.lowCount', { n: confirm.currentDraft.value.low }) }}
          </UBadge>
          <span class="opacity-60">{{ t('annotation.confirm.leadTime', { s: Math.round(confirm.elapsedMs.value / 1000) }) }}</span>
        </div>
      </div>

      <!-- 一括操作 (REQ-011 / 012) -->
      <div class="flex flex-wrap items-center gap-2">
        <UButton
          size="sm"
          icon="i-lucide-check-check"
          :disabled="confirm.pending.value || !confirm.currentDraft.value"
          data-testid="confirm-all"
          @click="confirm.confirmCurrent()"
        >
          {{ confirm.pass.value === 'time' ? t('annotation.confirm.confirmTimes') : confirm.pass.value === 'rally' ? t('annotation.confirm.confirmRallyFields') : t('annotation.confirm.confirmAll') }} (Enter)
        </UButton>
        <UButton
          size="sm"
          color="warning"
          variant="outline"
          icon="i-lucide-x"
          :disabled="confirm.pending.value || !confirm.currentDraft.value"
          data-testid="reject-all"
          @click="confirm.rejectCurrent()"
        >
          {{ t('annotation.confirm.rejectAll') }} (X)
        </UButton>
        <UButton
          size="sm"
          variant="ghost"
          icon="i-lucide-chevron-left"
          @click="confirm.prevRally()"
        >
          {{ t('annotation.confirm.prevRally') }} (B)
        </UButton>
        <UButton
          size="sm"
          variant="ghost"
          trailing-icon="i-lucide-chevron-right"
          @click="confirm.nextRally()"
        >
          {{ t('annotation.confirm.nextRally') }} (N)
        </UButton>
        <UButton
          size="sm"
          variant="ghost"
          icon="i-lucide-alert-triangle"
          :disabled="!confirm.currentDraft.value || confirm.currentDraft.value.low === 0"
          @click="confirm.focusNextLow()"
        >
          {{ t('annotation.confirm.nextLow') }} (Tab)
        </UButton>
      </div>

      <UAlert
        v-if="confirm.justRejected.value"
        color="warning"
        variant="subtle"
        icon="i-lucide-undo-2"
        :title="t('annotation.confirm.rejected')"
      >
        <template #actions>
          <UButton
            size="sm"
            @click="emit('goQuick', confirm.currentRally.value!.id)"
          >
            {{ t('annotation.confirm.goQuick') }}
          </UButton>
        </template>
      </UAlert>

      <UAlert
        v-if="confirm.error.value"
        color="error"
        variant="subtle"
        icon="i-lucide-alert-circle"
        :title="t('annotation.confirm.error')"
        :description="confirm.error.value"
      />

      <!-- 項目の一覧 (REQ-010): ラリー属性 → ショット列 -->
      <div
        v-if="confirm.currentDraft.value"
        class="space-y-2 text-sm"
      >
        <template
          v-for="group in [{ key: 'rally', label: t('annotation.confirm.rallyFields'), fields: confirm.currentDraft.value.rallyFields, shotNumber: null as number | null }, ...confirm.currentDraft.value.shots.map(g => ({ key: g.targetId, label: groupLabel(g), fields: g.fields, shotNumber: g.shotNumber as number | null }))]"
          :key="group.key"
        >
          <div
            v-if="group.fields.length > 0"
            class="rounded border border-neutral-200 dark:border-neutral-800"
          >
            <div class="border-b border-neutral-200 px-2 py-1 text-xs font-medium opacity-80 dark:border-neutral-800">
              {{ group.label }}
            </div>
            <button
              v-for="f in group.fields"
              :key="f.field"
              type="button"
              class="flex w-full items-center gap-2 px-2 py-1 text-left hover:bg-neutral-100 dark:hover:bg-neutral-900"
              :class="[
                isFocused({ targetType: f.targetType, targetId: f.targetId, field: f.field, shotNumber: group.shotNumber }) ? 'bg-primary-50 ring-1 ring-primary-400 dark:bg-primary-950' : '',
                f.low ? 'border-l-4 border-warning-400' : 'border-l-4 border-transparent'
              ]"
              :data-testid="`field-${f.targetId}-${f.field}`"
              @click="confirm.focusAt(indexOfTarget({ targetType: f.targetType, targetId: f.targetId, field: f.field, shotNumber: group.shotNumber }))"
            >
              <span class="w-20 shrink-0 text-xs opacity-70">{{ fieldLabel(f.field) }}</span>
              <span class="flex-1 truncate">
                <span class="opacity-60">{{ t('annotation.confirm.recorded') }}:</span>
                {{ display(recordedOf(f, group.shotNumber), f.field) }}
              </span>
              <span class="flex-1 truncate">
                <span class="opacity-60">{{ t('annotation.confirm.predicted') }}:</span>
                {{ display(f.predicted, f.field) }}
              </span>
              <UBadge
                v-if="f.serverMismatch"
                color="warning"
                variant="soft"
                size="sm"
                data-testid="server-mismatch"
              >
                {{ t('annotation.confirm.serverMismatch') }}
              </UBadge>
              <UBadge
                v-if="f.state !== 'manual' && f.state !== 'server'"
                :color="f.low ? 'warning' : 'neutral'"
                variant="subtle"
                size="sm"
                :title="t('annotation.confirm.score')"
              >
                {{ scoreLabel(f) }}
              </UBadge>
              <UBadge
                :color="stateColor[f.state] ?? 'neutral'"
                variant="soft"
                size="sm"
              >
                {{ t(`annotation.confirm.state.${f.state}`) }}
              </UBadge>
            </button>
          </div>
        </template>
      </div>

      <!-- 焦点がショット (行も候補も) のとき: ショット単位の却下 (ADL-7 #296、REQ-005 追補。行は論理削除 + 元候補の却下、ADL-23 #434) -->
      <!-- 却下の取り消し (ADL-25 #439): 焦点が却下済みならその候補、そうでなければ直前の − / X を戻す -->
      <div
        v-if="confirm.canUndoReject.value"
        class="flex flex-wrap items-center gap-2 rounded border border-dashed border-neutral-300 p-2 text-sm dark:border-neutral-700"
        data-testid="undo-reject-box"
      >
        <span class="text-xs opacity-80">{{ confirm.focusedField.value?.state === 'rejected' ? t('annotation.confirm.undoRejectFocusedHint') : t('annotation.confirm.undoRejectLastHint') }}</span>
        <UButton
          size="xs"
          color="neutral"
          variant="soft"
          icon="i-lucide-undo-2"
          data-testid="undo-reject"
          :disabled="confirm.pending.value"
          @click="emit('undoReject')"
        >
          {{ t('annotation.confirm.undoReject') }} (Backspace)
        </UButton>
      </div>
      <div
        v-if="confirm.canRejectCandidate.value"
        class="flex flex-wrap items-center gap-2 rounded border border-dashed border-warning-300 p-2 text-sm dark:border-warning-700"
        data-testid="candidate-reject-box"
      >
        <span class="text-xs opacity-80">{{ t('annotation.confirm.candidateHint') }}</span>
        <UButton
          size="xs"
          color="warning"
          variant="outline"
          icon="i-lucide-minus"
          :disabled="confirm.pending.value"
          data-testid="reject-candidate"
          @click="confirm.rejectCandidate(false)"
        >
          {{ t('annotation.confirm.rejectCandidate') }} (-)
        </UButton>
        <UButton
          size="xs"
          color="warning"
          variant="outline"
          icon="i-lucide-scissors-line-dashed"
          :disabled="confirm.pending.value"
          data-testid="reject-candidates-after"
          @click="confirm.rejectCandidate(true)"
        >
          {{ t('annotation.confirm.rejectCandidatesAfter') }} (Shift + -)
        </UButton>
      </div>

      <!-- 焦点の項目の訂正手段 (REQ-013) -->
      <div
        v-if="focusedKind"
        class="rounded border border-dashed border-neutral-300 p-2 text-sm dark:border-neutral-700"
        data-testid="correction-box"
      >
        <template v-if="focusedKind === 'type'">
          <div class="flex flex-wrap items-center gap-2">
            <span>{{ t('annotation.confirm.typeHint') }}</span>
            <UButton
              v-for="c in shotTypeChoices"
              :key="c.type"
              size="xs"
              variant="soft"
              :disabled="confirm.pending.value || c.key === null"
              :data-testid="`type-choice-${c.type}`"
              @click="c.key && confirm.inputKey(c.key)"
            >
              {{ typeChoiceLabel(c) }}
            </UButton>
            <UButton
              size="xs"
              variant="ghost"
              icon="i-lucide-rotate-ccw"
              :title="t('annotation.confirm.replayShotHint')"
              data-testid="replay-shot"
              @click="emit('replay')"
            >
              {{ t('annotation.confirm.replayShot') }} (.)
            </UButton>
          </div>
        </template>
        <template v-else-if="focusedKind === 'hitter'">
          <div class="flex flex-wrap items-center gap-2">
            <span>{{ t('annotation.confirm.hitterHint') }}</span>
            <UButton
              v-for="c in hitterChoices"
              :key="c.key"
              size="xs"
              variant="soft"
              :disabled="confirm.pending.value"
              :data-testid="`hitter-choice-${c.key}`"
              @click="confirm.inputKey(c.key)"
            >
              {{ choiceLabel(c) }}
            </UButton>
          </div>
        </template>
        <template v-else-if="focusedKind === 'reason'">
          {{ t('annotation.confirm.reasonHint') }}
        </template>
        <template v-else-if="focusedKind === 'frame'">
          <!-- 終了時刻の定義 (REQ-032、ADL-19 #371): AI の予測は最後の打球のことがあるので、止まった瞬間まで送ってもらう -->
          <div
            v-if="confirm.focused.value?.field === 'end_ms'"
            class="mb-1 text-xs text-neutral-500"
          >
            {{ t('annotation.confirm.endMsHint') }}
          </div>
          <div class="flex flex-wrap items-center gap-2">
            <span>{{ t('annotation.confirm.frameHint') }}</span>
            <span
              v-if="confirm.pendingMs.value !== null"
              class="font-mono"
            >{{ (confirm.pendingMs.value / 1000).toFixed(3) }} s</span>
            <UButton
              size="xs"
              :disabled="confirm.pendingMs.value === null || confirm.pending.value"
              @click="confirm.commitFrame()"
            >
              {{ t('annotation.confirm.frameCommit') }} (F)
            </UButton>
          </div>
        </template>
        <template v-else-if="focusedKind === 'court'">
          <div class="mb-1">
            {{ t('annotation.confirm.courtHint') }}
          </div>
          <AnnotationCourtDiagramInput
            :marker="courtMarker"
            :allow-out-zone="confirm.focused.value?.field === 'land'"
            @select="p => confirm.selectPoint(p)"
          />
        </template>
      </div>

      <!-- 設定とキー一覧 (REQ-014 の閾値、REQ-017 の無操作、REQ-015) -->
      <div class="flex flex-wrap items-center gap-3 text-xs">
        <label class="flex items-center gap-1">
          {{ t('annotation.confirm.threshold') }}
          <UInput
            :model-value="confirm.lowThreshold.value"
            type="number"
            min="0"
            max="1"
            step="0.05"
            size="xs"
            class="w-20"
            @update:model-value="v => confirm.setLowThreshold(Number(v))"
          />
        </label>
        <label class="flex items-center gap-1">
          {{ t('annotation.confirm.idle') }}
          <UInput
            :model-value="confirm.idleThresholdMs.value / 1000"
            type="number"
            min="5"
            step="5"
            size="xs"
            class="w-20"
            @update:model-value="v => confirm.setIdleThresholdSec(Number(v))"
          />
        </label>
        <UButton
          size="xs"
          variant="ghost"
          icon="i-lucide-keyboard"
          @click="showKeys = !showKeys"
        >
          {{ t('annotation.confirm.keys') }}
        </UButton>
      </div>
      <ul
        v-if="showKeys"
        class="list-disc space-y-0.5 pl-5 text-xs"
        data-testid="key-list"
      >
        <li
          v-for="k in ['pass', 'enter', 'x', 'minus', 'arrows', 'tab', 'nb', 'frame', 'add', 'type', 'video', 'undo']"
          :key="k"
        >
          {{ t(`annotation.confirm.keyList.${k}`) }}
        </li>
      </ul>
    </template>
  </div>
</template>
