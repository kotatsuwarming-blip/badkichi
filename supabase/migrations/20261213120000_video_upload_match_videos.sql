-- ========================================
-- video-upload VU-2 (#130): 原本の台帳 match_videos、保持の理由 match_video_holds、監査ログ match_video_events、
-- 保持の理由の SQL 関数 (service role 専用)、削除記録、RLS、eval の自動付与
-- 設計: docs/design/video-upload/database-schema.sql (VU-1 #128、2026-12-08) を転写。差分は末尾の「設計からの差分」
-- 根拠: docs/spec/video-upload/requirements.md REQ-001〜011 / 101〜108 / 401〜402、NFR-101〜103、EDGE-101 / 103
-- additive のみ。既存マイグレーションは未改変
-- ========================================

-- ---------- 台帳 🔵 ----------
CREATE TABLE match_videos (
  id                            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  match_id                      uuid NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  -- オブジェクトのキー = DVC 3 のキャッシュ配置 files/md5/<2 桁>/<30 桁> (内容ハッシュ。同じ中身は 1 つ)
  storage_key                   text NOT NULL,
  content_md5                   text NOT NULL CHECK (content_md5 ~ '^[0-9a-f]{32}$'),
  size_bytes                    bigint NOT NULL CHECK (size_bytes > 0),
  -- メタデータ (ブラウザが読む。REQ-004)
  duration_ms                   integer NOT NULL CHECK (duration_ms > 0),
  fps                           real NOT NULL CHECK (fps > 0),
  width                         integer NOT NULL,
  height                        integer NOT NULL,
  rotation                      smallint NOT NULL DEFAULT 0 CHECK (rotation IN (0, 90, 180, 270)),
  format                        text NOT NULL CHECK (format IN ('mp4', 'mov', 'webm')),
  codec                         text,
  file_name                     text,
  -- 試合区間 (REQ-006)。first_serve_ms は ready の条件
  first_serve_ms                integer CHECK (first_serve_ms IS NULL OR first_serve_ms >= 0),
  match_end_ms                  integer CHECK (match_end_ms IS NULL OR match_end_ms > COALESCE(first_serve_ms, -1)),
  -- コート 4 隅 (REQ-005 / EDGE-002)。原本のピクセル座標。{ frame_ms, points: [{x,y} x4], out_of_frame: [bool x4] }
  court_corners                 jsonb,
  -- 同意 (REQ-002)。consent_terms: { version, upload, analyze, delete_after_input, learning_opt_in }
  consent_at                    timestamptz NOT NULL,
  consent_terms                 jsonb NOT NULL,
  -- 原本 (映像) の学習利用 (REQ-009 / REQ-108)。既定オン
  learning_consent_at           timestamptz,
  learning_consent_revoked_at   timestamptz,
  -- DVC 登録 (REQ-105)。badkichi-ai が video_register_dvc で書く。登録済みは物理削除しない
  dvc_registered_at             timestamptz,
  dvc_version                   text,
  -- 状態 (REQ-007)。ready の判定はサーバーの evaluateReady (VU-4)
  status                        text NOT NULL DEFAULT 'uploading'
    CHECK (status IN ('uploading', 'uploaded', 'ready', 'deleted')),
  -- 再開可能アップロード (S3 マルチパート、REQ-003 / 101 / 102)
  upload_id                     text,
  upload_part_size              integer,
  upload_expires_at             timestamptz,
  -- 削除予定と削除記録 (REQ-010 / 103 / 104 / 107 / 402)
  delete_scheduled_at           timestamptz,
  deleted_at                    timestamptz,
  delete_reason                 text CHECK (delete_reason IS NULL OR delete_reason IN
                                  ('no_hold', 'stale', 'user_request', 'replaced', 'upload_expired', 'group_deleted')),
  deleted_by                    text,
  created_at                    timestamptz NOT NULL DEFAULT now(),
  updated_at                    timestamptz NOT NULL DEFAULT now(),
  CHECK (status <> 'ready' OR (court_corners IS NOT NULL AND first_serve_ms IS NOT NULL)),
  CHECK ((status = 'deleted') = (deleted_at IS NOT NULL)),
  CHECK (status <> 'deleted' OR (delete_reason IS NOT NULL AND deleted_by IS NOT NULL))
);
COMMENT ON TABLE match_videos IS '解析専用にアップロードした動画の原本の台帳 (video-upload)。再生は YouTube のまま (ADR-020 §6)';
COMMENT ON COLUMN match_videos.storage_key IS 'S3 互換バケットのキー。DVC 3 のキャッシュ配置 files/md5/xx/yyyy… と同じ (登録 = .dvc に md5 を書くだけ)';
COMMENT ON COLUMN match_videos.court_corners IS '原本のピクセル座標の 4 隅。video-tap-annotation の校正 (YouTube 再生面の正規化座標) とは座標系が違う';

-- 有効な原本は試合に 1 つ (REQ-001 / REQ-107)
CREATE UNIQUE INDEX match_videos_match_live_key ON match_videos (match_id) WHERE deleted_at IS NULL;
-- 同じキーの参照数 (物理削除の判定)
CREATE INDEX idx_match_videos_storage_key ON match_videos (storage_key);
CREATE INDEX idx_match_videos_delete_scheduled ON match_videos (delete_scheduled_at) WHERE delete_scheduled_at IS NOT NULL;
CREATE TRIGGER trg_match_videos_updated_at BEFORE UPDATE ON match_videos FOR EACH ROW EXECUTE FUNCTION update_updated_at();

-- ---------- 保持の理由 (履歴つき) 🔵 REQ-008 ----------
CREATE TABLE match_video_holds (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  match_video_id  uuid NOT NULL REFERENCES match_videos(id) ON DELETE CASCADE,
  kind            text NOT NULL CHECK (kind IN ('correction', 'learning', 'eval')),
  set_at          timestamptz NOT NULL DEFAULT now(),
  set_by          text NOT NULL,          -- 'video-upload' / 'ai-draft-loop' / 'serve-start-assist' / 'user:<uid>' / 'operator'
  cleared_at      timestamptz,
  cleared_by      text,
  note            text
);
COMMENT ON TABLE match_video_holds IS '原本を残す理由。cleared_at IS NULL が有効。全部無くなり DVC 未登録なら猶予後に削除 (REQ-103)';
CREATE UNIQUE INDEX match_video_holds_active_key ON match_video_holds (match_video_id, kind) WHERE cleared_at IS NULL;
CREATE INDEX idx_match_video_holds_video ON match_video_holds (match_video_id);

-- ---------- 監査ログ (追記のみ) 🔵 REQ-402 ----------
CREATE TABLE match_video_events (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  match_video_id  uuid NOT NULL REFERENCES match_videos(id) ON DELETE CASCADE,
  kind            text NOT NULL CHECK (kind IN ('uploaded', 'ready', 'hold_set', 'hold_cleared', 'delete_scheduled',
                    'delete_cancelled', 'deleted', 'consent', 'learning_revoked', 'dvc_registered', 'dvc_orphaned', 'replaced')),
  actor           text NOT NULL,
  payload         jsonb,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_match_video_events_video ON match_video_events (match_video_id, created_at DESC);

-- ---------- RLS 🔵 NFR-101 / NFR-103 ----------
-- SELECT はメンバー。INSERT / UPDATE / DELETE のポリシーは置かない (= クライアントから書けない。書くのは service role と SQL 関数)
ALTER TABLE match_videos ENABLE ROW LEVEL SECURITY;
ALTER TABLE match_video_holds ENABLE ROW LEVEL SECURITY;
ALTER TABLE match_video_events ENABLE ROW LEVEL SECURITY;
CREATE POLICY "match_videos_select" ON match_videos FOR SELECT
  USING (EXISTS (SELECT 1 FROM matches m WHERE m.id = match_videos.match_id AND is_member_of(m.group_id)));
CREATE POLICY "match_video_holds_select" ON match_video_holds FOR SELECT
  USING (EXISTS (SELECT 1 FROM match_videos v JOIN matches m ON m.id = v.match_id
                 WHERE v.id = match_video_holds.match_video_id AND is_member_of(m.group_id)));
CREATE POLICY "match_video_events_select" ON match_video_events FOR SELECT
  USING (EXISTS (SELECT 1 FROM match_videos v JOIN matches m ON m.id = v.match_id
                 WHERE v.id = match_video_events.match_video_id AND is_member_of(m.group_id)));

-- ---------- 保持の理由の関数 (service role 専用) 🔵 REQ-008 / 103 / 105 ----------
CREATE OR REPLACE FUNCTION video_add_hold(p_match_video_id uuid, p_kind text, p_by text, p_note text DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path = public AS $$
DECLARE
  v_inserted boolean;
  v_cancelled boolean;
BEGIN
  INSERT INTO match_video_holds (match_video_id, kind, set_by, note)
  VALUES (p_match_video_id, p_kind, p_by, p_note)
  ON CONFLICT DO NOTHING;  -- 有効な同じ kind があれば何もしない (部分一意索引)
  v_inserted := FOUND;
  -- 猶予中なら削除予定を取り消す (EDGE-101)
  UPDATE match_videos SET delete_scheduled_at = NULL
  WHERE id = p_match_video_id AND delete_scheduled_at IS NOT NULL AND deleted_at IS NULL;
  v_cancelled := FOUND;
  IF v_inserted THEN
    INSERT INTO match_video_events (match_video_id, kind, actor, payload)
    VALUES (p_match_video_id, 'hold_set', p_by, jsonb_build_object('kind', p_kind, 'note', p_note));
  END IF;
  IF v_cancelled THEN
    INSERT INTO match_video_events (match_video_id, kind, actor, payload)
    VALUES (p_match_video_id, 'delete_cancelled', p_by, jsonb_build_object('kind', p_kind));
  END IF;
END; $$;

CREATE OR REPLACE FUNCTION video_clear_hold(p_match_video_id uuid, p_kind text, p_by text, p_note text DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path = public AS $$
DECLARE
  v_active integer;
  v_dvc timestamptz;
  v_grace interval := interval '7 days';  -- 🟡 runtimeConfig video.graceDays と揃える
BEGIN
  UPDATE match_video_holds SET cleared_at = now(), cleared_by = p_by, note = COALESCE(p_note, note)
  WHERE match_video_id = p_match_video_id AND kind = p_kind AND cleared_at IS NULL;
  IF NOT FOUND THEN RETURN; END IF;  -- 付いていない理由を外しても何も起きない (冪等)
  INSERT INTO match_video_events (match_video_id, kind, actor, payload)
  VALUES (p_match_video_id, 'hold_cleared', p_by, jsonb_build_object('kind', p_kind, 'note', p_note));
  SELECT COUNT(*) INTO v_active FROM match_video_holds WHERE match_video_id = p_match_video_id AND cleared_at IS NULL;
  SELECT dvc_registered_at INTO v_dvc FROM match_videos WHERE id = p_match_video_id;
  IF v_active = 0 AND v_dvc IS NULL THEN
    UPDATE match_videos SET delete_scheduled_at = now() + v_grace WHERE id = p_match_video_id AND deleted_at IS NULL;
    INSERT INTO match_video_events (match_video_id, kind, actor, payload)
    VALUES (p_match_video_id, 'delete_scheduled', p_by, jsonb_build_object('at', now() + v_grace));
  END IF;
END; $$;

CREATE OR REPLACE FUNCTION video_register_dvc(p_match_video_id uuid, p_version text)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path = public AS $$
BEGIN
  UPDATE match_videos SET dvc_registered_at = now(), dvc_version = p_version, delete_scheduled_at = NULL
  WHERE id = p_match_video_id;
  INSERT INTO match_video_events (match_video_id, kind, actor, payload)
  VALUES (p_match_video_id, 'dvc_registered', 'badkichi-ai', jsonb_build_object('version', p_version));
  PERFORM video_clear_hold(p_match_video_id, 'learning', 'badkichi-ai', 'registered ' || p_version);  -- REQ-105
END; $$;

-- 削除記録 (REQ-010 / 103 / 104 / 107 / 402)。オブジェクトの削除はサーバーが行い、その後にこれを呼ぶ (台帳が真)
CREATE OR REPLACE FUNCTION video_mark_deleted(p_match_video_id uuid, p_reason text, p_by text)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path = public AS $$
DECLARE v_dvc timestamptz;
BEGIN
  UPDATE match_videos
  SET status = 'deleted', deleted_at = now(), delete_reason = p_reason, deleted_by = p_by,
      delete_scheduled_at = NULL, upload_id = NULL
  WHERE id = p_match_video_id AND deleted_at IS NULL
  RETURNING dvc_registered_at INTO v_dvc;
  IF NOT FOUND THEN RETURN; END IF;
  INSERT INTO match_video_events (match_video_id, kind, actor, payload)
  VALUES (p_match_video_id, 'deleted', p_by, jsonb_build_object('reason', p_reason));
  -- DVC 登録済みを利用者の要求で消した → 運営者が版を直す (REQ-010 / 108、作者承認 2026-12-13: 利用者の削除を優先)
  IF v_dvc IS NOT NULL THEN
    INSERT INTO match_video_events (match_video_id, kind, actor, payload)
    VALUES (p_match_video_id, 'dvc_orphaned', p_by, jsonb_build_object('reason', p_reason));
  END IF;
END; $$;

-- 物理削除の候補 (purge が呼ぶ)。理由つき 🔵 REQ-102 / 103 / 104 / EDGE-103
CREATE OR REPLACE FUNCTION video_delete_candidates()
RETURNS TABLE (match_video_id uuid, reason text)
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public AS $$
  -- (a) 猶予を過ぎた
  SELECT v.id, 'no_hold'::text FROM match_videos v
  WHERE v.deleted_at IS NULL AND v.dvc_registered_at IS NULL AND v.delete_scheduled_at <= now()
  UNION ALL
  -- (b) 放置 90 日 (correction だけ、eval 無し、DVC 未登録、最後の確定から 90 日) 🟡 staleDays
  SELECT v.id, 'stale'::text FROM match_videos v
  WHERE v.deleted_at IS NULL AND v.dvc_registered_at IS NULL AND v.status = 'ready'
    AND EXISTS (SELECT 1 FROM match_video_holds h WHERE h.match_video_id = v.id AND h.kind = 'correction' AND h.cleared_at IS NULL)
    AND NOT EXISTS (SELECT 1 FROM match_video_holds h WHERE h.match_video_id = v.id AND h.kind = 'eval' AND h.cleared_at IS NULL)
    AND COALESCE((SELECT MAX(r.created_at) FROM human_resolutions r WHERE r.match_id = v.match_id), v.created_at) < now() - interval '90 days'
  UNION ALL
  -- (c) 完了しないアップロード (REQ-102)
  SELECT v.id, 'upload_expired'::text FROM match_videos v
  WHERE v.deleted_at IS NULL AND v.status = 'uploading' AND v.upload_expires_at < now()
  UNION ALL
  -- (d) Group が削除済みで DVC 未登録 (EDGE-103)
  SELECT v.id, 'group_deleted'::text FROM match_videos v JOIN matches m ON m.id = v.match_id JOIN groups g ON g.id = m.group_id
  WHERE v.deleted_at IS NULL AND v.dvc_registered_at IS NULL AND g.deleted_at IS NOT NULL;
$$;

-- 運営者向け: Group ごとの保管量と hold の内訳 🟡 REQ-302
CREATE OR REPLACE FUNCTION video_storage_usage(p_group_id uuid DEFAULT NULL)
RETURNS TABLE (group_id uuid, videos integer, total_bytes bigint, holds jsonb)
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = public AS $$
  SELECT m.group_id, COUNT(*)::integer, SUM(v.size_bytes)::bigint,
         COALESCE((SELECT jsonb_object_agg(x.kind, x.n) FROM (
                     SELECT h.kind, COUNT(*) AS n
                     FROM match_video_holds h JOIN match_videos v2 ON v2.id = h.match_video_id JOIN matches m2 ON m2.id = v2.match_id
                     WHERE m2.group_id = m.group_id AND h.cleared_at IS NULL AND v2.deleted_at IS NULL
                     GROUP BY h.kind) x), '{}'::jsonb)
  FROM match_videos v JOIN matches m ON m.id = v.match_id
  WHERE v.deleted_at IS NULL AND (p_group_id IS NULL OR m.group_id = p_group_id)
  GROUP BY m.group_id;
$$;

-- hold と登録と削除記録の関数は service role だけ (NFR-103)。使用量はメンバーも (RLS で自 Group に絞られる)
REVOKE ALL ON FUNCTION video_add_hold(uuid, text, text, text) FROM PUBLIC, authenticated, anon;
REVOKE ALL ON FUNCTION video_clear_hold(uuid, text, text, text) FROM PUBLIC, authenticated, anon;
REVOKE ALL ON FUNCTION video_register_dvc(uuid, text) FROM PUBLIC, authenticated, anon;
REVOKE ALL ON FUNCTION video_mark_deleted(uuid, text, text) FROM PUBLIC, authenticated, anon;
REVOKE ALL ON FUNCTION video_delete_candidates() FROM PUBLIC, authenticated, anon;
GRANT EXECUTE ON FUNCTION video_add_hold(uuid, text, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION video_clear_hold(uuid, text, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION video_register_dvc(uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION video_mark_deleted(uuid, text, text) TO service_role;
GRANT EXECUTE ON FUNCTION video_delete_candidates() TO service_role;
GRANT EXECUTE ON FUNCTION video_storage_usage(uuid) TO authenticated, service_role;

-- ---------- eval の自動付与 🔵 REQ-106 ----------
-- matches.eval_holdout が true になったら、有効な原本に eval を付ける。学習同意が無ければ例外
CREATE OR REPLACE FUNCTION trg_match_videos_eval_hold() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v record;
BEGIN
  IF NEW.eval_holdout AND NOT COALESCE(OLD.eval_holdout, false) THEN
    FOR v IN SELECT id, learning_consent_at, learning_consent_revoked_at FROM match_videos WHERE match_id = NEW.id AND deleted_at IS NULL LOOP
      IF v.learning_consent_at IS NULL OR v.learning_consent_revoked_at IS NOT NULL THEN
        RAISE EXCEPTION 'eval_holdout requires learning consent (video-upload REQ-106)';
      END IF;
      PERFORM video_add_hold(v.id, 'eval', 'ai-draft-loop', 'matches.eval_holdout');
    END LOOP;
  END IF;
  RETURN NEW;
END; $$;
CREATE TRIGGER trg_matches_eval_hold AFTER UPDATE OF eval_holdout ON matches
  FOR EACH ROW EXECUTE FUNCTION trg_match_videos_eval_hold();

-- ========================================
-- 設計 (docs/design/video-upload/database-schema.sql) からの差分 (2026-12-13、VU-2)
-- - match_videos.match_id に ON DELETE CASCADE (試合の物理削除 = テストの片付けで原本の行も消す。製品は論理削除なので影響なし)
-- - status = deleted のとき delete_reason / deleted_by を必須に (REQ-402 の記録漏れを DB で防ぐ)
-- - video_mark_deleted を追加 (削除記録を SQL 関数に閉じる。ADR-010 追補の条件 4: サーバーのバグで記録が抜けない)
-- - video_add_hold: 新しく付いたときだけ hold_set、削除予定を取り消したときは delete_cancelled のイベント
-- - video_clear_hold: 付いていない理由を外しても何も起きない (冪等)
-- - 関数の GRANT を service_role に明示 (anon からも REVOKE)
-- - video_storage_usage: SUM(DISTINCT size_bytes) は同じ大きさの原本を 1 本に数えてしまうので、Group ごとの合計と hold の内訳を別の集計に
-- ========================================
