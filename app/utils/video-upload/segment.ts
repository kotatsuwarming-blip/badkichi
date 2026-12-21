/**
 * 試合区間 (video-upload REQ-006)。最初のサーブは必須で動画の中、試合終了は任意でサーブより後・動画の中。
 */
export type SegmentError = 'first_serve_required' | 'first_serve_out_of_range' | 'match_end_out_of_range' | 'match_end_before_first_serve'

export function validateSegment(firstServeMs: number | null, matchEndMs: number | null, durationMs: number): SegmentError | null {
  if (firstServeMs === null || !Number.isFinite(firstServeMs)) return 'first_serve_required'
  if (firstServeMs < 0 || firstServeMs >= durationMs) return 'first_serve_out_of_range'
  if (matchEndMs === null) return null
  if (!Number.isFinite(matchEndMs) || matchEndMs > durationMs) return 'match_end_out_of_range'
  if (matchEndMs <= firstServeMs) return 'match_end_before_first_serve'
  return null
}
