# ai-draft-loop タスク概要

**作成日**: 2026-12-06 (ADL-1、Issue #112)
**総タスク数**: 6 件 (GitHub Issues と 1 対 1。キューは Issues なので、進捗は Issue と PR で追う)

## 関連文書

- **要件定義書**: [requirements.md](../../spec/ai-draft-loop/requirements.md) / [acceptance-criteria.md](../../spec/ai-draft-loop/acceptance-criteria.md)
- **アーキテクチャ**: [architecture.md](../../design/ai-draft-loop/architecture.md)
- **データフロー図**: [dataflow.md](../../design/ai-draft-loop/dataflow.md)
- **インターフェース定義**: [interfaces.ts](../../design/ai-draft-loop/interfaces.ts)
- **migration**: [database-schema.sql](../../design/ai-draft-loop/database-schema.sql)

> 注: タスクの板は GitHub Issues (`loop:task`)。本書は Issue と要件・設計の対応表で、TASK 番号は Issue 番号に揃える。
> 各タスクは `/next-task` が 1 周で 1 つ取り、PR で閉じる (ADR-020 §4 L0)。

## フェーズ構成

| フェーズ | 成果物 | Issue | 依存 |
|---|---|---|---|
| Phase 1 基盤 | migration (2 表 + matches 列) / RLS / 型再生成 / AC-001 | #112 ADL-1 | #110 (closed) |
| Phase 2 導出と書き出し | 状態導出・作業時間集計・学習用/評価用書き出しの SQL 関数と純関数 | #113 ADL-2 | #112 |
| Phase 2' 取り込み | 下書き JSON v1 の契約と取り込み経路 (service role) | #102 A3 | #97 (closed)、実質 #112 |
| Phase 3 確認モード | annotate.vue の 4 つ目のモード、lead_time_ms 計測 | #114 ADL-3 | #112 #113 #117 |
| Phase 4 統計 | 未確認割合の表示と注意表示 | #115 ADL-4 | #112 |
| 要件追補 | 試合単位の「確認完了」と hold correction を外す信号 | #133 ADL-0b | #110 (closed) |

## Phase 1: 基盤 (#112 ADL-1、本 PR)

#### TASK-0112: 二層スキーマのマイグレーションと RLS
- [x] **タスク完了** (PR が開いた時点で完了扱い。マージで Issue が閉じる)
- **タスクタイプ**: DIRECT (migration) + TDD (integration test)
- **要件リンク**: REQ-001 / 002 / 009 / 019 / 025〜027 / 301 / 302 / 303、AC-001
- **依存タスク**: #110 (rally_candidate の追補)
- **実装詳細**:
  - `supabase/migrations/20261206120000_ai_draft_loop_two_layer_schema.sql` (= design/database-schema.sql)
  - `ai_predictions` / `human_resolutions` の CREATE、`matches` に eval_holdout / draft_status / draft_model_version / draft_imported_at
  - RLS: 予測は SELECT のみ (INSERT は service role)、確定は SELECT + 本人名義 INSERT、UPDATE / DELETE は両表とも無し
  - 型は gen-types CI が commit-back (手で編集しない)
- **テスト要件**:
  - [x] integration: `tests/integration/ai-draft-loop/two-layer-schema.integration.test.ts` (AC-001)
    - 自 Group の予測を SELECT できる / 他 Group は空
    - メンバーは ai_predictions に INSERT できない (service role はできる)
    - メンバーは自 Group の試合に human_resolutions を INSERT できる / 他 Group は拒否 / 他人名義は拒否 / 未認証は拒否
    - UPDATE / DELETE は両表とも影響 0 行
    - matches の新列の既定値 (eval_holdout = false、draft_status = none)
    - CHECK: rejected は value null、confirmed は value 必須
- **完了条件**:
  - [x] migration が additive のみで既存マイグレーション未改変 (CI migration-integrity)
  - [x] dev へのマージで migrate-dev が適用し、integration-test が緑
  - [x] PR が開いている (Closes #112)

## Phase 2 以降 (後続の `/next-task` が取る)

- **#113 ADL-2** (PR 済み): migration `20261206150000` に状態導出 `ai_draft_field_states`、確定 RPC `resolve_ai_drafts` / `confirm_rally_drafts` / `reject_rally_drafts`、作業時間 `ai_draft_work_time`、書き出し `export_training_resolutions` / `export_eval_current_values`、確認完了の列と履歴表。TS 純関数 `derive.ts` / `lead-time.ts` (単体 10 件)、統合 9 件。`eval_holdout` 自動付与は #102 側。2026-12-08 の作者決定 (ショット行は確定で作る、却下は存在の否定だけ) を migration `20261208160000` で反映。
- **#102 A3** (PR 済み): `draft-json-v1.md` (REQ-304 の契約)、`app/utils/ai-draft/` (draft-json / import-plan / import-apply。入口は VAJ のジョブ完了処理、運営の手作業経路は無し。取り込みは予測を置くだけで現在の値も行も作らない、行の無いショットは shot_candidate。migration `20261208150000`)、
  単体テスト 8 件 + 統合テスト 4 件 (REQ-006 〜 009 / 019、EDGE-001 / 004)。統計の未確認表示は #115 ADL-4 の範囲。候補ファイル (serve-start-assist) との関係は SSA-1 #116。
- **#114 ADL-3**: 確認モード (REQ-010 〜 017、NFR-001 / 003)。`ui-design.md` と `design-interview.md` をこのタスクで追加。
- **#115 ADL-4**: 統計の未確認表示 (REQ-023 / 024)。`stats_annotation_coverage` と同じ関数群に列を足す。

## 実行順序

```mermaid
flowchart LR
    T112["#112 ADL-1<br>migration + RLS"] --> T113["#113 ADL-2<br>導出・集計・書き出し"]
    T112 --> T102["#102 A3<br>取り込み"]
    T112 --> T115["#115 ADL-4<br>統計"]
    T113 --> T114["#114 ADL-3<br>確認モード"]
    T117["#117 SSA-2<br>ラリー確認の確定"] --> T114
    T133["#133 ADL-0b<br>確認完了の要件"] -.-> T113
```
