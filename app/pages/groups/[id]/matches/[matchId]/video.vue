<script setup lang="ts">
/**
 * video.vue — /groups/[id]/matches/[matchId]/video (video-upload VU-3 #134)
 * 試合の動画を解析専用にアップロードする: 撮影の仕方 (REQ-011) → 同意の 4 点 (REQ-002 / 009) → ファイルの検査 (REQ-404) →
 * md5 と再開可能アップロード (REQ-003 / 101) → 区間 (REQ-006) → コート 4 隅の校正 (REQ-005、VU-4) → ready (REQ-007)。2 回目は置き換え (REQ-107)。
 * 文言はすべて i18n (REQ-406)。Supabase 直叩きはせず、サーバールートだけを呼ぶ (ADR-010 追補)。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { useMatchForRecording } from '~/composables/useMatchForRecording'
import { useMatchVideo } from '~/composables/useMatchVideo'
import { createUploadIo, useVideoUpload } from '~/composables/useVideoUpload'
import { useCourtCalibration } from '~/composables/useCourtCalibration'
import { useAnalysisJobs } from '~/composables/useAnalysisJobs'
import { failureAdvice, progressPercent, zeroCandidates } from '~/utils/video-analysis-job/status'
import { formatMinSec, partialCoverage } from '~/utils/video-analysis-job/coverage'
import { markSeen } from '~/utils/video-analysis-job/seen'
import { formatBytes, formatDuration } from '~/utils/video-upload/file-check'
import type { VideoLimits } from '~/types/video-upload'

const route = useRoute()
const { t, te } = useI18n()
const matchId = route.params.matchId as string
const groupId = route.params.id as string

const limits = useRuntimeConfig().public.video as VideoLimits
const { data: match } = useMatchForRecording(matchId)
const video = useMatchVideo(matchId)
const upload = useVideoUpload(matchId, createUploadIo(), limits)

// 既存の原本があるときは置き換えの意思を 1 回確かめてからフォームを出す (REQ-107)
const replaceMode = ref(false)
const current = computed(() => video.data.value?.video ?? null)
const showForm = computed(() => !current.value || replaceMode.value)

// ファイル入力 (ネイティブ。UFileUpload は複数・ドロップ対応だが 1 本で足りる)
const fileInput = ref<HTMLInputElement | null>(null)
async function onFileChange(e: Event) {
  const f = (e.target as HTMLInputElement).files?.[0] ?? null
  await upload.selectFile(f)
  setLocalUrl(f)
}

// 区間 (REQ-006): ローカルの File を <video> で再生して「ここ」で取る。ファイルが手元に無ければ秒数を直接入れる
const localUrl = ref<string | null>(null)
const videoEl = ref<HTMLVideoElement | null>(null)
function setLocalUrl(f: File | null) {
  if (localUrl.value) URL.revokeObjectURL(localUrl.value)
  localUrl.value = f ? URL.createObjectURL(f) : null
}
onBeforeUnmount(() => setLocalUrl(null))

const firstServeSec = ref<number | null>(null)
const matchEndSec = ref<number | null>(null)
const segmentSaving = ref(false)
const segmentMessage = ref<{ ok: boolean, text: string } | null>(null)
watch(current, (v) => {
  firstServeSec.value = v?.first_serve_ms != null ? v.first_serve_ms / 1000 : null
  matchEndSec.value = v?.match_end_ms != null ? v.match_end_ms / 1000 : null
}, { immediate: true })
// アップロードが終わったら台帳を読み直し、置き換えモードを閉じる
watch(() => upload.progress.value.phase, async (phase) => {
  if (phase === 'uploaded') {
    await video.refresh()
    replaceMode.value = false
  }
})

function markHere(which: 'first' | 'end') {
  const sec = videoEl.value?.currentTime
  if (sec == null) return
  const rounded = Math.round(sec * 10) / 10
  if (which === 'first') firstServeSec.value = rounded
  else matchEndSec.value = rounded
}
function seekTo(sec: number | null) {
  if (videoEl.value && sec != null) videoEl.value.currentTime = sec
}
const segmentTarget = computed(() => current.value ?? upload.result.value)
const canSaveSegment = computed(() => !!segmentTarget.value && firstServeSec.value != null && !segmentSaving.value)
function readyText(r: { became_ready: boolean, job_id: string | null }): string | null {
  if (!r.became_ready) return null
  return r.job_id ? t('video.calibration.becameReady') : t('video.calibration.becameReadyNoJob')
}
async function saveSegment() {
  const target = segmentTarget.value
  if (!target || firstServeSec.value == null) return
  segmentSaving.value = true
  segmentMessage.value = null
  try {
    const r = await video.save(target.id, { first_serve_ms: Math.round(firstServeSec.value * 1000), match_end_ms: matchEndSec.value == null ? null : Math.round(matchEndSec.value * 1000) })
    segmentMessage.value = { ok: true, text: readyText(r) ?? t('video.segment.saved') }
  } catch (e) {
    segmentMessage.value = { ok: false, text: errorText(e) }
  } finally {
    segmentSaving.value = false
  }
}

// コート 4 隅の校正 (REQ-005 / EDGE-002、VU-4)。静止画は保存済みの最初のサーブの時刻で切り出す
const savedFirstServeMs = computed(() => segmentTarget.value?.first_serve_ms ?? null)
const calibration = useCourtCalibration(
  () => ({ width: segmentTarget.value?.meta.width ?? 1, height: segmentTarget.value?.meta.height ?? 1 }),
  () => savedFirstServeMs.value ?? 0
)
const calibrationRedo = ref(false)
const showCalibration = computed(() => {
  const v = segmentTarget.value
  if (!v || v.status === 'uploading' || v.status === 'deleted') return false
  return !v.court_corners || calibrationRedo.value
})
const reusable = computed(() => video.data.value?.reusable_corners ?? null)
const calibrationSaving = ref(false)
const calibrationMessage = ref<{ ok: boolean, text: string } | null>(null)
function reuseCorners() {
  if (reusable.value) calibration.load(reusable.value.corners)
}
async function saveCalibration() {
  const target = segmentTarget.value
  const corners = calibration.corners.value
  if (!target || !corners) return
  calibrationSaving.value = true
  calibrationMessage.value = null
  try {
    const r = await video.save(target.id, { court_corners: corners })
    calibrationMessage.value = { ok: true, text: readyText(r) ?? t('video.calibration.saved') }
    calibrationRedo.value = false
  } catch (e) {
    calibrationMessage.value = { ok: false, text: errorText(e) }
  } finally {
    calibrationSaving.value = false
  }
}
function startRedo() {
  calibration.reset()
  calibrationRedo.value = true
}

/** サーバーのエラーコード → 文言。知らないコードは汎用の失敗文 (NFR: 生のキーを出さない) */
function codeToText(code: string): string {
  const key = code.startsWith('video.') ? `video.errors.${code.slice(6)}` : `video.errors.${code}`
  if (!te(key)) return t('video.errors.upload_failed')
  return t(key, { max: code.endsWith('too_large') ? formatBytes(limits.maxBytes) : formatDuration(limits.maxDurationMs) })
}
function errorText(e: unknown): string {
  const code = (e as { data?: { data?: { code?: string }, statusMessage?: string } }).data?.data?.code
    ?? (e as { data?: { statusMessage?: string } }).data?.statusMessage ?? 'video.upload_failed'
  return codeToText(code)
}
const checkErrorText = computed(() => {
  const code = upload.checkError.value
  if (!code) return null
  const base = t(`video.errors.${code}`, { max: code === 'too_large' ? formatBytes(limits.maxBytes) : formatDuration(limits.maxDurationMs) })
  // unreadable は取れなかった項目を添える (VU-6 #271)
  const missing = upload.checkMissing.value
  if (code === 'unreadable' && missing.length > 0) return `${base} ${t('video.errors.unreadable_items', { items: missing.map(m => t(`video.probeItems.${m}`)).join(' / ') })}`
  return base
})
const uploadErrorText = computed(() => {
  const err = upload.progress.value.error
  return err ? codeToText(err.code) : null
})
const phaseText = computed(() => {
  const p = upload.progress.value
  if (p.phase === 'idle' || p.phase === 'error') return null
  return t(`video.phase.${p.phase}`, { done: formatBytes(p.bytes_done), total: formatBytes(p.bytes_total) })
})
const fileInfo = computed(() => {
  const f = upload.file.value
  const m = upload.meta.value
  if (!f || !m) return null
  return t('video.file.info', { duration: formatDuration(m.duration_ms), size: formatBytes(f.size), width: m.width, height: m.height, fps: Math.round(m.fps * 100) / 100 })
})
const deletedText = computed(() => {
  const ld = video.data.value?.last_deleted
  if (!ld?.deleted_at) return null
  return t('video.deleted.notice', { date: new Date(ld.deleted_at).toLocaleDateString(), reason: t(`video.delete.reason.${ld.delete_reason ?? 'no_hold'}`) })
})
const learningOn = computed(() => !!current.value?.learning_consent_at && !current.value?.learning_consent_revoked_at)
// 保持と削除 (VU-5): 削除予定の表示 (REQ-103)、利用者の削除 (REQ-010、2 段階で確認)、学習同意の変更 (REQ-108)
const scheduledText = computed(() => {
  const at = current.value?.delete_scheduled_at
  if (!at || current.value?.deleted_at) return null
  const days = Math.max(0, Math.ceil((Date.parse(at) - Date.now()) / 86_400_000))
  return t('video.retention.scheduled', { date: new Date(at).toLocaleDateString(), days })
})
const confirmDelete = ref(false)
const retentionBusy = ref(false)
const retentionMessage = ref<string | null>(null)
async function deleteNow() {
  if (!current.value) return
  retentionBusy.value = true
  retentionMessage.value = null
  try {
    await video.remove(current.value.id)
    confirmDelete.value = false
    retentionMessage.value = t('video.retention.deleted')
  } catch (e) {
    retentionMessage.value = errorText(e)
  } finally {
    retentionBusy.value = false
  }
}
async function toggleLearning() {
  if (!current.value) return
  retentionBusy.value = true
  retentionMessage.value = null
  try {
    await video.setLearning(current.value.id, !learningOn.value)
    retentionMessage.value = learningOn.value ? t('video.retention.learningGranted') : t('video.retention.learningRevoked')
  } catch (e) {
    retentionMessage.value = errorText(e)
  } finally {
    retentionBusy.value = false
  }
}
// 解析の状態 (video-analysis-job REQ-002 / 101 / 105 / 202、NFR-201 / 202、VAJ-5): 進捗・推定時間・失敗の案内・再実行。30 秒ごとに更新
const analysis = useAnalysisJobs(matchId)
onMounted(() => {
  analysis.refresh()
  markSeen(matchId) // 完了通知 (REQ-301) はこの画面を開いたら既読
})
const latestJob = computed(() => analysis.data.value?.latest.serve ?? video.data.value?.latest_job ?? null)
const latestShots = computed(() => analysis.data.value?.latest.shots ?? null)
const analysisPct = computed(() => latestJob.value ? progressPercent(latestJob.value) : 0)
const etaText = computed(() => {
  const s = analysis.data.value?.eta_sec
  if (s == null) return null
  return s < 60 ? t('video.analysis.etaSec', { n: s }) : t('video.analysis.etaMin', { n: Math.ceil(s / 60) })
})
const analysisText = computed(() => {
  const j = latestJob.value
  const v = current.value
  if (!v) return null
  if (!j) return v.status === 'ready' ? t('video.analysis.none') : null
  if (j.status === 'queued') return t('video.analysis.queued')
  if (j.status === 'running') {
    // 段階 (VAJ-5b): 取得・準備の間は % を出さない (0% のまま止まって見えるため)
    if (j.phase === 'download' || j.phase === 'prepare') return t(`video.analysis.phase.${j.phase}`)
    return t('video.analysis.running', { pct: analysisPct.value })
  }
  if (j.status === 'done') return zeroCandidates(j) ? t('video.analysis.doneZero') : t('video.analysis.done')
  return t('video.analysis.failed', { kind: t(`video.analysis.errorKind.${j.error_kind ?? 'internal'}`) })
})
const adviceText = computed(() => latestJob.value?.status === 'failed' ? t(`video.analysis.advice.${failureAdvice(latestJob.value.error_kind)}`) : null)
// 解析が区間の途中で終わっている (SSA-13 #295): 1 行の警告。続きは区間を動かして再実行
const partialText = computed(() => {
  const p = partialCoverage(analysis.data.value?.latest.serve ?? null, current.value)
  if (!p) return null
  const base = t('video.analysis.partial', { at: formatMinSec(p.analyzedUntilMs), end: formatMinSec(p.matchEndMs) })
  return p.capSec == null ? base : `${base} ${t('video.analysis.partialCapped', { sec: p.capSec })}`
})
const canRerun = computed(() => !!current.value && current.value.status === 'ready' && !!latestJob.value && (latestJob.value.status === 'failed' || latestJob.value.status === 'done'))
const rerunning = ref(false)
const rerunMessage = ref<string | null>(null)
async function rerunServe() {
  rerunning.value = true
  rerunMessage.value = null
  try {
    const r = await analysis.rerun('serve')
    rerunMessage.value = r.started ? t('video.analysis.rerunStarted') : t('video.analysis.rerunQueued')
  } catch (e) {
    rerunMessage.value = errorText(e)
  } finally {
    rerunning.value = false
  }
}
</script>

