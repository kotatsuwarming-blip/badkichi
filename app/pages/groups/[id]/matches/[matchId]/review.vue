<script setup lang="ts">
/**
 * review.vue — ラリー確認 (serve-start-assist SSA-2 #117)。旧ライブ記録 (record.vue) は変えず、別ページ (REQ-403 / 205)。
 * 方針:
 *   - useMatchForRecording で match を読み YouTube プレーヤーを立てる (再生は YouTube だけ、REQ-113)
 *   - useRallyReview がセッション (候補の列・rule-engine の状態・保存) を持つ。本ページは再生とキーだけ
 *   - 候補を出したら静止画 (seek + pause)。R で前後 1.5 秒を繰り返し再生 (REQ-002)。, . でコマ送り (NFR-004)
 *   - キー操作だけで 1 セット記録できる (NFR-201)。VideoPlayer の J/K/L は切る (skipKeys=false)
 *   - 抜けの検知 (SSA-3 #118): G 抜けを探す (疑い区間と低しきい値候補) / M ここをサーブにする (手動追加) / N 抜けなし。
 *     セット終了の「最終得点との突き合わせ」は右の列 (REQ-009 / 111)
 *   - セット終了・排他・再取り込み (SSA-4 #119): 本数が一致したら「セットを閉じる」(REQ-203 / 110) → 次のセットの設定へ。
 *     ライブ記録済みのセットは開かない (REQ-205)。再取り込みは「やり直す / 続ける」を人が選ぶ (REQ-112)。V コートチェンジ (EDGE-106)。
 *     最初の候補が続けてチーム違いなら手前チームの設定を疑う (EDGE-108)。候補 0 件は手動追加だけで記録 (EDGE-202)
 */
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { createStillGuard, isPlayerReady, startRangePlayback, tickRangePlayback, type PlayingRange } from '~/utils/serve-assist/range-playback'
import { useRoute } from 'vue-router'
import { useI18n } from 'vue-i18n'
import type { PlayerId } from '~/utils/rule-engine/types'
import type { TeamSide } from '~/utils/serve-assist/slot'
import { toPlaybackMs } from '~/utils/serve-assist/offset'
import type { VideoSource, UseVideoPlayerReturn } from '~/types/video-playback'
import type { BuildSetResult } from '~/utils/match-recording/build-set-input'
import { isTextEntryTarget } from '~/utils/keyboard-target'
import { helpOpen } from '~/utils/serve-assist/fold'
import { useMatchForRecording } from '~/composables/useMatchForRecording'
import { useVideoPlayer } from '~/composables/useVideoPlayer'
import { useRallyReview } from '~/composables/useRallyReview'
import { useAnalysisJobs } from '~/composables/useAnalysisJobs'
import { useMatchVideo } from '~/composables/useMatchVideo'
import { formatMinSec, partialCoverage } from '~/utils/video-analysis-job/coverage'
import { useToastErrors } from '~/composables/useToastErrors'

const LOOP_HALF_MS = 1500
const FRAME_MS = 33
const COARSE_MS = 500

const route = useRoute()
const matchId = route.params.matchId as string
const groupId = route.params.id as string
const { t } = useI18n()
const { showError } = useToastErrors()

const { data: match } = useMatchForRecording(matchId)
const isSingles = computed(() => match.value?.matchType === 'singles')
const names = computed<Record<PlayerId, string>>(() => {
  const map: Record<PlayerId, string> = {}
  for (const r of match.value?.roster ?? []) map[r.playerId] = r.name
  return map
})

