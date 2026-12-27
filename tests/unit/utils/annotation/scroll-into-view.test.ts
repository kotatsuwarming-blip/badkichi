// @vitest-environment happy-dom
/** scrollFieldIntoView 単体テスト (ADL-18 #367)。最小の分岐: 行がある / 無い / root が無い */
import { describe, expect, it, vi } from 'vitest'
import { scrollFieldIntoView } from '~/utils/annotation/scroll-into-view'

describe('scrollFieldIntoView', () => {
  it('焦点の行があれば中央へ smooth でスクロールして true', () => {
    const root = document.createElement('div')
    const row = document.createElement('button')
    row.setAttribute('data-testid', 'field-s3-hit_player_id')
    const spy = vi.fn()
    row.scrollIntoView = spy
    root.appendChild(row)
    expect(scrollFieldIntoView(root, { targetId: 's3', field: 'hit_player_id' })).toBe(true)
    expect(spy).toHaveBeenCalledWith({ block: 'center', behavior: 'smooth' })
  })

  it('行が無い / root が無い / 焦点が無いときは何もせず false', () => {
    const root = document.createElement('div')
    expect(scrollFieldIntoView(root, { targetId: 'x', field: 'shot_type' })).toBe(false)
    expect(scrollFieldIntoView(null, { targetId: 'x', field: 'shot_type' })).toBe(false)
    expect(scrollFieldIntoView(root, null)).toBe(false)
  })
})
