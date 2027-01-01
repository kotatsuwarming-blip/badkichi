# 確認モードの 2 段構え (ADL-21 #423、2026-12-30)

対象: REQ-036〜041、EDGE-010〜011、NFR-004、AC-042〜046。作者決定 2026-12-30「B で一旦試す」。
既存の確認モード (ADL-3 `ui-design.md`、1 本の流れ) は残し、その上に**段**を足す。新しい表は置かない。

## 1. なぜ 2 段構えか 🔵

大嶋坂井セット 1 (人の判断 223 件) の実測:

| 項目 | 値 |
|---|---|
| 時刻: 確認 / 訂正 / 却下 | 7 / 174 / 42 |
| 訂正幅の中央値 | 198 ms (250 ms 以内 98、500 ms 超 53) |
| 見落とし (手で追加) / 余計 (却下) | 8 打 (7%) / 約 19% |

時刻はほぼ全部ずらされ、しかも打者・位置・球種の入力 (姿勢をどの時刻で見るか) の土台になる。1 本の流れでは、時刻を直すたびに打者・球種の確認が挟まり、動画を行き来する。
時刻から導ける度合い: **打者** はほぼ導ける (側は 1 打ごとに交互、ダブルスの 2 人の区別は姿勢)。**打った位置** は導ける (足元のコート座標、球種の特徴量に使用中)。**球種** は一部 (位置 + 打間の時間で 1 位 62% / 3 候補 89%、`shot-type-draft.md` §6-1) なので 3 択は残す。

## 2. 段の定義 🔵

| 段 | 焦点に入る項目 | Enter (一括確認) が確定する項目 | 出口 |
|---|---|---|---|
| 1 ラリー | rally の `start_ms`、サーバー、サーブ時点の立ち位置 (時刻以外のラリー属性すべて。`manual` 行を含む) | 段 1 の項目 | セットの全ラリーの段 1 が確定 |
| 2 時刻 | shot / shot_candidate の `timestamp_ms` (1 打目を含む)、rally の `end_ms` | 時刻の項目だけ (段 1 を飛ばしていれば `start_ms` も)。候補から shot 行を作る | 同上 → 「作り直し」ボタンが有効になる |
| 3 球種 | shot の `shot_type` | shot の全項目 (打者・位置は候補の値のまま確定、球種は人の選択) | セットの全ラリーが確定 |
| 全部 | いまの巡回 (ラリー属性 → ショットの全項目) | 全項目 (従来) | — |

- 既定の段 = そのセットで未完了の最初の段。モードバーの確認の横に段セレクタ (1 / 2 / 3 / 全部) を置き、キー `[` `]` で前後の段へ (種別キー・動画キーと衝突しない)。
- `end_ms` を段 2 に置く理由: 動画を 1 回通す間に打球時刻 → ラリーの終わりの順で止めるのが自然 (ADL-12 のフレーム送りと同じ操作)。
- 1 打目の時刻は打点 (REQ-032)。`start_ms` (構え) は段 1。2 段目の候補の 1 打目は VAJ-4f の「サーブの打点」。

## 3. 画面とキー (段 2 を中心に) 🔵

既存のキーをそのまま使う (`ui-design.md` §操作とキー)。段 2 で使うのは次だけ:

| キー | 動き |
|---|---|
| ← → (Shift で 10) / F | 焦点の時刻をフレーム送り / 確定 (corrected か confirmed) |
| ↓ | 次のショットの時刻へ (確定せずに移動。F を押さなければ draft のまま) |
| A | 現在のフレームに手でショットを足す (既存の手動追加。`prediction_id = null` の corrected、打順は時刻順で振り直す) |
| X / Shift+X | 焦点の候補を「無い」/「ここから後は無い」 (ADL-7) |
| Enter | 時刻だけ一括確認 → 次の未確認ラリー (REQ-038) |
| N / B | 次 / 前のラリー |

- パネルの見出しに段と、その段の未確認数を出す (「段 2 時刻 未確認 k」)。
- 段 2 のラリーの窓は従来どおり (`start_ms` → `end_ms`)。焦点の時刻で動画を止める (ADL-9 `focusSeekMs`)。
- 段 3 は `ConfirmPassPanel` の球種 3 択ボタン (VAJ-7c) をそのまま使い、焦点を `shot_type` だけに絞る。作り直しがまだなら見出しに「候補は作り直し前」と出す (EDGE-011)。

実装の場所: `app/utils/ai-draft/confirm.ts` の `focusTargets(draft)` に段の引数を足して項目でフィルタする (純粋関数、unit test)。`useConfirmPass` に段の状態 (URL クエリ `pass=1|2|3|all` に残す)。`ConfirmPassPanel.vue` に段セレクタと見出し。

## 4. 「時刻だけ確定」の RPC 🔵

