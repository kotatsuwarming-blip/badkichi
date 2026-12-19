# 2026-12-19 — 統合テストの残骸の掃除 (HARNESS、inbox から)

## 周

- 起点: 夜間の無人運転で dev の CI (run 50367634369) の ADL-6 のテストが 30 秒で時間切れになり、その run のテスト用 Group (`UserB-Test-Group`) と固定の batch_id (`batch-a` など) の予測が dev DB に残った。以後の run の `import.integration.test.ts` が全部 `duplicate` で落ちる (PR #195)。dev DB に残骸は 5 Group (2026-06 のものも 1 つ)。
- 作業ツリー: `~/dev/badkichi-sweep`、ブランチ `fix/integration-stale-fixtures`。

## やったこと

- `tests/integration/helpers/rls-fixtures.ts`: `sweepStaleFixtures` (1 時間より古い `UserB-Test-Group` を `cleanupUserBData` で消す)。`cleanupUserBData` に analysis_jobs (match_videos に RESTRICT)、rally_candidate_imports、match_review_events (matches に CASCADE 無し) を追加。
- `tests/setup/create-test-users.ts` (globalSetup): テストユーザ作成の直後に掃除を呼ぶ。

## 次の周への注意

- 実行係が dev DB の残骸を手で消すのは安全装置で止まる (DELETE)。掃除はテスト基盤 (service role) に持たせる。
- ADL-6 のテスト (REQ-019 追補) は 15 試合を順に作るので dev が遅いと 30 秒を超える。落ちたら timeout を 120 秒に伸ばす (#184 の枝)。
- TC-106-01 (ADL-5 #185) は原因未特定。#185 の base が SSA-3 の枝になったので CI は走らない。#178 → main に付け替えた時点で、失敗時に step と error が出る。
