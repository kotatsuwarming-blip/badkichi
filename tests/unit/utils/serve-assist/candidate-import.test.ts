/**
 * サーブ候補ファイルの検査・正規化・下書き JSON への変換・時刻合わせの単体テスト — SSA-1 (#116)
 * serve-start-assist REQ-001 / REQ-113 / NFR-301 / EDGE-001 / EDGE-002 / EDGE-203。境界値と分岐だけ。
 */
import { describe, it, expect } from 'vitest'
import { parseCandidateFile, type CandidateFileV1, type CandidateRaw } from '~/utils/serve-assist/candidate-file'
import { normalizeCandidates, FOLD_WINDOW_MS, MIN_SERVE_GAP_MS } from '~/utils/serve-assist/normalize'
import { toDraftJson, slotRanked } from '~/utils/serve-assist/to-draft-json'
import { lengthAlignment, toPlaybackMs, offsetFromAlignment } from '~/utils/serve-assist/offset'
import { parseDraftJson } from '~/utils/ai-draft/draft-json'
import { candidateId } from '~/utils/ai-draft/import-plan'

const MATCH = '11111111-1111-4111-8111-111111111111'
const cand = (t_ms: number, over: Partial<CandidateRaw> = {}): CandidateRaw => ({ t_ms, tier: 'normal', score: 0.9, server_slot: 'nearR', ...over })
const file = (candidates: CandidateRaw[], duration_ms = 2_658_633): CandidateFileV1 => ({ version: 1, source: { duration_ms, fps: 30 }, camera_near_team: 'A', candidates })

describe('parseCandidateFile (NFR-301)', () => {
  it('TC-001-02: 未知の版は中身を見ずに拒否、形式の誤りはまとめて返る', () => {
    const v2 = parseCandidateFile({ version: 2, source: { duration_ms: 1 }, candidates: [] })
    expect(v2.ok).toBe(false)
    if (!v2.ok) expect(v2.errors[0]).toContain('unsupported candidate file version 2')

    const bad = parseCandidateFile({ version: 1, source: { duration_ms: 0 }, camera_near_team: 'C', candidates: [{ t_ms: 'x', tier: 'mid', score: 2, server_slot: 'left', id: 'nope' }] })
    expect(bad.ok).toBe(false)
    if (!bad.ok) {
      for (const k of ['duration_ms', 'camera_near_team', 't_ms', 'tier', 'score', 'server_slot', '.id']) expect(bad.errors.some(e => e.includes(k))).toBe(true)
    }
    expect(parseCandidateFile(file([cand(1000)])).ok).toBe(true)
  })
})

describe('normalizeCandidates (EDGE-001 / 002 / 203)', () => {
  it('TC-001-E01: 範囲外 (負、長さ超え) は無視され件数に残る。残りは時刻順', () => {
    const r = normalizeCandidates(file([cand(20_000), cand(-1), cand(2_658_634), cand(10_000)]))
    expect(r.skipped.map(s => s.index)).toEqual([1, 2])
    expect(r.candidates.map(c => c.t_ms)).toEqual([10_000, 20_000])
    expect(r.counts).toEqual({ normal: 2, low: 0 })
  })

  it('TC-001-E02: ±1 秒以内の normal は score 最大だけ normal、他は low (境界: ちょうど 1 秒は畳む、1 秒 + 1 ms は畳まない)', () => {
    const r = normalizeCandidates(file([cand(10_000, { score: 0.5 }), cand(10_000 + FOLD_WINDOW_MS, { score: 0.9 }), cand(10_000 + FOLD_WINDOW_MS + 1, { score: 0.6 }), cand(30_000)]))
    // 10000 と 11000 は畳まれ 11000 が残る。11001 は 11000 と 1 ms 差 → 連鎖して同じ塊 (隣同士の差で見る)
    const byT = Object.fromEntries(r.candidates.map(c => [c.t_ms, c]))
    expect(byT[10_000]!.tier).toBe('low')
    expect(byT[10_000]!.demoted_by).toBe('fold')
    expect(byT[11_000]!.tier).toBe('normal')
    expect(byT[11_001]!.tier).toBe('low')
    expect(byT[30_000]!.tier).toBe('normal')
    // 元から low の候補は畳みの対象外
    const r2 = normalizeCandidates(file([cand(10_000), cand(10_500, { tier: 'low', score: 0.99 })]))
    expect(r2.candidates.map(c => c.tier)).toEqual(['normal', 'low'])
  })

  it('EDGE-203: 直前の normal から 6 秒未満の normal は low (境界: ちょうど 6 秒は normal)', () => {
    const r = normalizeCandidates(file([cand(10_000), cand(10_000 + MIN_SERVE_GAP_MS - 1), cand(22_000)]))
    expect(r.candidates.map(c => [c.t_ms, c.tier, c.demoted_by])).toEqual([[10_000, 'normal', undefined], [15_999, 'low', 'min_gap'], [22_000, 'normal', undefined]])
    expect(r.counts).toEqual({ normal: 2, low: 1 })
    // 境界: ちょうど 6 秒は normal のまま
    const edge = normalizeCandidates(file([cand(10_000), cand(10_000 + MIN_SERVE_GAP_MS)]))
    expect(edge.candidates.map(c => c.tier)).toEqual(['normal', 'normal'])
  })
})

