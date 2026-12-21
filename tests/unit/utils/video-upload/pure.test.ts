/**
 * video-upload の純関数 (VU-3 #134): キー、ファイル検査、パート分割、同意、区間。境界値と分岐だけ。
 * REQ-401 / 404 / 002 / 006 / 101、EDGE-001 / 003
 */
import { describe, expect, it } from 'vitest'
import { isMd5, storageKeyFor } from '~/utils/video-upload/storage-key'
import { checkFile, detectFormat, formatBytes, formatDuration } from '~/utils/video-upload/file-check'
import { chunkRanges, partCount, partRange, remainingParts } from '~/utils/video-upload/parts'
import { buildConsentTerms, CONSENT_VERSION, consentComplete } from '~/utils/video-upload/consent'
import { validateSegment } from '~/utils/video-upload/segment'

const MD5 = 'ab' + 'c'.repeat(30)
const limits = { maxBytes: 4 * 1024 ** 3, maxDurationMs: 3 * 3600_000 }

describe('storage-key (REQ-401)', () => {
  it('md5 を DVC の配置 files/md5/xx/yyyy… に写す。md5 でなければ例外', () => {
    expect(storageKeyFor(MD5)).toBe(`files/md5/ab/${'c'.repeat(30)}`)
    expect(isMd5('AB' + 'c'.repeat(30))).toBe(false) // 大文字は不可 (DB の CHECK と同じ)
    expect(() => storageKeyFor('zz')).toThrow()
  })
})

describe('file-check (REQ-404 / EDGE-001 / EDGE-003)', () => {
  it('形式は拡張子か MIME のどちらかで決まる。どちらも無ければ null', () => {
    expect(detectFormat('a.MOV', '')).toBe('mov')
    expect(detectFormat('a.bin', 'video/webm')).toBe('webm')
    expect(detectFormat('a.avi', 'video/x-msvideo')).toBeNull()
  })
  it('上限: 形式 → 大きさ → 読めるか → 長さ の順で 1 つ目の理由を返す', () => {
    const meta = { duration_ms: 60_000 }
    expect(checkFile({ sizeBytes: 10, format: null, meta }, limits)).toEqual({ ok: false, code: 'unsupported_format' })
    expect(checkFile({ sizeBytes: limits.maxBytes + 1, format: 'mp4', meta }, limits)).toEqual({ ok: false, code: 'too_large' })
    expect(checkFile({ sizeBytes: limits.maxBytes, format: 'mp4', meta: null }, limits)).toEqual({ ok: false, code: 'unreadable' })
    expect(checkFile({ sizeBytes: 10, format: 'mp4', meta: { duration_ms: limits.maxDurationMs + 1 } }, limits)).toEqual({ ok: false, code: 'too_long' })
    expect(checkFile({ sizeBytes: limits.maxBytes, format: 'mp4', meta: { duration_ms: limits.maxDurationMs } }, limits)).toEqual({ ok: true })
  })
  it('表示: バイトと時間', () => {
    expect(formatBytes(1.5 * 1024 ** 3)).toBe('1.50 GB')
    expect(formatBytes(300 * 1024 ** 2)).toBe('300.0 MB')
    expect(formatDuration(72_000)).toBe('1:12')
    expect(formatDuration(3_723_000)).toBe('1:02:03')
  })
})

describe('parts (REQ-003 / REQ-101)', () => {
  it('最後のパートだけ短い。範囲外は null', () => {
    expect(partCount(100, 30)).toBe(4)
    expect(partRange(4, 100, 30)).toEqual({ start: 90, end: 100 })
    expect(partRange(5, 100, 30)).toBeNull()
    expect(partRange(0, 100, 30)).toBeNull()
  })
  it('再開: 上がっているパートを除いた番号。区間は幅ごとに', () => {
    expect(remainingParts(100, 30, [1, 3])).toEqual([2, 4])
    expect(chunkRanges([2, 4, 5, 6, 9], 2)).toEqual([{ from: 2, to: 4 }, { from: 5, to: 6 }, { from: 9, to: 9 }])
  })
})

describe('consent (REQ-002 / REQ-009)', () => {
  it('(1)〜(3) が揃って完了。(4) は任意で版が付く', () => {
    expect(consentComplete({ upload: true, analyze: true, delete_after_input: false })).toBe(false)
    const t = buildConsentTerms({ upload: true, analyze: true, delete_after_input: true, learning_opt_in: false })
    expect(consentComplete(t)).toBe(true)
    expect(t.version).toBe(CONSENT_VERSION)
    expect(t.learning_opt_in).toBe(false)
  })
})

describe('segment (REQ-006)', () => {
  it('最初のサーブは必須で動画の中。終了は任意、サーブより後で動画の中', () => {
    expect(validateSegment(null, null, 100)).toBe('first_serve_required')
    expect(validateSegment(100, null, 100)).toBe('first_serve_out_of_range')
    expect(validateSegment(0, null, 100)).toBeNull()
    expect(validateSegment(10, 10, 100)).toBe('match_end_before_first_serve')
    expect(validateSegment(10, 101, 100)).toBe('match_end_out_of_range')
    expect(validateSegment(10, 100, 100)).toBeNull()
  })
})
