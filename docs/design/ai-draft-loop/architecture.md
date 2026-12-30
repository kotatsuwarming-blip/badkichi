# ai-draft-loop アーキテクチャ設計

**作成日**: 2026-12-06 (ADL-1、Issue #112)
**関連要件定義**: [requirements.md](../../spec/ai-draft-loop/requirements.md) / [note.md](../../spec/ai-draft-loop/note.md)
**上位の決定**: ADR-020 §1 〜 §4 (AI 先行入力、二層スキーマ、固定評価セット、4 層のループ)

**【信頼性レベル凡例】**:
- 🔵 要件定義 (EARS)・ADR-020・既存スキーマ・Label Studio の調査 (survey §4-3) に根拠がある
- 🟡 上記から妥当に補完した (値や規則は実装・運用で確定)
- 🔴 出典のない推測

---

## システム概要 🔵

ai-draft-loop は、AI の下書き (予測) と人の確定 (確認・訂正・却下) を**二層で追記のみ**で記録し、
人の確定だけが学習と評価に流れる土台を作る単位。shots / rallies の既存列は「現在の値」として残し、
履歴は二層から復元する (ADR-020 §2)。

- **予測 `ai_predictions`**: 推論バッチ (`~/dev/badkichi-ai`、将来は video-analysis-job のワーカー) が
  出した 1 項目の値。書き換えない。
- **確定 `human_resolutions`**: 人が 1 項目に対して行った confirmed / corrected / rejected。元予測を参照する。書き換えない。
- **現在の値**: shots / rallies の既存列。画面と統計が読むのはこれ。確定が書かれたときだけ更新する (REQ-004)。
- **試合の印**: `matches.eval_holdout` (評価専用、ADR-020 §3) と下書きの状態 (`draft_status` ほか、REQ-009)。

データエンジニア向けの構造: **CDC (変更データキャプチャ) のログ 2 本 + 現在値のスナップショット**。
予測ログと確定ログは追記だけ、shots / rallies は最新値のマテリアライズ。学習データは「確定ログ ⋈ 予測ログ」で
再構成でき (REQ-020)、評価セットは `eval_holdout` の試合単位で分ける (学習と評価が混ざらない)。

## 単位の範囲 (ADL-1 〜 ADL-4 と A3) 🔵

| Issue | 範囲 | 本設計の節 |
|---|---|---|
| #112 ADL-1 | マイグレーション (2 表 + matches 列) と RLS、型再生成、AC-001 | §スキーマ、§RLS |
| #113 ADL-2 | 状態導出・作業時間集計・書き出しの SQL 関数と純関数 (REQ-003 / 018 / 020 / 021) | §導出と書き出し |
| #102 A3 | 下書き JSON の取り込み経路 (REQ-006 〜 008、REQ-304 の契約 v1) | §取り込み |
| #114 ADL-3 | 確認モード (REQ-010 〜 017) | §確認モード (概略のみ、UI 設計は ADL-3 で) |
| #115 ADL-4 | 統計の未確認表示 (REQ-023 / 024) | §統計 |

本書は ADL-1 の実装に必要な範囲を 🔵 で確定し、後続の節は後続タスクが埋める前提で枝だけ置く。

## アーキテクチャパターン 🔵

- **パターン**: Supabase (Postgres + RLS + PostgREST) に二層テーブルを追加し、導出は SQL 関数、画面は Nuxt の
  既存注釈スタジオに「確認モード」を足す。新しいサーバーは置かない。
- **理由**: 既存の全単位がこの形 (RLS + RPC + composable)。予測の INSERT だけが service role (推論バッチ) で、
  他は既存の `is_member_of` に揃う (REQ-302)。

## スキーマ 🔵

DDL は [database-schema.sql](database-schema.sql) (= `supabase/migrations/20261206120000_ai_draft_loop_two_layer_schema.sql`)。

### ai_predictions

| 列 | 型 | 根拠 |
|---|---|---|
| id | uuid PK | |
| match_id | uuid NOT NULL → matches ON DELETE CASCADE | REQ-303 (連鎖以外で消えない) |
| target_type | text CHECK shot / rally / rally_candidate / shot_candidate | REQ-001、REQ-025 (追補)、shot_candidate は REQ-008 改訂 2026-12-08 (migration `20261208150000`) |
| target_id | uuid | shot.id / rally.id / 候補 ID (shot_candidate は anchor から決定的) |
| anchor | jsonb (shot_candidate だけ非 null) | `{ rally_id, shot_number }`。一括確認が shot 行を作る宛先 (REQ-005 / 008) |
| field | text | 対象項目表の名前 |
| value | jsonb NOT NULL | 項目ごとに型が違う (note 未決事項 → jsonb を採用) |
| ai_model_version | text NOT NULL | REQ-001 |
| score | real 0〜1 null 可 | EDGE-003 |
| batch_id | text NOT NULL | REQ-006 (冪等)、解析ジョブ ID |
| input_hash | text | EDGE-004 |
| source_prediction_id | uuid → ai_predictions | REQ-026 (写しの元候補) |
| created_at | timestamptz | |

一意制約 `(batch_id, target_type, target_id, field)`: 同じバッチの同じ対象・項目は 1 行。取り込みの冪等性 (REQ-006) を
DB 側でも担保する (取り込みは `ON CONFLICT DO NOTHING` で書ける)。写し (REQ-026) は target が rally に変わるので候補の行と衝突しない。
再解析は新しい batch_id なので衝突しない。**推論側への制約**: 1 つの下書き JSON の中で同じ対象・同じ項目を 2 行出せない。
球種のように候補を複数出す項目 (ADR-020 §1、候補に正解 86.8%) は、行を分けるのではなく value の jsonb に
`{"top": "smash", "candidates": [{"value": "smash", "score": 0.54}, ...]}` のように入れる (A3 の draft-json-v1 で形を確定)。

**候補 ID の決め方** 🟡: 候補ファイル v1 に `id` (UUID) を足す方針 (#129 / #116 にコメント済み)。無い場合は
`uuid_generate_v5(batch_id の名前空間, index)` 相当を取り込み側 (A3) で決定的に作る。DB は uuid を受けるだけ。
shot_candidate の候補 ID は宛先 (`rally_id` + `shot_number`) から決定的に作る (`shotCandidateId`)。同じ宛先なら版 (batch) をまたいで同じ候補を指すので、状態の導出がそのまま効く。

### human_resolutions

| 列 | 型 | 根拠 |
|---|---|---|
| id | uuid PK | |
| prediction_id | uuid → ai_predictions、null 可 | REQ-002 (人が最初から入力した値は null) |
| match_id | uuid NOT NULL → matches ON DELETE CASCADE | 試合単位の集計 (REQ-018) と RLS の結合先 |
| target_type / target_id / field | 同上 | |
| value | jsonb、rejected のとき null | REQ-002。CHECK で kind と整合させる |
| kind | text CHECK confirmed / corrected / rejected / **void** (追補 2026-12-14、ADL-5 #177: 取り消し = 無効。値は null。最新が void なら draft と同じ) | REQ-002 / 003 追補 |
| lead_time_ms | integer ≥ 0 null 可 | REQ-016 |
| user_id | uuid NOT NULL、既定 auth.uid()、**FK なし** | 🔵 作者決定 2026-12-06: 退会しても id を消さず確定 (学習データ) をそのまま残す。正しさは INSERT 時の RLS (user_id = auth.uid()) で担保 |
| created_at | timestamptz | |

`match_id` を持たせるのは、RLS を `matches.group_id` の 1 段で書くためと、作業時間の集計 (REQ-018) を結合なしで
行うため。prediction_id からも辿れるが、prediction_id は null になり得る。

### matches の追加列

| 列 | 型 | 根拠 |
|---|---|---|
| eval_holdout | boolean NOT NULL DEFAULT false | REQ-019。自動付与 (5 試合に 1) は取り込み側 (ADL-2 / A3) |
| draft_status | text CHECK none / imported / in_review / reviewed、既定 none | 🟡 REQ-009 |
| draft_model_version | text | REQ-009 (採用中の版) |
| draft_imported_at | timestamptz | REQ-009 |

既存の `shots.annotation_source / ai_model_version / ai_confidence` は「採用中の予測を写した値」として残す (REQ-004)。

## RLS 🔵

| 表 | SELECT | INSERT | UPDATE / DELETE |
|---|---|---|---|
| ai_predictions | メンバー (match → group の `is_member_of`) | **ポリシー無し** = service role だけ (RLS バイパス) | ポリシー無し = 拒否 |
| human_resolutions | メンバー | メンバー、かつ `user_id = auth.uid()` | ポリシー無し = 拒否 |

RLS 有効テーブルで該当ポリシーが無い操作は拒否される (match-recording の DELETE ポリシー追加時に確認済みの前提)。
「追記のみ」(REQ-001 / 002 / 303) は、アプリの約束ではなく RLS で担保する。service role は RLS を通らないので、
推論バッチと試合削除の連鎖だけが例外になる。

## 導出と書き出し (ADL-2 #113、実装済み) 🔵

migration `20261206150000_ai_draft_loop_derive_resolve_export.sql` + `20261208160000_ai_draft_loop_confirm_creates_shots.sql` (改訂 2026-12-08: 一括確認で shot 行を作る、却下の範囲、label) + `20261208170000_ai_draft_loop_copy_prediction_definer.sql` (写しの関数) + `20261208190000_ai_draft_loop_confirm_idempotent.sql` (写し先に確定があれば書かない = 2 回目は 0 件)。`ai_draft_copy_prediction` 以外はすべて SECURITY INVOKER (RLS で自 Group に絞られる。service role は全件)。`20261213100000_ai_draft_loop_export_service_role_only.sql` (作者決定 2026-12-13): `export_*` 2 本の EXECUTE を authenticated / anon から REVOKE し service_role だけに。利用者が自グループの教師データを取り出せる口を閉じる (モデルの模倣を防ぐ)。

| 関数 | 要件 | 中身 |
|---|---|---|
| `ai_draft_field_states(match_id)` | REQ-003 | 項目ごとの最新の予測と、同じ対象・項目に対する最新の人の判断。**判断は予測の版 (batch) をまたいで引き継ぐ** (ADL-11 #320、migration 20261227230000。下書きの再実行で未確認に戻らない。新しい予測の値が確定済みの値と違っても状態は人の判断のまま、resolved_value は人が見た値)。state = draft / confirmed / corrected / rejected |
| `ai_draft_apply_current_value(target_type, target_id, field, value)` | REQ-004 / 003 | 項目 → 列の対応を 1 か所で持つ。value null (却下) は列を null に。rallies の NOT NULL 列 (serving_team / server_player_id / server_position) への却下は例外で拒む (値の項目は訂正だけ)。候補 (rally_candidate / shot_candidate) は現在の値を持たない |
| `resolve_ai_drafts(match_id, items jsonb)` | REQ-002 / 004 | 確定を 1 項目ずつ追記し現在の値を更新。user_id は auth.uid() (RLS で本人名義) |
| `ai_draft_copy_prediction(source_prediction_id, target_type, target_id, field?, value?)` | REQ-026 | 候補 (rally_candidate / shot_candidate) の予測を rally / shot に写す唯一の口。**SECURITY DEFINER** (ai_predictions は利用者に INSERT を許していないため)。関数の中で、写し元が同じ試合の候補であること・呼び出し元が試合の Group のメンバー (または service role) であることを確認。同じ鍵があればその id を返す (冪等)。SSA-2 の rally への写しもこれを使う |
| `confirm_rally_drafts(rally_id, lead_time_ms)` | REQ-005 / 016 / 026 / 008 | (1) そのラリーの shot_candidate ごとに shot 行を作り (`input_source` / `annotation_source` = ai)、候補の各項目の最新の予測を新しい shot に写し (source_prediction_id = 元候補)、写し先に確定 (draft → confirmed、事前の訂正 → corrected、項目単位の却下は値を入れない)。候補単位で却下済みなら行を作らない。(2) ラリー属性と既存ショットの draft に confirmed。lead_time はラリー属性に渡された値、ショットに 0。全部確定済みなら 0 (EDGE-005) |
| `reject_rally_drafts(rally_id, lead_time_ms)` | REQ-005 / 003 | そのラリーの shot_candidate を候補単位で rejected (行は作らない、負例)。ラリー属性と既存ショットは空でもよい項目の draft だけ rejected で null。NOT NULL 列は触らない |
| `ai_draft_work_time(match_id)` | REQ-018 / 031 | lead_time の合計、項目別・kind 別、確定数・未確認数、取り込み→確認完了の経過 |
| `export_training_resolutions(match_ids, exclude_no_video_consent)` | REQ-020 / 022 / 027 | eval_holdout = false の確定 ⋈ 元予測。label: rally_candidate の却下 = not_serve、shot_candidate の却下 = no_shot (rally_id は anchor から)、値の項目の却下 = wrong_value、確認・訂正 = null。同意の引数は受けるだけ (列は video-upload #130 が足す)。**呼べるのは service_role だけ** (利用者は 42501) |
| `stats_draft_unconfirmed(match_id?, group_id?, match_ids?)` | REQ-023 / 024 | (ADL-4 #115、2026-12-13) 統計チャートに出す未確認の件数: 行のある項目の draft、ショット候補、サーブ候補、人が見た項目数。`stats_annotation_coverage` と同じスコープ引数。画面は `useDraftUnconfirmed` + `StatsUnconfirmedBadge` (注釈率バッジの隣、50% 超で注意) |
| `export_eval_current_values(match_ids)` | REQ-021 | eval_holdout = true の試合の、**最新の判断が**却下・無効以外の項目の現在の値。**呼べるのは service_role だけ** |

**無効 (void、ADL-5 #177、`20261214120000_ai_draft_loop_void_resolution.sql`)**: ラリー確認の取り消し (`undoServe`) は、候補の 2 項目と rally への写し 3 項目の判断に `void` を追記してから行を消す (手動追加は rally 3 項目、prediction_id null)。`resolve_ai_drafts` は void で現在の値を触らない。`ai_draft_field_states` は最新が void なら draft (判断の列は null) → 候補は再提示され、統計の未確認に戻る。`export_training_resolutions` は void の行と「その後に void された判断」を除く (同じ対象・項目・prediction_id で後に void があるもの)。void のあとに再確定すれば新しい判断だけが出る。

TS 側の純関数: `app/utils/ai-draft/derive.ts` (同じ規則の導出、統計の未確認カウント REQ-023 用)、`lead-time.ts` (REQ-016 / 017 / EDGE-002: 60 秒超の無操作とタブ非表示を除く)。
`eval_holdout` の自動付与 (REQ-019) は取り込み側 `applyImport` (A3 #102) にある。
確認完了 (REQ-028〜030) の列 `matches.draft_reviewed_at` と履歴表 `match_review_events` (追記のみ、RLS はメンバー) も本 migration で足した。操作 (完了・取り消し・hold の信号) は ADL-3 #114。

## 取り込み (A3 #102 で実装) 🔵

下書き JSON v1 (REQ-304) の契約は [draft-json-v1.md](draft-json-v1.md) (A3 #102 で作成)。
取り込みの入口は **video-analysis-job のジョブ完了処理 (サーバー側、VAJ-3 #138 / VAJ-4 #139) だけ**で、そこから `applyImport` (`app/utils/ai-draft/import-apply.ts`) を service role で呼ぶ。
運営が手で取り込む経路 (CLI・管理 API) は作らない (作者決定 2026-12-08: 動画のアップロードから推論・取り込み・確認への誘導まで利用者から見て全自動にし、運営が入る隙間を無くす)。
サーバー側で service role を使うことは ADR-010 D2 の改訂が要る (VAJ-1 #129 の設計で扱う)。A3 の時点では `applyImport` を統合テストから直接呼んで検証する。
計画は純関数 `planImport` (`import-plan.ts`、単体テスト) に寄せ、DB への適用は薄く保つ。
**取り込みは予測を置くだけで、rallies / shots の現在の値も行も作らない** (REQ-007 / 008 改訂 2026-12-08: 作者決定「ショットの行もラリーと同じく人が確定してから作る」)。
(1) batch_id の重複を見て冪等に (一意制約 + upsert ignoreDuplicates)、(2) anchor の shot があれば `shot` でその行を指し、無ければ `shot_candidate` (候補 ID = 宛先から決定的、anchor を保持)、
(3) 初回の取り込みでグループ内 5 試合に 1 の `eval_holdout` 付与 (REQ-019)、(4) 初回は `draft_status = imported`、以後は版・日時だけ更新 (REQ-009 / 030)。
shot 行の生成と候補の写しはラリーの一括確認 `confirm_rally_drafts` (ADL-2 #113) が行う。

## 確認モード (ADL-3) / 統計 (ADL-4)

既存の `annotate.vue` に 4 つ目のモードを足す。UI 設計は ADL-3 の `ui-design.md`。 2 段構え (段 1 ラリー → 段 2 時刻だけ → 作り直し → 段 3 球種、作者決定 2026-12-30) は ADL-21 の [two-pass-confirm.md](two-pass-confirm.md) (REQ-036〜041)。統計は `stats_annotation_coverage`
と同じ位置に未確認割合を出す。本書では範囲の確認のみ。

## 技術的制約と運用 🔵

- マイグレーションは additive のみ、既存マイグレーションは未改変 (REQ-301、CI の migration-integrity)。
- 適用は CI: `dev` へ push → migrate-dev、`main` → migrate-prd。ローカルから `db push` はしない。
- 型 `app/types/supabase.ts` は gen-types CI が同じブランチへ commit-back する。手で編集しない。
- 統合テストは dev DB に対して CI の `integration-test` ジョブで走る (secret はシェル env / CI Secrets のみ)。
  本単位のテストは自 Group と他 Group の 2 つを作り、RLS の境界 (AC-001) を確かめる。

## 採用しなかった選択肢

| 案 | 却下理由 |
|---|---|
| shots の項目ごとに draft / confirmed / corrected の 3 状態列を持つ | 当初案。履歴が残らず、版の切り替えで確定が失われる。Label Studio の二層 (survey §4-3) を採用 (ADR-020 §2) |
| 予測を shots に直接 UPDATE し、`shot_corrections` に訂正だけ残す (ADR-017 §5) | 「確認した」正例が残らない (未変更 ≠ 正解)。二層に置き換える |
| human_resolutions.user_id に auth.users への FK (SET NULL / CASCADE) | SET NULL は退会で誰の確定か分からなくなり、CASCADE は確定ごと消え、無指定は退会できなくなる。FK を張らず id を残す (作者決定 2026-12-06) |
| value を型別の列にする | 項目ごとに型が違い列が増える。jsonb 1 列にし、型は interfaces.ts で縛る |
