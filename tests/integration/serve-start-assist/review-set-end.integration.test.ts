/**
 * SSA-4 (#119): セットを閉じる / 再取り込みでやり直す の統合テスト — dev DB (serve-start-assist REQ-203 / 110 / 112)
 *
 * 実行コマンド: pnpm test:integration
 * 【テスト方針】
 * - service_role で Group / 試合 / セット / ラリー 2 本 (+ ショット) を用意し、**メンバー A の権限**で closeSet / archiveSetRallies を呼ぶ
 * - 他 Group の利用者 B は何も変えられない (RLS)。境界値と分岐だけ
 */
import { describe, it, expect, beforeAll, afterAll, inject } from 'vitest'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { createGroupForUserB, createPlayer, createMatch, createSet, createRally, createShot, cleanupUserBData } from '../helpers/rls-fixtures'
import { closeSet, archiveSetRallies } from '../../../app/utils/serve-assist/persist.ts'
import type { Database } from '../../../app/types/supabase'

const url = process.env.NUXT_PUBLIC_SUPABASE_URL
const anonKey = process.env.NUXT_PUBLIC_SUPABASE_KEY
const serviceRoleKey = process.env.NUXT_SUPABASE_SECRET_KEY
const skip = !url || !anonKey || !serviceRoleKey

describe.skipIf(skip)('セットを閉じる / やり直す (closeSet / archiveSetRallies): SSA-4', () => {
  let service: SupabaseClient<Database>
  let userA: SupabaseClient<Database>
  let userB: SupabaseClient<Database>
  let groupId: string
  let setId: string
  let rally1: string
  let rally2: string

  beforeAll(async () => {
    const users = inject('users')
    service = createClient<Database>(url!, serviceRoleKey!, { auth: { autoRefreshToken: false, persistSession: false } })
    groupId = await createGroupForUserB(service, users.userA.id)
    const ps = await Promise.all([1, 2, 3, 4].map(() => createPlayer(service, groupId)))
    const matchId = await createMatch(service, groupId, [ps[0]!, ps[1]!, ps[2]!, ps[3]!])
    setId = await createSet(service, matchId)
    rally1 = await createRally(service, setId, ps[0]!)
    await service.from('rallies').update({ point_winner: 'A', is_point_confirmed: true }).eq('id', rally1)
    const r2 = await service.from('rallies').insert({ set_id: setId, rally_number: 2, serving_team: 'A', server_position: 'right', server_player_id: ps[0]!, receiver_player_id: ps[2]! }).select('id').single()
    rally2 = r2.data!.id
    await createShot(service, rally2)

    userA = createClient<Database>(url!, anonKey!, { auth: { autoRefreshToken: false, persistSession: false } })
    await userA.auth.signInWithPassword({ email: users.userA.email, password: users.userA.password })
    userB = createClient<Database>(url!, anonKey!, { auth: { autoRefreshToken: false, persistSession: false } })
    await userB.auth.signInWithPassword({ email: users.userB.email, password: users.userB.password })
  }, 60_000)

  afterAll(async () => {
    await userA?.auth.signOut()
    await userB?.auth.signOut()
    if (groupId) await cleanupUserBData(service, groupId)
  }, 60_000)

  it('TC-203-01 / REQ-110: 最後のラリーの得点者と sets.winner が書かれる。他 Group の利用者は書けない (RLS)', async () => {
    const denied = await closeSet(userB, { setId, lastRallyId: rally2, lastWinner: 'B', setWinner: 'B' })
    // RLS の UPDATE は 0 行で成功扱いになるので、値が変わっていないことで確かめる
    expect(denied.ok).toBe(true)
    const before = await service.from('sets').select('winner').eq('id', setId).single()
    expect(before.data!.winner).toBeNull()

    const r = await closeSet(userA, { setId, lastRallyId: rally2, lastWinner: 'A', setWinner: 'A' })
    expect(r.ok).toBe(true)
    const set = await service.from('sets').select('winner').eq('id', setId).single()
    expect(set.data!.winner).toBe('A')
    const last = await service.from('rallies').select('point_winner, is_point_confirmed').eq('id', rally2).single()
    expect(last.data).toEqual({ point_winner: 'A', is_point_confirmed: true })
  })

  it('TC-112-01: やり直しはセットのラリー・ショットを論理削除する。2 回目は 0 本', async () => {
    const r = await archiveSetRallies(userA, { setId })
    expect(r.ok && r.data.rallies).toBe(2)
    const rallies = await service.from('rallies').select('id, deleted_at').in('id', [rally1, rally2])
    expect(rallies.data!.every(x => x.deleted_at !== null)).toBe(true)
    const shots = await service.from('shots').select('deleted_at').eq('rally_id', rally2)
    expect(shots.data!.every(x => x.deleted_at !== null)).toBe(true)
    const again = await archiveSetRallies(userA, { setId })
    expect(again.ok && again.data.rallies).toBe(0)
  })
})
