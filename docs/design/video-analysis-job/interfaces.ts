/**
 * video-analysis-job 型定義 (設計、VAJ-1 #129、2026-12-13)
 * 実装時は app/types/video-analysis-job.ts (クライアント・サーバー共通) と server/utils/analysis/ に置く。
 * ワーカー契約の型は badkichi-ai 側 (Python) と JSON Schema で共有する (worker-contract-v1.md)。
 * 🔵 = 要件に根拠、🟡 = 設計で補完
 */
import type { CourtCorners, VideoMeta } from '../video-upload/interfaces'

// ---------- 台帳 (analysis_jobs) 🔵 ----------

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
  /** 1 段目の特徴量を再利用するときの元ジョブ (2 段目) 🟡 */
  features_from_job_id: string | null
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
  kind: AnalysisJobEventKind
  actor: string
  payload: Record<string, unknown> | null
  created_at: string
}

// ---------- ワーカー契約 v1 (worker-contract-v1.md) 🔵 ----------

export interface WorkerJobInput {
  contract_version: 1
  job_id: string
  stage: AnalysisStage
  video: {
    /** 署名 GET URL (12 時間)。最初に全部取得する */
    url: string
    expires_at: string
    duration_ms: number
    fps: number
    width: number
    height: number
    rotation: 0 | 90 | 180 | 270
    content_md5: string
  }
  court_corners: CourtCorners
  segment: { from_ms: number, to_ms: number } | null
  segments: RallySegment[] | null
  camera_near_team: 'A' | 'B' | null
  players: PlayerBox[] | null
  /** 1 段目の特徴量マニフェストの署名 GET URL 🟡 */
  features_from: { manifest_url: string, expires_at: string } | null
  requested_outputs: RequestedOutput[]
  outputs: {
    /** 'analysis/<job_id>/' */
    prefix: string
    put_urls: {
      candidates: string | null
      draft: string | null
      features_manifest: string | null
      /** '{name}' を置き換えて使うテンプレート 🟡 */
      features_prefix_put: string | null
      log: string
    }
    expires_at: string
  }
  callback: { base_url: string, token: string }
  limits: { deadline_at: string, progress_interval_sec: number }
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

export interface WorkerProgress { processed_ms: number }
export interface WorkerFailure { error_kind: Exclude<AnalysisErrorKind, 'timeout' | 'provider'>, detail: string }

/** 特徴量 v1 のマニフェスト (features/manifest.json) 🔵 */
export interface FeaturesManifest {
  version: 1
  job_id: string
  video: { content_md5: string, duration_ms: number, normalized_fps: number }
  segment: { from_ms: number, to_ms: number }
  extractors: Record<string, { name: string, version: string, license?: string }>
  tables: Array<{ name: string, key: string, rows?: number, columns: string[] }>
}

// ---------- 基盤の抽象 (server/utils/analysis/provider.ts) 🟡 ----------

export interface AnalysisProviderClient {
  /** ジョブを起動して基盤側の呼び出し id を返す。timeoutSec は REQ-106 の二重の守り */
  startJob(input: WorkerJobInput, opts: { timeoutSec: number, gpu?: string }): Promise<{ provider_call_id: string }>
  cancelJob(providerCallId: string): Promise<void>
  describeJob(providerCallId: string): Promise<{ state: 'pending' | 'running' | 'succeeded' | 'failed' | 'unknown', gpu_sec?: number }>
}

// ---------- サーバー内の契約 🔵 ----------

/** video-upload の onVideoReady に登録する 1 段目の起動 (VAJ-2) */
export type StartServeStage = (matchVideoId: string, by: string) => Promise<{ job_id: string } | { skipped: 'active_job_exists' | 'not_ready' }>

/** serve-start-assist (セットの確定) から呼ぶ 2 段目の起動 (VAJ-4) */
export type StartShotsStage = (input: { match_id: string, segments: RallySegment[], by: string, players?: PlayerBox[] }) => Promise<{ job_id: string } | { skipped: 'active_job_exists' | 'video_missing' }>

// ---------- API (api-endpoints.md) 🔵 ----------

export interface CreateJobRequest { match_video_id: string, stage: AnalysisStage }
export interface JobsByMatchResponse {
  jobs: AnalysisJob[]
  /** 直近の 1 段目 / 2 段目 (画面の状態表示用) */
  latest: { serve: AnalysisJob | null, shots: AnalysisJob | null }
  /** NFR-202: 推定の解析時間 (秒) */
  eta_sec: number | null
}

// ---------- 値 (runtimeConfig.analysis) 🟡 ----------

export interface AnalysisConfig {
  provider: AnalysisProvider // 'modal' (本番) / 'fake' (CI)
  contractVersion: 1
  timeoutFactor: number // 5 (動画の長さ × 5)
  timeoutMaxSec: number // 86400
  signedUrlTtlSec: number // 43200
  progressIntervalSec: number // 30
  etaFactor: number // 1.5 (区間の長さ × 係数 = 推定時間)
  gpuPricePerSec: number // 円。Modal T4 の目安から。運用で更新
  gpu: string // 'T4' | 'A10G' …
  operatorUserIds: string[] // 運営者 (NFR-302)。管理者ロールが入れば置き換え
}
