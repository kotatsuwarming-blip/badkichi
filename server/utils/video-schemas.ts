/** リクエスト本文の検査 (zod)。video-upload api-endpoints.md */
import { z } from 'zod'

export const videoMetaSchema = z.object({
  duration_ms: z.number().int().positive(),
  fps: z.number().positive(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  rotation: z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]),
  format: z.enum(['mp4', 'mov', 'webm']),
  codec: z.string().max(64).nullable()
})

export const consentSchema = z.object({
  version: z.string().min(1).max(32),
  upload: z.boolean(),
  analyze: z.boolean(),
  delete_after_input: z.boolean(),
  learning_opt_in: z.boolean()
})

export const uploadInitSchema = z.object({
  match_id: z.string().uuid(),
  content_md5: z.string().regex(/^[0-9a-f]{32}$/),
  size_bytes: z.number().int().positive(),
  file_name: z.string().min(1).max(255),
  meta: videoMetaSchema,
  consent: consentSchema
})

const pointSchema = z.object({ x: z.number().finite(), y: z.number().finite() })
export const courtCornersSchema = z.object({
  frame_ms: z.number().int().min(0),
  points: z.tuple([pointSchema, pointSchema, pointSchema, pointSchema]),
  out_of_frame: z.tuple([z.boolean(), z.boolean(), z.boolean(), z.boolean()])
})

export const videoPatchSchema = z.object({
  first_serve_ms: z.number().int().min(0).optional(),
  match_end_ms: z.number().int().min(0).nullable().optional(),
  court_corners: courtCornersSchema.optional()
}).refine(p => p.first_serve_ms !== undefined || p.match_end_ms !== undefined || p.court_corners !== undefined, { message: 'empty patch' })

export const partRangeSchema = z.object({
  from: z.coerce.number().int().min(1),
  to: z.coerce.number().int().min(1)
})
