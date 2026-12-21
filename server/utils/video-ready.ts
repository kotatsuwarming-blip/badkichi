/**
 * 「解析に使える状態 (ready)」の判定と、その後の処理 (video-upload REQ-007 / 201 / 202、NFR-102、設計 §ready / §署名 URL、VU-4 #135)。
 * - evaluateReady: uploaded ∧ 同意 ∧ メタデータ ∧ 校正 ∧ 最初のサーブ が揃った瞬間に 1 か所で ready にし、
 *   hold (correction、学習同意があれば learning) を付け、onVideoReady で 1 段目の解析ジョブ (VAJ-2) を作る
 * - issueVideoReadUrl: ready かつ未削除のときだけ GetObject の署名 URL (既定 12 時間)。クライアント向けのルートは無い。URL はログに出さない
 * - YouTube からは取得しない (REQ-403): ここが原本の唯一の取得口で、入力は match_videos.storage_key だけ
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database } from '../../app/types/supabase'
import { readyMissing } from '../../app/utils/video-upload/corners'
import { addHold } from '../../app/utils/video-upload/holds'
import { createServeJob } from '../../app/utils/video-analysis-job/jobs'
import { apiError } from './video-errors'
import type { VideoStorage } from './video-storage'
import { toMatchVideo } from './video-upload'

type ServiceClient = SupabaseClient<Database>
type Row = Database['public']['Tables']['match_videos']['Row']

export const VIDEO_UPLOAD_ACTOR = 'video-upload'

export interface ReadyOutcome {
  row: Row
  became_ready: boolean
  /** 1 段目のジョブ id。作れなかった (既に動いている、など) ときは null */
  job_id: string | null
}

/**
 * ready のフック: video-analysis-job (VAJ-2) の 1 段目のジョブを作る。基盤の起動 (Modal) は VAJ-3 がジョブを拾って行う。
 * 既に動いているジョブがあれば何もしない (二重実行の防止は analysis_job_create 側)
 */
export type ReadyStarter = (service: ServiceClient, matchVideoId: string) => Promise<{ ok: true, jobId: string } | { ok: false, error: string }>

/** 既定の起動: 台帳に queued を作るだけ (VAJ-2)。Nitro のルートは VAJ-3 の startServeStage を渡す (基盤の起動まで) */
export const queueOnlyStarter: ReadyStarter = async (service, matchVideoId) => {
  const r = await createServeJob(service, { matchVideoId, by: VIDEO_UPLOAD_ACTOR })
  return r.ok ? { ok: true, jobId: r.data.id } : { ok: false, error: r.error }
}

export async function onVideoReady(service: ServiceClient, matchVideoId: string, start: ReadyStarter = queueOnlyStarter): Promise<string | null> {
  const r = await start(service, matchVideoId)
  if (r.ok) return r.jobId
  if (r.error === 'active_job_exists') return null
  // ジョブが作れなくても ready 自体は成立させる (再実行は VAJ-5 の利用者操作で)。原因はイベントに残す
  await service.from('match_video_events').insert({ match_video_id: matchVideoId, kind: 'ready', actor: VIDEO_UPLOAD_ACTOR, payload: { job_error: r.error } as never })
  return null
}

/** 条件が揃っていれば ready にする。揃っていなければ何もしない (行をそのまま返す) */
export async function evaluateReady(service: ServiceClient, row: Row, actor = VIDEO_UPLOAD_ACTOR, start: ReadyStarter = queueOnlyStarter): Promise<ReadyOutcome> {
  const missing = readyMissing(toMatchVideo(row))
  if (missing.length > 0) return { row, became_ready: false, job_id: null }

  const upd = await service.from('match_videos').update({ status: 'ready' }).eq('id', row.id).eq('status', 'uploaded').select('*').maybeSingle()
  if (upd.error) apiError(500, 'db_error', upd.error.message)
  if (!upd.data) return { row, became_ready: false, job_id: null } // 競合で別の要求が先に ready にした

  const ev = await service.from('match_video_events').insert({ match_video_id: row.id, kind: 'ready', actor, payload: { first_serve_ms: row.first_serve_ms, match_end_ms: row.match_end_ms } as never })
  if (ev.error) apiError(500, 'db_error', ev.error.message)

  // hold: ready の時点で correction (入力が終わるまで消さない)。学習同意があれば learning も (設計 §ready)
  const h1 = await addHold(service, row.id, 'correction', VIDEO_UPLOAD_ACTOR)
  if (!h1.ok) apiError(500, 'db_error', String((h1.error as { message?: string })?.message ?? h1.error))
  if (row.learning_consent_at && !row.learning_consent_revoked_at) {
    const h2 = await addHold(service, row.id, 'learning', VIDEO_UPLOAD_ACTOR)
    if (!h2.ok) apiError(500, 'db_error', String((h2.error as { message?: string })?.message ?? h2.error))
  }

  const jobId = await onVideoReady(service, row.id, start)
  return { row: upd.data, became_ready: true, job_id: jobId }
}

/** 契約 1: ready のときだけ読み取りの署名 URL (REQ-007 / 202 / NFR-102)。呼ぶのはサーバー内 (解析ジョブの起動) だけ */
export async function issueVideoReadUrl(service: ServiceClient, storage: VideoStorage, matchVideoId: string, ttlSec = 43_200): Promise<{ url: string, expires_at: string }> {
  const r = await service.from('match_videos').select('status, deleted_at, storage_key').eq('id', matchVideoId).maybeSingle()
  if (r.error) apiError(500, 'db_error', r.error.message)
  if (!r.data || r.data.deleted_at) apiError(404, 'not_found')
  if (r.data.status !== 'ready') apiError(409, 'video.not_ready')
  const url = await storage.presignGetUrl(r.data.storage_key, ttlSec)
  return { url, expires_at: new Date(Date.now() + ttlSec * 1000).toISOString() }
}
