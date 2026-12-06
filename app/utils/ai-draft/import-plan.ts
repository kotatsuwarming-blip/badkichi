/**
 * 下書き JSON の取り込み計画 (純関数)。DB に触らない。
 *
 * ai-draft-loop REQ-006 (冪等)、REQ-007 (確定の無い項目だけ現在の値に反映)、REQ-008 (shots の行が無ければ生成。
 * rallies はラリー確認が作るので本単位では生成しない = 2 段の流れ)、REQ-025 (rally_candidate)、EDGE-001 (無い対象はスキップ)、
 * EDGE-004 (同じ batch_id で中身が違えば拒否)。
 */
import { createHash } from 'node:crypto'
import type { DraftJsonV1, DraftPrediction, FieldValue, Ranked, TargetType } from './draft-json.ts'

/** 取り込み前に DB から読む状態 */
export interface ImportContext {
  /** 同じ batch_id の既存予測の input_hash (無ければ null) */
  existingBatchHash: string | null | undefined
  /** 試合に属する (論理削除されていない) rally の id */
  rallyIds: Set<string>
  /** rally_id → (shot_number → shot_id) */
  shots: Map<string, Map<number, string>>
  /** 人の確定がある項目: `${target_type}:${target_id}:${field}` */
  resolvedKeys: Set<string>
}

/** shots に作る行。id は適用時に決まる */
export interface NewShot { rally_id: string, shot_number: number }

export type TargetRef = { kind: 'id', id: string } | { kind: 'new_shot', rally_id: string, shot_number: number }

export interface PlannedPrediction {
  target_type: TargetType
  target: TargetRef
  field: string
  value: FieldValue
  score: number | null
}

export type RallyUpdate = Partial<{
  video_start_timestamp_ms: number
  serving_team: string
  server_player_id: string
  server_position: string
  end_reason: string
  land_x: number
  land_y: number
}>

export type ShotUpdate = Partial<{
  annotated_timestamp_ms: number
  annotated_timestamp_precision: 'approx'
  hit_player_id: string
  shot_type: string
  hit_x: number
  hit_y: number
  annotation_source: 'ai'
  ai_model_version: string
  ai_confidence: number | null
}>

export interface Skipped { index: number, reason: string }

export type ImportPlan
  = { status: 'duplicate' }
    | { status: 'hash_mismatch', existing: string, incoming: string }
    | {
      status: 'ok'
      predictions: PlannedPrediction[]
      newShots: NewShot[]
      rallyUpdates: Map<string, RallyUpdate>
      /** key は shot id、または新規なら `new:${rally_id}:${shot_number}` */
      shotUpdates: Map<string, ShotUpdate>
      skipped: Skipped[]
    }

export const newShotKey = (rallyId: string, shotNumber: number) => `new:${rallyId}:${shotNumber}`

/** 候補 ID が無いときの決定的な uuid (v5 風: sha1(batch_id + index) を uuid の形に) */
export function candidateId(batchId: string, index: number): string {
  const h = createHash('sha1').update(`${batchId}\u0000${index}`).digest('hex').slice(0, 32)
  const b = `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${((parseInt(h.slice(16, 18), 16) & 0x3f) | 0x80).toString(16).padStart(2, '0')}${h.slice(18, 20)}-${h.slice(20, 32)}`
  return b
}

const topOf = (v: FieldValue): string => (typeof v === 'object' && v !== null && 'top' in v ? (v as Ranked).top : String(v))

function rallyColumns(field: string, value: FieldValue): RallyUpdate | null {
  switch (field) {
    case 'start_ms': return { video_start_timestamp_ms: value as number }
    case 'end_ms': return null // 列なし。予測としてだけ残す (対象項目表)
    case 'serving_team': return { serving_team: value as string }
    case 'server_player_id': return { server_player_id: value as string }
    case 'server_position': return { server_position: value as string }
    case 'end_reason': return { end_reason: value as string }
    case 'land': {
      const c = value as { x: number, y: number }
      return { land_x: c.x, land_y: c.y }
    }
  }
  return null
}

