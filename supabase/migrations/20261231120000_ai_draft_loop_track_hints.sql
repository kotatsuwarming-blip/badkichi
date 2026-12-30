-- ML-16 #435 (2026-12-31): 2 段目の打刻候補に軌跡 (TrackNet) の事象を足す。音と重ならない事象は「軌跡のヒント」
-- (shot_candidate、field = hint_ms、anchor.shot_number = 100 + k) として置き、行にはしない (人が A で行にする)。
-- 1. confirm_rally_drafts: 候補 → 行は timestamp_ms を持つ候補だけ (ヒントは飛ばす)。他は 20261230200000 のまま
-- 2. stats_draft_unconfirmed: shot_candidates にヒントを数えない

CREATE OR REPLACE FUNCTION confirm_rally_drafts(p_rally_id uuid, p_lead_time_ms integer DEFAULT NULL, p_fields text[] DEFAULT NULL)
RETURNS integer
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_match_id uuid;
  n integer := 0;
  rec record;
  cand record;
  v_shot_id uuid;
  v_copy_id uuid;
  v_kind text;
  v_value jsonb;
  v_gone boolean;
BEGIN
  SELECT s.match_id INTO v_match_id FROM rallies r JOIN sets s ON s.id = r.set_id WHERE r.id = p_rally_id;
  IF v_match_id IS NULL THEN RAISE EXCEPTION 'rally % not found', p_rally_id; END IF;

  -- 1. shot_candidate → shot 行 (候補 = target_id ごと。宛先の shot_number は anchor)
  FOR cand IN
    SELECT p.target_id AS candidate_id,
           (p.anchor ->> 'shot_number')::smallint AS shot_number,
           (array_agg(p.ai_model_version ORDER BY p.created_at DESC))[1] AS model_version
    FROM ai_predictions p
    WHERE p.match_id = v_match_id
      AND p.target_type = 'shot_candidate'
      AND (p.anchor ->> 'rally_id')::uuid = p_rally_id
      AND EXISTS (
        SELECT 1 FROM ai_draft_field_states(v_match_id) f
        WHERE f.target_type = 'shot_candidate' AND f.target_id = p.target_id AND f.state <> 'rejected'
      )
      -- ML-16 #435: 軌跡のヒント (hint_ms だけの候補) は行にしない。打球時刻 (timestamp_ms) を持つ候補だけがショットになる
      AND EXISTS (
        SELECT 1 FROM ai_predictions q
        WHERE q.match_id = v_match_id AND q.target_type = 'shot_candidate' AND q.target_id = p.target_id AND q.field = 'timestamp_ms'
      )
      -- ADL-20: 存在の項目 (timestamp_ms) が rejected の候補は、他の項目が後から増えても行を作らない
      AND NOT EXISTS (
        SELECT 1 FROM ai_draft_field_states(v_match_id) f
        WHERE f.target_type = 'shot_candidate' AND f.target_id = p.target_id AND f.field = 'timestamp_ms' AND f.state = 'rejected'
      )
    GROUP BY p.target_id, (p.anchor ->> 'shot_number')::smallint
    ORDER BY 2
  LOOP
    -- ADL-22: 宛先はまず写し (ai_predictions.source_prediction_id → 候補の予測) で辿る。打順を振り直しても同じ行に写す。
    --   写し先が論理削除されていれば、その候補は人が消したショットなので行を作り直さない
    v_shot_id := NULL;
    v_gone := false;
    SELECT c.target_id, (sh.deleted_at IS NOT NULL) INTO v_shot_id, v_gone
    FROM ai_predictions c
    JOIN ai_predictions s ON s.id = c.source_prediction_id
    JOIN shots sh ON sh.id = c.target_id
    WHERE c.target_type = 'shot' AND s.target_type = 'shot_candidate' AND s.target_id = cand.candidate_id
    ORDER BY c.created_at DESC
    LIMIT 1;
    IF v_gone THEN
      CONTINUE;
    END IF;
    IF v_shot_id IS NULL THEN
      SELECT id INTO v_shot_id FROM shots WHERE rally_id = p_rally_id AND shot_number = cand.shot_number AND deleted_at IS NULL;
    END IF;
    IF v_shot_id IS NULL THEN
      INSERT INTO shots (rally_id, shot_number, input_source, annotation_source, ai_model_version)
      VALUES (p_rally_id, cand.shot_number, 'ai', 'ai', cand.model_version)
      RETURNING id INTO v_shot_id;
    END IF;

    FOR rec IN
      SELECT f.* FROM ai_draft_field_states(v_match_id) f
      WHERE f.target_type = 'shot_candidate' AND f.target_id = cand.candidate_id
    LOOP
      v_copy_id := ai_draft_copy_prediction(rec.prediction_id, 'shot', v_shot_id);
      IF rec.state = 'rejected' THEN
        CONTINUE; -- 項目単位の却下 (空でもよい項目): 写しだけ残し、値は入れない
      END IF;
      IF p_fields IS NOT NULL AND NOT (rec.field = ANY (p_fields)) THEN
        CONTINUE; -- ADL-21a: 絞り込みの外の項目は写しだけ (draft のまま残す)
      END IF;
      -- 写し先に既に確定があれば書かない (2 回目の一括確認は 0 件、EDGE-005)
      IF EXISTS (SELECT 1 FROM human_resolutions hr WHERE hr.prediction_id = v_copy_id) THEN
        CONTINUE;
      END IF;
      v_kind := CASE WHEN rec.state = 'draft' THEN 'confirmed' ELSE rec.state END;
      v_value := CASE WHEN rec.state = 'draft' THEN rec.predicted_value ELSE rec.resolved_value END;
      INSERT INTO human_resolutions (prediction_id, match_id, target_type, target_id, field, value, kind, lead_time_ms)
      VALUES (v_copy_id, v_match_id, 'shot', v_shot_id, rec.field, v_value, v_kind, 0);
      PERFORM ai_draft_apply_current_value('shot', v_shot_id, rec.field, v_value);
      n := n + 1;
    END LOOP;
  END LOOP;

  -- 2. ラリー属性と既存 shots の draft に confirmed (p_fields があればその項目だけ)
  FOR rec IN
    SELECT f.* FROM ai_draft_field_states(v_match_id) f
    WHERE f.state = 'draft'
      AND (p_fields IS NULL OR f.field = ANY (p_fields))
      AND ((f.target_type = 'rally' AND f.target_id = p_rally_id)
        OR (f.target_type = 'shot' AND f.target_id IN (SELECT id FROM shots WHERE rally_id = p_rally_id AND deleted_at IS NULL)))
  LOOP
    INSERT INTO human_resolutions (prediction_id, match_id, target_type, target_id, field, value, kind, lead_time_ms)
    VALUES (rec.prediction_id, v_match_id, rec.target_type, rec.target_id, rec.field, rec.predicted_value, 'confirmed',
            CASE WHEN rec.target_type = 'rally' THEN p_lead_time_ms ELSE 0 END);
    PERFORM ai_draft_apply_current_value(rec.target_type, rec.target_id, rec.field, rec.predicted_value);
    n := n + 1;
  END LOOP;
  RETURN n;
