/** 原本の保持と削除 (VU-5 #136): 孤児の判定の純関数 */
import { describe, expect, it } from 'vitest'
import { orphanKeys, ORPHAN_MIN_AGE_MS, VIDEO_OBJECT_PREFIX } from '../../../../server/utils/video-retention'

describe('orphanKeys (バケットに残った DB の行を持たないオブジェクト)', () => {
  const now = Date.parse('2026-12-21T00:00:00Z')
  const old = new Date(now - ORPHAN_MIN_AGE_MS - 1000).toISOString()
  const fresh = new Date(now - 60_000).toISOString()
  it('files/md5/ の下で、未削除の行が参照せず、十分に古いものだけ', () => {
    const objects = [
      { key: `${VIDEO_OBJECT_PREFIX}aa/1`, size: 1, last_modified: old }, // 参照あり → 残す
      { key: `${VIDEO_OBJECT_PREFIX}bb/2`, size: 1, last_modified: old }, // 孤児
      { key: `${VIDEO_OBJECT_PREFIX}cc/3`, size: 1, last_modified: fresh }, // 新しい (アップロード直後) → 残す
      { key: 'analysis/job/candidates.json', size: 1, last_modified: old } // 成果物 → 触らない
    ]
    expect(orphanKeys(objects, new Set([`${VIDEO_OBJECT_PREFIX}aa/1`]), now)).toEqual([`${VIDEO_OBJECT_PREFIX}bb/2`])
    expect(orphanKeys(objects, new Set(), now, 0)).toEqual([`${VIDEO_OBJECT_PREFIX}aa/1`, `${VIDEO_OBJECT_PREFIX}bb/2`, `${VIDEO_OBJECT_PREFIX}cc/3`])
  })
})
