/**
 * サーブ候補ファイル v1 の型と検査 (serve-start-assist REQ-001 / NFR-301。契約の本文は docs/design/serve-start-assist/candidate-file-v1.md)
 *
 * 解析ジョブ (video-analysis-job の 1 段目、中身は ~/dev/badkichi-ai の serve_combine.py + server_slot_clf.py) が出す。
 * 純関数だけ。サーバー側 (Nitro) と統合テストからも読むので、実行時に `~/` の別名を使わない。
 */

export const CANDIDATE_FILE_VERSION = 1

export const SERVER_SLOTS = ['nearL', 'nearR', 'farL', 'farR'] as const
export type ServerSlot = typeof SERVER_SLOTS[number]
export type CandidateTier = 'normal' | 'low'

export interface CandidateFileSource {
  video_sha256?: string
  fps?: number
  /** ファイルの長さ。YouTube の長さと比べてずれ 0 とみなすかを決める (REQ-113)。EDGE-001 の範囲検査にも使う */
  duration_ms: number
  generated_at?: string
  /** 候補を出したモデルの版 (ai_predictions.ai_model_version)。無ければ取り込み側が渡す */
  model_version?: string
}

export interface CandidateRaw {
  /** 候補 ID (uuid)。無ければ取り込み側が batch_id と並び順から決定的に作る (ai-draft-loop REQ-025) */
  id?: string
  /** 動画 (ファイル) 先頭からの ms */
  t_ms: number
  tier: CandidateTier
  /** 0〜1 */
  score: number
  /** 生成元の種別 (hit+clf / clf / ...)。学習側の診断用 */
  src?: string
  server_slot: ServerSlot
  slot_probs?: Partial<Record<ServerSlot, number>>
  /** 検出した人物の枠 [x1, y1, x2, y2] (ピクセル)。REQ-304 の選手対応の種 */
  box?: [number, number, number, number]
  /** ラリー終了の参考値 (ms)。提示の区間に使う */
  rally_end_hint_ms?: number
}

export interface CandidateFileV1 {
  version: 1
  source: CandidateFileSource
  /** 生成時点の手前チーム。セット設定の `camera_near_team` と食い違えばセット設定が正 (EDGE-106) */
  camera_near_team?: 'A' | 'B'
  candidates: CandidateRaw[]
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const isMs = (v: unknown) => typeof v === 'number' && Number.isFinite(v)

export type CandidateFileParseResult = { ok: true, file: CandidateFileV1 } | { ok: false, errors: string[] }

/** 形式の誤りは全部まとめて返し、1 件も取り込まない。未知の版は拒否 (NFR-301) */
export function parseCandidateFile(input: unknown): CandidateFileParseResult {
  const errors: string[] = []
  if (typeof input !== 'object' || input === null) return { ok: false, errors: ['root must be an object'] }
  const j = input as Record<string, unknown>
  if (j.version !== CANDIDATE_FILE_VERSION) {
    // 版が違えば中身を見ない (項目の意味が変わっている可能性があるため)
    return { ok: false, errors: [`unsupported candidate file version ${String(j.version)} (supported: ${CANDIDATE_FILE_VERSION})`] }
  }
  const src = j.source as Record<string, unknown> | undefined
  if (typeof src !== 'object' || src === null) errors.push('source must be an object')
  else {
    if (!isMs(src.duration_ms) || (src.duration_ms as number) <= 0) errors.push('source.duration_ms must be a positive number (ms)')
    if (src.fps !== undefined && (!isMs(src.fps) || (src.fps as number) <= 0)) errors.push('source.fps must be a positive number')
  }
  if (j.camera_near_team !== undefined && j.camera_near_team !== 'A' && j.camera_near_team !== 'B') errors.push('camera_near_team must be A or B')
  if (!Array.isArray(j.candidates)) {
    errors.push('candidates must be an array')
    return { ok: false, errors }
  }
  j.candidates.forEach((c: unknown, i: number) => {
    const at = `candidates[${i}]`
    if (typeof c !== 'object' || c === null) {
      errors.push(`${at} must be an object`)
      return
    }
    const q = c as Record<string, unknown>
    if (q.id !== undefined && (typeof q.id !== 'string' || !UUID_RE.test(q.id))) errors.push(`${at}.id must be a uuid`)
    if (!isMs(q.t_ms)) errors.push(`${at}.t_ms must be a number (ms)`)
    if (q.tier !== 'normal' && q.tier !== 'low') errors.push(`${at}.tier must be normal or low`)
    if (typeof q.score !== 'number' || q.score < 0 || q.score > 1) errors.push(`${at}.score must be 0..1`)
    if (typeof q.server_slot !== 'string' || !(SERVER_SLOTS as readonly string[]).includes(q.server_slot)) errors.push(`${at}.server_slot must be one of ${SERVER_SLOTS.join('/')}`)
    if (q.slot_probs !== undefined) {
      const sp = q.slot_probs as Record<string, unknown>
      if (typeof sp !== 'object' || sp === null || Object.entries(sp).some(([k, v]) => !(SERVER_SLOTS as readonly string[]).includes(k) || typeof v !== 'number')) errors.push(`${at}.slot_probs must map slots to numbers`)
    }
    if (q.rally_end_hint_ms !== undefined && !isMs(q.rally_end_hint_ms)) errors.push(`${at}.rally_end_hint_ms must be a number (ms)`)
    if (q.box !== undefined && (!Array.isArray(q.box) || q.box.length !== 4 || q.box.some(v => typeof v !== 'number'))) errors.push(`${at}.box must be [x1, y1, x2, y2]`)
  })
  return errors.length ? { ok: false, errors } : { ok: true, file: input as CandidateFileV1 }
}
