/**
 * 何打目か = 生きているショットの並び順 (1 始まり)。ADL-34 #469
 *
 * `shots.shot_number` は候補を却下すると穴が空く (ラリー 2: 1, 3, 4, 5, 6。番号の扱いは ADL-29 #456)。
 * 打者のチーム (奇数打 = サーブ側、REQ-012)、サーブの 3 択 (1 打目)、1 / 2 打目のプレフィルは番号ではなくこの並び順で決める。
 */
export function shotOrdinal(shots: ReadonlyArray<{ id: string, shotNumber: number }>, shotId: string, fallback: number): number {
  const sorted = [...shots].sort((a, b) => a.shotNumber - b.shotNumber)
  const i = sorted.findIndex(s => s.id === shotId)
  return i === -1 ? fallback : i + 1
}

/** 奇数打 = サーブ側、偶数打 = レシーブ側 (REQ-012) */
export function hitterTeamOf(ordinal: number, servingTeam: 'A' | 'B'): 'A' | 'B' {
  return ordinal % 2 === 1 ? servingTeam : (servingTeam === 'A' ? 'B' : 'A')
}
