/**
 * 1 段目 (サーブ候補) のジョブの起動 (video-analysis-job REQ-003 / 102 / 104 / 106、設計 §起動と完了の経路、VAJ-3 #138)。
 * 台帳 INSERT (queued、VAJ-2 の createServeJob) → ワーカーの入力を組む (動画の署名 GET、成果物の署名 PUT、ジョブトークン) → 基盤を起動 → running。
 * 基盤の設定が無ければ queued のまま (本番に Modal の鍵が入るまで。#202)。
 * 依存は引数で受ける (統合テストは provider = fake、本物の dev バケット)。
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database } from '../../../app/types/supabase'
import type { AnalysisJob, AnalysisOutputManifest, WorkerJobInput, FeatureFileName } from '../../../app/types/video-analysis-job'
import { FEATURE_FILE_NAMES, WORKER_CONTRACT_VERSION } from '../../../app/types/video-analysis-job'
import { attachRefineShots, buildShotsSegments, createServeJob, createShotsJob, refineUnconfirmed, transitionJob, type JobError } from '../../../app/utils/video-analysis-job/jobs'
import { teamPlayersOf } from '../../../app/utils/video-analysis-job/slot-players'
import type { VideoStorage } from '../video-storage'
import { issueVideoReadUrl } from '../video-ready'
import { jobToken } from './token'
import { pageAll } from './page-all'
import { providerConfigured, type AnalysisConfig } from './config'
import type { AnalysisProviderClient } from './provider'

type RefineGateAnchor = { rally_id?: string | null, shot_number?: number | null } | null

type ServiceClient = SupabaseClient<Database>

export interface StartDeps {
  service: ServiceClient
  storage: VideoStorage
  provider: AnalysisProviderClient
  cfg: Pick<AnalysisConfig, 'provider' | 'providerEndpoint' | 'providerApiKey' | 'callbackSecret' | 'callbackBaseUrl' | 'signedUrlTtlSec' | 'progressIntervalSec'>
}

export type StartResult
  = { ok: true, job: AnalysisJob, started: boolean }
    | { ok: false, error: JobError | 'provider', detail: unknown }

/** 成果物のキー (ワーカーは analysis/<job_id>/ の下にだけ書ける) */
export function outputPrefix(jobId: string): string {
  return `analysis/${jobId}/`
}

/** 期限の下限 (VAJ-3e #234): 短い区間でもワーカーが動画の取得・正規化を終える時間を確保する */
export const DEADLINE_FLOOR_MS = 10 * 60_000

/** 上限 = max(10 分, min(5 × 区間, 24 時間)) (REQ-106)。SQL の transition (20261222100000) と同じ式 */
export function deadlineFor(totalMs: number, now = Date.now()): Date {
  return new Date(now + Math.max(DEADLINE_FLOOR_MS, Math.min(totalMs * 5, 24 * 3600_000)))
}

