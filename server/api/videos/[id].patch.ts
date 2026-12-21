/** PATCH /api/videos/:id — 試合区間 (video-upload REQ-006)。校正と ready の判定は VU-4 で足す */
export default defineEventHandler(async (event) => {
  const id = getRouterParam(event, 'id') ?? ''
  const parsed = videoPatchSchema.safeParse(await readBody(event))
  if (!parsed.success) apiError(400, 'video.bad_request')
  const { service, row } = await requireVideoMember(event, id)
  const data = await patchSegment(service, row, parsed.data)
  return { data }
})
