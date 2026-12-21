/**
 * 試合の原本の台帳を読む (video-upload REQ-203、設計 §クライアント)。サーバールート経由 (hold とイベントの導出をまとめて返す)。
 * 区間の保存 (REQ-006) もここから PATCH する。
 */
import type { MatchVideo, MatchVideoPatch, MatchVideoView } from '~/types/video-upload'

export function useMatchVideo(matchId: string) {
  const view = useAsyncData<MatchVideoView>(`match-video-${matchId}`, async () => {
    const r = await $fetch<{ data: MatchVideoView }>(`/api/videos/by-match/${matchId}`)
    return r.data
  })

  async function saveSegment(matchVideoId: string, patch: MatchVideoPatch): Promise<MatchVideo> {
    const r = await $fetch<{ data: MatchVideo }>(`/api/videos/${matchVideoId}`, { method: 'PATCH', body: patch })
    await view.refresh()
    return r.data
  }

  return { ...view, saveSegment }
}
