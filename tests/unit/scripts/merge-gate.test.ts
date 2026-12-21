/**
 * merge-gate の純関数 (HARNESS-9 #203): 費用の信号は「依存の追加」と「新しい鍵の名前」だけ。ADR-003 追補 決定 2。
 */
import { describe, expect, it } from 'vitest'
import { addedDependencies, detectSignals, judge } from '../../../scripts/harness/merge-gate-lib.mjs'

const diffOf = (file: string, lines: string[], newFile = false) => `diff --git a/${file} b/${file}\n${newFile ? '' : `--- a/${file}\n`}+++ b/${file}\n${lines.map(l => `+${l}`).join('\n')}\n`
const cost = (r: Array<{ category: string }>) => r.filter(x => x.category === 'cost')

describe('addedDependencies', () => {
  it('(a) dependencies に新しい名前 → 足された名前。(b) pnpm.overrides だけ、(c) 版の変更だけ → 空', () => {
    const base = { dependencies: { nuxt: '^4.7.0' }, devDependencies: { vitest: '^4.1.0' } }
    expect(addedDependencies(base, { ...base, dependencies: { 'nuxt': '^4.7.0', 'hash-wasm': '^4.13.0' } })).toEqual(['hash-wasm'])
    expect(addedDependencies(base, { ...base, pnpm: { overrides: { 'semver@>=7 <7.8.6': '^7.8.6' } } })).toEqual([])
    expect(addedDependencies(base, { ...base, dependencies: { nuxt: '^4.8.0' } })).toEqual([])
    expect(addedDependencies(null, { devDependencies: { a: '1' } })).toEqual(['a'])
  })
})

describe('detectSignals: 費用の信号 (HARNESS-9)', () => {
  it('package.json: base/head があるときは依存の名前の差だけ。overrides の行の追加では出ない', () => {
    const base = { dependencies: { nuxt: '1' } }
    const diff = diffOf('package.json', ['    "pnpm": {', '      "overrides": { "semver@>=7 <7.8.6": "^7.8.6" }', '    }'])
    expect(cost(detectSignals({ files: ['package.json'], diff, basePackageJson: base, headPackageJson: { ...base, pnpm: { overrides: {} } } }))).toEqual([])
    expect(cost(detectSignals({ files: ['package.json'], diff, basePackageJson: base, headPackageJson: { dependencies: { nuxt: '1', zod: '4' } } })).map(x => x.why)).toEqual(['package.json に依存が足された: zod'])
  })
  it('package.json: base が無ければ従来どおり行の追加で見る (安全側)', () => {
    const diff = diffOf('package.json', ['    "hash-wasm": "^4.13.0",'])
    expect(cost(detectSignals({ files: ['package.json'], diff }))).toHaveLength(1)
  })
  it('鍵の名前: base に既にある名前を読むだけでは出ない。新しい名前は出る (同じ名前は 1 回)', () => {
    const diff = diffOf('tests/integration/x.integration.test.ts', ['const k = process.env.NUXT_SUPABASE_SECRET_KEY', 'const n = process.env.NUXT_MODAL_API_KEY', 'const n2 = process.env.NUXT_MODAL_API_KEY'])
    const existing = new Set(['NUXT_SUPABASE_SECRET_KEY'])
    const r = cost(detectSignals({ files: ['tests/integration/x.integration.test.ts'], diff, nameExistsInBase: n => existing.has(n) }))
    expect(r.map(x => x.why)).toEqual(['tests/integration/x.integration.test.ts に新しい鍵の名前 NUXT_MODAL_API_KEY が足された (外部サービスの契約)'])
  })
  it('新しい ADR は cost。他の信号 (server/api、要件の書き換え、既存マイグレーションの改変) は従来どおり', () => {
    const files = ['docs/decisions/099-x.md', 'server/api/videos/a.ts', 'docs/spec/foo/requirements.md', 'supabase/migrations/20260101000000_a.sql']
    const diff = diffOf('docs/decisions/099-x.md', ['# x'], true) + diffOf('supabase/migrations/20260101000000_a.sql', ['ALTER TABLE a ADD b int;'])
    const cats = detectSignals({ files, diff }).map(x => x.category)
    expect(cats).toEqual(expect.arrayContaining(['cost', 'security', 'story', 'irreversible']))
  })
})

describe('judge', () => {
  it('ラベル無しは exit 1。auto なのに human の信号があれば exit 1。human は常に通る', () => {
    expect(judge([], []).exit).toBe(1)
    expect(judge([{ category: 'cost', why: 'x' }], ['merge:auto']).exit).toBe(1)
    expect(judge([{ category: 'cost', why: 'x' }], ['merge:human']).exit).toBe(0)
    expect(judge([], ['merge:auto']).exit).toBe(0)
  })
})
