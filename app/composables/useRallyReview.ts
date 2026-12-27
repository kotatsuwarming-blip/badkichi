/**
 * useRallyReview — ラリー確認 (serve-start-assist SSA-2 #117) のセッション composable。
 *
 * 候補の列 (ai_predictions の rally_candidate) を時刻順に 1 つずつ提示し、確定 / レット / 却下 / 取り消しを行う。
 * - 得点者は入力しない: 確定したサーブ側 = 直前ラリーの得点者 (REQ-006)。rule-engine は無変更で applyRally を使う (REQ-401)
 * - 候補の提示は「直前に確定したサーブより後の、通常 (normal) で open な最初の候補」(queue.ts)
 * - 保存は persist.ts (利用者の権限、RLS)。判断は human_resolutions に lead_time_ms つき (REQ-011)
 * - 既存のライブ記録 (useRecordingSession) は変えない (REQ-403)。セット設定・立ち位置は同じテーブルを読む (REQ-109 / 114)
 * - 動画の時刻: 候補はファイル基準、再生は YouTube 基準。修正量 offset_ms (REQ-113) で変換する (offset.ts)
 * - 抜けの検知 (SSA-3 #118): gaps.ts の純関数で 3 つの網 (食い違い / 間隔 / 本数) を出し、疑い (Suspicion) はセッション内に持つ (REQ-204)。
 *   疑い区間では低しきい値の候補を提示し (REQ-103)、無ければ手動追加 (REQ-104)。最終得点との突き合わせ (REQ-009 / 111) はセット終了の操作で
 */
import { computed, ref, shallowRef } from 'vue'
import type { Database } from '~/types/supabase'
import type { Team, GameState, Score } from '~/utils/rule-engine/types'
import { createInitialState, applyRally, applyOverride } from '~/utils/rule-engine'
import type { RallyHistoryItem, SetSummary, SetPositionInput, SetSetupInput } from '~/types/match-recording'
import { buildCandidateQueue, nextCandidate, remainingCount, type ReviewCandidate } from '~/utils/serve-assist/queue'
import { slotToTeamSide, compareServe, type TeamSide, type ServeMismatch } from '~/utils/serve-assist/slot'
import { previousPointWinner, stateForNextRally, servingTeamOnPresent, type ServeDecision } from '~/utils/serve-assist/decision'
import { persistServeDecision, persistReject, persistManualServe, undoServe, loadReviewSource, closeSet as persistCloseSet, archiveSetRallies } from '~/utils/serve-assist/persist'
import { planCloseSet, staleJudgments, liveRecordedRallies, type CloseSetBlock } from '~/utils/serve-assist/set-end'
import {
  DEFAULT_GAP_SETTINGS, gapPosition, measureGap, exceedsGap, intervalSuspicion, mismatchSuspicion, duplicateSetup, duplicateSuspicion,
  countCheck, rankGaps, candidatesIn, addSuspicion, setSuspicionStatus, closeSuspicionsCovering, openSuspicionAt, suspicionId,
  type GapSettings, type GapMeasure, type Suspicion, type RankedGap, type RallyGapSource
} from '~/utils/serve-assist/gaps'
import { toPlaybackMs, lengthAlignment, offsetFromAlignment } from '~/utils/serve-assist/offset'
import { stageFor, type ReviewStage } from '~/utils/serve-assist/stages'
import { leadTimeMs as computeLeadTime, type LeadTimeEvent } from '~/utils/ai-draft/lead-time'
import { decideOverrideType } from '~/utils/match-recording/decide-override-type'
import type { CandidateMeta } from '~/utils/serve-assist/to-draft-json'
import { useCreateSet } from '~/composables/useCreateSet'
import { useCreateSetPositions } from '~/composables/useCreateSetPositions'

export type ReviewStatus = 'loading' | 'no_import' | 'needs_setup' | 'ready' | 'done' | 'live_recorded' | 'set_closed' | 'error'

interface UndoStep {
  rallyId: string
  shotId: string
  overrideId: string | null
  prevRallyId: string | null
  prevState: GameState
  prevHistory: RallyHistoryItem[]
  /** 手動追加 (REQ-104) は候補を持たない */
  candidateId: string | null
}

export interface UseRallyReviewOptions {
  now?: () => number
  /** セットを閉じた後に呼ぶ (video-analysis-job REQ-107: 2 段目のジョブの起動)。失敗しても閉じる操作は成立する */
  onSetClosed?: (setId: string) => void | Promise<void>
}

