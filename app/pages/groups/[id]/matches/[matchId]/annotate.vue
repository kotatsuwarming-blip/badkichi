<script setup lang="ts">
/**
 * annotate.vue — アノテーションスタジオ (記録済み試合への後付け注釈)。
 * 関連: TASK-0011 / REQ-001/003/101/107/108/201/405/407 / ui-design.md
 * 方針:
 *   - useAnnotationSession が全データ + カーソル + undo を所有。3モード composable は
 *     その構造的部分型を deps に受ける。record 画面には一切触れない (REQ-407)。
 *   - 動画: youtube = URL から即構築 / local = 方式A ファイル再選択 (REQ-107)。
 *   - ループ再生 (クイック決着窓・YouTube 打点窓) は本ページの setInterval で制御 (100ms 周期)。
 *   - キーボード: e.code ベースで捕捉 (Shift+数字が記号になるレイアウト差を回避)。
 *     Backspace = 直前1段 undo (REQ-108)。
 */
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import type { UseVideoPlayerReturn, VideoSource } from '~/types/video-playback'
import type { AnnotationMode, AnnotationProgress, AnnotationRally } from '~/types/shot-annotation'
import { useVideoPlayer } from '~/composables/useVideoPlayer'
import { useAnnotationSession } from '~/composables/useAnnotationSession'
import { useAnnotationProgress } from '~/composables/useAnnotationProgress'
import { QUICK_REASON_KEYS, useQuickPass } from '~/composables/useQuickPass'
import { useTypePass } from '~/composables/useTypePass'
import { usePositionPass } from '~/composables/usePositionPass'
import { useConfirmPass } from '~/composables/useConfirmPass'
import { useAnalysisJobs } from '~/composables/useAnalysisJobs'
import { createConfirmIo } from '~/utils/ai-draft/confirm-io'
import { focusSeekMs, isConfirmPass, isTimeField } from '~/utils/ai-draft/confirm'
import { extendWindow } from '~/utils/annotation/offset'
import { isTextEntryTarget } from '~/utils/keyboard-target'

const route = useRoute()
const router = useRouter()
const matchId = route.params.matchId as string
const groupId = route.params.id as string

const { t } = useI18n()
const toast = useToast()

const session = useAnnotationSession(matchId)
const { progress: passProgress } = useAnnotationProgress({
  rallies: session.rallies,
  shotsByRally: session.shotsByRally
})
const quick = useQuickPass(session)
const typePass = useTypePass(session)
const positionPass = usePositionPass(session)
// 確認モード (ADL-3 #114): 予測の読みと確定は io (Supabase) 経由。動画と キーは本ページ
const confirmPass = useConfirmPass({
  rallies: session.rallies,
  roster: session.roster,
  cursor: session.cursor,
  shotsOf: session.shotsOf,
  goTo: session.goTo,
  reload: session.load,
  insertShot: (rallyId, position, ms) => session.insertShotAfter(rallyId, position, ms),
  deleteShot: shotId => session.deleteShotAt(shotId),
  restoreShot: (shotId, rallyId, shotNumber) => session.restoreShotAt(shotId, rallyId, shotNumber),
  io: createConfirmIo(useSupabaseClient(), matchId)
})
/** モードバーの進捗: 3 パス + 確認 (下書きのあるラリーのうち確認済み) */
const progress = computed<AnnotationProgress[]>(() => {
  const c = confirmPass.progress.value
  const nextRally = c.nextRallyId ? session.findRally(c.nextRallyId) : null
  return [
    ...passProgress.value,
    { mode: 'confirm', done: c.done, total: c.total, nextCursor: nextRally ? { setId: nextRally.setId, rallyId: nextRally.id, shotId: null } : null }
  ]
})

// ---- 動画プレーヤー (ADR-010: ブラウザ専用 API のため CSR 前提) ----
const player = shallowRef<UseVideoPlayerReturn | null>(null)

function initPlayer(src: VideoSource): void {
  player.value = useVideoPlayer(src)
}

function onLocalFileChange(event: Event): void {
  const file = (event.target as HTMLInputElement).files?.[0]
  if (file) initPlayer({ type: 'local', file })
}

