-- ========================================
-- ai-draft-loop ADL-20 (#421、2026-12-30): 却下した候補は、新しい版の予測が「新しい項目」を足しても却下のまま (候補単位の却下を状態の導出に入れる)。
-- 何が起きたか (作者の報告 2026-12-30「削除したショットが復活しています」):
--   人が「このショットは無い」とした shot_candidate は、そのとき存在した項目 (timestamp_ms / hit_player_id) に rejected を持つ。
--   2 段目を再実行した新しい版 (2026-12-28、球種 VAJ-7b) が同じ候補に **shot_type** という新しい項目を足したため、
--   その項目だけ判断が無く draft になり、候補が「未確認 1 項目」として画面に戻った。さらに confirm_rally_drafts は
--   「rejected でない項目が 1 つでもある候補」から shot 行を作るので、一括確認で消したショットが行として復活する。
--   同じ項目への新しい版は ADL-11 (20261227230000) で引き継がれていたが、新しい項目は対象外だった。
-- 決めたこと (覆せる): 候補の却下は「存在の否定」(REQ-003) なので候補単位。存在を表す項目 (shot_candidate = timestamp_ms、
--   rally_candidate = start_ms) の最新の判断が rejected なら、その候補の**全項目**を rejected として返す (項目が後から増えても)。
--   却下の resolution_id は存在の項目のものを流用し、lead_time_ms は 0。void で取り消せば候補ごと draft に戻る (ADL-5 と同じ)。
--   confirm_rally_drafts も存在の項目が rejected の候補を明示的に飛ばす (状態の導出だけで足りるが、意図を関数にも書く)。
-- 変更: ai_draft_field_states (最終 SELECT に候補単位の上書きを足す)、confirm_rally_drafts (候補の絞り込み条件に 1 つ足す)。
--   表・GRANT・RLS は変えない。additive のみ。
-- ========================================

CREATE OR REPLACE FUNCTION ai_draft_field_states(p_match_id uuid)
RETURNS TABLE (
  target_type text,
  target_id uuid,
  field text,
  state text,
  prediction_id uuid,
  predicted_value jsonb,
  score real,
  ai_model_version text,
  resolution_id uuid,
  resolution_kind text,
  resolved_value jsonb,
  lead_time_ms integer
)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
  WITH latest_pred AS (
    SELECT DISTINCT ON (p.target_type, p.target_id, p.field)
      p.id, p.target_type, p.target_id, p.field, p.value, p.score, p.ai_model_version, p.created_at
    FROM ai_predictions p
    WHERE p.match_id = p_match_id
      AND NOT (p.target_type IN ('shot', 'shot_candidate') AND p.field IN ('hit_slot')) -- 補助項目 (VAJ-4d)
    ORDER BY p.target_type, p.target_id, p.field, p.created_at DESC
  ),
  latest_res AS (
    -- 同じ対象・項目に対する最新の判断。予測の版 (batch) をまたぐ (ADL-11)
    SELECT DISTINCT ON (lp.id)
      lp.id AS prediction_id, r.id AS resolution_id, r.kind, r.value, r.lead_time_ms
    FROM latest_pred lp
    JOIN human_resolutions r
      ON r.match_id = p_match_id
     AND r.target_type = lp.target_type AND r.target_id = lp.target_id AND r.field = lp.field
    ORDER BY lp.id, r.created_at DESC, r.id DESC
  ),
  base AS (
    SELECT
      lp.target_type, lp.target_id, lp.field,
      CASE WHEN lr.kind IS NULL OR lr.kind = 'void' THEN 'draft' ELSE lr.kind END AS state,
      lp.id AS prediction_id, lp.value AS predicted_value, lp.score, lp.ai_model_version,
      CASE WHEN lr.kind = 'void' THEN NULL ELSE lr.resolution_id END AS resolution_id,
      CASE WHEN lr.kind = 'void' THEN NULL ELSE lr.kind END AS resolution_kind,
      CASE WHEN lr.kind = 'void' THEN NULL ELSE lr.value END AS resolved_value,
      CASE WHEN lr.kind = 'void' THEN NULL ELSE lr.lead_time_ms END AS lead_time_ms
    FROM latest_pred lp
    LEFT JOIN latest_res lr ON lr.prediction_id = lp.id
  ),
  -- 候補単位の却下 (ADL-20): 存在を表す項目が rejected なら候補ごと却下
  cand_rejected AS (
    SELECT b.target_type, b.target_id, b.resolution_id
    FROM base b
    WHERE b.state = 'rejected'
      AND ((b.target_type = 'shot_candidate' AND b.field = 'timestamp_ms')
        OR (b.target_type = 'rally_candidate' AND b.field = 'start_ms'))
  )
  SELECT
    b.target_type, b.target_id, b.field,
    CASE WHEN cr.target_id IS NOT NULL THEN 'rejected' ELSE b.state END AS state,
    b.prediction_id, b.predicted_value, b.score, b.ai_model_version,
    CASE WHEN cr.target_id IS NOT NULL AND b.state <> 'rejected' THEN cr.resolution_id ELSE b.resolution_id END AS resolution_id,
    CASE WHEN cr.target_id IS NOT NULL THEN 'rejected' ELSE b.resolution_kind END AS resolution_kind,
    CASE WHEN cr.target_id IS NOT NULL THEN NULL ELSE b.resolved_value END AS resolved_value,
    CASE WHEN cr.target_id IS NOT NULL AND b.state <> 'rejected' THEN 0 ELSE b.lead_time_ms END AS lead_time_ms
  FROM base b
  LEFT JOIN cand_rejected cr ON cr.target_type = b.target_type AND cr.target_id = b.target_id;
$$;

COMMENT ON FUNCTION ai_draft_field_states(uuid) IS 'ai-draft-loop REQ-003: 項目ごとの最新の予測と、同じ対象・項目に対する最新の人の判断 (予測の版をまたぐ、ADL-11 #320)。候補 (shot_candidate / rally_candidate) は存在の項目 (timestamp_ms / start_ms) が rejected なら全項目 rejected (ADL-20 #421)。state = draft / confirmed / corrected / rejected';

-- confirm_rally_drafts: 本体は 20261208190000 のまま。候補の絞り込みに「存在の項目が rejected の候補は飛ばす」を 1 条件足す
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
      -- ADL-20: 存在の項目 (timestamp_ms) が rejected の候補は、他の項目が後から増えても行を作らない
      AND NOT EXISTS (
        SELECT 1 FROM ai_draft_field_states(v_match_id) f
        WHERE f.target_type = 'shot_candidate' AND f.target_id = p.target_id AND f.field = 'timestamp_ms' AND f.state = 'rejected'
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
