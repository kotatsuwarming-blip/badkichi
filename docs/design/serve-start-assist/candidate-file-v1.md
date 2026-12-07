# サーブ候補ファイル v1 — 解析ジョブ (badkichi-ai) と本体の契約

**作成日**: 2026-12-08 (SSA-1、Issue #116)。serve-start-assist note.md §5 の案を確定
**実装**: 型と検査 `app/utils/serve-assist/candidate-file.ts`、正規化 `normalize.ts`、下書き JSON への変換 `to-draft-json.ts`、取り込み `import-candidates.ts`
**互換性**: 互換性の無い変更は `version` を上げる (未知の版は取り込みを拒否、NFR-301)。任意項目の追加は同じ版のまま

## 1. 形

```json
{
  "version": 1,
  "source": { "video_sha256": "...", "fps": 30, "duration_ms": 2658633, "generated_at": "2026-12-08T10:00:00Z", "model_version": "serve-v3" },
  "camera_near_team": "A",
  "candidates": [
    { "id": "0aaaaaaa-...", "t_ms": 155770, "tier": "normal", "score": 0.93, "src": "hit+clf",
      "server_slot": "nearR", "slot_probs": { "nearL": 0.02, "nearR": 0.95, "farL": 0.01, "farR": 0.02 },
      "box": [725, 327, 811, 577], "rally_end_hint_ms": 164250 },
    { "t_ms": 170100, "tier": "low", "score": 0.41, "src": "clf", "server_slot": "farL" }
  ]
}
```

| 項目 | 必須 | 意味 |
|---|---|---|
| `version` | ○ | 1 |
| `source.duration_ms` | ○ | ファイルの長さ。YouTube の長さと比べてずれ 0 とみなすか (REQ-113)、範囲外の候補の判定 (EDGE-001) に使う |
| `source.model_version` | △ | 候補を出したモデルの版 → `ai_predictions.ai_model_version`。無ければ取り込み側 (ジョブの台帳) が渡す |
| `source.fps` / `video_sha256` / `generated_at` | | 記録用 |
| `camera_near_team` | | 生成時点の手前チーム。セット設定の `camera_near_team` が正 (EDGE-106)。食い違いは提示側で警告 |
| `candidates[].id` | | 候補 ID (uuid)。無ければ本体が `batch_id` (ジョブ ID) と並び順から決定的に作る (ai-draft-loop REQ-025) |
| `candidates[].t_ms` | ○ | ファイル先頭からの ms |
| `candidates[].tier` | ○ | `normal` = 普段提示、`low` = 疑い区間でだけ提示 (SSA-3) |
| `candidates[].score` | ○ | 0〜1 |
| `candidates[].server_slot` | ○ | 画面の左右 `nearL / nearR / farL / farR`。チームへの変換は本体 (セット設定の `camera_near_team`) |
| `candidates[].slot_probs` | | スロットの確率。無ければ採用スロットに `score`、他は 0 |
| `candidates[].src` | | 生成元の種別 (診断用) |
| `candidates[].box` | | 検出した人物の枠 (ピクセル)。REQ-304 の選手対応の種 |
| `candidates[].rally_end_hint_ms` | | ラリー終了の参考値。提示の区間に使う |

選手名・ID は含めない (REQ-406)。

## 2. 本体側の取り込み (REQ-001)

1. 検査: 版が 1 でなければ中身を見ずに拒否。形式の誤りはまとめて返し、1 件も取り込まない。
2. 正規化 (`normalize.ts`、純関数): 範囲外 (負、`duration_ms` 超え) は無視して件数に残す (EDGE-001)。normal 同士で ±1 秒以内は score 最大だけ normal、他は low (EDGE-002、`demoted_by = fold`)。直前の normal から 6 秒未満の normal は low (EDGE-203、`demoted_by = min_gap`。提示では直前の**確定**サーブで再判定する)。
3. 下書き JSON v1 (ai-draft-loop REQ-304) へ: 1 候補 = `start_ms` (score = 候補の score) と `server_slot` (value = `{ top, candidates }`、score = top の確率) の 2 行、同じ候補 ID。`tier` / `rally_end_hint_ms` / `src` / `box` は予測ではなく付帯情報として `rally_candidate_imports.candidates` に置く (確定の対象にせず、統計の未確認にも数えない)。
4. `applyImport` (ai-draft-loop) で `ai_predictions` に追記 (同じ `batch_id` は冪等)、`rally_candidate_imports` に台帳 1 行。

## 3. 時刻合わせ (REQ-113)

- `lengthAlignment(fileDurationMs, youtubeDurationMs)`: 差が 500 ms 以内なら修正量 0。
- 超えるときは最初の候補で人がフレームを合わせ、`offsetFromAlignment(候補の ms, 合わせた再生 ms)` を `set_rally_candidate_offset(match_id, offset_ms)` (RPC、メンバーのみ) で記憶。以降の候補は `toPlaybackMs(候補の ms, offset_ms)`。やり直しは同じ RPC。
- 修正量は試合の最新の取り込み (`rally_candidate_imports` の `created_at` 最大) に付く。再実行で新しいファイルが来たら修正量は付け直す (REQ-112 と同じ扱い)。

## 4. 生成側 (badkichi-ai) へのお願い

- `serve_combine.py` (時刻) + `server_slot_clf.py` (スロット) + `rally_clusters.py` (終了の参考値) の出力をこの形にまとめる書き出しスクリプトを足す。解析ワーカー (video-analysis-job の 1 段目) はこのスクリプトを入口にする。
- `tier` は生成側の設定 (normal = 20〜21/23・余分 6〜14 の設定、low = 低しきい値) をそのまま書く。本体がさらに畳む。
- `id` を付けるなら uuid。付けなければ本体が作る。