/** ワーカーの入力 (契約 v1 §1)。URL とトークン以外は台帳の input の写し */
export async function buildWorkerInput(deps: StartDeps, job: AnalysisJob): Promise<WorkerJobInput> {
  const ttl = deps.cfg.signedUrlTtlSec
  const expires = new Date(Date.now() + ttl * 1000).toISOString()
  const video = await issueVideoReadUrl(deps.service, deps.storage, job.match_video_id, ttl)
  const prefix = outputPrefix(job.id)
  const want = new Set(job.requested_outputs)
  const put = (name: string) => deps.storage.presignPutUrl(prefix + name, ttl)
  const features: Partial<Record<FeatureFileName, string>> = {}
  if (want.has('features')) for (const n of FEATURE_FILE_NAMES) features[n] = await put(`features/${n}`)
  let featuresFrom: WorkerJobInput['features_from'] = null
  if (job.input.features_from_job_id) {
    const fromPrefix = outputPrefix(job.input.features_from_job_id) + 'features/'
    const files: Partial<Record<FeatureFileName, string>> = {}
    for (const n of FEATURE_FILE_NAMES) files[n] = await deps.storage.presignGetUrl(fromPrefix + n, ttl)
    featuresFrom = { manifest_url: await deps.storage.presignGetUrl(fromPrefix + 'manifest.json', ttl), files }
  }
  return {
    contract_version: WORKER_CONTRACT_VERSION,
    job_id: job.id,
    match_id: job.match_id,
    stage: job.stage,
    video: { url: video.url, expires_at: video.expires_at, ...job.input.video },
    court_corners: job.input.court_corners,
    segment: job.input.segment,
    segments: job.input.segments,
    camera_near_team: job.input.camera_near_team,
    players: job.input.players,
    features_from: featuresFrom,
    requested_outputs: job.requested_outputs,
    outputs: {
      prefix,
      put_urls: {
        candidates: want.has('candidates') ? await put('candidates.json') : null,
        draft: want.has('draft') ? await put('draft.json') : null,
        features_manifest: want.has('features') ? await put('features/manifest.json') : null,
        features: want.has('features') ? features : null,
        log: await put('log.txt')
      },
      expires_at: expires
    },
    callback: { base_url: `${deps.cfg.callbackBaseUrl}/api/internal/analysis/jobs/${job.id}`, token: jobToken(deps.cfg.callbackSecret, job.id) },
    limits: { deadline_at: deadlineFor(job.total_ms).toISOString(), progress_interval_sec: deps.cfg.progressIntervalSec }
  }
}

/** queued のジョブを起動する (running へ)。基盤が受け付けなければ failed (provider) */
export async function launchJob(deps: StartDeps, job: AnalysisJob, by: string): Promise<StartResult> {
  if (job.status !== 'queued') return { ok: false, error: 'invalid_transition', detail: { status: job.status } }
  if (!providerConfigured(deps.cfg)) return { ok: true, job, started: false }
  try {
    const input = await buildWorkerInput(deps, job)
    const timeoutSec = Math.max(60, Math.round((deadlineFor(job.total_ms).getTime() - Date.now()) / 1000))
    const { call_id } = await deps.provider.startJob(input, { timeoutSec })
    const t = await transitionJob(deps.service, job.id, 'running', by, { provider_call_id: call_id })
    if (!t.ok) return { ok: false, error: t.error, detail: t.detail }
    return { ok: true, job: t.data, started: true }
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e)
    await transitionJob(deps.service, job.id, 'failed', by, { error_kind: 'provider', error_detail: detail.slice(0, 500) })
    return { ok: false, error: 'provider', detail }
  }
}

/** onVideoReady と再実行の入口: 台帳に 1 段目を作り、起動する */
export async function startServeStage(deps: StartDeps, matchVideoId: string, by: string): Promise<StartResult> {
  const created = await createServeJob(deps.service, { matchVideoId, by, provider: deps.cfg.provider })
  if (!created.ok) return { ok: false, error: created.error, detail: created.detail }
  return launchJob(deps, created.data, by)
}

/**
 * 2 段目 (shots、REQ-107、VAJ-4): セットを閉じたとき (serve-start-assist) に、そのセットの確定したラリーの区間を入力にして 1 ジョブ起こす (設計 §2 段目の粒度)。
 * 1 段目の done のジョブに特徴量があれば `features_from` で再利用 (動画の再取得を省く)。無ければ features も要求して動画から。
 * 原本が ready でなければ (削除済みなど) 起こさない (v1: 署名 URL を渡せないため。REQ-004 の「原本が消えても特徴量で動く」は特徴量だけで完走できるワーカーができてから)
 */
