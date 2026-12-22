/**
 * アップロードの台帳とバケットの操作 (video-upload REQ-001 / 002 / 003 / 004 / 006 / 101 / 107、設計 §アップロードの流れ、VU-3 #134)。
 * サーバールートはここを呼ぶだけ。service role / バケット / 値を引数で受けるので統合テストから直接呼べる。
 * 動画のバイトは通らない (ブラウザ → バケットの直送)。中身も読まない (REQ-405)。
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database } from '../../app/types/supabase'
import type { ConsentTerms, CourtCorners, MatchVideo, MatchVideoPatch, MatchVideoPatchResponse, MatchVideoView, UploadInitRequest, UploadInitResponse, UploadPartUrl, VideoMeta } from '../../app/types/video-upload'
import { storageKeyFor } from '../../app/utils/video-upload/storage-key'
import { checkFile } from '../../app/utils/video-upload/file-check'
import { consentComplete } from '../../app/utils/video-upload/consent'
import { partCount } from '../../app/utils/video-upload/parts'
import { validateSegment } from '../../app/utils/video-upload/segment'
import { isValidCorners, pickReusableCorners, type ReusableSource } from '../../app/utils/video-upload/corners'
import { markDeleted } from '../../app/utils/video-upload/holds'
import type { VideoStorage } from './video-storage'
import type { VideoServerConfig } from './video-config'
import { apiError } from './video-errors'

type ServiceClient = SupabaseClient<Database>

type Row = Database['public']['Tables']['match_videos']['Row']

export interface UploadDeps {
  service: ServiceClient
  storage: VideoStorage
  cfg: Pick<VideoServerConfig, 'maxBytes' | 'maxDurationMs' | 'partSizeBytes' | 'uploadTtlHours' | 'partUrlTtlSec'>
  /** 操作元 'user:<uid>' */
  actor: string
}

/** DB の行 → 画面向け (メタデータをまとめる) */
export function toMatchVideo(r: Row): MatchVideo {
  return {
    id: r.id,
    match_id: r.match_id,
    storage_key: r.storage_key,
    content_md5: r.content_md5,
    size_bytes: Number(r.size_bytes),
    file_name: r.file_name,
    meta: { duration_ms: r.duration_ms, fps: r.fps, width: r.width, height: r.height, rotation: r.rotation as VideoMeta['rotation'], format: r.format as VideoMeta['format'], codec: r.codec },
    first_serve_ms: r.first_serve_ms,
    match_end_ms: r.match_end_ms,
    court_corners: r.court_corners as MatchVideo['court_corners'],
    consent_at: r.consent_at,
    consent_terms: r.consent_terms as unknown as ConsentTerms,
    learning_consent_at: r.learning_consent_at,
    learning_consent_revoked_at: r.learning_consent_revoked_at,
    dvc_registered_at: r.dvc_registered_at,
    dvc_version: r.dvc_version,
    status: r.status as MatchVideo['status'],
    upload_part_size: r.upload_part_size,
    upload_expires_at: r.upload_expires_at,
    delete_scheduled_at: r.delete_scheduled_at,
    deleted_at: r.deleted_at,
    delete_reason: r.delete_reason as MatchVideo['delete_reason'],
    created_at: r.created_at,
    updated_at: r.updated_at
  }
}

async function liveRow(service: ServiceClient, matchId: string): Promise<Row | null> {
  const r = await service.from('match_videos').select('*').eq('match_id', matchId).is('deleted_at', null).maybeSingle()
  if (r.error) apiError(500, 'db_error', r.error.message)
  return r.data
}

async function addEvent(service: ServiceClient, matchVideoId: string, kind: Database['public']['Tables']['match_video_events']['Insert']['kind'], actor: string, payload: Record<string, unknown> | null = null) {
  const r = await service.from('match_video_events').insert({ match_video_id: matchVideoId, kind, actor, payload: payload as never })
  if (r.error) apiError(500, 'db_error', r.error.message)
}

/** 同じキーを参照する未削除の行が他にあるか (物理削除の条件、設計 §オブジェクトのキー) */
/** 同じ storage_key を参照する未削除の行が他にあるか (消してよいかの判定。設計 §保持の理由と削除) */
export async function keyShared(service: ServiceClient, key: string, exceptId: string): Promise<boolean> {
  const r = await service.from('match_videos').select('id', { count: 'exact', head: true }).eq('storage_key', key).is('deleted_at', null).neq('id', exceptId)
  if (r.error) apiError(500, 'db_error', r.error.message)
  return (r.count ?? 0) > 0
}

