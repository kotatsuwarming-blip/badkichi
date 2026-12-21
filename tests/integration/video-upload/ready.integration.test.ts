/**
 * VU-4 (#135): ready の判定・hold・1 段目のジョブ作成・署名 URL の統合テスト — dev DB (署名 URL だけ dev バケットの鍵が要る)
 *
 * 実行コマンド: pnpm test:integration
 * 【テスト方針】
 * - TC-005-02 / 201: 校正が無い間は ready にならない。TC-006-02 の区間の必須は upload 側
 * - TC-005-03 / 007: 校正と最初のサーブが揃うと ready、イベント ready、hold correction (+ learning)、analysis_jobs に queued の 1 段目
 * - TC-005-01: 同じ試合の前の原本の校正が再利用の候補に出る
 * - TC-202-01 / 007-01: 署名 URL は ready だけ。TC-005-E01: 手前 2 隅が画面外でも校正は成立、奥 2 隅が画面外なら拒否
 */
import { describe, it, expect, beforeAll, afterAll, inject } from 'vitest'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { createGroupForUserB, createPlayer, createMatch, cleanupUserBData } from '../helpers/rls-fixtures'
import { patchVideo, viewByMatch } from '../../../server/utils/video-upload'
import { evaluateReady, issueVideoReadUrl } from '../../../server/utils/video-ready'
import { createVideoStorage } from '../../../server/utils/video-storage'
import type { Database } from '../../../app/types/supabase'
import type { CourtCorners } from '../../../app/types/video-upload'

const url = process.env.NUXT_PUBLIC_SUPABASE_URL
const serviceRoleKey = process.env.NUXT_SUPABASE_SECRET_KEY
const skip = !url || !serviceRoleKey
const s3 = { endpoint: process.env.NUXT_VIDEO_S3_ENDPOINT ?? '', bucket: process.env.NUXT_VIDEO_S3_BUCKET ?? '', accessKeyId: process.env.NUXT_VIDEO_S3_ACCESS_KEY_ID ?? '', secretAccessKey: process.env.NUXT_VIDEO_S3_SECRET_ACCESS_KEY ?? '' }
const hasS3 = !!(s3.endpoint && s3.bucket && s3.accessKeyId && s3.secretAccessKey)

const corners: CourtCorners = { frame_ms: 5_000, points: [{ x: 100, y: 700 }, { x: 1180, y: 700 }, { x: 900, y: 200 }, { x: 380, y: 200 }], out_of_frame: [false, false, false, false] }

