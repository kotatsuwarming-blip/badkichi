/**
 * VAJ-3 (#138): 1 段目のジョブの起動 → フェイクのワーカーが成果物を PUT → 完了 → 候補の取り込み、の統合テスト — dev DB + dev バケット
 *
 * 実行コマンド: NUXT_VIDEO_S3_* を env に渡して pnpm test:integration (鍵が無ければ skip)。基盤は provider = 'fake' (設計 ADR-010 追補の条件 5)
 * 【テスト方針】
 * - REQ-003 (入力: 署名 URL・4 隅・区間・fps/向き・要求する出力)、REQ-104 (区間 = first_serve − 5 秒 〜 終了)、REQ-106 (上限)
 * - REQ-004 / 005 (成果物の受け取りと serve-start-assist への取り込み、batch_id = job_id)、REQ-105 (候補 0 件は done)
 * - NFR-301 / EDGE-204 (版違いは failed (contract_mismatch))、REQ-101 (失敗後に再実行できる)、REQ-102 (二重は拒む)
 */
import { describe, it, expect, beforeAll, afterAll, inject } from 'vitest'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { createGroupForUserB, createPlayer, createMatch, cleanupUserBData } from '../helpers/rls-fixtures'
import { createVideoStorage, type VideoStorage } from '../../../server/utils/video-storage'
import { startServeStage, buildWorkerInput, type StartDeps } from '../../../server/utils/analysis/start'
import { completeJob, sha256Hex, WORKER_ACTOR } from '../../../server/utils/analysis/complete'
import { fakeProvider } from '../../../server/utils/analysis/provider'
import { verifyJobToken } from '../../../server/utils/analysis/token'
import { transitionJob } from '../../../app/utils/video-analysis-job/jobs'
import type { Database } from '../../../app/types/supabase'
import type { AnalysisJob, AnalysisOutputManifest } from '../../../app/types/video-analysis-job'

const url = process.env.NUXT_PUBLIC_SUPABASE_URL
const serviceRoleKey = process.env.NUXT_SUPABASE_SECRET_KEY
const s3 = { endpoint: process.env.NUXT_VIDEO_S3_ENDPOINT ?? '', bucket: process.env.NUXT_VIDEO_S3_BUCKET ?? '', accessKeyId: process.env.NUXT_VIDEO_S3_ACCESS_KEY_ID ?? '', secretAccessKey: process.env.NUXT_VIDEO_S3_SECRET_ACCESS_KEY ?? '' }
const skip = !url || !serviceRoleKey || !s3.endpoint || !s3.bucket || !s3.accessKeyId || !s3.secretAccessKey

const corners = { frame_ms: 5_000, points: [{ x: 100, y: 700 }, { x: 1180, y: 700 }, { x: 900, y: 200 }, { x: 380, y: 200 }], out_of_frame: [false, false, false, false] }
const candidatesV1 = {
  version: 1,
  source: { video_sha256: 'abc', fps: 30, duration_ms: 60_000, model_version: 'serve-v3' },
  camera_near_team: 'A',
  candidates: [
    { t_ms: 6_000, tier: 'normal', score: 0.93, src: 'hit+clf', server_slot: 'nearR', slot_probs: { nearL: 0.02, nearR: 0.95, farL: 0.01, farR: 0.02 }, rally_end_hint_ms: 14_250 },
    { t_ms: 20_100, tier: 'low', score: 0.41, src: 'clf', server_slot: 'farL' }
  ]
}

