/**
 * 解析ジョブの状態の純関数 (VAJ-5 #140): 進捗、推定時間 (NFR-202)、失敗の案内 (NFR-201)、候補 0 件 (REQ-105)、未読の完了 (REQ-301)。
 * 画面とサーバーで共有。文言は i18n のキーを返す (REQ-404)。
 */
import type { AnalysisErrorKind, AnalysisJob, AnalysisOutputManifest } from '~/types/video-analysis-job'

export type JobView = Pick<AnalysisJob, 'id' | 'stage' | 'status' | 'progress_ms' | 'total_ms' | 'error_kind' | 'created_at' | 'started_at' | 'finished_at' | 'outputs'>

/** 進捗 0〜100 (running / done)。queued は 0 */
export function progressPercent(j: Pick<JobView, 'status' | 'progress_ms' | 'total_ms'>): number {
  if (j.status === 'done') return 100
  if (j.total_ms <= 0) return 0
  return Math.max(0, Math.min(100, Math.round((j.progress_ms / j.total_ms) * 100)))
}

/** 推定の解析時間 (秒) = 区間の長さ × 係数 (NFR-202)。running なら残り */
export function etaSec(j: Pick<JobView, 'status' | 'progress_ms' | 'total_ms'>, etaFactor: number): number | null {
  if (j.status !== 'queued' && j.status !== 'running') return null
  const remainingMs = Math.max(0, j.total_ms - (j.status === 'running' ? j.progress_ms : 0))
  return Math.ceil((remainingMs / 1000) * etaFactor)
}

/** 失敗の種類 → 利用者ができること (NFR-201)。i18n `video.analysis.advice.*` のキー */
export const FAILURE_ADVICE: Record<AnalysisErrorKind, 'reupload' | 'recalibrate' | 'retry' | 'contact'> = {
  video_unreadable: 'reupload',
  calibration_missing: 'recalibrate',
  internal: 'retry',
  timeout: 'retry',
  provider: 'retry',
  contract_mismatch: 'contact'
}

export function failureAdvice(kind: string | null): 'reupload' | 'recalibrate' | 'retry' | 'contact' {
  return FAILURE_ADVICE[(kind ?? 'internal') as AnalysisErrorKind] ?? 'retry'
}

/** 1 段目が完了したが候補 0 件 (REQ-105) → 撮影条件の案内 */
export function zeroCandidates(j: Pick<JobView, 'stage' | 'status'> & { outputs?: unknown }): boolean {
  if (j.stage !== 'serve' || j.status !== 'done') return false
  const counts = (j.outputs as AnalysisOutputManifest | null | undefined)?.files?.candidates?.counts
  return !!counts && (counts.normal ?? 0) === 0
}

/** 失敗・完了のうち、利用者がまだ見ていないもの (REQ-301)。seenAt は端末に持つ (localStorage) */
export function unseenCompletion(events: Array<{ kind: string, created_at: string }>, seenAt: string | null): { kind: 'done' | 'failed', at: string } | null {
  const latest = events
    .filter(e => e.kind === 'done' || e.kind === 'failed')
    .sort((a, b) => b.created_at.localeCompare(a.created_at))[0]
  if (!latest) return null
  if (seenAt && seenAt >= latest.created_at) return null
  return { kind: latest.kind as 'done' | 'failed', at: latest.created_at }
}

/** 利用者に見せる outputs: 候補の件数と警告だけ (マニフェストの gpu_sec / duration_sec / worker_version / キーは出さない) */
export type PublicOutputs = { files: { candidates: { counts: Record<string, number> | null } | null }, warnings: string[] } | null

export function publicOutputs(outputs: unknown): PublicOutputs {
  const m = outputs as AnalysisOutputManifest | null | undefined
  if (!m) return null
  return { files: { candidates: m.files?.candidates ? { counts: m.files.candidates.counts ?? null } : null }, warnings: m.warnings ?? [] }
}

/** 利用者向けの応答から運営者だけの列を落とす (REQ-303)。outputs も公開用の形に絞る */
export function stripOperatorFields<T extends Partial<AnalysisJob>>(j: T): Omit<T, 'error_detail' | 'cost_estimate' | 'gpu_sec' | 'outputs'> & { outputs: PublicOutputs } {
  const { error_detail: _d, cost_estimate: _c, gpu_sec: _g, outputs, ...rest } = j
  return { ...rest, outputs: publicOutputs(outputs) }
}
