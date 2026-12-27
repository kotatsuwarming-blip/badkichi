/**
 * ラリー確認の純関数 (slot / queue / decision) の単体テスト — SSA-2 (#117)
 * TC-003-01 / 02 (予測と検出の並記・食い違い)、TC-005-01 / 02 (得点者の導出)、TC-007-01 / 02 (input_source)、
 * TC-011-01 / 02 / 03 (判断の行)、TC-105-01 (却下は再提示しない)、TC-010-01 (取り消し後に再提示)。境界値と分岐だけ
 */
import { describe, it, expect } from 'vitest'
import { slotToTeamSide, teamSideToSlot, compareServe, expectedServe } from '~/utils/serve-assist/slot'
import { buildCandidateQueue, nextCandidate, remainingCount, type FieldStateRow, type ReviewCandidate } from '~/utils/serve-assist/queue'
import { buildResolutionItems, buildRejectItems, previousPointWinner, stateForNextRally, shotInputSource, copyValuesFor, servingTeamOnPresent } from '~/utils/serve-assist/decision'
import { createInitialState } from '~/utils/rule-engine/create-initial-state'
import type { GameState } from '~/utils/rule-engine/types'

describe('slot: スロット ⇄ チームと左右 (REQ-003)', () => {
  it('手前チームの右は画面右、奥チームの右は画面左。往復で元に戻る', () => {
    expect(slotToTeamSide('nearR', 'A')).toEqual({ team: 'A', side: 'right' })
    expect(slotToTeamSide('nearL', 'A')).toEqual({ team: 'A', side: 'left' })
    expect(slotToTeamSide('farL', 'A')).toEqual({ team: 'B', side: 'right' })
    expect(slotToTeamSide('farR', 'B')).toEqual({ team: 'A', side: 'left' })
    for (const slot of ['nearL', 'nearR', 'farL', 'farR'] as const) {
      expect(teamSideToSlot(slotToTeamSide(slot, 'B'), 'B')).toBe(slot)
    }
  })

  it('compareServe: チーム違い → team、左右だけ違い → side、一致 → none', () => {
    expect(compareServe({ team: 'A', side: 'right' }, { team: 'B', side: 'right' })).toBe('team')
    expect(compareServe({ team: 'A', side: 'right' }, { team: 'A', side: 'left' })).toBe('side')
    expect(compareServe({ team: 'A', side: 'right' }, { team: 'A', side: 'right' })).toBe('none')
  })
})

const row = (id: string, field: 'start_ms' | 'server_slot', state: string, value: unknown, pid = `${id}-${field}`): FieldStateRow =>
  ({ target_type: 'rally_candidate', target_id: id, field, state, prediction_id: pid, predicted_value: value, score: 0.9 })
const cand = (id: string, ms: number, slot: string, state = 'draft') => [row(id, 'start_ms', state, ms), row(id, 'server_slot', state, { top: slot, candidates: [] })]

