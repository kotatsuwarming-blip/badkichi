/**
 * 確認モードの純関数 (ADL-3 #114、REQ-011 / 013 / 014、EDGE-003 / 005)。境界値と分岐だけ。
 */
import { describe, expect, it } from 'vitest'
import type { CandidateAnchor, FieldStateRow } from '~/types/ai-draft'
import type { AnnotationRosterEntry } from '~/types/shot-annotation'
import {
  buildRallyDrafts, confirmFieldsFor, confirmProgress, defaultPass, draftShotOrdinal, focusTargets, hitterChoices, isLowConfidence, keyToCorrection, passUnconfirmed,
  focusSeekMs, nextLowIndex, nextUnconfirmedRallyId, rejectCandidateItems, rejectShotPlan, scalarOf, serverFixups, shotInsertPosition, shotTypeChoices, stepFrames
} from '~/utils/ai-draft/confirm'

function row(over: Partial<FieldStateRow> & Pick<FieldStateRow, 'target_type' | 'target_id' | 'field'>): FieldStateRow {
  return {
    state: 'draft', prediction_id: `p-${over.target_id}-${over.field}`, predicted_value: 'x', score: 0.9, ai_model_version: 'v1',
    resolution_id: null, resolution_kind: null, resolved_value: null, lead_time_ms: null, ...over
  }
}

const shots = [
  { id: 's1', rallyId: 'r1', shotNumber: 1 },
  { id: 's2', rallyId: 'r1', shotNumber: 2 },
  { id: 's9', rallyId: 'r2', shotNumber: 1 }
]
const anchors: CandidateAnchor[] = [{ candidateId: 'c3', rallyId: 'r1', shotNumber: 3 }]
const rows: FieldStateRow[] = [
  row({ target_type: 'shot', target_id: 's2', field: 'shot_type', score: 0.5 }), // 低確信度
  row({ target_type: 'rally', target_id: 'r1', field: 'end_reason', state: 'confirmed', resolution_kind: 'confirmed' }),
  row({ target_type: 'rally', target_id: 'r1', field: 'start_ms', predicted_value: 1000 }),
  row({ target_type: 'shot', target_id: 's1', field: 'shot_type' }),
  row({ target_type: 'shot_candidate', target_id: 'c3', field: 'timestamp_ms', score: null }), // 不明 → 低 (EDGE-003)
  row({ target_type: 'shot_candidate', target_id: 'c3', field: 'shot_type' }),
  row({ target_type: 'shot', target_id: 'gone', field: 'shot_type' }), // 削除済み → 無視
  row({ target_type: 'rally_candidate', target_id: 'rc', field: 'start_ms' }) // 対象外
]

describe('isLowConfidence', () => {
  it('閾値未満と null が低い。閾値ちょうどは低くない', () => {
    expect(isLowConfidence(0.59)).toBe(true)
    expect(isLowConfidence(0.6)).toBe(false)
    expect(isLowConfidence(null)).toBe(true)
    expect(isLowConfidence(0.7, 0.8)).toBe(true)
  })
})

