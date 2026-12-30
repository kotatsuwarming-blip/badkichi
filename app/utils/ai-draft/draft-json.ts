/**
 * 下書き JSON v1 の型と検査 (ai-draft-loop REQ-304 の契約。本文は docs/design/ai-draft-loop/draft-json-v1.md)
 *
 * 推論側 (~/dev/badkichi-ai、将来は video-analysis-job のワーカー) が出す 1 バッチ分の予測。
 * ここは純関数だけ。サーバー側 (Nitro) と統合テストからも読むので、実行時に `~/` の別名を使わない (型だけなら消えるので可)。
 */
import { SHOT_TYPES } from '../../types/shot-annotation.ts'

export const DRAFT_JSON_VERSION = 1

export type TargetType = 'shot' | 'rally' | 'rally_candidate'

export const RALLY_FIELDS = ['start_ms', 'end_ms', 'serving_team', 'server_player_id', 'server_position', 'end_reason', 'land'] as const
export const SHOT_FIELDS = ['timestamp_ms', 'hit_player_id', 'shot_type', 'hit', 'hit_slot', 'hint_ms'] as const
/**
 * 軌跡のヒント (ML-16 #435): 音の候補と重ならない軌跡の事象 (折り返し・見失い区間の外挿)。worker は shot_candidate の
 * field = hint_ms、anchor.shot_number = HINT_SHOT_NUMBER_BASE + k で出す (音の候補の打順と重ねない)。行にはならない (一括確認は timestamp_ms を
 * 持つ候補だけを行にする)。人が焦点を置いて A で行にする (時刻順の位置) か、− で無いとする。未確認には数えない
 */
export const HINT_FIELD = 'hint_ms' as const
export const HINT_SHOT_NUMBER_BASE = 100
export function isHintShotNumber(n: number | null | undefined): boolean {
  return typeof n === 'number' && n >= HINT_SHOT_NUMBER_BASE
}
/**
 * 補助項目 (VAJ-4d #273): 予測の根拠として ai_predictions に残すだけで、現在の値の列が無く、確認モードにも出さず、人も確定しない。
 * DB 側は ai_draft_field_states が同じ一覧を除き、ai_draft_apply_current_value は何もしない (migration 20261227170000)
 */
export const AUX_SHOT_FIELDS = ['hit_slot'] as const
export const RALLY_CANDIDATE_FIELDS = ['start_ms', 'server_slot'] as const

export type RallyField = typeof RALLY_FIELDS[number]
export type ShotField = typeof SHOT_FIELDS[number]
export type RallyCandidateField = typeof RALLY_CANDIDATE_FIELDS[number]
export type Field = RallyField | ShotField | RallyCandidateField

export type Coord = { x: number, y: number }
/** 球種のように候補を複数出す項目は 1 行に候補配列として入れる (一意制約: 1 バッチ 1 対象 1 項目 1 行) */
export type Ranked = { top: string, candidates: Array<{ value: string, score: number }> }
export type FieldValue = number | string | Coord | Ranked

export interface DraftPrediction {
  target_type: TargetType
  /** shot / rally は既存行の id。rally_candidate は候補 ID (**必須**。候補ファイルの id、無ければ変換側が batch_id と候補の並び順から決定的に作る。1 候補の全項目で同じ ID)。shot は anchor でも指定できる */
  target_id: string | null
  /** shot の行が無いときの指定 (REQ-008)。rally_id は既存の rally。shot_number は 1 始まり */
  anchor?: { rally_id: string, shot_number: number }
  field: Field
  value: FieldValue
  score: number | null
}

