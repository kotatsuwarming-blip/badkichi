/**
 * ai-draft 取り込みの純関数 (parseDraftJson / planImport) の単体テスト — ADR-020-A3 (#102)
 * 境界値と分岐だけ: 形式の検査、冪等 (duplicate / hash_mismatch)、無い対象のスキップ、shots の生成、
 * 確定のある項目は現在の値を変えない、候補 ID の決定性、球種の候補配列。
 */
import { describe, it, expect } from 'vitest'
import { parseDraftJson } from '~/utils/ai-draft/draft-json'
import { planImport, candidateId, newShotKey, type ImportContext } from '~/utils/ai-draft/import-plan'
import type { DraftJsonV1 } from '~/utils/ai-draft/draft-json'

const MATCH = '11111111-1111-4111-8111-111111111111'
const RALLY = '22222222-2222-4222-8222-222222222222'
const RALLY_X = '99999999-9999-4999-8999-999999999999'
const SHOT1 = '33333333-3333-4333-8333-333333333333'
const PLAYER = '44444444-4444-4444-8444-444444444444'

function base(predictions: DraftJsonV1['predictions']): DraftJsonV1 {
  return { version: 1, batch_id: 'batch-1', ai_model_version: 'm1', match_id: MATCH, input_hash: 'h1', predictions }
}

function ctx(over: Partial<ImportContext> = {}): ImportContext {
  return {
    existingBatchHash: null,
    rallyIds: new Set([RALLY]),
    shots: new Map([[RALLY, new Map([[1, SHOT1]])]]),
    resolvedKeys: new Set(),
    ...over
  }
}

describe('parseDraftJson', () => {
  it('TC-A3-01: 正しい JSON は ok、誤りはまとめて返る', () => {
    const ok = parseDraftJson(base([{ target_type: 'rally', target_id: RALLY, field: 'start_ms', value: 1000, score: 0.9 }]))
    expect(ok.ok).toBe(true)

    const bad = parseDraftJson({
      version: 2,
      batch_id: '',
      ai_model_version: 'm',
      match_id: 'not-uuid',
      input_hash: 'h',
      predictions: [
        { target_type: 'rally', target_id: null, field: 'start_ms', value: 1, score: null }, // rally は target_id 必須
        { target_type: 'shot', target_id: null, field: 'shot_type', value: 'nope', score: 2 }, // anchor 無し、未知の球種、score 範囲外
        { target_type: 'set', field: 'x', value: 1 }
      ]
    })
    expect(bad.ok).toBe(false)
    if (!bad.ok) {
      expect(bad.errors.some(e => e.includes('version'))).toBe(true)
      expect(bad.errors.some(e => e.includes('batch_id'))).toBe(true)
      expect(bad.errors.some(e => e.includes('match_id'))).toBe(true)
      expect(bad.errors.some(e => e.includes('rally needs target_id'))).toBe(true)
      expect(bad.errors.some(e => e.includes('needs anchor'))).toBe(true)
      expect(bad.errors.some(e => e.includes('shot_type'))).toBe(true)
      expect(bad.errors.some(e => e.includes('score'))).toBe(true)
      expect(bad.errors.some(e => e.includes('target_type'))).toBe(true)
    }
  })

  it('TC-A3-02: 球種は文字列でも候補配列 ({top, candidates}) でも通る', () => {
    const r = parseDraftJson(base([
      { target_type: 'shot', target_id: SHOT1, field: 'shot_type', value: 'smash', score: 0.5 },
      { target_type: 'shot', target_id: SHOT1, field: 'shot_type', value: { top: 'clear_high', candidates: [{ value: 'clear_high', score: 0.6 }, { value: 'lob_high', score: 0.3 }] }, score: 0.6 }
    ]))
    expect(r.ok).toBe(true)
  })
})

describe('planImport: 冪等', () => {
  it('TC-A3-03: 同じ batch_id が同じ input_hash で既にあれば duplicate、違えば hash_mismatch (EDGE-004)', () => {
    const j = base([{ target_type: 'rally', target_id: RALLY, field: 'start_ms', value: 1000, score: 0.9 }])
    expect(planImport(j, ctx({ existingBatchHash: 'h1' })).status).toBe('duplicate')
    expect(planImport(j, ctx({ existingBatchHash: 'other' })).status).toBe('hash_mismatch')
  })
})

