/**
 * VU-2 (#130): match_videos の台帳・保持の理由 (hold)・削除記録・RLS の統合テスト — dev DB
 *
 * 実行コマンド: pnpm test:integration
 * 【テスト方針】
 * - service_role で Group / 試合 / 原本の行を用意し、hold の関数 (service role 専用) を呼ぶ
 * - TC-008-01 (付けた記録)、TC-008-02 / TC-401-01 (クライアントは書けない・他 Group は読めない)、TC-103-01 / E01 (削除予定と取り消し)、
 *   TC-105-01 / 03 (DVC 登録で learning が外れ、削除候補にならない)、TC-106-01 / 02 (eval の自動付与と同意なしの拒否)、TC-010-01 (削除記録)。境界値と分岐だけ
 */
import { describe, it, expect, beforeAll, afterAll, inject } from 'vitest'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { createGroupForUserB, createPlayer, createMatch, cleanupUserBData } from '../helpers/rls-fixtures'
import { addHold, clearHold, registerDvc, markDeleted, deleteCandidates, activeHolds } from '../../../app/utils/video-upload/holds.ts'

const url = process.env.NUXT_PUBLIC_SUPABASE_URL
const anonKey = process.env.NUXT_PUBLIC_SUPABASE_KEY
const serviceRoleKey = process.env.NUXT_SUPABASE_SECRET_KEY
const skip = !url || !anonKey || !serviceRoleKey

