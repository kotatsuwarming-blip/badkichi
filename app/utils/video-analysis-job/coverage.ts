/**
 * 解析が区間の途中で終わっているか (SSA-13 #295、純関数)。
 * 1 段目のジョブの区間 (`input.segment`) と、ワーカーの打ち切り (`outputs.warnings` の `segment_capped:<秒>`、VAJ-6b) から
 * 「解析は m:ss まで」を導き、試合の終わり (`match_end_ms`、無ければ動画の末尾) より手前なら利用者に知らせる。
 * 以前 (VAJ-6b) は「dev だけの挙動なので利用者向けの表示は作らない」としたが、本番でも区間の指定が短いときに同じ見え方になる (inbox #290)。
 * 画面 (ラリー確認・動画ページ) で共有。文言は i18n (REQ-404)
 */

export interface CoverageJob {
  stage: string
  status: string
  input: { segment: { from_ms: number, to_ms: number } | null } | null
  outputs: { warnings: string[] } | null
}

/** 原本の台帳 (`match_videos`) の必要な列。動画の長さは meta の中 */
export interface CoverageVideo {
  meta: { duration_ms: number }
  match_end_ms: number | null
}

export interface PartialCoverage {
  /** 解析が及んだ末尾 (動画の時刻) */
  analyzedUntilMs: number
  /** 試合の終わり = match_end_ms、無ければ動画の末尾 */
  matchEndMs: number
  /** ワーカーの上限で打ち切られたときの上限 (秒)。区間の指定が短いだけなら null */
  capSec: number | null
}

/** これ未満の差は「途中」とみなさない (区間の丸め・末尾の余白) */
export const COVERAGE_TOLERANCE_MS = 1000

/** `segment_capped:<秒>` の秒。無ければ null */
export function parseSegmentCap(warnings: string[] | null | undefined): number | null {
  for (const w of warnings ?? []) {
    const m = /^segment_capped:(\d+)$/.exec(w)
    if (m) return Number(m[1])
  }
  return null
}

/**
 * 1 段目が完了していて、解析の末尾が試合の終わりより COVERAGE_TOLERANCE_MS 以上手前なら PartialCoverage。それ以外は null。
 * 解析の末尾 = 区間の to_ms。打ち切りがあれば min(to_ms, from_ms + 上限)
 */
export function partialCoverage(job: CoverageJob | null | undefined, video: CoverageVideo | null | undefined): PartialCoverage | null {
  if (!job || !video || job.stage !== 'serve' || job.status !== 'done') return null
  const seg = job.input?.segment
  if (!seg) return null
  const capSec = parseSegmentCap(job.outputs?.warnings)
  const analyzedUntilMs = capSec == null ? seg.to_ms : Math.min(seg.to_ms, seg.from_ms + capSec * 1000)
  const matchEndMs = Math.min(video.meta.duration_ms, video.match_end_ms ?? video.meta.duration_ms)
  if (analyzedUntilMs + COVERAGE_TOLERANCE_MS >= matchEndMs) return null
  return { analyzedUntilMs, matchEndMs, capSec }
}

/** 動画の時刻を m:ss で (案内文用。候補カードの m:ss.ss より粗い) */
export function formatMinSec(ms: number): string {
  const total = Math.floor(ms / 1000)
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`
}