export async function startShotsStage(deps: StartDeps, input: { matchId: string, setId: string, by: string }): Promise<StartResult> {
  const video = await deps.service.from('match_videos').select('id, status, duration_ms').eq('match_id', input.matchId).is('deleted_at', null).maybeSingle()
  if (video.error) return { ok: false, error: 'unknown', detail: video.error }
  if (!video.data) return { ok: false, error: 'video_missing', detail: null }
  if (video.data.status !== 'ready') return { ok: false, error: 'video_not_ready', detail: { status: video.data.status } }
  // set_id はこの試合のものに限る (別の試合・別のグループのセットの区間を使わせない)
  const set = await deps.service.from('sets').select('id').eq('id', input.setId).eq('match_id', input.matchId).is('deleted_at', null).maybeSingle()
  if (set.error) return { ok: false, error: 'unknown', detail: set.error }
  if (!set.data) return { ok: false, error: 'segment_missing', detail: { setId: input.setId, reason: 'set not in match' } }
  const rallies = await deps.service.from('rallies').select('id, rally_number, video_start_timestamp_ms, serving_team, server_position, server_player_id, receiver_player_id, camera_near_team').eq('set_id', input.setId).is('deleted_at', null)
  if (rallies.error) return { ok: false, error: 'unknown', detail: rallies.error }
  // サーブ時点のスロット → 選手 (VAJ-4d #273)。セットの選手が読めなくても起動は止めない (slot_players 無しで進む)
  const positions = await deps.service.from('set_player_positions').select('team, player_id').eq('set_id', input.setId).is('deleted_at', null)
  const teams = positions.error ? null : teamPlayersOf(positions.data ?? [])
  const segments = buildShotsSegments((rallies.data ?? []) as Parameters<typeof buildShotsSegments>[0], video.data.duration_ms, undefined, teams)
  if (segments.length === 0) return { ok: false, error: 'segment_missing', detail: { setId: input.setId } }
  const serve = await deps.service.from('analysis_jobs').select('id, outputs').eq('match_video_id', video.data.id).eq('stage', 'serve').eq('status', 'done').order('finished_at', { ascending: false }).limit(1).maybeSingle()
  const featuresKey = (serve.data?.outputs as AnalysisOutputManifest | null)?.files?.features?.key ?? null
  const created = await createShotsJob(deps.service, { matchVideoId: video.data.id, segments, by: input.by, featuresFromJobId: featuresKey ? serve.data!.id : null, provider: deps.cfg.provider })
  if (!created.ok) return { ok: false, error: created.error, detail: created.detail }
  return launchJob(deps, created.data, input.by)
}

/**
 * 2 段目の後半「作り直し」(shots_refine、ADL-21b #426、REQ-039、two-pass-confirm.md §5-1): 人が段 2 で確定した打球時刻を入力に、
 * 1 段目の姿勢から打者・球種の候補を作り直す。セット単位、人の操作でだけ起動する (ループの動作確認では走らせない)。
 * 起動条件: そのセットの全ラリーで時刻の項目 (rally の end_ms、shot / shot_candidate の timestamp_ms) に draft が無い → 無ければ 'timestamps_unconfirmed' と残りの数。
 * 1 段目の done のジョブの特徴量が必須 ('features_missing')。音声は使わないがワーカーの入力の形は 2 段目と同じ (video の署名 URL は渡すが取得しない)。
 */
