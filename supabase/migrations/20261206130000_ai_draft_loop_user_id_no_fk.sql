-- ========================================
-- ai-draft-loop: human_resolutions.user_id を FK なし NOT NULL に変更
-- ========================================
--
-- 作成日: 2026-12-06 (ADL-1、Issue #112、PR #148 の作者レビュー)
-- 関連設計: docs/design/ai-draft-loop/database-schema.sql (最終形) / architecture.md
--
-- 方針:
-- - 初版 (20261206120000) は auth.users への FK + ON DELETE SET NULL だった。作者決定: 退会しても user_id を
--   消す必要はない。確定 (学習データ) は誰が書いたかの id をそのまま残す
-- - FK を落とし NOT NULL にする。正しさは INSERT 時の RLS (user_id = auth.uid()) で担保する
-- - 初版が dev に適用済みのため、初版を書き換えずに追加の migration で直す (REQ-301 additive)

ALTER TABLE human_resolutions
  DROP CONSTRAINT human_resolutions_user_id_fkey;

ALTER TABLE human_resolutions
  ALTER COLUMN user_id SET NOT NULL;

COMMENT ON COLUMN human_resolutions.user_id IS '確定した人 (auth.uid())。auth.users への FK は張らず、退会後も id を残す';
