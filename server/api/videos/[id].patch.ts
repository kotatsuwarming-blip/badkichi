/** PATCH /api/videos/:id — 試合区間 (REQ-006) と校正 (REQ-005)。保存後に ready を判定し、ready なら hold と 1 段目のジョブの起動 (REQ-007、VU-4 / VAJ-3) */
export default defineEventHandler(async (event) => {
  const id = getRouterParam(event, 'id') ?? ''
  const { service, row } = await requireVideoMember(event, id) // 認可を先に (本文の検査より前)
  const parsed = videoPatchSchema.safeParse(await readBody(event))
  if (!parsed.success) apiError(400, 'video.bad_request')
  const starter: ReadyStarter = async (s, matchVideoId) => {
    const r = await startServeStage(startDepsFromRuntime(s), matchVideoId, VIDEO_UPLOAD_ACTOR)
    return r.ok ? { ok: true, jobId: r.job.id } : { ok: false, error: r.error }
  }
  const data = await patchVideo(service, row, parsed.data, (s, r) => evaluateReady(s, r, VIDEO_UPLOAD_ACTOR, starter))
  return { data }
})
