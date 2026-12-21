/**
 * ブラウザだけで動く部品 (video-upload REQ-003 / REQ-004、設計 §クライアント)。
 * - probeVideo: mediainfo.js (WASM) でヘッダだけ読み、長さ・fps・幅高さ・回転・コーデックを取る。フレームはデコードしない (REQ-405)
 * - md5OfFile: hash-wasm でストリーミング計算 (DVC の登録と重複の検出に使う内容ハッシュ)
 * - putPart: 署名 URL へパートを PUT し ETag を返す
 * サーバーや単体テストからは import しない (動的 import で WASM を読む)
 */
import type { VideoMeta } from '~/types/video-upload'
import { detectFormat } from './file-check'

const CHUNK = 8 * 1024 ** 2

interface MiTrack { '@type': string, 'Duration'?: number | string, 'FrameRate'?: number | string, 'Width'?: number | string, 'Height'?: number | string, 'Rotation'?: number | string, 'CodecID'?: string, 'Format'?: string }

export async function probeVideo(file: File): Promise<VideoMeta | null> {
  const format = detectFormat(file.name, file.type)
  if (!format) return null
  try {
    const { default: mediaInfoFactory } = await import('mediainfo.js')
    const { default: wasmUrl } = await import('mediainfo.js/MediaInfoModule.wasm?url')
    const mi = await mediaInfoFactory({ format: 'object', locateFile: () => wasmUrl })
    try {
      const result = await mi.analyzeData(file.size, async (size: number, offset: number) => new Uint8Array(await file.slice(offset, offset + size).arrayBuffer()))
      const tracks = (result.media?.track ?? []) as MiTrack[]
      const general = tracks.find(t => t['@type'] === 'General')
      const video = tracks.find(t => t['@type'] === 'Video')
      if (!video) return null
      const durationS = Number(video.Duration ?? general?.Duration ?? 0)
      const fps = Number(video.FrameRate ?? 0)
      const width = Number(video.Width ?? 0)
      const height = Number(video.Height ?? 0)
      const rot = Math.round(Number(video.Rotation ?? 0)) % 360
      const rotation = ([0, 90, 180, 270] as const).find(r => r === ((rot + 360) % 360)) ?? 0
      if (!(durationS > 0) || !(fps > 0) || !(width > 0) || !(height > 0)) return null
      return { duration_ms: Math.round(durationS * 1000), fps, width, height, rotation, format, codec: video.CodecID ?? video.Format ?? null }
    } finally {
      mi.close()
    }
  } catch {
    return null
  }
}

export async function md5OfFile(file: File, onProgress?: (bytesDone: number) => void): Promise<string> {
  const { createMD5 } = await import('hash-wasm')
  const h = await createMD5()
  h.init()
  for (let offset = 0; offset < file.size; offset += CHUNK) {
    h.update(new Uint8Array(await file.slice(offset, offset + CHUNK).arrayBuffer()))
    onProgress?.(Math.min(offset + CHUNK, file.size))
  }
  return h.digest('hex')
}

/** 署名 URL へ PUT。ETag が読めるのはバケットの CORS で ExposeHeaders に ETag があるとき (r2-setup.md §2) */
export async function putPart(url: string, blob: Blob, signal?: AbortSignal): Promise<string> {
  const res = await fetch(url, { method: 'PUT', body: blob, signal })
  if (!res.ok) throw new Error(`PUT part failed: ${res.status}`)
  return res.headers.get('ETag') ?? ''
}

/** ローカルの File から <video> で静止画や再生に使う URL。使い終わったら URL.revokeObjectURL */
export function objectUrlOf(file: File): string {
  return URL.createObjectURL(file)
}
