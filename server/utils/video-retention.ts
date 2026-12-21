/**
 * 原本の保持と削除 (video-upload REQ-010 / 103 / 104 / 106 / 107 / 108 / 302、EDGE-101 / 103 / 104、VU-5 #136)。
 * 設計 architecture.md §保持の理由と削除、api-endpoints.md §DELETE /api/videos/:id・§learning-consent・§purge。
 * - 台帳が真: オブジェクトを消してから video_mark_deleted を呼ぶ。同じキーを参照する未削除の行が他にあればオブジェクトは残す
 * - 利用者の削除要求は hold があっても直ちに消す (REQ-010)。DVC 登録済みでも消し、dvc_orphaned を残す (SQL 側)
 * - 学習同意の取り消しは learning を外すだけで原本は消さない (REQ-108)。correction が残っていれば入力の続きに使う
 * - purge は Vercel Cron から 1 日 1 回。候補は SQL 関数 video_delete_candidates。加えてバケットの孤児 (DB の行を持たない files/md5/ のオブジェクト) を消す (作者の決定 2026-12-14: 試合の物理削除 CASCADE の後に残るファイル)
 */
import type { ServiceClient } from './video-auth'
import type { StoredObject, VideoStorage } from './video-storage'
import { apiError } from './video-errors'
import { keyShared } from './video-upload'
import { addHold, clearHold, markDeleted, deleteCandidates, type DeleteReason } from '../../app/utils/video-upload/holds'
import type { Database } from '../../app/types/supabase'

type Row = Database['public']['Tables']['match_videos']['Row']

export interface RetentionDeps {
  service: ServiceClient
  storage: VideoStorage
}

/** 原本のオブジェクトの掃除の接頭辞 (設計 §オブジェクトのキー)。解析の成果物 analysis/ は触らない */
export const VIDEO_OBJECT_PREFIX = 'files/md5/'
/** 孤児とみなす最小の経過時間。アップロード完了直後 (行の INSERT 前後) を消さないため */
export const ORPHAN_MIN_AGE_MS = 24 * 3600_000

async function addEvent(service: ServiceClient, id: string, kind: Database['public']['Tables']['match_video_events']['Insert']['kind'], actor: string, payload: Record<string, unknown>) {
  const r = await service.from('match_video_events').insert({ match_video_id: id, kind, actor, payload: payload as never })
  if (r.error) apiError(500, 'db_error', r.error.message)
}

async function rowOf(service: ServiceClient, id: string): Promise<Row | null> {
  const r = await service.from('match_videos').select('*').eq('id', id).maybeSingle()
  if (r.error) apiError(500, 'db_error', r.error.message)
  return r.data ?? null
}

/** オブジェクトを消し (共有されていなければ)、台帳に削除を記録する。uploading なら multipart を中止する */
async function removeObjectAndMark(deps: RetentionDeps, row: Row, reason: DeleteReason, by: string): Promise<{ object_deleted: boolean }> {
  let objectDeleted = false
  if (row.status === 'uploading') {
    if (row.upload_id) await deps.storage.abortMultipart(row.storage_key, row.upload_id).catch(() => undefined)
  } else if (!(await keyShared(deps.service, row.storage_key, row.id))) {
    await deps.storage.deleteObject(row.storage_key)
    objectDeleted = true
  }
  const r = await markDeleted(deps.service, row.id, reason, by)
  if (!r.ok) apiError(500, 'db_error', String((r.error as { message?: string })?.message ?? r.error))
  return { object_deleted: objectDeleted }
}

/** DELETE /api/videos/:id — 利用者の削除要求 (REQ-010、TC-010-01)。hold があっても直ちに。解析結果は触らない */
export async function deleteByUser(deps: RetentionDeps, row: Row, uid: string): Promise<{ ok: true, object_deleted: boolean }> {
  if (row.deleted_at) apiError(409, 'video.already_deleted')
  const r = await removeObjectAndMark(deps, row, 'user_request', `user:${uid}`)
  return { ok: true, ...r }
}

