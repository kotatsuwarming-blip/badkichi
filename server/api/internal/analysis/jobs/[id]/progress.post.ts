/** POST /api/internal/analysis/jobs/:id/progress — ワーカーの進捗 (契約 v1 §4、NFR-002)。Bearer はジョブトークン */
import { progressJob } from '../../../../../../app/utils/video-analysis-job/jobs'

export default defineEventHandler(async (event) => {
  const { service, job } = await requireRunningJob(event)
  const parsed = progressSchema.safeParse(await readBody(event))
  if (!parsed.success) apiError(400, 'analysis.bad_request')
  const r = await progressJob(service, job.id, parsed.data.processed_ms)
  if (!r.ok) apiError(500, 'db_error', String(r.detail))
  if (parsed.data.phase && parsed.data.phase !== job.phase) {
    // 段階 (VAJ-5b): 変わったときだけ書く。running でなければ書かない (requireRunningJob で確認済みだが競合に備えて条件に含める)
    const u = await service.from('analysis_jobs').update({ phase: parsed.data.phase }).eq('id', job.id).eq('status', 'running')
    if (u.error) apiError(500, 'db_error', u.error.message)
  }
  return { data: { ok: true } }
})
