/**
 * アップロード前のファイル検査 (video-upload REQ-404 / EDGE-001 / EDGE-003)。純関数、ブラウザとサーバーの両方で使う。
 */
import type { FileCheckCode, VideoFormat, VideoLimits, VideoMeta } from '~/types/video-upload'

const EXT_FORMAT: Record<string, VideoFormat> = { mp4: 'mp4', m4v: 'mp4', mov: 'mov', qt: 'mov', webm: 'webm' }
const MIME_FORMAT: Record<string, VideoFormat> = { 'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm', 'video/x-m4v': 'mp4' }

/** 拡張子と MIME から形式を決める。どちらかで分かればよい。分からなければ null (= 受け付けない) */
export function detectFormat(fileName: string, mimeType: string): VideoFormat | null {
  const ext = fileName.toLowerCase().split('.').pop() ?? ''
  return EXT_FORMAT[ext] ?? MIME_FORMAT[mimeType.toLowerCase()] ?? null
}

export type FileCheckResult = { ok: true } | { ok: false, code: FileCheckCode }

/** 形式・大きさ・長さの上限 (REQ-404)。メタデータが読めていなければ unreadable (EDGE-003) */
export function checkFile(input: { sizeBytes: number, format: VideoFormat | null, meta: Pick<VideoMeta, 'duration_ms'> | null }, limits: Pick<VideoLimits, 'maxBytes' | 'maxDurationMs'>): FileCheckResult {
  if (!input.format) return { ok: false, code: 'unsupported_format' }
  if (input.sizeBytes <= 0 || input.sizeBytes > limits.maxBytes) return { ok: false, code: 'too_large' }
  if (!input.meta || !(input.meta.duration_ms > 0)) return { ok: false, code: 'unreadable' }
  if (input.meta.duration_ms > limits.maxDurationMs) return { ok: false, code: 'too_long' }
  return { ok: true }
}

/** 表示用: バイト数を GB / MB で (REQ-003 の転送量、NFR-201 の大きさ) */
export function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`
  return `${bytes} B`
}

/** 表示用: ms を h:mm:ss か m:ss で */
export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  const mm = h > 0 ? String(m).padStart(2, '0') : String(m)
  return `${h > 0 ? `${h}:` : ''}${mm}:${String(s).padStart(2, '0')}`
}
