/**
 * ADR-020-A3 (#102): 下書き JSON の取り込み (applyImport) の統合テスト — dev DB
 *
 * 実行コマンド: pnpm test:integration
 * 【テスト方針】
 * - service_role で Group / 試合 / セット / ラリー 1 本を用意し、下書き JSON を取り込む
 * - 予測の追記、shots の生成、現在の値の反映、matches の下書き状態、再取り込みの冪等、確定のある項目の保護を見る
 * - 境界値と分岐だけ (AC-005 / AC-007 / REQ-006 / 007 / 008 / 009 / 019)
 */
import { describe, it, expect, beforeAll, afterAll, inject } from 'vitest'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { createGroupForUserB, createPlayer, createMatch, createSet, createRally, cleanupUserBData } from '../helpers/rls-fixtures'
// vitest.integration.config.ts には `~` の別名が無いので相対で読む
import { applyImport } from '../../../app/utils/ai-draft/import-apply.ts'
import type { DraftJsonV1 } from '../../../app/utils/ai-draft/draft-json.ts'

const url = process.env.NUXT_PUBLIC_SUPABASE_URL
const anonKey = process.env.NUXT_PUBLIC_SUPABASE_KEY
const serviceRoleKey = process.env.NUXT_SUPABASE_SECRET_KEY
const skip = !url || !anonKey || !serviceRoleKey

