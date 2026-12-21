/** GET /api/videos/uploads/:id/parts?from=1&to=20 — パートの署名つき PUT URL (video-upload REQ-003) */
export default defineEventHandler(async (event) => {
  const id = getRouterParam(event, 'id') ?? ''
  const q = partRangeSchema.safeParse(getQuery(event))
  if (!q.success) apiError(400, 'video.bad_part_range')
  const { uid, service, row } = await requireVideoMember(event, id)
  const parts = await partUrls({ service, storage: useVideoStorage(), cfg: videoServerConfig(), actor: `user:${uid}` }, row, q.data.from, q.data.to)
  return { data: { parts } }
})
