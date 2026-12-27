/**
 * video-upload 型定義 (VU-3 #134)。設計 docs/design/video-upload/interfaces.ts (VU-1) を実装に写したもの。
 * クライアント (composable / 画面) とサーバー (server/api/videos) で共有する。DB の行は ~/types/supabase.ts の生成型。
 */

export type MatchVideoStatus = 'uploading' | 'uploaded' | 'ready' | 'deleted'
export type HoldKind = 'correction' | 'learning' | 'eval'
export type DeleteReason = 'no_hold' | 'stale' | 'user_request' | 'replaced' | 'upload_expired' | 'group_deleted'
export type VideoFormat = 'mp4' | 'mov' | 'webm'
export type Rotation = 0 | 90 | 180 | 270

/** ブラウザが mediainfo.js で読むメタデータ (REQ-004)。サーバーは中身を読まない (REQ-405) */
export interface VideoMeta {
  duration_ms: number
  fps: number
  width: number
  height: number
  rotation: Rotation
  format: VideoFormat
  /** 例: avc1 / hvc1 / vp09。読めなければ null */
  codec: string | null
}

/** 同意の 4 点 (REQ-002)。文言の版は docs/legal/video-consent-and-privacy.md §1 */
export interface ConsentTerms {
  version: string
  upload: boolean
  analyze: boolean
  delete_after_input: boolean
  /** 原本 (映像) の学習利用。既定オン、その場で外せる (REQ-002 (4) / REQ-009) */
  learning_opt_in: boolean
}

export interface Point { x: number, y: number }

/** コート 4 隅の校正 (REQ-005 / EDGE-002)。原本のピクセル座標。手前左 → 手前右 → 奥右 → 奥左。入力は VU-4 */
export interface CourtCorners {
  frame_ms: number
  points: [Point, Point, Point, Point]
  out_of_frame: [boolean, boolean, boolean, boolean]
}

/** 台帳の 1 行 (画面向け。列名は DB のまま) */
export interface MatchVideo {
  id: string
  match_id: string
  storage_key: string
  content_md5: string
  size_bytes: number
  file_name: string | null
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
  upload_part_size: number | null
  upload_expires_at: string | null
  delete_scheduled_at: string | null
  deleted_at: string | null
  delete_reason: DeleteReason | null
  created_at: string
  updated_at: string
}

export type MatchVideoEventKind
  = 'uploaded' | 'ready' | 'hold_set' | 'hold_cleared' | 'delete_scheduled' | 'delete_cancelled'
    | 'deleted' | 'consent' | 'learning_revoked' | 'dvc_registered' | 'dvc_orphaned' | 'replaced'

export interface MatchVideoEvent {
  id: string
  kind: MatchVideoEventKind
  actor: string
  payload: Record<string, unknown> | null
  created_at: string
}

/** GET /api/videos/by-match/:matchId。有効な原本が無ければ video = null。直近の削除済みの行は last_deleted (REQ-203 の表示) */
export interface MatchVideoView {
  video: MatchVideo | null
  active_holds: HoldKind[]
  recent_events: MatchVideoEvent[]
  last_deleted: Pick<MatchVideo, 'deleted_at' | 'delete_reason'> | null
  /** 校正がまだ無いときの提案 (VU-4) */
  reusable_corners: ReusableCorners | null
  /** 直近の解析ジョブ (VAJ-2 の台帳)。無ければ null。進捗の画面は VAJ-5、ここは「いま何が起きているか」の 1 行のため */
  latest_job: { id: string, stage: 'serve' | 'shots', status: 'queued' | 'running' | 'done' | 'failed', progress_ms: number, total_ms: number, error_kind: string | null, created_at: string, phase: 'download' | 'prepare' | 'analyze' | null } | null
}

// ---------- アップロード API (server/api/videos/uploads) ----------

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
  /** 再開時に既に上がっているパート番号 (REQ-101) */
  uploaded_parts?: number[]
  /** 前の原本を置き換えた (REQ-107) */
  replaced?: boolean
}

export interface UploadPartUrl { part_number: number, url: string, expires_at: string }
export interface UploadPartsResponse { parts: UploadPartUrl[] }

/** PATCH /api/videos/:id。区間 (VU-3) と校正 (VU-4)。保存後にサーバーが ready を判定する (REQ-007) */
export interface MatchVideoPatch {
  first_serve_ms?: number
  match_end_ms?: number | null
  court_corners?: CourtCorners
}

/** PATCH の応答: 台帳の行と、ready になったときに作った解析ジョブ (VAJ-2) */
export interface MatchVideoPatchResponse {
  video: MatchVideo
  became_ready: boolean
  /** 1 段目のジョブ id (作れたとき)。既に動いているジョブがあれば null */
  job_id: string | null
}

/** 再利用できる校正 (REQ-005): 同じ試合の前の原本か、グループの直近の原本 (解像度と向きが同じ) */
export interface ReusableCorners {
  source: 'previous_video' | 'group_recent'
  corners: CourtCorners
}

// ---------- 値 (runtimeConfig.public.video、ブラウザが検査に使う) ----------

export interface VideoLimits {
  maxBytes: number
  maxDurationMs: number
  partSizeBytes: number
  learningDefaultOn: boolean
}

// ---------- ブラウザ側の状態機械 (useVideoUpload) ----------

export type UploadPhase
  = 'idle' | 'checking' | 'hashing' | 'initializing' | 'uploading' | 'completing'
    | 'uploaded' | 'error'

export interface UploadProgress {
  phase: UploadPhase
  /** 0〜1。hashing は読んだバイト、uploading は送ったバイトの割合 */
  ratio: number
  bytes_done: number
  bytes_total: number
  error: { code: string, message: string } | null
}

/** ブラウザ側の検査結果のコード (i18n: video.errors.*)。probe_unavailable = 動画を読む部品を読み込めなかった (再読み込みで直る、VU-6 #271) */
export type FileCheckCode = 'unsupported_format' | 'too_large' | 'too_long' | 'unreadable' | 'probe_unavailable'

/** メタデータで取れなかった項目 (i18n: video.probeItems.*) */
export type ProbeMissingItem = 'video_track' | 'duration' | 'fps' | 'width' | 'height'

/**
 * メタデータ読み取りの結果 (VU-6 #271)。
 * chunk_failed = mediainfo.js のチャンク / WASM を読み込めなかった (再ビルド後の古いタブ。ファイルの問題ではない)
 * unreadable = 部品は動いたがファイルから必要な情報が取れなかった (missing に項目)
 */
export type ProbeOutcome
  = { ok: true, meta: VideoMeta }
    | { ok: false, reason: 'chunk_failed' }
    | { ok: false, reason: 'unreadable', missing: ProbeMissingItem[] }
