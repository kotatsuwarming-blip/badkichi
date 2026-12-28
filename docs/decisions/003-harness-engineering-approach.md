# ADR-003: ハーネスエンジニアリング導入方針

## ステータス
Accepted (2026-04-15)

## 背景

TDD 作業（tsumiki 利用）が進行中だが、確認事項が多く進捗が遅い。自律度を上げつつ「曖昧な場合は確認してほしい」という制約を保ちたい。

いわゆる**ハーネスエンジニアリング**（プロンプトではなく仕組みで Coding Agent の出力を安定させる考え方）を参考に、Claude Code に追加できる機構が複数ある：

- `CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS`（[Agent Teams](https://code.claude.com/docs/ja/agent-teams)、v2.1.32+ の実験的機能）
- `settings.json` の `permissions.allow` / `permissions.deny`（確認ダイアログの自動許可・拒否）
- `settings.json` の `hooks`（PostToolUse / Stop 等で決定論的にコマンド実行）
- `.claude/agents/` 配下の subagent 定義
- learning-rules スキル（セッション跨ぎのルール蓄積）
- 参考: [Harness Engineering Best Practices 2026](https://nyosegawa.com/posts/harness-engineering-best-practices-2026/)

一方、このプロジェクトでは既に [tsumiki](https://github.com/classmethod/tsumiki) を TDD/要件定義/タスク分割のワークフローとして採用済みで、以下の機能を提供している：

- TDD フェーズ分離（`tdd-red` / `tdd-green` / `tdd-refactor`）
- タスクループ（`kairo-loop`）
- エージェント分業・検証・再試行（`orchestrate`）
- テスト失敗の自動修復（`auto-debug` / `env-fix` / `timeout-fix` / `flaky-fix` / `build-fix`）
- 完了検証（`tdd-verify-complete`）
- コンテキスト収集（`tdd-tasknote` / `kairo-tasknote`）

tsumiki と Claude Code ハーネス機構には機能が被る部分があり、**何をどこまで導入するか**を決める必要がある。

## 事前に解決すべき論点

1. tsumiki の既存機能でカバーできる範囲はどこまでか
2. tsumiki で**カバーできない**ハーネス要件は何か
3. 導入順序（すべて一気か、段階的か）
4. 学習（過去のミスの再発防止）をどう複利化するか

---

## 論点ごとの議論と結論

### 論点 1: tsumiki のカバー範囲

| ハーネス要素 | tsumiki の該当機能 | カバー状況 |
|---|---|---|
| TDD フェーズ分離 | `tdd-red` / `tdd-green` / `tdd-refactor` | ✅ 完全カバー |
| 計画と実行の分離 | `kairo-requirements` → `kairo-design` → `kairo-tasks` → `kairo-implement` | ✅ 完全カバー |
| タスクループ（順次） | `kairo-loop` | ✅ 完全カバー |
| テスト失敗の自動修復 | `auto-debug` + 各種 fix コマンド | ✅ 完全カバー |
| エージェント分業・検証・再試行 | `orchestrate`（依頼を分析しチーム実行） | ✅ カバー |
| 完了検証 | `tdd-verify-complete` | ✅ カバー |

**結論:** **実装作業の自律性の大部分は tsumiki で足りている**。追加機構を上乗せする前に、まず tsumiki を十分に活用することを優先する。

### 論点 2: tsumiki でカバーされない要件

| 要件 | なぜ tsumiki で置き換えられないか | 対応手段 |
|---|---|---|
| 権限確認ダイアログの削減 | tsumiki は Claude 側のワークフロー。確認プロンプトは Claude Code ハーネス層の設定 | `settings.json` の `permissions.allow` / `deny` |
| 決定論的な強制（lint/test/typecheck） | tsumiki は Claude への指示ベース。Claude が忘れる／ショートカットする余地がある | `settings.json` の `hooks`（PostToolUse / Stop） |
| メンバー間直接通信を伴う並列実行 | `orchestrate` は主セッション内調整。メールボックス型の直接通信ではない | Agent Teams（実験的、要 v2.1.32+） |
| セッション跨ぎのルール蓄積 | tsumiki のノートは実行時コンテキスト。セッションを跨いで自動読込されない | learning-rules スキル（導入済） |

### 論点 3: 導入順序

「記事に書いてあるから」と一気に全部入れるのは避ける。理由：

- Hook は誤爆時のデバッグコストが高い
- Agent Teams はトークンコストがメンバー数に線形（3〜5 倍）で、同一ファイル編集で競合する
- 不要な機構は腐敗の原因になる（ハーネス best practices 記事のアンチパターン「エージェント専用インフラ」）

**段階的アプローチ:**

- **Phase 0（完了）**: tsumiki + learning-rules + permissions allowlist/denylist
- **Phase 1 未実施**: Claude が lint / typecheck / test を忘れる事例が具体的に発生したら PostToolUse / Stop Hook を追加
- **Phase 2 未実施**: 独立 TASK を同時実行したい要求が明確になったら Agent Teams を有効化し、`.claude/agents/` 配下に TDD 専用 subagent（`tdd-red` / `tdd-green` / `tdd-refactor` / `reviewer`）を定義

各フェーズへの移行条件は「前フェーズの痛みが具体的に観測された時」とする。

### 論点 4: 学習の複利化

導入済の learning-rules スキル（`~/.claude/skills/learning-rules/`）に任せる。セッション終了時に手動発動し、`.claude/rules/learning/` にルールを蓄積することで、将来のセッションで同じ指摘を繰り返さなくなる。

tsumiki の `tdd-tasknote` / `kairo-tasknote` はその回のコンテキスト保存が主目的であり、セッション跨ぎの自動読込は learning-rules が担う役割とは別。両者は補完関係。

---

## 決定

### 方針

**「tsumiki を優先し、tsumiki でカバーできない痛みが具体的に観測された場合に限り、Claude Code ハーネス機構（hooks / Agent Teams）を段階的に追加する」**

### Phase 0（実施済み、2026-04-15）

- TDD / 実装作業は tsumiki の `kairo-loop` / `orchestrate` / `tdd-*` を優先的に利用する
- セッション跨ぎの学習は learning-rules スキル（導入済）に任せる
- `~/.claude/settings.json`（user global）に permissions を追加:
  - allow: `git status/diff/log/branch/show`
  - deny: `git push`, `git reset --hard`, `git rebase`, `rm -rf`, `pnpm install`, `pnpm add`, `pnpm remove`
- `.claude/settings.local.json`（project）に permissions を追加:
  - allow: `pnpm test/typecheck/lint/vitest/build/preview/simple-git-hooks`, `git add/commit`

### Phase 1 以降の移行条件

| フェーズ | 移行条件 | 追加すること |
|---|---|---|
| Phase 1 | Claude が lint / typecheck / test を実行し忘れて不完全な成果物を出す事例が具体的に発生 | `settings.json` の `hooks`（PostToolUse で lint、Stop で typecheck + test） |
| Phase 2 | 依存関係のない複数 TASK を同時進行させたい要求が生じ、`orchestrate` では足りないと判断 | `CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1`、`.claude/agents/` に subagent 定義、Agent Teams で並列実行 |

各フェーズ移行時は別の ADR として記録する。

### 採用しない・保留

- ハーネス best practices 記事の全項目の一括導入は採用しない（上記アンチパターン）
- Agent Teams の無条件採用は保留（コストと競合リスク）

## データエンジニアのアナロジー

- **tsumiki** = データパイプラインの dbt や Airflow：ワークフロー定義で処理を自動化
- **Hook** = データパイプラインの制約チェック（NOT NULL、参照整合性）：決定論的に発火する
- **permissions allowlist/denylist** = サービスアカウントの IAM：よく使うものを事前承認、危険なものは明示的に拒否
- **Agent Teams** = 並列タスク（multiprocessing）：CPU を増やして速くするが、共有リソース競合に注意
- **learning-rules** = 過去の incident からの post-mortem をルール化：複利的に効く

## 影響

- Phase 0 の permissions 変更により、pnpm TDD コマンドと git 読み取り操作の確認ダイアログが消え、tsumiki のワークフローが中断されにくくなる
- 破壊的操作（git push、pnpm install 等）は引き続き明示的な承認が必要
- tsumiki の利用度が高まる（特に `kairo-loop` と `orchestrate`）
- Phase 1 以降に移行した際は、本 ADR を Superseded にせず、新 ADR を追加する形で履歴を残す
- learning-rules スキルの活用状況を定期的に見直す

## 参考

- Agent Teams 公式ドキュメント: https://code.claude.com/docs/ja/agent-teams
- Harness Engineering Best Practices 2026: https://nyosegawa.com/posts/harness-engineering-best-practices-2026/
- learning-rules スキル紹介（Tinkly）: https://note.com/jake_k547/n/n2004f4422e12
- tsumiki: https://github.com/classmethod/tsumiki

---

## 追補 (2026-11-23): Phase 1 へ移行

ADR-020 §4 (開発ループ L0) の決定により、移行条件を「痛みの観測」から「方針判断」に改めて Phase 1 に入る。
設計の根拠は `docs/research/loop-engineering/survey.md`。入れたもの:

- `settings.json` の hooks: PostToolUse (Edit / Write / MultiEdit) で編集した .ts / .vue を eslint にかける
  (`scripts/harness/post-edit-lint.sh`)。Stop でコードに変更があれば lint / typecheck / test を回し、
  失敗したら止めて結果を返す (`scripts/harness/stop-check.sh`。連続ブロックの上限は Claude Code 組み込みの 8 回)。
- タスクキューと inbox は **GitHub Issues** (ラベル `loop:task` / `loop:inbox`、`kind:*`、`prio:*`、`in-progress`、`blocked`、
  `needs-human`、`drop-candidate`)。当初は `docs/backlog/queue.json` だったが、計画の板を動かすたびに PR が要るのは過剰で、
  マージ後の完了フラグの更新も人任せで漏れるため、2026-11-23 に Issues へ移した。完了は PR 本文の `Closes #n` で自動。
  各周の学びは `docs/backlog/progress.md` に残す。
- 実行係 `/next-task` (`.claude/commands/next-task.md`): 先頭タスクを 1 つ取って PR まで進める。出口は
  「PR が開いた」か「詰まったので `loop:inbox` の Issue を立てて止まった」の 2 つだけ。計画はしない
  (タスクの追加、ADR の要否判断、詰まりの扱いの決定をしない)。完了の判定はモデルの発話ではなく外部事実。
- 計画係 `/refill-queue` (`.claude/commands/refill-queue.md`、ADR-020 §4 の L2): マージ済みの ADR / 要件定義から
  未登録のタスクを `loop:task` の Issue に起票し、`loop:inbox` の詰まりと気づきを仕分ける (補足で再開 / ADR タスク化 /
  要件追補 / 削除候補)。人は要らない Issue を閉じ、`prio:*` を付け替えるだけ (拒否権)。
  実行と計画を分けるのは、ワーカーが失敗ジョブをデッドレターキューに置き、再計画は別プロセスが行うのと同じ理由。
  実行係に再計画をさせると周ごとに判断がぶれる。
- PR テンプレート `.github/pull_request_template.md` (対応タスク、完了条件と結果、検証、人が判断すること)。

起点はまずローカルの `/next-task`。5 周回って安定したら `claude-code-action` の cron に移す。
Phase 2 (Agent Teams) には入らない。既製のループ製品 (Ralph 系、BMAD、spec-kit) も入れない。

---

## 追補 (2026-12-06): 実行係は計画係を先に回し、主リポジトリの main を揃える (HARNESS-1、#111)

`/next-task` の手順 0 に 2 点を足した。

1. **`/refill-queue` を先に Skill として実行する。** 作者指示 (2026-11-23)「/next-task よりも先に必ず /refill-queue しておく必要がある」。
   実行係は板の先頭を取るだけなので、文書がマージされた直後や inbox が open のままの状態で回すと、
   起票されるべきタスク (要件追補、blocked の補足) が無いまま古い先頭を取る。2026-11-23 の 2 周目では inbox の
   finding (#107、rally_candidate の型が無い) が仕分けられる前に次の周が走り、受け手の文書と食い違う前提で進むところだった。
   計画係を実行係の前に置けば、板は常に「仕分け済み」の状態で読まれる。実行係と計画係の分離 (上の追補) は変えない。
   同じ周の中で順に呼ぶだけで、実行係が計画の判断をするわけではない。
2. **主リポジトリ (`~/dev/badkichi`) の main を `pull --ff-only` で最新にする。** Claude Code は `.claude/commands/` を
   起動したリポジトリから読む。作業は `../badkichi-dev` の worktree で行うため、主リポジトリの main を更新する手順が無く、
   2026-11-23 には main が 11 コミット遅れたまま古い `/next-task` (queue.json 版) を読んで動いた。ff のみに限るのは、
   主リポジトリのブランチを他のセッションが使っている可能性があるため (切り替えもコミットもしない。ff できなければ触らない)。

この 2 点は「完了の判定は外部事実で行う」と同じ考えで、**手順の前提 (板が仕分け済み、コマンドが最新) も外部の状態で担保する**。
モデルの記憶や発話に頼らない。

---

## 追補 (2026-12-06): 進捗の記録を 1 周 1 ファイルにする (HARNESS-2、#141)

`docs/backlog/progress.md` への追記は、並行して開いている PR (実行係の周、補充の記録、作者レビューで続いた PR) が同じ末尾に行を足すため、
マージのたびに衝突した (2026-11-23 に 2 回、PR #120、2026-12-06 に #144 と #146 / #147)。衝突の解消は人か実行係の手作業で、
ループが止まる原因になる。記録先を `docs/backlog/progress/<YYYYMMDD>-<Issue 番号 | refill>.md` の**新規ファイル** (1 周 1 ファイル、既存ファイルには追記しない)
に変え、読む側は「新しい順に最近の数件」を読む。補充が `/next-task` の手順 0 から呼ばれた場合は、その周のファイルに「補充」の節として書き、
補充だけの PR は立てない (PR の本数も減る)。`progress.md` は 2026-12-06 までの履歴として残す。

考え方は append-only のログを「1 ファイルに追記」から「1 レコード 1 ファイル」に変えるだけで、書き込みの競合が構造的に消える
(データエンジニアのアナロジー: 単一ファイルへの append ではなく、パーティション化されたイベントファイル)。

## 追補 (2026-12-08): gen-types の bot コミット後に CI を起動し直す (HARNESS-3、#155)

**何が起きたか**: マイグレーションを含むブランチを push すると gen-types が `app/types/supabase.ts` を github-actions[bot] 名義で
commit-back する。GitHub は書き込み権限のない actor の `pull_request` run を承認待ち (action_required) にするので、PR の checks が
人の承認まで止まった (PR #152 / #153 / #157、inbox #154)。実行係が API で承認するのは auto mode の分類器に止められる。

**決定**: gen-types は commit-back の push の直後に `gh workflow run ci.yml --ref <branch>` で CI を起動し直す (`permissions: actions: write`、
`GITHUB_TOKEN`)。`ci.yml` に `workflow_dispatch` を足す。手動実行扱いなので承認の対象外で、check run は同じコミットに付く。
承認待ちの `pull_request` run はそのまま残るが、同じ名前の新しい check run が優先される。Secret の追加は要らない。

**採らなかった案**: 作者の PAT (fine-grained、contents: write) で push して作者名義にする。確実だが Secret の追加と失効の管理が要る。
承認待ちが続くようならこちらに切り替える。暫定の回避 (人のコミットを上に乗せる、空コミット) は不要になる。

**人が残す点**: ルールセットの必須チェックが承認待ちの run を見てしまう場合は、必須チェックの名前を job 名で指定する (workflow_dispatch の run も同じ job 名)。

## 追補 (2026-12-13): 補充の手順 0 でマイグレーションの失敗を検知する (HARNESS-4、#166)

**何が起きたか**: 本番 DB へのマイグレーション (migrate-prd) が 2026-12-08 から 3 回連続で失敗していた (PR のマージ順と migration の番号順が逆転し、
`supabase db push` が拒んだ)。失敗通知の Issue はラベル不在で立たず、Vercel のデプロイは緑だったので、人も実行係も 5 日間気づかなかった
(PR #162 で `--include-all` とラベルを直した)。ループは「PR が開いた」までを見ていて、**マージ後の DB の状態**を見る口が無かった。

**決定**: `/refill-queue` の手順 0 (= `/next-task` の手順 0 から毎周呼ばれる) の最初に、`migrate-prd.yml` と `migrate-dev.yml` の最新の run の
`conclusion` を見る。`failure` (または `cancelled`) なら `loop:inbox` に `blocked: <env> マイグレーション失敗 (run <id>)` を 1 件立てて**止まる**。
同じ run の inbox が既にあれば立てない。直すのは人 (修正マイグレーションを足すか、Actions から手動で再実行する)。

**なぜ止まるか**: DB が main と食い違ったまま周を回すと、マイグレーションを含む PR が積み上がり、統合テスト (dev DB) も本番も不正確になる。
「完了の判定は外部事実で行う」(本 ADR の原則) の外部事実に、PR の状態だけでなく**デプロイ先の状態**を加える。
データエンジニアのアナロジー: パイプラインの下流 (DB) の適用ログを、上流 (PR) のループが毎回読む。上流の成功で下流の成功を推定しない。

**採らなかった案**: 失敗通知の Issue (ラベル `prd-migration-failure`) だけに頼る。ラベル不在で立たなかった前例があるので、run の結論を直接見る。
Slack 等への通知は外部サービスが増えるので当面は Issue のまま。

## 追補 (2026-12-14): CI は変更されたパスに関係するジョブだけ走らせる (HARNESS-5、作者の指示)

**何が起きたか**: 文書だけの PR (#169 設計、#172 補充の手順) でも `ci.yml` の全ジョブが走り、統合テスト (dev DB、約 160 秒) の
concurrency の待ち行列で古い run が cancelled になった (#173、#174)。人は「緑になるまで」マージを待ち、実行係は rerun をしていた。
dev への push と同じコミットの PR の run が二重に統合テストを起こしていたのも原因の一つ。

**決定**: `ci.yml` の先頭に `changes` ジョブ (dorny/paths-filter) を置き、変更されたパスから各ジョブの要否を出す。
各ジョブは `needs: changes` と `if: needs.changes.outputs.<key> == 'true'` で走るか決める (skip は check 上 success 扱い)。

| ジョブ | 走る条件 |
|---|---|
| actionlint | `.github/workflows/**` |
| migration-integrity | `supabase/migrations/**`、検査スクリプト |
| db-lint | `supabase/**` |
| security-audit | `package.json` / `pnpm-lock.yaml` / `pnpm-workspace.yaml` |
| lint-typecheck-test | 文書 (`docs/**`、`*.md`)、`.claude/**`、`.github/**`、`supabase/**` 以外のすべて (否定形。迷ったら走る) |
| integration-test | `supabase/**`、`tests/integration/**`、`tests/setup/**`、`app/utils/**`、`app/types/**`、統合テストの設定、依存。**dev では走らない** (push も dispatch も。同じコミットの PR の run で見る) |

`workflow_dispatch` (HARNESS-3 の起動し直し) は比較元が無いので全ジョブを走らせる。`ci.yml` 自体を変えたときも
`gh workflow run ci.yml --ref <branch>` で全ジョブを 1 回通して確認する。

**なぜ job 単位か**: workflow の `paths-ignore` で workflow ごと止めると、必須チェックにしたとき「待ち (expected)」のまま残って
マージできなくなる。job の `if` なら check は skipped として付く。今のルールセット (main-protection) に必須チェックは無いが、
将来足すときのため。

**守りの原則**: 絞り込みは「走らない理由が言えるものだけ」。lint-typecheck-test は否定形 (docs 以外すべて) で、新しい種類のファイルは
既定で走る。integration-test だけは肯定形で、統合テストが `app/` の別の場所を import するようになったら `ci.yml` の一覧に足す
(テストの import 先は `tests/integration/**` から `app/utils/*` と `app/types/*` だけ、2026-12-14 時点)。
データエンジニアのアナロジー: dbt の `state:modified+` と同じで、変更の下流だけ流す。ただし選択の漏れは静かに失敗するので、
「全部流す」経路 (dispatch) を残す。

**採らなかった案**: 統合テストを main の push だけにする (PR で DB の問題が見えなくなる)。`cancel-in-progress: true`
(dev DB を共有しているので途中で止めるとテストデータが残る)。

## 追補 (2026-12-16): 判断は実行係が既定で決め、基準を満たす PR は自動でマージする (HARNESS-6、作者の指示)

**何が起きたか**: 2026-12-13〜14 の 12 本の PR で、「人が判断すること」が 22 項目出て、作者の答えは 19 項目が「推奨どおり」だった。本当に人の判断が
要ったのは Modal (費用・ベンダー) と export の権限 (セキュリティ) の 2 つ。マージは人が行う決まりなので、依存先の PR が開いたままのタスク
(VAJ-3 ← VAJ-2 など) は着手できず、ループが半日単位で止まった。外部の準備 (R2 の鍵) にも手前の周で初めて気づいた。
作者の指示 (2026-12-16): 「人間の判断する部分をもっと減らしてスピードアップしたい。自動マージはよいが基準を決めたい。費用・セキュリティ・
取り消せない変更に加えて、ユーザーストーリーが曖昧な場合は人が見る」。

**決定 1: 判断は実行係が既定で決める。** PR の「人が判断すること」を廃止し、「決めたこと (覆せる)」に変える。人に戻すのは下の 5 条件に
外れるときだけ。覆すときは作者が Issue (または PR) に一言書けば、次の周で直すか戻す。

**決定 2: 自動マージの 5 条件。** すべて満たす PR は `merge:auto`、1 つでも外れれば `merge:human` (理由を PR 本文の冒頭に 1 行)。

| # | 条件 | 判定 |
|---|---|---|
| 1 | CI が全部緑 (統合テスト・マイグレーション検査・merge-gate を含む) | 必須チェック |
| 2 | 費用・契約・ベンダーに触れない | 機械: `package.json` の依存追加、鍵の名前 (`NUXT_*_KEY` / `_SECRET` / `_TOKEN`) の追加、ADR の新規 |
| 3 | セキュリティ・個人情報に触れない | 機械: マイグレーションの `POLICY` / `GRANT` / `REVOKE` / RLS、**新しい** `SECURITY DEFINER` 関数、`server/api` / `server/utils` の**認可の部品** (`require*` の定義、service role / HMAC / cookie / Authorization を直接触る行、`require*` を呼ばない新しいルート、auth・token の utils)、認証、法務・同意の文言、`.github/workflows/**`、`.claude/settings*` (決定 11 で `server/api/**` 全体から絞った) |
| 4 | 取り消せない変更がない | 機械: マイグレーションの `DROP` / `DELETE` / `UPDATE` / `TRUNCATE` / 型変更、既存マイグレーションの改変 |
| 5 | ユーザーストーリーが明確 | 機械: (a) `user-stories.md` / `requirements.md` / `acceptance-criteria.md` を書き換える。自己申告 (決定 10 で範囲を狭めた): (b) 🟡🔴 の要件を推測で埋めた、(c) 受け入れ条件 (TC) に無い画面・操作を足した、(d) 利用者の体験を変える既定値を実行係が選んだ、のいずれかが**既に利用者が使っている機能**の挙動を変える場合 |

機械で見られる信号は `scripts/harness/merge-gate.mjs` (CI の `merge-gate` ジョブ) が出し、ラベルと食い違えば赤にする。(b)〜(d) は実行係が
PR を開くときに自分で判定してラベルを付ける。迷ったら `merge:human`。ただし新機能の中の既定値は迷わず `merge:auto` (決定 10)。

**決定 3: 自動マージの仕組み。** `merge:auto` の PR は実行係が `gh pr merge --auto --merge` を付け、必須チェックが緑になった時点でマージされる。
これが安全に成り立つための前提 (作者の操作、後述): 実行係は**管理者ではない別の身元 (GitHub App `badkichi-loop`)** で動き、ルールセットは
「PR 必須 + 必須チェック + 直接 push 禁止」で、承認の必須は外す。App はサービスプリンシパルに当たる: 人のアカウントを作らず、
権限はリポジトリ 1 個の項目単位 (Contents / Pull requests / Issues / Workflows / Actions / Metadata)、トークンは 1 時間で切れる installation token を
秘密鍵 (macOS キーチェーンにだけ置く) から都度発行する (`scripts/harness/gh-app-token.sh`)。実行係は `gh` を `scripts/harness/ghl` 経由で呼ぶ。
git の push は従来通り作者の SSH 鍵 (コミットの署名も作者のまま)。PR の作者が bot になるので、`merge:human` の PR を人が「承認」できるようになる。`merge:human` の PR は作者がマージする (1 日 1 回まとめてよい)。

**決定 4: 依存先の PR が開いていても進む (stacked PR)。** 依存先の Issue が closed でなくても、その PR が open で CI 緑なら、その枝から
切って実装してよい。PR の base は依存先の枝にし、依存先がマージされたら base を main に付け替える (`gh pr edit --base main`)。マージの順番は
依存の順。

**決定 5: 外部の準備は先に出す。** 補充 (`/refill-queue`) は、2〜3 周先のタスクが要する人の操作 (アカウント、鍵、契約) を `needs-human` の
Issue 1 件 (「運用の準備」) にまとめ、着手の前に作者が済ませられるようにする。

**決定 6: 読むものを絞る (public リポジトリの対策)。** 実行係が指示として読むのは、ラベル `loop:task` / `loop:inbox` の Issue 本文と、
`author_association` が OWNER / MEMBER / COLLABORATOR のコメントだけ。第三者のコメントは読まない (プロンプトインジェクション対策)。

**決定 7: マージ報告。** 補充のとき、前回以降にマージされた PR と「決めたこと」を Issue `マージ報告 <日付>` に列挙する (マージが無ければ
作らない)。作者はこれを見て、覆すものがあれば一言書く。

**決定 8: セキュリティの定期監視をハーネスに入れる。**

| 層 | 何で | いつ |
|---|---|---|
| PR ごと | `merge-gate` ジョブ: zizmor (Actions の静的解析)、gitleaks (差分の鍵漏れ)、`pnpm audit --audit-level high` をブロッキングに、merge-gate.mjs | 毎 PR |
| PR ごと (該当時) | Claude Code の `/security-review` スキル。`server/api` / 認証 / RLS / 同意を触る PR で実行係が回し、要約を PR に書く | 該当 PR |
| 週 1 | `.github/workflows/security-weekly.yml` (月曜): Supabase の Security Advisors (Management API、dev と prd)、GitHub の code scanning / secret scanning のアラート数、action の SHA 固定のずれ → Issue `security: weekly <日付>` (ラベル `security`) に差分だけ | 毎週 |
| 常時 | GitHub 側: Dependabot、secret scanning + push protection、CodeQL default setup。Sentry (既存) | 常時 |

action はすべて full-length SHA で固定し (Dependabot が更新 PR を出す)、ワークフローの既定の権限は `contents: read`。

**決定 9: マージ前に main への追従を要求しない (merge queue は Organization 移行後に検討)。** PR が連続すると、1 本入るたびに残りが
「main より古い」扱いになり update branch → CI やり直しが連鎖する。これを避けるため、必須チェックは PR 時点の結果でよいとし、「合わせると壊れる」
組み合わせは main への push で走る CI (integration-test を含む) で検出してから直す (2026-12-19 作者の判断)。
本来の解は GitHub の **merge queue** (main と合体した状態で CI を通してから入れる待ち行列) だが、個人アカウント所有のリポジトリでは使えない
(Organization 所有の公開リポジトリなら無料)。Organization への移管 (Vercel の再接続、App の再インストールを伴う) は別の判断として保留。

**決定 10: 誰も使っていない新機能の既定値は自動マージ (2026-12-19 作者の判断)。** 決定 2 の条件 5 の自己申告 (b)〜(d) は、
画面を持つ新機能なら必ず当たる (新しい画面には必ず実行係が選んだ既定値がある) ため、#178 (SSA-3) のように「人が見たが変更なし」で
終わる確認が続いた。本番 (main → Vercel) にまだ利用者がいない今は、この確認に価値が無い。そこで (b)〜(d) で `merge:human` にするのは
**既に利用者が使っている機能の挙動を変えるとき** (ライブ記録、統計、注釈スタジオ、選手・試合の管理など、利用者が「昨日と動きが違う」と
感じ得る変更) に限る。新機能 (候補ファイルが無いと動かないラリー確認・確認モードなど、まだ誰も使えない画面) の既定値は
`merge:auto` にし、PR の「決めたこと (覆せる)」に 1 行ずつ書き、マージ報告 (決定 7) で人が後から読んで、覆すものは修正の PR を
実行係に出させる。条件 2〜4 (費用・契約・ベンダー / セキュリティ・個人情報 / 取り消せない変更) と条件 5 の (a) は変えない。
見直す時期: R2 と Modal が入り、利用者 (チームメイト) が新機能を使い始めたとき。その時点で「既に使っている機能」の範囲を広げる。

**決定 11: セキュリティの機械の信号を「認可の部品に触れたとき」に絞る (HARNESS-10 #242、2026-12-23 作者の指示)。** 決定 2 の条件 3 の
「`server/api/**` を触った」と「マイグレーションに `SECURITY DEFINER` がある」は、実行係が決定 8 の `/security-review` を回して問題なしと書いた PR でも
機械的に `merge:human` にしていた。12-19〜23 の `merge:human` 20 件のうち、#241 (既存ルートに任意項目を 1 つ足した) と #239 (既存関数を同じ属性で
置き換えた) はこの信号だけが理由で、人が見ても確認することが無かった。そこで条件 3 の機械の信号を次に絞る。
(1) `server/api` / `server/utils`: 認可の関数 `require*` の定義・変更、service role / HMAC / cookie / Authorization を直接触る行の追加、
`require*` の呼び出しが無い新しいルート、`server/utils` の auth・token を名に持つファイル。既存のルートの手直しや、既存の `require*` を使う新しいルートは出さない
(新しい攻撃面は決定 8 のセキュリティレビューで見る。レビューの要約は PR 本文に残る)。
(2) マイグレーションの `SECURITY DEFINER` は、base に同名の関数があれば出さない (置き換え)。新しい関数と `POLICY` / `GRANT` / `REVOKE` / RLS は従来どおり。
条件 2・4・5 と自己申告 (b)〜(d) は変えない。

**決定 12: 検証環境は Vercel の `dev` ブランチ Preview、localhost は補助 (HARNESS-11 #255、2026-12-25 作者の判断 #250)。** これまで「dev で動作確認」は
Mac の localhost:3000 (`../badkichi-dev` を `dev-env.sh run` で host) を指していた。12-23 に TrackNet の実行中に Mac が落ち、作者が「ローカルを使いたくない」と
判断したため、dev の解析は Modal の `dev` 環境へ (VAJ-6a #254)、検証環境そのものも Vercel が `dev` ブランチから自動で配備する固定 URL の Preview
`https://badkichi-git-dev-kotatsu-s-projects.vercel.app` へ移す。手順 3 の `dev` への push がそのまま配備の引き金になるので、実行係の手順は増えない。
Preview は dev の Supabase / dev の R2 / Modal `dev` を向く (Preview スコープの環境変数は作者が入れる。一覧は `docs/design/video-analysis-job/architecture.md` VAJ-6a)。
Preview が dev を向いていることの確認: `curl -s https://badkichi-git-dev-kotatsu-s-projects.vercel.app/login | grep -o 'https://[a-z]*\.supabase\.co'` が
`https://fjfuurlxgijuqpoebtbg.supabase.co` (dev) を返す (本番は `https://novhoxtyidbmoqihiurz.supabase.co`)。公開 runtimeConfig は HTML に埋まるので、ログイン無しで分かる。
localhost:3000 は見た目を HMR で速く回す補助に格下げし、PR 本文の「検証」には Preview で確認した操作を書く。Mac では重い処理 (解析・姿勢・TrackNet) を動かさない。
追補 (HARNESS-12 #259、2026-12-27 作者の指示「dev の動作確認が Google ログインで止まることがないように」): Preview のログインは Google ではなく、dev の Supabase に Admin API で用意した
テスト用利用者 (`loop-tester@badkichi.test`、パスワード無し) の magic link (hashed_token を `/confirm?token_hash=…` に載せる。本体の PKCE クライアントは `#access_token` を受け付けないため) を `scripts/harness/dev-login.mjs` が 127.0.0.1 の使い捨て URL 経由で実行係のタブに開かせて行う (ADR-009: signup OFF でも Admin API は通る。
運営のアクセス方針: 代行はテスト用アカウント)。スクリプトは dev の ref 以外を拒み、リンクやトークンを表示しない。テスト用利用者は確認に使うグループのメンバーにする (ADR-006 で 1 人 1 グループ)。
変えないもの: `dev` ブランチと `../badkichi-dev` の worktree (配備元)、統合テストは CI (dev の DB)、本番は `main` → Vercel Production。
見直す時期: Preview の配備待ち (1〜2 分) が周回の律速になったら、または Vercel Hobby の制限 (同時ビルド 1、Cron 1 日 1 回) に当たったら。

**作者の操作 (順に)**

1. GitHub App `badkichi-loop` を作り (Webhook OFF、権限は上記、Only on this account)、badkichi だけにインストールする。秘密鍵は
   `security add-generic-password -a badkichi-loop -s badkichi-gh-app-key -U -w "$(cat <pem>)"` でキーチェーンへ入れ、PEM は削除する。
   **ルールセットの bypass にこの App を入れない**。(2026-12-18 完了: App ID 6263941)
2. ルールセット `main-protection` を変える: `pull_request` ルールの「承認 1 件」を外し、**required_status_checks** に `merge-gate`、
   `lint-typecheck-test (ubuntu-latest, 22)`、`integration-test`、`migration-integrity`、`actionlint`、`db-lint`、`security-audit` を入れる
   (skip されたジョブは success 扱い)。**bypass は空にする** (作者も含めて誰も素通りしない。2026-12-19 作者の判断)。
   「最新の main への追従 (strict)」は要求しない (決定 9)。古い Branch protection rule (Settings → Branches) は重複なので削除し、ルールセット 1 層にする。
3. Settings → General → **Allow auto-merge** を ON。
4. Settings → Actions → General: 「GitHub と verified creators の action だけ」+ 「full-length SHA への固定を必須」。
5. Settings → Code security: CodeQL default setup ON、Private vulnerability reporting ON、secret scanning の non-provider patterns と validity checks ON。
6. Environment `prd` に Required reviewers = 作者 (本番 DB のマイグレーションだけは 1 クリックの承認を挟む)。

**採らなかった案**: 文書・CI・テストだけ自動で機能は人がマージ (依存の停止は解消しない)、1 日 1 回まとめて人がマージ (速度は変わらない)、
承認を実行係が自分で付ける (同じアカウントでは承認にならず、GitHub の分類器にも止められる)。
実行係を人のアカウント (machine user) にする (長命の PAT と 2FA を管理する手間、規約上は 1 人 1 体のグレー、権限がリポジトリ単位の役割でしか絞れない。GitHub App なら項目単位で 1 時間トークン)。
データエンジニアのアナロジー: パイプラインのデプロイを「人の承認」から「テストとポリシーチェックが通れば自動」に変え、人はダッシュボード
(マージ報告) で事後に見る。止める条件はコードで書く。

## 追補 (2026-12-28): Vercel の配備は main と dev だけにする (HARNESS-13、#356)

**きっかけ**: 2026-12-28 05:17 JST、dev への push の配備が `Deployment rate limited — retry in 24 hours` で失敗し、検証環境 (dev の Preview、決定 12) が
丸 1 日止まった (#353)。Vercel の Hobby は 1 オーナー 100 配備 / 86,400 秒 (ローリング) で、ループは PR ごとに「枝の push (Preview) + dev の merge (Preview) +
main の merge (本番)」の 3 配備を使っていた。枝の Preview は誰も見ない (検証は dev の Preview に一本化済み)。

**決定**: `vercel.json` の `git.deploymentEnabled` を `{"**": false, "main": true, "dev": true}` にし、main と dev 以外の push では配備を作らない。
Ignored Build Step (`ignoreCommand`) は採らない: Vercel の文書に「取り消した配備もビルドを実行するので配備回数に数える」とあるため、上限の対策にならない。
`deploymentEnabled` で止めた枝は配備そのものが作られない (`managing-builds` の文書が「Preview の要らない枝の push」への対策として挙げている)。

**影響**: 1 周あたりの配備は 2 (dev + main) になり、1 日の上限は約 50 周。PR の枝には Vercel の check が付かなくなるので、Preview の配備待ちは dev の
マージコミットのコミットステータスで見る (`/next-task` 手順 3 と CLAUDE.md を更新)。ルールセットの必須チェックに Vercel は入っていないので、マージには影響しない。

**人が残す点**: マージ直後に Vercel の Deployments で (1) main の本番配備が作られること、(2) 次の feature / fix / docs の push で配備が作られないこと、を確かめる。
もし main の配備が作られなければ `"**": false` を外して `"feature/**": false, "fix/**": false, "docs/**": false, "feat/**": false, "chore/**": false, "dependabot/**": false` の形に戻す。

## 追補 (2026-12-28): 積み重ね PR は draft で開き、base を main に付け替えるまでマージできないようにする (HARNESS-15、#404)

**何が起きたか**: 決定 4 の積み重ね PR (#374 / #375 / #384) は base が依存先の枝 (#311 / #376 の枝) だった。人が依存先と積み重ねた PR を数分の間に続けてマージしたため、実行係が `gh pr edit --base main` で付け替える前にマージされ、変更は**依存先の枝に**入って main に届かなかった (Issue も閉じなかった)。同じ枝から main へ出し直して回収した (#399 / #400、inbox #401)。`merge:auto` の積み重ね PR なら、依存先を待たずに CI が緑になった時点で依存先の枝にマージされるので、もっと悪い。

**決定**:

1. 積み重ね PR は **draft で開く** (`gh pr create --draft`)。draft の間は人はマージを押せず、自動マージも有効にできない。本文の冒頭に「依存先 #n のマージ後、実行係が base を main に付け替えて draft を外すまでマージしないでください」と書く。`merge:auto` のラベルは付けるが、`gh pr merge --auto` は付け替えのあとで打つ。
2. 実行係は毎周の手順 0 で、自分の open な PR のうち base が main 以外のものを見て、base の枝の PR がマージ済みなら **`gh pr edit --base main` → `gh pr ready` → (merge:auto なら) `gh pr merge --auto --merge`** の順で付け替える。`ready_for_review` で CI が base = main に対して走り直す (ci.yml の `types` に追加)。
3. CI の merge-gate は base が main 以外なら赤にして理由を出す (二次の防ぎ。base の枝に保護は無いので赤だけでは止まらないが、人の目に入る)。

**選ばなかった案**: GitHub の「Automatically delete head branches」(依存先のマージで枝が消え、GitHub が積み重ね PR の base を main に自動で付け替える) は、設定の変更が人の操作で、`dev` への直接マージの運用で枝が残る前提が崩れるので、人が望めば入れる (入れても 1〜3 と両立する)。merge queue は決定 9 のとおり Organization 移行後。

**影響**: `/next-task` 手順 0・1・4、`.github/workflows/ci.yml` (merge-gate の最初の step と `types`)。人は積み重ね PR を見ても draft が外れるまで待てばよい。
