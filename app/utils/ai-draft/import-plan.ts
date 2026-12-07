/**
 * 下書き JSON の取り込み計画 (純関数)。DB に触らない。
 *
 * ai-draft-loop REQ-006 (冪等)、REQ-007 / REQ-008 (改訂 2026-12-08: 取り込みは予測を置くだけで、rallies / shots の現在の値は
 * 書かない。行の無いショットは shot_candidate として置き、人の確定 (ラリー一括確認) が行を作る)、REQ-025 (rally_candidate)、
 * EDGE-001 (無い対象はスキップ)、EDGE-004 (同じ batch_id で中身が違えば拒否)。
 */
import { createHash } from 'node:crypto'
import type { DraftJsonV1, DraftPrediction, FieldValue, TargetType } from './draft-json.ts'

/** DB に置く target_type。JSON の `shot` は、行が無ければ `shot_candidate` になる */
export type StoredTargetType = TargetType | 'shot_candidate'

/** 取り込み前に DB から読む状態 */
export interface ImportContext {
  /** 同じ batch_id の既存予測の input_hash (無ければ null) */
  existingBatchHash: string | null | undefined
  /** 試合に属する (論理削除されていない) rally の id */
  rallyIds: Set<string>
  /** rally_id → (shot_number → shot_id)。既にある (人が作った、または確定で作られた) ショット */
  shots: Map<string, Map<number, string>>
}

export interface ShotAnchor { rally_id: string, shot_number: number }

export interface PlannedPrediction {
  target_type: StoredTargetType
  target_id: string
  field: string
  value: FieldValue
  score: number | null
  /** shot_candidate だけ持つ (DB の CHECK と同じ) */
  anchor: ShotAnchor | null
}

export interface Skipped { index: number, reason: string }

export type ImportPlan
  = { status: 'duplicate' }
    | { status: 'hash_mismatch', existing: string, incoming: string }
    | { status: 'ok', predictions: PlannedPrediction[], skipped: Skipped[] }

/** sha1 の先頭 128 bit を uuid (v5 風) の形にする */
function sha1Uuid(input: string): string {
  const h = createHash('sha1').update(input).digest('hex').slice(0, 32)
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${((parseInt(h.slice(16, 18), 16) & 0x3f) | 0x80).toString(16).padStart(2, '0')}${h.slice(18, 20)}-${h.slice(20, 32)}`
}

/** rally_candidate の候補 ID (REQ-025): 候補ファイルに id が無いとき、変換側 (serve-assist/to-draft-json.ts) が batch_id + 候補の並び順から決定的に作る */
export function candidateId(batchId: string, index: number): string {
  return sha1Uuid(`${batchId}\u0000${index}`)
}

/**
 * shot_candidate の候補 ID。宛先 (rally_id + shot_number) から決定的に作るので、版 (batch) をまたいで同じ候補を指し、
 * 状態の導出 (最新の予測とそれに対する確定) がそのまま効く。
 */
export function shotCandidateId(rallyId: string, shotNumber: number): string {
  return sha1Uuid(`shot_candidate\u0000${rallyId}\u0000${shotNumber}`)
}

export function planImport(json: DraftJsonV1, ctx: ImportContext): ImportPlan {
  if (ctx.existingBatchHash !== null && ctx.existingBatchHash !== undefined) {
    return ctx.existingBatchHash === json.input_hash
      ? { status: 'duplicate' }
      : { status: 'hash_mismatch', existing: ctx.existingBatchHash, incoming: json.input_hash }
  }

  const predictions: PlannedPrediction[] = []
  const skipped: Skipped[] = []
  const seen = new Set<string>()

  json.predictions.forEach((p: DraftPrediction, index: number) => {
    // 対象の解決
    let targetType: StoredTargetType = p.target_type
    let targetId: string
    let anchor: ShotAnchor | null = null
    if (p.target_type === 'rally_candidate') {
      // 候補 ID は契約で必須 (1 候補の全項目で同じ ID)。無い JSON は parseDraftJson で弾かれる。保険として並び順から作る
      targetId = p.target_id ?? candidateId(json.batch_id, index)
    } else if (p.target_type === 'rally') {
      if (!p.target_id || !ctx.rallyIds.has(p.target_id)) {
        skipped.push({ index, reason: `rally ${p.target_id} not found` })
        return
      }
      targetId = p.target_id
    } else if (p.target_id) {
      // shot: 既存行の id
      targetId = p.target_id
    } else {
      // shot: anchor から既存行を探し、無ければ shot_candidate (行は人の確定が作る、REQ-008)
      const a = p.anchor!
      if (!ctx.rallyIds.has(a.rally_id)) {
        skipped.push({ index, reason: `rally ${a.rally_id} not found (anchor)` })
        return
      }
      const existing = ctx.shots.get(a.rally_id)?.get(a.shot_number)
      if (existing) {
        targetId = existing
      } else {
        targetType = 'shot_candidate'
        targetId = shotCandidateId(a.rally_id, a.shot_number)
        anchor = { rally_id: a.rally_id, shot_number: a.shot_number }
      }
    }

    // 1 バッチ 1 対象 1 項目 1 行 (一意制約と同じ鍵)。重複は後の方を捨てる
    const dup = `${targetType}:${targetId}:${p.field}`
    if (seen.has(dup)) {
      skipped.push({ index, reason: `duplicate ${dup} within batch` })
      return
    }
    seen.add(dup)
    predictions.push({ target_type: targetType, target_id: targetId, field: p.field, value: p.value, score: p.score ?? null, anchor })
  })

  return { status: 'ok', predictions, skipped }
}