// ---- モード制御 ----
function startMode(mode: AnnotationMode): void {
  session.setMode(mode)
  if (mode === 'quick') quick.start()
  else if (mode === 'type') typePass.start()
  else if (mode === 'confirm') {
    void confirmPass.load().then(() => {
      if (isConfirmPass(route.query.pass)) confirmPass.setPass(route.query.pass) // ?pass= で段を指定 (ADL-21a)。無ければ start が既定の段を選ぶ
      if (session.mode.value === 'confirm') confirmPass.start() // 読み込み中に別モードへ移ったらカーソルを動かさない
    })
  } else positionPass.start()
}

/** 一括却下のあと、そのラリーを既存の決まり方パスで入力し直す (REQ-012) */
function goQuickFromConfirm(rallyId: string): void {
  startMode('quick')
  quick.goToRally(rallyId)
  replayWindow()
}

/** 打点パスの現在位置へ動画を合わせる (local = 静止 / YouTube = スローループ頭) */
function seekPositionAnchor(): void {
  const p = player.value
  if (!p) return
  if (session.isYoutube.value) {
    const window_ = positionPass.loopWindow.value
    if (!window_) return
    p.controls.seekToMs(window_.fromMs)
    p.controls.setPlaybackRate(0.5)
    playVideo(p)
  } else {
    const anchor = positionPass.anchorMs.value
    if (anchor === null) return
    p.controls.seekToMs(anchor)
    p.controls.pause()
  }
}

/**
 * ラリー一覧からのジャンプ。watcher 任せにせず動画も明示的に駆動する —
 * 現在いるラリーを再選択した場合は computed が変化せず watcher が発火しないため
 * (ドッグフーディング 2026-08-03「押しても遷移できない」)。
 */
function jumpToRally(rally: AnnotationRally): void {
  const mode = session.mode.value
  if (mode === 'quick') {
    quick.goToRally(rally.id)
    replayWindow()
  } else if (mode === 'type') {
    typePass.goToRally(rally.id)
    seekTypeAnchor()
  } else if (mode === 'confirm') {
    confirmPass.goToRally(rally.id)
    replayWindow()
  } else {
    positionPass.goToRally(rally.id)
    seekPositionAnchor()
  }
}

const activeRallyId = computed(() => session.cursor.value?.rallyId ?? null)

// ---- ループ再生制御 (決まり方の決着窓 / 種別・全ショットの打球窓、REQ-004 / REQ-101) ----
// 種別パスは動きがないと判定できないためローカル動画でもループする (2026-08-03 再設計)
const baseLoopWindow = computed(() => {
  if (session.mode.value === 'quick') return quick.loopWindow.value
  if (session.mode.value === 'type') return typePass.loopWindow.value
  if (session.mode.value === 'confirm') return confirmPass.focusLoopWindow.value ?? confirmPass.loopWindow.value // ラリー全体 (REQ-010)。段 3 の球種の焦点は打球窓 (ADL-27 #444)
  if (session.mode.value === 'position' && session.isYoutube.value) return positionPass.loopWindow.value
  return null
})

// ショットが窓に収まっていないときの手動延長 (前後独立・累積。ヒアリング2026-08-29)
const LOOP_EXTEND_STEP_MS = 1000
const loopExtendBeforeMs = ref(0)
const loopExtendAfterMs = ref(0)
const activeLoopWindow = computed(() => {
  const w = baseLoopWindow.value
  if (!w) return null
  return extendWindow(w, loopExtendBeforeMs.value, loopExtendAfterMs.value)
})
// 対象ショット (= 既定窓) が変わったら延長をリセット
watch(() => (baseLoopWindow.value ? `${baseLoopWindow.value.fromMs}:${baseLoopWindow.value.toMs}` : null), () => {
  loopExtendBeforeMs.value = 0
  loopExtendAfterMs.value = 0
})

/** 前へ延長: 広げた区間をすぐ確認できるよう新しい開始点から再生 */
function extendLoopBefore(): void {
  if (!baseLoopWindow.value) return
  loopExtendBeforeMs.value += LOOP_EXTEND_STEP_MS
  const w = activeLoopWindow.value
  const p = player.value
  if (!w || !p) return
  p.controls.seekToMs(w.fromMs)
  playVideo(p)
}

