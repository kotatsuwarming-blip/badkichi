/** helpOpen 単体テスト (SSA-15 #370、NFR-204)。境界 (3 候補目まで) と人の選択の優先だけ */
import { describe, expect, it } from 'vitest'
import { helpOpen } from '~/utils/serve-assist/fold'

describe('helpOpen', () => {
  it('人が開閉していなければ、確定が 3 本未満のあいだだけ開く', () => {
    expect(helpOpen(null, 0)).toBe(true)
    expect(helpOpen(null, 2)).toBe(true)
    expect(helpOpen(null, 3)).toBe(false)
  })
  it('人の開閉が優先 (候補をまたいで保つ)', () => {
    expect(helpOpen(false, 0)).toBe(false)
    expect(helpOpen(true, 10)).toBe(true)
  })
})
