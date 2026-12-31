/**
 * 解析ジョブの台帳 — video-analysis-job REQ-001 / 002 / 006 / 101 / 102 / 106 (VAJ-2 #137)
 *
 * SQL 関数 (service role 専用) の薄い包みと、1 段目の入力の写しを組む純関数。Vue に依存しないので、
 * サーバー (server/utils/analysis、VAJ-3 以降) と統合テストが同じものを呼ぶ。呼ぶ側は service role のクライアントを渡す。
 * - createServeJob: video-upload の ready (VU-4 の onVideoReady) と再実行が呼ぶ。原本の行から入力の写しを組み、queued のジョブを 1 件作る。
 *   同じ動画・同じ段で待機中/実行中があれば 'active_job_exists' (REQ-102)。基盤の起動 (Modal) は VAJ-3 (startServeStage) がこの後に行う
 * - transitionJob / progressJob / sweepTimeouts: 状態遷移は SQL 関数 1 か所 (queued → running | failed、running → done | failed)
 * - analysisUsage: 動画分析数 (done だけ、REQ-006)
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { AnalysisInputSnapshot, AnalysisJob, AnalysisProvider, AnalysisStage, AnalysisUsageRow, PlayerBox, RallySegment, RefineShot, RequestedOutput } from '../../types/video-analysis-job'
import { slotPlayersOf, type SlotPlayersSource, type TeamPlayers } from './slot-players'
import { teamSideToSlot } from '../serve-assist/slot'
import type { CourtCorners } from '../../types/video-upload'

export const CONTRACT_VERSION = 1
/** 最初のサーブの時刻の直前から解析を始める (REQ-104)。既定 5 秒 */
export const SERVE_LEAD_MS = 5_000
/** 1 段目が要求する出力 (候補ファイルと特徴量。REQ-004: 特徴量は広く保存) */
export const SERVE_OUTPUTS: RequestedOutput[] = ['candidates', 'features']
/** 2 段目 (REQ-107): 下書き JSON。1 段目の特徴量が無ければ動画から再計算するので features も (設計 §採用しなかった選択肢) */
export const SHOTS_OUTPUTS: RequestedOutput[] = ['draft']
/** 最後のラリーの区間の上限 (契約 v1 §1 segments: 最後は +15 秒を上限 🟡) */
export const LAST_SEGMENT_TAIL_MS = 15_000

/** 入力の写しを組むのに要る原本の列 (match_videos の Row の部分型) */
export interface ServeInputSource {
  content_md5: string
  duration_ms: number
  fps: number
  width: number
  height: number
  rotation: number
  first_serve_ms: number | null
  match_end_ms: number | null
  court_corners: unknown
  camera_near_team?: 'A' | 'B' | null
}

export type BuildServeInputResult
  = { ok: true, input: AnalysisInputSnapshot, totalMs: number }
    | { ok: false, error: 'calibration_missing' | 'segment_missing' }

function isCourtCorners(v: unknown): v is CourtCorners {
  return !!v && typeof v === 'object' && Array.isArray((v as CourtCorners).points) && (v as CourtCorners).points.length === 4
}

/**
 * 1 段目の入力の写し (REQ-003 / 104、純関数)。区間 = max(0, first_serve_ms − 5 秒) 〜 match_end_ms (無ければ動画の末尾)。
 * 校正 (4 隅) が無ければ calibration_missing、最初のサーブの時刻が無ければ segment_missing (どちらも ready の条件なので通常は起きない)
 */