/** 後ろへ延長: クイックパスの通し方式で停止済みでも続きが見えるよう再生を再開 */
function extendLoopAfter(): void {
  if (!baseLoopWindow.value) return
  loopExtendAfterMs.value += LOOP_EXTEND_STEP_MS
  const p = player.value
  if (p && p.state.value.status !== 'playing') playVideo(p)
}

let loopTimer: ReturnType<typeof setInterval> | null = null

function tickLoop(): void {
  const window_ = activeLoopWindow.value
  const p = player.value
  if (!window_ || !p) return
  const current = p.controls.getCurrentTimeMs()
  if (current === null || current <= window_.toMs) return
  if (session.mode.value === 'quick' || session.mode.value === 'confirm') {
    // 決まり方パスと確認モードは通し方式: 窓を1回再生したら停止して入力待ち
    // (ループ再生より速い、ドッグフーディング 2026-07-29)。再視聴は「もう一度見る」
    if (p.state.value.status === 'playing') p.controls.pause()
  } else {
    // 種別・打点の打球窓は瞬間を探すためループ維持
    p.controls.seekToMs(window_.fromMs)
  }
}

/** 決着窓の再視聴 (クイックパス) */
function replayWindow(): void {
  const window_ = activeLoopWindow.value
  const p = player.value
  if (!window_ || !p) return
  p.controls.seekToMs(window_.fromMs)
  playVideo(p)
}

// 窓が変わったら窓頭から再生 (種別・打点の打球窓は 0.5x スロー、ui-design.md)。
// 確認モードの窓はラリー全体 (REQ-010) で、行の更新 (打刻の確定で窓の終わりが伸びる、確定・訂正で行が作り直される) のたびに
// 同じ値でも新しいオブジェクトになる。同じラリーの中では窓頭に戻さない: 打刻を入れた直後はそのフレームに留まる (作者の指摘 2026-12-28、ADL-15)。
// ラリーが変わったとき (N / B / 一括確認後の移動) と、確認モードに入ったときだけ窓頭から再生する。
// 例外は段 3 (球種) の打球窓 (ADL-27 #444): 焦点のショットが変わるたびに、直前の打からその打球までを 0.5 倍速で 1 回流す
// (球種は静止画では判断できない。種別パスと同じ)。同じ窓の作り直し (行の更新) では流し直さない
let loopWindowRallyId: string | null = null
let shotWindowKey: string | null = null
watch(activeLoopWindow, (window_) => {
  const p = player.value
  if (!window_ || !p) return
  if (session.mode.value === 'confirm') {
    const rallyId = confirmPass.currentRally.value?.id ?? null
    const sameRally = rallyId === loopWindowRallyId
    loopWindowRallyId = rallyId
    const shotWindow = confirmPass.focusLoopWindow.value !== null
    const key = shotWindow ? `${rallyId}:${window_.fromMs}:${window_.toMs}` : null
    const sameShotWindow = key !== null && key === shotWindowKey
    shotWindowKey = key
    if (sameRally && (!shotWindow || sameShotWindow)) {
      if (!shotWindow) p.controls.setPlaybackRate(1) // 段 3 から他の段 / 項目へ戻ったら等速に戻す
      return
    }
    p.controls.seekToMs(window_.fromMs)
    p.controls.setPlaybackRate(shotWindow ? 0.5 : 1)
    playVideo(p)
    return
  }
  loopWindowRallyId = null
  shotWindowKey = null
  p.controls.seekToMs(window_.fromMs)
  if (session.mode.value !== 'quick') p.controls.setPlaybackRate(0.5)
  playVideo(p)
})

// ローカル打点パス: ショットが変わったらアンカーへシークして静止 (REQ-009)
watch(
  () => [session.mode.value, session.isYoutube.value, positionPass.anchorMs.value] as const,
  ([mode, youtube, anchor]) => {
    const p = player.value
    if (mode !== 'position' || youtube || anchor === null || !p) return
    p.controls.seekToMs(anchor)
    p.controls.pause()
  }
)

