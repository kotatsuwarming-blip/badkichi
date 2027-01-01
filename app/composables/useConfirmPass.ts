/**
 * 【機能概要】: 確認モード (ADL-3 #114、ai-draft-loop REQ-010 〜 017) のモード composable。
 *   ラリー単位で予測 (ai_draft_field_states) を見せ、1 キーで一括確認 (confirm_rally_drafts)、1 操作で一括却下
 *   (reject_rally_drafts)、焦点の項目をキー / フレーム送り / コート図で訂正 (resolve_ai_drafts の corrected)。
 *   作業時間 lead_time_ms は「ラリー (または項目) が操作対象になってから」で、60 秒超の無操作とタブ非表示を除く (lead-time.ts)。
 * 【実装方針】: 他のパスと同じく session の構造的部分型を deps に受ける。DB との往復は deps の関数 (io) に閉じ込め、
 *   純関数 (utils/ai-draft/confirm.ts) で導出する。動画のループ窓は page の責務。
 */
import { computed, ref, shallowRef } from 'vue'
import type { ComputedRef, Ref } from 'vue'
import type { CandidateAnchor, DraftTargetType, FieldStateRow, ResolutionInput } from '~/types/ai-draft'
import { HINT_FIELD, isHintShotNumber } from '~/utils/ai-draft/draft-json'
import type { AnnotationCursor, AnnotationRally, AnnotationRosterEntry, AnnotationShot, CourtPoint, LoopWindow } from '~/types/shot-annotation'
import {
  CONFIRM_PASSES, DEFAULT_LOW_CONFIDENCE, buildRallyDrafts, confirmFieldsFor, confirmProgress, defaultPass, draftShotOrdinal, findField, focusTargets, passUnconfirmed, isTimeField, keyToCorrection, nextLowIndex, nextUnconfirmedRallyId, rejectShotPlan, scalarOf, serverFixups, shotFocusWindow, shotInsertPosition, stepFrames
} from '~/utils/ai-draft/confirm'
import type { DraftField, FocusTarget, RallyDraft, ConfirmPass } from '~/utils/ai-draft/confirm'
import { DEFAULT_IDLE_THRESHOLD_MS, leadTimeMs } from '~/utils/ai-draft/lead-time'
import type { LeadTimeEvent } from '~/utils/ai-draft/lead-time'

/** DB との往復 (page が Supabase client で実装。テストでは差し替え) */
export interface ConfirmPassIo {
  fetchStates: () => Promise<FieldStateRow[]>
  fetchAnchors: () => Promise<CandidateAnchor[]>
  /** fields = null で全項目 (従来)。段 2 は時刻の項目だけを渡す (confirm_rally_drafts の p_fields、ADL-21a #425、REQ-038) */
  confirmRally: (rallyId: string, leadTimeMs: number, fields: string[] | null) => Promise<number>
  rejectRally: (rallyId: string, leadTimeMs: number) => Promise<number>
  resolve: (items: ResolutionInput[]) => Promise<void>
}

export interface ConfirmPassDeps {
  rallies: Ref<AnnotationRally[]>
  roster: Ref<AnnotationRosterEntry[]>
  cursor: Ref<AnnotationCursor | null>
  shotsOf: (rallyId: string) => AnnotationShot[]
  goTo: (cursor: AnnotationCursor) => void
  /** 確定の後に rallies / shots を読み直す (一括確認で shot 行が増える) */
  reload: () => Promise<void>
  /** 並びの position 番目 (0 始まり) にショット行を 1 本足し、足した行の id を返す (session.insertShotAfter)。打球時刻は timestampMs。読み直しまで行う */
  insertShot: (rallyId: string, position: number, timestampMs: number) => Promise<string | null>
  /** shot 行を論理削除し、以降の打順を −1 する (session.deleteShotAt)。読み直しまで行う (ADL-23 #434) */
  deleteShot: (shotId: string) => Promise<boolean>
  /** 論理削除した shot 行を元の打順に戻す (session.restoreShotAt)。却下の取り消し (ADL-25 #439) */
  restoreShot: (shotId: string, rallyId: string, shotNumber: number) => Promise<boolean>
  io: ConfirmPassIo
  /** 時計 (テスト用)。既定 Date.now */
  now?: () => number
}

