/** PATCH /api/videos/:id/learning-consent — 学習提供の同意の変更 (video-upload REQ-108 / EDGE-104)。原本は消さない */
import { z } from 'zod'
import { setLearningConsent } from '../../../utils/video-retention'

const schema = z.object({ granted: z.boolean() })

export default defineEventHandler(async (event) => {
  const id = getRouterParam(event, 'id') ?? ''
  const { uid, service, row } = await requireVideoMember(event, id)
  const body = schema.safeParse(await readBody(event))
  if (!body.success) apiError(400, 'bad_request')
  return { data: await setLearningConsent(service, row, body.data.granted, `user:${uid}`) }
})