/**
 * 未再生の YouTube に静止画を出す (ADL-9 #313)。
 * 未再生 (unstarted) のプレーヤーへのシークは loadVideoById (= 自動再生) になる。その直後に pause すると最初のフレームが
 * 描かれる前に止まり黒いままになる (Preview で確認)。再生が始まった (playing) 時点で止め、狙いの時刻へ合わせ直す。
 * 人が押した再生 (窓の再生・R など) は止めない
 */
let stillPendingMs: number | null = null
watch(() => player.value?.state.value.status, (s) => {
  if (stillPendingMs === null || !s) return
  if (s === 'playing') {
    const ms = stillPendingMs
    stillPendingMs = null
    const p = player.value
    if (!p) return
    p.controls.pause()
    p.controls.seekToMs(ms)
  } else if (s === 'paused' || s === 'ended') {
    stillPendingMs = null
  }
})
function playVideo(p: UseVideoPlayerReturn): void {
  stillPendingMs = null
  p.controls.play()
}

function seekAndPause(ms: number): void {
  const p = player.value
  if (!p) return
  if (session.isYoutube.value && p.state.value.status === 'unstarted') {
    stillPendingMs = ms
    p.controls.seekToMs(ms)
    return
  }
  stillPendingMs = null
  p.controls.seekToMs(ms)
  p.controls.pause()
}

// 確認モード (ADL-9 #313): 焦点が打球時刻 / 開始時刻の項目に移ったら、その時刻で止めてフレームを見せる。
// ラリーが変わった直後 (N / B / 一括確認後の移動) は窓頭からの再生 (REQ-010) に任せ、同じラリー内の移動だけ
let seekFocusRallyId: string | null = null
watch(
  () => [session.mode.value, confirmPass.currentRally.value?.id ?? null, confirmPass.focused.value] as const,
  ([mode, rallyId, focused]) => {
    if (mode !== 'confirm') return
    const sameRally = rallyId === seekFocusRallyId
    seekFocusRallyId = rallyId
    if (!sameRally || !focused) return
    const ms = focusSeekMs(focused, confirmPass.focusedField.value, confirmPass.currentValueOf(focused))
    if (ms !== null) seekAndPause(ms)
  }
)

/** 種別パスの現在位置へ動画を合わせる (常にスローループ。2026-08-03 再設計) */
function seekTypeAnchor(): void {
  const p = player.value
  const window_ = typePass.loopWindow.value
  if (!p || !window_) return
  p.controls.seekToMs(window_.fromMs)
  p.controls.setPlaybackRate(0.5)
  playVideo(p)
}

/** 確認モード: 動画の現在のフレームにショットを足す (A キー / パネルのボタン。REQ-037 の手動追加、ADL-22 #432)。フレーム送り中ならその時刻 */
function addShotAtCurrentFrame(): Promise<void> {
  const ms = confirmPass.pendingMs.value ?? player.value?.state.value.currentTimeMs ?? null
  if (ms === null) return Promise.resolve()
  return confirmPass.addShotAt(Math.round(ms))
}

// ---- ショット行の補正 (押し損ね/押しすぎ、ドッグフーディング 2026-07-29) ----
async function onInsertShot(): Promise<void> {
  const rally = typePass.currentRally.value
  if (!rally) return
  const shots = typePass.currentShots.value
  const current = typePass.currentShot.value
  const position = current ? shots.findIndex(s => s.id === current.id) : shots.length
  const ok = await session.insertShotAt(rally.id, position)
  if (ok) typePass.start() // 再読込後、最初の未入力 (= 挿入行) から再開
}

async function onDeleteShot(): Promise<void> {
  const current = typePass.currentShot.value
  if (!current) return
  const ok = await session.deleteShotAt(current.id)
  if (ok) typePass.start()
}

/** 種別パスのショットチップからのジャンプ。動画も追従させる */
function onJumpShotType(shotId: string): void {
  typePass.goToShot(shotId)
  seekTypeAnchor()
}

/** 打点パスのショットチップからのジャンプ (2026-08-03)。動画も現在位置へ追従させる */
function onJumpShot(shotId: string): void {
  positionPass.goToShot(shotId)
  seekPositionAnchor()
}