export async function startRefineStage(deps: StartDeps, input: { matchId: string, setId: string, by: string }): Promise<StartResult> {
  const video = await deps.service.from('match_videos').select('id, status, duration_ms').eq('match_id', input.matchId).is('deleted_at', null).maybeSingle()
  if (video.error) return { ok: false, error: 'unknown', detail: video.error }
  if (!video.data) return { ok: false, error: 'video_missing', detail: null }
  const set = await deps.service.from('sets').select('id').eq('id', input.setId).eq('match_id', input.matchId).is('deleted_at', null).maybeSingle()
  if (set.error) return { ok: false, error: 'unknown', detail: set.error }
  if (!set.data) return { ok: false, error: 'segment_missing', detail: { setId: input.setId, reason: 'set not in match' } }
  const rallies = await deps.service.from('rallies').select('id, rally_number, video_start_timestamp_ms, serving_team, server_position, server_player_id, receiver_player_id, camera_near_team').eq('set_id', input.setId).is('deleted_at', null)
  if (rallies.error) return { ok: false, error: 'unknown', detail: rallies.error }
  const rallyIds = new Set((rallies.data ?? []).map(r => r.id))
  if (rallyIds.size === 0) return { ok: false, error: 'segment_missing', detail: { setId: input.setId } }
  // 以下の取得は 1 試合で 1,000 行 (PostgREST の上限) を超える (候補の予測は版ごとに残る) ので、ページングして全件読む (ADL-28 #451)
  const shots = await pageAll((from, to) => deps.service.from('shots').select('id, rally_id, shot_number, annotated_timestamp_ms').in('rally_id', [...rallyIds]).is('deleted_at', null).order('id').range(from, to))
  if (shots.error) return { ok: false, error: 'unknown', detail: shots.error }
  // 時刻の項目に未確認が残っていないか (REQ-039 の起動条件)。候補 (shot_candidate) の timestamp_ms は行になっていないものだけ数える
  // (写し source_prediction_id か同じ番号の生きた行があれば済み。画面と同じ規則、ADL-26 #442)
  const states = await pageAll((from, to) => deps.service.rpc('ai_draft_field_states', { p_match_id: input.matchId }).range(from, to))
  if (states.error) return { ok: false, error: 'unknown', detail: states.error }
  const candAnchors = await pageAll((from, to) => deps.service.from('ai_predictions').select('id, target_id, anchor').eq('match_id', input.matchId).eq('target_type', 'shot_candidate').eq('field', 'timestamp_ms').order('id').range(from, to))
  if (candAnchors.error) return { ok: false, error: 'unknown', detail: candAnchors.error }
  const copies = await pageAll((from, to) => deps.service.from('ai_predictions').select('source_prediction_id').eq('match_id', input.matchId).eq('target_type', 'shot').not('source_prediction_id', 'is', null).order('id').range(from, to))
  if (copies.error) return { ok: false, error: 'unknown', detail: copies.error }
  const unconfirmed = refineUnconfirmed(states.data ?? [], {
    rallyIds,
    shots: shots.data ?? [],
    candidates: (candAnchors.data ?? []).map(c => ({ id: c.id, target_id: c.target_id, anchor: c.anchor as RefineGateAnchor })),
    copiedSources: new Set((copies.data ?? []).map(c => c.source_prediction_id).filter((x): x is string => !!x))
  })
  if (unconfirmed.length > 0) return { ok: false, error: 'timestamps_unconfirmed', detail: { remaining: unconfirmed.length, rallies: new Set(unconfirmed.map(f => f.target_id)).size } }
  const positions = await deps.service.from('set_player_positions').select('team, player_id').eq('set_id', input.setId).is('deleted_at', null)
  const teams = positions.error ? null : teamPlayersOf(positions.data ?? [])
  const base = buildShotsSegments((rallies.data ?? []) as Parameters<typeof buildShotsSegments>[0], video.data.duration_ms, undefined, teams)
  const segments = attachRefineShots(base, shots.data ?? [])
  if (segments.length === 0) return { ok: false, error: 'segment_missing', detail: { setId: input.setId, reason: 'no shots with timestamps' } }
  const serve = await deps.service.from('analysis_jobs').select('id, outputs').eq('match_video_id', video.data.id).eq('stage', 'serve').eq('status', 'done').order('finished_at', { ascending: false }).limit(1).maybeSingle()
  const featuresKey = (serve.data?.outputs as AnalysisOutputManifest | null)?.files?.features?.key ?? null
  if (!featuresKey) return { ok: false, error: 'features_missing', detail: null }
  const created = await createShotsJob(deps.service, { matchVideoId: video.data.id, segments, by: input.by, featuresFromJobId: serve.data!.id, provider: deps.cfg.provider, stage: 'shots_refine' })
  if (!created.ok) return { ok: false, error: created.error, detail: created.detail }
  return launchJob(deps, created.data, input.by)
}
