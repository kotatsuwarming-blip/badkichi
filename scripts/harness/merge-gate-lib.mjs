/**
 * merge-gate の純関数 (ADR-003 追補 2026-12-16 決定 2、HARNESS-6 / HARNESS-9)。CLI (merge-gate.mjs) と単体テストが共有する。
 * 人のマージが要る (merge:human) とみなす信号:
 *   費用・契約・ベンダー: package.json の**依存の追加** (dependencies / devDependencies / optionalDependencies / peerDependencies に新しい名前)、
 *                         **新しい**外部サービスの鍵の名前 (NUXT_*_KEY / _SECRET / _TOKEN / _PASSWORD。base に既にある名前は除く)、ADR の新規
 *   セキュリティ・個人情報: マイグレーションの POLICY / GRANT / REVOKE / SECURITY DEFINER、server/api、認証、法務・同意の文言、ワークフロー、ハーネスの権限
 *   取り消せない変更: マイグレーションの DROP / DELETE / UPDATE / TRUNCATE / 型変更、既存マイグレーションの改変
 *   ストーリーが曖昧: docs/spec の user-stories.md / requirements.md / acceptance-criteria.md の変更
 * HARNESS-9 (#203、2026-12-21): `pnpm.overrides` や版の変更だけでは cost を出さない。統合テストが既存の env 名を読むだけでも出さない。
 */

/** 差分のうち追加行 (+ で始まり +++ でない) をファイルごとに */
export function addedLinesByFile(text) {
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

const DEP_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']

/** base に無い依存の名前 (版の変更や pnpm.overrides は数えない) */
export function addedDependencies(basePkg, headPkg) {
  const names = pkg => new Set(DEP_FIELDS.flatMap(f => Object.keys((pkg && pkg[f]) || {})))
  const before = names(basePkg)
  return [...names(headPkg)].filter(n => !before.has(n)).sort()
}

export const SECRET_NAME_RE = /NUXT_[A-Z0-9_]*(API_KEY|SECRET|TOKEN|PASSWORD)[A-Z0-9_]*/g

/**
 * 信号を集める。
 * @param {object} input
 * @param {string[]} input.files 変更ファイル
 * @param {string} input.diff `git diff base...head`
 * @param {object|null} input.basePackageJson base の package.json (無ければ null)
 * @param {object|null} input.headPackageJson head の package.json
 * @param {(name: string) => boolean} input.nameExistsInBase 鍵の名前が base のツリーに既にあるか
 */
export function detectSignals({ files, diff, basePackageJson = null, headPackageJson = null, nameExistsInBase = () => false }) {
  const added = addedLinesByFile(diff)
  const addedIn = pred => [...added.entries()].filter(([f]) => pred(f)).flatMap(([f, ls]) => ls.map(l => [f, l]))
  const isNewFile = f => diff.includes(`+++ b/${f}`) && !diff.includes(`--- a/${f}`)
  const reasons = []
  const note = (category, why) => reasons.push({ category, why })

  // ---- ストーリーが曖昧 (a) ----
  for (const f of files) {
    if (/^docs\/spec\/[^/]+\/(user-stories|requirements|acceptance-criteria)\.md$/.test(f)) note('story', `${f} を変えている (ストーリー・要件は人の所有)`)
  }
  // ---- 費用・契約・ベンダー ----
  for (const f of files) {
    if (/^docs\/decisions\/\d{3}-.*\.md$/.test(f) && isNewFile(f)) note('cost', `新しい ADR ${f}`)
  }
  if (files.includes('package.json')) {
    if (headPackageJson) {
      for (const n of addedDependencies(basePackageJson, headPackageJson)) note('cost', `package.json に依存が足された: ${n}`)
    } else {
      // base / head の中身が無い (ローカルで --base を渡していない) ときは従来どおり行の追加で見る (安全側)
      for (const [, l] of addedIn(f => f === 'package.json')) {
        if (/^\s*"[^"]+"\s*:\s*"[^"]+"\s*,?\s*$/.test(l) && !/"(name|version|type|packageManager|private)"/.test(l)) note('cost', `package.json に行が足された: ${l.trim()}`)
      }
    }
  }
  const seenNames = new Set()
  for (const [f, l] of addedIn(f => /\.(ts|js|mjs|vue|yml|yaml)$/.test(f))) {
    for (const m of l.matchAll(SECRET_NAME_RE)) {
      const name = m[0]
      if (seenNames.has(name)) continue
      seenNames.add(name)
      if (!nameExistsInBase(name)) note('cost', `${f} に新しい鍵の名前 ${name} が足された (外部サービスの契約)`)
    }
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
  return [...new Map(reasons.map(r => [r.category + r.why, r])).values()]
}

/** ラベルと信号の突き合わせ。exit code と表示を返す */
export function judge(reasons, labels) {
  const required = reasons.length ? 'human' : 'auto'
  const claimed = labels.includes('merge:human') ? 'human' : (labels.includes('merge:auto') ? 'auto' : null)
  if (!claimed) return { required, claimed, exit: 1, error: 'merge:auto か merge:human のラベルを付けてください (理由は PR 本文の「マージ」に)' }
  if (claimed === 'auto' && required === 'human') return { required, claimed, exit: 1, error: 'merge:auto ですが、人のマージが要る信号があります。ラベルを merge:human にするか、信号を外してください' }
  return { required, claimed, exit: 0, error: null }
}
