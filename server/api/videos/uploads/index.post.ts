/** POST /api/videos/uploads — アップロードの開始・再開・重複の検出 (video-upload REQ-001 / 002 / 101 / 107) */
export default defineEventHandler(async (event) => {
  const parsed = uploadInitSchema.safeParse(await readBody(event))
  if (!parsed.success) apiError(400, 'video.bad_request', parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; '))
  const { uid, service } = await requireMatchMember(event, parsed.data.match_id)
  const data = await initUpload({ service, storage: useVideoStorage(), cfg: videoServerConfig(), actor: `user:${uid}` }, parsed.data)
  return { data }
})