/** PATCH /api/videos/:id/learning-consent (REQ-108 / EDGE-104、TC-108-01 / E01)。原本は消さない */
export async function setLearningConsent(service: ServiceClient, row: Row, granted: boolean, actor: string): Promise<{ learning: boolean, dvc_orphaned: boolean }> {
  if (row.deleted_at) apiError(409, 'video.already_deleted')
  const now = new Date().toISOString()
  if (granted) {
    const u = await service.from('match_videos').update({ learning_consent_at: now, learning_consent_revoked_at: null }).eq('id', row.id)
    if (u.error) apiError(500, 'db_error', u.error.message)
    await addEvent(service, row.id, 'consent', actor, { learning_opt_in: true })
    const h = await addHold(service, row.id, 'learning', actor, 'consent granted')
    if (!h.ok) apiError(500, 'db_error', String((h.error as { message?: string })?.message))
    return { learning: true, dvc_orphaned: false }
  }
  const u = await service.from('match_videos').update({ learning_consent_revoked_at: now }).eq('id', row.id)
  if (u.error) apiError(500, 'db_error', u.error.message)
  await addEvent(service, row.id, 'learning_revoked', actor, {})
  for (const kind of ['learning', 'eval'] as const) {
    const h = await clearHold(service, row.id, kind, actor, 'consent revoked')
    if (!h.ok) apiError(500, 'db_error', String((h.error as { message?: string })?.message))
  }
  // DVC に登録済み → 運営者が版を破棄して登録を外す (版の破棄は badkichi-ai 側。ここは通知だけ)
  const orphaned = !!row.dvc_registered_at
  if (orphaned) await addEvent(service, row.id, 'dvc_orphaned', actor, { reason: 'learning_revoked' })
  return { learning: false, dvc_orphaned: orphaned }
}

/** 評価専用の指定 (REQ-106、TC-106-01〜03)。運営者だけ。学習同意が有効でなければ付けられない */
export async function setEvalHold(service: ServiceClient, row: Row, on: boolean, operatorUid: string): Promise<{ eval: boolean }> {
  if (row.deleted_at) apiError(409, 'video.already_deleted')
  const actor = `operator:${operatorUid}`
  if (on) {
    if (!row.learning_consent_at || row.learning_consent_revoked_at) apiError(409, 'video.learning_required')
    const h = await addHold(service, row.id, 'eval', actor, 'evaluation set')
    if (!h.ok) apiError(500, 'db_error', String((h.error as { message?: string })?.message))
    return { eval: true }
  }
  const h = await clearHold(service, row.id, 'eval', actor)
  if (!h.ok) apiError(500, 'db_error', String((h.error as { message?: string })?.message))
  return { eval: false }
}

export interface PurgeResult {
  deleted: number
  aborted_uploads: number
  skipped_shared_key: number
  orphans_deleted: number
  needs_operator: string[]
  errors: Array<{ match_video_id: string, message: string }>
}

/** バケットの孤児: DB の未削除の行が参照していない files/md5/ のオブジェクトで、十分に古いもの (純関数、単体テスト) */
export function orphanKeys(objects: StoredObject[], referencedKeys: Set<string>, now: number, minAgeMs = ORPHAN_MIN_AGE_MS): string[] {
  return objects
    .filter(o => o.key.startsWith(VIDEO_OBJECT_PREFIX) && !referencedKeys.has(o.key) && now - Date.parse(o.last_modified) >= minAgeMs)
    .map(o => o.key)
}

