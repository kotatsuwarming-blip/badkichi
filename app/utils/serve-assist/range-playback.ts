/**
 * 疑い区間の再生 (serve-start-assist REQ-104、SSA-10 #286、純関数)
 *
 * 「この区間を見る」「抜けを探す」で疑いを開いたら、動画を区間の先頭へ送って 1x で再生し、区間の終わりで止める。
 * 人はサーブの瞬間で止めて M (ここをサーブにする) を押す。プレーヤーの操作は引数で受けるので単体テストでモックできる。
 */
/**
 * プレーヤーが操作できる状態か (SSA-10 #286 の不具合の原因)。
 * 再生を始めると YouTube は paused → buffering → playing と遷移する。buffering を「未準備」に数えると、
 * 再生のたびに「準備できた」の監視が発火して静止画 (一時停止) に戻され、▶ も R も区間の再生も一切動かなかった。
 */
export function isPlayerReady(status: string): boolean {
  return status === 'paused' || status === 'playing' || status === 'ended' || status === 'buffering'
}

export interface RangeControls {
  seekToMs(ms: number): void
  play(): void
  pause(): void
  setPlaybackRate(rate: 1): void
  getCurrentTimeMs(): number | null
}

export interface PlayingRange {
  fromMs: number
  toMs: number
}

/** 区間の先頭へ送って 1x で再生を始める。戻り値を tickRangePlayback に渡す */
export function startRangePlayback(controls: RangeControls, range: PlayingRange): PlayingRange {
  controls.seekToMs(Math.max(0, range.fromMs))
  controls.setPlaybackRate(1)
  controls.play()
  return { fromMs: range.fromMs, toMs: range.toMs }
}

/** 100 ms ごとに呼ぶ。区間の終わりを過ぎたら止めて true (再生は終わり)。まだなら false */
export function tickRangePlayback(controls: RangeControls, range: PlayingRange | null): boolean {
  if (!range) return false
  const cur = controls.getCurrentTimeMs()
  if (cur === null || cur <= range.toMs) return false
  controls.pause()
  return true
}

/**
 * 静止画の自動再生ガード (SSA-10 #286)。
 * 未再生のプレーヤーへ候補の静止画を出すには loadVideoById (= 自動再生) しかなく、ブラウザが許せば勝手に再生が始まる。
 * その再生だけを止めて静止画にし、人が押した再生 (▶ / R / 区間) は止めない。
 */
export interface StillGuard {
  /** 静止画を要求した。statusAtRequest が unstarted なら自動再生が始まりうる */
  onStillRequested(statusAtRequest: string): void
  /** 人が再生を押した (以後の playing は止めない) */
  onUserPlay(): void
  /** 状態が変わった。'pause' を返したら止める */
  onStatus(status: string): 'pause' | null
}

export function createStillGuard(): StillGuard {
  let pending = false
  let userPlay = false
  return {
    onStillRequested(statusAtRequest) {
      pending = statusAtRequest === 'unstarted'
      userPlay = false
    },
    onUserPlay() {
      userPlay = true
      pending = false
    },
    onStatus(status) {
      if (status === 'paused' || status === 'ended') {
        pending = false
        return null
      }
      if ((status === 'playing' || status === 'buffering') && pending && !userPlay) return 'pause'
      return null
    }
  }
}
