-- ========================================
-- ai-draft-loop ADL-22 (#432、2026-12-30): 候補 (shot_candidate) と行 (shot) の対応を写しで辿る (REQ-026 の写しが対応の正本)。
-- 何が起きたか (作者の報告 2026-12-30「2 のところでショットを追加することができない」):
--   確認モードの段 2 でショットを足せるようにすると、足した位置から後ろの打順が +1 される。confirm_rally_drafts は候補の宛先を
--   anchor の shot_number で探していたので、振り直しの後の一括確認で別の行 (ずれた番号の行) に写し直し、画面側も番号で
--   候補を隠していたため写し済みの候補が二重に出る。
-- 決めたこと (覆せる): 宛先は「候補の予測を source_prediction_id に持つ shot の写し」で探し、無いときだけ従来どおり番号で探す。
--   写し先が論理削除されていれば候補は済み (人が消したショット) として行を作らない。表・RLS・GRANT は変えない。
-- 変更: confirm_rally_drafts(uuid, integer, text[]) の本体 (20261230150000) に宛先の探し方を足す。CREATE OR REPLACE のみ。
-- ========================================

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
