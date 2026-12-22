/**
 * 試合の原本の台帳を読む (video-upload REQ-203、設計 §クライアント)。サーバールート経由 (hold とイベントの導出をまとめて返す)。
 * 区間 (REQ-006) と校正 (REQ-005) の保存もここから PATCH する。応答に ready になったか (REQ-007) が入る。
 */
import type { MatchVideoPatch, MatchVideoPatchResponse, MatchVideoView } from '~/types/video-upload'

export function useMatchVideo(matchId: string) {
  // server: false — SSR のサーバー側 $fetch には利用者の Cookie が付かず 401 になり、直接 URL を開いたときに原本が出なかった (2026-12-21)。
  // 読みはクライアントだけで行う (ADR-010 追補の条件 3: SSR の読みに service role を使わない、とも整合)
  const view = useAsyncData<MatchVideoView>(`match-video-${matchId}`, async () => {
    const r = await $fetch<{ data: MatchVideoView }>(`/api/videos/by-match/${matchId}`)
    return r.data
  }, { server: false })

  async function save(matchVideoId: string, patch: MatchVideoPatch): Promise<MatchVideoPatchResponse> {
    const r = await $fetch<{ data: MatchVideoPatchResponse }>(`/api/videos/${matchVideoId}`, { method: 'PATCH', body: patch })
    await view.refresh()
    return r.data
  }

  return { ...view, save }
}
