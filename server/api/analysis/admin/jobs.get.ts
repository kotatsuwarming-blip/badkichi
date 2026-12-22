/** GET /api/analysis/admin/jobs?status=&from=&to= — 運営者のジョブ一覧 (全 Group、error_detail と費用を含む)。NFR-302 / REQ-303 */
import { adminJobs } from '../../../utils/analysis/jobs-view'

export default defineEventHandler(async (event) => {
  const cfg = analysisConfig()
  const { service } = await requireOperator(event, cfg.operatorUserIds)
  const q = getQuery(event)
  const status = typeof q.status === 'string' && ['queued', 'running', 'done', 'failed'].includes(q.status) ? q.status : undefined
  const from = typeof q.from === 'string' && !Number.isNaN(Date.parse(q.from)) ? q.from : undefined
  const to = typeof q.to === 'string' && !Number.isNaN(Date.parse(q.to)) ? q.to : undefined
  const data = await adminJobs(service, { status, from, to })
  return { data: { jobs: data, provider_configured: providerConfigured(cfg) } }
})
