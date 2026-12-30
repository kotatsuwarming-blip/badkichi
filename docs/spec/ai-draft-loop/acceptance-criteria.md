# ai-draft-loop 受け入れ基準

各基準は要件 ID に対応する。検証は unit（純関数）/ integration（Supabase dev）/ manual（dev サーバーで操作）のいずれか。

## 二層スキーマ

- AC-001 (REQ-001/002, integration): `ai_predictions` と `human_resolutions` に INSERT できる。グループのメンバーとして UPDATE / DELETE を試みると RLS で拒否される。service role 以外からの `ai_predictions` INSERT は拒否される
- AC-002 (REQ-003, unit): 予測 1 件に対し、確定なし → draft、confirmed → confirmed、corrected → corrected、rejected → corrected 扱いで現在の値 null、を導出関数が返す。同じ項目に予測が 2 版あるとき、最新版に対する確定だけを見る
- AC-003 (REQ-004, integration): 確定を書くと、shots / rallies の該当列が確定の値になり、`annotation_source` は `ai` のまま、`ai_model_version` は採用中の予測の版のまま
- AC-004 (REQ-005, integration): ラリーの一括確認で、そのラリーの未確定の全項目に confirmed が 1 行ずつ入り、既に確定済みの項目には入らない。一括却下で rejected が入り、現在の値が null になる

## ラリー候補（追補 2026-12-06）

- AC-029 (REQ-025, integration): 候補ファイルを取り込むと、候補ごとに `start_ms` と `server_slot` の予測が target_type = `rally_candidate` で追記される。候補 ID が無いファイルでは、同じ batch_id で 2 回取り込んでも target_id が同じになる
- AC-030 (REQ-026, integration): 候補を確定すると rally 行が作られ、`start_ms` と、`server_slot` から変換した `serving_team` / `server_position` の予測が新しい rally を target に追記される（`source_prediction_id` が元候補を指す）。確定の行はその写しを参照し、元候補の予測は残る
- AC-031 (REQ-027, integration): 候補を却下すると rally 行は作られず、元候補を参照する kind = rejected の確定が書かれる。候補の状態は rejected と導出される
- AC-032 (REQ-020/027, integration): 学習用の書き出しに、確定された候補と却下された候補（label = not_serve）が含まれ、未判断の候補は含まれない
- AC-033 (EDGE-007, integration): 新しい batch_id の候補ファイルを取り込むと、既存の候補の予測と確定は変わらず、新しい候補が追記される

## 取り込み

- AC-005 (REQ-006, integration): 下書き JSON を 2 回取り込んでも `ai_predictions` の件数は 1 回分。batch_id が同じで input_hash が違うと拒否される（EDGE-004）
- AC-006 (REQ-007/101, integration): 新しい版の予測を取り込むと、予測は追記されるが現在の値は変わらない（確定の有無に関わらず）。同じ宛先の shot_candidate は同じ候補 ID に積まれる（改訂 2026-12-08）
- AC-007 (REQ-008, integration): shot 行の無い宛先の予測を取り込むと、shot 行は作られず `shot_candidate`（anchor つき）として置かれる。そのラリーを一括確認すると shot 行が `annotation_source = 'ai'` / `input_source = 'ai'` で作られ、候補の予測が新しい shot に写され、写し先に confirmed が付く（改訂 2026-12-08）
- AC-008 (REQ-009, manual): 試合一覧に下書き状態と版が表示され、取り込み後に imported、確認開始で in_review、全ラリー確定で reviewed に変わる
- AC-009 (REQ-102, integration): 却下済みのラリーに再取り込みしても現在の値は null のまま。却下を取り消すと最新の予測が反映される
- AC-010 (EDGE-001, integration): 存在しない target_id を含む JSON は、その行だけスキップされ、スキップ件数が結果に含まれる

## 確認画面

- AC-011 (REQ-010, manual): 確認モードでラリーを選ぶと、該当区間が再生され、ラリー属性とショット列の現在の値・状態・確信度が一画面に出る
- AC-012 (REQ-011, manual): 1 キーで一括確認が実行され、次の未確認ラリーへ移動する。全項目確定済みのラリーでは何も書かれず移動だけする（EDGE-005）
- AC-013 (REQ-012, manual): 一括却下の後、そのラリーを既存の決まり方 / 種別 / 打点パスで入力できる
- AC-040 (REQ-005 追補 2026-12-27, integration + manual): 候補 6 打のうち 4 打目に焦点を置いて「ここから後は無い」とすると、4〜6 打目の候補の全項目に rejected が入り、一括確認で shot 行は 3 本だけ作られる。却下した候補は label = no_shot で書き出される。画面では焦点が候補のときだけ「このショットは無い (-)」「ここから後は無い (Shift + -)」が出る
- AC-014 (REQ-013, manual): 球種と打者はキーで、時刻はフレーム送りで、座標はコート図またはドラッグで訂正でき、確定は 1 操作
- AC-015 (REQ-014, manual): 確信度 0.6 未満の項目が視覚的に区別され、キーでそこへ移動できる。score が null の項目も同じ扱い（EDGE-003）
- AC-016 (REQ-015, manual): 確認モードのキーが既存モードのキーと衝突しない。キー一覧が画面内で見られる
- AC-017 (REQ-104, manual): 下書きの無い試合で確認モードを開くと「下書きがありません」が出て、既存 3 モードは従来どおり動く

