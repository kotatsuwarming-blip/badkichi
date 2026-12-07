/**
 * SSA-1 (#116): 候補ファイルの取り込み (importCandidates) と修正量の RPC の統合テスト — dev DB
 *
 * 実行コマンド: pnpm test:integration
 * 【テスト方針】
 * - service_role で Group / 試合を用意し、候補ファイルを取り込む → ai_predictions (rally_candidate) と rally_candidate_imports を見る
 * - 冪等 (同じジョブ ID)、未知の版の拒否、修正量の記憶 (メンバー) と拒否 (非メンバー)。境界値と分岐だけ (TC-001-01 / 02 / E01 / E02、TC-113-02 / 03)
 */
import { describe, it, expect, beforeAll, afterAll, inject } from 'vitest'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { createGroupForUserB, createPlayer, createMatch, cleanupUserBData } from '../helpers/rls-fixtures'
// vitest.integration.config.ts には `~` の別名が無いので相対で読む
import { importCandidates } from '../../../app/utils/serve-assist/import-candidates.ts'
import { candidateId } from '../../../app/utils/ai-draft/import-plan.ts'

const url = process.env.NUXT_PUBLIC_SUPABASE_URL
const anonKey = process.env.NUXT_PUBLIC_SUPABASE_KEY
const serviceRoleKey = process.env.NUXT_SUPABASE_SECRET_KEY
const skip = !url || !anonKey || !serviceRoleKey

