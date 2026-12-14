-- video-analysis-job スキーマ設計 (VAJ-1 #129、2026-12-13)。実装は VAJ-2 (#137) のマイグレーションで。additive のみ
-- 🔵 = 要件に根拠、🟡 = 設計で補完
-- 前提: match_videos (video-upload VU-2 #130) が先に入っていること

-- ========================================
-- 🔵 解析ジョブの台帳 (REQ-001 / 002 / 101 / 102 / 106 / 303、NFR-301)
-- ========================================
CREATE TABLE analysis_jobs (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  match_id           uuid NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  match_video_id     uuid NOT NULL REFERENCES match_videos(id) ON DELETE RESTRICT, -- 原本の行は消さない (論理削除)。ジョブは残す
  stage              text NOT NULL CHECK (stage IN ('serve', 'shots')),           -- 1 段目 / 2 段目 (REQ-107)
  status             text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'done', 'failed')),
  requested_outputs  text[] NOT NULL CHECK (requested_outputs <@ ARRAY['candidates', 'draft', 'features']::text[] AND cardinality(requested_outputs) > 0),
  -- 入力の写し (URL とトークンは含めない。再実行の材料、REQ-101)
  input              jsonb NOT NULL,            -- AnalysisInputSnapshot: court_corners, segment | segments, video meta, camera_near_team, players?, features_from_job_id?
  contract_version   integer NOT NULL DEFAULT 1,
  worker_version     text,                      -- 完了報告のワーカー版 → ai_model_version に写す
  provider           text NOT NULL CHECK (provider IN ('modal', 'runpod', 'fly', 'fake')),
  provider_call_id   text,
  progress_ms        integer NOT NULL DEFAULT 0 CHECK (progress_ms >= 0),
  total_ms           integer NOT NULL CHECK (total_ms > 0),                       -- 解析する区間の長さ (進捗の分母)
  started_at         timestamptz,
  finished_at        timestamptz,
  deadline_at        timestamptz,                                                  -- started_at + min(5 × 動画の長さ, 24 h) (REQ-106)
  error_kind         text CHECK (error_kind IS NULL OR error_kind IN
                       ('video_unreadable', 'calibration_missing', 'internal', 'timeout', 'contract_mismatch', 'provider')),
  error_detail       text,                                                         -- 運営者にだけ見せる (画面は error_kind だけ)
  outputs            jsonb,                                                        -- AnalysisOutputManifest (成果物のキー・sha256・版・件数)
  duration_sec       integer CHECK (duration_sec IS NULL OR duration_sec >= 0),
  gpu_sec            integer CHECK (gpu_sec IS NULL OR gpu_sec >= 0),
  cost_estimate      numeric(10, 2),                                               -- 円。gpu_sec × 単価 (runtimeConfig)。利用者には出さない (REQ-303)
  created_by         text NOT NULL,                                                -- 'video-upload' / 'serve-start-assist' / 'user:<uid>' / 'operator:<uid>'
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  CHECK ((status IN ('done', 'failed')) = (finished_at IS NOT NULL)),
  CHECK (status <> 'failed' OR error_kind IS NOT NULL),
  CHECK (status <> 'running' OR started_at IS NOT NULL)
);

-- 🔵 二重実行の防止 (REQ-102): 同じ動画・同じ段で待機中/実行中は 1 件
CREATE UNIQUE INDEX uq_analysis_jobs_active ON analysis_jobs (match_video_id, stage) WHERE status IN ('queued', 'running');
CREATE INDEX idx_analysis_jobs_match ON analysis_jobs (match_id, created_at DESC);
CREATE INDEX idx_analysis_jobs_running_deadline ON analysis_jobs (deadline_at) WHERE status = 'running';

