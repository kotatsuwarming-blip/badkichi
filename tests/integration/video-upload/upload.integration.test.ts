/**
 * VU-3 (#134): バケット (Cloudflare R2、dev) とアップロードの台帳の統合テスト — dev DB + dev バケット
 *
 * 実行コマンド: NUXT_VIDEO_S3_ENDPOINT=… NUXT_VIDEO_S3_BUCKET=… NUXT_VIDEO_S3_ACCESS_KEY_ID=… NUXT_VIDEO_S3_SECRET_ACCESS_KEY=… pnpm test:integration
 * 鍵が無ければ skip (ローカルでは .env に書かない。CI は Environment dev の Secret)
 * 【テスト方針】
 * - storage: CreateMultipartUpload → 署名 URL で PUT → ListParts → Complete → HeadObject → DeleteObject を 1 本 (設計 §技術的制約)
 * - initUpload / completeUpload / patchVideo: TC-002-02 / 03 / 04 (同意の記録と learning)、TC-101-01 (再開)、TC-107-01 (置き換え)、
 *   重複 (同じ md5 は上げ直さない)、TC-006-02 (最初のサーブは必須)。境界値と分岐だけ
 */
import { describe, it, expect, beforeAll, afterAll, inject } from 'vitest'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { createGroupForUserB, createPlayer, createMatch, cleanupUserBData } from '../helpers/rls-fixtures'
import { createVideoStorage, type VideoStorage } from '../../../server/utils/video-storage'
import { initUpload, completeUpload, patchVideo, viewByMatch, type UploadDeps } from '../../../server/utils/video-upload'
import type { Database } from '../../../app/types/supabase'
import type { UploadInitRequest, VideoMeta } from '../../../app/types/video-upload'
import { storageKeyFor } from '../../../app/utils/video-upload/storage-key'
import { createHash } from 'node:crypto'

const url = process.env.NUXT_PUBLIC_SUPABASE_URL
const serviceRoleKey = process.env.NUXT_SUPABASE_SECRET_KEY
const s3 = {
  endpoint: process.env.NUXT_VIDEO_S3_ENDPOINT ?? '',
  bucket: process.env.NUXT_VIDEO_S3_BUCKET ?? '',
  accessKeyId: process.env.NUXT_VIDEO_S3_ACCESS_KEY_ID ?? '',
  secretAccessKey: process.env.NUXT_VIDEO_S3_SECRET_ACCESS_KEY ?? ''
}
const skip = !url || !serviceRoleKey || !s3.endpoint || !s3.bucket || !s3.accessKeyId || !s3.secretAccessKey

// 小さな「動画」: 中身はランダムなバイト列 (サーバーは中身を読まないので十分)。ハッシュ衝突を避けるため実行ごとに違う
function fakeVideo(bytes: number): { buf: Buffer, md5: string } {
  const buf = Buffer.alloc(bytes)
  for (let i = 0; i < bytes; i += 4) buf.writeUInt32LE((Math.random() * 0xFFFFFFFF) >>> 0, i)
  return { buf, md5: createHash('md5').update(buf).digest('hex') }
}
const meta: VideoMeta = { duration_ms: 60_000, fps: 30, width: 1280, height: 720, rotation: 0, format: 'mp4', codec: 'avc1' }
const consent = { version: '2026-12', upload: true, analyze: true, delete_after_input: true, learning_opt_in: true }

