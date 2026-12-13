-- serve-start-assist スキーマ設計 (SSA-1 #116、2026-12-08)。実体は supabase/migrations/20261208180000_serve_start_assist_candidate_imports.sql
-- 候補の値は ai_predictions (rally_candidate)、本表は取り込みの台帳・付帯情報・時刻合わせの修正量 (REQ-001 / 112 / 113 / 404)
CREATE TABLE rally_candidate_imports (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  match_id              uuid NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  batch_id              text NOT NULL UNIQUE,             -- 解析ジョブ ID = ai_predictions.batch_id
  file_version          integer NOT NULL,
  ai_model_version      text NOT NULL,
  input_hash            text NOT NULL,
  source_duration_ms    integer NOT NULL,                  -- REQ-113 の長さの比較
  source_fps            real,
  source_video_sha256   text,
  camera_near_team      text CHECK (camera_near_team IN ('A', 'B')),
  counts                jsonb NOT NULL,                    -- { normal, low, skipped: [{ index, reason }] }
  candidates            jsonb NOT NULL,                    -- [{ id, index, t_ms, tier, demoted_by, score, src, end_hint_ms, box }]
  offset_ms             integer,                           -- REQ-113: YouTube = ファイル + offset_ms
  offset_updated_at     timestamptz,
  offset_updated_by     uuid,
  created_at            timestamptz NOT NULL DEFAULT now()
);
-- RLS: SELECT メンバー。INSERT は service role。修正量は set_rally_candidate_offset(match_id, offset_ms) (SECURITY DEFINER、メンバー確認)