-- ========================================
-- 🔵 追記のみの履歴 (REQ-101 の再実行、REQ-301 の通知、NFR-302)
-- ========================================
CREATE TABLE analysis_job_events (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id      uuid NOT NULL REFERENCES analysis_jobs(id) ON DELETE CASCADE,
  match_id    uuid NOT NULL REFERENCES matches(id) ON DELETE CASCADE,            -- 試合一覧から RLS で読むための非正規化
  kind        text NOT NULL CHECK (kind IN ('queued', 'started', 'output_received', 'imported', 'done', 'failed', 'timeout', 'cancelled', 'retried')),
  actor       text NOT NULL,                                                       -- 'video-upload' / 'worker' / 'sweep' / 'user:<uid>' / 'operator:<uid>'
  payload     jsonb,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_analysis_job_events_match ON analysis_job_events (match_id, created_at DESC);
-- 進捗 (progress) はイベントにしない: analysis_jobs.progress_ms の更新だけ 🟡

-- ========================================
-- 🔵 RLS: メンバーは読める。書くのはサーバー (service role) と SQL 関数だけ (NFR-101 / 102)
-- ========================================
ALTER TABLE analysis_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE analysis_job_events ENABLE ROW LEVEL SECURITY;
CREATE POLICY "analysis_jobs_select" ON analysis_jobs FOR SELECT
  USING (EXISTS (SELECT 1 FROM matches m WHERE m.id = analysis_jobs.match_id AND is_member_of(m.group_id)));
CREATE POLICY "analysis_job_events_select" ON analysis_job_events FOR SELECT
  USING (EXISTS (SELECT 1 FROM matches m WHERE m.id = analysis_job_events.match_id AND is_member_of(m.group_id)));
-- INSERT / UPDATE / DELETE のポリシーは置かない = クライアントから書けない
-- 列 error_detail / cost_estimate / gpu_sec は RLS では隠せない。利用者の画面は出さない (REQ-303)。隠す必要が出たらビューに分ける 🟡

-- ========================================
-- 🔵 状態遷移は 1 か所 (ADR-010 追補の条件 4: SQL 関数 + RLS の二重の守り)
--   service role 専用。許す遷移: queued → running | failed、running → done | failed。他は例外
-- ========================================
CREATE OR REPLACE FUNCTION analysis_job_transition(
  p_job_id uuid,
  p_to text,
  p_actor text,
  p_payload jsonb DEFAULT '{}'::jsonb
)
RETURNS analysis_jobs
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  j analysis_jobs%ROWTYPE;
BEGIN
  SELECT * INTO j FROM analysis_jobs WHERE id = p_job_id FOR UPDATE;
  IF j.id IS NULL THEN RAISE EXCEPTION 'job % not found', p_job_id; END IF;
  IF NOT ((j.status = 'queued' AND p_to IN ('running', 'failed')) OR (j.status = 'running' AND p_to IN ('done', 'failed'))) THEN
    RAISE EXCEPTION 'invalid transition % -> % (job %)', j.status, p_to, p_job_id;
  END IF;
  UPDATE analysis_jobs SET
    status = p_to,
    started_at = CASE WHEN p_to = 'running' THEN now() ELSE started_at END,
    deadline_at = CASE WHEN p_to = 'running' THEN now() + LEAST(make_interval(secs => (p_payload ->> 'duration_ms')::numeric / 1000 * 5), interval '24 hours') ELSE deadline_at END,
    provider_call_id = COALESCE(p_payload ->> 'provider_call_id', provider_call_id),
    finished_at = CASE WHEN p_to IN ('done', 'failed') THEN now() ELSE finished_at END,
    error_kind = CASE WHEN p_to = 'failed' THEN p_payload ->> 'error_kind' ELSE error_kind END,
    error_detail = CASE WHEN p_to = 'failed' THEN p_payload ->> 'error_detail' ELSE error_detail END,
    outputs = CASE WHEN p_to = 'done' THEN p_payload -> 'outputs' ELSE outputs END,
    worker_version = COALESCE(p_payload ->> 'worker_version', worker_version),
    duration_sec = COALESCE((p_payload ->> 'duration_sec')::integer, duration_sec),
    gpu_sec = COALESCE((p_payload ->> 'gpu_sec')::integer, gpu_sec),
    cost_estimate = COALESCE((p_payload ->> 'cost_estimate')::numeric, cost_estimate),
    progress_ms = CASE WHEN p_to = 'done' THEN total_ms ELSE progress_ms END,
    updated_at = now()
  WHERE id = p_job_id
  RETURNING * INTO j;
  INSERT INTO analysis_job_events (job_id, match_id, kind, actor, payload)
  VALUES (p_job_id, j.match_id, CASE p_to WHEN 'running' THEN 'started' WHEN 'done' THEN 'done' ELSE CASE WHEN p_payload ->> 'error_kind' = 'timeout' THEN 'timeout' ELSE 'failed' END END, p_actor, p_payload - 'outputs');
  RETURN j;
END;
$$;
REVOKE ALL ON FUNCTION analysis_job_transition(uuid, text, text, jsonb) FROM PUBLIC, authenticated, anon;
GRANT EXECUTE ON FUNCTION analysis_job_transition(uuid, text, text, jsonb) TO service_role;

-- 🔵 進捗の更新 (REQ-202)。running のときだけ。単調増加
CREATE OR REPLACE FUNCTION analysis_job_progress(p_job_id uuid, p_processed_ms integer)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  UPDATE analysis_jobs SET progress_ms = GREATEST(progress_ms, LEAST(p_processed_ms, total_ms)), updated_at = now()
  WHERE id = p_job_id AND status = 'running';
$$;
REVOKE ALL ON FUNCTION analysis_job_progress(uuid, integer) FROM PUBLIC, authenticated, anon;
GRANT EXECUTE ON FUNCTION analysis_job_progress(uuid, integer) TO service_role;

-- 🔵 時間切れの掃除 (REQ-106 / EDGE-201): running で deadline を過ぎたものを failed(timeout) に。戻り値は落としたジョブ (基盤の停止に使う)
CREATE OR REPLACE FUNCTION analysis_jobs_sweep_timeouts()
RETURNS SETOF analysis_jobs LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE r analysis_jobs%ROWTYPE;
BEGIN
  FOR r IN SELECT * FROM analysis_jobs WHERE status = 'running' AND deadline_at < now() LOOP
    RETURN NEXT analysis_job_transition(r.id, 'failed', 'sweep', jsonb_build_object('error_kind', 'timeout', 'error_detail', 'deadline ' || r.deadline_at));
  END LOOP;
END;
$$;
REVOKE ALL ON FUNCTION analysis_jobs_sweep_timeouts() FROM PUBLIC, authenticated, anon;
GRANT EXECUTE ON FUNCTION analysis_jobs_sweep_timeouts() TO service_role;

-- ========================================
-- 🔵 動画分析数 (REQ-006 / 201): 完了 (done) だけ数える。失敗は数えない。Group × 月 × 段
-- ========================================
CREATE OR REPLACE VIEW analysis_usage
WITH (security_invoker = true) AS
SELECT m.group_id, j.stage, date_trunc('month', j.finished_at) AS month, count(*) AS done_count,
       sum(j.gpu_sec) AS gpu_sec, sum(j.cost_estimate) AS cost_estimate
FROM analysis_jobs j JOIN matches m ON m.id = j.match_id
WHERE j.status = 'done'
GROUP BY m.group_id, j.stage, date_trunc('month', j.finished_at);
-- security_invoker なので利用者は自 Group 分だけ (RLS)。service role は全件 (運営者の一覧 NFR-302)

-- ========================================
-- 🔵 updated_at
-- ========================================
CREATE TRIGGER trg_analysis_jobs_updated_at BEFORE UPDATE ON analysis_jobs
  FOR EACH ROW EXECUTE FUNCTION update_updated_at(); -- 既存の共通トリガ関数 (20260519060000_initial_schema.sql)
