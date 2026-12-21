/** POST /api/internal/analysis/jobs/:id/complete — 完了 (契約 v1 §2 / §4)。版の検査 → 成果物の照合 → 取り込み → done。二重は 409 */
import type { AnalysisOutputManifest } from '../../../../../../app/types/video-analysis-job'

export default defineEventHandler(async (event) => {
  const { service, job } = await requireRunningJob(event)
  const parsed = manifestSchema.safeParse(await readBody(event))
  if (!parsed.success) apiError(400, 'analysis.bad_request', parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; '))
  const data = await completeJob(completeDepsFromRuntime(service), job, parsed.data as AnalysisOutputManifest)
  return { data }
})
