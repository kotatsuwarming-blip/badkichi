/** GET /api/internal/analysis/sweep — Vercel Cron は GET で呼ぶ (Authorization: Bearer CRON_SECRET)。中身は POST と同じ */
import post from './sweep.post'

export default post