// 打点パス側のショット行補正 (2026-08-02。挿入位置 = 現在のショット)
async function onInsertShotPosition(): Promise<void> {
  const rally = positionPass.currentRally.value
  if (!rally) return
  const shots = session.shotsOf(rally.id)
  const current = positionPass.currentShot.value
  const position = current ? shots.findIndex(s => s.id === current.id) : shots.length
  const ok = await session.insertShotAt(rally.id, position)
  if (ok) positionPass.start() // 再読込後、最初の未注釈 (= 挿入行) から再開
}

async function onDeleteShotPosition(): Promise<void> {
  const current = positionPass.currentShot.value
  if (!current) return
  const ok = await session.deleteShotAt(current.id)
  if (ok) positionPass.start()
}

// ---- キーボード (REQ-007 / REQ-108)。e.code で数字段の Shift 記号化を回避 ----
function codeToKey(code: string): string | null {
  const digit = /^Digit(\d)$/.exec(code)
  if (digit?.[1] !== undefined) return digit[1]
  const letter = /^Key([A-Z])$/.exec(code)
  if (letter?.[1] !== undefined) return letter[1].toLowerCase()
  return null
}

function onKeydown(event: KeyboardEvent): void {
  if (isTextEntryTarget(event.target)) return
  if (event.key === 'Backspace' && session.mode.value !== 'confirm') {
    // 他モードの直前の patch を戻す。確認モードの Backspace は下の onConfirmKeydown (却下の取り消し、ADL-25 #439。確定は追記のみで取り消せない)
    event.preventDefault()
    undoAndReposition()
    return
  }
  // ループ窓の手動延長: , = 前へ / . = 後ろへ (種別・打点のキー入力と衝突しない記号キー、2026-08-29)
  if (event.code === 'Comma' || event.code === 'Period') {
    if (baseLoopWindow.value) {
      event.preventDefault()
      if (event.code === 'Comma') extendLoopBefore()
      else extendLoopAfter()
    }
    return
  }
  // 確認モード (ADL-3): 専用キーは他モードで使っていないもの (REQ-015)。項目の訂正キーは焦点の項目だけが解釈する
  if (session.mode.value === 'confirm') {
    if (onConfirmKeydown(event)) event.preventDefault()
    return
  }
  const key = codeToKey(event.code)
  if (key === null) return
  // 種別パス: 種別キー → (3打目以降) 1/2 で打者 (キーボード専用、2026-08-03 再設計)
  if (session.mode.value === 'type') {
    event.preventDefault()
    if (typePass.awaitingHitter.value) {
      const idx = key === '1' ? 0 : key === '2' ? 1 : null
      const candidate = idx === null ? undefined : typePass.hitterCandidates.value[idx]
      if (candidate) typePass.selectHitter(candidate.playerId)
      return
    }
    typePass.inputType(key, { backhand: event.shiftKey })
    return
  }
  // 全ショットパス: 種別の同時入力 (前進はタップ側。2026-08-02。Shift = バックハンド)。
  // 打者二択の待機中は 1/2 キーで選択 (カーソルをコートから動かさない、2026-08-03)
  if (session.mode.value === 'position') {
    event.preventDefault()
    if (positionPass.awaitingHitter.value) {
      const idx = key === '1' ? 0 : key === '2' ? 1 : null
      const candidate = idx === null ? undefined : positionPass.hitterCandidates.value[idx]
      if (candidate) positionPass.selectHitter(candidate.playerId)
      return
    }
    positionPass.setType(key, { backhand: event.shiftKey })
    return
  }
  // クイックパス: 数字キーで end_reason を直接入力 (D6 初期値の割当)
  if (session.mode.value === 'quick' && quick.step.value === 'reason') {
    const reason = QUICK_REASON_KEYS.find(([k]) => k === key)?.[1]
    if (reason) {
      event.preventDefault()
      quick.selectEndReason(reason)
    }
  }
}

