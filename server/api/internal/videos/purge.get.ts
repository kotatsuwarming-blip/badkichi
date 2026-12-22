/** GET /api/internal/videos/purge — Vercel Cron は GET で呼ぶ (Authorization: Bearer CRON_SECRET)。中身は POST と同じ */
import post from './purge.post'

export default post
