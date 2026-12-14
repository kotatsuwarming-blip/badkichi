-- ========================================
-- ai-draft-loop ADL-4 (#115): 統計チャートの「未確認」の件数 (REQ-023 改訂 2026-12-08 / REQ-024)
--
-- 集計 (stats_*) に入るのは人の確定した現在の値だけ (REQ-007)。未確認の下書きはチャートに混ざらないので、
-- 「母数の不足」として件数で見せる: 未確認 n 件 (うちショット候補 m 本)。stats_annotation_coverage と同じスコープ引数・同じ位置。
-- - unconfirmed_fields: 行のある項目 (rally / shot) の draft の数 = 確定すればチャートに入る値
-- - shot_candidates:    行の無いショットの予測 (shot_candidate) で draft の候補の数 (1 候補 = 複数項目でも 1 本)
-- - rally_candidates:   サーブ候補 (rally_candidate) で draft の候補の数 (ラリー確認がまだ)
-- - resolved_fields:    行のある項目で人が見た (confirmed / corrected / rejected) 数。REQ-024 の割合の分母に使う
-- additive のみ。既存マイグレーションは未改変
-- ========================================
CREATE OR REPLACE FUNCTION stats_draft_unconfirmed(
  p_match_id uuid DEFAULT NULL,
  p_group_id uuid DEFAULT NULL,
  p_match_ids uuid[] DEFAULT NULL
)
RETURNS TABLE (
  match_id uuid,
  unconfirmed_fields bigint,
  shot_candidates bigint,
  rally_candidates bigint,
  resolved_fields bigint
)
LANGUAGE plpgsql
SECURITY INVOKER
STABLE
SET search_path = public
AS $$
BEGIN
  IF (p_match_id IS NULL) = (p_group_id IS NULL) THEN
    RAISE EXCEPTION 'invalid_scope';
  END IF;

  RETURN QUERY
  WITH scoped AS (
    SELECT m.id AS mid
    FROM matches m
    WHERE m.deleted_at IS NULL
      AND (p_match_id IS NULL OR m.id = p_match_id)
      AND (p_group_id IS NULL OR m.group_id = p_group_id)
      AND (p_match_ids IS NULL OR m.id = ANY(p_match_ids))
      AND EXISTS (SELECT 1 FROM ai_predictions p WHERE p.match_id = m.id)
  )
  SELECT
    sc.mid,
    count(*) FILTER (WHERE f.target_type IN ('rally', 'shot') AND f.state = 'draft') AS unconfirmed_fields,
    count(DISTINCT f.target_id) FILTER (WHERE f.target_type = 'shot_candidate' AND f.state = 'draft') AS shot_candidates,
    count(DISTINCT f.target_id) FILTER (WHERE f.target_type = 'rally_candidate' AND f.state = 'draft') AS rally_candidates,
    count(*) FILTER (WHERE f.target_type IN ('rally', 'shot') AND f.state <> 'draft') AS resolved_fields
  FROM scoped sc
  CROSS JOIN LATERAL ai_draft_field_states(sc.mid) f
  GROUP BY sc.mid;
END;
$$;
COMMENT ON FUNCTION stats_draft_unconfirmed(uuid, uuid, uuid[]) IS 'ai-draft-loop REQ-023: 統計チャートに出す未確認の件数 (行のある項目の draft、ショット候補、サーブ候補) と人が見た数。stats_annotation_coverage と同じスコープ';
GRANT EXECUTE ON FUNCTION stats_draft_unconfirmed(uuid, uuid, uuid[]) TO authenticated;
