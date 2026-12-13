-- ========================================
-- serve-start-assist additive migration: 候補ファイルの取り込み台帳と時刻合わせの修正量 (SSA-1、Issue #116)
-- ========================================
--
-- 作成日: 2026-12-08
-- 関連設計: docs/design/serve-start-assist/architecture.md、candidate-file-v1.md
-- 関連要件: serve-start-assist REQ-001 (候補を ai_predictions に追記)、REQ-112 (再実行は置き換え)、REQ-113 (長さの比較と修正量の記憶)、
--           REQ-404 (候補ファイルの RLS)、NFR-301 (版の検査)、EDGE-001 / 002 / 203 (正規化)
--
-- 方針:
-- - 候補そのもの (時刻・サーバーのスロット) は ai-draft-loop の ai_predictions (target_type = rally_candidate) に置く (REQ-001)。
--   本表は「どのファイルをいつ取り込んだか」と、提示に使う付帯情報 (tier / 終了の参考値 / 検出の種別)、REQ-113 の修正量を持つ
-- - additive のみ。既存表は変えない

CREATE TABLE rally_candidate_imports (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  match_id              uuid NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  -- 解析ジョブ ID = ai_predictions.batch_id。同じファイルの再取り込みは何も足さない (REQ-001 / ai-draft-loop REQ-006)
  batch_id              text NOT NULL UNIQUE,
  file_version          integer NOT NULL,
  ai_model_version      text NOT NULL,
  input_hash            text NOT NULL,
  -- 候補ファイルの source (REQ-113 の長さの比較に使う)
  source_duration_ms    integer NOT NULL CHECK (source_duration_ms > 0),
  source_fps            real,
  source_video_sha256   text,
  camera_near_team      text CHECK (camera_near_team IS NULL OR camera_near_team IN ('A', 'B')),
  -- 取り込みの結果 (件数)。{ normal, low, skipped: [{ index, reason }] }
  counts                jsonb NOT NULL,
  -- 提示に使う付帯情報 (予測ではないので確定の対象にしない)。[{ id, t_ms, tier, score, src, end_hint_ms, box }]
  candidates            jsonb NOT NULL,
  -- REQ-113: 最初の候補で人が合わせた修正量 (YouTube の時刻 = ファイルの時刻 + offset_ms)。未設定は null。やり直し可
  offset_ms             integer,
  offset_updated_at     timestamptz,
  offset_updated_by     uuid,
  created_at            timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE rally_candidate_imports IS 'サーブ候補ファイルの取り込み台帳 (serve-start-assist SSA-1)。候補の値は ai_predictions (rally_candidate)、ここは付帯情報と修正量';
COMMENT ON COLUMN rally_candidate_imports.offset_ms IS 'REQ-113: ファイルの時刻に足して YouTube の時刻にする修正量。長さの差が 0.5 秒以内なら 0 とみなし未設定でよい';
CREATE INDEX idx_rally_candidate_imports_match ON rally_candidate_imports (match_id, created_at DESC);

-- RLS: SELECT はメンバー (REQ-404)。INSERT は service role (取り込みはジョブ完了処理)。修正量の更新は RPC 経由
ALTER TABLE rally_candidate_imports ENABLE ROW LEVEL SECURITY;
CREATE POLICY "rally_candidate_imports_select" ON rally_candidate_imports FOR SELECT
  USING (EXISTS (SELECT 1 FROM matches m WHERE m.id = rally_candidate_imports.match_id AND is_member_of(m.group_id)));

-- 🔵 REQ-113: 修正量を記憶する / やり直す (試合の最新の取り込みに対して)。メンバーだけ
CREATE OR REPLACE FUNCTION set_rally_candidate_offset(p_match_id uuid, p_offset_ms integer)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_group uuid;
  v_id uuid;
BEGIN
  SELECT group_id INTO v_group FROM matches WHERE id = p_match_id AND deleted_at IS NULL;
  IF v_group IS NULL THEN RAISE EXCEPTION 'match % not found', p_match_id; END IF;
  IF auth.uid() IS NOT NULL AND NOT is_member_of(v_group) THEN
    RAISE EXCEPTION 'not a member of the match group';
  END IF;
  SELECT id INTO v_id FROM rally_candidate_imports WHERE match_id = p_match_id ORDER BY created_at DESC LIMIT 1;
  IF v_id IS NULL THEN RAISE EXCEPTION 'no candidate import for match %', p_match_id; END IF;
  UPDATE rally_candidate_imports
  SET offset_ms = p_offset_ms, offset_updated_at = now(), offset_updated_by = auth.uid()
  WHERE id = v_id;
  RETURN v_id;
END;
$$;
REVOKE ALL ON FUNCTION set_rally_candidate_offset(uuid, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION set_rally_candidate_offset(uuid, integer) TO authenticated, service_role;
