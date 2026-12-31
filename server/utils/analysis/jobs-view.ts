/**
 * 利用者向けの一覧と運営者の操作 (VAJ-5 #140、api-endpoints.md §利用者が呼ぶ / §運営者)
 * - jobsByMatch: 試合のジョブ一覧 + 直近の 1 段目 / 2 段目 + 推定時間。読み出し時に時間切れ (deadline 超過の running) を failed(timeout) に落とす (REQ-106 の引き)
 * - operator: runtimeConfig.analysis.operatorUserIds (NFR-302)
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database } from '../../../app/types/supabase'
import type { AnalysisJob } from '../../../app/types/video-analysis-job'
import { transitionJob } from '../../../app/utils/video-analysis-job/jobs'
import { etaSec, stripOperatorFields, type PublicOutputs } from '../../../app/utils/video-analysis-job/status'
import type { AnalysisProviderClient } from './provider'

type ServiceClient = SupabaseClient<Database>

export type PublicJob = Omit<AnalysisJob, 'error_detail' | 'cost_estimate' | 'gpu_sec' | 'outputs'> & { outputs: PublicOutputs }
export interface JobsByMatchResponse {
  jobs: PublicJob[]
  latest: { serve: JobsByMatchResponse['jobs'][number] | null, shots: JobsByMatchResponse['jobs'][number] | null, shots_refine: JobsByMatchResponse['jobs'][number] | null }
  eta_sec: number | null
}

/** deadline を過ぎた running を failed(timeout) にする (読み出し時の引き。基盤の停止は best effort) */
export async function failTimedOut(service: ServiceClient, jobs: AnalysisJob[], provider: AnalysisProviderClient | null, now = Date.now()): Promise<AnalysisJob[]> {
  const out: AnalysisJob[] = []
  for (const j of jobs) {
    if (j.status === 'running' && j.deadline_at && new Date(j.deadline_at).getTime() < now) {
      const t = await transitionJob(service, j.id, 'failed', 'system', { error_kind: 'timeout', error_detail: 'deadline passed (read-time check)' })
      if (t.ok) {
        if (provider && j.provider_call_id) await provider.cancelJob(j.provider_call_id)
        out.push(t.data)
        continue
      }
    }
    out.push(j)
  }
  return out
}

export async function jobsByMatch(service: ServiceClient, matchId: string, opts: { etaFactor: number, provider: AnalysisProviderClient | null }): Promise<JobsByMatchResponse> {
  const r = await service.from('analysis_jobs').select('*').eq('match_id', matchId).order('created_at', { ascending: false }).limit(50)
  if (r.error) throw r.error
  const jobs = await failTimedOut(service, (r.data ?? []) as unknown as AnalysisJob[], opts.provider)
  const latestOf = (stage: 'serve' | 'shots' | 'shots_refine') => jobs.find(j => j.stage === stage) ?? null
  const active = jobs.find(j => j.status === 'queued' || j.status === 'running') ?? null
  return {
    jobs: jobs.map(stripOperatorFields),
    latest: {
      serve: latestOf('serve') ? stripOperatorFields(latestOf('serve')!) : null,
      shots: latestOf('shots') ? stripOperatorFields(latestOf('shots')!) : null,
      shots_refine: latestOf('shots_refine') ? stripOperatorFields(latestOf('shots_refine')!) : null
    },
    eta_sec: active ? etaSec(active, opts.etaFactor) : null
  }
}

export function isOperator(uid: string, operatorUserIds: string[]): boolean {
  return operatorUserIds.includes(uid)
}

/** 運営者の一覧 (全 Group、error_detail と費用を含む)。NFR-302 / REQ-303 */
export async function adminJobs(service: ServiceClient, q: { status?: string, from?: string, to?: string, limit?: number }): Promise<Array<AnalysisJob & { group_id: string | null, match_name: string | null }>> {
  let query = service.from('analysis_jobs').select('*, matches!inner(group_id, name)').order('created_at', { ascending: false }).limit(Math.min(q.limit ?? 200, 500))
  if (q.status) query = query.eq('status', q.status)
  if (q.from) query = query.gte('created_at', q.from)
  if (q.to) query = query.lte('created_at', q.to)
  const r = await query
  if (r.error) throw r.error
  return (r.data ?? []).map((row) => {
    const { matches, ...job } = row as unknown as AnalysisJob & { matches: { group_id: string, name: string | null } | null }
    return { ...job, group_id: matches?.group_id ?? null, match_name: matches?.name ?? null }
  })
}
