/**
 * ファイルの時刻と YouTube の時刻のずれ (serve-start-assist REQ-113、純関数)
 *
 * 候補の時刻はアップロードしたファイルの先頭からの ms。再生は YouTube なので、ファイルと YouTube の長さを比べ、
 * 差が 0.5 秒以内ならずれ 0 とみなす。超えるなら最初の候補で人が合わせた修正量を記憶し、以降の全候補に同じ修正量を足す。
 */

export const ALIGN_THRESHOLD_MS = 500

export interface LengthAlignment {
  /** 長さの差が閾値以内 → 修正量 0 でよい */
  aligned: boolean
  /** YouTube − ファイル (ms)。正なら YouTube の方が長い */
  diffMs: number
}

export function lengthAlignment(fileDurationMs: number, youtubeDurationMs: number, thresholdMs = ALIGN_THRESHOLD_MS): LengthAlignment {
  const diffMs = Math.round(youtubeDurationMs - fileDurationMs)
  return { aligned: Math.abs(diffMs) <= thresholdMs, diffMs }
}

/** 候補の時刻 (ファイル) → 再生の時刻 (YouTube)。修正量が未設定 (null) なら 0 */
export function toPlaybackMs(candidateMs: number, offsetMs: number | null | undefined): number {
  return Math.max(0, Math.round(candidateMs + (offsetMs ?? 0)))
}

/** 最初の候補で人がフレームを合わせたときの修正量 = 合わせた再生時刻 − 候補の時刻 */
export function offsetFromAlignment(candidateMs: number, alignedPlaybackMs: number): number {
  return Math.round(alignedPlaybackMs - candidateMs)
}