- AC-042 (REQ-036 追補 2026-12-30, unit + manual): 確認モードで段 2 を選ぶと、焦点の巡回はショットの `timestamp_ms` と `end_ms` だけになり、打者・球種・サーバーには止まらない。「全部」を選ぶといままでの巡回に戻る。既定はそのセットで未完了の最初の段
- AC-043 (REQ-038, integration): 段 2 の一括確認 (`confirm_rally_drafts` に項目の絞り込みを渡す) で、候補 3 打のラリーは shot 行 3 本と `timestamp_ms` の confirmed 3 件 (+ `end_ms`) が入り、`hit_player_id` と `shot_type` は shot 行に写された予測のまま draft で残る。絞り込み無しの呼び出しは従来どおり全項目を確定する
- AC-044 (REQ-039, integration + manual): 時刻を確定したセットで「作り直し」を 1 回行うと、各 shot 行に `hit_player_id` / `hit` / `shot_type` の新しい版が追記される。人が既に訂正・確認していた項目の状態と値は変わらない。却下済みの候補と論理削除した shot には新しい版が付かない
- AC-045 (REQ-040, manual): 段 3 では球種の項目だけを回り、候補 3 つのボタン (VAJ-7c) から 1 操作で選べる。Enter で打者は候補の値のまま確定する
- AC-046 (REQ-041, unit): 作業時間の集計が段ごと (段 1 / 2 / 3) に分かれて出る

## 作業時間

- AC-018 (REQ-016, unit + integration): 項目が操作対象になってから確定までの時間が `lead_time_ms` に入る。一括確認ではラリー属性に経過時間、ショットに 0 が入る
- AC-019 (REQ-017 / EDGE-002, unit): 60 秒を超える無操作区間とタブ非表示の区間は `lead_time_ms` に含まれない
- AC-020 (REQ-018, integration): 試合ごとの作業時間の SQL 関数が、合計・項目別・kind 別・確定件数を返す

## 確認完了（追補 2026-12-06）

- AC-034 (REQ-028, integration): 「確認を完了する」操作で `draft_status = reviewed`、`draft_reviewed_at` と操作者が記録される。全項目に確定が付いても操作なしでは `reviewed` にならない
- AC-035 (REQ-028, manual): 全項目に確定が付くと完了の操作を促す表示が出る。未確認が残っていても完了でき、統計の未確認割合はそのまま
- AC-036 (REQ-029, integration): 確認完了で video-upload の `clear_hold(match_video_id, 'correction', 'ai-draft-loop')` が 1 回呼ばれ、呼び出しの記録が残る。`match_videos` が無い試合では呼ばれない（EDGE-008）
- AC-037 (REQ-030, integration): `reviewed` の試合に訂正を書くと `in_review` に戻り `add_hold` が呼ばれる。再度の完了で `clear_hold` が呼ばれ、履歴に完了 2 回・取り消し 1 回が残る
- AC-038 (REQ-031, integration): 作業時間の集計が、`lead_time_ms` の合計、取り込みから完了までの経過、確定数・未確認数を返す。完了前の試合は終点なし
- AC-039 (EDGE-009, integration): 完了の操作を 2 回送っても 2 回目は何も変えない

## 書き出し

- AC-021 (REQ-019, integration): 下書きを初めて取り込む試合の 5 件目ごとに `eval_holdout = true` が付く。手で切り替えられる。5 件未満では付かない（EDGE-006）
- AC-022 (REQ-020, integration): 学習用の書き出しに、`eval_holdout = true` の試合の行と、確定の無い予測が含まれない。各行に元予測の値・版・kind がある
- AC-023 (REQ-021, integration): 評価用の書き出しに、`eval_holdout = true` の試合の確定済みの現在の値だけが含まれる
- AC-041 (REQ-020 追補 2026-12-27, integration): 一括確認で作られた shot を論理削除すると、その shot の判断は学習用・評価用の書き出しに出なくなる。残した shot は出る
- AC-024 (REQ-022, unit): 同意除外の引数が受け付けられ、同意列が無い段階では無視される

## 統計

- AC-025 (REQ-023, manual): 注釈を使う各チャートに「未確認 n 件（うちショット候補 m 本）」が出て、確認を進めると減る（改訂 2026-12-08）
- AC-026 (REQ-024, manual): 未確認が 50% を超えるチャートに注意表示が出る

## 非機能

- AC-027 (NFR-001, manual): 作者の試合 1 ゲームで、訂正の `lead_time_ms` 中央値が 5 秒以内、一括確認が 1 秒以内
- AC-028 (NFR-002, integration): 720 打・112 ラリーの JSON の取り込みが 10 秒以内
