/**
 * 原本の保持の理由 (hold) と削除記録 — video-upload REQ-008 / 010 / 103 / 105 / 402 (VU-2 #130)
 *
 * SQL 関数 (service role 専用) の薄い包み。Vue に依存しないので、サーバー (server/utils、VU-4 以降) と統合テストが同じものを呼ぶ。
 * 呼ぶ側は service role のクライアントを渡す。利用者の権限では EXECUTE が無く失敗する (NFR-103)。
 * - addHold / clearHold: 付けた・外した日時と操作元を履歴に残す。全部無くなり DVC 未登録なら削除予定 (+7 日)、付け直せば取り消し (EDGE-101)
 * - registerDvc: badkichi-ai が DVC に登録した版を記録し、learning を外す (REQ-105)
 * - markDeleted: オブジェクトを消した後に台帳へ削除の記録 (REQ-402)。DVC 登録済みなら dvc_orphaned も
 * - deleteCandidates: purge が消す候補 (理由つき)
 */
import type { SupabaseClient } from '@supabase/supabase-js'

export type HoldKind = 'correction' | 'learning' | 'eval'
export type DeleteReason = 'no_hold' | 'stale' | 'user_request' | 'replaced' | 'upload_expired' | 'group_deleted'

export type HoldResult = { ok: true } | { ok: false, error: unknown }

const wrap = (error: unknown): HoldResult => (error ? { ok: false, error } : { ok: true })

/** 操作元の表記: 単位名か 'user:<uid>' / 'operator:<uid>' */
export const actorUser = (uid: string) => `user:${uid}`

export async function addHold(client: SupabaseClient, matchVideoId: string, kind: HoldKind, by: string, note?: string): Promise<HoldResult> {
  const { error } = await client.rpc('video_add_hold', { p_match_video_id: matchVideoId, p_kind: kind, p_by: by, p_note: note ?? null })
  return wrap(error)
}

export async function clearHold(client: SupabaseClient, matchVideoId: string, kind: HoldKind, by: string, note?: string): Promise<HoldResult> {
  const { error } = await client.rpc('video_clear_hold', { p_match_video_id: matchVideoId, p_kind: kind, p_by: by, p_note: note ?? null })
  return wrap(error)
}

export async function registerDvc(client: SupabaseClient, matchVideoId: string, version: string): Promise<HoldResult> {
  const { error } = await client.rpc('video_register_dvc', { p_match_video_id: matchVideoId, p_version: version })
  return wrap(error)
}

export async function markDeleted(client: SupabaseClient, matchVideoId: string, reason: DeleteReason, by: string): Promise<HoldResult> {
  const { error } = await client.rpc('video_mark_deleted', { p_match_video_id: matchVideoId, p_reason: reason, p_by: by })
  return wrap(error)
}

export interface DeleteCandidate { match_video_id: string, reason: DeleteReason }

export async function deleteCandidates(client: SupabaseClient): Promise<{ ok: true, data: DeleteCandidate[] } | { ok: false, error: unknown }> {
  const { data, error } = await client.rpc('video_delete_candidates')
  if (error) return { ok: false, error }
  return { ok: true, data: (data ?? []) as DeleteCandidate[] }
}

/** 有効な hold の種類 (画面の導出や判定に使う。SELECT は RLS でメンバーも読める) */
export async function activeHolds(client: SupabaseClient, matchVideoId: string): Promise<HoldKind[]> {
  const { data, error } = await client.from('match_video_holds').select('kind').eq('match_video_id', matchVideoId).is('cleared_at', null)
  if (error) throw error
  return ((data ?? []) as Array<{ kind: HoldKind }>).map(r => r.kind)
}