describe('buildRallyDrafts', () => {
  const drafts = buildRallyDrafts(rows, anchors, shots)

  it('ラリー属性は表示順、ショットは打順 (候補を混ぜる)、未確認と低確信度を数える', () => {
    const d = drafts.get('r1')!
    // serving_team / server_position は予測が無いので manual の行で補われる (ADL-14 #329)。未確認には数えない
    expect(d.rallyFields.map(f => `${f.field}:${f.state}`)).toEqual(['start_ms:draft', 'serving_team:manual', 'server_position:manual', 'end_reason:confirmed'])
    expect(d.rallyFields.filter(f => f.state === 'manual').every(f => f.predictionId === null && f.predicted === null && !f.low)).toBe(true)
    expect(d.shots.map(g => `${g.kind}:${g.shotNumber}`)).toEqual(['shot:1', 'shot:2', 'candidate:3'])
    expect(d.unconfirmed).toBe(5) // confirmed の end_reason を除く
    expect(d.low).toBe(2) // s2.shot_type (0.5) と c3.timestamp_ms (null)
    expect(drafts.has('r2')).toBe(false) // 行が無いラリーは出ない
    expect(drafts.has('rc')).toBe(false)
  })

  it('宛先に shot 行ができた候補は出さない (一括確認の後、候補の行は draft のまま残るため)。予測の無い行は手入力の時刻の行で出る (ADL-22 #432)', () => {
    const after = buildRallyDrafts(rows, anchors, [...shots, { id: 's3', rallyId: 'r1', shotNumber: 3 }])
    const d = after.get('r1')!
    expect(d.shots.map(g => `${g.kind}:${g.shotNumber}`)).toEqual(['shot:1', 'shot:2', 'shot:3'])
    expect(d.shots[2]!.fields.map(f => `${f.field}:${f.state}`)).toEqual(['timestamp_ms:manual']) // 手で足したショット: 時刻だけ、未確認には数えない
    expect(d.unconfirmed).toBe(3)
  })

  it('写しのある候補 (anchor.shotId) は宛先の番号に行が無くても出さない: 打順を振り直しても二重に出ない (ADL-22 #432)', () => {
    // c3 は 3 番に写されたあと、2 番に手でショットを足して 4 番に振り直された
    const moved = [...shots, { id: 'm2', rallyId: 'r1', shotNumber: 3 }, { id: 's3', rallyId: 'r1', shotNumber: 4 }]
    const d = buildRallyDrafts(rows, [{ candidateId: 'c3', rallyId: 'r1', shotNumber: 3, shotId: 's3' }], moved).get('r1')!
    expect(d.shots.map(g => `${g.kind}:${g.shotNumber}:${g.targetId}`)).toEqual(['shot:1:s1', 'shot:2:s2', 'shot:3:m2', 'shot:4:s3'])
    expect(d.unconfirmed).toBe(3) // c3 の 2 項目は数えない (写し先の状態は shot の行で来る)
    // 写しが無い候補は従来どおり番号で見る
    const legacy = buildRallyDrafts(rows, [{ candidateId: 'c3', rallyId: 'r1', shotNumber: 3, shotId: null }], moved).get('r1')!
    expect(legacy.shots.map(g => g.kind)).toEqual(['shot', 'shot', 'shot', 'shot']) // 3 番に行 (m2) があるので隠れる
  })

  it('shotInsertPosition: 時刻が ms 以上の最初の行の前。時刻の無い行は比べない。末尾なら行数 (ADL-22 #432)', () => {
    const list = [{ timeMs: 1000 }, { timeMs: null }, { timeMs: 3000 }]
    expect(shotInsertPosition(list, 500)).toBe(0)
    expect(shotInsertPosition(list, 1000)).toBe(0) // 同じ時刻は前
    expect(shotInsertPosition(list, 2000)).toBe(2)
    expect(shotInsertPosition(list, 3500)).toBe(3)
    expect(shotInsertPosition([], 10)).toBe(0)
  })

  it('巡回順と低確信度への移動 (末尾から先頭へ回る)', () => {
    const d = drafts.get('r1')!
    const targets = focusTargets(d)
    // serving_team / server_position は手入力の行 (ADL-14) として巡回に入る
    expect(targets.map(t => `${t.shotNumber ?? 'R'}.${t.field}`)).toEqual(['R.start_ms', 'R.serving_team', 'R.server_position', 'R.end_reason', '1.shot_type', '2.shot_type', '3.timestamp_ms', '3.shot_type'])
    expect(nextLowIndex(d, targets, -1)).toBe(5)
    expect(nextLowIndex(d, targets, 5)).toBe(6)
    expect(nextLowIndex(d, targets, 6)).toBe(5) // 回る
    expect(nextLowIndex(null, targets, 0)).toBeNull()
  })
})

