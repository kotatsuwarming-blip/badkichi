# 2026-12-13 — 本番マイグレーション (migrate-prd) が 12/08 から失敗していた

- 起点: 人の報告「デプロイ失敗してます」。Issue は無し (失敗通知の Issue 作成もラベル不在で失敗していたため、気づくのが 5 日遅れた)。
- 原因: `supabase db push --linked` は「remote で最後に適用済みの migration より古い番号のローカルファイル」があると拒む。#152 (番号 20261208150000) が 12/07 に、#153 (番号 20261206150000) が 12/08 にマージされたため、以後の main への push がすべて止まった (e2fd45a / d4b30e1 / 7136909 の 3 回)。Vercel のデプロイ自体は成功しており、未適用の関数を画面はまだ使っていないので利用者への影響は無し。
- 修正: migrate-prd.yml / migrate-dev.yml の db push に `--include-all` (未適用を番号順にすべて適用)。失敗通知の前に `gh label create --force` でラベルを作る。
- 次の周への注意: この PR のマージでは migrate-prd は自動で走らない (paths が supabase/migrations/** だけ)。**人が Actions から migrate-prd を workflow_dispatch で起動する**。以後は番号の逆順でも止まらない。
