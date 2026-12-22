/** PATCH /api/videos/:id/eval — 評価専用の指定 (video-upload REQ-106)。運営者だけ。学習同意が有効なときだけ付けられる */
import { z } from 'zod'
import { setEvalHold } from '../../../utils/video-retention'
import { analysisConfig } from '../../../utils/analysis/config'

const schema = z.object({ on: z.boolean() })

export default defineEventHandler(async (event) => {
  const { uid, service } = await requireOperator(event, analysisConfig().operatorUserIds)
  const id = getRouterParam(event, 'id') ?? ''
  const body = schema.safeParse(await readBody(event))
  if (!body.success) apiError(400, 'bad_request')
  const v = await service.from('match_videos').select('*').eq('id', id).maybeSingle()
  if (v.error) apiError(500, 'db_error', v.error.message)
  if (!v.data) apiError(404, 'not_found')
  return { data: await setEvalHold(service, v.data, body.data.on, uid) }
})
