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
  it('新しい ADR は cost。要件の書き換え・既存マイグレーションの改変は従来どおり。server/api を触っただけでは security は出ない (HARNESS-10)', () => {
    const files = ['docs/decisions/099-x.md', 'server/api/videos/a.ts', 'docs/spec/foo/requirements.md', 'supabase/migrations/20260101000000_a.sql']
    const diff = diffOf('docs/decisions/099-x.md', ['# x'], true) + diffOf('supabase/migrations/20260101000000_a.sql', ['ALTER TABLE a ADD b int;'])
    const cats = detectSignals({ files, diff }).map(x => x.category)
    expect(cats).toEqual(expect.arrayContaining(['cost', 'story', 'irreversible']))
    expect(cats).not.toContain('security')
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

describe('detectSignals: セキュリティの信号を「認可の部品」に絞る (HARNESS-10 #242)', () => {
  const sec = (r: Array<{ category: string }>) => r.filter(x => x.category === 'security')
  it('既存ルートの手直し (service role の変数を使うだけ) は出ない。新しいルートでも require* を呼べば出ない', () => {
    const f1 = 'server/api/internal/analysis/jobs/[id]/progress.post.ts'
    const d1 = diffOf(f1, ['  const u = await service.from(\'analysis_jobs\').update({ phase: parsed.data.phase }).eq(\'id\', job.id)'])
    expect(sec(detectSignals({ files: [f1], diff: d1 }))).toEqual([])
    const f2 = 'server/api/analysis/jobs.post.ts'
    const d2 = diffOf(f2, ['export default defineEventHandler(async (event) => {', '  const { uid, service } = await requireMatchMember(event, body.match_id)', '  return { data: 1 }', '})'], true)
    expect(sec(detectSignals({ files: [f2], diff: d2 }))).toEqual([])
  })
  it('認可の部品に触れると出る: require* の定義、service role / HMAC / cookie を直接触る行、require* の無い新しいルート、auth・token の utils', () => {
    const f1 = 'server/utils/video-auth.ts'
    expect(sec(detectSignals({ files: [f1], diff: diffOf(f1, ['export async function requireOperator(event, ids) {']) })).length).toBeGreaterThan(0)
    const f2 = 'server/api/videos/x.post.ts'
    expect(sec(detectSignals({ files: [f2], diff: diffOf(f2, ['  const sb = serverSupabaseServiceRole(event)']) })).map(x => x.why)).toEqual([`${f2} (service role / 秘密 / cookie / Authorization を直接触る行)`])
    const f3 = 'server/api/videos/open.get.ts'
    expect(sec(detectSignals({ files: [f3], diff: diffOf(f3, ['export default defineEventHandler(() => ({ ok: true }))'], true) })).map(x => x.why)).toEqual([`${f3} (新しいルートに認可の呼び出し require* が無い)`])
    const f4 = 'server/utils/analysis/token.ts'
    expect(sec(detectSignals({ files: [f4], diff: diffOf(f4, ['const x = 1']) })).length).toBe(1)
  })
  it('SECURITY DEFINER: base に同名の関数があれば出ない (置き換え)。新しい関数なら出る。POLICY / GRANT は従来どおり', () => {
    const f = 'supabase/migrations/20261222100000_x.sql'
    const diff = diffOf(f, ['CREATE OR REPLACE FUNCTION analysis_job_transition(p_job_id uuid)', 'RETURNS analysis_jobs', 'LANGUAGE plpgsql', 'SECURITY DEFINER', 'AS $$ BEGIN END $$;'], true)
    expect(sec(detectSignals({ files: [f], diff, functionExistsInBase: n => n === 'analysis_job_transition' }))).toEqual([])
    expect(sec(detectSignals({ files: [f], diff })).map(x => x.why)).toEqual([`${f}: 新しい SECURITY DEFINER 関数 analysis_job_transition`])
    const diff2 = diffOf(f, ['GRANT EXECUTE ON FUNCTION f() TO service_role;'], true)
    expect(sec(detectSignals({ files: [f], diff: diff2, functionExistsInBase: () => true })).length).toBe(1)
  })
})

describe('detectSignals: 取り消せない変更は関数本体 ($$ の中) の DML では出ない (HARNESS-10)', () => {
  it('CREATE OR REPLACE FUNCTION の本体の UPDATE は出ない。本体の外の UPDATE / DROP は出る', () => {
    const f = 'supabase/migrations/20261222100000_x.sql'
    const body = diffOf(f, ['CREATE OR REPLACE FUNCTION f() RETURNS void LANGUAGE plpgsql AS $$', 'BEGIN', '  UPDATE analysis_jobs SET status = 1 WHERE id = 1;', 'END;', '$$;'], true)
    expect(detectSignals({ files: [f], diff: body }).filter(x => x.category === 'irreversible')).toEqual([])
    const top = diffOf(f, ['UPDATE analysis_jobs SET status = 1;'], true)
    expect(detectSignals({ files: [f], diff: top }).filter(x => x.category === 'irreversible').length).toBe(1)
  })
  it('server/api のコメント行に Bearer と書いてあるだけでは出ない', () => {
    const f = 'server/api/internal/x.get.ts'
    expect(detectSignals({ files: [f], diff: diffOf(f, ['// Vercel Cron は Authorization: Bearer で送る', '  return ok(event)']) }).filter(x => x.category === 'security')).toEqual([])
  })
})