`confirm_rally_drafts(p_rally_id, p_lead_time_ms)` に **`p_fields text[] DEFAULT NULL`** を足す (CREATE OR REPLACE、既定は従来どおり全項目)。

- `p_fields` が与えられたとき: 候補 → shot 行の作成と全項目の**写し** (`ai_draft_copy_prediction`) はいままでどおり行い、**確定 (`human_resolutions` + 現在の値)** は `field = ANY(p_fields)` の項目だけ書く。他の項目は shot 行の写しが draft のまま残る (REQ-038)。
- ラリー属性・既存 shot の draft も同じ絞り込み。
- 候補単位の却下 (ADL-20、存在の項目 `timestamp_ms` が rejected) の候補は行を作らない (変更なし)。
- 画面: 段 2 の Enter は `p_fields = ['timestamp_ms', 'end_ms']` (段 1 を飛ばしていれば `start_ms` を足す)、段 3 と「全部」は NULL。
- 2 回目の Enter (段 3) は、写し先に確定があれば飛ばす既存の冪等性 (EDGE-005) で時刻を二重に書かない。

## 5. 作り直し (2 段目の後半) 🔵🟡

### 5-1. 起動 (本体) 🔵

- 新しい stage `shots_refine` を `analysis_jobs.stage` に足す (`POST /api/analysis/jobs` に `stage: 'shots_refine'`、`set_id`)。起動条件: そのセットの全ラリーで時刻の項目に draft が無い (段 2 の出口)。満たさなければ 409 `timestamps_unconfirmed` と残りのラリー数。
- `segments[]` は `startShotsStage` の `buildShotsSegments` と同じ (ラリーの窓 + `slot_players`) に **`shots: [{ shot_id, shot_number, timestamp_ms }]`** (論理削除を除く、現在の値 = 人の確定した時刻) を足す。契約 v1 への追加 (版は上げない。`hitter-draft.md` §4 と同じ流儀)。
- `features_from` は 1 段目のジョブ (姿勢 `pose.parquet` / `court.json` / `tracks.parquet`) をそのまま指す。音声は要らないので `video.url` は渡さない (ワーカーは動画を取らない)。
- 画面の「作り直し」ボタンは段 2 の出口で有効化し、1 操作で起動 → 既存の進捗表示 (VAJ-5) → 完了で下書きを取り込む (既存の取り込み経路)。

### 5-2. ワーカー (badkichi-ai) 🔵🟡

`run_job.run` に `stage == "shots_refine"` の枝を足す (`run_shots_refine`):

1. `trim_segments_by_pose` と同じ経路で 1 段目の姿勢を workdir に落とし、`load_pose_tracks`。
2. 音の検出 (`AudioHits` / `draft_for_segments`) は**呼ばない**。`segments[].shots` の時刻をそのまま打刻の列にする (`preds` の `timestamp_ms` 相当は作らない。時刻は人のもの)。
3. `hitter_for_segments(..., positions_out=positions)` で打者 (`hit_player_id`、補助 `hit_slot`) と足元の位置。1 打目はサーバー (ADL-17 の規則は本体の画面側なので、ワーカーは `segments[].server_player_id` があればそれを使う。無ければ推定)。
4. `shot_type_drafts(...)` で球種 3 候補 (位置あり、`FEATURES_POS`)。`dt_prev` / `dt_next` は人の時刻から。
5. 打った位置 `hit` (`{x, y}` 正規化コート座標) を `positions` から出す (新しい項目。`hitter.PoseTracks` の足元の cx, cy をコート座標 0..1 に直す。🟡 精度は未評価、段 3 の焦点に入れない)。
6. draft v1 の `target` を **`{ type: 'shot', id: shot_id }`** にして書く (候補ではなく既存行。`anchor` は不要)。`meta.model` に `refine` と入力の時刻の出所を残す。

🟡 確認が要るところ: 取り込み (`server/utils/ai-draft/import*`) が `target.type = 'shot'` の行を既存の shot に対する予測として受けるか (統合テストは `shot` ターゲットの `ai_predictions` を直接挿して通しているが、draft.json からの経路は候補のみを想定している可能性)。実装の単位 ADL-21b で先に確かめる。

### 5-3. 人の判断を乱さない 🔵

- 状態の導出は同じ対象・項目への**最新の人の判断**を優先する (ADL-11)。作り直しの新しい版は、判断のある項目の状態・値を変えない (REQ-003 追補)。判断の無い項目 (段 2 で draft のまま残した打者・球種、新しい項目 `hit`) だけが最新の版の候補になる。
- 却下済みの候補 (存在の項目が rejected、ADL-20) と論理削除した shot は `segments[].shots` に入れない (本体側で除く) ので、ワーカーは何も書かない。
- 作り直しは人の操作 (セット単位、ボタン) でだけ起動する。ループの動作確認で確認中のセットに走らせない (`next-task.md` §3)。

