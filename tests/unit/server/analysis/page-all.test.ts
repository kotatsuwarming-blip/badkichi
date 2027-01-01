import { describe, expect, it } from 'vitest'
import { pageAll } from '../../../../server/utils/analysis/page-all'

/** ADL-28 #451: PostgREST の 1,000 行上限を range で読み続ける */
describe('pageAll', () => {
  it('ページが満杯なら次を読み、満たないページで止まる (5 行を 2 行ずつ → 3 回)', async () => {
    const rows = [1, 2, 3, 4, 5]
    const calls: Array<[number, number]> = []
    const r = await pageAll(async (from, to) => {
      calls.push([from, to])
      return { data: rows.slice(from, to + 1), error: null }
    }, 2)
    expect(r).toEqual({ data: rows, error: null })
    expect(calls).toEqual([[0, 1], [2, 3], [4, 5]])
  })

  it('ちょうど割り切れる件数でも空ページを 1 回読んで止まる。エラーはそこまでの行と一緒に返す', async () => {
    const full = await pageAll(async (from, to) => ({ data: [1, 2, 3, 4].slice(from, to + 1), error: null }), 2)
    expect(full.data).toEqual([1, 2, 3, 4])
    const failed = await pageAll(async from => from === 0 ? { data: [1, 2], error: null } : { data: null, error: { message: 'boom' } }, 2)
    expect(failed).toEqual({ data: [1, 2], error: { message: 'boom' } })
  })
})
