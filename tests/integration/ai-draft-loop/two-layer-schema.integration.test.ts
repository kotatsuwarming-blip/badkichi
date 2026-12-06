/**
 * ADL-1 (#112): 二層スキーマ (ai_predictions / human_resolutions) の RLS 統合テスト (AC-001)
 *
 * テスト対象: 20261206120000_ai_draft_loop_two_layer_schema.sql
 * 実行コマンド: pnpm test:integration
 * 設定ファイル: vitest.integration.config.ts
 *
 * 【テスト方針】
 * - 自 Group (User A) と他 Group (User B) を service_role で用意する
 * - 予測の INSERT は service_role だけ。メンバー (User A) は SELECT できるが INSERT できない (REQ-001 / REQ-302)
 * - 確定の INSERT はメンバーが自 Group の試合に本人名義でだけできる (REQ-002 / REQ-302)
 * - UPDATE / DELETE は両表ともポリシー無し = 影響 0 行 (REQ-303 追記のみ)
 * - 境界値と分岐だけを見る (自 / 他、本人 / 他人、認証 / 未認証、kind と value の CHECK)
 */

import { randomUUID } from 'node:crypto'
import { describe, it, expect, beforeAll, afterAll, inject } from 'vitest'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import {
  createGroupForUserB,
  createPlayer,
  createMatch,
  createSet,
  createRally,
  cleanupUserBData
} from '../helpers/rls-fixtures'

const url = process.env.NUXT_PUBLIC_SUPABASE_URL
const anonKey = process.env.NUXT_PUBLIC_SUPABASE_KEY
const serviceRoleKey = process.env.NUXT_SUPABASE_SECRET_KEY
const skip = !url || !anonKey || !serviceRoleKey

const MODEL = 'test-model-v0'

