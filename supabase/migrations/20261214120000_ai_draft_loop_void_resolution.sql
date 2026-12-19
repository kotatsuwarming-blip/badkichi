-- ========================================
-- ai-draft-loop ADL-5 (#177): human_resolutions.kind に 'void' (無効) を足し、ラリー確認の取り消し (serve-start-assist REQ-010) を
-- 「最新の判断が void なら未判断 (draft) と同じ」として扱う。追記のみの原則 (ADR-020 §2) は保つ。作者決定 2026-12-14 (inbox #168、(a))
-- 根拠: ai-draft-loop REQ-002 / REQ-003 (追補 2026-12-14)、REQ-020 / 021 (書き出しから無効を除く)、REQ-023 (未確認に数え直す)
-- additive のみ (CHECK の拡張と関数の CREATE OR REPLACE)。既存マイグレーションは未改変
-- ========================================

-- ---------- kind に void。void は rejected と同じく値を持たない ----------
ALTER TABLE human_resolutions DROP CONSTRAINT IF EXISTS human_resolutions_kind_check;
ALTER TABLE human_resolutions ADD CONSTRAINT human_resolutions_kind_check CHECK (kind IN ('confirmed', 'corrected', 'rejected', 'void'));
ALTER TABLE human_resolutions DROP CONSTRAINT IF EXISTS human_resolutions_value_by_kind_check;
ALTER TABLE human_resolutions ADD CONSTRAINT human_resolutions_value_by_kind_check CHECK (
  (kind IN ('rejected', 'void') AND value IS NULL) OR (kind NOT IN ('rejected', 'void') AND value IS NOT NULL)
);
COMMENT ON COLUMN human_resolutions.kind IS 'confirmed / corrected / rejected / void (無効 = 取り消し。最新が void なら draft と同じ。追補 2026-12-14)';

-- ---------- resolve_ai_drafts: void は値 null で追記し、現在の値は触らない ----------
CREATE OR REPLACE FUNCTION resolve_ai_drafts(p_match_id uuid, p_items jsonb)
RETURNS SETOF uuid
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  it jsonb;
  v_id uuid;
  v_kind text;
  v_value jsonb;
BEGIN
  IF jsonb_typeof(p_items) <> 'array' THEN
    RAISE EXCEPTION 'p_items must be a json array';
  END IF;
  FOR it IN SELECT * FROM jsonb_array_elements(p_items) LOOP
    v_kind := it ->> 'kind';
    v_value := CASE WHEN v_kind IN ('rejected', 'void') THEN NULL ELSE it -> 'value' END;
    INSERT INTO human_resolutions (prediction_id, match_id, target_type, target_id, field, value, kind, lead_time_ms)
    VALUES (
      NULLIF(it ->> 'prediction_id', '')::uuid,
      p_match_id,
      it ->> 'target_type',
      (it ->> 'target_id')::uuid,
      it ->> 'field',
      v_value,
      v_kind,
      NULLIF(it ->> 'lead_time_ms', '')::integer
    )
    RETURNING id INTO v_id;
    -- void は「判断を無かったことにする」だけ。現在の値は触らない (取り消しでは行そのものが消える)
    IF v_kind <> 'void' THEN
      PERFORM ai_draft_apply_current_value(it ->> 'target_type', (it ->> 'target_id')::uuid, it ->> 'field', v_value);
    END IF;
    RETURN NEXT v_id;
  END LOOP;
  RETURN;
END;
$$;

-- ---------- ai_draft_field_states: 最新の判断が void なら draft (判断の列は null) ----------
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
    ORDER BY p.target_type, p.target_id, p.field, p.created_at DESC
  ),
  latest_res AS (
    SELECT DISTINCT ON (lp.id)
      lp.id AS prediction_id, r.id AS resolution_id, r.kind, r.value, r.lead_time_ms
    FROM latest_pred lp
    JOIN human_resolutions r
      ON r.match_id = p_match_id
     AND r.target_type = lp.target_type AND r.target_id = lp.target_id AND r.field = lp.field
     AND (r.prediction_id = lp.id OR (r.prediction_id IS NULL AND r.created_at > lp.created_at))
    ORDER BY lp.id, r.created_at DESC, r.id DESC
  )
  SELECT
    lp.target_type, lp.target_id, lp.field,
    CASE WHEN lr.kind IS NULL OR lr.kind = 'void' THEN 'draft' ELSE lr.kind END AS state,
    lp.id, lp.value, lp.score, lp.ai_model_version,
    CASE WHEN lr.kind = 'void' THEN NULL ELSE lr.resolution_id END,
    CASE WHEN lr.kind = 'void' THEN NULL ELSE lr.kind END,
    CASE WHEN lr.kind = 'void' THEN NULL ELSE lr.value END,
    CASE WHEN lr.kind = 'void' THEN NULL ELSE lr.lead_time_ms END
  FROM latest_pred lp
  LEFT JOIN latest_res lr ON lr.prediction_id = lp.id;
$$;

-- ---------- export_training_resolutions: void の行と、その後に void された判断を除く ----------
CREATE OR REPLACE FUNCTION export_training_resolutions(
  p_match_ids uuid[] DEFAULT NULL,
  p_exclude_no_video_consent boolean DEFAULT false
)
RETURNS TABLE (
  match_id uuid,
  set_number smallint,
  rally_id uuid,
  shot_id uuid,
  target_type text,
  target_id uuid,
  field text,
  kind text,
  resolved_value jsonb,
  predicted_value jsonb,
  score real,
  ai_model_version text,
  batch_id text,
  label text,
  lead_time_ms integer,
  user_id uuid,
  resolved_at timestamptz
)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
  SELECT
    r.match_id,
    COALESCE(s_r.set_number, s_s.set_number, s_c.set_number) AS set_number,
    CASE WHEN r.target_type = 'rally' THEN r.target_id
         WHEN r.target_type = 'shot' THEN sh.rally_id
         WHEN r.target_type = 'shot_candidate' THEN (p.anchor ->> 'rally_id')::uuid
         ELSE NULL END AS rally_id,
    CASE WHEN r.target_type = 'shot' THEN r.target_id ELSE NULL END AS shot_id,
    r.target_type, r.target_id, r.field, r.kind,
    r.value AS resolved_value,
    p.value AS predicted_value,
    p.score, p.ai_model_version, p.batch_id,
    CASE
      WHEN r.target_type = 'rally_candidate' THEN (CASE WHEN r.kind = 'rejected' THEN 'not_serve' ELSE 'serve' END)
      WHEN r.target_type = 'shot_candidate' THEN (CASE WHEN r.kind = 'rejected' THEN 'no_shot' ELSE 'shot' END)
      WHEN r.kind = 'rejected' THEN 'wrong_value'
      ELSE NULL END AS label,
    r.lead_time_ms, r.user_id, r.created_at
  FROM human_resolutions r
  JOIN matches m ON m.id = r.match_id
  LEFT JOIN ai_predictions p ON p.id = r.prediction_id
  LEFT JOIN shots sh ON r.target_type = 'shot' AND sh.id = r.target_id
  LEFT JOIN rallies ra_s ON ra_s.id = sh.rally_id
  LEFT JOIN sets s_s ON s_s.id = ra_s.set_id
  LEFT JOIN rallies ra_r ON r.target_type = 'rally' AND ra_r.id = r.target_id
  LEFT JOIN sets s_r ON s_r.id = ra_r.set_id
  LEFT JOIN rallies ra_c ON r.target_type = 'shot_candidate' AND ra_c.id = (p.anchor ->> 'rally_id')::uuid
  LEFT JOIN sets s_c ON s_c.id = ra_c.set_id
  WHERE m.eval_holdout = false
    AND m.deleted_at IS NULL
    AND r.kind <> 'void'
    -- その後に同じ対象・項目へ void が書かれた判断は出さない (取り消された確認・訂正。追補 2026-12-14)
    AND NOT EXISTS (
      SELECT 1 FROM human_resolutions v
      WHERE v.kind = 'void' AND v.match_id = r.match_id
        AND v.target_type = r.target_type AND v.target_id = r.target_id AND v.field = r.field
        AND v.prediction_id IS NOT DISTINCT FROM r.prediction_id
        AND (v.created_at > r.created_at OR (v.created_at = r.created_at AND v.id > r.id))
    )
    AND (p_match_ids IS NULL OR r.match_id = ANY (p_match_ids))
  ORDER BY r.match_id, r.created_at;
$$;

-- ---------- export_eval_current_values: 最新の判断が void の項目は「確定のある項目」から外す ----------
CREATE OR REPLACE FUNCTION export_eval_current_values(p_match_ids uuid[] DEFAULT NULL)
RETURNS TABLE (
  match_id uuid,
  set_number smallint,
  rally_id uuid,
  shot_id uuid,
  target_type text,
  field text,
  current_value jsonb
)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
  WITH latest AS (
    SELECT DISTINCT ON (r.match_id, r.target_type, r.target_id, r.field)
      r.match_id, r.target_type, r.target_id, r.field, r.kind
    FROM human_resolutions r
    JOIN matches m ON m.id = r.match_id
    WHERE m.eval_holdout = true AND m.deleted_at IS NULL
      AND r.target_type IN ('rally', 'shot')
      AND (p_match_ids IS NULL OR r.match_id = ANY (p_match_ids))
    ORDER BY r.match_id, r.target_type, r.target_id, r.field, r.created_at DESC, r.id DESC
  ),
  resolved AS (
    SELECT l.match_id, l.target_type, l.target_id, l.field FROM latest l WHERE l.kind NOT IN ('rejected', 'void')
  )
  SELECT
    x.match_id,
    s.set_number,
    CASE WHEN x.target_type = 'rally' THEN ra.id ELSE sh.rally_id END AS rally_id,
    CASE WHEN x.target_type = 'shot' THEN sh.id ELSE NULL END AS shot_id,
    x.target_type, x.field,
    CASE
      WHEN x.target_type = 'rally' THEN CASE x.field
        WHEN 'start_ms' THEN to_jsonb(ra.video_start_timestamp_ms)
        WHEN 'serving_team' THEN to_jsonb(ra.serving_team)
        WHEN 'server_player_id' THEN to_jsonb(ra.server_player_id)
        WHEN 'server_position' THEN to_jsonb(ra.server_position)
        WHEN 'end_reason' THEN to_jsonb(ra.end_reason)
        WHEN 'land' THEN jsonb_build_object('x', ra.land_x, 'y', ra.land_y)
        ELSE NULL END
      ELSE CASE x.field
        WHEN 'timestamp_ms' THEN to_jsonb(sh.annotated_timestamp_ms)
        WHEN 'hit_player_id' THEN to_jsonb(sh.hit_player_id)
        WHEN 'shot_type' THEN to_jsonb(sh.shot_type)
        WHEN 'hit' THEN jsonb_build_object('x', sh.hit_x, 'y', sh.hit_y)
        ELSE NULL END
    END AS current_value
  FROM resolved x
  LEFT JOIN rallies ra ON x.target_type = 'rally' AND ra.id = x.target_id
  LEFT JOIN shots sh ON x.target_type = 'shot' AND sh.id = x.target_id
  LEFT JOIN rallies ra2 ON ra2.id = COALESCE(ra.id, sh.rally_id)
  LEFT JOIN sets s ON s.id = ra2.set_id
  ORDER BY x.match_id, s.set_number, rally_id, shot_id, x.field;
$$;

-- 権限は変えない (CREATE OR REPLACE は GRANT を保つ): resolve_ai_drafts / ai_draft_field_states は authenticated、export_* は service_role だけ

-- ========================================
-- 変更の要点 (2026-12-14、ADL-5)
-- - 旧 export_eval_current_values は「却下以外の判断が 1 つでもあれば現在の値を出す」だったが、「最新の判断」で見るように改めた
--   (void のあとに再確定すれば出る、却下のあとに訂正すれば出る)。旧実装でも事実上同じ結果になる場面がほとんど
-- - ai_draft_field_states の最新の判断の並びに r.id を足し、同時刻の同値を決定的にした
-- ========================================
