/**
 * video-analysis-job の型 (VAJ-1 設計 docs/design/video-analysis-job/interfaces.ts の台帳の部分。VAJ-2 #137)
 * ワーカー契約 v1 の型 (WorkerJobInput など) は VAJ-3 で足す
 */
import type { CourtCorners, VideoMeta } from './video-upload'

export type AnalysisStage = 'serve' | 'shots'
export type AnalysisStatus = 'queued' | 'running' | 'done' | 'failed'
export type RequestedOutput = 'candidates' | 'draft' | 'features'
export type AnalysisErrorKind = 'video_unreadable' | 'calibration_missing' | 'internal' | 'timeout' | 'contract_mismatch' | 'provider'
export type AnalysisProvider = 'modal' | 'runpod' | 'fly' | 'fake'

/** 2 段目の入力: 確定した rally の区間 (REQ-107) */
export interface RallySegment {
  rally_id: string
  from_ms: number
  to_ms: number
  serving_team?: 'A' | 'B'
  server_slot?: 'nearL' | 'nearR' | 'farL' | 'farR'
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