describe.skipIf(skip)('ai-draft 取り込み (applyImport): ADR-020-A3', () => {
  let service: SupabaseClient
  let groupId: string
  let matchId: string
  let rallyId: string
  let playerId: string

  const draft = (batch: string, hash: string, extra: DraftJsonV1['predictions'] = []): DraftJsonV1 => ({
    version: 1,
    batch_id: batch,
    ai_model_version: 'test-model-v1',
    match_id: matchId,
    input_hash: hash,
    predictions: [
      { target_type: 'rally', target_id: rallyId, field: 'start_ms', value: 155770, score: 0.93 },
      { target_type: 'shot', target_id: null, anchor: { rally_id: rallyId, shot_number: 1 }, field: 'timestamp_ms', value: 155770, score: 0.9 },
      { target_type: 'shot', target_id: null, anchor: { rally_id: rallyId, shot_number: 2 }, field: 'timestamp_ms', value: 157200, score: 0.7 },
      { target_type: 'shot', target_id: null, anchor: { rally_id: rallyId, shot_number: 2 }, field: 'shot_type', value: { top: 'smash', candidates: [{ value: 'smash', score: 0.54 }, { value: 'drive', score: 0.2 }] }, score: 0.54 },
      ...extra
    ]
  })

  beforeAll(async () => {
    const { userA } = inject('users')
    service = createClient(url!, serviceRoleKey!, { auth: { autoRefreshToken: false, persistSession: false } })
    groupId = await createGroupForUserB(service, userA.id)
    const p1 = await createPlayer(service, groupId)
    const p2 = await createPlayer(service, groupId)
    const p3 = await createPlayer(service, groupId)
    const p4 = await createPlayer(service, groupId)
    playerId = p1
    matchId = await createMatch(service, groupId, [p1, p2, p3, p4])
    const setId = await createSet(service, matchId)
    rallyId = await createRally(service, setId, p1)
  }, 60_000)

  afterAll(async () => {
    if (groupId) await cleanupUserBData(service, groupId)
  }, 60_000)

  it('TC-A3-I01: 取り込みで予測が追記され、shots が生成され、現在の値と試合の下書き状態が更新される', async () => {
    const s = await applyImport(service, draft('batch-a', 'hash-a'))
    expect(s.status).toBe('imported')
    expect(s.predictions).toBe(4)
    expect(s.newShots).toBe(2)
    expect(s.skipped).toEqual([])

    const preds = await service.from('ai_predictions').select('target_type, field').eq('match_id', matchId).eq('batch_id', 'batch-a')
    expect(preds.data).toHaveLength(4)

    const shots = await service.from('shots').select('shot_number, input_source, annotation_source, annotated_timestamp_ms, annotated_timestamp_precision, shot_type, ai_model_version, ai_confidence').eq('rally_id', rallyId).order('shot_number')
    expect(shots.data).toEqual([
      { shot_number: 1, input_source: 'ai', annotation_source: 'ai', annotated_timestamp_ms: 155770, annotated_timestamp_precision: 'approx', shot_type: null, ai_model_version: 'test-model-v1', ai_confidence: 0.9 },
      { shot_number: 2, input_source: 'ai', annotation_source: 'ai', annotated_timestamp_ms: 157200, annotated_timestamp_precision: 'approx', shot_type: 'smash', ai_model_version: 'test-model-v1', ai_confidence: 0.54 }
    ])

    const rally = await service.from('rallies').select('video_start_timestamp_ms').eq('id', rallyId).single()
    expect(rally.data?.video_start_timestamp_ms).toBe(155770)

    const m = await service.from('matches').select('draft_status, draft_model_version, draft_imported_at, eval_holdout').eq('id', matchId).single()
    expect(m.data?.draft_status).toBe('imported')
    expect(m.data?.draft_model_version).toBe('test-model-v1')
    expect(m.data?.draft_imported_at).not.toBeNull()
    // このグループで下書きを取り込んだ最初の試合なので 5 試合に 1 には当たらない (REQ-019)
    expect(m.data?.eval_holdout).toBe(false)
  })

  it('TC-A3-I02: 同じ batch_id の再取り込みは何も足さず、中身が違えば拒否される (REQ-006 / EDGE-004)', async () => {
    const again = await applyImport(service, draft('batch-a', 'hash-a'))
    expect(again.status).toBe('duplicate')
    const mismatch = await applyImport(service, draft('batch-a', 'hash-other'))
    expect(mismatch.status).toBe('hash_mismatch')
    const { count } = await service.from('ai_predictions').select('id', { count: 'exact', head: true }).eq('match_id', matchId)
    expect(count).toBe(4)
  })

  it('TC-A3-I03: 人の確定がある項目は新しい版の取り込みでも現在の値が変わらない (REQ-007 / REQ-101)。既存 shot は再生成されない', async () => {
    const shot2 = await service.from('shots').select('id').eq('rally_id', rallyId).eq('shot_number', 2).single()
    const pred = await service.from('ai_predictions').select('id').eq('batch_id', 'batch-a').eq('target_id', shot2.data!.id).eq('field', 'shot_type').single()
    // 人が shot_type を drop に訂正
    const res = await service.from('human_resolutions').insert({
      prediction_id: pred.data!.id, match_id: matchId, target_type: 'shot', target_id: shot2.data!.id, field: 'shot_type', value: 'drop', kind: 'corrected', user_id: inject('users').userA.id
    })
    expect(res.error).toBeNull()
    await service.from('shots').update({ shot_type: 'drop' }).eq('id', shot2.data!.id)

    const s = await applyImport(service, draft('batch-b', 'hash-b', [
      { target_type: 'shot', target_id: null, anchor: { rally_id: rallyId, shot_number: 2 }, field: 'hit_player_id', value: playerId, score: 0.8 }
    ]))
    expect(s.status).toBe('imported')
    expect(s.newShots).toBe(0)
    expect(s.predictions).toBe(5)

    const after = await service.from('shots').select('shot_type, hit_player_id').eq('id', shot2.data!.id).single()
    expect(after.data?.shot_type).toBe('drop') // 確定が守られる
    expect(after.data?.hit_player_id).toBe(playerId) // 確定の無い項目は反映される
    const { count } = await service.from('shots').select('id', { count: 'exact', head: true }).eq('rally_id', rallyId)
    expect(count).toBe(2)
  })

  it('TC-A3-I05: 下書きを初めて取り込む試合はグループ内の順で 5 試合に 1 が eval_holdout = true になる (REQ-019 / AC-021)', async () => {
    // matchId が 1 試合目 (false)。さらに 4 試合に取り込む → 5 試合目だけ true、2〜4 試合目は false
    const players = await Promise.all([1, 2, 3, 4].map(() => createPlayer(service, groupId)))
    const flags: boolean[] = []
    for (let i = 0; i < 4; i++) {
      const m = await createMatch(service, groupId, [players[0]!, players[1]!, players[2]!, players[3]!])
      const s = await applyImport(service, {
        version: 1, batch_id: `batch-eval-${i}`, ai_model_version: 'test-model-v1', match_id: m, input_hash: `hash-eval-${i}`,
        predictions: [{ target_type: 'rally_candidate', target_id: null, field: 'start_ms', value: 1000 + i, score: 0.5 }]
      })
      expect(s.status).toBe('imported')
      flags.push(s.evalHoldout === true)
    }
    expect(flags).toEqual([false, false, false, true])
    const { count } = await service.from('matches').select('id', { count: 'exact', head: true }).eq('group_id', groupId).eq('eval_holdout', true)
    expect(count).toBe(1)
  })

  it('TC-A3-I04: 無い rally を指す予測はスキップされ、他は取り込まれる (EDGE-001)', async () => {
    const s = await applyImport(service, draft('batch-c', 'hash-c', [
      { target_type: 'rally', target_id: '00000000-0000-4000-8000-000000000000', field: 'start_ms', value: 1, score: null }
    ]))
    expect(s.status).toBe('imported')
    expect(s.skipped).toHaveLength(1)
    expect(s.predictions).toBe(4)
  })
})
