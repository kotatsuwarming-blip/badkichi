/** GET /api/analysis/by-match/:matchId — 試合のジョブ一覧・直近の 1 段目 / 2 段目・推定時間 (REQ-002 / 202、NFR-202)。読み出し時に時間切れを落とす (REQ-106) */
import { jobsByMatch } from '../../../utils/analysis/jobs-view'

export default defineEventHandler(async (event) => {
  const matchId = getRouterParam(event, 'matchId') ?? ''
  const { service } = await requireMatchMember(event, matchId)
  const cfg = analysisConfig()
  const provider = providerConfigured(cfg) ? providerFor(cfg) : null
  const data = await jobsByMatch(service, matchId, { etaFactor: cfg.etaFactor, provider })
  return { data }
})
