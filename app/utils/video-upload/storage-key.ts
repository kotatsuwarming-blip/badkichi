/**
 * オブジェクトのキー = DVC 3 のキャッシュ配置 (video-upload REQ-401、設計 §オブジェクトのキー)
 * files/md5/<先頭 2 桁>/<残り 30 桁>。拡張子は持たない (形式は台帳の format)
 */
export const MD5_RE = /^[0-9a-f]{32}$/

export function isMd5(s: string): boolean {
  return MD5_RE.test(s)
}

export function storageKeyFor(md5: string): string {
  if (!isMd5(md5)) throw new Error(`storageKeyFor: not an md5: ${md5}`)
  return `files/md5/${md5.slice(0, 2)}/${md5.slice(2)}`
}
