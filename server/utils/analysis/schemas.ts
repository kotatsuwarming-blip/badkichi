/** ワーカーのコールバックの本文 (契約 v1 §2 / §4) */
import { z } from 'zod'

const fileRef = z.object({
  key: z.string().min(1).max(512),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  bytes: z.number().int().min(0),
  version: z.number().int().optional(),
  counts: z.record(z.string(), z.number()).optional()
})

export const manifestSchema = z.object({
  contract_version: z.number().int(),
  job_id: z.string().uuid(),
  worker_version: z.string().min(1).max(128),
  duration_sec: z.number().min(0),
  gpu_sec: z.number().min(0).nullable(),
  files: z.object({ candidates: fileRef.nullable(), draft: fileRef.nullable(), features: fileRef.nullable(), log: fileRef }),
  normalized: z.object({ width: z.number().int(), height: z.number().int(), fps: z.number() }),
  warnings: z.array(z.string().max(256)).max(100)
})

export const progressSchema = z.object({ processed_ms: z.number().int().min(0), phase: z.enum(['download', 'prepare', 'analyze']).optional() })

export const failureSchema = z.object({
  error_kind: z.enum(['video_unreadable', 'calibration_missing', 'internal', 'contract_mismatch']),
  detail: z.string().max(2000)
})

/** POST /api/analysis/jobs (利用者が呼ぶ: 2 段目の起動、再実行) */
export const createJobSchema = z.object({
  match_id: z.string().uuid(),
  stage: z.enum(['serve', 'shots', 'shots_refine']),
  set_id: z.string().uuid().optional()
}).refine(b => b.stage === 'serve' || !!b.set_id, { message: 'shots / shots_refine need set_id' })
