/**
 * video-upload 型定義 (設計、VU-1 #128、2026-12-08)
 * 実装時は app/types/video-upload.ts (クライアント・サーバー共通) に置き、DB の行は app/types/supabase.ts の生成型を使う。
 * 🔵 = 要件に根拠、🟡 = 設計で補完
 */

// ---------- 台帳 (match_videos) 🔵 ----------

export type MatchVideoStatus = 'uploading' | 'uploaded' | 'ready' | 'deleted'
export type HoldKind = 'correction' | 'learning' | 'eval'
export type DeleteReason = 'no_hold' | 'stale' | 'user_request' | 'replaced' | 'upload_expired' | 'group_deleted'
export type VideoFormat = 'mp4' | 'mov' | 'webm'
export type Rotation = 0 | 90 | 180 | 270

/** ブラウザが mediainfo.js と <video> で読むメタデータ (REQ-004)。サーバーは中身を読まない (REQ-405) */
export interface VideoMeta {
  duration_ms: number
  fps: number
  width: number
  height: number
  rotation: Rotation
  format: VideoFormat
  /** 例: avc1 / hvc1 / vp09 */
  codec: string
}

/** 同意の 4 点 (REQ-002)。文言の版は BL-004 (#131) が決める */
export interface ConsentTerms {
  version: string
  upload: true
  analyze: true
  delete_after_input: true
  /** 原本 (映像) の学習利用。既定オン、その場で外せる (REQ-002 (4) / REQ-009) */
  learning_opt_in: boolean
}

/** コート 4 隅の校正 (REQ-005 / EDGE-002)。原本のピクセル座標。順序は手前左 → 手前右 → 奥右 → 奥左 (video-tap-annotation REQ-002 と同じ対応先) */
export interface CourtCorners {
  /** 静止画を切り出した時刻 (通常は first_serve_ms) */
  frame_ms: number
  points: [Point, Point, Point, Point]
  /** 画面外の隅 (手前 2 隅が映らない戸塚のような動画)。true の点は延長線上の推定値 */
  out_of_frame: [boolean, boolean, boolean, boolean]
}
export interface Point { x: number, y: number }

export interface MatchVideo {
  id: string
  match_id: string
  storage_key: string
  content_md5: string
  size_bytes: number
  meta: VideoMeta
  first_serve_ms: number | null
  match_end_ms: number | null
  court_corners: CourtCorners | null
  consent_at: string
  consent_terms: ConsentTerms
  learning_consent_at: string | null
  learning_consent_revoked_at: string | null
  dvc_registered_at: string | null
  dvc_version: string | null
  status: MatchVideoStatus
  delete_scheduled_at: string | null
  deleted_at: string | null
  delete_reason: DeleteReason | null
  created_at: string
  updated_at: string
}

export interface MatchVideoHold {
  id: string
  match_video_id: string
  kind: HoldKind
  set_at: string
  set_by: string
  cleared_at: string | null
  cleared_by: string | null
  note: string | null
}

export type MatchVideoEventKind
  = 'uploaded' | 'ready' | 'hold_set' | 'hold_cleared' | 'delete_scheduled' | 'delete_cancelled'
    | 'deleted' | 'consent' | 'learning_revoked' | 'dvc_registered' | 'dvc_orphaned' | 'replaced'

export interface MatchVideoEvent {
  id: string
  match_video_id: string
  kind: MatchVideoEventKind
  /** 'user:<uid>' / 'video-upload' / 'ai-draft-loop' / 'serve-start-assist' / 'badkichi-ai' / 'purge' */
  actor: string
  payload: Record<string, unknown> | null
  created_at: string
}

/** 画面向けのまとめ (GET /api/videos/by-match/:matchId) 🟡 */
export interface MatchVideoView {
  video: MatchVideo | null
  active_holds: HoldKind[]
  recent_events: MatchVideoEvent[]
}

// ---------- アップロード API (server/api/videos/uploads) 🔵 ----------

export interface UploadInitRequest {
  match_id: string
  content_md5: string
  size_bytes: number
  file_name: string
  meta: VideoMeta
  consent: ConsentTerms
}

export interface UploadInitResponse {
  match_video_id: string
  status: 'uploading' | 'uploaded'
  /** status = uploading のときだけ */
  upload_id?: string
  part_size?: number
  /** 再開時に既に上がっているパート番号 */
  uploaded_parts?: number[]
}

export interface UploadPartUrl { part_number: number, url: string, expires_at: string }
export interface UploadPartsResponse { parts: UploadPartUrl[] }

export interface UploadCompleteRequest { parts: Array<{ part_number: number, etag: string }> }

export interface MatchVideoPatch {
  first_serve_ms?: number
  match_end_ms?: number | null
  court_corners?: CourtCorners
}

export interface LearningConsentPatch { granted: boolean }

// ---------- サーバー内の契約 (video-analysis-job / ai-draft-loop が呼ぶ) 🔵 ----------

export interface VideoStorage {
  /** 契約 1: ready のときだけ署名 URL (既定 12 時間)。URL はログに出さない */
  issueVideoReadUrl(matchVideoId: string, ttlSec?: number): Promise<{ url: string, expires_at: string }>
  /** 契約 2: 保持の理由の付け外し (SQL 関数 video_add_hold / video_clear_hold の包み) */
  addHold(matchVideoId: string, kind: HoldKind, by: string, note?: string): Promise<void>
  clearHold(matchVideoId: string, kind: HoldKind, by: string, note?: string): Promise<void>
}

/** ready になったときのフック。video-analysis-job (VAJ-2) が登録し、1 段目のジョブを作る */
export type OnVideoReady = (matchVideoId: string) => Promise<void>

// ---------- 値 (runtimeConfig.video) 🟡 ----------

export interface VideoConfig {
  maxBytes: number // 4 GiB
  maxDurationMs: number // 3 h
  partSizeBytes: number // 32 MiB
  uploadTtlHours: number // 24
  signedUrlTtlSec: number // 43200
  graceDays: number // 7
  staleDays: number // 90
  learningDefaultOn: boolean // true
}

// ---------- ブラウザ側の状態機械 (useVideoUpload) 🟡 ----------

export type UploadPhase
  = 'idle' | 'checking' | 'hashing' | 'initializing' | 'uploading' | 'completing'
    | 'uploaded' | 'ready' | 'error'

export interface UploadProgress {
  phase: UploadPhase
  /** 0〜1。hashing は読んだバイト、uploading は送ったバイトの割合 */
  ratio: number
  bytes_done: number
  bytes_total: number
  error?: { code: string, message: string }
}
