/**
 * サーバーのスロット (nearL / nearR / farL / farR) ⇄ チームと左右 (serve-start-assist REQ-003、純関数)
 *
 * スロットは「画面の左右」で書かれている (候補ファイル v1 §3: 手前右 = 画面右、奥右 = 画面左)。
 * rule-engine の左右はそのチームから見たサービスコートの左右。カメラは手前チームの後ろにあるので、
 * 手前チームの右 = 画面右、奥チームの右 = 画面左。
 * チームへの変換は camera_near_team (セット設定、コートチェンジで反転) で行う。
 */
import type { Team, CourtSide, GameState } from '../rule-engine/types.ts'
import type { ServerSlot } from './candidate-file.ts'

export interface TeamSide {
  team: Team
  side: CourtSide
}

const other = (t: Team): Team => (t === 'A' ? 'B' : 'A')

/** 検出のスロット → チームと (そのチームから見た) 左右 */
export function slotToTeamSide(slot: ServerSlot, cameraNearTeam: Team): TeamSide {
  const near = slot.startsWith('near')
  const screenRight = slot.endsWith('R')
  // 手前チームは画面右 = 自分の右。奥チームは画面右 = 自分の左
  const side: CourtSide = near === screenRight ? 'right' : 'left'
  return { team: near ? cameraNearTeam : other(cameraNearTeam), side }
}

/** チームと左右 → 検出のスロット (訂正の値を候補の語彙で残すため) */
export function teamSideToSlot(ts: TeamSide, cameraNearTeam: Team): ServerSlot {
  const near = ts.team === cameraNearTeam
  const screenRight = near ? ts.side === 'right' : ts.side === 'left'
  return `${near ? 'near' : 'far'}${screenRight ? 'R' : 'L'}` as ServerSlot
}

/** rule-engine の現在の状態から「次のサーブはどこから」 */
export function expectedServe(state: GameState): TeamSide {
  return { team: state.servingTeam, side: state.serverPosition }
}

export type ServeMismatch = 'none' | 'team' | 'side'

/**
 * 予測と検出の食い違い (REQ-003 / REQ-101)。チームが違えば 'team' (直前ラリーの得点者が予測と逆 = レシーブ側が得点)、
 * チームが同じで左右だけ違えば 'side' (抜けか左右の入替)
 */
export function compareServe(expected: TeamSide, detected: TeamSide): ServeMismatch {
  if (expected.team !== detected.team) return 'team'
  if (expected.side !== detected.side) return 'side'
  return 'none'
}
