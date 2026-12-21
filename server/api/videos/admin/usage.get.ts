/** GET /api/videos/admin/usage — Group ごとの保管量と保持の理由の内訳 (video-upload REQ-302)。運営者だけ */
import { storageUsage } from '../../../utils/video-retention'
import { analysisConfig } from '../../../utils/analysis/config'

export default defineEventHandler(async (event) => {
  const { service } = await requireOperator(event, analysisConfig().operatorUserIds)
  return { data: { groups: await storageUsage(service) } }
})
