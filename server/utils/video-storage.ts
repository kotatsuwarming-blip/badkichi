/**
 * S3 互換バケット (Cloudflare R2) の操作 (video-upload 設計 §アーキテクチャパターン、VU-3 #134)。
 * - サーバーだけで import する (@aws-sdk はクライアントバンドルに入れない)
 * - 動画のバイトはブラウザ → バケットの直送。ここは「開始・署名・完了・照合・削除」だけ
 * - createVideoStorage は設定を引数で受けるので統合テストから直接呼べる。サーバールートは useVideoStorage()
 */
import {
  S3Client, CreateMultipartUploadCommand, UploadPartCommand, ListPartsCommand, CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand, HeadObjectCommand, DeleteObjectCommand, GetObjectCommand, PutObjectCommand, ListObjectsV2Command
} from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import { apiError } from './video-errors'

export interface VideoStorageConfig {
  endpoint: string
  bucket: string
  accessKeyId: string
  secretAccessKey: string
}

export interface UploadedPart { part_number: number, etag: string, size: number }

export interface StoredObject { key: string, size: number, last_modified: string }

export interface VideoStorage {
  createMultipart(key: string): Promise<string>
  /** パートの PUT 用の署名 URL (REQ-003)。ブラウザが直接 PUT する */
  presignPartUrl(key: string, uploadId: string, partNumber: number, ttlSec: number): Promise<string>
  /** 既に上がっているパート (再開 REQ-101、完了の材料)。ETag はブラウザに持たせず、完了時にここから取る */
  listParts(key: string, uploadId: string): Promise<UploadedPart[]>
  completeMultipart(key: string, uploadId: string, parts: Array<{ part_number: number, etag: string }>): Promise<void>
  abortMultipart(key: string, uploadId: string): Promise<void>
  /** オブジェクトの大きさ。無ければ null */
  headObject(key: string): Promise<{ size: number } | null>
  deleteObject(key: string): Promise<void>
  /** 接頭辞の下のオブジェクト (孤児の掃除、VU-5)。maxKeys まで */
  listObjects(prefix: string, maxKeys?: number): Promise<StoredObject[]>
  /** 読み取りの署名 URL (契約 1、VU-4 が ready の判定の後で使う)。URL はログに出さない (NFR-102) */
  presignGetUrl(key: string, ttlSec: number): Promise<string>
  /** 書き込みの署名 URL (解析の成果物 analysis/<job_id>/*、VAJ-3) */
  presignPutUrl(key: string, ttlSec: number): Promise<string>
  /** オブジェクトを文字列で読む (成果物の JSON。本体が読んで取り込む。利用者には URL を渡さない) */
  getObjectText(key: string): Promise<string>
}

export function createVideoStorage(cfg: VideoStorageConfig): VideoStorage {
  const client = new S3Client({
    region: 'auto',
    endpoint: cfg.endpoint,
    credentials: { accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey },
    forcePathStyle: true
  })
  const Bucket = cfg.bucket
  return {
    async createMultipart(Key) {
      const r = await client.send(new CreateMultipartUploadCommand({ Bucket, Key }))
      if (!r.UploadId) throw new Error('CreateMultipartUpload: no UploadId')
      return r.UploadId
    },
    presignPartUrl(Key, UploadId, PartNumber, ttlSec) {
      return getSignedUrl(client, new UploadPartCommand({ Bucket, Key, UploadId, PartNumber }), { expiresIn: ttlSec })
    },
    async listParts(Key, UploadId) {
      const out: UploadedPart[] = []
      let marker: number | undefined
      // 1 回 1000 件。4 GiB / 32 MiB = 128 なので通常 1 回
      for (;;) {
        const r = await client.send(new ListPartsCommand({ Bucket, Key, UploadId, PartNumberMarker: marker === undefined ? undefined : String(marker) }))
        for (const p of r.Parts ?? []) if (p.PartNumber !== undefined && p.ETag) out.push({ part_number: p.PartNumber, etag: p.ETag, size: Number(p.Size ?? 0) })
        if (!r.IsTruncated || r.NextPartNumberMarker === undefined) break
        marker = Number(r.NextPartNumberMarker)
      }
      return out
    },
    async completeMultipart(Key, UploadId, parts) {
      const Parts = [...parts].sort((a, b) => a.part_number - b.part_number).map(p => ({ PartNumber: p.part_number, ETag: p.etag }))
      await client.send(new CompleteMultipartUploadCommand({ Bucket, Key, UploadId, MultipartUpload: { Parts } }))
    },
    async abortMultipart(Key, UploadId) {
      await client.send(new AbortMultipartUploadCommand({ Bucket, Key, UploadId }))
    },
    async headObject(Key) {
      try {
        const r = await client.send(new HeadObjectCommand({ Bucket, Key }))
        return { size: Number(r.ContentLength ?? 0) }
      } catch (e) {
        const status = (e as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode
        if (status === 404 || (e as { name?: string }).name === 'NotFound') return null
        throw e
      }
    },
    async deleteObject(Key) {
      await client.send(new DeleteObjectCommand({ Bucket, Key }))
    },
    async listObjects(Prefix, maxKeys = 1000) {
      const out: StoredObject[] = []
      let ContinuationToken: string | undefined
      do {
        const r = await client.send(new ListObjectsV2Command({ Bucket, Prefix, ContinuationToken, MaxKeys: Math.min(1000, maxKeys - out.length) }))
        for (const o of r.Contents ?? []) {
          if (o.Key) out.push({ key: o.Key, size: Number(o.Size ?? 0), last_modified: (o.LastModified ?? new Date(0)).toISOString() })
        }
        ContinuationToken = r.IsTruncated ? r.NextContinuationToken : undefined
      } while (ContinuationToken && out.length < maxKeys)
      return out
    },
    presignGetUrl(Key, ttlSec) {
      return getSignedUrl(client, new GetObjectCommand({ Bucket, Key }), { expiresIn: ttlSec })
    },
    presignPutUrl(Key, ttlSec) {
      return getSignedUrl(client, new PutObjectCommand({ Bucket, Key }), { expiresIn: ttlSec })
    },
    async getObjectText(Key) {
      const r = await client.send(new GetObjectCommand({ Bucket, Key }))
      if (!r.Body) throw new Error(`GetObject: empty body (${Key})`)
      return r.Body.transformToString('utf-8')
    }
  }
}

/** サーバールート用。鍵が無い環境 (ローカルで env を渡していない) は 503 で止める */
export function useVideoStorage(): VideoStorage {
  const c = useRuntimeConfig().video
  if (!c.s3Endpoint || !c.s3Bucket || !c.s3AccessKeyId || !c.s3SecretAccessKey) apiError(503, 'video.storage_not_configured')
  return createVideoStorage({ endpoint: c.s3Endpoint, bucket: c.s3Bucket, accessKeyId: c.s3AccessKeyId, secretAccessKey: c.s3SecretAccessKey })
}
