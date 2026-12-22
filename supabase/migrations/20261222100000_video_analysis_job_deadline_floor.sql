-- video-analysis-job VAJ-3e (#234): 解析ジョブの期限に下限 10 分を入れる (REQ-106 追補)。
-- 期限 = min(5 × 区間の長さ, 24 時間) だけだと、短い区間 (動作確認の数秒の動画など) で期限が数秒になり、
-- ワーカーが動画の取得と正規化を終える前に時間切れになる (inbox #229)。
-- 追記のみ: analysis_job_transition を同じ本文で置き換え、deadline_at の式に GREATEST(interval '10 minutes', …) を足す。
-- TS 側 (server/utils/analysis/start.ts の deadlineFor) も同じ式。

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
    -- 上限 = max(10 分, min(5 × 区間の長さ, 24 時間)) (REQ-106、下限は VAJ-3e)。payload.duration_ms があればそれ、無ければ total_ms
    deadline_at = CASE WHEN p_to = 'running'
      THEN now() + GREATEST(interval '10 minutes', LEAST(make_interval(secs => COALESCE((p_payload ->> 'duration_ms')::numeric, total_ms) / 1000 * 5), interval '24 hours'))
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
