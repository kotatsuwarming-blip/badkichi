# ai-draft-loop コンテキストノート

## 既存コードの接点

- 注釈スタジオ: `app/pages/groups/[id]/matches/[matchId]/annotate.vue`（3 モードの切り替え。確認モードはここに 4 つ目として足す）
- 注釈の純関数: `app/utils/annotation/derive.ts`（`decisiveShotIndex` / `deriveInOut`）、`app/utils/annotation/offset.ts`
- 注釈列: `supabase/migrations/20260726120000_shot_annotation_add_annotation_columns.sql`。`annotation_source` の値域は `human` / `ai` のまま使う。`input_source`（タイミングの入力元）に AI 由来の値を足すかは設計で決める（REQ-008）
- rallies の列（`app/types/supabase.ts` で確認済み）: `video_start_timestamp_ms`（null 可）、`serving_team` / `server_player_id` / `receiver_player_id` / `server_position`（NOT NULL）、`point_winner`、`end_reason`、`land_x` / `land_y`、`camera_near_team`、`deleted_at`（論理削除）。終了時刻の列は無く、最終ショットの時刻で代替する。NOT NULL 列の既定値は REQ-008
- shots の列: `video_timestamp_ms`（押下）、`annotated_timestamp_ms` / `annotated_timestamp_precision`、`hit_player_id`、`shot_type`、`hand`、`hit_x` / `hit_y`、`annotation_source` / `ai_model_version` / `ai_confidence`、`input_source`（NOT NULL）、`deleted_at`
- 統計の母数表示: `stats_annotation_coverage`（`20260805150000_shot_stats_read_functions.sql`）。未確認表示は同じ関数群に列を足す形が自然
- 型の再生成は CI の gen-types（`project_gen_types_automation`）。ローカルで `pnpm db:types` は不要
- 動画再生: video-playback（ローカル再選択方式 A）。確認モードは既存のプレイヤーをそのまま使う

## 推論側との契約

- 下書き JSON の形式は `docs/design/ai-draft-loop/draft-json-v1.md`（設計で作成）に置く。`~/dev/badkichi-ai` の出力スクリプトはこれに合わせる
- 項目名（field）は requirements.md の対象項目表の名前を正とする
- `input_hash` は推論に使った入力（動画の内容ハッシュ + 設定）から推論側が計算する

## 実装順（案）

1. マイグレーション（2 表、`matches.eval_holdout`、下書き状態の列）と RLS、型再生成
2. 状態導出と書き出しの純関数 + SQL 関数（unit / integration で固められる部分）
3. 取り込み経路（適用の関数。入口は video-analysis-job のジョブ完了処理）。ADR-020-A3 と重なるので、A3 は本単位の設計を前提に進める
4. 確認モード（画面）
5. 統計の未確認表示

1 〜 2 は動画も推論結果も無くても進む。3 以降は `~/dev/badkichi-ai` の下書き JSON が 1 試合分あると検証しやすい（戸塚の映像から作れる）。

## ラリー候補との接点（追補 2026-12-06、ADL-0 #110）

- 候補ファイル（serve-start-assist note.md §5）には候補 ID の欄が無い。REQ-025 は「無ければ batch_id と並び順から決定的に生成」としたが、形式の確定時（VAJ-1 / SSA-1 の設計）に `id` を足す方が単純 → inbox に起票。
- `server_slot` は画面の左右で届く。チームへの変換（`camera_near_team`、コートチェンジで反転）は serve-start-assist 側の責務で、本単位は変換後の値を rally の予測として受け取る（REQ-026）。
- 写し（REQ-026）を予測行として追記するのは、確定（resolution）が常に「現在の値の列を持つ target」の予測を参照するようにして、REQ-003 の状態導出と REQ-004 の現在の値の更新を rally_candidate で分岐させないため。
- 負例（REQ-027）は `~/dev/badkichi-ai` のサーブ分類器（serve_clf）の再学習に使う。候補の時刻・スロット・score・版が揃えば、動画が無くても特徴量（video-analysis-job REQ-004）と結べる。

## 確認完了との接点（追補 2026-12-06、ADL-0b #133）

