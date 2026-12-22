/** 完了通知の既読 (REQ-301 🟡): 端末の localStorage に試合ごとの「見た時刻」を持つ。サーバーには持たない */
const KEY = (matchId: string) => `analysis-seen:${matchId}`

export function getSeenAt(matchId: string): string | null {
  try {
    return globalThis.localStorage?.getItem(KEY(matchId)) ?? null
  } catch {
    return null
  }
}

export function markSeen(matchId: string, at = new Date().toISOString()): void {
  try {
    globalThis.localStorage?.setItem(KEY(matchId), at)
  } catch {
    // private mode など。通知が消えないだけ
  }
}
