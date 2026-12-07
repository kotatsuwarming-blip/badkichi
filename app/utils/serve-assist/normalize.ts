/**
 * 候補の正規化 (純関数) — serve-start-assist EDGE-001 (範囲外は無視)、EDGE-002 (±1 秒は 1 つに畳む)、EDGE-203 (直前から 6 秒未満は低しきい値)
 *
 * 入力はファイルの候補 (時刻順でなくてよい)。出力は時刻順で、tier を付け直したもの。
 * - EDGE-001: t_ms が負、またはファイルの長さを超える → 無視し、理由つきで件数に残す
 * - EDGE-002: 通常 (normal) の候補が ±1 秒以内に複数あれば、score の最も高い 1 つだけ normal、他は low
 * - EDGE-203: 直前の normal の候補から 6 秒未満の normal は low (正解の最小間隔は 6.7 秒)。提示では「直前の確定サーブ」で再判定する (SSA-2)
 */
import type { CandidateFileV1, CandidateRaw, CandidateTier } from './candidate-file.ts'

export const FOLD_WINDOW_MS = 1000
export const MIN_SERVE_GAP_MS = 6000

export interface NormalizedCandidate extends CandidateRaw {
  /** ファイル内の並び順 (候補 ID の生成に使う) */
  index: number
  tier: CandidateTier
  /** tier を下げた理由 (元が normal で low になった場合)。提示側の説明に使う */
  demoted_by?: 'fold' | 'min_gap'
}

export interface NormalizeResult {
  candidates: NormalizedCandidate[]
  skipped: Array<{ index: number, reason: string }>
  counts: { normal: number, low: number }
}

export function normalizeCandidates(file: CandidateFileV1): NormalizeResult {
  const skipped: NormalizeResult['skipped'] = []
  const kept: NormalizedCandidate[] = []
  file.candidates.forEach((c, index) => {
    if (c.t_ms < 0 || c.t_ms > file.source.duration_ms) {
      skipped.push({ index, reason: `t_ms ${c.t_ms} out of range 0..${file.source.duration_ms}` })
      return
    }
    kept.push({ ...c, index })
  })
  kept.sort((a, b) => a.t_ms - b.t_ms || a.index - b.index)

  // EDGE-002: normal 同士で ±1 秒以内の塊は score 最大だけ normal
  const normals = kept.filter(c => c.tier === 'normal')
  let i = 0
  while (i < normals.length) {
    let j = i
    while (j + 1 < normals.length && normals[j + 1]!.t_ms - normals[j]!.t_ms <= FOLD_WINDOW_MS) j++
    if (j > i) {
      const group = normals.slice(i, j + 1)
      const best = group.reduce((a, b) => (b.score > a.score ? b : a))
      for (const g of group) {
        if (g !== best) {
          g.tier = 'low'
          g.demoted_by = 'fold'
        }
      }
    }
    i = j + 1
  }

  // EDGE-203: 直前の normal から 6 秒未満の normal は low
  let prevNormal: number | null = null
  for (const c of kept) {
    if (c.tier !== 'normal') continue
    if (prevNormal !== null && c.t_ms - prevNormal < MIN_SERVE_GAP_MS) {
      c.tier = 'low'
      c.demoted_by = 'min_gap'
      continue
    }
    prevNormal = c.t_ms
  }

  const counts = { normal: kept.filter(c => c.tier === 'normal').length, low: kept.filter(c => c.tier === 'low').length }
  return { candidates: kept, skipped, counts }
}