## 6. 作業時間の段別集計 (REQ-041) 🔵

判断の行に段の列は足さない。**項目から段を導く**: `start_ms` / サーバー / 立ち位置 → 段 1、`timestamp_ms` / `end_ms` → 段 2、`shot_type` → 段 3、その他 (打者・位置) → 段 3 の一括確認に含める。`ai_draft_work_time(p_match_id)` の項目別の出力をそのまま段に足し合わせる (関数の変更なし、画面か `correction_rate.py` 側で集計)。
A 案 (全部) と B 案の比較は同じ試合の別セットで `lead_time_ms` の合計 / ショット数を並べる。

## 7. 分割 (実装の単位、起票は /refill-queue) 🔵

| 単位 | 中身 | 規模 |
|---|---|---|
| ADL-21a 画面の段 + 時刻だけ確定 | `focusTargets` の段フィルタ、段セレクタ (`[` `]`、URL クエリ)、見出しの未確認数、`confirm_rally_drafts(p_fields)` の migration + 統合テスト (AC-042 / 043)、段 3 の球種だけ巡回 (AC-045) | M |
| ADL-21b 作り直し | 本体: stage `shots_refine`、`segments[].shots`、起動条件 409、画面のボタンと進捗。ワーカー: `run_shots_refine`、`target.type = 'shot'`、`hit` の位置。取り込みの確認。統合テスト (AC-044) | L (本体と badkichi-ai の 2 PR) |
| ADL-21c 段別の作業時間と評価 | 段別集計 (AC-046)、`correction_rate.py` に段の表、1 セットを B 案で通した実測を `shot-type-draft.md` / 本書に追記 | S |

21a は 21b に依存しない (作り直し前でも段 2 → 段 3 は古い候補で回せる、EDGE-011)。21b は 21a の `p_fields` に依存する。

## 8. 採用しなかった案 🔵

- **C 案: AI の時刻候補を出さず人がゼロから打つ**。見落とし 7% と余計 19% の手間は消えるが、候補を目印に使えない。B で候補が邪魔だと分かれば寄せる (段 2 の表示で候補を隠す切り替えを足すだけで C に近づく)。
- **A 案のまま打刻モデルを直す**。中央値 198 ms のずれは音の打刻の限界 (評価用データでは 42 ms。この試合は難しい)。モデルの改善は続けるが、人の作業の形は変える。
- **作り直しを Enter ごとに自動で走らせる**。ラリーごとに Modal のジョブが立ち費用と待ちが増える。ADL-20 の事故 (再実行が判断を乱す) もあり、セット単位の手動起動にした。
- **判断の行に段の列を足す**。追記のみの表に列を足すだけだが、項目から導けるので足さない。

## 9. 人が判断すること 🟡

- B 案を 1 セット通した実測 (ADL-21c) を見て、A 案 (全部) を既定に戻すか、C 案に寄せるか。
- 打った位置 `hit` を段 3 の焦点に入れるか (精度が出れば統計の軸になる。いまは Enter で候補のまま確定)。

## 決めたこと (覆せる)

- `end_ms` は段 2 (時刻) に入れる。`start_ms` は段 1。
- 段 2 の Enter は `p_fields = ['timestamp_ms', 'end_ms']`。段 1 を飛ばしていれば `start_ms` も含める (段 1 を強制しない)。
- 作り直しはセット単位・手動起動・stage `shots_refine`。draft の対象は既存の shot 行 (`target.type = 'shot'`)。
- 打者・位置は段 3 の焦点に入れず Enter で確定。1 打目の打者はサーバー (ADL-17)。
- 段はキー `[` `]` と URL クエリ `pass`。既定は未完了の最初の段。
- 段の集計は項目から導く (列は足さない)。

## 実装での差分 (ADL-21a #425、2026-12-30) 🔵