describe('段 (ADL-21a #425、REQ-036 / 038)', () => {
  const drafts = buildRallyDrafts(rows, anchors, shots)
  const d = drafts.get('r1')!

  it('段ごとに焦点の項目を絞る: 1 ラリーは start_ms と時刻以外のラリー属性、2 時刻は打球時刻と end_ms、3 球種は shot_type。all は従来の巡回', () => {
    const names = (pass: Parameters<typeof focusTargets>[1]) => focusTargets(d, pass).map(t => `${t.shotNumber ?? 'R'}.${t.field}`)
    expect(names('rally')).toEqual(['R.start_ms', 'R.serving_team', 'R.server_position', 'R.end_reason'])
    expect(names('time')).toEqual(['3.timestamp_ms'])
    expect(names('type')).toEqual(['1.shot_type', '2.shot_type', '3.shot_type'])
    expect(names('all')).toEqual(names(undefined))
  })

  it('段の未確認数と既定の段 (未確認が残る最初の段。無ければ all)', () => {
    expect(passUnconfirmed(d, 'rally')).toBe(1) // start_ms
    expect(passUnconfirmed(d, 'time')).toBe(1)
    expect(passUnconfirmed(d, 'type')).toBe(3)
    expect(passUnconfirmed(d, 'all')).toBe(d.unconfirmed)
    expect(defaultPass(drafts)).toBe('rally')
    const typeOnly = buildRallyDrafts([row({ target_type: 'shot', target_id: 's1', field: 'shot_type' })], [], shots)
    expect(defaultPass(typeOnly)).toBe('type')
    expect(defaultPass(new Map())).toBe('all')
    expect(confirmProgress(['r1'], drafts, 'time')).toEqual({ done: 0, total: 1, nextRallyId: 'r1' })
    expect(confirmProgress(['r1'], typeOnly, 'time')).toEqual({ done: 1, total: 1, nextRallyId: null }) // この段に未確認が無ければ済み
  })

  it('一括確認で確定する項目: 段 2 は時刻だけ (開始時刻が未確認なら含める)、段 1 はラリー属性、段 3 と all は全項目 (null)', () => {
    expect(confirmFieldsFor('time', d)).toEqual(['timestamp_ms', 'end_ms', 'start_ms'])
    const noStart = buildRallyDrafts(rows.filter(r => r.field !== 'start_ms'), anchors, shots).get('r1')!
    expect(confirmFieldsFor('time', noStart)).toEqual(['timestamp_ms', 'end_ms'])
    expect(confirmFieldsFor('rally', d)).toEqual(['start_ms', 'serving_team', 'server_player_id', 'server_position', 'end_reason', 'land'])
    expect(confirmFieldsFor('type', d)).toBeNull()
    expect(confirmFieldsFor('all', null)).toBeNull()
  })
})

describe('nextUnconfirmedRallyId / confirmProgress', () => {
  const drafts = buildRallyDrafts([
    row({ target_type: 'rally', target_id: 'r1', field: 'end_reason', state: 'confirmed' }),
    row({ target_type: 'rally', target_id: 'r3', field: 'end_reason' })
  ], [], [])
  const order = ['r1', 'r2', 'r3']

  it('後ろを見て、無ければ先頭から。全部確認済みなら null (EDGE-005 の移動だけ)', () => {
    expect(nextUnconfirmedRallyId(order, drafts, 0)).toBe('r3')
    expect(nextUnconfirmedRallyId(order, drafts, 2)).toBe('r3') // 自分しか残っていなければ自分
    expect(nextUnconfirmedRallyId(order, new Map(), 0)).toBeNull()
    expect(confirmProgress(order, drafts)).toEqual({ done: 1, total: 2, nextRallyId: 'r3' })
  })
})

describe('keyToCorrection', () => {
  const roster: AnnotationRosterEntry[] = [
    { playerId: 'A1', name: 'a1', team: 'A' }, { playerId: 'A2', name: 'a2', team: 'A' },
    { playerId: 'B1', name: 'b1', team: 'B' }, { playerId: 'B2', name: 'b2', team: 'B' }
  ]
  const ctx = { roster, servingTeam: 'A' as const }

  it('種別は打順で割当が変わる (1 打目はサーブ三択)。打者は 1/2 で偶奇のチームから。決まり方は 1〜6', () => {
    expect(keyToCorrection({ targetType: 'shot', targetId: 's', field: 'shot_type', shotNumber: 1 }, 's', ctx)).toEqual({ value: 'serve_short' })
    expect(keyToCorrection({ targetType: 'shot', targetId: 's', field: 'shot_type', shotNumber: 1 }, '2', ctx)).toBeNull()
    expect(keyToCorrection({ targetType: 'shot', targetId: 's', field: 'shot_type', shotNumber: 2 }, '2', ctx)).toEqual({ value: 'smash' })
    expect(keyToCorrection({ targetType: 'shot', targetId: 's', field: 'hit_player_id', shotNumber: 2 }, '2', ctx)).toEqual({ value: 'B2' })
    expect(keyToCorrection({ targetType: 'shot', targetId: 's', field: 'hit_player_id', shotNumber: 3 }, '3', ctx)).toBeNull()
    expect(keyToCorrection({ targetType: 'rally', targetId: 'r', field: 'end_reason', shotNumber: null }, '2', ctx)).toEqual({ value: 'net' })
    expect(keyToCorrection({ targetType: 'rally', targetId: 'r', field: 'start_ms', shotNumber: null }, '2', ctx)).toBeNull()
  })
})

