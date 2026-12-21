#!/usr/bin/env node
/**
 * merge-gate — PR を自動マージしてよいかの機械判定 (ADR-003 追補 2026-12-16、HARNESS-6)
 *
 * 入力: 変更ファイルの一覧 (stdin、1 行 1 パス。`git diff --name-only <base>...<head>`)、PR のラベル (--labels a,b)、
 *       差分 (--diff <file>、`git diff <base>...<head>` の出力。無ければ内容の検査は省く)
 * 出力: 判定 (auto / human) と理由を標準出力に。ラベルと食い違えば exit 1
 *
 * 人のマージが要る (merge:human) とみなす信号 — 自動マージの 5 条件 (ADR-003 追補) のうち機械で見られるもの:
 *   費用・契約・ベンダー: package.json の依存の追加、新しい外部サービスの鍵の名前 (NUXT_*_KEY / _SECRET / _TOKEN / _PASSWORD)、ADR の新規
 *   セキュリティ・個人情報: マイグレーションの POLICY / GRANT / REVOKE / SECURITY DEFINER、server/api、認証、法務・同意の文言、ワークフロー、ハーネスの権限
 *   取り消せない変更: マイグレーションの DROP / DELETE / UPDATE / TRUNCATE / 型変更、既存マイグレーションの改変
 *   ストーリーが曖昧: docs/spec の user-stories.md / requirements.md / acceptance-criteria.md の変更 (ストーリーと要件は人の所有)
 * 「(b) 🟡🔴 を推測で埋めた」「(c) 受け入れ条件に無い画面」「(d) 体験を変える既定値」は機械では見えないので、実行係が自己申告でラベルを付ける
 *   (既に利用者が使っている機能の挙動を変えるときだけ human。新機能の中の既定値は auto。ADR-003 決定 10)。
 * 本スクリプトは「auto と言っているのに機械で human の信号がある」を止めるだけ (human と言っていれば常に通す)。
 */
import { readFileSync } from 'node:fs'

const args = process.argv.slice(2)
const opt = (name) => {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : null
}
const labels = (opt('--labels') ?? '').split(',').map(s => s.trim()).filter(Boolean)
const diffPath = opt('--diff')
const files = readFileSync(0, 'utf8').split('\n').map(s => s.trim()).filter(Boolean)
const diff = diffPath ? readFileSync(diffPath, 'utf8') : ''

/** 差分のうち追加行 (+ で始まり +++ でない) をファイルごとに */
function addedLinesByFile(text) {
  const out = new Map()
  let cur = null
  for (const line of text.split('\n')) {
    if (line.startsWith('+++ b/')) {
      cur = line.slice(6)
      out.set(cur, [])
      continue
    }
    if (line.startsWith('+++ ') || line.startsWith('--- ')) continue
    if (cur && line.startsWith('+')) out.get(cur).push(line.slice(1))
  }
  return out
}
const added = addedLinesByFile(diff)
const addedIn = pred => [...added.entries()].filter(([f]) => pred(f)).flatMap(([f, ls]) => ls.map(l => [f, l]))
const isNewFile = f => diff.includes(`+++ b/${f}`) && !diff.includes(`--- a/${f}`)

const reasons = []
const note = (category, why) => reasons.push({ category, why })

// ---- ストーリーが曖昧 (a): ストーリー・要件・受け入れ条件は人の所有 ----
for (const f of files) {
  if (/^docs\/spec\/[^/]+\/(user-stories|requirements|acceptance-criteria)\.md$/.test(f)) note('story', `${f} を変えている (ストーリー・要件は人の所有)`)
}
// ---- 費用・契約・ベンダー ----
for (const f of files) {
  if (/^docs\/decisions\/\d{3}-.*\.md$/.test(f) && isNewFile(f)) note('cost', `新しい ADR ${f}`)
}
for (const [, l] of addedIn(f => f === 'package.json')) {
  if (/^\s*"[^"]+"\s*:\s*"[^"]+"\s*,?\s*$/.test(l) && !/"(name|version|type|packageManager|private)"/.test(l)) note('cost', `package.json に行が足された: ${l.trim()}`)
}
for (const [f, l] of addedIn(f => /\.(ts|js|mjs|vue|yml|yaml)$/.test(f))) {
  const m = l.match(/NUXT_[A-Z0-9_]*(API_KEY|SECRET|TOKEN|PASSWORD)[A-Z0-9_]*/)
  if (m) note('cost', `${f} に鍵の名前 ${m[0]} が足された (外部サービスの契約)`)
}
// ---- セキュリティ・個人情報 ----
for (const f of files) {
  if (/^server\/api\//.test(f)) note('security', `${f} (サーバー API)`)
  if (/^app\/middleware\//.test(f) || (/^app\//.test(f) && /auth/i.test(f))) note('security', `${f} (認証まわり)`)
  if (/^docs\/legal\//.test(f) || /legal\/(privacy|terms)/.test(f)) note('security', `${f} (法務・同意の文言)`)
  if (/^\.github\/workflows\//.test(f)) note('security', `${f} (ワークフロー。秘密に触れる)`)
  if (/^\.claude\/settings/.test(f)) note('security', `${f} (ハーネスの権限)`)
}
for (const [f, l] of addedIn(f => /^supabase\/migrations\/.*\.sql$/.test(f))) {
  if (/^\s*--/.test(l)) continue
  if (/\b(CREATE|ALTER|DROP)\s+POLICY\b|\bGRANT\b|\bREVOKE\b|SECURITY\s+DEFINER|ROW\s+LEVEL\s+SECURITY/i.test(l)) {
    note('security', `${f}: ${l.trim().slice(0, 80)}`)
    break
  }
}
// ---- 取り消せない変更 ----
for (const [f, l] of addedIn(f => /^supabase\/migrations\/.*\.sql$/.test(f))) {
  if (/^\s*--/.test(l)) continue
  if (/\bDROP\s+(TABLE|COLUMN|FUNCTION|VIEW|INDEX|TRIGGER)\b|\bTRUNCATE\b|^\s*DELETE\s+FROM\b|^\s*UPDATE\s+\w+\s+SET\b|ALTER\s+COLUMN\s+\w+\s+TYPE\b/i.test(l)) {
    note('irreversible', `${f}: ${l.trim().slice(0, 80)}`)
    break
  }
}
for (const f of files) {
  if (/^supabase\/migrations\//.test(f) && diff.includes(`--- a/${f}`)) note('irreversible', `${f} は既存のマイグレーションの改変`)
}

const dedup = [...new Map(reasons.map(r => [r.category + r.why, r])).values()]
const required = dedup.length ? 'human' : 'auto'
const claimed = labels.includes('merge:human') ? 'human' : (labels.includes('merge:auto') ? 'auto' : null)

console.log(`merge-gate: 機械判定 = ${required}${dedup.length ? '' : ' (人の信号なし)'}`)
for (const r of dedup) console.log(`  - [${r.category}] ${r.why}`)
console.log(`merge-gate: ラベル = ${claimed ?? '(無し)'}`)

if (!claimed) {
  console.log('::error::merge:auto か merge:human のラベルを付けてください (理由は PR 本文の「マージ」に)')
  process.exit(1)
}
if (claimed === 'auto' && required === 'human') {
  console.log('::error::merge:auto ですが、人のマージが要る信号があります。ラベルを merge:human にするか、信号を外してください')
  process.exit(1)
}
console.log('merge-gate: OK')
