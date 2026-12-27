-- ========================================
-- ai-draft-loop ADL-11 (#320): 下書きを再実行 (新しい batch を取り込み) しても、人の判断 (確認・訂正・却下) が「未確認」に戻らないようにする。
-- 何が起きたか: 2 段目の再実行 (VAJ-4c の確認、2026-12-27) で同じ対象・項目に新しい予測行ができ、ai_draft_field_states の latest_res が
--   「r.prediction_id = 最新の予測の id」を要求していたため、古い予測に紐づく判断 21 件が状態に乗らず、画面で未確認に戻った (判断の行は残っている)。
-- 決めたこと (覆せる): 人の判断は対象・項目 (target_type, target_id, field) に対するもので、予測の版 (batch) をまたいで引き継ぐ。
--   最新の判断 (created_at DESC) が状態になり、prediction_id が最新の予測と違っても構わない。新しい予測の値が確定済みの古い値と違っても、
--   状態は人の判断のまま (confirmed の resolved_value は確定時の値 = 古い予測の値なので、画面は人が見た値を出す)。
--   void が最新なら draft (ADL-5 と同じ)。prediction_id が null の判断 (手動追加) も時刻の条件なしで同じ扱い。
-- 変更: ai_draft_field_states の latest_res の結合条件だけ (補助項目の除外は 20261227170000 のまま)。additive のみ、GRANT・RLS は変えない。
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

COMMENT ON FUNCTION ai_draft_field_states(uuid) IS 'ai-draft-loop REQ-003: 項目ごとの最新の予測と、同じ対象・項目に対する最新の人の判断 (予測の版をまたぐ、ADL-11 #320)。state = draft / confirmed / corrected / rejected';