export interface UseConfirmPassReturn {
  pending: Ref<boolean>
  error: Ref<string | null>
  loaded: Ref<boolean>
  hasDrafts: ComputedRef<boolean>
  drafts: ComputedRef<Map<string, RallyDraft>>
  currentRally: ComputedRef<AnnotationRally | null>
  currentDraft: ComputedRef<RallyDraft | null>
  /** 段 (ADL-21a #425、REQ-036): rally / time / type / all。焦点の巡回・進捗・次の未確認はこの段の項目で数える */
  pass: Ref<ConfirmPass>
  /** 段を変える (焦点は先頭へ)。start の前に呼べば既定の段 (未完了の最初の段) を上書きする */
  setPass: (pass: ConfirmPass) => void
  nextPass: () => void
  prevPass: () => void
  /** 現在のラリーの、この段の未確認の項目数 */
  passUnconfirmed: ComputedRef<number>
  targets: ComputedRef<FocusTarget[]>
  focusIndex: Ref<number>
  focused: ComputedRef<FocusTarget | null>
  focusedField: ComputedRef<DraftField | null>
  /** 焦点が打球時刻のとき、フレーム送り中の値 (未確定) */
  pendingMs: Ref<number | null>
  lowThreshold: Ref<number>
  idleThresholdMs: Ref<number>
  setLowThreshold: (v: number) => void
  setIdleThresholdSec: (sec: number) => void
  /** 操作対象になってからの経過 (表示用、ms) */
  elapsedMs: ComputedRef<number>
  /** ラリー全体のループ窓 (開始 → 終了。終了が無ければ最後のショット + 3 秒) */
  loopWindow: ComputedRef<LoopWindow | null>
  /** 焦点が球種の項目のときだけ、そのショットの打球窓 (直前の打 〜 打球の 0.9 秒後)。他は null (ADL-27 #444) */
  focusLoopWindow: ComputedRef<LoopWindow | null>
  progress: ComputedRef<{ done: number, total: number, nextRallyId: string | null }>
  justRejected: Ref<boolean>
  load: () => Promise<void>
  start: () => void
  goToRally: (rallyId: string) => void
  nextRally: () => void
  prevRally: () => void
  focusNext: () => void
  focusPrev: () => void
  focusNextLow: () => void
  focusAt: (index: number) => void
  confirmCurrent: () => Promise<void>
  rejectCurrent: () => Promise<void>
  /** 焦点がショット (行) かショット候補のとき true: 「このショットは無い」が使える (ADL-7 #296、行は ADL-23 #434) */
  canRejectCandidate: ComputedRef<boolean>
  /** 焦点のショットを「無い」とする (through = true で同じラリーの以降も)。候補は全項目に rejected、行は論理削除 + 元の候補の却下 (rejectShotPlan) */
  rejectCandidate: (through: boolean) => Promise<void>
  /** 却下の取り消しができるとき true: 焦点が却下済みの項目、または直前の却下 (− / Shift+− / X) がこの画面で行われた (ADL-25 #439) */
  canUndoReject: ComputedRef<boolean>
  /** 却下の取り消し (Backspace)。焦点が却下済みならその候補 (行の項目ならその項目) の却下を void で戻す。そうでなければ直前の却下操作を戻す (void + 消した行の復元) */
  undoReject: () => Promise<void>
  /** 段 2 (時刻) か「全部」で、いまのラリーにショットを足せるか (ADL-22 #432) */
  canAddShot: ComputedRef<boolean>
  /** 現在のフレーム (ms) にショットを足す (REQ-037 の手動追加)。候補が行になっていなければ先に行にする (何も確定しない)。足した行の時刻に焦点を置く */
  addShotAt: (ms: number) => Promise<void>
  /** 焦点の項目へのキー入力。処理したら true */
  inputKey: (key: string) => Promise<boolean>
  /** そのキーが焦点の項目の訂正になるか (同期。preventDefault の判定用) */
  peekKey: (key: string) => boolean
  stepFrame: (frames: number) => void
  commitFrame: () => Promise<void>
  selectPoint: (point: CourtPoint) => Promise<void>
  /** 任意の操作 (無操作の判定に使う) */
  noteActivity: () => void
  /** タブの表示切り替え (EDGE-002) */
  setHidden: (hidden: boolean) => void
  /** 現在の値 (session の行) を表示用に */
  currentValueOf: (target: FocusTarget) => string | number | null
}

