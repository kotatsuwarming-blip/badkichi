/** DELETE /api/videos/:id — 利用者の削除要求 (video-upload REQ-010)。hold があっても直ちに消す。解析結果は残す */
import { deleteByUser } from '../../utils/video-retention'

export default defineEventHandler(async (event) => {
  const id = getRouterParam(event, 'id') ?? ''
  const { uid, service, row } = await requireVideoMember(event, id)
  const r = await deleteByUser({ service, storage: useVideoStorage() }, row, uid)
  return { data: r }
})