// 動画 (YouTube のみ。ローカルは録画画面の責務)
const player = shallowRef<UseVideoPlayerReturn | null>(null)
function initPlayer(src: VideoSource) {
  player.value = useVideoPlayer(src)
}
function initYouTubeIfReady(m: typeof match.value) {
  if (m && m.videoSourceType === 'youtube' && !player.value) initPlayer({ type: 'youtube', url: m.videoSourceUrl })
}
watch(match, initYouTubeIfReady)
// 「準備できた」= プレーヤーが立った (長さが分かった) か、再生の状態がある (SSA-10 #286)。
// 以前は paused / playing / ended だけを見ていたため、自動再生がブロックされると unstarted のまま操作できず、
// 人が ▶ を押した最初の再生 (buffering → playing) で「準備できた」が発火して静止画へ戻していた
const videoReady = computed(() => {
  const s = player.value?.state.value
  return !!s && (isPlayerReady(s.status) || s.durationMs !== null)
})
// 静止画の自動再生ガード: loadVideoById で勝手に始まった再生だけ止め、人が押した再生は止めない
const stillGuard = createStillGuard()
/** RecordingVideoPane (VideoPlayer) に渡すプレーヤー。▶ とクリック層の再生を「人が押した」と記録する */
const uiPlayer = computed(() => {
  const p = player.value
  if (!p) return null
  return { ...p, controls: { ...p.controls, play: () => {
    stillGuard.onUserPlay()
    p.controls.play()
  } } }
})

// セットを閉じたら 2 段目 (ショットの下書き) の解析ジョブを起こす (video-analysis-job REQ-107)。失敗しても閉じる操作は成立する
const session = useRallyReview(matchId, {
  onSetClosed: async (setId) => {
    await $fetch('/api/analysis/jobs', { method: 'POST', body: { match_id: matchId, stage: 'shots', set_id: setId } })
  }
})
const {
  status, pending, gameState, history, cameraNearTeam, current, remaining, importCounts,
  detected, expected, mismatch, nextState, canChooseTeam, servingTeam, playbackMs, override, currentPlaybackMs,
  offsetMs, lengthAlign, needsOffset, canUndo, currentSet,
  gap, intervalNote, unresolved, activeSuspicion, rangeCandidates, pinned, gapSettings, stage,
  finalScore, count, gapRanges,
  closePlan, closedWinner, stale, liveRallies, zeroCandidates
} = session

// 解析が区間の途中で終わっているか (SSA-13 #295): 候補が尽きたとき「すべて確認した」ではなく「解析は m:ss まで」と出す
const analysis = useAnalysisJobs(matchId)
const matchVideo = useMatchVideo(matchId)
const partial = computed(() => partialCoverage(analysis.data.value?.latest.serve ?? null, matchVideo.data.value?.video ?? null))
const partialText = computed(() => {
  const p = partial.value
  if (!p) return null
  const at = formatMinSec(p.analyzedUntilMs)
  const hint = t('review.partial.hint', { at })
  return { title: t('review.partial.title', { at }), hint: p.capSec == null ? hint : `${hint} ${t('review.partial.capped', { sec: p.capSec })}` }
})

const serverName = computed(() => {
  const s = nextState.value?.server
  return s ? (names.value[s] ?? s) : '-'
})
const receiverName = computed(() => {
  const r = nextState.value?.receiver
  return r ? (names.value[r] ?? r) : '-'
})
// 動画がロード未完了なら確定操作は無効 (REQ-202)
const disabled = computed(() => !videoReady.value || status.value !== 'ready')
const nextSetNumber = computed(() => (session.sets.value.reduce((m, s) => Math.max(m, s.setNumber), 0)) + 1)

// ---- 抜けの検知 (SSA-3) ----
const teamSideLabel = (ts: TeamSide) => `${t(`record.team.${ts.team}`)} ${t(`review.side.${ts.side}`)}`
const findGap = () => session.findGap(teamSideLabel)
const showCount = ref(false)
// 畳むもの (NFR-204 / 205、SSA-15 #370): 操作の説明はセットの最初の 3 候補だけ開き、人の開閉は候補をまたいで保つ。「その他」は常に畳む
const helpChoice = ref<boolean | null>(null)
const helpShown = computed(() => helpOpen(helpChoice.value, history.value.length))
const otherOpen = ref(false)
function toggleHelp() {
  helpChoice.value = !helpShown.value
}
const thresholdSec = computed({
  get: () => Math.round(gapSettings.value.normalMs / 1000),
  set: (v: number) => session.setGapThresholdSec(Number(v))
})
async function manualHere() {
  const cur = player.value?.controls.getCurrentTimeMs() ?? playbackMs.value
  if (cur == null) return
  await run(() => session.addManualServe(cur))
}
// ---- セット終了・再取り込み・コートチェンジ (SSA-4) ----
const closeSet = () => run(session.closeSet)
const redoSet = () => run(session.redoSetForReimport)
function courtChange() {
  session.toggleCourtChange()
}
/** 手動追加は候補の提示中 (ready) と候補が尽きた後 (done。候補 0 件を含む) で使える */
const canManual = computed(() => videoReady.value && (status.value === 'ready' || status.value === 'done') && !!gameState.value)
function closeNone() {
  if (activeSuspicion.value) session.closeSuspicionNone(activeSuspicion.value.id)
}
const toPlayback = (fileMs: number) => toPlaybackMs(fileMs, offsetMs.value)