describe('queue: 候補の列 (REQ-002 / 105 / 010)', () => {
  const states = [
    ...cand('c1', 10_000, 'nearR', 'confirmed'),
    ...cand('c2', 25_000, 'farL'),
    ...cand('c3', 40_000, 'nearL', 'rejected'),
    ...cand('c4', 55_000, 'farR'),
    ...cand('c5', 70_000, 'nearR', 'confirmed') // 写し先の rally が消えている → open (取り消し後)
  ]
  const meta = [{ id: 'c4', index: 3, t_ms: 55_000, tier: 'low' as const, score: 0.4, end_hint_ms: 60_000 }]
  const copies = [{ sourcePredictionId: 'c1-start_ms', rallyId: 'r1' }, { sourcePredictionId: 'c5-start_ms', rallyId: 'r-deleted' }]

  it('時刻順。状態は draft → open、却下 → rejected、確定で写し先が生きていれば confirmed、消えていれば open', () => {
    const q = buildCandidateQueue({ states, meta, copies, liveRallyIds: ['r1'] })
    expect(q.map(c => [c.id, c.status, c.tier])).toEqual([
      ['c1', 'confirmed', 'normal'], ['c2', 'open', 'normal'], ['c3', 'rejected', 'normal'], ['c4', 'open', 'low'], ['c5', 'open', 'normal']
    ])
    expect(q[0]!.rallyId).toBe('r1')
    expect(q[1]).toMatchObject({ slot: 'farL', startMs: 25_000, startPredictionId: 'c2-start_ms', slotPredictionId: 'c2-server_slot' })
    expect(q[3]!.endHintMs).toBe(60_000)
    // 付帯情報が無い候補 (ranked でない値も) は normal
    expect(buildCandidateQueue({ states: [row('x', 'start_ms', 'draft', 1), row('x', 'server_slot', 'draft', 'nearL')], meta: null, copies: [], liveRallyIds: [] })[0]).toMatchObject({ slot: 'nearL', tier: 'normal' })
  })

  it('次の候補は通常・open・直前の確定より後。低しきい値と却下は飛ばす。残り数も同じ条件', () => {
    const q = buildCandidateQueue({ states, meta, copies, liveRallyIds: ['r1'] })
    expect(nextCandidate(q, null)?.id).toBe('c2')
    expect(nextCandidate(q, 25_000)?.id).toBe('c5') // c3 却下、c4 low を飛ばす
    expect(nextCandidate(q, 70_000)).toBeNull()
    expect(remainingCount(q, null)).toBe(2)
  })
})

