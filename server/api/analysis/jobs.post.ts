/**
 * POST /api/analysis/jobs — 解析ジョブを起こす (利用者)。stage = shots はセットを閉じたときのラリー確認が呼ぶ (REQ-107)、
 * stage = serve は再実行 (REQ-101 / 103)。利用者 → 試合のメンバー確認 → service role (ADR-010 追補)
 */
import { startRefineStage, startServeStage, startShotsStage } from '../../utils/analysis/start'

export default defineEventHandler(async (event) => {
  const parsed = createJobSchema.safeParse(await readBody(event))
  if (!parsed.success) apiError(400, 'analysis.bad_request')
  const { uid, service } = await requireMatchMember(event, parsed.data.match_id)
  const deps = startDepsFromRuntime(service)
  const by = `user:${uid}`
  let r
  if (parsed.data.stage === 'shots') {
    r = await startShotsStage(deps, { matchId: parsed.data.match_id, setId: parsed.data.set_id!, by })
  } else if (parsed.data.stage === 'shots_refine') {
    // ADL-21b #426: 作り直し (段 2 の出口)。時刻の項目に未確認が残れば 409
    r = await startRefineStage(deps, { matchId: parsed.data.match_id, setId: parsed.data.set_id!, by })
  } else {
    const live = await service.from('match_videos').select('id').eq('match_id', parsed.data.match_id).is('deleted_at', null).maybeSingle()
    if (live.error) apiError(500, 'db_error', live.error.message)
    if (!live.data) apiError(409, 'analysis.video_not_ready')
    r = await startServeStage(deps, live.data.id, by)
  }
  if (!r.ok) {
    if (r.error === 'active_job_exists') apiError(409, 'analysis.active_job_exists')
    if (r.error === 'video_missing' || r.error === 'video_not_ready') apiError(409, 'analysis.video_not_ready')
    if (r.error === 'segment_missing' || r.error === 'calibration_missing' || r.error === 'features_missing') apiError(409, `analysis.${r.error}`)
    if (r.error === 'timestamps_unconfirmed') apiError(409, 'analysis.timestamps_unconfirmed', JSON.stringify(r.detail))
    if (r.error === 'provider') apiError(502, 'analysis.provider')
    apiError(500, 'analysis.unknown', String(r.detail))
  }
  return { data: { job_id: r.job.id, started: r.started } }
})