describe.skipIf(skip)('ai-draft-loop 二層スキーマ RLS: ADL-1 / AC-001', () => {
  let serviceClient: SupabaseClient
  let userAClient: SupabaseClient
  let anonClient: SupabaseClient

  let userAId: string
  let userBId: string
  let groupA: string
  let groupB: string
  let matchA: string
  let matchB: string
  let rallyA: string
  let predictionA: string
  let predictionB: string

  async function createMatchIn(groupId: string): Promise<string> {
    const p1 = await createPlayer(serviceClient, groupId)
    const p2 = await createPlayer(serviceClient, groupId)
    const p3 = await createPlayer(serviceClient, groupId)
    const p4 = await createPlayer(serviceClient, groupId)
    return createMatch(serviceClient, groupId, [p1, p2, p3, p4])
  }

  async function insertPrediction(matchId: string, targetId: string): Promise<string> {
    const { data, error } = await serviceClient
      .from('ai_predictions')
      .insert({
        match_id: matchId,
        target_type: 'rally',
        target_id: targetId,
        field: 'start_ms',
        value: 155770,
        ai_model_version: MODEL,
        score: 0.93,
        batch_id: `batch-${randomUUID()}`
      })
      .select('id')
      .single()
    if (error) throw new Error(`insertPrediction failed: ${error.message}`)
    return data.id as string
  }

  beforeAll(async () => {
    const { userA, userB } = inject('users')
    userAId = userA.id
    userBId = userB.id

    serviceClient = createClient(url!, serviceRoleKey!, {
      auth: { autoRefreshToken: false, persistSession: false }
    })

    // 自 Group (User A) と他 Group (User B)。それぞれに試合 1 つ
    groupA = await createGroupForUserB(serviceClient, userAId)
    groupB = await createGroupForUserB(serviceClient, userBId)
    matchA = await createMatchIn(groupA)
    matchB = await createMatchIn(groupB)

    // User A の試合にはラリー行を 1 つ作り、その start_ms の予測を置く (TC-01: service role は INSERT できる)
    const setA = await createSet(serviceClient, matchA)
    const { data: m } = await serviceClient.from('matches').select('team_a_player1_id').eq('id', matchA).single()
    rallyA = await createRally(serviceClient, setA, m!.team_a_player1_id as string)
    predictionA = await insertPrediction(matchA, rallyA)
    predictionB = await insertPrediction(matchB, randomUUID())

    userAClient = createClient(url!, anonKey!, {
      auth: { autoRefreshToken: false, persistSession: false }
    })
    const { error: signInError } = await userAClient.auth.signInWithPassword({
      email: userA.email,
      password: userA.password
    })
    if (signInError) throw new Error(`User A signIn failed: ${signInError.message}`)

    anonClient = createClient(url!, anonKey!, {
      auth: { autoRefreshToken: false, persistSession: false }
    })
  }, 60_000)

  afterAll(async () => {
    // 試合の物理削除で ai_predictions / human_resolutions は ON DELETE CASCADE で消える (REQ-303)
    if (groupA) await cleanupUserBData(serviceClient, groupA)
    if (groupB) await cleanupUserBData(serviceClient, groupB)
    await userAClient?.auth.signOut()
  }, 60_000)

  describe('ai_predictions: メンバーは読めるだけ', () => {
    it('TC-02: 自 Group の予測は SELECT でき、他 Group の予測は空集合', async () => {
      // 【テスト目的】: ai_predictions_select が match → group の is_member_of で絞ること (REQ-302 / NFR-101)
      const own = await userAClient.from('ai_predictions').select('id').eq('match_id', matchA)
      expect(own.error).toBeNull()
      expect(own.data?.map(r => r.id)).toEqual([predictionA])

      const other = await userAClient.from('ai_predictions').select('id').eq('match_id', matchB)
      expect(other.error).toBeNull()
      expect(other.data).toEqual([])
    })

    it('TC-03: メンバーは自 Group の試合にも予測を INSERT できない (service role のみ)', async () => {
      // 【テスト目的】: INSERT ポリシーが無い = authenticated からの INSERT は RLS で拒否 (REQ-001 / REQ-302)
      const { error } = await userAClient.from('ai_predictions').insert({
        match_id: matchA,
        target_type: 'rally',
        target_id: rallyA,
        field: 'end_ms',
        value: 164250,
        ai_model_version: MODEL,
        batch_id: `batch-${randomUUID()}`
      })
      expect(error).not.toBeNull()
      expect(error?.code).toBe('42501')
    })

    it('TC-08a: メンバーの UPDATE は影響 0 行 (追記のみ)', async () => {
      // 【テスト目的】: UPDATE ポリシー無し = RLS フィルタ後 0 行 (REQ-001 / REQ-303)
      const { data, error } = await userAClient
        .from('ai_predictions')
        .update({ score: 0.1 })
        .eq('id', predictionA)
        .select('id')
      expect(error).toBeNull()
      expect(data).toEqual([])
    })
  })

  describe('human_resolutions: メンバーが自 Group の試合に本人名義で追記する', () => {
    it('TC-04: 自 Group の予測に confirmed を INSERT でき、user_id は本人になる', async () => {
      // 【テスト目的】: human_resolutions_insert (メンバーかつ user_id = auth.uid()) と DEFAULT auth.uid() (REQ-002 / REQ-302)
      const { data, error } = await userAClient
        .from('human_resolutions')
        .insert({
          prediction_id: predictionA,
          match_id: matchA,
          target_type: 'rally',
          target_id: rallyA,
          field: 'start_ms',
          value: 155770,
          kind: 'confirmed',
          lead_time_ms: 1200
        })
        .select('id, user_id, kind')
        .single()
      expect(error).toBeNull()
      expect(data?.user_id).toBe(userAId)
      expect(data?.kind).toBe('confirmed')
    })

    it('TC-05: 他 Group の試合への INSERT は拒否される', async () => {
      const { error } = await userAClient.from('human_resolutions').insert({
        prediction_id: predictionB,
        match_id: matchB,
        target_type: 'rally',
        target_id: randomUUID(),
        field: 'start_ms',
        value: 1,
        kind: 'confirmed'
      })
      expect(error).not.toBeNull()
      expect(error?.code).toBe('42501')
    })

    it('TC-06: 他人名義 (user_id = User B) の INSERT は拒否される', async () => {
      const { error } = await userAClient.from('human_resolutions').insert({
        prediction_id: predictionA,
        match_id: matchA,
        target_type: 'rally',
        target_id: rallyA,
        field: 'start_ms',
        value: 155770,
        kind: 'confirmed',
        user_id: userBId
      })
      expect(error).not.toBeNull()
      expect(error?.code).toBe('42501')
    })

    it('TC-07: 未認証の INSERT は拒否される', async () => {
      const { error } = await anonClient.from('human_resolutions').insert({
        prediction_id: predictionA,
        match_id: matchA,
        target_type: 'rally',
        target_id: rallyA,
        field: 'start_ms',
        value: 155770,
        kind: 'confirmed'
      })
      expect(error).not.toBeNull()
    })

    it('TC-08b: メンバーの UPDATE / DELETE は影響 0 行 (追記のみ)', async () => {
      // 【テスト目的】: UPDATE / DELETE ポリシー無し = RLS フィルタ後 0 行 (REQ-002 / REQ-303)
      const upd = await userAClient
        .from('human_resolutions')
        .update({ kind: 'corrected' })
        .eq('match_id', matchA)
        .select('id')
      expect(upd.error).toBeNull()
      expect(upd.data).toEqual([])

      const del = await userAClient
        .from('human_resolutions')
        .delete()
        .eq('match_id', matchA)
        .select('id')
      expect(del.error).toBeNull()
      expect(del.data).toEqual([])

      // 行は残っている (service role で確認)
      const { count } = await serviceClient
        .from('human_resolutions')
        .select('id', { count: 'exact', head: true })
        .eq('match_id', matchA)
      expect(count).toBe(1)
    })
  })

  describe('制約と既定値', () => {
    it('TC-09: matches の新列は eval_holdout = false、draft_status = none が既定', async () => {
      // 【テスト目的】: REQ-019 (既定 false) / REQ-009 (下書き無しは none)
      const { data, error } = await serviceClient
        .from('matches')
        .select('eval_holdout, draft_status, draft_model_version, draft_imported_at')
        .eq('id', matchA)
        .single()
      expect(error).toBeNull()
      expect(data).toEqual({
        eval_holdout: false,
        draft_status: 'none',
        draft_model_version: null,
        draft_imported_at: null
      })
    })

    it('TC-10: kind と value の CHECK (rejected は value null、それ以外は value 必須)、target_type の CHECK', async () => {
      // 【テスト目的】: human_resolutions_value_by_kind_check と target_type CHECK (REQ-002 / REQ-001)。code 23514 = check_violation
      const base = {
        prediction_id: predictionA,
        match_id: matchA,
        target_type: 'rally',
        target_id: rallyA,
        field: 'start_ms',
        user_id: userAId
      }
      const rejectedWithValue = await serviceClient
        .from('human_resolutions')
        .insert({ ...base, kind: 'rejected', value: 1 })
      expect(rejectedWithValue.error?.code).toBe('23514')

      const confirmedWithoutValue = await serviceClient
        .from('human_resolutions')
        .insert({ ...base, kind: 'confirmed', value: null })
      expect(confirmedWithoutValue.error?.code).toBe('23514')

      const badTarget = await serviceClient.from('ai_predictions').insert({
        match_id: matchA,
        target_type: 'set',
        target_id: randomUUID(),
        field: 'start_ms',
        value: 1,
        ai_model_version: MODEL,
        batch_id: `batch-${randomUUID()}`
      })
      expect(badTarget.error?.code).toBe('23514')
    })
  })
})
