#!/usr/bin/env node
/**
 * Supabase Security Advisors の JSON (Management API GET /v1/projects/{ref}/advisors/security) を Markdown に要約する (security-weekly.yml)
 * 使い方: node scripts/harness/advisors-summary.mjs <advisors.json> <env 名> > advisors-<env>.md
 */
import { readFileSync } from 'node:fs'

const [file, envName = 'env'] = process.argv.slice(2)
const d = JSON.parse(readFileSync(file, 'utf8'))
const lints = d.lints ?? []
const byLevel = {}
for (const l of lints) byLevel[l.level] = (byLevel[l.level] ?? 0) + 1
const lines = [`### Supabase Security Advisors (${envName})`]
lines.push(d.error ? `取得失敗: ${d.error}` : `件数: ${JSON.stringify(byLevel)}`)
for (const l of lints.filter(l => l.level === 'ERROR' || l.level === 'WARN').slice(0, 30)) {
  lines.push(`- [${l.level}] ${l.name}: ${l.title} — ${String(l.detail ?? '').slice(0, 120)}`)
}
process.stdout.write(lines.join('\n') + '\n')
