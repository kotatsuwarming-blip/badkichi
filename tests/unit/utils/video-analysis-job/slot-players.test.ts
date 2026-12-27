/** slotPlayersOf (VAJ-4d #273): サーブ時点の画面のスロット → 選手。対角線の規則・シングルス・camera_near_team の反転・揃わないとき。境界値と分岐だけ */
import { describe, expect, it } from 'vitest'
import { slotPlayersOf, teamPlayersOf } from '~/utils/video-analysis-job/slot-players'
import { buildShotsSegments } from '~/utils/video-analysis-job/jobs'

const [a1, a2, b1, b2] = ['a1', 'a2', 'b1', 'b2']
const doubles = { A: [a1, a2], B: [b1, b2] }
const base = { serving_team: 'A' as const, server_position: 'right' as const, server_player_id: a1, receiver_player_id: b1, camera_near_team: 'A' as const }

describe('slotPlayersOf', () => {
  it('ダブルス: サーバーは自分の右 = 画面右 (nearR)、レシーバーは対角線の相手の右 = 画面左 (farL)、相方は反対側', () => {
    expect(slotPlayersOf(base, doubles)).toEqual({ nearR: a1, nearL: a2, farL: b1, farR: b2 })
  })
  it('camera_near_team が B なら全部が反転する (A は奥)。null なら出さない', () => {
    expect(slotPlayersOf({ ...base, camera_near_team: 'B' }, doubles)).toEqual({ farL: a1, farR: a2, nearR: b1, nearL: b2 })
    expect(slotPlayersOf({ ...base, camera_near_team: null }, doubles)).toBeNull()
  })
  it('シングルスは 2 鍵。チームの選手が 1 人でも 2 人でもないとき・主役が名簿に居ないときは出さない', () => {
    expect(slotPlayersOf(base, { A: [a1], B: [b1] })).toEqual({ nearR: a1, farL: b1 })
    expect(slotPlayersOf(base, { A: [a1, a2, 'a3'], B: [b1, b2] })).toBeNull()
    expect(slotPlayersOf(base, { A: [a2, 'a3'], B: [b1, b2] })).toBeNull()
    expect(slotPlayersOf(base, { A: [], B: [] })).toBeNull()
    expect(slotPlayersOf({ ...base, receiver_player_id: a1 }, doubles)).toBeNull()
  })
  it('teamPlayersOf は A / B 以外を捨てる。buildShotsSegments は teams があるときだけ slot_players を付け、揃わない区間には付けない', () => {
    expect(teamPlayersOf([{ team: 'A', player_id: a1 }, { team: 'B', player_id: b1 }, { team: 'C', player_id: 'x' }])).toEqual({ A: [a1], B: [b1] })
    const r = (id: string, n: number, t: number, near: 'A' | 'B' | null) => ({ id, rally_number: n, video_start_timestamp_ms: t, ...base, camera_near_team: near })
    const segs = buildShotsSegments([r('x', 1, 1_000, 'A'), r('y', 2, 2_000, null)], 60_000, undefined, doubles)
    expect(segs[0]).toEqual({ rally_id: 'x', from_ms: 1_000, to_ms: 2_000, serving_team: 'A', camera_near_team: 'A', server_slot: 'nearR', slot_players: { nearR: a1, nearL: a2, farL: b1, farR: b2 } })
    expect(segs[1]).not.toHaveProperty('slot_players')
    expect(buildShotsSegments([r('x', 1, 1_000, 'A')], 60_000)[0]).not.toHaveProperty('slot_players')
  })
})
