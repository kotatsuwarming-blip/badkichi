/** useCourtCalibration 単体テスト (VU-4 #135)。順序・取り消し・画面外・再利用。REQ-005 / EDGE-002 */
import { describe, expect, it } from 'vitest'
import { useCourtCalibration } from '~/composables/useCourtCalibration'

describe('useCourtCalibration', () => {
  it('4 点の順序で nextKey が進み、undo で戻る。4 点で corners ができ、手前 2 隅が画面外なら out_of_frame', () => {
    const c = useCourtCalibration(() => ({ width: 1280, height: 720 }), () => 5_000)
    expect(c.nextKey.value).toBe('near_left')
    c.add({ x: -100, y: 800 })
    c.add({ x: 1400, y: 800 })
    expect(c.nextKey.value).toBe('far_right')
    c.undo()
    expect(c.nextKey.value).toBe('near_right')
    c.add({ x: 1400, y: 800 })
    c.add({ x: 900, y: 200 })
    c.add({ x: 380, y: 200 })
    expect(c.complete.value).toBe(true)
    expect(c.nextKey.value).toBeNull()
    expect(c.corners.value).toMatchObject({ frame_ms: 5000, out_of_frame: [true, true, false, false] })
    c.add({ x: 0, y: 0 }) // 5 点目は無視
    expect(c.points.value).toHaveLength(4)
  })
  it('奥 2 隅が画面外なら invalid。reset で空。load で既存の校正を載せる', () => {
    const c = useCourtCalibration(() => ({ width: 1280, height: 720 }), () => 0)
    for (const p of [{ x: 0, y: 700 }, { x: 1280, y: 700 }, { x: 900, y: -500 }, { x: 380, y: -500 }]) c.add(p)
    expect(c.invalid.value).toBe(true)
    c.reset()
    expect(c.points.value).toEqual([])
    c.load({ frame_ms: 1, points: [{ x: 1, y: 2 }, { x: 3, y: 4 }, { x: 5, y: 6 }, { x: 7, y: 8 }], out_of_frame: [false, false, false, false] })
    expect(c.complete.value).toBe(true)
    expect(c.corners.value?.points[3]).toEqual({ x: 7, y: 8 })
  })
})