describe.skipIf(skip)('ready の判定と署名 URL (match_videos): VU-4', () => {
  let service: SupabaseClient<Database>
  let groupId: string
  let matchId: string
  let videoId: string
  type Row = Database['public']['Tables']['match_videos']['Row']

  async function insertVideo(mid: string, md5Prefix: string, learning: boolean, over: Partial<Database['public']['Tables']['match_videos']['Insert']> = {}): Promise<string> {
    const { data, error } = await service.from('match_videos').insert({
      match_id: mid, storage_key: `files/md5/${md5Prefix}/` + 'd'.repeat(30), content_md5: md5Prefix + 'd'.repeat(30), size_bytes: 1000,
      duration_ms: 60_000, fps: 30, width: 1280, height: 720, format: 'mp4',
      consent_at: new Date().toISOString(), consent_terms: { version: '2026-12', upload: true, analyze: true, delete_after_input: true, learning_opt_in: learning },
      learning_consent_at: learning ? new Date().toISOString() : null, status: 'uploaded', ...over
    }).select('id').single()
    if (error || !data) throw new Error(`insertVideo failed: ${error?.message}`)
    return data.id
  }
  const rowOf = async (id: string): Promise<Row> => (await service.from('match_videos').select('*').eq('id', id).single()).data!

  beforeAll(async () => {
    const users = inject('users')
    service = createClient<Database>(url!, serviceRoleKey!, { auth: { autoRefreshToken: false, persistSession: false } })
    groupId = await createGroupForUserB(service, users.userA.id)
    const ps = await Promise.all([1, 2, 3, 4].map(() => createPlayer(service, groupId)))
    matchId = await createMatch(service, groupId, [ps[0]!, ps[1]!, ps[2]!, ps[3]!])
    videoId = await insertVideo(matchId, 'aa', true)
  }, 60_000)

  afterAll(async () => {
    if (groupId) await cleanupUserBData(service, groupId)
  }, 60_000)

  it('TC-005-02 / REQ-201: 区間だけでは ready にならない。校正が揃うと ready、イベント・hold (correction + learning)・1 段目のジョブ (queued)', async () => {
    const r1 = await patchVideo(service, await rowOf(videoId), { first_serve_ms: 5_000 }, evaluateReady)
    expect(r1).toMatchObject({ became_ready: false, job_id: null })
    expect(r1.video.status).toBe('uploaded')
    expect((await service.from('match_video_holds').select('kind').eq('match_video_id', videoId)).data).toEqual([])

    const r2 = await patchVideo(service, await rowOf(videoId), { court_corners: corners }, evaluateReady)
    expect(r2.became_ready).toBe(true)
    expect(r2.video.status).toBe('ready')
    expect(r2.video.court_corners).toEqual(corners)
    expect(r2.job_id).not.toBeNull()
    const holds = await service.from('match_video_holds').select('kind, set_by').eq('match_video_id', videoId).is('cleared_at', null).order('kind')
    expect(holds.data).toEqual([{ kind: 'correction', set_by: 'video-upload' }, { kind: 'learning', set_by: 'video-upload' }])
    const ev = await service.from('match_video_events').select('kind').eq('match_video_id', videoId).order('seq')
    expect(ev.data!.map(e => e.kind)).toEqual(['ready', 'hold_set', 'hold_set'])
    const job = await service.from('analysis_jobs').select('id, stage, status, created_by, match_video_id').eq('id', r2.job_id!).single()
    expect(job.data).toMatchObject({ stage: 'serve', status: 'queued', created_by: 'video-upload', match_video_id: videoId })

    // もう一度区間を直しても ready のまま、ジョブは増えない (二重実行の防止)
    const r3 = await patchVideo(service, await rowOf(videoId), { match_end_ms: 50_000 }, evaluateReady)
    expect(r3).toMatchObject({ became_ready: false, job_id: null })
    expect(r3.video.status).toBe('ready')
    const jobs = await service.from('analysis_jobs').select('id').eq('match_video_id', videoId)
    expect(jobs.data).toHaveLength(1)
  }, 60_000)

  it('TC-005-E01: 手前 2 隅が画面外でも校正は成立する。奥 2 隅が画面外・範囲外は拒否', async () => {
    const vid2 = await insertVideo(matchId, 'bb', false, { match_id: await createMatch(service, groupId, (await service.from('players').select('id').eq('group_id', groupId).limit(4)).data!.map(p => p.id) as [string, string, string, string]) })
    const nearOut: CourtCorners = { frame_ms: 1_000, points: [{ x: -200, y: 900 }, { x: 1500, y: 900 }, { x: 900, y: 200 }, { x: 380, y: 200 }], out_of_frame: [true, true, false, false] }
    const r = await patchVideo(service, await rowOf(vid2), { first_serve_ms: 1_000, court_corners: nearOut }, evaluateReady)
    expect(r.became_ready).toBe(true)
    expect((await service.from('match_video_holds').select('kind').eq('match_video_id', vid2).is('cleared_at', null)).data).toEqual([{ kind: 'correction' }]) // 学習同意なし → learning は付かない
    const farOut: CourtCorners = { ...corners, out_of_frame: [false, false, true, true] }
    await expect(patchVideo(service, await rowOf(vid2), { court_corners: farOut }, evaluateReady)).rejects.toMatchObject({ data: { code: 'video.bad_corners' } })
    const tooFar: CourtCorners = { ...corners, points: [{ x: 99_999, y: 0 }, corners.points[1], corners.points[2], corners.points[3]] }
    await expect(patchVideo(service, await rowOf(vid2), { court_corners: tooFar }, evaluateReady)).rejects.toMatchObject({ data: { code: 'video.bad_corners' } })
  }, 60_000)

  it('TC-005-01: 同じ試合の前の原本の校正が再利用の候補に出る (解像度と向きが同じとき)', async () => {
    // 前の原本 (校正済み) を replaced で閉じ、新しい原本 (校正なし) を同じ試合に
    await service.rpc('video_mark_deleted', { p_match_video_id: videoId, p_reason: 'replaced', p_by: 'test' })
    const vid3 = await insertVideo(matchId, 'cc', true)
    const view = await viewByMatch(service, matchId)
    expect(view.video?.id).toBe(vid3)
    expect(view.reusable_corners).toEqual({ source: 'previous_video', corners })
    // 解像度が違えば候補にならない
    await service.from('match_videos').update({ width: 1920, height: 1080 }).eq('id', vid3)
    expect((await viewByMatch(service, matchId)).reusable_corners).toBeNull()
  }, 60_000)

  it('TC-202-01: ready 前の動画に署名 URL は出ない。削除済みは 404', async () => {
    const vid4 = await insertVideo(matchId, 'ee', false, { match_id: await createMatch(service, groupId, (await service.from('players').select('id').eq('group_id', groupId).limit(4)).data!.map(p => p.id) as [string, string, string, string]) })
    const fake = { presignGetUrl: async () => 'https://example.invalid/x' } as unknown as ReturnType<typeof createVideoStorage>
    await expect(issueVideoReadUrl(service, fake, vid4)).rejects.toMatchObject({ statusCode: 409, data: { code: 'video.not_ready' } })
    await expect(issueVideoReadUrl(service, fake, videoId)).rejects.toMatchObject({ statusCode: 404 })
  }, 60_000)

  it.skipIf(!hasS3)('TC-007-01: ready の動画には期限付きの署名 URL (12 時間) が出る', async () => {
    const live = (await service.from('match_videos').select('id').eq('match_id', matchId).is('deleted_at', null).single()).data!
    await service.from('match_videos').update({ status: 'ready', first_serve_ms: 5_000, court_corners: corners as never }).eq('id', live.id)
    const r = await issueVideoReadUrl(service, createVideoStorage(s3), live.id)
    expect(r.url).toMatch(/^https:\/\//)
    expect(r.url).toContain('X-Amz-Expires=43200')
    expect(new Date(r.expires_at).getTime() - Date.now()).toBeGreaterThan(43_000_000)
  }, 60_000)
})