export function buildServeInput(v: ServeInputSource, leadMs = SERVE_LEAD_MS): BuildServeInputResult {
  if (!isCourtCorners(v.court_corners)) return { ok: false, error: 'calibration_missing' }
  if (v.first_serve_ms == null) return { ok: false, error: 'segment_missing' }
  const from = Math.max(0, v.first_serve_ms - leadMs)
  const to = Math.min(v.duration_ms, v.match_end_ms ?? v.duration_ms)
  if (to <= from) return { ok: false, error: 'segment_missing' }
  const rotation = ([0, 90, 180, 270] as const).includes(v.rotation as 0 | 90 | 180 | 270) ? (v.rotation as 0 | 90 | 180 | 270) : 0
  return {
    ok: true,
    totalMs: to - from,
    input: {
      video: { content_md5: v.content_md5, duration_ms: v.duration_ms, fps: v.fps, width: v.width, height: v.height, rotation },
      court_corners: v.court_corners,
      segment: { from_ms: from, to_ms: to },
      segments: null,
      camera_near_team: v.camera_near_team ?? null,
      players: null,
      features_from_job_id: null
    }
  }
}

export type JobError = 'active_job_exists' | 'video_not_ready' | 'video_missing' | 'calibration_missing' | 'segment_missing' | 'invalid_transition' | 'job_not_found' | 'unknown'
  // ADL-21b #426 (作り直し): 時刻の項目に未確認が残る / 1 段目の特徴量 (姿勢) が無い
  | 'timestamps_unconfirmed' | 'features_missing'
export type JobResult<T> = { ok: true, data: T } | { ok: false, error: JobError, detail: unknown }

/** SQL 関数の例外の文言 ('<code>: ...') から code を取り出す */
export function jobErrorCode(error: unknown): JobError {
  const msg = (error as { message?: string } | null)?.message ?? ''
  const m = /^(active_job_exists|video_not_ready|video_missing|invalid_transition|job_not_found|error_kind_required)\b/.exec(msg)
  if (!m) return 'unknown'
  return m[1] === 'error_kind_required' ? 'invalid_transition' : (m[1] as JobError)
}

export interface CreateServeJobInput {
  matchVideoId: string
  /** 'video-upload' / 'user:<uid>' */
  by: string
  provider?: AnalysisProvider
}

/** 1 段目のジョブを queued で作る (REQ-001)。原本は service role で読む (ready の検査は SQL 関数側でも行う) */
export async function createServeJob(client: SupabaseClient, input: CreateServeJobInput): Promise<JobResult<AnalysisJob>> {
  const { data: video, error } = await client.from('match_videos')
    .select('id, status, deleted_at, content_md5, duration_ms, fps, width, height, rotation, first_serve_ms, match_end_ms, court_corners')
    .eq('id', input.matchVideoId).maybeSingle()
  if (error) return { ok: false, error: 'unknown', detail: error }
  if (!video) return { ok: false, error: 'video_missing', detail: null }
  if (video.status !== 'ready' || video.deleted_at) return { ok: false, error: 'video_not_ready', detail: { status: video.status } }
  const built = buildServeInput(video as ServeInputSource)
  if (!built.ok) return { ok: false, error: built.error, detail: null }
  const res = await client.rpc('analysis_job_create', {
    p_match_video_id: input.matchVideoId,
    p_stage: 'serve' satisfies AnalysisStage,
    p_requested_outputs: SERVE_OUTPUTS,
    p_input: built.input,
    p_total_ms: built.totalMs,
    p_provider: input.provider ?? 'modal',
    p_created_by: input.by
  })
  if (res.error) return { ok: false, error: jobErrorCode(res.error), detail: res.error }
  return { ok: true, data: res.data as AnalysisJob }
}

export type TransitionPayload = {
  provider_call_id?: string
  duration_ms?: number
  error_kind?: string
  error_detail?: string
  outputs?: unknown
  worker_version?: string
  duration_sec?: number
  gpu_sec?: number
  cost_estimate?: number
}

export async function transitionJob(client: SupabaseClient, jobId: string, to: 'running' | 'done' | 'failed', actor: string, payload: TransitionPayload = {}): Promise<JobResult<AnalysisJob>> {
  const res = await client.rpc('analysis_job_transition', { p_job_id: jobId, p_to: to, p_actor: actor, p_payload: payload })
  if (res.error) return { ok: false, error: jobErrorCode(res.error), detail: res.error }
  return { ok: true, data: res.data as AnalysisJob }
}