/**
 * 前の原本を置き換える (REQ-107): アップロード中なら中止、保管中で DVC 未登録かつ他に参照が無ければオブジェクトを消す。
 * 台帳は replaced で閉じる (video_mark_deleted が deleted のイベントを書く)。DVC 登録済みは残す
 */
async function replacePrevious(deps: UploadDeps, prev: Row): Promise<void> {
  if (prev.status === 'uploading') {
    if (prev.upload_id) await deps.storage.abortMultipart(prev.storage_key, prev.upload_id).catch(() => undefined)
  } else if (!prev.dvc_registered_at && !(await keyShared(deps.service, prev.storage_key, prev.id))) {
    await deps.storage.deleteObject(prev.storage_key)
  }
  const r = await markDeleted(deps.service, prev.id, 'replaced', deps.actor)
  if (!r.ok) apiError(500, 'db_error', String((r.error as { message?: string })?.message ?? r.error))
}

/** POST /api/videos/uploads — 開始・再開・重複の検出・置き換え */
export async function initUpload(deps: UploadDeps, input: UploadInitRequest): Promise<UploadInitResponse> {
  const check = checkFile({ sizeBytes: input.size_bytes, format: input.meta.format, meta: input.meta }, deps.cfg)
  if (!check.ok) apiError(400, `video.${check.code}`)
  if (!consentComplete(input.consent)) apiError(400, 'video.consent_required')

  const key = storageKeyFor(input.content_md5)
  const prev = await liveRow(deps.service, input.match_id)
  let replaced = false
  if (prev) {
    if (prev.content_md5 === input.content_md5) {
      if (prev.status === 'uploading' && prev.upload_id) {
        // 再開 (REQ-101): 同じファイルを選び直した
        const uploaded = await deps.storage.listParts(key, prev.upload_id)
        return { match_video_id: prev.id, status: 'uploading', upload_id: prev.upload_id, part_size: prev.upload_part_size ?? deps.cfg.partSizeBytes, uploaded_parts: uploaded.map(p => p.part_number) }
      }
      // 同じ中身が既に上がっている。何もしない
      return { match_video_id: prev.id, status: 'uploaded' }
    }
    await replacePrevious(deps, prev)
    replaced = true
  }

  const now = new Date()
  const base: Database['public']['Tables']['match_videos']['Insert'] = {
    match_id: input.match_id,
    storage_key: key,
    content_md5: input.content_md5,
    size_bytes: input.size_bytes,
    file_name: input.file_name,
    duration_ms: input.meta.duration_ms,
    fps: input.meta.fps,
    width: input.meta.width,
    height: input.meta.height,
    rotation: input.meta.rotation,
    format: input.meta.format,
    codec: input.meta.codec,
    consent_at: now.toISOString(),
    consent_terms: input.consent as unknown as Database['public']['Tables']['match_videos']['Insert']['consent_terms'],
    learning_consent_at: input.consent.learning_opt_in ? now.toISOString() : null
  }

  // 同じ md5 のオブジェクトが既にある (別の試合が同じファイルを上げた) → アップロード不要 (設計 §オブジェクトのキー)
  const existing = await deps.storage.headObject(key)
  if (existing && existing.size === input.size_bytes) {
    const ins = await deps.service.from('match_videos').insert({ ...base, status: 'uploaded' }).select('id').single()
    if (ins.error || !ins.data) apiError(500, 'db_error', ins.error?.message)
    await addEvent(deps.service, ins.data.id, 'consent', deps.actor, input.consent as unknown as Record<string, unknown>)
    await addEvent(deps.service, ins.data.id, 'uploaded', deps.actor, { size_bytes: input.size_bytes, deduplicated: true })
    if (replaced) await addEvent(deps.service, ins.data.id, 'replaced', deps.actor, { previous: prev!.id })
    return { match_video_id: ins.data.id, status: 'uploaded', replaced }
  }

  const uploadId = await deps.storage.createMultipart(key)
  const expires = new Date(now.getTime() + deps.cfg.uploadTtlHours * 3600_000)
  const ins = await deps.service.from('match_videos').insert({
    ...base, status: 'uploading', upload_id: uploadId, upload_part_size: deps.cfg.partSizeBytes, upload_expires_at: expires.toISOString()
  }).select('id').single()
  if (ins.error || !ins.data) {
    await deps.storage.abortMultipart(key, uploadId).catch(() => undefined)
    apiError(500, 'db_error', ins.error?.message)
  }
  await addEvent(deps.service, ins.data.id, 'consent', deps.actor, input.consent as unknown as Record<string, unknown>)
  if (replaced) await addEvent(deps.service, ins.data.id, 'replaced', deps.actor, { previous: prev!.id })
  return { match_video_id: ins.data.id, status: 'uploading', upload_id: uploadId, part_size: deps.cfg.partSizeBytes, uploaded_parts: [], replaced }
}

