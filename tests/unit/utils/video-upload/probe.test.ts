/**
 * probeWithLoader 単体テスト (VU-6 #271)。loader を差し替え、「部品の読み込み失敗」と「ファイルの中身の問題」が分かれることだけ見る。
 */
import { describe, expect, it } from 'vitest'
import { probeWithLoader, type MiInstance, type MiTrack } from '~/utils/video-upload/probe'

const file = new File([new Uint8Array(16)], 'a.mp4', { type: 'video/mp4' })

function miOf(tracks: MiTrack[]): MiInstance {
  return { analyzeData: async () => ({ media: { track: tracks } }), close: () => {} }
}

describe('probeWithLoader', () => {
  it('部品の読み込みに失敗したら chunk_failed (ファイルの問題ではない)', async () => {
    const out = await probeWithLoader(file, async () => {
      throw new Error('Failed to fetch dynamically imported module')
    })
    expect(out).toEqual({ ok: false, reason: 'chunk_failed' })
  })

  it('Video トラックが無ければ unreadable + video_track', async () => {
    const out = await probeWithLoader(file, async () => miOf([{ '@type': 'General', 'Duration': 3 }]))
    expect(out).toEqual({ ok: false, reason: 'unreadable', missing: ['video_track'] })
  })

  it('fps が取れなければ unreadable + fps、全部揃えば meta', async () => {
    const base: MiTrack = { '@type': 'Video', 'Duration': '2.5', 'Width': '640', 'Height': '360', 'CodecID': 'avc1' }
    const noFps = await probeWithLoader(file, async () => miOf([base]))
    expect(noFps).toEqual({ ok: false, reason: 'unreadable', missing: ['fps'] })
    const ok = await probeWithLoader(file, async () => miOf([{ ...base, FrameRate: 30 }]))
    expect(ok).toEqual({ ok: true, meta: { duration_ms: 2500, fps: 30, width: 640, height: 360, rotation: 0, format: 'mp4', codec: 'avc1' } })
  })
})
