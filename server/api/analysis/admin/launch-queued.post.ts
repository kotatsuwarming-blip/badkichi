/** POST /api/analysis/admin/launch-queued — 基盤の鍵が入る前に溜まった queued のジョブを起動する (運営者)。#202 の後の 1 回 */
import { launchJob } from '../../../utils/analysis/start'
import type { AnalysisJob } from '../../../../app/types/video-analysis-job'

export default defineEventHandler(async (event) => {
  const cfg = analysisConfig()
  const { uid, service } = await requireOperator(event, cfg.operatorUserIds)
  if (!providerConfigured(cfg)) apiError(409, 'analysis.provider_not_configured')
  const r = await service.from('analysis_jobs').select('*').eq('status', 'queued').order('created_at', { ascending: true }).limit(50)
  if (r.error) apiError(500, 'db_error', r.error.message)
  const deps = startDepsFromRuntime(service)
  const results: Array<{ job_id: string, ok: boolean, error?: string }> = []
  for (const job of (r.data ?? []) as unknown as AnalysisJob[]) {
    const x = await launchJob(deps, job, `operator:${uid}`)
    results.push(x.ok ? { job_id: job.id, ok: x.started } : { job_id: job.id, ok: false, error: String(x.error) })
  }
  return { data: { launched: results.filter(x => x.ok).length, results } }
})
