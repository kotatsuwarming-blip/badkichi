/**
 * 動画のメタデータ読み取り (video-upload REQ-405 / EDGE-003、VU-6 #271)。
 * mediainfo.js の読み込み (loader) を引数で受けるので、WASM 無しで単体テストできる。
 * 「部品の読み込みの失敗」(再ビルド後の古いタブでチャンクが 404 = 再読み込みで直る) と
 * 「ファイルの中身の問題」(Video トラックが無い、長さ・fps・幅・高さが取れない) を分けて返す。
 */
import type { ProbeOutcome, ProbeMissingItem, VideoMeta } from '~/types/video-upload'
import { detectFormat } from './file-check'

export interface MiTrack { '@type': string, 'Duration'?: number | string, 'FrameRate'?: number | string, 'Width'?: number | string, 'Height'?: number | string, 'Rotation'?: number | string, 'CodecID'?: string, 'Format'?: string }
export interface MiResult { media?: { track?: MiTrack[] } }
export interface MiInstance {
  analyzeData(size: number, read: (size: number, offset: number) => Promise<Uint8Array>): Promise<MiResult>
  close(): void
}
/** mediainfo.js の部品を読み込んで初期化する。失敗 (チャンク・WASM の 404 など) は throw */
export type MiLoader = () => Promise<MiInstance>

export async function probeWithLoader(file: File, load: MiLoader): Promise<ProbeOutcome> {
  const format = detectFormat(file.name, file.type)
  if (!format) return { ok: false, reason: 'unreadable', missing: [] }
  let mi: MiInstance
  try {
    mi = await load()
  } catch {
    return { ok: false, reason: 'chunk_failed' }
  }
  try {
    const result = await mi.analyzeData(file.size, async (size: number, offset: number) => new Uint8Array(await file.slice(offset, offset + size).arrayBuffer()))
    const tracks = result.media?.track ?? []
    const general = tracks.find(t => t['@type'] === 'General')
    const video = tracks.find(t => t['@type'] === 'Video')
    if (!video) return { ok: false, reason: 'unreadable', missing: ['video_track'] }
    const durationS = Number(video.Duration ?? general?.Duration ?? 0)
    const fps = Number(video.FrameRate ?? 0)
    const width = Number(video.Width ?? 0)
    const height = Number(video.Height ?? 0)
    const rot = Math.round(Number(video.Rotation ?? 0)) % 360
    const rotation = ([0, 90, 180, 270] as const).find(r => r === ((rot + 360) % 360)) ?? 0
    const missing: ProbeMissingItem[] = []
    if (!(durationS > 0)) missing.push('duration')
    if (!(fps > 0)) missing.push('fps')
    if (!(width > 0)) missing.push('width')
    if (!(height > 0)) missing.push('height')
    if (missing.length > 0) return { ok: false, reason: 'unreadable', missing }
    const meta: VideoMeta = { duration_ms: Math.round(durationS * 1000), fps, width, height, rotation, format, codec: video.CodecID ?? video.Format ?? null }
    return { ok: true, meta }
  } catch {
    // ヘッダを読めなかった (壊れたファイル、読み取りの例外)。部品は読めているので中身の問題として扱う
    return { ok: false, reason: 'unreadable', missing: [] }
  } finally {
    mi.close()
  }
}
