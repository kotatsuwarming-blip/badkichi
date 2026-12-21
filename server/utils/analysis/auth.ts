/**
 * 内部ルートの認可 (設計 §保護、ADR-010 追補の条件 2): ワーカーはジョブトークン、Cron は合言葉。利用者のセッションは使わない。
 */
import type { H3Event } from 'h3'
import type { SupabaseClient } from '@supabase/supabase-js'
import { serverSupabaseServiceRole } from '#supabase/server'
import type { Database } from '../../../app/types/supabase'
import type { AnalysisJob } from '../../../app/types/video-analysis-job'
import { apiError } from '../video-errors'
import { analysisConfig } from './config'
import { bearerOf, verifyJobToken } from './token'

type ServiceClient = SupabaseClient<Database>

function serviceClient(event: H3Event): ServiceClient {
  try {
    return serverSupabaseServiceRole<Database>(event)
  } catch {
    return apiError(503, 'server_not_configured')
  }
}

/** ワーカーのコールバック: Bearer のジョブトークンを job_id から再計算して照合。running でなければ 409 (冪等) */
export async function requireRunningJob(event: H3Event): Promise<{ service: ServiceClient, job: AnalysisJob }> {
  const id = getRouterParam(event, 'id') ?? ''
  const cfg = analysisConfig()
  if (!/^[0-9a-f-]{36}$/i.test(id)) apiError(404, 'not_found')
  if (!verifyJobToken(cfg.callbackSecret, id, bearerOf(getHeader(event, 'authorization')))) apiError(401, 'unauthorized')
  const service = serviceClient(event)
  const r = await service.from('analysis_jobs').select('*').eq('id', id).maybeSingle()
  if (r.error) apiError(500, 'db_error', r.error.message)
  if (!r.data) apiError(404, 'not_found')
  if (r.data.status !== 'running') apiError(409, 'analysis.not_running')
  return { service, job: r.data as unknown as AnalysisJob }
}

/** Cron / 内部: `x-cron-secret` か `Authorization: Bearer <secret>` (Vercel Cron は CRON_SECRET を Bearer で送る) */
export function requireCronSecret(event: H3Event): ServiceClient {
  const cfg = analysisConfig()
  const got = getHeader(event, 'x-cron-secret') ?? bearerOf(getHeader(event, 'authorization'))
  if (!cfg.cronSecret || !got || got !== cfg.cronSecret) apiError(401, 'unauthorized')
  return serviceClient(event)
}