// ---- 再生: 静止画と前後ループ (REQ-002) ----
const looping = ref(false)
/** 疑い区間の再生中 (SSA-10 #286、REQ-104)。区間の終わりで止める */
const playingRange = ref<PlayingRange | null>(null)
let loopTimer: ReturnType<typeof setInterval> | null = null

function showStill(ms: number | null) {
  const p = player.value
  if (!p || ms == null) return
  looping.value = false
  playingRange.value = null
  stillGuard.onStillRequested(p.state.value.status)
  p.controls.pause()
  p.controls.seekToMs(ms)
}
function replayLoop() {
  const p = player.value
  const ms = playbackMs.value
  if (!p || ms == null) return
  looping.value = true
  playingRange.value = null
  stillGuard.onUserPlay()
  p.controls.seekToMs(Math.max(0, ms - LOOP_HALF_MS))
  p.controls.setPlaybackRate(0.5)
  p.controls.play()
}
/** 疑いを開いたら区間の先頭へ送って再生 (「この区間を見る」「抜けを探す」の両方がここを通る) */
function playRange(range: PlayingRange) {
  const p = player.value
  if (!p) return
  looping.value = false
  stillGuard.onUserPlay()
  playingRange.value = startRangePlayback(p.controls, range)
}
function tickLoop() {
  const p = player.value
  if (p && playingRange.value && tickRangePlayback(p.controls, playingRange.value)) playingRange.value = null
  const ms = playbackMs.value
  if (!looping.value || !p || ms == null) return
  const cur = p.controls.getCurrentTimeMs()
  if (cur !== null && cur > ms + LOOP_HALF_MS) p.controls.seekToMs(Math.max(0, ms - LOOP_HALF_MS))
}
// 候補が変わったら静止画へ (NFR-001: シークだけなので 300 ms 以内)
watch(current, () => showStill(currentPlaybackMs.value))
// 疑いを開いたら区間を再生する (SSA-10 #286)。閉じたら候補の静止画へ
watch(activeSuspicion, (s, prev) => {
  if (s && s.id !== prev?.id) {
    if (videoReady.value) playRange({ fromMs: s.fromMs, toMs: s.toMs })
  } else if (!s && prev) {
    showStill(playbackMs.value)
  }
})
// プレーヤーが立った (長さが分かった) ときに 1 回だけ、候補が既に出ていれば静止画へ
watch(() => player.value?.state.value.durationMs ?? null, (d, prev) => {
  session.setYoutubeDuration(d)
  if (d !== null && prev == null) showStill(playbackMs.value)
}, { immediate: true })
// 静止画のための loadVideoById が勝手に再生を始めたら止める (人が押した再生は stillGuard が通す)
watch(() => player.value?.state.value.status, (s) => {
  if (s && stillGuard.onStatus(s) === 'pause') player.value?.controls.pause()
})

function nudge(deltaMs: number) {
  const ms = session.nudge(deltaMs)
  showStill(ms)
}
function resetTime() {
  session.resetTime()
  showStill(playbackMs.value)
}

async function run(action: () => Promise<{ error: unknown }>) {
  const { error } = await action()
  if (error) showError(error)
}
const confirm = () => run(session.confirm)
const confirmLet = () => run(session.confirmLet)
const reject = () => run(session.reject)
const undo = () => run(session.undo)

async function alignHere() {
  const cur = player.value?.controls.getCurrentTimeMs() ?? playbackMs.value
  if (cur == null) return
  await run(() => session.alignOffset(cur))
  showStill(playbackMs.value)
}

async function onSetupSubmit(payload: BuildSetResult) {
  await run(() => session.configureSet(payload.setup, payload.positions))
}