/** 確認モードのキー。処理したら true (preventDefault する) */
function onConfirmKeydown(event: KeyboardEvent): boolean {
  if (event.metaKey || event.ctrlKey || event.altKey) return false // ブラウザのショートカットは通す
  confirmPass.noteActivity()
  switch (event.code) {
    case 'Enter':
      void confirmPass.confirmCurrent()
      return true
    case 'KeyX':
      void confirmPass.rejectCurrent()
      return true
    case 'ArrowDown':
      confirmPass.focusNext()
      return true
    case 'ArrowUp':
      confirmPass.focusPrev()
      return true
    case 'Tab':
      confirmPass.focusNextLow()
      return true
    case 'KeyN':
      confirmPass.nextRally()
      replayWindow()
      return true
    case 'KeyB':
      confirmPass.prevRally()
      replayWindow()
      return true
    case 'BracketLeft': // ADL-21a: 段の切り替え (1 ラリー / 2 時刻 / 3 球種 / 全部)
      confirmPass.prevPass()
      return true
    case 'BracketRight':
      confirmPass.nextPass()
      return true
    case 'ArrowLeft':
    case 'ArrowRight': {
      const f = confirmPass.focused.value
      if (!f || !isTimeField(f.field)) return false
      const frames = (event.code === 'ArrowRight' ? 1 : -1) * (event.shiftKey ? 10 : 1)
      confirmPass.stepFrame(frames)
      const ms = confirmPass.pendingMs.value
      if (ms !== null) seekAndPause(ms)
      return true
    }
    case 'KeyF':
      void confirmPass.commitFrame()
      return true
    case 'Backspace': // ADL-25 #439: 却下の取り消し (焦点が却下済みならその候補、そうでなければ直前の − / X)
      if (!confirmPass.canUndoReject.value) return true // 確認モードでは他の取り消しは無い (追記のみ)
      void confirmPass.undoReject()
      return true
    case 'KeyA': // ADL-22 #432: 現在のフレームにショットを足す (段 2 / 全部)。A は球種キーに無い
      if (!confirmPass.canAddShot.value) return false
      void addShotAtCurrentFrame()
      return true
    case 'Period': // ADL-27 #444: 段 3 の打球窓をもう一度流す (焦点が球種の項目のときだけ)
      if (!confirmPass.focusLoopWindow.value) return false
      replayWindow()
      return true
    case 'Minus': // ADL-7 #296: 焦点のショット (行も候補も、ADL-23 #434) を「無い」に (Shift で以降も)。ショット以外では何もしない
      if (!confirmPass.canRejectCandidate.value) return false
      void confirmPass.rejectCandidate(event.shiftKey)
      return true
    default: {
      const key = codeToKey(event.code)
      if (key === null || !confirmPass.peekKey(key)) return false // 焦点の項目の訂正にならないキーは止めない
      void confirmPass.inputKey(key)
      return true
    }
  }
}

/**
 * 取り消し + 位置復元 (2026-08-03): session.undoLast はデータとカーソルを戻すが、
 * 各パスの内部位置は戻らず「歯抜けのまま次のショット入力」になっていた。
 * undo 成功後にカーソルへパスの位置を合わせ、動画も追従させる。
 */
async function undoAndReposition(): Promise<void> {
  const ok = await session.undoLast()
  if (!ok) return
  const cursor = session.cursor.value
  if (!cursor) return
  const mode = session.mode.value
  if (mode === 'position' && cursor.shotId) {
    positionPass.goToShot(cursor.shotId)
    seekPositionAnchor()
  } else if (mode === 'type' && cursor.shotId) {
    typePass.goToShot(cursor.shotId)
    seekTypeAnchor()
  } else if (mode === 'quick') {
    quick.goToRally(cursor.rallyId)
    replayWindow()
  }
}

// ---- 保存エラー通知 (EDGE-007: local は保持、通知のみ) ----
watch(session.saveError, (error) => {
  if (error) toast.add({ title: t('annotation.saveError'), color: 'error' })
})

/** ?mode= でパスへ直接入れる (試合一覧からの分岐導線用。既定はクイック) */
function initialMode(): AnnotationMode {
  const q = route.query.mode
  return q === 'type' || q === 'position' || q === 'quick' || q === 'confirm' ? q : 'quick'
}

