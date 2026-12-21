/** POST /api/videos/uploads/:id/complete — マルチパートの完了と大きさの照合 (video-upload REQ-003 / REQ-004)。パートはバケットの一覧から */
export default defineEventHandler(async (event) => {
  const id = getRouterParam(event, 'id') ?? ''
  const { uid, service, row } = await requireVideoMember(event, id)
  const data = await completeUpload({ service, storage: useVideoStorage(), cfg: videoServerConfig(), actor: `user:${uid}` }, row)
  return { data }
})
