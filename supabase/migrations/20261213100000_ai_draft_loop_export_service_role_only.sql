-- ai-draft-loop: 学習用・評価用の書き出し (export_*) の実行権限を service role だけに絞る
-- 作者決定 2026-12-13: 利用者 (authenticated) が自グループの教師データを取り出せる口を閉じる。
-- 呼び出しは badkichi-ai 側の CLI (service role、RLS を素通り) だけ。関数本体は変えない (SECURITY INVOKER のまま)。
-- additive: 既存マイグレーションは未改変。REVOKE だけ。

REVOKE EXECUTE ON FUNCTION export_training_resolutions(uuid[], boolean) FROM authenticated, anon, PUBLIC;
REVOKE EXECUTE ON FUNCTION export_eval_current_values(uuid[]) FROM authenticated, anon, PUBLIC;

-- service_role は既定で実行できる (Supabase の service_role は関数の EXECUTE を PUBLIC 経由で持つため、明示しておく)
GRANT EXECUTE ON FUNCTION export_training_resolutions(uuid[], boolean) TO service_role;
GRANT EXECUTE ON FUNCTION export_eval_current_values(uuid[]) TO service_role;
