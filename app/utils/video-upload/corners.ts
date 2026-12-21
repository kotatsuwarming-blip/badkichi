/**
 * コート 4 隅の校正 (video-upload REQ-005 / 201 / EDGE-002、VU-4 #135) と ready の条件 (REQ-007) の純関数。
 * 座標は原本のピクセル (表示の向きに回転済み)。順序は 手前左 → 手前右 → 奥右 → 奥左 (video-tap-annotation と同じ対応先)。
 * 画面外の隅 (手前 2 隅が映らない動画) は、画像の外に置いた点を out_of_frame = true として受ける (延長線上の推定値)。
 */
import type { CourtCorners, MatchVideo, Point, VideoMeta } from '~/types/video-upload'

export const CORNER_KEYS = ['near_left', 'near_right', 'far_right', 'far_left'] as const
export type CornerKey = typeof CORNER_KEYS[number]

/** 画像の外なら画面外 (EDGE-002)。少しの誤差 (1 px) は内側とみなす */
export function isOutOfFrame(p: Point, width: number, height: number): boolean {
  return p.x < -1 || p.y < -1 || p.x > width + 1 || p.y > height + 1
}

/** 4 点から CourtCorners を組む。画面外の判定は座標から導く。画像の大きさの 2 倍を超える点は不正 */
export function buildCorners(points: Point[], frameMs: number, width: number, height: number): CourtCorners | null {
  if (points.length !== 4) return null
  for (const p of points) {
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) return null
    if (p.x < -width || p.x > 2 * width || p.y < -height || p.y > 2 * height) return null
  }
  const pts = points.map(p => ({ x: Math.round(p.x * 10) / 10, y: Math.round(p.y * 10) / 10 })) as [Point, Point, Point, Point]
  const oof = pts.map(p => isOutOfFrame(p, width, height)) as [boolean, boolean, boolean, boolean]
  // 奥の 2 隅まで画面外なら校正にならない (映っている線が無い)
  if (oof[2] && oof[3]) return null
  return { frame_ms: Math.max(0, Math.round(frameMs)), points: pts, out_of_frame: oof }
}

/** サーバー側の検査 (PATCH の本文)。形と範囲だけ (幾何の妥当性は見ない) */
export function isValidCorners(c: unknown, width: number, height: number): c is CourtCorners {
  if (!c || typeof c !== 'object') return false
  const o = c as Partial<CourtCorners>
  if (!Array.isArray(o.points) || o.points.length !== 4 || !Array.isArray(o.out_of_frame) || o.out_of_frame.length !== 4) return false
  if (typeof o.frame_ms !== 'number' || !Number.isFinite(o.frame_ms) || o.frame_ms < 0) return false
  if (!o.points.every(p => p && Number.isFinite(p.x) && Number.isFinite(p.y) && p.x >= -width && p.x <= 2 * width && p.y >= -height && p.y <= 2 * height)) return false
  if (!o.out_of_frame.every(b => typeof b === 'boolean')) return false
  if (o.out_of_frame[2] && o.out_of_frame[3]) return false
  return true
}

export type ReadyMissing = 'not_uploaded' | 'consent' | 'meta' | 'first_serve' | 'corners'

/** ready = uploaded ∧ 同意 ∧ メタデータ ∧ 最初のサーブ ∧ 校正 (設計 §ready)。足りないものを返す (空なら ready にできる) */
export function readyMissing(v: Pick<MatchVideo, 'status' | 'consent_at' | 'meta' | 'first_serve_ms' | 'court_corners'>): ReadyMissing[] {
  const out: ReadyMissing[] = []
  if (v.status !== 'uploaded') out.push('not_uploaded')
  if (!v.consent_at) out.push('consent')
  if (!(v.meta.duration_ms > 0 && v.meta.fps > 0 && v.meta.width > 0 && v.meta.height > 0)) out.push('meta')
  if (v.first_serve_ms == null) out.push('first_serve')
  if (!v.court_corners) out.push('corners')
  return out
}

export interface ReusableSource { corners: CourtCorners, width: number, height: number, rotation: number, created_at: string, source: 'previous_video' | 'group_recent' }

/** 再利用できる校正 (REQ-005): 同じ試合の前の原本を優先、無ければグループの直近。解像度と向きが同じものだけ (カメラの置き方が同じ前提の提案) */
export function pickReusableCorners(candidates: ReusableSource[], meta: Pick<VideoMeta, 'width' | 'height' | 'rotation'>): ReusableSource | null {
  const fit = candidates.filter(c => c.width === meta.width && c.height === meta.height && c.rotation === meta.rotation)
  const rank = (c: ReusableSource) => (c.source === 'previous_video' ? 1 : 0)
  return [...fit].sort((a, b) => rank(b) - rank(a) || b.created_at.localeCompare(a.created_at))[0] ?? null
}