// ---- キー (NFR-201) ----
function onKeydown(e: KeyboardEvent) {
  if (isTextEntryTarget(e.target)) return
  if (e.key === '?') {
    e.preventDefault()
    toggleHelp()
    return
  }
  if (status.value !== 'ready') {
    if (e.code === 'Backspace' && canUndo.value) {
      e.preventDefault()
      void undo()
    } else if (e.code === 'KeyM' && status.value === 'done' && canManual.value) {
      e.preventDefault()
      void manualHere()
    }
    return
  }
  const handlers: Record<string, () => void> = {
    // 質問が出ている間の Enter は既定の答え (REQ-116)。Shift+Enter はいつでもサーブとして確定
    Enter: () => {
      if (disabled.value) return
      const s = stage.value
      if (e.shiftKey || s.kind === 'none') {
        void confirm()
      } else if (s.kind === 'gap') {
        if (s.defaultAnswer === 'look') findGap()
        else session.answerNoGap()
      } else if (s.kind === 'mismatch') {
        session.answerMismatch(false)
      } else {
        void confirmLet()
      }
    },
    Digit1: () => { if (stage.value.kind === 'mismatch' && stage.value.mismatch === 'side') session.answerMismatch(false) },
    Digit2: () => { if (stage.value.kind === 'mismatch' && stage.value.mismatch === 'side') session.answerMismatch(true) },
    KeyX: () => { if (!disabled.value) void reject() },
    KeyC: () => { if (!disabled.value) void confirmLet() },
    KeyA: () => session.setServingTeam('A'),
    KeyB: () => session.setServingTeam('B'),
    Tab: () => session.toggleServingTeam(),
    Comma: () => nudge(e.shiftKey ? -COARSE_MS : -FRAME_MS),
    Period: () => nudge(e.shiftKey ? COARSE_MS : FRAME_MS),
    KeyR: () => (looping.value ? showStill(playbackMs.value) : replayLoop()),
    KeyS: () => session.setOverride(!override.value),
    KeyG: () => findGap(),
    KeyM: () => { if ((activeSuspicion.value || zeroCandidates.value) && canManual.value) void manualHere() },
    KeyN: () => {
      if (activeSuspicion.value) closeNone()
      else if (stage.value.kind === 'gap') session.answerNoGap()
    },
    KeyV: () => courtChange(),
    Digit0: () => resetTime(),
    Backspace: () => { void undo() }
  }
  const h = handlers[e.code]
  if (!h) return
  e.preventDefault()
  h()
}
function onVisibility() {
  session.visibility(document.visibilityState === 'hidden')
}

onMounted(async () => {
  initYouTubeIfReady(match.value)
  window.addEventListener('keydown', onKeydown, true)
  document.addEventListener('visibilitychange', onVisibility)
  loopTimer = setInterval(tickLoop, 100)
  await session.load()
  if (status.value === 'error') showError(session.error.value)
  // 解析の区間 (途中で終わっているかの判定用)。失敗しても確認の流れには影響しない
  void analysis.refresh()
})
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeydown, true)
  document.removeEventListener('visibilitychange', onVisibility)
  if (loopTimer !== null) clearInterval(loopTimer)
})

function onJump(ms: number) {
  player.value?.controls.seekToMs(ms)
}
const offsetSec = computed(() => lengthAlign.value ? (lengthAlign.value.diffMs / 1000).toFixed(1) : '0')
</script>

