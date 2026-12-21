/**
 * VU-5 (#136): 原本の保持と削除の統合テスト — dev DB。バケットは偽物 (消したキーを記録する) なので鍵は要らない
 *
 * 実行コマンド: pnpm test:integration
 * 【テスト方針】
 * - TC-010-01: 利用者の削除要求は hold があっても直ちに消え、理由 user_request と操作者が残る。DVC 登録済みなら dvc_orphaned
 * - TC-108-01 / E01: 学習同意の取り消しは learning (と eval) を外すだけで原本は残る。DVC 登録済みなら dvc_orphaned
 * - TC-106-01 / 02: 評価専用は学習同意があるときだけ付く
 * - TC-103-01 / E01 / 105-03: 猶予を過ぎた候補は purge で消える、同じキーを共有する行はオブジェクトを残す、DVC 登録済みは候補に出ない
 * - TC-104-01 / 02 は SQL の候補 (b) で判定 (90 日を人工的に作る)。REQ-102: 期限切れの uploading は multipart を中止
 * - TC-302-01: 使用量に Group と hold の内訳が出る
 */
import { describe, it, expect, beforeAll, afterAll, inject } from 'vitest'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { createGroupForUserB, createPlayer, createMatch, cleanupUserBData } from '../helpers/rls-fixtures'
import { deleteByUser, purgeVideos, setEvalHold, setLearningConsent, storageUsage } from '../../../server/utils/video-retention'
import { addHold, clearHold, registerDvc } from '../../../app/utils/video-upload/holds'
import type { VideoStorage } from '../../../server/utils/video-storage'
import type { Database } from '../../../app/types/supabase'

const url = process.env.NUXT_PUBLIC_SUPABASE_URL
const serviceRoleKey = process.env.NUXT_SUPABASE_SECRET_KEY
const skip = !url || !serviceRoleKey

/** 偽のバケット: 消した・中止したキーを記録する。一覧は空 (孤児の掃除はここでは対象外) */
function fakeStorage() {
  const deleted: string[] = []
  const aborted: string[] = []
  const storage = {
    deleteObject: async (k: string) => { deleted.push(k) },
    abortMultipart: async (k: string) => { aborted.push(k) },
    listObjects: async () => []
  } as unknown as VideoStorage
  return { storage, deleted, aborted }
}

