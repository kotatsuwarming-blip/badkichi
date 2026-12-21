/**
 * コート 4 隅の校正の入力 (video-upload REQ-005 / EDGE-002、VU-4 #135)
 * 手前左 → 手前右 → 奥右 → 奥左 の順にタップ。直前の 1 点を取り消せる。画像の外に置いた点は画面外 (延長線上の推定) として扱う。
 * 座標は原本のピクセル (CourtCalibrationPad が変換して渡す)。
 */
import { computed, ref } from 'vue'
import type { CourtCorners, Point } from '~/types/video-upload'
import { buildCorners, CORNER_KEYS, type CornerKey } from '~/utils/video-upload/corners'

export function useCourtCalibration(size: () => { width: number, height: number }, frameMs: () => number) {
  const points = ref<Point[]>([])
  const nextKey = computed<CornerKey | null>(() => CORNER_KEYS[points.value.length] ?? null)
  const complete = computed(() => points.value.length === 4)
  const corners = computed<CourtCorners | null>(() => (complete.value ? buildCorners(points.value, frameMs(), size().width, size().height) : null))
  /** 4 点そろったのに組めない (奥 2 隅が画面外、範囲外) */
  const invalid = computed(() => complete.value && corners.value === null)

  function add(p: Point) {
    if (complete.value) return
    points.value = [...points.value, p]
  }
  function undo() {
    points.value = points.value.slice(0, -1)
  }
  function reset() {
    points.value = []
  }
  /** 再利用 (REQ-005): 既存の校正をそのまま載せる。frame_ms は今の静止画に合わせ直す */
  function load(c: CourtCorners) {
    points.value = c.points.map(p => ({ ...p }))
  }

  return { points, nextKey, complete, corners, invalid, add, undo, reset, load }
}
