/**
 * コート 4 隅と ready の条件の純関数 (VU-4 #135)。REQ-005 / 007 / 201、EDGE-002。境界値と分岐だけ。
 */
import { describe, expect, it } from 'vitest'
import { buildCorners, isOutOfFrame, isValidCorners, pickReusableCorners, readyMissing, type ReusableSource } from '~/utils/video-upload/corners'
import type { CourtCorners } from '~/types/video-upload'

const W = 1280
const H = 720
const inside = [{ x: 100, y: 700 }, { x: 1180, y: 700 }, { x: 900, y: 200 }, { x: 380, y: 200 }]

describe('corners (REQ-005 / EDGE-002)', () => {
  it('画像の外に置いた点は画面外。1 px の誤差は内側', () => {
    expect(isOutOfFrame({ x: -0.5, y: 10 }, W, H)).toBe(false)
    expect(isOutOfFrame({ x: -2, y: 10 }, W, H)).toBe(true)
    expect(isOutOfFrame({ x: 10, y: H + 2 }, W, H)).toBe(true)
  })
  it('buildCorners: 4 点で out_of_frame を導く。手前 2 隅が外でも成立、奥 2 隅が外なら null、範囲外や 3 点は null', () => {
    const c = buildCorners([{ x: -200, y: 900 }, { x: 1500, y: 900 }, inside[2]!, inside[3]!], 5_000.4, W, H)!
    expect(c.out_of_frame).toEqual([true, true, false, false])
    expect(c.frame_ms).toBe(5000)
    expect(buildCorners([inside[0]!, inside[1]!, { x: 10, y: -900 }, { x: 10, y: -900 }], 0, W, H)).toBeNull()
    expect(buildCorners([{ x: 3 * W, y: 0 }, inside[1]!, inside[2]!, inside[3]!], 0, W, H)).toBeNull()
    expect(buildCorners(inside.slice(0, 3), 0, W, H)).toBeNull()
  })
  it('isValidCorners: 形・範囲・奥 2 隅の条件', () => {
    const ok: CourtCorners = { frame_ms: 0, points: inside as CourtCorners['points'], out_of_frame: [false, false, false, false] }
    expect(isValidCorners(ok, W, H)).toBe(true)
    expect(isValidCorners({ ...ok, out_of_frame: [false, false, true, true] }, W, H)).toBe(false)
    expect(isValidCorners({ ...ok, frame_ms: -1 }, W, H)).toBe(false)
    expect(isValidCorners({ ...ok, points: ok.points.slice(0, 3) }, W, H)).toBe(false)
    expect(isValidCorners(null, W, H)).toBe(false)
  })
})

describe('readyMissing (REQ-007 / 201)', () => {
  const base = { status: 'uploaded' as const, consent_at: '2026-12-21T00:00:00Z', meta: { duration_ms: 1, fps: 30, width: W, height: H, rotation: 0 as const, format: 'mp4' as const, codec: null }, first_serve_ms: 0, court_corners: { frame_ms: 0, points: inside, out_of_frame: [false, false, false, false] } as CourtCorners }
  it('揃えば空、欠けたものを列挙。uploading / ready は not_uploaded', () => {
    expect(readyMissing(base)).toEqual([])
    expect(readyMissing({ ...base, court_corners: null, first_serve_ms: null })).toEqual(['first_serve', 'corners'])
    expect(readyMissing({ ...base, status: 'ready' })).toEqual(['not_uploaded'])
    expect(readyMissing({ ...base, meta: { ...base.meta, fps: 0 } })).toEqual(['meta'])
  })
})

describe('pickReusableCorners (REQ-005)', () => {
  const c = (over: Partial<ReusableSource>): ReusableSource => ({ corners: { frame_ms: 0, points: inside as CourtCorners['points'], out_of_frame: [false, false, false, false] }, width: W, height: H, rotation: 0, created_at: '2026-12-01T00:00:00Z', source: 'group_recent', ...over })
  it('解像度と向きが同じものだけ。同じ試合の前の原本が優先、次に新しい順', () => {
    const prev = c({ source: 'previous_video', created_at: '2026-11-01T00:00:00Z' })
    const newer = c({ created_at: '2026-12-20T00:00:00Z' })
    expect(pickReusableCorners([newer, prev], { width: W, height: H, rotation: 0 })).toBe(prev)
    expect(pickReusableCorners([newer, c({ created_at: '2026-12-10T00:00:00Z' })], { width: W, height: H, rotation: 0 })).toBe(newer)
    expect(pickReusableCorners([c({ width: 1920 }), c({ rotation: 90 })], { width: W, height: H, rotation: 0 })).toBeNull()
  })
})