describe.skipIf(skip)('原本の保持と削除 (match_videos): VU-5', () => {
  let service: SupabaseClient<Database>
  let groupId: string
  let matchIds: string[] = []
  type Row = Database['public']['Tables']['match_videos']['Row']
  const rowOf = async (id: string): Promise<Row> => (await service.from('match_videos').select('*').eq('id', id).single()).data!
  const events = async (id: string) => ((await service.from('match_video_events').select('kind').eq('match_video_id', id).order('seq')).data ?? []).map(e => e.kind)
  const holds = async (id: string) => ((await service.from('match_video_holds').select('kind').eq('match_video_id', id).is('cleared_at', null).order('kind')).data ?? []).map(h => h.kind)

  async function insertVideo(mid: string, md5Prefix: string, learning: boolean, over: Partial<Database['public']['Tables']['match_videos']['Insert']> = {}): Promise<string> {
    const { data, error } = await service.from('match_videos').insert({
      match_id: mid, storage_key: `files/md5/${md5Prefix}/` + 'e'.repeat(30), content_md5: md5Prefix + 'e'.repeat(30), size_bytes: 1000,
      duration_ms: 60_000, fps: 30, width: 1280, height: 720, format: 'mp4',
      consent_at: new Date().toISOString(), consent_terms: { version: '2026-12', upload: true, analyze: true, delete_after_input: true, learning_opt_in: learning },
      learning_consent_at: learning ? new Date().toISOString() : null, status: 'ready',
      // ready の制約: 最初のサーブと校正が要る (uploading で上書きするときは無くてよい)
      first_serve_ms: 5_000, court_corners: { frame_ms: 5_000, points: [{ x: 100, y: 700 }, { x: 1180, y: 700 }, { x: 900, y: 200 }, { x: 380, y: 200 }], out_of_frame: [false, false, false, false] } as never, ...over
    }).select('id').single()
    if (error || !data) throw new Error(`insertVideo failed: ${error?.message}`)
    return data.id
  }
  async function newMatch(): Promise<string> {
    const ps = await Promise.all([1, 2, 3, 4].map(() => createPlayer(service, groupId)))
    const id = await createMatch(service, groupId, [ps[0]!, ps[1]!, ps[2]!, ps[3]!])
    matchIds.push(id)
    return id
  }

  beforeAll(async () => {
    const users = inject('users')
    service = createClient<Database>(url!, serviceRoleKey!, { auth: { autoRefreshToken: false, persistSession: false } })
    groupId = await createGroupForUserB(service, users.userA.id)
  }, 60_000)

  afterAll(async () => {
    if (groupId) await cleanupUserBData(service, groupId)
    matchIds = []
  }, 60_000)

  it('TC-010-01: 利用者の削除要求は hold があっても直ちに消える。DVC 登録済みなら dvc_orphaned も残る', async () => {
    const mid = await newMatch()
    const id = await insertVideo(mid, 'f1', true)
    await addHold(service, id, 'correction', 'video-upload')
    await registerDvc(service, id, 'v1')
    const { storage, deleted } = fakeStorage()
    const r = await deleteByUser({ service, storage }, await rowOf(id), 'u-1')
    expect(r.object_deleted).toBe(true)
    expect(deleted).toEqual([(await rowOf(id)).storage_key])
    const row = await rowOf(id)
    expect(row).toMatchObject({ status: 'deleted', delete_reason: 'user_request', deleted_by: 'user:u-1' })
    expect(row.deleted_at).not.toBeNull()
    expect(await events(id)).toEqual(expect.arrayContaining(['deleted', 'dvc_orphaned']))
    await expect(deleteByUser({ service, storage }, row, 'u-1')).rejects.toMatchObject({ statusCode: 409 })
  })

  it('TC-108-01 / E01: 学習同意の取り消しは learning と eval を外すだけで原本は残る。再同意で learning が付き直す', async () => {
    const mid = await newMatch()
    const id = await insertVideo(mid, 'f2', true, { dvc_registered_at: new Date().toISOString(), dvc_version: 'v2' })
    await addHold(service, id, 'correction', 'video-upload')
    await addHold(service, id, 'learning', 'video-upload')
    await setEvalHold(service, await rowOf(id), true, 'op')
    expect(await holds(id)).toEqual(['correction', 'eval', 'learning'])

    const r = await setLearningConsent(service, await rowOf(id), false, 'user:u-2')
    expect(r).toEqual({ learning: false, dvc_orphaned: true })
    const row = await rowOf(id)
    expect(row.status).toBe('ready')
    expect(row.learning_consent_revoked_at).not.toBeNull()
    expect(row.delete_scheduled_at).toBeNull() // correction が残っている
    expect(await holds(id)).toEqual(['correction'])
    expect(await events(id)).toEqual(expect.arrayContaining(['learning_revoked', 'hold_cleared', 'dvc_orphaned']))

    const r2 = await setLearningConsent(service, await rowOf(id), true, 'user:u-2')
    expect(r2.learning).toBe(true)
    expect((await rowOf(id)).learning_consent_revoked_at).toBeNull()
    expect(await holds(id)).toEqual(['correction', 'learning'])
  })

  it('TC-106-01 / 02: 評価専用は学習同意があるときだけ。無ければ 409 learning_required', async () => {
    const mid = await newMatch()
    const idNo = await insertVideo(mid, 'f3', false)
    await expect(setEvalHold(service, await rowOf(idNo), true, 'op')).rejects.toMatchObject({ statusCode: 409, data: { code: 'video.learning_required' } })
    expect(await holds(idNo)).toEqual([])
  })

  it('TC-103-01 / E01 / 105-03 / REQ-102: purge は猶予を過ぎた行を消し、共有キーはオブジェクトを残し、DVC 登録済みは消さず、期限切れの uploading は中止する', async () => {
    const past = new Date(Date.now() - 60_000).toISOString()
    const m1 = await newMatch()
    const m2 = await newMatch()
    const m3 = await newMatch()
    const m4 = await newMatch()
    const m5 = await newMatch()
    // (a) 猶予切れ
    const a = await insertVideo(m1, 'a1', false, { delete_scheduled_at: past })
    // 共有キー: 同じ md5 を別の試合も参照 (b 側は猶予切れ、c 側は有効)
    const b = await insertVideo(m2, 'b1', false, { delete_scheduled_at: past })
    const c = await insertVideo(m3, 'b1', false)
    // DVC 登録済みで猶予が過ぎていても候補に出ない (TC-105-03)
    const d = await insertVideo(m4, 'd1', true, { delete_scheduled_at: past, dvc_registered_at: past, dvc_version: 'v9' })
    // 期限切れの uploading (REQ-102)
    const e = await insertVideo(m5, 'e1', false, { status: 'uploading', upload_id: 'mp-1', upload_expires_at: past })
    // EDGE-101: 猶予中に付け直すと取り消される
    const f = await insertVideo(m1, 'f9', false, { status: 'deleted', deleted_at: past, delete_reason: 'replaced', deleted_by: 'user:x', first_serve_ms: null, court_corners: null }) // 別の行 (削除済み) は触らない
    void f
    const m6 = await newMatch()
    const g = await insertVideo(m6, '91', false, { delete_scheduled_at: new Date(Date.now() + 3 * 86_400_000).toISOString() })
    await addHold(service, g, 'correction', 'ai-draft-loop')
    expect((await rowOf(g)).delete_scheduled_at).toBeNull()
    expect(await events(g)).toEqual(expect.arrayContaining(['delete_cancelled']))

    const { storage, deleted, aborted } = fakeStorage()
    const r = await purgeVideos({ service, storage }, { orphans: false })
    expect(r.errors).toEqual([])
    expect(r.deleted).toBeGreaterThanOrEqual(1)
    expect(r.aborted_uploads).toBeGreaterThanOrEqual(1)
    expect(r.skipped_shared_key).toBeGreaterThanOrEqual(1)
    expect(deleted).toContain((await rowOf(a)).storage_key)
    expect(deleted).not.toContain((await rowOf(b)).storage_key) // c が同じキーを使っている
    expect(aborted).toContain((await rowOf(e)).storage_key)
    expect((await rowOf(a))).toMatchObject({ status: 'deleted', delete_reason: 'no_hold', deleted_by: 'purge' })
    expect((await rowOf(b)).status).toBe('deleted')
    expect((await rowOf(c)).status).toBe('ready')
    expect((await rowOf(d)).status).toBe('ready')
    expect((await rowOf(e))).toMatchObject({ status: 'deleted', delete_reason: 'upload_expired' })
    expect((await rowOf(g)).status).toBe('ready')
  })

  it('TC-104-01 / 02: correction のまま 90 日動きが無い原本は候補 (stale)、eval があれば候補に出ない', async () => {
    const old = new Date(Date.now() - 91 * 86_400_000).toISOString()
    const m1 = await newMatch()
    const m2 = await newMatch()
    const s1 = await insertVideo(m1, 'c1', false, { created_at: old })
    await addHold(service, s1, 'correction', 'video-upload')
    const s2 = await insertVideo(m2, 'c2', true, { created_at: old })
    await addHold(service, s2, 'correction', 'video-upload')
    await addHold(service, s2, 'eval', 'operator:op')
    const cands = (await service.rpc('video_delete_candidates')).data ?? []
    expect(cands).toEqual(expect.arrayContaining([{ match_video_id: s1, reason: 'stale' }]))
    expect(cands.find(x => x.match_video_id === s2)).toBeUndefined()
    await clearHold(service, s2, 'eval', 'operator:op')
    const cands2 = (await service.rpc('video_delete_candidates')).data ?? []
    expect(cands2.find(x => x.match_video_id === s2)?.reason).toBe('stale')
  })

  it('TC-302-01: 使用量に Group の名前・本数・保管量・hold の内訳が出る', async () => {
    const usage = await storageUsage(service)
    const g = usage.find(u => u.group_id === groupId)
    expect(g).toBeDefined()
    expect(g!.group_name).not.toBeNull()
    expect(g!.videos).toBeGreaterThanOrEqual(1)
    expect(g!.total_bytes).toBeGreaterThanOrEqual(1000)
    expect(g!.holds.correction).toBeGreaterThanOrEqual(1)
  })
})
