/**
 * SSA-2 (#117): 候補の確定・却下・取り消しの保存 (persist.ts) の統合テスト — dev DB
 *
 * 実行コマンド: pnpm test:integration
 * 【テスト方針】
 * - service_role で Group / 試合 / セット / 立ち位置と候補 (importCandidates) を用意し、**利用者 A (メンバー) の権限**で保存する
 *   (RLS: rallies / shots の INSERT、ai_draft_copy_prediction の写し、resolve_ai_drafts の追記)
 * - TC-007-01 / 02 (rally と 1 打目、input_source)、TC-005-01 (直前ラリーの得点者)、TC-011-01 / 02 / 03 (判断の行と label)、
 *   TC-ADL8-01 (候補の判断の行に作ったラリーの id、ADL-8 #303)、
 *   TC-106-01 (レット)、TC-010-01 (取り消し → 候補が再提示される)。境界値と分岐だけ
 */
import { describe, it, expect, beforeAll, afterAll, inject } from 'vitest'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { createGroupForUserB, createPlayer, createMatch, cleanupUserBData } from '../helpers/rls-fixtures'
import { importCandidates } from '../../../app/utils/serve-assist/import-candidates.ts'
import { persistServeDecision, persistReject, undoServe, loadReviewSource } from '../../../app/utils/serve-assist/persist.ts'
import { buildCandidateQueue, nextCandidate, type ReviewCandidate } from '../../../app/utils/serve-assist/queue.ts'
import { stateForNextRally } from '../../../app/utils/serve-assist/decision.ts'
import { createInitialState } from '../../../app/utils/rule-engine/create-initial-state.ts'
import type { Database } from '../../../app/types/supabase'
import type { GameState } from '../../../app/utils/rule-engine/types.ts'
import type { CandidateMeta } from '../../../app/utils/serve-assist/to-draft-json.ts'

const url = process.env.NUXT_PUBLIC_SUPABASE_URL
const anonKey = process.env.NUXT_PUBLIC_SUPABASE_KEY
const serviceRoleKey = process.env.NUXT_SUPABASE_SECRET_KEY
const skip = !url || !anonKey || !serviceRoleKey