export async function progressJob(client: SupabaseClient, jobId: string, processedMs: number): Promise<JobResult<true>> {
  const res = await client.rpc('analysis_job_progress', { p_job_id: jobId, p_processed_ms: Math.max(0, Math.round(processedMs)) })
  if (res.error) return { ok: false, error: 'unknown', detail: res.error }
  return { ok: true, data: true }
}

/** 時間切れの掃除 (REQ-106)。落としたジョブを返す (基盤の停止は呼ぶ側) */
export async function sweepTimeouts(client: SupabaseClient): Promise<JobResult<AnalysisJob[]>> {
  const res = await client.rpc('analysis_jobs_sweep_timeouts')
  if (res.error) return { ok: false, error: 'unknown', detail: res.error }
  return { ok: true, data: (res.data ?? []) as AnalysisJob[] }
}

/** 動画分析数 (REQ-006)。メンバーの権限なら自 Group 分だけ、service role なら全件 */
export async function analysisUsage(client: SupabaseClient, groupId?: string): Promise<JobResult<AnalysisUsageRow[]>> {
  let q = client.from('analysis_usage').select('group_id, stage, month, done_count, gpu_sec, cost_estimate')
  if (groupId) q = q.eq('group_id', groupId)
  const res = await q
  if (res.error) return { ok: false, error: 'unknown', detail: res.error }
  return { ok: true, data: (res.data ?? []) as AnalysisUsageRow[] }
}

// ---------- 2 段目 (shots、VAJ-4 #139) ----------

export interface ShotsRallySource extends Partial<Omit<SlotPlayersSource, 'serving_team'>> {
  id: string
  rally_number: number
  video_start_timestamp_ms: number | null
  serving_team: 'A' | 'B'
}

/**
 * 確定した rally の区間 (契約 v1 §1 `segments`、純関数)。開始はラリーの打刻、終了は次のラリーの開始 (最後は +15 秒、動画の末尾で切る)。
 * teams (セットの選手) を渡すと、各区間にサーブ時点の `slot_players` を付ける (VAJ-4d #273、hitter-draft.md §3-1)。
 * 打刻の無いラリー (ライブ記録の取りこぼし) は除く。並びは打刻の順
 */
export function buildShotsSegments(rallies: ShotsRallySource[], durationMs: number, tailMs = LAST_SEGMENT_TAIL_MS, teams: TeamPlayers | null = null): RallySegment[] {
  const sorted = rallies
    .filter((r): r is ShotsRallySource & { video_start_timestamp_ms: number } => r.video_start_timestamp_ms != null && r.video_start_timestamp_ms >= 0)
    .sort((a, b) => a.video_start_timestamp_ms - b.video_start_timestamp_ms || a.rally_number - b.rally_number)
  return sorted.flatMap((r, i): RallySegment[] => {
    const next = sorted[i + 1]
    const to = Math.min(durationMs, next ? next.video_start_timestamp_ms : r.video_start_timestamp_ms + tailMs)
    if (to <= r.video_start_timestamp_ms) return []
    const seg: RallySegment = { rally_id: r.id, from_ms: r.video_start_timestamp_ms, to_ms: to, serving_team: r.serving_team }
    // 手前側のチーム (VAJ-4c #274)。ワーカーは slot_players と組で、奇数打 = サーブ側のスロットに絞る。コートチェンジがあるのでラリーごと
    if (r.camera_near_team !== undefined) seg.camera_near_team = r.camera_near_team
    // サーバーの画面のスロット (VAJ-4f #283)。ワーカーは 2 段目でこのスロットに立つ人の手首の速さからサーブを打った瞬間を 1 打目の打刻にする。手前側が分からないと画面の位置に落とせないので付けない
    if (r.server_position && (r.camera_near_team === 'A' || r.camera_near_team === 'B')) seg.server_slot = teamSideToSlot({ team: r.serving_team, side: r.server_position }, r.camera_near_team)
    // サーブ時点のスロット → 選手 (VAJ-4d #273)。ラリー行の列とセットの選手が揃うときだけ付ける (ワーカーは無ければ打者を出さない)
    if (teams && r.server_position && r.server_player_id && r.receiver_player_id && r.camera_near_team !== undefined) {
      const sp = slotPlayersOf({ serving_team: r.serving_team, server_position: r.server_position, server_player_id: r.server_player_id, receiver_player_id: r.receiver_player_id, camera_near_team: r.camera_near_team }, teams)
      if (sp) seg.slot_players = sp
    }
    return [seg]
  })
}

