-- ========================================
-- ai-draft-loop additive migration: ショット候補 (shot_candidate) と anchor (A3 #102、改訂 2026-12-08)
-- ========================================
--
-- 作成日: 2026-12-08
-- 関連設計: docs/design/ai-draft-loop/architecture.md §取り込み、draft-json-v1.md §2
-- 関連要件: REQ-007 / REQ-008 (改訂 2026-12-08: 取り込みは現在の値を書かない。shots の行は人の確定で作る)、REQ-026 (写し)
--
-- 作者決定 2026-12-08: 「ショットの行もラリーと同じく、人が確定してから作る」。
-- 取り込みは、まだ行の無いショットの予測を target_type = 'shot_candidate' として置く。対象の宛先 (どのラリーの何打目か) は
-- anchor に持つ。ラリー単位の一括確認 (confirm_rally_drafts、ADL-2) が shots の行を作り、候補の予測を新しい shot に写す
-- (rally_candidate → rally の REQ-026 と同じ仕組み)。
--
-- 方針: additive のみ (CHECK の拡張 + 列の追加)。既存列の意味は変えない (REQ-301)

-- target_type に shot_candidate を足す (両表)
ALTER TABLE ai_predictions DROP CONSTRAINT ai_predictions_target_type_check;
ALTER TABLE ai_predictions ADD CONSTRAINT ai_predictions_target_type_check
  CHECK (target_type IN ('shot', 'rally', 'rally_candidate', 'shot_candidate'));

ALTER TABLE human_resolutions DROP CONSTRAINT human_resolutions_target_type_check;
ALTER TABLE human_resolutions ADD CONSTRAINT human_resolutions_target_type_check
  CHECK (target_type IN ('shot', 'rally', 'rally_candidate', 'shot_candidate'));

-- 候補の宛先。shot_candidate では必須: { "rally_id": uuid, "shot_number": int }
ALTER TABLE ai_predictions ADD COLUMN anchor jsonb;
ALTER TABLE ai_predictions ADD CONSTRAINT ai_predictions_anchor_check
  CHECK (
    (target_type <> 'shot_candidate' AND anchor IS NULL)
    OR (target_type = 'shot_candidate' AND anchor ? 'rally_id' AND anchor ? 'shot_number')
  );
COMMENT ON COLUMN ai_predictions.anchor IS 'shot_candidate の宛先 { rally_id, shot_number }。候補 ID (target_id) はこの 2 つから決定的に作るので、版をまたいで同じ候補を指す (REQ-008 改訂 2026-12-08)';
COMMENT ON COLUMN ai_predictions.source_prediction_id IS '候補 (rally_candidate / shot_candidate) から rally / shot へ写した予測の元 (REQ-026)';

-- 一括確認がラリーの候補を引くための索引
CREATE INDEX idx_ai_predictions_shot_candidate_rally
  ON ai_predictions (((anchor ->> 'rally_id')::uuid))
  WHERE target_type = 'shot_candidate';
