#!/usr/bin/env node
/**
 * dev-login.mjs — Preview (dev) の動作確認用に、dev の Supabase のテスト用利用者で Chrome をログイン状態にする (HARNESS-12 #259)。
 *
 * やること (すべて dev の Supabase に対して。prd の ref を渡したら止まる):
 *   1. テスト用の利用者 (メール固定、パスワード無し) を Admin API で冪等に用意する (signup OFF でも Admin API は通る、ADR-009)
 *   2. --group のグループのメンバーにする (無ければ追加。ADR-006 で 1 人 1 グループなので別グループに居れば付け替えない)
 *   3. magic link を Admin API (generateLink) で作り、Chrome で開く → Supabase が検証して <url>/confirm に戻し、ログイン状態になる
 *
 * 使い方 (秘密はキーチェーンから。平文のファイルは作らない):
 *   scripts/harness/dev-env.sh run node scripts/harness/dev-login.mjs [--group <group uuid>] [--url https://badkichi-git-dev-kotatsu-s-projects.vercel.app] [--email loop-tester@badkichi.test] [--print]
 *
 * 出さないもの: magic link の URL・トークン (会話ログに残さない)。--print を付けたときだけ URL を標準出力に出す (別のブラウザで開きたいとき)。
 * Google ログインは使わない (ADR-003 決定 12 の追補)。
 */
import { execFile } from 'node:child_process'
import { createClient } from '@supabase/supabase-js'

const DEV_REF = 'fjfuurlxgijuqpoebtbg'
const DEFAULTS = {
  url: 'https://badkichi-git-dev-kotatsu-s-projects.vercel.app',
  email: 'loop-tester@badkichi.test',
  group: ''
}

function parseArgs(argv) {
  const out = { ...DEFAULTS, print: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--print') out.print = true
    else if (a.startsWith('--') && i + 1 < argv.length) out[a.slice(2)] = argv[++i]
    else throw new Error(`unknown argument: ${a}`)
  }
  return out
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const supabaseUrl = process.env.NUXT_PUBLIC_SUPABASE_URL || `https://${DEV_REF}.supabase.co`
  const secret = process.env.NUXT_SUPABASE_SECRET_KEY
  if (!secret) throw new Error('NUXT_SUPABASE_SECRET_KEY がありません (scripts/harness/dev-env.sh run node … で呼ぶ)')
  if (!supabaseUrl.includes(DEV_REF)) throw new Error(`dev の Supabase (${DEV_REF}) 以外には使いません: ${supabaseUrl}`)
  if (!/^https:\/\/[a-z0-9.-]+\.vercel\.app$|^http:\/\/localhost:\d+$/.test(args.url)) throw new Error(`--url は Preview か localhost だけ: ${args.url}`)

  const admin = createClient(supabaseUrl, secret, { auth: { autoRefreshToken: false, persistSession: false } })

  // 1. 利用者 (冪等)
  let user = null
  for (let page = 1; page <= 10 && !user; page++) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 200 })
    if (error) throw new Error(`listUsers: ${error.message}`)
    user = data.users.find(u => u.email === args.email) ?? null
    if (data.users.length < 200) break
  }
  if (!user) {
    const { data, error } = await admin.auth.admin.createUser({ email: args.email, email_confirm: true, user_metadata: { purpose: 'loop-tester' } })
    if (error) throw new Error(`createUser: ${error.message}`)
    user = data.user
    console.log(`created test user ${args.email}`)
  } else {
    console.log(`test user exists ${args.email}`)
  }

  // 2. グループ
  if (args.group) {
    const { data: rows, error } = await admin.from('group_members').select('group_id').eq('user_id', user.id).is('deleted_at', null)
    if (error) throw new Error(`group_members select: ${error.message}`)
    if (rows.length === 0) {
      const { error: insErr } = await admin.from('group_members').insert({ group_id: args.group, user_id: user.id })
      if (insErr) throw new Error(`group_members insert: ${insErr.message}`)
      console.log(`joined group ${args.group}`)
    } else if (rows[0].group_id !== args.group) {
      throw new Error(`already a member of another group ${rows[0].group_id} (ADR-006: 1 人 1 グループ)。--group を外すか、そのグループを使う`)
    } else {
      console.log('already a member of the group')
    }
  }

  // 3. magic link → Chrome
  const { data: link, error: linkErr } = await admin.auth.admin.generateLink({ type: 'magiclink', email: args.email, options: { redirectTo: `${args.url}/confirm` } })
  if (linkErr) throw new Error(`generateLink: ${linkErr.message}`)
  const actionLink = link.properties?.action_link
  if (!actionLink) throw new Error('generateLink: action_link がありません')
  if (args.print) {
    console.log(actionLink)
    return
  }
  await new Promise((resolve, reject) => {
    execFile('open', ['-a', 'Google Chrome', actionLink], err => (err ? reject(err) : resolve()))
  })
  console.log(`opened magic link in Chrome → ${args.url}/confirm (URL は表示しない)`)
}

main().catch((e) => {
  console.error(e.message)
  process.exit(1)
})
