/**
 * POST /api/internal/videos/purge — 原本の物理削除 (video-upload REQ-102 / 103 / 104、EDGE-103)。Vercel Cron が 1 日 1 回呼ぶ。
 * 認証は x-cron-secret か Authorization: Bearer (NUXT_CRON_SECRET)。利用者のセッションでは呼べない
 */
import { purgeVideos } from '../../../utils/video-retention'

export default defineEventHandler(async (event) => {
  const service = requireCronSecret(event)
  const storage = useVideoStorage()
  return { data: await purgeVideos({ service, storage }) }
})