describe('stepFrames / scalarOf', () => {
  it('1 フレーム = 1000/30 ms、0 未満にならない。予測値の表示は top / 座標を畳む', () => {
    expect(stepFrames(1000, 1)).toBe(1033)
    expect(stepFrames(10, -1)).toBe(0)
    expect(scalarOf({ top: 'smash', candidates: [] })).toBe('smash')
    expect(scalarOf({ x: 0.5, y: 0.25 })).toBe('(0.50, 0.25)')
    expect(scalarOf(null)).toBeNull()
  })
})

describe('rejectCandidateItems: ショット候補を「無い」とする却下 (ADL-7 #296、REQ-005 追補)', () => {
  // 候補 3 / 4 / 5 打目 (4 打目は 1 項目が却下済み)
  const anchors3: CandidateAnchor[] = [
    { candidateId: 'c3', rallyId: 'r1', shotNumber: 3 }, { candidateId: 'c4', rallyId: 'r1', shotNumber: 4 }, { candidateId: 'c5', rallyId: 'r1', shotNumber: 5 }
  ]
  const rows3: FieldStateRow[] = [
    row({ target_type: 'shot_candidate', target_id: 'c3', field: 'timestamp_ms' }),
    row({ target_type: 'shot_candidate', target_id: 'c3', field: 'shot_type', state: 'corrected', resolution_kind: 'corrected', resolved_value: 'drop' }),
    row({ target_type: 'shot_candidate', target_id: 'c4', field: 'timestamp_ms', state: 'rejected', resolution_kind: 'rejected' }),
    row({ target_type: 'shot_candidate', target_id: 'c4', field: 'shot_type' }),
    row({ target_type: 'shot_candidate', target_id: 'c5', field: 'timestamp_ms' }),
    row({ target_type: 'shot', target_id: 's1', field: 'shot_type' })
  ]
  const draft = buildRallyDrafts(rows3, anchors3, shots).get('r1')!
  const at = (id: string, n: number) => ({ targetType: 'shot_candidate' as const, targetId: id, field: 'timestamp_ms', shotNumber: n })

  it('焦点の候補の全項目 (訂正済みも含む、却下済みは除く) に rejected。lead_time は先頭だけ', () => {
    const items = rejectCandidateItems(draft, at('c3', 3), { through: false, leadTimeMs: 1200 })
    expect(items.map(i => [i.target_id, i.field, i.kind, i.value, i.lead_time_ms])).toEqual([
      ['c3', 'timestamp_ms', 'rejected', null, 1200], ['c3', 'shot_type', 'rejected', null, 0]
    ])
    expect(items[0]!.prediction_id).toBe('p-c3-timestamp_ms')
  })

  it('「ここから後は無い」は以降の候補も (却下済みの項目は飛ばす)。既存の shot 行は対象外、焦点が候補でなければ空', () => {
    const items = rejectCandidateItems(draft, at('c4', 4), { through: true, leadTimeMs: 300 })
    expect(items.map(i => `${i.target_id}.${i.field}`)).toEqual(['c4.shot_type', 'c5.timestamp_ms'])
    expect(rejectCandidateItems(draft, { targetType: 'shot', targetId: 's1', field: 'shot_type', shotNumber: 1 }, { through: true, leadTimeMs: 0 })).toEqual([])
    expect(rejectCandidateItems(null, at('c3', 3), { through: false, leadTimeMs: 0 })).toEqual([])
  })
})

