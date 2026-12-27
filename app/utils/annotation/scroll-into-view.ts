/**
 * 確認モードの焦点の行を見える位置へスクロールする (ADL-18 #367、作者の報告 2026-12-28)。
 * 3 打目以降に進むと行が画面の下に隠れ、動画と同時に見えなかった。行は data-testid="field-<targetId>-<field>" で引く。
 * 画面の中央に寄せる (block: center): 動画ペインは lg で sticky、狭い画面では上に居座るので、上端合わせだと隠れることがある
 */
export function scrollFieldIntoView(root: ParentNode | null | undefined, target: { targetId: string, field: string } | null): boolean {
  if (!root || !target) return false
  const el = root.querySelector<HTMLElement>(`[data-testid="field-${target.targetId}-${target.field}"]`)
  if (!el || typeof el.scrollIntoView !== 'function') return false
  el.scrollIntoView({ block: 'center', behavior: 'smooth' })
  return true
}
