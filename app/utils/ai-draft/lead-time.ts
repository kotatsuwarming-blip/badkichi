/**
 * 作業時間 (lead_time_ms) の計測 — ai-draft-loop REQ-016 / REQ-017 / EDGE-002 — 純関数
 *
 * 「その項目 (またはラリー) が操作対象になってから確定が書かれるまで」の時間から、
 * 60 秒 (設定値) を超える無操作とタブ非表示の区間を除いたもの。
 * 画面側 (ADL-3) は操作のたびに `activity`、タブの表示切り替えで `hidden` / `visible` を記録し、確定時に `leadTimeMs` を呼ぶ。
 */

export type LeadTimeEventKind = 'focus' | 'activity' | 'hidden' | 'visible'

export interface LeadTimeEvent {
  /** ms (performance.now() でも Date.now() でも、同じ基準なら何でもよい) */
  t: number
  kind: LeadTimeEventKind
}

export interface LeadTimeOptions {
  /** これを超える無操作の区間は数えない (REQ-017。既定 60 秒) */
  idleThresholdMs?: number
}

export const DEFAULT_IDLE_THRESHOLD_MS = 60_000

/**
 * events は時刻順でなくてよい。最初の `focus` (無ければ最初のイベント) から `until` までを数える。
 * 区間ごとに: 連続する 2 つの時点の差が閾値以下なら加算、超えたら捨てる。`hidden` から次の `visible` までは捨てる。
 */
export function leadTimeMs(events: LeadTimeEvent[], until: number, opts: LeadTimeOptions = {}): number {
  const idle = opts.idleThresholdMs ?? DEFAULT_IDLE_THRESHOLD_MS
  const sorted = [...events].sort((a, b) => a.t - b.t)
  const startIdx = sorted.findIndex(e => e.kind === 'focus')
  const seq = startIdx >= 0 ? sorted.slice(startIdx) : sorted
  if (seq.length === 0) return 0

  let total = 0
  let prev = seq[0]!.t
  let hidden = false
  for (const e of seq.slice(1)) {
    const gap = e.t - prev
    if (!hidden && gap <= idle) total += gap
    if (e.kind === 'hidden') hidden = true
    if (e.kind === 'visible') hidden = false
    prev = e.t
  }
  const tail = until - prev
  if (!hidden && tail > 0 && tail <= idle) total += tail
  return Math.max(0, Math.round(total))
}

/**
 * ラリー単位の一括確認 (REQ-016): ラリー属性の確定にはラリーが操作対象になってからの時間、ショットの確定には 0 を入れる。
 * 戻り値は項目ごとの lead_time_ms。
 */
export function splitRallyLeadTime<T extends { targetType: 'rally' | 'shot' | 'rally_candidate' | 'shot_candidate' }>(items: T[], rallyLeadTimeMs: number): Array<T & { leadTimeMs: number }> {
  return items.map(it => ({ ...it, leadTimeMs: it.targetType === 'shot' || it.targetType === 'shot_candidate' ? 0 : rallyLeadTimeMs }))
}
