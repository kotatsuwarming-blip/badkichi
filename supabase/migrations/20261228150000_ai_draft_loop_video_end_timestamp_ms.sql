-- ========================================
-- ai-draft-loop ADL-19 (#371、rally-end.md §3 / §5-1、ADL-10 #319): 人がフレームを合わせたラリーの終了時刻を貯める列。
-- 背景: 確認モードの終了時刻 (end_ms) はフレーム送りで訂正できる (ADL-12 #323) が、現在の値の列が無く、値は human_resolutions にしか残らなかった。
--       終了時刻の定義を「シャトルが止まった瞬間」に改めた (REQ-032) ので、人が合わせた値を正解として貯め、2 段目の評価 (RE-2) と学習に使う。
-- 変更 (additive のみ):
--   (1) rallies.video_end_timestamp_ms integer NULL (video_start_timestamp_ms と対。動画の時刻 ms)
--   (2) ai_draft_apply_current_value: rally.end_ms で (1) を更新する (今までは何もしなかった)
--   (3) export_eval_current_values: rally.end_ms の現在値を (1) から出す
-- 学習用の書き出し (export_training_resolutions) は人の判断の値 (resolved_value) をそのまま出すので変えない。
-- GRANT・RLS は変えない (CREATE OR REPLACE は GRANT を保つ。rallies の RLS は列に依らない)。既存マイグレーションは未改変。
-- ========================================

-- ---------- (1) 列 ----------
ALTER TABLE rallies ADD COLUMN IF NOT EXISTS video_end_timestamp_ms integer;
COMMENT ON COLUMN rallies.video_end_timestamp_ms IS 'ラリーの終了時刻 (動画 ms、シャトルが止まった瞬間)。人が確認モードでフレームを合わせた値。NULL = 未入力 (ADL-19 #371)';

-- ---------- (2) 現在の値の更新: rally.end_ms (本体は 20261227170000 と同じ) ----------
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
      WHEN 'end_ms' THEN UPDATE rallies SET video_end_timestamp_ms = (p_value #>> '{}')::integer WHERE id = p_target_id; -- ADL-19 #371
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

-- ---------- (3) 評価用の書き出し: rally.end_ms の現在値 (本体は 20261214120000 と同じ) ----------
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
        WHEN 'end_ms' THEN to_jsonb(ra.video_end_timestamp_ms) -- ADL-19 #371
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