export interface CreateShotsJobInput {
  matchVideoId: string
  segments: RallySegment[]
  /** 'serve-start-assist' (セットを閉じた) / 'user:<uid>' (再実行) */
  by: string
  /** 1 段目の done のジョブ id (特徴量の再利用)。無ければ動画から再計算 (features も要求) */
  featuresFromJobId: string | null
  players?: PlayerBox[] | null
  provider?: AnalysisProvider
  /** 既定 shots。shots_refine = 作り直し (ADL-21b #426): 特徴量は 1 段目のものを必ず使い、draft だけ要求する */
  stage?: 'shots' | 'shots_refine'
}

/** 作り直しの起動条件の入力 (ADL-26 #442)。候補の timestamp_ms の予測 (id、候補 id、anchor) と、行への写し (shot の予測の source_prediction_id) */
export interface RefineGateInput {
  rallyIds: Set<string>
  /** 生きている shot 行 (論理削除は除く) */
  shots: Array<{ id: string, rally_id: string, shot_number: number }>
  /** shot_candidate の timestamp_ms の予測 (全版) */
  candidates: Array<{ id: string, target_id: string, anchor: { rally_id?: string | null, shot_number?: number | null } | null }>
  /** shot の予測が持つ source_prediction_id (候補の予測 → 行に写した印、ADL-22) */
  copiedSources: Set<string>
}

export interface FieldStateLike { target_type: string, target_id: string, field: string, state: string }

/**
 * 作り直し (shots_refine) の起動条件 (ADL-21b REQ-039、ADL-26 #442): そのセットの時刻の項目で draft のものを返す (無ければ起動できる)。
 * 数えるのは rally の end_ms、生きている shot の timestamp_ms、そして**行になっていない**候補 (shot_candidate) の timestamp_ms。
 * 候補が行になっているかは画面 (`buildRallyDrafts`、ADL-22) と同じ規則で見る: 候補の予測を source_prediction_id に持つ shot の写しがある、
 * または anchor と同じ (rally, shot_number) に生きた行がある。写し済みの候補は判断が行の側に付くので候補側は draft のまま残り、
 * それを数えると「段 2 を全部終えたのに未確定」になる (作者の報告 2026-12-31、大嶋坂井 set1 で 10 件)
 */
export function refineUnconfirmed(states: FieldStateLike[], input: RefineGateInput): FieldStateLike[] {
  const shotIds = new Set(input.shots.map(s => s.id))
  const liveAt = new Set(input.shots.map(s => `${s.rally_id}:${s.shot_number}`))
  const inSet = new Set<string>()
  const done = new Set<string>()
  for (const c of input.candidates) {
    const rallyId = c.anchor?.rally_id ?? null
    if (!rallyId || !input.rallyIds.has(rallyId)) continue
    inSet.add(c.target_id)
    if (input.copiedSources.has(c.id) || (typeof c.anchor?.shot_number === 'number' && liveAt.has(`${rallyId}:${c.anchor.shot_number}`))) done.add(c.target_id)
  }
  return states.filter(f => f.state === 'draft' && (
    (f.target_type === 'rally' && f.field === 'end_ms' && input.rallyIds.has(f.target_id))
    || (f.target_type === 'shot' && f.field === 'timestamp_ms' && shotIds.has(f.target_id))
    || (f.target_type === 'shot_candidate' && f.field === 'timestamp_ms' && inSet.has(f.target_id) && !done.has(f.target_id))
  ))
}

