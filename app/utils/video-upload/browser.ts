/**
 * ブラウザだけで動く部品 (video-upload REQ-003 / REQ-004、設計 §クライアント)。
 * - probeVideo: mediainfo.js (WASM) でヘッダだけ読み、長さ・fps・幅高さ・回転・コーデックを取る。フレームはデコードしない (REQ-405)。
 *   判定の中身は probe.ts (部品の読み込み失敗とファイルの問題を分ける、VU-6 #271)
 * - md5OfFile: hash-wasm でストリーミング計算 (DVC の登録と重複の検出に使う内容ハッシュ)
 * - putPart: 署名 URL へパートを PUT し ETag を返す
 * サーバーや単体テストからは import しない (動的 import で WASM を読む)
 */
import type { ProbeOutcome } from '~/types/video-upload'
import { probeWithLoader, type MiInstance, type MiLoader } from './probe'

const CHUNK = 8 * 1024 ** 2

/** mediainfo.js の部品を動的 import で読み込む (チャンク / WASM が 404 なら throw → probe は chunk_failed を返す) */
const loadMediaInfo: MiLoader = async () => {
  const { default: mediaInfoFactory } = await import('mediainfo.js')
  const { default: wasmUrl } = await import('mediainfo.js/MediaInfoModule.wasm?url')
  return await mediaInfoFactory({ format: 'object', locateFile: () => wasmUrl }) as unknown as MiInstance
}

export function probeVideo(file: File): Promise<ProbeOutcome> {
  return probeWithLoader(file, loadMediaInfo)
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
