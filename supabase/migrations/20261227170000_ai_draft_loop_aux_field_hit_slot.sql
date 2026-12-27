-- ========================================
-- video-analysis-job VAJ-4d (#273): 下書き JSON v1 の shot に補助項目 `hit_slot` (打者と見たスロット、server_slot と同じ形) を足す。
-- 補助項目は「予測の根拠」として ai_predictions に残すだけ: 現在の値の列が無く、確認モードに出さず、人も確定しない (設計 hitter-draft.md §3-3 / §4)。
-- 理由: ai_draft_field_states にそのまま出ると、一括確認 (confirm_rally_drafts) が ai_draft_apply_current_value('shot', …, 'hit_slot') で
--       「unknown shot field」の例外になり、未確認の件数も 0 にならない。
-- 変更: (1) ai_draft_field_states から補助項目の行を除く (画面・一括確認/却下・未確認の集計・作業時間のすべてが同じ関数を通る)
--       (2) ai_draft_apply_current_value は shot.hit_slot で何もしない (直接呼ばれた場合の保険)
-- additive のみ (関数の CREATE OR REPLACE)。GRANT・RLS は変えない。既存マイグレーションは未改変。本体側の一覧は app/utils/ai-draft/draft-json.ts AUX_SHOT_FIELDS
-- ========================================

-- ---------- (1) 状態の導出: 補助項目を除く (本体は 20261214120000 と同じ) ----------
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

-- ---------- (2) 項目 → 列: hit_slot は列なし (本体は 20261208160000 と同じ) ----------
CREATE OR REPLACE FUNCTION ai_draft_apply_current_value(
  p_target_type text,
  p_target_id uuid,
  p_field text,
  p_value jsonb
)
RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
BEGIN
  IF p_target_type = 'rally' THEN
    IF p_value IS NULL AND p_field IN ('serving_team', 'server_player_id', 'server_position') THEN
      RAISE EXCEPTION 'rejected is not allowed for rally.% (REQ-003: 値の項目は訂正だけ)', p_field;
    END IF;
    CASE p_field
      WHEN 'start_ms' THEN UPDATE rallies SET video_start_timestamp_ms = (p_value #>> '{}')::integer WHERE id = p_target_id;
      WHEN 'end_ms' THEN NULL; -- 列なし
      WHEN 'serving_team' THEN UPDATE rallies SET serving_team = (p_value #>> '{}') WHERE id = p_target_id;
      WHEN 'server_player_id' THEN UPDATE rallies SET server_player_id = (p_value #>> '{}')::uuid WHERE id = p_target_id;
      WHEN 'server_position' THEN UPDATE rallies SET server_position = (p_value #>> '{}') WHERE id = p_target_id;
      WHEN 'end_reason' THEN UPDATE rallies SET end_reason = (p_value #>> '{}') WHERE id = p_target_id;
      WHEN 'land' THEN UPDATE rallies SET land_x = (p_value ->> 'x')::real, land_y = (p_value ->> 'y')::real WHERE id = p_target_id;
      ELSE RAISE EXCEPTION 'unknown rally field %', p_field;
    END CASE;
  ELSIF p_target_type = 'shot' THEN
    CASE p_field
      WHEN 'timestamp_ms' THEN UPDATE shots SET annotated_timestamp_ms = (p_value #>> '{}')::integer,
        annotated_timestamp_precision = CASE WHEN p_value IS NULL THEN NULL ELSE 'frame' END WHERE id = p_target_id;
      WHEN 'hit_player_id' THEN UPDATE shots SET hit_player_id = (p_value #>> '{}')::uuid WHERE id = p_target_id;
      WHEN 'shot_type' THEN UPDATE shots SET shot_type = COALESCE(p_value ->> 'top', p_value #>> '{}') WHERE id = p_target_id;
      WHEN 'hit' THEN UPDATE shots SET hit_x = (p_value ->> 'x')::real, hit_y = (p_value ->> 'y')::real WHERE id = p_target_id;
      WHEN 'hit_slot' THEN NULL; -- 補助項目: 列なし (VAJ-4d #273)
      ELSE RAISE EXCEPTION 'unknown shot field %', p_field;
    END CASE;
  ELSIF p_target_type IN ('rally_candidate', 'shot_candidate') THEN
    NULL; -- 現在の値を持たない (REQ-025 / REQ-008 改訂)
  ELSE
    RAISE EXCEPTION 'unknown target_type %', p_target_type;
  END IF;
END;
$$;