describe('decision: 得点者の導出と判断の行 (REQ-005 / 006 / 007 / 011)', () => {
  const positions = [
    { playerId: 'a1', team: 'A' as const, position: 'right' as const }, { playerId: 'a2', team: 'A' as const, position: 'left' as const },
    { playerId: 'b1', team: 'B' as const, position: 'right' as const }, { playerId: 'b2', team: 'B' as const, position: 'left' as const }
  ]
  const s0: GameState = createInitialState({ targetPoints: 21, enableDeuce: true, deucePointCap: 30, firstServingTeam: 'A' }, positions)
  const c: ReviewCandidate = { id: 'c2', startMs: 25_000, slot: 'nearL', slotRanked: null, score: 0.9, tier: 'normal', status: 'open', startPredictionId: 'p-start', slotPredictionId: 'p-slot', endHintMs: null, box: null, rallyId: null }

  it('TC-005-01: 直前ラリーが未確定なら確定したサーブ側が得点者になり、状態が進む (A が取れば A 1-0、左から同じサーバー)', () => {
    const prev = { isLet: false, pointWinner: null }
    expect(previousPointWinner(prev, 'A')).toBe('A')
    const s1 = stateForNextRally(s0, prev, 'A')
    expect(s1.score).toEqual({ teamA: 1, teamB: 0 })
    expect(s1).toMatchObject({ servingTeam: 'A', serverPosition: 'left', server: 'a1' })
    // TC-005-02: B に切り替えれば B 0-1、B の左 (奇数) の選手
    const s1b = stateForNextRally(s0, prev, 'B')
    expect(s1b.score).toEqual({ teamA: 0, teamB: 1 })
    expect(s1b).toMatchObject({ servingTeam: 'B', serverPosition: 'left', server: 'b2' })
  })

  it('セットの最初 (直前なし)、レット、確定済みは得点者を書かず状態もそのまま (REQ-109 / 106)', () => {
    expect(previousPointWinner(null, 'A')).toBeNull()
    expect(previousPointWinner({ isLet: true, pointWinner: null }, 'A')).toBeNull()
    expect(previousPointWinner({ isLet: false, pointWinner: 'B' }, 'A')).toBeNull()
    expect(stateForNextRally(s0, null, 'B')).toBe(s0)
  })

  it('TC-007-01 / 02: 1 打目の input_source は候補の時刻そのままなら ai、動かせば manual', () => {
    expect(shotInputSource(25_000, 25_000)).toBe('ai')
    expect(shotInputSource(24_900, 25_000)).toBe('manual')
  })

  it('TC-011-01: 既定のまま確定 → 候補 2 項目と写し 3 項目がすべて confirmed、lead_time は候補の行だけ', () => {
    const items = buildResolutionItems({ candidate: c, decision: { kind: 'confirm', timeMs: 25_000, playbackMs: 25_000, servingTeam: 'A', override: false }, actual: { team: 'A', side: 'left' }, cameraNearTeam: 'A', rallyId: 'r2', copies: { startMs: 'cp1', servingTeam: 'cp2', serverPosition: 'cp3' }, leadTimeMs: 4_200 })
    expect(items).toHaveLength(5)
    expect(items.every(i => i.kind === 'confirmed')).toBe(true)
    expect(items.map(i => i.lead_time_ms)).toEqual([4_200, 4_200, 0, 0, 0])
    expect(items[1]).toMatchObject({ target_type: 'rally_candidate', field: 'server_slot', value: 'nearL', prediction_id: 'p-slot' })
    expect(items[3]).toMatchObject({ target_type: 'rally', target_id: 'r2', field: 'serving_team', value: 'A', prediction_id: 'cp2' })
  })

  it('TC-011-02 / EDGE-003: サーブ側を切り替え、時刻を動かすと該当の行だけ corrected (元予測を参照し新しい値つき)', () => {
    const items = buildResolutionItems({ candidate: c, decision: { kind: 'confirm', timeMs: 24_000, playbackMs: 21_000, servingTeam: 'B', override: false }, actual: { team: 'B', side: 'left' }, cameraNearTeam: 'A', rallyId: 'r2', copies: { startMs: 'cp1', servingTeam: 'cp2', serverPosition: 'cp3' }, leadTimeMs: 1 })
    expect(items.map(i => [i.field, i.kind, i.value])).toEqual([
      ['start_ms', 'corrected', 24_000],
      ['server_slot', 'corrected', 'farR'], // B の左 = 奥の画面右
      ['start_ms', 'corrected', 21_000], // rally は再生時刻 (修正量 −3 秒)
      ['serving_team', 'corrected', 'B'],
      ['server_position', 'confirmed', 'left']
    ])
  })

  it('TC-011-03: 却下は候補の 2 項目に rejected (value null)。写しの値は検出のスロットを rally の語彙に', () => {
    const items = buildRejectItems(c, 900)
    expect(items.map(i => [i.field, i.kind, i.value, i.lead_time_ms])).toEqual([['start_ms', 'rejected', null, 900], ['server_slot', 'rejected', null, 900]])
    expect(copyValuesFor(c, 'A', null)).toEqual({ startMs: 25_000, servingTeam: 'A', serverPosition: 'left' })
    expect(copyValuesFor(c, 'A', -3_000).startMs).toBe(22_000)
    expect(expectedServe(s0)).toEqual({ team: 'A', side: 'right' })
  })
})

describe('servingTeamOnPresent: 提示時のサーブ側 (SSA-12 #294)', () => {
  it('同じ候補に留まる操作 (手動追加・疑いの開閉・固定解除) のあとは人が選んだサーブ側のまま', () => {
    expect(servingTeamOnPresent({ sameCandidate: true, chosen: 'B', detected: 'A', stateTeam: 'A', canChoose: true })).toBe('B')
  })

  it('次の候補に進んだら検出チーム。検出が無ければ状態のサーブ側', () => {
    expect(servingTeamOnPresent({ sameCandidate: false, chosen: 'B', detected: 'A', stateTeam: 'B', canChoose: true })).toBe('A')
    expect(servingTeamOnPresent({ sameCandidate: false, chosen: null, detected: null, stateTeam: 'B', canChoose: true })).toBe('B')
  })

  it('直前のラリーの得点者が決まっていて選べないときは、同じ候補でも状態のサーブ側', () => {
    expect(servingTeamOnPresent({ sameCandidate: true, chosen: 'B', detected: 'B', stateTeam: 'A', canChoose: false })).toBe('A')
  })
})
