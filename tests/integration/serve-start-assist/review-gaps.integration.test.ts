/**
 * SSA-3 (#118): 手動追加の保存 (persistManualServe) の統合テスト — dev DB
 *
 * 実行コマンド: pnpm test:integration
 * 【テスト方針】
 * - service_role で Group / 試合 / セット / 立ち位置を用意し、利用者 A (メンバー) の権限で保存する
 * - TC-104-01: 候補の無い区間で手動のラリーが作られ、1 打目は input_source = 'manual'、判断は prediction_id = null の corrected 3 行、
 *   直前ラリーの得点者が書かれ、取り消し (undoServe) で元に戻る。境界値と分岐だけ
 */
import { describe, it, expect, beforeAll, afterAll, inject } from 'vitest'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { createGroupForUserB, createPlayer, createMatch, cleanupUserBData } from '../helpers/rls-fixtures'
import { persistManualServe, undoServe } from '../../../app/utils/serve-assist/persist.ts'
import { stateForNextRally } from '../../../app/utils/serve-assist/decision.ts'
import { createInitialState } from '../../../app/utils/rule-engine/create-initial-state.ts'
import type { Database } from '../../../app/types/supabase'
import type { GameState } from '../../../app/utils/rule-engine/types.ts'

const url = process.env.NUXT_PUBLIC_SUPABASE_URL
const anonKey = process.env.NUXT_PUBLIC_SUPABASE_KEY
const serviceRoleKey = process.env.NUXT_SUPABASE_SECRET_KEY
const skip = !url || !anonKey || !serviceRoleKey

