/**
 * video-analysis-job の型 (VAJ-1 設計 docs/design/video-analysis-job/interfaces.ts の台帳の部分。VAJ-2 #137)
 * ワーカー契約 v1 の型 (WorkerJobInput など) は VAJ-3 (#138) で追加。docs/design/video-analysis-job/worker-contract-v1.md
 */
import type { CourtCorners, VideoMeta } from './video-upload'

/** serve = 1 段目 / shots = 2 段目 / shots_refine = 2 段目の後半: 人が確定した打球時刻から打者・球種を作り直す (ADL-21b #426、REQ-039) */
export type AnalysisStage = 'serve' | 'shots' | 'shots_refine'
export type AnalysisStatus = 'queued' | 'running' | 'done' | 'failed'
export type RequestedOutput = 'candidates' | 'draft' | 'features'
export type AnalysisErrorKind = 'video_unreadable' | 'calibration_missing' | 'internal' | 'timeout' | 'contract_mismatch' | 'provider'
export type AnalysisProvider = 'modal' | 'runpod' | 'fly' | 'fake'
/** 解析の段階 (VAJ-5b #235): download = 動画の取得、prepare = 正規化、analyze = 解析 */
export type AnalysisPhase = 'download' | 'prepare' | 'analyze'
export const ANALYSIS_PHASES: AnalysisPhase[] = ['download', 'prepare', 'analyze']

/** 2 段目の入力: 確定した rally の区間 (REQ-107) */
export interface RallySegment {
  rally_id: string
  from_ms: number
  to_ms: number
  serving_team?: 'A' | 'B'
  server_slot?: 'nearL' | 'nearR' | 'farL' | 'farR'
  /** サーブ時点の画面のスロット → 選手 uuid (シングルスは 2 鍵、ダブルスは 4 鍵。揃わないラリーは無し。VAJ-4d #273) */
  slot_players?: Partial<Record<'nearL' | 'nearR' | 'farL' | 'farR', string>>
  /** このラリーで手前側に映るチーム (rallies.camera_near_team)。ワーカーが打順の偶奇でスロットをチームに落とすのに使う (VAJ-4c #274) */
  camera_near_team?: 'A' | 'B' | null
  /** shots_refine だけ: 人が確定した打球時刻 (shots の現在の値。論理削除と却下済み候補は含まない)。ワーカーは音の検出をせずこの時刻で打者・球種を出す (ADL-21b #426) */
  shots?: RefineShot[]
}

export interface RefineShot {
  shot_id: string
  shot_number: number
  timestamp_ms: number
}

/** 最初のサーブ時点の「枠 → 選手」(serve-start-assist REQ-304、任意) */
export interface PlayerBox {
  box: [number, number, number, number]
  player_id: string
  team: 'A' | 'B'
  position: 'left' | 'right'
}

/** 台帳の `input`: URL とトークンを除いた入力の写し (再実行の材料、REQ-101) */
export interface AnalysisInputSnapshot {
  video: Omit<VideoMeta, 'format' | 'codec'> & { content_md5: string }
  court_corners: CourtCorners
  segment: { from_ms: number, to_ms: number } | null
  segments: RallySegment[] | null
  camera_near_team: 'A' | 'B' | null
  players: PlayerBox[] | null
  /** 1 段目の特徴量を再利用するときの元ジョブ (2 段目) */
  features_from_job_id: string | null
}

export interface OutputFileRef {
  key: string
  sha256: string
  bytes: number
  version?: number
  counts?: Record<string, number>
}

/** 完了コールバックの本文。台帳の `outputs` にそのまま残す */
export interface AnalysisOutputManifest {
  contract_version: 1
  job_id: string
  worker_version: string
  duration_sec: number
  gpu_sec: number | null
  files: {
    candidates: OutputFileRef | null
    draft: OutputFileRef | null
    features: OutputFileRef | null
    log: OutputFileRef
  }
  normalized: { width: number, height: number, fps: number }
  warnings: string[]
}

