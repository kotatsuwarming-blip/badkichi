/**
 * 候補の列を組む (serve-start-assist REQ-002 / REQ-105 / REQ-010、純関数)
 *
 * 入力は ai_draft_field_states(match_id) の rally_candidate の行 (最新の版の start_ms / server_slot と状態)、
 * 最新の rally_candidate_imports.candidates (tier / 終了の参考値 / 枠)、候補から rally への写し (source_prediction_id)、
 * いま存在する rally の id。
 *
 * - open: 両項目が draft。または確定済みでも写し先の rally が消えている (取り消し REQ-010 で行を物理削除した) → もう一度提示する
 * - confirmed: 確定済みで写し先の rally が生きている
 * - rejected: 候補単位の却下 (start_ms が rejected)。同じセッションで再提示しない (REQ-105)
 * - 通常の提示は tier = normal だけ (low は疑い区間で出す、SSA-3 REQ-103)
 */
import type { ServerSlot } from './candidate-file.ts'
import type { CandidateMeta } from './to-draft-json.ts'
import type { Ranked } from '../ai-draft/draft-json.ts'

export interface FieldStateRow {
  target_type: string
  target_id: string
  field: string
  state: string
  prediction_id: string
  predicted_value: unknown
  resolved_value?: unknown
  score?: number | null
}

export interface CopyLink {
  /** 写し元 (候補) の予測 id */
  sourcePredictionId: string
  /** 写し先の rally id */
  rallyId: string
}

export type CandidateStatus = 'open' | 'confirmed' | 'rejected'

export interface ReviewCandidate {
  id: string
  /** ファイルの時刻 (ms)。再生時刻は toPlaybackMs で */
  startMs: number
  slot: ServerSlot
  slotRanked: Ranked | null
  score: number | null
  tier: 'normal' | 'low'
  status: CandidateStatus
  startPredictionId: string
  slotPredictionId: string
  endHintMs: number | null
  box: [number, number, number, number] | null
  /** 確定済みのとき写し先の rally id */
  rallyId: string | null
}

export interface BuildQueueInput {
  states: FieldStateRow[]
  meta: CandidateMeta[] | null
  copies: CopyLink[]
  liveRallyIds: Iterable<string>
}

function rankedOf(v: unknown): Ranked | null {
  if (v && typeof v === 'object' && 'top' in (v as Record<string, unknown>)) return v as Ranked
  return null
}

export function buildCandidateQueue(input: BuildQueueInput): ReviewCandidate[] {
  const live = new Set(input.liveRallyIds)
  const metaById = new Map((input.meta ?? []).map(m => [m.id, m]))
  const copyBySource = new Map<string, string[]>()
  for (const c of input.copies) {
    const arr = copyBySource.get(c.sourcePredictionId) ?? []
    arr.push(c.rallyId)
    copyBySource.set(c.sourcePredictionId, arr)
  }

  const byId = new Map<string, { start?: FieldStateRow, slot?: FieldStateRow }>()
  for (const r of input.states) {
    if (r.target_type !== 'rally_candidate') continue
    const e = byId.get(r.target_id) ?? {}
    if (r.field === 'start_ms') e.start = r
    if (r.field === 'server_slot') e.slot = r
    byId.set(r.target_id, e)
  }

  const out: ReviewCandidate[] = []
  for (const [id, e] of byId) {
    if (!e.start || !e.slot) continue
    const ranked = rankedOf(e.slot.predicted_value)
    const slot = (ranked?.top ?? e.slot.predicted_value) as ServerSlot
    const m = metaById.get(id)
    const liveCopy = (copyBySource.get(e.start.prediction_id) ?? []).find(rid => live.has(rid)) ?? null
    let status: CandidateStatus
    if (e.start.state === 'rejected') status = 'rejected'
    else if (e.start.state === 'draft') status = 'open'
    else status = liveCopy ? 'confirmed' : 'open'
    out.push({
      id,
      startMs: Number(e.start.predicted_value),
      slot,
      slotRanked: ranked,
      score: e.start.score ?? null,
      tier: m?.tier ?? 'normal',
      status,
      startPredictionId: e.start.prediction_id,
      slotPredictionId: e.slot.prediction_id,
      endHintMs: m?.end_hint_ms ?? null,
      box: m?.box ?? null,
      rallyId: liveCopy
    })
  }
  return out.sort((a, b) => a.startMs - b.startMs)
}

/** 次に提示する候補: 通常 (normal) で open、直前に確定したサーブより後の最初のもの */
export function nextCandidate(queue: ReviewCandidate[], afterMs: number | null): ReviewCandidate | null {
  return queue.find(c => c.status === 'open' && c.tier === 'normal' && (afterMs === null || c.startMs > afterMs)) ?? null
}

/** 残りの候補数 (通常・open・直前の確定より後) — REQ-008 */
export function remainingCount(queue: ReviewCandidate[], afterMs: number | null): number {
  return queue.filter(c => c.status === 'open' && c.tier === 'normal' && (afterMs === null || c.startMs > afterMs)).length
}
