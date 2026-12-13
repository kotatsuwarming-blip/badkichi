/**
 * unconfirmed — 統計チャートの「未確認」(ai-draft-loop REQ-023 / REQ-024) の純関数 (ADL-4 #115)
 *
 * stats_draft_unconfirmed は試合ごと 1 行。スコープ合計にしてから表示する。
 * 集計に入るのは確定した値だけなので、未確認は「チャートに混ざっていない母数の不足」。件数で見せ、割合が閾値を超えたら注意 (REQ-024)。
 */
import type { DraftUnconfirmedRow } from '~/types/shot-stats'

/** REQ-024 の注意表示のしきい値 (初期 50%) */
export const UNCONFIRMED_WARN_RATIO = 0.5

export function sumUnconfirmed(rows: DraftUnconfirmedRow[]): DraftUnconfirmedRow {
  const zero: DraftUnconfirmedRow = { match_id: '', unconfirmed_fields: 0, shot_candidates: 0, rally_candidates: 0, resolved_fields: 0 }
  return rows.reduce<DraftUnconfirmedRow>((acc, r) => ({
    match_id: '',
    unconfirmed_fields: acc.unconfirmed_fields + r.unconfirmed_fields,
    shot_candidates: acc.shot_candidates + r.shot_candidates,
    rally_candidates: acc.rally_candidates + r.rally_candidates,
    resolved_fields: acc.resolved_fields + r.resolved_fields
  }), zero)
}

/** 表示する「未確認 n 件」の n = 行のある項目の draft + ショット候補 + サーブ候補 */
export function unconfirmedTotal(s: DraftUnconfirmedRow): number {
  return s.unconfirmed_fields + s.shot_candidates + s.rally_candidates
}

/**
 * 未確認の割合 (0〜1) = 未確認 / (未確認 + 人が見た項目)。下書きが 1 つも無ければ null (表示しない)。
 * 候補 (行の無いショット・サーブ) は 1 本 1 件として数える
 */
export function unconfirmedRatio(s: DraftUnconfirmedRow): number | null {
  const n = unconfirmedTotal(s)
  const total = n + s.resolved_fields
  if (total <= 0) return null
  return n / total
}

export function shouldWarn(s: DraftUnconfirmedRow, threshold = UNCONFIRMED_WARN_RATIO): boolean {
  const r = unconfirmedRatio(s)
  return r !== null && r > threshold
}
