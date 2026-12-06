#!/usr/bin/env node
/**
 * 下書き JSON (docs/design/ai-draft-loop/draft-json-v1.md) を ai_predictions に取り込む CLI。
 *
 * 使い方:
 *   NUXT_PUBLIC_SUPABASE_URL=https://<ref>.supabase.co NUXT_SUPABASE_SECRET_KEY=sb_secret_... \
 *     pnpm ai:import path/to/draft.json [--dry-run]
 *
 * - 秘密鍵はシェル env でだけ渡す (.env には書かない。feedback_strict_secret_policy)。URL は .env.development にもあるので、
 *   無ければそこから読む。
 * - --dry-run は検査と計画だけ行い、DB に書かない。
 * - Node 22.18+ / 24+ の型消去で動く (ビルド不要)。アプリの `~/` 別名は使わない。
 */
import { readFileSync, existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { createClient } from '@supabase/supabase-js'
import { parseDraftJson } from '../../app/utils/ai-draft/draft-json.ts'
import { applyImport, loadImportContext } from '../../app/utils/ai-draft/import-apply.ts'
import { planImport } from '../../app/utils/ai-draft/import-plan.ts'

function readUrlFromEnvFile(): string | undefined {
  const p = resolve(process.cwd(), '.env.development')
  if (!existsSync(p)) return undefined
  const line = readFileSync(p, 'utf-8').split('\n').find(l => l.startsWith('NUXT_PUBLIC_SUPABASE_URL='))
  return line?.slice('NUXT_PUBLIC_SUPABASE_URL='.length).trim().replace(/^["']|["']$/g, '')
}

async function main() {
  const args = process.argv.slice(2)
  const dryRun = args.includes('--dry-run')
  const file = args.find(a => !a.startsWith('--'))
  if (!file) {
    console.error('usage: pnpm ai:import <draft.json> [--dry-run]')
    process.exit(2)
  }
  const parsed = parseDraftJson(JSON.parse(readFileSync(file, 'utf-8')))
  if (!parsed.ok) {
    console.error('invalid draft JSON:')
    for (const e of parsed.errors) console.error(`  - ${e}`)
    process.exit(1)
  }
  const url = process.env.NUXT_PUBLIC_SUPABASE_URL ?? readUrlFromEnvFile()
  const key = process.env.NUXT_SUPABASE_SECRET_KEY
  if (!url || !key) {
    console.error('NUXT_PUBLIC_SUPABASE_URL and NUXT_SUPABASE_SECRET_KEY (shell env) are required')
    process.exit(2)
  }
  const client = createClient(url, key, { auth: { autoRefreshToken: false, persistSession: false } })
  if (dryRun) {
    const ctx = await loadImportContext(client, parsed.json)
    const plan = planImport(parsed.json, ctx)
    if (plan.status !== 'ok') {
      console.log(JSON.stringify({ dryRun: true, status: plan.status }, null, 2))
      return
    }
    console.log(JSON.stringify({
      dryRun: true,
      status: 'ok',
      predictions: plan.predictions.length,
      newShots: plan.newShots.length,
      rallyUpdates: plan.rallyUpdates.size,
      shotUpdates: plan.shotUpdates.size,
      skipped: plan.skipped
    }, null, 2))
    return
  }
  const summary = await applyImport(client, parsed.json)
  console.log(JSON.stringify(summary, null, 2))
  if (summary.status === 'hash_mismatch') process.exit(1)
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e)
  process.exit(1)
})
