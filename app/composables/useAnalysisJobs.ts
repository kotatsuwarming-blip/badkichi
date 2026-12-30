/**
 * 試合の解析ジョブ (video-analysis-job REQ-002 / 202、NFR-002 / 202、VAJ-5 #140)。
 * サーバールート GET /api/analysis/by-match/:matchId を読み、queued / running の間は 30 秒ごとに再読み込み (Realtime は使わない)。
 * 再実行 (REQ-101) は POST /api/analysis/jobs。
 */
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import type { AnalysisJob } from '~/types/video-analysis-job'
import type { PublicOutputs } from '~/utils/video-analysis-job/status'

export type JobPublic = Omit<AnalysisJob, 'error_detail' | 'cost_estimate' | 'gpu_sec' | 'outputs'> & { outputs: PublicOutputs }
export interface JobsByMatch {
  jobs: JobPublic[]
  latest: { serve: JobPublic | null, shots: JobPublic | null, shots_refine: JobPublic | null }
  eta_sec: number | null
}

export function useAnalysisJobs(matchId: string, opts: { pollMs?: number } = {}) {
  const pollMs = opts.pollMs ?? 30_000
  const data = ref<JobsByMatch | null>(null)
  const error = ref<unknown>(null)
  const pending = ref(false)
  let timer: ReturnType<typeof setTimeout> | null = null

  async function refresh() {
    pending.value = true
    try {
      const r = await $fetch<{ data: JobsByMatch }>(`/api/analysis/by-match/${matchId}`)
      data.value = r.data
      error.value = null
    } catch (e) {
      error.value = e
    } finally {
      pending.value = false
    }
  }
  const active = computed(() => data.value?.jobs.find(j => j.status === 'queued' || j.status === 'running') ?? null)
  function schedule() {
    if (timer) clearTimeout(timer)
    timer = null
    if (active.value) {
      timer = setTimeout(async () => {
        await refresh()
        schedule()
      }, pollMs)
    }
  }
  watch(active, () => schedule())
  onBeforeUnmount(() => {
    if (timer) clearTimeout(timer)
  })

  /** 再実行 (REQ-101 / 103): 1 段目は原本から、2 段目はセット単位 */
  async function rerun(stage: 'serve' | 'shots' | 'shots_refine', setId?: string): Promise<{ job_id: string, started: boolean }> {
    const r = await $fetch<{ data: { job_id: string, started: boolean } }>('/api/analysis/jobs', { method: 'POST', body: { match_id: matchId, stage, set_id: setId } })
    await refresh()
    return r.data
  }

  return { data, error, pending, active, refresh, rerun }
}
