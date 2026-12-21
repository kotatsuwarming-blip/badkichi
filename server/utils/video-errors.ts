/** サーバールートのエラー (ADR-005 の形式に合わせ、code を i18n のキーにする: video.errors.*)。h3 を明示 import して統合テストからも呼べるようにする */
import { createError } from 'h3'

export function apiError(statusCode: number, code: string, message?: string): never {
  throw createError({ statusCode, statusMessage: code, message: message ?? code, data: { code } })
}
