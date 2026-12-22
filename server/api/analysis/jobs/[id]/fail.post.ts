/** POST /api/analysis/jobs/:id/fail — 運営者が「実行中」のまま残ったジョブを手で失敗にする (NFR-302 / EDGE-201)。基盤の停止は best effort */
import { transitionJob } from '../../../../../app/utils/video-analysis-job/jobs'

export default defineEventHandler(async (event) => {
  const id = getRouterParam(event, 'id') ?? ''
  const cfg = analysisConfig()
  const { uid, service } = await requireOperator(event, cfg.operatorUserIds)
  const r = await service.from('analysis_jobs').select('id, status, provider_call_id').eq('id', id).maybeSingle()
  if (r.error) apiError(500, 'db_error', r.error.message)
  if (!r.data) apiError(404, 'not_found')
  if (r.data.status !== 'running' && r.data.status !== 'queued') apiError(409, 'analysis.invalid_transition')
  const t = await transitionJob(service, id, 'failed', `operator:${uid}`, { error_kind: 'internal', error_detail: 'failed by operator' })
  if (!t.ok) apiError(409, 'analysis.invalid_transition', String(t.detail))
  if (r.data.provider_call_id && providerConfigured(cfg)) await providerFor(cfg).cancelJob(r.data.provider_call_id)
  return { data: { status: 'failed' } }
})
