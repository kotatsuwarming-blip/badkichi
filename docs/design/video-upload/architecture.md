# video-upload アーキテクチャ設計

**作成日**: 2026-12-08 (VU-1、Issue #128、`/next-task`)
**関連要件定義**: [requirements.md](../../spec/video-upload/requirements.md) / [note.md](../../spec/video-upload/note.md) / [acceptance-criteria.md](../../spec/video-upload/acceptance-criteria.md)
**親**: [video-upload-analysis](../../spec/video-upload-analysis/requirements.md) (契約 1: `ready` と署名 URL、契約 2: 保持の理由)
**上位の決定**: ADR-020 §6 (解析用アップロードのみ、保管先は 1 つ、映像の学習利用は既定オン)、ADR-013 §6、ADR-010 (本設計で D2 を改訂)

**【信頼性レベル凡例】**:
- 🔵 要件定義 (EARS)・ADR・既存スキーマ・公式ドキュメントに根拠がある
- 🟡 上記から妥当に補完した (値や方式は実装・運用で確定。「人が判断すること」に列挙)
- 🔴 出典のない推測

---

## システム概要 🔵

video-upload は、利用者が試合の動画ファイルを **解析専用に**アップロードし、同意・メタデータ・コート校正・試合区間を揃えて
**「解析に使える状態 (`ready`)」** にする単位。動画の中身は見ない (REQ-405)。原本は S3 互換バケット 1 つに置き、
**保持の理由 (hold)** が無くなったら猶予の後に消す。同じバケットが badkichi-ai の DVC リモートなので、学習用の登録は
バイトを動かさない (ADR-020 §6)。

データエンジニア向けの構造: **オブジェクトストア (バイト) + 台帳 (Postgres) + 追記ログ (監査)**。
バイトは内容ハッシュをキーにした不変オブジェクト、台帳 `match_videos` は現在の状態、`match_video_holds` と
`match_video_events` が「なぜ残っているか・何が起きたか」の履歴。削除の判断は台帳だけで下せる (バケットを走査しない)。

## 単位の範囲 (VU-1 〜 VU-5) 🔵

| タスク | 内容 | 本設計の節 |
|---|---|---|
| #128 VU-1 | 本設計 (バケット・台帳・hold API・署名 URL・再開可能アップロード・DVC 登録) | 全体 |
| #130 VU-2 | `match_videos` / `match_video_holds` / `match_video_events` のマイグレーション、hold の SQL 関数、RLS、削除記録 | §スキーマ、§保持の理由 |
| #134 VU-3 | アップロード画面 (同意の 4 点・ハッシュ・再開可能アップロード・メタデータ・区間・校正・撮影の仕方・上限) | §アップロードの流れ、§クライアント |
| #135 VU-4 | 校正の再利用と入力、`ready` の状態遷移、署名 URL の発行 | §ready、§署名 URL |
| #136 VU-5 | 原本の保持と削除 (猶予・放置上限・DVC 登録・eval・学習同意の取り消し・運営者の使用量) | §保持の理由、§削除 |

## アーキテクチャパターン 🔵

- **本体 (Nuxt) に初めてサーバー処理 (`server/api/**`) を持つ。** 署名 URL の発行・マルチパートの開始と完了・hold の付け外しは、
  バケットの秘密鍵と service role を使うのでブラウザからは行えない (REQ-401 / NFR-103)。ADR-010 D2「MVP では server route を作らない」は
  本設計で改訂する ([ADR-010 追補](../../decisions/010-supabase-ssr-csr-boundary.md))。規則: すべてのサーバールートは
  `serverSupabaseUser(event)` で利用者を取り、試合の Group のメンバーであることを **先に** 確かめてから service role を使う。
- **バイトはブラウザからバケットへ直接。** 本体のサーバーは動画を経由しない (Vercel の関数は本体サイズと実行時間に上限がある)。
  サーバーは「どこに・どう上げるか」(署名つきのパート URL) を渡すだけ。
- **オブジェクトは不変、台帳が真。** キーは内容ハッシュ。差し替え (REQ-107) は新しいオブジェクト + 台帳の行の切り替え。
  削除は台帳の判断 → オブジェクトの削除 → 台帳に記録、の順。

### コンポーネント構成

| 層 | 役割 | 技術 |
|---|---|---|
| ブラウザ (VU-3) | ファイル選択、md5 の計算、メタデータの読み取り、パートの並列 PUT、進捗、同意、校正、区間 | Nuxt UI、`hash-wasm` (md5 ストリーミング)、`mediainfo.js` (WASM。fps・回転・コーデック)、`<video>` (静止画の取得) |
| サーバー (`server/api/videos/**`、VU-3 〜 5) | マルチパートの開始・パート URL・完了、`ready` の判定、署名 URL の発行、削除、同意の更新、purge | Nitro、`@aws-sdk/client-s3` + `@aws-sdk/s3-request-presigner`、`serverSupabaseServiceRole` |
| DB (VU-2) | 台帳 `match_videos`、履歴 `match_video_holds` / `match_video_events`、hold の関数、RLS | Supabase Postgres |
| バケット | 原本。製品と badkichi-ai の DVC リモートで共有 | Cloudflare R2 (S3 互換、下記) |
| 消費側 | `ready` を受けてジョブを作る (video-analysis-job)、hold を付け外す (serve-start-assist / ai-draft-loop)、DVC に登録する (badkichi-ai) | サーバー内の関数呼び出し / SQL 関数 |

## バケットの選択 🟡 (人が判断すること 1)

| 候補 | 単価 (保管 1 GB・月) | 取り出し (egress) | 再開可能アップロード | 認証・RLS | DVC リモート | 所見 |
|---|---|---|---|---|---|---|
| **Cloudflare R2** (推奨) | 約 $0.015 (10 GB/月まで無料) | **無料** | S3 マルチパート (署名つきパート URL)。TUS は無い | 無し (本体の署名 URL で守る) | `s3://` + `endpointurl` で可 | ワーカーが GB 単位で何度も取り出すので egress 無料が効く。無料枠で運営者の試用 (数本) が収まる |
| Backblaze B2 | 約 $0.006 | 保管量の 3 倍/月まで無料、超過 $0.01/GB | S3 マルチパート | 無し | 可 | 最安。egress の上限が気になるのは 100 試合超えてから |
| Supabase Storage (S3 互換 API) | Pro 込み 100 GB、超過 $0.021 | $0.09/GB | **TUS 組み込み** | **RLS・認証が組み込み** | S3 互換で可 (制約あり) | 実装が最も少ないが Free は 1 GB、Pro ($25/月) 前提。egress が高く、ワーカーの取り出しで費用が膨らむ |

決定: **R2**。理由は (1) egress 無料 (解析ワーカーが原本を何度も読む)、(2) 無料枠で最初の運営者の試用が収まる、(3) DVC が S3 互換で素直に繋がる、
(4) 1 ベンダー増えるが Supabase の Pro 契約は不要。B2 は 100 試合を超えて単価が効き始めたら移る候補 (キーの形は同じなので移行はオブジェクトのコピーだけ)。
Supabase Storage の TUS は魅力だが、ワーカーの取り出し費用と Free の 1 GB で外した。環境ごとにバケットを分ける: `badkichi-videos-dev` / `badkichi-videos-prd` (feedback_naming_prd)。

秘密鍵は Vercel の Encrypted env だけに置く (feedback_strict_secret_policy。`.env.*` には書かない):
`NUXT_VIDEO_S3_ENDPOINT` / `NUXT_VIDEO_S3_BUCKET` / `NUXT_VIDEO_S3_ACCESS_KEY_ID` / `NUXT_VIDEO_S3_SECRET_ACCESS_KEY` / `NUXT_CRON_SECRET`。
統合テストは dev のバケットを CI Secrets で使う。

## オブジェクトのキー = DVC のキャッシュの形 🔵 (作者「最初から DVC に置けないか」)

```
files/md5/<md5 の先頭 2 桁>/<md5 の残り 30 桁>
```

- DVC 3 のリモートキャッシュと同じ配置。badkichi-ai 側は **`.dvc` ファイルに md5 と size を書くだけ**で登録が終わり、`dvc pull` でそのまま取れる (複製も移動も無い)。
- 内容ハッシュなので同じ中身は 1 つしか無い (REQ-401)。2 つの試合が同じファイルを上げたら台帳の行が 2 つで、オブジェクトは 1 つ。物理削除は「このキーを参照する未削除の行が他に無い」ことも条件に入れる。
- 拡張子は持たない (DVC と同じ)。形式は台帳の `format` に持つ。
- md5 はブラウザで計算する (`hash-wasm`、ストリーミング。1 GB で数秒〜十数秒、進捗を見せる)。サーバーはマルチパート完了後に `HeadObject` で大きさだけ照合する (マルチパートの ETag は md5 ではないので中身の検証はしない 🟡。DVC 側が `dvc pull` 時に検証する)。
- アップロード中は同じキーに直接マルチパートで書く (R2 のマルチパートは完了まで見えない)。完了前に同じ md5 が別の行から来たら、進行中の uploadId を共有する (再開 REQ-101 と同じ経路)。

## スキーマ (VU-2) 🔵

DDL は [database-schema.sql](database-schema.sql)。要点:

### `match_videos` (台帳、1 試合に有効な行は 1 つ)

| 列 | 型 | 根拠 |
|---|---|---|
| id, match_id → matches | uuid | REQ-001 |
| storage_key | text | 上のキー。`files/md5/..` |
| content_md5, size_bytes | text, bigint | REQ-004 (DVC の登録に使う) |
| duration_ms, fps, width, height, rotation, format, codec | メタデータ | REQ-004。`rotation` は 0 / 90 / 180 / 270 |
| first_serve_ms (NOT NULL で ready), match_end_ms (null 可) | integer | REQ-006 |
| court_corners | jsonb | REQ-005。原本のピクセル座標 4 点 `{ frame_ms, points: [{x,y} ×4: 手前左→手前右→奥右→奥左], out_of_frame: [bool ×4] }`。video-tap-annotation の校正 (YouTube 再生面の正規化座標、セット単位) とは座標系が違うので別に持つ。EDGE-002 の画面外の点は `out_of_frame = true` で座標は延長線上の推定値 |
| consent_at, consent_terms | timestamptz, jsonb | REQ-002。`{ version, upload, analyze, delete_after_input, learning_default_on, learning_opt_in }` |
| learning_consent_at, learning_consent_revoked_at | timestamptz | REQ-009 / REQ-108 |
| dvc_registered_at, dvc_version | timestamptz, text | REQ-105 (badkichi-ai が書く。git のコミット or タグ) |
| status | text | `hashing` 以外の状態: `uploading` / `uploaded` / `ready` / `deleted`。`ready` の判定は §ready |
| upload_id, upload_part_size, upload_expires_at | text, integer, timestamptz | 再開可能アップロード (S3 マルチパート)。完了で null。`upload_expires_at` を過ぎたら `AbortMultipartUpload` (REQ-102、24 時間) |
| delete_scheduled_at | timestamptz | REQ-103 の猶予。hold が 0 かつ DVC 未登録のときだけ非 null |
| deleted_at, delete_reason, deleted_by | timestamptz, text, text | REQ-010 / 103 / 104 / 107 / 402。理由: `no_hold` / `stale` / `user_request` / `replaced` / `group_deleted` |
| created_at, updated_at | | |

部分一意索引: `(match_id) WHERE deleted_at IS NULL` (有効な原本は試合に 1 つ)。`storage_key` に索引 (同じキーの参照数を数える)。

### `match_video_holds` (保持の理由。履歴を残す)

`id, match_video_id, kind (correction / learning / eval), set_at, set_by, cleared_at, cleared_by, note`。有効な hold = `cleared_at IS NULL`。
部分一意索引 `(match_video_id, kind) WHERE cleared_at IS NULL` (同じ理由は同時に 1 つ)。jsonb ではなく表にするのは、付け外しの履歴 (誰がいつ) が REQ-008 で必須なため (note §4 の論点を確定)。

### `match_video_events` (追記のみの監査ログ)

`id, match_video_id, kind, actor, payload jsonb, created_at`。kind: `uploaded` / `ready` / `hold_set` / `hold_cleared` / `delete_scheduled` / `delete_cancelled` / `deleted` / `consent` / `learning_revoked` / `dvc_registered` / `dvc_orphaned` / `replaced`。REQ-402 の「削除するたびに記録」はここ。hold の表と重なる部分はあるが、ログは「何が起きたか」、hold の表は「いま何が効いているか」で役割を分ける。

### RLS

- `match_videos` / `match_video_holds` / `match_video_events`: SELECT はメンバー (`is_member_of(matches.group_id)`)。INSERT / UPDATE / DELETE のポリシーは置かない = クライアントからは書けない (NFR-103)。書くのはサーバー (service role) と SQL 関数だけ。
- hold の関数 `video_add_hold` / `video_clear_hold` は `REVOKE ... FROM authenticated` し、service role だけが呼べる。ai-draft-loop REQ-029 の `clear_hold(match_video_id, 'correction', 'ai-draft-loop')` はサーバー側 (確認完了の処理) から呼ぶ。

## アップロードの流れ (VU-3) 🔵

1. 画面を開く: 推奨する撮影の仕方 (REQ-011、文章は `docs/guide/shooting-guide.md` BL-008) と同意の 4 点 (REQ-002、文言は BL-004)。原本の学習利用は既定チェック済み。
2. ファイル選択 → ブラウザで検査: 拡張子 / MIME (mp4 / mov / webm)、大きさ ≤ 4 GiB、`mediainfo.js` で長さ ≤ 3 時間・fps・幅高さ・回転・コーデック。読めなければ受け付けない (REQ-404 / EDGE-001 / EDGE-003)。
3. md5 を計算 (進捗表示) → `POST /api/videos/uploads` (match_id、md5、大きさ、メタデータ、同意)。サーバーは (a) メンバー確認、(b) 上限の再検査、(c) 同じ試合の有効な原本があれば REQ-107 の差し替え手順へ、(d) 同じ md5 のオブジェクトが既にあれば **アップロード不要** で `uploaded` に、(e) 無ければ `CreateMultipartUpload` して `match_videos` を `uploading` で作る。応答: `match_video_id`、`upload_id`、`part_size`、既に上がっているパート番号 (再開時)。
4. パートを並列 PUT: `GET /api/videos/uploads/:id/parts?from=1&to=20` で署名つき URL (有効 1 時間) をまとめて取り、ブラウザが 3〜4 並列で PUT。ETag を集める。
5. `POST /api/videos/uploads/:id/complete` (パート番号と ETag の列) → サーバーが `CompleteMultipartUpload` → `HeadObject` で大きさ照合 → `uploaded`、イベント `uploaded`。
6. 区間と校正: 最初のサーブの時刻 (必須) と試合終了 (任意) を、動画を再生しながら「ここ」で入れる (REQ-006)。校正は既存 (同じ試合の前の原本、または同じ Group の直近の原本で `reuse` を提案) があれば再利用、無ければ最初のサーブの時刻の静止画の上で 4 隅をタップ (REQ-005、EDGE-002)。`PATCH /api/videos/:id` で保存。
7. 条件が揃えば `ready` (§ready)。

再開 (REQ-101): 同じファイルを選び直す → md5 が一致 → 手順 3 で既存の `uploading` 行と `upload_id` が返り、`ListParts` の結果から残りだけ PUT する。タブを閉じても `upload_id` は台帳にあるので再開できる。24 時間で `AbortMultipartUpload` して行を消す (REQ-102。purge の処理で実行)。

ブラウザは動画をデコードしない (静止画の取得と `mediainfo.js` のヘッダ読みだけ)。サーバーは一切読まない (REQ-405)。

## `ready` の判定と `correction` (VU-4) 🔵

`ready` = `status = uploaded` ∧ `consent_at` あり ∧ メタデータあり ∧ `court_corners` あり ∧ `first_serve_ms` あり。
判定はサーバーの 1 か所 (`evaluateReady(matchVideoId)`) で行い、満たした瞬間に:

1. `status = ready`、イベント `ready`
2. `video_add_hold(id, 'correction', 'video-upload')` — **`ready` の時点で付ける** (note §4 の論点。候補の取り込み時より単純で、解析前に消える事故が無い)
3. 学習同意があれば `learning` も (同意時に付けてよいが、`ready` で揃えて付けると状態が 1 つで済む)
4. 消費側への通知: `onVideoReady(matchVideoId)` をサーバー内で呼ぶ。video-analysis-job (VAJ-2) がここで 1 段目のジョブを作る (契約 1)。本単位はこの関数の口だけ持ち、既定は何もしない

`eval` は `matches.eval_holdout` が true になったとき (ai-draft-loop の取り込み `applyImport` が付ける) に付ける。`matches` の AFTER UPDATE トリガで `video_add_hold(.., 'eval', 'ai-draft-loop')` (REQ-106)。評価専用に指定できるのは学習同意がある試合だけなので、トリガの中で `learning_consent_at IS NOT NULL AND learning_consent_revoked_at IS NULL` を確かめ、満たさなければ例外。

## 署名 URL (VU-4) 🔵

- サーバー内の関数 `issueVideoReadUrl(matchVideoId, ttlSeconds = 43200)`。`status = ready` かつ未削除のときだけ発行 (REQ-202)。`GetObject` の presigned URL (R2 の S3 API)。
- **クライアント向けのルートは作らない。** 呼ぶのは video-analysis-job のジョブ起動 (サーバー内) だけ。URL はログに出さない (NFR-102。pino の redact 指定)。
- 有効期限 12 時間 (既定、runtimeConfig `video.signedUrlTtlSec`)。ワーカーの処理が 24 時間に及ぶ場合 (VAJ NFR-001) は、ワーカーが再発行を要求する口を VAJ-3 で持つ (本単位は関数を提供するだけ)。

## 保持の理由と削除 (VU-5) 🔵

| 関数 (SQL、service role 専用) | 動き |
|---|---|
| `video_add_hold(match_video_id, kind, by, note?)` | 有効な同じ kind が無ければ行を足す。`delete_scheduled_at` を null に戻し (EDGE-101)、イベント `hold_set` / `delete_cancelled` |
| `video_clear_hold(match_video_id, kind, by, note?)` | 有効な行に `cleared_at` を書く。残りの有効な hold が 0 かつ `dvc_registered_at IS NULL` なら `delete_scheduled_at = now() + 7 日`、イベント `hold_cleared` / `delete_scheduled` |
| `video_register_dvc(match_video_id, version)` | `dvc_registered_at` / `dvc_version` を書き、`learning` を外す (REQ-105)。`delete_scheduled_at` を null に |
| `video_delete_candidates()` | 物理削除の候補: (a) `delete_scheduled_at <= now()` で DVC 未登録、(b) `correction` あり・`eval` なし・DVC 未登録で最後の `human_resolutions` から 90 日 (REQ-104)、(c) `uploading` で `upload_expires_at` 超過 (REQ-102) |

削除の実行はサーバー (`/api/internal/videos/purge`、`NUXT_CRON_SECRET` で保護): 候補ごとに「同じ `storage_key` を参照する未削除の行が他に無い」ことを確かめ、`DeleteObject` → `status = deleted`、`deleted_at` / `delete_reason` / `deleted_by`、イベント `deleted`。
起動は Vercel Cron (1 日 1 回、`vercel.json` の `crons`) 🟡。削除漏れの検知 (NFR-301) は保留のまま。

- **利用者の削除要求 (REQ-010)**: `DELETE /api/videos/:id` → hold があっても直ちに削除。DVC に登録済みでも消す (利用者の権利を優先) が、イベント `dvc_orphaned` を残し、運営者が badkichi-ai 側の版を直す 🟡 (人が判断すること 3)。解析結果は残す。
- **学習同意の取り消し (REQ-108)**: `PATCH /api/videos/:id/learning-consent { granted: false }` → `learning` を外し、DVC 登録済みなら `dvc_orphaned` で運営者に通知 (版の破棄 → 登録を外す → 30 日以内に削除)。`correction` が残っていれば原本は残る。
- **差し替え (REQ-107)**: 新しい原本の `uploading` 行を作る前に、前の行を `replaced` で閉じる。前のオブジェクトは DVC 未登録なら削除、登録済みなら残す。
- **Group の削除 (EDGE-103)**: `groups` は論理削除なので、purge の候補 (d) として「Group が削除済みで DVC 未登録」を足す。登録済みは運営者に通知。

## クライアント (VU-3) の構成 🔵

- 画面: `app/pages/groups/[id]/matches/[matchId]/video.vue` (アップロード・状態表示・削除要求・学習同意の切り替え)。試合一覧 (`matches/index.vue`) に状態のバッジと導線。
- composable: `useVideoUpload(matchId)` (ハッシュ → init → パート PUT → complete の状態機械、進捗、再開)、`useMatchVideo(matchId)` (台帳の読み取り、SELECT は RLS)、`useCourtCalibration(video)` (静止画と 4 隅)。
- ページから supabase 直叩き禁止、サーバールートは `$fetch` (ADR-005 / ADR-010 D1)。
- 文言は i18n (REQ-406)。同意の文言は BL-004 (#131)、撮影の仕方は BL-008 (#132) を参照キーで読む。

## 値 (runtimeConfig `video`) 🟡 (人が判断すること 2)

| 名前 | 既定 | 根拠 |
|---|---|---|
| `maxBytes` | 4 GiB | REQ-404。1080p 45 分で 2〜4 GB |
| `maxDurationMs` | 3 時間 | REQ-404 |
| `partSizeBytes` | 32 MiB | R2 の最小 5 MiB。4 GiB / 32 MiB = 128 パート (上限 10,000) |
| `uploadTtlHours` | 24 | REQ-102 |
| `signedUrlTtlSec` | 43,200 (12 時間) | NFR-102 |
| `graceDays` | 7 | REQ-103 |
| `staleDays` | 90 | REQ-104 |
| `learningDefaultOn` | true | REQ-002 (4) / REQ-009。公開前に見直す |

## 技術的制約と運用 🔵

- Vercel の関数は 4.5 MB の本体上限・実行時間の上限があるので、動画は必ずブラウザ → バケット直送。サーバーは署名と台帳だけ。
- R2 の presigned URL は最大 7 日。パート URL は 1 時間、読み取りは 12 時間で足りる。
- `@aws-sdk/client-s3` は server だけで import する (クライアントバンドルに入れない)。`server/utils/video-storage.ts` に閉じる。
- 統合テストは dev のバケットで小さなファイル (数 MB) を使い、`CreateMultipartUpload` → PUT → `Complete` → `HeadObject` → `DeleteObject` を 1 本通す。CI Secrets に dev バケットの鍵を置く。
- DVC 側 (badkichi-ai): `dvc remote add -d videos s3://badkichi-videos-prd` + `endpointurl`。登録は `.dvc` を手で書く (md5 / size) か `dvc import-url` 相当。詳細は badkichi-ai 側 (#142 の扱いによる)。

## ADR-010 への影響 🔵

D2「MVP の本番コードでは service role を使わない・server route を作らない」を改訂する ([追補 2026-12-08](../../decisions/010-supabase-ssr-csr-boundary.md))。
許す範囲: video-upload (`server/api/videos/**`) と video-analysis-job (ジョブ完了処理)。条件: (1) 秘密は server 側 runtimeConfig だけ、(2) ルートは最初に `serverSupabaseUser` と Group メンバー確認、(3) service role はその後にだけ使う、(4) SSR のデータ取得には使わない (読みは RLS の isomorphic composable のまま)。

## 実装での差分 (VU-2 #130、2026-12-13) 🔵

migration `20261213120000_video_upload_match_videos.sql` は本設計の DDL を転写した。差分: `match_videos.match_id` に ON DELETE CASCADE (試合の物理削除で原本の行も消す。製品は論理削除)、`status = deleted` のとき理由と操作元を必須に、削除記録の SQL 関数 `video_mark_deleted(match_video_id, reason, by)` を追加 (サーバーはオブジェクトを消した後にこれを呼ぶ。DVC 登録済みなら `dvc_orphaned` も残す)、`video_add_hold` のイベントを「新しく付いたとき」と「削除予定を取り消したとき」に分け、`video_clear_hold` を冪等に、`video_storage_usage` の集計を直した。TS の包みは `app/utils/video-upload/holds.ts` (service role のクライアントを渡す。サーバールートは VU-4 / VU-5 で)。

**注意 (inbox #170)**: `matches.eval_holdout` のトリガは、学習同意の無い原本がある試合では例外を投げる (REQ-106)。ai-draft-loop の `applyImport` が 5 試合に 1 を自動で `eval_holdout = true` にする (REQ-019) ので、取り込み側で「学習同意のある原本がある試合だけ」を選ぶ必要がある。

## 採用しなかった選択肢

| 案 | 却下理由 |
|---|---|
| Supabase Storage + TUS | 実装は最少だが Free 1 GB、egress $0.09/GB。ワーカーの取り出しで費用が膨らむ。Pro 契約が前提になる |
| サーバー経由のアップロード (ブラウザ → Nitro → バケット) | Vercel の関数の本体・時間の上限に当たる。GB 単位は直送しかない |
| TUS サーバーを自前で立てる | 運用が増える。S3 マルチパートで再開は十分に表せる |
| キーを `{group}/{match}/{uuid}` にする | 同じ中身の重複を防げず、DVC の登録に複製が要る。内容ハッシュ (DVC のキャッシュ配置) にすれば登録がゼロコピー |
| hold を `match_videos` の jsonb 列に持つ | 付け外しの履歴 (誰がいつ) を REQ-008 が求める。表の方が照合も簡単 |
| `correction` を候補の取り込み時に付ける | `ready` 直後〜取り込みまでの間に hold が 0 になり削除予定が立つ隙間ができる。`ready` で付ける方が単純 |
| 削除の定期ジョブ + 漏れ検知を最初から作る | NFR-301 は保留 (作者 2026-12-06)。Vercel Cron の 1 日 1 回の purge だけにする |

## 実装での差分 (VU-3 #134、2026-12-21) 🔵

- **完了 (`POST /api/videos/uploads/:id/complete`) はパートの一覧をバケットの `ListParts` から取る。** 設計ではブラウザが ETag の列を送る形だったが、再開 (REQ-101) で前の回の ETag を持っていないため、サーバーが一覧を取って `CompleteMultipartUpload` する。本文は不要 (送られても無視)。パート数が合わなければ `video.parts_incomplete`、大きさが合わなければオブジェクトと行を消して `video.size_mismatch` (やり直し)。
- サーバールートの共通処理は `server/utils/video-auth.ts` (`requireMatchMember` / `requireVideoMember`: 利用者 401 → 試合 404 → メンバー 403 → service role)。エラーは `createError({ statusCode, statusMessage: code, data: { code } })` で、`code` は i18n の `video.errors.*` に対応。
- バケットの操作は `server/utils/video-storage.ts` の `createVideoStorage(cfg)` (設定を引数で受け、統合テストが dev バケットに対して直接呼ぶ)。サーバールートは `useVideoStorage()` (runtimeConfig。鍵が無ければ 503 `video.storage_not_configured`)。
- 台帳の操作 (開始・再開・重複・置き換え・完了・取りやめ・区間・画面向けのまとめ) は `server/utils/video-upload.ts` に集め、ルートは薄い。`PATCH /api/videos/:id` は区間だけ (校正と `ready` は VU-4 がここに足す)。
- 同じ md5 のオブジェクトが既にあるときの `uploaded` 扱いは、`HeadObject` の大きさが申告と一致するときだけ。
- メタデータは `mediainfo.js` (WASM、ヘッダだけ)、md5 は `hash-wasm`。どちらも動的 import でブラウザだけが読む (`app/utils/video-upload/browser.ts`)。
- 値は `runtimeConfig.video` (サーバー) と `runtimeConfig.public.video` (ブラウザの検査と同意の既定値) の 2 か所に同じ値を置く。`partUrlTtlSec` (1 時間) を追加。
- 試合区間は `<video>` でローカルの File を再生して「ここ」で取る。ファイルが手元に無いとき (開き直し) は秒数を直接入れる。

## 実装での差分 (VU-4 #135、2026-12-21) 🔵

- **校正の再利用の元**: video-tap-annotation の 4 隅校正は未実装 (2026-12-21 時点) なので、再利用の候補は `match_videos` の他の行 (同じ試合の前の原本を優先、次にグループの直近。解像度と向きが同じものだけ)。`GET /api/videos/by-match/:matchId` の `reusable_corners` で提案し、利用者が「前の校正を使う」で載せてから保存する (黙って適用しない)。
- **画面外の隅 (EDGE-002)**: 静止画の周りに 25% の余白を取り、利用者がラインの延長を想像して余白に点を置く方式。画像の外に置かれた点を `out_of_frame = true` とする。奥 2 隅が画面外なら不成立 (`video.bad_corners`)。線の自動延長 (線分の検出) はしない。
- **`evaluateReady`** は `server/utils/video-ready.ts`。`PATCH /api/videos/:id` が区間・校正の保存後に呼ぶ。ready にした後: イベント `ready` → hold `correction` (+ 学習同意があれば `learning`) → `onVideoReady` = VAJ-2 の `createServeJob` (1 段目のジョブを `queued` で作る。基盤の起動は VAJ-3)。`active_job_exists` なら何もしない。ジョブが作れなくても ready 自体は成立させ、原因を `ready` イベントの payload に残す。
- **`issueVideoReadUrl`** は同じファイル。クライアント向けのルートは作らず、VAJ-3 のジョブ起動がサーバー内で呼ぶ。`ready` でなければ 409 `video.not_ready`、削除済みは 404。URL はログに出さない (呼ぶ側の責務)。
- ready の後でも区間・校正は PATCH で直せる (再校正)。ready は戻さない。ジョブの再実行は VAJ-5。
- `PATCH` の応答は `{ video, became_ready, job_id }` に変えた (画面が「解析に使える状態になった」を出すため)。

## 実装での差分 (VU-5 #136、2026-12-21) 🔵

- **purge の経路**: `POST /api/internal/videos/purge` (`GET` も同じ。Vercel Cron `30 18 * * *`、`Authorization: Bearer <CRON_SECRET>` か `x-cron-secret`)。候補は `video_delete_candidates()`、候補ごとに「同じ `storage_key` の未削除の行が他に無い」ときだけ `DeleteObject`、台帳は常に `video_mark_deleted`。`uploading` は `AbortMultipartUpload`。1 件の失敗は `errors` に積んで続ける。
- **バケットの孤児** (作者の決定 2026-12-14): `files/md5/` の下で、未削除の行が参照せず、最終更新から 24 時間以上たったオブジェクトを purge のついでに消す (`orphanKeys`)。`analysis/` は触らない。
- **Group 削除 + DVC 登録済み** (EDGE-103): 消さずに `dvc_orphaned` イベントを 1 回だけ残し、応答の `needs_operator` に載せる。版の破棄は badkichi-ai 側 (運営者)。
- **評価専用** (REQ-106): `PATCH /api/videos/:id/eval { on }` は運営者だけ (`runtimeConfig.analysis.operatorUserIds`)。学習同意が有効でなければ 409 `video.learning_required`。利用者は外せない (ルートが無い)。
- **学習同意の取り消し** (REQ-108 / EDGE-104): `learning` と `eval` を外し、`learning_consent_revoked_at` を書く。原本は消さない。再同意は `learning` を付け直す。
- **運営者の使用量** (REQ-302): `GET /api/videos/admin/usage` → `/admin/videos`。service role なので全 Group。
- **画面**: 原本カードに「動画を削除」(2 段階の確認、ブラウザの confirm は使わない)、学習提供のオン・オフ、削除予定日 (REQ-103)。
- DVC の登録 (REQ-105) は設計どおり badkichi-ai が `video_register_dvc` を service role で呼ぶ (本体にルートは置かない)。削除漏れの検知 (NFR-301) は保留のまま。
