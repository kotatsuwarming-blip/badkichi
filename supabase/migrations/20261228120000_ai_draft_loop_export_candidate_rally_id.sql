-- ADL-8 (#303、inbox #301): 学習用の書き出し export_training_resolutions で、rally_candidate の行 (候補の start_ms / server_slot の
-- confirmed / corrected / rejected) にも、その候補を確定して作ったラリーの id と set_number を付ける。
--
-- 鍵は既にある: 候補を確定すると ai_draft_copy_prediction が候補の予測を新しい rally へ「写し」(ai_predictions の
-- target_type = 'rally'、source_prediction_id = 候補の予測 id、REQ-026) として追記する。判断 (human_resolutions) の prediction_id は
-- 候補の予測 id なので、「source_prediction_id = r.prediction_id の写しのうち、ラリーがまだ存在する最新のもの」の target_id が作ったラリー。
-- 取り消し (undo) で物理削除されたラリーへの写しは rallies との JOIN で落ち、却下 (rejected) は写しが無いので NULL のまま。
-- 新しい列・表は足さない (追記のみの原則、REQ-301)。権限は変えない (CREATE OR REPLACE は GRANT を保つ: service_role だけ)。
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
