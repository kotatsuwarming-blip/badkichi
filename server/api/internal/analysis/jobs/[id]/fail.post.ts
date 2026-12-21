/** POST /api/internal/analysis/jobs/:id/fail — ワーカーの失敗 (契約 v1 §4、REQ-101)。detail は運営者だけが見る */
import { transitionJob } from '../../../../../../app/utils/video-analysis-job/jobs'

export default defineEventHandler(async (event) => {
  const { service, job } = await requireRunningJob(event)
  const parsed = failureSchema.safeParse(await readBody(event))
  if (!parsed.success) apiError(400, 'analysis.bad_request')
  const r = await transitionJob(service, job.id, 'failed', WORKER_ACTOR, { error_kind: parsed.data.error_kind, error_detail: parsed.data.detail.slice(0, 500) })
  if (!r.ok) apiError(409, 'analysis.invalid_transition', String(r.detail))
  return { data: { status: 'failed' } }
})
