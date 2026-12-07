# video-upload データフロー

**作成日**: 2026-12-08 (VU-1、Issue #128)
**関連**: [architecture.md](architecture.md) / [requirements.md](../../spec/video-upload/requirements.md)

## 全体 🔵

```mermaid
flowchart LR
    U[利用者のブラウザ] -- "md5・メタデータ・同意" --> S[Nuxt サーバー<br>server/api/videos]
    U -- "パートを直接 PUT (署名 URL)" --> B[(S3 互換バケット 1 つ<br>R2: files/md5/..)]
    S -- "マルチパート開始/完了<br>署名 URL の発行" --> B
    S -- "台帳・hold・イベント" --> D[(Postgres<br>match_videos / holds / events)]
    S -- "onVideoReady" --> J[video-analysis-job<br>1 段目のジョブ]
    J -- "issueVideoReadUrl" --> S
    J -- "GET (署名 URL)" --> B
    R[serve-start-assist / ai-draft-loop] -- "video_clear_hold(correction)<br>確認完了" --> D
    A[badkichi-ai (DVC)] -- ".dvc に md5 を記録 = 登録<br>video_register_dvc" --> D
    A -. "dvc pull (同じバケット)" .-> B
    C[Vercel Cron 1 日 1 回] -- "purge" --> S
```

## アップロード (REQ-001 〜 007、VU-3 / VU-4) 🔵

```mermaid
sequenceDiagram
    participant U as ブラウザ
    participant S as サーバー (server/api/videos)
    participant B as バケット (R2)
    participant D as match_videos

    U->>U: 同意の 4 点 (学習利用は既定オン)、撮影の仕方を表示
    U->>U: ファイル検査 (形式・大きさ・長さ・fps・回転: mediainfo.js)、md5 (hash-wasm)
    U->>S: POST /api/videos/uploads {match_id, md5, size, meta, consent}
    S->>S: メンバー確認、上限、同じ試合の有効な原本 (REQ-107)
    alt 同じ md5 のオブジェクトが既にある
        S->>D: status = uploaded (アップロード不要)
        S-->>U: {match_video_id, already_uploaded: true}
    else 進行中の uploading がある (再開)
        S->>B: ListParts(upload_id)
        S-->>U: {match_video_id, upload_id, part_size, uploaded_parts[]}
    else 新規
        S->>B: CreateMultipartUpload(files/md5/..)
        S->>D: INSERT status = uploading, upload_id, upload_expires_at = +24h
        S-->>U: {match_video_id, upload_id, part_size, uploaded_parts: []}
    end
    loop 残りのパート (3〜4 並列)
        U->>S: GET /uploads/:id/parts?from&to
        S-->>U: 署名つき PUT URL (1 時間)
        U->>B: PUT part
        B-->>U: ETag
    end
    U->>S: POST /uploads/:id/complete {parts[]}
    S->>B: CompleteMultipartUpload → HeadObject (大きさ照合)
    S->>D: status = uploaded, event uploaded
    U->>S: PATCH /api/videos/:id {first_serve_ms, match_end_ms?, court_corners?}
    S->>S: evaluateReady
    alt 同意・メタデータ・校正・最初のサーブが揃った
        S->>D: status = ready, event ready, video_add_hold(correction), (learning)
        S->>S: onVideoReady → video-analysis-job が 1 段目のジョブを作る
    else 校正が無い
        S-->>U: ready にならない。静止画の上で 4 隅を求める (REQ-201)
    end
```

## 保持の理由の一生 (REQ-008 / 103 / 104 / 105 / 106 / 108、VU-5) 🔵

```mermaid
stateDiagram-v2
    [*] --> uploading: POST /uploads
    uploading --> uploaded: complete
    uploading --> deleted: 24h 超過 (Abort, REQ-102)
    uploaded --> ready: 同意+メタ+校正+最初のサーブ
    ready --> ready: hold の付け外し (correction / learning / eval)
    ready --> 削除予定: 有効な hold = 0 かつ DVC 未登録 (+7 日)
    削除予定 --> ready: hold が付け直された (EDGE-101)
    削除予定 --> deleted: 猶予を過ぎて purge
    ready --> deleted: 利用者の削除要求 (REQ-010) / 差し替え (REQ-107) / 放置 90 日 (REQ-104)
    deleted --> [*]
```

| 出来事 | 誰が | hold | 記録 |
|---|---|---|---|
| `ready` | video-upload | `correction` を付ける。学習同意があれば `learning` も | events: ready, hold_set ×1〜2 |
| 評価専用に指定 (`matches.eval_holdout = true`) | ai-draft-loop の取り込み → `matches` のトリガ | `eval` を付ける (学習同意が無ければ例外、REQ-106) | hold_set |
| 確認完了 | ai-draft-loop REQ-029 (サーバー側) | `correction` を外す | hold_cleared、残り 0 なら delete_scheduled |
| 確認完了の取り消し (新しい確定) | ai-draft-loop REQ-030 | `correction` を付け直す | hold_set、delete_cancelled |
| 学習用の書き出しが DVC に登録 | badkichi-ai (`video_register_dvc`) | `learning` を外す。以後は物理削除の対象外 | dvc_registered |
| 学習同意の取り消し | 利用者 (PATCH learning-consent) | `learning` を外す。登録済みなら運営者に版の破棄を通知 | learning_revoked、(dvc_orphaned) |
| 利用者の削除要求 | 利用者 (DELETE) | 無視して直ちに削除 | deleted (user_request)、登録済みなら dvc_orphaned |
| 猶予を過ぎた | purge | — | deleted (no_hold) |
| 放置 90 日 (`correction` のみ、`eval` 無し、DVC 未登録) | purge | — | deleted (stale)。事前に利用者へ通知 (通知の口は VAJ-5 の通知と揃える 🟡) |

## 署名 URL の発行 (契約 1、REQ-007 / 202 / NFR-102) 🔵

```mermaid
sequenceDiagram
    participant J as video-analysis-job (サーバー内)
    participant V as video-upload (server/utils/video-storage)
    participant D as match_videos
    participant B as バケット

    J->>V: issueVideoReadUrl(match_video_id, 43200)
    V->>D: status = ready かつ deleted_at IS NULL か
    alt ready でない
        V-->>J: 例外 (REQ-202)
    else
        V->>B: presign GetObject (12h)
        V-->>J: URL (ログに出さない)
    end
```

## 物理削除 (purge、VU-5) 🔵

```mermaid
flowchart TD
    C[Vercel Cron → POST /api/internal/videos/purge<br>NUXT_CRON_SECRET] --> F[video_delete_candidates()]
    F --> E{候補ごと}
    E --> K{同じ storage_key を参照する<br>未削除の行が他にあるか}
    K -- ある --> M[台帳だけ deleted (オブジェクトは残す)]
    K -- 無い --> O[DeleteObject] --> M
    M --> L[event deleted (理由: no_hold / stale / upload_expired / group_deleted)]
```
