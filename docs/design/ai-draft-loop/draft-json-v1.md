# 下書き JSON v1 — 推論側と本体の契約 (ai-draft-loop REQ-304)

**作成日**: 2026-12-06 (ADR-020-A3、Issue #102)
**実装**: 型と検査 `app/utils/ai-draft/draft-json.ts`、計画 `import-plan.ts`、適用 `import-apply.ts` (呼ぶのは video-analysis-job のジョブ完了処理)
**互換性**: 互換性の無い変更は `version` を上げる。追加の任意項目は同じ版のまま足せる。

## 1. 形

```json
{
  "version": 1,
  "batch_id": "job-2026-12-06-7f3a",
  "ai_model_version": "serve_clf60+hit_fuse@2026-11-05",
  "match_id": "4b7c...-uuid",
  "input_hash": "sha256:9c1e...",
  "predictions": [
    { "target_type": "rally", "target_id": "<rally uuid>", "field": "start_ms", "value": 155770, "score": 0.93 },
    { "target_type": "shot", "target_id": null, "anchor": { "rally_id": "<rally uuid>", "shot_number": 2 },
      "field": "timestamp_ms", "value": 157200, "score": 0.70 },
    { "target_type": "shot", "target_id": null, "anchor": { "rally_id": "<rally uuid>", "shot_number": 2 },
      "field": "shot_type", "value": { "top": "smash", "candidates": [ { "value": "smash", "score": 0.54 }, { "value": "drive", "score": 0.21 } ] }, "score": 0.54 },
    { "target_type": "rally_candidate", "target_id": "<candidate uuid>", "field": "start_ms", "value": 155770, "score": 0.93 },
    { "target_type": "rally_candidate", "target_id": "<same candidate uuid>", "field": "server_slot", "value": { "top": "nearR", "candidates": [{ "value": "nearR", "score": 0.95 }, { "value": "nearL", "score": 0.02 }] }, "score": 0.95 }
  ]
}
```

| 項目 | 意味 | 根拠 |
|---|---|---|
| `batch_id` | 推論バッチ / 解析ジョブの ID。**同じ batch_id を再び送っても何も増えない** (冪等)。DB の一意制約 `(batch_id, target_type, target_id, field)` と同じ鍵 | REQ-006 |
| `ai_model_version` | この予測を出したモデルの版。`matches.draft_model_version` に写す。shots の `ai_model_version` には人の確定で行ができるときに写す | REQ-001 / 004 / 009 |
| `match_id` | 取り込み先の試合 | |
| `input_hash` | 推論に使った入力 (動画の内容ハッシュ + 設定) のハッシュ。**同じ batch_id で input_hash が違えば取り込みを拒否** | EDGE-004 |
| `predictions[]` | 1 項目 1 行。同じ対象・同じ項目は 1 バッチに 1 行だけ (2 つ目は捨てる) | REQ-001 |

## 2. 対象 (`target_type` / `target_id` / `anchor`)

| target_type | target_id | 行が無いとき | 現在の値 |
|---|---|---|---|
| `rally` | 既存の rally の id (**必須**) | 取り込みでは作らない。ラリー行はラリー確認 (serve-start-assist REQ-007) が作る (2 段の流れ: 1 段目 = サーブ候補、2 段目 = ラリー区間が確定した後の打刻・打者・球種) | 人の確定で列に写す (下表) |
| `shot` | 既存の shot の id、または `null` + `anchor: { rally_id, shot_number }` | anchor の shot が無ければ本体は **`shot_candidate`** として置く (行は作らない。候補 ID は宛先から決定的)。ラリーの一括確認が shot 行を作って写す (REQ-005 / 008 / 026、改訂 2026-12-08) | 人の確定で列に写す |
| `rally_candidate` | 候補 ID (**必須**)。候補ファイルの `id`、無ければ変換側 (serve-start-assist `to-draft-json.ts`) が `batch_id` と候補の並び順から決定的に作り、1 候補の全項目に同じ ID を付ける (改訂 2026-12-08: null は検査で弾く) | 行は無い (ラリー確認が確定すると rally に写す、REQ-026) | 持たない (REQ-025) |

推論側は `shot_candidate` を意識しない。JSON では常に `shot` + `anchor` で送り、行の有無は本体が見る。

無い rally を指す予測はスキップし、件数を結果に返す (EDGE-001)。他の予測は取り込む。

## 3. 項目 (`field`) と値 (`value`) と現在の値の列

現在の値の列に写すのは**人の確定** (ADL-2 の RPC) で、取り込みは書かない (REQ-007 改訂 2026-12-08)。

| target | field | value の型 | 現在の値の列 (確定で写す先) |
|---|---|---|---|
| rally | `start_ms` | 整数 ms (動画先頭から) | `video_start_timestamp_ms` |
| rally | `end_ms` | 整数 ms | 列なし (予測としてだけ残す) |
| rally | `serving_team` | `"A"` / `"B"` | `serving_team` |
| rally | `server_player_id` | uuid | `server_player_id` |
| rally | `server_position` | `"left"` / `"right"` | `server_position` |
| rally | `end_reason` | `floor` / `net` / `not_over` / `body` / `service_fault` / `unknown` | `end_reason` |
| rally | `land` | `{ "x": 0.2, "y": 0.9 }` (正規化コート座標) | `land_x` / `land_y` |
| shot | `timestamp_ms` | 整数 ms | `annotated_timestamp_ms` (`annotated_timestamp_precision = 'approx'`) |
| shot | `hit_player_id` | uuid | `hit_player_id` |
| shot | `shot_type` | 球種の文字列、または `{ "top": 球種, "candidates": [{ value, score }, ...] }` | `shot_type` (top) |
| shot | `hit` | `{ "x", "y" }` | `hit_x` / `hit_y` |
| shot | `hit_slot` (補助項目、任意。2026-12-27 VAJ-4d #273) | スロットの文字列、または `{ "top": スロット, "candidates": [{ value, score }, ...] }` (`server_slot` と同じ形)。打者と見た画面のスロット | なし。**確認モードに出さず、人も確定しない** (予測の根拠として `ai_predictions` に残るだけ。`ai_draft_field_states` が除き、`ai_draft_apply_current_value` は何もしない。migration 20261227170000) |
| rally_candidate | `start_ms` | 整数 ms | なし |
| rally_candidate | `server_slot` | スロットの文字列、または `{ "top": スロット, "candidates": [{ value, score }, ...] }` (確率つき。改訂 2026-12-08) | なし |

- 球種のように候補を複数出す項目は、行を分けず `candidates` に入れる (1 バッチ 1 対象 1 項目 1 行)。`top` が現在の値になる。
- `score` は 0〜1 か `null` (不明)。
- 球種の値域は `app/types/shot-annotation.ts` の `SHOT_TYPES`。

## 4. 取り込みの規則 (本体側)

1. 形式の誤りは全部まとめて返し、1 件も取り込まない。
2. 同じ `batch_id` が既にあれば: `input_hash` が同じ → 何もしない (duplicate)、違う → 拒否 (hash_mismatch)。
3. 予測を追記する。anchor の shot が無ければ `shot_candidate` (候補 ID = 宛先から決定的、anchor を保持)、あれば `shot` でその行を指す。**rallies / shots の現在の値は書かない** (REQ-007 改訂 2026-12-08。現在の値は人の確定でだけ変わる)。
4. `matches`: 初回なら `draft_status = imported`、以後は `draft_model_version` と `draft_imported_at` だけ更新 (in_review / reviewed は変えない、REQ-030)。初回の取り込みでグループ内の順番が 5 の倍数なら `eval_holdout = true` (REQ-019 🟡)。
5. 結果: `{ status, predictions, skipped[], evalHoldout, draftStatus }`。

## 5. 送り方

- 入口は 1 つ: video-analysis-job のワーカーがこの JSON を返し、本体のジョブ完了処理 (サーバー側) が `applyImport` を service role で呼ぶ (REQ-004 / 005、VAJ-3 #138 / VAJ-4 #139)。運営が手で取り込む経路は作らない (作者決定 2026-12-08)。
- 候補ファイル (サーブ候補) は serve-start-assist の契約 (note.md §5) で、`rally_candidate` の予測として同じ経路に乗せる (SSA-1 #116)。
- 開発・検証では統合テスト (`tests/integration/ai-draft-loop/import.integration.test.ts`) が `applyImport` を直接呼ぶ。

## 6. 推論側へのお願い

- 1 バッチの中で同じ対象・同じ項目を 2 行出さない (2 つ目は捨てられる)。
- `batch_id` は再実行で変える。同じ入力の再送なら同じ `batch_id` と `input_hash` にする (冪等に効く)。
- rally の予測は、ラリー確認で作られた rally の id を使う (2 段目の入力 = 確定したラリー区間と id。video-analysis-job REQ-003)。
