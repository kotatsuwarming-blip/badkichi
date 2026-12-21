/**
 * VAJ-2 (#137): 解析ジョブの台帳 (analysis_jobs / analysis_job_events / analysis_usage と SQL 関数) の統合テスト — dev DB
 *
 * 実行コマンド: pnpm test:integration
 * 【テスト方針】
 * - service_role で Group / 試合 / 原本 (ready) を用意し、service role の包み (jobs.ts) でジョブを作る・進める
 * - TC-001-01 (ready で queued のジョブ 1 件: 動画・要求した出力・契約の版・入力の写し)、TC-102-01 (実行中は受け付けない)、
 *   TC-006-01 / 02 (done は分析数に 1 本、failed は数えない)、REQ-106 (時間切れの掃除)、NFR-101 / 102 (RLS: 他 Group は見えない、利用者は関数を呼べない)。
 *   境界値と分岐だけ
 */
import { describe, it, expect, beforeAll, afterAll, inject } from 'vitest'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { createGroupForUserB, createPlayer, createMatch, cleanupUserBData } from '../helpers/rls-fixtures'
import { createServeJob, transitionJob, progressJob, sweepTimeouts, analysisUsage, SERVE_OUTPUTS, CONTRACT_VERSION } from '../../../app/utils/video-analysis-job/jobs.ts'

const url = process.env.NUXT_PUBLIC_SUPABASE_URL
const anonKey = process.env.NUXT_PUBLIC_SUPABASE_KEY
const serviceRoleKey = process.env.NUXT_SUPABASE_SECRET_KEY
const skip = !url || !anonKey || !serviceRoleKey