describe.skipIf(skip)('1 段目のジョブ: 起動 → フェイクのワーカー → 完了 → 取り込み (VAJ-3)', () => {
  let service: SupabaseClient<Database>
  let storage: VideoStorage
  let deps: StartDeps
  let groupId: string
  let matchId: string
  let videoId: string
  const keys = new Set<string>()
  const SECRET = 'test-callback-secret'

  beforeAll(async () => {
    const users = inject('users')
    service = createClient<Database>(url!, serviceRoleKey!, { auth: { autoRefreshToken: false, persistSession: false } })
    storage = createVideoStorage(s3)
    deps = { service, storage, provider: fakeProvider(), cfg: { provider: 'fake', providerEndpoint: '', providerApiKey: '', callbackSecret: SECRET, callbackBaseUrl: 'https://example.test', signedUrlTtlSec: 600, progressIntervalSec: 30 } }
    groupId = await createGroupForUserB(service, users.userA.id)
    const ps = await Promise.all([1, 2, 3, 4].map(() => createPlayer(service, groupId)))
    matchId = await createMatch(service, groupId, [ps[0]!, ps[1]!, ps[2]!, ps[3]!])
    const ins = await service.from('match_videos').insert({
      match_id: matchId, storage_key: 'files/md5/ff/' + 'a'.repeat(30), content_md5: 'ff' + 'a'.repeat(30), size_bytes: 1000,
      duration_ms: 60_000, fps: 30, width: 1280, height: 720, format: 'mp4',
      consent_at: new Date().toISOString(), consent_terms: { version: '2026-12', upload: true, analyze: true, delete_after_input: true, learning_opt_in: false },
      status: 'ready', first_serve_ms: 7_000, match_end_ms: 50_000, court_corners: corners as never
    }).select('id').single()
    if (ins.error || !ins.data) throw new Error(`insert video: ${ins.error?.message}`)
    videoId = ins.data.id
  }, 60_000)

  afterAll(async () => {
    for (const k of keys) await storage.deleteObject(k).catch(() => undefined)
    if (groupId) await cleanupUserBData(service, groupId)
  }, 60_000)

  async function putText(putUrl: string, text: string) {
    const res = await fetch(putUrl, { method: 'PUT', body: text, headers: { 'content-type': 'application/json' } })
    expect(res.ok).toBe(true)
  }
  const jobRow = async (id: string): Promise<AnalysisJob> => (await service.from('analysis_jobs').select('*').eq('id', id).single()).data as unknown as AnalysisJob

  it('REQ-003 / 104 / 106 / 102: 起動で running、入力は署名 URL・4 隅・区間 (first_serve − 5 秒 〜 終了)・トークン。二重は拒む', async () => {
    const r = await startServeStage(deps, videoId, 'video-upload')
    expect(r.ok && r.started).toBe(true)
    if (!r.ok) return
    const job = r.job
    expect(job).toMatchObject({ status: 'running', stage: 'serve', provider: 'fake', provider_call_id: `fake:${job.id}`, total_ms: 48_000 })
    expect(job.deadline_at).not.toBeNull()
    const input = await buildWorkerInput(deps, job)
    expect(input.contract_version).toBe(1)
    expect(input.segment).toEqual({ from_ms: 2_000, to_ms: 50_000 })
    expect(input.video.url).toMatch(/^https:\/\/.+X-Amz-Signature=/)
    expect(input.video.width).toBe(1280)
    expect(input.court_corners).toEqual(corners)
    expect(input.requested_outputs).toEqual(['candidates', 'features'])
    expect(input.outputs.prefix).toBe(`analysis/${job.id}/`)
    expect(input.outputs.put_urls.candidates).toMatch(/candidates\.json/)
    expect(input.outputs.put_urls.features?.['pose.parquet']).toMatch(/features\/pose\.parquet/)
    expect(input.outputs.put_urls.draft).toBeNull()
    expect(input.callback.base_url).toBe(`https://example.test/api/internal/analysis/jobs/${job.id}`)
    expect(verifyJobToken(SECRET, job.id, input.callback.token)).toBe(true)
    expect(JSON.stringify(input)).not.toContain(s3.secretAccessKey)
    const ev = await service.from('analysis_job_events').select('kind').eq('job_id', job.id).order('seq')
    expect(ev.data!.map(e => e.kind)).toEqual(['queued', 'started'])

    const again = await startServeStage(deps, videoId, 'video-upload')
    expect(again.ok).toBe(false)
    if (!again.ok) expect(again.error).toBe('active_job_exists')
  }, 60_000)

  it('REQ-004 / 005 / 303: フェイクのワーカーが candidates.json を PUT し、完了処理が sha256 を照合して取り込み、done (batch_id = job_id、費用の見積り)', async () => {
    const job = (await service.from('analysis_jobs').select('*').eq('match_video_id', videoId).eq('status', 'running').single()).data as unknown as AnalysisJob
    const input = await buildWorkerInput(deps, job)
    const text = JSON.stringify(candidatesV1)
    const logText = 'ok'
    keys.add(`analysis/${job.id}/candidates.json`)
    keys.add(`analysis/${job.id}/log.txt`)
    await putText(input.outputs.put_urls.candidates!, text)
    await putText(input.outputs.put_urls.log, logText)
    const manifest: AnalysisOutputManifest = {
      contract_version: 1, job_id: job.id, worker_version: 'badkichi-ai@test', duration_sec: 12, gpu_sec: 10,
      files: {
        candidates: { key: `analysis/${job.id}/candidates.json`, sha256: sha256Hex(text), bytes: text.length, version: 1, counts: { normal: 1, low: 1 } },
        draft: null,
        features: null,
        log: { key: `analysis/${job.id}/log.txt`, sha256: sha256Hex(logText), bytes: 2 }
      },
      normalized: { width: 1280, height: 720, fps: 30 }, warnings: []
    }
    // features を要求しているのに無い → internal で失敗する前に、要求を candidates だけに絞った別の見方はしない。本テストでは features も PUT する
    const fm = JSON.stringify({ version: 1, job_id: job.id, tables: [] })
    keys.add(`analysis/${job.id}/features/manifest.json`)
    await putText(input.outputs.put_urls.features_manifest!, fm)
    manifest.files.features = { key: `analysis/${job.id}/features/manifest.json`, sha256: sha256Hex(fm), bytes: fm.length, version: 1 }

    const done = await completeJob({ service, storage, gpuPricePerSec: 0.05 }, job, manifest) // 円/秒
    expect(done.status).toBe('done')
    expect(done.imported).toMatchObject({ status: 'imported' })
    const after = await jobRow(job.id)
    expect(after).toMatchObject({ status: 'done', worker_version: 'badkichi-ai@test', duration_sec: 12, gpu_sec: 10, progress_ms: 48_000 })
    expect(Number(after.cost_estimate)).toBeCloseTo(0.5, 2) // 10 秒 × 0.05 円
    expect((after.outputs as AnalysisOutputManifest).files.candidates?.key).toBe(manifest.files.candidates!.key)
    const imp = await service.from('rally_candidate_imports').select('batch_id, ai_model_version').eq('match_id', matchId)
    expect(imp.data).toEqual([{ batch_id: job.id, ai_model_version: 'serve-v3' }])
    const ev = await service.from('analysis_job_events').select('kind').eq('job_id', job.id).order('seq')
    expect(ev.data!.map(e => e.kind)).toEqual(['queued', 'started', 'output_received', 'imported', 'done'])
  }, 120_000)

  it('NFR-301 / EDGE-204 / REQ-101: 版違いのマニフェストは failed (contract_mismatch)。失敗後は再実行できる', async () => {
    const r = await startServeStage(deps, videoId, 'user:test') // 前のジョブは done なので新しいジョブ (REQ-101)
    expect(r.ok && r.started).toBe(true)
    if (!r.ok) return
    const bad = { contract_version: 2, job_id: r.job.id, worker_version: 'w', duration_sec: 1, gpu_sec: null, files: { candidates: null, draft: null, features: null, log: { key: `analysis/${r.job.id}/log.txt`, sha256: 'a'.repeat(64), bytes: 1 } }, normalized: { width: 1, height: 1, fps: 1 }, warnings: [] } as unknown as AnalysisOutputManifest
    await expect(completeJob({ service, storage, gpuPricePerSec: 0 }, r.job, bad)).rejects.toMatchObject({ statusCode: 422, data: { code: 'analysis.contract_mismatch' } })
    const after = await jobRow(r.job.id)
    expect(after).toMatchObject({ status: 'failed', error_kind: 'contract_mismatch' })
    // ワーカーの fail (契約 §4) も同じ遷移。done / failed からは進めない
    const t = await transitionJob(service, r.job.id, 'failed', WORKER_ACTOR, { error_kind: 'internal' })
    expect(t.ok).toBe(false)
    const r2 = await startServeStage(deps, videoId, 'user:test')
    expect(r2.ok && r2.started).toBe(true)
    if (r2.ok) await transitionJob(service, r2.job.id, 'failed', 'test', { error_kind: 'internal', error_detail: 'cleanup' })
  }, 60_000)

  it('基盤の設定が無ければ queued のまま (本番に鍵が入る前、#202)', async () => {
    const quiet: StartDeps = { ...deps, cfg: { ...deps.cfg, callbackSecret: '' } }
    const r = await startServeStage(quiet, videoId, 'video-upload')
    expect(r.ok && !r.started).toBe(true)
    if (r.ok) {
      expect(r.job.status).toBe('queued')
      await transitionJob(service, r.job.id, 'failed', 'test', { error_kind: 'internal', error_detail: 'cleanup' })
    }
  }, 60_000)
})
