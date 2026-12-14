-- ========================================
-- video-analysis-job VAJ-2 (#137): 解析ジョブの台帳 analysis_jobs、追記のみの履歴 analysis_job_events、RLS、
-- 状態遷移・進捗・時間切れの SQL 関数 (service role 専用)、ジョブ作成 (二重実行の防止)、動画分析数のビュー
-- 設計: docs/design/video-analysis-job/database-schema.sql (VAJ-1 #129、2026-12-13) を転写。差分は末尾の「設計からの差分」
-- 根拠: docs/spec/video-analysis-job/requirements.md REQ-001 / 002 / 006 / 101 / 102 / 106 / 303、NFR-101 / 102 / 301 / 302、EDGE-201
-- 前提: match_videos (20261213120000_video_upload_match_videos.sql)。additive のみ。既存マイグレーションは未改変
-- ========================================

-- ---------- 台帳 🔵 ----------
CREATE TABLE analysis_jobs (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  match_id           uuid NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  match_video_id     uuid NOT NULL REFERENCES match_videos(id) ON DELETE RESTRICT, -- 原本の行は論理削除。ジョブは残す
  stage              text NOT NULL CHECK (stage IN ('serve', 'shots')),           -- 1 段目 / 2 段目 (REQ-107)
  status             text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'done', 'failed')),
  requested_outputs  text[] NOT NULL CHECK (requested_outputs <@ ARRAY['candidates', 'draft', 'features']::text[] AND cardinality(requested_outputs) > 0),
  -- 入力の写し (URL とトークンは含めない。再実行の材料、REQ-101)。AnalysisInputSnapshot (app/types/video-analysis-job.ts)
  input              jsonb NOT NULL,
  contract_version   integer NOT NULL DEFAULT 1,
  worker_version     text,                      -- 完了報告のワーカー版 → ai_model_version に写す (NFR-301)
  provider           text NOT NULL CHECK (provider IN ('modal', 'runpod', 'fly', 'fake')),
  provider_call_id   text,
  progress_ms        integer NOT NULL DEFAULT 0 CHECK (progress_ms >= 0),
  total_ms           integer NOT NULL CHECK (total_ms > 0),                       -- 解析する区間の長さ (進捗の分母、REQ-002)
  started_at         timestamptz,
  finished_at        timestamptz,
  deadline_at        timestamptz,                                                  -- started_at + min(5 × 区間の長さ, 24 h) (REQ-106)
  error_kind         text CHECK (error_kind IS NULL OR error_kind IN
                       ('video_unreadable', 'calibration_missing', 'internal', 'timeout', 'contract_mismatch', 'provider')),
  error_detail       text,                                                         -- 運営者にだけ見せる (画面は error_kind だけ)
  outputs            jsonb,                                                        -- AnalysisOutputManifest
  duration_sec       integer CHECK (duration_sec IS NULL OR duration_sec >= 0),
  gpu_sec            integer CHECK (gpu_sec IS NULL OR gpu_sec >= 0),
  cost_estimate      numeric(10, 2),                                               -- 円。利用者には出さない (REQ-303)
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

CREATE TRIGGER trg_analysis_jobs_updated_at BEFORE UPDATE ON analysis_jobs
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

-- ---------- 追記のみの履歴 🔵 (REQ-101 の再実行、REQ-301 の通知、NFR-302) ----------
CREATE TABLE analysis_job_events (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id      uuid NOT NULL REFERENCES analysis_jobs(id) ON DELETE CASCADE,
  match_id    uuid NOT NULL REFERENCES matches(id) ON DELETE CASCADE,            -- 試合一覧から RLS で読むための非正規化
  seq         bigint GENERATED ALWAYS AS IDENTITY,                                -- 同一トランザクション内の並びの正本 (created_at は同値になる)
  kind        text NOT NULL CHECK (kind IN ('queued', 'started', 'output_received', 'imported', 'done', 'failed', 'timeout', 'cancelled', 'retried')),
  actor       text NOT NULL,                                                       -- 'video-upload' / 'worker' / 'sweep' / 'user:<uid>' / 'operator:<uid>'
  payload     jsonb,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_analysis_job_events_match ON analysis_job_events (match_id, created_at DESC, seq DESC);
-- 進捗 (progress) はイベントにしない: analysis_jobs.progress_ms の更新だけ 🟡

-- ---------- RLS 🔵: メンバーは読める。書くのはサーバー (service role) と SQL 関数だけ (NFR-101 / 102) ----------
ALTER TABLE analysis_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE analysis_job_events ENABLE ROW LEVEL SECURITY;
CREATE POLICY "analysis_jobs_select" ON analysis_jobs FOR SELECT
  USING (EXISTS (SELECT 1 FROM matches m WHERE m.id = analysis_jobs.match_id AND is_member_of(m.group_id)));
CREATE POLICY "analysis_job_events_select" ON analysis_job_events FOR SELECT
  USING (EXISTS (SELECT 1 FROM matches m WHERE m.id = analysis_job_events.match_id AND is_member_of(m.group_id)));
-- INSERT / UPDATE / DELETE のポリシーは置かない = クライアントから書けない
-- 列 error_detail / cost_estimate / gpu_sec は RLS では隠せない。利用者の画面は出さない (REQ-303)。隠す必要が出たらビューに分ける 🟡

-- ---------- ジョブの作成 🔵 (REQ-001 / 102)。service role 専用。video-upload の ready (VU-4) と再実行 (VAJ-5) が呼ぶ ----------
-- 1 段目 (serve) は原本が ready (未削除) のときだけ。2 段目 (shots) は原本の行があればよい (特徴量の再利用で原本が消えていても動く、REQ-004)。
-- 同じ動画・同じ段で待機中/実行中があれば 'active_job_exists' (部分一意索引)
CREATE OR REPLACE FUNCTION analysis_job_create(
  p_match_video_id uuid,
  p_stage text,
  p_requested_outputs text[],
  p_input jsonb,
  p_total_ms integer,
  p_provider text,
  p_created_by text
)
RETURNS analysis_jobs
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v analysis_jobs%ROWTYPE;
  v_match_id uuid;
  v_status text;
  v_deleted timestamptz;
BEGIN
  SELECT match_id, status, deleted_at INTO v_match_id, v_status, v_deleted FROM match_videos WHERE id = p_match_video_id;
  IF v_match_id IS NULL THEN RAISE EXCEPTION 'video_missing: match_video % not found', p_match_video_id; END IF;
  IF p_stage = 'serve' AND (v_status <> 'ready' OR v_deleted IS NOT NULL) THEN
    RAISE EXCEPTION 'video_not_ready: match_video % is % (deleted_at %)', p_match_video_id, v_status, v_deleted;
  END IF;
  BEGIN
    INSERT INTO analysis_jobs (match_id, match_video_id, stage, requested_outputs, input, total_ms, provider, created_by)
    VALUES (v_match_id, p_match_video_id, p_stage, p_requested_outputs, p_input, p_total_ms, p_provider, p_created_by)
    RETURNING * INTO v;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'active_job_exists: match_video % stage % has a queued/running job', p_match_video_id, p_stage;
  END;
  INSERT INTO analysis_job_events (job_id, match_id, kind, actor, payload)
  VALUES (v.id, v_match_id, 'queued', p_created_by, jsonb_build_object('stage', p_stage, 'requested_outputs', to_jsonb(p_requested_outputs), 'total_ms', p_total_ms));
  RETURN v;
END;
$$;

-- ---------- 状態遷移は 1 か所 🔵 (ADR-010 追補の条件 4: SQL 関数 + RLS の二重の守り) ----------
-- 許す遷移: queued → running | failed、running → done | failed。他は例外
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
  v_kind text;
BEGIN
  SELECT * INTO j FROM analysis_jobs WHERE id = p_job_id FOR UPDATE;
  IF j.id IS NULL THEN RAISE EXCEPTION 'job_not_found: %', p_job_id; END IF;
  IF NOT ((j.status = 'queued' AND p_to IN ('running', 'failed')) OR (j.status = 'running' AND p_to IN ('done', 'failed'))) THEN
    RAISE EXCEPTION 'invalid_transition: % -> % (job %)', j.status, p_to, p_job_id;
  END IF;
  IF p_to = 'failed' AND COALESCE(p_payload ->> 'error_kind', '') = '' THEN
    RAISE EXCEPTION 'error_kind_required: failed needs payload.error_kind (job %)', p_job_id;
  END IF;
  UPDATE analysis_jobs SET
    status = p_to,
    started_at = CASE WHEN p_to = 'running' THEN now() ELSE started_at END,
    -- 上限 = min(5 × 区間の長さ, 24 時間) (REQ-106)。payload.duration_ms があればそれ、無ければ total_ms
    deadline_at = CASE WHEN p_to = 'running'
      THEN now() + LEAST(make_interval(secs => COALESCE((p_payload ->> 'duration_ms')::numeric, total_ms) / 1000 * 5), interval '24 hours')
      ELSE deadline_at END,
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
  v_kind := CASE p_to
    WHEN 'running' THEN 'started'
    WHEN 'done' THEN 'done'
    ELSE CASE WHEN p_payload ->> 'error_kind' = 'timeout' THEN 'timeout' ELSE 'failed' END
  END;
  INSERT INTO analysis_job_events (job_id, match_id, kind, actor, payload)
  VALUES (p_job_id, j.match_id, v_kind, p_actor, p_payload - 'outputs');
  RETURN j;
END;
$$;

-- 🔵 進捗の更新 (REQ-202)。running のときだけ。単調増加
CREATE OR REPLACE FUNCTION analysis_job_progress(p_job_id uuid, p_processed_ms integer)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  UPDATE analysis_jobs SET progress_ms = GREATEST(progress_ms, LEAST(p_processed_ms, total_ms)), updated_at = now()
  WHERE id = p_job_id AND status = 'running';
$$;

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

REVOKE ALL ON FUNCTION analysis_job_create(uuid, text, text[], jsonb, integer, text, text) FROM PUBLIC, authenticated, anon;
REVOKE ALL ON FUNCTION analysis_job_transition(uuid, text, text, jsonb) FROM PUBLIC, authenticated, anon;
REVOKE ALL ON FUNCTION analysis_job_progress(uuid, integer) FROM PUBLIC, authenticated, anon;
REVOKE ALL ON FUNCTION analysis_jobs_sweep_timeouts() FROM PUBLIC, authenticated, anon;
GRANT EXECUTE ON FUNCTION analysis_job_create(uuid, text, text[], jsonb, integer, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION analysis_job_transition(uuid, text, text, jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION analysis_job_progress(uuid, integer) TO service_role;
GRANT EXECUTE ON FUNCTION analysis_jobs_sweep_timeouts() TO service_role;

-- ---------- 動画分析数 🔵 (REQ-006 / 201): 完了 (done) だけ数える。失敗は数えない。Group × 月 × 段 ----------
CREATE OR REPLACE VIEW analysis_usage
WITH (security_invoker = true) AS
SELECT m.group_id, j.stage, date_trunc('month', j.finished_at) AS month, count(*)::integer AS done_count,
       sum(j.gpu_sec)::integer AS gpu_sec, sum(j.cost_estimate) AS cost_estimate
FROM analysis_jobs j JOIN matches m ON m.id = j.match_id
WHERE j.status = 'done'
GROUP BY m.group_id, j.stage, date_trunc('month', j.finished_at);
-- security_invoker なので利用者は自 Group 分だけ (RLS)。service role は全件 (運営者の一覧 NFR-302)。gpu_sec / cost_estimate は画面に出さない (REQ-303)

-- ========================================
-- 設計からの差分 (VAJ-1 database-schema.sql → 本マイグレーション)
-- - analysis_job_create を追加 (設計では INSERT の記述だけ): 原本の状態の検査 (serve は ready 必須)、部分一意索引の違反を
--   'active_job_exists' の例外に読み替え、queued のイベントを同時に書く。呼ぶ側 (VU-4 の ready、再実行) が同じ経路になる
-- - analysis_job_events に seq (identity) を追加: 同一トランザクションの複数行は created_at が同値で並びが不定 (inbox #179 と同じ問題)
-- - analysis_job_transition: failed に error_kind が無ければ例外 (CHECK で落ちる前に意味の分かる文言)、deadline は payload.duration_ms が無ければ total_ms
-- - analysis_usage の count / sum を integer に (bigint → JS の number で読めるように)
-- - 候補ファイルの手動登録 (旧 REQ-302) は設計で不採用 (運営が手で入る経路は作らない。作者決定 2026-12-13) のため実装しない
-- ========================================
