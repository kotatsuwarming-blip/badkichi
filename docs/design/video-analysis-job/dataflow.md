# video-analysis-job データフロー

**作成日**: 2026-12-13 (VAJ-1、Issue #129)
**関連**: [architecture.md](architecture.md) / [worker-contract-v1.md](worker-contract-v1.md) / [requirements.md](../../spec/video-analysis-job/requirements.md)

## 全体 🔵

```mermaid
flowchart LR
    VU[video-upload<br>ready] -- "onVideoReady" --> S[Nuxt サーバー<br>server/api/analysis + server/utils/analysis]
    S -- "INSERT queued → running<br>progress / done / failed" --> D[(Postgres<br>analysis_jobs / analysis_job_events)]
    S -- "startJob (入力 JSON)" --> P[GPU 基盤 (Modal)]
    P --> W[解析ワーカー<br>badkichi-ai のコンテナ]
    W -- "GET 動画 (署名 URL)" --> B[(R2 バケット<br>files/md5/.. と analysis/<job>/..)]
    W -- "PUT 候補 / 下書き / 特徴量 / ログ (署名 URL)" --> B
    W -- "progress / complete / fail<br>(ジョブトークン)" --> S
    S -- "GET 成果物 (service role)" --> B
    S -- "importCandidates (1 段目)<br>applyImport (2 段目)" --> A[(ai_predictions<br>rally_candidate_imports)]
    A --> R[ラリー確認 (SSA-2) /<br>注釈の確認 (ADL-3)]
    R -- "セットの確定 → segments" --> S
    C[Vercel Cron 1 日 1 回] -- "sweep (時間切れ)" --> S
    U[利用者の画面] -- "SELECT (RLS) / Realtime" --> D
```

## 1 段目: `ready` → サーブ候補 (REQ-001 / 003 / 004 / 005、VAJ-2 / VAJ-3) 🔵

```mermaid
sequenceDiagram
    participant VU as video-upload (evaluateReady)
    participant S as サーバー (startServeStage)
    participant D as analysis_jobs
    participant P as 基盤 (Modal)
    participant W as ワーカー
    participant B as バケット (R2)

    VU->>S: onVideoReady(match_video_id)
    S->>D: INSERT (stage serve, queued, input の写し, total_ms = 区間の長さ)
    Note over D: 部分一意索引: 実行中があれば失敗 → skipped (REQ-102)
    S->>S: issueVideoReadUrl (12h)、出力の PUT URL (analysis/<job>/..)、jobToken
    S->>P: startJob(WorkerJobInput, timeout = min(5 × 長さ, 24h))
    P-->>S: provider_call_id
    S->>D: transition(running, deadline_at)
    P->>W: 起動 (input.json)
    W->>B: GET 動画 (署名 URL) → ローカルに保存
    W->>W: 正規化 (1280 幅・30fps・回転) → 検出 (姿勢・TrackNet・分類器) → 候補 + 特徴量
    loop 30 秒ごと
        W->>S: POST /progress {processed_ms}
        S->>D: analysis_job_progress
    end
    W->>B: PUT candidates.json / features/* / log.txt
    W->>S: POST /complete {manifest}
    S->>S: 版の検査 → 成果物を GET → sha256 照合
    S->>S: importCandidates({batchId: job_id, file, aiModelVersion: worker_version})
    S->>D: transition(done, outputs, duration/gpu/cost)、イベント imported / done
    Note over S: 試合画面に「ラリー確認へ」(REQ-002)。候補 0 件なら撮影条件の案内 (REQ-105)
```

## 2 段目: セットの確定 → 下書き JSON (REQ-107、VAJ-4) 🔵

```mermaid
sequenceDiagram
    participant R as ラリー確認 (SSA-4 セットを閉じる)
    participant S as サーバー (startShotsStage)
    participant D as analysis_jobs
    participant W as ワーカー
    participant B as バケット
    participant A as ai-draft-loop (applyImport)

    R->>S: segments = セットの確定 rally [{rally_id, from_ms, to_ms}] (+ players?)
    S->>D: INSERT (stage shots, queued)。直近の 1 段目の features を features_from に
    S->>W: startJob (video.url は原本があれば。無ければ features_from だけ 🟡)
    W->>B: GET 特徴量 (features_from) または動画
    W->>W: 区間ごとに打刻・打者・球種 → 下書き JSON v1 (shot_candidate + rally)
    W->>B: PUT draft.json / features/* (区間分)
    W->>S: POST /complete {manifest}
    S->>A: applyImport(draft) — batch_id = job_id、確定済みは触らない (REQ-103)
    S->>D: transition(done)
    Note over S: 試合画面に「注釈の確認へ」。訂正した区間は次のジョブに同梱
```

## 失敗と時間切れ (REQ-101 / 106、EDGE-201 / 204、VAJ-3 / VAJ-5) 🔵

```mermaid
stateDiagram-v2
    [*] --> queued: INSERT (onVideoReady / 再実行 / セット確定)
    queued --> running: 基盤が受け付けた (provider_call_id)
    queued --> failed: 基盤が拒んだ (provider)
    running --> done: /complete → 版 OK → 取り込み OK
    running --> failed: /fail (video_unreadable / calibration_missing / internal)
    running --> failed: /complete の版が不一致 (contract_mismatch)
    running --> failed: deadline_at 超過 (timeout) — 読み出し時 or sweep → cancelJob
    running --> failed: 運営者が手で (internal)
    failed --> [*]: 再実行は新しいジョブ (REQ-101)。原本が無ければ再アップロードへ (REQ-203)
    done --> [*]
```

- `failed` から `running` に戻る遷移は無い (`analysis_job_transition` が拒む)。再実行は常に新しい行 = 新しい `batch_id`。
- `done` の候補 0 件 (REQ-105) は `outputs.files.candidates.counts.normal = 0` で見分ける。

## 権限と秘密の流れ (REQ-401 / NFR-101 / 102) 🔵

| 主体 | 持つもの | 届く範囲 |
|---|---|---|
| ブラウザ | 利用者の JWT | 台帳の SELECT (RLS)、`POST /api/analysis/jobs` (メンバー確認) |
| 本体のサーバー | service role、R2 の鍵、基盤の API キー、コールバックの HMAC 秘密 | 全部。ただし利用者とメンバーを確認した後 (ADR-010 追補) |
| ワーカー | そのジョブの: 動画の GET URL、`analysis/<job>/` の PUT URL、ジョブトークン | その動画と自分の成果物とコールバックだけ。DB・鍵・選手名は無い |
| Cron | `x-cron-secret` | sweep だけ |
| badkichi-ai (学習側) | service role (CLI、`export_*` と同じ) | 成果物の特徴量は `analysis_jobs.outputs` のキーからバケットを読む (DVC と同じバケット) |
