/** GET /api/videos/by-match/:matchId — 試合の有効な原本・hold・直近のイベント (画面向け) */
export default defineEventHandler(async (event) => {
  const matchId = getRouterParam(event, 'matchId') ?? ''
  const { service } = await requireMatchMember(event, matchId)
  const data = await viewByMatch(service, matchId)
  return { data }
})
