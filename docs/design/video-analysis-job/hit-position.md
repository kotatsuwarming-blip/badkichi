# 打点の下書き (ML-20 #448、2027-01-01) — 打者の足元のコート座標を `hit_x` / `hit_y` に写す

作者の決定 (2027-01-01)「打点の方できそうなら続けて」で、ADL-21b (#426) の「打った位置 `hit` は出さない (決めたこと、覆せる)」を覆した。
2 段目 (`shots`) と作り直し (`shots_refine`) が、打者と見た追跡の打刻時点の足元のコート座標を、アプリの保存座標 (`shots.hit_x` / `hit_y`、正規化 0〜1) に写して draft v1 の shot `hit` (`{x, y}`) として出す。本体 (Nuxt) のコード変更は無い。

## 1. なぜ本体は変えずに済むか

| 層 | 既にあるもの |
|---|---|
| 契約 | `draft-json-v1.md` §3: shot `hit` `{x, y}` → `hit_x` / `hit_y`。`draft-json.ts` の `SHOT_FIELDS` と `isCoord` の検証 |
| 取り込み | `import-plan.ts` が anchor (rally_id + shot_number) を既存の shot 行 (作り直し) か `shot_candidate` (2 段目) に解決する。項目は問わない |
| 確定 | `ai_draft_apply_current_value('shot', …, 'hit')` が `UPDATE shots SET hit_x, hit_y` (migration 20261206150000 以降)。`confirm_rally_drafts` で候補から shot を作るときも同じ |
| 確認モード | `SHOT_FIELD_ORDER` に `hit`。`passOfField` は打点をどの段にも入れず (REQ-040)、段 3 か「全部」の Enter で候補の値のまま確定する。「全部」の段で焦点が打点に来るとコート図 (`AnnotationCourtDiagramInput`) が出て、タップで訂正できる (`selectPoint`) |

## 2. 座標の対応

どちらもカメラ基準なので、チームの側での反転は要らない (統計側の選手視点への正規化は `stats_shot_placement` が `camera_near_team` で行う。migration 20260808130000)。

| | ワーカー (`badkichi_worker/court.py`) | アプリ (`court-coords.ts`、migration 20260808130000) |
|---|---|---|
| x | 画面左のダブルスサイドライン 0 〜 右 6.1 m | 図の左 0 〜 右 1 (動画の見たまま) |
| y | ネット 0、カメラ手前のベースライン +6.7、奥 −6.7 | 奥のベースライン 0 〜 手前 1、ネット 0.5。手前チームの半面 = y ∈ [0.5, 1] |

```
hit_x = cx / 6.1
hit_y = 0.5 + cy / 13.4
```

ライン外は範囲外値のまま出す (clamp しない。`court-coords.ts`「生を保存、解釈は後段」)。

## 3. 出し方 (ワーカー `badkichi-ai@2027-01-01b+2026-12-28-st1`、Modal dev 配備 2027-01-01)

- `hitter.PoseTracks.foot_xy_at` (打者と見た追跡の、打刻 ±3 フレームの足元 = 枠の下辺中央をコート座標にしたものの中央値。`foot_cy_at` はその y)。`hitter_for_segments(positions_xy_out=…)` が `{(rally_id, shot_number): (cx, cy)}` で返す。1 打目はサーバーのスロットの人 (ADL-17)、2 打目以降は打者と見た人 (VAJ-4c)。
- `hit_position.hit_position_drafts` が shot `hit` の予測にする。`score` は **0.5 固定** (決めたこと、覆せる): 足元は打点 (ラケットとシャトルが当たった位置) そのものではなく、踏み込みやジャンプで 1 m 前後ずれるので、REQ-014 の 0.6 を下回らせて確認モードで低確信度に見せる。`meta = { source: "hitter_foot", court_xy_m: [cx, cy] }`。
- `run_job.add_hit_position_drafts` が 2 段目と作り直しの両方で球種のあとに足す。失敗しても 2 段目 / 作り直しは失敗にしない。`BADKICHI_HIT_POSITION=0` で止まる。打者が決まらない打 (スロットが埋まらない、チームが分からない) には出ない。

## 4. 手元の健全性 (戸塚 中司釘屋、`eval/v1` の正解 632 打 + `eval/v1-hitter` の姿勢。動画は触っていない)

| 見たもの | 数字 |
|---|---|
| 打点の下書きが出た打 | 413 / 632 (打者が決まらない打 193、足元の行が無い打 26) |
| コート内 ([0, 1]²) | 411 / 413 (99.5%) |
| y の奥 / 手前が打者のスロット (near / far) と一致 | 389 / 413 (外れはネット際) |
| 深さ \|y − 0.5\| の中央値 | 0.266 (ネットから 3.56 m)。四分位 0.200 / 0.266 / 0.341 |
| 人の打点の深さ (dev の学習データ `train/shot_labels/20261228.json`、2 打目以降 1,017 打) | 0.277 (3.71 m)。四分位 0.148 / 0.277 / 0.357 |
| x の中央値 | ワーカー 0.53、人の打点 0.48 |

向きと尺度は合っている。人の打点との突き合わせ (中央値の差、3×3 区画の一致率) はまだ無い: 人の打点がある試合 (南区 4 試合、地区センター 3 試合) は dev に動画が無く、手元の南区セット 3 の追跡 (`eval/v1/set3`) にはコートの対応 (ホモグラフィ) が無い。

## 5. 正解の貯め方と評価 (次)

- 最初の正解は確認モードの「全部」の段で人が打点をタップした訂正 (`human_resolutions`、field `hit`、`export_training_resolutions` で出る)。予測は `ai_predictions` に残るので、訂正が貯まったら「予測 − 訂正」の距離 (中央値、3×3 区画の一致率) を `correction_rate` の項目として出す。
- 足元と打点の差を縮める手 (順に): (1) 手首の位置 (姿勢の kp) を x に使う、(2) 打球の高さを球種 (スマッシュ = 高い) で補正、(3) TrackNet のシャトル位置 (ML-16 の `shuttle.parquet`) を打刻の瞬間に引く。どれも正解が貯まってから。

## 6. 決めたこと (覆せる)

- 足元 = 打点の近似として出す (§3)。score 0.5 固定。
- 既定でオン (作者の指示)。`BADKICHI_HIT_POSITION=0` で止められる。
- 本体は変えない。打点は REQ-040 のとおり段 3 / 「全部」の Enter で候補の値のまま確定する。気になる打だけ「全部」の段でコート図をタップして直す。
