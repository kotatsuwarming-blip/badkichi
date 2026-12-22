#!/usr/bin/env node
/**
 * merge-gate — PR を自動マージしてよいかの機械判定 (ADR-003 追補 2026-12-16、HARNESS-6 / HARNESS-9)
 *
 * 入力: 変更ファイルの一覧 (stdin、1 行 1 パス。`git diff --name-only <base>...<head>`)、PR のラベル (--labels a,b)、
 *       差分 (--diff <file>、`git diff <base>...<head>` の出力)、base の参照 (--base <sha|ref>。あれば package.json の依存の差と
 *       鍵の名前の既存判定を git で行う。無ければ行の追加で見る安全側の判定)
 * 出力: 判定 (auto / human) と理由を標準出力に。ラベルと食い違えば exit 1
 * 信号の定義は merge-gate-lib.mjs。本スクリプトは「auto と言っているのに機械で human の信号がある」を止めるだけ。
 */
import { readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { detectSignals, judge } from './merge-gate-lib.mjs'

const args = process.argv.slice(2)
const opt = (name) => {
  const i = args.indexOf(name)
  return i >= 0 ? args[i + 1] : null
}
const labels = (opt('--labels') ?? '').split(',').map(s => s.trim()).filter(Boolean)
const diffPath = opt('--diff')
const base = opt('--base')
const files = readFileSync(0, 'utf8').split('\n').map(s => s.trim()).filter(Boolean)
const diff = diffPath ? readFileSync(diffPath, 'utf8') : ''

const git = (...a) => execFileSync('git', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
let mergeBase = null
if (base) {
  try {
    mergeBase = git('merge-base', base, 'HEAD').trim()
  } catch {
    mergeBase = null
  }
}
const readJsonAt = (ref, path) => {
  try {
    return JSON.parse(git('show', `${ref}:${path}`))
  } catch {
    return null
  }
}
const basePackageJson = mergeBase ? readJsonAt(mergeBase, 'package.json') : null
const headPackageJson = mergeBase
  ? (() => {
      try {
        return JSON.parse(readFileSync('package.json', 'utf8'))
      } catch {
        return null
      }
    })()
  : null
const nameExistsInBase = (name) => {
  if (!mergeBase) return false
  try {
    git('grep', '-q', '-F', name, mergeBase, '--', '*.ts', '*.mjs', '*.vue', '*.yml', '*.yaml', '*.md')
    return true
  } catch {
    return false
  }
}

const functionExistsInBase = (name) => {
  if (!mergeBase) return false
  try {
    git('grep', '-q', '-i', '-E', `FUNCTION[[:space:]]+(public\\.)?${name}[[:space:]]*\\(`, mergeBase, '--', 'supabase/migrations/*.sql')
    return true
  } catch {
    return false
  }
}

const reasons = detectSignals({ files, diff, basePackageJson, headPackageJson, nameExistsInBase, functionExistsInBase })
const r = judge(reasons, labels)

console.log(`merge-gate: 機械判定 = ${r.required}${reasons.length ? '' : ' (人の信号なし)'}${mergeBase ? '' : ' (base 無し: package.json は行の追加で判定)'}`)
for (const x of reasons) console.log(`  - [${x.category}] ${x.why}`)
console.log(`merge-gate: ラベル = ${r.claimed ?? '(無し)'}`)
if (r.error) {
  console.log(`::error::${r.error}`)
  process.exit(r.exit)
}
console.log('merge-gate: OK')
