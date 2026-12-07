/**
 * ai-draft-loop 型定義 (設計、2026-12-06 ADL-1)
 *
 * 実装は app/types/ai-draft-loop.ts に置く (ADL-2 以降)。DB 生成型 (app/types/supabase.ts) は
 * gen-types CI が作るので、ここでは「意味のある型」だけを定義する。
 * 根拠: docs/spec/ai-draft-loop/requirements.md REQ-001〜005、REQ-025〜027、対象項目表
 */

// ---------- 対象と項目 (対象項目表) 🔵 ----------

/** 予測・確定の対象。rally_candidate はラリー行が無い段階の候補 (REQ-025) */
export type TargetType = 'shot' | 'rally' | 'rally_candidate' | 'shot_candidate'

export type RallyField
  = | 'start_ms'
    | 'end_ms'
    | 'serving_team'
    | 'server_player_id'
    | 'server_position'
    | 'end_reason'
    | 'land' // land_x / land_y を 1 項目として扱う (座標は対で訂正する)

export type ShotField
  = | 'timestamp_ms'
    | 'hit_player_id'
    | 'shot_type'
    | 'hit' // hit_x / hit_y

/** 候補の項目 (REQ-025)。server_slot は画面の左右 */
export type RallyCandidateField = 'start_ms' | 'server_slot'

export type Field = RallyField | ShotField | RallyCandidateField

/** 画面の左右で表したサーバーのスロット (serve-start-assist note.md §5) */
export type ServerSlot = 'nearL' | 'nearR' | 'farL' | 'farR'

/** jsonb の value。項目ごとの型は FieldValue で縛る */
export type Coord = { x: number, y: number }
export type FieldValue
  = | number // start_ms / end_ms / timestamp_ms (動画 ms)
    | string // serving_team / server_player_id / server_position / end_reason / hit_player_id / shot_type
    | ServerSlot
    | Coord

// ---------- 二層スキーマの行 (REQ-001 / REQ-002) 🔵 ----------

export interface AiPrediction {
  id: string
  matchId: string
  targetType: TargetType
  targetId: string
  field: Field
  value: FieldValue
  aiModelVersion: string
  /** 0〜1。null = 不明 (EDGE-003) */
  score: number | null
  /** 推論バッチ / 解析ジョブの ID。同じ batch_id の再取り込みは何も足さない (REQ-006) */
  batchId: string
  inputHash: string | null
  /** 写し (REQ-026) の元候補。通常は null */
  sourcePredictionId: string | null
  createdAt: string
}

export type ResolutionKind = 'confirmed' | 'corrected' | 'rejected'

export interface HumanResolution {
  id: string
  /** 元予測。人が最初から入力した値は null */
  predictionId: string | null
  matchId: string
  targetType: TargetType
  targetId: string
  field: Field
  /** rejected のとき null */
  value: FieldValue | null
  kind: ResolutionKind
  /** その項目 (またはラリー) が操作対象になってから確定までの ms。一括確認のショットは 0 (REQ-016) */
  leadTimeMs: number | null
  /** 退会で null (確定は残す) */
  userId: string | null
  createdAt: string
}

// ---------- 導出 (REQ-003) 🔵 ----------

/** 項目ごとの下書き状態。列には持たず導出する */
export type DraftState = 'draft' | 'confirmed' | 'corrected' | 'rejected'

export interface FieldDraft {
  targetType: TargetType
  targetId: string
  field: Field
  state: DraftState
  latestPrediction: AiPrediction | null
  latestResolution: HumanResolution | null
}

// ---------- 試合の印 (REQ-009 / REQ-019) 🔵 ----------

export type MatchDraftStatus = 'none' | 'imported' | 'in_review' | 'reviewed'

export interface MatchDraftInfo {
  matchId: string
  /** 評価専用。true の確定は学習に使わない (ADR-020 §3) */
  evalHoldout: boolean
  draftStatus: MatchDraftStatus
  draftModelVersion: string | null
  draftImportedAt: string | null
}

// ---------- 確定を書く操作の入力 (ADL-3 が使う。RPC の引数) 🔵 ----------

export interface ResolutionInput {
  predictionId: string | null
  targetType: TargetType
  targetId: string
  field: Field
  kind: ResolutionKind
  value: FieldValue | null
  leadTimeMs: number | null
}

// ---------- 下書き JSON v1 の骨 (REQ-304。契約の本文は draft-json-v1.md、A3 で確定) 🟡 ----------

export interface DraftJsonPrediction {
  target_type: TargetType
  /** shot / rally は既存行の id。rally_candidate は候補 ID (無ければ取り込み側が batch_id と index から生成) */
  target_id: string | null
  field: Field
  value: FieldValue
  score: number | null
  /** shot で target_id が null のときの宛先。行が無ければ本体が shot_candidate として置く (REQ-008 改訂 2026-12-08)。本文は draft-json-v1.md */
  anchor?: { rally_id: string, shot_number: number }
}

export interface DraftJsonV1 {
  version: 1
  batch_id: string
  ai_model_version: string
  match_id: string
  input_hash: string
  predictions: DraftJsonPrediction[]
}
