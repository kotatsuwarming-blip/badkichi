/**
 * マルチパートの分割 (video-upload REQ-003 / REQ-101)。S3 のパート番号は 1 始まり、最後のパートだけ短くてよい。
 */
export function partCount(sizeBytes: number, partSize: number): number {
  if (sizeBytes <= 0 || partSize <= 0) return 0
  return Math.ceil(sizeBytes / partSize)
}

/** パート番号 (1 始まり) のバイト範囲 [start, end)。範囲外は null */
export function partRange(partNumber: number, sizeBytes: number, partSize: number): { start: number, end: number } | null {
  const n = partCount(sizeBytes, partSize)
  if (partNumber < 1 || partNumber > n) return null
  const start = (partNumber - 1) * partSize
  return { start, end: Math.min(start + partSize, sizeBytes) }
}

/** まだ上がっていないパート番号 (再開 REQ-101) */
export function remainingParts(sizeBytes: number, partSize: number, uploaded: number[]): number[] {
  const done = new Set(uploaded)
  const out: number[] = []
  for (let i = 1; i <= partCount(sizeBytes, partSize); i++) if (!done.has(i)) out.push(i)
  return out
}

/** 番号の列を幅 width ずつの区間 [from, to] に分ける (署名 URL をまとめて取る単位) */
export function chunkRanges(partNumbers: number[], width: number): Array<{ from: number, to: number }> {
  const sorted = [...partNumbers].sort((a, b) => a - b)
  const out: Array<{ from: number, to: number }> = []
  for (let i = 0; i < sorted.length; i += width) {
    const slice = sorted.slice(i, i + width)
    out.push({ from: slice[0]!, to: slice[slice.length - 1]! })
  }
  return out
}
