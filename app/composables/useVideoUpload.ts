/**
 * アップロードの状態機械 (video-upload REQ-002 / 003 / 004 / 101 / 107 / 404、設計 §クライアント、VU-3 #134)
 * 検査 → md5 → 開始 (再開・重複・置き換えはサーバーが判断) → パートの並列 PUT → 完了。
 * 入出力 (io) を引数で受けるので単体テストでモックできる。ページは createUploadIo() を渡す。
 */
import { computed, ref, shallowRef } from 'vue'
import type { MatchVideo, UploadInitRequest, UploadInitResponse, UploadPartUrl, UploadProgress, VideoLimits, VideoMeta, FileCheckCode, ProbeOutcome, ProbeMissingItem } from '~/types/video-upload'
import { checkFile, detectFormat } from '~/utils/video-upload/file-check'
import { chunkRanges, partRange, remainingParts } from '~/utils/video-upload/parts'
import { buildConsentTerms, consentComplete } from '~/utils/video-upload/consent'

export interface UploadIo {
  probe(file: File): Promise<ProbeOutcome>
  hash(file: File, onProgress: (bytesDone: number) => void): Promise<string>
  init(req: UploadInitRequest): Promise<UploadInitResponse>
  partUrls(matchVideoId: string, from: number, to: number): Promise<UploadPartUrl[]>
  put(url: string, blob: Blob, signal: AbortSignal): Promise<string>
  complete(matchVideoId: string): Promise<MatchVideo>
  abort(matchVideoId: string): Promise<void>
}

export interface UploadOptions {
  /** 同時に送るパート数 (設計: 3〜4) */
  concurrency?: number
  /** 署名 URL をまとめて取る幅 */
  urlBatch?: number
}

