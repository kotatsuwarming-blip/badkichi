/**
 * video-upload の共有型 (設計 docs/design/video-upload/interfaces.ts から実装に写したもの)。VU-3 以降で増える
 */
export type Rotation = 0 | 90 | 180 | 270
export type VideoFormat = 'mp4' | 'mov' | 'webm'

export interface Point { x: number, y: number }

/** コート 4 隅 (REQ-005 / EDGE-002)。原本のピクセル座標 */
export interface CourtCorners {
  /** 静止画を切り出した時刻 (通常は first_serve_ms) */
  frame_ms: number
  points: [Point, Point, Point, Point]
  /** 画面外の隅 (手前 2 隅が映らない動画)。true の点は延長線上の推定値 */
  out_of_frame: [boolean, boolean, boolean, boolean]
}

export interface VideoMeta {
  duration_ms: number
  fps: number
  width: number
  height: number
  rotation: Rotation
  format: VideoFormat
  codec: string | null
}