<template>
  <div class="mx-auto max-w-3xl space-y-6 p-4">
    <header class="flex flex-wrap items-center gap-3">
      <UButton
        variant="ghost"
        icon="i-lucide-arrow-left"
        :to="`/groups/${groupId}/matches`"
        data-testid="back"
      >
        {{ t('video.back') }}
      </UButton>
      <span class="font-medium">{{ match?.name ?? t('record.untitledMatch') }}</span>
      <h1 class="text-lg font-semibold">
        {{ t('video.title') }}
      </h1>
    </header>
    <p class="text-sm text-muted">
      {{ t('video.intro') }}
    </p>

    <!-- 現在の原本 (REQ-203 の削除済み表示を含む) -->
    <UAlert
      v-if="deletedText"
      color="neutral"
      variant="soft"
      icon="i-lucide-info"
      :title="deletedText"
      data-testid="deleted-notice"
    />
    <UCard
      v-if="current"
      data-testid="current-video"
    >
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="space-y-1">
          <div class="flex items-center gap-2">
            <span class="text-sm text-muted">{{ t('video.status.label') }}</span>
            <UBadge
              :color="current.status === 'ready' ? 'primary' : current.status === 'uploading' ? 'warning' : 'neutral'"
              variant="subtle"
              data-testid="video-status"
            >
              {{ t(`video.status.${current.status}`) }}
            </UBadge>
          </div>
          <p class="text-sm">
            {{ current.file_name }} — {{ t('video.file.info', { duration: formatDuration(current.meta.duration_ms), size: formatBytes(current.size_bytes), width: current.meta.width, height: current.meta.height, fps: Math.round(current.meta.fps * 100) / 100 }) }}
          </p>
          <p class="text-xs text-muted">
            {{ learningOn ? t('video.status.learningOn') : t('video.status.learningOff') }}
            <button
              type="button"
              class="ml-1 underline"
              :disabled="retentionBusy"
              data-testid="toggle-learning"
              @click="toggleLearning"
            >
              {{ learningOn ? t('video.retention.revokeLearning') : t('video.retention.grantLearning') }}
            </button>
          </p>
          <p
            v-if="scheduledText"
            class="text-xs"
            data-testid="delete-scheduled"
          >
            <UIcon
              name="i-lucide-timer"
              class="mr-1 inline-block align-text-bottom"
            />{{ scheduledText }}
          </p>
          <div
            v-if="analysisText"
            class="mt-2 space-y-1 text-sm"
            data-testid="analysis-status"
          >
            <p>
              <UIcon
                :name="latestJob?.status === 'done' ? 'i-lucide-check-circle' : latestJob?.status === 'failed' ? 'i-lucide-circle-x' : 'i-lucide-hourglass'"
                class="mr-1 inline-block align-text-bottom"
              />{{ analysisText }}
              <NuxtLink
                v-if="latestJob?.status === 'done'"
                :to="`/groups/${groupId}/matches/${matchId}/review`"
                class="ml-1 underline"
                data-testid="to-review"
              >{{ t('video.analysis.toReview') }}</NuxtLink>
            </p>
            <UProgress
              v-if="latestJob?.status === 'running'"
              :model-value="latestJob.phase === 'download' || latestJob.phase === 'prepare' ? null : analysisPct"
              :max="100"
              size="sm"
              data-testid="analysis-progress"
            />
            <p
              v-if="etaText"
              class="text-xs text-muted"
              data-testid="analysis-eta"
            >
              {{ etaText }}
            </p>
            <p
              v-if="adviceText"
              class="text-xs"
              data-testid="analysis-advice"
            >
              {{ adviceText }}
            </p>
            <p
              v-if="latestJob && zeroCandidates(latestJob)"
              class="text-xs"
              data-testid="analysis-zero"
            >
              {{ t('video.analysis.zeroAdvice') }}
            </p>
            <p
              v-if="partialText"
              class="text-xs"
              data-testid="analysis-partial"
            >
              <UIcon
                name="i-lucide-alert-triangle"
                class="mr-1 inline-block align-text-bottom"
              />{{ partialText }}
            </p>
            <p
              v-if="latestShots"
              class="text-xs text-muted"
              data-testid="analysis-shots"
            >
              {{ t(`video.analysis.shots.${latestShots.status}`) }}
            </p>
            <div
              v-if="canRerun"
              class="flex items-center gap-2"
            >
              <UButton
                size="xs"
                variant="soft"
                icon="i-lucide-rotate-cw"
                :loading="rerunning"
                data-testid="rerun-serve"
                @click="rerunServe"
              >
                {{ t('video.analysis.rerun') }}
              </UButton>
              <span
                v-if="rerunMessage"
                class="text-xs"
              >{{ rerunMessage }}</span>
            </div>
          </div>
        </div>
        <div
          v-if="!upload.busy.value"
          class="flex flex-wrap items-center gap-2"
        >
          <UButton
            color="neutral"
            variant="outline"
            size="sm"
            :icon="replaceMode ? 'i-lucide-x' : 'i-lucide-refresh-cw'"
            data-testid="toggle-replace"
            @click="replaceMode = !replaceMode"
          >
            {{ replaceMode ? t('video.actions.replaceCancel') : t('video.actions.replace') }}
          </UButton>
          <!-- 利用者の削除 (REQ-010): 1 回目で確認の文言、2 回目で実行 (ブラウザの確認ダイアログは使わない) -->
          <UButton
            v-if="!confirmDelete"
            color="error"
            variant="ghost"
            size="sm"
            icon="i-lucide-trash-2"
            data-testid="delete-video"
            @click="confirmDelete = true"
          >
            {{ t('video.retention.delete') }}
          </UButton>
          <template v-else>
            <span class="text-xs">{{ t('video.retention.deleteConfirm') }}</span>
            <UButton
              color="error"
              size="sm"
              :loading="retentionBusy"
              data-testid="delete-video-confirm"
              @click="deleteNow"
            >
              {{ t('video.retention.deleteYes') }}
            </UButton>
            <UButton
              color="neutral"
              variant="ghost"
              size="sm"
              data-testid="delete-video-cancel"
              @click="confirmDelete = false"
            >
              {{ t('video.retention.deleteNo') }}
            </UButton>
          </template>
        </div>
      </div>
      <p
        v-if="retentionMessage"
        class="mt-2 text-xs"
        data-testid="retention-message"
      >
        {{ retentionMessage }}
      </p>
    </UCard>

    <!-- 撮影の仕方 (REQ-011。文章は docs/guide/shooting-guide.md) -->
    <UCard data-testid="shooting-guide">
      <h2 class="mb-2 font-semibold">
        {{ t('video.guide.title') }}
      </h2>
      <div class="grid gap-4 md:grid-cols-2">
        <figure>
          <img
            src="/img/shooting-guide.svg"
            :alt="t('video.guide.figure.alt')"
            class="w-full rounded border border-default"
            data-testid="shooting-figure"
          >
          <figcaption class="mt-2 space-y-1 text-xs text-muted">
            <p><span class="mr-1 inline-block rounded-full bg-info px-1.5 text-white">1</span>{{ t('video.guide.figure.c1') }}</p>
            <p><span class="mr-1 inline-block rounded-full bg-info px-1.5 text-white">2</span>{{ t('video.guide.figure.c2') }}</p>
            <p><span class="mr-1 inline-block rounded-full bg-info px-1.5 text-white">3</span>{{ t('video.guide.figure.c3') }}</p>
            <p><span class="mr-1 inline-block rounded-full bg-info px-1.5 text-white">4</span>{{ t('video.guide.figure.c4') }}</p>
          </figcaption>
        </figure>
        <div class="space-y-3 text-sm">
          <div>
            <p class="mb-1 font-medium">
              {{ t('video.guide.must.title') }}
            </p>
            <ul class="list-disc space-y-1 pl-5">
              <li>{{ t('video.guide.must.p1') }}</li>
              <li>{{ t('video.guide.must.p2') }}</li>
            </ul>
          </div>
          <div>
            <p class="mb-1 font-medium text-muted">
              {{ t('video.guide.nice.title') }}
            </p>
            <ul class="list-disc space-y-1 pl-5 text-muted">
              <li>{{ t('video.guide.nice.p1') }}</li>
              <li>{{ t('video.guide.nice.p2') }}</li>
              <li>{{ t('video.guide.nice.p3') }}</li>
            </ul>
            <p class="mt-1 text-xs text-muted">
              {{ t('video.guide.nice.note') }}
            </p>
          </div>
        </div>
      </div>
      <details class="mt-2 text-sm text-muted">
        <summary class="cursor-pointer">
          {{ t('video.guide.more') }}
        </summary>
        <p class="mt-1">
          {{ t('video.guide.details') }}
        </p>
      </details>
    </UCard>

    <!-- 同意とアップロード (REQ-002 / 003 / 404) -->
    <UCard
      v-if="showForm"
      data-testid="upload-form"
    >
      <UAlert
        v-if="current && replaceMode"
        class="mb-4"
        color="warning"
        variant="soft"
        icon="i-lucide-triangle-alert"
        :title="t('video.file.replaceWarning')"
        data-testid="replace-warning"
      />
      <h2 class="mb-2 font-semibold">
        {{ t('video.consent.title') }}
      </h2>
      <div class="space-y-2">
        <UCheckbox
          v-model="upload.consentUpload.value"
          :label="t('video.consent.upload')"
          :disabled="upload.busy.value"
          data-testid="consent-upload"
        />
        <UCheckbox
          v-model="upload.consentAnalyze.value"
          :label="t('video.consent.analyze')"
          :disabled="upload.busy.value"
          data-testid="consent-analyze"
        />
        <UCheckbox
          v-model="upload.consentDelete.value"
          :label="t('video.consent.delete_after_input')"
          :disabled="upload.busy.value"
          data-testid="consent-delete"
        />
        <UCheckbox
          v-model="upload.learningOptIn.value"
          :label="t('video.consent.learning_opt_in')"
          :disabled="upload.busy.value"
          data-testid="consent-learning"
        />
        <p class="text-xs text-muted">
          <NuxtLink
            to="/privacy"
            class="underline"
            target="_blank"
          >{{ t('video.consent.privacy_link') }}</NuxtLink>
        </p>
      </div>

      <div class="mt-4 space-y-2">
        <label class="block text-sm font-medium">{{ t('video.file.label') }}</label>
        <input
          ref="fileInput"
          type="file"
          accept="video/mp4,video/quicktime,video/webm,.mp4,.mov,.webm,.m4v"
          class="block w-full text-sm"
          :disabled="upload.busy.value"
          data-testid="file-input"
          @change="onFileChange"
        >
        <p
          v-if="fileInfo"
          class="text-sm"
          data-testid="file-info"
        >
          {{ fileInfo }}
        </p>
        <UAlert
          v-if="checkErrorText"
          color="error"
          variant="soft"
          :title="checkErrorText"
          data-testid="check-error"
        />
        <p class="text-xs text-muted">
          {{ t('video.file.resumeHint') }}
        </p>
      </div>

      <div
        v-if="phaseText"
        class="mt-4 space-y-2"
        data-testid="progress"
      >
        <p class="text-sm">
          {{ phaseText }}
        </p>
        <UProgress
          :model-value="upload.progress.value.phase === 'uploaded' ? 100 : Math.round(upload.progress.value.ratio * 100)"
          :max="100"
          :indeterminate="upload.progress.value.phase === 'initializing' || upload.progress.value.phase === 'completing' || upload.progress.value.phase === 'checking'"
        />
      </div>
      <UAlert
        v-if="uploadErrorText"
        class="mt-4"
        color="error"
        variant="soft"
        :title="uploadErrorText"
        data-testid="upload-error"
      />

      <div class="mt-4 flex flex-wrap gap-2">
        <UButton
          color="primary"
          icon="i-lucide-upload"
          :disabled="!upload.canStart.value"
          data-testid="start-upload"
          @click="upload.start()"
        >
          {{ t('video.consent.submit') }}
        </UButton>
        <UButton
          v-if="upload.progress.value.phase === 'uploading' || upload.progress.value.phase === 'hashing'"
          color="neutral"
          variant="outline"
          data-testid="cancel-upload"
          @click="upload.cancel()"
        >
          {{ t('video.actions.cancel') }}
        </UButton>
        <UButton
          v-if="upload.file.value && upload.progress.value.phase !== 'uploaded' && !upload.busy.value"
          color="neutral"
          variant="ghost"
          data-testid="discard-upload"
          @click="upload.discard(); if (fileInput) fileInput.value = ''"
        >
          {{ t('video.actions.discard') }}
        </UButton>
      </div>
    </UCard>

    <!-- 試合区間 (REQ-006)。アップロード済みの原本に対して -->
    <UCard
      v-if="segmentTarget && segmentTarget.status !== 'uploading'"
      data-testid="segment"
    >
      <h2 class="mb-2 font-semibold">
        {{ t('video.segment.title') }}
      </h2>
      <p class="mb-2 text-sm text-muted">
        {{ t('video.segment.hint') }}
      </p>
      <video
        v-if="localUrl"
        ref="videoEl"
        :src="localUrl"
        controls
        preload="metadata"
        class="mb-3 w-full rounded bg-black"
        data-testid="local-video"
      />
      <div
        v-else
        class="mb-3 space-y-2 text-sm text-muted"
      >
        <p>{{ t('video.segment.noLocalFile') }}</p>
        <input
          type="file"
          accept="video/mp4,video/quicktime,video/webm,.mp4,.mov,.webm,.m4v"
          class="block text-sm"
          data-testid="local-file-input"
          @change="setLocalUrl(($event.target as HTMLInputElement).files?.[0] ?? null)"
        >
      </div>
      <div class="grid gap-3 sm:grid-cols-2">
        <div class="space-y-1">
          <label class="block text-sm font-medium">{{ t('video.segment.firstServe') }}</label>
          <div class="flex items-center gap-2">
            <UInput
              v-model.number="firstServeSec"
              type="number"
              min="0"
              step="0.1"
              class="w-32"
              data-testid="first-serve-sec"
            />
            <span class="text-sm text-muted">{{ t('video.segment.seconds') }}</span>
            <UButton
              v-if="localUrl"
              size="sm"
              variant="soft"
              data-testid="first-serve-here"
              @click="markHere('first')"
            >
              {{ t('video.segment.here') }}
            </UButton>
            <UButton
              v-if="localUrl && firstServeSec != null"
              size="sm"
              variant="ghost"
              icon="i-lucide-play"
              :aria-label="t('video.segment.firstServe')"
              @click="seekTo(firstServeSec)"
            />
          </div>
        </div>
        <div class="space-y-1">
          <label class="block text-sm font-medium">{{ t('video.segment.matchEnd') }}</label>
          <div class="flex items-center gap-2">
            <UInput
              v-model.number="matchEndSec"
              type="number"
              min="0"
              step="0.1"
              class="w-32"
              data-testid="match-end-sec"
            />
            <span class="text-sm text-muted">{{ t('video.segment.seconds') }}</span>
            <UButton
              v-if="localUrl"
              size="sm"
              variant="soft"
              data-testid="match-end-here"
              @click="markHere('end')"
            >
              {{ t('video.segment.here') }}
            </UButton>
            <UButton
              v-if="matchEndSec != null"
              size="sm"
              variant="ghost"
              icon="i-lucide-x"
              :aria-label="t('video.segment.clear')"
              @click="matchEndSec = null"
            />
          </div>
        </div>
      </div>
      <div class="mt-3 flex items-center gap-3">
        <UButton
          color="primary"
          :disabled="!canSaveSegment"
          :loading="segmentSaving"
          data-testid="save-segment"
          @click="saveSegment"
        >
          {{ t('video.segment.save') }}
        </UButton>
        <span
          v-if="segmentMessage"
          class="text-sm"
          :class="segmentMessage.ok ? 'text-primary' : 'text-error'"
          data-testid="segment-message"
        >{{ segmentMessage.text }}</span>
      </div>
    </UCard>

    <!-- コート 4 隅の校正 (REQ-005 / 201 / EDGE-002、VU-4) -->
    <UCard
      v-if="showCalibration"
      data-testid="calibration"
    >
      <h2 class="mb-2 font-semibold">
        {{ t('video.calibration.title') }}
      </h2>
      <p class="mb-2 text-sm text-muted">
        {{ t('video.calibration.hint') }}
      </p>
      <UAlert
        v-if="savedFirstServeMs == null"
        color="neutral"
        variant="soft"
        icon="i-lucide-info"
        :title="t('video.calibration.needFirstServe')"
        data-testid="calibration-need-first-serve"
      />
      <template v-else>
        <div
          v-if="reusable && calibration.points.value.length === 0"
          class="mb-2"
        >
          <UButton
            variant="soft"
            icon="i-lucide-copy"
            data-testid="reuse-corners"
            @click="reuseCorners"
          >
            {{ t('video.calibration.reuse', { source: t(`video.calibration.source.${reusable.source}`) }) }}
          </UButton>
        </div>
        <VideoCourtCalibrationPad
          v-if="localUrl && segmentTarget"
          :src="localUrl"
          :frame-ms="savedFirstServeMs"
          :width="segmentTarget.meta.width"
          :height="segmentTarget.meta.height"
          :points="calibration.points.value"
          :disabled="calibrationSaving"
          @tap="calibration.add"
        />
        <p
          v-else
          class="text-sm text-muted"
        >
          {{ t('video.segment.noLocalFile') }}
        </p>
        <UAlert
          v-if="calibration.invalid.value"
          class="mt-2"
          color="error"
          variant="soft"
          :title="t('video.calibration.invalid')"
          data-testid="calibration-invalid"
        />
        <div class="mt-3 flex flex-wrap items-center gap-2">
          <UButton
            color="primary"
            :disabled="!calibration.corners.value || calibrationSaving"
            :loading="calibrationSaving"
            data-testid="save-calibration"
            @click="saveCalibration"
          >
            {{ t('video.calibration.save') }}
          </UButton>
          <UButton
            variant="ghost"
            icon="i-lucide-undo-2"
            :disabled="calibration.points.value.length === 0"
            data-testid="undo-corner"
            @click="calibration.undo()"
          >
            {{ t('video.calibration.undo') }}
          </UButton>
          <UButton
            variant="ghost"
            icon="i-lucide-rotate-ccw"
            :disabled="calibration.points.value.length === 0"
            data-testid="reset-corners"
            @click="calibration.reset()"
          >
            {{ t('video.calibration.reset') }}
          </UButton>
          <span
            v-if="calibrationMessage"
            class="text-sm"
            :class="calibrationMessage.ok ? 'text-primary' : 'text-error'"
            data-testid="calibration-message"
          >{{ calibrationMessage.text }}</span>
        </div>
      </template>
    </UCard>
    <div
      v-else-if="segmentTarget?.court_corners"
      class="flex items-center gap-2 text-sm text-muted"
    >
      <span>{{ t('video.calibration.saved') }}</span>
      <UButton
        size="xs"
        variant="ghost"
        icon="i-lucide-pencil"
        data-testid="redo-calibration"
        @click="startRedo"
      >
        {{ t('video.calibration.redo') }}
      </UButton>
    </div>
  </div>
</template>