describe('planImport: 対象の解決と現在の値', () => {
  it('TC-A3-04: 無い rally の予測はスキップされ件数が残る (EDGE-001)。既存 rally は現在の値に反映される', () => {
    const plan = planImport(base([
      { target_type: 'rally', target_id: RALLY_X, field: 'start_ms', value: 1, score: null },
      { target_type: 'rally', target_id: RALLY, field: 'start_ms', value: 155770, score: 0.93 },
      { target_type: 'rally', target_id: RALLY, field: 'land', value: { x: 0.2, y: 0.9 }, score: 0.4 },
      { target_type: 'rally', target_id: RALLY, field: 'end_ms', value: 164250, score: 0.5 }
    ]), ctx())
    expect(plan.status).toBe('ok')
    if (plan.status !== 'ok') return
    expect(plan.skipped).toEqual([{ index: 0, reason: `rally ${RALLY_X} not found` }])
    expect(plan.predictions).toHaveLength(3)
    // end_ms は列が無いので予測だけ。start_ms と land は現在の値へ
    expect(plan.rallyUpdates.get(RALLY)).toEqual({ video_start_timestamp_ms: 155770, land_x: 0.2, land_y: 0.9 })
  })

  it('TC-A3-05: shot は anchor で既存行を探し、無ければ生成する (REQ-008)。確信度は適用した項目の最小', () => {
    const plan = planImport(base([
      { target_type: 'shot', target_id: null, anchor: { rally_id: RALLY, shot_number: 1 }, field: 'timestamp_ms', value: 156000, score: 0.8 },
      { target_type: 'shot', target_id: null, anchor: { rally_id: RALLY, shot_number: 2 }, field: 'timestamp_ms', value: 157200, score: 0.7 },
      { target_type: 'shot', target_id: null, anchor: { rally_id: RALLY, shot_number: 2 }, field: 'shot_type', value: { top: 'smash', candidates: [{ value: 'smash', score: 0.54 }] }, score: 0.54 }
    ]), ctx())
    expect(plan.status).toBe('ok')
    if (plan.status !== 'ok') return
    expect(plan.newShots).toEqual([{ rally_id: RALLY, shot_number: 2 }])
    expect(plan.predictions[0]!.target).toEqual({ kind: 'id', id: SHOT1 })
    expect(plan.predictions[1]!.target).toEqual({ kind: 'new_shot', rally_id: RALLY, shot_number: 2 })
    expect(plan.shotUpdates.get(SHOT1)).toMatchObject({ annotated_timestamp_ms: 156000, annotated_timestamp_precision: 'approx', annotation_source: 'ai', ai_model_version: 'm1', ai_confidence: 0.8 })
    expect(plan.shotUpdates.get(newShotKey(RALLY, 2))).toMatchObject({ annotated_timestamp_ms: 157200, shot_type: 'smash', ai_confidence: 0.54 })
  })

  it('TC-A3-06: 人の確定がある項目は予測だけ追記し、現在の値は変えない (REQ-007)', () => {
    const plan = planImport(base([
      { target_type: 'shot', target_id: SHOT1, field: 'shot_type', value: 'drop', score: 0.9 },
      { target_type: 'shot', target_id: SHOT1, field: 'hit_player_id', value: PLAYER, score: 0.9 }
    ]), ctx({ resolvedKeys: new Set([`shot:${SHOT1}:shot_type`]) }))
    expect(plan.status).toBe('ok')
    if (plan.status !== 'ok') return
    expect(plan.predictions).toHaveLength(2)
    expect(plan.shotUpdates.get(SHOT1)).toMatchObject({ hit_player_id: PLAYER })
    expect(plan.shotUpdates.get(SHOT1)).not.toHaveProperty('shot_type')
  })

  it('TC-A3-07: 同じ対象・同じ項目が 1 バッチに 2 回あれば後の方を捨てる (一意制約と同じ鍵)', () => {
    const plan = planImport(base([
      { target_type: 'rally', target_id: RALLY, field: 'start_ms', value: 1, score: null },
      { target_type: 'rally', target_id: RALLY, field: 'start_ms', value: 2, score: null }
    ]), ctx())
    expect(plan.status).toBe('ok')
    if (plan.status !== 'ok') return
    expect(plan.predictions).toHaveLength(1)
    expect(plan.skipped[0]!.reason).toContain('duplicate')
  })

  it('TC-A3-08: rally_candidate は現在の値を持たず、候補 ID が無ければ batch_id と並び順から決定的に作る (REQ-025)', () => {
    const j = base([
      { target_type: 'rally_candidate', target_id: null, field: 'start_ms', value: 155770, score: 0.93 },
      { target_type: 'rally_candidate', target_id: null, field: 'server_slot', value: 'nearR', score: 0.95 }
    ])
    const a = planImport(j, ctx())
    const b = planImport(j, ctx())
    expect(a.status).toBe('ok')
    if (a.status !== 'ok' || b.status !== 'ok') return
    expect(a.rallyUpdates.size + a.shotUpdates.size).toBe(0)
    expect(a.predictions[0]!.target).toEqual(b.predictions[0]!.target)
    expect(candidateId('batch-1', 0)).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(candidateId('batch-1', 0)).not.toBe(candidateId('batch-1', 1))
  })
})
