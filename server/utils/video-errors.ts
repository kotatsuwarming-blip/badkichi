/**
 * サーバールートのエラー (ADR-005 の形式に合わせ、code を i18n のキーにする: video.errors.*)。
 * h3 を import しない (pnpm では h3 が直接依存でなく、統合テストが server/utils を読むときに解決できない)。
 * Nitro は投げられた Error の statusCode / statusMessage / data を h3 の createError がそのまま写すので、同じ応答になる。
 */
export class ApiError extends Error {
  statusCode: number
  statusMessage: string
  data: { code: string }
  fatal = false
  unhandled = false

  constructor(statusCode: number, code: string, message?: string) {
    super(message ?? code)
    this.name = 'ApiError'
    this.statusCode = statusCode
    this.statusMessage = code
    this.data = { code }
  }
}

export function apiError(statusCode: number, code: string, message?: string): never {
  throw new ApiError(statusCode, code, message)
}
