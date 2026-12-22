/**
 * ワーカー契約 v1 の純関数 (VAJ-3 #138): ジョブトークン、マニフェストの検査、上限、基盤の設定の判定。NFR-102 / NFR-301 / EDGE-204 / REQ-106。
 */
import { describe, expect, it } from 'vitest'
import { bearerOf, jobToken, verifyJobToken } from '../../../../server/utils/analysis/token'
import { checkManifest, sha256Hex } from '../../../../server/utils/analysis/complete'
import { deadlineFor, outputPrefix } from '../../../../server/utils/analysis/start'
import { providerConfigured } from '../../../../server/utils/analysis/config'
import { progressSchema } from '../../../../server/utils/analysis/schemas'
import { fakeProvider, modalProvider } from '../../../../server/utils/analysis/provider'
import type { AnalysisOutputManifest } from '~/types/video-analysis-job'

const JOB = '11111111-1111-4111-8111-111111111111'

describe('jobToken (契約 §4 / NFR-102)', () => {
  it('同じ secret と job_id で決定的、別の job_id や secret では通らない。Bearer の取り出し', () => {
    const t = jobToken('s3cret', JOB)
    expect(t).toBe(jobToken('s3cret', JOB))
    expect(verifyJobToken('s3cret', JOB, t)).toBe(true)
    expect(verifyJobToken('s3cret', JOB.replace('1', '2'), t)).toBe(false)
    expect(verifyJobToken('other', JOB, t)).toBe(false)
    expect(verifyJobToken('s3cret', JOB, null)).toBe(false)
    expect(verifyJobToken('', JOB, t)).toBe(false)
    expect(bearerOf(`Bearer ${t}`)).toBe(t)
    expect(bearerOf('Basic abc')).toBeNull()
  })
})

describe('checkManifest (契約 §2 / §5、EDGE-204)', () => {
  const log = { key: `analysis/${JOB}/log.txt`, sha256: 'a'.repeat(64), bytes: 1 }
  const cands = { key: `analysis/${JOB}/candidates.json`, sha256: 'b'.repeat(64), bytes: 10, version: 1, counts: { normal: 3, low: 1 } }
  const base: AnalysisOutputManifest = { contract_version: 1, job_id: JOB, worker_version: 'w@1', duration_sec: 10, gpu_sec: 5, files: { candidates: cands, draft: null, features: null, log }, normalized: { width: 1280, height: 720, fps: 30 }, warnings: [] }
  const job = { id: JOB, requested_outputs: ['candidates' as const] }
  it('揃っていれば null。版違いは contract_mismatch、要求した成果物が無い・キーが別のジョブなら internal', () => {
    expect(checkManifest(job, base)).toBeNull()
    expect(checkManifest(job, { ...base, contract_version: 2 as unknown as 1 })).toEqual({ kind: 'contract_mismatch', detail: 'contract_version 2' })
    expect(checkManifest(job, { ...base, files: { ...base.files, candidates: { ...cands, version: 9 } } })?.kind).toBe('contract_mismatch')
    expect(checkManifest({ ...job, requested_outputs: ['candidates', 'features'] }, base)).toEqual({ kind: 'internal', detail: 'missing output: features' })
    expect(checkManifest(job, { ...base, files: { ...base.files, log: { ...log, key: 'analysis/other/log.txt' } } })?.detail).toMatch(/outside job prefix/)
    expect(checkManifest(job, { ...base, job_id: JOB.replace('1', '2') })?.detail).toBe('job_id mismatch')
  })
  it('sha256 は hex、prefix は analysis/<job_id>/', () => {
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
    expect(outputPrefix(JOB)).toBe(`analysis/${JOB}/`)
  })
})

describe('deadlineFor (REQ-106) / providerConfigured / provider', () => {
  it('上限は max(10 分, min(5 × 区間, 24 h)) (下限は VAJ-3e #234)', () => {
    const now = 1_000_000
    expect(deadlineFor(10_000, now).getTime() - now).toBe(10 * 60_000) // 区間 10 秒 → 下限 10 分
    expect(deadlineFor(120_000, now).getTime() - now).toBe(10 * 60_000) // 区間 2 分 → 5 倍 = 10 分 (境界)
    expect(deadlineFor(3600_000, now).getTime() - now).toBe(5 * 3600_000) // 区間 1 時間 → 5 時間
    expect(deadlineFor(6 * 3600_000, now).getTime() - now).toBe(24 * 3600_000) // 区間 6 時間 → 24 時間
  })
  it('設定の判定: fake は secret と base_url だけ、modal は endpoint と鍵も要る', () => {
    const base = { callbackSecret: 's', callbackBaseUrl: 'https://x', providerEndpoint: '', providerApiKey: '' }
    expect(providerConfigured({ ...base, provider: 'fake' })).toBe(true)
    expect(providerConfigured({ ...base, provider: 'modal' })).toBe(false)
    expect(providerConfigured({ ...base, provider: 'modal', providerEndpoint: 'https://m', providerApiKey: 'id:secret' })).toBe(true)
    expect(providerConfigured({ ...base, provider: 'fake', callbackSecret: '' })).toBe(false)
  })
  it('fake は call_id を返すだけ。modal は endpoint/jobs に POST し call_id を受ける (鍵はヘッダ、本文に入れない)', async () => {
    expect(await fakeProvider().startJob({ job_id: JOB } as never, { timeoutSec: 60 })).toEqual({ call_id: `fake:${JOB}` })
    const calls: Array<{ url: string, init: RequestInit }> = []
    const fetchFn = (async (url: string, init: RequestInit) => {
      calls.push({ url, init })
      return new Response(JSON.stringify({ call_id: 'fc-1' }), { status: 200 })
    }) as unknown as typeof fetch
    const p = modalProvider({ endpoint: 'https://m.example/', apiKey: 'id:sec' }, fetchFn)
    expect(await p.startJob({ job_id: JOB } as never, { timeoutSec: 90 })).toEqual({ call_id: 'fc-1' })
    expect(calls[0]!.url).toBe('https://m.example/jobs')
    const h = calls[0]!.init.headers as Record<string, string>
    expect(h['Modal-Key']).toBe('id')
    expect(h['Modal-Secret']).toBe('sec')
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({ input: { job_id: JOB }, timeout_sec: 90 })
    expect(calls[0]!.init.body as string).not.toContain('id:sec')
  })
})

describe('progressSchema (契約 v1 §4、phase は任意: VAJ-5b #235)', () => {
  it('phase 無しと既知の phase を受け、未知の phase は拒む', () => {
    expect(progressSchema.safeParse({ processed_ms: 1000 }).success).toBe(true)
    expect(progressSchema.safeParse({ processed_ms: 1000, phase: 'download' }).success).toBe(true)
    expect(progressSchema.safeParse({ processed_ms: 1000, phase: 'upload' }).success).toBe(false)
    expect(progressSchema.safeParse({ processed_ms: -1 }).success).toBe(false)
  })
})
