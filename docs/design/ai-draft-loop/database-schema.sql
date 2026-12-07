-- ========================================
-- ai-draft-loop additive migration: 二層スキーマ (予測 / 確定)
-- ========================================
--
-- 作成日: 2026-12-06 (ADL-1、Issue #112)
-- 関連設計: architecture.md / ADR-020 §2 〜 §3
-- 関連要件: docs/spec/ai-draft-loop/requirements.md REQ-001〜005、REQ-009、REQ-019、
--           REQ-025〜027、REQ-301〜303、AC-001 / AC-029〜031
--
-- 方針:
-- - additive のみ (CREATE TABLE 2 本 + matches への ADD COLUMN)。既存列の意味は変えない (REQ-301)
-- - 予測と確定は **追記のみ**。UPDATE / DELETE のポリシーを作らない = RLS 有効テーブルでは拒否 (REQ-001 / 002 / 303)
-- - ai_predictions への INSERT は推論バッチ (service role、RLS バイパス) だけ。authenticated 向けの
--   INSERT ポリシーを作らないことで実現する (REQ-302)
-- - human_resolutions への INSERT はグループのメンバー (match → group の is_member_of) で、user_id は本人 (REQ-302)
-- - 試合の物理削除に連鎖して消える (ON DELETE CASCADE)。それ以外では消えない (REQ-303)
-- - 適用は CI 経由 (dev へ push → migrate-dev、main → migrate-prd)。型は gen-types CI が再生成
-- - 本ファイルは最終形。実際の migration は 20261206120000 (初版: user_id が FK + SET NULL) と
--   20261206130000 (user_id を FK なし NOT NULL に変更) の 2 本。初版が dev に適用済みだったため追加の migration で直した

-- ========================================
-- 🔵 ai_predictions: AI の出力 (REQ-001 / REQ-025 / REQ-026)
-- ========================================
CREATE TABLE ai_predictions (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  match_id             uuid NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  -- shot / rally は既存行、rally_candidate はラリー行がまだ無い候補 (REQ-025)、shot_candidate はショット行がまだ無い候補 (REQ-008 改訂 2026-12-08)
  target_type          text NOT NULL CHECK (target_type IN ('shot', 'rally', 'rally_candidate', 'shot_candidate')),
  -- shot.id / rally.id / 候補 ID (候補ファイルの id、無ければ batch_id と並び順から決定的に生成した uuid)
  target_id            uuid NOT NULL,
  -- 対象項目表の field 名 (start_ms / end_ms / serving_team / ... / server_slot)
  field                text NOT NULL,
  -- 値は項目ごとに型が違うため jsonb。座標は {"x":..,"y":..} の 1 項目
  value                jsonb NOT NULL,
  ai_model_version     text NOT NULL,
  -- 確信度 0〜1。null = 不明 (EDGE-003)
  score                real CHECK (score IS NULL OR (score >= 0 AND score <= 1)),
  -- 推論バッチ / 解析ジョブの識別子。同じ batch_id の再取り込みは何も足さない (REQ-006)
  batch_id             text NOT NULL,
  -- 推論に使った入力のハッシュ (推論側が計算)。同じ batch_id で中身が違えば拒否 (EDGE-004)
  input_hash           text,
  -- 写し (REQ-026): 候補の予測を新しい rally へ写したとき、元候補の予測を指す。通常は null
  source_prediction_id uuid REFERENCES ai_predictions(id),
  -- shot_candidate の宛先 { rally_id, shot_number } (他は null)。一括確認が shot 行を作る宛先 (REQ-005 / 008、migration 20261208150000)
  anchor               jsonb,
  created_at           timestamptz NOT NULL DEFAULT now(),
  -- 1 バッチの中で同じ対象・同じ項目は 1 行 (取り込みの冪等性の土台、REQ-006)
  CONSTRAINT ai_predictions_batch_target_field_key UNIQUE (batch_id, target_type, target_id, field)
);

COMMENT ON TABLE ai_predictions IS 'AI の予測 (追記のみ)。ADR-020 §2 の二層スキーマの予測側';
COMMENT ON COLUMN ai_predictions.source_prediction_id IS '候補 (rally_candidate / shot_candidate) から rally / shot へ写した予測の元 (REQ-026)';

-- 現在の値の導出 (REQ-003 / REQ-004) は「対象・項目の最新の予測」を引くので、その順で索引
CREATE INDEX idx_ai_predictions_target ON ai_predictions (target_type, target_id, field, created_at DESC);
CREATE INDEX idx_ai_predictions_match ON ai_predictions (match_id);
CREATE INDEX idx_ai_predictions_batch ON ai_predictions (batch_id);

-- ========================================
-- 🔵 human_resolutions: 人の確定 (REQ-002 / REQ-027)
-- ========================================
CREATE TABLE human_resolutions (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- 元予測。人が最初から入力した (候補の無い) 値は null
  prediction_id  uuid REFERENCES ai_predictions(id),
  match_id       uuid NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  target_type    text NOT NULL CHECK (target_type IN ('shot', 'rally', 'rally_candidate')),
  target_id      uuid NOT NULL,
  field          text NOT NULL,
  -- 却下 (rejected) のときは null。confirmed は予測と同じ値を写す (値を持つことで書き出しが単純になる)
  value          jsonb,
  kind           text NOT NULL CHECK (kind IN ('confirmed', 'corrected', 'rejected')),
  -- その項目 (またはラリー) が操作対象になってから確定までの時間。一括確認のショットは 0 (REQ-016)
  lead_time_ms   integer CHECK (lead_time_ms IS NULL OR lead_time_ms >= 0),
  -- 確定した人。auth.users への FK は張らない: 退会しても id をそのまま残す (作者決定 2026-12-06)。
  -- 正しさは INSERT 時の RLS (user_id = auth.uid()) で担保する
  user_id        uuid NOT NULL DEFAULT auth.uid(),
  created_at     timestamptz NOT NULL DEFAULT now(),
  -- rejected は値を持たない、それ以外は値を持つ (REQ-002)
  CONSTRAINT human_resolutions_value_by_kind_check CHECK (
    (kind = 'rejected' AND value IS NULL) OR (kind <> 'rejected' AND value IS NOT NULL)
  )
);

COMMENT ON TABLE human_resolutions IS '人の確定 (確認 / 訂正 / 却下、追記のみ)。ADR-020 §2 の二層スキーマの確定側';

-- 状態導出 (REQ-003) は「対象・項目の最新の確定」、作業時間 (REQ-018) は試合ごとの合計
CREATE INDEX idx_human_resolutions_target ON human_resolutions (target_type, target_id, field, created_at DESC);
CREATE INDEX idx_human_resolutions_match ON human_resolutions (match_id);
CREATE INDEX idx_human_resolutions_prediction ON human_resolutions (prediction_id);

-- ========================================
-- 🔵 matches: 評価専用の印と試合単位の下書き状態 (REQ-019 / REQ-009)
-- ========================================
ALTER TABLE matches
  -- 評価専用の試合。true の確定は学習に使わない (ADR-020 §3)。自動付与 (5 試合に 1) は取り込み側 (ADL-2)
  ADD COLUMN eval_holdout        boolean NOT NULL DEFAULT false,
  -- 下書きの状態。none = 下書き無し / imported = 取り込み済み / in_review = 確認中 / reviewed = 確認完了 (🟡 REQ-009)
  ADD COLUMN draft_status        text NOT NULL DEFAULT 'none'
    CHECK (draft_status IN ('none', 'imported', 'in_review', 'reviewed')),
  -- 採用中の予測の版 (最後に現在の値へ反映したバッチの ai_model_version)
  ADD COLUMN draft_model_version text,
  -- 最終取り込み日時
  ADD COLUMN draft_imported_at   timestamptz;

COMMENT ON COLUMN matches.eval_holdout IS '評価専用の試合 (ADR-020 §3)。true の確定は学習用書き出しから除く';
COMMENT ON COLUMN matches.draft_status IS 'AI 下書きの状態 (none / imported / in_review / reviewed)。ai-draft-loop REQ-009';

-- ========================================
-- 🔵 RLS (REQ-302 / NFR-101)
-- ========================================
ALTER TABLE ai_predictions ENABLE ROW LEVEL SECURITY;
ALTER TABLE human_resolutions ENABLE ROW LEVEL SECURITY;

-- ai_predictions: メンバーは読めるだけ。INSERT は service role (RLS バイパス) のみ = ポリシーを作らない。
-- UPDATE / DELETE もポリシー無し = 拒否 (REQ-001 追記のみ)
CREATE POLICY "ai_predictions_select" ON ai_predictions FOR SELECT
  USING (EXISTS (
    SELECT 1 FROM matches
    WHERE matches.id = ai_predictions.match_id AND is_member_of(matches.group_id)
  ));

-- human_resolutions: メンバーは読めて、自分名義で追記できる。UPDATE / DELETE はポリシー無し = 拒否 (REQ-002 追記のみ)
CREATE POLICY "human_resolutions_select" ON human_resolutions FOR SELECT
  USING (EXISTS (
    SELECT 1 FROM matches
    WHERE matches.id = human_resolutions.match_id AND is_member_of(matches.group_id)
  ));

CREATE POLICY "human_resolutions_insert" ON human_resolutions FOR INSERT
  WITH CHECK (
    user_id = auth.uid()
    AND EXISTS (
      SELECT 1 FROM matches
      WHERE matches.id = human_resolutions.match_id AND is_member_of(matches.group_id)
    )
  );
