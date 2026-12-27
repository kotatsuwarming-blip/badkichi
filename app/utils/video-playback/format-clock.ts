/** 動画の時刻の表示 (m:ss.ss)。ラリー確認の候補カードと同じ書式 (SSA-10 #286: 履歴の表にも動画時刻を出す) */
export function formatClock(ms: number | null | undefined): string {
  if (ms == null) return '-'
  const total = Math.floor(ms / 1000)
  const m = Math.floor(total / 60)
  const s = total % 60
  const frac = Math.floor((ms % 1000) / 10)
  return `${m}:${String(s).padStart(2, '0')}.${String(frac).padStart(2, '0')}`
}
