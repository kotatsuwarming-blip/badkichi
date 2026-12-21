/** 解析ジョブの状態の純関数 (VAJ-5 #140): 進捗、推定時間、失敗の案内、候補 0 件、未読の完了、運営者の列の除去 */
import { describe, expect, it } from 'vitest'
import { etaSec, failureAdvice, progressPercent, stripOperatorFields, unseenCompletion, zeroCandidates } from '~/utils/video-analysis-job/status'

describe('progressPercent / etaSec (REQ-002 / NFR-202)', () => {
  it('running は processed / total、done は 100、queued は 0。推定は残り × 係数、終わったら null', () => {
    expect(progressPercent({ status: 'running', progress_ms: 25_000, total_ms: 100_000 })).toBe(25)
    expect(progressPercent({ status: 'done', progress_ms: 0, total_ms: 100_000 })).toBe(100)
    expect(progressPercent({ status: 'queued', progress_ms: 0, total_ms: 0 })).toBe(0)
    expect(etaSec({ status: 'queued', progress_ms: 0, total_ms: 60_000 }, 1.5)).toBe(90)
    expect(etaSec({ status: 'running', progress_ms: 30_000, total_ms: 60_000 }, 1.5)).toBe(45)
    expect(etaSec({ status: 'done', progress_ms: 60_000, total_ms: 60_000 }, 1.5)).toBeNull()
  })
})

describe('failureAdvice (NFR-201) / zeroCandidates (REQ-105)', () => {
  it('種類ごとの案内。知らない種類は retry', () => {
    expect(failureAdvice('video_unreadable')).toBe('reupload')
    expect(failureAdvice('calibration_missing')).toBe('recalibrate')
    expect(failureAdvice('timeout')).toBe('retry')
    expect(failureAdvice('contract_mismatch')).toBe('contact')
    expect(failureAdvice(null)).toBe('retry')
    expect(failureAdvice('weird')).toBe('retry')
  })
  it('1 段目の done で normal が 0 のときだけ', () => {
    const outputs = (normal: number) => ({ files: { candidates: { counts: { normal, low: 3 } } } }) as never
    expect(zeroCandidates({ stage: 'serve', status: 'done', outputs: outputs(0) })).toBe(true)
    expect(zeroCandidates({ stage: 'serve', status: 'done', outputs: outputs(2) })).toBe(false)
    expect(zeroCandidates({ stage: 'shots', status: 'done', outputs: outputs(0) })).toBe(false)
    expect(zeroCandidates({ stage: 'serve', status: 'running', outputs: null })).toBe(false)
  })
})

describe('unseenCompletion (REQ-301) / stripOperatorFields (REQ-303)', () => {
  it('最新の done / failed が既読時刻より新しければ未読。無ければ null', () => {
    const ev = [{ kind: 'queued', created_at: '2026-12-21T01:00:00Z' }, { kind: 'done', created_at: '2026-12-21T02:00:00Z' }, { kind: 'failed', created_at: '2026-12-21T03:00:00Z' }]
    expect(unseenCompletion(ev, null)).toEqual({ kind: 'failed', at: '2026-12-21T03:00:00Z' })
    expect(unseenCompletion(ev, '2026-12-21T02:30:00Z')).toEqual({ kind: 'failed', at: '2026-12-21T03:00:00Z' })
    expect(unseenCompletion(ev, '2026-12-21T03:00:00Z')).toBeNull()
    expect(unseenCompletion([{ kind: 'queued', created_at: '2026-12-21T01:00:00Z' }], null)).toBeNull()
  })
  it('error_detail / cost_estimate / gpu_sec を落とし、outputs は候補の件数と警告だけにする', () => {
    const outputs = { contract_version: 1, job_id: 'j', worker_version: 'w', duration_sec: 9, gpu_sec: 8, files: { candidates: { key: 'k', sha256: 's', bytes: 1, counts: { normal: 2 } }, draft: null, features: null, log: { key: 'l', sha256: 's', bytes: 1 } }, normalized: { width: 1, height: 1, fps: 1 }, warnings: ['w1'] } as never
    const r = stripOperatorFields({ id: 'j', error_detail: 'x', cost_estimate: 1, gpu_sec: 2, duration_sec: 3, outputs })
    expect(r).toEqual({ id: 'j', duration_sec: 3, outputs: { files: { candidates: { counts: { normal: 2 } } }, warnings: ['w1'] } })
    expect(stripOperatorFields({ id: 'j', outputs: null }).outputs).toBeNull()
  })
})