/** GET /api/videos/uploads/:id/parts?from&to — パートの署名つき PUT URL (1 時間) */
export async function partUrls(deps: UploadDeps, row: Row, from: number, to: number): Promise<UploadPartUrl[]> {
  if (row.status !== 'uploading' || !row.upload_id) apiError(409, 'video.not_uploading')
  const n = partCount(Number(row.size_bytes), row.upload_part_size ?? deps.cfg.partSizeBytes)
  if (!(from >= 1 && to >= from && to <= n && to - from < 100)) apiError(400, 'video.bad_part_range')
  const expiresAt = new Date(Date.now() + deps.cfg.partUrlTtlSec * 1000).toISOString()
  const out: UploadPartUrl[] = []
  for (let p = from; p <= to; p++) {
    out.push({ part_number: p, url: await deps.storage.presignPartUrl(row.storage_key, row.upload_id, p, deps.cfg.partUrlTtlSec), expires_at: expiresAt })
  }
  return out
}

/**
 * POST /api/videos/uploads/:id/complete — 完了。パートの一覧 (ETag) はバケットから取る (ブラウザの申告は使わない。
 * 再開したときに前の回の ETag を持っていないため)。大きさが合わなければオブジェクトを消して行も消す (やり直し)
 */
export async function completeUpload(deps: UploadDeps, row: Row): Promise<MatchVideo> {
  if (row.status !== 'uploading' || !row.upload_id) apiError(409, 'video.not_uploading')
  const n = partCount(Number(row.size_bytes), row.upload_part_size ?? deps.cfg.partSizeBytes)
  const parts = await deps.storage.listParts(row.storage_key, row.upload_id)
  if (parts.length !== n) apiError(400, 'video.parts_incomplete', `${parts.length}/${n}`)
  await deps.storage.completeMultipart(row.storage_key, row.upload_id, parts)
  const head = await deps.storage.headObject(row.storage_key)
  if (!head || head.size !== Number(row.size_bytes)) {
    if (!(await keyShared(deps.service, row.storage_key, row.id))) await deps.storage.deleteObject(row.storage_key).catch(() => undefined)
    await deps.service.from('match_videos').delete().eq('id', row.id)
    apiError(400, 'video.size_mismatch')
  }
  const upd = await deps.service.from('match_videos').update({ status: 'uploaded', upload_id: null, upload_expires_at: null }).eq('id', row.id).select('*').single()
  if (upd.error || !upd.data) apiError(500, 'db_error', upd.error?.message)
  await addEvent(deps.service, row.id, 'uploaded', deps.actor, { size_bytes: head.size, parts: n })
  return toMatchVideo(upd.data)
}

/** DELETE /api/videos/uploads/:id — 利用者が取りやめた。uploading だけ */
export async function abortUpload(deps: UploadDeps, row: Row): Promise<void> {
  if (row.status !== 'uploading') apiError(409, 'video.not_uploading')
  if (row.upload_id) await deps.storage.abortMultipart(row.storage_key, row.upload_id).catch(() => undefined)
  const del = await deps.service.from('match_videos').delete().eq('id', row.id)
  if (del.error) apiError(500, 'db_error', del.error.message)
}

/**
 * PATCH /api/videos/:id — 試合区間 (REQ-006) と校正 (REQ-005)。保存後に ready を判定する (REQ-007、VU-4)。
 * evaluateReady は循環 import を避けるため引数で受ける (server/utils/video-ready.ts)
 */
export async function patchVideo(
  service: ServiceClient, row: Row, patch: MatchVideoPatch,
  evaluate: (service: ServiceClient, row: Row) => Promise<{ row: Row, became_ready: boolean, job_id: string | null }>
): Promise<MatchVideoPatchResponse> {
  if (row.status === 'uploading' || row.status === 'deleted') apiError(409, 'video.not_uploaded')
  const firstServe = patch.first_serve_ms ?? row.first_serve_ms
  const matchEnd = patch.match_end_ms === undefined ? row.match_end_ms : patch.match_end_ms
  const err = validateSegment(firstServe, matchEnd, row.duration_ms)
  if (err) apiError(400, `video.${err}`)
  const update: Database['public']['Tables']['match_videos']['Update'] = { first_serve_ms: firstServe, match_end_ms: matchEnd }
  if (patch.court_corners !== undefined) {
    if (!isValidCorners(patch.court_corners, row.width, row.height) || patch.court_corners.frame_ms > row.duration_ms) apiError(400, 'video.bad_corners')
    update.court_corners = patch.court_corners as unknown as Database['public']['Tables']['match_videos']['Update']['court_corners']
  }
  const upd = await service.from('match_videos').update(update).eq('id', row.id).select('*').single()
  if (upd.error || !upd.data) apiError(500, 'db_error', upd.error?.message)
  const outcome = await evaluate(service, upd.data)
  return { video: toMatchVideo(outcome.row), became_ready: outcome.became_ready, job_id: outcome.job_id }
}

