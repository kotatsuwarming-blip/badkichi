-- video-analysis-job VAJ-5b (#235): 解析の進捗に段階 (取得中 / 準備中 / 解析中) を持たせる。
-- 長い動画では取得と正規化に数分かかり、その間は progress_ms = 0 のままで画面が 0% から動かない (inbox #232)。
-- 追記のみ: analysis_jobs に phase 列 (ワーカーが /progress の任意項目 phase で送る。running の間だけ意味を持つ)。
ALTER TABLE analysis_jobs
  ADD COLUMN phase text CHECK (phase IN ('download', 'prepare', 'analyze'));
COMMENT ON COLUMN analysis_jobs.phase IS '解析の段階 (download = 動画の取得、prepare = 正規化、analyze = 解析)。ワーカーの /progress の任意項目。VAJ-5b';
