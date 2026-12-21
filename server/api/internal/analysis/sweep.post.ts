/** POST /api/internal/analysis/sweep — 時間切れの掃除 (REQ-106 / EDGE-201)。Vercel Cron (1 日 1 回) か運営者。合言葉は NUXT_CRON_SECRET */
import { sweepTimeouts } from '../../../../app/utils/video-analysis-job/jobs'

export default defineEventHandler(async (event) => {
  const service = requireCronSecret(event)
  const r = await sweepTimeouts(service)
  if (!r.ok) apiError(500, 'db_error', String(r.detail))
  const cfg = analysisConfig()
  if (providerConfigured(cfg)) {
    const provider = providerFor(cfg)
    for (const job of r.data) if (job.provider_call_id) await provider.cancelJob(job.provider_call_id)
  }
  return { data: { timed_out: r.data.length } }
})
