# モデル更新ループ (ADR-020 §4 L1) の設計 (ML-1)

**作成日**: 2026-12-27 (ML-1、Issue #268、`/next-task`)
**上位の決定**: [ADR-020](../../decisions/020-ai-first-input-and-loop-engineering.md) §3 (評価の正本は凍結した評価セット、DVC / MLflow、昇格は `@champion`)、§4 L1 (下書き → 訂正 → 再学習 → 固定セットで評価 → 昇格。人が残るのは昇格の承認)、§8
**要件**: ai-draft-loop REQ-019 (`eval_holdout`、5 試合に 1 試合) / REQ-020 (学習用の書き出し `export_training_resolutions`) / REQ-021 (評価用の書き出し `export_eval_current_values`) / EDGE-006
**隣の設計**: [video-analysis-job](../video-analysis-job/architecture.md) (ワーカーとモデルの配布 = Modal `dev` → `prd`、VAJ-6a)、[打者の下書き](../video-analysis-job/hitter-draft.md) §6 (打者の評価)
**人の決定**: #142「badkichi-ai 側の作業 (DVC・MLflow・再学習) をこのキューで扱う」= 扱う。問い (2026-12-27)「モデルの更新で精度を上げていくループはどういったイメージで進められそうか」

**【信頼性レベル凡例】**: 🔵 ADR・要件・既存のスクリプトと数字に根拠がある / 🟡 妥当に補完した (実装・運用で確定) / 🔴 出典のない推測

---

## 1. 一言で 🔵

データエンジニアの言葉で言うと、このループは **「本番の訂正ログを抽出 → 凍結した評価セットで回帰テスト → 合格した版だけ配布」** の繰り返しで、ソフトウェアの CI/CD と同じ形をしている。違いは「テスト」が精度の表で、「合格」の最後の判断を当面は人がすること。

まだ一度も回していない。回すのに足りないのは**部品** (評価器・再学習の 1 コマンド・記録) と、**本番で確定した 1 試合分の訂正データ**の 2 つ。

## 2. いまある部品と無い部品 🔵

| 段 | ある | 無い |
|---|---|---|
| 訂正データ | 二層スキーマ (`ai_predictions` = AI の予測、`human_resolutions` = 人の確定・訂正、`kind` と `lead_time_ms` 付き)。書き出し関数 `export_training_resolutions` (学習用、`eval_holdout = false` の試合) と `export_eval_current_values` (評価用、`eval_holdout = true`)。5 試合に 1 試合を評価専用にする自動付与 | **本番の確定データ**が 0 試合 (ドッグフーディングの戸塚は手元の `totsuka/truth.json`)。書き出しを呼ぶ CLI |
| 学習 | 1 段目の分類器 `serve_clf.py train` (`totsuka/serve_clf60.pkl`)、スロット `server_slot_clf.py` (`totsuka/server_slot.pkl`)、2 段目の音の分類器 `audio_hits.py` (`totsuka/audio/audio_hit_clf.pkl`)。いずれも戸塚 1 試合 (3 セット) で学習した小さな sklearn のモデルで、学習は数分 | 本番の訂正データを学習の形 (姿勢の窓 + ラベル) に変換する段。1 コマンド化 |
| 評価 | `eval_serves.py` / `eval_totsuka.py` / `eval_hitter_all.py` (項目ごとにばらばら)。正解 = 南区 `truth.json` (720 打、打者あり)、戸塚 `totsuka/truth.json` (732 打刻、サーブ 100 本) | **凍結** (版と内容ハッシュ)、**1 コマンドで項目ごとの表**、結果の記録先 |
| 版と記録 | ワーカーの版 `WORKER_VERSION` (`badkichi_worker/__init__.py`、例 `badkichi-ai@2026-12-22+serve-clf-v1`) が `ai_predictions.ai_model_version` と `matches.draft_model_version` に写る | DVC / MLflow は未導入。モデルファイルは `totsuka/*.pkl` に上書き保存 |
| 配布 | Modal `dev` → Preview で確認 → Modal `prd` (VAJ-6a の経路)。イメージにモデルを同梱 | 「どの版がいま champion か」の印 |
| 信号 | `human_resolutions.kind` (confirmed / corrected / rejected) と `ai_model_version` で**版ごとの訂正率**が SQL で出る | その SQL と、見る場所 |

再学習の対象は当面 **sklearn の 3 モデル** (サーブ分類器・スロット・音) だけ。TrackNet (シャトル) と YOLO (姿勢) の再学習はこのループの外 (ADR-020 §4 L3 の実験で、効くと分かってから枠に入れる)。

## 3. 方式 🔵🟡

### 3-1. 評価セット v1 を凍結する 🔵

- 中身 (ADR-020 §3 の決定どおり): **南区セット 3** (281 打 / 37 ラリー、打者あり) と **戸塚** (サーブ 23 本 + 打刻 160 打 = t クリップにかかる分。全体 100 サーブ / 732 打刻も採点に使えるが、v1 の基準値は ADR の数字が出ている範囲で置く)。正解ファイル (`truth.json` / `totsuka/truth.json` / `totsuka/rallies.json`) と、採点に要る入力 (クリップの一覧、ホモグラフィ) を `eval/v1/` に集める。
- 凍結の仕方: **DVC** (`dvc add eval/v1`、リモートは製品と同じ R2 バケットの `dvc/` 接頭辞) 🔵 ADR。リモートの鍵が入るまでは `dvc add` のローカルのハッシュ (`eval/v1.dvc`) で版が固定される (バイトはこの Mac と Modal のイメージに同梱)。学習スクリプトは `eval/` を読まない (読めないパスに置く、ADR §3)。
- 以後、評価セットを増やすときは **v2** を切り、champion を v2 で評価し直して基準値を置く (版をまたいだ比較はしない)。本番の `eval_holdout = true` の試合は、5 試合目以降に `export_eval_current_values` で v2 の材料になる (EDGE-006)。

### 3-2. `evaluate.py` — 1 コマンドで項目ごとの表 🔵

```
python evaluate.py --model models/<版>/ --eval eval/v1 --out runs/<版>-v1.json
```

- 既存の `eval_serves.py` / `eval_totsuka.py` / `eval_hitter_all.py` を**呼ぶだけ**の束ね (ロジックは移さない)。項目と指標は ADR-020 §3 の表に従う:

| 項目 | 指標 | 許容誤差 | v1 の基準値 (champion = 2026-12-22 の版) |
|---|---|---|---|
| ラリー開始 | 再現率 / 余分な候補の数 | ±1 秒 | 戸塚 16/23 (分類器単独 18/23、和集合 20/23、余分 3 — VAJ-3d) |
| サーブ側 / 左右 | 正解率 | — | 戸塚 12/16 / 13/16 |
| 打刻 | 再現率 / 適合率 / 時刻誤差の中央値 | ±0.25 秒 | 戸塚 区間内 68% / 63% (軌跡)。音の分類器の数字は ML-2 で初めて表に載せる |
| 打者 | 正解率 (2 択 / 4 択) | — | 南区 62% / 44% (VAJ-4e で更新) |
| 球種 / 打点 / ラリー終了 | (ADR の表) | | v1 では出さない (下書きがまだ無い) |

- 出力は JSON (機械用) と Markdown の表 (PR と `STATUS.md` に貼る)。**基準値は最初の実行で埋める** (上の数字は手元の採点で、同じコマンドで出し直して固定する)。
- 実行は **Modal `dev`** (`modal run evaluate_modal.py`、GPU は TrackNet を含む項目だけ)。Mac では回さない (人の決定)。

### 3-3. 訂正データの書き出しと学習の形への変換 🔵🟡

- CLI `badkichi_worker/export_training.py` が service role で `export_training_resolutions(p_exclude_no_video_consent := true)` を呼び (REQ-020。鍵はキーチェーン → シェル env、`.env` には書かない)、`train/resolutions/<YYYYMMDD>.parquet` に落とす。列は関数の戻りのまま (試合・セット・ラリー・ショット・項目・kind・人の値・AI の値・ai_model_version)。
- 特徴量との結合 🟡: 学習に要る入力 (姿勢・音) は、その試合の**解析ジョブの特徴量** (`analysis/<job_id>/features/pose.parquet`、R2) と動画の音声から取る。結合鍵は `match_id → match_videos → analysis_jobs (done, stage)`。原本は学習同意のあるものだけ (REQ-020 の `p_exclude_no_video_consent`、ADR §6)。変換は既存の学習データの形 (`serve_clf.py` が読む `totsuka/serve_pose.csv` 相当、`audio_hits.py` が読むピーク表) に合わせ、正例 = 人が確定したサーブ時刻 / 打刻、負例 = 却下 (`kind = rejected`) と確定の無い時間帯。
- この変換が ML-3 の本体。**戸塚の手元データで先に作れる** (本番データが無くても形は同じ)。

### 3-4. 再学習の 1 コマンド 🔵

```
python retrain.py --since <日付> --version <版名>
  = export_training.py → 変換 → serve_clf.py train / server_slot_clf.py train / audio_hits.py train
    → models/<版名>/{serve_clf60,server_slot,audio_hit_clf}.pkl → evaluate.py → MLflow に記録
```

- モデルは `totsuka/*.pkl` を上書きせず `models/<版名>/` に出す (ワーカーの `load_models` のパスを版のディレクトリに向ける 1 行の変更)。
- **MLflow** (SQLite バックエンド、`mlruns/`、この Mac) に run を 1 つ: パラメータ (学習に使った試合数・件数・since)、指標 (evaluate.py の表)、成果物 (pkl と表)。モデルは Model Registry に `badkichi-worker` として登録し、別名 `@challenger` を付ける 🔵 ADR。
- 学習そのものは数分 (sklearn) なので Mac で可。評価だけ Modal `dev` (3-2)。

### 3-5. 昇格と配布 🔵

- 条件 (ADR §3): **固定評価セットで champion を下回る項目が 1 つも無い**、かつ **直近の訂正率が下がっている** (3-6)。どちらかを欠けば昇格しない。
- 判断は当面**人** (ADR §4「人が残る 3 点」の 1 つ)。実行係は表 1 枚 (challenger と champion の項目別の数字、訂正率) を `needs-human` の Issue に出し、人は「昇格する / しない」を書くだけ。安定したら自動にする (その判断も人)。
- 昇格 = MLflow の別名を `@champion` に付け替え → `WORKER_VERSION` を `badkichi-ai@<日付>+<版名>` に更新 → イメージに `models/<版名>/` を同梱して `modal deploy -e dev` → Preview で 5 分の確認 → `modal deploy -e prd` (VAJ-6a の経路そのまま)。以後の `ai_predictions.ai_model_version` に新しい版が入るので、版ごとの訂正率が追える。
- 戻し = 前の版のディレクトリを同梱して再デプロイ (モデルは残す)。

### 3-6. 信号: 版ごとの訂正率 🔵

```sql
select ai_model_version, field,
       count(*) filter (where kind = 'corrected') as corrected,
       count(*) filter (where kind in ('confirmed','corrected')) as judged,
       round(100.0 * count(*) filter (where kind = 'corrected') / nullif(count(*) filter (where kind in ('confirmed','corrected')), 0), 1) as corrected_pct,
       percentile_cont(0.5) within group (order by lead_time_ms) as median_lead_ms
from human_resolutions r join ai_predictions p on p.id = r.prediction_id
group by 1, 2 order by 1, 2;
```

- 「直近の訂正率が下がっている」は、champion の版で**時間順に前半と後半**を比べる (本番の件数が少ないうちは 1 試合ごと)。challenger は本番に出ていないので訂正率を持たない。challenger の**再現チェック** (訂正済みの試合に再推論して人の確定との一致率) は診断として MLflow に記録し、昇格の判定には使わない (ADR §3 追記 2026-11-25)。
- 実行は service role の CLI (export と同じ)。運営のジョブ一覧 (`/admin/analysis`) に出すのは後 (信号が見える数になってから)。

## 4. 最初の一周 (何から何まで) 🔵🟡

| 順 | すること | 誰 | 前提 |
|---|---|---|---|
| 1 | 本番で 44 分の試合を 1 本解析し、ラリー確認でサーブを確定・訂正する (打刻は確認モードで) | 人 | VAJ-6c 済み (prd にデプロイ済み) |
| 2 | ML-2: 評価セット v1 を凍結し、`evaluate.py` で champion の基準値の表を出す | 実行係 | 1 と独立 |
| 3 | ML-3: `export_training.py` + 変換 + `retrain.py`。戸塚の手元データで通し、本番 1 試合の訂正データで学習した版 (challenger) を作る | 実行係 | 1 (本番データ)、2 |
| 4 | ML-4: 表 (champion vs challenger、訂正率) を Issue に出し、人が昇格を決める。昇格なら dev → prd | 人 → 実行係 | 3 |

1 試合では学習データが増える量が小さく (戸塚 1 試合 + 本番 1 試合)、**最初の一周は「精度が上がる」より「一周が回る」こと**が目的。評価セットの基準値と訂正率の起点が取れる。

## 5. 分割 🔵

| タスク | 内容 | 規模 | 依存 |
|---|---|---|---|
| **ML-2** (docs + script) | `eval/v1` の凍結 (DVC ローカル)、`evaluate.py` (既存 eval の束ね、JSON + Markdown)、Modal `dev` で基準値の表、`STATUS.md` に追記 | M | なし |
| **ML-3** (feature) | `export_training.py` (service role CLI)、特徴量との結合と学習の形への変換、`retrain.py` (学習 → evaluate → MLflow SQLite + Registry `@challenger`)、`models/<版>/` とワーカーの読み先 | M | ML-2 |
| **ML-4** (docs + script) | 訂正率の SQL と CLI、昇格の手順 (別名の付け替え → `WORKER_VERSION` → dev → prd)、人に出す表の形 (needs-human Issue のテンプレート)、戻し方 | S | ML-3 |

運用の準備 (人): DVC リモート用の R2 の鍵 (製品のバケット、`dvc/` 接頭辞だけ) をキーチェーンに入れる。無くても ML-2 / 3 はローカルのハッシュで進む。

## 6. 採用しなかった案 🔵

- **訂正データで評価する**: 人が直しやすい場面に偏る (ADR §3)。評価は凍結セットだけ。
- **チャンピオンの判定を最初から自動にする**: 信号 (訂正率) の件数が少ないうちは表を人が見る。ADR §4 の「人が残る 3 点」。
- **MLflow をサーバーで動かす / Databricks 等**: 一人運用なので SQLite バックエンドで足りる (ADR §3 survey §4-4)。
- **TrackNet / YOLO の再学習をこのループに入れる**: GPU の学習が要り、数字も L3 の実験で出ていない。効くと分かってから枠に入れる (ADR §4 L3 → L1)。
- **ワーカーがモデルを R2 から起動時に取る**: イメージ同梱の方が版が固定され (再現性)、起動も速い。モデルは数 MB。

## 7. 人が判断すること 🟡

1. **昇格の承認** (毎回、ADR §4)。表を見て「する / しない」。
2. DVC リモートの鍵を入れる時期 (入れるまではローカルのハッシュで凍結)。

## 決めたこと (覆せる)

- 評価セット v1 = 南区セット 3 + 戸塚 (ADR の数字が出ている範囲)。増やすときは v2。
- `evaluate.py` は既存の eval スクリプトの束ね (ロジックは移さない)。評価は Modal `dev`、学習 (sklearn) は Mac で可。
- モデルは `models/<版名>/` に出し、イメージに同梱。`totsuka/*.pkl` は champion の初版としてそのまま残す。
- 再学習の対象は sklearn の 3 モデルだけ。TrackNet / YOLO は L3。
- 最初の一周の目的は「回ること」。精度の上昇は 2 周目以降の期待。
