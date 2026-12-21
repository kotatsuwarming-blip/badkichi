/**
 * ジョブトークン (ワーカー契約 v1 §4、NFR-102): token = base64url(HMAC-SHA256(secret, job_id))。
 * そのジョブにしか効かず、本体は job_id から再計算して照合する。ワーカーには DB もバケットの鍵も渡さない。
 */
import { createHmac, timingSafeEqual } from 'node:crypto'

export function jobToken(secret: string, jobId: string): string {
  if (!secret) throw new Error('jobToken: secret is empty')
  return createHmac('sha256', secret).update(jobId).digest('base64url')
}

export function verifyJobToken(secret: string, jobId: string, token: string | null | undefined): boolean {
  if (!secret || !token) return false
  const expected = Buffer.from(jobToken(secret, jobId))
  const got = Buffer.from(token)
  return expected.length === got.length && timingSafeEqual(expected, got)
}

/** `Authorization: Bearer <token>` から取り出す */
export function bearerOf(header: string | undefined | null): string | null {
  const m = /^Bearer\s+(.+)$/i.exec(header ?? '')
  return m ? m[1]!.trim() : null
}
