/**
 * ラリー確認の質問の段階化 (serve-start-assist REQ-115 / 116、SSA-14 #369、作者の報告 inbox #285)。
 * 1 つの候補に重なる 3 つの疑い — (a) 予測との食い違い (REQ-101)、(b) 間隔の超過 (REQ-102)、(c) 直前と同じ構え (REQ-107) — は
 * 同じ仮説「この候補の前にラリーが抜けている」から派生するので、質問を 1 つずつ出す。判定の規則は変えず、見せる順序と答えの伝播だけ。
 * 純関数: 入力は判定の結果と人の答え、出力は「いま出す質問」1 つ。
 */
import type { ServeMismatch } from '~/utils/serve-assist/slot'

export type GapReason = 'interval' | 'duplicate' | 'mismatch'

export type ReviewStage
  /** 質問なし (疑いが無い、または全部答えた) */
  = | { kind: 'none' }
  /** 段階 1: 「この候補の前にラリーが抜けていませんか？」。既定の答えは (b)(c) があれば「見る」、(a) だけなら「抜けていない」 */
    | { kind: 'gap', defaultAnswer: 'look' | 'none', reasons: GapReason[] }
  /** 段階 2: (a) だけが残った。side = 左右 (予測が正しい / 検出が正しい・入替)、team = サーブ側 (A / B の切替) */
    | { kind: 'mismatch', mismatch: 'side' | 'team' }
  /** 段階 3: (c) があり抜けが無い → 主な操作は「レットとして確定」 */
    | { kind: 'let' }

export interface StageInput {
  mismatch: ServeMismatch
  /** (b) 間隔がしきい値を超えている */
  exceeds: boolean
  /** この候補の手前の区間に open な疑いがある (間隔 / 本数 / 2 本抜け)。(b) と同じ扱い */
  hasOpenSuspicion: boolean
  /** (c) 直前の確定ラリーと同じサーバー・同じ左右 */
  duplicate: boolean
  /** 段階 1 に「抜けていない」と答えた (区間を見て「抜けなし」で閉じたのも同じ) */
  gapAnswered: boolean
  /** 段階 2 に答えた */
  mismatchAnswered: boolean
}

export function stageFor(i: StageInput): ReviewStage {
  const a = i.mismatch !== 'none'
  const b = i.exceeds || i.hasOpenSuspicion
  const c = i.duplicate
  if (!a && !b && !c) return { kind: 'none' }
  if (!i.gapAnswered) {
    const reasons: GapReason[] = []
    if (b) reasons.push('interval')
    if (c) reasons.push('duplicate')
    if (a) reasons.push('mismatch')
    return { kind: 'gap', defaultAnswer: (b || c) ? 'look' : 'none', reasons }
  }
  // 「抜けていない」のあと: (b) は閉じた。(c) はレットに倒す (段階 3)。(a) だけなら左右・サーブ側 (段階 2)
  if (c) return { kind: 'let' }
  if (i.mismatch !== 'none' && !i.mismatchAnswered) return { kind: 'mismatch', mismatch: i.mismatch }
  return { kind: 'none' }
}