/**
 * 作り直し (shots_refine、ADL-21b #426、REQ-039): 段 2 の出口で人が押す。サーバーが時刻の未確認を数えて 409 なら残りを出す。
 * 終わった (active が無くなった) ら下書きを読み直して段 3 の候補を入れ替える
 */
const analysis = useAnalysisJobs(matchId)
const refinePending = ref(false)
const refineState = computed(() => ({
  status: (analysis.data.value?.latest.shots_refine?.status ?? 'none') as 'none' | 'queued' | 'running' | 'done' | 'failed',
  pending: refinePending.value
}))
async function onRefine(setId: string): Promise<void> {
  refinePending.value = true
  try {
    await $fetch('/api/analysis/jobs', { method: 'POST', body: { match_id: matchId, stage: 'shots_refine', set_id: setId } })
    toast.add({ title: t('annotation.confirm.refineStarted'), color: 'success' })
    await analysis.refresh()
  } catch (e) {
    // 本番の Nitro はエラー応答の data / message を落とし statusMessage だけ残す (HTTP/2 では FetchError.statusMessage も空) → 本文の statusMessage を読む
    const err = e as { data?: { data?: { code?: string }, statusMessage?: string } }
    const code = err.data?.data?.code ?? err.data?.statusMessage ?? 'unknown'
    toast.add({
      title: code === 'analysis.timestamps_unconfirmed' ? t('annotation.confirm.refineUnconfirmed') : t('annotation.confirm.refineFailed', { code }),
      color: 'warning'
    })
  } finally {
    refinePending.value = false
  }
}
watch(analysis.active, (now, before) => {
  if (before && !now && session.mode.value === 'confirm') void confirmPass.load()
})

/** 段を URL に残す (?pass=) — 再読み込みや共有で同じ段から続けられる (ADL-21a) */
watch(confirmPass.pass, (p) => {
  if (route.query.pass === p) return
  void router.replace({ query: { ...route.query, pass: p } })
})

/** タブの表示切り替えは無操作として lead_time から除く (EDGE-002) */
function onVisibilityChange(): void {
  confirmPass.setHidden(document.hidden)
}

onMounted(async () => {
  window.addEventListener('keydown', onKeydown)
  void analysis.refresh() // 作り直しの状態 (ADL-21b)
  document.addEventListener('visibilitychange', onVisibilityChange)
  loopTimer = setInterval(tickLoop, 100)
  await session.load()
  const match = session.match.value
  if (match?.videoSourceType === 'youtube') {
    initPlayer({ type: 'youtube', url: match.videoSourceUrl })
  }
  startMode(initialMode())
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeydown)
  document.removeEventListener('visibilitychange', onVisibilityChange)
  if (loopTimer !== null) clearInterval(loopTimer)
})
</script>

