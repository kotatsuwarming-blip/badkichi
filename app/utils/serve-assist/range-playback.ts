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
