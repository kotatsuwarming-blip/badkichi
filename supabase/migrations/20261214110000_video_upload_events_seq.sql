-- ========================================
-- video-upload: match_video_events に seq (identity) を足し、同一トランザクション内の並びの正本にする (inbox #179)
-- 1 つの SQL 関数 (video_add_hold / video_mark_deleted) が 2 行を INSERT すると created_at = now() が同値になり、
-- created_at だけの ORDER BY では並びが不定 (統合テストが flaky → 2026-12-14 に毎回落ちるようになった)。
-- analysis_job_events (20261214100000) と同じ形。additive のみ。既存マイグレーションは未改変
-- ========================================
ALTER TABLE match_video_events ADD COLUMN seq bigint GENERATED ALWAYS AS IDENTITY;
CREATE INDEX idx_match_video_events_video_seq ON match_video_events (match_video_id, seq DESC);
COMMENT ON COLUMN match_video_events.seq IS '並びの正本。created_at は同一トランザクションで同値になる';
