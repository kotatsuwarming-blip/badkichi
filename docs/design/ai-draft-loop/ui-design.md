# ai-draft-loop 確認モードの UI 設計 (ADL-3 #114)

対象: REQ-010 〜 017、NFR-001、AC-011 〜 019。既存の注釈スタジオ (`annotate.vue`) に 4 つ目のモード「確認」を足す。
新しいサーバーも表も置かない (architecture.md §アーキテクチャパターン)。

## 画面

```
┌ モードバー: 決まり方 | 種別 | 全ショット | 確認 [done/total %] ─ 続きから ┐
├ 動画 (ラリーの開始 → 終了を 1 回再生して停止。, . で延長) │ 確認パネル        ┤
│                                                            │ 第 n セット ラリー m  未確認 k 項目  低確信度 j  経過 s 秒 │
│                                                            │ [一括確認 (Enter)] [一括却下 (X)] [前 (B)] [次 (N)] [低確信度へ (Tab)] │
│                                                            │ ラリー: 開始時刻 / サーブ側 / サーバー / 決まり方 / 落下点 … │
│                                                            │ 1 打目: 打球時刻 / 打者 / 種別 / 打点                       │
│                                                            │ 2 打目: …   3 打目 (行なし、確認で作られる): …             │
│                                                            │ 焦点の項目の訂正手段 (キー / フレーム送り / コート図)          │
│                                                            │ 閾値 [0.6]  無操作 [60 s]  キー一覧                       │
└ ラリー一覧 (既存) ──────────────────────────────────────────────────────────────┘
```

項目の 1 行 = `項目名 | 現在: (shots / rallies の列) | 予測: (ai_predictions の最新値、訂正済みならその値) | 確信度 | 状態`。
確信度が閾値未満か不明 (score null、EDGE-003) の行は左に警告色の帯 (REQ-014)。焦点の行は枠で囲む。

## 操作とキー (REQ-011 〜 013、REQ-015)

| キー | 動き | 衝突の確認 |
|---|---|---|
| Enter | ラリーを一括確認 (`confirm_rally_drafts`) → 次の未確認ラリーへ。全部確認済みなら 0 件で移動だけ (EDGE-005) | 他モード未使用 |
| X | ラリーを一括却下 (`reject_rally_drafts`)。その場に留まり「決まり方パスで入力し直す」導線 (REQ-012) | 種別キーに X は無い |
| ↑ ↓ | 項目の焦点を移動 | 他モード未使用 |
| Tab | 次の確信度の低い項目へ (末尾から先頭へ回る) | 他モード未使用 |
| N / B | 次 / 前のラリー (確認せずに移動) | 種別キーに N / B は無い |
| 種別キー (1〜9 0 D P Q W E U、1 打目 S R D)、1 / 2、1〜6 | **焦点の項目だけ**が解釈する: 種別 / 打者 / 決まり方の訂正 (corrected 1 件 = 1 操作) | 既存パスと同じ割当。焦点が無ければ無視 |
| ← → (Shift で 10) / F | 焦点が打球時刻・開始時刻のとき、1 フレーム (1000/30 ms) 送って動画を合わせる / F で確定 | 他モード未使用 |
| コート図のタップ | 焦点が打点・落下点のとき、座標を訂正 (落下点はライン外も可) | 既存コンポーネント |
| Space / J / K / L | 動画 (既存 VideoPlayer) | 据え置き |
| Backspace | 直前の操作の取り消し (他モードの patch)。確認モードの確定は追記のみで取り消せない | 据え置き |

キー一覧はパネル内の「キー一覧」で開く (REQ-015)。

## 動画 (REQ-010)

ラリーの窓 = `rallies.video_start_timestamp_ms` (無ければ予測 `start_ms`) → 予測 `end_ms` (無ければ最後のショットの時刻 + 3 秒、それも無ければ + 15 秒)。
決まり方パスと同じ通し方式 (1 回再生して停止、`,` `.` で延長)。等速。

## 作業時間 (REQ-016 / 017、EDGE-002)

`useConfirmPass` がラリーに入った時刻と項目に焦点が当たった時刻を持ち、キー・クリックのたびに `activity`、`visibilitychange` で `hidden` / `visible` を記録する。
確定時に `leadTimeMs(events, now, { idleThresholdMs })` (`utils/ai-draft/lead-time.ts`) で 60 秒超の無操作とタブ非表示を除いた時間を出し、
一括確認は `confirm_rally_drafts(p_rally_id, p_lead_time_ms)` (ラリー属性にその値、ショットに 0 は SQL 側)、項目の訂正は `resolve_ai_drafts` の `lead_time_ms` に入れる。
閾値は画面で変えられる (設定値)。

## データの流れ

- 読み: RPC `ai_draft_field_states(match_id)` (項目ごとの最新の予測と確定) + `ai_predictions.anchor` (shot_candidate の宛先)。RLS で自 Group に絞られる。
- 書き: `confirm_rally_drafts` / `reject_rally_drafts` / `resolve_ai_drafts` (ADL-1 / 2 の SQL 関数)。確定後に rallies / shots を読み直す (一括確認で shot 行が増える)。
- 純関数 `utils/ai-draft/confirm.ts`: ラリーごとのまとめ、巡回順、低確信度、次の未確認、キー → 訂正値、フレーム送り。
- `useConfirmPass` (composable) は session の構造的部分型と io (DB 往復) を deps に受ける。`utils/ai-draft/confirm-io.ts` が Supabase client で io を作る。

## 下書きの無い試合 (REQ-104 / AC-017)

`ai_draft_field_states` が 0 行なら「下書きがありません」を出すだけ。他の 3 モードは触らない。

## 採らなかった案

- 確認モードを別ページにする: 動画・ラリー一覧・undo を二重に持つことになる。既存スタジオのモードとして足す方が小さい。
- 項目の訂正を一覧の中のセレクトボックスで行う: マウス操作が増え NFR-001 (訂正 5 秒) に届きにくい。既存パスと同じキー割当に揃えた (REQ-013)。
- ラリー確認 (serve-start-assist の rally_candidate) をこの画面で扱う: 別単位 (SSA-2 〜 4) の責務。ここは rally / shot / shot_candidate だけ。