END;
$$;

GRANT EXECUTE ON FUNCTION confirm_rally_drafts(uuid, integer, text[]) TO authenticated;

COMMENT ON FUNCTION confirm_rally_drafts(uuid, integer, text[]) IS 'ai-draft-loop REQ-005 / 011: ラリーの一括確認。候補から shot 行を作り全項目を写す。p_fields を渡すとその項目だけ確定し他は draft のまま (段 2 = 時刻だけ、ADL-21a #425)。候補単位の却下は行を作らない (ADL-20)。候補の宛先は写しで辿り、打順の振り直しに耐える (ADL-22 #432)';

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
    count(DISTINCT f.target_id) FILTER (WHERE f.target_type = 'shot_candidate' AND f.state = 'draft' AND f.field <> 'hint_ms') AS shot_candidates, -- 軌跡のヒントは候補に数えない (ML-16 #435)
    count(DISTINCT f.target_id) FILTER (WHERE f.target_type = 'rally_candidate' AND f.state = 'draft') AS rally_candidates,
    count(*) FILTER (WHERE f.target_type IN ('rally', 'shot') AND f.state <> 'draft') AS resolved_fields
  FROM scoped sc
  CROSS JOIN LATERAL ai_draft_field_states(sc.mid) f
  GROUP BY sc.mid;
END;
$$;
COMMENT ON FUNCTION stats_draft_unconfirmed(uuid, uuid, uuid[]) IS 'ai-draft-loop REQ-023: 統計チャートに出す未確認の件数 (行のある項目の draft、ショット候補、サーブ候補) と人が見た数。stats_annotation_coverage と同じスコープ';
GRANT EXECUTE ON FUNCTION stats_draft_unconfirmed(uuid, uuid, uuid[]) TO authenticated;