describe('軌跡のヒント (hint_ms の shot_candidate、ML-16 #435)', () => {
  const anchorsH: CandidateAnchor[] = [
    { candidateId: 'c2', rallyId: 'r1', shotNumber: 2 }, { candidateId: 'h1', rallyId: 'r1', shotNumber: 101 }, { candidateId: 'h2', rallyId: 'r1', shotNumber: 102 }
  ]
  const rowsH: FieldStateRow[] = [
    row({ target_type: 'shot', target_id: 's1', field: 'timestamp_ms', score: 0.9 }),
    row({ target_type: 'shot_candidate', target_id: 'c2', field: 'timestamp_ms', score: 0.9 }),
    row({ target_type: 'shot_candidate', target_id: 'h1', field: 'hint_ms', predicted_value: 2500, score: 0.2 }),
    row({ target_type: 'shot_candidate', target_id: 'h2', field: 'hint_ms', predicted_value: 3000, score: 0.2, state: 'corrected', resolution_kind: 'corrected', resolved_value: 3000 })
  ]
  const d = buildRallyDrafts(rowsH, anchorsH, [{ id: 's1', rallyId: 'r1', shotNumber: 1 }]).get('r1')!

  it('ヒントは候補の群 (hint = true、低確信度) として末尾に出る。行にした (corrected) ヒントは消える。未確認・低確信度の数には入れない', () => {
    expect(d.shots.map(g => `${g.kind}:${g.shotNumber}:${g.hint ? 'hint' : ''}`)).toEqual(['shot:1:', 'candidate:2:', 'candidate:101:hint'])
    expect(d.shots[2]!.fields[0]).toMatchObject({ field: 'hint_ms', low: true, state: 'draft' })
    expect(d.unconfirmed).toBe(2) // s1 と c2 の timestamp_ms
    expect(d.low).toBe(0)
    expect(passUnconfirmed(d, 'time')).toBe(2)
  })

  it('段 2 と「全部」の焦点に入り (時刻の項目として動画が飛ぶ)、段 3 には入らない', () => {
    expect(focusTargets(d, 'time').map(t => `${t.targetId}.${t.field}`)).toEqual(['s1.timestamp_ms', 'c2.timestamp_ms', 'h1.hint_ms'])
    expect(focusTargets(d, 'type').some(t => t.field === 'hint_ms')).toBe(false)
    expect(focusSeekMs({ targetType: 'shot_candidate', targetId: 'h1', field: 'hint_ms', shotNumber: 101 }, d.shots[2]!.fields[0]!, null)).toBe(2500)
  })
})

describe('rejectShotPlan: 行になったショットも「無い」にできる (ADL-23 #434)', () => {
  // 1 打目は行 s1 (候補 c1 から写し)、2 打目は手で足した行 m2 (候補なし)、3 打目は行 s3 (候補 c3 から写し)、4 打目は候補 c4 (行なし)
  const anchorsP: CandidateAnchor[] = [
    { candidateId: 'c1', rallyId: 'r1', shotNumber: 1, shotId: 's1' }, { candidateId: 'c3', rallyId: 'r1', shotNumber: 3, shotId: 's3' },
    { candidateId: 'c4', rallyId: 'r1', shotNumber: 4, shotId: null }
  ]
  const rowsP: FieldStateRow[] = [
    row({ target_type: 'shot_candidate', target_id: 'c1', field: 'timestamp_ms' }), row({ target_type: 'shot_candidate', target_id: 'c1', field: 'hit_slot' }),
    row({ target_type: 'shot', target_id: 's1', field: 'timestamp_ms', state: 'confirmed', resolution_kind: 'confirmed' }),
    row({ target_type: 'shot_candidate', target_id: 'c3', field: 'timestamp_ms' }),
    row({ target_type: 'shot_candidate', target_id: 'c3', field: 'shot_type', state: 'rejected', resolution_kind: 'rejected' }),
    row({ target_type: 'shot', target_id: 's3', field: 'timestamp_ms' }), row({ target_type: 'shot', target_id: 's3', field: 'shot_type' }),
    row({ target_type: 'shot_candidate', target_id: 'c4', field: 'timestamp_ms' })
  ]
  const shotsP = [{ id: 's1', rallyId: 'r1', shotNumber: 1 }, { id: 'm2', rallyId: 'r1', shotNumber: 2 }, { id: 's3', rallyId: 'r1', shotNumber: 3 }]
  const draft = buildRallyDrafts(rowsP, anchorsP, shotsP).get('r1')!
  const atShot = (id: string, n: number) => ({ targetType: 'shot' as const, targetId: id, field: 'timestamp_ms', shotNumber: n })

  it('行を「無い」: 論理削除 + 元の候補の全項目 (却下済みと補助項目は除く) に rejected', () => {
    expect(draft.shots.map(g => `${g.kind}:${g.shotNumber}`)).toEqual(['shot:1', 'shot:2', 'shot:3', 'candidate:4'])
    const plan = rejectShotPlan(draft, rowsP, anchorsP, atShot('s3', 3), { through: false, leadTimeMs: 900 })
    expect(plan.shotIds).toEqual(['s3'])
    expect(plan.items.map(i => [i.target_id, i.field, i.kind, i.lead_time_ms])).toEqual([['c3', 'timestamp_ms', 'rejected', 900]])
  })

  it('手で足した行 (候補なし) は削除だけ。「ここから後は無い」は以降の行と候補の両方', () => {
    const only = rejectShotPlan(draft, rowsP, anchorsP, atShot('m2', 2), { through: false, leadTimeMs: 100 })
    expect(only).toEqual({ items: [], shotIds: ['m2'] })
    const through = rejectShotPlan(draft, rowsP, anchorsP, atShot('m2', 2), { through: true, leadTimeMs: 100 })
    expect(through.shotIds).toEqual(['s3', 'm2']) // 打順の大きい順 (削除のたびに以降が −1 されるため)
    expect(through.items.map(i => [i.target_id, i.field, i.lead_time_ms])).toEqual([['c3', 'timestamp_ms', 100], ['c4', 'timestamp_ms', 0]]) // 判断は打順の昇順
  })

  it('候補は従来どおり却下だけ。ラリー属性や焦点なしは空', () => {
    const cand = rejectShotPlan(draft, rowsP, anchorsP, { targetType: 'shot_candidate', targetId: 'c4', field: 'timestamp_ms', shotNumber: 4 }, { through: false, leadTimeMs: 50 })
    expect(cand).toEqual({ items: [{ prediction_id: 'p-c4-timestamp_ms', target_type: 'shot_candidate', target_id: 'c4', field: 'timestamp_ms', kind: 'rejected', value: null, lead_time_ms: 50 }], shotIds: [] })
    expect(rejectShotPlan(draft, rowsP, anchorsP, { targetType: 'rally', targetId: 'r1', field: 'end_ms', shotNumber: null }, { through: true, leadTimeMs: 0 })).toEqual({ items: [], shotIds: [] })
    expect(rejectShotPlan(null, rowsP, anchorsP, atShot('s1', 1), { through: true, leadTimeMs: 0 })).toEqual({ items: [], shotIds: [] })
  })
})

