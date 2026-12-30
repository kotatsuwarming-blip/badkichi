/**
 * ai-draft 取り込みの純関数 (parseDraftJson / planImport) の単体テスト — ADR-020-A3 (#102)
 * 境界値と分岐だけ: 形式の検査、冪等 (duplicate / hash_mismatch)、無い対象のスキップ、行の無いショットは shot_candidate、
 * 候補 ID の決定性 (rally_candidate / shot_candidate)、バッチ内の重複、球種の候補配列。取り込みは現在の値を書かない (REQ-007 改訂 2026-12-08)。
 */
import { describe, it, expect } from 'vitest'
import { parseDraftJson } from '~/utils/ai-draft/draft-json'
import { planImport, candidateId, shotCandidateId, type ImportContext } from '~/utils/ai-draft/import-plan'
import type { DraftJsonV1 } from '~/utils/ai-draft/draft-json'

const MATCH = '11111111-1111-4111-8111-111111111111'
const RALLY = '22222222-2222-4222-8222-222222222222'
const RALLY_X = '99999999-9999-4999-8999-999999999999'
const SHOT1 = '33333333-3333-4333-8333-333333333333'

function base(predictions: DraftJsonV1['predictions']): DraftJsonV1 {
  return { version: 1, batch_id: 'batch-1', ai_model_version: 'm1', match_id: MATCH, input_hash: 'h1', predictions }
}

function ctx(over: Partial<ImportContext> = {}): ImportContext {
  return {
    existingBatchHash: null,
    rallyIds: new Set([RALLY]),
    shots: new Map([[RALLY, new Map([[1, SHOT1]])]]),
    ...over
  }
}