export function useRallyReview(matchId: string, opts: UseRallyReviewOptions = {}) {
  const now = opts.now ?? (() => Date.now())
  const client = useSupabaseClient<Database>()
  const { createSet } = useCreateSet()
  const { createSetPositions } = useCreateSetPositions()

  const status = ref<ReviewStatus>('loading')
  const error = ref<unknown>(null)
  const pending = ref(false)

  const sets = ref<SetSummary[]>([])
  const currentSet = ref<SetSummary | null>(null)
  const positions = ref<SetPositionInput[]>([])
  const history = ref<RallyHistoryItem[]>([])
  /** ラリー番号 → rally id (得点者の更新・取り消しに使う) */
  const rallyIds = new Map<number, string>()
  const gameState = shallowRef<GameState | null>(null)
  const cameraNearTeam = ref<Team | null>(null)

  const queue = ref<ReviewCandidate[]>([])
  const offsetMs = ref<number | null>(null)
  const fileDurationMs = ref<number | null>(null)
  const importCounts = ref<{ normal: number, low: number } | null>(null)
  const youtubeDurationMs = ref<number | null>(null)

  // 判断中の入力
  const servingTeam = ref<Team | null>(null)
  const playbackMs = ref<number | null>(null)
  const override = ref(false)
  let events: LeadTimeEvent[] = []
  const undoStack: UndoStep[] = []
  const canUndo = computed(() => undoStack.length > 0)

  // 抜けの検知 (SSA-3)
  const gapSettings = ref<GapSettings>({ ...DEFAULT_GAP_SETTINGS })
  const suspicions = ref<Suspicion[]>([])
  /** 段階化した質問への答え (REQ-115、SSA-14 #369)。候補が別のものに変わったら消す */
  const stageAnswers = ref({ gap: false, mismatch: false })
  const activeSuspicionId = ref<string | null>(null)
  /** 疑い区間から選んだ候補 (低しきい値を含む) を通常の列の代わりに提示する */
  const pinnedCandidateId = ref<string | null>(null)
  const finalScore = ref<Score | null>(null)

  // セット終了・再取り込み・排他 (SSA-4 #119)
  /** 候補 → rally の写しの数 (過去の判断があるか。REQ-112) */
  let copiesCount = 0
  /** 判断 (human_resolutions) のある rally id。無いラリーはライブ記録 (REQ-205) */
  let resolvedRallyIds = new Set<string>()
  const liveRallies = ref<RallyHistoryItem[]>([])
  /** 再取り込みで判断が古い (REQ-112)。人が「やり直す / 続ける」を選ぶまで立つ */
  const stale = ref(false)
  const closedWinner = ref<Team | null>(null)

  // ---- 導出 ----
  const lastConfirmedPlaybackMs = computed(() => {
    const withVideo = history.value.filter(h => h.videoStartTimestampMs != null)
    return withVideo.length ? Math.max(...withVideo.map(h => h.videoStartTimestampMs!)) : null
  })
  /** 候補の時刻基準 (ファイル) での「直前の確定サーブ」 */
  const afterMs = computed(() => lastConfirmedPlaybackMs.value == null ? null : lastConfirmedPlaybackMs.value - (offsetMs.value ?? 0))
  const pinned = computed(() => pinnedCandidateId.value ? (queue.value.find(c => c.id === pinnedCandidateId.value && c.status === 'open') ?? null) : null)
  const current = computed(() => pinned.value ?? nextCandidate(queue.value, afterMs.value))
  const remaining = computed(() => remainingCount(queue.value, afterMs.value))
  const prevRally = computed(() => history.value.length ? history.value[history.value.length - 1]! : null)

  const detected = computed<TeamSide | null>(() =>
    current.value && cameraNearTeam.value ? slotToTeamSide(current.value.slot, cameraNearTeam.value) : null)

  /** 確定したサーブ側を得点者として進めた、次のラリーが始まる時点の状態 (REQ-005 の予測) */
  const nextState = computed<GameState | null>(() => {
    if (!gameState.value || !servingTeam.value) return null
    const base = stateForNextRally(gameState.value, prevRally.value, servingTeam.value)
    return override.value ? applyOverride(base, base.servingTeam) : base
  })
  const expected = computed<TeamSide | null>(() => nextState.value ? { team: nextState.value.servingTeam, side: nextState.value.serverPosition } : null)
  const mismatch = computed<ServeMismatch>(() => (expected.value && detected.value) ? compareServe(expected.value, detected.value) : 'none')
  /** 直前ラリーがレットか無いときはサーブ側を変えられない (REQ-109 / 106) */
  const canChooseTeam = computed(() => !!prevRally.value && !prevRally.value.isLet && prevRally.value.pointWinner === null)

  const lengthAlign = computed(() => (fileDurationMs.value != null && youtubeDurationMs.value != null)
    ? lengthAlignment(fileDurationMs.value, youtubeDurationMs.value)
    : null)
  const needsOffset = computed(() => lengthAlign.value !== null && !lengthAlign.value.aligned && offsetMs.value === null)

  const currentPlaybackMs = computed(() => current.value ? toPlaybackMs(current.value.startMs, offsetMs.value) : null)

  // ---- 抜けの検知 (REQ-101 / 102 / 107、gaps.ts) ----
  /** rally id → 候補の終了の参考値 (再生基準)。確定済みの候補の付帯情報から */
  function endHintOfRally(rallyId: string | undefined): number | null {
    if (!rallyId) return null
    const c = queue.value.find(q => q.rallyId === rallyId)
    return c?.endHintMs != null ? toPlaybackMs(c.endHintMs, offsetMs.value) : null
  }
  /** 直前ラリーが終わった時点の得点 (確定したサーブ側を得点者として進めた結果)。幅で見るので ±1 のぶれは許す */
  const scoreAfterPrev = computed<Score | null>(() => nextState.value?.score ?? gameState.value?.score ?? null)
  const gap = computed<GapMeasure | null>(() => {
    const prev = prevRally.value
    const cand = currentPlaybackMs.value
    if (!prev || prev.videoStartTimestampMs == null || cand == null || !currentSet.value || !scoreAfterPrev.value) return null
    return measureGap({
      prevServeMs: prev.videoStartTimestampMs,
      prevEndMs: endHintOfRally(rallyIds.get(prev.rallyNumber)),
      nextMs: cand,
      position: gapPosition(scoreAfterPrev.value, currentSet.value.targetPoints, gapSettings.value),
      settings: gapSettings.value
    })
  })
  /** インターバルの位置で、しきい値は超えていない → 注記だけ (REQ-102) */
  const intervalNote = computed(() => !!gap.value && gap.value.position === 'interval' && !exceedsGap(gap.value))
  /** この候補の手前の区間に open な疑いがあるか */
  const currentSuspicion = computed(() => prevRally.value ? openSuspicionAt(suspicions.value, prevRally.value.rallyNumber) : null)
  /** 同じ構え (REQ-107) */
  const duplicate = computed(() => {
    const prev = prevRally.value
    const det = detected.value
    const st = gameState.value
    if (!prev || !det || !st) return null
    const team = det.team === 'A' ? st.positions.teamA : st.positions.teamB
    return duplicateSetup({ servingTeam: prev.servingTeam, serverPlayerId: prev.serverPlayerId, isLet: prev.isLet }, det, team, gap.value)
  })
  /**
   * 段階 1 に答えたか: 人が「抜けていない」と答えた、または区間を見て「抜けなし」で閉じた (REQ-115-2)。
   * 閉じた区間が及ぶ範囲 (区間の終わり + 余白) にある候補だけ。もっと後の候補は新しい間隔なので問い直す
   */
  const gapAnswered = computed(() => {
    if (stageAnswers.value.gap) return true
    const prev = prevRally.value
    const cand = currentPlaybackMs.value
    if (!prev || cand == null) return false
    return suspicions.value.some(s => s.afterRallyNumber === prev.rallyNumber && s.status === 'closed_none' && cand <= s.toMs + 2 * gapSettings.value.marginMs)
  })
  /** いま出す質問 1 つ (REQ-115、stages.ts)。判定 (mismatch / gap / duplicate) は変えず、見せる順序だけ */
  const stage = computed<ReviewStage>(() => stageFor({
    mismatch: mismatch.value, exceeds: !!gap.value && exceedsGap(gap.value), hasOpenSuspicion: !!currentSuspicion.value,
    duplicate: !!duplicate.value, gapAnswered: gapAnswered.value, mismatchAnswered: stageAnswers.value.mismatch
  }))
  const activeSuspicion = computed(() => activeSuspicionId.value ? (suspicions.value.find(s => s.id === activeSuspicionId.value) ?? null) : null)
  /** 疑い区間の中の候補 (低しきい値を含む、REQ-103) */
  const rangeCandidates = computed(() => activeSuspicion.value ? candidatesIn(queue.value, activeSuspicion.value.fromMs, activeSuspicion.value.toMs, offsetMs.value) : [])
  const unresolved = computed(() => suspicions.value.filter(s => s.status === 'open'))
  /** 候補 0 件 (EDGE-202): 開始はできるが全部手動追加 */
  const zeroCandidates = computed(() => !!importCounts.value && importCounts.value.normal + importCounts.value.low === 0)

  // ---- 最終得点との突き合わせ (REQ-009 / 111) ----
  const count = computed(() => finalScore.value ? countCheck(finalScore.value, history.value) : null)
  const gapSources = computed<RallyGapSource[]>(() => {
    const score = { teamA: 0, teamB: 0 }
    return history.value.map((h) => {
      if (h.pointWinner === 'A') score.teamA++
      if (h.pointWinner === 'B') score.teamB++
      return { rallyNumber: h.rallyNumber, startMs: h.videoStartTimestampMs, endMs: endHintOfRally(rallyIds.get(h.rallyNumber)), scoreAfter: { ...score } }
    })
  })
  /** セットを閉じられるか (REQ-203 / 110)。閉じられないときの理由を画面に出す */
  const closePlan = computed(() => {
    const set = currentSet.value
    const st = gameState.value
    if (!set || !st) return { ok: false as const, reason: 'no_rally' as CloseSetBlock }
    return planCloseSet({
      finalScore: finalScore.value, count: count.value, last: prevRally.value, scoreBefore: st.score,
      config: { targetPoints: set.targetPoints, enableDeuce: set.enableDeuce, deucePointCap: set.deucePointCap, firstServingTeam: set.firstServingTeam }
    })
  })
  /** 差の本数だけ、抜けの可能性が高い区間 (未解決の疑いが先頭) */
  const gapRanges = computed<RankedGap[]>(() => {
    if (!count.value || count.value.diff <= 0 || !currentSet.value) return []
    return rankGaps({ rallies: gapSources.value, targetPoints: currentSet.value.targetPoints, suspicions: suspicions.value, settings: gapSettings.value }).slice(0, count.value.diff)
  })

  // ---- 読み込み ----
  /** @returns 取り込みがあるか (無ければ no_import) */
  async function loadQueue(): Promise<boolean> {
    const src = await loadReviewSource(client, matchId)
    const imp = src.latestImport
    offsetMs.value = imp?.offset_ms ?? null
    fileDurationMs.value = imp?.source_duration_ms ?? null
    importCounts.value = imp ? (imp.counts as { normal: number, low: number }) : null
    if (imp?.camera_near_team && !cameraNearTeam.value) cameraNearTeam.value = imp.camera_near_team as Team
    copiesCount = src.copies.length
    resolvedRallyIds = new Set(src.reviewedRallyIds)
    queue.value = buildCandidateQueue({
      states: src.states,
      meta: (imp?.candidates as unknown as CandidateMeta[] | null) ?? null,
      copies: src.copies,
      // 試合全体 (全セット) の生きている rally。現在のセットだけだと、前のセットで確定した候補が open に戻って再提示される
      liveRallyIds: new Set([...src.matchRallyIds, ...rallyIds.values()])
    })
    return !!imp
  }

  function replay(set: SetSummary, pos: SetPositionInput[], rallies: RallyHistoryItem[]): void {
    const lastCam = [...rallies].sort((a, b) => b.rallyNumber - a.rallyNumber).find(r => r.cameraNearTeam != null)?.cameraNearTeam
    cameraNearTeam.value = lastCam ?? set.cameraNearTeamAtStart ?? cameraNearTeam.value
    let state = createInitialState(
      { targetPoints: set.targetPoints, enableDeuce: set.enableDeuce, deucePointCap: set.deucePointCap, firstServingTeam: set.firstServingTeam },
      pos
    )
    const sorted = [...rallies].sort((a, b) => a.rallyNumber - b.rallyNumber)
    history.value = []
    for (const r of sorted) {
      history.value.push({ ...r })
      // 得点者が未確定のラリー (最後の 1 本) は状態を進めない。次の候補の確定で決まる
      if (r.isPointConfirmed) state = applyRally(state, { pointWinner: r.pointWinner, isLet: r.isLet })
    }
    gameState.value = state
  }

  // useSets / useSetPositions / useSetRallies と同じ select。useAsyncData は setup 外 (load の途中) で呼べないので直接読む
  async function fetchSets(): Promise<SetSummary[]> {
    const { data, error: e } = await client.from('sets')
      .select('id, set_number, target_points, enable_deuce, deuce_point_cap, first_serving_team, camera_near_team_at_start, winner')
      .eq('match_id', matchId).is('deleted_at', null).order('set_number', { ascending: true })
    if (e) throw e
    return (data ?? []).map(row => ({
      id: row.id, setNumber: row.set_number, targetPoints: row.target_points, enableDeuce: row.enable_deuce, deucePointCap: row.deuce_point_cap,
      firstServingTeam: row.first_serving_team as Team, cameraNearTeamAtStart: row.camera_near_team_at_start as Team | null, winner: row.winner as Team | null
    }))
  }
  async function fetchPositions(setId: string): Promise<SetPositionInput[]> {
    const { data, error: e } = await client.from('set_player_positions').select('player_id, team, position').eq('set_id', setId).is('deleted_at', null)
    if (e) throw e
    return (data ?? []).map(row => ({ playerId: row.player_id, team: row.team as Team, position: row.position as SetPositionInput['position'] }))
  }
  /** ラリー履歴。rally id も取り、得点者の更新・取り消しに使う */
  async function fetchRallies(setId: string): Promise<RallyHistoryItem[]> {
    const { data, error: e } = await client.from('rallies')
      .select('id, rally_number, serving_team, server_player_id, receiver_player_id, point_winner, is_let, is_point_confirmed, video_start_timestamp_ms, camera_near_team, shots(count), position_overrides(count)')
      .eq('set_id', setId).is('deleted_at', null).order('rally_number', { ascending: true })
    if (e) throw e
    rallyIds.clear()
    return (data ?? []).map((row) => {
      rallyIds.set(row.rally_number, row.id)
      return {
        rallyNumber: row.rally_number, servingTeam: row.serving_team as Team, serverPlayerId: row.server_player_id, receiverPlayerId: row.receiver_player_id,
        pointWinner: row.point_winner as Team | null, isLet: row.is_let, isPointConfirmed: row.is_point_confirmed,
        shotCount: row.shots[0]?.count ?? 0, overrideCount: row.position_overrides[0]?.count ?? 0,
        videoStartTimestampMs: row.video_start_timestamp_ms, cameraNearTeam: row.camera_near_team as Team | null
      }
    })
  }

  async function load(): Promise<void> {
    status.value = 'loading'
    error.value = null
    try {
      sets.value = await fetchSets()
      const target = sets.value.filter(s => s.winner === null).sort((a, b) => b.setNumber - a.setNumber)[0] ?? null
      currentSet.value = target
      if (target) {
        const [pos, rallies] = await Promise.all([fetchPositions(target.id), fetchRallies(target.id)])
        positions.value = pos
        const hasBoth = pos.some(p => p.team === 'A') && pos.some(p => p.team === 'B')
        if (hasBoth) replay(target, pos, rallies)
      }
      const hasImport = await loadQueue()
      if (!hasImport) {
        status.value = 'no_import'
        return
      }
      if (!gameState.value) {
        status.value = 'needs_setup'
        return
      }
      // ライブ記録で記録済みのセットは開かない (REQ-205、TC-205-01)
      liveRallies.value = liveRecordedRallies(history.value, n => rallyIds.get(n), resolvedRallyIds)
      if (liveRallies.value.length > 0) {
        status.value = 'live_recorded'
        return
      }
      // 再取り込み (REQ-112): 記録を始めた後に候補が置き換わっていれば、人に確認してから捨てる。始める前なら黙って最新 (loadQueue が最新を読む)
      stale.value = staleJudgments(history.value, queue.value, copiesCount)
      closedWinner.value = null
      status.value = current.value ? 'ready' : 'done'
      presentedCandidateId = undefined // 読み直し (再取り込み・セット設定) は提示し直し
      startCandidate()
    } catch (e) {
      error.value = e
      status.value = 'error'
    }
  }

  /** セット設定と初期立ち位置 (REQ-114)。既存の sets / set_player_positions に書く */
  async function configureSet(setup: SetSetupInput, pos: SetPositionInput[]): Promise<{ error: unknown }> {
    const created = await createSet({ ...setup, matchId })
    if (created.error || !created.data) return { error: created.error }
    const p = await createSetPositions({ setId: created.data, positions: pos })
    if (p.error) return { error: p.error }
    await load()
    return { error: null }
  }

  // ---- 提示 ----
  /** 直前に提示した候補の id (SSA-12 #294)。同じ候補に留まる操作では人が選んだサーブ側を保つ。undefined = まだ提示していない */
  let presentedCandidateId: string | null | undefined
  function startCandidate(): void {
    const c = current.value
    const sameCandidate = presentedCandidateId !== undefined && presentedCandidateId === (c?.id ?? null)
    presentedCandidateId = c?.id ?? null
    if (!sameCandidate) stageAnswers.value = { gap: false, mismatch: false }
    servingTeam.value = servingTeamOnPresent({
      sameCandidate, chosen: servingTeam.value, detected: detected.value?.team ?? null,
      stateTeam: gameState.value?.servingTeam ?? null, canChoose: canChooseTeam.value
    })
    playbackMs.value = currentPlaybackMs.value
    override.value = false
    events = [{ t: now(), kind: 'focus' }]
    // 間隔の疑い (REQ-102) は候補を出した時点で自動に足す。疑い区間から選んだ候補では足さない
    const g = gap.value
    const prev = prevRally.value
    if (g && prev && !pinned.value) {
      const sus = intervalSuspicion(g, prev.rallyNumber)
      if (sus) suspicions.value = addSuspicion(suspicions.value, sus)
    }
  }
  function activity(): void {
    events.push({ t: now(), kind: 'activity' })
  }
  function visibility(hidden: boolean): void {
    events.push({ t: now(), kind: hidden ? 'hidden' : 'visible' })
  }
  function setServingTeam(team: Team): void {
    // サーブ側の食い違い (段階 2) は A / B の切替が答え (REQ-115-3)
    if (stage.value.kind === 'mismatch' && stage.value.mismatch === 'team') stageAnswers.value = { ...stageAnswers.value, mismatch: true }
    if (!canChooseTeam.value) return
    servingTeam.value = team
    activity()
  }
  function toggleServingTeam(): void {
    if (servingTeam.value) setServingTeam(servingTeam.value === 'A' ? 'B' : 'A')
  }
  function setOverride(v: boolean): void {
    override.value = v
    activity()
  }
  /** 時刻の微調整 (REQ-004)。再生時刻を動かす。フレーム送りは呼び出し側が ms を決める (NFR-004) */
  function nudge(deltaMs: number): number | null {
    if (playbackMs.value == null) return null
    playbackMs.value = Math.max(0, playbackMs.value + deltaMs)
    activity()
    return playbackMs.value
  }
  function setPlaybackMs(ms: number): void {
    playbackMs.value = Math.max(0, Math.round(ms))
    activity()
  }
  function resetTime(): void {
    playbackMs.value = currentPlaybackMs.value
    activity()
  }

  // ---- 判断 ----
  function decisionFor(kind: ServeDecision['kind']): ServeDecision | null {
    const c = current.value
    if (!c || !servingTeam.value || playbackMs.value == null) return null
    return { kind, timeMs: playbackMs.value - (offsetMs.value ?? 0), playbackMs: playbackMs.value, servingTeam: servingTeam.value, override: override.value }
  }

  async function decide(kind: ServeDecision['kind']): Promise<{ error: unknown }> {
    const c = current.value
    const d = decisionFor(kind)
    const state = gameState.value
    if (!c || !d || !state || !currentSet.value || !cameraNearTeam.value || pending.value) return { error: null }
    pending.value = true
    try {
      const prev = prevRally.value
      const isLet = kind === 'let'
      const winner = isLet ? null : previousPointWinner(prev, d.servingTeam)
      let next = winner ? applyRally(state, { pointWinner: winner, isLet: false }) : state
      let overrideType: 'swapped' | 'restored' | null = null
      if (d.override) {
        const count = history.value.reduce((n, h) => n + h.overrideCount, 0)
        overrideType = decideOverrideType(count) as 'swapped' | 'restored'
        next = applyOverride(next, next.servingTeam)
      }
      const rallyNumber = (prev?.rallyNumber ?? 0) + 1
      const prevRallyId = prev && winner ? (rallyIds.get(prev.rallyNumber) ?? null) : null
      const lead = computeLeadTime(events, now())
      const r = await persistServeDecision(client, {
        matchId, setId: currentSet.value.id, rallyNumber, candidate: c, decision: d, state: next,
        cameraNearTeam: cameraNearTeam.value, offsetMs: offsetMs.value,
        prevRallyId, prevPointWinner: winner, overrideType, leadTimeMs: lead
      })
      if (!r.ok) return { error: r.error }

      // ローカル状態を進める
      const prevHistory = history.value.map(h => ({ ...h }))
      const prevState = state
      if (prev && winner) {
        const last = history.value[history.value.length - 1]!
        last.pointWinner = winner
        last.isPointConfirmed = true
      }
      history.value.push({
        rallyNumber, servingTeam: next.servingTeam, serverPlayerId: next.server, receiverPlayerId: next.receiver,
        pointWinner: null, isLet, isPointConfirmed: isLet, shotCount: 1, overrideCount: overrideType ? 1 : 0,
        videoStartTimestampMs: d.playbackMs, cameraNearTeam: cameraNearTeam.value
      })
      rallyIds.set(rallyNumber, r.data.rallyId)
      // レットは状態を進めない (REQ-106)。それ以外は「得点者未確定の rally を持つ状態」= next
      gameState.value = next
      queue.value = queue.value.map(q => q.id === c.id ? { ...q, status: 'confirmed', rallyId: r.data.rallyId } : q)
      undoStack.push({ rallyId: r.data.rallyId, shotId: r.data.shotId, overrideId: r.data.overrideId, prevRallyId, prevState, prevHistory, candidateId: c.id })
      afterConfirmed(d.playbackMs)
      return { error: null }
    } finally {
      pending.value = false
    }
  }

  const confirm = () => decide('confirm')
  const confirmLet = () => decide('let')

  async function reject(): Promise<{ error: unknown }> {
    const c = current.value
    if (!c || pending.value) return { error: null }
    pending.value = true
    try {
      const r = await persistReject(client, { matchId, candidate: c, leadTimeMs: computeLeadTime(events, now()) })
      if (!r.ok) return { error: r.error }
      queue.value = queue.value.map(q => q.id === c.id ? { ...q, status: 'rejected' } : q)
      pinnedCandidateId.value = null
      status.value = current.value ? 'ready' : 'done'
      startCandidate()
      return { error: null }
    } finally {
      pending.value = false
    }
  }

  /** 取り消し (REQ-010): 直前に確定したラリーを消し、状態を戻し、候補を再提示する */
  async function undo(): Promise<{ error: unknown }> {
    const step = undoStack[undoStack.length - 1]
    if (!step || pending.value) return { error: null }
    pending.value = true
    try {
      const cand = step.candidateId ? queue.value.find(q => q.id === step.candidateId) : null
      const r = await undoServe(client, {
        matchId, rallyId: step.rallyId, shotId: step.shotId, overrideId: step.overrideId, prevRallyId: step.prevRallyId,
        candidate: cand ? { id: cand.id, startPredictionId: cand.startPredictionId, slotPredictionId: cand.slotPredictionId } : null
      })
      if (!r.ok) return { error: r.error }
      undoStack.pop()
      const removed = history.value[history.value.length - 1]
      if (removed) rallyIds.delete(removed.rallyNumber)
      history.value = step.prevHistory
      gameState.value = step.prevState
      if (step.candidateId) queue.value = queue.value.map(q => q.id === step.candidateId ? { ...q, status: 'open', rallyId: null } : q)
      pinnedCandidateId.value = null
      status.value = current.value ? 'ready' : 'done'
      startCandidate()
      return { error: null }
    } finally {
      pending.value = false
    }
  }

  /** 確定のあと: 区間に入った疑いを解決にし、疑い区間の候補の固定を外し、次の候補へ */
  function afterConfirmed(confirmedPlaybackMs: number): void {
    suspicions.value = closeSuspicionsCovering(suspicions.value, confirmedPlaybackMs)
    if (activeSuspicion.value && activeSuspicion.value.status !== 'open') activeSuspicionId.value = null
    pinnedCandidateId.value = null
    status.value = current.value ? 'ready' : 'done'
    startCandidate()
  }

  // ---- 抜けの疑い (REQ-101 / 103 / 104 / 107 / 204) ----
  function setGapThresholdSec(sec: number): void {
    const ms = Math.max(5, Math.round(sec)) * 1000
    gapSettings.value = { ...gapSettings.value, normalMs: ms, normalEndMs: Math.max(5_000, ms - 5_000) }
  }
  function activateSuspicion(id: string | null): void {
    activeSuspicionId.value = id
    activity()
  }
  /**
   * 「抜けを探す」(REQ-101 の (b) / 間隔の疑いを開く): この候補の手前の区間の疑いを開く。
   * 食い違いがあれば mismatch の疑いを足す。無ければ間隔の疑い (既にあればそれ) か、間隔の疑いが無くても区間を見られるよう interval で足す
   */
  function findGap(label: (ts: TeamSide) => string): void {
    const g = gap.value
    const prev = prevRally.value
    if (!g || !prev) return
    const open = openSuspicionAt(suspicions.value, prev.rallyNumber)
    if (open) {
      activateSuspicion(open.id)
      return
    }
    const sus = (mismatch.value !== 'none' && expected.value && detected.value)
      ? mismatchSuspicion(g, prev.rallyNumber, expected.value, detected.value, label)
      : intervalSuspicion(g, prev.rallyNumber, true)!
    suspicions.value = addSuspicion(suspicions.value, sus)
    activateSuspicion(sus.id)
  }
  /** 段階 1 の「抜けていない」(REQ-115-2): 間隔の疑い (b) は closed_none で閉じ、(c) はレットに倒す (段階 3 は stage が出す) */
  function answerNoGap(): void {
    const prev = prevRally.value
    const open = prev ? openSuspicionAt(suspicions.value, prev.rallyNumber) : null
    if (open) suspicions.value = setSuspicionStatus(suspicions.value, open.id, 'closed_none')
    stageAnswers.value = { ...stageAnswers.value, gap: true }
    activity()
  }
  /** 段階 2 の答え (REQ-115-3): 左右は入替 (override)。サーブ側は setServingTeam が受ける */
  function answerMismatch(detectionRight: boolean): void {
    if (mismatch.value === 'side') override.value = detectionRight
    stageAnswers.value = { ...stageAnswers.value, mismatch: true }
    activity()
  }
  /** 「2 本抜けの疑い」(REQ-107) */
  function chooseTwoMissing(): void {
    const g = gap.value
    const prev = prevRally.value
    if (!g || !prev) return
    const sus = duplicateSuspicion(g, prev.rallyNumber)
    suspicions.value = addSuspicion(suspicions.value, sus)
    activateSuspicion(sus.id)
  }
  /** 「抜けなし」で閉じる (EDGE-102)。本数の突き合わせで再提示しない */
  function closeSuspicionNone(id: string): void {
    suspicions.value = setSuspicionStatus(suspicions.value, id, 'closed_none')
    if (activeSuspicionId.value === id) activeSuspicionId.value = null
    if (pinned.value) pinnedCandidateId.value = null
    startCandidate()
  }
  /** 疑い区間の候補 (低しきい値) を提示する (REQ-103)。確定・却下は通常と同じ経路 */
  function inspectCandidate(id: string): void {
    const c = queue.value.find(q => q.id === id && q.status === 'open')
    if (!c) return
    pinnedCandidateId.value = id
    startCandidate()
  }
  function unpinCandidate(): void {
    pinnedCandidateId.value = null
    startCandidate()
  }
  /** 本数の突き合わせの区間を開く (REQ-111)。疑いが無ければ count の疑いとして足す */
  function openRange(g: RankedGap): void {
    if (g.suspicionId) {
      activateSuspicion(g.suspicionId)
      return
    }
    const sus: Suspicion = {
      id: suspicionId('count', g.afterRallyNumber), kind: 'count', fromMs: g.fromMs, toMs: g.toMs, afterRallyNumber: g.afterRallyNumber,
      reason: { key: 'review.gap.reason.count', params: { sec: Math.round(g.measure.gapMs / 1000), expected: Math.round(g.measure.expectedMs / 1000) } },
      status: 'open'
    }
    suspicions.value = addSuspicion(suspicions.value, sus)
    activateSuspicion(sus.id)
  }
  function setFinalScore(score: Score | null): void {
    finalScore.value = score
    activity()
  }

  /**
   * 手動追加 (REQ-104): 再生位置をサーブとしてラリーを作る。サーブ側は servingTeam (直前ラリーの得点者)。
   * 疑い区間の中に入れる前提だが、区間の外でも拒まない (人が決める)
   */
  async function addManualServe(atPlaybackMs: number): Promise<{ error: unknown }> {
    const state = gameState.value
    const team = servingTeam.value ?? state?.servingTeam ?? null
    if (!state || !team || !currentSet.value || !cameraNearTeam.value || pending.value) return { error: null }
    pending.value = true
    try {
      const prev = prevRally.value
      const winner = previousPointWinner(prev, team)
      const next = winner ? applyRally(state, { pointWinner: winner, isLet: false }) : state
      const rallyNumber = (prev?.rallyNumber ?? 0) + 1
      const prevRallyId = prev && winner ? (rallyIds.get(prev.rallyNumber) ?? null) : null
      const ms = Math.max(0, Math.round(atPlaybackMs))
      const r = await persistManualServe(client, {
        matchId, setId: currentSet.value.id, rallyNumber, playbackMs: ms, state: next,
        cameraNearTeam: cameraNearTeam.value, prevRallyId, prevPointWinner: winner, leadTimeMs: computeLeadTime(events, now())
      })
      if (!r.ok) return { error: r.error }
      const prevHistory = history.value.map(h => ({ ...h }))
      const prevState = state
      if (prev && winner) {
        const last = history.value[history.value.length - 1]!
        last.pointWinner = winner
        last.isPointConfirmed = true
      }
      history.value.push({
        rallyNumber, servingTeam: next.servingTeam, serverPlayerId: next.server, receiverPlayerId: next.receiver,
        pointWinner: null, isLet: false, isPointConfirmed: false, shotCount: 1, overrideCount: 0,
        videoStartTimestampMs: ms, cameraNearTeam: cameraNearTeam.value
      })
      rallyIds.set(rallyNumber, r.data.rallyId)
      gameState.value = next
      undoStack.push({ rallyId: r.data.rallyId, shotId: r.data.shotId, overrideId: null, prevRallyId, prevState, prevHistory, candidateId: null })
      afterConfirmed(ms)
      return { error: null }
    } finally {
      pending.value = false
    }
  }

  // ---- セット終了・コートチェンジ・再取り込み (SSA-4 #119) ----
  /**
   * セットを閉じる (REQ-203 / 110): 最終得点から最後のラリーの得点者と勝者を確定し sets.winner に書く。
   * 以後このセットには確定できない。次のセットは startNextSet でセット設定から
   */
  async function closeSet(): Promise<{ error: unknown }> {
    const plan = closePlan.value
    const set = currentSet.value
    // 閉じられない理由は画面 (CountCheck) が出すので、ここではエラーにしない
    if (!plan.ok || !set || pending.value) return { error: null }
    pending.value = true
    try {
      const last = prevRally.value
      const lastRallyId = last && plan.plan.lastWinner ? (rallyIds.get(last.rallyNumber) ?? null) : null
      const r = await persistCloseSet(client, { setId: set.id, lastRallyId, lastWinner: plan.plan.lastWinner, setWinner: plan.plan.setWinner })
      if (!r.ok) return { error: r.error }
      if (last && plan.plan.lastWinner) {
        last.pointWinner = plan.plan.lastWinner
        last.isPointConfirmed = true
        if (gameState.value) gameState.value = applyRally(gameState.value, { pointWinner: plan.plan.lastWinner, isLet: false })
      }
      sets.value = sets.value.map(x => x.id === set.id ? { ...x, winner: plan.plan.setWinner } : x)
      currentSet.value = { ...set, winner: plan.plan.setWinner }
      closedWinner.value = plan.plan.setWinner
      undoStack.length = 0 // 閉じた後は取り消さない (勝者の確定は人の判断)
      status.value = 'set_closed'
      // 2 段目 (ショットの下書き) をこのセットの区間で起こす (REQ-107)。best effort。失敗は VAJ-5 の再実行で
      try {
        await opts.onSetClosed?.(set.id)
      } catch {
        // 起動できなくても閉じる操作は成立させる
      }
      return { error: null }
    } finally {
      pending.value = false
    }
  }
  /** 次のセットへ (REQ-203 の導線): セット設定の入力に進む。候補の列は試合単位なので続きが提示される */
  function startNextSet(): void {
    // 次のセットは両チームがエンドを替えるので、カメラの手前チームは前のセットの開始時の逆を既定にする (V で直せる)
    const prevStart = currentSet.value?.cameraNearTeamAtStart ?? cameraNearTeam.value
    if (prevStart) cameraNearTeam.value = prevStart === 'A' ? 'B' : 'A'
    currentSet.value = null
    gameState.value = null
    history.value = []
    rallyIds.clear()
    suspicions.value = []
    finalScore.value = null
    status.value = 'needs_setup'
  }
  /** コートチェンジ (EDGE-106): 以降のラリーで検出スロット → チームの変換を反転する。確定ごとに rallies.camera_near_team に残る */
  function toggleCourtChange(): void {
    if (!cameraNearTeam.value) return
    cameraNearTeam.value = cameraNearTeam.value === 'A' ? 'B' : 'A'
    servingTeam.value = detected.value?.team ?? servingTeam.value
    if (!canChooseTeam.value && gameState.value) servingTeam.value = gameState.value.servingTeam
    activity()
  }
  /** 再取り込み (REQ-112): このセットのラリーを捨てて最初から */
  async function redoSetForReimport(): Promise<{ error: unknown }> {
    const set = currentSet.value
    if (!set || pending.value) return { error: null }
    pending.value = true
    try {
      const r = await archiveSetRallies(client, { setId: set.id })
      if (!r.ok) return { error: r.error }
      undoStack.length = 0
      suspicions.value = []
      stale.value = false
      await load()
      return { error: null }
    } finally {
      pending.value = false
    }
  }
  function keepJudgments(): void {
    stale.value = false
  }

  // ---- 修正量 (REQ-113) ----
  function setYoutubeDuration(ms: number | null): void {
    youtubeDurationMs.value = ms
  }
  /** いまの再生位置を「この候補の時刻」とみなして修正量を記憶する。最初の候補で 1 回、やり直し可 */
  async function alignOffset(alignedPlaybackMs: number): Promise<{ error: unknown }> {
    const c = current.value
    if (!c) return { error: null }
    const off = offsetFromAlignment(c.startMs, alignedPlaybackMs)
    const { error: e } = await client.rpc('set_rally_candidate_offset', { p_match_id: matchId, p_offset_ms: off })
    if (e) return { error: e }
    offsetMs.value = off
    playbackMs.value = toPlaybackMs(c.startMs, off)
    activity()
    return { error: null }
  }

  return {
    status, error, pending,
    sets, currentSet, positions, history, gameState, cameraNearTeam,
    queue, current, remaining, importCounts,
    detected, expected, mismatch, nextState, canChooseTeam,
    servingTeam, playbackMs, override, currentPlaybackMs,
    offsetMs, lengthAlign, needsOffset,
    canUndo,
    // 抜けの検知 (SSA-3)
    gapSettings, gap, intervalNote, currentSuspicion, duplicate, suspicions, unresolved, activeSuspicion, rangeCandidates, pinned,
    stage, gapAnswered,
    finalScore, count, gapRanges,
    // セット終了・再取り込み・排他 (SSA-4)
    closePlan, closedWinner, stale, liveRallies, zeroCandidates,
    load, configureSet, closeSet, startNextSet, toggleCourtChange, redoSetForReimport, keepJudgments,
    setServingTeam, toggleServingTeam, setOverride, nudge, setPlaybackMs, resetTime, activity, visibility,
    confirm, confirmLet, reject, undo,
    setGapThresholdSec, activateSuspicion, findGap, chooseTwoMissing, closeSuspicionNone, answerNoGap, answerMismatch, inspectCandidate, unpinCandidate, openRange, setFinalScore, addManualServe,
    setYoutubeDuration, alignOffset
  }
}

export type UseRallyReviewReturn = ReturnType<typeof useRallyReview>