function shotColumns(field: string, value: FieldValue): ShotUpdate | null {
  switch (field) {
    case 'timestamp_ms': return { annotated_timestamp_ms: value as number, annotated_timestamp_precision: 'approx' }
    case 'hit_player_id': return { hit_player_id: value as string }
    case 'shot_type': return { shot_type: topOf(value) }
    case 'hit': {
      const c = value as { x: number, y: number }
      return { hit_x: c.x, hit_y: c.y }
    }
  }
  return null
}

export function planImport(json: DraftJsonV1, ctx: ImportContext): ImportPlan {
  if (ctx.existingBatchHash !== null && ctx.existingBatchHash !== undefined) {
    return ctx.existingBatchHash === json.input_hash
      ? { status: 'duplicate' }
      : { status: 'hash_mismatch', existing: ctx.existingBatchHash, incoming: json.input_hash }
  }

  const predictions: PlannedPrediction[] = []
  const newShots: NewShot[] = []
  const newShotKeys = new Set<string>()
  const rallyUpdates = new Map<string, RallyUpdate>()
  const shotUpdates = new Map<string, ShotUpdate>()
  const skipped: Skipped[] = []
  const seen = new Set<string>()

  json.predictions.forEach((p: DraftPrediction, index: number) => {
    // 対象の解決
    let target: TargetRef
    if (p.target_type === 'rally_candidate') {
      target = { kind: 'id', id: p.target_id ?? candidateId(json.batch_id, index) }
    } else if (p.target_type === 'rally') {
      if (!p.target_id || !ctx.rallyIds.has(p.target_id)) {
        skipped.push({ index, reason: `rally ${p.target_id} not found` })
        return
      }
      target = { kind: 'id', id: p.target_id }
    } else {
      // shot: target_id があれば既存行、無ければ anchor から既存行を探し、無ければ生成
      if (p.target_id) {
        target = { kind: 'id', id: p.target_id }
      } else {
        const a = p.anchor!
        if (!ctx.rallyIds.has(a.rally_id)) {
          skipped.push({ index, reason: `rally ${a.rally_id} not found (anchor)` })
          return
        }
        const existing = ctx.shots.get(a.rally_id)?.get(a.shot_number)
        if (existing) target = { kind: 'id', id: existing }
        else {
          target = { kind: 'new_shot', rally_id: a.rally_id, shot_number: a.shot_number }
          const k = newShotKey(a.rally_id, a.shot_number)
          if (!newShotKeys.has(k)) {
            newShotKeys.add(k)
            newShots.push({ rally_id: a.rally_id, shot_number: a.shot_number })
          }
        }
      }
    }

    // 1 バッチ 1 対象 1 項目 1 行 (一意制約と同じ鍵)。重複は後の方を捨てる
    const tkey = target.kind === 'id' ? target.id : newShotKey(target.rally_id, target.shot_number)
    const dup = `${p.target_type}:${tkey}:${p.field}`
    if (seen.has(dup)) {
      skipped.push({ index, reason: `duplicate ${dup} within batch` })
      return
    }
    seen.add(dup)
    predictions.push({ target_type: p.target_type, target, field: p.field, value: p.value, score: p.score ?? null })

    // 現在の値への反映 (REQ-007): 人の確定がある項目は変えない。rally_candidate は現在の値を持たない (REQ-025)
    if (p.target_type === 'rally_candidate') return
    if (target.kind === 'id' && ctx.resolvedKeys.has(`${p.target_type}:${target.id}:${p.field}`)) return
    if (p.target_type === 'rally') {
      const cols = rallyColumns(p.field, p.value)
      const rid = (target as { kind: 'id', id: string }).id
      if (cols) rallyUpdates.set(rid, { ...(rallyUpdates.get(rid) ?? {}), ...cols })
    } else {
      const cols = shotColumns(p.field, p.value)
      if (!cols) return
      const key = target.kind === 'id' ? target.id : newShotKey(target.rally_id, target.shot_number)
      const prev = shotUpdates.get(key) ?? { annotation_source: 'ai' as const, ai_model_version: json.ai_model_version, ai_confidence: null }
      const conf = prev.ai_confidence === null || prev.ai_confidence === undefined ? p.score ?? null : (p.score === null ? prev.ai_confidence : Math.min(prev.ai_confidence, p.score))
      shotUpdates.set(key, { ...prev, ...cols, ai_confidence: conf })
    }
  })

  return { status: 'ok', predictions, newShots, rallyUpdates, shotUpdates, skipped }
}