<template>
  <div class="review-page">
    <header class="review-header">
      <UButton
        variant="ghost"
        icon="i-lucide-arrow-left"
        :to="`/groups/${groupId}/matches`"
        data-testid="back"
      >
        {{ t('review.back') }}
      </UButton>
      <span class="match-name">{{ match?.name ?? t('record.untitledMatch') }}</span>
      <span class="title">{{ t('review.title') }}</span>
      <span
        v-if="importCounts"
        class="counts"
        data-testid="counts"
      >{{ t('review.counts', importCounts) }}</span>
    </header>

    <p
      v-if="status === 'loading'"
      data-testid="loading"
    >
      {{ t('review.loading') }}
    </p>
    <UAlert
      v-else-if="status === 'no_import'"
      color="neutral"
      variant="soft"
      icon="i-lucide-info"
      :title="t('review.noImport')"
      :description="t('review.noImportHint')"
      data-testid="no-import"
    />
    <UAlert
      v-else-if="status === 'error'"
      color="error"
      variant="soft"
      :title="t('review.errorLoad')"
      data-testid="load-error"
    />

    <div
      v-else
      class="review-grid"
    >
      <section class="video-col">
        <RecordingVideoPane
          v-if="uiPlayer"
          :player="uiPlayer"
          :shot-markers="playbackMs != null ? [playbackMs] : []"
        />
        <UAlert
          v-if="needsOffset && status === 'ready'"
          color="warning"
          variant="soft"
          icon="i-lucide-clock"
          :title="t('review.offset.needed', { sec: offsetSec })"
          data-testid="offset-needed"
        >
          <template #actions>
            <UButton
              size="sm"
              data-testid="align"
              @click="alignHere"
            >
              {{ t('review.offset.align') }}
            </UButton>
          </template>
        </UAlert>
        <p
          v-else-if="offsetMs !== null"
          class="offset-current"
          data-testid="offset-current"
        >
          {{ t('review.offset.current', { ms: offsetMs }) }}
          <UButton
            size="xs"
            variant="ghost"
            @click="alignHere"
          >
            {{ t('review.offset.redo') }}
          </UButton>
        </p>
      </section>

      <section class="aside-col">
        <!-- ライブ記録で記録済み (REQ-205、TC-205-01): 開かない -->
        <UAlert
          v-if="status === 'live_recorded'"
          color="warning"
          variant="soft"
          icon="i-lucide-shield-alert"
          :title="t('review.liveRecorded.title', { n: liveRallies.length })"
          :description="t('review.liveRecorded.hint')"
          data-testid="live-recorded"
        >
          <template #actions>
            <UButton
              size="sm"
              variant="outline"
              :to="`/groups/${groupId}/matches/${matchId}/record`"
            >
              {{ t('review.liveRecorded.goRecord') }}
            </UButton>
          </template>
        </UAlert>
        <!-- セットを閉じた (REQ-203): 次のセットへ -->
        <UAlert
          v-else-if="status === 'set_closed'"
          color="success"
          variant="soft"
          icon="i-lucide-flag-triangle-right"
          :title="t('review.setClosed', { n: currentSet?.setNumber ?? '', winner: closedWinner ? t(`record.team.${closedWinner}`) : '' })"
          data-testid="set-closed"
        >
          <template #actions>
            <UButton
              size="sm"
              data-testid="next-set"
              @click="session.startNextSet()"
            >
              {{ t('review.nextSet') }}
            </UButton>
          </template>
        </UAlert>
        <template v-else-if="status === 'needs_setup'">
          <p data-testid="setup-hint">
            {{ t('review.setupHint') }}
          </p>
          <RecordingSetSetupForm
            :roster="match?.roster ?? []"
            :set-number="nextSetNumber"
            :suggested-first-serving-team="null"
            data-testid="setup"
            @submit="onSetupSubmit"
          />
        </template>
        <template v-else-if="gameState">
          <!-- 再取り込み (REQ-112、TC-112-01): 記録を始めた後に候補が置き換わった -->
          <UAlert
            v-if="stale"
            color="warning"
            variant="soft"
            icon="i-lucide-refresh-cw"
            :title="t('review.reimport.title')"
            :description="t('review.reimport.hint')"
            data-testid="reimport"
          >
            <template #actions>
              <UButton
                size="sm"
                color="warning"
                :disabled="pending"
                data-testid="reimport-redo"
                @click="redoSet"
              >
                {{ t('review.reimport.redo') }}
              </UButton>
              <UButton
                size="sm"
                variant="ghost"
                data-testid="reimport-keep"
                @click="session.keepJudgments()"
              >
                {{ t('review.reimport.keep') }}
              </UButton>
            </template>
          </UAlert>
          <RecordingScoreHeader
            :score="gameState.score"
            :set-number="currentSet?.setNumber ?? null"
            :server-name="serverName"
            :receiver-name="receiverName"
          />
          <RecordingCourtDiagram
            v-if="nextState"
            :positions="nextState.positions"
            :serving-team="nextState.servingTeam"
            :server="nextState.server"
            :receiver="nextState.receiver"
            :camera-near-team="cameraNearTeam"
            :names="names"
            :singles="isSingles"
            :server-position="nextState.serverPosition"
          />
          <ReviewCandidateCard
            v-if="current && status === 'ready'"
            :candidate="current"
            :remaining="remaining"
            :detected="detected"
            :expected="expected"
            :mismatch="mismatch"
            :serving-team="servingTeam"
            :can-choose-team="canChooseTeam"
            :override="override"
            :playback-ms="playbackMs"
            :candidate-playback-ms="currentPlaybackMs"
            :server-name="serverName"
            :receiver-name="receiverName"
            :names="names"
            :pending="pending"
            :can-undo="canUndo"
            :disabled="disabled"
            :gap="gap"
            :interval-note="intervalNote"
            :stage="stage"
            :pinned="!!pinned"
            @confirm="confirm"
            @let="confirmLet"
            @reject="reject"
            @undo="undo"
            @replay="replayLoop"
            @still="showStill(playbackMs)"
            @nudge="nudge"
            @reset-time="resetTime"
            @update:serving-team="session.setServingTeam"
            @update:override="session.setOverride"
            @find-gap="findGap"
            @answer-no-gap="session.answerNoGap"
            @answer-mismatch="session.answerMismatch"
          />
          <UAlert
            v-else-if="status === 'done'"
            :color="zeroCandidates || partialText ? 'warning' : 'success'"
            variant="soft"
            :icon="zeroCandidates || partialText ? 'i-lucide-alert-triangle' : 'i-lucide-check'"
            :title="zeroCandidates ? t('review.zeroCandidates') : partialText ? partialText.title : t('review.done')"
            :description="zeroCandidates ? t('review.zeroHint') : partialText ? partialText.hint : undefined"
            :data-testid="partialText && !zeroCandidates ? 'done-partial' : 'done'"
          >
            <template #actions>
              <!-- 解析が途中で終わっている (SSA-13): 続きは動画ページで区間を動かして再実行 -->
              <UButton
                v-if="partialText"
                size="sm"
                variant="outline"
                :to="`/groups/${groupId}/matches/${matchId}/video`"
                data-testid="to-video-partial"
              >
                {{ t('review.partial.toVideo') }}
              </UButton>
              <!-- 候補 0 件 (EDGE-202) や候補が尽きた後も手動追加で記録できる (REQ-104) -->
              <UButton
                size="sm"
                :disabled="!canManual || pending"
                data-testid="manual-done"
                @click="manualHere"
              >
                {{ t('review.manualHere') }} (M)
              </UButton>
              <UButton
                v-if="canUndo"
                size="sm"
                variant="outline"
                data-testid="undo-done"
                @click="undo"
              >
                {{ t('review.buttons.undo') }}
              </UButton>
            </template>
          </UAlert>
          <!-- 開いている区間 (「見る」の答えの続き) は畳まない。未解決の一覧だけ「その他」へ (NFR-205) -->
          <ReviewSuspicionPanel
            v-if="activeSuspicion"
            :active="activeSuspicion"
            :unresolved="unresolved"
            :candidates="rangeCandidates"
            :to-playback="toPlayback"
            :serving-team="servingTeam"
            :can-choose-team="canChooseTeam"
            :pending="pending"
            :disabled="!videoReady"
            @activate="session.activateSuspicion"
            @inspect="session.inspectCandidate"
            @manual="manualHere"
            @close-none="session.closeSuspicionNone"
            @update:serving-team="session.setServingTeam"
          />
          <details
            class="fold"
            :open="otherOpen"
            data-testid="other-fold"
            @toggle="otherOpen = ($event.target as HTMLDetailsElement).open"
          >
            <summary class="fold-summary">
              {{ t('review.other.title') }}
              <small>{{ t('review.other.summary', { n: unresolved.length }) }}</small>
            </summary>
            <div class="fold-body">
              <ReviewSuspicionPanel
                v-if="!activeSuspicion && unresolved.length"
                :active="null"
                :unresolved="unresolved"
                :candidates="rangeCandidates"
                :to-playback="toPlayback"
                :serving-team="servingTeam"
                :can-choose-team="canChooseTeam"
                :pending="pending"
                :disabled="!videoReady"
                @activate="session.activateSuspicion"
                @inspect="session.inspectCandidate"
                @manual="manualHere"
                @close-none="session.closeSuspicionNone"
                @update:serving-team="session.setServingTeam"
              />
              <div class="tools">
                <label class="threshold">
                  {{ t('review.gap.threshold') }}
                  <UInput
                    v-model.number="thresholdSec"
                    type="number"
                    min="5"
                    size="xs"
                    class="num"
                    data-testid="threshold"
                  />
                </label>
                <UButton
                  size="xs"
                  variant="outline"
                  icon="i-lucide-flag"
                  data-testid="toggle-count"
                  @click="showCount = !showCount"
                >
                  {{ t('review.count.open') }}
                </UButton>
                <!-- コートチェンジ (EDGE-106、TC-106-E01): 以降の検出スロット → チームの変換を反転 -->
                <UButton
                  size="xs"
                  variant="outline"
                  icon="i-lucide-arrow-left-right"
                  data-testid="court-change"
                  :title="t('review.camera.current', { team: cameraNearTeam ? t(`record.team.${cameraNearTeam}`) : '-' })"
                  @click="courtChange"
                >
                  {{ t('review.camera.courtChange') }} (V)
                </UButton>
              </div>
              <ReviewCountCheck
                v-if="showCount"
                :final-score="finalScore"
                :count="count"
                :ranges="gapRanges"
                :close-plan="closePlan"
                :pending="pending"
                @update:final-score="session.setFinalScore"
                @open-range="session.openRange"
                @close-set="closeSet"
              />
            </div>
          </details>
          <details
            class="fold"
            :open="helpShown"
            data-testid="help-fold"
            @toggle="helpChoice = ($event.target as HTMLDetailsElement).open"
          >
            <summary class="fold-summary">
              {{ t('review.help.title') }} <kbd>?</kbd>
            </summary>
            <div class="fold-body keys">
              <p>{{ t('review.keys.legend') }}</p>
              <p>{{ t('review.candidate.stillHint') }}</p>
              <p
                v-if="importCounts && importCounts.low > 0"
                class="low-note"
              >
                {{ t('review.lowNote') }}
              </p>
            </div>
          </details>
        </template>
      </section>

      <section
        v-if="gameState"
        class="history-col"
      >
        <RecordingRallyHistory
          :items="history"
          :names="names"
          @jump="onJump"
        />
      </section>
    </div>
  </div>