- 段は `app/utils/ai-draft/confirm.ts` の `ConfirmPass` (`rally` / `time` / `type` / `all`) と純粋関数 (`passOfField` / `inPass` / `passUnconfirmed` / `defaultPass` / `confirmFieldsFor`)。`focusTargets` / `nextUnconfirmedRallyId` / `confirmProgress` は段の引数を取る (既定 `all` = 従来)。
- `useConfirmPass` に `pass` / `setPass` / `nextPass` / `prevPass` / `passUnconfirmed`。`start()` は人 (か `?pass=`) が選んでいなければ既定の段。段を変えると焦点は先頭へ。進捗 (モードバーの確認の分子) は**いまの段**の未確認で数える。
- `ConfirmPassIo.confirmRally(rallyId, leadTimeMs, fields)`: `fields` が null なら従来 (p_fields を省く)。段 2 は `['timestamp_ms', 'end_ms']` (+ 未確認の `start_ms`)、段 1 はラリー属性 (end_ms 以外)、段 3 と全部は null。
- migration `20261230150000`: `confirm_rally_drafts(uuid, integer, text[] DEFAULT NULL)`。古い 2 引数版は DROP (残すと呼び出しが曖昧)。GRANT を付け直し。写しは全項目、確定は p_fields の項目だけ。
- 画面: パネル上部に段のボタン (`data-testid="pass-<段>"`)、見出しに「この段の未確認 n」、Enter のラベルは段 2 で「時刻だけ確定して次へ」。キー `[` `]` と URL クエリ `pass`。
- 段 3 の「候補は作り直し前」の表示 (EDGE-011) は 21b (作り直しができてから)。
- テスト: unit (`confirm.test.ts` 段の 3 件、`useConfirmPass.test.ts` 2 件。既存 3 件は `setPass('all')` を足して従来の巡回を保つ)、integration TC-ADL2-16 (AC-043)。

## 実装での差分 (ADL-21b #426、2026-12-30) 🔵

- **stage `shots_refine`** (migration `20261230170000`: `analysis_jobs.stage` の CHECK に追加のみ)。`POST /api/analysis/jobs` に `stage: 'shots_refine'` + `set_id`。`server/utils/analysis/start.ts` の `startRefineStage`: セットの全ラリーで時刻の項目 (rally `end_ms`、shot / shot_candidate `timestamp_ms`) に draft が残れば 409 `analysis.timestamps_unconfirmed` (残りの件数は detail に入れるが、本番の Nitro はエラー応答の data / message を落とすので画面には出さない。段の見出しの「この段の未確認」で足りる)。1 段目の done の特徴量が無ければ 409 `analysis.features_missing`。
- `segments[]` は 2 段目と同じ (`buildShotsSegments`) に **`shots: [{ shot_id, shot_number, timestamp_ms }]`** を付ける (`attachRefineShots`、純関数。時刻の無い shot と shot の無いラリーは除く)。`requested_outputs = ['draft']`、`features_from` は 1 段目。video の署名 URL は 2 段目と同じ形で渡すがワーカーは取得しない (入力の形を変えないため、設計 §5-1 の「渡さない」から変更)。
- 取り込みは既存の draft v1 のまま: ワーカーは `shot` + `anchor` で `hit_player_id` / `hit_slot` / `shot_type` を書き、`import-plan.ts` が anchor を**既存の shot 行**に解決する (行があれば `shot`、無ければ `shot_candidate`)。`timestamp_ms` は書かない。`meta.source = 'refine'`。
- **打った位置 `hit` は出さない** (決めたこと、覆せる): 足元のコート座標 (cx, cy) を `hit_x` / `hit_y` の正規化座標 (shot-annotation の `toNormalized`、カメラの向きとチームの側で変わる) に写す規則が未整理。位置は球種の特徴量 (深さ) としてだけ使う。統計の軸にするなら別の単位で。
- ワーカー (badkichi-ai `run_job.run_shots_refine`、`WORKER_VERSION = badkichi-ai@2026-12-30a+2026-12-28-st1`): 動画の取得・音の検出をせず、`trim_segments_by_pose` で姿勢を落とし (人の最終打より早く切り詰めていれば最終打 + 0.5 秒まで戻す)、人の時刻を `timestamp_ms` の列にして `hitter_for_segments` → `shot_type_drafts` を通す。姿勢が無ければ失敗 (`internal`)。
- 画面: 段 2 / 段 3 の段の行に「打者・球種を作り直す」ボタン (`data-testid="refine"`)。押すと `shots_refine` を起こし、トースト。最新の `shots_refine` ジョブの status を `useAnalysisJobs` で見て、実行中はボタンを「作り直し中…」、段 3 で done が無ければ「候補は作り直し前」(EDGE-011)。ジョブが終わる (active が消える) と確認モードの下書きを読み直す。
- テスト: unit `attachRefineShots`、integration (shots-stage): 未確認が残れば `timestamps_unconfirmed` → 時刻を確定すると `segments[].shots` 付きで起動 → フェイクの draft の anchor が既存 shot 行に付き、人の時刻の確定は変わらない (AC-044)。

## 実装での差分 (ADL-22 #432、2026-12-30) — 段 2 でショットを足す 🔵

作者の報告「2 のところでショットを追加することができない」。§3 の A キーが 21a の実装から漏れていた (確認モードには元々ショットを足す操作が無く、種別・打点パスの「挿入」だけだった)。

