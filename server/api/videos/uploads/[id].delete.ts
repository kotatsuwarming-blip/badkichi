/** DELETE /api/videos/uploads/:id — アップロードの取りやめ (uploading だけ) */
export default defineEventHandler(async (event) => {
  const id = getRouterParam(event, 'id') ?? ''
  const { uid, service, row } = await requireVideoMember(event, id)
  await abortUpload({ service, storage: useVideoStorage(), cfg: videoServerConfig(), actor: `user:${uid}` }, row)
  return { data: { ok: true } }
})
