# 2 段目の下書きに打者を足す設計 (VAJ-4b)

**作成日**: 2026-12-27 (VAJ-4b、Issue #267、`/next-task`)
**親の設計**: [architecture.md](architecture.md) (2 段目 = `shots` ジョブ、「実装での差分 (VAJ-4 #139)」= 2 段目は打刻だけで打者・球種は未出力)
**契約**: [worker-contract-v1.md](worker-contract-v1.md) (`segments[]`、`players[]`、`features_from`)、[draft-json-v1.md](../ai-draft-loop/draft-json-v1.md) (shot の `hit_player_id` は uuid)
**画面**: [ai-draft-loop の確認モード](../ai-draft-loop/ui-design.md) (打者の訂正はキー 1 / 2 の二択。`hitterCandidates` = 奇数打はサーブ側、偶数打はレシーブ側)
**調査**: badkichi-ai `HANDOFF.md` §9-7〜9-10 (軌跡からの打者判定)、`STATUS.md` 項目 5 (打者: 2 択 62%、4 択 44%、南区 281 打)
**上位の決定**: ADR-020 §4 L0 (下書き → 人の確認・訂正 → 記録) / §1 (記録層が確定したラリーにだけショット層の下書きを出す)

**【信頼性レベル凡例】**: 🔵 要件・既存の設計・調査の数字に根拠がある / 🟡 妥当に補完した (実装・運用で確定) / 🔴 出典のない推測

---

## 1. 何を足すか 🔵

2 段目のジョブは今、確定したラリー区間ごとに **打刻 (timestamp_ms) だけ** を `shot_candidate` として出す。確認モードの 1 打の行は「打球時刻 / 打者 / 種別 / 打点」で、打者は予測が無いので人が毎打キー 1 / 2 で入れている。この設計は **打者 (`hit_player_id`) の予測を同じ経路で足す**。球種・打点は対象外 (別の単位)。

データエンジニア向けの言い方: 既にあるファクト (打刻) に、**別のテーブルを結合して 1 列 (打者) を埋める**。結合に使う鍵は「その瞬間にシャトルに最も近かった人の追跡番号」→「その追跡番号がサーブの瞬間に立っていた場所 (画面のスロット)」→「その場所に立っていた選手 (本体が知っている)」の 3 段。

## 2. いまある部品と足りない部品 🔵

| 層 | ある | 無い |
|---|---|---|
| 本体 → ワーカー (入力) | `segments[]` に rally_id・区間・`serving_team`。`players[]` は契約にあるが本体は常に `null` を渡す | **サーブ時点の「スロット → 選手」の対応** (本体しか知らない) |
| ワーカー (推定) | 姿勢 (4 人の 17 点、`pose.parquet`。フレームごとの検出番号 `det` だけで**追跡番号は無い**)。TrackNet の軌跡 (`shuttle.parquet`、和集合が走ったときだけ)。打刻 (音)。打者の調査スクリプト (`hitter_from_track.py` = シャトルに最も近い手首、`eval_hitter_all.py` = 手首の速さが最大の人) | **ラリー内で人を追い続ける番号付け**、打者を選手 (uuid) に落とす段 |
| ワーカー → 本体 (下書き) | draft v1 の shot `hit_player_id` (uuid、score 付き)。取り込み・確認モード・二択訂正・human_resolutions への記録は全部動いている | 追跡の根拠 (どのスロットの人と見たか) を残す場所 |
| 評価 | 南区: 720 打に `hit_player_id` の正解 (`truth.json`。TrackNet は効かない会場)。戸塚: 732 打刻の正解 (`totsuka/truth.json`、**打者の正解は無い**)。clip1495 の目視 7/7 | 本番の確定データ (まだ 1 試合も無い) |

精度の現在地 (🔵 STATUS 項目 5): チーム既知の **2 択で 62%** (手首の速さ、南区 281 打)、4 択 44%。「シャトルに最も近い手首」は追跡が合っている区間では 7/7 だが標本が小さい。**二択の当てずっぽうが 50% なので、62% は「無いよりまし」の域**。この設計は精度を上げる方法そのものではなく、**精度を測りながら出せる形**を作る (§6)。

## 3. 方式 🔵🟡

### 3-1. 本体: サーブ時点の「スロット → 選手」を segments に足す 🔵

ラリー行には `serving_team` / `server_player_id` / `receiver_player_id` / `server_position` / `camera_near_team` が揃っている (rallies の NOT NULL 列)。ルールエンジンの再生は要らない:

- サーバー = サーブ側の `server_position` のコート。サーバーの相方 = 反対側のコート (ダブルスのみ)
- レシーバー = レシーブ側の **同じ名前のコート** (対角線。右から打てば相手の右コートへ) 🔵 バドミントンの規則。レシーバーの相方 = 反対側
- チームと左右 → 画面のスロット (`nearL / nearR / farL / farR`) は既存の `teamSideToSlot(teamSide, camera_near_team)` (`app/utils/serve-assist/slot.ts`)。相方はセットの選手 (`set_player_positions` のそのチームの 2 人からサーバー / レシーバーを除いた 1 人)

`buildShotsSegments` (`app/utils/video-analysis-job/jobs.ts`) に `slot_players: { nearL?: uuid, nearR?: uuid, farL?: uuid, farR?: uuid }` を足す (シングルスは 2 つ、ダブルスは 4 つ)。`rallies` の select に 3 列を足すだけで、server/utils/analysis/start.ts の形は変えない。契約 v1 への**任意項目の追加** (版は 1 のまま。`players[]` の枠 (box) 付きの形は使わない: 枠はワーカーが自分で持っている)。

### 3-2. ワーカー: 打者の推定 🔵🟡

区間 (= 1 ラリー) ごとに次を行う。入力は 1 段目の `pose.parquet` (`features_from`。無ければ 2 段目で姿勢を取り直す) と、あれば `shuttle.parquet`。

1. **追跡番号を付ける** 🟡: 区間の先頭フレームからフレームごとの検出 (`det`) を貪欲な IoU / 足元距離の最近傍で前フレームの番号に繋ぐ。コート内の 4 人 (シングルスは 2 人) だけ (court.json のホモグラフィで足元がコート ±0.5 m 内、HANDOFF §9-10 と同じ)。切れたら再び最近傍で復帰。ラリー 1 本 (10〜30 秒) の中だけで持てばよく、全体を通した個人識別 (identity.parquet、HANDOFF B-1) は要らない。
2. **サーブ時点のスロット** 🔵: 区間の `from_ms` から 0.5 秒の間の足元位置の中央値で、各追跡番号を `nearL / nearR / farL / farR` に割り当てる (画面の左右と手前 / 奥。1 段目の `server_slot_clf.py` と同じ座標系)。`slot_players` で選手 uuid に落とす。4 人が 4 スロットに 1 対 1 で割り当たらなければ (重なり・1 人欠け)、そのラリーの打者は出さない (score null の行も出さない)。
3. **各打刻の打者** 🔵: 打刻 t (音) の ±0.25 秒で
   - `shuttle.parquet` に可視点があれば: **シャトルに最も近い手首** (無ければ枠の上半身中心) の追跡番号 (`hitter_from_track.py` の規則。120 px より遠ければ不明)
   - 無ければ: **胴体基準の手首の速さが最大** の追跡番号 (`eval_hitter_all.py` の規則、南区で 62%)
4. **打順の偶奇で絞る** 🔵: 奇数打はサーブ側、偶数打はレシーブ側 (確認モードの `hitterCandidates` と同じ前提)。候補をそのチームの 2 人に限ってから 3. の順位を付ける。これで 4 択が 2 択になり、画面の二択と同じ土俵に乗る。シングルスは偶奇だけで決まる (score 1.0)。
5. **出力**: shot の `hit_player_id` = 1 位の uuid、`score` = 2 位との差から 0〜1 (差が無ければ 0.5)。あわせて **追加の任意項目** `hit_slot: { top: "nearR", candidates: [{ value, score }, …] }` を同じ shot に出す (§4)。

### 3-3. 本体: 取り込みと画面は変えない 🔵

- `hit_player_id` は draft v1 に既にあり、取り込み (`shot_candidate`)、確認モードの表示、キー 1 / 2 の訂正、`human_resolutions` への記録まで全部そのまま動く。
- 確信度が閾値未満の行は既に警告色で出る (REQ-014)。打者の score が 0.5 前後なら「見てから決める」導線になる。
- `hit_slot` は draft の検査で**任意項目として通し、`ai_predictions` に別の field として追記する**だけ (現在の値の列は無い)。評価 (§6) と「どのスロットの人を打者と見たか」の追跡用。

## 4. 契約の変更 (すべて追加、版は上げない) 🔵

| 場所 | 追加 | 形 |
|---|---|---|
| worker-contract-v1 `segments[]` | `slot_players` (任意) | `{ "nearL": uuid, "nearR": uuid, "farL": uuid, "farR": uuid }` (シングルスは 2 鍵) |
| draft-json-v1 shot | `hit_slot` (任意の field) | `{ "top": スロット, "candidates": [{ "value": スロット, "score": 0〜1 }] }` (server_slot と同じ形) |
| features/manifest.json | `tracks.parquet` (任意) | `t_ms, frame, det, track_id, slot_at_serve` (pose.parquet への結合鍵は `frame + det`) |

`hit_player_id` の値は uuid のまま (候補形にはしない。二択の相手は偶奇で決まるので `score` だけで足りる)。

## 5. 流れ (dataflow) 🔵

```
本体 start.ts (2 段目の起動)
  rallies: serving_team, server_player_id, receiver_player_id, server_position, camera_near_team
  set_player_positions: チームの 2 人
  → segments[].slot_players (teamSideToSlot)
ワーカー run_shots (区間ごと)
  pose.parquet ─ 追跡番号 ─ サーブ時点のスロット ─ slot_players ─▶ 追跡番号 → 選手
  audio の打刻 t ─ (shuttle 可視: 最寄りの手首 | 無し: 手首の速さ) ─ 偶奇で絞る ─▶ 1 位 + score
  → draft.json: shot { timestamp_ms, hit_player_id, hit_slot }、features/tracks.parquet
本体 完了処理 applyImport → ai_predictions (shot_candidate)
確認モード: 打者の行に予測が入る。キー 1 / 2 で訂正、Enter で一括確認 → human_resolutions
```

## 6. 評価の仕方 (VAJ-4e) 🔵🟡

| 評価セット | 何が測れるか | どこで回す |
|---|---|---|
| 南区 720 打 (`truth.json`、`hit_player_id` あり。TrackNet 不可) | 手首の速さの経路の 2 択 / 4 択正答率。現在 62% / 44% (281 打) を 720 打で更新 | Modal `dev` (`modal run … ::test_job`、Mac では回さない) |
| 戸塚 732 打刻 (`totsuka/truth.json`、打者の正解なし) | 打者の**側** (偶奇 = チーム) が追跡の側と一致する率 = 追跡番号付けとスロット割当の健全性。シャトル経路の動作確認 | 同上 |
| 本番の最初の 1 試合 (確定・訂正後) | 実運用の 2 択正答率と、打者の行の訂正率・訂正時間 (`human_resolutions.lead_time_ms`) | 本体の export_* |

**出す / 出さないの基準** 🟡: 南区の 2 択で **75% 以上**なら prd で `hit_player_id` を出す。未満なら `hit_slot` だけ出して `hit_player_id` は出さない (画面は今のまま人が入れる。数字は貯まる)。75% は「二択の当てずっぽう 50% と、人が見直す手間 (訂正 1 件 ≈ 2 キー) が釣り合う点」として置いた暫定値で、本番 1 試合の訂正率で見直す。

## 7. 分割 🔵

| タスク | 内容 | 規模 | 依存 |
|---|---|---|---|
| **VAJ-4d** (本体、feature) | `buildShotsSegments` に `slot_players`、draft の検査で `hit_slot` を任意項目として通す、manifest に `tracks.parquet` を許す。単体テスト (対角線の規則、シングルス、camera_near_team 反転) | S | なし |
| **VAJ-4c** (ワーカー、feature) | 追跡番号付け → サーブ時点のスロット → 打者 (2 経路) → 偶奇で絞る → `hit_player_id` + `hit_slot` + `tracks.parquet`。`BADKICHI_HITTER=0` で止められる | M | VAJ-4d (slot_players が来る前提) |
| **VAJ-4e** (評価、docs + script) | `eval_hitter_draft.py` (南区 2 択 / 4 択、戸塚の側一致)、数字を本節に追記、出す / 出さないの判定 | S | VAJ-4c |

順番は 4d → 4c → 4e。4d だけ先に入れても害は無い (ワーカーは知らない鍵を無視する)。

## 8. 採用しなかった案 🔵

- **ワーカーが選手 uuid を知らずスロットだけ返し、本体が取り込み時に解決する**: 取り込み (`applyImport`) に rallies / set_player_positions の参照が増え、純関数で保っている取り込みの形が崩れる。解決の材料は起動時に全部揃うので、起動側 (segments) で渡す方が単純。
- **契約の `players[]` (サーブ時点の 4 人の枠) を使う**: 枠は 1 段目の検出結果で、本体はそれを持たない。本体が持っているのは「誰がどこに立っているか」だけなので、その形 (`slot_players`) で渡す。
- **ルールエンジンの再生で立ち位置を出す**: ラリー行にサーバー・レシーバー・左右が確定値で入っているので再生は不要。`apply-rally.ts` の positions はライブ記録の都合で、ラリー確認 (AI 入力) の経路ではラリー行が正。
- **全体を通した個人識別 (identity.parquet)**: ラリーをまたぐ必要が無い (毎ラリー `slot_players` で初期化できる)。ラリー内の 10〜30 秒だけ繋げばよい。
- **ラケットの検出**: HANDOFF §B の結論 (YOLO-World では確信度 0.05〜0.11、数百枚のラベルが要る) のとおり、別の投資。ここでは使わない。

## 9. 人が判断すること 🟡

1 点だけ: **§6 の「出す / 出さない」の閾値 (75%)**。VAJ-4e の数字が出た時点で、閾値未満でも出すか (人が毎打見直す前提で訂正率を貯める) を決める。それまでの実装は閾値に依らない (環境変数で切り替え)。

## 決めたこと (覆せる)

- 打者の解決は**起動時に本体が segments へ `slot_players` を渡し、ワーカーが uuid を出す** (取り込みは変えない)。
- `hit_player_id` の値は uuid のまま。根拠は `hit_slot` に残す (候補形はそちらだけ)。
- 偶奇でチームを絞る (確認モードの二択と同じ前提)。偶奇が崩れるケース (抜けた打刻) は打刻の問題として扱い、ここでは補正しない。
- 4 人が 4 スロットに割り当たらないラリーは打者を出さない (間違った打者より空の方が訂正が速い)。
- 閾値 75% は暫定。本番 1 試合の訂正率で見直す。

## 実装での差分 (VAJ-4c #274、2026-12-27)

設計 §3-2 と実装 (`badkichi_worker/hitter.py`、`run_job.hitter_drafts`) の違い。すべて覆せる。

- **契約の追加 1 件**: `segments[].camera_near_team` (任意)。偶奇で「サーブ側のスロット」に落とすには手前側のチームが要るが、2 段目のジョブ入力の `camera_near_team` は null で、`slot_players` だけでは分からない。ラリーごとに付ける (コートチェンジ対応)。無いラリーは打者を出さない (`hitter_no_team` に数える)。
- **サーブ時点の窓は 0.5 秒 → 1 秒 → 2 秒の順に広げる**: 0.5 秒だけだと奥の相方が映らず 1 対 1 に埋まらないラリーが多い (dev の大嶋坂井戦 第 1 セット: 0.5 秒で 7/30、2 秒まで広げて 15/30)。それでも埋まらない 15 ラリーの多くは奥側がコート内に 1 人しか検出されない (#310 ML-6 の範囲)。
- **コート内の余白は打者用に 0.3 m 固定** (`BADKICHI_HITTER_XTOL`、分類器の `BADKICHI_COURT_XTOL` とは独立)。版 p1 は 0.7 で学習しているので dev は 0.7 で動くが、人の同定では脇の見物人を外す 0.3 が合う (0.7 だと 1 対 1 のラリーが 3/30)。
- **手首の速さだけでは弱い**: 偶奇で絞らず 4 人から選ぶと期待の側に来るのは 53% (77 打、2 打目だけは 80%)。設計どおり偶奇で 2 択に絞ってから順位を付けるので、チームは必ず合い、2 人のどちらかは手首の速さで決める。精度の評価は VAJ-4e (#275)。
- **score**: 2 択の 1 位 s1・2 位 s2 で `0.5 + 0.5 × (s1 − s2) / s1` (差が無ければ 0.5、1 人しか候補が無ければ 1.0)。`hit_slot.candidates` の score は 2 人の速さの割合。
- **shuttle.parquet** は `features_from` に実体があるときだけ使う (1 段目で和集合が走った場合)。dev の戸塚の試合には無いので手首の速さだけ。
- **tracks.parquet** は `track_id` をラリー番号 × 1000 + ラリー内の番号にして 1 ジョブで一意。`slot_at_serve` は 1 対 1 に埋まったラリーだけ入る。
- `BADKICHI_HITTER=0` で打者と tracks.parquet を止める。特徴量が無い・読めない・途中で失敗しても 2 段目は失敗にせず打者を出さないだけ。