- **A キー / パネルの「ここにショットを足す」** (段 2 と「全部」だけ、`useConfirmPass.canAddShot`): 動画の現在のフレーム (フレーム送り中なら `pendingMs`) を打球時刻にして行を 1 本足す (`useConfirmPass.addShotAt(ms)`)。挿入位置は**焦点のショットの次の打順** (4 打目に焦点があれば 5 打目。ADL-24 #437、作者の報告 2026-12-31「時刻順だと末尾に足せない」)。焦点がショットでないときだけ `shotInsertPosition` (時刻が ms 以上の最初の行の前。時刻の無い行は比べない)。以降の打順は +1 (`session.insertShotAt(rallyId, position, timestampMs)` に時刻の引数を足した)。時刻は `resolve_ai_drafts` に `prediction_id = null` の corrected (REQ-037)。足した行の時刻に焦点が移る。
- **候補が残っていれば先に行にする**: 候補 (行の無いショット) は anchor の打順で並ぶだけなので、途中に行を足すと番号がずれる。A の前に `confirm_rally_drafts(p_fields = [])` を呼び、候補を行にして写しだけ付ける (何も確定しない。n = 0)。候補と行が 1 つの列に揃ってから足す。
- **候補と行の対応は写しで辿る** (migration `20261230200000`): `confirm_rally_drafts` は候補の宛先を、候補の予測を `source_prediction_id` に持つ shot の写しで探し、無いときだけ従来どおり anchor の番号で探す。写し先が論理削除なら候補は済み (人が消したショット) として行を作り直さない。画面側 (`buildRallyDrafts`) も `CandidateAnchor.shotId` (写し先。`fetchAnchors` が `ai_predictions` の `target_type = 'shot'` かつ `source_prediction_id IS NOT NULL` から引く) があれば候補を出さず、番号は写しの無い古い行だけに使う。これで打順を振り直しても候補が二重に出ず、別の行に写し直さない。
- **手で足したショット (予測の無い shot 行) は時刻の行を manual で出す** (ADL-14 の手で足したラリーと同じ): 焦点でそのフレームに飛び、フレーム送りで直せる。未確認には数えない。下書きの無いラリーには出さない。
- テスト: unit (`confirm.test.ts`: 写しで隠す・manual の時刻・`shotInsertPosition`、`useConfirmPass.test.ts`: A の流れ)、integration TC-ADL2-17 (写しで宛先・論理削除で作り直さない)。
- **決めたこと (覆せる)**: 段 3 では足せない (球種を見る段で打順が動くと焦点が狂う。必要なら段 2 に戻る)。足した時刻の `lead_time_ms` は 0 (1 打の判断時間としては数えない。段 2 の作業時間は Enter のラリー単位で測る)。手で足した行には打者・球種の候補が無いので、作り直し (21b) が走ればそこで埋まる。

## 実装での差分 (ADL-23 #434、2026-12-31) — 行になったショットも − で消せる 🔵

作者の報告「マイナスキーによる削除ができなくなってます」(ラリー 23)。段 1 の Enter (`confirm_rally_drafts(p_fields = ラリー属性)`) と「ここにショットを足す」(ADL-22) は候補を shot 行にする (写しは全項目)。従来の −（`rejectCandidateItems`) は行の無い候補だけが対象だったので、行になった後は効かなかった。

- `rejectShotPlan(draft, rows, anchors, target, opts)` (純粋関数): 焦点が候補なら従来どおり全項目に rejected。焦点が行なら**論理削除** (`session.deleteShotAt`、以降の打順を −1) し、元の候補 (`anchor.shotId` で辿る) があればその全項目に rejected (学習用の負例 no_shot を保つ、REQ-027)。手で足した行は削除だけ。「ここから後は無い」は以降の行と候補の両方。判断は打順の昇順 (先頭に lead_time)、削除は打順の大きい順。
- `useConfirmPass.canRejectCandidate` は shot / shot_candidate のどちらでも true。`rejectCandidate(through)` が計画を実行し、焦点はその場。
- 消した行の元候補は ADL-22 の写しの規則で済み扱い (候補一覧に戻らず、一括確認でも作り直さない)。
- **決めたこと (覆せる)**: 確定済みの時刻を持つ行も − で消せる (人の判断を上書きする操作なので、取り消しは SQL で `deleted_at` を戻す)。
- **ADL-24 の補足 (2026-12-31、ラリー 26)**: 打順には穴があり得る (一括確認は候補を anchor の番号で行にするので、却下した候補の番号が空く。例 1, 2, 6, 7, 8, 9, 10)。A の挿入位置は打順の番号ではなく**並びの添字** (焦点の行の次) で、`session.insertShotAfter` が新しい番号 = 直前の行 + 1 を使い、次の行がその番号以下のときだけ以降をまとめて後ろから +delta する (UNIQUE (rally_id, shot_number) に当たらない)。足した行の id を返し、焦点は id で探す。

## 実装での差分 (ML-16 #435、2026-12-31) — 軌跡のヒント 🔵