export function useConfirmPass(deps: ConfirmPassDeps): UseConfirmPassReturn {
  const now = deps.now ?? (() => Date.now())
  const pending = ref(false)
  const error = ref<string | null>(null)
  const loaded = ref(false)
  const rows = shallowRef<FieldStateRow[]>([])
  const anchors = shallowRef<CandidateAnchor[]>([])
  const lowThreshold = ref(DEFAULT_LOW_CONFIDENCE)
  const idleThresholdMs = ref(DEFAULT_IDLE_THRESHOLD_MS)
  function setLowThreshold(v: number): void {
    lowThreshold.value = Math.min(1, Math.max(0, Number.isFinite(v) ? v : DEFAULT_LOW_CONFIDENCE))
  }
  function setIdleThresholdSec(sec: number): void {
    idleThresholdMs.value = Math.max(5, Number.isFinite(sec) && sec > 0 ? sec : 60) * 1000
  }
  const index = ref(-1)
  const focusIndex = ref(0)
  const pass = ref<ConfirmPass>('all')
  let passChosen = false // 人 (か URL) が段を選んだら start で既定に戻さない
  const pendingMs = ref<number | null>(null)
  const justRejected = ref(false)
  const tick = ref(0) // elapsedMs の再計算用

  // ---- 作業時間 (REQ-016 / 017 / EDGE-002) ----
  let events: LeadTimeEvent[] = []
  let rallyFocusAt = 0
  let fieldFocusAt = 0
  let hidden = false

  function resetClock(): void {
    const t = now()
    events = [{ t, kind: 'focus' }]
    if (hidden) events.push({ t, kind: 'hidden' })
    rallyFocusAt = t
    fieldFocusAt = t
  }
  function noteActivity(): void {
    events.push({ t: now(), kind: 'activity' })
    tick.value++
  }
  function setHidden(h: boolean): void {
    hidden = h
    events.push({ t: now(), kind: h ? 'hidden' : 'visible' })
  }
  /** t0 の時点でタブが非表示だったか (直近の hidden / visible を見る) */
  function hiddenAt(t0: number): boolean {
    let h = false
    for (const e of events) {
      if (e.t > t0) break
      if (e.kind === 'hidden') h = true
      if (e.kind === 'visible') h = false
    }
    return h
  }
  function leadSince(t0: number): number {
    const opts = { idleThresholdMs: idleThresholdMs.value }
    const sub: LeadTimeEvent[] = [{ t: t0, kind: 'focus' }]
    if (hiddenAt(t0)) sub.push({ t: t0, kind: 'hidden' })
    sub.push(...events.filter(e => e.t > t0 && e.kind !== 'focus'))
    return leadTimeMs(sub, now(), opts)
  }
  const elapsedMs = computed(() => {
    void tick.value
    return rallyFocusAt ? leadSince(rallyFocusAt) : 0
  })

  // ---- 導出 ----
  const allShots = computed(() => deps.rallies.value.flatMap(r => deps.shotsOf(r.id)))
  const drafts = computed(() => buildRallyDrafts(
    rows.value, anchors.value,
    allShots.value.map(s => ({ id: s.id, rallyId: s.rallyId, shotNumber: s.shotNumber })),
    lowThreshold.value,
    rallyId => deps.rallies.value.find(r => r.id === rallyId)?.serverPlayerId ?? null
  ))
  const hasDrafts = computed(() => drafts.value.size > 0)
  const order = computed(() => deps.rallies.value.map(r => r.id))
  const currentRally = computed(() => deps.rallies.value[index.value] ?? null)
  const currentDraft = computed(() => (currentRally.value ? drafts.value.get(currentRally.value.id) ?? null : null))
  const targets = computed(() => focusTargets(currentDraft.value, pass.value))
  const passUnconfirmedCount = computed(() => (currentDraft.value ? passUnconfirmed(currentDraft.value, pass.value) : 0))
  const focused = computed(() => targets.value[focusIndex.value] ?? null)
  const focusedField = computed(() => findField(currentDraft.value, focused.value))
  const progress = computed(() => confirmProgress(order.value, drafts.value, pass.value))

  const loopWindow = computed<LoopWindow | null>(() => {
    const rally = currentRally.value
    if (!rally) return null
    const d = currentDraft.value
    const predicted = (field: string): number | null => {
      const v = d?.rallyFields.find(f => f.field === field)
      const s = v ? scalarOf(v.resolved ?? v.predicted) : null
      return typeof s === 'number' ? s : null
    }
    const from = rally.videoStartTimestampMs ?? predicted('start_ms')
    if (from === null) return null
    const shots = deps.shotsOf(rally.id)
    const lastShot = shots.map(s => s.annotatedTimestampMs ?? s.videoTimestampMs).filter((v): v is number => v !== null).pop()
    // 終了は人が合わせた値 (ADL-19) を優先、無ければ予測、無ければ最後の打球 + 3 s
    const to = rally.videoEndTimestampMs ?? predicted('end_ms') ?? (lastShot !== undefined ? lastShot + 3000 : from + 15000)
    return { fromMs: Math.max(0, from), toMs: Math.max(from + 1000, to) }
  })

  // 段 3 (球種) の焦点のショットの打球窓 (ADL-27 #444)。行は人の時刻 (annotated) を優先、候補 (行の無いショット) は予測の時刻
  const focusLoopWindow = computed<LoopWindow | null>(() => {
    const rally = currentRally.value
    const t = focused.value
    if (!rally || !t || t.field !== 'shot_type') return null
    const shots = deps.shotsOf(rally.id).map(s => ({ id: s.id, shotNumber: s.shotNumber, ms: s.annotatedTimestampMs ?? s.videoTimestampMs }))
    const me = t.targetType === 'shot' ? shots.find(s => s.id === t.targetId) : undefined
    const candidateMs = (): number | null => {
      const v = currentDraft.value?.shots.find(g => g.targetId === t.targetId)?.fields.find(f => f.field === 'timestamp_ms')
      const s = v ? scalarOf(v.resolved ?? v.predicted) : null
      return typeof s === 'number' ? s : null
    }
    const anchor = t.targetType === 'shot' ? me?.ms ?? null : candidateMs()
    if (anchor === null) return null
    return shotFocusWindow(anchor, me?.shotNumber ?? t.shotNumber, shots)
  })

  // ---- 読み込み ----
  async function load(): Promise<void> {
    pending.value = true
    error.value = null
    try {
      const [s, a] = await Promise.all([deps.io.fetchStates(), deps.io.fetchAnchors()])
      rows.value = s
      anchors.value = a
      loaded.value = true
    } catch (e) {
      error.value = e instanceof Error ? e.message : String(e)
    } finally {
      pending.value = false
    }
  }

  // ---- 巡回 ----
  function syncCursor(): void {
    const rally = currentRally.value
    if (!rally) return
    const f = focused.value
    const shotId = f && f.targetType === 'shot' ? f.targetId : null
    deps.goTo({ setId: rally.setId, rallyId: rally.id, shotId })
  }
  function setIndex(i: number): void {
    index.value = i
    focusIndex.value = 0
    pendingMs.value = null
    justRejected.value = false
    resetClock()
    syncCursor()
  }
  function setPass(p: ConfirmPass): void {
    passChosen = true
    if (p === pass.value) return
    pass.value = p
    focusIndex.value = 0
    pendingMs.value = null
    fieldFocusAt = now()
    syncCursor()
  }
  function nextPass(): void {
    setPass(CONFIRM_PASSES[(CONFIRM_PASSES.indexOf(pass.value) + 1) % CONFIRM_PASSES.length]!)
  }
  function prevPass(): void {
    setPass(CONFIRM_PASSES[(CONFIRM_PASSES.indexOf(pass.value) + CONFIRM_PASSES.length - 1) % CONFIRM_PASSES.length]!)
  }
  /** 最初の未確認ラリーから (無ければ先頭)。段が選ばれていなければ既定の段 (未完了の最初の段、REQ-036) にする */
  function start(): void {
    if (!passChosen) pass.value = defaultPass(drafts.value)
    const next = nextUnconfirmedRallyId(order.value, drafts.value, -1, pass.value)
    const i = next ? order.value.indexOf(next) : (order.value.length > 0 ? 0 : -1)
    setIndex(i)
  }
  function goToRally(rallyId: string): void {
    const i = order.value.indexOf(rallyId)
    if (i !== -1) setIndex(i)
  }
  function moveToNextUnconfirmed(): void {
    const next = nextUnconfirmedRallyId(order.value, drafts.value, index.value, pass.value)
    if (next) goToRally(next)
    else nextRally()
  }
  function nextRally(): void {
    if (index.value < order.value.length - 1) setIndex(index.value + 1)
  }
  function prevRally(): void {
    if (index.value > 0) setIndex(index.value - 1)
  }
  function focusAt(i: number): void {
    if (i < 0 || i >= targets.value.length) return
    focusIndex.value = i
    pendingMs.value = null
    fieldFocusAt = now()
    noteActivity()
    syncCursor()
  }
  function focusNext(): void {
    focusAt(Math.min(targets.value.length - 1, focusIndex.value + 1))
  }
  function focusPrev(): void {
    focusAt(Math.max(0, focusIndex.value - 1))
  }
  function focusNextLow(): void {
    const i = nextLowIndex(currentDraft.value, targets.value, focusIndex.value)
    if (i !== null) focusAt(i)
  }

  // ---- 確定 ----
  async function run(op: () => Promise<void>): Promise<void> {
    pending.value = true
    error.value = null
    try {
      await op()
      await Promise.all([deps.reload(), load()])
    } catch (e) {
      error.value = e instanceof Error ? e.message : String(e)
    } finally {
      pending.value = false
    }
  }

  /** 1 キーの一括確認 (REQ-011)。全部確定済みなら 0 件で移動だけ (EDGE-005) */
  async function confirmCurrent(): Promise<void> {
    const rally = currentRally.value
    if (!rally || !currentDraft.value) return
    const lead = leadSince(rallyFocusAt)
    const fixups = serverFixups(currentDraft.value) // 1 打目の打者はサーバー (ADL-17)。一括確認は予測の値で確定するので先に訂正を書く
    await run(async () => {
      if (fixups.length > 0) await deps.io.resolve(fixups)
      await deps.io.confirmRally(rally.id, lead, confirmFieldsFor(pass.value, currentDraft.value)) // 段 2 は時刻だけ (REQ-038)
    })
    if (!error.value) moveToNextUnconfirmed()
  }

  /** 1 操作の一括却下 (REQ-012)。その場に留まり、既存パスへの導線を出す */
  async function rejectCurrent(): Promise<void> {
    const rally = currentRally.value
    if (!rally || !currentDraft.value) return
    const lead = leadSince(rallyFocusAt)
    const before = rallyRowKeys(rally.id, st => st !== 'rejected') // 一括却下で rejected になった項目を控える (取り消し用、ADL-25)
    await run(async () => {
      await deps.io.rejectRally(rally.id, lead)
    })
    if (!error.value) {
      justRejected.value = true
      const became = rows.value.filter(r => r.state === 'rejected' && before.has(rowKey(r)))
      undoStack.push({ fields: became.map(r => ({ targetType: r.target_type, targetId: r.target_id, field: r.field })), shots: [] })
      undoDepth.value = undoStack.length
    }
  }

  const canAddShot = computed(() => !!currentRally.value && !!currentDraft.value && (pass.value === 'time' || pass.value === 'all'))
  /** ショットの時刻: 人の値 (session の行) → 無ければ下書きの予測。無ければ null (挿入位置の比較に使わない) */
  function shotTimeMs(s: AnnotationShot, d: RallyDraft | undefined): number | null {
    const cur = s.annotatedTimestampMs ?? s.videoTimestampMs
    if (cur !== null) return cur
    const f = d?.shots.find(g => g.targetId === s.id)?.fields.find(x => x.field === 'timestamp_ms')
    const p = f ? scalarOf(f.resolved ?? f.predicted) : null
    return typeof p === 'number' ? p : null
  }
  /**
   * 現在のフレームにショットを足す (ADL-22 #432、REQ-037「無ければ現在のフレームに手で追加する」、two-pass-confirm.md §3 の A)。
   * 候補 (行の無いショット) が残っていれば先に confirm_rally_drafts(p_fields = []) で行にする (写しだけ作り、何も確定しない)。
   * 候補と行の打順が 1 つの列に揃ってから、時刻順の位置に行を 1 本足し、以降を +1 する。足した時刻は prediction_id = null の corrected で残す
   */
  async function addShotAt(ms: number): Promise<void> {
    const rally = currentRally.value
    if (!rally || !currentDraft.value || !canAddShot.value) return
    noteActivity()
    // ADL-24 #437 (作者の報告 2026-12-31): 焦点がショットなら、その次の打順に足す (4 打目で押せば 5 打目)。時刻順だと同じ時刻の前後が決まらず末尾に足せない
    const f = focused.value
    const ff = focusedField.value
    // 軌跡のヒント (ML-16 #435) に焦点があれば時刻順の位置に入れ、ヒントは「行にした」(corrected) として消す
    const hint = f && ff && isHintShotNumber(f.shotNumber) && f.targetType === 'shot_candidate' ? { target: f, field: ff, lead: leadSince(fieldFocusAt) } : null
    const after = f && !hint && f.shotNumber !== null && (f.targetType === 'shot' || f.targetType === 'shot_candidate') ? { id: f.targetId, shotNumber: f.shotNumber } : null
    let addedId: string | null = null
    await run(async () => {
      if (currentDraft.value?.shots.some(g => g.kind === 'candidate' && !g.hint)) { // ヒントは行にならない候補なので数えない (ML-16)
        await deps.io.confirmRally(rally.id, 0, [])
        await Promise.all([deps.reload(), load()])
      }
      const d = drafts.value.get(rally.id)
      const rows = [...deps.shotsOf(rally.id)].sort((x, y) => x.shotNumber - y.shotNumber)
      // 位置は並びの添字 (打順の番号ではない。打順には穴があり得る、ラリー 26)。焦点の行 (候補は行になった後の同じ番号の行) の次
      const idx = after ? rows.findIndex(s => s.id === after.id || s.shotNumber === after.shotNumber) : -1
      const position = idx >= 0 ? idx + 1 : shotInsertPosition(rows.map(s => ({ timeMs: shotTimeMs(s, d) })), ms)
      addedId = await deps.insertShot(rally.id, position, ms)
      if (!addedId) throw new Error('insert_shot_failed')
      const items: ResolutionInput[] = [{ prediction_id: null, target_type: 'shot', target_id: addedId, field: 'timestamp_ms', kind: 'corrected', value: ms, lead_time_ms: 0 }]
      if (hint) items.push({ prediction_id: hint.field.predictionId, target_type: 'shot_candidate', target_id: hint.target.targetId, field: HINT_FIELD, kind: 'corrected', value: ms, lead_time_ms: hint.lead })
      await deps.io.resolve(items)
    })
    if (error.value || !addedId) return
    const i = targets.value.findIndex(t => t.targetType === 'shot' && t.field === 'timestamp_ms' && t.targetId === addedId)
    if (i >= 0) focusAt(i)
  }

  /** 直前の却下操作 (ADL-25 #439): 却下した項目 (void で戻す) と消した行 (復元する)。この画面の中だけ (再読込で消える) */
  interface RejectRecord { fields: Array<{ targetType: DraftTargetType, targetId: string, field: string }>, shots: Array<{ id: string, rallyId: string, shotNumber: number }> }
  const undoStack: RejectRecord[] = []
  const undoDepth = ref(0)
  const rowKey = (r: { target_type: string, target_id: string, field: string }): string => `${r.target_type}:${r.target_id}:${r.field}`
  /** そのラリーに属する行 (ラリー属性・行のあるショット・候補) の鍵 */
  function rallyRowKeys(rallyId: string, state: (s: string) => boolean): Set<string> {
    const shotIds = new Set(deps.shotsOf(rallyId).map(s => s.id))
    const candIds = new Set(anchors.value.filter(a => a.rallyId === rallyId).map(a => a.candidateId))
    return new Set(rows.value.filter(r => state(r.state) && ((r.target_type === 'rally' && r.target_id === rallyId) || (r.target_type === 'shot' && shotIds.has(r.target_id)) || (r.target_type === 'shot_candidate' && candIds.has(r.target_id)))).map(rowKey))
  }
  const canUndoReject = computed(() => undoDepth.value > 0 || focusedField.value?.state === 'rejected')
  async function undoReject(): Promise<void> {
    noteActivity()
    const voidOf = (x: { predictionId: string | null, targetType: DraftTargetType, targetId: string, field: string }): ResolutionInput =>
      ({ prediction_id: x.predictionId, target_type: x.targetType, target_id: x.targetId, field: x.field, kind: 'void', value: null, lead_time_ms: 0 })
    const keep = focusIndex.value
    // 1. 直前の却下操作 (− / Shift+− / X) があればそれを戻す。− のあと焦点が次の (却下済みの) 候補に乗っていても、戻すのは直前の操作
    const last = undoStack.pop()
    if (last) {
      undoDepth.value = undoStack.length
      await run(async () => {
        const wanted = new Set(last.fields.map(x => `${x.targetType}:${x.targetId}:${x.field}`))
        const items = rows.value.filter(r => r.state === 'rejected' && wanted.has(rowKey(r))).map(r => voidOf({ predictionId: r.prediction_id, targetType: r.target_type, targetId: r.target_id, field: r.field }))
        if (items.length > 0) await deps.io.resolve(items)
        for (const sh of [...last.shots].sort((a, b) => a.shotNumber - b.shotNumber)) {
          const ok = await deps.restoreShot(sh.id, sh.rallyId, sh.shotNumber)
          if (!ok) throw new Error('restore_shot_failed')
        }
      })
      if (!error.value) focusAt(Math.min(keep, Math.max(0, targets.value.length - 1)))
      return
    }
    // 2. 焦点が却下済み (前の画面や他の人の却下): 候補ならその全項目、行の項目ならその項目だけ戻す
    const f = focusedField.value
    const t = focused.value
    if (!f || !t || f.state !== 'rejected') return
    const group = currentDraft.value?.shots.find(g => g.targetId === t.targetId)
    const fields = t.targetType === 'shot_candidate' && group ? group.fields.filter(x => x.state === 'rejected') : [f]
    await run(async () => {
      await deps.io.resolve(fields.map(voidOf))
    })
    if (!error.value) focusAt(Math.min(keep, Math.max(0, targets.value.length - 1)))
  }

  const canRejectCandidate = computed(() => {
    const t = focused.value
    return !!t && t.shotNumber !== null && (t.targetType === 'shot_candidate' || t.targetType === 'shot')
  })
  /** ショット単位の却下 (ADL-7 #296、行は ADL-23 #434)。その場に留まり、焦点は同じ位置 (末尾を超えたら最後) */
  async function rejectCandidate(through: boolean): Promise<void> {
    const plan = rejectShotPlan(currentDraft.value, rows.value, anchors.value, focused.value, { through, leadTimeMs: leadSince(fieldFocusAt) })
    if (plan.items.length === 0 && plan.shotIds.length === 0) return
    const keep = focusIndex.value
    const rallyId = currentRally.value?.id ?? ''
    const shotsBefore = deps.shotsOf(rallyId)
    const record: RejectRecord = {
      fields: plan.items.map(i => ({ targetType: i.target_type, targetId: i.target_id, field: i.field })),
      shots: plan.shotIds.map(id => shotsBefore.find(s => s.id === id)).filter((s): s is AnnotationShot => !!s).map(s => ({ id: s.id, rallyId, shotNumber: s.shotNumber }))
    }
    noteActivity()
    await run(async () => {
      if (plan.items.length > 0) await deps.io.resolve(plan.items)
      for (const id of plan.shotIds) {
        const ok = await deps.deleteShot(id)
        if (!ok) throw new Error('delete_shot_failed')
      }
    })
    if (!error.value) {
      undoStack.push(record)
      undoDepth.value = undoStack.length
      focusAt(Math.min(keep, Math.max(0, targets.value.length - 1)))
    }
  }

  /** 焦点の項目に corrected を 1 件書く (REQ-013: 訂正の確定は 1 操作)。lead_time は項目が焦点になってから */
  async function correctFocused(value: unknown): Promise<void> {
    const f = focusedField.value
    const t = focused.value
    if (!f || !t) return
    const lead = leadSince(fieldFocusAt)
    const item: ResolutionInput = {
      prediction_id: f.predictionId,
      target_type: t.targetType,
      target_id: t.targetId,
      field: t.field,
      kind: 'corrected',
      value,
      lead_time_ms: lead
    }
    const keep = focusIndex.value
    await run(async () => {
      await deps.io.resolve([item])
    })
    if (!error.value) {
      focusAt(Math.min(keep + 1, Math.max(0, targets.value.length - 1)))
    }
  }

  /** キー入力の対象: 何打目かは生きているショットの並び順 (ADL-34 #469)。表示の二択 (hitterChoices) と同じ数え方でないと 1 / 2 が別のチームに書かれる */
  function keyTarget(): FocusTarget | null {
    const t = focused.value
    if (!t) return null
    return t.shotNumber === null ? t : { ...t, shotNumber: draftShotOrdinal(currentDraft.value, t) ?? t.shotNumber }
  }
  function peekKey(key: string): boolean {
    const rally = currentRally.value
    const t = keyTarget()
    if (!rally || !t) return false
    return keyToCorrection(t, key, { roster: deps.roster.value, servingTeam: rally.servingTeam }) !== null
  }
  async function inputKey(key: string): Promise<boolean> {
    const rally = currentRally.value
    const t = keyTarget()
    if (!rally || !t) return false
    const c = keyToCorrection(t, key, { roster: deps.roster.value, servingTeam: rally.servingTeam })
    if (!c) return false
    noteActivity()
    await correctFocused(c.value)
    return true
  }

  function currentValueOf(target: FocusTarget): string | number | null {
    const rally = currentRally.value
    if (!rally) return null
    if (target.targetType === 'rally') {
      switch (target.field) {
        case 'start_ms': return rally.videoStartTimestampMs
        case 'end_ms': return rally.videoEndTimestampMs ?? null
        case 'serving_team': return rally.servingTeam
        case 'server_position': return rally.serverPosition ?? null
        case 'server_player_id': return rally.serverPlayerId
        case 'end_reason': return rally.endReason
        case 'land': return rally.landX !== null && rally.landY !== null ? `(${rally.landX.toFixed(2)}, ${rally.landY.toFixed(2)})` : null
        default: return null
      }
    }
    if (target.targetType === 'shot') {
      const shot = deps.shotsOf(rally.id).find(s => s.id === target.targetId)
      if (!shot) return null
      switch (target.field) {
        case 'timestamp_ms': return shot.annotatedTimestampMs ?? shot.videoTimestampMs
        case 'hit_player_id': return shot.hitPlayerId
        case 'shot_type': return shot.shotType
        case 'hit': return shot.hitX !== null && shot.hitY !== null ? `(${shot.hitX.toFixed(2)}, ${shot.hitY.toFixed(2)})` : null
        default: return null
      }
    }
    return null // 候補は行が無い
  }

  /** フレーム送り: 焦点が時刻の項目 (打球 / 開始 / 終了) のときだけ */
  function stepFrame(frames: number): void {
    const t = focused.value
    const f = focusedField.value
    if (!t || !f || !isTimeField(t.field)) return
    const base = pendingMs.value ?? (() => {
      const cur = currentValueOf(t)
      if (typeof cur === 'number') return cur
      const p = scalarOf(f.resolved ?? f.predicted)
      return typeof p === 'number' ? p : 0
    })()
    pendingMs.value = stepFrames(base, frames)
    noteActivity()
  }
  async function commitFrame(): Promise<void> {
    if (pendingMs.value === null) return
    const v = pendingMs.value
    pendingMs.value = null
    if (focused.value && isHintShotNumber(focused.value.shotNumber)) {
      await addShotAt(v) // ヒントの時刻を直して確定 = その時刻に行を足す (ML-16 #435)
      return
    }
    await correctFocused(v)
  }
  /** コート図のタップ: 焦点が打点 / 落下点のときだけ */
  async function selectPoint(point: CourtPoint): Promise<void> {
    const t = focused.value
    if (!t || (t.field !== 'hit' && t.field !== 'land')) return
    noteActivity()
    await correctFocused({ x: point.x, y: point.y })
  }

  return {
    pending, error, loaded, hasDrafts, drafts, currentRally, currentDraft, pass, setPass, nextPass, prevPass, passUnconfirmed: passUnconfirmedCount, targets, focusIndex, focused, focusedField,
    pendingMs, lowThreshold, idleThresholdMs, setLowThreshold, setIdleThresholdSec, elapsedMs, loopWindow, focusLoopWindow, progress, justRejected,
    load, start, goToRally, nextRally, prevRally, focusNext, focusPrev, focusNextLow, focusAt,
    confirmCurrent, rejectCurrent, canRejectCandidate, rejectCandidate, canUndoReject, undoReject, canAddShot, addShotAt, inputKey, peekKey, stepFrame, commitFrame, selectPoint, noteActivity, setHidden, currentValueOf
  }
}
