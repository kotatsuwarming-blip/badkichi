# video-analysis-job アーキテクチャ設計

**作成日**: 2026-12-13 (VAJ-1、Issue #129、`/next-task`)
**関連要件定義**: [requirements.md](../../spec/video-analysis-job/requirements.md) / [note.md](../../spec/video-analysis-job/note.md) / [acceptance-criteria.md](../../spec/video-analysis-job/acceptance-criteria.md)
**親**: [video-upload-analysis](../../spec/video-upload-analysis/requirements.md) (契約 1: `ready` と署名 URL、契約 3: 出力ファイル)
**隣**: [video-upload の設計](../video-upload/architecture.md) (台帳 `match_videos`、`onVideoReady`、`issueVideoReadUrl`)、[serve-start-assist の設計](../serve-start-assist/architecture.md) (`importCandidates`、候補ファイル v1)、[ai-draft-loop の設計](../ai-draft-loop/architecture.md) (`applyImport`、下書き JSON v1)
**上位の決定**: ADR-020 §4 L1 / §6 / §7 (推論は運営のバッチから解析ジョブへ)、ADR-010 追補 2026-12-08 (サーバー処理を持てる 3 か所の 1 つ = ジョブの起動・完了処理。5 条件に従う)、ADR-014 追補 (秘密は Encrypted env)

**【信頼性レベル凡例】**:
- 🔵 要件定義 (EARS)・ADR・既存の設計・公式ドキュメントに根拠がある
- 🟡 上記から妥当に補完した (値や方式は実装・運用で確定。「人が判断すること」に列挙)
- 🔴 出典のない推測

---

## システム概要 🔵

video-upload が `ready` にした動画 1 本に対し、**解析ジョブ**を台帳 (`analysis_jobs`) に起こし、GPU を持つ**解析ワーカー** (本体の外、Python) に「動画の取得先・コート 4 隅・区間・fps と向き・要求する出力」を渡す。ワーカーは**サーブ候補ファイル** (1 段目) か**ショット層の下書き JSON** (2 段目) と**数値特徴量**を返し、本体がそれを取り込んで (SSA-1 の `importCandidates`、A3 の `applyImport`) 利用者を確認へ導く。運営が手で入る経路は無い (REQ-302 不採用)。

データエンジニア向けの構造: **ジョブキューの台帳 (Postgres) + 成果物のオブジェクトストア (R2、原本と同じバケット) + 外部のバッチ実行基盤 (GPU)**。本体 (Nuxt/Vercel) は**制御面**だけを持ち、バイト (動画・特徴量) はブラウザも本体も経由しない。ワーカーは DB にもバケットの鍵にも触れず、**署名 URL とジョブ専用のトークン**だけで動く (REQ-401 / NFR-102)。

## 単位の範囲 (VAJ-1 〜 VAJ-5) 🔵

| タスク | 内容 | 本設計の節 |
|---|---|---|
| #129 VAJ-1 | 本設計 (台帳・契約 v1・2 段の流れ・基盤・起動と完了の経路・時間切れ・費用) | 全体 |
| #137 VAJ-2 | `analysis_jobs` / `analysis_job_events` のマイグレーションと RLS、`onVideoReady` で 1 段目のジョブ作成、二重実行の防止、分析数の記録 (手動登録は不採用) | §台帳、§起動 |
| #138 VAJ-3 | ワーカー契約 v1 の実装 (入力の組み立て・署名 URL・出力用 PUT URL・コールバック・取り込み)、失敗と時間切れ | §契約、§経路、§失敗 |
| #139 VAJ-4 | 2 段目のジョブ (区間の確定 → 下書き JSON → ai-draft-loop) | §2 段目 |
| #412 VAJ-7a | 2 段目の下書きに球種を足す設計 → [shot-type-draft.md](shot-type-draft.md) (候補 3 つ + 確信度、学習データと評価、分割 7b / 7c / 7d) | §2 段目 |
| #140 VAJ-5 | 進捗表示・完了通知・費用の記録・失敗の案内・運営者のジョブ一覧 | §進捗、§費用、§運営 |

## アーキテクチャパターン 🔵

```
video-upload ──onVideoReady──▶ 本体 (server/api/analysis/**、service role)
                                 │ 1. analysis_jobs に queued (二重実行は部分一意索引で拒む)
                                 │ 2. 入力を組む: 署名 URL (issueVideoReadUrl)、4 隅、区間、fps/向き、出力用 PUT URL、ジョブトークン
                                 │ 3. 基盤の API を叩いて起動 → provider_call_id、running
                                 ▼
                           解析ワーカー (GPU 基盤、~/dev/badkichi-ai のコンテナ)
                                 │ GET 動画 (署名 URL) → 正規化 → 検出 → 出力をバケットへ PUT (署名 URL)
                                 │ 進捗 / 完了 / 失敗 を本体のコールバックへ (ジョブトークン)
                                 ▼
                           本体の完了処理: 出力を読み、importCandidates (1 段目) / applyImport (2 段目)、done、分析数 +1、通知
```

- **ジョブは「入力の写し」を持つ。** 台帳の `input` に、URL と鍵以外の入力 (4 隅・区間・fps・向き・要求する出力・契約の版) をそのまま残す。再実行は同じ写しから新しいジョブを作れる (REQ-101)。
- **ワーカーに渡すのは期限つきの URL とトークンだけ。** 動画の GET (12 時間、video-upload の `issueVideoReadUrl`)、成果物の PUT (`analysis/<job_id>/...` のキーに限定、12 時間)、コールバック用のジョブトークン (そのジョブの id にだけ効く HMAC)。DB・service role・バケットの鍵は渡さない。
- **完了処理は本体で冪等に。** ワーカーの完了コールバックは「成果物がバケットに揃った」の合図で、本体が読み直して取り込む。取り込みの冪等性は `batch_id = ジョブ id` で消費側が保証する (SSA-1 duplicate、A3 duplicate / hash_mismatch)。コールバックが二重に来ても結果は同じ。
- **押しと引きの両方。** 進捗と完了はワーカーからの**押し (コールバック)** を主にし、本体側は**引き (読み出し時の時間切れ判定 + 日次の掃除)** で取り残しを拾う。Vercel の Hobby プランでは Cron が 1 日 1 回なので、NFR-002 (30 秒以内の進捗) はコールバックで満たす。

### コンポーネント構成

| 層 | 役割 | 技術 |
|---|---|---|
| 台帳 (VAJ-2) | `analysis_jobs` (現在の状態)、`analysis_job_events` (追記の履歴)、分析数のビュー | Supabase Postgres、RLS は `matches.group_id` 経由 |
| サーバー (VAJ-2〜5) | `server/api/analysis/**`: 起動・コールバック・再実行・時間切れ・一覧。`server/utils/analysis/*`: 入力の組み立て、基盤の呼び出し、完了処理 | Nitro、`serverSupabaseServiceRole`、`@aws-sdk/s3-request-presigner` (video-upload と共用) |
| ワーカー (badkichi-ai 側、#142) | 1 コマンドで入力 JSON → 出力一式。中身は `~/dev/badkichi-ai` の検出パイプライン | Python、コンテナ (CUDA)、GPU 基盤の SDK |
| 成果物 | 候補ファイル v1、下書き JSON v1、特徴量 (Parquet / npz)、ログ、処理時間 | 原本と同じ R2 バケットの `analysis/` 配下 |
| 消費側 | `importCandidates` (SSA-1)、`applyImport` (A3)、ラリー確認 (SSA-2)、ai-draft-loop の確認 (ADL-3) | 既存のサーバー内関数 |
| 画面 (VAJ-5) | 試合画面の状態・進捗・導線、失敗の案内、運営者の一覧 | Nuxt UI、`useAnalysisJobs(matchId)` (SELECT は RLS) |

## 2 段の流れ 🔵

| 段 | 契機 | 入力 | 出力 | 消費 |
|---|---|---|---|---|
| 1 段目 `serve` | video-upload の `ready` (`onVideoReady`)。再実行は利用者の操作 (REQ-101 / 103) | 動画全体のうち試合区間 (REQ-104: `first_serve_ms` の数秒前 〜 `match_end_ms` または末尾)、4 隅、fps / 向き | サーブ候補ファイル v1、特徴量 (区間全体の骨格・シャトル・射影・音) | `importCandidates` → ラリー確認 (SSA-2) |
| 2 段目 `shots` | **セットの確定** (ラリー確認でセットを閉じた = 本数が最終得点と一致、SSA-4 REQ-009 / 203) ごとに 1 ジョブ 🟡。訂正は次のジョブにまとめる。手動の「下書きを作り直す」も同じ経路 | 確定した rally の区間の列 `{rally_id, start_ms, end_ms}` (end は次の rally の start か終了の参考値)、1 段目の特徴量の参照 (再計算を省く)、任意で「枠 → 選手」の対応 (REQ-304) | 下書き JSON v1 (`shot_candidate` + `rally` の項目)、該当区間の特徴量 | `applyImport` → ai-draft-loop の確認 (ADL-3) |

**2 段目の粒度の決定 🟡 (人が判断すること 2)**: 1 ラリーごとに起こすと GPU のコールドスタート (10〜60 秒) と最低課金が 1 ラリー (平均 20 秒の映像) のたびにかかり、1 ゲーム 40 ラリーで起動が 40 回になる。試合の確認完了まで待つと、利用者はラリー確認を全部終えるまでショットの下書きを見られない。**セット単位**なら 1 試合 2〜3 回で、セットを閉じた時点で区間が確定していて、次のセットを確認している間に 2 段目が走る。訂正 (区間を動かした) は差し替え規則 (REQ-103) に従い、次のセットのジョブに「訂正分の区間」を同梱するか、確認完了時に 1 回まとめる。

## 台帳 (VAJ-2) 🔵

DDL は [database-schema.sql](database-schema.sql)。要点:

### `analysis_jobs`

| 列 | 型 | 根拠 |
|---|---|---|
| id, match_id → matches, match_video_id → match_videos | uuid | REQ-001 |
| stage | `serve` / `shots` | 2 段 (REQ-107) |
| status | `queued` / `running` / `done` / `failed` | REQ-001 / 002 |
| requested_outputs | text[] (`candidates` / `draft` / `features`) | REQ-001 / 004 |
| input | jsonb (`AnalysisInputSnapshot`: 4 隅・区間・fps・向き・segments・contract_version。URL とトークンは含めない) | REQ-003 / 101 (再実行の材料) |
| contract_version, worker_version | integer, text | NFR-301 (`worker_version` は完了時にワーカーが報告) |
| provider, provider_call_id | text | 基盤の呼び出し id (停止・照会に使う、REQ-106) |
| progress_ms, total_ms | integer | REQ-002 / 202 |
| started_at, finished_at, deadline_at | timestamptz | REQ-106 (`deadline_at = started_at + min(5 × 動画の長さ, 24 h)`) |
| error_kind, error_detail | text | REQ-101: `video_unreadable` / `calibration_missing` / `internal` / `timeout` / `contract_mismatch` / `provider` / `no_candidates` (完了扱いの印は `outputs.counts`) |
| outputs | jsonb (`AnalysisOutputManifest`: 成果物のキー・版・件数・ハッシュ) | REQ-004 / 005 |
| duration_sec, gpu_sec, cost_estimate | integer, integer, numeric | REQ-303 (運営者だけ。列は RLS では隠せないので画面で出さない。運営者向けの一覧は service role) |
| created_by, created_at, updated_at | | `created_by` は `video-upload` (自動) / `user:<uid>` (再実行) / `serve-start-assist` (2 段目) |

- **二重実行の防止 (REQ-102)**: 部分一意索引 `(match_video_id, stage) WHERE status IN ('queued', 'running')`。INSERT が失敗したら「実行中のジョブがある」。
- **分析数 (REQ-006)**: ビュー `analysis_usage` = Group × 月 × stage の `done` 件数 (`failed` は数えない。`no_candidates` は `done`)。billing が入ったら上限はこのビューを見る (REQ-201)。
- **書けるのはサーバーだけ**: INSERT / UPDATE / DELETE のポリシーを置かない。SELECT はメンバー。ワーカーは DB に触らない。

### `analysis_job_events` (追記のみ)

`id, job_id, kind, actor, payload, created_at`。kind: `queued` / `started` / `progress` / `output_received` / `imported` / `done` / `failed` / `timeout` / `cancelled` / `retried`。進捗は 1 行ずつ足すと増えるので、**進捗は `analysis_jobs.progress_ms` の更新だけ**にし、events には `started` と `done` / `failed` と取り込みの結果だけ残す 🟡。アプリ内通知 (REQ-301) は `done` / `failed` のイベントを試合一覧で読む (VAJ-5)。

## ワーカー契約 v1 (VAJ-3) 🔵

詳細は [worker-contract-v1.md](worker-contract-v1.md)、型は [interfaces.ts](interfaces.ts)。要点:

- **入力** (`WorkerJobInput`): `job_id`、`stage`、`contract_version: 1`、`video: { url (署名 GET、12 h), duration_ms, fps, width, height, rotation }`、`court_corners`、`segment: { from_ms, to_ms }` (1 段目) または `segments: [{ rally_id, from_ms, to_ms }]` (2 段目)、`requested_outputs`、`outputs: { put_urls: { candidates, draft, features_manifest, features_prefix, log }, prefix }` (署名 PUT)、`callback: { base_url, token }`、`players?: [{ box, player_id }]` (REQ-304、任意)、`features_from?: { manifest_url }` (2 段目が 1 段目の特徴量を再利用)。
- **出力**: ワーカーはバケットの `analysis/<job_id>/` に `candidates.json` (候補ファイル v1)、`draft.json` (下書き JSON v1)、`features/manifest.json` + `features/*.parquet` (骨格・シャトル座標・コート射影・音の立ち上がり、抽出モデルの版つき)、`log.txt` を PUT し、完了コールバックに**マニフェスト** (`AnalysisOutputManifest`: 各ファイルのキー・sha256・大きさ・版・件数、`worker_version`、`duration_sec`、`gpu_sec`) を送る。
- **コールバック** (`callback.base_url` + ジョブトークン): `POST /progress { processed_ms }` (30 秒に 1 回以上)、`POST /complete { manifest }`、`POST /fail { error_kind, detail }`。トークンは `HMAC(NUXT_ANALYSIS_CALLBACK_SECRET, job_id)` で、そのジョブにしか効かず、ジョブが終わると無効。
- **正規化** (REQ-007): ワーカーの中で 1280 幅・30 fps に揃え、縦向きは `rotation` で回す。**時刻は元の動画の ms で返す** (候補ファイル v1 の `t_ms`、下書き JSON の `start_ms` / `timestamp_ms`)。
- **選手名は渡さない・返さない** (REQ-401): 入力は `player_id` (uuid) と枠だけ、出力はスロットとチーム、`hit_player_id` は uuid。
- **版** (NFR-301): 入力の `contract_version`、出力ごとの `version` (候補 1、下書き 1、特徴量 1)。本体が知らない版は `contract_mismatch` で失敗にする。ワーカーの版 `worker_version` (例: `badkichi-ai@2026-12-13+serve-v3`) は `ai_model_version` に写す。

## 起動と完了の経路 (VAJ-3) 🔵

```
1. onVideoReady(match_video_id)  [video-upload → server/utils/analysis/start.ts]
   ├ analysis_jobs INSERT (queued)  … 部分一意索引で二重を拒む (REQ-102)
   ├ 入力を組む: issueVideoReadUrl (12 h)、出力用 PUT URL (analysis/<job_id>/*、12 h)、ジョブトークン
   ├ 基盤の API を叩く (provider_call_id)、status = running、started_at、deadline_at
   └ 失敗 (基盤が受け付けない) → failed (provider)
2. ワーカー: GET 動画 → 解析 → PUT 成果物 → POST /complete {manifest}
3. 本体の完了処理 [server/api/internal/analysis/jobs/:id/complete]
   ├ トークン検証、status が running であること (そうでなければ 409 で無視 = 冪等)
   ├ マニフェストの版を検査 (contract_mismatch なら failed)
   ├ 成果物を読む (service role の GET)。sha256 を照合
   ├ 1 段目: importCandidates({ matchId, batchId: job_id, file, aiModelVersion: worker_version })
   │  2 段目: applyImport(draft json)  (batch_id = job_id、input_hash = 動画の md5 + 区間)
   ├ status = done、outputs、duration_sec / gpu_sec / cost_estimate、finished_at、イベント done
   └ 通知 (REQ-301): イベントを試合一覧が読む。試合画面に「ラリー確認へ」の導線 (REQ-002)
```

- **基盤の選定 🔵 (人が判断すること 1、2026-12-14 作者が Modal で決定)**: 下の表。
  - 遅くてよい処理でも安くはならない (秒単位の従量なので、CPU で 13 時間かけるより GPU で 1 時間の方が安いか同じ)。Vercel の関数は Hobby 300 秒 / Pro 800 秒で GPU が無く、長い解析の置き場にはならない。
  - **1 段目 (サーブ場面) は姿勢と静止の判定だけの軽い処理で分単位を狙う** (続きのラリー確認が待つ)。**2 段目 (ショット) は急がない**ので一番安い GPU (T4) と同時実行 1 で足りる。
  - 費用の見立て: 1 時間の試合 1 本で 2 段合わせて $0.3〜0.6 の桁 (実測で更新)。Modal の無料プランの月 $30 の枠に収まる間は 0 円。
  - 契約はワーカーの置き場所を限定しない (署名 URL とジョブトークンだけで動く) ので、検証の期間は作者の Mac をワーカーにしてもよい。本体側の変更は無い。
- **起動は本体のサーバーから** (NFR-102)。基盤の API キーは Vercel の Encrypted env (`NUXT_ANALYSIS_PROVIDER_API_KEY`)。
- **署名 URL の期限と 24 時間のジョブ**: 動画の GET は 12 時間。ワーカーは最初に動画を取り切る (ローカルに置く) ので、再発行の口は作らない 🟡。成果物の PUT URL も 12 時間だが、処理が長引いたときのために `POST /renew-urls` を契約に残す (VAJ-3 で必要なら実装)。

### 実行基盤の候補 🟡

| 候補 | 起動の形 | GPU の単価の桁 (1 時間) | 起動 (コールドスタート) | 秘密と最小権限 | 所見 |
|---|---|---|---|---|---|
| **Modal** (推奨) | Python の関数をデプロイ、HTTP か SDK で `spawn` → call id。Webhook 無しでも本体がコールバックを受ける形で足りる | T4 約 $0.6、A10G 約 $1.1、A100 約 $2.8 (従量、秒単位) | 数秒〜数十秒 (イメージはキャッシュ) | Secrets を関数に注入。ジョブごとの URL / トークンは入力で渡すので、関数に恒久の鍵は要らない | Python 中心で `~/dev/badkichi-ai` のコードがそのまま載る。GPU 待ちが少ない。1 ジョブの上限時間を設定できる (REQ-106 の二重の守り) |
| RunPod Serverless | コンテナを登録、REST で `run` → id、`status` で照会、Webhook 可 | A4000 約 $0.4、A5000 約 $0.5、A100 約 $2 | 数十秒〜 (コールドスタートは Modal より揺れる) | 同上 | 安い。コンテナ運用は自前。待機中のワーカーを 0 にできる |
| Fly.io GPU Machines | Machine を作って起動・停止 (REST)、常駐か都度 | A10 約 $1.5、L40S 約 $2.5 | Machine の起動 10〜30 秒 | 同上 | 本体の近くに置けるが、ジョブ基盤の機能 (キュー・再試行・上限時間) は自前 |
| (比較) Vercel の関数で推論 | — | GPU 無し、実行時間の上限 | — | — | 不可 (REQ-402、ADR-014) |

決定: **Modal** 🟡。理由は (1) ワーカーの中身が Python で、関数 1 つと Dockerfile 相当の定義だけで載る、(2) ジョブごとの上限時間・再試行・同時実行数を基盤側で持てる (REQ-106 の二重の守り、EDGE-201)、(3) 秒単位の従量で、常駐ゼロ。費用 (REQ-303) は Modal の call の `gpu_sec` を完了報告に含めさせ、`runtimeConfig.analysis.gpuPricePerSec` と掛ける (単価は運用で更新)。切り替えは `server/utils/analysis/provider.ts` の 1 ファイル (`startJob` / `cancelJob` / `describeJob`) に閉じ、RunPod へは同じ契約で移れる。

## 失敗・時間切れ・再実行 (VAJ-3 / VAJ-5) 🔵

| 事象 | 検知 | 台帳 | 利用者に見せる (NFR-201) |
|---|---|---|---|
| 動画が読めない / 校正が無い / 内部エラー | ワーカーの `POST /fail` | `failed` + `error_kind` | 種類と「撮り直し / 校正のやり直し / 再実行 / 運営へ連絡」 |
| 時間切れ (REQ-106) | (a) 読み出し時 `status = running AND now() > deadline_at` → その場で `failed (timeout)` に落とす (`GET by-match` と運営者の一覧)、(b) 日次の掃除 `POST /api/internal/analysis/sweep` (Cron)、(c) 基盤側の上限時間 | `failed (timeout)`、`cancelJob(provider_call_id)` | 「時間切れ。再実行できます」 |
| 契約の不一致 (EDGE-204) | 完了処理のマニフェスト検査 | `failed (contract_mismatch)` | 「運営が対応中」+ 運営者に通知 |
| 候補 0 件 (REQ-105) | 完了処理 (`counts.normal = 0`) | `done` (`outputs.counts`) | 撮影条件の確認 → 撮影ガイド (BL-008) |
| ワーカー異常終了 (EDGE-201) | 時間切れと同じ + 運営者の「手で失敗にする」(NFR-302、`POST /api/analysis/jobs/:id/fail` 運営者だけ) | `failed (internal)` | 同上 |
| 実行中に原本が削除 (EDGE-203) | 何もしない。ワーカーは取得済みなら完走し、成果物は保存する | `done` | — |

再実行 (REQ-101 / 103): `POST /api/analysis/jobs { match_video_id, stage }` (利用者、メンバー確認)。原本が `ready` でなければ 409 と再アップロードの案内 (REQ-203)。新しいジョブ id = 新しい `batch_id` なので、消費側の置き換え規則 (SSA REQ-112 / ai-draft-loop REQ-103) がそのまま効く。実行中があれば 409 (REQ-102)。

## 進捗と通知 (VAJ-5) 🔵

- ワーカーが `POST /progress { processed_ms }` を 30 秒に 1 回以上 (NFR-002)。本体は `progress_ms` を更新するだけ (events には残さない)。
- 画面は `analysis_jobs` を RLS で SELECT し、Supabase Realtime (`postgres_changes` on `analysis_jobs`) で更新を受ける 🟡。Realtime が無くても 30 秒ごとの再読み込みで NFR-002 は満たす。
- 推定の解析時間 (NFR-202) = `total_ms × 係数` (既定 1.5、`runtimeConfig.analysis.etaFactor`、実測で更新)。
- 完了通知 (REQ-301): 試合一覧で `analysis_job_events` の `done` / `failed` のうち「まだ見ていないもの」(`seen_at` はクライアントの localStorage 🟡) をバッジで出す。試合画面には「ラリー確認へ」(1 段目) / 「注釈の確認へ」(2 段目)。

## 費用と運営者 (VAJ-5) 🔵

- `duration_sec` (ワーカーの実測)、`gpu_sec` (基盤の報告)、`cost_estimate = gpu_sec × 単価` を完了処理で書く (REQ-303)。
- 運営者のジョブ一覧 (NFR-302): `GET /api/analysis/admin/jobs` (service role、呼べるのは運営者 = `runtimeConfig.analysis.operatorUserIds` 🟡)。全 Group の状態・失敗率・処理時間・費用。「実行中のまま」を手で失敗にする操作もここ。利用者の画面には費用を出さない。
- 分析数 (REQ-006) はビュー `analysis_usage`。billing (ADR-019) が入ったら `POST /api/analysis/jobs` の冒頭で上限を見る (REQ-201)。

## 保護 (NFR-101 / 102、REQ-401) 🔵

- 台帳の SELECT はメンバー (RLS)。書くのはサーバーだけ。
- ワーカーは**そのジョブの**: 動画の GET URL、`analysis/<job_id>/` への PUT URL、コールバック用トークン、しか持たない。別の試合・別の Group・選手名には届かない。
- コールバックは `Authorization: Bearer <job token>`、本体は `job_id` から HMAC を再計算して照合。`status = running` 以外は 409。
- 成果物は原本と同じバケットの `analysis/` 配下。利用者には URL を渡さない (本体が読んで取り込む)。特徴量は原本の削除後も残す (REQ-004。原本の hold とは独立)。
- 秘密 (ADR-014 追補に足す): `NUXT_ANALYSIS_PROVIDER_API_KEY` (基盤)、`NUXT_ANALYSIS_CALLBACK_SECRET` (トークンの HMAC)、`NUXT_ANALYSIS_CALLBACK_BASE_URL` (ワーカーから見た本体の URL。Preview では Preview の URL)。

## ADR-010 追補の 5 条件への対応 🔵

| 条件 | 本設計 |
|---|---|
| 1. 秘密はサーバー側 runtimeConfig だけ | 上の 3 つ + video-upload の S3 の鍵。クライアントバンドルに入れない (`server/utils/analysis/**`) |
| 2. 最初に利用者とメンバー確認、その後に service role | 利用者が呼ぶルート (再実行、一覧) は `serverSupabaseUser` → メンバー確認。内部ルート (コールバック、掃除) は利用者の代わりにジョブトークン / `x-cron-secret` を照合 |
| 3. SSR の読みには使わない | 台帳の読みは RLS 下の composable (`useAnalysisJobs`)。サーバーは書く・署名する・基盤と話すだけ |
| 4. SQL 関数 + RLS の二重の守り | `analysis_jobs` はクライアントから書けない。状態遷移は SQL 関数 `analysis_job_transition(job_id, to_status, ...)` に閉じ、不正な遷移 (done → running など) を関数が拒む |
| 5. 統合テストは dev の DB とバケットで CI | ワーカーの代わりに**フェイクのワーカー** (テストが成果物を PUT し、コールバックを叩く) で起動 → 完了 → 取り込みを 1 本通す。基盤は `provider = 'fake'` で呼ばない |

## 採用しなかった選択肢

| 案 | 却下理由 |
|---|---|
| ワーカーが DB (service role) を直接更新する | ワーカーに恒久の鍵を渡すことになる (REQ-401 / NFR-102)。コールバック + ジョブトークンなら漏れてもそのジョブだけ |
| 本体がポーリングで基盤の状態を見る (コールバック無し) | Vercel Hobby の Cron は 1 日 1 回。30 秒以内の進捗 (NFR-002) が出せない。ポーリングは掃除 (時間切れ) にだけ使う |
| 1 ラリーごとに 2 段目を起こす | コールドスタートと最低課金が 1 ゲーム 40 回。セット単位に |
| 試合の確認完了まで 2 段目を待つ | ラリー確認が全部終わるまでショットの下書きが見えない。セット単位なら次のセットを確認している間に走る |
| 成果物を Supabase Storage に置く | バケットが 2 つになり、鍵も 2 組。原本と同じ R2 に `analysis/` 配下で置けば署名 URL の仕組みも同じ |
| 候補ファイルを DB の jsonb に直接保存する | 特徴量 (数十 MB) は DB に向かない。成果物は全部バケット、DB にはマニフェストだけ |
| 運営者が手元で作った候補の手動登録 (REQ-302) | 不採用 (作者決定 2026-12-08) |
| 2 段目で動画を再取得して再解析する | 1 段目の特徴量 (骨格・シャトル座標) を `features_from` で渡して再利用する。原本が消えていても 2 段目が動く (REQ-004 の狙い) 🟡。再計算が要る場合 (モデルの版が変わった) は `requested_outputs` に `features` を含めて動画から |

## 人が判断すること

1. **実行基盤を Modal にする** (2026-12-14 決定済み。RunPod / Fly GPU との比較は上の表。単価は 2026-12 時点の桁で、契約前に確認する)。アカウント作成と API キーの発行、Vercel Encrypted env / CI Secrets への投入は作者の操作。切り替えは `provider.ts` の 1 ファイル。
2. **2 段目はセット単位** (セットを閉じたとき)。訂正は次のジョブか確認完了時にまとめる。
3. **コールバック方式** (ワーカー → 本体、ジョブトークン)。ワーカーは DB に触らない。
4. **特徴量は原本の削除後も残す**、置き場は同じバケットの `analysis/<job_id>/features/`。利用者の削除要求 (video-upload REQ-010) では消さない (解析結果と同じ扱い)。消すなら別の要件。
5. 費用の単価と推定係数は runtimeConfig の仮の値。運営者の判定は `operatorUserIds` (仮。管理者ロールが入れば置き換え)。
6. 2 段目で 1 段目の特徴量を再利用する契約 (`features_from`) を v1 に含めた。ワーカー側 (#142) の実装の負担になるなら v1 では「動画から再解析」だけにして `features_from` を任意のまま使わない。

## 実装での差分 (VAJ-2 #137、2026-12-14) 🔵

マイグレーション `20261214100000_video_analysis_job_jobs.sql` は [database-schema.sql](database-schema.sql) を転写し、次を足した / 変えた。

- **`analysis_job_create(match_video_id, stage, requested_outputs, input, total_ms, provider, created_by)`** を追加 (service role 専用)。原本の状態の検査 (1 段目は `ready` かつ未削除。2 段目は行があればよい)、部分一意索引の違反を `active_job_exists` の例外に読み替え、`queued` のイベントを同じトランザクションで書く。VU-4 の `onVideoReady` と再実行 (VAJ-5) はこの 1 つを呼ぶ。基盤の起動 (Modal) は VAJ-3 の `startServeStage` がこの後に `transition(running)` と一緒に行う。
- **`analysis_job_events.seq` (identity)** を追加。同一トランザクションの複数行は `created_at` が同値で並びが不定 (inbox #179 と同じ)。並びは `seq` が正本。
- `analysis_job_transition`: `failed` に `error_kind` が無ければ意味の分かる例外 (`error_kind_required`)。`deadline_at` は payload の `duration_ms` が無ければ `total_ms` (区間の長さ) から。
- `analysis_usage` の `count` / `sum` を integer に (JS の number で読む)。
- 候補ファイルの手動登録 (旧 REQ-302) は作らない (運営が手で入る経路は無い。作者決定 2026-12-13)。Issue #137 の完了条件に残っていた項目はこの理由で対象外。
- TS: `app/utils/video-analysis-job/jobs.ts` (`buildServeInput` 純関数 = 入力の写し、区間 = first_serve − 5 秒 〜 match_end か末尾。`createServeJob` / `transitionJob` / `progressJob` / `sweepTimeouts` / `analysisUsage` の包み)、型 `app/types/video-analysis-job.ts` と `app/types/video-upload.ts` (設計の interfaces.ts の台帳の部分)。例外の文言 `'<code>: ...'` を `jobErrorCode` で読み替える。
- `server/api/analysis/**` のルートと `runtimeConfig.analysis` は VAJ-3 / VAJ-5 で。本単位は SQL 関数 + 包みまで (VU-2 と同じ切り方)。

## 実装での差分 (VAJ-3 #138、2026-12-21) 🔵

- **起動の入口**: `server/utils/analysis/start.ts` の `startServeStage(deps, matchVideoId, by)` = `createServeJob` (queued、VAJ-2) → `launchJob` (`buildWorkerInput` → `provider.startJob` → `running`)。video-upload の `evaluateReady` は起動の関数を引数で受け (`ReadyStarter`)、Nitro のルートが `startServeStage` を渡す。統合テストは queued だけの既定のまま。
- **基盤の設定が無ければ queued のまま** (`providerConfigured`)。本番に Modal の鍵 (#202) が入るまでジョブは溜まる。入った後に溜まった queued を起動する口は VAJ-5 の再実行で (本 PR では `launchJob` を関数として置くだけ)。
- **Modal の呼び方** (`provider.ts`): badkichi-ai がデプロイする web endpoint に `POST <endpoint>/jobs { input, timeout_sec }` → `{ call_id }`、`POST <endpoint>/jobs/<call_id>/cancel`。認証は Modal の proxy auth (`Modal-Key` / `Modal-Secret`、鍵は `<token id>:<token secret>`)。SDK は使わない (Node から Python 関数を spawn する公式の口が無い)。ワーカー側の endpoint の実装は badkichi-ai (#142 の扱い)。
- **特徴量の PUT URL** は `features_prefix_put` のテンプレートではなく、ファイル名ごと (`FEATURE_FILE_NAMES`: pose / shuttle / court / audio_onsets / identity) に署名 URL を渡す (S3 の署名はキーを固定するため)。契約 v1 §1 の 🟡 を確定。
- **完了処理** (`complete.ts`): マニフェストの検査 (版、要求した成果物の揃い、**キーが `analysis/<job_id>/` の下か**) → `output_received` イベント → 成果物を service role で読み sha256 を照合 → 1 段目は `importCandidates` (batch_id = job_id、`ai_model_version` は候補ファイルの `source.model_version` が優先、無ければ `worker_version`)、2 段目は `applyImport` → `imported` イベント → `done` (outputs、duration_sec、gpu_sec、cost_estimate = gpu_sec × `gpuPricePerSec`)。検査や照合に失敗したら `failed` にして 422 を返す。
- **掃除** (`POST|GET /api/internal/analysis/sweep`): `x-cron-secret` か `Authorization: Bearer` (Vercel Cron は `CRON_SECRET` を Bearer で送るので、Vercel の env `CRON_SECRET` と `NUXT_CRON_SECRET` に同じ値を入れる)。`vercel.json` の `crons` に 1 日 1 回 (18:00 UTC = 03:00 JST)。
- `renew-urls` は作っていない (12 時間で足りる見込み。必要になったら)。運営者の手動 fail と再実行の利用者ルートは VAJ-5。

## 実装での差分 (VAJ-4 #139、2026-12-21) 🔵

- **起動の契機**: ラリー確認で**セットを閉じた**とき (`useRallyReview.closeSet` 成功後、`onSetClosed` → `POST /api/analysis/jobs { match_id, stage: 'shots', set_id }`)。best effort で、起動に失敗しても閉じる操作は成立する (再実行は VAJ-5)。
- **区間** (`buildShotsSegments`): そのセットの未削除ラリーのうち打刻 (`video_start_timestamp_ms`) のあるものを打刻順に並べ、開始 = 打刻、終了 = 次の打刻 (最後は +15 秒、動画の末尾で切る)。`serving_team` を添える。`server_slot` は rallies に無いので渡さない。
- **特徴量の再利用**: 同じ原本の 1 段目で `done` かつ `outputs.files.features` があれば `features_from_job_id` に入れ、要求する出力は `draft` だけ。無ければ `draft` + `features` (動画から)。
- **原本が ready でなければ起こさない** (v1)。契約の `video.url` が必須のため。REQ-004 の「原本が消えても特徴量で動く」は、特徴量だけで完走できるワーカーができてから `video.url` を任意にする。
- `POST /api/analysis/jobs` は `stage: 'serve'` も受ける (再実行の口。画面の導線は VAJ-5)。
- 完了処理の 2 段目は `parseDraftJson` + `match_id` / `batch_id` の照合 (VAJ-3 の security-review) のまま。該当ラリーの下書きだけが入り、確定済みの値は `applyImport` の規則で上書きされない (REQ-103)。

## 実装での差分 (VAJ-5 #140、2026-12-21) 🔵

- **進捗の更新** (REQ-202 / NFR-002): Realtime は使わず、`useAnalysisJobs` が queued / running の間だけ 30 秒ごとに `GET /api/analysis/by-match/:matchId` を読み直す。読み出し時に `deadline_at` を過ぎた running を `failed (timeout)` に落とす (`failTimedOut`)。
- **推定時間** (NFR-202): `eta_sec = 残り区間 (ms) / 1000 × etaFactor (1.5)`。queued は全体、running は残り。
- **失敗の案内** (NFR-201): `failureAdvice`: video_unreadable → 再アップロード、calibration_missing → 再校正、internal / timeout / provider → 再実行 (続くなら運営へ)、contract_mismatch → 運営が対応中。候補 0 件 (REQ-105) は `outputs.files.candidates.counts.normal = 0` で判定し撮り方の案内。
- **完了通知** (REQ-301): 試合一覧が `analysis_job_events` (RLS) を埋め込み、done / failed のうち端末の既読 (`localStorage` の `analysis-seen:<match_id>`) より新しいものをバッジに。動画ページを開くと既読。
- **再実行** (REQ-101): 動画ページの「再実行」→ `POST /api/analysis/jobs { stage: 'serve' }` (done / failed のとき)。2 段目の再実行はセットを閉じ直す経路のまま (ボタンは無し)。
- **運営者** (NFR-302 / REQ-303): `GET /api/analysis/admin/jobs` (全 Group、`error_detail` と費用つき)、`POST /api/analysis/jobs/:id/fail` (running / queued を手で failed に)、`POST /api/analysis/admin/launch-queued` (鍵の投入後に溜まった queued を起動)。画面は `/admin/analysis`。運営者は `runtimeConfig.analysis.operatorUserIds` (`NUXT_ANALYSIS_OPERATOR_USER_IDS`、カンマ区切りの auth.users.id)。
- 利用者向けの応答からは `error_detail` / `cost_estimate` / `gpu_sec` を落とす (`stripOperatorFields`)。billing の上限 (REQ-201) は未導入のまま。

## 実装での差分 (VAJ-3b #225、2026-12-22) 🔵 — ワーカー側 (badkichi-ai) の Mac 版

人の決定 (2026-12-22): badkichi-ai 側の作業もこのキューで扱う (#142 = 扱う)。順番は **Mac をワーカーにして dev で先に通し、Modal (#202 の鍵) は後**。

- **置き場所**: `~/dev/badkichi-ai/badkichi_worker/` (公開リポジトリの外、git 管理なし。README に使い方)。入口は契約どおり `python -m badkichi_worker.run_job input.json`。
- **受け口 (Mac)**: `python -m badkichi_worker.server` (`badkichi_worker/run_server.sh` で起動) が 127.0.0.1:8787 で Modal の web endpoint と同じ形 (`POST /jobs { input, timeout_sec }` → `{ call_id }`、`POST /jobs/<call_id>/cancel`) を受け、`run_job` をサブプロセスで起動する。認証は本体と同じ `Modal-Key` / `Modal-Secret` ヘッダ (値はキーチェーンの `NUXT_ANALYSIS_PROVIDER_API_KEY` を両者が読む)。同時 1 本。本体の `provider.ts` は無変更 (`provider = modal` のまま endpoint を Mac に向けるだけ)。
- **1 段目の中身 (v1 = `badkichi-ai@2026-12-22+serve-clf-v1`)**: 動画を全部取得 → ffmpeg で区間を 1280 幅・30 fps に正規化 (回転はコンテナのタグに任せる) → YOLO11n-pose (imgsz 960、MPS) で全フレームの枠と 17 点 → コートの 4 隅からホモグラフィ (`court_homography.py` と同じ座標系: x 0〜6.1、y 手前 +6.7 / 奥 −6.7) → 姿勢の分類器 `totsuka/serve_clf60.pkl` (HANDOFF §9-11 (3)、thr 0.3・min-run 8 = normal、min-run 5 で増える分 = low) → スロットの分類器 `totsuka/server_slot.pkl` ([−20, +2] フレームの平均) → 候補ファイル v1 (`id` は uuid、`src = clf`、`box` = 採用スロットの枠、`rally_end_hint_ms` は無し)。
- **入れていないもの (覆せる)**: 追跡 (TrackNet) 由来の候補との和集合 (20/23) は、TrackNet が M2 で実時間の 13 倍かかるため Mac 版では外した。分類器単独 (18/23・余分 8) で出す。2 段目 (`shots`) は未対応で `/fail internal` を返す。`gpu_sec` は null (Mac は課金なし)。`renew-urls` は使わない。
- **特徴量**: `pose.parquet` (t_ms, frame, det, box, conf, kp_x[17], kp_y[17], kp_conf[17]、polars zstd)、`court.json` (H と座標系)、`manifest.json` (抽出器とライセンス: yolo11n-pose AGPL-3.0、scikit-learn BSD)。shuttle / audio_onsets / identity は出さない (マニフェストの tables に無いものは無いと読む)。
- **速さ**: 戸塚 (1280×720 30 fps) の 60 秒区間で 68 秒 (取得と正規化込み)。44 分の試合は 45〜60 分の見込み。
- **本体 (dev) の設定**: キーチェーン (`scripts/harness/dev-env.sh`) に `NUXT_ANALYSIS_PROVIDER_ENDPOINT = http://127.0.0.1:8787`、`NUXT_ANALYSIS_CALLBACK_BASE_URL = http://localhost:3000`、`NUXT_ANALYSIS_PROVIDER_API_KEY` / `NUXT_ANALYSIS_CALLBACK_SECRET` / `NUXT_CRON_SECRET` (ランダム)、`NUXT_ANALYSIS_OPERATOR_USER_IDS` (運営画面用、この PR で名前を追加)。dev サーバーは `dev-env.sh run` で起動する。
- **Modal 版へ**: 同じ `run_job` を Modal の関数で包み、web endpoint を `server.py` と同じ形で出す。GPU になれば TrackNet の和集合と 2 段目を足す (次の周、#202 の後)。
- **2 段目 (shots) の Mac 版 (同日追加)**: 音だけで打刻の下書きを出す (`badkichi_worker/shots.py` / `audio.py`、HANDOFF §9-14 / §9-15)。区間をまとめて覆う範囲の音声を 16 kHz で抜き、`audio_common.py` の立ち上がりのピーク (1.5 sd、間隔 0.35 秒) をピークの分類器 `totsuka/audio/audio_hit_clf.pkl` (しきい値 0.3) で絞り、打刻 = ピーク − 0.06 秒。shot 1 (サーブ) は人が確定した `from_ms`。**ラリーの終わりは入力に無い** (`to_ms` は次のサーブ or +15 秒)。当初は採用したピークの間隔が 2.0 秒を超えたら終わりとみなしていた (手元 5 ラリー 36 打: 無制限 再現 31/36・適合 31/77 → 2.0 秒 29/36・29/58) が、短いラリーが 1 打で切れて候補が出ない (作者の報告 2026-12-27: 第 3 ラリーが 119.13〜119.93 s)。**VAJ-5 (#326、作者の指示 2026-12-27「全部出す」) から既定は打ち切り無し**: 区間内の候補を全部出し、余計な候補は人が却下する (`BADKICHI_SHOTS_END_GAP_MS` で以前の挙動に戻せる。ワーカー `badkichi-ai@2026-12-27c`)。dev の大嶋坂井 第 1 セットでは打刻の下書きが 92 → 186 (ラリーあたり中央値 5)。打者・球種・打点は出さない。`rally.end_ms` は最後の打刻。特徴量は `audio_onsets.parquet`。処理は数秒。 **1 打目 (サーブ) の打った瞬間の推定 (VAJ-4f #283、2026-12-28)** は `segments[].server_slot` に立つ人の手首の速さの山 + 音の吸着で試したが、打点から中央値 0.2〜0.6 秒ずれて ±0.25 秒に届かず**既定オフ** (`BADKICHI_SERVE_INSTANT=1` で入れる。数字と次の手は `serve-instant.md`)。 **終了の推定 (VAJ-3c) の直し (VAJ-5b #337、2026-12-28)**: 区間の末尾を切り詰める「足元の動きが落ちる時刻」は、開始 + 1.5 秒以降の最初の静止だったので、開始が 1 段目の構えの検出 (サーブの 1〜4 秒前) になるとサーブ前の静止を終わりと取り、区間がサーブより前で切れて候補が出なかった (作者の報告: 大嶋坂井 ラリー 9 が 2 打しかない。開始 229.0 s、サーブ 233.0 s、旧推定の終わり 230.5 s)。動き出し (移動平均が閾値以上になる最初の時刻) のあとでだけ終わりを探し、動き出しが無ければ切り詰めない (`badkichi-ai@2026-12-28b`)。dev の人の打刻 30 ラリーで、人の最後の打刻より前で切るラリーは旧 1 → 新 0。
- **契約 v1 に `match_id` を追加** (任意項目の追加、版は 1 のまま): 2 段目の draft.json に `match_id` が要るが、`WorkerJobInput` に無かった (統合テストのフェイクは知っていたので気づかなかった)。`buildWorkerInput` が `job.match_id` を渡す。
- **Modal 版の骨組み** `badkichi_worker/modal_app.py` (未デプロイ): 同じ `run_job` を T4 の関数に包み、`POST /jobs` / `POST /jobs/<id>/cancel` を `fastapi_endpoint(requires_proxy_auth=True)` で出す。#202 の鍵が入ってから `modal deploy` して検証する。
- **次の改善の種**: ラリーの終わりを 1 段目の `pose.parquet` (`features_from`) の静止から決めれば、音の打刻の適合が 71〜82% (区間既知のときの数字) に戻る見込み。

## 実装での差分 (VAJ-3c #233、2026-12-22) 🔵 — 2 段目のラリーの終わりを 1 段目の姿勢から決める

- **問題**: 2 段目の `segments[].to_ms` は次のサーブ (または +15 秒) なので、音の打刻はラリー後のシャトル拾い・靴音まで拾い、適合 56〜58% (#231)。
- **探索 (戸塚 100 ラリー、dev の 1 段目の `pose.parquet`、正解の last_hit_ms と比較)**: 「全員の静止の始まり」(`serve_common.stillness` と同じ定義) は次のサーブ直前にしか現れず中央値 +8.3 秒・検出 43/100 で不採用。「コート内の選手の足元の平均移動 (px/フレーム、1280 幅・30 fps) の 1.5 秒移動平均が 3.0 を下回る最初の時刻」(開始 + 1.5 秒以降) は 97/100 で見つかり中央値 +0.69 秒、|誤差| ≤ 2 秒 75/97、2 秒以上早い 7。手首の速さを足しても改善しない (ラリー中の足元移動 中央値 4.3 px/f、終了後 2.0)。
- **採用**: ワーカー `badkichi_worker/rally_end.py` (`PoseMotion.end_of`)。`run_job.trim_segments_by_pose` が `features_from.files` の `pose.parquet` + `court.json` を読み、`to_ms = min(to_ms, 推定の終わり + 1000 ms)`。特徴量が無い・読めないときは従来どおり (失敗にしない)。
- **契約 v1 の任意項目の追加**: `features_from.files` (ファイル名ごとの署名 GET URL)。これまでマニフェストの署名 URL しか渡しておらず、ワーカーは表 (pose.parquet) を読めなかった。`buildWorkerInput` が `FEATURE_FILE_NAMES` ぶん presign する。
- **結果 (戸塚 第 1 セット 39 ラリー・正解 284 打、±0.25 秒、手元の評価)**: 切り詰めなし + 間隔 2.0 秒の規則 = 再現 80% / 適合 58% → 終わりの推定 + 余裕 1000 ms = **再現 76% / 適合 71%** (余裕 500 ms なら 76% / 74%、1500 ms なら 77% / 69%)。
- **残る誤差の種**: 2 秒以上早く切る 7/97 (長いラリーの途中の静かな打ち合い) と、ネット前の短い応酬 (0.35 秒の最小間隔)。次は終わりの推定に音 (最後のピークの後に静かになる) を組み合わせる余地。
- **`end_ms` の定義との関係 (ADL-10 #319、2026-12-28)**: 作者決定で `end_ms` は「シャトルが止まった瞬間」(ai-draft-loop REQ-032)。今の下書きの `end_ms` (音の最後の打点) は定義より早く、この姿勢の終わり推定を `end_ms` の第一候補にする案と、正解 (人のフレーム合わせ) の貯め方・書き出し・列の追加は `rally-end.md`。

## 実装での差分 (VAJ-5b #235、2026-12-23) 🔵 — 進捗の段階

- **問題**: ワーカーの `/progress` は解析 (姿勢検出) が始まってから送るので、動画の取得 (44 分で 4〜5 分) と正規化 (1 分) の間は `progress_ms = 0` のまま、画面は 0% で止まって見える (#232、人の観察)。
- **契約 v1 の任意項目**: `/progress` の本文に `phase: "download" | "prepare" | "analyze"`。ワーカーは段階が変わるとき即時に 1 回送る (1 段目: 取得前 → 正規化前 → 最初のフレーム。2 段目: 取得前 → 音声の抽出前 → 抽出後)。
- **本体**: `analysis_jobs.phase` 列 (追記マイグレーション `20261223100000`)。進捗ルートは `phase` が変わったときだけ service role で更新 (running の行だけ)。`JobsByMatch` と `GET /api/videos/by-match` の `latest_job` に含める。イベントには残さない (進捗と同じ扱い。設計の「進捗はイベントにしない」に合わせた)。
- **画面**: 取得中・準備中は % を出さず文言だけ (`video.analysis.phase.*`)、進捗バーは不定 (indeterminate)。解析中は従来どおり n%。
- **ワーカーの守り**: 起動直後の `/progress` は本体がまだ running に遷移していない瞬間に 409 になり得る (基盤の受け付け → 遷移の順)。進捗の 409 は「連続 3 回かつ開始から 60 秒以降」で初めて停止と見なす。

## 実装での差分 (VAJ-3d #236、2026-12-23) 🔵 — Modal (GPU) 版の 1 段目に追跡由来の候補との和集合

- **何を足したか**: `badkichi_worker/tracknet_union.py`。CUDA があるとき (Modal の T4)、または `BADKICHI_TRACKNET=1` のとき、分類器の候補に追跡由来の候補を合わせる: TrackNetV3 (`external/TrackNetV3/predict.py`、**InpaintNet 無し**) → `shuttle_track.py` (種は TrackNet の可視区間、run_clip.py と同じ) → `hitter_from_track.py` → `serve_detect_3still.py --pattern ab1 --still-px 1.0 --min-rest 6 --server-rule moving_rel` → `serve_combine.py --mode union --min-rest 6` (HANDOFF §9-16 の最良)。既存スクリプトはそのまま、作業ディレクトリ `ws/` に HANDOFF と同じ配置 (`track/<clip>_*.csv`、`train/manual/pre_<clip>/<clip>_ball.csv`、`train/H_f600.npy` = 入力の 4 隅から作った H) を作ってサブプロセスで呼ぶ。追跡由来の候補のスロットは側 (near/far) と左右 (サーバー自身から見た) から `server_slot_clf.slot_of` と同じ対応で付け、分類器だけの候補は分類器のスロット。失敗したら分類器単独に戻し、マニフェストの warnings に `tracknet_union_failed`。
- **InpaintNet は使わない**: 補間で可視率がほぼ 100% になり、「TrackNet が見えているか」を手掛かりにする規則 (serve_combine の min-rest の tnfollow、shuttle_track の「人物枠の中の候補は TrackNet 由来だけ」) が壊れ、Modal の 60 秒の検証で 3/3 → 1/3 (余分 3) に落ちた。HANDOFF の数字は生の TrackNet (可視率 26%) のもの。
- **Modal の image**: TrackNetV3 のコードと重み (`ckpts/TrackNet_best.pt` 136 MB、InpaintNet の重みは使わないが同梱)、`shuttle_track.py` ほか 4 本、pip に tqdm / pandas / pillow / parse / pycocotools。`run_job` の memory を 16 GB に。検証用に `modal run … ::test_job --input-path <json>` (コールバック無し、dev R2 の署名 URL で入出力)。
- **Mac では動かさない**: TrackNet の実行中に Mac が落ちた (2026-12-23、人の判断: ローカルで重い処理はしない)。Mac 版は分類器単独のまま。
- **結果 (Modal T4、戸塚 590〜650 秒、正解 3 サーブ)**: 和集合 **3/3・余分 0**、スロット 3/3 (分類器単独は 3/3・余分 1)。TrackNet の可視率 30%。所要 246 秒 (取得 45 秒 [700 MB の原本全体]、姿勢 25 秒 = 72 fps、TrackNet 157 秒、追跡 42 秒)。5 分の区間の計測は進捗ファイルに。
- **結果 (Modal T4、戸塚 590〜890 秒 = 5 分、正解 12 サーブ)**: 和集合 **12/12・余分 2**、スロット 11/12 (分類器単独は 17 件 = 余分 5)。所要 1463 秒 = 区間の 4.9 倍: 取得 6 秒、姿勢 106 秒 (85 fps)、**TrackNet 1120 秒 (実時間の 3.7 倍)**、追跡 199 秒。44 分に外挿すると約 3.6 時間、T4 $0.000164/秒で **約 $2.1 / 試合**。期限 (5 × 区間) と同じ桁なので、ワーカーは残り時間が「4.5 × 区間 + 5 分」に満たなければ和集合を飛ばして分類器単独にする (warnings に `tracknet_union_skipped_budget`)。
- **次の手 (費用・時間)**: TrackNet は predict.py が CPU でフレームを読む構造なので cpu を増やす (4 → 8) か、TrackNet を候補の前後 (分類器の候補 ± 15 秒) だけに限る (HANDOFF の採点はクリップ単位だったので同等の精度が見込める)。どちらかで 44 分を 1 時間以内に収めるのが目標。

## 実装での差分 (VAJ-3f #248、2026-12-23) 🔵 — 和集合の TrackNet の時間を 1/6 に

- **律速の特定 (Modal T4、戸塚 5 分、正解 12 サーブ)**: TrackNet の predict.py は全フレームを 1 プロセスで読んで 512×288 に縮小してから推論する。cpu 4 → 8 で 1120 → 996 秒、推論回数を 1/8 にする `--eval_mode nonoverlap` で 1016 秒と、どちらも効かず、**入力の動画を先に ffmpeg で 512×288 に縮めて渡す**と 175 秒 (6 倍速)。`--large_video` (流し読み) は TrackNetV3 側の例外で不採用。候補の前後 ±15 秒だけに限る案は、分類器の候補が 15 秒おきに出るため窓が区間全体を覆い、不採用。
- **採用**: `tracknet_union.py` は既定で縮小した動画を TrackNet に渡し (`BADKICHI_TRACKNET_DOWNSCALE=1`)、座標を ×(W/512, H/288) で戻す。`UNION_TIME_FACTOR` 4.5 → 2.0。5 分で 539〜543 秒 (区間の 1.8 倍)。44 分に外挿で **約 80 分・約 $0.8 / 試合** (元 3.6 時間・$2.1)。
- **精度の差**: 元の解像度 12/12・余分 2 (スロット 11/12) → 縮小 11/12・余分 3 (スロット 11/11)。落ちた 1 本 (730.6 秒) は分類器の候補としては出ているが、`serve_combine --min-rest 6` の「後 2 秒の TrackNet 可視数が多い方を残す」規則で、縮小後の可視の分布が変わって別の候補が残った。12 本の標本なので差は目安。費用を優先して縮小を既定にし、`BADKICHI_TRACKNET_DOWNSCALE=0` で元に戻せる (覆せる)。
- **観察**: 既定値 (環境変数なし) で縮小が効かなかった実行が 1 回あった (job aa20、デプロイ直後)。明示 (`_worker_opts`) では効いた。デプロイ直後の呼び出しが前の版のコンテナに乗った可能性。次に出たら追う。

## 実装での差分 (VAJ-3g #249、2026-12-23) 🔵 — 特徴量 shuttle.parquet

- 和集合が走ったジョブ (Modal、TrackNet 有り) は、TrackNet の予測を `features/shuttle.parquet` (列 `t_ms` [元動画の先頭からの ms], `x`, `y` [正規化した 1280 幅の画像座標。512×288 で推論した値を戻したもの], `visible`, `conf` [TrackNet の csv に確信度が無いので null]) として PUT し、`features/manifest.json` の `tables` に `shuttle`、`extractors` に `shuttle: TrackNetV3 (MIT)` を載せる。和集合を飛ばしたジョブ (予算不足・Mac 版・失敗) では出さない。
- Modal T4 の 60 秒で確認: 1800 行、可視 640、polars で読める。所要 127 秒 (コンテナが温まっていたため)。

## 実装での差分 (VAJ-6a #254、2026-12-25) 🔵 — dev の解析先を Modal `dev` 環境に、検証環境を Vercel Preview に

人の判断 (#250、2026-12-25): dev の解析は Modal の `dev` 環境で動かし、コールバック先は Vercel の `dev` ブランチ Preview にする (案 A)。Mac は解析にも検証にも使わない (TrackNet の実行中に Mac が落ちた、#248)。検証環境そのものを localhost から Preview に移す文書の改訂は HARNESS-11 (#255)。

### 環境の表

| 環境 | 本体 (コールバック先 = `NUXT_ANALYSIS_CALLBACK_BASE_URL`) | Supabase | R2 バケット | Modal 環境 | ワーカーの endpoint (`NUXT_ANALYSIS_PROVIDER_ENDPOINT`) |
|---|---|---|---|---|---|
| prd | `https://badkichi.vercel.app` (Vercel Production、`main`) | prd `novhoxtyidbmoqihiurz` | `badkichi-videos-prd` | `prd` | `https://kotatsuwarming-blip-prd--badkichi-worker-endpoint.us-east.modal.run` |
| dev | `https://badkichi-git-dev-kotatsu-s-projects.vercel.app` (Vercel Preview、`dev` ブランチの固定 URL) | dev | `badkichi-videos-dev` | `dev` | `https://kotatsuwarming-blip-dev--badkichi-worker-endpoint.us-east.modal.run` |

- Modal の環境は同じワークスペースの中の名前空間。アプリ名はどちらも `badkichi-worker`、デプロイは `modal deploy -e <env> badkichi_worker/modal_app.py` (badkichi-ai の README)。コードは同じで、違うのは呼び出し元 (本体) と、本体が渡す署名 URL の先 (R2 の dev / prd) だけ。ワーカー自身は DB にも R2 の鍵にも触らない (契約 v1) ので、環境ごとの秘密は Modal 側には無い。
- Proxy Auth Token (`Modal-Key` / `Modal-Secret`) は 1 本を `prd` と `dev` の両方に許可した (`modal workspace proxy-tokens allow <id> dev`)。本体の `NUXT_ANALYSIS_PROVIDER_API_KEY` は Production / Preview で同じ値でよい。分けたくなったらトークンをもう 1 本作って Preview だけ差し替える (覆せる)。
- デプロイ直後の注意 (HARNESS-14 #381、2026-12-28): `modal deploy` と同じ分に起こしたジョブが**前の版**で走ることがある (RE-2 #372 で 1 回、2026-12-25 の job aa20 も同じ疑い)。ジョブを起こす前に `modal app history -e dev badkichi-worker` で新しい版が一番上に出たのを確かめ、結果の `worker_version` (完了マニフェスト / log.txt) が狙った版か見る。配備上限のあいだも解析ジョブは既存の Preview から起こす (localhost の endpoint は Mac の受け口なので起こせない)。
- 2026-12-25 の確認: `dev` にデプロイ済み (`modal app list -e dev` で deployed)。`/health` はトークン無しで 401 (proxy auth が効いている)。トークン付きの 200 は Preview の環境変数が入ってから本体経由で確かめる (手元のキーチェーンの `NUXT_ANALYSIS_PROVIDER_API_KEY` は Mac ワーカー用の乱数で、Modal のトークンではない)。

### Vercel Preview に入れる環境変数 (値の投入は人、#250)

Vercel の環境変数の一覧 (2026-12-25 に読み取り) では、Supabase の公開 URL / 公開キー / 環境ラベルと `NUXT_SUPABASE_SECRET_KEY`、`NUXT_ANALYSIS_PROVIDER_ENDPOINT` が **Production だけ**にあり、Preview には無い。つまり今の Preview は Supabase に繋がらない (本番の DB を向いている心配は無い)。Preview を dev の検証環境にするには次を Preview スコープに足す / 直す。

| 変数 | Preview の値 | 出どころ | 公開 / 秘密 | 今の Preview |
|---|---|---|---|---|
| `NUXT_PUBLIC_SUPABASE_URL` | dev プロジェクトの URL | `.env.development` と同じ | 公開 | 無い → 足す |
| `NUXT_PUBLIC_SUPABASE_KEY` | dev の `sb_publishable_…` | `.env.development` と同じ | 公開 | 無い → 足す |
| `NUXT_PUBLIC_ENV` | `development` | `.env.development` と同じ | 公開 | 無い → 足す |
| `NUXT_SUPABASE_SECRET_KEY` | dev の `sb_secret_…` | Supabase Dashboard (dev) → API Keys | 秘密 | 無い → 足す |
| `NUXT_ANALYSIS_PROVIDER_ENDPOINT` | 上の表の dev の endpoint | この文書 | 公開 | 無い → 足す |
| `NUXT_ANALYSIS_CALLBACK_BASE_URL` | `https://badkichi-git-dev-kotatsu-s-projects.vercel.app` | この文書 | 公開 | 本番の URL が入っている → 直す |
| `NUXT_ANALYSIS_PROVIDER_API_KEY` | Production と同じ (トークンは `dev` にも許可済み) | 既に Preview にある | 秘密 | そのまま |
| `NUXT_ANALYSIS_CALLBACK_SECRET` / `NUXT_CRON_SECRET` / `CRON_SECRET` / `NUXT_ANALYSIS_OPERATOR_USER_IDS` | 既に Preview にある | — | 秘密 / 公開 | そのまま (運営者 ID は dev の `auth.users.id` であることを確認) |
| `NUXT_VIDEO_S3_ENDPOINT` / `_BUCKET` / `_ACCESS_KEY_ID` / `_SECRET_ACCESS_KEY` | 既に Preview にある (dev バケット) | — | 公開 / 秘密 | そのまま (`_BUCKET` が `badkichi-videos-dev` であることを確認) |

環境変数のほかに、Preview を外から叩けるようにする設定が 3 つ要る (どれも人の操作):

1. **Vercel の Deployment Protection**: 今は Preview 全体に Vercel Authentication (Standard Protection) が掛かっていて、Preview の URL は Vercel にログインしたブラウザ以外 302 になる。このままだと Modal からのコールバック (`POST /api/analysis/...`) と Vercel Cron が届かない。Settings → Deployment Protection → **Deployment Protection Exceptions** に `badkichi-git-dev-kotatsu-s-projects.vercel.app` を足す (dev ブランチの URL だけ公開、ほかの Preview は保護のまま)。Exceptions がプランで使えなければ Vercel Authentication 自体を off にする (Preview は本番と同じくアプリのログインで守られる)。
2. **Supabase dev の Auth → URL Configuration**: Redirect URLs に `https://badkichi-git-dev-kotatsu-s-projects.vercel.app/confirm` を足す (Google ログインの戻り先。ADR-014 Runbook B-4 と同じ)。
3. **R2 dev バケットの CORS**: `AllowedOrigins` に `https://badkichi-git-dev-kotatsu-s-projects.vercel.app` を足す (ブラウザが署名 URL でパートを直接 PUT する。`docs/design/video-upload/r2-setup.md`。無いと Preview でアップロードが CORS で落ちる、#134 の記録)。

Preview 側の環境変数は Vercel が次のデプロイから反映する。入れたら `dev` ブランチを push し直す (空コミットで可) か、Deployments から Redeploy する。確認は Preview の URL でログイン → 動画をアップロード → 解析 (Modal `dev`) → 進捗 → 完了まで 1 本 (3 分の抜粋で可)。

### 決めたこと (覆せる)

- Preview スコープは「すべての Preview」に dev の値を入れる (Vercel のブランチ別の Preview 変数は使わない)。feature ブランチの Preview も dev を向くので、誤って本番を触る経路が無い。ブランチ別にしたくなったら Vercel 側で `dev` ブランチに限定できる。
- Deployment Protection は dev ブランチの URL だけ例外にする (他の Preview は保護のまま)。
- Proxy Auth Token は prd / dev で共用 (上記)。

## 実装での差分 (VAJ-6b #260、2026-12-27) 🔵 — dev の解析に区間の上限を入れて Modal の費用を抑える

人の指示 (2026-12-27): 「無駄に dev で解析することで Modal の課金が大きくなることは防ぎたい」。ADR-020 未決 3 (推論環境の費用上限) の dev 側の答え。

- **仕組み**: ワーカー (`badkichi_worker/run_job.py`) は環境変数 `BADKICHI_MAX_SEGMENT_SEC` を読み、1 ジョブで解析する区間の合計がそれを超えたら打ち切る。1 段目は `segment` の `to_ms` を `from_ms + 上限` に詰める。2 段目は `segments` (確定したラリー) を開始順に並べ、合計が上限に収まる先頭の分だけ処理する (最低 1 ラリー)。打ち切ったらログに `segment cap:` の行、マニフェストの `warnings` に `segment_capped:<秒>` を残す。0 / 未設定 = 無制限。
- **環境ごとの値**: Modal の Secret `badkichi-worker-limits` (環境ごとに別の値を持てる) を関数に付け、`dev` = 600、`prd` = 0。コードとイメージは両環境で同じ。変えるときは `modal secret create badkichi-worker-limits BADKICHI_MAX_SEGMENT_SEC=<秒> -e <env> --force` のあと再デプロイ (Secret は起動時に読む)。
- **費用の見積り (dev)**: 1 ジョブ ≤ 600 秒 × 区間の 1.8 倍 (縮小版 TrackNet、VAJ-3f) ≈ 18 分の T4 ≈ **$0.2 / ジョブ**。44 分の試合を dev で誤って回しても上限は同じ。Modal の無料枠 ($30 / 月) で 100 ジョブ以上。
- **本体側は変えない**: Preview の画面からは通常どおり解析を起こせる。打ち切られたジョブは完了 (done) として候補が入り、`warnings` は運営のジョブ一覧 (`/admin/analysis`) で見える。~~利用者向けの「先頭 10 分だけ解析しました」の表示は作らない (dev だけの挙動のため)。~~ → **SSA-13 #295 (2026-12-28) で覆した**: 本番でも「最初のサーブ〜試合終了」の区間の指定が短いときに同じ見え方 (候補が尽きて「すべて確認した」と出る) になる (inbox #290)。`app/utils/video-analysis-job/coverage.ts` の純関数 `partialCoverage` が、1 段目の `input.segment` と `warnings` の `segment_capped:<秒>` から「解析は m:ss まで」を導き (末尾 = `to_ms`、打ち切りがあれば `from_ms + 上限`)、試合の終わり (`match_end_ms`、無ければ動画の末尾) より 1 秒以上手前なら、ラリー確認の「候補が尽きた」の箱を「解析は m:ss までです。続きは動画ページで『最初のサーブ』を m:ss に動かして再実行するか、M で手で入れる」に替え、動画ページの解析の状態にも同じ 1 行を出す。上限があれば「(解析は 1 回に N 秒までです)」を添える。
- **採らなかった案**: Modal のワークスペース全体の支出上限 (prd も止まる)。本体で `development` のとき区間を切る (ワーカーを別の経路から叩いたときに効かない)。dev では解析を禁止 (Preview での通し確認ができない)。

### 決めたこと (覆せる)

- 上限は 600 秒 (10 分)。5 分の検証動画 (戸塚 590〜890 秒) が収まり、サーブ検出の数字 (12 本) を dev でも再現できる長さ。
- 打ち切りは失敗ではなく完了 + warning (dev の確認では「動いたか」が見たいので、途中で止めても結果が返る方がよい)。

## 実装での差分 (VAJ-6c #266、2026-12-27) 🔵 — 600 秒の解析で TrackNet の和集合が落ちる原因と対処

- **現象**: Modal `dev` で 600 秒 (18000 フレーム) を解析したとき、TrackNet の `predict.py` が `dataloader.py _next_data` の例外で exit 1 になり、和集合が分類器だけに退避した (ジョブ cca177a9、inbox #262)。4 秒・5 分 (9000 フレーム) では出ていなかった。
- **原因**: ワーカーは 9000 フレームを超えると `--large_video` (フレームを全部メモリに載せない `Video_IterableDataset`) を使う。その `__iter__` は、フレーム数が窓の長さ (seq_len = 8) の**倍数**のとき最後に空の窓が残り、埋め草のために `frame_list[-1]` を参照して `IndexError` になる (TrackNetV3 上流の不具合)。18000 = 8 × 2250 で踏んだ。5 分は 9000 フレームちょうどで `--large_video` を使わない経路だったので無事だった。実行環境 (メモリ・CPU) は原因ではない。
- **対処**: `external/TrackNetV3/dataset.py` の `Video_IterableDataset.__iter__` に「窓が空なら終わる」を 1 行足す (badkichi-ai 側、予測結果は変わらない: 空の窓を捨てるだけ)。ロジックの再現 (7 / 16 / 9000 / 9001 / 18000 フレーム) で、修正前は 8 の倍数だけ IndexError、修正後は全部通り最後のフレームまで窓が出ることを確かめた。
- **5 分の結果への影響**: 無し (9000 フレームは `--large_video` を使わない経路で、そこは触っていない)。
- **検証**: 修正版を Modal `dev` に出し、Preview から同じ 44 分の動画 (上限 600 秒) を再解析して、ログに `union failed` が出ず `tracknet: visible` と `union: … from tracking` が出ることを見る (結果は PR 本文)。
- **残る注意**: `--large_video` の経路は 1 プロセスでフレームを読む (num_workers 無し) ので、44 分 (79200 フレーム) では TrackNet だけで実時間の 1.8 倍前後かかる見込み。費用の見積り (VAJ-3f の 1.8 倍) はこの前提。

## 実装での差分 (VAJ-4d #273、2026-12-27) 🔵 — 2 段目の区間に「サーブ時点のスロット → 選手」を渡す (本体側)

- 設計: [hitter-draft.md](hitter-draft.md) §3-1 / §3-3 / §4 (VAJ-4b #267)。打者の解決は**起動時に本体が `segments[].slot_players` を渡し、ワーカーが uuid を出す** (取り込みと画面は変えない)。
- `app/utils/video-analysis-job/slot-players.ts` (純関数 `slotPlayersOf` / `teamPlayersOf`): サーバー = サーブ側の `server_position`、レシーバー = 対角線 (相手の同じ名前のコート)、相方 = 反対側。チームと左右 → 画面のスロットは既存の `teamSideToSlot(…, camera_near_team)`。`camera_near_team` が無い・名簿に主役が居ない・チームの人数が 1 でも 2 でもない・サーバーとレシーバーが同じ、のどれかなら付けない。
- `buildShotsSegments(rallies, durationMs, tailMs, teams)` に 4 つ目の引数 (セットの選手)。`startShotsStage` が rallies の select に 4 列 (`server_position, server_player_id, receiver_player_id, camera_near_team`) を足し、`set_player_positions` を 1 回読む (読めなくても起動は止めない = `slot_players` 無しで進む)。
- 契約 v1 への追加 (版は 1 のまま): `segments[].slot_players` (任意)、`features/tracks.parquet` (`FEATURE_FILE_NAMES` に追加 = 署名 PUT が 1 本増えるだけ)、draft v1 の shot に補助項目 `hit_slot` (`server_slot` と同じ形)。
- **補助項目** (設計に無かった実装の差分): `hit_slot` をそのまま `ai_predictions` に足すと `ai_draft_field_states` に出て、一括確認が `ai_draft_apply_current_value('shot', …, 'hit_slot')` で「unknown shot field」の例外になり、未確認も 0 にならない。そこで migration `20261227170000` で状態の導出から補助項目を除き、列への適用を no-op にした (関数の CREATE OR REPLACE だけ。GRANT / RLS は変えない)。本体側の一覧は `AUX_SHOT_FIELDS` (`app/utils/ai-draft/draft-json.ts`)。確認モード (`buildRallyDrafts`) も同じ一覧で弾く。評価 (VAJ-4e) は `ai_predictions` の `shot_candidate` 行を anchor (rally_id + shot_number) で shots に結合して読む。


## 実装での差分 (VAJ-7b #414、2026-12-28) 🔵 — 2 段目が球種の候補 3 つを出す (ワーカー側)

設計 [shot-type-draft.md](shot-type-draft.md) §3 の実装。本体のコード変更は無し (契約・取り込みは変えない。確認モードの候補ボタンは VAJ-7c #415)。

- **ワーカー** (badkichi-ai、版 `badkichi-ai@2026-12-28f+2026-12-28-st1`、Modal `dev` に配備済み): `badkichi_worker/shot_type.py` (特徴量の定義 `features_for_rally` を学習と推論で共有、`ShotTypeModel`、`shot_type_drafts`)。`run_job.run_shots` で打刻 → 打者のあとに呼び、shot の `shot_type` を `{ top, candidates: 上位 3 つ }` + 行の `score` = 1 位の確率 + `meta.model` (`serve_table` / `with_pos` / `no_pos`) + `meta.features` で出す。`BADKICHI_SHOT_TYPE=0` で止まる。モデルが無い・失敗したら球種を出さないだけ (2 段目は失敗にしない)。
- **打点の下書き (ML-20 #448、2027-01-01)**: 同じ足元の (cx, cy) を正規化座標 (`hit_x = cx / 6.1`、`hit_y = 0.5 + cy / 13.4`) に写し、shot `hit` として出す (score 0.5 固定、`BADKICHI_HIT_POSITION=0` で止める。ADL-21b の「出さない」を作者が覆した)。詳細は [hit-position.md](hit-position.md)。
- **位置の出所**: `hitter.PoseTracks.foot_cy_at` (打者と見た追跡の、打刻 ±3 フレームの足元のコート座標 cy の中央値) を `hitter_for_segments(positions_out=…)` で受け取り、ネットからの距離 0〜0.5 に直す (`|cy| / 13.4`。学習側は人の打点 `|hit_y − 0.5|`)。打者が決まらないラリー・打は位置なしのモデル。
- **学習**: `export_training.py --shot-labels` が人手の球種ラベルを `train/shot_labels/<日付>.json` に書き出し (dev 1,203 打、4 試合)、`train_shot_type.py --out models/<版> --holdout-match 南区` が位置あり / なしの 2 本を **1 つの pickle** `shot_type_clf.pkl` に入れる (設計は 2 ファイルだったが、Modal の同梱が `*_no*.pkl` を除くので 1 ファイルに。held-out 版 `shot_type_clf_no南区.pkl` はその規則で同梱されない)。記録は `shot_type_manifest.json`。
- **版**: `models/2026-12-28-st1/` = champion `2026-12-27-p1` の pkl をコピー + `shot_type_clf.pkl`。1 段目と音の分類器は変えていない。
- **数字** (学習時、試合を 1 つ抜く交差検証 995 打): 位置あり 1 位 62.0% / 3 候補 89.0%、位置なし 36.1% / 66.2%。南区 602 打を外して測った held-out: 59.6% / 86.7% (位置あり)。
- **dev での確認**: 戸塚区ミックス 古武あすかVS大嶋坂井 セット 1 (30 ラリー) で 2 段目を再実行 (ジョブ `618021b5`、33 秒)。224 打すべてに球種の下書き (サーブ 30 = 固定表、位置あり 80、位置なし 114)。確認モードの種別の行に「予測: serve_short 88% / drive 64% / push 97% / drop 53% (低確信度の色)」が出た。top の分布: smash 46、serve_short 30、push 24、drop 19。
- **manifest**: `features/manifest.json` の extractors に `shot_type` を追加。

## 実装での差分 (ADL-21b #426、2026-12-30) 🔵 — stage `shots_refine` (2 段目の後半: 人の時刻から打者・球種を作り直す)

- 台帳 `analysis_jobs.stage` に `shots_refine` を追加 (CHECK のみ、migration `20261230170000`)。二重実行の防止は (video, stage) なので `shots` と並走できる。`analysis_job_create` は変更なし。
- 契約 v1 への追加 (版は上げない): `segments[].shots: [{ shot_id, shot_number, timestamp_ms }]` (shots_refine だけ)。`requested_outputs = ['draft']`、`features_from` 必須。成果物は draft v1 (`shot` + anchor、`timestamp_ms` は無い)。完了処理 (`complete.ts`) は `shots` と同じ経路で取り込む。
- 起動は人の操作 (確認モードの段 2 / 3 のボタン) だけ。起動条件・設計は [../ai-draft-loop/two-pass-confirm.md](../ai-draft-loop/two-pass-confirm.md) §5。