describe.skipIf(skip)('サーブ候補ファイルの取り込み (importCandidates): SSA-1', () => {
  let service: SupabaseClient
  let groupId: string
  let matchId: string

  const fileV1 = {
    version: 1,
    source: { video_sha256: 'abc', fps: 30, duration_ms: 2_658_633, model_version: 'serve-v3' },
    camera_near_team: 'A',
    candidates: [
      { t_ms: 155_770, tier: 'normal', score: 0.93, src: 'hit+clf', server_slot: 'nearR', slot_probs: { nearL: 0.02, nearR: 0.95, farL: 0.01, farR: 0.02 }, rally_end_hint_ms: 164_250 },
      { t_ms: 156_300, tier: 'normal', score: 0.60, src: 'clf', server_slot: 'nearR' }, // ±1 秒 → low (EDGE-002)
      { t_ms: 170_100, tier: 'low', score: 0.41, src: 'clf', server_slot: 'farL' },
      { t_ms: 2_700_000, tier: 'normal', score: 0.80, server_slot: 'farR' } // 長さ超え → 無視 (EDGE-001)
    ]
  }

  beforeAll(async () => {
    const { userA } = inject('users')
    service = createClient(url!, serviceRoleKey!, { auth: { autoRefreshToken: false, persistSession: false } })
    groupId = await createGroupForUserB(service, userA.id)
    const ps = await Promise.all([1, 2, 3, 4].map(() => createPlayer(service, groupId)))
    matchId = await createMatch(service, groupId, [ps[0]!, ps[1]!, ps[2]!, ps[3]!])
  }, 60_000)

  afterAll(async () => {
    if (groupId) await cleanupUserBData(service, groupId)
  }, 60_000)

  it('TC-001-01 / E01 / E02: 候補が rally_candidate として追記され、台帳に件数と付帯情報が残る。同じジョブ ID の再取り込みは増えない', async () => {
    const r = await importCandidates(service, { matchId, batchId: 'job-ssa-1', file: fileV1 })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.status).toBe('imported')
    expect(r.counts).toEqual({ normal: 1, low: 2, skipped: 1 })
    expect(r.skipped[0]!.index).toBe(3)
    expect(r.predictions).toBe(6) // 3 候補 × 2 項目

    const preds = await service.from('ai_predictions').select('target_type, target_id, field, value, score, ai_model_version').eq('match_id', matchId).eq('batch_id', 'job-ssa-1').order('field')
    expect(preds.data).toHaveLength(6)
    expect(preds.data!.every(p => p.target_type === 'rally_candidate' && p.ai_model_version === 'serve-v3')).toBe(true)
    const c0 = candidateId('job-ssa-1', 0)
    const rows0 = preds.data!.filter(p => p.target_id === c0)
    expect(rows0.map(p => p.field).sort()).toEqual(['server_slot', 'start_ms'])
    expect(rows0.find(p => p.field === 'start_ms')).toMatchObject({ value: 155_770, score: 0.93 })
    expect((rows0.find(p => p.field === 'server_slot')!.value as { top: string }).top).toBe('nearR')

    const imp = await service.from('rally_candidate_imports').select('*').eq('batch_id', 'job-ssa-1').single()
    expect(imp.data).toMatchObject({ match_id: matchId, file_version: 1, ai_model_version: 'serve-v3', source_duration_ms: 2_658_633, camera_near_team: 'A', offset_ms: null })
    expect(imp.data!.counts).toMatchObject({ normal: 1, low: 2 })
    const meta = imp.data!.candidates as Array<{ id: string, t_ms: number, tier: string, demoted_by?: string, end_hint_ms?: number }>
    expect(meta.map(m => [m.t_ms, m.tier])).toEqual([[155_770, 'normal'], [156_300, 'low'], [170_100, 'low']])
    expect(meta[1]!.demoted_by).toBe('fold')
    expect(meta[0]!.end_hint_ms).toBe(164_250)

    const again = await importCandidates(service, { matchId, batchId: 'job-ssa-1', file: fileV1 })
    expect(again.ok && again.status).toBe('duplicate')
    const { count } = await service.from('ai_predictions').select('id', { count: 'exact', head: true }).eq('batch_id', 'job-ssa-1')
    expect(count).toBe(6)
    const { count: impCount } = await service.from('rally_candidate_imports').select('id', { count: 'exact', head: true }).eq('match_id', matchId)
    expect(impCount).toBe(1)
  })

  it('TC-001-02: 未知の版は拒否され何も書かれない (NFR-301)', async () => {
    const r = await importCandidates(service, { matchId, batchId: 'job-ssa-2', file: { ...fileV1, version: 2 } })
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.errors[0]).toContain('unsupported candidate file version')
    const { count } = await service.from('ai_predictions').select('id', { count: 'exact', head: true }).eq('batch_id', 'job-ssa-2')
    expect(count).toBe(0)
  })

  it('TC-113-02 / 03: メンバーは修正量を記憶・やり直せる。他 Group の利用者は拒まれる', async () => {
    const users = inject('users')
    const userA = createClient(url!, anonKey!, { auth: { autoRefreshToken: false, persistSession: false } })
    await userA.auth.signInWithPassword({ email: users.userA.email, password: users.userA.password })
    const first = await userA.rpc('set_rally_candidate_offset', { p_match_id: matchId, p_offset_ms: -3000 })
    expect(first.error).toBeNull()
    const redo = await userA.rpc('set_rally_candidate_offset', { p_match_id: matchId, p_offset_ms: -2900 })
    expect(redo.error).toBeNull()
    const imp = await userA.from('rally_candidate_imports').select('offset_ms, offset_updated_by').eq('match_id', matchId).single()
    expect(imp.data).toEqual({ offset_ms: -2900, offset_updated_by: users.userA.id }) // メンバーは RLS で読める
    await userA.auth.signOut()

    const userB = createClient(url!, anonKey!, { auth: { autoRefreshToken: false, persistSession: false } })
    await userB.auth.signInWithPassword({ email: users.userB.email, password: users.userB.password })
    const denied = await userB.rpc('set_rally_candidate_offset', { p_match_id: matchId, p_offset_ms: 0 })
    expect(denied.error?.message).toContain('not a member')
    const hidden = await userB.from('rally_candidate_imports').select('id').eq('match_id', matchId)
    expect(hidden.data).toEqual([])
    await userB.auth.signOut()
  })
})