describe('focusSeekMs: 焦点の項目で見せる時刻 (ADL-9 #313)', () => {
  const field = (over: Partial<ReturnType<typeof row>>) => ({ ...row({ target_type: 'shot', target_id: 's1', field: 'timestamp_ms', ...over }) })
  const toField = (r: FieldStateRow) => ({ targetType: r.target_type as 'shot', targetId: r.target_id, field: r.field, state: r.state, predictionId: r.prediction_id, predicted: r.predicted_value, resolved: r.resolved_value, score: r.score, low: false })

  it('時刻の項目は現在の値を優先し、無ければ予測 (訂正済みならその値)。時刻以外は null', () => {
    const t = { targetType: 'shot' as const, targetId: 's1', field: 'timestamp_ms', shotNumber: 1 }
    expect(focusSeekMs(t, toField(field({ predicted_value: 1500 })), 1200)).toBe(1200)
    expect(focusSeekMs(t, toField(field({ predicted_value: 1500 })), null)).toBe(1500)
    expect(focusSeekMs(t, toField(field({ predicted_value: 1500, resolved_value: 1600 })), null)).toBe(1600)
    expect(focusSeekMs({ ...t, field: 'start_ms', targetType: 'rally' }, null, 900)).toBe(900)
    // 終了時刻は列が無いので現在の値は null、予測 (訂正済みならその値) を見せる (ADL-12 #323)
    expect(focusSeekMs({ ...t, field: 'end_ms', targetType: 'rally' }, toField(field({ target_type: 'rally', target_id: 'r1', field: 'end_ms', predicted_value: 119930 })), null)).toBe(119930)
    expect(focusSeekMs({ ...t, field: 'end_ms', targetType: 'rally' }, toField(field({ target_type: 'rally', target_id: 'r1', field: 'end_ms', predicted_value: 119930, resolved_value: 121000 })), null)).toBe(121000)
    expect(focusSeekMs({ ...t, field: 'hit_player_id' }, toField(field({ field: 'hit_player_id', predicted_value: 'p1' })), null)).toBeNull()
    expect(focusSeekMs(null, null, 5)).toBeNull()
  })
})

