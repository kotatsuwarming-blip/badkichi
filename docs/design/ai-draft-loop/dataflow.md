# ai-draft-loop データフロー図

**作成日**: 2026-12-06 (ADL-1)
**関連**: [architecture.md](architecture.md) / [requirements.md](../../spec/ai-draft-loop/requirements.md)

## 全体の流れ (ADR-020 §2 / §4) 🔵

```mermaid
flowchart LR
    subgraph AI["推論側 (~/dev/badkichi-ai / video-analysis-job)"]
        B["推論バッチ<br>下書き JSON v1"]
    end
    subgraph DB["Supabase"]
        P[("ai_predictions<br>追記のみ")]
        R[("human_resolutions<br>追記のみ")]
        S[("shots / rallies<br>現在の値")]
        M[("matches<br>eval_holdout / draft_status")]
    end
    subgraph UI["Nuxt 注釈スタジオ"]
        C["確認モード (ADL-3)"]
        T["統計 (ADL-4)"]
    end
    B -- "service role<br>取り込み (A3)" --> P
    P -- "確定の無い項目だけ反映 (REQ-007)" --> S
    B -. "5 試合に 1 (REQ-019)<br>draft_status = imported" .-> M
    C -- "confirmed / corrected / rejected<br>(メンバー、本人名義)" --> R
    R -- "同じトランザクションで更新 (REQ-004)" --> S
    S --> T
    R -- "未確認の割合 (REQ-023)" --> T
    R -- "eval_holdout = false の確定 ⋈ 予測<br>学習用書き出し (REQ-020)" --> X["~/dev/badkichi-ai<br>再学習"]
    S -- "eval_holdout = true の現在の値<br>評価用書き出し (REQ-021)" --> E["evaluate.py<br>固定評価セット"]
```

## 取り込み (REQ-006 〜 009、A3 #102) 🔵

```mermaid
sequenceDiagram
    participant W as 推論バッチ (service role)
    participant I as 取り込み経路
    participant P as ai_predictions
    participant S as shots / rallies
    participant M as matches

    W->>I: 下書き JSON (batch_id, ai_model_version, match_id, predictions[])
    I->>P: batch_id の既存行を確認
    alt 同じ batch_id が既にある
        I-->>W: 何もしない (冪等, REQ-006) / input_hash が違えば拒否 (EDGE-004)
    else 新しいバッチ
        I->>S: 行が無ければ start_ms / end_ms / timestamp_ms から rallies / shots を生成 (REQ-008)
        I->>P: predictions[] を追記 (一意制約 batch_id + target + field)
        I->>S: 確定の無い項目だけ現在の値へ反映 (REQ-007)
        I->>M: 初回なら 5 試合に 1 で eval_holdout = true (REQ-019)、draft_status = imported、版と日時 (REQ-009)
        I-->>W: 件数を報告
    end
```

## 確定 (REQ-002 〜 005、ADL-3 #114) 🔵

```mermaid
sequenceDiagram
    participant U as 運営 (メンバー)
    participant C as 確認モード
    participant F as RPC (SECURITY INVOKER)
    participant R as human_resolutions
    participant S as shots / rallies

    U->>C: 1 キーで一括確認 / 項目を訂正 / ラリーを却下
    C->>F: resolutions[] (prediction_id, kind, value, lead_time_ms)
    F->>R: 追記 (RLS: メンバーかつ user_id = auth.uid())
    F->>S: 現在の値を確定の値で更新 (REQ-004)。却下は null (REQ-005)
    F-->>C: 下書き状態 (REQ-003) を返す
```

## ラリー候補 (REQ-025 〜 027、SSA-1 / SSA-2) 🔵

```mermaid
flowchart TD
    A["候補ファイル (解析ジョブ)"] -- "target_type = rally_candidate<br>field = start_ms / server_slot" --> P1[("ai_predictions<br>候補の行")]
    P1 -- "人が確定 → rally 行を作る" --> P2[("ai_predictions<br>写し: target = rally<br>source_prediction_id = 候補")]
    P2 --> R1[("human_resolutions<br>confirmed / corrected<br>prediction_id = 写し")]
    P1 -- "人が却下" --> R2[("human_resolutions<br>rejected<br>prediction_id = 候補")]
    R2 -- "負例 (label = not_serve)" --> X["学習用書き出し (REQ-020)"]
    R1 --> X
```

## 状態の導出 (REQ-003、ADL-2 #113) 🔵

項目 (target_type, target_id, field) ごとに:

1. 最新の予測 = `ai_predictions` を created_at DESC で 1 行
2. 最新の確定 = `human_resolutions` を created_at DESC で 1 行 (prediction_id が最新の予測を指すものを優先)
3. 確定が無ければ **draft**、kind = confirmed → **confirmed**、corrected → **corrected**、rejected → **rejected** (現在の値は null)

状態の列は持たない。試合単位の `draft_status` は別物 (取り込み・確認の進行を表す粗い印、REQ-009)。
