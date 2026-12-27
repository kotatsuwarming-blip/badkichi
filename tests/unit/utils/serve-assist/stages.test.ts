/** stageFor 単体テスト (SSA-14 #369、REQ-115)。疑いの組み合わせ → 出す段階と既定の答え。最小の分岐だけ */
import { describe, expect, it } from 'vitest'
import { stageFor, type StageInput } from '~/utils/serve-assist/stages'

const base: StageInput = {
  mismatch: 'none', exceeds: false, hasOpenSuspicion: false, duplicate: false, gapAnswered: false, mismatchAnswered: false
}

describe('stageFor', () => {
  it('疑いが無ければ質問なし', () => {
    expect(stageFor(base)).toEqual({ kind: 'none' })
  })

  it('段階 1: 疑いが 1 つでもあれば最初は「抜けていませんか」。既定は (b)(c) があれば見る、(a) だけなら抜けていない。理由は重なった順に並ぶ', () => {
    expect(stageFor({ ...base, mismatch: 'side' })).toEqual({ kind: 'gap', defaultAnswer: 'none', reasons: ['mismatch'] })
    expect(stageFor({ ...base, exceeds: true })).toEqual({ kind: 'gap', defaultAnswer: 'look', reasons: ['interval'] })
    expect(stageFor({ ...base, hasOpenSuspicion: true, duplicate: true, mismatch: 'team' })).toEqual({ kind: 'gap', defaultAnswer: 'look', reasons: ['interval', 'duplicate', 'mismatch'] })
  })

  it('「抜けていない」のあと: (c) があればレット (段階 3)、(a) だけなら左右・サーブ側 (段階 2)、(b) だけなら質問なし', () => {
    expect(stageFor({ ...base, exceeds: true, duplicate: true, gapAnswered: true })).toEqual({ kind: 'let' })
    expect(stageFor({ ...base, mismatch: 'side', duplicate: true, gapAnswered: true })).toEqual({ kind: 'let' })
    expect(stageFor({ ...base, mismatch: 'side', exceeds: true, gapAnswered: true })).toEqual({ kind: 'mismatch', mismatch: 'side' })
    expect(stageFor({ ...base, mismatch: 'team', gapAnswered: true })).toEqual({ kind: 'mismatch', mismatch: 'team' })
    expect(stageFor({ ...base, exceeds: true, gapAnswered: true })).toEqual({ kind: 'none' })
  })

  it('段階 2 に答えたら質問なし', () => {
    expect(stageFor({ ...base, mismatch: 'side', gapAnswered: true, mismatchAnswered: true })).toEqual({ kind: 'none' })
  })
})
