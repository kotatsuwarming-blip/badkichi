/**
 * ADL-2 (#113): 状態導出・確定の RPC・一括確認/却下・作業時間・書き出しの統合テスト — dev DB
 *
 * 実行コマンド: pnpm test:integration
 * 【テスト方針】
 * - service_role で Group / 試合 / セット / ラリー / shots と予測を用意し、User A (メンバー) が RPC で確定を書く
 * - AC-003 (REQ-004)、AC-004 (REQ-005)、AC-020 (REQ-018)、AC-022 / 023 (REQ-020 / 021)、AC-024 (REQ-022) を境界値と分岐だけで見る
 */
import { describe, it, expect, beforeAll, afterAll, inject } from 'vitest'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { createGroupForUserB, createPlayer, createMatch, createSet, createRally, createShot, cleanupUserBData } from '../helpers/rls-fixtures'

const url = process.env.NUXT_PUBLIC_SUPABASE_URL
const anonKey = process.env.NUXT_PUBLIC_SUPABASE_KEY
const serviceRoleKey = process.env.NUXT_SUPABASE_SECRET_KEY
const skip = !url || !anonKey || !serviceRoleKey

const MODEL = 'test-model-v1'

describe.skipIf(skip)('ai-draft 導出・確定・書き出し (SQL 関数): ADL-2', () => {
  let service: SupabaseClient
  let userA: SupabaseClient
  let groupId: string
  let matchId: string
  let evalMatchId: string
  let rallyId: string
  let shot1: string
  let shot2: string
  const pred: Record<string, string> = {}

  async function insertPrediction(mId: string, targetType: string, targetId: string, field: string, value: unknown, score: number | null, batch = 'batch-1') {
    const { data, error } = await service.from('ai_predictions').insert({
      match_id: mId, target_type: targetType, target_id: targetId, field, value, ai_model_version: MODEL, score, batch_id: batch
    }).select('id').single()
    if (error) throw new Error(`insertPrediction: ${error.message}`)
    return data.id as string
  }

  beforeAll(async () => {
    const users = inject('users')
    service = createClient(url!, serviceRoleKey!, { auth: { autoRefreshToken: false, persistSession: false } })
    groupId = await createGroupForUserB(service, users.userA.id)
    const p1 = await createPlayer(service, groupId)
    const p2 = await createPlayer(service, groupId)
    const p3 = await createPlayer(service, groupId)
    const p4 = await createPlayer(service, groupId)
    matchId = await createMatch(service, groupId, [p1, p2, p3, p4])
    const setId = await createSet(service, matchId)
    rallyId = await createRally(service, setId, p1)
    shot1 = await createShot(service, rallyId)
    const s2 = await service.from('shots').insert({ rally_id: rallyId, shot_number: 2, input_source: 'ai', annotation_source: 'ai', ai_model_version: MODEL, shot_type: 'smash' }).select('id').single()
    shot2 = s2.data!.id as string
    await service.from('shots').update({ annotation_source: 'ai', ai_model_version: MODEL, shot_type: 'clear_high' }).eq('id', shot1)

    // 予測: rally start_ms、shot1 shot_type、shot2 shot_type / hit_player_id、候補 2 件 (1 つは却下する)
    pred.rallyStart = await insertPrediction(matchId, 'rally', rallyId, 'start_ms', 155770, 0.93)
    pred.shot1Type = await insertPrediction(matchId, 'shot', shot1, 'shot_type', 'clear_high', 0.6)
    pred.shot2Type = await insertPrediction(matchId, 'shot', shot2, 'shot_type', { top: 'smash', candidates: [{ value: 'smash', score: 0.54 }] }, 0.54)
    pred.shot2Hitter = await insertPrediction(matchId, 'shot', shot2, 'hit_player_id', p2, 0.7)
    pred.cand1 = await insertPrediction(matchId, 'rally_candidate', '0aaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'start_ms', 155770, 0.9)
    pred.cand2 = await insertPrediction(matchId, 'rally_candidate', '0bbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'start_ms', 170100, 0.4)
    await service.from('matches').update({ draft_status: 'imported', draft_imported_at: '2026-12-06T10:00:00Z', draft_model_version: MODEL }).eq('id', matchId)

    // 評価専用の試合 (REQ-021)
    evalMatchId = await createMatch(service, groupId, [p1, p2, p3, p4])
    const evalSet = await createSet(service, evalMatchId)
    const evalRally = await createRally(service, evalSet, p1)
    await service.from('matches').update({ eval_holdout: true }).eq('id', evalMatchId)
    const ep = await insertPrediction(evalMatchId, 'rally', evalRally, 'start_ms', 9000, 0.8, 'batch-eval')
    await service.from('human_resolutions').insert({ prediction_id: ep, match_id: evalMatchId, target_type: 'rally', target_id: evalRally, field: 'start_ms', value: 9100, kind: 'corrected', user_id: users.userA.id })
    await service.from('rallies').update({ video_start_timestamp_ms: 9100 }).eq('id', evalRally)

    userA = createClient(url!, anonKey!, { auth: { autoRefreshToken: false, persistSession: false } })
    const { error } = await userA.auth.signInWithPassword({ email: users.userA.email, password: users.userA.password })
    if (error) throw new Error(`signIn: ${error.message}`)
  }, 60_000)

  afterAll(async () => {
    if (groupId) await cleanupUserBData(service, groupId)
    await userA?.auth.signOut()
  }, 60_000)

  it('TC-ADL2-01: 確定を書くと現在の値が確定の値になり、annotation_source と ai_model_version は変わらない (AC-003)。却下は現在の値 null', async () => {
    const { data, error } = await userA.rpc('resolve_ai_drafts', {
      p_match_id: matchId,
      p_items: [
        { prediction_id: pred.shot1Type, target_type: 'shot', target_id: shot1, field: 'shot_type', kind: 'corrected', value: 'drop', lead_time_ms: 2500 },
        { prediction_id: pred.rallyStart, target_type: 'rally', target_id: rallyId, field: 'start_ms', kind: 'confirmed', value: 155770, lead_time_ms: 1200 },
        { prediction_id: pred.cand2, target_type: 'rally_candidate', target_id: '0bbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', field: 'start_ms', kind: 'rejected', value: null, lead_time_ms: 800 }
      ]
    })
    expect(error).toBeNull()
    expect(data).toHaveLength(3)

    const s = await service.from('shots').select('shot_type, annotation_source, ai_model_version').eq('id', shot1).single()
    expect(s.data).toEqual({ shot_type: 'drop', annotation_source: 'ai', ai_model_version: MODEL })
    const r = await service.from('rallies').select('video_start_timestamp_ms').eq('id', rallyId).single()
    expect(r.data?.video_start_timestamp_ms).toBe(155770)
    const res = await service.from('human_resolutions').select('kind, user_id, value').eq('match_id', matchId).eq('target_id', shot1).single()
    expect(res.data?.kind).toBe('corrected')
    expect(res.data?.user_id).toBe(inject('users').userA.id)

    // 状態の導出 (REQ-003)
    const states = await userA.rpc('ai_draft_field_states', { p_match_id: matchId })
    expect(states.error).toBeNull()
    const byKey = Object.fromEntries((states.data as Array<{ target_id: string, field: string, state: string }>).map(x => [`${x.target_id}:${x.field}`, x.state]))
    expect(byKey[`${shot1}:shot_type`]).toBe('corrected')
    expect(byKey[`${rallyId}:start_ms`]).toBe('confirmed')
    expect(byKey[`${shot2}:shot_type`]).toBe('draft')
    expect(byKey['0bbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb:start_ms']).toBe('rejected')
  })

  it('TC-ADL2-02: 一括確認は未確定の項目だけに confirmed を入れ、確定済みには入れない。全部確定済みなら 0 (AC-004 / EDGE-005)', async () => {
    const first = await userA.rpc('confirm_rally_drafts', { p_rally_id: rallyId, p_lead_time_ms: 8000 })
    expect(first.error).toBeNull()
    // 未確定だったのは shot2 の shot_type と hit_player_id の 2 つ (rally start_ms と shot1 は TC-01 で確定済み)
    expect(first.data).toBe(2)
    const rows = await service.from('human_resolutions').select('target_id, field, kind, lead_time_ms').eq('match_id', matchId).eq('target_id', shot2)
    expect(rows.data).toHaveLength(2)
    expect(rows.data?.every(x => x.kind === 'confirmed' && x.lead_time_ms === 0)).toBe(true)
    const s2 = await service.from('shots').select('shot_type, hit_player_id').eq('id', shot2).single()
    expect(s2.data?.shot_type).toBe('smash')

    const again = await userA.rpc('confirm_rally_drafts', { p_rally_id: rallyId, p_lead_time_ms: 100 })
    expect(again.data).toBe(0)
  })

  it('TC-ADL2-03: 一括却下は未確定の項目に rejected を入れ、現在の値を null にする (AC-004)', async () => {
    // 新しい版の予測を shot2 の hit に足し (未確定になる)、却下する
    await insertPrediction(matchId, 'shot', shot2, 'hit', { x: 0.3, y: 0.7 }, 0.5, 'batch-2')
    await service.from('shots').update({ hit_x: 0.3, hit_y: 0.7 }).eq('id', shot2)
    const n = await userA.rpc('reject_rally_drafts', { p_rally_id: rallyId })
    expect(n.error).toBeNull()
    expect(n.data).toBe(1)
    const s2 = await service.from('shots').select('hit_x, hit_y, shot_type').eq('id', shot2).single()
    expect(s2.data?.hit_x).toBeNull()
    expect(s2.data?.shot_type).toBe('smash') // 確定済みの項目は触らない
  })

  it('TC-ADL2-04: 作業時間の関数が合計・項目別・kind 別・確定件数・未確認件数を返す (AC-020)', async () => {
    const { data, error } = await userA.rpc('ai_draft_work_time', { p_match_id: matchId })
    expect(error).toBeNull()
    const w = (data as Array<Record<string, unknown>>)[0]!
    // TC-01: 2500 + 1200 + 800、TC-02: 0 + 0、TC-03: ラリー属性なし → shot に 0
    expect(w.total_lead_time_ms).toBe(4500)
    expect(w.resolved_count).toBe(6)
    expect(w.unresolved_count).toBe(1) // 未判断の候補 (cand1) が 1 つ残っている
    expect((w.by_kind as Record<string, { count: number }>).confirmed.count).toBe(3)
    expect((w.by_kind as Record<string, { count: number }>).corrected.count).toBe(1)
    expect((w.by_kind as Record<string, { count: number }>).rejected.count).toBe(2)
    expect((w.by_field as Record<string, { lead_time_ms: number }>).shot_type.lead_time_ms).toBe(2500)
    expect(w.draft_imported_at).not.toBeNull()
    expect(w.elapsed_ms).toBeNull() // 確認完了前は終点なし
  })

  it('TC-ADL2-05: 学習用の書き出しは eval_holdout = false の確定だけで、候補の却下は not_serve の負例になる (AC-022 / AC-024)', async () => {
    const { data, error } = await service.rpc('export_training_resolutions', { p_match_ids: [matchId, evalMatchId], p_exclude_no_video_consent: true })
    expect(error).toBeNull()
    const rows = data as Array<Record<string, unknown>>
    expect(rows.every(r => r.match_id === matchId)).toBe(true) // 評価専用の試合は含まれない
    expect(rows).toHaveLength(6)
    const cand = rows.find(r => r.target_type === 'rally_candidate')!
    expect(cand.label).toBe('not_serve')
    expect(cand.predicted_value).toBe(170100)
    const corrected = rows.find(r => r.kind === 'corrected')!
    expect(corrected).toMatchObject({ resolved_value: 'drop', predicted_value: 'clear_high', ai_model_version: MODEL, shot_id: shot1, rally_id: rallyId, set_number: 1 })
  })

  it('TC-ADL2-06: 評価用の書き出しは eval_holdout = true の試合の、確定のある項目の現在の値だけ (AC-023)', async () => {
    const { data, error } = await service.rpc('export_eval_current_values', { p_match_ids: [matchId, evalMatchId] })
    expect(error).toBeNull()
    const rows = data as Array<Record<string, unknown>>
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ match_id: evalMatchId, target_type: 'rally', field: 'start_ms', current_value: 9100, set_number: 1 })
  })

  it('TC-ADL2-07: 他 Group のメンバーではない利用者は RPC で確定を書けない (RLS)', async () => {
    const users = inject('users')
    const userB = createClient(url!, anonKey!, { auth: { autoRefreshToken: false, persistSession: false } })
    await userB.auth.signInWithPassword({ email: users.userB.email, password: users.userB.password })
    const { error } = await userB.rpc('resolve_ai_drafts', {
      p_match_id: matchId,
      p_items: [{ prediction_id: pred.shot1Type, target_type: 'shot', target_id: shot1, field: 'shot_type', kind: 'confirmed', value: 'drop', lead_time_ms: 1 }]
    })
    expect(error).not.toBeNull()
    await userB.auth.signOut()
  })
})