describe('toDraftJson (REQ-001 → ai-draft-loop REQ-025 / 304)', () => {
  it('1 候補 = start_ms と server_slot の 2 行、同じ候補 ID。ID はファイルの id、無ければ batch_id と並び順から決定的。付帯情報は meta に', () => {
    const r = normalizeCandidates(file([
      cand(155_770, { id: '0aaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', slot_probs: { nearL: 0.02, nearR: 0.95, farL: 0.01, farR: 0.02 }, rally_end_hint_ms: 164_250, src: 'hit+clf' }),
      cand(170_100, { tier: 'low', score: 0.41, server_slot: 'farL' })
    ]))
    const { json, meta } = toDraftJson(r.candidates, { matchId: MATCH, batchId: 'job-1', aiModelVersion: 'serve-v3', inputHash: 'h' })
    expect(parseDraftJson(json).ok).toBe(true)
    expect(json.predictions).toHaveLength(4)
    expect(json.predictions[0]).toMatchObject({ target_type: 'rally_candidate', target_id: '0aaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', field: 'start_ms', value: 155_770, score: 0.9 })
    expect(json.predictions[1]).toMatchObject({ target_id: '0aaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', field: 'server_slot', value: { top: 'nearR', candidates: [{ value: 'nearR', score: 0.95 }, { value: 'nearL', score: 0.02 }, { value: 'farR', score: 0.02 }, { value: 'farL', score: 0.01 }] }, score: 0.95 })
    const gen = candidateId('job-1', 1)
    expect(json.predictions[2]!.target_id).toBe(gen)
    expect(json.predictions[3]!.target_id).toBe(gen)
    // slot_probs が無ければ採用スロットに score、他は 0
    expect(slotRanked(r.candidates[1]!)).toEqual({ top: 'farL', candidates: [{ value: 'farL', score: 0.41 }, { value: 'nearL', score: 0 }, { value: 'nearR', score: 0 }, { value: 'farR', score: 0 }] })
    expect(meta).toEqual([
      { id: '0aaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', index: 0, t_ms: 155_770, tier: 'normal', demoted_by: undefined, score: 0.9, src: 'hit+clf', end_hint_ms: 164_250, box: undefined },
      { id: gen, index: 1, t_ms: 170_100, tier: 'low', demoted_by: undefined, score: 0.41, src: undefined, end_hint_ms: undefined, box: undefined }
    ])
  })
})

describe('REQ-113: 長さの比較と修正量', () => {
  it('差が 0.5 秒以内なら aligned、超えたら修正量を人が合わせる (境界: ちょうど 500 ms は aligned)', () => {
    expect(lengthAlignment(2_658_633, 2_658_733)).toEqual({ aligned: true, diffMs: 100 })
    expect(lengthAlignment(2_658_633, 2_658_633 + 500)).toEqual({ aligned: true, diffMs: 500 })
    expect(lengthAlignment(2_658_633, 2_658_633 - 3_000)).toEqual({ aligned: false, diffMs: -3_000 })
    // 最初の候補 155770 を再生 152770 に合わせた → 修正量 -3000、以降の候補にも同じ
    const off = offsetFromAlignment(155_770, 152_770)
    expect(off).toBe(-3_000)
    expect(toPlaybackMs(170_100, off)).toBe(167_100)
    expect(toPlaybackMs(1_000, -3_000)).toBe(0) // 負にはならない
    expect(toPlaybackMs(170_100, null)).toBe(170_100)
  })
})
