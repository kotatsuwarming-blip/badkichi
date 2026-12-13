# video-analysis-job サーバー API

**作成日**: 2026-12-13 (VAJ-1、Issue #129)
**関連**: [architecture.md](architecture.md) / [interfaces.ts](interfaces.ts) / [worker-contract-v1.md](worker-contract-v1.md)

すべて Nitro のサーバールート。ADR-010 追補 (2026-12-08) の 5 条件に従う ([video-upload の API](../video-upload/api-endpoints.md) と同じ共通規則):

- 利用者が呼ぶルートは最初に `serverSupabaseUser(event)` (無ければ 401)、試合の Group のメンバーでなければ 403。その後にだけ service role。
- 内部ルート (ワーカーのコールバック、Cron) は利用者の代わりに**ジョブトークン** / `x-cron-secret` を照合する。
- 応答は `{ data }` か `{ error: { code, message } }`。エラーコードは i18n のキー (REQ-404)。
- 署名 URL・トークン・基盤の API キーはログに書かない (NFR-102)。

## 利用者が呼ぶ (VAJ-2 / VAJ-5)

### GET /api/analysis/by-match/:matchId

試合のジョブ一覧と直近の 1 段目 / 2 段目、推定時間 (NFR-202)。SELECT は RLS でも読めるが、**読み出し時に時間切れを判定して落とす** (REQ-106 の引き) ので service role で読んで返す。`error_detail` / `cost_estimate` / `gpu_sec` は応答から外す (REQ-303)。応答: `JobsByMatchResponse`。

### POST /api/analysis/jobs — 再実行 (REQ-101 / 103)

リクエスト: `CreateJobRequest { match_video_id, stage }`。処理: メンバー確認 → 原本が `ready` (違えば 409 `analysis.video_not_ready` と再アップロードの案内、REQ-203) → 実行中が無い (部分一意索引、違えば 409 `analysis.active_job_exists`、REQ-102) → billing の上限 (導入後、REQ-201) → §起動。`stage = shots` は確定した rally の区間を本体が組む (serve-start-assist の rallies から)。応答: `AnalysisJob`。

### POST /api/analysis/jobs/:id/fail — 運営者が手で失敗にする (NFR-302 / EDGE-201)

呼べるのは運営者 (`runtimeConfig.analysis.operatorUserIds`)。`running` → `failed (internal)`、`cancelJob(provider_call_id)`。

### GET /api/analysis/admin/jobs?status=&from=&to= — 運営者のジョブ一覧 (NFR-302 / REQ-303)

運営者だけ。全 Group、`error_detail` と費用を含む。失敗率と処理時間の集計は `analysis_usage` ビュー。

## 内部: ワーカーのコールバック (VAJ-3)

`Authorization: Bearer <token>`、`token = base64url(HMAC-SHA256(NUXT_ANALYSIS_CALLBACK_SECRET, job_id))`。本体は `job_id` から再計算して照合。対象のジョブが `running` でなければ 409 (冪等。ワーカーはそこで止める)。

### POST /api/internal/analysis/jobs/:id/progress

本文 `WorkerProgress { processed_ms }` → `analysis_job_progress(job_id, processed_ms)`。応答 `{ data: { ok: true } }`。

### POST /api/internal/analysis/jobs/:id/complete

本文 `AnalysisOutputManifest`。処理:

1. `contract_version` と各 `files.*.version` を検査 → 知らない版は `analysis_job_transition(id, 'failed', 'worker', { error_kind: 'contract_mismatch' })` (EDGE-204)
2. 要求した成果物が揃っているか (`requested_outputs` ⊆ `files` の非 null)
3. 成果物を service role の署名 GET で読み、sha256 を照合 (違えば `failed (internal)`)
4. 取り込み: 1 段目 → `importCandidates(service, { matchId, batchId: job_id, file, aiModelVersion: worker_version })`。2 段目 → `applyImport(service, draftJson)` (`batch_id = job_id`)。結果 (件数・duplicate 等) をイベント `imported` に
5. `analysis_job_transition(id, 'done', 'worker', { outputs: manifest, worker_version, duration_sec, gpu_sec, cost_estimate })`
6. 2 段目の `features_from` を次に使えるよう、`outputs.files.features.key` を保持

応答 `{ data: { status: 'done', imported: {...} } }`。二重に来たら 409。取り込みで例外 → `failed (internal)` にして運営者に知らせる (成果物は残っているので再実行は「取り込みだけ」で済むが、v1 では新しいジョブで統一 🟡)。

### POST /api/internal/analysis/jobs/:id/fail

本文 `WorkerFailure { error_kind, detail }` → `analysis_job_transition(id, 'failed', 'worker', …)`。

### POST /api/internal/analysis/jobs/:id/renew-urls 🟡

成果物の PUT URL を再発行して返す (処理が 12 時間を超えたとき)。VAJ-3 で必要になれば。

## 内部: 掃除 (Vercel Cron、VAJ-3)

### POST /api/internal/analysis/sweep

ヘッダ `x-cron-secret`。`analysis_jobs_sweep_timeouts()` を呼び、落としたジョブの `provider_call_id` を `cancelJob`。1 日 1 回 (video-upload の purge と同じ `vercel.json` の `crons`。Hobby は 1 日 1 回まで)。応答 `{ data: { timed_out: n } }`。30 秒以内の検知は読み出し時の判定 (GET by-match) で行う。

## サーバー内の関数 (`server/utils/analysis/`)

| 関数 | 呼ぶ側 | 内容 |
|---|---|---|
| `startServeStage(matchVideoId, by)` | video-upload の `onVideoReady` (VU-4) に登録、再実行 | 台帳 INSERT (queued) → 入力の組み立て (`issueVideoReadUrl`、出力の PUT URL、トークン) → `provider.startJob` → `transition(running)`。失敗は `failed (provider)` |
| `startShotsStage({ match_id, segments, by, players? })` | serve-start-assist のセット確定 (SSA-4)、再実行 | 同上。`features_from` に直近の 1 段目の `features` を付ける |
| `buildWorkerInput(job)` | 上の 2 つ | `WorkerJobInput` を組む。URL とトークン以外は `job.input` の写し |
| `completeJob(jobId, manifest)` | complete のルート | 上の手順 1〜6 |
| `jobToken(jobId)` / `verifyJobToken(jobId, token)` | 起動 / コールバック | HMAC |
| `provider.ts` (`modal.ts` / `fake.ts`) | 起動・停止・照会 | `AnalysisProviderClient`。CI は `fake` |

## 画面 (VAJ-5) が読むもの

- `useAnalysisJobs(matchId)`: `GET /api/analysis/by-match/:matchId` を `$fetch`。Realtime (`analysis_jobs` の `postgres_changes`、RLS) で更新 🟡。無ければ 30 秒ごとに再取得。
- 試合一覧のバッジ: `analysis_job_events` の `done` / `failed` を RLS で読む (REQ-301)。