describe.skipIf(skip)('ラリー確認の保存 (persistServeDecision / persistReject / undoServe): SSA-2', () => {
  let service: SupabaseClient<Database>
  let userA: SupabaseClient<Database>
  let groupId: string
  let matchId: string
  let setId: string
  let players: string[]
  let s0: GameState
  let queue: ReviewCandidate[]

  // 手前 A。候補 1 = A 右 (nearR)、候補 2 = A 左 (nearL、A が取った後の予測どおり)、候補 3 = B 左 (farR)、候補 4 = 余分
  const file = {
    version: 1,
    source: { video_sha256: 'rev', fps: 30, duration_ms: 600_000, model_version: 'serve-v3' },
    camera_near_team: 'A',
    candidates: [
      { t_ms: 10_000, tier: 'normal', score: 0.9, server_slot: 'nearR' },
      { t_ms: 30_000, tier: 'normal', score: 0.9, server_slot: 'nearL' },
      { t_ms: 50_000, tier: 'normal', score: 0.9, server_slot: 'farR' },
      { t_ms: 70_000, tier: 'normal', score: 0.5, server_slot: 'nearL' }
    ]
  }

  async function reloadQueue(): Promise<ReviewCandidate[]> {
    const src = await loadReviewSource(userA, matchId)
    const live = await userA.from('rallies').select('id').eq('set_id', setId).is('deleted_at', null)
    return buildCandidateQueue({ states: src.states, meta: (src.latestImport?.candidates as unknown as CandidateMeta[]) ?? null, copies: src.copies, liveRallyIds: (live.data ?? []).map(r => r.id) })
  }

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
    const imp = await importCandidates(service, { matchId, batchId: 'job-ssa-2', file })
    expect(imp.ok).toBe(true)

    userA = createClient<Database>(url!, anonKey!, { auth: { autoRefreshToken: false, persistSession: false } })
    await userA.auth.signInWithPassword({ email: users.userA.email, password: users.userA.password })
    queue = await reloadQueue()
  }, 60_000)

  afterAll(async () => {
    await userA?.auth.signOut()
    if (groupId) await cleanupUserBData(service, groupId)
  }, 60_000)

  let rally1: { rallyId: string, shotId: string }
  let rally2: { rallyId: string, shotId: string }
  let s1: GameState

  it('TC-007-01 / TC-109-01 / TC-011-01: セットの最初の候補を既定のまま確定 → rally 1 (A 右) と 1 打目 (ai)、候補 2 項目 + 写し 3 項目が confirmed', async () => {
    const c1 = nextCandidate(queue, null)!
    expect(c1.startMs).toBe(10_000)
    const r = await persistServeDecision(userA, {
      matchId, setId, rallyNumber: 1, candidate: c1,
      decision: { kind: 'confirm', timeMs: 10_000, playbackMs: 10_000, servingTeam: 'A', override: false },
      state: s0, cameraNearTeam: 'A', offsetMs: null, prevRallyId: null, prevPointWinner: null, overrideType: null, leadTimeMs: 3_000
    })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    rally1 = r.data
    expect(r.data.resolutionIds).toHaveLength(5)

    const rally = await userA.from('rallies').select('serving_team, server_position, server_player_id, video_start_timestamp_ms, is_let, point_winner').eq('id', r.data.rallyId).single()
    expect(rally.data).toEqual({ serving_team: 'A', server_position: 'right', server_player_id: players[0], video_start_timestamp_ms: 10_000, is_let: false, point_winner: null })
    const shot = await userA.from('shots').select('shot_number, video_timestamp_ms, input_source, hit_player_id').eq('rally_id', r.data.rallyId)
    expect(shot.data).toEqual([{ shot_number: 1, video_timestamp_ms: 10_000, input_source: 'ai', hit_player_id: players[0] }])

    const copies = await userA.from('ai_predictions').select('field, value, source_prediction_id').eq('target_type', 'rally').eq('target_id', r.data.rallyId).order('field')
    expect(copies.data!.map(p => [p.field, p.value])).toEqual([['server_position', 'right'], ['serving_team', 'A'], ['start_ms', 10_000]])
    expect(copies.data!.every(p => [c1.startPredictionId, c1.slotPredictionId].includes(p.source_prediction_id!))).toBe(true)
    const res = await userA.from('human_resolutions').select('target_type, field, kind, lead_time_ms').eq('match_id', matchId).order('target_type')
    expect(res.data!.map(x => [x.target_type, x.field, x.kind, x.lead_time_ms]).sort()).toEqual([
      ['rally', 'server_position', 'confirmed', 0], ['rally', 'serving_team', 'confirmed', 0], ['rally', 'start_ms', 'confirmed', 0],
      ['rally_candidate', 'server_slot', 'confirmed', 3_000], ['rally_candidate', 'start_ms', 'confirmed', 3_000]
    ].sort())

    queue = await reloadQueue()
    expect(queue.find(c => c.id === c1.id)).toMatchObject({ status: 'confirmed', rallyId: r.data.rallyId })
  })

  it('TC-005-01 / TC-007-02 / TC-011-02: 候補 2 を A のまま、時刻を 100 ms 戻して確定 → ラリー 1 の得点者 A、ラリー 2 は A の左、1 打目は manual、start_ms は corrected', async () => {
    const c2 = nextCandidate(queue, 10_000)!
    expect(c2.startMs).toBe(30_000)
    s1 = stateForNextRally(s0, { isLet: false, pointWinner: null }, 'A')
    expect(s1).toMatchObject({ servingTeam: 'A', serverPosition: 'left', server: players[0] })
    const r = await persistServeDecision(userA, {
      matchId, setId, rallyNumber: 2, candidate: c2,
      decision: { kind: 'confirm', timeMs: 29_900, playbackMs: 29_900, servingTeam: 'A', override: false },
      state: s1, cameraNearTeam: 'A', offsetMs: null, prevRallyId: rally1.rallyId, prevPointWinner: 'A', overrideType: null, leadTimeMs: 2_000
    })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    rally2 = r.data
    const prev = await userA.from('rallies').select('point_winner, is_point_confirmed').eq('id', rally1.rallyId).single()
    expect(prev.data).toEqual({ point_winner: 'A', is_point_confirmed: true })
    const shot = await userA.from('shots').select('input_source, video_timestamp_ms').eq('rally_id', r.data.rallyId).single()
    expect(shot.data).toEqual({ input_source: 'manual', video_timestamp_ms: 29_900 })
    const res = await userA.from('human_resolutions').select('target_type, field, kind, value').eq('match_id', matchId).eq('target_id', c2.id)
    expect(res.data!.find(x => x.field === 'start_ms')).toMatchObject({ kind: 'corrected', value: 29_900 })
    expect(res.data!.find(x => x.field === 'server_slot')).toMatchObject({ kind: 'confirmed', value: 'nearL' })
  })

  it('TC-011-03 / TC-105-01: 「サーブではない」→ ラリーは増えず、候補は rejected で再提示されない。学習用の書き出しに負例 (not_serve) として現れる', async () => {
    const c4 = queue.find(c => c.startMs === 70_000)!
    const r = await persistReject(userA, { matchId, candidate: c4, leadTimeMs: 800 })
    expect(r.ok && r.data).toHaveLength(2)
    queue = await reloadQueue()
    expect(queue.find(c => c.id === c4.id)!.status).toBe('rejected')
    expect(nextCandidate(queue, 50_000)).toBeNull()
    const { count } = await userA.from('rallies').select('id', { count: 'exact', head: true }).eq('set_id', setId)
    expect(count).toBe(2)
    const exp = await service.rpc('export_training_resolutions', { p_match_ids: [matchId] })
    const neg = (exp.data ?? []).filter(x => x.target_id === c4.id)
    expect(neg.map(x => x.label)).toEqual(['not_serve', 'not_serve'])
    expect((exp.data ?? []).find(x => x.target_type === 'rally_candidate' && x.kind === 'confirmed')?.label).toBe('serve')
    // TC-ADL8-01: 候補の行にも作ったラリーの id と set_number が付く (写しの逆引き、migration 20261228120000)。却下は NULL のまま
    const cand = (exp.data ?? []).filter(x => x.target_type === 'rally_candidate')
    const c1Rows = cand.filter(x => x.rally_id === rally1.rallyId)
    expect(c1Rows.map(x => [x.field, x.kind, x.set_number]).sort()).toEqual([['server_slot', 'confirmed', 1], ['start_ms', 'confirmed', 1]])
    expect(cand.filter(x => x.rally_id === rally2.rallyId).map(x => [x.field, x.kind]).sort()).toEqual([['server_slot', 'confirmed'], ['start_ms', 'corrected']])
    expect(neg.every(x => x.rally_id === null)).toBe(true)
  })

  it('TC-106-01: レットとして確定 → is_let = true・point_winner = NULL のラリーができ、直前ラリーの得点者は書かない', async () => {
    const c3 = nextCandidate(queue, 29_900)!
    expect(c3.startMs).toBe(50_000)
    // レットは直前の得点者を決めない (prevPointWinner = null) ので状態は s1 のまま
    const r = await persistServeDecision(userA, {
      matchId, setId, rallyNumber: 3, candidate: c3,
      decision: { kind: 'let', timeMs: 50_000, playbackMs: 50_000, servingTeam: s1.servingTeam, override: false },
      state: s1, cameraNearTeam: 'A', offsetMs: null, prevRallyId: rally2.rallyId, prevPointWinner: null, overrideType: null, leadTimeMs: 100
    })
    // 失敗したときに step と error が CI のログに出るように
    expect(r.ok ? 'ok' : `${r.step}: ${JSON.stringify(r.error)}`).toBe('ok')
    if (!r.ok) return
    const rally = await userA.from('rallies').select('is_let, point_winner, is_point_confirmed, serving_team').eq('id', r.data.rallyId).single()
    expect(rally.data).toEqual({ is_let: true, point_winner: null, is_point_confirmed: true, serving_team: 'A' })
    const prev = await userA.from('rallies').select('point_winner').eq('id', rally2.rallyId).single()
    expect(prev.data!.point_winner).toBeNull()
    // 片付け: 取り消しで消す (TC-010 の対象は rally 2)
    const u = await undoServe(userA, { matchId, rallyId: r.data.rallyId, shotId: r.data.shotId, overrideId: null, prevRallyId: null, candidate: { id: c3.id, startPredictionId: c3.startPredictionId, slotPredictionId: c3.slotPredictionId } })
    expect(u.ok).toBe(true)
  })

  it('TC-010-01: 取り消し → rally 2 と shot が物理削除され、ラリー 1 の得点者が外れ、候補 2 が再提示される', async () => {
    const c2Before = queue.find(c => c.startMs === 30_000)!
    const u = await undoServe(userA, { matchId, rallyId: rally2.rallyId, shotId: rally2.shotId, overrideId: null, prevRallyId: rally1.rallyId, candidate: { id: c2Before.id, startPredictionId: c2Before.startPredictionId, slotPredictionId: c2Before.slotPredictionId } })
    expect(u.ok).toBe(true)
    // ADL-5 (#177): 判断に void が 5 行 (候補 2 + 写し 3) 追記され、候補の項目は draft に戻り、学習用の書き出しからラリー 2 の判断が消える
    const voids = await userA.from('human_resolutions').select('target_type, field, prediction_id').eq('match_id', matchId).eq('kind', 'void').in('target_id', [rally2.rallyId, c2Before.id]) // TC-106-01 の片付け (ラリー 3 の void) は数えない
    expect(voids.data!.map(v => [v.target_type, v.field]).sort()).toEqual([['rally', 'server_position'], ['rally', 'serving_team'], ['rally', 'start_ms'], ['rally_candidate', 'server_slot'], ['rally_candidate', 'start_ms']].sort())
    expect(voids.data!.every(v => v.prediction_id !== null)).toBe(true)
    const states = await userA.rpc('ai_draft_field_states', { p_match_id: matchId })
    expect(states.data!.filter(f => f.target_id === c2Before.id).map(f => [f.field, f.state, f.resolution_id])).toEqual(expect.arrayContaining([['start_ms', 'draft', null], ['server_slot', 'draft', null]]))
    const exported = await service.rpc('export_training_resolutions', { p_match_ids: [matchId] })
    expect(exported.error).toBeNull()
    expect(exported.data!.some(r => r.kind === 'void')).toBe(false)
    expect(exported.data!.some(r => r.target_id === c2Before.id || r.target_id === rally2.rallyId)).toBe(false)
    expect(exported.data!.some(r => r.target_id === rally1.rallyId)).toBe(true) // ラリー 1 の判断は残る
    const gone = await userA.from('rallies').select('id').eq('id', rally2.rallyId)
    expect(gone.data).toEqual([])
    const shots = await userA.from('shots').select('id').eq('rally_id', rally2.rallyId)
    expect(shots.data).toEqual([])
    const prev = await userA.from('rallies').select('point_winner, is_point_confirmed').eq('id', rally1.rallyId).single()
    expect(prev.data).toEqual({ point_winner: null, is_point_confirmed: false })
    queue = await reloadQueue()
    const c2 = nextCandidate(queue, 10_000)!
    expect(c2.startMs).toBe(30_000)
    expect(c2.status).toBe('open')
    // 却下済みの候補はそのまま
    expect(queue.find(c => c.startMs === 70_000)!.status).toBe('rejected')
  })
})
