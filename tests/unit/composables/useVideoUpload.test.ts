/**
 * useVideoUpload 単体テスト (VU-3 #134)。io をモックし、検査 → md5 → 開始 → パート PUT → 完了の流れ、再開、重複、同意の必須、上限を検証。
 * REQ-002 / 003 / 101 / 404、EDGE-001。境界値と分岐だけ。
 */
import { describe, expect, it, vi } from 'vitest'
import { useVideoUpload, type UploadIo } from '~/composables/useVideoUpload'
import type { VideoMeta } from '~/types/video-upload'

const limits = { maxBytes: 1000, maxDurationMs: 10_000, partSizeBytes: 100, learningDefaultOn: true }
const meta: VideoMeta = { duration_ms: 5000, fps: 30, width: 1280, height: 720, rotation: 0, format: 'mp4', codec: 'avc1' }
const MD5 = 'ab' + 'c'.repeat(30)

function fileOf(size: number, name = 'a.mp4', type = 'video/mp4'): File {
  return new File([new Uint8Array(size)], name, { type })
}

function mockIo(over: Partial<UploadIo> = {}): UploadIo & { puts: number[] } {
  const puts: number[] = []
  const io: UploadIo & { puts: number[] } = {
    puts,
    probe: vi.fn(async () => ({ ok: true as const, meta })),
    hash: vi.fn(async (_f, onProgress) => {
      onProgress(250)
      return MD5
    }),
    init: vi.fn(async () => ({ match_video_id: 'v1', status: 'uploading' as const, upload_id: 'u1', part_size: 100, uploaded_parts: [] })),
    partUrls: vi.fn(async (_id, from, to) => Array.from({ length: to - from + 1 }, (_, i) => ({ part_number: from + i, url: `https://r2/${from + i}`, expires_at: '' }))),
    put: vi.fn(async (url: string) => {
      puts.push(Number(url.split('/').pop()))
      return `"etag-${url}"`
    }),
    complete: vi.fn(async () => ({ id: 'v1', status: 'uploaded' }) as never),
    abort: vi.fn(async () => {}),
    ...over
  }
  return io
}

async function consented(io: UploadIo, size = 250) {
  const u = useVideoUpload('m1', io, limits)
  await u.selectFile(fileOf(size))
  u.consentUpload.value = u.consentAnalyze.value = u.consentDelete.value = true
  return u
}

describe('useVideoUpload', () => {
  it('検査: 形式外・大きさ超過・読めない・長さ超過で理由が出て開始できない (REQ-404 / EDGE-001 / EDGE-003)', async () => {
    const io = mockIo()
    const u = useVideoUpload('m1', io, limits)
    await u.selectFile(fileOf(10, 'a.avi', 'video/x-msvideo'))
    expect(u.checkError.value).toBe('unsupported_format')
    expect(io.probe).not.toHaveBeenCalled() // 形式で落ちたら読まない
    await u.selectFile(fileOf(1001))
    expect(u.checkError.value).toBe('too_large')
    io.probe = vi.fn(async () => ({ ok: false as const, reason: 'unreadable' as const, missing: ['fps' as const] }))
    await u.selectFile(fileOf(10))
    expect(u.checkError.value).toBe('unreadable')
    expect(u.checkMissing.value).toEqual(['fps'])
    io.probe = vi.fn(async () => ({ ok: false as const, reason: 'chunk_failed' as const }))
    await u.selectFile(fileOf(10))
    expect(u.checkError.value).toBe('probe_unavailable') // 部品の読み込み失敗は再読み込みの案内 (VU-6 #271)
    expect(u.checkMissing.value).toEqual([])
    io.probe = vi.fn(async () => ({ ok: true as const, meta: { ...meta, duration_ms: 10_001 } }))
    await u.selectFile(fileOf(10))
    expect(u.checkError.value).toBe('too_long')
    expect(u.canStart.value).toBe(false)
  })

  it('同意 (1)〜(3) が揃うまで開始できない。(4) は既定オン (REQ-002 / REQ-009)', async () => {
    const io = mockIo()
    const u = useVideoUpload('m1', io, limits)
    await u.selectFile(fileOf(250))
    expect(u.meta.value).toEqual(meta)
    expect(u.learningOptIn.value).toBe(true)
    u.consentUpload.value = u.consentAnalyze.value = true
    expect(u.canStart.value).toBe(false)
    await u.start()
    expect(io.hash).not.toHaveBeenCalled()
    u.consentDelete.value = true
    expect(u.canStart.value).toBe(true)
  })

  it('開始: md5 → init (同意の版つき) → 3 パートを PUT → complete → uploaded。進捗は送った分 (REQ-003)', async () => {
    const io = mockIo()
    const u = await consented(io)
    u.learningOptIn.value = false
    const ratios: number[] = []
    const stop = setInterval(() => ratios.push(u.progress.value.ratio), 0)
    await u.start()
    clearInterval(stop)
    expect(io.init).toHaveBeenCalledWith(expect.objectContaining({ match_id: 'm1', content_md5: MD5, size_bytes: 250, consent: expect.objectContaining({ version: '2026-12', learning_opt_in: false }) }))
    expect([...io.puts].sort()).toEqual([1, 2, 3])
    expect(io.complete).toHaveBeenCalledWith('v1')
    expect(u.progress.value).toMatchObject({ phase: 'uploaded', ratio: 1, bytes_done: 250 })
    expect(u.result.value).toMatchObject({ id: 'v1' })
  })

  it('再開: init が上がっているパートを返せば残りだけ送る (REQ-101)。重複: uploaded ならパートを送らない', async () => {
    const io = mockIo({ init: vi.fn(async () => ({ match_video_id: 'v1', status: 'uploading' as const, upload_id: 'u1', part_size: 100, uploaded_parts: [1, 3] })) })
    const u = await consented(io)
    await u.start()
    expect(io.puts).toEqual([2])
    expect(u.progress.value.phase).toBe('uploaded')

    const io2 = mockIo({ init: vi.fn(async () => ({ match_video_id: 'v9', status: 'uploaded' as const, replaced: true })) })
    const u2 = await consented(io2)
    await u2.start()
    expect(io2.put).not.toHaveBeenCalled()
    expect(io2.complete).not.toHaveBeenCalled()
    expect(u2.replaced.value).toBe(true)
    expect(u2.progress.value.phase).toBe('uploaded')
  })

  it('サーバーのエラーはコードで出る。中断は idle に戻る', async () => {
    const serverError = Object.assign(new Error('x'), { data: { data: { code: 'video.consent_required' } } })
    const io = mockIo({ init: vi.fn(async () => Promise.reject(serverError)) })
    const u = await consented(io)
    await u.start()
    expect(u.progress.value).toMatchObject({ phase: 'error', error: { code: 'video.consent_required' } })

    const io2 = mockIo({ put: vi.fn(async (_u, _b, signal: AbortSignal) => new Promise<string>((_, reject) => signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))))) })
    const u2 = await consented(io2)
    const p = u2.start()
    await new Promise(r => setTimeout(r, 0))
    u2.cancel()
    await p
    expect(u2.progress.value.phase).toBe('idle')
  })
})
