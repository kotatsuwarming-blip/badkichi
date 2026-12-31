-- ========================================
-- video-analysis-job / ai-draft-loop ADL-21b (#426、2026-12-30): 2 段目の後半「作り直し」の stage `shots_refine` を足す。
-- 人が段 2 で確定した打球時刻を入力に、1 段目の姿勢から打者・球種の候補を作り直す (REQ-039、two-pass-confirm.md §5)。
-- 変更: analysis_jobs.stage の CHECK に 'shots_refine' を足すだけ (additive)。表・索引・RLS・RPC は変えない。
--   二重実行の防止 (uq_analysis_jobs_active) は (match_video_id, stage) なので、shots と shots_refine は別々に 1 件ずつ走れる。
--   analysis_job_create は p_stage をそのまま入れる ('serve' のときだけ原本 ready を要求) ので変更なし。
-- ========================================

ALTER TABLE analysis_jobs DROP CONSTRAINT IF EXISTS analysis_jobs_stage_check;
ALTER TABLE analysis_jobs ADD CONSTRAINT analysis_jobs_stage_check CHECK (stage IN ('serve', 'shots', 'shots_refine'));

COMMENT ON COLUMN analysis_jobs.stage IS 'serve = 1 段目 (サーブ候補) / shots = 2 段目 (打刻・打者・球種) / shots_refine = 2 段目の後半 (人の時刻から打者・球種を作り直す、ADL-21b #426)';
