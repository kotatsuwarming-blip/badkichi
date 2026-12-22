/**
 * merge-gate の純関数 (ADR-003 追補 2026-12-16 決定 2、HARNESS-6 / HARNESS-9)。CLI (merge-gate.mjs) と単体テストが共有する。
 * 人のマージが要る (merge:human) とみなす信号:
 *   費用・契約・ベンダー: package.json の**依存の追加** (dependencies / devDependencies / optionalDependencies / peerDependencies に新しい名前)、
 *                         **新しい**外部サービスの鍵の名前 (NUXT_*_KEY / _SECRET / _TOKEN / _PASSWORD。base に既にある名前は除く)、ADR の新規
 *   セキュリティ・個人情報: マイグレーションの POLICY / GRANT / REVOKE / RLS、**新しい** SECURITY DEFINER 関数 (base に同名の関数があれば出さない)、
 *                         server/api・server/utils の**認可の部品** (require* の定義、service role / HMAC / cookie / Authorization を直接触る行、auth・token を名に持つ utils)、
 *                         認可の呼び出し (require*) が無い新しいルート、認証、法務・同意の文言、ワークフロー、ハーネスの権限
 *                         (HARNESS-10 #242、2026-12-23: 「server/api を触った」だけでは出さない。既存のルートの手直しや、既存の require* を使う新しいルートは auto)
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
export const AUTH_HELPER_DEF_RE = /export\s+(async\s+)?function\s+require\w+|export\s+const\s+require\w+\s*=/
export const PRIVILEGED_LINE_RE = /serverSupabaseServiceRole|service_role|SUPABASE_SECRET|createHmac|timingSafeEqual|getCookie|setCookie|Authorization|Bearer|RLS|SECURITY DEFINER/i
export const REQUIRE_CALL_RE = /\brequire[A-Z]\w*\s*\(/

/**
 * @param {(name: string) => boolean} [input.functionExistsInBase] SQL 関数名が base のマイグレーションに既にあるか (SECURITY DEFINER の置き換えを許す)
 */
export function detectSignals({ files, diff, basePackageJson = null, headPackageJson = null, nameExistsInBase = () => false, functionExistsInBase = () => false }) {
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
    // server/api・server/utils は「認可の部品」に触れたときだけ (HARNESS-10)
    if (/^server\/(api|utils)\//.test(f)) {
      if (/^server\/utils\/.*(auth|token)[^/]*\.ts$/i.test(f)) note('security', `${f} (認可・トークンの部品)`)
      const ls = added.get(f) ?? []
      if (ls.some(l => AUTH_HELPER_DEF_RE.test(l))) note('security', `${f} (認可の関数 require* を定義・変更)`)
      const code = ls.filter(l => !/^\s*(\/\/|\/\*|\*)/.test(l)) // コメント行 (Bearer の説明など) は見ない
      if (/^server\/api\//.test(f) && code.some(l => PRIVILEGED_LINE_RE.test(l))) note('security', `${f} (service role / 秘密 / cookie / Authorization を直接触る行)`)
      if (/^server\/api\//.test(f) && isNewFile(f) && !ls.some(l => REQUIRE_CALL_RE.test(l))) note('security', `${f} (新しいルートに認可の呼び出し require* が無い)`)
    }
    if (/^app\/middleware\//.test(f) || (/^app\//.test(f) && /auth/i.test(f))) note('security', `${f} (認証まわり)`)
    if (/^docs\/legal\//.test(f) || /legal\/(privacy|terms)/.test(f)) note('security', `${f} (法務・同意の文言)`)
    if (/^\.github\/workflows\//.test(f)) note('security', `${f} (ワークフロー。秘密に触れる)`)
    if (/^\.claude\/settings/.test(f)) note('security', `${f} (ハーネスの権限)`)
  }
  {
    let fn = null
    let noted = false
    for (const [f, l] of addedIn(f => /^supabase\/migrations\/.*\.sql$/.test(f))) {
      if (noted) break
      if (/^\s*--/.test(l)) continue
      const m = /CREATE\s+(OR\s+REPLACE\s+)?FUNCTION\s+([\w.]+)/i.exec(l)
      if (m) fn = m[2].replace(/^public\./, '')
      if (/\b(CREATE|ALTER|DROP)\s+POLICY\b|\bGRANT\b|\bREVOKE\b|ROW\s+LEVEL\s+SECURITY/i.test(l)) {
        note('security', `${f}: ${l.trim().slice(0, 80)}`)
        noted = true
      } else if (/SECURITY\s+DEFINER/i.test(l)) {
        // 既存の関数の置き換え (同名が base にある) は権限を増やさないので出さない (HARNESS-10)。新しい関数は出す
        if (!(fn && functionExistsInBase(fn))) {
          note('security', `${f}: 新しい SECURITY DEFINER 関数 ${fn ?? '(名前不明)'}`)
          noted = true
        }
      }
    }
  }
  // ---- 取り消せない変更 ----
  {
    let inBody = false // $$ … $$ の関数本体の中 (本体の UPDATE / DELETE は呼ばれたときに動くもので、マイグレーションの取り消せない変更ではない。HARNESS-10)
    for (const [f, l] of addedIn(f => /^supabase\/migrations\/.*\.sql$/.test(f))) {
      if (/^\s*--/.test(l)) continue
      const toggles = (l.match(/\$\$/g) || []).length
      const wasInBody = inBody
      if (toggles % 2 === 1) inBody = !inBody
      if (wasInBody || (toggles > 0 && !wasInBody)) continue
      if (/\bDROP\s+(TABLE|COLUMN|FUNCTION|VIEW|INDEX|TRIGGER)\b|\bTRUNCATE\b|^\s*DELETE\s+FROM\b|^\s*UPDATE\s+\w+\s+SET\b|ALTER\s+COLUMN\s+\w+\s+TYPE\b/i.test(l)) {
        note('irreversible', `${f}: ${l.trim().slice(0, 80)}`)
        break
      }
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