describe('hitterChoices (ADL-16 #349)', () => {
  const roster: AnnotationRosterEntry[] = [
    { playerId: 'A1', name: 'a1', team: 'A' }, { playerId: 'A2', name: 'a2', team: 'A' },
    { playerId: 'B1', name: 'b1', team: 'B' }, { playerId: 'B2', name: 'b2', team: 'B' }
  ]
  // A が手前、A1 が右からサーブ、B1 がレシーブ (対角 = 右コート)
  const rally = { servingTeam: 'A' as const, serverPosition: 'right' as const, serverPlayerId: 'A1', receiverPlayerId: 'B1', cameraNearTeam: 'A' as const }

  it('奇数打はサーブ側の 2 人、サーブ時点の画面の位置 (手前は右 = 画面右、奥は右 = 画面左) と AI の印が付く', () => {
    const c = hitterChoices(roster, rally, 1, 'A2')
    expect(c.map(x => [x.key, x.playerId, x.slot, x.predicted])).toEqual([['1', 'A1', 'nearR', false], ['2', 'A2', 'nearL', true]])
  })

  it('偶数打はレシーブ側 (奥)。奥の右コートは画面の左', () => {
    const c = hitterChoices(roster, rally, 2, null)
    expect(c.map(x => [x.playerId, x.slot, x.predicted])).toEqual([['B1', 'farL', false], ['B2', 'farR', false]])
  })

  it('カメラ手前が無い / レシーバーが選手に居ないときは位置なし (名前だけ)', () => {
    expect(hitterChoices(roster, { ...rally, cameraNearTeam: null }, 1, null).map(x => x.slot)).toEqual([null, null])
    expect(hitterChoices(roster, { ...rally, receiverPlayerId: 'X' }, 1, null).map(x => x.slot)).toEqual([null, null])
  })
})

describe('1 打目の打者はサーバーで埋める (ADL-17 #357)', () => {
  const shots1 = [{ id: 's1', rallyId: 'r1', shotNumber: 1 }, { id: 's2', rallyId: 'r1', shotNumber: 2 }]
  const rows1: FieldStateRow[] = [
    row({ target_type: 'shot', target_id: 's1', field: 'hit_player_id', predicted_value: 'A2', score: 0.55 }), // 予測はサーバーと違う
    row({ target_type: 'shot', target_id: 's2', field: 'hit_player_id', predicted_value: 'B1', score: 0.55 }),
    row({ target_type: 'shot_candidate', target_id: 'c1', field: 'hit_player_id', predicted_value: 'A1' })
  ]
  const anchors1: CandidateAnchor[] = [{ candidateId: 'c1', rallyId: 'r2', shotNumber: 1 }]

  it('未確認なら state = server (値はサーバー、低確信度でも焦点・未確認に入れない)。2 打目は従来どおり', () => {
    const d = buildRallyDrafts(rows1, anchors1, shots1, 0.6, () => 'A1').get('r1')!
    const f1 = d.shots[0]!.fields[0]!
    expect([f1.state, f1.resolved, f1.low]).toEqual(['server', 'A1', false])
    expect(d.unconfirmed).toBe(1)
    expect(d.low).toBe(1)
    expect(focusTargets(d).filter(t => t.shotNumber !== null).map(t => `${t.targetId}:${t.field}`)).toEqual(['s2:hit_player_id'])
  })

  it('一括確認の前の訂正: 予測がサーバーと違うものだけ corrected (候補も)。同じなら無し。サーバーが無ければ二択のまま', () => {
    const drafts = buildRallyDrafts(rows1, anchors1, shots1, 0.6, () => 'A1')
    expect(serverFixups(drafts.get('r1')!).map(i => [i.target_type, i.target_id, i.kind, i.value])).toEqual([['shot', 's1', 'corrected', 'A1']])
    expect(serverFixups(drafts.get('r2')!)).toEqual([]) // 候補の予測 A1 = サーバー
    const none = buildRallyDrafts(rows1, anchors1, shots1).get('r1')!
    expect(none.shots[0]!.fields[0]!.state).toBe('draft')
    expect(serverFixups(none)).toEqual([])
  })

  it('確認・訂正済みでサーバーと違えば serverMismatch (焦点には残る)。同じなら立たない', () => {
    const rows2: FieldStateRow[] = [
      row({ target_type: 'shot', target_id: 's1', field: 'hit_player_id', state: 'confirmed', resolution_kind: 'confirmed', predicted_value: 'A2', resolved_value: 'A2' }),
      row({ target_type: 'shot', target_id: 's2', field: 'hit_player_id', state: 'confirmed', resolution_kind: 'confirmed', predicted_value: 'B1', resolved_value: 'B1' })
    ]
    const d = buildRallyDrafts(rows2, [], shots1, 0.6, () => 'A1').get('r1')!
    expect(d.shots[0]!.fields[0]!.serverMismatch).toBe(true)
    expect(focusTargets(d).filter(t => t.shotNumber !== null)).toHaveLength(2)
    const same = buildRallyDrafts(rows2, [], shots1, 0.6, () => 'A2').get('r1')!
    expect(same.shots[0]!.fields[0]!.serverMismatch).toBeUndefined()
  })
})

