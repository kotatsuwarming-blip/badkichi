-- ========================================
-- ai-draft-loop additive migration: 一括確認で shot 行を作る・却下の範囲・書き出しの label (ADL-2 #113、改訂 2026-12-08)
-- ========================================
--
-- 作成日: 2026-12-08
-- 関連設計: docs/design/ai-draft-loop/architecture.md §導出と書き出し
-- 関連要件: REQ-003 (却下は存在の否定だけ)、REQ-005 (一括確認で shot_candidate から shot 行を作る、一括却下の範囲)、
--           REQ-008 (改訂: 行は人の確定で作る)、REQ-026 (shot への写し)、REQ-027 (label no_shot / wrong_value)
-- 前提: migration 20261208150000 (PR #152) で target_type に shot_candidate、ai_predictions.anchor が足されている
--
-- 作者決定 2026-12-08:
-- - ショットの行もラリーと同じく人が確定してから作る。取り込みは予測を置くだけ (現在の値を書かない)
-- - 却下 (rejected) が意味を持つのは「存在の否定」だけ。候補 (rally_candidate / shot_candidate) は候補単位、
--   値の項目は訂正だけ。空でもよい項目 (座標) だけ項目単位で却下できる。rallies の NOT NULL 列への却下は拒む
--
-- 方針: CREATE OR REPLACE のみ (関数の差し替え)。表は変えない

-- ========================================
-- 🔵 項目 → 列の対応 (REQ-004 / 005)。shot_candidate は現在の値を持たない。NOT NULL 列への却下 (null) は拒む (REQ-003)
-- ========================================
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
      ELSE RAISE EXCEPTION 'unknown shot field %', p_field;
    END CASE;
  ELSIF p_target_type IN ('rally_candidate', 'shot_candidate') THEN
    NULL; -- 現在の値を持たない (REQ-025 / REQ-008 改訂)
  ELSE
    RAISE EXCEPTION 'unknown target_type %', p_target_type;
  END IF;
END;
$$;

-- ========================================
-- 🔵 ラリー単位の一括確認 (REQ-005 / REQ-016 / REQ-026)
--    1. そのラリーの shot_candidate (行の無いショット) ごとに shot 行を作り、候補の各項目の最新の予測を新しい shot に写し
--       (source_prediction_id = 元候補)、写し先に確定を書いて現在の値に反映する。
--       候補に事前の訂正 (corrected) があればその値 (kind = corrected)、無ければ予測の値 (kind = confirmed)。却下済みの項目は写すだけで確定も値も書かない
--    2. そのラリー (rally) と既存の shots の state = draft の項目に confirmed を書き、現在の値に反映する
--    lead_time はラリー属性に p_lead_time_ms、ショットに 0。戻り値 = 書いた確定の数 (全部確定済みなら 0、EDGE-005)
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
      -- 候補単位で却下済み (全項目 rejected) なら行は作らない
      AND EXISTS (
        SELECT 1 FROM ai_draft_field_states(v_match_id) f
        WHERE f.target_type = 'shot_candidate' AND f.target_id = p.target_id AND f.state <> 'rejected'
      )
    GROUP BY p.target_id, (p.anchor ->> 'shot_number')::smallint
    ORDER BY 2
  LOOP
    -- 同じ宛先の shot 行が (人の手で) 既にあればそれを使う
    SELECT id INTO v_shot_id FROM shots WHERE rally_id = p_rally_id AND shot_number = cand.shot_number AND deleted_at IS NULL;
    IF v_shot_id IS NULL THEN
      INSERT INTO shots (rally_id, shot_number, input_source, annotation_source, ai_model_version)
      VALUES (p_rally_id, cand.shot_number, 'ai', 'ai', cand.model_version)
      RETURNING id INTO v_shot_id;
    END IF;

    -- 候補の各項目: 最新の予測を写し、確定を書く
    FOR rec IN
      SELECT f.* FROM ai_draft_field_states(v_match_id) f
      WHERE f.target_type = 'shot_candidate' AND f.target_id = cand.candidate_id
    LOOP
      INSERT INTO ai_predictions (match_id, target_type, target_id, field, value, ai_model_version, score, batch_id, input_hash, source_prediction_id)
      SELECT p.match_id, 'shot', v_shot_id, p.field, p.value, p.ai_model_version, p.score, p.batch_id, p.input_hash, p.id
      FROM ai_predictions p WHERE p.id = rec.prediction_id
      ON CONFLICT (batch_id, target_type, target_id, field) DO UPDATE SET value = EXCLUDED.value
      RETURNING id INTO v_copy_id;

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

-- ========================================
-- 🔵 ラリー単位の一括却下 (REQ-005 / REQ-003)
--    - そのラリーの shot_candidate: 候補単位で全項目 (draft のもの) に rejected。行は作らない (負例 no_shot)
--    - ラリー属性と既存 shots: 空でもよい項目 (land / end_ms / end_reason / hit / timestamp_ms / hit_player_id / shot_type) の draft に rejected、現在の値 null。
--      rallies の NOT NULL 列 (serving_team / server_player_id / server_position) は訂正だけなので触らない
-- ========================================
CREATE OR REPLACE FUNCTION reject_rally_drafts(p_rally_id uuid, p_lead_time_ms integer DEFAULT NULL)
RETURNS integer
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_match_id uuid;
  n integer := 0;
  rec record;
BEGIN
  SELECT s.match_id INTO v_match_id FROM rallies r JOIN sets s ON s.id = r.set_id WHERE r.id = p_rally_id;
  IF v_match_id IS NULL THEN RAISE EXCEPTION 'rally % not found', p_rally_id; END IF;
  FOR rec IN
    SELECT f.* FROM ai_draft_field_states(v_match_id) f
    WHERE f.state = 'draft'
      AND ((f.target_type = 'rally' AND f.target_id = p_rally_id AND f.field NOT IN ('serving_team', 'server_player_id', 'server_position'))
        OR (f.target_type = 'shot' AND f.target_id IN (SELECT id FROM shots WHERE rally_id = p_rally_id AND deleted_at IS NULL))
        OR (f.target_type = 'shot_candidate' AND f.target_id IN (
              SELECT p.target_id FROM ai_predictions p
              WHERE p.match_id = v_match_id AND p.target_type = 'shot_candidate' AND (p.anchor ->> 'rally_id')::uuid = p_rally_id)))
  LOOP
    INSERT INTO human_resolutions (prediction_id, match_id, target_type, target_id, field, value, kind, lead_time_ms)
    VALUES (rec.prediction_id, v_match_id, rec.target_type, rec.target_id, rec.field, NULL, 'rejected',
            CASE WHEN rec.target_type = 'rally' THEN p_lead_time_ms ELSE 0 END);
    PERFORM ai_draft_apply_current_value(rec.target_type, rec.target_id, rec.field, NULL);
    n := n + 1;
  END LOOP;
  RETURN n;
END;
$$;

-- ========================================
-- 🔵 学習用の書き出し (REQ-020 / 022 / 027)。label を候補とそれ以外で分ける
--    - rally_candidate: rejected → not_serve、それ以外 → serve
--    - shot_candidate: rejected → no_shot、それ以外 → shot (写し先に確定が付くので通常は現れない)
--    - rally / shot の rejected → wrong_value (予測は誤り、正解は無し)。confirmed / corrected → null
--    rally_id / shot_id: shot_candidate は anchor の rally_id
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
    AND (p_match_ids IS NULL OR r.match_id = ANY (p_match_ids))
  ORDER BY r.match_id, r.created_at;
$$;