/**
 * 作り直し (shots_refine) の区間: 2 段目と同じ区間に、ラリーごとの確定した打球時刻 (`shots`) を付ける (純関数、ADL-21b #426)。
 * 打球時刻の無い (現在の値が空の) shot と、shot が 1 本も無いラリーは入れない (ワーカーに渡しても出せないため)
 */
export function attachRefineShots(segments: RallySegment[], shots: Array<{ id: string, rally_id: string, shot_number: number, annotated_timestamp_ms: number | null }>): RallySegment[] {
  const byRally = new Map<string, RefineShot[]>()
  for (const s of shots) {
    if (s.annotated_timestamp_ms === null || s.annotated_timestamp_ms < 0) continue
    const list = byRally.get(s.rally_id) ?? []
    list.push({ shot_id: s.id, shot_number: s.shot_number, timestamp_ms: s.annotated_timestamp_ms })
    byRally.set(s.rally_id, list)
  }
  return segments.flatMap((seg) => {
    const list = byRally.get(seg.rally_id)
    if (!list || list.length === 0) return []
    return [{ ...seg, shots: [...list].sort((a, b) => a.shot_number - b.shot_number) }]
  })
}

/** 2 段目のジョブを queued で作る (REQ-107)。原本は ready でなくてよい (削除済みでも特徴量があれば動く。SQL 関数側は行の存在だけ見る) */
export async function createShotsJob(client: SupabaseClient, input: CreateShotsJobInput): Promise<JobResult<AnalysisJob>> {
  if (input.segments.length === 0) return { ok: false, error: 'segment_missing', detail: null }
  const stage = input.stage ?? 'shots'
  if (stage === 'shots_refine' && !input.featuresFromJobId) return { ok: false, error: 'features_missing', detail: null }
  const { data: video, error } = await client.from('match_videos')
    .select('id, deleted_at, content_md5, duration_ms, fps, width, height, rotation, court_corners')
    .eq('id', input.matchVideoId).maybeSingle()
  if (error) return { ok: false, error: 'unknown', detail: error }
  if (!video) return { ok: false, error: 'video_missing', detail: null }
  if (!isCourtCorners(video.court_corners)) return { ok: false, error: 'calibration_missing', detail: null }
  const rotation = ([0, 90, 180, 270] as const).includes(video.rotation as 0 | 90 | 180 | 270) ? (video.rotation as 0 | 90 | 180 | 270) : 0
  const snapshot: AnalysisInputSnapshot = {
    video: { content_md5: video.content_md5, duration_ms: video.duration_ms, fps: video.fps, width: video.width, height: video.height, rotation },
    court_corners: video.court_corners,
    segment: null,
    segments: input.segments,
    camera_near_team: null,
    players: input.players ?? null,
    features_from_job_id: input.featuresFromJobId
  }
  const totalMs = input.segments.reduce((a, s) => a + (s.to_ms - s.from_ms), 0)
  const res = await client.rpc('analysis_job_create', {
    p_match_video_id: input.matchVideoId,
    p_stage: stage satisfies AnalysisStage,
    p_requested_outputs: stage === 'shots_refine' ? ['draft'] : input.featuresFromJobId ? SHOTS_OUTPUTS : [...SHOTS_OUTPUTS, 'features'],
    p_input: snapshot,
    p_total_ms: totalMs,
    p_provider: input.provider ?? 'modal',
    p_created_by: input.by
  })
  if (res.error) return { ok: false, error: jobErrorCode(res.error), detail: res.error }
  return { ok: true, data: res.data as AnalysisJob }
}
