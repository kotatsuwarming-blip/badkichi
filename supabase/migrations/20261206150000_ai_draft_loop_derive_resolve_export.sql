-- ========================================
-- ai-draft-loop additive migration: 状態導出・確定の RPC・作業時間・書き出し (ADL-2、Issue #113)
-- ========================================
--
-- 作成日: 2026-12-06
-- 関連設計: docs/design/ai-draft-loop/architecture.md §導出と書き出し
-- 関連要件: REQ-003 (状態導出)、REQ-004 / 005 (確定で現在の値を更新、ラリー単位の一括確認・却下)、
--           REQ-018 (作業時間)、REQ-020〜022 (書き出し)、REQ-028〜031 (確認完了の列と履歴、ADL-0b)
--
-- 方針:
-- - additive のみ。既存列の意味は変えない (REQ-301)
-- - 確定を書く RPC は SECURITY INVOKER。human_resolutions の INSERT と shots / rallies の UPDATE は呼び出し元 (メンバー) の RLS で守る
-- - 読み取りと書き出しの関数も SECURITY INVOKER (RLS で自 Group に絞られる。service role は全件)
-- - 項目 (field) と列の対応は ai_draft_apply_current_value に 1 か所で持つ (TS 側の import-plan.ts と同じ表)

-- ========================================
-- 🔵 確認完了の列と履歴 (REQ-028〜030、ADL-0b)
-- ========================================
ALTER TABLE matches ADD COLUMN draft_reviewed_at timestamptz;
COMMENT ON COLUMN matches.draft_reviewed_at IS '確認完了 (reviewed) の時刻。確認中に戻ると null (ai-draft-loop REQ-028 / 030)';

CREATE TABLE match_review_events (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  match_id    uuid NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  kind        text NOT NULL CHECK (kind IN ('reviewed', 'reopened')),
  user_id     uuid NOT NULL DEFAULT auth.uid(),
  created_at  timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE match_review_events IS '確認完了と取り消しの履歴 (追記のみ)。matches.draft_status / draft_reviewed_at はその最新を写した現在の値';
CREATE INDEX idx_match_review_events_match ON match_review_events (match_id, created_at DESC);

ALTER TABLE match_review_events ENABLE ROW LEVEL SECURITY;
CREATE POLICY "match_review_events_select" ON match_review_events FOR SELECT
  USING (EXISTS (SELECT 1 FROM matches WHERE matches.id = match_review_events.match_id AND is_member_of(matches.group_id)));
CREATE POLICY "match_review_events_insert" ON match_review_events FOR INSERT
  WITH CHECK (user_id = auth.uid() AND EXISTS (SELECT 1 FROM matches WHERE matches.id = match_review_events.match_id AND is_member_of(matches.group_id)));

-- ========================================
-- 🔵 項目 → 列の対応 (REQ-004 / 005)。value が null なら列を null にする (却下)。
--    rallies の NOT NULL 列 (serving_team / server_player_id / server_position) は null にできないので却下では触らない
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
    CASE p_field
      WHEN 'start_ms' THEN UPDATE rallies SET video_start_timestamp_ms = (p_value #>> '{}')::integer WHERE id = p_target_id;
      WHEN 'end_ms' THEN NULL; -- 列なし
      WHEN 'serving_team' THEN IF p_value IS NOT NULL THEN UPDATE rallies SET serving_team = (p_value #>> '{}') WHERE id = p_target_id; END IF;
      WHEN 'server_player_id' THEN IF p_value IS NOT NULL THEN UPDATE rallies SET server_player_id = (p_value #>> '{}')::uuid WHERE id = p_target_id; END IF;
      WHEN 'server_position' THEN IF p_value IS NOT NULL THEN UPDATE rallies SET server_position = (p_value #>> '{}') WHERE id = p_target_id; END IF;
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
  ELSIF p_target_type = 'rally_candidate' THEN
    NULL; -- 現在の値を持たない (REQ-025)
  ELSE
    RAISE EXCEPTION 'unknown target_type %', p_target_type;
  END IF;
END;
$$;

-- ========================================
-- 🔵 状態の導出 (REQ-003)。項目ごとに最新の予測と、それに対する最新の確定を返す
--    - 確定は「最新の予測を参照するもの」か「予測を参照しない (人の新規入力) で最新の予測より後のもの」だけを見る (AC-002)
--    - state: draft / confirmed / corrected / rejected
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
    ORDER BY lp.id, r.created_at DESC
  )
  SELECT
    lp.target_type, lp.target_id, lp.field,
    COALESCE(lr.kind, 'draft') AS state,
    lp.id, lp.value, lp.score, lp.ai_model_version,
    lr.resolution_id, lr.kind, lr.value, lr.lead_time_ms
  FROM latest_pred lp
  LEFT JOIN latest_res lr ON lr.prediction_id = lp.id;
$$;

-- ========================================
-- 🔵 確定を書く (REQ-002 / 004)。p_items = [{prediction_id, target_type, target_id, field, kind, value, lead_time_ms}]
--    1 項目ずつ human_resolutions に追記し、現在の値を更新する。rejected は value null で現在の値も null
-- ========================================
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
    v_value := CASE WHEN v_kind = 'rejected' THEN NULL ELSE it -> 'value' END;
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
    PERFORM ai_draft_apply_current_value(it ->> 'target_type', (it ->> 'target_id')::uuid, it ->> 'field', v_value);
    RETURN NEXT v_id;
  END LOOP;
  RETURN;
END;
$$;

-- ========================================
-- 🔵 ラリー単位の一括確認・一括却下 (REQ-005 / REQ-016)
--    対象 = そのラリー (target_type rally) と、そのラリーの shots (target_type shot) の、state = draft の項目
--    一括確認: 予測の値で confirmed。lead_time はラリー属性に p_lead_time_ms、ショットに 0
--    一括却下: rejected、現在の値は null (rallies の NOT NULL 列は触らない)
--    戻り値 = 書いた確定の数 (全部確定済みなら 0、EDGE-005)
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
BEGIN
  SELECT s.match_id INTO v_match_id FROM rallies r JOIN sets s ON s.id = r.set_id WHERE r.id = p_rally_id;
  IF v_match_id IS NULL THEN RAISE EXCEPTION 'rally % not found', p_rally_id; END IF;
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
      AND ((f.target_type = 'rally' AND f.target_id = p_rally_id)
        OR (f.target_type = 'shot' AND f.target_id IN (SELECT id FROM shots WHERE rally_id = p_rally_id AND deleted_at IS NULL)))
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
-- 🔵 試合ごとの作業時間 (REQ-018 / REQ-031)
-- ========================================
CREATE OR REPLACE FUNCTION ai_draft_work_time(p_match_id uuid)
RETURNS TABLE (
  total_lead_time_ms bigint,
  resolved_count integer,
  unresolved_count integer,
  by_field jsonb,
  by_kind jsonb,
  draft_imported_at timestamptz,
  draft_reviewed_at timestamptz,
  elapsed_ms bigint
)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
  WITH r AS (
    SELECT * FROM human_resolutions WHERE match_id = p_match_id
  ),
  states AS (
    SELECT * FROM ai_draft_field_states(p_match_id)
  ),
  m AS (
    SELECT matches.draft_imported_at, matches.draft_reviewed_at FROM matches WHERE matches.id = p_match_id
  )
  SELECT
    COALESCE((SELECT SUM(lead_time_ms) FROM r), 0)::bigint,
    (SELECT COUNT(*) FROM r)::integer,
    (SELECT COUNT(*) FROM states WHERE state = 'draft')::integer,
    COALESCE((SELECT jsonb_object_agg(k.field, k.v) FROM (
      SELECT field, jsonb_build_object('count', COUNT(*), 'lead_time_ms', COALESCE(SUM(lead_time_ms), 0)) AS v FROM r GROUP BY field) k), '{}'::jsonb),
    COALESCE((SELECT jsonb_object_agg(k.kind, k.v) FROM (
      SELECT kind, jsonb_build_object('count', COUNT(*), 'lead_time_ms', COALESCE(SUM(lead_time_ms), 0)) AS v FROM r GROUP BY kind) k), '{}'::jsonb),
    (SELECT m.draft_imported_at FROM m),
    (SELECT m.draft_reviewed_at FROM m),
    (SELECT CASE WHEN m.draft_imported_at IS NULL OR m.draft_reviewed_at IS NULL THEN NULL
                 ELSE (EXTRACT(EPOCH FROM (m.draft_reviewed_at - m.draft_imported_at)) * 1000)::bigint END FROM m);
$$;

-- ========================================
-- 🔵 学習用の書き出し (REQ-020 / 022 / 027)。eval_holdout = false の試合の確定 ⋈ 元予測
--    - 確定の無い予測は含めない (human_resolutions 起点)
--    - rally_candidate: rejected → label 'not_serve' (負例)、confirmed / corrected → 'serve'
--    - p_exclude_no_video_consent: 映像を要する書き出し向けの引数。同意の列は video-upload (#130) が足すので、今は受けるだけで無視する (AC-024)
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
    COALESCE(s_r.set_number, s_s.set_number) AS set_number,
    CASE WHEN r.target_type = 'rally' THEN r.target_id WHEN r.target_type = 'shot' THEN sh.rally_id ELSE NULL END AS rally_id,
    CASE WHEN r.target_type = 'shot' THEN r.target_id ELSE NULL END AS shot_id,
    r.target_type, r.target_id, r.field, r.kind,
    r.value AS resolved_value,
    p.value AS predicted_value,
    p.score, p.ai_model_version, p.batch_id,
    CASE WHEN r.target_type = 'rally_candidate' THEN (CASE WHEN r.kind = 'rejected' THEN 'not_serve' ELSE 'serve' END) ELSE NULL END AS label,
    r.lead_time_ms, r.user_id, r.created_at
  FROM human_resolutions r
  JOIN matches m ON m.id = r.match_id
  LEFT JOIN ai_predictions p ON p.id = r.prediction_id
  LEFT JOIN shots sh ON r.target_type = 'shot' AND sh.id = r.target_id
  LEFT JOIN rallies ra_s ON ra_s.id = sh.rally_id
  LEFT JOIN sets s_s ON s_s.id = ra_s.set_id
  LEFT JOIN rallies ra_r ON r.target_type = 'rally' AND ra_r.id = r.target_id
  LEFT JOIN sets s_r ON s_r.id = ra_r.set_id
  WHERE m.eval_holdout = false
    AND m.deleted_at IS NULL
    AND (p_match_ids IS NULL OR r.match_id = ANY (p_match_ids))
  ORDER BY r.match_id, r.created_at;
$$;

-- ========================================
-- 🔵 評価用の書き出し (REQ-021)。eval_holdout = true の試合の、人の確定がある (却下以外) 項目の現在の値
-- ========================================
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
  WITH resolved AS (
    SELECT DISTINCT r.match_id, r.target_type, r.target_id, r.field
    FROM human_resolutions r
    JOIN matches m ON m.id = r.match_id
    WHERE m.eval_holdout = true AND m.deleted_at IS NULL
      AND r.kind <> 'rejected'
      AND r.target_type IN ('rally', 'shot')
      AND (p_match_ids IS NULL OR r.match_id = ANY (p_match_ids))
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

-- ========================================
-- 権限: メンバーは RLS の範囲で読める・書ける。service role は全件
-- ========================================
GRANT EXECUTE ON FUNCTION ai_draft_apply_current_value(text, uuid, text, jsonb) TO authenticated;
GRANT EXECUTE ON FUNCTION ai_draft_field_states(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION resolve_ai_drafts(uuid, jsonb) TO authenticated;
GRANT EXECUTE ON FUNCTION confirm_rally_drafts(uuid, integer) TO authenticated;
GRANT EXECUTE ON FUNCTION reject_rally_drafts(uuid, integer) TO authenticated;
GRANT EXECUTE ON FUNCTION ai_draft_work_time(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION export_training_resolutions(uuid[], boolean) TO authenticated;
GRANT EXECUTE ON FUNCTION export_eval_current_values(uuid[]) TO authenticated;