2 段目の候補に、音と重ならない軌跡の事象を「ヒント」として足した (worker 側は `docs/design/video-analysis-job/shot-timestamp-draft.md`)。

- ヒント = `shot_candidate` の `hint_ms` (anchor.shot_number = 100 + k、score 0.2)。`buildRallyDrafts` は `hint: true` の候補の群として末尾に出し (見出し「軌跡のヒント {t} 秒」)、未確認・低確信度の数に入れない。段 2 / 全部の焦点に入り、焦点でその時刻に動画が飛ぶ。
- A (`addShotAt`): 焦点がヒントなら時刻順の位置に行を足し、同じ resolve でヒントに corrected (値 = 足した時刻) を書く → ヒントは消える。← → で合わせた F も同じ (`commitFrame` がヒントなら `addShotAt`)。− は従来どおり候補の却下 (rejected)。
- 一括確認 (`confirm_rally_drafts`) は timestamp_ms を持つ候補だけ行にする。`stats_draft_unconfirmed` の shot_candidates にヒントは数えない (migration 20261231120000)。
- テスト: unit (`confirm.test.ts` ヒントの群・数・焦点、`useConfirmPass.test.ts` F でヒントを行に)、integration TC-ADL2-18。

## 実装での差分 (ADL-25 #439、2026-12-31) — 却下の取り消し (Backspace) 🔵

作者の報告「間違えた却下操作を取り消したい。ができない」。追記のみの原則 (ADR-020 §2) は保ち、ADL-5 の `void` (最新が void なら draft と同じ) を使う。

- `useConfirmPass.undoReject()` (Backspace、パネルの「却下を取り消す」): **1.** この画面で行った直前の却下操作 (− / Shift+− / X) があればそれを戻す: 却下した項目に void を追記し、− で消した行は `session.restoreShotAt` (以降の行を後ろから +1 して場所を空け、`deleted_at = NULL` と元の打順) で復元。操作の記録は画面の中だけ (再読込で消える)。**2.** 無ければ焦点が却下済みの項目を戻す: 候補ならその全項目、行の項目ならその項目だけ void。
- X (一括却下) の記録は、却下の前後で rejected になった項目の差分 (元から却下だった項目は戻さない)。
- 確定 (confirmed / corrected) の取り消しは引き続き無い (keyList.undo の文言)。
- テスト: `useConfirmPass.test.ts` (− → Backspace で void + 復元、焦点の却下済み候補、X → Backspace の差分)。

## 実装での差分 (ADL-21c #427、2026-12-30) 🔵 — 段別の作業時間

- 集計は badkichi-ai の `badkichi_worker/correction_rate.py` に「段別の作業時間」の表を足した (画面には足さない。判断の行に段の列も足さない)。段は §6 の規則で項目から導く (`pass_of`: rally の `end_ms` と shot の `timestamp_ms` → 段 2、rally のその他 → 段 1、`shot_type` と打者・位置 → 段 3)。`app/utils/ai-draft/confirm.ts` の `passOfField` と同じ規則で、打者・位置は段 3 の一括確認に含める。
- 行は試合 × セット × 段。列は 判断数・ラリー数・ショット数・作業時間 (`lead_time_ms` の合計)・秒/ラリー・秒/打。却下も入れる (却下にも作業時間が付く)。まだラリーになっていない候補 (rally_candidate) の判断はセット「候補」。
- 実行: `cd ~/dev/badkichi-ai && ~/dev/badkichi/scripts/harness/dev-env.sh run .venv/bin/python -m badkichi_worker.correction_rate` (prd は prd の鍵で)。

### 現状値 (dev、2026-12-30 時点。B 案の実測ではない)

21a / 21b を入れる前に A 案「全部」の巡回で付いた作業時間を、同じ規則で段に分けたもの。ADL-20 の事故 (判断が飛んだ → 入れ直し) を含むので、段 2 の秒/打は大きめに出ている。

| 試合 | セット | 段 | 判断 | ラリー | ショット | 作業時間 | 秒/ラリー | 秒/打 |
|---|---|---|---|---|---|---|---|---|
| 3ef150d0 (大嶋坂井) | 候補 | 段 1 ラリー | 8 | 0 | 0 | 170 s | - | - |
| 3ef150d0 | 1 | 段 1 ラリー | 134 | 30 | 0 | 1031 s | 34.4 s | - |
| 3ef150d0 | 1 | 段 2 時刻 | 284 | 20 | 95 | 2270 s | 113.5 s | 23.9 s |
| 3ef150d0 | 1 | 段 3 球種 (打者・位置を含む) | 119 | 18 | 35 | 44 s | 2.5 s | 1.3 s |
| eb7af430 (中司釘屋) | 候補 | 段 1 ラリー | 4 | 0 | 0 | 76 s | - | - |
| eb7af430 | 4 | 段 1 ラリー | 10 | 2 | 0 | 53 s | 26.7 s | - |

