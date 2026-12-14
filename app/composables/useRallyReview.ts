/**
 * useRallyReview — ラリー確認 (serve-start-assist SSA-2 #117) のセッション composable。
 *
 * 候補の列 (ai_predictions の rally_candidate) を時刻順に 1 つずつ提示し、確定 / レット / 却下 / 取り消しを行う。
 * - 得点者は入力しない: 確定したサーブ側 = 直前ラリーの得点者 (REQ-006)。rule-engine は無変更で applyRally を使う (REQ-401)
 * - 候補の提示は「直前に確定したサーブより後の、通常 (normal) で open な最初の候補」(queue.ts)
 * - 保存は persist.ts (利用者の権限、RLS)。判断は human_resolutions に lead_time_ms つき (REQ-011)
 * - 既存のライブ記録 (useRecordingSession) は変えない (REQ-403)。セット設定・立ち位置は同じテーブルを読む (REQ-109 / 114)
 * - 動画の時刻: 候補はファイル基準、再生は YouTube 基準。修正量 offset_ms (REQ-113) で変換する (offset.ts)
 */
import { computed, ref, shallowRef } from 'vue'
import type { Database } from '~/types/supabase'
import type { Team, GameState } from '~/utils/rule-engine/types'
import { createInitialState, applyRally, applyOverride } from '~/utils/rule-engine'
import type { RallyHistoryItem, SetSummary, SetPositionInput, SetSetupInput } from '~/types/match-recording'
import { buildCandidateQueue, nextCandidate, remainingCount, type ReviewCandidate } from '~/utils/serve-assist/queue'
import { slotToTeamSide, compareServe, type TeamSide, type ServeMismatch } from '~/utils/serve-assist/slot'
import { previousPointWinner, stateForNextRally, type ServeDecision } from '~/utils/serve-assist/decision'
import { persistServeDecision, persistReject, undoServe, loadReviewSource } from '~/utils/serve-assist/persist'
import { toPlaybackMs, lengthAlignment, offsetFromAlignment } from '~/utils/serve-assist/offset'
import { leadTimeMs as computeLeadTime, type LeadTimeEvent } from '~/utils/ai-draft/lead-time'
import { decideOverrideType } from '~/utils/match-recording/decide-override-type'
import type { CandidateMeta } from '~/utils/serve-assist/to-draft-json'
import { useCreateSet } from '~/composables/useCreateSet'
import { useCreateSetPositions } from '~/composables/useCreateSetPositions'

export type ReviewStatus = 'loading' | 'no_import' | 'needs_setup' | 'ready' | 'done' | 'error'

interface UndoStep {
  rallyId: string
  shotId: string
  overrideId: string | null
  prevRallyId: string | null
  prevState: GameState
  prevHistory: RallyHistoryItem[]
  candidateId: string
}

export interface UseRallyReviewOptions {
  now?: () => number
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

  // ---- 導出 ----
  const lastConfirmedPlaybackMs = computed(() => {
    const withVideo = history.value.filter(h => h.videoStartTimestampMs != null)
    return withVideo.length ? Math.max(...withVideo.map(h => h.videoStartTimestampMs!)) : null
  })
  /** 候補の時刻基準 (ファイル) での「直前の確定サーブ」 */
  const afterMs = computed(() => lastConfirmedPlaybackMs.value == null ? null : lastConfirmedPlaybackMs.value - (offsetMs.value ?? 0))
  const current = computed(() => nextCandidate(queue.value, afterMs.value))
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

  // ---- 読み込み ----
  /** @returns 取り込みがあるか (無ければ no_import) */
  async function loadQueue(): Promise<boolean> {
    const src = await loadReviewSource(client, matchId)
    const imp = src.latestImport
    offsetMs.value = imp?.offset_ms ?? null
    fileDurationMs.value = imp?.source_duration_ms ?? null
    importCounts.value = imp ? (imp.counts as { normal: number, low: number }) : null
    if (imp?.camera_near_team && !cameraNearTeam.value) cameraNearTeam.value = imp.camera_near_team as Team
    queue.value = buildCandidateQueue({
      states: src.states,
      meta: (imp?.candidates as unknown as CandidateMeta[] | null) ?? null,
      copies: src.copies,
      liveRallyIds: rallyIds.values()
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
      status.value = current.value ? 'ready' : 'done'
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
  function startCandidate(): void {
    const c = current.value
    servingTeam.value = c && detected.value ? detected.value.team : (gameState.value?.servingTeam ?? null)
    if (!canChooseTeam.value && gameState.value) servingTeam.value = gameState.value.servingTeam
    playbackMs.value = currentPlaybackMs.value
    override.value = false
    events = [{ t: now(), kind: 'focus' }]
  }
  function activity(): void {
    events.push({ t: now(), kind: 'activity' })
  }
  function visibility(hidden: boolean): void {
    events.push({ t: now(), kind: hidden ? 'hidden' : 'visible' })
  }
  function setServingTeam(team: Team): void {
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
      status.value = current.value ? 'ready' : 'done'
      startCandidate()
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
      queue.value = queue.value.map(q => q.id === step.candidateId ? { ...q, status: 'open', rallyId: null } : q)
      status.value = current.value ? 'ready' : 'done'
      startCandidate()
      return { error: null }
    } finally {
      pending.value = false
    }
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
    load, configureSet,
    setServingTeam, toggleServingTeam, setOverride, nudge, setPlaybackMs, resetTime, activity, visibility,
    confirm, confirmLet, reject, undo,
    setYoutubeDuration, alignOffset
  }
}

export type UseRallyReviewReturn = ReturnType<typeof useRallyReview>
