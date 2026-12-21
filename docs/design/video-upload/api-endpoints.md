# video-upload サーバー API

**作成日**: 2026-12-08 (VU-1、Issue #128)
**関連**: [architecture.md](architecture.md) / [interfaces.ts](interfaces.ts)

すべて Nitro のサーバールート (`server/api/videos/**`)。本体で初めてのサーバー処理 (ADR-010 追補 2026-12-08)。
共通の規則:

- 最初に `serverSupabaseUser(event)` で利用者を取る (無ければ 401)。試合の Group のメンバーでなければ 403 (`is_member_of` と同じ判定を service role で行う)。
- その後にだけ `serverSupabaseServiceRole(event)` とバケットの鍵を使う。
- 応答は `{ data }` か `{ error: { code, message } }` (ADR-005 のエラー形式に合わせる)。エラーコードは i18n のキーにする (REQ-406)。
- 署名 URL は応答本文だけに入れ、ログに書かない (NFR-102)。

## アップロード

### POST /api/videos/uploads — 開始 (または再開・重複の検出)

リクエスト: `UploadInitRequest` (interfaces.ts)
```json
{
  "match_id": "uuid",
  "content_md5": "hex 32",
  "size_bytes": 1234567890,
  "file_name": "totsuka-mix.mp4",
  "meta": { "duration_ms": 2640000, "fps": 29.97, "width": 1280, "height": 720, "rotation": 0, "format": "mp4", "codec": "avc1" },
  "consent": { "version": "2026-12", "upload": true, "analyze": true, "delete_after_input": true, "learning_opt_in": true }
}
```
処理: メンバー確認 → 上限 (`maxBytes` / `maxDurationMs` / 形式) → 同意の 4 点が揃っているか (REQ-002) → 同じ試合の有効な原本があれば差し替え (REQ-107: 前の行を `replaced`、DVC 未登録なら削除候補) → 同じ md5 のオブジェクトがあれば `uploaded` で作る → 進行中の `uploading` があれば `ListParts` → 無ければ `CreateMultipartUpload`。
応答: `UploadInitResponse`
```json
{ "data": { "match_video_id": "uuid", "status": "uploading", "upload_id": "...", "part_size": 33554432, "uploaded_parts": [1, 2, 3] } }
```
`status = uploaded` のときは `upload_id` 無し (アップロード不要)。
エラー: `video.too_large` / `video.too_long` / `video.unsupported_format` / `video.consent_required` / `forbidden`。

### GET /api/videos/uploads/:id/parts?from=1&to=20 — パートの署名つき PUT URL

応答: `{ data: { parts: [{ part_number: 1, url: "https://...", expires_at: "..." }] } }`。有効 1 時間。`uploading` 以外は 409。

### POST /api/videos/uploads/:id/complete — 完了

リクエスト本文なし (改訂 2026-12-21、VU-3: パートの一覧は `ListParts` でサーバーが取る。再開したブラウザは前の回の ETag を持たないため)。処理: `ListParts` (数が合わなければ `video.parts_incomplete`) → `CompleteMultipartUpload` → `HeadObject` で `size_bytes` 照合 (違えば `video.size_mismatch` でオブジェクトと行を消す) → `status = uploaded`、`upload_id` を null、イベント `uploaded`。応答: `MatchVideo`。

### DELETE /api/videos/uploads/:id — 中止

`AbortMultipartUpload` して行を消す (利用者が取りやめた)。

## 台帳

### GET /api/videos/by-match/:matchId

試合の有効な原本 (無ければ `null`) と有効な hold、直近のイベント。SELECT は RLS でも読めるが、`delete_scheduled_at` などの導出 (REQ-203 の表示) をまとめて返す。応答: `MatchVideoView`。

### PATCH /api/videos/:id — 区間・校正・（再）評価

リクエスト: `MatchVideoPatch` (`first_serve_ms` / `match_end_ms` / `court_corners` のいずれか)。保存後に `evaluateReady` を呼び、`ready` になれば hold と `onVideoReady` (architecture §ready)。応答: `MatchVideo` (`status` が `ready` に変わったかで画面が分かる)。
`court_corners` は 4 点のピクセル座標と `frame_ms`、`out_of_frame[]` (EDGE-002)。`first_serve_ms` は 0 以上 `duration_ms` 未満、`match_end_ms` は `first_serve_ms` より後。

### GET /api/videos/:id/frame?ms=72000 — 校正用の静止画 🟡

ブラウザは `<video>` で原本を再生できない (署名 URL を利用者に渡さない方針) ので、校正の静止画はブラウザがローカルの File から `<video>` + `<canvas>` で切り出す (アップロードしたファイルがまだ手元にある前提)。サーバー側のフレーム抽出は REQ-405 (中身を解析しない) に抵触しないが、ffmpeg が要るので**作らない**。本ルートは無し (表の整合のため記載)。

### PATCH /api/videos/:id/learning-consent — 学習提供の同意の変更

リクエスト: `{ granted: boolean }`。`false` → `learning_consent_revoked_at`、`video_clear_hold(learning)`、DVC 登録済みなら `dvc_orphaned` イベント (運営者が版を直す)。`true` (再同意) → `learning_consent_at` を更新し `learning` を付け直す。

### DELETE /api/videos/:id — 利用者の削除要求 (REQ-010)

hold があっても直ちに `DeleteObject` (同じキーを参照する他の行が無ければ)、`status = deleted`、`delete_reason = user_request`、`deleted_by = user:<uid>`、イベント `deleted`。DVC 登録済みなら `dvc_orphaned` も。解析結果は触らない。

## 内部 (クライアントからは呼ばない)

### サーバー内の関数 (server/utils/video-storage.ts)

| 関数 | 呼ぶ側 | 内容 |
|---|---|---|
| `issueVideoReadUrl(matchVideoId, ttlSec?)` | video-analysis-job のジョブ起動 | `ready` のときだけ `GetObject` の署名 URL (12 時間) |
| `onVideoReady(matchVideoId)` | video-upload → video-analysis-job | フックの口。VAJ-2 が 1 段目のジョブ作成を登録する |
| `addHold / clearHold (match_video_id, kind, by, note?)` | ai-draft-loop の確認完了 (REQ-029 / 030)、`ready` | SQL 関数 `video_add_hold` / `video_clear_hold` の薄い包み |

### POST /api/internal/videos/purge — 物理削除 (Vercel Cron)

ヘッダ `x-cron-secret: <NUXT_CRON_SECRET>` が一致しなければ 401。`video_delete_candidates()` を回し、architecture §保持の理由と削除の手順で消す。応答: `{ data: { deleted: n, aborted_uploads: n, skipped_shared_key: n } }`。

### SQL 関数 (service role 専用、VU-2)

| 関数 | 用途 |
|---|---|
| `video_add_hold(p_match_video_id uuid, p_kind text, p_by text, p_note text default null)` | REQ-008。`delete_scheduled_at` を取り消す (EDGE-101) |
| `video_clear_hold(p_match_video_id uuid, p_kind text, p_by text, p_note text default null)` | REQ-008 / 103。残り 0 かつ DVC 未登録なら削除予定 (+7 日) |
| `video_register_dvc(p_match_video_id uuid, p_version text)` | REQ-105。badkichi-ai が service role で呼ぶ。`learning` を外す |
| `video_delete_candidates()` | REQ-102 / 103 / 104 / EDGE-103 の候補 (理由つき) |
| `video_storage_usage(p_group_id uuid default null)` | REQ-302。Group ごとの保管量と hold の内訳 (運営者。RLS で自 Group に絞られる) |
