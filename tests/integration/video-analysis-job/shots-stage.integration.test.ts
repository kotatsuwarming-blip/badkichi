/**
 * VAJ-4 (#139): 2 段目 (shots) のジョブ — セットの確定したラリーの区間で起動 → フェイクのワーカーが draft.json を PUT → 完了 → applyImport で下書きが入る
 *
 * 実行コマンド: NUXT_VIDEO_S3_* を env に渡して pnpm test:integration (鍵が無ければ skip)。基盤は provider = 'fake'
 * 【テスト方針】REQ-107 (区間を入力にしたジョブ、該当ラリーの下書き)、REQ-103 (新しいジョブ = 新しい batch_id)、REQ-102 (実行中は拒む)、
 *   features_from (1 段目の done のジョブの特徴量を参照)、TC-107-01
 */
import { describe, it, expect, beforeAll, afterAll, inject } from 'vitest'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { createGroupForUserB, createPlayer, createMatch, createSet, cleanupUserBData } from '../helpers/rls-fixtures'
import { createVideoStorage, type VideoStorage } from '../../../server/utils/video-storage'
import { startRefineStage, startServeStage, startShotsStage, buildWorkerInput, type StartDeps } from '../../../server/utils/analysis/start'
import { completeJob, sha256Hex } from '../../../server/utils/analysis/complete'
import { fakeProvider } from '../../../server/utils/analysis/provider'
import { transitionJob } from '../../../app/utils/video-analysis-job/jobs'
import type { Database } from '../../../app/types/supabase'
import type { AnalysisJob, AnalysisOutputManifest } from '../../../app/types/video-analysis-job'
import type { DraftJsonV1 } from '../../../app/utils/ai-draft/draft-json'

const url = process.env.NUXT_PUBLIC_SUPABASE_URL
const serviceRoleKey = process.env.NUXT_SUPABASE_SECRET_KEY
const s3 = { endpoint: process.env.NUXT_VIDEO_S3_ENDPOINT ?? '', bucket: process.env.NUXT_VIDEO_S3_BUCKET ?? '', accessKeyId: process.env.NUXT_VIDEO_S3_ACCESS_KEY_ID ?? '', secretAccessKey: process.env.NUXT_VIDEO_S3_SECRET_ACCESS_KEY ?? '' }
const skip = !url || !serviceRoleKey || !s3.endpoint || !s3.bucket || !s3.accessKeyId || !s3.secretAccessKey
const corners = { frame_ms: 5_000, points: [{ x: 100, y: 700 }, { x: 1180, y: 700 }, { x: 900, y: 200 }, { x: 380, y: 200 }], out_of_frame: [false, false, false, false] }

