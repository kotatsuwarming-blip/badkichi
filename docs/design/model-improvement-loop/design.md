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

## 実装での差分 (ML-2 #278、2026-12-27) 🔵 — 評価セット v1 の凍結と `evaluate.py`

§3-1 / §3-2 を badkichi-ai 側 (git 管理外、`~/dev/badkichi-ai`) に実装した。本体の変更は無い。

- **評価セット v1** `eval/v1/` (38 ファイル 92 MB、`dvc add eval/v1` → `eval/v1.dvc`、md5 `c7b4c187f839052c1314ba1be20a94d2`): 戸塚 t クリップ **15 本** (設計の 14 本 + t2200。サーブ 0 本だが打刻 10 本がかかる) の姿勢 CSV・映像の打球候補・ホモグラフィ、戸塚の正解 (100 ラリー / 732 打刻) と音声 (16 kHz)、南区セット 3 の追跡 CSV と正解 (720 打)。`manifest.json` にクリップ一覧・選手の対応・セットの切り分け。中身は採点スクリプトが読む相対パスの形 (`track/`, `totsuka/`, `train/`, `set3/`) のまま置き、`evaluate.py` が作業ディレクトリにリンクして cwd にする。DVC は git 無しで `dvc init --no-scm` (dvc 3.59.1。`pathspec` 1.x と衝突するので 0.12.1 に固定)。リモートは未設定 (#298 の鍵待ち)。
- **`evaluate.py`** (リポジトリ直下): 既存の採点を呼ぶだけ。ラリー開始 = `serve_clf.py apply` (クリップごと) → `eval_serves.py --suffix=serves_clf`、側 / 左右 = `server_slot_clf.py --apply`、打刻 = `audio_hits.py --apply`、打者 = `eval_hitter_all.py`。しきい値はワーカーの定数 (`serve.py`: thr 0.3 / min-run 8 / smooth 3 / stride 2、`audio.py`: 1.5 sd / 0.35 s / clf 0.3) をそのまま渡す。出力は JSON (項目・設定・使ったモデル・各スクリプトの標準出力) と Markdown の表。
  - 既存の 2 本に **`--apply <版>`** を足した (`server_slot_clf.py`、`audio_hits.py`)。学習とセット抜き検証を飛ばして指定の pkl で採点する入口で、採点のロジックは変えていない。
  - 版のディレクトリ `models/<版>/` に `_no<set>.pkl` があればそのセットのクリップはそれで採点する (held-out)。無ければ本体の pkl (in-sample)。champion は `models/champion-2026-12-22/` に `totsuka/*.pkl` を写して `VERSION` を置いた。
- **Modal dev で実行** `evaluate_modal.py` (CPU 4、`.venv-modal/bin/modal run -e dev evaluate_modal.py --model <版>`)。GPU は要らない (姿勢と音の特徴は v1 に入っている)。`.venv` の modal 1.2.6 はワークスペースの image builder 2026.10 に対応せず、`.venv-modal` (1.7.1) で回す。27 秒 (Mac の煙試験) / Modal で 1 分弱。
- **基準値** (`runs/badkichi-ai_2026-12-22+serve-clf-v1-v1.{json,md}`、`STATUS.md` §E に追記):

| 項目 | 指標 | 基準値 (held-out) | 設計 §3-2 の見込み |
|---|---|---|---|
| ラリー開始 (23 サーブ、±1 秒) | 再現率 / 余分 | 18/23 (78%) / 8 | 分類器単独 18/23 (一致) |
| サーブ側 / 左右 (開始一致 18 本) | 正解率 | 18/18 / 18/18 | 12/16 / 13/16 (旧表は追跡側の候補に付けた値。候補の出所が違う) |
| 打刻 (160 打、音 + 分類器、±0.25 秒) | 再現 / 適合 / 誤差中央値 | 74% / 82% / 52 ms | 初出 (旧表の 68% / 63% は軌跡) |
| 打者 (南区セット 3、281 打) | 2 択 / 4 択 | 62% / 43% | 62% / 44% |

### 決めたこと (覆せる)

- 基準値は **held-out** (`_no<set>`) を正とする。本体の pkl は v1 の戸塚を学習に含むので、in-sample の数字は昇格の比較に使わない。ML-3 の再学習は `eval/v1` の区間 (manifest のクリップ) を学習から外す。
- v1 の表に TrackNet の和集合 (20/23) は入れない (GPU と動画が要り、v1 は特徴量だけで閉じる)。要るなら GPU の関数と動画を v2 で足す。
- 打者 (規則) は版に依らないが表に残す (ADR の表の項目であり、VAJ-4c/4e で推定法が変わったら数字が動く)。
- 評価セットに t2200 (サーブ 0、打刻 10) を含める。

### 人が判断すること

- なし (DVC リモートの鍵は #298。無くても進む)。

## 実装での差分 (ML-3 #279、2026-12-27) 🔵 — 訂正データの書き出し・学習の形への変換・`retrain.py`

§3-3 / §3-4 を badkichi-ai 側 (git 管理外) に実装し、dev の訂正データで 1 周回した。本体の変更は無い (`export_training_resolutions` はそのまま使えた)。

- **書き出し** `badkichi_worker/export_training.py`: service role で RPC `export_training_resolutions(p_exclude_no_video_consent := true)` → `train/resolutions/<YYYYMMDD>.parquet` (列は関数の戻りのまま、jsonb は JSON 文字列)。併せて変換に要る文脈 (試合・セット・ラリー・ショット・動画の md5 と storage_key・done な解析ジョブの出力キー) を `_context.json` に落とす。鍵はシェル env だけ (`scripts/harness/dev-env.sh run …`)。公開値 `NUXT_PUBLIC_SUPABASE_URL` だけ本体の `.env.development` から拾う。
- **変換** `train_convert.py`: 試合ごとに `train/app/<match_id>/` へ、`totsuka/` と同じ配置 (`rallies.json` / `truth.json` / `serve_pose.csv` + `_kinds.csv` / `H.npy` / `audio16k.wav`) を作る。姿勢は 1 段目のジョブの `features/pose.parquet` + `court.json` (R2) から、サーブ前後 ±4 秒 (stride 2)・ラリー間 (stride 10)・却下候補の前後 ±2 秒だけ抜く。正例 = 人が確定した `start_ms` (rally の confirmed / corrected)、負例 = 却下 (`rally_candidate` rejected の予測時刻) と確定の無い時間帯。スロットの正解は rally の `serving_team` / `server_position` / `camera_near_team` から `server_slot_clf.py` と同じ式で。打刻の正解はショットを人が確認したラリーだけ。音声は `--video-dir` に同名の元動画があればそこから、無ければ R2 の原本から (ダウンロードのみ)。
- **再学習** `retrain.py --since --version`: 上 2 つ → 戸塚の手元データ + アプリの訂正で 3 モデルを学習 (ワーカーと同じ 51 次元 `badkichi_worker.features.ServeFeatures`、HistGradientBoosting の引数は既存スクリプトと同じ) → `models/<版>/{serve_clf60,server_slot,audio_hit_clf}.pkl` + `VERSION` + `train_manifest.json` → `evaluate_modal.py` (Modal dev) → champion との比較表 `EVAL.md` (1 項目でも下がれば「昇格しない」) → MLflow (SQLite `mlruns.db`、run に引数・学習の件数・評価の指標・pkl と表、Registry `badkichi-worker` に版を登録し `@challenger`)。学習は Mac で十数秒、全体 81 秒。
- **評価セットの区間を学習から外す** `train/eval_holdout.json` (動画の content_md5 → クリップの秒、余白 4 秒)。戸塚 100 サーブのうち 27 と、重なる音の区間を除外。champion の held-out 基準値と同じ条件で比べるため。
- **ワーカーの読み先** `BADKICHI_MODEL_DIR=models/<版>`: `serve.py` / `audio.py` がその版の pkl を読む。`modal deploy` 時に付ければその版を同梱して env に入れる。未設定 = `totsuka/*.pkl` (champion)。
- **最初の challenger** `2026-12-27-a` (戸塚 73 サーブ + dev の 30 サーブ、ショット確認済み 1 ラリー):

| 項目 | champion | 2026-12-27-a |
|---|---|---|
| ラリー開始 再現 / 余分 | 18/23 / 8 | 19/23 / 4 |
| 側 / 左右 / スロット | 18/18 | 19/19 |
| 打刻 再現 / 適合 / 誤差 | 74% / 82% / 52 ms | 67% / 85% / 50 ms |

  打刻の再現率が下がったので昇格しない (§4 の規則どおり)。音の学習データが減った (除外 + アプリ側の確認済みショットがまだ 1 ラリー) のと、ピークの取り方をワーカーと同じ 1.5 sd に揃えたのが原因の候補。

### 決めたこと (覆せる)

- 学習データは **戸塚の手元データ + アプリの訂正** (既定)。アプリの訂正だけでは 30 サーブで足りない。`--no-base` で外せる。
- 音の学習のピークの取り方はワーカーの推論と同じ (1.5 sd / 0.35 s、文脈 4 特徴込み 33 次元)。
- 打刻の正解に使うのは「人がショットを確認した (shot / shot_candidate に confirmed / corrected がある) ラリー」だけ。確認の無いラリーの下書きは正解にしない。ラリーの終わりが分からないラリーは音の学習に入れない。
- 比較表の判定は「1 項目でも下がれば昇格しない」を機械で出し、昇格の可否そのものは人 (ML-4 で表の形と手順)。
- MLflow のモデルは 3 つの pkl のディレクトリを成果物として登録 (pyfunc には包まない)。

### 人が判断すること

- なし (昇格は該当せず)。

## 実装での差分 (ML-4 #280、2026-12-27) 🔵 — 版ごとの訂正率・昇格の手順・人に出す表

§3-5 / §3-6 を badkichi-ai 側 (git 管理外) に実装した。本体の変更は無い。

- **昇格の単位は 2 つ** (人の決定 2026-12-27、inbox #300): **1 段目の組** (serve_clf60 + server_slot。サーブの検出が変わると「開始が一致したサーブ」の集合が変わり側 / 左右の数字も動くので一緒に判定) と **2 段目** (audio_hit_clf)。§3-5 の「版」は 3 モデルまとめて 1 つだったが、単位ごとに champion / challenger を選んで版のディレクトリを組み合わせる (`COMPOSITION.json` に出所を残す)。ワーカーは変えない (`BADKICHI_MODEL_DIR` で版のディレクトリを読むだけ)。
- **訂正率** `badkichi_worker/correction_rate.py`: service role で `export_training_resolutions` を呼び (DB 直接なら §3-6 の SQL と同じ数字)、`ai_model_version × field` ごとに判断数 (confirmed + corrected)・訂正数・却下数・訂正率・`lead_time_ms` の中央値、単位ごとの合計、推移 (判断の時間順に前半 / 後半、`--by-match` で試合ごと) を Markdown / JSON で出す。候補の無い手入力 (prediction_id 無し) は分母に入れない。
  dev の 1 試合 (champion、2026-12-27): 1 段目 判断 110・訂正 21 (19%)・却下 8。項目別に start_ms 0% (時刻の訂正は無く却下 4)、serving_team 32%、server_position 27%、server_slot 36% — 今日の実測「左右と側の誤りが多い」と一致し、#297 (ML-5) の裏付け。2 段目は確認済み 3 件だけ。
- **人に出す表** `promotion_issue.py --version <版>`: 評価を 2 単位に分けて champion と並べ (条件 1: 下回る項目が無いか)、champion の訂正率 (条件 2) と学習データの件数を付けて `models/<版>/PROMOTION_ISSUE.md` に。実行係はこれを `needs-human` Issue「昇格の判断: <版>」として立て、人は「1 段目の組: する / しない」「2 段目: する / しない」だけ書く。`retrain.py` は評価のあと自動でこのファイルを作る (`EVAL.md` も 2 単位の表に)。最初の 1 枚は #304 (challenger `2026-12-27-a`: 1 段目の組が候補、2 段目は据え置き)。
- **昇格** `promote.py --stage1 <版|champion> --stage2 <版|champion> --version <新版>`: pkl を単位ごとに写して `models/<新版>/` + `VERSION` + `COMPOSITION.json` → MLflow Registry `badkichi-worker` に登録し `@champion` を付け替え (前の champion は `@previous`) → `badkichi_worker/__init__.py` の `WORKER_VERSION` を `badkichi-ai@<日付>+<新版>` に → 配備のコマンドを表示 (実行はしない)。配備は `BADKICHI_MODEL_DIR=models/<新版> modal deploy -e dev` (実行係) → Preview で 5 分の解析と訂正率 → `-e prd` (人)。**戻し**は前の版を `--stage1 / --stage2` に指定して同じ手順 (モデルは消さない。初版は `models/champion-2026-12-22/`)。
- 手順の置き場: badkichi-ai の `HANDOFF.md` §10 と `badkichi_worker/README.md` 「昇格」。`next-task` には足していない (ML のタスクの中で実行係が回す手順で、毎周の手順ではない)。

### 決めたこと (覆せる)

- 条件 2 (直近の訂正率が下がっている) は、本番の件数が少ないうちは**試合ごと**に見る (`--by-match`)。前半 / 後半の比較は件数が増えてから。
- challenger の再現チェック (訂正済みの試合に再推論) は作っていない (ADR §3 追記のとおり診断用。要るなら MLflow に足す)。
- `promote.py` は配備を実行しない (dev の配備も別コマンド)。費用と取り消しに関わる操作は 1 つずつ見えるように。
- 運営画面 (`/admin/analysis`) への訂正率の表示は後 (§3-6 どおり)。

### 人が判断すること

- #304 (昇格の判断: 2026-12-27-a)。

## 実装での差分 (ML-5 #297、2026-12-27) 🔵 — 左右をコート座標で、コート内の余白を 0.3 m に

inbox #293 (作者の指摘: ミックスでは右からサーブする人のさらに右に相方が立ち、相対位置では左右が逆になる) と #291 (実測 左右 64%) から。badkichi-ai 側の変更で、本体は変えていない。

- **誤りの中身を先に見た**。dev の大嶋坂井戦で champion の候補 22 件に付いた人の判断を、サーブ時点の姿勢とコート座標で並べると、訂正 8 件のうち **7 件は左右ではなく手前 / 奥の取り違え**。原因は `in_court` の余白 (サイドラインの外 0.7 m まで) に審判席や待機の人が入り、枠の高さ順の 4 人から背の低く映る奥の選手が押し出されていたこと (t=95 s: 手前 4 人・奥 0 人として特徴量が作られていた)。
- **左右の規則** (`badkichi_worker/features.py` `lr_by_court_x`): 分類器が選んだ人の足元のコート座標 x とセンターライン (3.05 m) で L / R を決める。側 (near / far) は分類器のまま。ワーカー (`serve.py` の slot_at) と評価 (`server_slot_clf.py --lr-court`、`evaluate.py` の既定) の両方に入れた。評価セット 18/18 → 18/18、dev 14/22 → 14/22 (悪化なし。dev の誤りは側の取り違えなので動かない)。
- **余白 0.7 → 0.3 m** (`BADKICHI_COURT_XTOL`、既定を変更。`features.py` と `serve_clf.py` の両方): 0.3 m で学習し直した版 `2026-12-27-b` は、大嶋坂井戦を学習から抜いた検証でスロット **16/30 → 26/30**、戸塚を抜いた検証 53/73 → 57/73、サーブ分類器の AUC 0.81 / 0.75 → 0.87 / 0.84。評価セット (Modal dev): ラリー開始 19/23・余分 6 (champion 18/23・8)、側 / 左右 / スロット 19/19。昇格の判断は #306 (1 段目の組が候補、2 段目は a と同じで据え置き)。

| 項目 | champion | 2026-12-27-a | 2026-12-27-b (ML-5) |
|---|---|---|---|
| 評価セット: ラリー開始 再現 / 余分 | 18/23 / 8 | 19/23 / 4 | 19/23 / 6 |
| 評価セット: 側 / 左右 / スロット | 18/18 | 19/19 | 19/19 |
| 大嶋坂井戦 30 サーブ (抜き検証) スロット | — | 16/30 | **26/30** |
| 戸塚 73 サーブ (抜き検証) スロット | — | 53/73 | 57/73 |

- **版と余白の整合**: 1 段目の 2 モデルは余白込みの特徴で学習しているので、`modal_app.py` は deploy 時に版の `train_manifest.json` (組み合わせ版は `stage1_train_manifest.json`) の `court_env` と今の値を照合し、違えば止める。0.7 m で学習した版 (champion、a、p1) は `BADKICHI_COURT_XTOL=0.7` を付けて配備する (env はイメージに入る)。`retrain.py` は `BADKICHI_COURT_*` を学習と評価の両方に通し、manifest に残す。
- **残っている側の誤り**: 奥の選手が 1 人しか「コート内」に出ないサーブが多い (奥のベースライン付近で足元がコートの外に出る、または検出されない)。次に側の精度を上げるならここ (inbox に出す)。

### 決めたこと (覆せる)

- 左右の上書きは「分類器が選んだ人」の足元で決める (枠付けそのものはコート座標にしない。枠付けを変えると 51 次元の特徴の意味が変わり、両モデルの学習し直しが要る。余白の変更だけで十分効いた)。
- 余白の既定は 0.3 m。旧版の配備は env で合わせる (版に余白を埋め込む仕組みは作らない。deploy 時の照合で事故を防ぐ)。
- 本番への配備は昇格の手順 (#306 を人が判断) に従う。

### 人が判断すること

- #306 (昇格の判断: 2026-12-27-b)。

## 再学習のきっかけと手法変更の入口 (人の決定 2026-12-27) 🔵

ML-3 / ML-4 で「1 コマンドで再学習 → 評価 → 昇格の判断」が回るようになったので、**いつ回すか**と**同じ手法で頭打ちになったらどうするか**を決めた (作者の承認。悪化の閾値は作者の指示で厳しめ)。

### きっかけ (計画係 `/refill-queue` 手順 2c が週 1 回見る)

| きっかけ | 条件 | 立てるもの |
|---|---|---|
| 量 | 前回の学習以降に 1 段目の確認が終わった試合が 3 試合 (または人の判断 300 件)。2 段目は確認済みショット 300 打 (およそ 1 セット) | `loop:task`「ML-R: 再学習 <日付>」1 件 (open があれば立てない) |
| 悪化 | 直近の試合のある単位の訂正率が、その前 3 試合の平均より **5 ポイント以上**悪い。または 1 試合で単位の訂正率が **25% 超** | 同上 (本文に数字) |
| 手法の変更 | 特徴量・規則・前処理を変えた PR がマージされた | 同上 (データが増えていなくても評価を取り直す) |

数字は `badkichi_worker/correction_rate.py --by-match` と `models/<版>/train_manifest.json` で取る。再学習そのものは 1〜2 分なので、判定だけ人の手を離れていればよい。閾値は暫定で、2〜3 周して直す。

### 手法を変えるとき (3 つの入口)

1. **データを足すだけ** = `retrain.py` (上のきっかけで回す)。
2. **特徴量・規則・前処理を変える** (ML-5 の左右の規則と余白がこれ): 誤りの中身を見て原因が分かったときに起きる。計画係は、再学習を 2 回続けても改善しない単位、または訂正率が 20% を超えたままの項目があれば「誤りの分析と手法の見直し: <項目>」(`kind:fix`、短い実験 1〜2 周) を起票する。評価と昇格の表は同じ。
3. **別の方式に替える** (追跡・深層モデル): 1 と 2 で届かないときだけ。ADR-020 §5 (シャトルの追跡は訂正率で着手を判断) と同じ扱いで、`needs-human` で人が決める。

### 共通の約束

- 評価セットは固定。増やすときは v2 として凍結し直し、champion も v2 で採点し直す。
- 昇格の単位 (1 段目の組 / 2 段目) と表の形は変えない。
- どの方式でも受け渡しは「版のディレクトリ (3 つの pkl + VERSION + train_manifest.json)」。方式が増えたらこの形を広げる (ワーカーの読み先は `BADKICHI_MODEL_DIR`)。

## 実装での差分 (ADL-8 #303、2026-12-28) 🔵 — 候補の判断と作ったラリーを結ぶ

- **問題** (inbox #301、ML-3 の気づき): `export_training_resolutions` の `rally_id` は rally / shot / shot_candidate の行だけ埋まり、rally_candidate の行 (候補の `start_ms` / `server_slot` の confirmed / corrected / rejected) は NULL。候補の訂正そのもの (AI のスロット → 人のスロット) をラリーに結んで、訂正率 (§3-6) や学習の負例に使えなかった。
- **鍵は既にあった**: 候補を確定すると `ai_draft_copy_prediction` が候補の予測を新しい rally への「写し」(`ai_predictions` の `target_type = 'rally'`、`source_prediction_id` = 候補の予測 id、ai-draft-loop REQ-026) として追記する。判断の `prediction_id` は候補の予測 id なので、写しを逆引きすれば作ったラリーが分かる。新しい列・表は要らない。
- **本体** (migration `20261228120000`): `export_training_resolutions` を差し替え、rally_candidate の行は「`source_prediction_id = prediction_id` の写しのうち、ラリーがまだ存在する最新のもの」の `target_id` を `rally_id`、そのセットの `set_number` を出す。取り消しで物理削除されたラリーへの写しは落ちる (判断自体も void で出ない)。却下 (rejected) は写しが無いので NULL のまま。権限は変えない (service_role だけ)。
- **badkichi-ai** (`train_convert.py`): `rallies.json` の各ラリーに `candidate_slot = {ai, human, corrected}` (候補の `server_slot` の予測値と人の値) を足す。学習の正解 (`slot`) はこれまでどおりラリーの `serving_team` / `server_position` / `camera_near_team` から計算 (値は同じはず。違えば候補の訂正の取りこぼしで、そのときはこの対で気づける)。
- **訂正率 (§3-6) への効き**: 候補の行 (`target_type = 'rally_candidate'`) は `ai_model_version` と `field` ごとの集計に元から入っていた。この差分で `rally_id` が付いたので、「どのラリーの候補が直されたか」をセット・試合単位で追える。
- **統合テスト**: `review-persist.integration.test.ts` TC-ADL8-01 (確定 → 候補 2 項目の行に rally 1 の id と set_number 1、訂正つき確定も rally 2 に結ぶ、却下は NULL)。

### 決めたこと (覆せる)

- 対応表を別に持たず、写しの逆引きで出す (追記のみの原則を守り、既存の保存経路を変えない)。
- 同じ候補を取り消して再確定したときは、ラリーが存在する最新の写しを採る。
- `set_number` の COALESCE に候補経由のセットを足した (候補の行はこれまで NULL だった)。

### 人が判断すること

- なし。

## 実装での差分 (ML-6 #310、2026-12-28) 🔵 — 奥の選手 2 人が「コート内」に入らない原因は余白ではなく検出

inbox #307 (ML-5 の気づき: 奥の選手が 1 人しかコート内に出ないサーブが 22 件中 10 件以上) の切り分けと、検出を変えたときの前後。badkichi-ai 側の変更で、本体は変えていない。

- **切り分け** (手元の `pose.parquet`、軽い): サーブ時点 ±0.25 秒で奥 2 人が「コート内」に出るサーブは dev 大嶋坂井 7/30、戸塚 16/100 (0 人が 7)。ベースライン側の余白 Y_TOL を 0.8 → 1.5 → 2.5 m に広げても **1 件も変わらない**。奥半分 (コート座標 y < 0) の検出そのものがそのサーブ時点に 1 件しか無い。奥の枠の高さは中央値 150 px (手前 240)、conf 中央値 0.6 (手前 0.8)、下位 5% は 0.35 で閾値 0.3 のすぐ上。**原因は検出漏れ** (足元がコートの外ではない)。
- **検出だけの比較** (`eval_far_detect_modal.py`、Modal T4、大嶋坂井 30 サーブ × 6 フレーム): 奥 2 人が出るサーブ 今 (yolo11n、imgsz 960、conf 0.3) 10/30 → 1280 / 0.15: 18、1600 / 0.15: 21、yolo11s 1280 / 0.15: 20、**奥半分の切り出し (ネットの画像 y + 60 px まで) を 1920 / 0.15 で検出し直す: 28/30**。切り出しは幅 1280 より大きい imgsz で初めて拡大になる (960 では効かない)。
- **1 段目を通した比較** (`eval_serve_pose_modal.py`、600 秒の区間、分類器のみ、dev の版 `2026-12-27-p1` + 余白 0.7):

| 試合 (正解サーブ) | 設定 | 姿勢の秒 | 再現 | 余分 | スロット | 奥 2 人 |
|---|---|---|---|---|---|---|
| 大嶋坂井 (30、奥 21) | 今 960 / 0.3 | 213 | 30/30 | 3 | 30 | 7/30 |
| | 1600 / 0.15 | 355 | 15/30 | 6 | 14 | 21/30 |
| | 切り出し 1920 / 0.15 | 643 | 15/30 | 8 | 15 | 27/30 |
| 戸塚 中司釘屋 (28、奥 11) | 今 960 / 0.3 | 215 | 27/28 | 5 | 26 | 5/28 |
| | 1600 / 0.15 | 359 | 23/28 | 5 | 23 | 11/28 |
| | 切り出し 1920 / 0.15 | 643 | 25/28 | 6 | 23 | 12/28 |

  奥 2 人は出るようになるのに**再現が落ちる**。サーブ分類器とスロット分類器は「奥が 1 人しか居ない」検出の特徴量 (51 次元の人数・枠の有無) で学習しているので、4 人そろう特徴は学習分布の外。「今」の数字は 2 試合とも学習に入っている (in-sample) ことにも注意。**検出を変えるなら、同じ検出で姿勢を抜き直して分類器を学習し直す (§3-4 retrain) のとセット**。`retrain.py --skip-convert` も評価セット v1 も計算済みの姿勢を使うので、そのままでは検出の変更が見えない (完了条件の「retrain.py --eval modal で前後」は、この理由で代わりに上の表)。
- **入れたもの** (badkichi-ai、既定は従来どおりで挙動は変わらない): `BADKICHI_POSE_IMGSZ` / `BADKICHI_POSE_CONF` (全体の検出)、`BADKICHI_POSE_FAR_CROP=1` + `BADKICHI_POSE_FAR_IMGSZ` (1920) / `BADKICHI_POSE_FAR_CONF` (0.15) (奥半分の切り出し、`pose.run_pose_far_crop` / `run_job.far_crop_height`)。`modal_app.py` は `BADKICHI_POSE_*` をイメージに通す。dev の配備は変えていない。昇格の紙 (`promotion_issue.py`) は出さない (良くなっていない)。
- **費用**: 切り出しで姿勢の時間は 3 倍 (600 秒の区間で 213 → 643 秒の T4)。1 段目の全体 (TrackNet の和集合が区間の 5 倍) から見れば +7 分 / 600 秒。

### 決めたこと (覆せる)

- 検出の設定は環境変数で持ち、既定は変えない (版と検出設定の整合は、余白 (ML-5) と同じく学習時の値を manifest に残して deploy 時に照合する方式を次の周で足す)。
- 奥半分の切り出しの高さはネットの画像 y + 60 px (手前の選手の上半身が切り出しに掛かる枠は捨てる)。
- 次の周 (inbox から起票): 切り出し 1920 / 0.15 で 戸塚・大嶋坂井 の姿勢を抜き直し、`retrain.py` で学習 → leave-one-dataset-out と評価セット (姿勢も抜き直し) で前後を比べる。

### 人が判断すること

- なし (良くなっていないので昇格の判断は無い)。

## 実装での差分 (ML-8 #346、2026-12-28) 🔵 — 検出を変えた姿勢で学習し直す手順と、奥半分の切り出しの前後

ML-6 (#310) で「検出を変えるなら分類器の学習し直しとセット」と分かったので、その手順を badkichi-ai に入れ、奥半分の切り出し (imgsz 1920 / conf 0.15) で 1 周回した。本体は変えていない。

- **手順** (README「検出の設定を変えて学習し直す」): `extract_pose_modal.py` (Modal T4 で学習の 2 試合の姿勢を抜き直す。大嶋坂井 600 秒に 618 秒、戸塚 2392 秒に 2530 秒) → `rebuild_windows.py --variant <名>` (学習の窓と評価クリップの姿勢を `train/<名>/` に作る。`eval/v1` と `totsuka/` と `train/app/` は変えない) → `retrain.py --base-dir / --app-dir / --eval-pose-dir / --data-variant` (`evaluate.py --pose-dir` で評価クリップの姿勢だけ差し替える。結果の `settings.pose_override` に残る)。
- **版と検出の整合**: `train_manifest.json` に `pose_env` (学習時の `BADKICHI_POSE_*`) を残し、`modal_app.py` が deploy 時に今の値と照合して違えば止める (余白 ML-5 と同じ方式。`BADKICHI_POSE_FORCE=1` で無視)。`pose_env` が無い版 = 従来の 960 / 0.3、切り出し無し。
- **検出の合成の規則** (`pose.merge_far_crop`): 切り出し側で下辺が縁に触れる枠 (脚が切れている) と、手前の枠を切り出しで切ったものと IoU ≥ 0.5 の枠 (上半身だけの写し) を捨てる。これが無いと「手前 3 人」になりサーブ時点の 1 対 1 の割り当てが失敗する。縁の余白を広げる (10 px) とネット際の手前の選手を落とすので 2 px。
- **打者の割り当て** (`hitter.serve_slots`): 側の人数が多いとき、0.6 m 以内の追跡は同じ人の細切れとしてまとめ、窓の中で長く見えている順に採る。今の姿勢では結果は変わらない。
- **前後** (評価セット v1、Modal dev。比較相手は同じコードで今の姿勢から学習した `2026-12-28-a`。打刻は音なので a と fc で同じ):

| 項目 | champion | a (今の姿勢) | fc (切り出し) |
|---|---|---|---|
| ラリー開始 再現 (23 サーブ、±1 秒) / 余分 | 18 (78.3%) / 8 | 19 (82.6%) / 4 | **21 (91.3%)** / 4 |
| スロット (開始一致分) | 18/18 (100%) | 19/19 (100%) | 20/21 (95.2%、左右 1 本) |
| 抜き検証 AUC (サーブ) 戸塚 / 大嶋坂井 | — | 0.812 / 0.753 | 0.842 / 0.819 |
| 抜き検証 スロット 戸塚 / 大嶋坂井 | — | 53/73 / 16/30 | 49/73 / **21/30** |
| サーブ時点に奥 2 人 大嶋坂井 / 戸塚 | — | 9/30 / 17/100 | 27/30 / 45/100 |
| 打者の予測が付くラリー (大嶋坂井 セット 1、4 人が 1 対 1) | — | 15/30 | **30/30** |
| 打者 2 択の正解率 (大嶋坂井 確定 30 打) | — | 7/15 (47%) | 13/30 (43%) |

  作者の問い「打者の予測が付くラリーと付かないラリーの違い」の答えはこの表の下 2 行: 付かないラリーはサーブ時点に奥の選手が検出されず 4 人が 1 対 1 に割り当たらないラリー。切り出しで全ラリーに付くが、2 択の正解率は 50% を下回ったまま (inbox #351)。
- **判定**: 1 段目は再現が上がる一方でスロットが 1 本下がる (100 → 95.2%) ので、規則 (下がる項目が 1 つも無い) では昇格の候補にならない。needs-human は出さない。dev の配備は p1 のまま (切り出しは既定オフ)。

### 決めたこと (覆せる)

- 検出を変えた学習データは `train/<variant>/` に別に持ち、元 (`totsuka/`、`train/app/`) は触らない。評価セットも凍結のまま、姿勢だけ `--pose-dir` で差し替えて `settings.pose_override` に残す。
- 合成の規則は抜き直し済みの parquet に後掛けできる形 (`refilter_far_crop_rows`) にし、学習データ = 本番の規則を保つ。全体画像の奥の検出を切り出しが見落としたときの補いは入れない (学習と本番で同じにするため)。
- 昇格の判断は規則どおり (1 項目でも下がれば候補にしない)。

### 人が判断すること

- dev に fc 版 (`BADKICHI_MODEL_DIR=models/2026-12-28-fc BADKICHI_POSE_FAR_CROP=1 BADKICHI_COURT_XTOL=0.7`) を配備して、確認モードで打者の予測の増え方 (15 → 30 ラリー) を試すか。費用: 1 段目の姿勢の T4 時間が 3 倍 (600 秒の区間で +7 分)。

## 正解の出所と、偏りの無い正解の貯め方 (ML-10 #365、2026-12-28) 🔵🟡

### 何が分かったか (ML-9 #358)

本体で確定した値 (`human_resolutions`) を「版の正解率」の正解に使うと、**確定したときに動いていた版が必ず有利になる**。

- `confirmed` (一括確認で AI の予測をそのまま確定) は、その予測を出した版に対して正解率 100% になる。人が見て確認したのか、見ずに Enter を押したのかは区別できない (lead_time は項目別には残らない)。
- `corrected` (AI の予測を直した) は、その版に対して 0% になる。
- 偏りが無いのは、**予測を見ずに人が入れた値** (決まり方パス・クイックパスの直接入力。`human_resolutions` に判断が無く記録だけがある = human-only) と、**別の経路で決まる値** (1 打目の打者 = ラリーのサーバー、ADL-17 #357) だけ。

dev 大嶋坂井 セット 1 の打者 (ML-9): 2 打目以降 30 打の正解は confirmed 23 + corrected 7 で **human-only は 0**。偏りの無い正解は 1 打目の 15 打だけ (手首の速さ 10/15、シャトル併用 10/15)。inbox #351 の「47% → 43%」はこの偏った集合への数字で、版の良し悪しを言えない。

| 真値 (セット 1、45 打) | 手首の速さ | シャトル併用 (dev 28b と同じ信号) |
|---|---|---|
| 1 打目 (サーバー、偏り無し) 15 | 10 (67%) | 10 (67%) |
| 2 打目以降 confirmed 23 | 17 (74%) | 22 (96%) ← 正解を作った版なので当然 |
| 2 打目以降 corrected 7 | 3 (43%) | 3 (43%) |

これは打者だけの話ではない。種別 (shot_type)・決まり方 (end_reason)・打刻 (timestamp_ms) も、一括確認で確定した値は同じ偏りを持つ。§3-6 の「challenger の再現チェックは診断に留め、昇格の判定には使わない」はこの理由で正しい。**訂正率 (ML-4) は人の手間の指標**なので影響しない (confirmed が多い = 手間が少ない、は版の比較としてそのまま意味を持つ)。

### 評価の原則 (追加) 🔵

1. 版の正解率は **凍結した評価セット** (eval/v1 とその追加の表) と、**出所が human-only / 別経路の値**だけで測る。`export_training` の文脈から出所を付ける (`dev_hitter_truth.py` の human-only / confirmed / corrected。他の項目も同じ規則で付けられる)。
2. 昇格の判定は今までどおり「評価セットで champion を下回る項目が無い」+「訂正率が下がっている」(§3-5)。確定値から出した正解率は表に出すときに出所を併記し、confirmed だけの数字を見出しにしない。
3. 1 打目の打者は正解率の表に出さない (サーバーで埋まる。ADL-17)。打者の数字は 2 打目以降だけ。

### 偏りの無い正解を貯める方式の比較 🟡

| 方式 | 人の手間 | 得られる打数 | 効く項目 | 実装の手間 | 弱点 |
|---|---|---|---|---|---|
| (a) 確認モードの「目隠し」: 予測の列・確信度・打者の ★AI を隠し、人が先に入れてから予測と突き合わせる。判断に `blind` の印を付ける | 1 打 5〜10 秒 (動画を見て 1/2 を選ぶ)。1 セット 30〜40 打で 5 分 | 回すたびに 1 セットぶん (月 1 回なら 30〜40 打 / 月) | 打者・種別・決まり方 (隠せる項目すべて) | 画面の切替 + `human_resolutions.blind boolean` の追記マイグレーション + 書き出しと `dev_hitter_truth.py` の出所に `blind` | 運用者が意識して回さないと貯まらない。本番の利用者には出さない |
| (b) 評価セット v1 (戸塚クリップ 15 本、打刻 137) に打者ラベルを足し、v1 の別表として凍結 (DVC) | 1 回 1 時間 (label_tool.py で 137 打 × 4 択) | 137 打、固定。以後どの版にも同じ物差し | 打者だけ (打刻・側は既にある) | ラベル付けの道具は有る。`evaluate.py` に 2 択の行を 1 本 | 戸塚 (後ろから・低い) は打者の難しい条件。南区 (横から) の 281 打は正解が有るが動画が dev に無い |
| (c) 正解率は測らず訂正率だけで版を比べる | 0 | - | - | 0 | 打者のように「出す / 出さない」の閾値 (75%) を判定できない。challenger を本番に出す前に良し悪しが分からない |

**提案**: **(b) を先に 1 回やる**。1 時間で固定の物差しができ、「評価セットは凍結する」(§3-1) の方針と合う。打者の「出す / 出さない」(hitter-draft.md §6、2 択 75%) はこの表で判定する。(a) は打者を prd で出すと決めた後、運用の正解を月 1 で貯める段階で入れる (画面とマイグレーションが要るので別の周)。(c) は昇格の規則としては今までどおり残る (訂正率は使い続ける)。

### 選んだ方式の子タスク (起票は `/refill-queue`)

**ML-11: 戸塚クリップの打者ラベルを評価セット v1 の別表として凍結し、`evaluate.py` に打者の 2 択を足す** (kind:feature、依存 #365)

- 人の準備 (needs-human): `label_tool.py` で eval/v1 の戸塚クリップ 15 本の各打刻 (137。1 打目は除く) に打者を 4 択 (サーブ時点のスロット nearL / nearR / farL / farR、または選手 id) で付ける。1 時間。実行係は道具 (クリップ・打刻・4 人の名前を出す) を先に整える
- `eval/v1/truth_hitter.json` (クリップ・打刻・スロット) を DVC に入れ、`manifest.json` に表を 1 行足す (v1 の既存の表は変えない)
- `evaluate.py` に「打者 2 択 (2 打目以降、チーム既知)」の行を足し、champion と challenger で手首の速さ / シャトル併用の両方を出す。`runs/*.md` の表に列が増える
- 完了条件: ラベル 137 打が入り、`evaluate.py` の表に打者の行が出て、champion (p1) の数字が hitter-draft.md §6 の表に書かれ PR が開いている

### 決めたこと (覆せる)

- 正解の出所は 3 値 (human-only / confirmed / corrected) で付け、(a) を入れたら 4 値目 `blind` を足す。
- 1 打目の打者は正解率の表から外す。

### 人が判断すること

- (b) を先にやるか (ラベル付け 1 時間は人の作業)。(a) を今入れるか。

## 実装での差分 (ML-R 2026-12-28、#382) 🔵 — 再学習 `2026-12-28-r1`、どちらの単位も昇格しない

きっかけは「悪化」(2 段目の訂正率 81.3% > 25%、`correction_rate --by-match` 2026-12-28)。`retrain.py --version 2026-12-28-r1` (学習は Mac の sklearn、評価は Modal dev、`BADKICHI_COURT_XTOL=0.7` で配備中の p1 と同じ余白)。

| 単位 | 項目 | champion (p1 = 2026-12-27-a / champion-2026-12-22) | challenger r1 | 判定 |
|---|---|---|---|---|
| 1 段目の組 | ラリー開始 再現率 % | 82.6 | 87.0 | OK |
| 1 段目の組 | ラリー開始 余分な候補 | 4 | 7 | 下がった |
| 1 段目の組 | スロット / サーブ側 / 左右 % | 100 / 100 / 100 | 100 / 100 / 100 | OK |
| 2 段目 | 打刻 再現率 % (±0.25 s) | 77.4 | 68.6 | 下がった |
| 2 段目 | 打刻 適合率 % | 83.5 | 78.3 | 下がった |
| 2 段目 | 打刻 誤差中央値 ms | 42 | 43 | 下がった |

条件 1 (下回る項目が無い) をどちらの単位も満たさない → 昇格しない。人に出した表: ��

- **直した不具合**: `train_convert.py` は shots の `video_timestamp_ms` だけを打刻の正解にしていたが、確認モードでフレーム合わせした値は `annotated_timestamp_ms` に入る (ADL-9 / 12、本体の `currentValueOf` は annotated → video の順)。3ef150d0 の 108 打のうち 78 打が truth から落ち、`retrain.py` は None で止まった。同じ順で読むようにし、打刻の無い shot (手で足した行) は外す。これで 2 段目の正解は 30 → 98 打。
- **学習データ**: 戸塚 (サーブ 18,176 サンプル・正例 2,522、音 631 ピーク・正例 312) + アプリ 3ef150d0 (音 128 ピーク・正例 67、スロット 105 サーブに含む)。eb7af430 (SSA の検証で作ったセット 4) は音声と打刻の正解が無く飛ばした。
- **見つかったこと**: アプリの打刻を 2 段目の学習に足すと再現率が 2 回続けて下がる (fc 70.1%、r1 68.6%)。入口 2 (再学習 2 回で改善しない単位) に当たるので inbox (https://github.com/kotatsuwarming-blip/badkichi/issues/386)。昇格の表の「champion の訂正率」はワーカーの版名の接尾辞 (`2026-12-27b+…`) と champion の VERSION が一致せず空になる (https://github.com/kotatsuwarming-blip/badkichi/issues/387)。
- **閾値の見直しの提案** (「閾値は暫定で、2〜3 周して直す」): 2 段目の「悪化」を打刻の訂正率で見ると、フレーム合わせでほぼ常に 100% になり毎回当たる。却下率 (偽のピーク、19%) と打者の訂正率 (26.7%) で見る案を昇格の Issue に添えた。人が決めたら本節と `/refill-queue` 手順 2c を直す。

### 決めたこと (覆せる)

- 再学習の余白は配備中の版と同じ `BADKICHI_COURT_XTOL=0.7` (違う余白で学習すると `modal deploy` が止める)。
- 1 段目の比較相手は配備中の p1 (1 段目 = 2026-12-27-a)、2 段目は champion-2026-12-22 (p1 の 2 段目はこれ)。`promotion_issue.py --champion-run` で p1 の run を指定した。

## 実装での差分 (ML-12 #389、2026-12-28) 🔵 — 2 段目の学習データの切り分け: 下がる原因はアプリの打刻ではなかった

ML-R (#382) で「アプリの打刻を足すと 2 段目の再現率が下がる」と見えたので、学習データの側で切り分けた (`~/dev/badkichi-ai/retrain.py --skip-export --skip-convert --no-mlflow`、評価は Modal dev、評価セット v1)。

**人の打刻と音のピークのずれ** (学習の正例は「ピークから最寄りの正解まで ≤ 許容」):

| 正解 | 0.1 s 以内にピーク | 0.25 s 以内 | ずれの中央値 (正 = ピークが後) | 75% 点 |
|---|---|---|---|---|
| 戸塚 (手元ラベル、732 打) | 60% | 87% | +16 ms | 109 ms |
| アプリ 3ef150d0 2 打目以降 (78 打) | 79% | 88% | +62 ms | 93 ms |
| アプリ 3ef150d0 1 打目 (20 打、構えの時刻) | 26% | 74% | +62 ms | 192 ms |

アプリの 2 打目以降は戸塚と同じかそれ以上に音と合う。1 打目は構えの時刻 (サーブの打点ではない、ML-7) で、近くの音 12 個 (サーブの音) が負例に化ける。

**学習の組み合わせ** (2 段目、champion = 78.1 / 74.3):

| 版 | 学習データ | 1 打目 | ピーク閾値 | 正例の許容 | 再現 % | 適合 % |
|---|---|---|---|---|---|---|
| x0 | 戸塚だけ | 入れる | 1.5 | 0.10 | 65.0 | 73.6 |
| x3 | 戸塚だけ | 外す | 1.5 | 0.10 | 66.4 | 79.1 |
| r1 (ML-R) | 戸塚 + アプリ | 入れる | 1.5 | 0.10 | 68.6 | 78.3 |
| x1 | 戸塚 (入れる) + アプリ (外す) | 混在 | 1.5 | 0.10 | 70.1 | 78.0 |
| x2 | 戸塚 + アプリ | 外す | 1.5 | 0.10 | 67.2 | 83.6 |
| **x5** | 戸塚 + アプリ | 外す | 1.5 | **0.15** | **72.3** | 77.3 |
| x6 | 戸塚 + アプリ | 外す | 2.0 | 0.15 | 70.8 | 77.0 |
| x7 | 戸塚 + アプリ | 外す | 2.0 | 0.10 | 66.4 | 81.2 |

- **結論**: 戸塚だけで学習しても 65〜66% で champion に届かない。下がる原因はアプリの打刻ではなく、`retrain.py` の 2 段目の学習が champion (旧 `audio_hits.py` の `_no<set>.pkl`) の学習を再現できていないこと。アプリの打刻はむしろ 2〜6 ポイント上げる。
- **直した既定** (`retrain.py`): 1 打目を音の正解から外す (ML-7 と揃える。`--keep-serve-tap` で戻す)、正例の許容 0.10 → 0.15 秒 (`BADKICHI_TRAIN_AUDIO_TOL`)。ピーク閾値は 1.5 のまま (`BADKICHI_TRAIN_AUDIO_THR` で変えられる。2.0 は効かない)。`train_manifest.json` に `exclude_serve_tap` を残す。
- **提案を取り下げ**: 「アプリの打刻を 2 段目の学習から外す」は採らない (逆効果)。champion に届かない残り 6 ポイントは学習の再現の問題として inbox (https://github.com/kotatsuwarming-blip/badkichi/issues/391)。それまで 2 段目の ML-R は昇格に届かないので、2 段目の再学習は再現の直しの後に回す。

### 決めたこと (覆せる)

- 正例の許容 0.15 秒は、人の打刻のずれの 75% 点 (93 ms) と戸塚の 75% 点 (109 ms) を含む最小の刻み。0.25 (評価の許容) までは広げない (隣の打と混ざる)。
- 実験の版 `models/2026-12-28-x*` は MLflow に登録しない。