</template>

<style scoped>
.review-page { display: flex; flex-direction: column; gap: 1rem; padding: 1rem; }
.review-header { display: flex; align-items: center; gap: 1rem; flex-wrap: wrap; }
.match-name { font-weight: 600; }
.title { color: var(--ui-text-muted); }
.counts { margin-left: auto; font-size: 0.875rem; color: var(--ui-text-muted); }
.review-grid { display: grid; grid-template-columns: 1fr; gap: 1rem; }
.video-col { display: flex; flex-direction: column; gap: 0.5rem; }
.aside-col { display: flex; flex-direction: column; gap: 1rem; }
.keys, .offset-current, .low-note, .threshold { font-size: 0.75rem; color: var(--ui-text-muted); }
.tools { display: flex; align-items: center; gap: 0.75rem; flex-wrap: wrap; }
.threshold { display: inline-flex; align-items: center; gap: 0.25rem; }
.num { width: 4.5rem; }
.fold { border: 1px solid var(--ui-border); border-radius: 0.5rem; padding: 0.5rem 0.75rem; }
.fold-summary { cursor: pointer; font-size: 0.875rem; }
.fold-summary small { color: var(--ui-text-muted); margin-left: 0.5rem; }
.fold-body { display: flex; flex-direction: column; gap: 0.75rem; padding-top: 0.5rem; }
.fold kbd { font-size: 0.7rem; padding: 0 0.25rem; border: 1px solid var(--ui-border); border-radius: 0.25rem; }
@media (min-width: 1024px) {
  .review-grid { grid-template-columns: 1.8fr 1fr; grid-template-areas: 'video aside' 'history aside'; align-items: start; }
  .video-col { grid-area: video; }
  .aside-col { grid-area: aside; }
  .history-col { grid-area: history; }
}
</style>
