/** buildShotsSegments (VAJ-4 #139): 確定したラリーの区間。契約 v1 §1 segments。REQ-107。境界値と分岐だけ */
import { describe, expect, it } from 'vitest'
import { attachRefineShots, buildShotsSegments } from '~/utils/video-analysis-job/jobs'

const r = (id: string, n: number, t: number | null, team: 'A' | 'B' = 'A') => ({ id, rally_number: n, video_start_timestamp_ms: t, serving_team: team })

describe('buildShotsSegments', () => {
  it('開始は打刻、終了は次の打刻。最後は +15 秒を動画の末尾で切る。打刻の無いラリーは除く。並びは打刻順', () => {
    const segs = buildShotsSegments([r('b', 2, 30_000, 'B'), r('a', 1, 10_000), r('x', 3, null), r('c', 4, 50_000)], 60_000)
    expect(segs).toEqual([
      { rally_id: 'a', from_ms: 10_000, to_ms: 30_000, serving_team: 'A' },
      { rally_id: 'b', from_ms: 30_000, to_ms: 50_000, serving_team: 'B' },
      { rally_id: 'c', from_ms: 50_000, to_ms: 60_000, serving_team: 'A' }
    ])
  })
  it('手前側のチームはラリー行にあればそのまま付ける (null も)。無ければ付けない (VAJ-4c #274)', () => {
    const segs = buildShotsSegments([{ ...r('a', 1, 10_000), camera_near_team: 'B' }, { ...r('b', 2, 30_000), camera_near_team: null }, r('c', 3, 50_000)], 60_000)
    expect(segs.map(s => s.camera_near_team)).toEqual(['B', null, undefined])
    expect('camera_near_team' in segs[2]!).toBe(false)
  })
  it('サーバーの画面のスロットは server_position と手前側のチームが揃うときだけ付ける (VAJ-4f #283)。手前 = サーブ側なら左右そのまま、奥なら左右が逆', () => {
    const segs = buildShotsSegments([
      { ...r('a', 1, 10_000, 'A'), server_position: 'right', camera_near_team: 'A' },
      { ...r('b', 2, 30_000, 'A'), server_position: 'right', camera_near_team: 'B' },
      { ...r('c', 3, 50_000, 'B'), server_position: 'left', camera_near_team: null },
      r('d', 4, 55_000)
    ], 60_000)
    expect(segs.map(s => s.server_slot)).toEqual(['nearR', 'farL', undefined, undefined])
  })
  it('同じ打刻のラリーは長さ 0 になるので落とす。空なら空', () => {
    expect(buildShotsSegments([r('a', 1, 5_000), r('b', 2, 5_000)], 60_000)).toEqual([{ rally_id: 'b', from_ms: 5_000, to_ms: 20_000, serving_team: 'A' }])
    expect(buildShotsSegments([], 60_000)).toEqual([])
  })
})

describe('attachRefineShots (ADL-21b #426): 作り直しの区間に確定した打球時刻を付ける', () => {
  it('ラリーごとに打順で並べ、時刻の無い shot は除き、shot の無いラリーは区間ごと除く', () => {
    const segs = buildShotsSegments([r('a', 1, 10_000), r('b', 2, 30_000)], 60_000)
    const out = attachRefineShots(segs, [
      { id: 's2', rally_id: 'a', shot_number: 2, annotated_timestamp_ms: 11_000 },
      { id: 's1', rally_id: 'a', shot_number: 1, annotated_timestamp_ms: 10_200 },
      { id: 's3', rally_id: 'a', shot_number: 3, annotated_timestamp_ms: null },
      { id: 'zz', rally_id: 'other', shot_number: 1, annotated_timestamp_ms: 1 }
    ])
    expect(out).toEqual([{ rally_id: 'a', from_ms: 10_000, to_ms: 30_000, serving_team: 'A', shots: [{ shot_id: 's1', shot_number: 1, timestamp_ms: 10_200 }, { shot_id: 's2', shot_number: 2, timestamp_ms: 11_000 }] }])
    expect(attachRefineShots(segs, [])).toEqual([])
  })
})
