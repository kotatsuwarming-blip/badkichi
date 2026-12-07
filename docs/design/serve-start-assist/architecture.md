# serve-start-assist アーキテクチャ設計 (SSA-1 の範囲)

**作成日**: 2026-12-08 (SSA-1、Issue #116)。SSA-2 (提示・確定)、SSA-3 (抜けの検知)、SSA-4 (セット終了・再取り込み) の設計は各周で本書に足す
**関連要件定義**: [requirements.md](../../spec/serve-start-assist/requirements.md) / [note.md](../../spec/serve-start-assist/note.md)
**上位の決定**: ADR-020 §1 (ラリー確認がライブ記録を置き換える)、§2 (二層スキーマ)。ai-draft-loop の設計 ([architecture.md](../ai-draft-loop/architecture.md)) に乗る

**【信頼性レベル凡例】**: 🔵 要件・ADR・既存スキーマに根拠 / 🟡 設計で補完 / 🔴 推測

---

## 位置づけ 🔵

```
video-analysis-job 1 段目 ──候補ファイル v1──▶ importCandidates (サーバー内) ──▶ ai_predictions (rally_candidate: start_ms / server_slot)
                                                      └──────────────────────────▶ rally_candidate_imports (台帳: 付帯情報・件数・修正量)
ラリー確認の画面 (SSA-2) ◀── ai_draft_field_states + rally_candidate_imports ──┘
   └ 確定 → rally 行 + 写し (ai_draft_copy_prediction) + human_resolutions (ADL-2 の口)
```

- **候補の値は ai-draft-loop の表に、付帯情報は本単位の台帳に。** 候補の時刻とサーバーのスロットは「人が確認・訂正・却下する予測」なので `ai_predictions` (REQ-001)。tier・終了の参考値・検出の種別・枠は提示の都合で、確定の対象にしないので `rally_candidate_imports.candidates` (jsonb)。こうすると統計の「未確認」に tier が混ざらない。
- **入口はジョブ完了処理だけ。** 運営が手で候補ファイルを取り込む経路は作らない (作者決定 2026-12-08。video-analysis-job REQ-302 不採用、REQ-001 を改訂)。開発・検証は統合テストが `importCandidates` を直接呼ぶ。
- **候補 ID は 1 候補 1 つ。** ファイルの `id`、無ければ `batch_id` と候補の並び順から決定的に (`candidateId`)。下書き JSON の契約で `rally_candidate` の `target_id` を必須にした (以前は null 可で、行ごとに別 ID になる穴があった)。

## 単位の範囲 (SSA-1 〜 SSA-4) 🔵

| タスク | 内容 | 本書の節 |
|---|---|---|
| #116 SSA-1 (本周) | 候補ファイルの契約 v1、検査・正規化・変換・取り込み、台帳と修正量の RPC | 全体 |
| #117 SSA-2 | 候補の提示・確定・却下・レット、rule-engine 連携、rally 行の作成と写し、human_resolutions | 次の周で追記 |
| #118 SSA-3 | 抜けの検知 (3 つの網)、疑い区間での低しきい値候補、手動追加 | 同上 |
| #119 SSA-4 | セット終了、コートチェンジ、再取り込み (REQ-112)、ライブ記録との排他 | 同上 |

## 取り込み (SSA-1) 🔵

`app/utils/serve-assist/`:

| ファイル | 役割 | テスト |
|---|---|---|
| `candidate-file.ts` | 契約 v1 の型と検査 (版・形式。NFR-301) | 単体 |
| `normalize.ts` | EDGE-001 / 002 / 203 の正規化 (純関数)。時刻順、tier の付け直し、無視した件数 | 単体 (境界: ±1000 ms、6000 ms) |
| `to-draft-json.ts` | 下書き JSON v1 (`rally_candidate`) と付帯情報 (`CandidateMeta[]`) へ | 単体 |
| `offset.ts` | REQ-113 の長さの比較 (500 ms) と修正量 (純関数) | 単体 |
| `import-candidates.ts` | 上を束ねて `applyImport` → `rally_candidate_imports` に 1 行。service role で動く | 統合 (dev DB) |

## スキーマ (migration `20261208180000`) 🔵

`rally_candidate_imports`: `match_id`、`batch_id` (UNIQUE = ジョブ ID)、`file_version`、`ai_model_version`、`input_hash`、`source_duration_ms` / `source_fps` / `source_video_sha256`、`camera_near_team`、`counts` (normal / low / skipped[])、`candidates` (付帯情報 `[{ id, index, t_ms, tier, demoted_by, score, src, end_hint_ms, box }]`)、`offset_ms` / `offset_updated_at` / `offset_updated_by` (REQ-113)。
RLS: SELECT はメンバー (REQ-404)。INSERT は service role (ジョブ完了処理)。修正量は RPC `set_rally_candidate_offset(match_id, offset_ms)` (SECURITY DEFINER、中でメンバー確認) で試合の最新の取り込みに書く。
再実行 (REQ-112) は新しい `batch_id` の行が最新になる。前の候補の判断を捨てる処理は SSA-4。

## 提示側 (SSA-2 以降) が読むもの 🔵

- 候補の列: `ai_draft_field_states(match_id)` の `target_type = rally_candidate` (最新の版の `start_ms` / `server_slot` と状態) ⋈ 最新の `rally_candidate_imports.candidates` (tier / end_hint)。
- 最初の候補 = 利用者が入れた最初のサーブの時刻 (video-upload REQ-006、`match_videos.first_serve_ms`) に最も近い normal (REQ-114)。
- 再生時刻 = `toPlaybackMs(start_ms, offset_ms)`。`lengthAlignment(source_duration_ms, YouTube の長さ)` が aligned なら修正量を求めない。

## 採用しなかった選択肢

| 案 | 却下理由 |
|---|---|
| tier / end_hint を `ai_predictions` の field にする | 人が確定しない項目が永久に draft として残り、統計の「未確認」と作業時間の母数を汚す |
| 候補ファイルをそのまま Storage に置いて画面が読む | 版の検査・正規化・冪等が画面ごとに要る。DB に正規化して置けば RLS も 1 本 |
| 候補 ID を時刻から作る (再実行で同じ候補を同一視) | 再実行は時刻が少しずれる。REQ-112 は再実行で判断を捨てて置き換える方針なので同一視は不要 |