describe.skipIf(skip)('解析ジョブの台帳 (analysis_jobs): VAJ-2', () => {
  let service: SupabaseClient
  let userA: SupabaseClient
  let userB: SupabaseClient
  let groupId: string
  let matchId: string
  /** ready でない原本の試合 (原本は試合ごとに 1 本だけ = match_videos_match_live_key) */
  let matchId2: string
  let videoId: string
  let notReadyId: string
  const corners = { frame_ms: 10_000, points: [{ x: 100, y: 100 }, { x: 1180, y: 100 }, { x: 1280, y: 700 }, { x: 0, y: 700 }], out_of_frame: [false, false, false, false] }

  async function insertVideo(status: string, md5Prefix: string, forMatchId?: string): Promise<string> {
    const { data, error } = await service.from('match_videos').insert({
      match_id: forMatchId ?? matchId, storage_key: `files/md5/${md5Prefix}/` + '0'.repeat(30), content_md5: md5Prefix + '0'.repeat(30), size_bytes: 1000,
      duration_ms: 600_000, fps: 30, width: 1280, height: 720, format: 'mp4',
      consent_at: new Date().toISOString(), consent_terms: { version: '2026-12', upload: true, analyze: true, delete_after_input: true, learning_opt_in: false },
      first_serve_ms: 10_000, match_end_ms: 400_000, court_corners: corners, status
    }).select('id').single()
    if (error || !data) throw new Error(`insertVideo failed: ${error?.message}`)
    return data.id
  }

  beforeAll(async () => {
    const users = inject('users')
    service = createClient(url!, serviceRoleKey!, { auth: { autoRefreshToken: false, persistSession: false } })
    groupId = await createGroupForUserB(service, users.userA.id)
    const ps = await Promise.all([1, 2, 3, 4].map(() => createPlayer(service, groupId)))
    matchId = await createMatch(service, groupId, [ps[0]!, ps[1]!, ps[2]!, ps[3]!])
    matchId2 = await createMatch(service, groupId, [ps[0]!, ps[1]!, ps[2]!, ps[3]!])
    videoId = await insertVideo('ready', 'aa')
    userA = createClient(url!, anonKey!, { auth: { autoRefreshToken: false, persistSession: false } })
    await userA.auth.signInWithPassword({ email: users.userA.email, password: users.userA.password })
    userB = createClient(url!, anonKey!, { auth: { autoRefreshToken: false, persistSession: false } })
    await userB.auth.signInWithPassword({ email: users.userB.email, password: users.userB.password })
  }, 60_000)

  afterAll(async () => {
    await userA?.auth.signOut()
    await userB?.auth.signOut()
    // analysis_jobs → match_videos は RESTRICT。先にジョブを消す (試合の削除で CASCADE)
    if (matchId) await service.from('analysis_jobs').delete().eq('match_id', matchId)
    if (matchId2) await service.from('analysis_jobs').delete().eq('match_id', matchId2)
    if (groupId) await cleanupUserBData(service, groupId)
  }, 60_000)

  let jobId: string

  it('TC-001-01: ready の原本に 1 段目のジョブが queued で 1 件できる (入力の写し・要求した出力・契約の版・イベント queued)', async () => {
    const r = await createServeJob(service, { matchVideoId: videoId, by: 'video-upload' })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    jobId = r.data.id
    expect(r.data).toMatchObject({ match_id: matchId, match_video_id: videoId, stage: 'serve', status: 'queued', provider: 'modal', created_by: 'video-upload', contract_version: CONTRACT_VERSION, progress_ms: 0, total_ms: 395_000 })
    expect(r.data.requested_outputs).toEqual(SERVE_OUTPUTS)
    expect(r.data.input.segment).toEqual({ from_ms: 5_000, to_ms: 400_000 })
    expect(r.data.input.court_corners).toEqual(corners)
    const ev = await service.from('analysis_job_events').select('kind, actor').eq('job_id', jobId)
    expect(ev.data).toEqual([{ kind: 'queued', actor: 'video-upload' }])
  })

  it('TC-102-01 / REQ-001: 同じ動画に待機中があれば受け付けない。ready でない原本も受け付けない。別の段 (shots) は作れる', async () => {
    const dup = await createServeJob(service, { matchVideoId: videoId, by: 'user:x' })
    expect(dup).toMatchObject({ ok: false, error: 'active_job_exists' })
    notReadyId = await insertVideo('uploaded', 'bb', matchId2) // 同じ試合には生きている原本を 2 本置けない
    const notReady = await createServeJob(service, { matchVideoId: notReadyId, by: 'video-upload' })
    expect(notReady).toMatchObject({ ok: false, error: 'video_not_ready' })
    const missing = await createServeJob(service, { matchVideoId: '00000000-0000-0000-0000-000000000000', by: 'video-upload' })
    expect(missing).toMatchObject({ ok: false, error: 'video_missing' })
    // 2 段目は部分一意索引の対象が別 (stage) なので作れる (起動の経路は VAJ-4)
    const shots = await service.rpc('analysis_job_create', { p_match_video_id: videoId, p_stage: 'shots', p_requested_outputs: ['draft'], p_input: {}, p_total_ms: 1000, p_provider: 'fake', p_created_by: 'serve-start-assist' })
    expect(shots.error).toBeNull()
    await service.from('analysis_jobs').delete().eq('id', shots.data.id)
  })

  it('状態遷移は 1 か所: queued → running (deadline = min(5 × 区間, 24 h))、進捗は running だけ単調増加、running → done、done からは進めない。failed に error_kind は必須', async () => {
    const bad = await transitionJob(service, jobId, 'done', 'worker')
    expect(bad).toMatchObject({ ok: false, error: 'invalid_transition' })
    const before = await progressJob(service, jobId, 1000)
    expect(before.ok).toBe(true)
    expect((await service.from('analysis_jobs').select('progress_ms').eq('id', jobId).single()).data!.progress_ms).toBe(0) // queued では動かない

    const run = await transitionJob(service, jobId, 'running', 'server', { provider_call_id: 'call-1' })
    expect(run.ok).toBe(true)
    if (!run.ok) return
    expect(run.data.provider_call_id).toBe('call-1')
    const deadlineMs = new Date(run.data.deadline_at!).getTime() - new Date(run.data.started_at!).getTime()
    expect(deadlineMs).toBeGreaterThan(395_000 * 5 - 5_000)
    expect(deadlineMs).toBeLessThan(395_000 * 5 + 5_000)

    await progressJob(service, jobId, 100_000)
    await progressJob(service, jobId, 50_000) // 戻らない
    await progressJob(service, jobId, 999_999_999) // total_ms で止まる
    expect((await service.from('analysis_jobs').select('progress_ms').eq('id', jobId).single()).data!.progress_ms).toBe(395_000)

    const noKind = await transitionJob(service, jobId, 'failed', 'worker', {})
    expect(noKind).toMatchObject({ ok: false, error: 'invalid_transition' })

    const done = await transitionJob(service, jobId, 'done', 'worker', { outputs: { files: {} }, worker_version: 'badkichi-ai@test', duration_sec: 120, gpu_sec: 100, cost_estimate: 12.5 })
    expect(done.ok).toBe(true)
    if (!done.ok) return
    expect(done.data).toMatchObject({ status: 'done', worker_version: 'badkichi-ai@test', gpu_sec: 100, progress_ms: 395_000 })
    expect(done.data.finished_at).not.toBeNull()
    const again = await transitionJob(service, jobId, 'running', 'server')
    expect(again).toMatchObject({ ok: false, error: 'invalid_transition' })
    const kinds = (await service.from('analysis_job_events').select('kind').eq('job_id', jobId).order('seq')).data!.map(e => e.kind)
    expect(kinds).toEqual(['queued', 'started', 'done'])
  })

  it('TC-006-01 / 02 / REQ-106: done は分析数に 1 本。failed と時間切れは数えない。掃除は deadline 超過の running だけ failed(timeout) に', async () => {
    // 2 本目: 完了済みなので作れる → running → deadline を過去に → 掃除で timeout
    const j2 = await createServeJob(service, { matchVideoId: videoId, by: 'user:retry' })
    expect(j2.ok).toBe(true)
    if (!j2.ok) return
    await transitionJob(service, j2.data.id, 'running', 'server')
    const none = await sweepTimeouts(service)
    expect(none.ok && none.data.map(j => j.id)).toEqual([])
    await service.from('analysis_jobs').update({ deadline_at: new Date(Date.now() - 1000).toISOString() }).eq('id', j2.data.id)
    const swept = await sweepTimeouts(service)
    expect(swept.ok && swept.data.map(j => [j.id, j.status, j.error_kind])).toEqual([[j2.data.id, 'failed', 'timeout']])
    const ev = (await service.from('analysis_job_events').select('kind, actor').eq('job_id', j2.data.id).order('seq')).data
    expect(ev!.at(-1)).toEqual({ kind: 'timeout', actor: 'sweep' })

    const usage = await analysisUsage(service, groupId)
    expect(usage.ok && usage.data.map(u => [u.stage, u.done_count, u.gpu_sec])).toEqual([['serve', 1, 100]])
  })

  it('NFR-101 / 102: メンバー A は台帳と分析数を読めるが関数は呼べない。他 Group の B には見えない', async () => {
    const a = await userA.from('analysis_jobs').select('id, status').eq('match_id', matchId)
    expect(a.data!.map(j => j.status).sort()).toEqual(['done', 'failed'])
    const aUsage = await analysisUsage(userA)
    expect(aUsage.ok && aUsage.data.map(u => u.done_count)).toEqual([1])
    const denied = await userA.rpc('analysis_job_transition', { p_job_id: jobId, p_to: 'failed', p_actor: 'user', p_payload: { error_kind: 'internal' } })
    expect(denied.error?.code).toBe('42501')
    const deniedCreate = await userA.rpc('analysis_job_create', { p_match_video_id: videoId, p_stage: 'serve', p_requested_outputs: ['candidates'], p_input: {}, p_total_ms: 1, p_provider: 'fake', p_created_by: 'user' })
    expect(deniedCreate.error?.code).toBe('42501')
    const insert = await userA.from('analysis_jobs').insert({ match_id: matchId, match_video_id: videoId, stage: 'serve', requested_outputs: ['candidates'], input: {}, total_ms: 1, provider: 'fake', created_by: 'user' })
    expect(insert.error).not.toBeNull()
    const b = await userB.from('analysis_jobs').select('id').eq('match_id', matchId)
    expect(b.data).toEqual([])
    const bEvents = await userB.from('analysis_job_events').select('id').eq('match_id', matchId)
    expect(bEvents.data).toEqual([])
  })
})
