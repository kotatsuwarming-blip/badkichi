/**
 * サーブ時点の「画面のスロット → 選手」(video-analysis-job VAJ-4d #273、設計 hitter-draft.md §3-1、純関数)
 *
 * ラリー行の確定値 (serving_team / server_position / server_player_id / receiver_player_id / camera_near_team) と
 * セットの選手 (set_player_positions のチームごとの選手) から、2 段目の segments[].slot_players を作る。
 * - サーバー = サーブ側の server_position のコート
 * - レシーバー = レシーブ側の同じ名前のコート (対角線: 右から打てば相手の右コートへ)
 * - 相方 (ダブルス) = それぞれ反対側のコート
 * チームと左右 → 画面のスロットは teamSideToSlot (camera_near_team で反転)。
 * 4 人 (シングルスは 2 人) が揃わないときは null (間違った打者より空の方が訂正が速い)。
 */
import type { Team, CourtSide } from '../rule-engine/types.ts'
import type { ServerSlot } from '../serve-assist/candidate-file.ts'
import { teamSideToSlot } from '../serve-assist/slot.ts'

export type SlotPlayers = Partial<Record<ServerSlot, string>>

/** セットの選手 (set_player_positions)。チームごとの選手 id (シングルス 1 人、ダブルス 2 人) */
export interface TeamPlayers {
  A: string[]
  B: string[]
}

export interface SlotPlayersSource {
  serving_team: Team
  server_position: CourtSide
  server_player_id: string
  receiver_player_id: string
  camera_near_team: Team | null
}

const other = (t: Team): Team => (t === 'A' ? 'B' : 'A')
const opposite = (s: CourtSide): CourtSide => (s === 'left' ? 'right' : 'left')

/** 1 チーム分: 主役 (サーバー / レシーバー) とその相方のスロット。揃わなければ null */
function teamSlots(team: Team, lead: string, leadSide: CourtSide, roster: string[], near: Team): SlotPlayers | null {
  if (!roster.includes(lead)) return null
  const out: SlotPlayers = { [teamSideToSlot({ team, side: leadSide }, near)]: lead }
  if (roster.length === 1) return out
  if (roster.length !== 2) return null
  const partner = roster.find(p => p !== lead)
  if (!partner) return null
  out[teamSideToSlot({ team, side: opposite(leadSide) }, near)] = partner
  return out
}

export function slotPlayersOf(r: SlotPlayersSource, teams: TeamPlayers | null): SlotPlayers | null {
  if (!r.camera_near_team || !teams) return null
  if (r.server_player_id === r.receiver_player_id) return null
  const serve = teamSlots(r.serving_team, r.server_player_id, r.server_position, teams[r.serving_team], r.camera_near_team)
  const receive = teamSlots(other(r.serving_team), r.receiver_player_id, r.server_position, teams[other(r.serving_team)], r.camera_near_team)
  if (!serve || !receive) return null
  return { ...serve, ...receive }
}

/** set_player_positions の行 (deleted_at null のもの) → チームごとの選手 */
export function teamPlayersOf(rows: Array<{ team: string, player_id: string }>): TeamPlayers {
  const teams: TeamPlayers = { A: [], B: [] }
  for (const row of rows) {
    if (row.team === 'A' || row.team === 'B') teams[row.team].push(row.player_id)
  }
  return teams
}
