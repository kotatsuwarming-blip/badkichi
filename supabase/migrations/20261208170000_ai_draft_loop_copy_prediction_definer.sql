-- ========================================
-- ai-draft-loop additive migration: 候補の予測を写す関数 (SECURITY DEFINER) と、それを使う一括確認 (ADL-2 #113、2026-12-08)
-- ========================================
--
-- 背景: ai_predictions は利用者に INSERT を許していない (推論側 = service role だけが書く。RLS)。
-- 一括確認 (confirm_rally_drafts、SECURITY INVOKER) が shot_candidate の予測を新しい shot に写す (REQ-026) とき、
-- 利用者名義では INSERT できず 42501 になった (統合テスト TC-ADL2-08)。
-- 写しだけを行う関数を SECURITY DEFINER にし、呼び出し元が試合の Group のメンバーであることと、
-- 写し元が同じ試合の候補 (rally_candidate / shot_candidate) であることを関数の中で確認する。
-- SSA-2 (#117) の rally_candidate → rally の写しも同じ関数を使う。
--
-- 方針: additive (関数の追加 + CREATE OR REPLACE)。表は変えない

-- ========================================
-- 🔵 候補の予測を新しい対象に写す (REQ-026)。戻り値 = 写し先の予測 id
--    - 写し元: 同じ試合の rally_candidate / shot_candidate の予測
--    - 写し先: rally / shot (呼び出し元が指定)。field は同名 (rally_candidate の server_slot → serving_team / server_position のような
--      変換は呼び出し元が p_field / p_value で与える)
--    - 同じ (batch_id, target_type, target_id, field) が既にあれば、その id を返す (一意制約と同じ鍵。冪等)
-- ========================================
CREATE OR REPLACE FUNCTION ai_draft_copy_prediction(
  p_source_prediction_id uuid,
  p_target_type text,
  p_target_id uuid,
  p_field text DEFAULT NULL,
  p_value jsonb DEFAULT NULL
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  src ai_predictions%ROWTYPE;
  v_group uuid;
  v_id uuid;
BEGIN
  SELECT * INTO src FROM ai_predictions WHERE id = p_source_prediction_id;
  IF src.id IS NULL THEN RAISE EXCEPTION 'prediction % not found', p_source_prediction_id; END IF;
  IF src.target_type NOT IN ('rally_candidate', 'shot_candidate') THEN
    RAISE EXCEPTION 'only candidate predictions can be copied (got %)', src.target_type;
  END IF;
  IF p_target_type NOT IN ('rally', 'shot') THEN
    RAISE EXCEPTION 'copy target must be rally or shot (got %)', p_target_type;
  END IF;
  SELECT group_id INTO v_group FROM matches WHERE id = src.match_id AND deleted_at IS NULL;
  -- service role (auth.uid() が null) か、試合の Group のメンバーだけ
  IF auth.uid() IS NOT NULL AND NOT is_member_of(v_group) THEN
    RAISE EXCEPTION 'not a member of the match group';
  END IF;

  INSERT INTO ai_predictions (match_id, target_type, target_id, field, value, ai_model_version, score, batch_id, input_hash, source_prediction_id)
  VALUES (src.match_id, p_target_type, p_target_id, COALESCE(p_field, src.field), COALESCE(p_value, src.value),
          src.ai_model_version, src.score, src.batch_id, src.input_hash, src.id)
  ON CONFLICT (batch_id, target_type, target_id, field) DO NOTHING
  RETURNING id INTO v_id;
  IF v_id IS NULL THEN
    SELECT id INTO v_id FROM ai_predictions
    WHERE batch_id = src.batch_id AND target_type = p_target_type AND target_id = p_target_id AND field = COALESCE(p_field, src.field);
  END IF;
  RETURN v_id;
END;
$$;

REVOKE ALL ON FUNCTION ai_draft_copy_prediction(uuid, text, uuid, text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ai_draft_copy_prediction(uuid, text, uuid, text, jsonb) TO authenticated, service_role;

-- ========================================
-- 🔵 ラリー単位の一括確認 (REQ-005 / 016 / 026): 写しを ai_draft_copy_prediction に委ねる。中身は 20261208160000 と同じ
-- ========================================
CREATE OR REPLACE FUNCTION confirm_rally_drafts(p_rally_id uuid, p_lead_time_ms integer DEFAULT NULL)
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
    GROUP BY p.target_id, (p.anchor ->> 'shot_number')::smallint
    ORDER BY 2
  LOOP
    SELECT id INTO v_shot_id FROM shots WHERE rally_id = p_rally_id AND shot_number = cand.shot_number AND deleted_at IS NULL;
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
      v_kind := CASE WHEN rec.state = 'draft' THEN 'confirmed' ELSE rec.state END;
      v_value := CASE WHEN rec.state = 'draft' THEN rec.predicted_value ELSE rec.resolved_value END;
      INSERT INTO human_resolutions (prediction_id, match_id, target_type, target_id, field, value, kind, lead_time_ms)
      VALUES (v_copy_id, v_match_id, 'shot', v_shot_id, rec.field, v_value, v_kind, 0);
      PERFORM ai_draft_apply_current_value('shot', v_shot_id, rec.field, v_value);
      n := n + 1;
    END LOOP;
  END LOOP;

  -- 2. ラリー属性と既存 shots の draft に confirmed
  FOR rec IN
    SELECT f.* FROM ai_draft_field_states(v_match_id) f
    WHERE f.state = 'draft'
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