/** 校正の再利用の候補 (REQ-005): 同じ試合の前の原本 (削除済みを含む) と、同じグループの直近の原本 */
async function reusableCorners(service: ServiceClient, live: Row): Promise<MatchVideoView['reusable_corners']> {
  if (live.court_corners) return null
  const m = await service.from('matches').select('group_id').eq('id', live.match_id).maybeSingle()
  if (m.error || !m.data) return null
  const [prev, group] = await Promise.all([
    service.from('match_videos').select('court_corners, width, height, rotation, created_at').eq('match_id', live.match_id).neq('id', live.id).not('court_corners', 'is', null).order('created_at', { ascending: false }).limit(3),
    service.from('match_videos').select('court_corners, width, height, rotation, created_at, matches!inner(group_id)').eq('matches.group_id', m.data.group_id).neq('id', live.id).not('court_corners', 'is', null).order('created_at', { ascending: false }).limit(10)
  ])
  const cands: ReusableSource[] = []
  for (const r of prev.data ?? []) cands.push({ corners: r.court_corners as unknown as CourtCorners, width: r.width, height: r.height, rotation: r.rotation, created_at: r.created_at, source: 'previous_video' })
  for (const r of group.data ?? []) cands.push({ corners: r.court_corners as unknown as CourtCorners, width: r.width, height: r.height, rotation: r.rotation, created_at: r.created_at, source: 'group_recent' })
  const pick = pickReusableCorners(cands, { width: live.width, height: live.height, rotation: live.rotation as VideoMeta['rotation'] })
  return pick ? { source: pick.source, corners: pick.corners } : null
}

/** GET /api/videos/by-match/:matchId — 画面向けのまとめ */
export async function viewByMatch(service: ServiceClient, matchId: string): Promise<MatchVideoView> {
  const live = await liveRow(service, matchId)
  if (!live) {
    const last = await service.from('match_videos').select('deleted_at, delete_reason').eq('match_id', matchId).not('deleted_at', 'is', null).order('deleted_at', { ascending: false }).limit(1).maybeSingle()
    return { video: null, active_holds: [], recent_events: [], last_deleted: last.data ? { deleted_at: last.data.deleted_at, delete_reason: last.data.delete_reason as MatchVideo['delete_reason'] } : null, reusable_corners: null, latest_job: null }
  }
  const [holds, events, reusable, job] = await Promise.all([
    service.from('match_video_holds').select('kind').eq('match_video_id', live.id).is('cleared_at', null),
    service.from('match_video_events').select('id, kind, actor, payload, created_at').eq('match_video_id', live.id).order('seq', { ascending: false }).limit(10),
    reusableCorners(service, live),
    service.from('analysis_jobs').select('id, stage, status, progress_ms, total_ms, error_kind, created_at, phase').eq('match_video_id', live.id).order('created_at', { ascending: false }).limit(1).maybeSingle()
  ])
  if (holds.error) apiError(500, 'db_error', holds.error.message)
  if (events.error) apiError(500, 'db_error', events.error.message)
  if (job.error) apiError(500, 'db_error', job.error.message)
  return {
    video: toMatchVideo(live),
    active_holds: (holds.data ?? []).map(h => h.kind as MatchVideoView['active_holds'][number]),
    recent_events: (events.data ?? []).map(e => ({ id: e.id, kind: e.kind as MatchVideoView['recent_events'][number]['kind'], actor: e.actor, payload: e.payload as Record<string, unknown> | null, created_at: e.created_at })),
    last_deleted: null,
    reusable_corners: reusable,
    latest_job: job.data ? { id: job.data.id, stage: job.data.stage as 'serve' | 'shots', status: job.data.status as 'queued' | 'running' | 'done' | 'failed', progress_ms: job.data.progress_ms, total_ms: job.data.total_ms, error_kind: job.data.error_kind, created_at: job.data.created_at, phase: (job.data.phase ?? null) as 'download' | 'prepare' | 'analyze' | null } : null
  }
}
