/**
 * サーバールートの共通規則 (ADR-010 追補 2026-12-08、video-upload api-endpoints.md):
 * 最初に利用者を取り (401)、試合の Group のメンバーであることを確かめてから (403) service role を使う。
 */
import type { H3Event } from 'h3'
import type { SupabaseClient } from '@supabase/supabase-js'
import { serverSupabaseUser, serverSupabaseServiceRole } from '#supabase/server'
import type { Database } from '../../app/types/supabase'

import { apiError } from './video-errors'

export type ServiceClient = SupabaseClient<Database>

/** service role のクライアント。鍵 (NUXT_SUPABASE_SECRET_KEY) が無い環境 (ローカルでシェル env を渡していない) は 503 で止める */
function serviceClient(event: H3Event): ServiceClient {
  try {
    return serverSupabaseServiceRole<Database>(event)
  } catch {
    return apiError(503, 'server_not_configured')
  }
}

export async function requireUser(event: H3Event): Promise<{ uid: string }> {
  const user = await serverSupabaseUser(event).catch(() => null)
  const uid = user?.id ?? (user as { sub?: string } | null)?.sub
  if (!uid) apiError(401, 'unauthorized')
  return { uid }
}

/** 試合が存在し (未削除)、利用者がその Group のメンバーであること。戻りは service role のクライアントと試合の group_id */
export async function requireMatchMember(event: H3Event, matchId: string): Promise<{ uid: string, service: ServiceClient, groupId: string }> {
  const { uid } = await requireUser(event)
  const service = serviceClient(event)
  const m = await service.from('matches').select('id, group_id, deleted_at').eq('id', matchId).maybeSingle()
  if (m.error) apiError(500, 'db_error', m.error.message)
  if (!m.data || m.data.deleted_at) apiError(404, 'not_found')
  const gm = await service.from('group_members').select('id').eq('group_id', m.data.group_id).eq('user_id', uid).is('deleted_at', null).maybeSingle()
  if (gm.error) apiError(500, 'db_error', gm.error.message)
  if (!gm.data) apiError(403, 'forbidden')
  return { uid, service, groupId: m.data.group_id }
}

/** 台帳の行から試合を引いてメンバー確認。行が無ければ 404 */
export async function requireVideoMember(event: H3Event, matchVideoId: string) {
  const { uid } = await requireUser(event)
  const service = serviceClient(event)
  const v = await service.from('match_videos').select('*').eq('id', matchVideoId).maybeSingle()
  if (v.error) apiError(500, 'db_error', v.error.message)
  if (!v.data) apiError(404, 'not_found')
  const m = await service.from('matches').select('group_id, deleted_at').eq('id', v.data.match_id).maybeSingle()
  if (m.error) apiError(500, 'db_error', m.error.message)
  if (!m.data || m.data.deleted_at) apiError(404, 'not_found')
  const gm = await service.from('group_members').select('id').eq('group_id', m.data.group_id).eq('user_id', uid).is('deleted_at', null).maybeSingle()
  if (gm.error) apiError(500, 'db_error', gm.error.message)
  if (!gm.data) apiError(403, 'forbidden')
  return { uid, service, row: v.data }
}

/** 運営者だけ (NFR-302)。runtimeConfig.analysis.operatorUserIds に含まれる利用者。service role のクライアントも返す */
export async function requireOperator(event: H3Event, operatorUserIds: string[]): Promise<{ uid: string, service: ServiceClient }> {
  const { uid } = await requireUser(event)
  if (!operatorUserIds.includes(uid)) apiError(403, 'forbidden')
  return { uid, service: serviceClient(event) }
}
