# 解析ワーカー契約 v1 — 本体 (Nuxt) と解析ワーカー (badkichi-ai) の間の契約

**作成日**: 2026-12-13 (VAJ-1、Issue #129)。実装は VAJ-3 (#138)、ワーカー側は badkichi-ai (#142)
**関連**: [architecture.md](architecture.md) / [interfaces.ts](interfaces.ts) / 候補ファイル v1 [../serve-start-assist/candidate-file-v1.md](../serve-start-assist/candidate-file-v1.md) / 下書き JSON v1 [../ai-draft-loop/draft-json-v1.md](../ai-draft-loop/draft-json-v1.md)
**互換性**: 互換性の無い変更は `contract_version` を上げる。任意項目の追加は同じ版のまま。出力ファイルはそれぞれ自分の `version` を持つ (候補 1、下書き 1、特徴量 1)

## 0. 原則 🔵

- ワーカーは **DB にもバケットの鍵にも触れない**。入力に含まれる期限つきの URL と、そのジョブにしか効かないトークンだけで動く (REQ-401 / NFR-102)。
- 選手名・個人を特定する情報は入力にも出力にも含めない。選手は `player_id` (uuid)、サーバーの位置はスロット (`nearL` …) とチーム (REQ-401)。
- 時刻は**元の動画の先頭からの ms**で返す。正規化 (1280 幅・30 fps・回転) はワーカーの中で済ませ、外に漏らさない (REQ-007)。
- ワーカーは 1 コマンド (`run_job input.json`) で完走する (ADR-020 §4 L1)。基盤 (Modal) はそれを関数として呼ぶだけ。

## 1. 入力 (`WorkerJobInput`) 🔵

```json
{
  "contract_version": 1,
  "job_id": "7f3a…-uuid",
  "match_id": "4b7c…-uuid",
  "stage": "serve",
  "video": {
    "url": "https://<r2>/files/md5/ab/…?X-Amz-…",
    "expires_at": "2026-12-13T21:00:00Z",
    "duration_ms": 2640000, "fps": 29.97, "width": 1280, "height": 720, "rotation": 0, "content_md5": "ab12…"
  },
  "court_corners": { "frame_ms": 72000, "points": [{"x":…,"y":…}, …4 点], "out_of_frame": [false, false, false, false] },
  "segment": { "from_ms": 67000, "to_ms": 2640000 },
  "segments": null,
  "camera_near_team": "A",
  "players": null,
  "features_from": null,
  "requested_outputs": ["candidates", "features"],
  "outputs": {
    "prefix": "analysis/7f3a…/",
    "put_urls": {
      "candidates": "https://…/analysis/7f3a…/candidates.json?X-Amz-…",
      "draft": null,
      "features_manifest": "https://…/analysis/7f3a…/features/manifest.json?…",
      "features_prefix_put": "https://…/analysis/7f3a…/features/{name}?…",
      "log": "https://…/analysis/7f3a…/log.txt?…"
    },
    "expires_at": "2026-12-13T21:00:00Z"
  },
  "callback": { "base_url": "https://badkichi.vercel.app/api/internal/analysis/jobs/7f3a…", "token": "<hmac>" },
  "limits": { "deadline_at": "2026-12-14T09:00:00Z", "progress_interval_sec": 30 }
}
```

| 項目 | 必須 | 意味 |
|---|---|---|
| `stage` | ○ | `serve` (1 段目: サーブ候補) / `shots` (2 段目: 打刻・打者・球種) |
| `match_id` | ○ | 取り込み先の試合 (2 段目の下書き JSON の `match_id` に写す。本体は自分のジョブの試合と一致するものだけ取り込む)。2026-12-22 追加 (任意項目の追加なので版は 1 のまま) |
| `video.url` | ○ | 原本の署名 GET URL (12 時間)。**最初に全部取得してローカルに置く** (期限内に取り切る) |
| `video.*` のメタデータ | ○ | video-upload の台帳の値。`rotation` に従って回す (REQ-007) |
| `court_corners` | ○ | 原本のピクセル座標 4 点 (手前左→手前右→奥右→奥左)。`out_of_frame` が true の点は延長線上の推定値 (video-upload EDGE-002) |
| `segment` | 1 段目で ○ | 解析する区間 (REQ-104)。`from_ms` = `first_serve_ms − 5000` (0 で切り詰め)、`to_ms` = `match_end_ms` か `duration_ms` |
| `segments[]` | 2 段目で ○ | 確定した rally の区間。`{ rally_id, from_ms, to_ms, serving_team?, server_slot?, slot_players? }`。`to_ms` は次の rally の `from_ms` か終了の参考値、最後は `+15000` を上限 🟡。`server_slot` (任意、2026-12-28 VAJ-4f #283) = サーバーの画面のスロット (`serving_team` + `server_position` を `camera_near_team` で画面に落としたもの。手前側が分からないラリーには付けない)。ワーカーは 2 段目でこのスロットに立つ人の手首の速さのピーク (+ 音の吸着) を 1 打目 (サーブ) の打刻にする。無ければ 1 打目 = `from_ms`。`slot_players` (任意、2026-12-27 VAJ-4d #273) = サーブ時点の画面のスロット → 選手 uuid `{ nearL, nearR, farL, farR }` (シングルスは 2 鍵)。サーバー = サーブ側の `server_position`、レシーバー = 対角線、相方は反対側。本体の rallies / set_player_positions から作り、4 人 (2 人) が揃わないラリーには付けない。ワーカーは無ければ打者 (`hit_player_id`) を出さない。`camera_near_team` (任意、2026-12-27 VAJ-4c #274) = そのラリーで手前側に映るチーム (rallies.camera_near_team、コートチェンジがあるのでラリーごと)。ワーカーは `slot_players` と組で、奇数打 = サーブ側・偶数打 = レシーブ側のスロットに打者の候補を絞る。無ければ打者を出さない |
| `camera_near_team` | | セット設定の手前チーム (スロット → チームの参考。出力はスロットのまま) |
| `players[]` | | `{ box: [x1,y1,x2,y2], player_id, team, position }`。最初のサーブ時点の 4 人の枠と選手の対応 (serve-start-assist REQ-304)。無ければ打者は `hit_player_id` を出さずスロットで返す |
| `features_from` | | 1 段目の特徴量のマニフェストの署名 GET URL (`manifest_url`) と、ファイル名ごとの署名 GET URL (`files`、`FEATURE_FILE_NAMES` の名前。2026-12-22 追加、任意)。あれば動画の再取得・再検出を省いてよい 🟡。2 段目はこの `pose.parquet` + `court.json` からラリーの終わりを推定する (VAJ-3c) |
| `requested_outputs[]` | ○ | `candidates` (1 段目) / `draft` (2 段目) / `features`。要求されたものは必ず出す (出せなければ `fail`) |
| `outputs.put_urls` | ○ | 成果物ごとの署名 PUT URL。`features_prefix_put` は `{name}` を置き換えて使うテンプレート 🟡 (実装で「名前の一覧を先に要求」に変える余地) |
| `callback` | ○ | 進捗・完了・失敗の送り先とトークン |
| `limits.deadline_at` | ○ | これを過ぎたら本体は時間切れにする。ワーカーも自分で止める |

## 2. 出力 🔵

ワーカーは成果物をバケットに PUT し、**完了コールバックにマニフェスト**を送る。本体はマニフェストを見て成果物を読む (sha256 を照合)。

| 成果物 | キー | 形式 | いつ |
|---|---|---|---|
| サーブ候補 | `analysis/<job_id>/candidates.json` | 候補ファイル v1 (`source.model_version` にワーカーのモデル版、`candidates[].id` は付けてよい) | 1 段目で `candidates` を要求 |
| 下書き JSON | `analysis/<job_id>/draft.json` | 下書き JSON v1。`batch_id = job_id`、`match_id`、`input_hash = sha256(content_md5 + segments)`。対象は `segments` の rally だけ: `shot_candidate` (anchor = {rally_id, shot_number}: timestamp_ms / hit_player_id / shot_type / hit) と `rally` の `end_ms` 等 | 2 段目で `draft` を要求 |
| 特徴量 | `analysis/<job_id>/features/manifest.json` + `features/<name>.parquet` | §3 | `features` を要求 |
| ログ | `analysis/<job_id>/log.txt` | テキスト。選手名・URL を書かない | 常に |

### マニフェスト (`AnalysisOutputManifest`、完了コールバックの本文)

```json
{
  "contract_version": 1,
  "job_id": "7f3a…",
  "worker_version": "badkichi-ai@2026-12-13+serve-v3",
  "duration_sec": 3120,
  "gpu_sec": 2900,
  "files": {
    "candidates": { "key": "analysis/7f3a…/candidates.json", "sha256": "…", "bytes": 48213, "version": 1, "counts": { "normal": 42, "low": 61 } },
    "draft": null,
    "features": { "key": "analysis/7f3a…/features/manifest.json", "sha256": "…", "bytes": 1200, "version": 1 },
    "log": { "key": "analysis/7f3a…/log.txt", "sha256": "…", "bytes": 9000 }
  },
  "normalized": { "width": 1280, "height": 720, "fps": 30 },
  "warnings": ["camera_moved_at_ms:2395000"]
}
```

## 3. 特徴量 v1 🔵 (REQ-004: 原本が消えても人の確認・訂正と組にして学習に使う)

`features/manifest.json`:

```json
{
  "version": 1,
  "job_id": "7f3a…",
  "video": { "content_md5": "ab12…", "duration_ms": 2640000, "normalized_fps": 30 },
  "segment": { "from_ms": 67000, "to_ms": 2640000 },
  "extractors": {
    "pose": { "name": "yolo11n-pose", "version": "8.3.x", "license": "AGPL-3.0" },
    "shuttle": { "name": "TrackNetV3", "version": "…", "license": "MIT" },
    "court": { "name": "homography-from-corners", "version": "1" },
    "audio_onset": { "name": "librosa.onset", "version": "0.10" }
  },
  "tables": [
    { "name": "pose", "key": "analysis/7f3a…/features/pose.parquet", "rows": 79200, "columns": ["t_ms", "track_id", "kp_x[17]", "kp_y[17]", "kp_conf[17]", "box"] },
    { "name": "shuttle", "key": "…/shuttle.parquet", "rows": 79200, "columns": ["t_ms", "x", "y", "visible", "conf"] },
    { "name": "court", "key": "…/court.json", "columns": ["H (3×3)", "frame_ms"] },
    { "name": "audio_onsets", "key": "…/audio_onsets.parquet", "rows": 1800, "columns": ["t_ms", "strength"] },
    { "name": "tracks", "key": "…/tracks.parquet", "rows": 79200, "columns": ["t_ms", "frame", "det", "track_id", "slot_at_serve"] }
  ]
}
```

- `tracks.parquet` (任意、2026-12-27 VAJ-4d #273): ラリー内の追跡番号とサーブ時点のスロット。`pose.parquet` への結合鍵は `frame + det`。打者の下書き (hitter-draft.md §3-2) の根拠。
- 列は**広く**: 使う予定の無いものも含めて保存する (後から足せない)。選手名は無く、`track_id` は動画内の追跡番号。`players` が入力にあれば `track_id → player_id` の対応表 `identity.parquet` を足す (HANDOFF B-1)。
- 形式は Parquet (列指向、pandas / polars で読める)。小さい表は JSON でよい。
- ライセンス (REQ-403): `extractors[].license` に書く。AGPL のものを含む版は運営者の一覧で見えるようにする。

## 4. コールバック 🔵

すべて `POST`、`Authorization: Bearer <callback.token>`、`Content-Type: application/json`。本体は `job_id` からトークンを再計算して照合し、`status = running` でなければ 409 を返す (ワーカーはそこで止める)。

| パス | 本文 | 頻度 | 本体の処理 |
|---|---|---|---|
| `/progress` | `{ "processed_ms": 1230000, "phase": "analyze" }` (`phase` は任意: `download` = 動画の取得、`prepare` = 正規化、`analyze` = 解析。2026-12-23 追加、VAJ-5b) | 30 秒に 1 回以上 (`limits.progress_interval_sec`)。段階が変わるときは即時に 1 回 | `progress_ms` を更新。`phase` があれば `analysis_jobs.phase` も更新 |
| `/complete` | マニフェスト | 1 回 | 版の検査 → 成果物の読み込みと照合 → 取り込み → `done`。二重に来たら 409 |
| `/fail` | `{ "error_kind": "video_unreadable" \| "calibration_missing" \| "internal" \| "contract_mismatch", "detail": "…" }` | 1 回 | `failed`。`detail` は運営者にだけ見せる |
| `/renew-urls` 🟡 | `{}` | 必要時 | 新しい PUT URL を返す (処理が 12 時間を超えたとき)。VAJ-3 で必要になれば実装 |

本体からワーカーへの停止は基盤の API (`cancelJob(provider_call_id)`) で行う。ワーカーは `limits.deadline_at` を自分でも見て止まる。

## 5. 版と失敗の扱い 🔵

- ワーカーは `contract_version` が自分の知らない値なら、何もせず `/fail { contract_mismatch }`。
- 本体はマニフェストの `contract_version` と各ファイルの `version` が知らない値なら `failed (contract_mismatch)` にして運営者に知らせる (EDGE-204)。
- 候補 0 件 (REQ-105) は失敗ではない。`candidates.json` を `candidates: []` で出し、マニフェストの `counts.normal = 0`。本体は `done` にして撮影条件の案内を出す。

## 6. ワーカー側 (badkichi-ai) へのお願い

- 入口は `python -m badkichi_worker.run_job input.json` の 1 コマンド。中で `serve_combine.py` (時刻) + `server_slot_clf.py` (スロット) + `rally_clusters.py` (終了の参考値) を束ね、候補ファイル v1 を書く。2 段目は区間ごとに打刻・打者・球種 (HANDOFF §9-10 以降) を下書き JSON v1 で。
- 進捗は処理した区間の末尾 (`processed_ms`) を 30 秒ごとに。完了前に全成果物の PUT を終え、sha256 を計算してマニフェストに入れる。
- ログに URL・トークン・選手名を書かない。
- Modal の関数の上限時間は `limits.deadline_at − now` に合わせて本体が渡す (`timeout=` 引数)。
- 最初の試料は戸塚 (1280×720 30 fps、44 分) と南区 (縦向き・横から、候補 0 件になる例)。CI の統合テストはワーカーを呼ばず、フェイクが成果物を PUT してコールバックを叩く。
