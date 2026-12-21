<script setup lang="ts">
/**
 * CourtCalibrationPad — ローカルの動画ファイルから静止画 (frameMs) を切り出し、その上で 4 隅をタップする (video-upload REQ-005 / EDGE-002)。
 * 画像の周りに余白を取り、画面外の隅 (手前 2 隅が映らない動画) は余白に置ける。座標は原本のピクセルに変換して返す。
 * 動画のデコードはブラウザの <video> だけ (サーバーはフレームを出さない)。
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { Point } from '~/types/video-upload'
import { CORNER_KEYS } from '~/utils/video-upload/corners'

const props = defineProps<{
  /** URL.createObjectURL(file) */
  src: string
  frameMs: number
  /** 原本の大きさ (表示の向きに回転済み) */
  width: number
  height: number
  points: Point[]
  disabled?: boolean
}>()
const emit = defineEmits<{ (e: 'tap', p: Point): void }>()
const { t } = useI18n()

const PAD = 0.25 // 余白 (画像の各辺に対する比率)。画面外の隅をここに置く
const canvas = ref<HTMLCanvasElement | null>(null)
const video = ref<HTMLVideoElement | null>(null)
const frameReady = ref(false)
const frameError = ref(false)

// 表示上の大きさ: 幅 = コンテナ幅、余白込み
const displayW = ref(960)
const scale = computed(() => displayW.value / (props.width * (1 + 2 * PAD)))
const displayH = computed(() => Math.round(props.height * (1 + 2 * PAD) * scale.value))
const padX = computed(() => props.width * PAD)
const padY = computed(() => props.height * PAD)

function toDisplay(p: Point): Point {
  return { x: (p.x + padX.value) * scale.value, y: (p.y + padY.value) * scale.value }
}
function toOriginal(dx: number, dy: number): Point {
  return { x: dx / scale.value - padX.value, y: dy / scale.value - padY.value }
}

let frame: ImageBitmap | HTMLVideoElement | null = null
function draw() {
  const c = canvas.value
  if (!c) return
  const ctx = c.getContext('2d')
  if (!ctx) return
  c.width = Math.round(displayW.value)
  c.height = displayH.value
  ctx.fillStyle = '#111827'
  ctx.fillRect(0, 0, c.width, c.height)
  const ox = padX.value * scale.value
  const oy = padY.value * scale.value
  const iw = props.width * scale.value
  const ih = props.height * scale.value
  if (frame) ctx.drawImage(frame, ox, oy, iw, ih)
  ctx.strokeStyle = 'rgba(255,255,255,0.6)'
  ctx.setLineDash([6, 4])
  ctx.strokeRect(ox, oy, iw, ih)
  ctx.setLineDash([])
  // 点と線 (手前左 → 手前右 → 奥右 → 奥左 → 手前左)
  const pts = props.points.map(toDisplay)
  if (pts.length > 1) {
    ctx.strokeStyle = '#22c55e'
    ctx.lineWidth = 2
    ctx.beginPath()
    pts.forEach((p, i) => (i === 0 ? ctx.moveTo(p.x, p.y) : ctx.lineTo(p.x, p.y)))
    if (pts.length === 4) ctx.closePath()
    ctx.stroke()
  }
  pts.forEach((p, i) => {
    ctx.fillStyle = '#22c55e'
    ctx.beginPath()
    ctx.arc(p.x, p.y, 6, 0, Math.PI * 2)
    ctx.fill()
    ctx.fillStyle = '#fff'
    ctx.font = '12px sans-serif'
    ctx.fillText(String(i + 1), p.x + 8, p.y - 8)
  })
}

async function captureFrame() {
  const v = video.value
  if (!v) return
  frameReady.value = false
  frameError.value = false
  try {
    await new Promise<void>((resolve, reject) => {
      const onSeeked = () => {
        v.removeEventListener('seeked', onSeeked)
        resolve()
      }
      const onError = () => {
        v.removeEventListener('error', onError)
        reject(new Error('video error'))
      }
      v.addEventListener('seeked', onSeeked, { once: true })
      v.addEventListener('error', onError, { once: true })
      if (v.readyState >= 1) v.currentTime = props.frameMs / 1000
      else {
        v.addEventListener('loadedmetadata', () => {
          v.currentTime = props.frameMs / 1000
        }, { once: true })
      }
    })
    frame = v
    frameReady.value = true
  } catch {
    frameError.value = true
  }
  draw()
}

function onClick(e: MouseEvent) {
  if (props.disabled || props.points.length >= 4) return
  const rect = canvas.value!.getBoundingClientRect()
  const sx = canvas.value!.width / rect.width
  emit('tap', toOriginal((e.clientX - rect.left) * sx, (e.clientY - rect.top) * sx))
}

let ro: ResizeObserver | null = null
onMounted(() => {
  const el = canvas.value?.parentElement
  if (el) {
    displayW.value = Math.max(320, Math.min(el.clientWidth, 1200))
    ro = new ResizeObserver(() => {
      displayW.value = Math.max(320, Math.min(el.clientWidth, 1200))
      draw()
    })
    ro.observe(el)
  }
  captureFrame()
})
onBeforeUnmount(() => ro?.disconnect())
watch(() => [props.src, props.frameMs], () => captureFrame())
watch(() => props.points, () => draw(), { deep: true })

const nextLabel = computed(() => {
  const k = CORNER_KEYS[props.points.length]
  return k ? t(`video.calibration.corner.${k}`) : null
})
</script>

<template>
  <div class="w-full">
    <video
      ref="video"
      :src="src"
      preload="auto"
      muted
      playsinline
      class="hidden"
    />
    <p class="mb-1 text-sm">
      <template v-if="nextLabel">
        {{ t('video.calibration.next', { label: nextLabel, n: points.length + 1 }) }}
      </template>
      <template v-else>
        {{ t('video.calibration.allSet') }}
      </template>
    </p>
    <canvas
      ref="canvas"
      class="w-full cursor-crosshair rounded"
      data-testid="calibration-canvas"
      @click="onClick"
    />
    <p
      v-if="frameError"
      class="mt-1 text-sm text-error"
    >
      {{ t('video.calibration.frameError') }}
    </p>
    <p
      v-else-if="!frameReady"
      class="mt-1 text-sm text-muted"
    >
      {{ t('video.calibration.loadingFrame') }}
    </p>
    <p class="mt-1 text-xs text-muted">
      {{ t('video.calibration.outOfFrameHint') }}
    </p>
  </div>
</template>
