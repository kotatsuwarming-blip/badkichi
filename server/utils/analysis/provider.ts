/**
 * 解析ワーカーの基盤 (設計 §実行基盤の候補、VAJ-3)。切り替えはこのファイルに閉じる。
 * - modal: badkichi-ai がデプロイする Modal の web endpoint を HTTPS で叩く (POST <endpoint>/jobs → { call_id }、POST <endpoint>/jobs/<call_id>/cancel)。
 *   認証は Modal の proxy auth (Modal-Key / Modal-Secret)。鍵は `<token id>:<token secret>` (#202)。ワーカーの中身 (Python) は別リポジトリ。
 * - fake: 何も呼ばない。CI の統合テストはフェイクのワーカー (テスト自身) が成果物を PUT してコールバックを叩く (ADR-010 追補の条件 5)
 */
import type { AnalysisProvider, WorkerJobInput } from '../../../app/types/video-analysis-job'

export interface AnalysisProviderClient {
  name: AnalysisProvider
  /** ジョブを起動して基盤側の呼び出し id を返す。失敗は例外 (呼ぶ側が failed (provider) にする) */
  startJob(input: WorkerJobInput, opts: { timeoutSec: number }): Promise<{ call_id: string }>
  /** 時間切れ・運営者の停止。失敗しても例外にしない (best effort) */
  cancelJob(callId: string): Promise<void>
}

export function fakeProvider(): AnalysisProviderClient {
  return {
    name: 'fake',
    async startJob(input) {
      return { call_id: `fake:${input.job_id}` }
    },
    async cancelJob() {}
  }
}

export function modalProvider(cfg: { endpoint: string, apiKey: string }, fetchFn: typeof fetch = fetch): AnalysisProviderClient {
  const [keyId, keySecret] = cfg.apiKey.split(':', 2)
  const base = cfg.endpoint.replace(/\/+$/, '')
  const headers = { 'content-type': 'application/json', 'Modal-Key': keyId ?? '', 'Modal-Secret': keySecret ?? '' }
  return {
    name: 'modal',
    async startJob(input, opts) {
      const res = await fetchFn(`${base}/jobs`, { method: 'POST', headers, body: JSON.stringify({ input, timeout_sec: opts.timeoutSec }) })
      if (!res.ok) throw new Error(`modal startJob: HTTP ${res.status}`)
      const body = await res.json() as { call_id?: string }
      if (!body.call_id) throw new Error('modal startJob: no call_id')
      return { call_id: body.call_id }
    },
    async cancelJob(callId) {
      try {
        await fetchFn(`${base}/jobs/${encodeURIComponent(callId)}/cancel`, { method: 'POST', headers })
      } catch {
        // best effort
      }
    }
  }
}

export function providerFor(cfg: { provider: AnalysisProvider, providerEndpoint: string, providerApiKey: string }): AnalysisProviderClient {
  if (cfg.provider === 'fake') return fakeProvider()
  if (cfg.provider === 'modal') return modalProvider({ endpoint: cfg.providerEndpoint, apiKey: cfg.providerApiKey })
  throw new Error(`analysis provider not supported: ${cfg.provider}`)
}