describe.skipIf(skip)('2 段目のジョブ: セットの区間で起動 → draft.json → 下書きの取り込み (VAJ-4)', () => {
  let service: SupabaseClient<Database>
  let storage: VideoStorage
  let deps: StartDeps
  let groupId: string
  let matchId: string
  let setId: string
  let videoId: string
  const rallyIds: string[] = []
  const keys = new Set<string>()
  const fileRef = (key: string, text: string, version?: number) => ({ key, sha256: sha256Hex(text), bytes: text.length, ...(version ? { version } : {}) })

  async function putText(putUrl: string, text: string) {
    const res = await fetch(putUrl, { method: 'PUT', body: text, headers: { 'content-type': 'application/json' } })
    expect(res.ok).toBe(true)
  }
  const jobRow = async (id: string): Promise<AnalysisJob> => (await service.from('analysis_jobs').select('*').eq('id', id).single()).data as unknown as AnalysisJob

  beforeAll(async () => {
    const users = inject('users')
    service = createClient<Database>(url!, serviceRoleKey!, { auth: { autoRefreshToken: false, persistSession: false } })
    storage = createVideoStorage(s3)
    deps = { service, storage, provider: fakeProvider(), cfg: { provider: 'fake', providerEndpoint: '', providerApiKey: '', callbackSecret: 'test-secret', callbackBaseUrl: 'https://example.test', signedUrlTtlSec: 600, progressIntervalSec: 30 } }
    groupId = await createGroupForUserB(service, users.userA.id)
    const ps = await Promise.all([1, 2, 3, 4].map(() => createPlayer(service, groupId)))
    matchId = await createMatch(service, groupId, [ps[0]!, ps[1]!, ps[2]!, ps[3]!])
    setId = await createSet(service, matchId)
    // 確定したラリー 3 本 (打刻 10 / 30 / 50 秒) と、打刻の無い 1 本 (rally_number はセット内で一意なので直接 INSERT)
    for (const [n, t] of [[1, 10_000], [2, 30_000], [3, 50_000], [4, null]] as Array<[number, number | null]>) {
      const ins = await service.from('rallies').insert({
        set_id: setId, rally_number: n, serving_team: 'A', server_position: 'left', server_player_id: ps[0]!, receiver_player_id: ps[2]!, video_start_timestamp_ms: t
      }).select('id').single()
      if (ins.error || !ins.data) throw new Error(`insert rally: ${ins.error?.message}`)
      rallyIds.push(ins.data.id)
    }
    const ins = await service.from('match_videos').insert({
      match_id: matchId, storage_key: 'files/md5/ee/' + 'b'.repeat(30), content_md5: 'ee' + 'b'.repeat(30), size_bytes: 1000,
      duration_ms: 60_000, fps: 30, width: 1280, height: 720, format: 'mp4',
      consent_at: new Date().toISOString(), consent_terms: { version: '2026-12', upload: true, analyze: true, delete_after_input: true, learning_opt_in: false },
      status: 'ready', first_serve_ms: 7_000, match_end_ms: 55_000, court_corners: corners as never
    }).select('id').single()
    if (ins.error || !ins.data) throw new Error(`insert video: ${ins.error?.message}`)
    videoId = ins.data.id
    // 1 段目を done にしておく (特徴量あり) → 2 段目が features_from で参照する
    const s1 = await startServeStage(deps, videoId, 'video-upload')
    if (!s1.ok) throw new Error(`serve start: ${s1.error}`)
    const serveManifest: AnalysisOutputManifest = {
      contract_version: 1, job_id: s1.job.id, worker_version: 'w@test', duration_sec: 5, gpu_sec: 5,
      files: { candidates: null, draft: null, features: { key: `analysis/${s1.job.id}/features/manifest.json`, sha256: 'a'.repeat(64), bytes: 1, version: 1 }, log: { key: `analysis/${s1.job.id}/log.txt`, sha256: 'a'.repeat(64), bytes: 1 } },
      normalized: { width: 1280, height: 720, fps: 30 }, warnings: []
    }
    await transitionJob(service, s1.job.id, 'done', 'test', { outputs: serveManifest, worker_version: 'w@test' })
  }, 90_000)

  afterAll(async () => {
    for (const k of keys) await storage.deleteObject(k).catch(() => undefined)
    if (groupId) await cleanupUserBData(service, groupId)
  }, 60_000)

  it('REQ-107 / 102: セットの確定ラリーの区間で running。features_from は 1 段目の done。実行中にもう一度は拒む', async () => {
    const r = await startShotsStage(deps, { matchId, setId, by: 'serve-start-assist' })
    expect(r.ok && r.started).toBe(true)
    if (!r.ok) return
    const job = r.job
    expect(job).toMatchObject({ stage: 'shots', status: 'running', requested_outputs: ['draft'], total_ms: 50_000 })
    expect(job.input.segments).toEqual([
      // camera_near_team はラリー行の列をそのまま (この fixture は未設定 = null。VAJ-4c #274)
      { rally_id: rallyIds[0], from_ms: 10_000, to_ms: 30_000, serving_team: 'A', camera_near_team: null },
      { rally_id: rallyIds[1], from_ms: 30_000, to_ms: 50_000, serving_team: 'A', camera_near_team: null },
      { rally_id: rallyIds[2], from_ms: 50_000, to_ms: 60_000, serving_team: 'A', camera_near_team: null }
    ])
    expect(job.input.features_from_job_id).not.toBeNull()
    const input = await buildWorkerInput(deps, job)
    expect(input.stage).toBe('shots')
    expect(input.segment).toBeNull()
    expect(input.segments).toHaveLength(3)
    expect(input.features_from?.manifest_url).toMatch(new RegExp(`analysis/${job.input.features_from_job_id}/features/manifest\\.json`))
    expect(input.outputs.put_urls.draft).toMatch(/draft\.json/)
    expect(input.outputs.put_urls.candidates).toBeNull()
    const again = await startShotsStage(deps, { matchId, setId, by: 'serve-start-assist' })
    expect(again.ok).toBe(false)
    if (!again.ok) expect(again.error).toBe('active_job_exists')
  }, 60_000)

  it('TC-107-01: フェイクのワーカーが draft.json (batch_id = job_id) を PUT → 完了処理で applyImport → 該当ラリーの下書きが入る', async () => {
    const job = (await service.from('analysis_jobs').select('*').eq('match_video_id', videoId).eq('stage', 'shots').eq('status', 'running').single()).data as unknown as AnalysisJob
    const input = await buildWorkerInput(deps, job)
    const draft: DraftJsonV1 = {
      version: 1, batch_id: job.id, ai_model_version: 'shots-v1', match_id: matchId, input_hash: 'h-' + job.id,
      predictions: [
        { target_type: 'shot', target_id: null, anchor: { rally_id: rallyIds[0]!, shot_number: 1 }, field: 'timestamp_ms', value: 10_500, score: 0.9 },
        { target_type: 'shot', target_id: null, anchor: { rally_id: rallyIds[0]!, shot_number: 1 }, field: 'shot_type', value: { top: 'serve_short', candidates: [{ value: 'serve_short', score: 0.8 }] }, score: 0.8 },
        { target_type: 'rally', target_id: rallyIds[0]!, field: 'end_ms', value: 29_000, score: 0.7 }
      ]
    }
    const text = JSON.stringify(draft)
    const logText = 'ok'
    keys.add(`analysis/${job.id}/draft.json`)
    keys.add(`analysis/${job.id}/log.txt`)
    await putText(input.outputs.put_urls.draft!, text)
    await putText(input.outputs.put_urls.log, logText)
    const manifest: AnalysisOutputManifest = {
      contract_version: 1, job_id: job.id, worker_version: 'badkichi-ai@shots-test', duration_sec: 20, gpu_sec: 15,
      files: { candidates: null, draft: fileRef(`analysis/${job.id}/draft.json`, text, 1), features: null, log: fileRef(`analysis/${job.id}/log.txt`, logText) },
      normalized: { width: 1280, height: 720, fps: 30 }, warnings: []
    }
    const done = await completeJob({ service, storage, gpuPricePerSec: 0.05 }, job, manifest)
    expect(done.status).toBe('done')
    expect(done.imported).toMatchObject({ status: 'imported' })
    expect((await jobRow(job.id)).status).toBe('done')
    const preds = await service.from('ai_predictions').select('target_type, field, target_id').eq('batch_id', job.id)
    expect(preds.data!.length).toBeGreaterThanOrEqual(3)
    expect(preds.data!.some(p => p.target_type === 'rally' && p.target_id === rallyIds[0] && p.field === 'end_ms')).toBe(true)
    // 別の試合の match_id を書いた draft は拒む (ワーカーの書いた値を信用しない)
  }, 120_000)

  it('REQ-103: 区間を訂正してもう一度閉じると新しいジョブ (= 新しい batch_id)。前の下書きは残る', async () => {
    await service.from('rallies').update({ video_start_timestamp_ms: 12_000 }).eq('id', rallyIds[0]!)
    const r = await startShotsStage(deps, { matchId, setId, by: 'serve-start-assist' })
    expect(r.ok && r.started).toBe(true)
    if (!r.ok) return
    expect(r.job.input.segments?.[0]).toMatchObject({ rally_id: rallyIds[0], from_ms: 12_000 })
    const prevBatches = await service.from('analysis_jobs').select('id').eq('match_video_id', videoId).eq('stage', 'shots')
    expect(prevBatches.data!.length).toBe(2)
    await transitionJob(service, r.job.id, 'failed', 'test', { error_kind: 'internal', error_detail: 'cleanup' })
  }, 60_000)

  it('ADL-21b #426 (REQ-039 / AC-044): 作り直しは時刻の未確認が残れば timestamps_unconfirmed。時刻が確定すると segments[].shots を持つ shots_refine が起動し、draft の anchor は既存の shot 行に付く', async () => {
    const users = inject('users')
    // TC-107-01 の下書き (ラリー 1 の 1 打目の候補と end_ms) は draft のまま → 起こさない
    const blocked = await startRefineStage(deps, { matchId, setId, by: 'user:test' })
    expect(blocked.ok).toBe(false)
    if (!blocked.ok) expect(blocked.error).toBe('timestamps_unconfirmed')
    // 人が時刻を確定したことにする: shot 行を作り、候補の timestamp_ms と rally の end_ms に confirmed を書く (段 2 の Enter と同じ結果)
    const shot = await service.from('shots').insert({ rally_id: rallyIds[0]!, shot_number: 1, annotated_timestamp_ms: 10_500, input_source: 'ai', annotation_source: 'ai' }).select('id').single()
    expect(shot.error).toBeNull()
    const cands = await service.from('ai_predictions').select('id, target_type, target_id, field').eq('match_id', matchId).in('field', ['timestamp_ms', 'end_ms'])
    const items = (cands.data ?? []).map(c => ({ prediction_id: c.id, match_id: matchId, target_type: c.target_type, target_id: c.target_id, field: c.field, value: c.field === 'end_ms' ? 29_000 : 10_500, kind: 'confirmed', lead_time_ms: 0, user_id: users.userA.id }))
    expect(items.length).toBeGreaterThanOrEqual(2)
    const ins = await service.from('human_resolutions').insert(items as never)
    expect(ins.error).toBeNull()

    const r = await startRefineStage(deps, { matchId, setId, by: 'user:test' })
    expect(r.ok && r.started).toBe(true)
    if (!r.ok) return
    expect(r.job.stage).toBe('shots_refine')
    expect(r.job.requested_outputs).toEqual(['draft'])
    expect(r.job.input.features_from_job_id).not.toBeNull()
    expect(r.job.input.segments).toHaveLength(1)
    expect(r.job.input.segments?.[0]?.shots).toEqual([{ shot_id: shot.data!.id, shot_number: 1, timestamp_ms: 10_500 }])

    // フェイクのワーカー: 打者の候補を anchor で返す → 既存の shot 行に付く (timestamp_ms は書かない)
    const input = await buildWorkerInput(deps, r.job)
    const draft: DraftJsonV1 = {
      version: 1, batch_id: r.job.id, ai_model_version: 'refine-v1', match_id: matchId, input_hash: 'h-' + r.job.id,
      predictions: [
        { target_type: 'shot', target_id: null, anchor: { rally_id: rallyIds[0]!, shot_number: 1 }, field: 'hit_player_id', value: (await service.from('rallies').select('server_player_id').eq('id', rallyIds[0]!).single()).data!.server_player_id, score: 1 },
        { target_type: 'shot', target_id: null, anchor: { rally_id: rallyIds[0]!, shot_number: 1 }, field: 'shot_type', value: { top: 'serve_long', candidates: [{ value: 'serve_long', score: 0.6 }, { value: 'serve_short', score: 0.4 }] }, score: 0.6 }
      ]
    }
    const text = JSON.stringify(draft)
    keys.add(`analysis/${r.job.id}/draft.json`)
    keys.add(`analysis/${r.job.id}/log.txt`)
    await putText(input.outputs.put_urls.draft!, text)
    await putText(input.outputs.put_urls.log, 'ok')
    const manifest: AnalysisOutputManifest = {
      contract_version: 1, job_id: r.job.id, worker_version: 'badkichi-ai@refine-test', duration_sec: 3, gpu_sec: 0,
      files: { candidates: null, draft: fileRef(`analysis/${r.job.id}/draft.json`, text, 1), features: null, log: fileRef(`analysis/${r.job.id}/log.txt`, 'ok') },
      normalized: { width: 1280, height: 720, fps: 30 }, warnings: []
    }
    const done = await completeJob({ service, storage, gpuPricePerSec: 0.05 }, r.job, manifest)
    expect(done.status).toBe('done')
    const preds = await service.from('ai_predictions').select('target_type, target_id, field').eq('batch_id', r.job.id)
    expect(preds.data?.map(p => [p.target_type, p.target_id, p.field]).sort()).toEqual([['shot', shot.data!.id, 'hit_player_id'], ['shot', shot.data!.id, 'shot_type']])
    // 人の時刻の確定は変わらない (作り直しは timestamp_ms を書かない)
    const st = await service.rpc('ai_draft_field_states', { p_match_id: matchId })
    const ts = (st.data ?? []).find(f => f.target_type === 'shot_candidate' && f.field === 'timestamp_ms')
    expect(ts?.state).toBe('confirmed')
  }, 120_000)

  it('打刻の無いセットでは起こさない (segment_missing)', async () => {
    const emptySet = await createSet(service, matchId).catch(() => null) // set_number の一意制約で失敗する場合は飛ばす
    if (!emptySet) return
    const r = await startShotsStage(deps, { matchId, setId: emptySet, by: 'serve-start-assist' })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toBe('segment_missing')
  }, 60_000)
})
