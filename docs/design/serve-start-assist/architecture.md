# serve-start-assist アーキテクチャ設計 (SSA-1 の範囲)

**作成日**: 2026-12-08 (SSA-1、Issue #116)。SSA-2 (提示・確定)、SSA-3 (抜けの検知)、SSA-4 (セット終了・再取り込み) の設計は各周で本書に足す
**関連要件定義**: [requirements.md](../../spec/serve-start-assist/requirements.md) / [note.md](../../spec/serve-start-assist/note.md)
**上位の決定**: ADR-020 §1 (ラリー確認がライブ記録を置き換える)、§2 (二層スキーマ)。ai-draft-loop の設計 ([architecture.md](../ai-draft-loop/architecture.md)) に乗る

**【信頼性レベル凡例】**: 🔵 要件・ADR・既存スキーマに根拠 / 🟡 設計で補完 / 🔴 推測

---

## 位置づけ 🔵

```
video-analysis-job 1 段目 ──候補ファイル v1──▶ importCandidates (サーバー内) ──▶ ai_predictions (rally_candidate: start_ms / server_slot)
                                                      └──────────────────────────▶ rally_candidate_imports (台帳: 付帯情報・件数・修正量)
ラリー確認の画面 (SSA-2) ◀── ai_draft_field_states + rally_candidate_imports ──┘
   └ 確定 → rally 行 + 写し (ai_draft_copy_prediction) + human_resolutions (ADL-2 の口)
```

- **候補の値は ai-draft-loop の表に、付帯情報は本単位の台帳に。** 候補の時刻とサーバーのスロットは「人が確認・訂正・却下する予測」なので `ai_predictions` (REQ-001)。tier・終了の参考値・検出の種別・枠は提示の都合で、確定の対象にしないので `rally_candidate_imports.candidates` (jsonb)。こうすると統計の「未確認」に tier が混ざらない。
- **入口はジョブ完了処理だけ。** 運営が手で候補ファイルを取り込む経路は作らない (作者決定 2026-12-08。video-analysis-job REQ-302 不採用、REQ-001 を改訂)。開発・検証は統合テストが `importCandidates` を直接呼ぶ。
- **候補 ID は 1 候補 1 つ。** ファイルの `id`、無ければ `batch_id` と候補の並び順から決定的に (`candidateId`)。下書き JSON の契約で `rally_candidate` の `target_id` を必須にした (以前は null 可で、行ごとに別 ID になる穴があった)。

## 単位の範囲 (SSA-1 〜 SSA-4) 🔵

| タスク | 内容 | 本書の節 |
|---|---|---|
| #116 SSA-1 (本周) | 候補ファイルの契約 v1、検査・正規化・変換・取り込み、台帳と修正量の RPC | 全体 |
| #117 SSA-2 | 候補の提示・確定・却下・レット、rule-engine 連携、rally 行の作成と写し、human_resolutions | 次の周で追記 |
| #118 SSA-3 | 抜けの検知 (3 つの網)、疑い区間での低しきい値候補、手動追加 | 同上 |
| #119 SSA-4 | セット終了、コートチェンジ、再取り込み (REQ-112)、ライブ記録との排他 | 同上 |

## 取り込み (SSA-1) 🔵

`app/utils/serve-assist/`:

| ファイル | 役割 | テスト |
|---|---|---|
| `candidate-file.ts` | 契約 v1 の型と検査 (版・形式。NFR-301) | 単体 |
| `normalize.ts` | EDGE-001 / 002 / 203 の正規化 (純関数)。時刻順、tier の付け直し、無視した件数 | 単体 (境界: ±1000 ms、6000 ms) |
| `to-draft-json.ts` | 下書き JSON v1 (`rally_candidate`) と付帯情報 (`CandidateMeta[]`) へ | 単体 |
| `offset.ts` | REQ-113 の長さの比較 (500 ms) と修正量 (純関数) | 単体 |
| `import-candidates.ts` | 上を束ねて `applyImport` → `rally_candidate_imports` に 1 行。service role で動く | 統合 (dev DB) |

## スキーマ (migration `20261208180000`) 🔵

`rally_candidate_imports`: `match_id`、`batch_id` (UNIQUE = ジョブ ID)、`file_version`、`ai_model_version`、`input_hash`、`source_duration_ms` / `source_fps` / `source_video_sha256`、`camera_near_team`、`counts` (normal / low / skipped[])、`candidates` (付帯情報 `[{ id, index, t_ms, tier, demoted_by, score, src, end_hint_ms, box }]`)、`offset_ms` / `offset_updated_at` / `offset_updated_by` (REQ-113)。
RLS: SELECT はメンバー (REQ-404)。INSERT は service role (ジョブ完了処理)。修正量は RPC `set_rally_candidate_offset(match_id, offset_ms)` (SECURITY DEFINER、中でメンバー確認) で試合の最新の取り込みに書く。
再実行 (REQ-112) は新しい `batch_id` の行が最新になる。前の候補の判断を捨てる処理は SSA-4。

## 提示側 (SSA-2 以降) が読むもの 🔵

- 候補の列: `ai_draft_field_states(match_id)` の `target_type = rally_candidate` (最新の版の `start_ms` / `server_slot` と状態) ⋈ 最新の `rally_candidate_imports.candidates` (tier / end_hint)。
- 最初の候補 = 利用者が入れた最初のサーブの時刻 (video-upload REQ-006、`match_videos.first_serve_ms`) に最も近い normal (REQ-114)。
- 再生時刻 = `toPlaybackMs(start_ms, offset_ms)`。`lengthAlignment(source_duration_ms, YouTube の長さ)` が aligned なら修正量を求めない。

## 採用しなかった選択肢

| 案 | 却下理由 |
|---|---|
| tier / end_hint を `ai_predictions` の field にする | 人が確定しない項目が永久に draft として残り、統計の「未確認」と作業時間の母数を汚す |
| 候補ファイルをそのまま Storage に置いて画面が読む | 版の検査・正規化・冪等が画面ごとに要る。DB に正規化して置けば RLS も 1 本 |
| 候補 ID を時刻から作る (再実行で同じ候補を同一視) | 再実行は時刻が少しずれる。REQ-112 は再実行で判断を捨てて置き換える方針なので同一視は不要 |

---

## 提示と確定 (SSA-2、#117、2026-12-13) 🔵

```
useRallyReview (composable)              persist.ts (利用者の権限、RLS)
  loadReviewSource ──▶ queue.ts ──▶ current ──┐  confirm / let ──▶ 1. 直前 rally の point_winner (REQ-006)
  sets / set_player_positions / rallies       │                   2. rally 行 + shot 1 打目 (REQ-007 / 106)
  createInitialState + applyRally (replay)    │                   3. position_overrides (REQ-108)
  stateForNextRally (decision.ts)             │                   4. ai_draft_copy_prediction × 3 (写し)
  leadTimeMs (ai-draft-loop)                  │                   5. resolve_ai_drafts (候補 2 + 写し 3、REQ-011)
                                              └  reject ─────────▶ resolve_ai_drafts (候補 2 項目 rejected、REQ-105)
                                                 undo ───────────▶ shot → override → rally を物理削除、直前の得点者を外す (REQ-010)
review.vue: YouTube の静止画 (seek + pause) と ±1.5 秒ループ、キー操作 (NFR-201)。rule-engine と record.vue は無変更 (REQ-401 / 403)
```

| ファイル | 役割 | テスト |
|---|---|---|
| `app/utils/serve-assist/slot.ts` | スロット (画面の左右) ⇄ チームと左右。手前の右 = 画面右、奥の右 = 画面左。予測と検出の比較 (none / team / side) | 単体 |
| `app/utils/serve-assist/queue.ts` | `ai_draft_field_states` の rally_candidate ⋈ 台帳の付帯情報 ⋈ 写し (source_prediction_id) → 候補の列。open / confirmed / rejected。次の候補 = 通常・open・直前の確定より後 | 単体 |
| `app/utils/serve-assist/decision.ts` | 直前ラリーの得点者 (= 確定したサーブ側)、次のラリーの状態、1 打目の input_source、human_resolutions の行 (confirmed / corrected / rejected) | 単体 |
| `app/utils/serve-assist/persist.ts` | 上の順序で DB に書く。取り消し。候補の列の材料を読む | 統合 (dev DB、利用者 A の権限) |
| `app/composables/useRallyReview.ts` | セッション: 読み込み、replay、提示、判断、取り消し、修正量 (REQ-113)。`lead_time_ms` は候補を出してからの操作の列から | (画面で確認) |
| `app/components/review/CandidateCard.vue`、`app/pages/.../review.vue` | 表示と操作。`RecordingScoreHeader` / `CourtDiagram` / `RallyHistory` / `SetSetupForm` / `VideoPane` を流用 | — |

**決めたこと**

- **候補の時刻は 2 つの基準を持つ。** 候補と候補への判断 (human_resolutions の rally_candidate 行) はファイル基準。`rallies.video_start_timestamp_ms` / `shots.video_timestamp_ms` と rally への写しは再生 (YouTube) 基準 = `toPlaybackMs(候補, offset_ms)`。既存の注釈・統計は再生基準しか知らないので、ここで変換を閉じる。
- **サーブ側の既定は検出のチーム。** rule-engine は得点者を知らないと次のサーブを出せないので、「検出のチームが直前ラリーを取った」として applyRally した結果を予測として並べる (REQ-003 / 005)。人がチームを切り替えれば予測が変わる (= 直前ラリーの得点者が変わる)。左右だけ食い違えば「予測が正しい」(既定) か「検出が正しい (入替)」(applyOverride + position_overrides、REQ-108)。「抜け」の分岐は SSA-3。
- **セットの最初とレットの直後はサーブ側を変えられない** (REQ-109 / 106)。直前ラリーの得点者が無いので、状態のサーブ側をそのまま使う。
- **取り消しは判断に void を追記してから行を物理削除する** (改訂 2026-12-14、ADL-5 #177、inbox #168 の (a))。human_resolutions は追記のみなので判断の行は残るが、最新が void の判断は学習用の書き出しに出ず、候補は未判断 (draft) に戻って再提示される。写し (ai_predictions の rally 行) も残る。
- **替えのセットがあれば続きから。** 現在のセット = winner の無い最新のセット。ライブ記録で作ったラリーも replay する (排他 REQ-205 は SSA-4)。セットが無ければ既存の `RecordingSetSetupForm` で作る (REQ-114 の「静止画の上で」は SSA-4 / VU-3 と合わせて)。
- **キー**: Enter 確定 / X サーブではない / C レット / A・B (Tab) サーブ側 / , . コマ送り 33 ms (Shift 500 ms) / R ループ再生 / S 入替 / 0 候補の時刻へ / Backspace 取り消し。`VideoPlayer` の J/K/L とは重ならない。
- **やらなかったこと (次の周)**: 抜けの疑いと低しきい値候補 (SSA-3 #118)、セット終了・最終得点・再取り込み・ライブ記録との排他 (SSA-4 #119)、検出の枠の重ね表示 (NFR-203、候補ファイルの `box` は台帳にある)、`first_serve_ms` に最も近い候補から始める (REQ-114、video-upload の列が無い)。

## 抜けの検知 (SSA-3、#118、2026-12-14) 🔵

```
useRallyReview                                  gaps.ts (純関数)
  candidate k+1 を出す ──▶ gap = measureGap(prev serve/end → candidate, position)   … (b) 間隔 (REQ-102)
                           position = gapPosition(直前ラリー後の得点, target)          … インターバルの位置は 125 秒
                           しきい値超え → suspicions に interval を自動で足す
  食い違い (slot.ts) ─────▶ 「検出が正しい (前に抜けている)」= findGap → mismatch の疑い  … (a) REQ-101
  同じ構え ───────────────▶ duplicateSetup → レット (既定) / 2 本抜け (間隔超えなら既定)   … REQ-107
  疑い区間を開く ─────────▶ candidatesIn(queue, from, to) = 低しきい値を含む open な候補   … REQ-103
                           inspectCandidate(id) で通常の列の代わりに提示 (pinned)、確定・却下は同じ経路
                           候補が無い → addManualServe(再生位置) → persistManualServe        … REQ-104
                           「抜けなし」→ closed_none (本数の突き合わせで再提示しない、EDGE-102)
  セット終了 ─────────────▶ countCheck(最終得点, history) → diff、rankGaps(...).slice(0, diff) … (c) REQ-009 / 111
                           未解決 (open) の疑いが先頭、比 = 間隔 ÷ その位置の期待値
```

| ファイル | 役割 | テスト |
|---|---|---|
| `app/utils/serve-assist/gaps.ts` | 間隔の測り方 (前サーブ / 終了の参考値)、インターバルの位置、疑い (Suspicion) の一覧の操作、同じ構え、本数の突き合わせ、区間の順位、区間内の候補 | 単体 (TC-102 / 107 / 009 / 111 / 103 / 204、EDGE-101 / 102 / 103) |
| `app/utils/serve-assist/persist.ts` `persistManualServe` | 手動追加: rally + 1 打目 (`input_source = 'manual'`)、判断は `prediction_id = null` の corrected 3 行 (REQ-011)。写しは無い | 統合 (TC-104-01) |
| `app/composables/useRallyReview.ts` | 疑いの一覧 (セッション内、REQ-204)、疑い区間の候補の固定 (pinned)、しきい値の設定、最終得点と区間の順位 | (画面で確認) |
| `app/components/review/SuspicionPanel.vue` | 開いている疑いの理由と区間 (NFR-202)、区間内の候補、手動追加、抜けなし、未解決の一覧 | — |
| `app/components/review/CountCheck.vue` | 最終得点の入力、必要本数と確定本数の差、抜けの可能性が高い区間 | — |
| `app/components/review/CandidateCard.vue` | 間隔の理由・インターバルの注記・同じ構えの選択・「抜けを探す」を追加 | — |

**決めたこと**

- **疑いはセッション内に持つ (DB に書かない)。** 疑いは「人がこれから見る場所」であって記録ではない。見た結果 (確定・却下・手動追加) は既存の行に残る。「抜けなし」の判断も残さない (次に開き直せばまた見られる)。REQ-204 の「残し方」はこれで足りる。
- **間隔は再生 (YouTube) 基準で測る。** 確定済みラリーの `video_start_timestamp_ms` と候補の `toPlaybackMs` を同じ基準に揃える。終了の参考値 (`rally_end_hint_ms`) は確定済み候補の付帯情報から rally id 経由で引く。
- **インターバルの位置の判定**は、確定したサーブ側を得点者として進めた得点 (`nextState.score`) で行う。到達点 (21 点なら 11、15 点なら 8) の 2 点前〜1 点後を「インターバルの可能性あり」とし、しきい値を 125 秒にする。しきい値を超えなければ注記だけ出す。ゲーム間は別のセットなので区間にならない。
- **同じ構え (REQ-107)** は「検出のチームが直前のサーブ側と同じで、検出の左右にいま立っている選手が直前のサーバー」。既定はレット、間隔がしきい値を超えていれば 2 本抜け。既定は選択の強調だけで、確定は人が押す (C または「2 本抜けの疑い」)。
- **「抜けを探す」(G)** は 1 つの入口にまとめた: 食い違いがあれば mismatch の疑い、無ければ間隔の疑い (しきい値未満でも区間を作る)。疑い区間の候補を確定すると区間に入った疑いが `closed_found` になり、通常の列に戻る。
- **手動追加のサーブ側**は候補と同じ「サーブ側 = 直前ラリーの得点者」の選択を使う。左右と選手は rule-engine が出す (人は入力しない)。
- **本数の突き合わせ**の最終得点はセッション内の入力 (DB に書かない)。セットを閉じる (勝者の確定 REQ-203、最後のラリーの得点者 REQ-110) は SSA-4 (#119) で、そのときに最終得点を `sets` に持たせるか決める。
- **しきい値の設定 (REQ-102)** は画面の数値入力 (秒)。終了の参考値から測るときはその 5 秒引き。セッション内の値で、保存はしない (使い方が分かってから)。
- **やらなかったこと (次の周)**: セット終了・最終得点の保存・ライブ記録との排他 (SSA-4)、検出の枠の重ね表示 (NFR-203)、インターバル直後の抜け (位置込みの順位では埋もれる。網 (a) (c) に任せる、note §3)。

## セット終了・コートチェンジ・再取り込み・ライブ記録との排他 (SSA-4、#119、2026-12-19) 🔵

純関数は `app/utils/serve-assist/set-end.ts`、保存は `persist.ts` の `closeSet` / `archiveSetRallies`、状態は `useRallyReview`。新しい表も列も無い (additive の変更なし)。

| 要件 | 実装 |
|---|---|
| REQ-203 / 110 セット終了 | 本数の突き合わせ (REQ-009 / 111) で差が 0 になったら「セットを閉じる」。`planCloseSet` が最終得点と「確定済みラリーを適用した得点」の差から最後のラリーの得点者 (REQ-110、ちょうど 1 点差のチーム) と勝者 (`determineSetWinner`) を出し、`closeSet` が `rallies.point_winner` と `sets.winner` を書く。閉じたセットには確定できない (status `set_closed`)。「次のセットへ」でセット設定 (`needs_setup`) に進み、候補の列 (試合単位) の続きを提示する。閉じられない理由は 1 つずつ画面に出す (最終得点なし / 本数不一致 / 最後がレット / 1 点差にならない / 決着していない) |
| EDGE-106 コートチェンジ | `toggleCourtChange` (V キー / ボタン) で `cameraNearTeam` を反転。以降の確定で `rallies.camera_near_team` に残り、再開時は最後のラリーの値から復元 (SSA-2 の replay)。コートチェンジの時点は人が指定する |
| ~~EDGE-108 手前チームの疑い~~ | 不採用 (作者 2026-12-21、SSA-7)。連続回数の計数と警告は外した。「手前と奥を入れ替える」(コートチェンジ) の操作は残る |
| REQ-112 再取り込み | 記録を始める前 (ラリー無し) は最新の取り込み (`rally_candidate_imports` の最新 1 行) を黙って読む (SSA-2 から)。始めた後は `staleJudgments` (ラリーがあり、過去の写しがあり、いまの候補の列に confirmed が無い) で検知し、「このセットをやり直す」(`archiveSetRallies`: そのセットのラリー・ショット・入替を `deleted_at` で論理削除。判断と予測は追記のみで残る) か「このまま続ける」を人が選ぶ。候補は写し先のラリーが消えるので open に戻る (queue.ts) |
| REQ-205 排他 | ラリー確認で作ったラリーには必ず判断 (`ai_draft_field_states` の rally 行) がある。無いラリーがセットにあればライブ記録済みとみなし、status `live_recorded` で開かず、ライブ記録への導線だけ出す (TC-205-01)。試合一覧は解析結果 (`rally_candidate_imports`) のある試合でラリー確認を主、ライブ記録を「動画の無い試合向け」として控えめに出す (TC-205-02、`useMatches.hasCandidates`) |
| EDGE-202 候補 0 件 | status `done` の警告に手動追加 (M) を置き、候補が無くても手動追加だけで記録できる |

**採らなかった案**
- 最終得点を `sets` に保存する: 勝者 (`winner`) と各ラリーの得点者から導けるので列を増やさない。
- 再取り込みで前の判断を時刻の近さで新しい候補に引き継ぐ: REQ-112 (作者確認 2026-11-01) は「捨てて置き換え」。候補 ID は版をまたいで一致しない (SSA-1 の設計) ので同一視もしない。
- ライブ記録済みのセットをラリー確認で上書きする: 二重記録の防止が目的なので、人がライブ記録側で消すまで開かない。

## 実装での差分 (SSA-14 #369、2026-12-28) 🔵 — 疑いが重なるときの質問の段階化 (REQ-115 / 116)

- 判定 (REQ-101 食い違い `mismatch` / REQ-102 間隔 `gap` + `exceedsGap` / REQ-107 同じ構え `duplicate`) は変えず、**いま出す質問 1 つ**を純関数 `stageFor` (`app/utils/serve-assist/stages.ts`) が決める: 段階 1 `gap` (抜けていませんか。既定は (b)(c) があれば「見る」、(a) だけなら「抜けていない」) → 「抜けていない」のあと (c) があれば段階 3 `let`、(a) だけなら段階 2 `mismatch` (side = 1 / 2、team = A / B)。
- 答えは `useRallyReview` の `stageAnswers` (候補 id が変わると消える。SSA-12 の `presentedCandidateId` と同じ判定)。「抜けていない」は手前の区間の open な疑いを `closed_none` にする (REQ-115-2)。区間を見て「抜けなし (閉じる)」で戻ったときは `closed_none` が残るので同じ扱い。
- キー (REQ-116): 質問が出ている間の **Enter は既定の答え** (段階 1 = 見る / 抜けていない、段階 2 = 予測が正しい、段階 3 = レットとして確定)。**Shift+Enter はいつでもサーブとして確定**。G 見る、N 抜けていない (疑い区間が開いていれば従来どおり「抜けなし (閉じる)」)、1 / 2 予測が正しい / 検出が正しい (入替)。
- カードから外したもの: 「検出が正しい (前にラリーが抜けている)」(段階 1 で答え済み)、「2 本抜けの疑い」の箱 (間隔が超えていれば段階 1 の既定が「見る」になり同じ効果。`chooseTwoMissing` は composable に残す)。
- NFR-204 / 205 (説明とその他を畳む) は SSA-15 (#370)。

### 決めたこと (覆せる)

- (a) と (c) が両方残ったら段階 3 (レット) を先に出す (レットは主な操作そのもので、確定すれば (a) は消えるため)。
- 段階 3 の「サーブとして確定 (直前の得点者を直す)」は従来の確定と同じ処理 (サーブ側 = 検出チーム = 直前のサーブ側なので、直前の得点者がそのチームになる)。文言だけ変える。
- Shift+Enter を「いつでもサーブとして確定」にした (REQ-115-5 の「答えなくても確定できる」をキーでも満たすため)。

## 実装での差分 (SSA-15 #370、2026-12-28) 🔵 — 操作の説明と「その他」を畳む (NFR-204 / 205)

- 「操作の説明」(`<details>`、キー `?`): キー一覧 (`review.keys.legend`)、静止画と R の説明 (カードから移した `stillHint`)、低しきい値の注記。開くかは純関数 `helpOpen(userChoice, decidedInSet)` (`app/utils/serve-assist/fold.ts`): 人が開閉したならそれ、まだならセットの確定が 3 本未満のあいだだけ開く。人の開閉は候補をまたいで保つ (ページの ref)。
- 「その他」(常に畳む。見出しに「未解決の疑い N 件・しきい値・セット終了・コートチェンジ」): 未解決の疑いの一覧 (`ReviewSuspicionPanel` の一覧表示)、間隔のしきい値、セット終了 (最終得点の突き合わせ `ReviewCountCheck`)、コートチェンジ。
- 畳まないもの: 開いている疑い区間 (「見る」の答えの続き)、候補が尽きたときのセット終了 / 解析の途中終了の知らせ、手前チームの設定が逆の疑い、ライブ記録済み・再取り込みの知らせ、ずれ補正。
- キー (V コートチェンジ、M、N、G …) は畳んでいても効く。

### 決めたこと (覆せる)

- 「最初の 3 候補」はセットの確定数 (`history.length`) で数える (却下は数えない)。
- 疑い区間を開いているあいだは `ReviewSuspicionPanel` を畳みの外に出す (質問の答えの続きなので)。