- 保持の理由の API（`add_hold` / `clear_hold`）は video-upload がサーバー側だけに提供する（video-upload note.md §2）。本単位はそれを本体のサーバールート（service role）から呼ぶ。試合と原本の対応（`match_videos.match_id`）も video-upload の表を読む。
- 完了・取り消しの履歴は追記のみで持つ（例: `match_review_events`: match_id, kind = reviewed / reopened, user_id, created_at）。`matches.draft_status` / `draft_reviewed_at` はその最新を写した現在の値。列と表は ADL-2 のマイグレーションで足す。
- 「促す」条件（REQ-028）の初期値は「全 ai_predictions に human_resolutions が付いた」。未確認が少数残っていても促すか（しきい値）は運用で決める。
- 作業時間の終点（REQ-031）は L2 の信号。`/refill-queue` が「1 試合あたりの作業時間」を読めるのは、確認完了した試合が溜まってから。

## 取り込みの読み替え → 改訂（A3 #102、2026-12-06 / 2026-12-08）

- 2026-12-06: REQ-008「ラリーとショットの行が無い試合に rallies / shots を生成」は、2 段の流れ (video-analysis-job 方針 3) が決まったので **shots だけ生成し rallies は生成しない**と読み替えた。
- 2026-12-08 作者決定: **ショットの行もラリーと同じく人が確定してから作る**。理由: ラリーと規則を揃える、精度の低い推論値 (球種 5〜6 割) を人の値と同じ表に混ぜない、「統計に出るのは人が確認した値だけ」と一言で説明できる。REQ-007 / 008 / 023 / 026 を改訂。
  - 取り込みは予測を置くだけ。行の無いショットは `shot_candidate` (anchor = 宛先、候補 ID は宛先から決定的)。
  - shot 行の生成と写しはラリーの一括確認 (ADL-2 `confirm_rally_drafts`)。候補に事前の訂正があればその値で作る。
  - 統計は人の確定した値だけを読み、未確認は件数で出す (REQ-023)。ADR-020 §2 の「統計で未確認の割合を出す」はこの形に改める。
  - REQ-007 の「確定のある項目を上書きしない」保護は、取り込みが現在の値を書かなくなったので不要になった。
- 2026-12-08 作者確認 (却下の意味): 却下は「存在の否定」だけ。候補 (サーブではない / 打はない) は候補単位、値の項目 (サーバー・左右・球種・打者・時刻) は訂正だけ、空でもよい座標だけ項目単位で却下できる (REQ-003 / 005 / 027)。

## 未決事項（設計で決める）

- value を jsonb にするか、型別の列にするか。本書は jsonb（項目ごとに型が違うため）
- `eval_holdout` の自動付与の比率（5 試合に 1）と、グループをまたいで数えるか
- 無操作の閾値（60 秒）とタブ非表示の扱い
- ~~取り込みの入口（CLI で service role を使うか、管理者だけが叩ける API にするか）~~ → 2026-12-06 (A3 #102) は CLI にしたが、**2026-12-08 作者決定で取り消し**: 運営が手で取り込む経路 (CLI・管理 API) は作らない。入口は video-analysis-job のジョブ完了処理 (サーバー側) だけで、そこが `applyImport` を呼ぶ。利用者から見て、アップロード → 推論 → 結果が入る → 確認を促される、まで全自動 (video-analysis-job REQ-001 / 002 / 005 / 107 / 301)。契約は `docs/design/ai-draft-loop/draft-json-v1.md`。サーバー側の service role 利用は ADR-010 D2 の改訂が要る (VAJ-1 #129)
- 一括確認のショットに `lead_time_ms = 0` を入れる扱い（ラリー属性に全時間を寄せる）で集計がずれないか
- rally_candidate の候補 ID の形式（候補ファイルに `id` を足すか、batch_id + 並び順から生成するか。REQ-025）
- 確認完了を促す条件のしきい値（全確定か、未確認 n 件以下か。REQ-028）と、`reviewed` の試合の確認画面での見せ方（読み取り専用にするか）
- `deleted_at`（論理削除）のショット・ラリーに紐づく予測・確定の扱い（REQ-103 は連鎖削除と書いたが、実態は論理削除。設計で整合させる）

## 関連

- ADR-020 §1 〜 §4、ADR-017 §5（`shot_corrections` は本単位の二層に置き換え）
- `docs/research/loop-engineering/survey.md` §4-3（Label Studio のデータモデル）
- バックログ BL-020（作業時間の自動計測。本単位の `lead_time_ms` で代替）、BL-034（確認と訂正の画面。本単位の確認モードが該当）