<template>
  <UContainer class="space-y-4 py-4">
    <!-- ヘッダー -->
    <div class="flex flex-wrap items-center justify-between gap-2">
      <div class="flex items-center gap-2">
        <UButton
          :to="`/groups/${groupId}/matches`"
          variant="ghost"
          icon="i-lucide-arrow-left"
          size="sm"
        />
        <h1 class="text-lg font-semibold">
          {{ t('annotation.title') }}
        </h1>
      </div>
      <div class="flex items-center gap-2">
        <UButton
          variant="ghost"
          size="sm"
          icon="i-lucide-undo-2"
          @click="undoAndReposition()"
        >
          {{ t('annotation.undo') }}
        </UButton>
      </div>
    </div>

    <AnnotationModeBar
      :mode="session.mode.value"
      :progress="progress"
      @change="startMode"
      @resume="startMode"
    />

    <!-- 読込中 (初回だけ。確定後の読み直しでは動画とパネルを外さない = 再生位置を保つ) -->
    <div
      v-if="session.pending.value && !session.hasRallies.value"
      class="py-8 text-center text-sm text-neutral-500"
    >
      {{ t('annotation.loading') }}
    </div>

    <!-- ラリーなし (REQ-201) -->
    <UAlert
      v-else-if="!session.hasRallies.value"
      color="neutral"
      variant="subtle"
      icon="i-lucide-info"
      :title="t('annotation.noRallies')"
    >
      <template #actions>
        <UButton
          :to="`/groups/${groupId}/matches/${matchId}/record`"
          size="sm"
        >
          {{ t('annotation.goRecord') }}
        </UButton>
      </template>
    </UAlert>

    <template v-else>
      <!-- min-w-0: 動画がカラム幅を突き破って右パネルを隠すのを防ぐ -->
      <div class="grid gap-4 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <!-- 動画ペイン。lg では sticky にして、右の一覧が長くなっても (確認モードの 3 打目以降) 動画が画面に残る (ADL-18 #367) -->
        <div class="min-w-0 space-y-2 lg:sticky lg:top-4 lg:self-start">
          <!-- J/L スキップはクイックのみ (種別/打点は L がサーブ入力キー、2026-08-03) -->
          <VideoPlayer
            v-if="player"
            :player="player"
            @reselect-file="file => initPlayer({ type: 'local', file })"
          />
          <!-- ループ窓の手動延長 (ショットが窓に収まらないとき。ショット移動でリセット、2026-08-29) -->
          <div
            v-if="player && baseLoopWindow"
            class="flex items-center gap-2"
          >
            <UButton
              size="xs"
              variant="outline"
              icon="i-lucide-chevrons-left"
              data-testid="loop-extend-before"
              :title="t('annotation.loopExtendKeys')"
              @click="extendLoopBefore"
            >
              {{ t('annotation.loopExtendBefore') }}
            </UButton>
            <UButton
              size="xs"
              variant="outline"
              trailing-icon="i-lucide-chevrons-right"
              data-testid="loop-extend-after"
              :title="t('annotation.loopExtendKeys')"
              @click="extendLoopAfter"
            >
              {{ t('annotation.loopExtendAfter') }}
            </UButton>
            <span
              v-if="loopExtendBeforeMs > 0 || loopExtendAfterMs > 0"
              class="text-xs opacity-70"
              data-testid="loop-extend-status"
            >
              {{ t('annotation.loopExtended', { before: loopExtendBeforeMs / 1000, after: loopExtendAfterMs / 1000 }) }}
            </span>
          </div>
          <UAlert
            v-else-if="session.match.value?.videoSourceType === 'local'"
            color="info"
            variant="subtle"
            icon="i-lucide-file-video"
            :title="t('annotation.localReselect')"
          >
            <template #actions>
              <input
                type="file"
                accept="video/*"
                class="text-sm"
                @change="onLocalFileChange"
              >
            </template>
          </UAlert>
        </div>

        <!-- モード別入力パネル -->
        <div class="min-w-0">
          <AnnotationQuickPassPanel
            v-if="session.mode.value === 'quick'"
            :quick="quick"
            @replay="replayWindow"
          />
          <AnnotationTypePassPanel
            v-else-if="session.mode.value === 'type'"
            :type-pass="typePass"
            @toggle-hand="value => (typePass.recordHand.value = value)"
            @insert-shot="onInsertShot"
            @delete-shot="onDeleteShot"
            @jump-shot="onJumpShotType"
          />
          <AnnotationConfirmPassPanel
            v-else-if="session.mode.value === 'confirm'"
            :confirm="confirmPass"
            :roster="session.roster.value"
            :refine="refineState"
            @go-quick="goQuickFromConfirm"
            @add-shot="addShotAtCurrentFrame"
            @undo-reject="() => confirmPass.undoReject()"
            @replay="replayWindow"
            @refine="onRefine"
          />
          <AnnotationPositionPassPanel
            v-else
            :position-pass="positionPass"
            :seek-to="seekAndPause"
            :current-time-ms="() => player?.controls.getCurrentTimeMs() ?? null"
            @insert-shot="onInsertShotPosition"
            @delete-shot="onDeleteShotPosition"
            @toggle-hand="value => (positionPass.recordHand.value = value)"
            @jump-shot="onJumpShot"
          />
        </div>
      </div>

      <AnnotationRallyList
        :rallies="session.rallies.value"
        :shots-of="session.shotsOf"
        :active-rally-id="activeRallyId"
        @jump="jumpToRally"
      />
    </template>
  </UContainer>
</template>