describe('shotTypeChoices (VAJ-7c #415)', () => {
  const ranked = { top: 'drive', candidates: [{ value: 'receive_short', score: 0.16 }, { value: 'drive', score: 0.71 }, { value: 'receive_drive', score: 0.08 }, { value: 'push', score: 0.03 }] }

  it('候補形なら score 降順に 3 つまで、種別パスのキーと AI の印 (top) が付く', () => {
    expect(shotTypeChoices(ranked, 2).map(c => [c.key, c.type, c.top])).toEqual([['6', 'drive', true], ['E', 'receive_short', false], ['W', 'receive_drive', false]])
  })

  it('1 打目はサーブ 3 択のキー (S/R/D)', () => {
    const serve = { top: 'serve_short', candidates: [{ value: 'serve_short', score: 0.88 }, { value: 'serve_long', score: 0.08 }, { value: 'serve_drive', score: 0.04 }] }
    expect(shotTypeChoices(serve, 1).map(c => c.key)).toEqual(['S', 'R', 'D'])
  })

  it('文字列だけの予測 (旧版) ・候補なし・知らない種別は空か捨てる', () => {
    expect(shotTypeChoices('smash', 2)).toEqual([])
    expect(shotTypeChoices(null, 2)).toEqual([])
    expect(shotTypeChoices({ top: 'smash', candidates: [{ value: 'nope', score: 0.9 }, { value: 'smash', score: 0.1 }] }, 2).map(c => c.type)).toEqual(['smash'])
  })
})

describe('draftShotOrdinal: 何打目かは生きているショットの並び順 (ADL-34 #469)', () => {
  // ラリー 2 (大嶋坂井): 候補 2 を却下 → 行は 1, 3, 4。3 番の行が実際の 2 打目
  const shots = [{ id: 's1', rallyId: 'r1', shotNumber: 1 }, { id: 's3', rallyId: 'r1', shotNumber: 3 }, { id: 's4', rallyId: 'r1', shotNumber: 4 }]
  const rows: FieldStateRow[] = [
    row({ target_type: 'shot', target_id: 's1', field: 'hit_player_id', predicted_value: 'A1' }),
    row({ target_type: 'shot', target_id: 's3', field: 'hit_player_id', predicted_value: 'A2' }),
    row({ target_type: 'shot', target_id: 's4', field: 'hit_player_id', predicted_value: 'B1' }),
    row({ target_type: 'shot_candidate', target_id: 'c2', field: 'timestamp_ms', predicted_value: 5000, state: 'rejected' })
  ]
  const anchors: CandidateAnchor[] = [{ candidateId: 'c2', rallyId: 'r1', shotNumber: 2 }]
  const draft = buildRallyDrafts(rows, anchors, shots).get('r1') ?? null

  it('却下した候補は数えず、3 番の行は 2 打目、4 番は 3 打目', () => {
    expect(draftShotOrdinal(draft, { targetId: 's1', shotNumber: 1 })).toBe(1)
    expect(draftShotOrdinal(draft, { targetId: 's3', shotNumber: 3 })).toBe(2)
    expect(draftShotOrdinal(draft, { targetId: 's4', shotNumber: 4 })).toBe(3)
  })

  it('ラリー属性 (shotNumber null) は null、下書きが無ければ番号のまま', () => {
    expect(draftShotOrdinal(draft, { targetId: 'r1', shotNumber: null })).toBeNull()
    expect(draftShotOrdinal(null, { targetId: 's3', shotNumber: 3 })).toBe(3)
  })

  it('並び順 2 の打者の二択はレシーブ側 (B) になる', () => {
    const roster: AnnotationRosterEntry[] = [
      { playerId: 'A1', name: 'a1', team: 'A' }, { playerId: 'A2', name: 'a2', team: 'A' },
      { playerId: 'B1', name: 'b1', team: 'B' }, { playerId: 'B2', name: 'b2', team: 'B' }
    ]
    const rally = { servingTeam: 'A' as const, serverPosition: 'right' as const, serverPlayerId: 'A1', receiverPlayerId: 'B1', cameraNearTeam: 'A' as const }
    const ordinal = draftShotOrdinal(draft, { targetId: 's3', shotNumber: 3 }) ?? 3
    expect(hitterChoices(roster, rally, ordinal, null).map(x => x.playerId)).toEqual(['B1', 'B2'])
  })
})
