/**
 * 正規化した候補を下書き JSON v1 (ai-draft-loop REQ-304) の rally_candidate の予測に変換する (純関数)
 *
 * serve-start-assist REQ-001: 候補の時刻と信頼度、サーバーのスロットとその確率を ai_predictions に追記する。
 * - 1 候補 = 2 行: field start_ms (score = 候補の score)、field server_slot (value は {top, candidates} の候補配列、score = top の確率)
 * - 候補 ID はファイルの id、無ければ batch_id と並び順から決定的に (ai-draft-loop REQ-025)。1 候補の 2 行は同じ ID
 * - tier / 終了の参考値 / 検出の種別 / 枠 は予測ではなく付帯情報として rally_candidate_imports.candidates に置く (確定の対象にしない)
 */
import { candidateId } from '../ai-draft/import-plan.ts'
import type { DraftJsonV1, DraftPrediction, Ranked } from '../ai-draft/draft-json.ts'
import type { NormalizedCandidate } from './normalize.ts'
import { SERVER_SLOTS } from './candidate-file.ts'

export interface CandidateDraftContext {
  matchId: string
  batchId: string
  aiModelVersion: string
  inputHash: string
}

/** rally_candidate_imports.candidates の 1 要素 (提示の付帯情報) */
export interface CandidateMeta {
  id: string
  index: number
  t_ms: number
  tier: 'normal' | 'low'
  demoted_by?: 'fold' | 'min_gap'
  score: number
  src?: string
  end_hint_ms?: number
  box?: [number, number, number, number]
}

export function slotRanked(c: NormalizedCandidate): Ranked {
  const probs = c.slot_probs ?? {}
  const candidates = SERVER_SLOTS
    .map(s => ({ value: s, score: probs[s] ?? (s === c.server_slot ? c.score : 0) }))
    .sort((a, b) => b.score - a.score)
  return { top: c.server_slot, candidates }
}

export function toDraftJson(candidates: NormalizedCandidate[], ctx: CandidateDraftContext): { json: DraftJsonV1, meta: CandidateMeta[] } {
  const predictions: DraftPrediction[] = []
  const meta: CandidateMeta[] = []
  for (const c of candidates) {
    const id = c.id ?? candidateId(ctx.batchId, c.index)
    const ranked = slotRanked(c)
    const slotScore = ranked.candidates.find(r => r.value === c.server_slot)?.score ?? null
    predictions.push({ target_type: 'rally_candidate', target_id: id, field: 'start_ms', value: c.t_ms, score: c.score })
    predictions.push({ target_type: 'rally_candidate', target_id: id, field: 'server_slot', value: ranked, score: slotScore })
    meta.push({ id, index: c.index, t_ms: c.t_ms, tier: c.tier, demoted_by: c.demoted_by, score: c.score, src: c.src, end_hint_ms: c.rally_end_hint_ms, box: c.box })
  }
  return {
    json: { version: 1, batch_id: ctx.batchId, ai_model_version: ctx.aiModelVersion, match_id: ctx.matchId, input_hash: ctx.inputHash, predictions },
    meta
  }
}
