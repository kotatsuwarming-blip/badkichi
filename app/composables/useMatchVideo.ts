/**
 * 試合の原本の台帳を読む (video-upload REQ-203、設計 §クライアント)。サーバールート経由 (hold とイベントの導出をまとめて返す)。
 * 区間 (REQ-006) と校正 (REQ-005) の保存もここから PATCH する。応答に ready になったか (REQ-007) が入る。
 */
import type { MatchVideoPatch, MatchVideoPatchResponse, MatchVideoView } from '~/types/video-upload'

export function useMatchVideo(matchId: string) {
  const view = useAsyncData<MatchVideoView>(`match-video-${matchId}`, async () => {
    const r = await $fetch<{ data: MatchVideoView }>(`/api/videos/by-match/${matchId}`)
    return r.data
  })

  async function save(matchVideoId: string, patch: MatchVideoPatch): Promise<MatchVideoPatchResponse> {
    const r = await $fetch<{ data: MatchVideoPatchResponse }>(`/api/videos/${matchVideoId}`, { method: 'PATCH', body: patch })
    await view.refresh()
    return r.data
  }

  return { ...view, save }
}
