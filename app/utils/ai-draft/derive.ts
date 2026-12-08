/**
 * 下書き状態の導出 (ai-draft-loop REQ-003) — 純関数
 *
 * DB 側の `ai_draft_field_states(match_id)` と同じ規則を TS で持つ (画面側で予測と確定の行から直接導くとき用)。
 * - 最新の予測に対する確定だけを見る。確定は「最新の予測を参照するもの」か、
 *   「予測を参照しない (人の新規入力) で最新の予測より後のもの」
 * - 確定なし → draft、confirmed → confirmed、corrected → corrected、rejected → rejected (現在の値は null。人が見たので corrected と同じ扱い)
 * - 却下 (rejected) が意味を持つのは「存在の否定」(rally_candidate / shot_candidate の候補単位) と空でもよい項目だけ (REQ-003、作者確認 2026-12-08)。
 *   値の項目 (サーバー・左右・球種・打者・時刻) は訂正だけ。画面側はその区別で操作を出し分ける
 */

export type DraftState = 'draft' | 'confirmed' | 'corrected' | 'rejected'

export interface PredictionLike {
  id: string
  value: unknown
  createdAt: string
}

export interface ResolutionLike {
  id: string
  predictionId: string | null
  kind: 'confirmed' | 'corrected' | 'rejected'
  value: unknown
  createdAt: string
}

export interface FieldState {
  state: DraftState
  latestPrediction: PredictionLike | null
  latestResolution: ResolutionLike | null
  /** 現在の値として採る値。rejected は null、確定があれば確定の値、無ければ予測の値 */
  currentValue: unknown
}

const byCreatedDesc = <T extends { createdAt: string }>(a: T, b: T) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0)

/** 1 項目 (target_type, target_id, field) の予測と確定の列から状態を導く */
export function deriveFieldState(predictions: PredictionLike[], resolutions: ResolutionLike[]): FieldState {
  const latestPrediction = [...predictions].sort(byCreatedDesc)[0] ?? null
  if (!latestPrediction) {
    // 予測の無い項目 (人が最初から入力した値だけ)。最新の確定があればその kind
    const r = [...resolutions].sort(byCreatedDesc)[0] ?? null
    return { state: r ? r.kind : 'draft', latestPrediction: null, latestResolution: r, currentValue: r && r.kind !== 'rejected' ? r.value : null }
  }
  const candidates = resolutions
    .filter(r => r.predictionId === latestPrediction.id || (r.predictionId === null && r.createdAt > latestPrediction.createdAt))
    .sort(byCreatedDesc)
  const latestResolution = candidates[0] ?? null
  if (!latestResolution) return { state: 'draft', latestPrediction, latestResolution: null, currentValue: latestPrediction.value }
  return {
    state: latestResolution.kind,
    latestPrediction,
    latestResolution,
    currentValue: latestResolution.kind === 'rejected' ? null : latestResolution.value
  }
}

/** 統計の母数用 (REQ-023): 状態の列から「未確認 n / N」を数える。rejected も「人が見た」ので確認済みに数える */
export function countUnconfirmed(states: Iterable<DraftState>): { unconfirmed: number, total: number } {
  let unconfirmed = 0
  let total = 0
  for (const s of states) {
    total += 1
    if (s === 'draft') unconfirmed += 1
  }
  return { unconfirmed, total }
}
