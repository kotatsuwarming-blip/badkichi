-- ========================================
-- ai-draft-loop: 書き出しは確定後に論理削除された shot を正例から外す (ADL-7 #296、REQ-020 追補 2026-12-27)
--
-- 背景 (inbox #292、作者の報告): 一括確認で全部確定してから余分なショットを別のパスで削除すると、
-- shots.deleted_at が立つだけで human_resolutions は残るため、消した打が正例のまま学習データに出ていた。
-- 変更: export_training_resolutions / export_eval_current_values の両方で、target_type = 'shot' の行は
-- shots.deleted_at IS NULL のものだけ出す (負例にはしない: 削除の理由が「無いショット」とは限らない)。
-- 番号について: 当初 20261227200000 で書いたが、後から main に入った 20261228120000 (ADL-8、export_training_resolutions) と
-- 20261228150000 (ADL-19、export_eval_current_values) の CREATE OR REPLACE に上書きされて条件が消えたので、
-- その 2 つの最新の定義を本体にして、後ろの番号で同じ条件を足し直す (2026-12-28)。20261227200000 は残す (既存のマイグレーションは改変も改名もしない規則)。
-- 本体はそれぞれの定義と同じで、WHERE の 1 条件だけ足している。
-- CREATE OR REPLACE のみ (additive)。権限 (service_role だけ) は保たれる。
-- ========================================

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
    COALESCE(s_r.set_number, s_s.set_number, s_c.set_number, s_cc.set_number) AS set_number,
    CASE WHEN r.target_type = 'rally' THEN r.target_id
         WHEN r.target_type = 'shot' THEN sh.rally_id
         WHEN r.target_type = 'shot_candidate' THEN (p.anchor ->> 'rally_id')::uuid
         WHEN r.target_type = 'rally_candidate' THEN cc.rally_id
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
  -- rally_candidate → 確定で作ったラリー (写しの逆引き。ADL-8 #303)
  LEFT JOIN LATERAL (
    SELECT c.target_id AS rally_id
    FROM ai_predictions c
    JOIN rallies rc ON rc.id = c.target_id
    WHERE r.target_type = 'rally_candidate'
      AND c.target_type = 'rally'
      AND c.source_prediction_id = r.prediction_id
    ORDER BY c.created_at DESC, c.id DESC
    LIMIT 1
  ) cc ON true
  LEFT JOIN rallies ra_cc ON ra_cc.id = cc.rally_id
  LEFT JOIN sets s_cc ON s_cc.id = ra_cc.set_id
  WHERE m.eval_holdout = false
    AND m.deleted_at IS NULL
    AND NOT (r.target_type = 'shot' AND sh.deleted_at IS NOT NULL) -- ADL-7 #296: 確定後に論理削除された shot は出さない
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
  WHERE NOT (x.target_type = 'shot' AND sh.deleted_at IS NOT NULL) -- ADL-7 #296
  ORDER BY x.match_id, s.set_number, rally_id, shot_id, x.field;
$$;

-- 権限は変えない (CREATE OR REPLACE は GRANT を保つ): export_* は service_role だけ
