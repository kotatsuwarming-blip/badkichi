/**
 * ADR-020-A3 (#102): 下書き JSON の取り込み (applyImport) の統合テスト — dev DB
 *
 * 実行コマンド: pnpm test:integration
 * 【テスト方針】
 * - service_role で Group / 試合 / セット / ラリー 1 本を用意し、下書き JSON を取り込む
 * - 予測の追記 (行の無いショットは shot_candidate + anchor)、現在の値を書かないこと、matches の下書き状態、再取り込みの冪等、
 *   既存 shot への宛先解決、eval_holdout の自動付与を見る。境界値と分岐だけ (AC-005 / AC-006 / AC-007 / REQ-006 〜 009 / 019)
 */
import { describe, it, expect, beforeAll, afterAll, inject } from 'vitest'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { createGroupForUserB, createPlayer, createMatch, createSet, createRally, createShot, cleanupUserBData } from '../helpers/rls-fixtures'
// vitest.integration.config.ts には `~` の別名が無いので相対で読む
import { applyImport } from '../../../app/utils/ai-draft/import-apply.ts'
import { shotCandidateId } from '../../../app/utils/ai-draft/import-plan.ts'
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
    matchId = await createMatch(service, groupId, [p1, p2, p3, p4])
    const setId = await createSet(service, matchId)
    rallyId = await createRally(service, setId, p1)
  }, 60_000)

  afterAll(async () => {
    if (groupId) await cleanupUserBData(service, groupId)
  }, 60_000)

  it('TC-A3-I01: 取り込みで予測が追記され、行の無いショットは shot_candidate (anchor つき) になり、shots / rallies の現在の値は変わらない (REQ-007 / 008 改訂)', async () => {
    const s = await applyImport(service, draft('batch-a', 'hash-a'))
    expect(s.status).toBe('imported')
    expect(s.predictions).toBe(4)
    expect(s.skipped).toEqual([])

    const preds = await service.from('ai_predictions').select('target_type, target_id, field, anchor').eq('match_id', matchId).eq('batch_id', 'batch-a').order('field')
    expect(preds.data).toHaveLength(4)
    const cand2 = shotCandidateId(rallyId, 2)
    expect(preds.data).toEqual(expect.arrayContaining([
      { target_type: 'rally', target_id: rallyId, field: 'start_ms', anchor: null },
      { target_type: 'shot_candidate', target_id: shotCandidateId(rallyId, 1), field: 'timestamp_ms', anchor: { rally_id: rallyId, shot_number: 1 } },
      { target_type: 'shot_candidate', target_id: cand2, field: 'timestamp_ms', anchor: { rally_id: rallyId, shot_number: 2 } },
      { target_type: 'shot_candidate', target_id: cand2, field: 'shot_type', anchor: { rally_id: rallyId, shot_number: 2 } }
    ]))

    // 行は作られない、現在の値も変わらない
    const { count } = await service.from('shots').select('id', { count: 'exact', head: true }).eq('rally_id', rallyId)
    expect(count).toBe(0)
    const rally = await service.from('rallies').select('video_start_timestamp_ms').eq('id', rallyId).single()
    expect(rally.data?.video_start_timestamp_ms).toBeNull()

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

  it('TC-A3-I03: 新しい版は同じ候補 ID に積まれる。shot の行ができた後の版は既存行を指し、人の確定した値は変わらない (REQ-101 / AC-006)', async () => {
    // 新しい版 (batch-b): 同じ宛先 (2 打目) → 同じ shot_candidate の target_id に 2 版目が積まれる
    const b = await applyImport(service, draft('batch-b', 'hash-b'))
    expect(b.status).toBe('imported')
    const cand2 = shotCandidateId(rallyId, 2)
    const versions = await service.from('ai_predictions').select('batch_id').eq('target_type', 'shot_candidate').eq('target_id', cand2).eq('field', 'shot_type')
    expect(versions.data?.map(v => v.batch_id).sort()).toEqual(['batch-a', 'batch-b'])

    // 人が 1 打目の行を作って球種を drop と確定した (確定の経路 ADL-2 は別 PR なので、ここでは行と確定を直接置く)
    const shot1 = await createShot(service, rallyId)
    await service.from('shots').update({ shot_type: 'drop' }).eq('id', shot1)
    await service.from('human_resolutions').insert({ match_id: matchId, target_type: 'shot', target_id: shot1, field: 'shot_type', value: 'drop', kind: 'corrected', user_id: inject('users').userA.id })

    const c = await applyImport(service, draft('batch-c', 'hash-c', [
      { target_type: 'shot', target_id: null, anchor: { rally_id: rallyId, shot_number: 1 }, field: 'shot_type', value: 'smash', score: 0.9 }
    ]))
    expect(c.status).toBe('imported')
    const p1 = await service.from('ai_predictions').select('target_type, target_id, anchor').eq('batch_id', 'batch-c').eq('field', 'shot_type').eq('target_id', shot1).single()
    expect(p1.data).toEqual({ target_type: 'shot', target_id: shot1, anchor: null }) // 既存行を指す
    const after = await service.from('shots').select('shot_type').eq('id', shot1).single()
    expect(after.data?.shot_type).toBe('drop') // 取り込みは現在の値を書かない
    const { count } = await service.from('shots').select('id', { count: 'exact', head: true }).eq('rally_id', rallyId)
    expect(count).toBe(1)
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

  it('REQ-019 追補 (ADL-6): 5 試合に 1 に当たっても、学習同意の無い原本がある試合は eval_holdout にならず取り込みは成功する。同意のある原本なら付いて eval の保持の理由が付く', async () => {
    // ここまでで 5 試合に下書きがある (I05)。6〜9 試合目は原本なし → false。10 試合目は同意の無い原本 → false (例外で落ちない)。
    // 11〜14 は原本なし、15 試合目は同意のある原本 → true + match_video_holds に eval
    const ps = (await service.from('players').select('id').eq('group_id', groupId).limit(4)).data!.map(p => p.id)
    const video = async (mid: string, consented: boolean, prefix: string) => {
      const ins = await service.from('match_videos').insert({
        match_id: mid, storage_key: `files/md5/${prefix}/` + 'e'.repeat(30), content_md5: prefix + 'e'.repeat(30), size_bytes: 1000,
        duration_ms: 60_000, fps: 30, width: 1280, height: 720, format: 'mp4',
        consent_at: new Date().toISOString(), consent_terms: { version: '2026-12', upload: true, analyze: true, delete_after_input: true, learning_opt_in: consented },
        learning_consent_at: consented ? new Date().toISOString() : null, status: 'uploaded'
      }).select('id').single()
      expect(ins.error).toBeNull()
      return ins.data!.id
    }
    const importInto = async (mid: string, n: number) => {
      const sid = await createSet(service, mid)
      const rid = await createRally(service, sid, ps[0]!)
      return applyImport(service, { version: 1, batch_id: `adl6-${n}`, ai_model_version: 'test-model-v1', match_id: mid, input_hash: `h-adl6-${n}`, predictions: [{ target_type: 'rally', target_id: rid, field: 'start_ms', value: 1000, score: 0.5 }] })
    }
    const results: Array<boolean | null> = []
    for (let n = 6; n <= 15; n++) {
      const mid = await createMatch(service, groupId, [ps[0]!, ps[1]!, ps[2]!, ps[3]!])
      let vid: string | null = null
      if (n === 10) vid = await video(mid, false, 'a1')
      if (n === 15) vid = await video(mid, true, 'b2')
      const r = await importInto(mid, n)
      expect(r.status).toBe('imported')
      results.push(r.evalHoldout)
      if (n === 10) {
        const m = await service.from('matches').select('eval_holdout').eq('id', mid).single()
        expect(m.data?.eval_holdout).toBe(false)
        const holds = await service.from('match_video_holds').select('kind').eq('match_video_id', vid!).eq('kind', 'eval')
        expect(holds.data).toEqual([])
      }
      if (n === 15) {
        const holds = await service.from('match_video_holds').select('kind, cleared_at').eq('match_video_id', vid!).eq('kind', 'eval')
        expect(holds.data).toEqual([{ kind: 'eval', cleared_at: null }])
      }
    }
    expect(results).toEqual([false, false, false, false, false, false, false, false, false, true])
  }, 90_000) // 10 試合を順に作って取り込む (dev DB への往復 50 回超)。CI では 30 秒を超えることがある (2026-12-21)

  it('TC-A3-I04: 無い rally を指す予測はスキップされ、他は取り込まれる (EDGE-001)', async () => {
    const s = await applyImport(service, draft('batch-d', 'hash-d', [
      { target_type: 'rally', target_id: '00000000-0000-4000-8000-000000000000', field: 'start_ms', value: 1, score: null }
    ]))
    expect(s.status).toBe('imported')
    expect(s.skipped).toHaveLength(1)
    expect(s.predictions).toBe(4)
  })
})