describe.skipIf(skip)('原本の台帳と保持の理由 (match_videos / holds): VU-2', () => {
  let service: SupabaseClient
  let userA: SupabaseClient
  let groupId: string
  let matchId: string
  let matchId2: string
  let videoId: string

  async function insertVideo(mid: string, learning: boolean): Promise<string> {
    const { data, error } = await service.from('match_videos').insert({
      match_id: mid, storage_key: 'files/md5/ab/' + 'c'.repeat(30), content_md5: 'ab' + 'c'.repeat(30), size_bytes: 1000,
      duration_ms: 60_000, fps: 30, width: 1280, height: 720, format: 'mp4',
      consent_at: new Date().toISOString(), consent_terms: { version: '2026-12', upload: true, analyze: true, delete_after_input: true, learning_opt_in: learning },
      learning_consent_at: learning ? new Date().toISOString() : null,
      status: 'uploaded'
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
    videoId = await insertVideo(matchId, true)
    userA = createClient(url!, anonKey!, { auth: { autoRefreshToken: false, persistSession: false } })
    await userA.auth.signInWithPassword({ email: users.userA.email, password: users.userA.password })
  }, 60_000)

  afterAll(async () => {
    await userA?.auth.signOut()
    if (groupId) await cleanupUserBData(service, groupId) // matches の削除で match_videos / holds / events は CASCADE
  }, 60_000)

  it('TC-008-01: サーバー側から correction を付けると理由・日時・操作元が記録され、同じ理由を二重に付けても 1 つ', async () => {
    expect((await addHold(service, videoId, 'correction', 'video-upload')).ok).toBe(true)
    expect((await addHold(service, videoId, 'correction', 'video-upload')).ok).toBe(true)
    const holds = await service.from('match_video_holds').select('kind, set_by, cleared_at').eq('match_video_id', videoId)
    expect(holds.data).toEqual([{ kind: 'correction', set_by: 'video-upload', cleared_at: null }])
    const ev = await service.from('match_video_events').select('kind, actor').eq('match_video_id', videoId)
    expect(ev.data).toEqual([{ kind: 'hold_set', actor: 'video-upload' }]) // 2 回目は何も起きない
    expect(await activeHolds(service, videoId)).toEqual(['correction'])
  })

  it('TC-008-02 / TC-401-01: メンバーは台帳を読めるが hold の関数は呼べず、列も直接更新できない。他 Group の利用者は読めない', async () => {
    const mine = await userA.from('match_videos').select('id, status').eq('id', videoId)
    expect(mine.data).toEqual([{ id: videoId, status: 'uploaded' }])
    const rpc = await userA.rpc('video_add_hold', { p_match_video_id: videoId, p_kind: 'eval', p_by: 'user' })
    expect(rpc.error?.code).toBe('42501') // permission denied for function
    const upd = await userA.from('match_videos').update({ delete_scheduled_at: new Date().toISOString() }).eq('id', videoId).select('id')
    expect(upd.data).toEqual([]) // UPDATE ポリシー無し = 0 行
    const row = await service.from('match_videos').select('delete_scheduled_at').eq('id', videoId).single()
    expect(row.data!.delete_scheduled_at).toBeNull()

    const users = inject('users')
    const userB = createClient(url!, anonKey!, { auth: { autoRefreshToken: false, persistSession: false } })
    await userB.auth.signInWithPassword({ email: users.userB.email, password: users.userB.password })
    const hidden = await userB.from('match_videos').select('id').eq('id', videoId)
    expect(hidden.data).toEqual([])
    const hiddenHolds = await userB.from('match_video_holds').select('id').eq('match_video_id', videoId)
    expect(hiddenHolds.data).toEqual([])
    await userB.auth.signOut()
  })

  it('TC-103-01 / TC-103-E01: 最後の理由を外すと削除予定 (+7 日) が立ち、付け直すと取り消される。付いていない理由を外しても何も起きない', async () => {
    expect((await clearHold(service, videoId, 'correction', 'ai-draft-loop', 'reviewed')).ok).toBe(true)
    const after = await service.from('match_videos').select('delete_scheduled_at').eq('id', videoId).single()
    const scheduled = new Date(after.data!.delete_scheduled_at as string).getTime()
    const sevenDays = 7 * 24 * 3600 * 1000
    expect(Math.abs(scheduled - (Date.now() + sevenDays))).toBeLessThan(60_000)

    expect((await addHold(service, videoId, 'correction', 'ai-draft-loop', 'corrected again')).ok).toBe(true)
    const cancelled = await service.from('match_videos').select('delete_scheduled_at').eq('id', videoId).single()
    expect(cancelled.data!.delete_scheduled_at).toBeNull()
    const kinds = (await service.from('match_video_events').select('kind').eq('match_video_id', videoId).order('created_at')).data!.map(e => e.kind)
    expect(kinds).toEqual(['hold_set', 'hold_cleared', 'delete_scheduled', 'hold_set', 'delete_cancelled'])

    const before = (await service.from('match_video_events').select('id', { count: 'exact', head: true }).eq('match_video_id', videoId)).count
    expect((await clearHold(service, videoId, 'eval', 'operator')).ok).toBe(true) // 付いていない
    const afterCount = (await service.from('match_video_events').select('id', { count: 'exact', head: true }).eq('match_video_id', videoId)).count
    expect(afterCount).toBe(before)
  })

  it('TC-105-01 / 03: DVC に登録すると learning が外れて版が残り、理由が無くても削除候補にならない', async () => {
    expect((await addHold(service, videoId, 'learning', 'video-upload')).ok).toBe(true)
    expect((await clearHold(service, videoId, 'correction', 'ai-draft-loop')).ok).toBe(true) // learning だけ残る
    expect((await registerDvc(service, videoId, 'git:abc123')).ok).toBe(true)
    const v = await service.from('match_videos').select('dvc_version, dvc_registered_at, delete_scheduled_at').eq('id', videoId).single()
    expect(v.data!.dvc_version).toBe('git:abc123')
    expect(v.data!.dvc_registered_at).not.toBeNull()
    expect(v.data!.delete_scheduled_at).toBeNull() // 理由 0 でも登録済みなら削除予定は立たない
    expect(await activeHolds(service, videoId)).toEqual([])
    const cands = await deleteCandidates(service)
    expect(cands.ok && cands.data.some(c => c.match_video_id === videoId)).toBe(false)
  })

  it('TC-106-01 / 02: eval_holdout = true で学習同意のある原本に eval が付く。同意の無い原本では拒まれる', async () => {
    const upd = await service.from('matches').update({ eval_holdout: true }).eq('id', matchId)
    expect(upd.error).toBeNull()
    expect(await activeHolds(service, videoId)).toEqual(['eval'])

    const videoNoConsent = await insertVideo(matchId2, false)
    const denied = await service.from('matches').update({ eval_holdout: true }).eq('id', matchId2)
    expect(denied.error?.message).toContain('requires learning consent')
    expect(await activeHolds(service, videoNoConsent)).toEqual([])
  })

  it('TC-010-01 / REQ-402: 削除記録は status / 日時 / 理由 / 操作元を残し、DVC 登録済みなら dvc_orphaned も残る。2 回目は何も起きない', async () => {
    const users = inject('users')
    expect((await markDeleted(service, videoId, 'user_request', `user:${users.userA.id}`)).ok).toBe(true)
    const v = await service.from('match_videos').select('status, delete_reason, deleted_by, deleted_at').eq('id', videoId).single()
    expect(v.data).toMatchObject({ status: 'deleted', delete_reason: 'user_request', deleted_by: `user:${users.userA.id}` })
    expect(v.data!.deleted_at).not.toBeNull()
    const kinds = (await service.from('match_video_events').select('kind').eq('match_video_id', videoId).order('created_at')).data!.map(e => e.kind)
    expect(kinds.slice(-2)).toEqual(['deleted', 'dvc_orphaned'])
    expect((await markDeleted(service, videoId, 'no_hold', 'purge')).ok).toBe(true)
    const again = await service.from('match_videos').select('delete_reason').eq('id', videoId).single()
    expect(again.data!.delete_reason).toBe('user_request')
    // 有効な原本が消えたので、同じ試合に新しい原本を作れる (部分一意索引)
    const second = await insertVideo(matchId, true)
    expect(second).toBeTruthy()
  })

  it('REQ-102 / 103: 削除候補は (a) 猶予を過ぎたもの、(c) 期限切れの uploading を理由つきで返す', async () => {
    const ps = (await service.from('players').select('id').eq('group_id', groupId)).data!.map(p => p.id)
    const matchId3 = await createMatch(service, groupId, [ps[0]!, ps[1]!, ps[2]!, ps[3]!])
    const expired = await service.from('match_videos').insert({
      match_id: matchId3, storage_key: 'files/md5/de/' + 'f'.repeat(30), content_md5: 'de' + 'f'.repeat(30), size_bytes: 10,
      duration_ms: 1000, fps: 30, width: 10, height: 10, format: 'mp4', consent_at: new Date().toISOString(), consent_terms: {},
      status: 'uploading', upload_id: 'u1', upload_expires_at: new Date(Date.now() - 1000).toISOString()
    }).select('id').single()
    expect(expired.error).toBeNull()
    // (a) 猶予切れ: 直接 delete_scheduled_at を過去に (service role)
    const live = await service.from('match_videos').select('id').eq('match_id', matchId).is('deleted_at', null).single()
    await service.from('match_videos').update({ delete_scheduled_at: new Date(Date.now() - 1000).toISOString() }).eq('id', live.data!.id)
    const cands = await deleteCandidates(service)
    expect(cands.ok).toBe(true)
    if (!cands.ok) return
    expect(cands.data.find(c => c.match_video_id === live.data!.id)?.reason).toBe('no_hold')
    expect(cands.data.find(c => c.match_video_id === expired.data!.id)?.reason).toBe('upload_expired')
  })
})
