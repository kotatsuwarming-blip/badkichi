# ai-draft-loop 要件定義書

**作成日**: 2026-11-23
**作業規模**: 大規模（テーブル 2 本 + 取り込み経路 + 確認画面の拡張 + 書き出し + 統計の未確認表示）
**改訂**: 2026-12-06 ADL-0 (#110、inbox #107): target_type に `rally_candidate` を追加し、確定時に新しい rally へ写す規則と、却下した候補を学習用書き出しの負例に含める規則を追補 (REQ-025〜027、EDGE-007)。同日 ADL-0b (#133、inbox #123): 試合単位の「確認完了」と video-upload の保持の理由 `correction` を外す信号を追補 (REQ-028〜031、EDGE-008 / 009)。同日 作者決定: **下書きの確認・訂正・確認完了は利用者 (グループのメンバー) が行う**。運営の代行は同じ画面を使う 1 利用者として扱う (BL-044 の前倒し、ADR-020 追補)
**位置づけ**: ADR-020「AI 先行入力への転換とループエンジニアリング」の最初の実装単位。
AI の下書き（予測）と人の確定（確認・訂正）を二層で記録し、人の確定だけが学習と評価に流れる土台を作る。
**依存単位**: shot-annotation（注釈スタジオと shots / rallies の注釈列。データモデルの土台）、
match-recording（ラリー・ショットの物理削除方針 REQ-110）、stats-dashboard / shot-stats（未確認の割合を出すチャート群）、
video-playback（確認画面の動画再生）。推論そのもの（`~/dev/badkichi-ai`）と動画の受け取り（video-intake、VID-0）は別単位。

## 概要

これまで人が 3 回のパス（決まり方 / 種別 / 打点）で入力していた注釈を、AI の下書きを人が確認・訂正する形に変える。
本単位が作るのは次の 5 つ。

1. **二層スキーマ**: `ai_predictions`（AI の出力、追記のみ）と `human_resolutions`（人の確認・訂正・却下、追記のみ）。
   shots / rallies の既存列は「現在の値」を持つだけにする。
2. **下書きの取り込み経路**: 推論バッチが出す JSON を `ai_predictions` に入れ、人の確定が無い項目だけ現在の値に反映する。
3. **確認画面**: 下書きを動画に重ねて表示し、ラリー単位の一括確認・一括却下、1 キー確定、項目ごとの訂正ができる。
   項目ごとに人が使った時間（`lead_time_ms`）を記録する。
4. **書き出し**: 学習用（人の確定がある項目）と評価用（評価専用の試合）を分けて書き出す。
5. **統計の未確認表示**: 人の確定が無い値で描かれた割合を各チャートに出す。

推論の実装、モデルの昇格、動画ファイルの受け取り、顧客自身による確認（BL-044）は含まない。

## 関連文書

- **決定の出典**: [ADR-020](../../decisions/020-ai-first-input-and-loop-engineering.md) §1（対象項目と確認画面の条件）、§2（二層スキーマ）、§3（評価セットと試合単位の分離）、§4（ループ）
- **設計根拠の調査**: [docs/research/loop-engineering/survey.md](../../research/loop-engineering/survey.md) §4-3（Label Studio の予測 / 注釈の二層）
- **ヒアリング記録**: [💬 interview-record.md](interview-record.md)（2026-11-13 〜 23 の決定の経緯）
- **ユーザストーリー**: [📖 user-stories.md](user-stories.md)
- **受け入れ基準**: [✅ acceptance-criteria.md](acceptance-criteria.md)
- **コンテキストノート**: [📝 note.md](note.md)（既存コードの接点、実装順、未決事項）
- **前例**: [shot-annotation/requirements.md](../shot-annotation/requirements.md)（注釈列、スタジオ 3 モード、REQ-301 `annotation_source`）
- **既存スキーマ**: `supabase/migrations/20260726120000_shot_annotation_add_annotation_columns.sql`（shots の `annotation_source` / `ai_model_version` / `ai_confidence`、rallies の `end_reason` / `land_x` / `land_y`）

## スコープ

### 含む

1. `ai_predictions` と `human_resolutions` の追加（additive migration、RLS）とそれを読む型・composable
2. 下書き JSON の取り込み（冪等、人の確定を上書きしない）と、試合ごとの下書き状態
3. 注釈スタジオに「確認モード」を追加（既存 3 モードは残す）
4. `lead_time_ms` の計測と、1 試合あたりの作業時間の集計（BL-020 の代替）
5. 学習用 / 評価用の書き出し（SQL 関数またはスクリプト）と、評価専用の試合の印
6. 統計チャートの「未確認 n / N」表示

### 前提（別単位）

- **ラリー確認（記録層）の確定が先**: ラリーの開始、サーブ打者、ポジション（左右）、結果（次のサーバーから得点者またはレットを導出）は `docs/spec/serve-start-assist/` の方式（仮称「ラリー確認」、旧ライブ記録の置き換え）で確認する。本単位のショット層の下書きは、記録層が確定したラリーに対してだけ出す（ADR-020 §1 原則、作者指摘 2026-11-23）。serve-start-assist の候補と確定を本単位の二層スキーマに載せる改訂は、INBOX-001 の仕分け後に行う。

### 含まない（スコープ外・別単位）

- 推論の実装、モデルの学習・評価・昇格（`~/dev/badkichi-ai`、ADR-020 §4 L1）
- 動画ファイルのアップロード・保管・解析ジョブ・同意（親 `docs/spec/video-upload-analysis/`、子 `video-upload` / `video-analysis-job`、PR #94）。再生は YouTube のまま（作者決定 2026-11-23）で、本単位は動画の再生方式を変えない
- ~~顧客自身による確認画面（BL-044）。本単位の確認画面は運営（グループのメンバー）が使う~~ → 2026-12-06 作者決定: 確認画面は**利用者（グループのメンバー）が使う**。運営の代行入力は同じ画面を使う 1 利用者として扱い、運営専用の確認画面は作らない。利用者向けの導線・説明・スマホ対応の要否は ADL-3 (#114) の設計で決める
- 既存 3 パス（決まり方 / 種別 / 打点）の廃止。下書きが揃うまで残す（ADR-020 §1）
- ライブ記録 UI の変更（ADR-017 §3 の聖域）

## 用語

| 用語 | 意味 |
|---|---|
| 予測（prediction） | AI が出した 1 項目の値。モデルの版と確信度を持つ。書き換えない |
| 確定（resolution） | 人が 1 項目に対して行った確認・訂正・却下。元の予測を参照する。書き換えない |
| 現在の値 | shots / rallies の既存列に入っている値。画面と統計が読むのはこれ。**人の確定でだけ変わる** (取り込みは書かない。改訂 2026-12-08) |
| 項目（field） | 予測・確定の単位。下表の値のいずれか |
| 下書き状態 | 項目ごとに導出する 3 状態: draft（予測のみ）/ confirmed / corrected。表には持たない |
| 評価専用の試合 | 人の確定を学習に使わず評価だけに使う試合（ADR-020 §3） |
| 候補（rally_candidate） | 解析ジョブが出したサーブ開始の候補。ラリー行がまだ無い段階の予測の対象で、人が「確定」すると rally 行が作られ、「却下」すると負例として残る（serve-start-assist REQ-001 / REQ-011。追補 2026-12-06） |
| 候補（shot_candidate） | 2 段目の解析が出した、まだ行の無いショットの予測の対象。宛先（どのラリーの何打目か）を `anchor` に持ち、候補 ID は宛先から決定的に作る。人がラリーを一括確認すると shot 行が作られ、「却下」すると負例として残る（作者決定 2026-12-08: ショット行もラリーと同じく人が確定してから作る） |
| 写し（carry-over） | 候補の予測を、確定で作られた rally / shot を target にして追記し直した予測行。確定（resolution）はこの写しを参照する |
| 確認完了（reviewed） | 利用者（グループのメンバー）が「この試合の確認を終えた」と明示した状態。試合の下書き状態の `reviewed`。原本の保持の理由 `correction` を外す起点で、作業時間の終点（REQ-028〜031。追補 2026-12-06） |

### 対象項目

| target | field | 現在の値の列 | 値の型 |
|---|---|---|---|
| rally | `start_ms` | `video_start_timestamp_ms` | integer（動画 ms） |
| rally | `end_ms` | 列なし（最終ショットの `annotated_timestamp_ms` で代替。取り込み時のショット行生成にのみ使う）。確認モードでは時刻の項目としてフレーム送りで訂正でき、値は `human_resolutions` にだけ残る（ADL-12 #323、2026-12-27） | integer |
| rally | `serving_team` / `server_player_id` / `server_position` | 同名列（いずれも NOT NULL。予測が欠ける場合の既定値は REQ-008）。人の訂正はここに対して行い、得点者の訂正を兼ねる | text / uuid / text |
| rally | `point_winner` | `point_winner`（**予測項目ではない**。次のラリーの `serving_team` / `server_player_id` の確定から rule-engine で導出。直前がレットなら導出不可。作者決定 2026-11-23） | text（導出） |
| rally | `end_reason` | `end_reason` | text |
| rally | `land_x` / `land_y` | `land_x` / `land_y` | real |
| rally_candidate | `start_ms` | 列なし（ラリー行が無い。確定で rally の `start_ms` に写す） | integer（動画 ms） |
| rally_candidate | `server_slot` | 列なし（画面の左右 nearL / nearR / farL / farR。確定で `camera_near_team` により rally の `serving_team` / `server_position` に変換して写す） | text |
| shot_candidate | `timestamp_ms` / `hit_player_id` / `shot_type` / `hit` | 列なし（shot 行が無い。ラリーの一括確認で shot 行を作り、同名の shot の項目に写す。追補 2026-12-08） | shot と同じ |
| shot | `timestamp_ms` | `annotated_timestamp_ms`（押下時刻 `video_timestamp_ms` は保持） | integer |
| shot | `hit_player_id` | `hit_player_id` | uuid |
| shot | `shot_type` | `shot_type` | text（16 種） |
| shot | `hit_x` / `hit_y` | `hit_x` / `hit_y` | real |

座標は x と y を 1 項目として扱う（訂正は必ず対で行う）。

## 機能要件（EARS記法）

### 二層スキーマ

- REQ-001: システムは、AI の出力を `ai_predictions` に **追記のみ**で保存しなければならない。列は id、match_id、target_type（shot / rally / rally_candidate / shot_candidate。追補 2026-12-06、shot_candidate は 2026-12-08）、target_id、field、value（jsonb）、ai_model_version、score（0 〜 1、null 可）、batch_id、input_hash、source_prediction_id（写しの元候補の予測。通常は null。追補 2026-12-06）、anchor（shot_candidate の宛先 `{ rally_id, shot_number }`。他は null。追補 2026-12-08）、created_at とする。UPDATE と DELETE は提供しない（試合の削除に伴う連鎖削除を除く）🔵 *ADR-020 §2*
- REQ-002: システムは、人の確定を `human_resolutions` に **追記のみ**で保存しなければならない。列は id、prediction_id（元予測。人が新規に入力した場合は null）、match_id、target_type、target_id、field、value（jsonb。却下のときは null）、kind（confirmed / corrected / rejected）、lead_time_ms（null 可）、user_id、created_at とする 🔵 *ADR-020 §2*
- REQ-003: システムは、ある項目の下書き状態を次の規則で導出しなければならない。最新の予測に対する確定が無ければ draft、kind = confirmed なら confirmed、kind = corrected なら corrected、kind = rejected なら現在の値は null で状態は rejected（人が見た点では corrected と同じ扱い。統計の未確認には数えない）。状態の列は持たない。**却下が意味を持つのは「存在の否定」だけ**（作者確認 2026-12-08）: 候補（rally_candidate = ここはサーブではない、shot_candidate = ここに打はない）は候補単位で全項目に rejected を書く。値の項目（サーバー・左右・球種・打者・時刻）は訂正だけで却下は出さない（球種が分からなければ `unknown` への訂正）。空でもよい項目（打点・落下点の座標）だけ、項目単位の却下で空に戻せる。rallies の NOT NULL 列への却下は拒む。rally_candidate の状態は、確定が無ければ draft（未判断）、写し先の rally があれば confirmed / corrected（写し先の確定に従う）、kind = rejected の確定があれば rejected とする 🔵 *ADR-020 §2「未変更 ≠ 正解」*
  - 追補（ADL-11 #320、2026-12-27）: 「最新の予測に対する確定」は、同じ対象・項目（target_type, target_id, field）に対する最新の判断を指し、判断が参照する予測の版（batch_id）は問わない。下書きを再実行して同じ対象・項目に新しい予測が追記されても、人の判断（確認・訂正・却下）は引き継がれ、未確認に戻らない。新しい予測の値が確定済みの値と違っても状態は人の判断のまま（画面は人が見た値を出す。新しい予測を人に見せ直すかは別の要件）🔵 *作者の報告 2026-12-27: 2 段目の再実行で訂正が消えた*
  - 追補 (2026-12-14、inbox #168、ADL-5 #177): `kind` に **`void`（無効）** を足す。人の判断を取り消したとき（serve-start-assist REQ-010 の取り消し）、取り消す判断と同じ対象・項目に `void` を追記する（値は null、`lead_time_ms` は 0）。追記のみの原則は保ち、UPDATE / DELETE は提供しない。状態の導出（REQ-003）は「最新の判断が `void` なら draft と同じ」、書き出し（REQ-020 / 021）は `void` の行と、その後に `void` された判断を含めない、統計の未確認（REQ-023）は draft として数え直す 🔵 *作者決定 2026-12-14（(a) 無効の種類を足す。(c) 取り消しを物理削除にする案は不採用）*
- REQ-004: システムは、確定が書かれたとき、同じ項目の現在の値（shots / rallies の列）を確定の値で更新しなければならない。`annotation_source` は下書き起点の行では `ai` のまま変えない（人が最初から入力した行は `human`）。`ai_model_version` / `ai_confidence` は採用中の予測のものを保持する 🔵 *ADR-020 §2*
- REQ-005: システムは、ラリー単位の一括確認を、そのラリーの shots / rallies の未確定の全項目に対する kind = confirmed の確定として記録しなければならない。そのラリーに shot_candidate（行の無いショットの予測）があれば、一括確認で shot 行を作り、候補の予測を新しい shot に写し（REQ-026）、写し先に確定を書く。候補に事前の訂正（kind = corrected）があればその値で行を作る。一括却下は、そのラリーの shot_candidate を候補単位で rejected にし（行は作らず負例として残す）、既存の shots / rallies の未確定の項目は空でもよい項目だけ rejected で null にする（NOT NULL 列は触らない） 🔵 *ADR-020 §1（ラリー単位の全却下）。shot_candidate と却下の範囲は作者決定 2026-12-08*
  - REQ-005 の例外（追補 2026-12-27、ADL-7 #296）: 確認モードでは、人がショット候補 1 つを「このショットは無い」（1 キー）、または「ここから後は無い」（同じラリーの以降の候補も同時）として候補単位で却下できる。却下は候補の全項目に kind = rejected を書き（負例、REQ-027 の label = no_shot）、その候補は一括確認で shot 行を作らない。既存の shot 行は対象にしない（行の削除は既存のパス） 🔵 *作者の報告 2026-12-27（inbox #292）: 6 打の下書きのうち 4 打目以降だけを消したい*

### ラリー候補（追補 2026-12-06、ADL-0 #110）

- REQ-025: システムは、解析ジョブが出したサーブ候補を `ai_predictions` に target_type = `rally_candidate` で保存しなければならない。target_id は候補 ID（**必須**。候補ファイル内で一意。候補ファイルに ID が無い場合は変換側 (serve-start-assist の取り込み) が batch_id と候補の並び順から決定的に生成し、1 候補の全項目に同じ ID を付ける。改訂 2026-12-08: 以前は下書き JSON で null を許していたが、行ごとに別 ID になる穴があったので必須にした）、field は `start_ms` と `server_slot`、ai_model_version は候補ファイルの生成モデル版、batch_id は解析ジョブ ID とする。rally_candidate は現在の値の列を持たず、統計の母数にも入らない 🔵 *serve-start-assist REQ-001（候補の取り込み）、ADR-020 §2。inbox #107*
- REQ-026: 人が候補を「サーブとして確定」して rally 行が作られたとき、システムは候補の `start_ms` / `server_slot` の予測を、新しい rally を target にした予測行として**追記**しなければならない（target_type = `rally`、target_id = 新しい rally の id、field は `start_ms` と、`server_slot` を `camera_near_team` で変換した `serving_team` / `server_position`。ai_model_version / score / batch_id は元候補と同じ、source_prediction_id = 元候補の予測 id）。確定（kind = confirmed / corrected）はこの写し先の予測を参照し、元の rally_candidate の予測行はそのまま残す。手動追加（候補が無い）の rally は写しを持たず、prediction_id = null の corrected だけを書く。shot_candidate も同じ: ラリーの一括確認で shot 行が作られたとき、候補の各項目の最新の予測を、新しい shot を target にした予測行として追記し（target_type = `shot`、field は同名、source_prediction_id = 元候補の予測 id）、確定はこの写し先を参照する（追補 2026-12-08） 🔵 *serve-start-assist REQ-011（確定で作られたラリーに写す）、REQ-002*
- REQ-027: 人が候補を「サーブではない」と判断した場合、システムは rally 行を作らず、元候補の予測を参照する kind = rejected の確定を `human_resolutions` に書かなければならない。学習用の書き出し（REQ-020）は、この却下された候補を**負例**（候補の時刻・スロット・score・版、label = not_serve）として含める。未判断（draft）の候補は含めない。「レット」の判断の扱いは serve-start-assist 側（REQ-004）に従い、本単位では rally への写し（REQ-026）として記録する。shot_candidate の却下（ラリーの一括却下、または候補単位の却下）も同様に shot 行を作らず負例（label = no_shot）として書き出す。値の項目の却下（空でもよい項目だけ、REQ-003）は label = wrong_value（予測は誤り、正解は無し）で書き出す（追補 2026-12-08） 🔵 *ADR-020 §2（却下も「人が見た」正例・負例）、inbox #107*

### 下書きの取り込み

- REQ-006: システムは、推論バッチが出す下書き JSON（batch_id、ai_model_version、match_id、predictions[]）を受け取り、`ai_predictions` に追記しなければならない。同じ batch_id の再取り込みは何も追加しない（冪等）🔵 *ADR-020 §4 L1「推論は 1 コマンド」*
- REQ-007（改訂 2026-12-08）: システムは、取り込んだ予測を `ai_predictions` に置くだけで、**rallies / shots の現在の値には書かない**。現在の値が変わるのは人の確定（REQ-004 / 005）のときだけとする。確認画面は予測を `ai_predictions` から読んで見せる 🔵 *作者決定 2026-12-08（ショットの行もラリーと同じく人が確定してから作る。精度の低い推論値を統計に混ぜない）。旧: 確定の無い項目だけ現在の値に反映*
- REQ-008（改訂 2026-12-08）: システムは、取り込みで rallies / shots の行を**生成しない**。rally 行はラリー確認（serve-start-assist REQ-007、rally_candidate の確定）が作り、shot 行はそのラリーの一括確認（REQ-005）が shot_candidate の予測から作る。取り込みは、宛先（`anchor { rally_id, shot_number }`）の shot 行が無い予測を target_type = `shot_candidate` として置き、候補 ID は宛先から決定的に作る（同じ宛先なら版をまたいで同じ候補）。宛先の shot 行が既にあれば target_type = `shot` でその行を指す。生成した shot 行は `annotation_source = 'ai'`、`input_source = 'ai'`、`ai_model_version` は確定時点の最新の予測の版とする 🔵 *作者決定 2026-12-08。旧: 取り込み時に rallies / shots を生成（2 段の流れで rallies は 2026-12-06 に、shots は 2026-12-08 に取り消し）*
- REQ-009: システムは、試合ごとに下書きの状態（none / imported / in_review / reviewed）と、採用中の ai_model_version、最終取り込み日時を保持し、試合一覧と確認画面で表示しなければならない。`reviewed` は REQ-028 の確認完了で、完了時刻 `draft_reviewed_at` と操作者を持つ（追補 2026-12-06。列は ADL-2 のマイグレーションで足す） 🟡 *運用上の必要から補完*

### 確認画面

- REQ-010: システムは、注釈スタジオに「確認モード」を追加し、ラリーごとに、動画の該当区間の再生と、そのラリーの全項目（ラリー属性とショット列）の現在の値・下書き状態・確信度を一画面で表示しなければならない 🔵 *ADR-020 §1「1 回の確認パス」、`analysis.md` §3-3*
- REQ-011: システムは、ラリー単位の一括確認を 1 キーで実行でき、実行後に次の未確認ラリーへ移動しなければならない 🔵 *ADR-020 §1（1 キーでの確定）*
- REQ-012: システムは、ラリー単位の一括却下を 1 操作で実行でき、却下後にそのラリーを既存の人手パスで入力し直せなければならない 🔵 *ADR-020 §1（直す方が速い UX の条件）*
- REQ-013: システムは、項目ごとの訂正を、種別と打者はキー、時刻はフレーム送り、座標はコート図またはドラッグで行え、訂正の確定は 1 操作としなければならない 🔵 *shot-annotation の既存操作に揃える*
- REQ-014: システムは、確信度の低い項目（閾値は設定値、初期 0.6）を視覚的に区別し、ラリー内でそこへ直接移動できなければならない 🟡 *精度の低い項目を人が見落とさないための補完*
- REQ-015: システムは、確認モードの操作を既存のキー配置と衝突させてはならない。キー一覧は画面内で参照できること 🔵 *shot-annotation REQ 群の方針*

### 作業時間の計測

- REQ-016: システムは、項目ごとの `lead_time_ms` を「その項目（またはラリー）が操作対象になってから確定が書かれるまで」の時間として計測し、確定と一緒に保存しなければならない。一括確認では、ラリーが操作対象になってからの時間をラリー属性の確定に記録し、ショットの確定には 0 を記録する 🔵 *ADR-020 §2（lead_time_ms が BL-020 を満たす）*
- REQ-017: システムは、60 秒を超える無操作を検出したとき、その区間を `lead_time_ms` に含めてはならない（休憩の除外）。閾値は設定値とする 🟡 *`analysis.md` §1 の計測方法（3 分以内の間隔だけ合計）に揃えつつ短くした*
- REQ-018: システムは、試合ごとの作業時間（`lead_time_ms` の合計、項目別・kind 別の内訳、確定した項目数）を読み取れる SQL 関数を提供しなければならない 🔵 *ADR-020 §4 L2 の信号*

### 確認完了（追補 2026-12-06、ADL-0b #133）

- REQ-028: システムは、試合の「確認完了」を**利用者（グループのメンバー）の明示操作**（「この試合の確認を完了する」）で記録しなければならない。操作できるのは試合のグループのメンバー全員とし、運営の代行も同じ操作で行う。完了で下書き状態を `reviewed` にし、完了時刻 `matches.draft_reviewed_at` と操作者を保存する。全項目に確定が付いた時点で自動的に完了にはせず、全項目に確定が付いたらシステムは完了の操作を**促す**。未確認の項目が残っていても完了でき、その項目は統計で「未確認」のまま扱う（REQ-023） 🔵 *作者確認 2026-12-06（明示操作・メンバー全員・促す条件は全確定、で OK）。inbox #123（判定は全確定か明示操作か）への答え。原本の削除（video-upload REQ-103）の起点になるので人の明示を正とし、全確定は促しに使う。ADR-020 §2「未変更 ≠ 正解」（見ていない項目を完了で正解にしない）*
- REQ-029: 確認完了が記録されたとき、システムは video-upload に対して保持の理由 `correction` を外す信号（サーバー側 API `clear_hold(match_video_id, 'correction', 'ai-draft-loop')`、video-upload REQ-008）を送らなければならない。試合に原本（`match_videos`）が無い場合は何もしない。信号の送信と結果は記録する 🔵 *video-upload REQ-008 / REQ-103、video-upload-analysis 契約 2（「確認完了」で `correction` が外れる）*
- REQ-030: 確認完了の後に新しい確定（訂正・却下・手動追加）が書かれた場合、システムは下書き状態を `in_review` に戻し、保持の理由 `correction` を付け直す信号（`add_hold`）を送らなければならない（video-upload EDGE-101: 猶予中なら削除を取り消す）。再度の確認完了で REQ-029 を繰り返す。完了と取り消しの履歴は追記で残す。予測の取り込みだけ（新しい版、REQ-101）では状態を変えない 🔵 *video-upload EDGE-101、REQ-101*
- REQ-031: 作業時間の集計（REQ-018）は、確認完了を試合の作業時間の**終点**とし、`lead_time_ms` の合計に加えて「最初の取り込み（`draft_imported_at`）から確認完了（`draft_reviewed_at`）までの経過」と、完了時点の確定した項目数・未確認の項目数を返さなければならない。確認完了前の試合は終点なし（進行中）として返す 🔵 *ADR-020 §4 L2（1 試合あたりの作業時間、BL-020）*

### 書き出し

- REQ-019: システムは、`matches` に評価専用の印（`eval_holdout`、boolean、既定 false）を持ち、下書きを初めて取り込む試合に対して「取り込み順で 5 試合に 1 試合」を自動で true にしなければならない。人は印を手で変えられる 🟡 *ADR-020 §3（試合単位の分離）。比率と自動付与の規則は仮*
  - 追補 (2026-12-14、inbox #170、ADL-6 #176): 自動で true にするのは、**学習提供に同意した原本（video-upload REQ-009、取り消していない）がある試合、または原本の無い試合**に限る。同意の無い原本が 1 本でもある試合は、順番に当たっても付けず、次の試合に送らない（評価セットの比率は多少下がってよい）。理由: 評価専用にできるのは学習提供に同意した試合だけ（video-upload REQ-106。`eval` の保持の理由を付けるトリガが例外を投げる）で、自動付与が取り込み全体を失敗させるため 🔵 *作者決定 2026-12-14。評価専用の選定を運営者の手動に変える案は不採用*
- REQ-020: システムは、学習用の書き出しとして、`eval_holdout = false` の試合の `human_resolutions` を元予測と結合し、項目・値・kind・ai_model_version・試合・ラリー・ショットの識別子を含む形で出力しなければならない。確定の無い予測は含めない。rally_candidate は、確定された候補（写し先の確定と元候補の値）と却下された候補（負例、REQ-027）を含め、未判断の候補は含めない。書き出しの関数は **service role（badkichi-ai 側の CLI）だけが呼べ、利用者（authenticated）には実行権限を与えない**（作者決定 2026-12-13: 利用者が教師データを取り出してモデルを模倣できる口を閉じる） 🔵 *ADR-020 §2「学習に使うのは human_resolutions のある項目だけ」*
  - 追補（2026-12-27、ADL-7 #296）: 確定後に論理削除された shot（`shots.deleted_at IS NOT NULL`）の判断は、学習用（REQ-020）・評価用（REQ-021）の書き出しに出さない（正例から外す。負例にはしない: 削除の理由が「無いショット」とは限らない） 🔵 *作者の報告 2026-12-27（inbox #292）: 全部確定してから削除すると消した打が正例のまま出ていた*
- REQ-021: システムは、評価用の書き出しとして、`eval_holdout = true` の試合の現在の値（人の確定があるものだけ）を、評価器が読む形（試合・ラリー・ショット識別子、項目、値）で出力しなければならない。実行権限は REQ-020 と同じく service role だけ 🔵 *ADR-020 §3*
- REQ-022: 書き出しは、原本 (映像) の学習利用の同意が無い試合を**映像を要する書き出し** (フレームや動画クリップを含むもの) から除外できる引数を持たなければならない。`human_resolutions` と数値特徴量だけの書き出しは同意の有無に関わらず全試合を含める (ADR-020 §2: 確認・訂正は既定で教師データ)。映像を含む書き出しは、対象の試合の原本を DVC に登録し (製品と同じバケットなのでバイトは動かない)、その版を video-upload に記録する (video-upload REQ-105 が `learning` を外す根拠)。同意の列は video-upload (REQ-009) で追加されるため、本単位では引数の口だけを用意する 🟡 *ADR-020 §2 / §3 / §6。除外の範囲を映像に限ると明記、DVC への登録の記録は 2026-11-25*

### 統計の未確認表示

- REQ-023（改訂 2026-12-08）: システムは、注釈を集計する各チャートに、その試合（群）の下書きのうち人の確定が無い（draft）項目と候補の数を「未確認 n 件（うちショット候補 m 本）」として表示しなければならない。集計に入るのは人の確定した現在の値だけなので（REQ-007）、未確認の値はチャートに混ざらず、母数の不足として見せる。既存の `stats_annotation_coverage` と同じ位置に出す 🔵 *ADR-020 §2。旧: 集計に使った値のうち draft の割合「未確認 n / N」*
- REQ-024: システムは、未確認の割合が設定値（初期 50%）を超えるチャートに注意表示を出さなければならない 🟡 *精度が低い間の誤読を防ぐための補完*

### 条件付き要件

- REQ-101: 新しい版の予測が取り込まれた場合、システムは予測だけを追記し、現在の値を変えてはならない（REQ-007 の再掲。確定の有無に関わらず取り込みは現在の値を書かない。改訂 2026-12-08）。shot_candidate は宛先から候補 ID を作るので、新しい版は同じ候補に積まれ、状態の導出（REQ-003）は最新の版を見る
- REQ-102: 人が却下したラリーに対して再度予測が取り込まれた場合、システムは却下を有効なまま保ち、現在の値を復活させてはならない。人がそのラリーの却下を取り消したときだけ最新の予測を反映する
- REQ-103: ショットが人手パスで削除された場合、そのショットの予測と確定は試合の削除と同じ連鎖規則で扱う（match-recording REQ-110 に整合）
- REQ-104: 下書きの無い試合（ライブ記録のみ）では、確認モードは「下書きがありません」と表示し、既存 3 モードはこれまでどおり動かなければならない
- REQ-105: 同じ項目に複数の利用者が確定を書いた場合、システムは両方の確定を保存し、現在の値は最後の確定とする

### 制約要件

- REQ-301: マイグレーションは additive のみとし、既存列の意味を変えてはならない（shot-annotation の方針を継続）
- REQ-302: `ai_predictions` と `human_resolutions` の RLS は既存の `is_member_of` に揃える。`ai_predictions` への INSERT は service role（推論バッチ）のみ、`human_resolutions` への INSERT はグループのメンバー
- REQ-303: 予測と確定の物理削除は、試合の削除に伴う連鎖以外では行わない
- REQ-304: 下書き JSON の形式は本単位と `~/dev/badkichi-ai` の間の契約として `docs/design/ai-draft-loop/` に版付きで置き、互換性の無い変更は版を上げる

## 非機能要件

- NFR-001: 確認モードでの訂正は 1 ショットあたり中央値 5 秒以内、ラリーの一括確認は 1 秒以内に完了できること。計測は `lead_time_ms` で行う 🔵 *ADR-020 §1 の受け入れ条件*
- NFR-002: 1 試合（720 打、112 ラリー）の取り込みは 10 秒以内に終わること
- NFR-003: 確認モードは既存スタジオと同じ端末（PC のブラウザ）で動作し、スマホは対象外（作者確認 2026-12-06: 確認を利用者が行う前提でも、当面は PC のみでよい。スマホ対応は需要が見えてから）

## Edgeケース

- EDGE-001: 予測の target_id が存在しないショットを指す（削除済み）→ 取り込み時にスキップし件数を報告する
- EDGE-002: 確認モードでブラウザのタブが非表示になった → 無操作として扱い、`lead_time_ms` から除外する（REQ-017）
- EDGE-003: score が null の予測 → 確信度表示は「不明」とし、REQ-014 の低確信度扱いにする
- EDGE-004: 同じ batch_id で中身が違う JSON → 取り込みを拒否し、input_hash の不一致を報告する
- EDGE-005: 1 ラリーの全項目が既に確定済みのときの一括確認 → 何も書かず次へ移動する
- EDGE-006: `eval_holdout` の自動付与で、グループ内の下書き試合が 5 未満 → 5 試合目まで付与されない（評価セットは当面 `~/dev/badkichi-ai` の固定セットで賄う）
- EDGE-008: 原本が既に削除されている、または `match_videos` が無い試合で確認完了した → `clear_hold` は送らず完了だけ記録する（REQ-029）。確認完了の後に原本が猶予を過ぎて削除され、その後に訂正が入った → `add_hold` は対象が無いので何もせず、再推論はできない旨を確認画面に示す（video-analysis-job REQ-203 の再アップロード案内へ）（追補 2026-12-06）
- EDGE-009: 確認完了の操作が二重に送られた → 2 回目は何もしない（冪等）。`reviewed` の試合に再度「完了」は無効、`in_review` に戻ってからだけ有効（追補 2026-12-06）
- EDGE-007: 解析を再実行して新しい候補ファイルが届いた → 既存の rally_candidate の予測と確定は消さず、新しい batch_id の候補として追記する（追記のみ）。古い候補の判断を引き継ぐかは serve-start-assist REQ-112（記録前は置き換え、記録後は確認のうえ判断を捨てる）に従う。却下済みの候補と同じ時刻の候補が再び来ても、本単位は却下を自動では適用しない（追補 2026-12-06）

## 受け入れ基準

[acceptance-criteria.md](acceptance-criteria.md) を参照。

## 信頼性レベル

- 🔵 ADR-020 または既存の要件・スキーマに根拠がある
- 🟡 ADR-020 の方針から妥当に補完した（値や規則は設計・運用で確定）
- 🔴 本文書に無し
