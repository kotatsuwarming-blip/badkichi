/**
 * useConfirmPass 単体テスト (ADL-3 #114)。io をモックし、巡回・一括確認で次の未確認へ・訂正の 1 操作・lead_time を検証。
 * REQ-011 / 012 / 013 / 016、EDGE-005。境界値と分岐だけ。
 */
import { describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import { useConfirmPass } from '~/composables/useConfirmPass'
import type { ConfirmPassDeps, ConfirmPassIo } from '~/composables/useConfirmPass'
import type { CandidateAnchor, FieldStateRow } from '~/types/ai-draft'
import type { AnnotationCursor, AnnotationRally, AnnotationShot } from '~/types/shot-annotation'

function rally(id: string, rallyNumber: number): AnnotationRally {
  return {
    id, setId: 's1', setNumber: 1, rallyNumber, servingTeam: 'A', serverPlayerId: 'A1', receiverPlayerId: 'B1',
    pointWinner: 'A', isPointConfirmed: true, videoStartTimestampMs: rallyNumber * 10_000, endReason: null, landX: null, landY: null, outDirection: null
  }
}
function shot(id: string, rallyId: string, shotNumber: number, videoTimestampMs: number | null = 1000): AnnotationShot {
  return { id, rallyId, shotNumber, videoTimestampMs, annotatedTimestampMs: null, annotatedTimestampPrecision: null, shotType: null, hand: null, hitPlayerId: null, hitX: null, hitY: null }
}
function row(target_type: FieldStateRow['target_type'], target_id: string, field: string, over: Partial<FieldStateRow> = {}): FieldStateRow {
  return { target_type, target_id, field, state: 'draft', prediction_id: `p-${target_id}-${field}`, predicted_value: 'smash', score: 0.9, ai_model_version: 'v1', resolution_id: null, resolution_kind: null, resolved_value: null, lead_time_ms: null, ...over }
}

function setup(rowsRef: { rows: FieldStateRow[], anchors?: CandidateAnchor[] }) {
  let clock = 1_000_000
  const io: ConfirmPassIo = {
    fetchStates: vi.fn(async () => rowsRef.rows),
    fetchAnchors: vi.fn(async () => rowsRef.anchors ?? []),
    confirmRally: vi.fn(async () => 1),
    rejectRally: vi.fn(async () => 1),
    resolve: vi.fn(async () => {})
  }
  const rallies = ref([rally('r1', 1), rally('r2', 2), rally('r3', 3)])
  const shots = new Map([['r1', [shot('s1', 'r1', 1), shot('s2', 'r1', 2)]], ['r3', [shot('s9', 'r3', 1)]]])
  const cursor = ref<AnnotationCursor | null>(null)
  const deps: ConfirmPassDeps = {
    rallies,
    roster: ref([{ playerId: 'A1', name: 'a1', team: 'A' }, { playerId: 'A2', name: 'a2', team: 'A' }, { playerId: 'B1', name: 'b1', team: 'B' }, { playerId: 'B2', name: 'b2', team: 'B' }]),
    cursor,
    shotsOf: id => shots.get(id) ?? [],
    goTo: c => (cursor.value = c),
    reload: vi.fn(async () => {}),
    insertShot: vi.fn(async () => 'new'),
    deleteShot: vi.fn(async () => true),
    restoreShot: vi.fn(async () => true),
    io,
    now: () => clock
  }
  const pass = useConfirmPass(deps)
  return { pass, io, deps, cursor, shots, tick: (ms: number) => (clock += ms) }
}

describe('useConfirmPass', () => {
  it('終了時刻 (end_ms) の現在の値とループ窓の終わりは、人が合わせた videoEndTimestampMs を予測より優先する (ADL-19 #371)', async () => {
    const state = { rows: [row('rally', 'r1', 'end_ms', { predicted_value: 18_000 }), row('shot', 's1', 'shot_type')] }
    const { pass, deps } = setup(state)
    await pass.load()
    pass.start()
    const target = { targetType: 'rally' as const, targetId: 'r1', field: 'end_ms', shotNumber: null }
    expect(pass.currentValueOf(target)).toBeNull() // 列が空なら無し (予測は「予測」の列に出る)
    expect(pass.loopWindow.value?.toMs).toBe(18_000)
    deps.rallies.value = deps.rallies.value.map(r => (r.id === 'r1' ? { ...r, videoEndTimestampMs: 18_400 } : r))
    expect(pass.currentValueOf(target)).toBe(18_400)
    expect(pass.loopWindow.value?.toMs).toBe(18_400)
  })

  it('最初の未確認ラリーから始まり、一括確認で lead_time を渡して次の未確認へ移る (REQ-011 / 016)。全部確認済みなら移動だけ (EDGE-005)', async () => {
    const state = { rows: [
      row('rally', 'r1', 'end_reason', { state: 'confirmed', resolution_kind: 'confirmed' }),
      row('shot', 's1', 'shot_type'),
      row('shot', 's9', 'shot_type')
    ] }
    const { pass, io, tick, cursor } = setup(state)
    await pass.load()
    pass.start()
    expect(pass.currentRally.value?.id).toBe('r1') // r1 は s1 が未確認
    expect(pass.progress.value).toEqual({ done: 0, total: 2, nextRallyId: 'r1' })
    expect(cursor.value?.rallyId).toBe('r1')

    tick(3000)
    state.rows = state.rows.map(r => (r.target_id === 's1' ? { ...r, state: 'confirmed' as const } : r))
    await pass.confirmCurrent()
    expect(io.confirmRally).toHaveBeenCalledWith('r1', 3000, null)
    expect(pass.currentRally.value?.id).toBe('r3') // r2 は下書きが無いので飛ばす

    tick(1000)
    state.rows = state.rows.map(r => ({ ...r, state: 'confirmed' as const }))
    await pass.confirmCurrent()
    expect(io.confirmRally).toHaveBeenLastCalledWith('r3', 1000, null)
    expect(pass.progress.value.done).toBe(2)
    expect(pass.currentRally.value?.id).toBe('r3') // 次が無ければ末尾に留まる
  })

  it('1 打目の打者は一括確認の前にサーバーの corrected を書く (予測がサーバーと違うときだけ、ADL-17 #357)', async () => {
    const state = { rows: [
      row('shot', 's1', 'hit_player_id', { predicted_value: 'A2' }), // サーバーは A1
      row('shot', 's2', 'hit_player_id', { predicted_value: 'B1' })
    ] }
    const { pass, io } = setup(state)
    await pass.load()
    pass.start()
    expect(pass.targets.value.filter(t => t.shotNumber !== null).map(t => t.targetId)).toEqual(['s2']) // 1 打目は焦点に入らない
    await pass.confirmCurrent()
    expect(io.resolve).toHaveBeenCalledWith([expect.objectContaining({ target_id: 's1', field: 'hit_player_id', kind: 'corrected', value: 'A1' })])
    expect(io.confirmRally).toHaveBeenCalledWith('r1', 0, null)
    expect(vi.mocked(io.resolve).mock.invocationCallOrder[0]!).toBeLessThan(vi.mocked(io.confirmRally).mock.invocationCallOrder[0]!)
  })

  it('段 (ADL-21a #425): start は未完了の最初の段を選び、段 2 の Enter は時刻だけを渡し、[ ] で段が回る。段を選ぶと焦点は先頭へ', async () => {
    const state = { rows: [
      row('rally', 'r1', 'start_ms', { state: 'confirmed', resolution_kind: 'confirmed', predicted_value: 1000 }),
      row('shot', 's1', 'timestamp_ms', { predicted_value: 1200 }),
      row('shot', 's1', 'shot_type'),
      row('shot', 's2', 'timestamp_ms', { predicted_value: 2200 }),
      row('shot', 's2', 'hit_player_id', { predicted_value: 'B1' })
    ] }
    const { pass, io, tick } = setup(state)
    await pass.load()
    pass.start()
    expect(pass.pass.value).toBe('time') // 段 1 は確認済みなので段 2 から
    expect(pass.targets.value.map(t => `${t.shotNumber}.${t.field}`)).toEqual(['1.timestamp_ms', '2.timestamp_ms'])
    expect(pass.passUnconfirmed.value).toBe(2)
    expect(pass.progress.value).toEqual({ done: 0, total: 1, nextRallyId: 'r1' })
    tick(1500)
    await pass.confirmCurrent()
    expect(io.confirmRally).toHaveBeenCalledWith('r1', 1500, ['timestamp_ms', 'end_ms'])

    pass.focusNext()
    pass.nextPass()
    expect(pass.pass.value).toBe('type')
    expect(pass.focusIndex.value).toBe(0)
    expect(pass.targets.value.map(t => `${t.shotNumber}.${t.field}`)).toEqual(['1.shot_type']) // 打者は段 3 の焦点に入らない (REQ-040)
    await pass.confirmCurrent()
    expect(io.confirmRally).toHaveBeenLastCalledWith('r1', expect.any(Number), null) // 段 3 は全項目
    pass.nextPass()
    expect(pass.pass.value).toBe('all')
    pass.nextPass()
    expect(pass.pass.value).toBe('rally')
    pass.prevPass()
    expect(pass.pass.value).toBe('all')
  })

  it('段を先に選んでいれば start は既定の段で上書きしない (?pass=)', async () => {
    const state = { rows: [row('shot', 's1', 'shot_type')] }
    const { pass } = setup(state)
    await pass.load()
    pass.setPass('time')
    pass.start()
    expect(pass.pass.value).toBe('time')
    // s1 の球種は段 2 に入らない。予測の無い s2 は手入力の時刻の行 (manual) として段 2 に出る (ADL-22 #432)
    expect(pass.targets.value).toEqual([{ targetType: 'shot', targetId: 's2', field: 'timestamp_ms', shotNumber: 2 }])
  })

  it('A (addShotAt): 候補が残っていれば先に p_fields = [] で行にし、焦点のショットの次の打順に行を足して prediction_id = null の corrected を書き、足した行の時刻に焦点を置く (ADL-22 #432、ADL-24 #437、REQ-037)', async () => {
    // r1: s1 (1000 ms) / s2 (2000 ms) の行と、3 打目の候補 c3 (3000 ms、行なし)。ラリー属性 end_ms も段 2 の焦点になる
    const state: { rows: FieldStateRow[], anchors: CandidateAnchor[] } = {
      rows: [
        row('rally', 'r1', 'end_ms', { predicted_value: 5000 }),
        row('shot', 's1', 'timestamp_ms', { predicted_value: 1000, state: 'confirmed', resolution_kind: 'confirmed' }),
        row('shot', 's2', 'timestamp_ms', { predicted_value: 2000 }),
        row('shot_candidate', 'c3', 'timestamp_ms', { predicted_value: 3000 })
      ],
      anchors: [{ candidateId: 'c3', rallyId: 'r1', shotNumber: 3, shotId: null }]
    }
    const { pass, io, deps, shots } = setup(state)
    shots.set('r1', [shot('s1', 'r1', 1, 1000), shot('s2', 'r1', 2, 2000)])
    // 候補を行にする (confirm_rally_drafts の p_fields = []): s3 が 3 番にでき、写しが付く。何も確定しない
    vi.mocked(io.confirmRally).mockImplementation(async (_rally, _lead, fields) => {
      expect(fields).toEqual([])
      shots.set('r1', [...shots.get('r1')!, shot('s3', 'r1', 3, null)])
      state.rows = [...state.rows.filter(r => r.target_id !== 'c3'), row('shot', 's3', 'timestamp_ms', { predicted_value: 3000 })]
      state.anchors = [{ candidateId: 'c3', rallyId: 'r1', shotNumber: 3, shotId: 's3' }]
      deps.rallies.value = [...deps.rallies.value] // テストの shots は Map で反応しないので rallies を触って導出を更新 (実物は session の ref)
      return 0
    })
    // 行を足す (session.insertShotAt): position から後ろを +1 して new を position + 1 番に
    vi.mocked(deps.insertShot).mockImplementation(async (rallyId, position, ms) => {
      const cur = [...shots.get(rallyId)!].sort((x, y) => x.shotNumber - y.shotNumber)
      const next = cur.map(s => (s.shotNumber > position ? { ...s, shotNumber: s.shotNumber + 1 } : s))
      shots.set(rallyId, [...next, shot('new', rallyId, position + 1, ms)])
      deps.rallies.value = [...deps.rallies.value]
      return 'new'
    })
    await pass.load()
    pass.setPass('time')
    pass.start()
    expect(pass.canAddShot.value).toBe(true)
    pass.focusAt(pass.targets.value.findIndex(t => t.targetId === 's2')) // 焦点は 2 打目 (段 2 は終了時刻も含むので先頭はラリー属性)
    await pass.addShotAt(2500) // 焦点 (2 打目) の次 = 3 打目に
    expect(io.confirmRally).toHaveBeenCalledWith('r1', 0, [])
    expect(deps.insertShot).toHaveBeenCalledWith('r1', 2, 2500)
    expect(io.resolve).toHaveBeenCalledWith([{ prediction_id: null, target_type: 'shot', target_id: 'new', field: 'timestamp_ms', kind: 'corrected', value: 2500, lead_time_ms: 0 }])
    expect(pass.error.value).toBeNull()
    expect(pass.focused.value).toEqual({ targetType: 'shot', targetId: 'new', field: 'timestamp_ms', shotNumber: 3 })
    expect(pass.currentDraft.value?.shots.map(g => `${g.kind}:${g.shotNumber}:${g.targetId}`)).toEqual(['shot:1:s1', 'shot:2:s2', 'shot:3:new', 'shot:4:s3'])

    // 候補が無ければ行にする呼び出しは無い。時刻が前でも焦点 (3 打目 new) の次 = 4 打目に入る (ADL-24: 末尾にも足せる)
    vi.mocked(io.confirmRally).mockClear()
    await pass.addShotAt(500)
    expect(io.confirmRally).not.toHaveBeenCalled()
    expect(deps.insertShot).toHaveBeenLastCalledWith('r1', 3, 500)
    // 焦点がショットでない (ラリー属性) ときだけ時刻順の位置
    pass.focusAt(pass.targets.value.findIndex(t => t.targetType === 'rally'))
    await pass.addShotAt(500)
    expect(deps.insertShot).toHaveBeenLastCalledWith('r1', 0, 500)
    pass.setPass('type')
    expect(pass.canAddShot.value).toBe(false)
    vi.mocked(deps.insertShot).mockClear()
    await pass.addShotAt(700)
    expect(deps.insertShot).not.toHaveBeenCalled()
  })

  it('A: 打順に穴があっても位置は並びの添字 (ラリー 26: 1, 2, 6 で 6 打目に焦点 → 3 番目の次 = position 3) (ADL-24 #437)', async () => {
    const state = { rows: [row('shot', 's1', 'timestamp_ms', { predicted_value: 1000 }), row('shot', 's2', 'timestamp_ms', { predicted_value: 2000 }), row('shot', 's6', 'timestamp_ms', { predicted_value: 6000 })] }
    const { pass, deps, shots } = setup(state)
    shots.set('r1', [shot('s1', 'r1', 1, 1000), shot('s2', 'r1', 2, 2000), shot('s6', 'r1', 6, 6000)])
    vi.mocked(deps.insertShot).mockImplementation(async (rallyId, _position, ms) => {
      shots.set(rallyId, [...shots.get(rallyId)!, shot('new', rallyId, 7, ms)])
      deps.rallies.value = [...deps.rallies.value]
      return 'new'
    })
    await pass.load()
    pass.setPass('time')
    pass.start()
    pass.focusAt(pass.targets.value.findIndex(t => t.targetId === 's6'))
    await pass.addShotAt(6500)
    expect(deps.insertShot).toHaveBeenCalledWith('r1', 3, 6500)
    expect(pass.error.value).toBeNull()
    expect(pass.focused.value?.targetId).toBe('new')
  })

  it('軌跡のヒントに焦点があるとき A (と F) は時刻順の位置に行を足し、ヒントは「行にした」(corrected) として消す (ML-16 #435)', async () => {
    const state: { rows: FieldStateRow[], anchors: CandidateAnchor[] } = {
      rows: [
        row('shot', 's1', 'timestamp_ms', { predicted_value: 1000, state: 'confirmed', resolution_kind: 'confirmed' }),
        row('shot', 's2', 'timestamp_ms', { predicted_value: 3000, state: 'confirmed', resolution_kind: 'confirmed' }),
        row('shot_candidate', 'h1', 'hint_ms', { predicted_value: 2000, score: 0.2 })
      ],
      anchors: [{ candidateId: 'h1', rallyId: 'r1', shotNumber: 101, shotId: null }]
    }
    const { pass, io, deps, shots } = setup(state)
    shots.set('r1', [shot('s1', 'r1', 1, 1000), shot('s2', 'r1', 2, 3000)])
    vi.mocked(deps.insertShot).mockImplementation(async (rallyId, position, ms) => {
      const cur = [...shots.get(rallyId)!].sort((x, y) => x.shotNumber - y.shotNumber)
      shots.set(rallyId, [...cur.map(s => (s.shotNumber > position ? { ...s, shotNumber: s.shotNumber + 1 } : s)), shot('new', rallyId, position + 1, ms)])
      state.rows = state.rows.map(r => (r.target_id === 'h1' ? { ...r, state: 'corrected' as const, resolution_kind: 'corrected' as const, resolved_value: ms } : r))
      deps.rallies.value = [...deps.rallies.value]
      return 'new'
    })
    await pass.load()
    pass.setPass('time')
    pass.start()
    pass.focusAt(pass.targets.value.findIndex(t => t.targetId === 'h1'))
    expect(pass.focused.value?.field).toBe('hint_ms')
    pass.stepFrame(1) // ヒントの時刻から 1 フレーム進めて F
    await pass.commitFrame()
    expect(io.confirmRally).not.toHaveBeenCalled() // 候補 (timestamp_ms) は無いので行にする呼び出しは無い
    expect(deps.insertShot).toHaveBeenCalledWith('r1', 1, 2033) // 時刻順: s1 (1000) と s2 (3000) の間
    expect(io.resolve).toHaveBeenCalledWith([
      { prediction_id: null, target_type: 'shot', target_id: 'new', field: 'timestamp_ms', kind: 'corrected', value: 2033, lead_time_ms: 0 },
      expect.objectContaining({ prediction_id: 'p-h1-hint_ms', target_type: 'shot_candidate', target_id: 'h1', field: 'hint_ms', kind: 'corrected', value: 2033 })
    ])
    expect(pass.error.value).toBeNull()
    expect(pass.currentDraft.value?.shots.some(g => g.hint)).toBe(false) // 行にしたヒントは消える
    expect(pass.focused.value?.targetId).toBe('new')
  })

  it('段 3 (球種) の焦点では打球窓 = 直前の打球時刻 (無ければ 0.9 秒前) 〜 打球の 0.9 秒後。時刻の項目や他の段では null (ADL-27 #444)', async () => {
    const state = { rows: [row('shot', 's1', 'shot_type'), row('shot', 's2', 'shot_type'), row('shot', 's2', 'timestamp_ms', { predicted_value: 2500 })] }
    const { pass, shots } = setup(state)
    shots.set('r1', [shot('s1', 'r1', 1, 1000), shot('s2', 'r1', 2, 2500)])
    await pass.load()
    pass.start()
    pass.setPass('type')
    expect(pass.focused.value?.targetId).toBe('s1')
    expect(pass.focusLoopWindow.value).toEqual({ fromMs: 100, toMs: 1900 })
    pass.focusNext()
    expect(pass.focused.value?.targetId).toBe('s2')
    expect(pass.focusLoopWindow.value).toEqual({ fromMs: 1000, toMs: 3400 })
    pass.setPass('time')
    expect(pass.focused.value?.field).toBe('timestamp_ms')
    expect(pass.focusLoopWindow.value).toBeNull()
  })

  it('60 秒を超える無操作は lead_time に入らない (REQ-017)', async () => {
    const state = { rows: [row('shot', 's1', 'shot_type')] }
    const { pass, io, tick } = setup(state)
    await pass.load()
    pass.start()
    tick(2000)
    pass.noteActivity()
    tick(90_000) // 休憩
    pass.noteActivity()
    tick(500)
    await pass.confirmCurrent()
    expect(io.confirmRally).toHaveBeenCalledWith('r1', 2500, null)
  })

  it('焦点の項目へのキーは corrected 1 件 (項目が焦点になってからの時間) で、次の項目へ進む。該当しないキーは無視 (REQ-013)', async () => {
    const state = { rows: [row('shot', 's1', 'shot_type'), row('shot', 's2', 'shot_type'), row('shot', 's2', 'hit_player_id', { predicted_value: 'A1' })] }
    const { pass, io, tick } = setup(state)
    await pass.load()
    pass.setPass('all') // 従来の巡回で試す (既定の段は ADL-21a で未完了の最初の段になる)
    pass.start()
    // 先頭 3 つは手入力のラリー属性 (予測が無いので manual の行、ADL-14 #329)
    expect(pass.targets.value.map(t => `${t.shotNumber}.${t.field}`)).toEqual(['null.start_ms', 'null.serving_team', 'null.server_position', '1.shot_type', '2.hit_player_id', '2.shot_type'])
    tick(1000)
    pass.focusAt(4) // 2.hit_player_id
    tick(700)
    expect(await pass.inputKey('9')).toBe(false) // 打者は 1/2 だけ
    expect(await pass.inputKey('2')).toBe(true) // 2 打目 = レシーブ側 B の 2 人目
    expect(io.resolve).toHaveBeenCalledWith([{
      prediction_id: 'p-s2-hit_player_id', target_type: 'shot', target_id: 's2', field: 'hit_player_id', kind: 'corrected', value: 'B2', lead_time_ms: 700
    }])
    expect(pass.focused.value?.field).toBe('shot_type')
    expect(await pass.inputKey('2')).toBe(true) // smash
    expect(io.resolve).toHaveBeenLastCalledWith([expect.objectContaining({ target_id: 's2', field: 'shot_type', value: 'smash' })])
  })

  it('一括却下はその場に留まり、導線のフラグを立てる (REQ-012)。io の失敗は error に入り移動しない', async () => {
    const state = { rows: [row('shot', 's1', 'shot_type'), row('shot', 's9', 'shot_type')] }
    const { pass, io } = setup(state)
    await pass.load()
    pass.start()
    await pass.rejectCurrent()
    expect(io.rejectRally).toHaveBeenCalledWith('r1', 0)
    expect(pass.justRejected.value).toBe(true)
    expect(pass.currentRally.value?.id).toBe('r1')

    vi.mocked(io.confirmRally).mockRejectedValueOnce(new Error('boom'))
    await pass.confirmCurrent()
    expect(pass.error.value).toBe('boom')
    expect(pass.currentRally.value?.id).toBe('r1')
  })

  it('焦点がショット候補のとき「このショットは無い」は候補の全項目に rejected を 1 回の resolve で書き、その場に留まる (ADL-7 #296)。候補以外では何もしない', async () => {
    const state = { rows: [
      row('shot', 's1', 'shot_type'),
      row('shot_candidate', 'c3', 'timestamp_ms', { predicted_value: 3000 }),
      row('shot_candidate', 'c3', 'shot_type'),
      row('shot_candidate', 'c4', 'timestamp_ms', { predicted_value: 4000 })
    ] }
    const { pass, io, tick } = setup(state)
    vi.mocked(io.fetchAnchors).mockResolvedValue([{ candidateId: 'c3', rallyId: 'r1', shotNumber: 3 }, { candidateId: 'c4', rallyId: 'r1', shotNumber: 4 }])
    await pass.load()
    pass.setPass('all') // 従来の巡回で試す (既定の段は ADL-21a で未完了の最初の段になる)
    pass.start()
    expect(pass.canRejectCandidate.value).toBe(false) // 焦点は s1.shot_type
    await pass.rejectCandidate(false)
    expect(io.resolve).not.toHaveBeenCalled()

    // 先頭は手入力のラリー行 (ADL-14) なので添字で数えず c3.timestamp_ms を探す
    const c3 = pass.targets.value.findIndex(t => t.targetId === 'c3' && t.field === 'timestamp_ms')
    pass.focusAt(c3)
    expect(pass.canRejectCandidate.value).toBe(true)
    tick(700)
    await pass.rejectCandidate(true) // ここから後は無い: c3 の 2 項目 + c4 の 1 項目
    expect(io.resolve).toHaveBeenCalledTimes(1)
    expect(vi.mocked(io.resolve).mock.calls[0]![0].map(i => [i.target_id, i.field, i.kind, i.lead_time_ms])).toEqual([
      ['c3', 'timestamp_ms', 'rejected', 700], ['c3', 'shot_type', 'rejected', 0], ['c4', 'timestamp_ms', 'rejected', 0]
    ])
    expect(pass.currentRally.value?.id).toBe('r1')
    expect(pass.focusIndex.value).toBe(c3)
  })

  it('− (rejectCandidate) は行になったショットにも効く: 行を論理削除し、元の候補に rejected を書く。焦点はその場 (ADL-23 #434)', async () => {
    // r1: s1 (候補 c1 の写し、確定済み) / s2 (候補 c2 の写し、未確認)
    const state: { rows: FieldStateRow[], anchors: CandidateAnchor[] } = {
      rows: [
        row('shot_candidate', 'c1', 'timestamp_ms'), row('shot', 's1', 'timestamp_ms', { state: 'confirmed', resolution_kind: 'confirmed' }),
        row('shot_candidate', 'c2', 'timestamp_ms'), row('shot', 's2', 'timestamp_ms', { predicted_value: 2000 })
      ],
      anchors: [{ candidateId: 'c1', rallyId: 'r1', shotNumber: 1, shotId: 's1' }, { candidateId: 'c2', rallyId: 'r1', shotNumber: 2, shotId: 's2' }]
    }
    const { pass, io, deps, shots } = setup(state)
    vi.mocked(deps.deleteShot).mockImplementation(async (id) => {
      shots.set('r1', shots.get('r1')!.filter(s => s.id !== id))
      state.rows = state.rows.filter(r => r.target_id !== id)
      deps.rallies.value = [...deps.rallies.value]
      return true
    })
    await pass.load()
    pass.setPass('time')
    pass.start()
    pass.focusAt(pass.targets.value.findIndex(t => t.targetId === 's2'))
    expect(pass.canRejectCandidate.value).toBe(true) // 行でも使える
    await pass.rejectCandidate(false)
    expect(io.resolve).toHaveBeenCalledWith([expect.objectContaining({ target_type: 'shot_candidate', target_id: 'c2', field: 'timestamp_ms', kind: 'rejected' })])
    expect(deps.deleteShot).toHaveBeenCalledWith('s2')
    expect(pass.error.value).toBeNull()
    expect(pass.currentDraft.value?.shots.map(g => g.targetId)).toEqual(['s1']) // 行が消え、候補 c2 は写し済みなので出ない
  })

  it('Backspace (undoReject): 直前の − を戻す = 元候補の却下を void にし、消した行を元の打順に復元する。焦点が却下済みの候補なら、その候補の全項目を void (ADL-25 #439)', async () => {
    const state: { rows: FieldStateRow[], anchors: CandidateAnchor[] } = {
      rows: [
        row('shot_candidate', 'c1', 'timestamp_ms'), row('shot', 's1', 'timestamp_ms', { state: 'confirmed', resolution_kind: 'confirmed' }),
        row('shot_candidate', 'c2', 'timestamp_ms'), row('shot', 's2', 'timestamp_ms', { predicted_value: 2000 }),
        row('shot_candidate', 'c3', 'timestamp_ms', { state: 'rejected', resolution_kind: 'rejected' }), row('shot_candidate', 'c3', 'shot_type', { state: 'rejected', resolution_kind: 'rejected' })
      ],
      anchors: [{ candidateId: 'c1', rallyId: 'r1', shotNumber: 1, shotId: 's1' }, { candidateId: 'c2', rallyId: 'r1', shotNumber: 2, shotId: 's2' }, { candidateId: 'c3', rallyId: 'r1', shotNumber: 3, shotId: null }]
    }
    const { pass, io, deps, shots } = setup(state)
    expect(pass.canUndoReject.value).toBe(false)
    vi.mocked(deps.deleteShot).mockImplementation(async (id) => {
      shots.set('r1', shots.get('r1')!.filter(s => s.id !== id))
      state.rows = state.rows.map(r => (r.target_id === 'c2' ? { ...r, state: 'rejected' as const, resolution_kind: 'rejected' as const } : r)).filter(r => r.target_id !== id)
      deps.rallies.value = [...deps.rallies.value]
      return true
    })
    vi.mocked(deps.restoreShot).mockImplementation(async (id, rallyId, n) => {
      shots.set(rallyId, [...shots.get(rallyId)!, shot(id, rallyId, n, 2000)])
      state.rows = [...state.rows.map(r => (r.target_id === 'c2' ? { ...r, state: 'draft' as const, resolution_kind: null } : r)), row('shot', 's2', 'timestamp_ms', { predicted_value: 2000 })]
      deps.rallies.value = [...deps.rallies.value]
      return true
    })
    await pass.load()
    pass.setPass('time')
    pass.start()
    pass.focusAt(pass.targets.value.findIndex(t => t.targetId === 's2'))
    await pass.rejectCandidate(false) // 行 s2 を消す (元候補 c2 を却下)
    expect(deps.deleteShot).toHaveBeenCalledWith('s2')
    expect(pass.canUndoReject.value).toBe(true)
    vi.mocked(io.resolve).mockClear()
    await pass.undoReject()
    expect(io.resolve).toHaveBeenCalledWith([{ prediction_id: 'p-c2-timestamp_ms', target_type: 'shot_candidate', target_id: 'c2', field: 'timestamp_ms', kind: 'void', value: null, lead_time_ms: 0 }])
    expect(deps.restoreShot).toHaveBeenCalledWith('s2', 'r1', 2)
    expect(pass.error.value).toBeNull()
    expect(pass.currentDraft.value?.shots.map(g => g.targetId)).toEqual(['s1', 's2', 'c3'])
    expect(pass.canUndoReject.value).toBe(false) // 積んだ分は使い切った

    // 焦点が却下済みの候補 (c3): その全項目を void。消す行は無い
    pass.focusAt(pass.targets.value.findIndex(t => t.targetId === 'c3'))
    expect(pass.canUndoReject.value).toBe(true)
    vi.mocked(io.resolve).mockClear()
    vi.mocked(deps.restoreShot).mockClear()
    await pass.undoReject()
    expect(io.resolve).toHaveBeenCalledWith([
      expect.objectContaining({ target_id: 'c3', field: 'timestamp_ms', kind: 'void' }), expect.objectContaining({ target_id: 'c3', field: 'shot_type', kind: 'void' })
    ])
    expect(deps.restoreShot).not.toHaveBeenCalled()
  })

  it('X (rejectCurrent) のあとの Backspace は、一括却下で rejected になった項目だけを void で戻す (ADL-25 #439)', async () => {
    const state: { rows: FieldStateRow[] } = { rows: [row('rally', 'r1', 'end_reason'), row('shot', 's1', 'shot_type'), row('shot', 's1', 'hit', { state: 'rejected', resolution_kind: 'rejected' })] }
    const { pass, io } = setup(state)
    vi.mocked(io.rejectRally).mockImplementation(async () => {
      state.rows = state.rows.map(r => ({ ...r, state: 'rejected' as const, resolution_kind: 'rejected' as const }))
      return 2
    })
    await pass.load()
    pass.start()
    await pass.rejectCurrent()
    expect(pass.canUndoReject.value).toBe(true)
    vi.mocked(io.resolve).mockClear()
    await pass.undoReject()
    expect(io.resolve).toHaveBeenCalledWith([
      expect.objectContaining({ target_id: 'r1', field: 'end_reason', kind: 'void' }), expect.objectContaining({ target_id: 's1', field: 'shot_type', kind: 'void' })
    ]) // 元から却下だった s1.hit は戻さない
  })

  it('フレーム送りは時刻の項目だけ。確定で corrected を書く', async () => {
    const state = { rows: [row('shot', 's1', 'timestamp_ms', { predicted_value: 1000 }), row('shot', 's1', 'shot_type')] }
    const { pass, io } = setup(state)
    await pass.load()
    pass.setPass('all') // 従来の巡回で試す (既定の段は ADL-21a で未完了の最初の段になる)
    pass.start()
    // 先頭は手入力の開始時刻 (ADL-14): ラリーの行の値からフレーム送りでき、prediction_id = null の corrected を書く
    pass.stepFrame(3)
    expect(pass.pendingMs.value).toBe(10_100)
    await pass.commitFrame()
    expect(io.resolve).toHaveBeenCalledWith([expect.objectContaining({ prediction_id: null, target_type: 'rally', field: 'start_ms', value: 10_100, kind: 'corrected' })])
    pass.focusAt(3) // 1 打目の打球時刻
    pass.stepFrame(3)
    expect(pass.pendingMs.value).toBe(1100)
    await pass.commitFrame()
    expect(io.resolve).toHaveBeenCalledWith([expect.objectContaining({ field: 'timestamp_ms', value: 1100, kind: 'corrected' })])
    expect(pass.pendingMs.value).toBeNull()
    pass.stepFrame(1) // 焦点は shot_type に進んだので何も起きない
    expect(pass.pendingMs.value).toBeNull()
  })

  it('1 / 2 のキーも生きているショットの並び順で二択を引く (ADL-34 #469: 行が 1, 3 のとき 3 番 = 2 打目 = レシーブ側 B)', async () => {
    const state = { rows: [row('shot', 's1', 'shot_type'), row('shot', 's3', 'hit_player_id', { predicted_value: 'A2' })] }
    const { pass, io, shots } = setup(state)
    shots.set('r1', [shot('s1', 'r1', 1), shot('s3', 'r1', 3)]) // 候補 2 を却下して番号に穴
    await pass.load()
    pass.setPass('all')
    pass.start()
    const i = pass.targets.value.findIndex(t => t.targetId === 's3' && t.field === 'hit_player_id')
    expect(i).toBeGreaterThan(-1)
    pass.focusAt(i)
    expect(pass.focused.value?.shotNumber).toBe(3) // 番号そのものは変えない
    expect(await pass.inputKey('1')).toBe(true)
    expect(io.resolve).toHaveBeenLastCalledWith([expect.objectContaining({ target_id: 's3', field: 'hit_player_id', kind: 'corrected', value: 'B1' })])
  })
})
