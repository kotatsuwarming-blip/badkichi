/**
 * ai-draft-loop の画面側の型 (ADL-3 #114)。設計 docs/design/ai-draft-loop/interfaces.ts の必要な部分。
 * 予測・確定の行そのものは Supabase の生成型 (app/types/supabase.ts) を使い、ここは RPC の戻りと画面の導出だけ。
 */
import type { DraftState } from '~/utils/ai-draft/derive'

export type DraftTargetType = 'shot' | 'rally' | 'rally_candidate' | 'shot_candidate'
/** void = 取り消し (ADL-5 #177)。最新が void なら draft と同じ。確認モードの却下の取り消しに使う (ADL-25 #439) */
export type ResolutionKind = 'confirmed' | 'corrected' | 'rejected' | 'void'

/** `ai_draft_field_states(p_match_id)` の 1 行 */
export interface FieldStateRow {
  target_type: DraftTargetType
  target_id: string
  field: string
  state: DraftState
  prediction_id: string | null
  predicted_value: unknown
  score: number | null
  ai_model_version: string | null
  resolution_id: string | null
  resolution_kind: ResolutionKind | null
  resolved_value: unknown
  lead_time_ms: number | null
}

/** shot_candidate の宛先 (ai_predictions.anchor) */
export interface CandidateAnchor {
  candidateId: string
  rallyId: string
  shotNumber: number
  /** 写し先の shot (ai_predictions.source_prediction_id で辿る)。あれば候補は行になっている (打順が振り直されていても、ADL-22 #432) */
  shotId?: string | null
}

/** `resolve_ai_drafts(p_match_id, p_items)` の 1 項目 */
export interface ResolutionInput {
  prediction_id: string | null
  target_type: DraftTargetType
  target_id: string
  field: string
  kind: ResolutionKind
  value: unknown
  lead_time_ms: number | null
}