describe.skipIf(skip)('アップロードの台帳とバケット (R2): VU-3', () => {
  let service: SupabaseClient<Database>
  let storage: VideoStorage
  let deps: UploadDeps
  let groupId: string
  let matchId: string
  const keysToDelete = new Set<string>()
  const PART = 5 * 1024 * 1024 // S3 のパートは最後以外 5 MiB 以上

  beforeAll(async () => {
    const users = inject('users')
    service = createClient<Database>(url!, serviceRoleKey!, { auth: { autoRefreshToken: false, persistSession: false } })
    storage = createVideoStorage(s3)
    deps = { service, storage, cfg: { maxBytes: 4 * 1024 ** 3, maxDurationMs: 3 * 3600_000, partSizeBytes: PART, uploadTtlHours: 24, partUrlTtlSec: 600 }, actor: `user:${users.userA.id}` }
    groupId = await createGroupForUserB(service, users.userA.id)
    const ps = await Promise.all([1, 2, 3, 4].map(() => createPlayer(service, groupId)))
    matchId = await createMatch(service, groupId, [ps[0]!, ps[1]!, ps[2]!, ps[3]!])
  }, 60_000)

  afterAll(async () => {
    for (const k of keysToDelete) await storage.deleteObject(k).catch(() => undefined)
    if (groupId) await cleanupUserBData(service, groupId)
  }, 60_000)

  async function putAll(initRes: { match_video_id: string, upload_id?: string, part_size?: number, uploaded_parts?: number[] }, key: string, buf: Buffer, only?: number[]) {
    const partSize = initRes.part_size ?? PART
    const n = Math.ceil(buf.length / partSize)
    for (let p = 1; p <= n; p++) {
      if (initRes.uploaded_parts?.includes(p)) continue
      if (only && !only.includes(p)) continue
      const u = await storage.presignPartUrl(key, initRes.upload_id!, p, 600)
      const res = await fetch(u, { method: 'PUT', body: buf.subarray((p - 1) * partSize, Math.min(p * partSize, buf.length)) })
      expect(res.ok).toBe(true)
    }
  }

  it('storage: 開始 → 署名 URL で PUT → 一覧 → 完了 → 大きさ照合 → 削除 (2 パート、最後は短い)', async () => {
    const { buf, md5 } = fakeVideo(PART + 1024)
    const key = storageKeyFor(md5)
    keysToDelete.add(key)
    const uploadId = await storage.createMultipart(key)
    await putAll({ match_video_id: '', upload_id: uploadId, part_size: PART }, key, buf)
    const parts = await storage.listParts(key, uploadId)
    expect(parts.map(p => p.part_number)).toEqual([1, 2])
    expect(parts.map(p => p.size)).toEqual([PART, 1024])
    await storage.completeMultipart(key, uploadId, parts)
    expect(await storage.headObject(key)).toEqual({ size: buf.length })
    await storage.deleteObject(key)
    expect(await storage.headObject(key)).toBeNull()
    keysToDelete.delete(key)
  }, 120_000)

  it('TC-002-02 / 03 / TC-101-01: 開始で同意と learning が記録され、途中で止めて選び直すと残りのパートだけ。完了で uploaded', async () => {
    const { buf, md5 } = fakeVideo(PART + 2048)
    const key = storageKeyFor(md5)
    keysToDelete.add(key)
    const req: UploadInitRequest = { match_id: matchId, content_md5: md5, size_bytes: buf.length, file_name: 'a.mp4', meta, consent }
    const first = await initUpload(deps, req)
    expect(first.status).toBe('uploading')
    expect(first.uploaded_parts).toEqual([])
    const row = await service.from('match_videos').select('status, consent_terms, learning_consent_at, upload_expires_at').eq('id', first.match_video_id).single()
    expect(row.data).toMatchObject({ status: 'uploading', consent_terms: consent })
    expect(row.data!.learning_consent_at).not.toBeNull()
    expect(row.data!.upload_expires_at).not.toBeNull()
    const ev = await service.from('match_video_events').select('kind').eq('match_video_id', first.match_video_id)
    expect(ev.data!.map(e => e.kind)).toEqual(['consent'])

    // パート 1 だけ送って中断 → 同じファイルで再開
    await putAll(first, key, buf, [1])
    const resumed = await initUpload(deps, req)
    expect(resumed).toMatchObject({ match_video_id: first.match_video_id, status: 'uploading', upload_id: first.upload_id, uploaded_parts: [1] })
    await putAll(resumed, key, buf)

    const rowBefore = (await service.from('match_videos').select('*').eq('id', first.match_video_id).single()).data!
    const done = await completeUpload(deps, rowBefore)
    expect(done).toMatchObject({ id: first.match_video_id, status: 'uploaded', size_bytes: buf.length, first_serve_ms: null })
    expect(done.upload_expires_at).toBeNull()
    expect(await storage.headObject(key)).toEqual({ size: buf.length })

    // 同じ中身をもう一度 → 何もしない (uploaded)
    const again = await initUpload(deps, req)
    expect(again).toEqual({ match_video_id: first.match_video_id, status: 'uploaded' })
  }, 180_000)

  it('TC-006-02 / REQ-006: 区間は最初のサーブが必須。試合終了は任意で、サーブより後', async () => {
    const row = (await service.from('match_videos').select('*').eq('match_id', matchId).is('deleted_at', null).single()).data!
    const noReady = async (_s: typeof service, r: typeof row) => ({ row: r, became_ready: false, job_id: null }) // ready の判定は ready.integration.test.ts
    await expect(patchVideo(service, row, { match_end_ms: 10_000 }, noReady)).rejects.toMatchObject({ statusCode: 400, data: { code: 'video.first_serve_required' } })
    const saved = await patchVideo(service, row, { first_serve_ms: 5_000 }, noReady)
    expect(saved.video).toMatchObject({ first_serve_ms: 5_000, match_end_ms: null, status: 'uploaded' })
    expect(saved.became_ready).toBe(false)
    await expect(patchVideo(service, { ...row, first_serve_ms: 5_000 }, { match_end_ms: 5_000 }, noReady)).rejects.toMatchObject({ data: { code: 'video.match_end_before_first_serve' } })
    const view = await viewByMatch(service, matchId)
    expect(view.video?.first_serve_ms).toBe(5_000)
    expect(view.recent_events[0]?.kind).toBe('uploaded') // 直近が先頭
  }, 60_000)

  it('TC-107-01 / TC-002-04: 2 回目は前の原本を削除 (理由 replaced) して差し替える。learning を外せば learning_consent_at は null', async () => {
    const prev = (await service.from('match_videos').select('id, storage_key').eq('match_id', matchId).is('deleted_at', null).single()).data!
    const { buf, md5 } = fakeVideo(4096)
    const key = storageKeyFor(md5)
    keysToDelete.add(key)
    const res = await initUpload(deps, { match_id: matchId, content_md5: md5, size_bytes: buf.length, file_name: 'b.mp4', meta, consent: { ...consent, learning_opt_in: false } })
    expect(res).toMatchObject({ status: 'uploading', replaced: true })
    expect(res.match_video_id).not.toBe(prev.id)
    const old = await service.from('match_videos').select('status, delete_reason, deleted_by').eq('id', prev.id).single()
    expect(old.data).toEqual({ status: 'deleted', delete_reason: 'replaced', deleted_by: deps.actor })
    expect(await storage.headObject(prev.storage_key)).toBeNull() // DVC 未登録なのでオブジェクトも消えた
    const fresh = await service.from('match_videos').select('learning_consent_at').eq('id', res.match_video_id).single()
    expect(fresh.data!.learning_consent_at).toBeNull()
    const ev = await service.from('match_video_events').select('kind').eq('match_video_id', res.match_video_id).order('seq')
    expect(ev.data!.map(e => e.kind)).toEqual(['consent', 'replaced'])
    const view = await viewByMatch(service, matchId)
    expect(view.video?.id).toBe(res.match_video_id)

    // 上げないまま取りやめ → バケットに残骸を残さない
    const { abortUpload } = await import('../../../server/utils/video-upload')
    const row = (await service.from('match_videos').select('*').eq('id', res.match_video_id).single()).data!
    await abortUpload(deps, row)
    const gone = await viewByMatch(service, matchId)
    expect(gone.video).toBeNull()
    expect(gone.last_deleted?.delete_reason).toBe('replaced')
  }, 120_000)
})
