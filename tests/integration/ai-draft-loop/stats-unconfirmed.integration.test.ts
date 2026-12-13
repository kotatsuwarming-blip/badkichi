/**
 * ADL-4 (#115): stats_draft_unconfirmed の統合テスト — dev DB (ai-draft-loop REQ-023 / REQ-024)
 *
 * 実行コマンド: pnpm test:integration
 * 【テスト方針】
 * - service_role で試合に予測 (rally / shot の項目、shot_candidate、rally_candidate) と確定を置き、メンバー A が RPC を呼ぶ
 * - 試合スコープと Group スコープ、下書きの無い試合は行が出ない、スコープ引数の検査。境界値と分岐だけ
 */
import { describe, it, expect, beforeAll, afterAll, inject } from 'vitest'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { createGroupForUserB, createPlayer, createMatch, createSet, createRally, createShot, cleanupUserBData } from '../helpers/rls-fixtures'

const url = process.env.NUXT_PUBLIC_SUPABASE_URL
const anonKey = process.env.NUXT_PUBLIC_SUPABASE_KEY
const serviceRoleKey = process.env.NUXT_SUPABASE_SECRET_KEY
const skip = !url || !anonKey || !serviceRoleKey

describe.skipIf(skip)('統計の未確認件数 (stats_draft_unconfirmed): ADL-4', () => {
  let service: SupabaseClient
  let userA: SupabaseClient
  let groupId: string
  let matchId: string
  let matchNoDraft: string
  let rallyId: string
  let shotId: string
  const BATCH = 'job-adl4'

  beforeAll(async () => {
    const users = inject('users')
    service = createClient(url!, serviceRoleKey!, { auth: { autoRefreshToken: false, persistSession: false } })
    groupId = await createGroupForUserB(service, users.userA.id)
    const ps = await Promise.all([1, 2, 3, 4].map(() => createPlayer(service, groupId)))
    matchId = await createMatch(service, groupId, [ps[0]!, ps[1]!, ps[2]!, ps[3]!])
    matchNoDraft = await createMatch(service, groupId, [ps[0]!, ps[1]!, ps[2]!, ps[3]!])
    const setId = await createSet(service, matchId)
    rallyId = await createRally(service, setId, ps[0]!)
    shotId = await createShot(service, rallyId)

    const base = { match_id: matchId, batch_id: BATCH, ai_model_version: 'v1' }
    const { error } = await service.from('ai_predictions').insert([
      // 行のある項目: rally 1 (end_reason)、shot 2 (shot_type, hit_player_id) → 3 項目
      { ...base, target_type: 'rally', target_id: rallyId, field: 'end_reason', value: 'winner' },
      { ...base, target_type: 'shot', target_id: shotId, field: 'shot_type', value: 'smash' },
      { ...base, target_type: 'shot', target_id: shotId, field: 'hit_player_id', value: ps[0]! },
      // 行の無いショット 2 本 (候補 1 本は 2 項目)
      { ...base, target_type: 'shot_candidate', target_id: '00000000-0000-0000-0000-00000000c001', field: 'timestamp_ms', value: 1000, anchor: { rally_id: rallyId, shot_number: 2 } },
      { ...base, target_type: 'shot_candidate', target_id: '00000000-0000-0000-0000-00000000c001', field: 'shot_type', value: 'drop', anchor: { rally_id: rallyId, shot_number: 2 } },
      { ...base, target_type: 'shot_candidate', target_id: '00000000-0000-0000-0000-00000000c002', field: 'timestamp_ms', value: 2000, anchor: { rally_id: rallyId, shot_number: 3 } },
      // サーブ候補 1 本
      { ...base, target_type: 'rally_candidate', target_id: '00000000-0000-0000-0000-00000000a001', field: 'start_ms', value: 500 },
      { ...base, target_type: 'rally_candidate', target_id: '00000000-0000-0000-0000-00000000a001', field: 'server_slot', value: { top: 'nearR', candidates: [] } }
    ])
    expect(error).toBeNull()

    userA = createClient(url!, anonKey!, { auth: { autoRefreshToken: false, persistSession: false } })
    await userA.auth.signInWithPassword({ email: users.userA.email, password: users.userA.password })
  }, 60_000)

  afterAll(async () => {
    await userA?.auth.signOut()
    if (groupId) await cleanupUserBData(service, groupId)
  }, 60_000)

  it('AC-025: 試合スコープで 未確認 3 項目・ショット候補 2 本・サーブ候補 1 本・人が見た 0。確認すると減る', async () => {
    const before = await userA.rpc('stats_draft_unconfirmed', { p_match_id: matchId })
    expect(before.error).toBeNull()
    expect(before.data).toEqual([{ match_id: matchId, unconfirmed_fields: 3, shot_candidates: 2, rally_candidates: 1, resolved_fields: 0 }])

    // shot_type を確定 → 未確認 2、人が見た 1
    const pred = await service.from('ai_predictions').select('id').eq('match_id', matchId).eq('field', 'shot_type').eq('target_type', 'shot').single()
    const res = await userA.rpc('resolve_ai_drafts', { p_match_id: matchId, p_items: [{ prediction_id: pred.data!.id, target_type: 'shot', target_id: shotId, field: 'shot_type', kind: 'confirmed', value: 'smash', lead_time_ms: 100 }] })
    expect(res.error).toBeNull()
    const after = await userA.rpc('stats_draft_unconfirmed', { p_match_id: matchId })
    expect(after.data).toEqual([{ match_id: matchId, unconfirmed_fields: 2, shot_candidates: 2, rally_candidates: 1, resolved_fields: 1 }])
  })

  it('Group スコープは下書きのある試合だけ行を返す。p_match_ids で絞れる。スコープ引数が両方 / 無しは拒む', async () => {
    const group = await userA.rpc('stats_draft_unconfirmed', { p_group_id: groupId })
    expect(group.error).toBeNull()
    expect(group.data!.map((r: { match_id: string }) => r.match_id)).toEqual([matchId]) // 下書きの無い試合は出ない
    const only = await userA.rpc('stats_draft_unconfirmed', { p_group_id: groupId, p_match_ids: [matchNoDraft] })
    expect(only.data).toEqual([])
    const both = await userA.rpc('stats_draft_unconfirmed', { p_match_id: matchId, p_group_id: groupId })
    expect(both.error?.message).toContain('invalid_scope')
  })

  it('NFR-101: 他 Group の利用者には行が出ない (RLS)', async () => {
    const users = inject('users')
    const userB = createClient(url!, anonKey!, { auth: { autoRefreshToken: false, persistSession: false } })
    await userB.auth.signInWithPassword({ email: users.userB.email, password: users.userB.password })
    const hidden = await userB.rpc('stats_draft_unconfirmed', { p_match_id: matchId })
    expect(hidden.data).toEqual([])
    await userB.auth.signOut()
  })
})
