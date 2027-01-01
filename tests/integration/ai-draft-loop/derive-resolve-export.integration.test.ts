/**
 * ADL-2 (#113): 状態導出・確定の RPC・一括確認/却下・作業時間・書き出しの統合テスト — dev DB
 *
 * 実行コマンド: pnpm test:integration
 * 【テスト方針】
 * - service_role で Group / 試合 / セット / ラリー / shots と予測を用意し、User A (メンバー) が RPC で確定を書く
 * - AC-003 (REQ-004)、AC-004 (REQ-005)、AC-020 (REQ-018)、AC-022 / 023 (REQ-020 / 021)、AC-024 (REQ-022) を境界値と分岐だけで見る
 * - AC-007 (REQ-008 改訂 2026-12-08): shot_candidate からの shot 行の生成と写し、候補単位の却下、却下の範囲 (REQ-003)、label (REQ-027)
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
  let setId: string
  let evalRallyId: string
  let p2: string
  const pred: Record<string, string> = {}

  /** createRally は常に rally_number 1 を作るので、2 本目以降はここで作る */
  async function createNthRally(n: number): Promise<string> {
    const { data, error } = await service.from('rallies').insert({
      set_id: setId, rally_number: n, serving_team: 'A', server_position: 'left', server_player_id: p2, receiver_player_id: p2
    }).select('id').single()
    if (error) throw new Error(`createNthRally: ${error.message}`)
    return data.id as string
  }

  async function insertPrediction(mId: string, targetType: string, targetId: string, field: string, value: unknown, score: number | null, batch = 'batch-1', anchor: { rally_id: string, shot_number: number } | null = null) {
    const { data, error } = await service.from('ai_predictions').insert({
      match_id: mId, target_type: targetType, target_id: targetId, field, value, ai_model_version: MODEL, score, batch_id: batch, anchor
    }).select('id').single()
    if (error) throw new Error(`insertPrediction: ${error.message}`)
    return data.id as string
  }

  beforeAll(async () => {
    const users = inject('users')
    service = createClient(url!, serviceRoleKey!, { auth: { autoRefreshToken: false, persistSession: false } })
    groupId = await createGroupForUserB(service, users.userA.id)
    const p1 = await createPlayer(service, groupId)
    p2 = await createPlayer(service, groupId)
    const p3 = await createPlayer(service, groupId)
    const p4 = await createPlayer(service, groupId)
    matchId = await createMatch(service, groupId, [p1, p2, p3, p4])
    setId = await createSet(service, matchId)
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
    evalRallyId = await createRally(service, evalSet, p1)
    const evalRally = evalRallyId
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

  it('TC-ADL2-10: 書き出し (export_*) は利用者 (authenticated) からは呼べない (service role だけ、作者決定 2026-12-13)', async () => {
    const a = await userA.rpc('export_training_resolutions', { p_match_ids: [matchId] })
    expect(a.error?.code).toBe('42501') // permission denied for function
    const b = await userA.rpc('export_eval_current_values', { p_match_ids: [evalMatchId] })
    expect(b.error?.code).toBe('42501')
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

  it('TC-ADL2-08: ラリーの一括確認は shot_candidate から shot 行を作り、候補の予測を写して確定を書く。事前の訂正はその値、候補単位の却下は行を作らない (AC-007 / REQ-005 / 026)', async () => {
    const rally2 = await createNthRally(2)
    const candA = '0ccccccc-cccc-4ccc-8ccc-cccccccccccc'
    const candB = '0ddddddd-dddd-4ddd-8ddd-dddddddddddd'
    const candC = '0eeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
    const a = (n: number) => ({ rally_id: rally2, shot_number: n })
    const pA1 = await insertPrediction(matchId, 'shot_candidate', candA, 'timestamp_ms', 1000, 0.9, 'batch-3', a(1))
    await insertPrediction(matchId, 'shot_candidate', candA, 'shot_type', 'smash', 0.6, 'batch-3', a(1))
    await insertPrediction(matchId, 'shot_candidate', candB, 'timestamp_ms', 2200, 0.8, 'batch-3', a(2))
    const pB2 = await insertPrediction(matchId, 'shot_candidate', candB, 'shot_type', { top: 'clear_high', candidates: [{ value: 'clear_high', score: 0.5 }] }, 0.5, 'batch-3', a(2))
    await insertPrediction(matchId, 'shot_candidate', candB, 'hit_player_id', p2, 0.7, 'batch-3', a(2))
    const pC1 = await insertPrediction(matchId, 'shot_candidate', candC, 'timestamp_ms', 3000, 0.3, 'batch-3', a(3))

    // 確認前に: 候補 B の球種を drop に訂正、候補 C は「打はない」と候補単位で却下 (現在の値は無いので RPC は記録だけ)
    const pre = await userA.rpc('resolve_ai_drafts', {
      p_match_id: matchId,
      p_items: [
        { prediction_id: pB2, target_type: 'shot_candidate', target_id: candB, field: 'shot_type', kind: 'corrected', value: 'drop', lead_time_ms: 1500 },
        { prediction_id: pC1, target_type: 'shot_candidate', target_id: candC, field: 'timestamp_ms', kind: 'rejected', value: null, lead_time_ms: 400 }
      ]
    })
    expect(pre.error).toBeNull()
    const before = await service.from('shots').select('id', { count: 'exact', head: true }).eq('rally_id', rally2)
    expect(before.count).toBe(0) // 取り込みも事前の確定も行を作らない

    const n = await userA.rpc('confirm_rally_drafts', { p_rally_id: rally2, p_lead_time_ms: 5000 })
    expect(n.error).toBeNull()
    expect(n.data).toBe(5) // A: 2 項目、B: 3 項目 (訂正済みの球種は corrected として書く)。C は却下済みで行なし

    const shots = await service.from('shots').select('id, shot_number, input_source, annotation_source, ai_model_version, annotated_timestamp_ms, annotated_timestamp_precision, shot_type, hit_player_id').eq('rally_id', rally2).order('shot_number')
    expect(shots.data).toHaveLength(2)
    expect(shots.data![0]).toMatchObject({ shot_number: 1, input_source: 'ai', annotation_source: 'ai', ai_model_version: MODEL, annotated_timestamp_ms: 1000, annotated_timestamp_precision: 'frame', shot_type: 'smash', hit_player_id: null })
    expect(shots.data![1]).toMatchObject({ shot_number: 2, annotated_timestamp_ms: 2200, shot_type: 'drop', hit_player_id: p2 })
    const newShot2 = shots.data![1]!.id as string

    // 写し: target = shot、source_prediction_id = 元候補。確定は写し先を参照する
    const copies = await service.from('ai_predictions').select('id, field, source_prediction_id, batch_id').eq('target_type', 'shot').eq('target_id', newShot2).order('field')
    expect(copies.data?.map(c => c.field)).toEqual(['hit_player_id', 'shot_type', 'timestamp_ms'])
    expect(copies.data?.find(c => c.field === 'shot_type')?.source_prediction_id).toBe(pB2)
    expect(copies.data?.every(c => c.batch_id === 'batch-3')).toBe(true)
    const copyA1 = await service.from('ai_predictions').select('id').eq('target_type', 'shot').eq('target_id', shots.data![0]!.id).eq('field', 'timestamp_ms').single()
    expect(copyA1.data?.id).not.toBe(pA1)
    const res = await service.from('human_resolutions').select('field, kind, lead_time_ms, prediction_id').eq('target_type', 'shot').eq('target_id', newShot2).order('field')
    expect(res.data?.map(r => [r.field, r.kind, r.lead_time_ms])).toEqual([['hit_player_id', 'confirmed', 0], ['shot_type', 'corrected', 0], ['timestamp_ms', 'confirmed', 0]])
    expect(res.data?.find(r => r.field === 'shot_type')?.prediction_id).toBe(copies.data?.find(c => c.field === 'shot_type')?.id)

    // 候補の状態: 写し先に確定が付いた後も候補の行は残り、2 回目の一括確認は何も書かない (EDGE-005)
    const again = await userA.rpc('confirm_rally_drafts', { p_rally_id: rally2, p_lead_time_ms: 100 })
    expect(again.data).toBe(0)
    const after = await service.from('shots').select('id', { count: 'exact', head: true }).eq('rally_id', rally2)
    expect(after.count).toBe(2)
  })

  it('TC-ADL2-11: 補助項目 hit_slot は状態の導出に出ず、一括確認は例外にならず写しも確定も作らない (VAJ-4d #273、migration 20261227170000)', async () => {
    const rallyH = await createNthRally(5)
    const candH = '0aaaaaaa-1111-4111-8111-111111111111'
    const anchor = { rally_id: rallyH, shot_number: 1 }
    await insertPrediction(matchId, 'shot_candidate', candH, 'timestamp_ms', 7000, 0.9, 'batch-6', anchor)
    await insertPrediction(matchId, 'shot_candidate', candH, 'hit_player_id', p2, 0.7, 'batch-6', anchor)
    const slot = await insertPrediction(matchId, 'shot_candidate', candH, 'hit_slot', { top: 'nearR', candidates: [{ value: 'nearR', score: 0.7 }, { value: 'nearL', score: 0.3 }] }, 0.7, 'batch-6', anchor)

    const states = await userA.rpc('ai_draft_field_states', { p_match_id: matchId })
    expect(states.error).toBeNull()
    const ofCand = (states.data as Array<{ target_id: string, field: string }>).filter(r => r.target_id === candH).map(r => r.field).sort()
    expect(ofCand).toEqual(['hit_player_id', 'timestamp_ms']) // hit_slot は出ない

    const n = await userA.rpc('confirm_rally_drafts', { p_rally_id: rallyH, p_lead_time_ms: 1000 })
    expect(n.error).toBeNull()
    expect(n.data).toBe(2)
    const shot = await service.from('shots').select('id, hit_player_id, annotated_timestamp_ms').eq('rally_id', rallyH).single()
    expect(shot.data).toMatchObject({ hit_player_id: p2, annotated_timestamp_ms: 7000 })
    const copies = await service.from('ai_predictions').select('field').eq('target_type', 'shot').eq('target_id', shot.data!.id).order('field')
    expect(copies.data?.map(c => c.field)).toEqual(['hit_player_id', 'timestamp_ms']) // 補助項目は写さない
    const res = await service.from('human_resolutions').select('id').eq('prediction_id', slot)
    expect(res.data).toHaveLength(0)
    // 直接呼んでも例外にならない (列なし)
    const direct = await service.rpc('ai_draft_apply_current_value', { p_target_type: 'shot', p_target_id: shot.data!.id, p_field: 'hit_slot', p_value: 'nearR' })
    expect(direct.error).toBeNull()
  })

  it('TC-ADL2-12: 候補 6 打のうち 4 打目以降を候補単位で却下 (「ここから後は無い」) すると、一括確認で shot 行は 3 本だけ。却下は no_shot の負例で書き出される (ADL-7 #296、REQ-005 追補、AC-040)', async () => {
    const rally20 = await createNthRally(20)
    const cands = [1, 2, 3, 4, 5, 6].map(n => `0a${n}aaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa${n}`)
    const preds: Record<string, string[]> = {}
    for (const [i, c] of cands.entries()) {
      const n = i + 1
      preds[c] = [
        await insertPrediction(matchId, 'shot_candidate', c, 'timestamp_ms', n * 1000, 0.8, 'batch-7', { rally_id: rally20, shot_number: n }),
        await insertPrediction(matchId, 'shot_candidate', c, 'shot_type', 'smash', 0.6, 'batch-7', { rally_id: rally20, shot_number: n })
      ]
    }
    // 画面の rejectCandidateItems と同じ形: 4 打目以降の候補の全項目に rejected (lead_time は先頭だけ)
    const items = cands.slice(3).flatMap((c, ci) => preds[c]!.map((pid, fi) => ({
      prediction_id: pid, target_type: 'shot_candidate', target_id: c, field: fi === 0 ? 'timestamp_ms' : 'shot_type', kind: 'rejected', value: null, lead_time_ms: ci === 0 && fi === 0 ? 900 : 0
    })))
    const rej = await userA.rpc('resolve_ai_drafts', { p_match_id: matchId, p_items: items })
    expect(rej.error).toBeNull()

    const n = await userA.rpc('confirm_rally_drafts', { p_rally_id: rally20, p_lead_time_ms: 2000 })
    expect(n.error).toBeNull()
    expect(n.data).toBe(6) // 1〜3 打目 × 2 項目
    const shots = await service.from('shots').select('shot_number').eq('rally_id', rally20).is('deleted_at', null).order('shot_number')
    expect(shots.data?.map(r => r.shot_number)).toEqual([1, 2, 3])

    const { data } = await service.rpc('export_training_resolutions', { p_match_ids: [matchId] })
    const rows = (data ?? []) as Array<{ target_type: string, target_id: string, label: string | null, kind: string }>
    const noShot = rows.filter(r => r.target_type === 'shot_candidate' && cands.slice(3).includes(r.target_id))
    expect(noShot).toHaveLength(6)
    expect(noShot.every(r => r.kind === 'rejected' && r.label === 'no_shot')).toBe(true)
  })

  it('TC-ADL2-16: 一括確認に p_fields を渡すと、候補から shot 行は作られ全項目が写されるが、確定は p_fields の項目だけ。残りは draft で残り、p_fields 無しの 2 回目で確定する (ADL-21a #425、REQ-038、AC-043、migration 20261230150000)', async () => {
    const rally23 = await createNthRally(23)
    const c1 = '0d1aaaaa-aaaa-4aaa-8aaa-aaaaaaaaaad1'
    const c2 = '0d2aaaaa-aaaa-4aaa-8aaa-aaaaaaaaaad2'
    for (const [c, n] of [[c1, 1], [c2, 2]] as const) {
      await insertPrediction(matchId, 'shot_candidate', c, 'timestamp_ms', n * 1000, 0.8, 'batch-11', { rally_id: rally23, shot_number: n })
      await insertPrediction(matchId, 'shot_candidate', c, 'shot_type', 'smash', 0.6, 'batch-11', { rally_id: rally23, shot_number: n })
      await insertPrediction(matchId, 'shot_candidate', c, 'hit_player_id', p2, 0.7, 'batch-11', { rally_id: rally23, shot_number: n })
    }
    await insertPrediction(matchId, 'rally', rally23, 'end_ms', 3000, 0.5, 'batch-11')

    const first = await userA.rpc('confirm_rally_drafts', { p_rally_id: rally23, p_lead_time_ms: 4000, p_fields: ['timestamp_ms', 'end_ms'] })
    expect(first.error).toBeNull()
    expect(first.data).toBe(3) // timestamp_ms × 2 + end_ms
    const shots = await service.from('shots').select('id, shot_number, annotated_timestamp_ms, shot_type, hit_player_id').eq('rally_id', rally23).is('deleted_at', null).order('shot_number')
    expect(shots.data?.map(r => [r.shot_number, r.annotated_timestamp_ms, r.shot_type, r.hit_player_id])).toEqual([[1, 1000, null, null], [2, 2000, null, null]])
    const ids = (shots.data ?? []).map(r => r.id)
    const st = await service.rpc('ai_draft_field_states', { p_match_id: matchId })
    const onShots = ((st.data ?? []) as Array<{ target_type: string, target_id: string, field: string, state: string }>).filter(r => r.target_type === 'shot' && ids.includes(r.target_id))
    expect(onShots.filter(r => r.field === 'timestamp_ms').every(r => r.state === 'confirmed')).toBe(true)
    expect(onShots.filter(r => r.field !== 'timestamp_ms').map(r => r.state)).toEqual(['draft', 'draft', 'draft', 'draft']) // shot_type / hit_player_id × 2 は写されて未確認

    const second = await userA.rpc('confirm_rally_drafts', { p_rally_id: rally23, p_lead_time_ms: 100 })
    expect(second.error).toBeNull()
    expect(second.data).toBe(4) // 残りの shot_type / hit_player_id × 2 (時刻は二重に書かない)
    const after = await service.from('shots').select('shot_number, shot_type, hit_player_id').eq('rally_id', rally23).is('deleted_at', null).order('shot_number')
    expect(after.data?.every(r => r.shot_type === 'smash' && r.hit_player_id === p2)).toBe(true)
  })

  it('TC-ADL2-18: 軌跡のヒント (hint_ms だけの shot_candidate) は一括確認で行にならず、stats の shot_candidates にも数えない。却下は書ける (ML-16 #435、migration 20261231120000)', async () => {
    const rally25 = await createNthRally(25)
    const c1 = '0e1bbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1'
    const h1 = '0e1bbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2'
    const statsBase = await userA.rpc('stats_draft_unconfirmed', { p_match_id: matchId })
    expect(statsBase.error).toBeNull()
    await insertPrediction(matchId, 'shot_candidate', c1, 'timestamp_ms', 1000, 0.8, 'batch-13', { rally_id: rally25, shot_number: 1 })
    const hp = await insertPrediction(matchId, 'shot_candidate', h1, 'hint_ms', 1800, 0.2, 'batch-13', { rally_id: rally25, shot_number: 101 })
    const statsBefore = await userA.rpc('stats_draft_unconfirmed', { p_match_id: matchId })
    expect(statsBefore.error).toBeNull()
    // 候補 c1 (timestamp_ms) は 1 件増え、ヒント h1 (hint_ms だけ) は数えない
    const base = (statsBase.data as Array<{ shot_candidates: number }>)[0]!.shot_candidates
    const before = (statsBefore.data as Array<{ shot_candidates: number }>)[0]!.shot_candidates
    expect(before - base).toBe(1)
    const mat = await userA.rpc('confirm_rally_drafts', { p_rally_id: rally25, p_lead_time_ms: 0, p_fields: [] })
    expect(mat.error).toBeNull()
    const rows = await service.from('shots').select('id, shot_number').eq('rally_id', rally25).is('deleted_at', null)
    expect(rows.data!.map(r => r.shot_number)).toEqual([1]) // ヒントの 101 番は作られない
    const states = await userA.rpc('ai_draft_field_states', { p_match_id: matchId })
    const hintState = (states.data as Array<{ target_id: string, field: string, state: string }>).find(r => r.target_id === h1)
    expect(hintState).toMatchObject({ field: 'hint_ms', state: 'draft' })
    const statsAfter = await userA.rpc('stats_draft_unconfirmed', { p_match_id: matchId })
    expect(statsAfter.error).toBeNull()
    const after = (statsAfter.data as Array<{ shot_candidates: number }>)[0]!.shot_candidates
    expect(after - base).toBeLessThanOrEqual(1) // 行にしてもヒントは数えない (写しだけの候補 c1 を数えるかは stats の既存の挙動に任せる)
    const rej = await userA.rpc('resolve_ai_drafts', { p_match_id: matchId, p_items: [{ prediction_id: hp, target_type: 'shot_candidate', target_id: h1, field: 'hint_ms', kind: 'rejected', value: null, lead_time_ms: 0 }] })
    expect(rej.error).toBeNull()
  })

  it('TC-ADL2-17: 候補の宛先は写しで辿る。打順を振り直して手でショットを足した後の一括確認は、写し済みの候補を別の行に写し直さず行も増やさない。写し先が論理削除なら行を作り直さない (ADL-22 #432、REQ-037、migration 20261230200000)', async () => {
    const rally24 = await createNthRally(24)
    const c1 = '0e1aaaaa-aaaa-4aaa-8aaa-aaaaaaaaaae1'
    const c2 = '0e2aaaaa-aaaa-4aaa-8aaa-aaaaaaaaaae2'
    for (const [c, n] of [[c1, 1], [c2, 2]] as const) {
      await insertPrediction(matchId, 'shot_candidate', c, 'timestamp_ms', n * 1000, 0.8, 'batch-12', { rally_id: rally24, shot_number: n })
      await insertPrediction(matchId, 'shot_candidate', c, 'shot_type', 'smash', 0.6, 'batch-12', { rally_id: rally24, shot_number: n })
    }
    // 段 2 の「足す」の前段: p_fields = [] で候補を行にするだけ (写しは付くが何も確定しない)
    const mat = await userA.rpc('confirm_rally_drafts', { p_rally_id: rally24, p_lead_time_ms: 0, p_fields: [] })
    expect(mat.error).toBeNull()
    expect(mat.data).toBe(0)
    const rows = await service.from('shots').select('id, shot_number, annotated_timestamp_ms').eq('rally_id', rally24).is('deleted_at', null).order('shot_number')
    expect(rows.data?.map(r => [r.shot_number, r.annotated_timestamp_ms])).toEqual([[1, null], [2, null]])
    const [shot1, shot2] = rows.data!.map(r => r.id as string)

    // 1 打目と 2 打目の間に手でショットを足す: 2 打目を 3 番に振り直し、2 番に手動の行 (prediction_id = null の corrected)
    const mv = await service.from('shots').update({ shot_number: 3 }).eq('id', shot2!)
    expect(mv.error).toBeNull()
    const manual = await service.from('shots').insert({ rally_id: rally24, shot_number: 2, video_timestamp_ms: 1500 }).select('id').single()
    expect(manual.error).toBeNull()
    const manualId = manual.data!.id as string
    const res = await userA.rpc('resolve_ai_drafts', { p_match_id: matchId, p_items: [{ prediction_id: null, target_type: 'shot', target_id: manualId, field: 'timestamp_ms', kind: 'corrected', value: 1500, lead_time_ms: 0 }] })
    expect(res.error).toBeNull()

    // 一括確認: 候補 c2 (anchor 2) は 2 番の手動の行ではなく、写し先 (いまは 3 番) に確定する。行は増えない
    const n = await userA.rpc('confirm_rally_drafts', { p_rally_id: rally24, p_lead_time_ms: 100 })
    expect(n.error).toBeNull()
    expect(n.data).toBe(4) // c1 / c2 の timestamp_ms + shot_type
    const after = await service.from('shots').select('id, shot_number, annotated_timestamp_ms, shot_type').eq('rally_id', rally24).is('deleted_at', null).order('shot_number')
    expect(after.data?.map(r => [r.shot_number, r.annotated_timestamp_ms, r.shot_type])).toEqual([[1, 1000, 'smash'], [2, 1500, null], [3, 2000, 'smash']])
    expect(after.data![2]!.id).toBe(shot2)
    const manualPreds = await service.from('ai_predictions').select('id', { count: 'exact', head: true }).eq('target_type', 'shot').eq('target_id', manualId)
    expect(manualPreds.count).toBe(0) // 手動の行には何も写されない

    // 写し先を論理削除しても、候補は行を作り直さない (人が消したショット)
    const del = await service.from('shots').update({ deleted_at: new Date().toISOString() }).eq('id', shot1!)
    expect(del.error).toBeNull()
    const again = await userA.rpc('confirm_rally_drafts', { p_rally_id: rally24, p_lead_time_ms: 100 })
    expect(again.error).toBeNull()
    expect(again.data).toBe(0)
    const live = await service.from('shots').select('shot_number').eq('rally_id', rally24).is('deleted_at', null).order('shot_number')
    expect(live.data?.map(r => r.shot_number)).toEqual([2, 3])
  })

  it('TC-ADL2-15: 却下した候補に新しい版が新しい項目 (shot_type) を足しても、候補の全項目が rejected のままで、一括確認は行を作らない (ADL-20 #421、migration 20261230120000)', async () => {
    const rally22 = await createNthRally(22)
    const keep = '0c1aaaaa-aaaa-4aaa-8aaa-aaaaaaaaaac1'
    const gone = '0c2aaaaa-aaaa-4aaa-8aaa-aaaaaaaaaac2'
    await insertPrediction(matchId, 'shot_candidate', keep, 'timestamp_ms', 1000, 0.8, 'batch-9', { rally_id: rally22, shot_number: 1 })
    const t2 = await insertPrediction(matchId, 'shot_candidate', gone, 'timestamp_ms', 2000, 0.8, 'batch-9', { rally_id: rally22, shot_number: 2 })
    const h2 = await insertPrediction(matchId, 'shot_candidate', gone, 'hit_player_id', p2, 0.7, 'batch-9', { rally_id: rally22, shot_number: 2 })
    // 画面の rejectCandidateItems: そのとき存在した 2 項目に rejected
    const rej = await userA.rpc('resolve_ai_drafts', { p_match_id: matchId, p_items: [
      { prediction_id: t2, target_type: 'shot_candidate', target_id: gone, field: 'timestamp_ms', kind: 'rejected', value: null, lead_time_ms: 500 },
      { prediction_id: h2, target_type: 'shot_candidate', target_id: gone, field: 'hit_player_id', kind: 'rejected', value: null, lead_time_ms: 0 }
    ] })
    expect(rej.error).toBeNull()
    // 新しい版: 同じ候補に timestamp_ms (同じ項目) と shot_type (新しい項目) が積まれる
    await insertPrediction(matchId, 'shot_candidate', gone, 'timestamp_ms', 2050, 0.9, 'batch-10', { rally_id: rally22, shot_number: 2 })
    await insertPrediction(matchId, 'shot_candidate', gone, 'shot_type', { top: 'drive', candidates: [{ value: 'drive', score: 0.7 }] }, 0.7, 'batch-10', { rally_id: rally22, shot_number: 2 })

    const st = await service.rpc('ai_draft_field_states', { p_match_id: matchId })
    const goneRows = ((st.data ?? []) as Array<{ target_id: string, field: string, state: string, resolution_kind: string | null }>).filter(r => r.target_id === gone)
    expect(goneRows.map(r => [r.field, r.state, r.resolution_kind]).sort()).toEqual([['hit_player_id', 'rejected', 'rejected'], ['shot_type', 'rejected', 'rejected'], ['timestamp_ms', 'rejected', 'rejected']])

    const n = await userA.rpc('confirm_rally_drafts', { p_rally_id: rally22, p_lead_time_ms: 1000 })
    expect(n.error).toBeNull()
    expect(n.data).toBe(1) // keep の timestamp_ms だけ
    const shots = await service.from('shots').select('shot_number').eq('rally_id', rally22).is('deleted_at', null).order('shot_number')
    expect(shots.data?.map(r => r.shot_number)).toEqual([1])
  })

  it('TC-ADL2-14: 確定後に論理削除された shot の判断は、学習用・評価用の書き出しに出ない (ADL-7 #296、REQ-020 追補、AC-041、migration 20261228170000)', async () => {
    const rally21 = await createNthRally(21)
    const c1 = '0b1bbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1'
    const c2 = '0b2bbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2'
    await insertPrediction(matchId, 'shot_candidate', c1, 'timestamp_ms', 1000, 0.9, 'batch-8', { rally_id: rally21, shot_number: 1 })
    await insertPrediction(matchId, 'shot_candidate', c2, 'timestamp_ms', 2000, 0.9, 'batch-8', { rally_id: rally21, shot_number: 2 })
    const n = await userA.rpc('confirm_rally_drafts', { p_rally_id: rally21, p_lead_time_ms: 1000 })
    expect(n.data).toBe(2)
    const shots = await service.from('shots').select('id, shot_number').eq('rally_id', rally21).order('shot_number')
    const kept = shots.data![0]!.id as string
    const removed = shots.data![1]!.id as string

    const before = await service.rpc('export_training_resolutions', { p_match_ids: [matchId] })
    const ids = (rows: unknown) => new Set(((rows ?? []) as Array<{ shot_id: string | null }>).map(r => r.shot_id).filter(Boolean))
    expect(ids(before.data).has(removed)).toBe(true)

    // 種別パスなどで 2 打目を削除 (論理削除)
    const del = await service.from('shots').update({ deleted_at: new Date().toISOString() }).eq('id', removed)
    expect(del.error).toBeNull()
    const after = await service.rpc('export_training_resolutions', { p_match_ids: [matchId] })
    expect(ids(after.data).has(kept)).toBe(true)
    expect(ids(after.data).has(removed)).toBe(false)
  })

  it('TC-ADL2-09: 一括却下は shot_candidate を候補単位で rejected にして行を作らない。rallies の NOT NULL 列への却下は拒まれる (REQ-003 / 005)。label は no_shot / wrong_value (REQ-027)', async () => {
    const rally3 = await createNthRally(3)
    const candD = '0fffffff-ffff-4fff-8fff-ffffffffffff'
    await insertPrediction(matchId, 'shot_candidate', candD, 'timestamp_ms', 5000, 0.4, 'batch-4', { rally_id: rally3, shot_number: 1 })
    await insertPrediction(matchId, 'shot_candidate', candD, 'shot_type', 'smash', 0.3, 'batch-4', { rally_id: rally3, shot_number: 1 })
    const pServing = await insertPrediction(matchId, 'rally', rally3, 'serving_team', 'B', 0.9, 'batch-4')

    const n = await userA.rpc('reject_rally_drafts', { p_rally_id: rally3, p_lead_time_ms: 700 })
    expect(n.error).toBeNull()
    expect(n.data).toBe(2) // 候補 D の 2 項目だけ。rally の serving_team (NOT NULL 列) は却下の対象外
    const { count } = await service.from('shots').select('id', { count: 'exact', head: true }).eq('rally_id', rally3)
    expect(count).toBe(0)
    const states = await userA.rpc('ai_draft_field_states', { p_match_id: matchId })
    const st = states.data as Array<{ target_id: string, field: string, state: string }>
    expect(st.find(x => x.target_id === candD && x.field === 'shot_type')?.state).toBe('rejected')
    expect(st.find(x => x.target_id === rally3 && x.field === 'serving_team')?.state).toBe('draft')

    // 値の項目 (NOT NULL 列) に却下を書こうとすると拒まれる
    const bad = await userA.rpc('resolve_ai_drafts', {
      p_match_id: matchId,
      p_items: [{ prediction_id: pServing, target_type: 'rally', target_id: rally3, field: 'serving_team', kind: 'rejected', value: null, lead_time_ms: 1 }]
    })
    expect(bad.error?.message).toContain('rejected is not allowed')

    // 書き出しの label: 候補の却下 = no_shot (rally_id は anchor から)、値の項目の却下 (TC-03 の shot2.hit) = wrong_value
    const { data } = await service.rpc('export_training_resolutions', { p_match_ids: [matchId] })
    const rows = data as Array<Record<string, unknown>>
    const noShot = rows.filter(r => r.target_type === 'shot_candidate' && r.target_id === candD)
    expect(noShot).toHaveLength(2)
    expect(noShot.every(r => r.label === 'no_shot' && r.rally_id === rally3 && r.set_number === 1)).toBe(true)
    expect(rows.find(r => r.target_type === 'shot' && r.field === 'hit' && r.kind === 'rejected')?.label).toBe('wrong_value')
    expect(rows.find(r => r.target_type === 'shot' && r.kind === 'corrected')?.label).toBeNull()
  })

  it('TC-ADL2-12: 同じ対象・項目に新しい batch の予測を取り込んでも、人の判断は引き継がれて未確認に戻らない (ADL-11 #320、migration 20261227230000)', async () => {
    const rally12 = await createNthRally(12)
    const old1 = await insertPrediction(matchId, 'rally', rally12, 'start_ms', 300000, 0.9, 'batch-old')
    const old2 = await insertPrediction(matchId, 'rally', rally12, 'serving_team', 'A', 0.8, 'batch-old')
    const { error } = await userA.rpc('resolve_ai_drafts', {
      p_match_id: matchId,
      p_items: [
        { prediction_id: old1, target_type: 'rally', target_id: rally12, field: 'start_ms', kind: 'corrected', value: 300500, lead_time_ms: 100 },
        { prediction_id: old2, target_type: 'rally', target_id: rally12, field: 'serving_team', kind: 'confirmed', value: 'A', lead_time_ms: 100 }
      ]
    })
    expect(error).toBeNull()
    // 下書きの再実行を模して、同じ対象・項目に新しい batch の予測を追記する (値は変わっている)
    const new1 = await insertPrediction(matchId, 'rally', rally12, 'start_ms', 300200, 0.95, 'batch-new')
    const new2 = await insertPrediction(matchId, 'rally', rally12, 'serving_team', 'B', 0.7, 'batch-new')
    const states = await userA.rpc('ai_draft_field_states', { p_match_id: matchId })
    expect(states.error).toBeNull()
    type Row = { target_id: string, field: string, state: string, prediction_id: string, predicted_value: unknown, resolved_value: unknown }
    const rows = (states.data as Row[]).filter(x => x.target_id === rally12)
    const byField = Object.fromEntries(rows.map(x => [x.field, x]))
    // 最新の予測は新しい batch のもの、状態と値は人の判断のまま
    expect(byField.start_ms).toMatchObject({ state: 'corrected', prediction_id: new1, predicted_value: 300200, resolved_value: 300500 })
    expect(byField.serving_team).toMatchObject({ state: 'confirmed', prediction_id: new2, predicted_value: 'B', resolved_value: 'A' })
  })

  it('TC-ADL2-13: ラリーの終了時刻 (end_ms) の訂正は rallies.video_end_timestamp_ms に入り、評価用の書き出しの現在値になる (ADL-19 #371、migration 20261228150000)', async () => {
    const users = inject('users')
    const rally13 = await createNthRally(13)
    const pe = await insertPrediction(matchId, 'rally', rally13, 'end_ms', 400000, 0.5)
    const { error } = await userA.rpc('resolve_ai_drafts', {
      p_match_id: matchId,
      p_items: [{ prediction_id: pe, target_type: 'rally', target_id: rally13, field: 'end_ms', kind: 'corrected', value: 400700, lead_time_ms: 900 }]
    })
    expect(error).toBeNull()
    const r = await service.from('rallies').select('video_end_timestamp_ms').eq('id', rally13).single()
    expect(r.data?.video_end_timestamp_ms).toBe(400700)

    // 評価用の書き出し: 確定のある end_ms の現在値は列の値 (TC-06 の start_ms と同じ形)
    const ee = await insertPrediction(evalMatchId, 'rally', evalRallyId, 'end_ms', 20000, 0.5, 'batch-eval')
    await service.from('human_resolutions').insert({ prediction_id: ee, match_id: evalMatchId, target_type: 'rally', target_id: evalRallyId, field: 'end_ms', value: 20400, kind: 'corrected', user_id: users.userA.id })
    await service.from('rallies').update({ video_end_timestamp_ms: 20400 }).eq('id', evalRallyId)
    const { data } = await service.rpc('export_eval_current_values', { p_match_ids: [evalMatchId] })
    const row = (data as Array<Record<string, unknown>>).find(x => x.field === 'end_ms')
    expect(row).toMatchObject({ target_type: 'rally', rally_id: evalRallyId, current_value: 20400 })
  })
})
