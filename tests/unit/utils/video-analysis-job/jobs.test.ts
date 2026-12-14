/**
 * 解析ジョブの入力の写し (buildServeInput) と例外の読み替え (jobErrorCode) — VAJ-2 (#137)、REQ-003 / 104。境界値と分岐だけ
 */
import { describe, it, expect } from 'vitest'
import { buildServeInput, jobErrorCode, SERVE_LEAD_MS } from '~/utils/video-analysis-job/jobs'

const corners = { frame_ms: 10_000, points: [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }], out_of_frame: [false, false, false, false] }
const base = { content_md5: 'a'.repeat(32), duration_ms: 600_000, fps: 30, width: 1280, height: 720, rotation: 0, first_serve_ms: 10_000, match_end_ms: null, court_corners: corners }

describe('buildServeInput (REQ-003 / 104)', () => {
  it('区間は first_serve − 5 秒 〜 試合終了 (無ければ末尾)。total_ms は区間の長さ。URL と鍵は含まない', () => {
    const r = buildServeInput(base)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.input.segment).toEqual({ from_ms: 10_000 - SERVE_LEAD_MS, to_ms: 600_000 })
    expect(r.totalMs).toBe(595_000)
    expect(r.input.video).toEqual({ content_md5: 'a'.repeat(32), duration_ms: 600_000, fps: 30, width: 1280, height: 720, rotation: 0 })
    expect(r.input).toMatchObject({ segments: null, players: null, features_from_job_id: null, camera_near_team: null })
    expect(JSON.stringify(r.input)).not.toMatch(/url|token|secret/i)
    // 先頭近くの first_serve は 0 で止める。match_end が末尾を超えていれば末尾
    const early = buildServeInput({ ...base, first_serve_ms: 2_000, match_end_ms: 900_000, rotation: 90, camera_near_team: 'B' })
    if (early.ok) {
      expect(early.input.segment).toEqual({ from_ms: 0, to_ms: 600_000 })
      expect(early.input.video.rotation).toBe(90)
      expect(early.input.camera_near_team).toBe('B')
    }
  })

  it('校正が無い → calibration_missing、最初のサーブが無い / 区間が潰れる → segment_missing', () => {
    expect(buildServeInput({ ...base, court_corners: null })).toEqual({ ok: false, error: 'calibration_missing' })
    expect(buildServeInput({ ...base, court_corners: { points: [] } })).toEqual({ ok: false, error: 'calibration_missing' })
    expect(buildServeInput({ ...base, first_serve_ms: null })).toEqual({ ok: false, error: 'segment_missing' })
    expect(buildServeInput({ ...base, first_serve_ms: 700_000, match_end_ms: null })).toEqual({ ok: false, error: 'segment_missing' }) // 末尾より後
  })
})

describe('jobErrorCode', () => {
  it('SQL 関数の例外の先頭の code を返す。知らないものは unknown', () => {
    expect(jobErrorCode({ message: 'active_job_exists: match_video x stage serve has a queued/running job' })).toBe('active_job_exists')
    expect(jobErrorCode({ message: 'video_not_ready: ...' })).toBe('video_not_ready')
    expect(jobErrorCode({ message: 'invalid_transition: done -> running' })).toBe('invalid_transition')
    expect(jobErrorCode({ message: 'error_kind_required: failed needs payload.error_kind' })).toBe('invalid_transition')
    expect(jobErrorCode({ message: 'permission denied for function analysis_job_create' })).toBe('unknown')
    expect(jobErrorCode(null)).toBe('unknown')
  })
})