export interface DraftJsonV1 {
  version: 1
  /** 推論バッチ / 解析ジョブの ID。同じ batch_id の再取り込みは何も足さない (REQ-006) */
  batch_id: string
  ai_model_version: string
  match_id: string
  /** 推論に使った入力のハッシュ。同じ batch_id で中身が違えば拒否 (EDGE-004) */
  input_hash: string
  predictions: DraftPrediction[]
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const TEAMS = ['A', 'B']
const POSITIONS = ['left', 'right']
const END_REASONS = ['floor', 'net', 'not_over', 'body', 'service_fault', 'unknown']
const SLOTS = ['nearL', 'nearR', 'farL', 'farR']

function isCoord(v: unknown): v is Coord {
  return typeof v === 'object' && v !== null && typeof (v as Coord).x === 'number' && typeof (v as Coord).y === 'number'
}

function isRanked(v: unknown): v is Ranked {
  if (typeof v !== 'object' || v === null) return false
  const r = v as Ranked
  return typeof r.top === 'string' && Array.isArray(r.candidates)
    && r.candidates.every(c => typeof c.value === 'string' && typeof c.score === 'number')
}

/** 項目ごとに value の形を検査する。shot_type は文字列か候補配列 (top が球種) */
export function validateValue(targetType: TargetType, field: Field, value: unknown): string | null {
  const str = (allowed: readonly string[]) => (typeof value === 'string' && allowed.includes(value) ? null : `value must be one of ${allowed.join('/')}`)
  const uuid = () => (typeof value === 'string' && UUID_RE.test(value) ? null : 'value must be a uuid')
  const ms = () => (typeof value === 'number' && Number.isInteger(value) && value >= 0 ? null : 'value must be a non-negative integer (ms)')
  if (targetType === 'rally') {
    switch (field as RallyField) {
      case 'start_ms': case 'end_ms': return ms()
      case 'serving_team': return str(TEAMS)
      case 'server_player_id': return uuid()
      case 'server_position': return str(POSITIONS)
      case 'end_reason': return str(END_REASONS)
      case 'land': return isCoord(value) ? null : 'value must be {x, y}'
    }
  }
  if (targetType === 'shot') {
    switch (field as ShotField) {
      case 'timestamp_ms': return ms()
      case 'hit_player_id': return uuid()
      case 'shot_type': {
        const top = isRanked(value) ? value.top : value
        return typeof top === 'string' && (SHOT_TYPES as readonly string[]).includes(top) ? null : 'shot_type must be a known type (string or {top, candidates})'
      }
      case 'hit': return isCoord(value) ? null : 'value must be {x, y}'
      case 'hint_ms': return ms() // 軌跡のヒント (ML-16 #435)。時刻と同じ検査
      case 'hit_slot': {
        // 打者と見たスロット (server_slot と同じ形。文字列か {top, candidates})。補助項目
        const top = isRanked(value) ? value.top : value
        return typeof top === 'string' && SLOTS.includes(top) ? null : 'hit_slot must be a slot (string or {top, candidates})'
      }
    }
  }
  if (targetType === 'rally_candidate') {
    switch (field as RallyCandidateField) {
      case 'start_ms': return ms()
      case 'server_slot': {
        // 文字列か、スロットの確率の候補配列 ({top, candidates}。top が採用するスロット)
        const top = isRanked(value) ? value.top : value
        return typeof top === 'string' && SLOTS.includes(top) ? null : 'server_slot must be a slot (string or {top, candidates})'
      }
    }
  }
  return `unknown field ${field} for ${targetType}`
}

export type ParseResult = { ok: true, json: DraftJsonV1 } | { ok: false, errors: string[] }

/** JSON 全体の検査。形式の誤りは取り込み前に全部まとめて返す (部分的に取り込まない) */
export function parseDraftJson(input: unknown): ParseResult {
  const errors: string[] = []
  if (typeof input !== 'object' || input === null) return { ok: false, errors: ['root must be an object'] }
  const j = input as Record<string, unknown>
  if (j.version !== DRAFT_JSON_VERSION) errors.push(`version must be ${DRAFT_JSON_VERSION}`)
  for (const k of ['batch_id', 'ai_model_version', 'match_id', 'input_hash'] as const) {
    if (typeof j[k] !== 'string' || (j[k] as string).length === 0) errors.push(`${k} must be a non-empty string`)
  }
  if (typeof j.match_id === 'string' && !UUID_RE.test(j.match_id)) errors.push('match_id must be a uuid')
  if (!Array.isArray(j.predictions)) {
    errors.push('predictions must be an array')
    return { ok: false, errors }
  }
  const fields: Record<TargetType, readonly string[]> = { rally: RALLY_FIELDS, shot: SHOT_FIELDS, rally_candidate: RALLY_CANDIDATE_FIELDS }
  j.predictions.forEach((p: unknown, i: number) => {
    const at = `predictions[${i}]`
    if (typeof p !== 'object' || p === null) {
      errors.push(`${at} must be an object`)
      return
    }
    const q = p as Record<string, unknown>
    const tt = q.target_type as TargetType
    if (!(tt in fields)) {
      errors.push(`${at}.target_type must be shot/rally/rally_candidate`)
      return
    }
    if (typeof q.field !== 'string' || !fields[tt].includes(q.field)) errors.push(`${at}.field ${String(q.field)} is not valid for ${tt}`)
    else {
      const err = validateValue(tt, q.field as Field, q.value)
      if (err) errors.push(`${at}.${err}`)
    }
    if (q.target_id !== null && q.target_id !== undefined && (typeof q.target_id !== 'string' || !UUID_RE.test(q.target_id))) errors.push(`${at}.target_id must be a uuid or null`)
    if (tt === 'shot' && (q.target_id === null || q.target_id === undefined)) {
      const a = q.anchor as { rally_id?: unknown, shot_number?: unknown } | undefined
      if (!a || typeof a.rally_id !== 'string' || !UUID_RE.test(a.rally_id) || typeof a.shot_number !== 'number' || !Number.isInteger(a.shot_number) || a.shot_number < 1) {
        errors.push(`${at}: shot without target_id needs anchor {rally_id, shot_number >= 1}`)
      }
    }
    if (tt === 'rally' && (q.target_id === null || q.target_id === undefined)) errors.push(`${at}: rally needs target_id (rows are created by rally review, not by import)`)
    if (tt === 'rally_candidate' && (q.target_id === null || q.target_id === undefined)) errors.push(`${at}: rally_candidate needs target_id (candidate id; the converter derives it from batch_id and the candidate's order)`)
    if (q.score !== null && q.score !== undefined && (typeof q.score !== 'number' || q.score < 0 || q.score > 1)) errors.push(`${at}.score must be 0..1 or null`)
  })
  return errors.length ? { ok: false, errors } : { ok: true, json: input as DraftJsonV1 }
}
