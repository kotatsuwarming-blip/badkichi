/** POST /api/internal/analysis/jobs/:id/progress — ワーカーの進捗 (契約 v1 §4、NFR-002)。Bearer はジョブトークン */
import { progressJob } from '../../../../../../app/utils/video-analysis-job/jobs'

export default defineEventHandler(async (event) => {
  const { service, job } = await requireRunningJob(event)
  const parsed = progressSchema.safeParse(await readBody(event))
  if (!parsed.success) apiError(400, 'analysis.bad_request')
  const r = await progressJob(service, job.id, parsed.data.processed_ms)
  if (!r.ok) apiError(500, 'db_error', String(r.detail))
  return { data: { ok: true } }
})