export interface AnalysisJob {
  id: string
  match_id: string
  match_video_id: string
  stage: AnalysisStage
  status: AnalysisStatus
  requested_outputs: RequestedOutput[]
  input: AnalysisInputSnapshot
  contract_version: number
  worker_version: string | null
  provider: AnalysisProvider
  provider_call_id: string | null
  progress_ms: number
  /** 解析の段階 (VAJ-5b)。running の間だけ意味を持つ。ワーカーの /progress の任意項目 */
  phase: AnalysisPhase | null
  total_ms: number
  started_at: string | null
  finished_at: string | null
  deadline_at: string | null
  error_kind: AnalysisErrorKind | null
  /** 運営者だけ (画面には出さない) */
  error_detail: string | null
  outputs: AnalysisOutputManifest | null
  duration_sec: number | null
  gpu_sec: number | null
  cost_estimate: number | null
  created_by: string
  created_at: string
  updated_at: string
}

export type AnalysisJobEventKind = 'queued' | 'started' | 'output_received' | 'imported' | 'done' | 'failed' | 'timeout' | 'cancelled' | 'retried'
export interface AnalysisJobEvent {
  id: string
  job_id: string
  match_id: string
  seq: number
  kind: AnalysisJobEventKind
  actor: string
  payload: Record<string, unknown> | null
  created_at: string
}

/** 動画分析数 (REQ-006)。ビュー analysis_usage の 1 行 */
export interface AnalysisUsageRow {
  group_id: string
  stage: AnalysisStage
  month: string
  done_count: number
  gpu_sec: number | null
  cost_estimate: number | null
}

// ---------- ワーカー契約 v1 (VAJ-3)。docs/design/video-analysis-job/worker-contract-v1.md ----------

export const WORKER_CONTRACT_VERSION = 1 as const

/** 特徴量のファイル名 (署名 PUT URL を名前ごとに渡す。契約 §1 の `features_prefix_put` テンプレートの代わり) */
export const FEATURE_FILE_NAMES = ['pose.parquet', 'shuttle.parquet', 'court.json', 'audio_onsets.parquet', 'identity.parquet', 'tracks.parquet'] as const
export type FeatureFileName = typeof FEATURE_FILE_NAMES[number]

export interface WorkerJobInput {
  contract_version: 1
  job_id: string
  /** 取り込み先の試合 (2 段目の draft.json の match_id。契約 v1 への任意項目の追加、2026-12-22) */
  match_id: string
  stage: AnalysisStage
  video: {
    /** 原本の署名 GET URL (12 時間)。最初に全部取得する */
    url: string
    expires_at: string
    duration_ms: number
    fps: number
    width: number
    height: number
    rotation: number
    content_md5: string
  }
  court_corners: CourtCorners
  segment: { from_ms: number, to_ms: number } | null
  segments: RallySegment[] | null
  camera_near_team: 'A' | 'B' | null
  players: PlayerBox[] | null
  /** 1 段目の特徴量 (署名 GET)。2 段目で任意。`files` はファイル名ごとの署名 GET URL (VAJ-3c: 2 段目がラリーの終わりを pose から決めるために要る。任意項目の追加、契約 v1 のまま) */
  features_from: { manifest_url: string, files?: Partial<Record<FeatureFileName, string>> } | null
  requested_outputs: RequestedOutput[]
  outputs: {
    /** analysis/<job_id>/ */
    prefix: string
    put_urls: {
      candidates: string | null
      draft: string | null
      features_manifest: string | null
      /** 特徴量のファイルごとの署名 PUT URL (名前は FEATURE_FILE_NAMES) */
      features: Partial<Record<FeatureFileName, string>> | null
      log: string
    }
    expires_at: string
  }
  callback: { base_url: string, token: string }
  limits: { deadline_at: string, progress_interval_sec: number }
}

export interface WorkerProgress { processed_ms: number, phase?: AnalysisPhase }
export type WorkerFailureKind = Exclude<AnalysisErrorKind, 'timeout' | 'provider'>
export interface WorkerFailure { error_kind: WorkerFailureKind, detail: string }

/** 完了処理の結果 (complete の応答) */
export interface CompleteJobResult {
  status: 'done'
  imported: Record<string, unknown> | null
}