export function useVideoUpload(matchId: string, io: UploadIo, limits: VideoLimits, options: UploadOptions = {}) {
  const concurrency = options.concurrency ?? 3
  const urlBatch = options.urlBatch ?? 20

  const file = shallowRef<File | null>(null)
  const meta = ref<VideoMeta | null>(null)
  const checkError = ref<FileCheckCode | null>(null)
  /** unreadable のとき、取れなかった項目 (案内に添える。VU-6 #271) */
  const checkMissing = ref<ProbeMissingItem[]>([])
  const progress = ref<UploadProgress>({ phase: 'idle', ratio: 0, bytes_done: 0, bytes_total: 0, error: null })
  const result = shallowRef<MatchVideo | null>(null)
  const matchVideoId = ref<string | null>(null)
  const replaced = ref(false)

  // 同意の 4 点 (REQ-002)。(4) は既定オン (REQ-009)
  const consentUpload = ref(false)
  const consentAnalyze = ref(false)
  const consentDelete = ref(false)
  const learningOptIn = ref(limits.learningDefaultOn)
  const consentOk = computed(() => consentComplete({ upload: consentUpload.value, analyze: consentAnalyze.value, delete_after_input: consentDelete.value }))

  const busy = computed(() => ['checking', 'hashing', 'initializing', 'uploading', 'completing'].includes(progress.value.phase))
  const canStart = computed(() => !!file.value && !!meta.value && !checkError.value && consentOk.value && !busy.value && progress.value.phase !== 'uploaded')

  let controller: AbortController | null = null

  function set(p: Partial<UploadProgress>) {
    progress.value = { ...progress.value, ...p }
  }
  function fail(code: string, message = code) {
    set({ phase: 'error', error: { code, message } })
  }

  /** ファイルを選ぶ: 形式・大きさ → メタデータ → 長さ (REQ-404 / EDGE-001 / EDGE-003) */
  async function selectFile(f: File | null) {
    file.value = f
    meta.value = null
    checkError.value = null
    checkMissing.value = []
    result.value = null
    matchVideoId.value = null
    replaced.value = false
    if (!f) {
      set({ phase: 'idle', ratio: 0, bytes_done: 0, bytes_total: 0, error: null })
      return
    }
    set({ phase: 'checking', ratio: 0, bytes_done: 0, bytes_total: f.size, error: null })
    const format = detectFormat(f.name, f.type)
    const pre = checkFile({ sizeBytes: f.size, format, meta: { duration_ms: 1 } }, limits)
    if (!pre.ok) {
      checkError.value = pre.code
      set({ phase: 'idle' })
      return
    }
    const outcome = await io.probe(f)
    if (!outcome.ok) {
      // 部品の読み込み失敗 (再読み込みで直る) とファイルの中身の問題を分けて案内する (VU-6 #271)
      checkError.value = outcome.reason === 'chunk_failed' ? 'probe_unavailable' : 'unreadable'
      checkMissing.value = outcome.reason === 'unreadable' ? outcome.missing : []
      set({ phase: 'idle' })
      return
    }
    const m = outcome.meta
    const post = checkFile({ sizeBytes: f.size, format, meta: m }, limits)
    if (!post.ok) {
      checkError.value = post.code
      set({ phase: 'idle' })
      return
    }
    meta.value = m
    set({ phase: 'idle' })
  }

  async function uploadParts(id: string, f: File, partSize: number, done: number[]) {
    const remaining = remainingParts(f.size, partSize, done)
    let bytesDone = done.length * partSize
    set({ phase: 'uploading', bytes_total: f.size, bytes_done: Math.min(bytesDone, f.size), ratio: Math.min(bytesDone, f.size) / f.size })
    const queue = [...remaining]
    const urls = new Map<number, string>()
    const signal = controller!.signal
    async function ensureUrls(p: number) {
      if (urls.has(p)) return
      const range = chunkRanges(queue.filter(q => q >= p).slice(0, urlBatch), urlBatch)[0] ?? { from: p, to: p }
      for (const u of await io.partUrls(id, range.from, range.to)) urls.set(u.part_number, u.url)
      if (!urls.has(p)) {
        for (const u of await io.partUrls(id, p, p)) urls.set(u.part_number, u.url)
      }
    }
    async function worker() {
      for (;;) {
        const p = queue.shift()
        if (p === undefined) return
        if (signal.aborted) throw new DOMException('aborted', 'AbortError')
        await ensureUrls(p)
        const r = partRange(p, f.size, partSize)!
        await io.put(urls.get(p)!, f.slice(r.start, r.end), signal)
        bytesDone += r.end - r.start
        set({ bytes_done: Math.min(bytesDone, f.size), ratio: Math.min(bytesDone, f.size) / f.size })
      }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, remaining.length || 1) }, worker))
  }

  /** 同意して開始 (再開も同じ入口: 同じファイルを選び直す、REQ-101) */
  async function start() {
    const f = file.value
    const m = meta.value
    if (!f || !m || !canStart.value) return
    controller = new AbortController()
    try {
      set({ phase: 'hashing', ratio: 0, bytes_done: 0, bytes_total: f.size, error: null })
      const md5 = await io.hash(f, done => set({ bytes_done: done, ratio: done / f.size }))
      set({ phase: 'initializing', ratio: 0, bytes_done: 0 })
      const consent = buildConsentTerms({ upload: consentUpload.value, analyze: consentAnalyze.value, delete_after_input: consentDelete.value, learning_opt_in: learningOptIn.value })
      const init = await io.init({ match_id: matchId, content_md5: md5, size_bytes: f.size, file_name: f.name, meta: m, consent })
      matchVideoId.value = init.match_video_id
      replaced.value = !!init.replaced
      if (init.status === 'uploading') {
        await uploadParts(init.match_video_id, f, init.part_size ?? limits.partSizeBytes, init.uploaded_parts ?? [])
        set({ phase: 'completing' })
        result.value = await io.complete(init.match_video_id)
      }
      set({ phase: 'uploaded', ratio: 1, bytes_done: f.size })
    } catch (e) {
      if ((e as { name?: string }).name === 'AbortError') {
        set({ phase: 'idle', error: null })
        return
      }
      const err = e as { data?: { data?: { code?: string }, statusMessage?: string }, message?: string }
      fail(err.data?.data?.code ?? err.data?.statusMessage ?? 'video.upload_failed', err.message ?? 'upload failed')
    } finally {
      controller = null
    }
  }

  /** 中断 (続きは同じファイルの選び直しで再開できる。台帳の uploading は 24 時間で消える REQ-102) */
  function cancel() {
    controller?.abort()
  }

  /** 取りやめ (台帳からも消す) */
  async function discard() {
    controller?.abort()
    if (matchVideoId.value && progress.value.phase !== 'uploaded') await io.abort(matchVideoId.value).catch(() => undefined)
    await selectFile(null)
  }

  return {
    file, meta, checkError, checkMissing, progress, result, matchVideoId, replaced,
    consentUpload, consentAnalyze, consentDelete, learningOptIn, consentOk,
    busy, canStart,
    selectFile, start, cancel, discard
  }
}

/** ページ用の io: サーバールート ($fetch) とブラウザの部品 */
export function createUploadIo(): UploadIo {
  return {
    async probe(file) {
      const { probeVideo } = await import('~/utils/video-upload/browser')
      return probeVideo(file)
    },
    async hash(file, onProgress) {
      const { md5OfFile } = await import('~/utils/video-upload/browser')
      return md5OfFile(file, onProgress)
    },
    async init(req) {
      const r = await $fetch<{ data: UploadInitResponse }>('/api/videos/uploads', { method: 'POST', body: req })
      return r.data
    },
    async partUrls(id, from, to) {
      const r = await $fetch<{ data: { parts: UploadPartUrl[] } }>(`/api/videos/uploads/${id}/parts`, { query: { from, to } })
      return r.data.parts
    },
    async put(url, blob, signal) {
      const { putPart } = await import('~/utils/video-upload/browser')
      return putPart(url, blob, signal)
    },
    async complete(id) {
      const r = await $fetch<{ data: MatchVideo }>(`/api/videos/uploads/${id}/complete`, { method: 'POST' })
      return r.data
    },
    async abort(id) {
      await $fetch(`/api/videos/uploads/${id}`, { method: 'DELETE' })
    }
  }
}