読み方: 段 3 の 1.3 秒/打は球種を人が見ずに候補のまま一括確定した時間 (球種の判断はまだ始まっていない)。段 2 の 23.9 秒/打が、B 案で下げたい数字。

### 人が判断すること (B 案 1 セットの実測、未了)

- B 案で 1 セット (大嶋坂井 set 1 の残り、または次の試合の 1 セット) を 段 1 → 段 2 → 作り直し → 段 3 で通し、同じ表の行を本節に追記する。比べる数字は 段 2 + 段 3 の秒/打 と、A 案 (上の表の set 1) の 段 2 + 段 3 の秒/打。
- 判断の材料 (§9): 段 2 + 段 3 が A 案より短ければ B を既定にする。段 3 の候補 (作り直し後) の受け入れ率が低ければ C 案 (時刻だけ人、残りは AI 任せで確認なし) に寄せる。段 2 が A 案と変わらなければ A に戻す。

## 実装での差分 (ADL-26 #442、2026-12-31) — 作り直しの起動条件は「行になっていない候補」だけ数える 🔵

作者の報告「打者・球種を作り直すを押しても 2 番が未確定と出ます。30 ラリーは全て入力したはず」。大嶋坂井 set1 の未確認 10 件はすべて行に写し済みの候補 (ラリー 6 / 20 / 23 / 26) で、判断は行の timestamp_ms に付いている (候補側は draft のまま)。画面は ADL-22 の規則で写し済みの候補を隠すが、サーバーの起動条件は数えていた。

- `refineUnconfirmed(states, input)` (純関数、`app/utils/video-analysis-job/jobs.ts`): 候補の timestamp_ms の draft は、候補の予測を `source_prediction_id` に持つ shot の写しがある、または anchor と同じ (rally, shot_number) に生きた行がある候補を除く (画面の `buildRallyDrafts` と同じ規則)。rally の end_ms、生きた shot の timestamp_ms は従来どおり。
- `startRefineStage` はこれを使う (候補の予測 id と shot の写しを読む 1 クエリずつ追加)。
- dev データでの素振り: いまの条件 10 件 → 新しい条件 0 件。テスト: unit `jobs.test.ts` (写し済み・同じ番号・別セット・消えた行・時刻でない項目)。

## 実装での差分 (VAJ-7e #443、2027-01-01) — 作り直しのワーカーが落ちていた 🔵

作者の報告「種別入力クソです。1 ラリー目全然あってない」を調べると、作者が押した作り直し (`shots_refine`、job `a8b03de2`、2026-12-31 09:38) が badkichi-ai のワーカーで `UnboundLocalError: cannot access local variable 'cb'` で失敗していた。`run_job.run()` の `shots_refine` の早期 return が `cb = CB` の束縛より前にあった (ADL-21b で足した分岐の置き場所)。画面の球種は 2026-12-28 の 2 段目 (AI の時刻・打者から出した候補) のまま残っていた。

- 修正: `cb = CB` を分岐の前に移し、`WORKER_VERSION = badkichi-ai@2027-01-01a+2026-12-28-st1` を Modal `dev` に配備 (2027-01-01)。
- 作者のセットでの再実行は自動モードでは書けない (判断済みのセットへの書き込み) ので、作者が「打者・球種を作り直す」を押し直す。
- 気づき: 失敗した作り直しは画面に「失敗」と出ず、押し直しの案内も無い (`refineStatus` は `failed` を持つが文言が無い)。#443 の完了条件に入れた。

## 実装での差分 (ADL-27 #444、2027-01-01) — 段 3 で焦点のショットの場面を流す 🔵

作者の報告「(段 3 で) その場面が流れるわけでもないし」。確認モードの動画は、ラリーが変わったときにラリー全体を 1 回流し (REQ-010)、同じラリーの中では時刻の項目の焦点でそのフレームに止める (ADL-9 / ADL-15) だけだったので、段 3 で球種の項目を巡っても静止画のまま。球種は飛んでくる軌道と打った後の行き先で決まる (種別パスが 2026-08-03 にスローループへ再設計した理由と同じ)。

