/**
 * video-upload の値 (runtimeConfig.video)。秘密は Vercel Encrypted env / CI Secrets からだけ入る (ADR-010 追補、feedback_strict_secret_policy)
 */
export interface VideoServerConfig {
  maxBytes: number
  maxDurationMs: number
  partSizeBytes: number
  uploadTtlHours: number
  partUrlTtlSec: number
  signedUrlTtlSec: number
  learningDefaultOn: boolean
}

export function videoServerConfig(): VideoServerConfig {
  const c = useRuntimeConfig().video
  return {
    maxBytes: Number(c.maxBytes),
    maxDurationMs: Number(c.maxDurationMs),
    partSizeBytes: Number(c.partSizeBytes),
    uploadTtlHours: Number(c.uploadTtlHours),
    partUrlTtlSec: Number(c.partUrlTtlSec),
    signedUrlTtlSec: Number(c.signedUrlTtlSec),
    learningDefaultOn: Boolean(c.learningDefaultOn)
  }
}