describe('parseDraftJson', () => {
  it('ML-16 #435: 軌跡のヒント (shot の hint_ms、anchor shot_number 100+) は時刻と同じ検査を通り、shot_candidate として置かれる', () => {
    const json = base([
      { target_type: 'shot', target_id: null, anchor: { rally_id: RALLY, shot_number: 101 }, field: 'hint_ms', value: 1500, score: 0.2 },
      { target_type: 'shot', target_id: null, anchor: { rally_id: RALLY, shot_number: 102 }, field: 'hint_ms', value: 'x', score: 0.2 }
    ])
    const bad = parseDraftJson(json)
    expect(bad.ok).toBe(false)
    if (!bad.ok) expect(bad.errors).toEqual([expect.stringContaining('predictions[1].value must be')])
    const ok = parseDraftJson(base([json.predictions[0]!]))
    expect(ok.ok).toBe(true)
    const plan = planImport(base([json.predictions[0]!]), ctx())
    expect(plan.predictions).toEqual([expect.objectContaining({ target_type: 'shot_candidate', target_id: shotCandidateId(RALLY, 101), field: 'hint_ms', value: 1500, anchor: { rally_id: RALLY, shot_number: 101 } })])
  })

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

  it('TC-A3-09: shot の補助項目 hit_slot はスロットの文字列か候補配列で通り、スロット以外は弾く (VAJ-4d #273)', () => {
    const ok = parseDraftJson(base([
      { target_type: 'shot', target_id: SHOT1, field: 'hit_slot', value: 'nearR', score: 0.8 },
      { target_type: 'shot', target_id: SHOT1, field: 'hit_slot', value: { top: 'farL', candidates: [{ value: 'farL', score: 0.6 }, { value: 'farR', score: 0.4 }] }, score: 0.6 }
    ]))
    expect(ok.ok).toBe(true)
    const bad = parseDraftJson(base([{ target_type: 'shot', target_id: SHOT1, field: 'hit_slot', value: 'center' as never, score: 0.8 }]))
    expect(bad.ok).toBe(false)
    expect(!bad.ok && bad.errors.some(e => e.includes('hit_slot'))).toBe(true)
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

describe('planImport: 対象の解決', () => {
  it('TC-A3-04: 無い rally の予測はスキップされ件数が残る (EDGE-001)。他は予測として置かれ、現在の値への書き込みは計画に無い (REQ-007)', () => {
    const plan = planImport(base([
      { target_type: 'rally', target_id: RALLY_X, field: 'start_ms', value: 1, score: null },
      { target_type: 'rally', target_id: RALLY, field: 'start_ms', value: 155770, score: 0.93 },
      { target_type: 'rally', target_id: RALLY, field: 'end_ms', value: 164250, score: 0.5 }
    ]), ctx())
    expect(plan.status).toBe('ok')
    if (plan.status !== 'ok') return
    expect(plan.skipped).toEqual([{ index: 0, reason: `rally ${RALLY_X} not found` }])
    expect(plan.predictions).toEqual([
      { target_type: 'rally', target_id: RALLY, field: 'start_ms', value: 155770, score: 0.93, anchor: null },
      { target_type: 'rally', target_id: RALLY, field: 'end_ms', value: 164250, score: 0.5, anchor: null }
    ])
    expect(Object.keys(plan)).toEqual(['status', 'predictions', 'skipped'])
  })

  it('TC-A3-05: shot は anchor で既存行を探し、無ければ shot_candidate として置く (REQ-008)。候補 ID は宛先から決定的で版をまたいで同じ', () => {
    const preds: DraftJsonV1['predictions'] = [
      { target_type: 'shot', target_id: null, anchor: { rally_id: RALLY, shot_number: 1 }, field: 'timestamp_ms', value: 156000, score: 0.8 },
      { target_type: 'shot', target_id: null, anchor: { rally_id: RALLY, shot_number: 2 }, field: 'timestamp_ms', value: 157200, score: 0.7 },
      { target_type: 'shot', target_id: null, anchor: { rally_id: RALLY, shot_number: 2 }, field: 'shot_type', value: { top: 'smash', candidates: [{ value: 'smash', score: 0.54 }] }, score: 0.54 },
      { target_type: 'shot', target_id: null, anchor: { rally_id: RALLY_X, shot_number: 1 }, field: 'timestamp_ms', value: 1, score: null }
    ]
    const plan = planImport(base(preds), ctx())
    expect(plan.status).toBe('ok')
    if (plan.status !== 'ok') return
    expect(plan.predictions[0]).toMatchObject({ target_type: 'shot', target_id: SHOT1, anchor: null })
    const cand = shotCandidateId(RALLY, 2)
    expect(plan.predictions[1]).toMatchObject({ target_type: 'shot_candidate', target_id: cand, anchor: { rally_id: RALLY, shot_number: 2 } })
    expect(plan.predictions[2]).toMatchObject({ target_type: 'shot_candidate', target_id: cand, field: 'shot_type' })
    expect(plan.skipped).toEqual([{ index: 3, reason: `rally ${RALLY_X} not found (anchor)` }])
    // 別のバッチ (新しい版) でも同じ宛先なら同じ候補 ID → 状態の導出が版をまたいで効く
    const again = planImport({ ...base(preds), batch_id: 'batch-2', input_hash: 'h2' }, ctx())
    if (again.status !== 'ok') return
    expect(again.predictions[1]!.target_id).toBe(cand)
    expect(shotCandidateId(RALLY, 2)).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(shotCandidateId(RALLY, 2)).not.toBe(shotCandidateId(RALLY, 3))
  })

  it('TC-A3-06: 確定で作られた (または人が作った) shot が既にあれば、次の版の予測は shot_candidate ではなく既存行を指す', () => {
    const plan = planImport(base([
      { target_type: 'shot', target_id: null, anchor: { rally_id: RALLY, shot_number: 2 }, field: 'shot_type', value: 'drop', score: 0.9 }
    ]), ctx({ shots: new Map([[RALLY, new Map([[1, SHOT1], [2, '55555555-5555-4555-8555-555555555555']])]]) }))
    expect(plan.status).toBe('ok')
    if (plan.status !== 'ok') return
    expect(plan.predictions[0]).toMatchObject({ target_type: 'shot', target_id: '55555555-5555-4555-8555-555555555555', anchor: null })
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

  it('TC-A3-08: rally_candidate は候補 ID が必須 (無い JSON は検査で弾く)。候補 ID の生成は決定的 (REQ-025)', () => {
    const cand = candidateId('batch-1', 0)
    const j = base([
      { target_type: 'rally_candidate', target_id: cand, field: 'start_ms', value: 155770, score: 0.93 },
      { target_type: 'rally_candidate', target_id: cand, field: 'server_slot', value: { top: 'nearR', candidates: [{ value: 'nearR', score: 0.95 }, { value: 'nearL', score: 0.02 }] }, score: 0.95 }
    ])
    expect(parseDraftJson(j).ok).toBe(true)
    expect(parseDraftJson(base([{ target_type: 'rally_candidate', target_id: null, field: 'start_ms', value: 1, score: null }])).ok).toBe(false)
    const a = planImport(j, ctx())
    expect(a.status).toBe('ok')
    if (a.status !== 'ok') return
    expect(a.predictions.map(p => p.target_id)).toEqual([cand, cand])
    expect(a.predictions[0]!.anchor).toBeNull()
    expect(candidateId('batch-1', 0)).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(candidateId('batch-1', 0)).not.toBe(candidateId('batch-1', 1))
  })
})