/** POST /api/internal/videos/purge — 物理削除 (REQ-102 / 103 / 104、EDGE-103)。候補ごとに独立して失敗を記録し、続ける */
export async function purgeVideos(deps: RetentionDeps, opts: { now?: number, orphans?: boolean } = {}): Promise<PurgeResult> {
  const res: PurgeResult = { deleted: 0, aborted_uploads: 0, skipped_shared_key: 0, orphans_deleted: 0, needs_operator: [], errors: [] }
  const cand = await deleteCandidates(deps.service)
  if (!cand.ok) apiError(500, 'db_error', String((cand.error as { message?: string })?.message))
  for (const c of cand.data) {
    try {
      const row = await rowOf(deps.service, c.match_video_id)
      if (!row || row.deleted_at) continue
      const shared = row.status !== 'uploading' && await keyShared(deps.service, row.storage_key, row.id)
      if (shared) res.skipped_shared_key++
      const r = await removeObjectAndMark(deps, row, c.reason, 'purge')
      if (row.status === 'uploading') res.aborted_uploads++
      else if (r.object_deleted) res.deleted++
    } catch (e) {
      res.errors.push({ match_video_id: c.match_video_id, message: (e as Error).message })
    }
  }
  // Group が削除済みで DVC 登録済み (EDGE-103): 消さずに運営者へ。dvc_orphaned を 1 回だけ残す
  const gd = await deps.service.from('match_videos').select('id, matches!inner(groups!inner(deleted_at))').is('deleted_at', null).not('dvc_registered_at', 'is', null)
    .not('matches.groups.deleted_at', 'is', null)
  for (const v of (gd.data ?? []) as Array<{ id: string }>) {
    const ev = await deps.service.from('match_video_events').select('id', { count: 'exact', head: true }).eq('match_video_id', v.id).eq('kind', 'dvc_orphaned')
    if ((ev.count ?? 0) === 0) await addEvent(deps.service, v.id, 'dvc_orphaned', 'purge', { reason: 'group_deleted' })
    res.needs_operator.push(v.id)
  }
  if (opts.orphans !== false) {
    try {
      const objects = await deps.storage.listObjects(VIDEO_OBJECT_PREFIX)
      // 参照の一覧は PostgREST の max_rows で黙って切れることがある。切れていたら掃除しない (fail closed。security-review の指摘)
      const live = await deps.service.from('match_videos').select('storage_key', { count: 'exact' }).is('deleted_at', null)
      if (live.error) throw new Error(live.error.message)
      if ((live.count ?? 0) > (live.data ?? []).length) throw new Error(`live rows truncated (${live.data?.length} of ${live.count}); sweep skipped`)
      const referenced = new Set((live.data ?? []).map(r => r.storage_key))
      for (const key of orphanKeys(objects, referenced, opts.now ?? Date.now())) {
        // 消す直前にもう一度、そのキーを参照する未削除の行が無いことを確かめる (一覧の後に始まったアップロードの保護)
        const again = await deps.service.from('match_videos').select('id', { count: 'exact', head: true }).eq('storage_key', key).is('deleted_at', null)
        if (again.error || (again.count ?? 0) > 0) continue
        await deps.storage.deleteObject(key)
        res.orphans_deleted++
      }
    } catch (e) {
      res.errors.push({ match_video_id: '', message: `orphans: ${(e as Error).message}` })
    }
  }
  return res
}

export interface GroupUsage { group_id: string, group_name: string | null, videos: number, total_bytes: number, holds: Record<string, number> }

/** GET /api/videos/admin/usage — Group ごとの保管量と hold の内訳 (REQ-302、TC-302-01)。service role なので全 Group */
export async function storageUsage(service: ServiceClient): Promise<GroupUsage[]> {
  const r = await service.rpc('video_storage_usage')
  if (r.error) apiError(500, 'db_error', r.error.message)
  const rows = (r.data ?? []) as Array<{ group_id: string, videos: number, total_bytes: number, holds: Record<string, number> | null }>
  const ids = rows.map(x => x.group_id)
  const g = ids.length ? await service.from('groups').select('id, name').in('id', ids) : { data: [] as Array<{ id: string, name: string }> }
  const names = new Map((g.data ?? []).map(x => [x.id, x.name]))
  return rows.map(x => ({ group_id: x.group_id, group_name: names.get(x.group_id) ?? null, videos: Number(x.videos), total_bytes: Number(x.total_bytes), holds: x.holds ?? {} }))
    .sort((a, b) => b.total_bytes - a.total_bytes)
}
