/** 疑い区間の再生 (SSA-10 #286、REQ-104): 開くと先頭へ送って 1x で再生、終わりで止める。境界値と分岐だけ */
import { describe, expect, it, vi } from 'vitest'
import { createStillGuard, isPlayerReady, startRangePlayback, tickRangePlayback, type RangeControls } from '~/utils/serve-assist/range-playback'

function controls(cur: number | null): RangeControls & { calls: string[] } {
  const calls: string[] = []
  return {
    calls,
    seekToMs: ms => void calls.push(`seek:${ms}`),
    play: () => void calls.push('play'),
    pause: () => void calls.push('pause'),
    setPlaybackRate: r => void calls.push(`rate:${r}`),
    getCurrentTimeMs: vi.fn(() => cur)
  }
}

describe('range playback', () => {
  it('開くと区間の先頭 (0 未満は 0) へ送り、1x で再生する', () => {
    const c = controls(0)
    expect(startRangePlayback(c, { fromMs: 124_000, toMs: 144_000 })).toEqual({ fromMs: 124_000, toMs: 144_000 })
    expect(c.calls).toEqual(['seek:124000', 'rate:1', 'play'])
    const c2 = controls(0)
    startRangePlayback(c2, { fromMs: -500, toMs: 1000 })
    expect(c2.calls[0]).toBe('seek:0')
  })
  it('終わりを過ぎるまでは何もしない。過ぎたら止めて true。区間が無い・時刻が取れないときは false', () => {
    const range = { fromMs: 124_000, toMs: 144_000 }
    const at = controls(144_000)
    expect(tickRangePlayback(at, range)).toBe(false)
    expect(at.calls).toEqual([])
    const over = controls(144_100)
    expect(tickRangePlayback(over, range)).toBe(true)
    expect(over.calls).toEqual(['pause'])
    expect(tickRangePlayback(controls(150_000), null)).toBe(false)
    expect(tickRangePlayback(controls(null), range)).toBe(false)
  })
  it('準備できたか: buffering も含める (再生のたびに false → true にならないように)。unstarted だけ false', () => {
    for (const st of ['paused', 'playing', 'ended', 'buffering']) expect(isPlayerReady(st)).toBe(true)
    expect(isPlayerReady('unstarted')).toBe(false)
  })
})

describe('still guard (自動再生だけ止める)', () => {
  it('未再生へ静止画を要求 → 勝手に始まった buffering / playing は止める。paused で解除', () => {
    const g = createStillGuard()
    g.onStillRequested('unstarted')
    expect(g.onStatus('buffering')).toBe('pause')
    expect(g.onStatus('playing')).toBe('pause')
    expect(g.onStatus('paused')).toBeNull()
    expect(g.onStatus('playing')).toBeNull() // 解除後は止めない
  })
  it('人が再生を押したら止めない。再生中のプレーヤーへの静止画要求は自動再生を生まないので止めない', () => {
    const g = createStillGuard()
    g.onStillRequested('unstarted')
    g.onUserPlay()
    expect(g.onStatus('buffering')).toBeNull()
    expect(g.onStatus('playing')).toBeNull()
    g.onStillRequested('paused')
    expect(g.onStatus('playing')).toBeNull()
  })
})