- `shotFocusWindow(anchorMs, shotNumber, shots)` (純粋関数、`utils/ai-draft/confirm.ts`): 直前の打球時刻 (2 秒より前なら 2 秒前 = `SHOT_FOCUS_BEFORE_MAX_MS`、直前の打が無い 1 打目は種別パスと同じ 0.9 秒前) から打球の 0.9 秒後 (`hitSearch` の after) まで。
- `useConfirmPass.focusLoopWindow`: 焦点が球種の項目のときだけその窓。行は人の時刻 (annotated) を優先、候補 (行の無いショット) は予測の時刻。他の項目・他の段では null。
- 画面 (`annotate.vue`): 確認モードの窓は `focusLoopWindow ?? loopWindow`。球種の焦点が変わるたびに窓頭へ戻し **0.5 倍速で 1 回流して止める** (通し方式。ループしない)。同じ窓の作り直し (行の更新で同じ値の新しいオブジェクト) では流し直さない。球種以外の項目へ戻ったら等速に戻す。段 2 の「同じラリーでは窓頭に戻さない」(ADL-15) はそのまま。
- もう一度: `.` キー、パネルの「前後を再生」(球種の訂正の枠)。既存の前後の延長もこの窓に効く。
- テスト: `useConfirmPass.test.ts` (1 打目は 0.9 秒前、2 打目は直前の打から、段 2 では null)。
- **決めたこと (覆せる)**: 開始の上限 2 秒 (クリアの滞空が収まる長さ。種別パスの 0.9 秒だと直前の打が入らないラリーが多い)。終わりは 0.9 秒後のまま。再生速度 0.5 倍 (種別パスと同じ)。

## 実装での差分 (ADL-28 #451、2027-01-01) 🔵 — 作り直しの起動判定が 1,000 行の上限で誤っていた

作者の報告 2027-01-01「(作り直すを押すと) 時刻に未確認が残っていますと表示されてしまいます」(2026-12-31 の「2 番が未確定と出ます」も同じ)。セット 1 の時刻は全部確定していたのに 409 `timestamps_unconfirmed` になった。

- 原因: `startRefineStage` が読む候補の予測 (`ai_predictions` の `shot_candidate` × `timestamp_ms`) がこの試合で 1,159 行あり (2 段目を 5 回回し、候補 ID は宛先から決定的なので同じ候補に版ごとの予測が残る)、supabase-js の `select` は PostgREST の上限 1,000 行で黙って切れる。写された版の予測が 1,001 行目以降にあると `copiedSources` (写し `source_prediction_id`) と突き合わせられず、その候補 (ラリー 6 / 20 / 23 / 26 の 12 件) が「行になっていない候補の未確認」に数えられた。dev DB を全件で判定すると残りは 0。
- 直し: `server/utils/analysis/page-all.ts` の `pageAll` (`range` で次ページを読み、満たないページで止まる) で、起動判定の 4 つの取得 (`ai_draft_field_states`、候補の予測、写し、shots) を全件読む。判定の純関数 `refineUnconfirmed` (ADL-26) は変えない。
- 同じ上限に当たりうる他の取得 (確認モードの下書きの読み込みなど) は inbox に出した (この周では触らない)。

## 実装での差分 (ADL-34 #469、2027-01-02) 🔵 — 「何打目か」は shot_number ではなく生きているショットの並び順

作者の報告 (2027-01-02)「2 ラリー目に関して、AI 予測の 2 打目を却下しています。そうすると、3 打目が 2 打目になって欲しいですが、1 打目が A チームで、3 打目も A チームのメンバーが入っており、B チームメンバーを指定できません」。

- 原因: 候補を却下すると `shots.shot_number` に穴が空く (大嶋坂井 ラリー 2 の行は 1, 3, 4, 5, 6。番号そのものの扱いは ADL-29 #456)。打者の二択のチーム (奇数打 = サーブ側、REQ-012) を番号の偶奇で決めていたので、3 番の行 (実際の 2 打目) がサーブ側 A の 2 人になり、レシーブ側 B を選べなかった。サーブの 3 択 (1 打目)、種別パス・位置パスの 1 / 2 打目のプレフィルも同じ番号で見ていた。
- 直し: `app/utils/annotation/ordinal.ts` の `shotOrdinal` (生きている行の shot_number 順での位置、1 始まり) と `hitterTeamOf`。確認モードは `draftShotOrdinal` (下書きの行 + 却下されていない候補の並び順) を `hitterChoices` / `shotTypeChoices` に渡す。1 打目をサーバーで埋める処理 (ADL-17) も並び順の先頭に。種別パス・位置パスは `shotsOf(rally)` の並び順で打者のチーム・サーブのキー・プレフィル・前進の判定をする。
- ワーカー (badkichi-ai `2027-01-02a`) も同じ: 交互の規則・サーブ固定 (`hitter.py`)、規則の既定位置 (`hitter_fallback.py`)、球種のサーブ表と特徴量の `shot_number` / `parity` (`shot_type.py`) を並び順で数える。anchor の `shot_number` は DB の番号のまま (写し先の照合に使うため)。
- 変えていないもの: 画面の見出し「ショット 3」は番号のまま (ADL-29 で決める)。統計・学習データの `shot_number` もそのまま。
- 回帰テスト: `confirm.test.ts` (1, 3, 4 の行で 3 番 = 2 打目、二択が B)、`useTypePass.test.ts` (同じ並びで 3 番の候補が B、4 番が A)。