describe.skipIf(skip)('抜けの手動追加の保存 (persistManualServe): SSA-3', () => {
  let service: SupabaseClient<Database>
  let userA: SupabaseClient<Database>
  let groupId: string
  let matchId: string
  let setId: string
  let players: string[]
  let s0: GameState

  beforeAll(async () => {
    const users = inject('users')
    service = createClient<Database>(url!, serviceRoleKey!, { auth: { autoRefreshToken: false, persistSession: false } })
    groupId = await createGroupForUserB(service, users.userA.id)
    players = await Promise.all([1, 2, 3, 4].map(() => createPlayer(service, groupId)))
    matchId = await createMatch(service, groupId, [players[0]!, players[1]!, players[2]!, players[3]!])
    const set = await service.from('sets').insert({ match_id: matchId, set_number: 1, first_serving_team: 'A', camera_near_team_at_start: 'A' }).select('id').single()
    setId = set.data!.id
    await service.from('set_player_positions').insert([
      { set_id: setId, player_id: players[0]!, team: 'A', position: 'right' }, { set_id: setId, player_id: players[1]!, team: 'A', position: 'left' },
      { set_id: setId, player_id: players[2]!, team: 'B', position: 'right' }, { set_id: setId, player_id: players[3]!, team: 'B', position: 'left' }
    ])
    s0 = createInitialState({ targetPoints: 21, enableDeuce: true, deucePointCap: 30, firstServingTeam: 'A' }, [
      { playerId: players[0]!, team: 'A', position: 'right' }, { playerId: players[1]!, team: 'A', position: 'left' },
      { playerId: players[2]!, team: 'B', position: 'right' }, { playerId: players[3]!, team: 'B', position: 'left' }
    ])
    userA = createClient<Database>(url!, anonKey!, { auth: { autoRefreshToken: false, persistSession: false } })
    await userA.auth.signInWithPassword({ email: users.userA.email, password: users.userA.password })
  }, 60_000)

  afterAll(async () => {
    await userA?.auth.signOut()
    if (groupId) await cleanupUserBData(service, groupId)
  }, 60_000)

  it('TC-104-01: セットの最初を手動で追加 → rally 1 (A 右)、1 打目 manual、判断は prediction_id null の corrected 3 行。2 本目で直前の得点者が B。取り消しで戻る', async () => {
    const r1 = await persistManualServe(userA, {
      matchId, setId, rallyNumber: 1, playbackMs: 12_345, state: s0, cameraNearTeam: 'A', prevRallyId: null, prevPointWinner: null, leadTimeMs: 4_000
    })
    expect(r1.ok).toBe(true)
    if (!r1.ok) return
    expect(r1.data.resolutionIds).toHaveLength(3)
    const rally = await userA.from('rallies').select('serving_team, server_position, server_player_id, video_start_timestamp_ms, is_let, point_winner, is_point_confirmed').eq('id', r1.data.rallyId).single()
    expect(rally.data).toEqual({ serving_team: 'A', server_position: 'right', server_player_id: players[0], video_start_timestamp_ms: 12_345, is_let: false, point_winner: null, is_point_confirmed: false })
    const shot = await userA.from('shots').select('shot_number, video_timestamp_ms, input_source, hit_player_id').eq('rally_id', r1.data.rallyId)
    expect(shot.data).toEqual([{ shot_number: 1, video_timestamp_ms: 12_345, input_source: 'manual', hit_player_id: players[0] }])
    const res = await userA.from('human_resolutions').select('prediction_id, target_type, field, kind, value, lead_time_ms').eq('match_id', matchId).eq('target_id', r1.data.rallyId).order('field')
    expect(res.data!.map(x => [x.prediction_id, x.target_type, x.field, x.kind, x.value, x.lead_time_ms])).toEqual([
      [null, 'rally', 'server_position', 'corrected', 'right', 0],
      [null, 'rally', 'serving_team', 'corrected', 'A', 0],
      [null, 'rally', 'start_ms', 'corrected', 12_345, 4_000]
    ])
    // 写しは無い (候補が無い)
    const copies = await userA.from('ai_predictions').select('id').eq('target_type', 'rally').eq('target_id', r1.data.rallyId)
    expect(copies.data).toEqual([])

    // 2 本目: B がサーブ (= 1 本目は B が取った) → 1 本目の得点者 B、B は 1 点 (奇数) なので左から
    const s1 = stateForNextRally(s0, { isLet: false, pointWinner: null }, 'B')
    expect(s1).toMatchObject({ servingTeam: 'B', serverPosition: 'left', score: { teamA: 0, teamB: 1 } })
    const r2 = await persistManualServe(userA, {
      matchId, setId, rallyNumber: 2, playbackMs: 40_000, state: s1, cameraNearTeam: 'A', prevRallyId: r1.data.rallyId, prevPointWinner: 'B', leadTimeMs: 1_000
    })
    expect(r2.ok).toBe(true)
    if (!r2.ok) return
    const prev = await userA.from('rallies').select('point_winner, is_point_confirmed').eq('id', r1.data.rallyId).single()
    expect(prev.data).toEqual({ point_winner: 'B', is_point_confirmed: true })

    // 取り消し (REQ-010): 2 本目を消し、1 本目の得点者を外す
    const u = await undoServe(userA, { matchId, rallyId: r2.data.rallyId, shotId: r2.data.shotId, overrideId: null, prevRallyId: r1.data.rallyId, candidate: null })
    expect(u.ok).toBe(true)
    // ADL-5: 手動追加の取り消しは rally の 3 項目に prediction_id null の void
    const voids = await userA.from('human_resolutions').select('field, prediction_id, value').eq('match_id', matchId).eq('target_id', r2.data.rallyId).eq('kind', 'void').order('field')
    expect(voids.data!.map(v => [v.field, v.prediction_id, v.value])).toEqual([['server_position', null, null], ['serving_team', null, null], ['start_ms', null, null]])
    const exported = await service.rpc('export_training_resolutions', { p_match_ids: [matchId] })
    expect(exported.data!.some(r => r.target_id === r2.data.rallyId)).toBe(false)
    const after = await userA.from('rallies').select('id, point_winner, is_point_confirmed').eq('set_id', setId).is('deleted_at', null)
    expect(after.data).toEqual([{ id: r1.data.rallyId, point_winner: null, is_point_confirmed: false }])
  })
})
