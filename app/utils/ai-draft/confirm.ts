/**
 * 確認モード (ADL-3 #114、ai-draft-loop REQ-010 〜 015) の純関数。
 *
 * `ai_draft_field_states` の行をラリーごとにまとめ (ラリー属性 / 既存ショット / 行の無いショット候補)、
 * 確信度の低い項目 (REQ-014、null は「不明」で低い扱い EDGE-003)、次の未確認ラリー (REQ-011)、
 * 項目の巡回順とキーからの訂正値 (REQ-013) を導く。composable (useConfirmPass) はこれらを組み合わせるだけ。
 */
import type { CandidateAnchor, DraftTargetType, FieldStateRow, ResolutionInput } from '~/types/ai-draft'
import { hitterTeamOf } from '~/utils/annotation/ordinal'
import { AUX_SHOT_FIELDS, HINT_FIELD } from './draft-json'
import type { AnnotationRosterEntry, EndReason, LoopWindow, ShotType } from '~/types/shot-annotation'
import type { DraftState } from './derive'
import { keyToShotType, SERVE_KEY_BINDINGS, TYPE_KEY_BINDINGS } from '~/utils/annotation/taxonomy'
import { SHOT_TYPES } from '~/types/shot-annotation'
import { slotPlayersOf } from '~/utils/video-analysis-job/slot-players'
import { loopWindowFor } from '~/utils/annotation/offset'
import type { ServerSlot } from '~/utils/serve-assist/candidate-file'

export const DEFAULT_LOW_CONFIDENCE = 0.6
export const FRAME_MS = 1000 / 30

/** 画面に出す順 (ラリー属性 → ショット列)。ここに無い項目は末尾 */
export const RALLY_FIELD_ORDER = ['start_ms', 'serving_team', 'server_player_id', 'server_position', 'end_reason', 'land', 'end_ms'] as const
/** 時刻の項目 (フレーム送りで直し、焦点で動画を止めて見せる)。end_ms の現在の値は rallies.video_end_timestamp_ms (ADL-12 #323 → ADL-19 #371 で列を追加) */
export const TIME_FIELDS = ['timestamp_ms', 'start_ms', 'end_ms', HINT_FIELD] as const
export function isTimeField(field: string | null | undefined): boolean {
  return field !== null && field !== undefined && (TIME_FIELDS as readonly string[]).includes(field)
}
export const SHOT_FIELD_ORDER = ['timestamp_ms', 'hit_player_id', 'shot_type', 'hit'] as const

/**
 * 確認モードの段 (ADL-21a #425、REQ-036、two-pass-confirm.md §2)。作者決定 2026-12-30「B で一旦試す」。
 * rally = 段 1 (ラリー属性: start_ms と時刻以外の属性)、time = 段 2 (打球時刻と終了時刻)、type = 段 3 (球種)、all = 段で絞らない (従来の巡回)。
 * 打者 (hit_player_id) と打点 (hit) はどの段の焦点にも入れず、段 3 か「全部」の Enter で候補の値のまま確定する (REQ-040)
 */
export type ConfirmPass = 'rally' | 'time' | 'type' | 'all'
export const CONFIRM_PASSES: readonly ConfirmPass[] = ['rally', 'time', 'type', 'all'] as const
export function isConfirmPass(v: unknown): v is ConfirmPass {
  return typeof v === 'string' && (CONFIRM_PASSES as readonly string[]).includes(v)
}
/** 項目が属する段。どの段にも属さない項目 (打者・打点) は null */
export function passOfField(targetType: DraftField['targetType'], field: string): Exclude<ConfirmPass, 'all'> | null {
  if (targetType === 'rally') return field === 'end_ms' ? 'time' : 'rally'
  if (field === 'timestamp_ms' || field === HINT_FIELD) return 'time' // 軌跡のヒントも段 2 で見る (ML-16 #435)
  if (field === 'shot_type') return 'type'
  return null
}
export function inPass(pass: ConfirmPass, targetType: DraftField['targetType'], field: string): boolean {
  return pass === 'all' || passOfField(targetType, field) === pass
}
/** その段の未確認 (state = draft) の項目数。all は draft.unconfirmed と同じ */
export function passUnconfirmed(draft: RallyDraft, pass: ConfirmPass): number {
  if (pass === 'all') return draft.unconfirmed
  const all = [...draft.rallyFields, ...draft.shots.flatMap(g => g.fields)]
  return all.filter(f => f.state === 'draft' && f.field !== HINT_FIELD && inPass(pass, f.targetType, f.field)).length
}
/** 既定の段: 未確認が残る最初の段 (rally → time → type)。どの段にも無ければ all (REQ-036) */
export function defaultPass(drafts: Map<string, RallyDraft>): ConfirmPass {
  for (const pass of ['rally', 'time', 'type'] as const) {
    for (const d of drafts.values()) if (passUnconfirmed(d, pass) > 0) return pass
  }
  return 'all'
}
/**
 * 一括確認 (confirm_rally_drafts) で確定する項目 (REQ-038)。null = 全項目 (従来)。
 * 段 2 は時刻だけ。段 1 を飛ばして開始時刻が未確認のまま残っていれば start_ms も含める (段 1 を強制しない、決めたこと)。
 * 段 1 はラリー属性 (時刻以外 + start_ms)。段 3 と全部は null (打者・打点を候補の値のまま確定するため)
 */
export function confirmFieldsFor(pass: ConfirmPass, draft: RallyDraft | null): string[] | null {
  if (pass === 'time') {
    const fields = ['timestamp_ms', 'end_ms']
    if (draft?.rallyFields.some(f => f.field === 'start_ms' && f.state === 'draft')) fields.push('start_ms')
    return fields
  }
  if (pass === 'rally') return RALLY_FIELD_ORDER.filter(f => f !== 'end_ms')
  return null
}
/**
 * 手で足したラリー (AI の候補からではない) でも行として出すラリー属性 (ADL-14 #329、作者の報告 2026-12-27)。
 * 候補から確定したラリーは REQ-026 の写しでこの 3 項目の予測を持つが、手動追加は持たない (prediction_id = null の corrected だけ)。
 * 予測が無い項目を state = manual の行で補い、焦点でフレームに飛べて、フレーム送りで訂正できるようにする。未確認には数えない
 */
export const MANUAL_RALLY_FIELDS = ['start_ms', 'serving_team', 'server_position'] as const
/** 行の状態。manual = AI の予測が無く人が入れた値だけがある。server = 1 打目の打者をラリーのサーバーで埋める (どちらも DB の state には無い。画面だけの区別) */
export type DraftFieldState = DraftState | 'manual' | 'server'

/** 決まり方のキー (クイックパスと同じ割当。REQ-015: 既存配置と衝突させない) */
export const END_REASON_KEYS: ReadonlyArray<[string, EndReason]> = [
  ['1', 'floor'], ['2', 'net'], ['3', 'not_over'], ['4', 'body'], ['5', 'service_fault'], ['6', 'unknown']
]

export interface DraftField {
  targetType: Extract<DraftTargetType, 'rally' | 'shot' | 'shot_candidate'>
  targetId: string
  field: string
  state: DraftFieldState
  predictionId: string | null
  predicted: unknown
  resolved: unknown
  score: number | null
  /** 確信度が閾値未満、または不明 (EDGE-003) */
  low: boolean
  /** 1 打目の打者の記録がラリーのサーバーと違う (ADL-17 #357)。直すのは人 */
  serverMismatch?: boolean
}

export interface DraftShotGroup {
  /** shot = 行がある / candidate = 行の無いショット候補 (一括確認で行が作られる) */
  kind: 'shot' | 'candidate'
  targetId: string
  shotNumber: number
  fields: DraftField[]
  /** 軌跡のヒント (ML-16 #435): 行にならない候補。field は hint_ms だけ。未確認・低確信度の数に入れないが、焦点は Tab で飛べる (low) */
  hint?: boolean
}

export interface RallyDraft {
  rallyId: string
  rallyFields: DraftField[]
  shots: DraftShotGroup[]
  /** state = draft の項目数 (ラリー属性 + ショット + 候補) */
  unconfirmed: number
  /** 確信度の低い未確認の項目数 */
  low: number
}

/** 巡回の 1 マス (ArrowUp / Down で移動する単位) */
export interface FocusTarget {
  targetType: DraftField['targetType']
  targetId: string
  field: string
  /** 候補・ショットの打順。ラリー属性は null */
  shotNumber: number | null
}

export function isLowConfidence(score: number | null | undefined, threshold = DEFAULT_LOW_CONFIDENCE): boolean {
  return score === null || score === undefined || Number.isNaN(score) || score < threshold
}

function orderOf(list: readonly string[], field: string): number {
  const i = list.indexOf(field)
  return i === -1 ? list.length : i
}

function toField(row: FieldStateRow, threshold: number): DraftField {
  return {
    targetType: row.target_type as DraftField['targetType'],
    targetId: row.target_id,
    field: row.field,
    state: row.state,
    predictionId: row.prediction_id,
    predicted: row.predicted_value,
    resolved: row.resolved_value,
    score: row.score,
    low: row.state === 'draft' && isLowConfidence(row.score, threshold)
  }
}

/**
 * 行をラリーごとにまとめる。rally_candidate (ラリー行の無い候補) はラリー確認 (serve-start-assist) の対象なのでここでは扱わない。
 * 行の無いショット候補は anchor でラリーに紐づけ、打順でショット列に混ぜる。
 */
export function buildRallyDrafts(
  rows: FieldStateRow[],
  anchors: CandidateAnchor[],
  shots: Array<{ id: string, rallyId: string, shotNumber: number }>,
  threshold = DEFAULT_LOW_CONFIDENCE,
  /** ラリーのサーバー (rallies.server_player_id)。1 打目の打者はこれで埋める (ADL-17 #357)。無ければ従来どおり二択 */
  serverOf: (rallyId: string) => string | null = () => null
): Map<string, RallyDraft> {
  const anchorOf = new Map(anchors.map(a => [a.candidateId, a]))
  const shotOf = new Map(shots.map(s => [s.id, s]))
  // 一括確認で shot 行が作られても、候補 (shot_candidate) の行は draft のまま残る (確定は写し先に書く、REQ-026)。
  // 写しがある候補 (anchor.shotId) は済んだものとして出さない (出すと未確認が 0 にならず、同じラリーに留まる)。
  // 写しの無い古い行は宛先の番号で見る (ADL-22 #432: 打順を振り直しても写し済みの候補が二重に出ないよう、番号より写しを先に見る)
  const shotAt = new Set(shots.map(s => `${s.rallyId}:${s.shotNumber}`))
  const out = new Map<string, RallyDraft>()
  const ensure = (rallyId: string): RallyDraft => {
    let d = out.get(rallyId)
    if (!d) {
      d = { rallyId, rallyFields: [], shots: [], unconfirmed: 0, low: 0 }
      out.set(rallyId, d)
    }
    return d
  }
  const groupOf = (d: RallyDraft, kind: DraftShotGroup['kind'], targetId: string, shotNumber: number): DraftShotGroup => {
    let g = d.shots.find(s => s.targetId === targetId)
    if (!g) {
      g = { kind, targetId, shotNumber, fields: [] }
      d.shots.push(g)
    }
    return g
  }
  for (const row of rows) {
    if ((AUX_SHOT_FIELDS as readonly string[]).includes(row.field)) continue // 補助項目は画面に出さない (DB 側でも除かれる。VAJ-4d #273)
    if (row.target_type === 'rally') {
      ensure(row.target_id).rallyFields.push(toField(row, threshold))
    } else if (row.target_type === 'shot') {
      const shot = shotOf.get(row.target_id)
      if (!shot) continue // 削除済みのショット (EDGE-001 相当)
      groupOf(ensure(shot.rallyId), 'shot', shot.id, shot.shotNumber).fields.push(toField(row, threshold))
    } else if (row.target_type === 'shot_candidate') {
      const a = anchorOf.get(row.target_id)
      if (!a || a.shotId || shotAt.has(`${a.rallyId}:${a.shotNumber}`)) continue
      if (row.field === HINT_FIELD) {
        if (row.state !== 'draft') continue // 行にした (corrected) / 無いとした (rejected) ヒントは消える
        const g = groupOf(ensure(a.rallyId), 'candidate', a.candidateId, a.shotNumber)
        g.hint = true
        g.fields.push({ ...toField(row, threshold), low: true })
        continue
      }
      groupOf(ensure(a.rallyId), 'candidate', a.candidateId, a.shotNumber).fields.push(toField(row, threshold))
    }
  }
  // 手で足したショット (予測が 1 つも無い shot 行、REQ-037 の手動追加) は時刻の行を manual で出す (ADL-22 #432)。
  // 焦点でそのフレームに飛び、フレーム送りで直せる。予測の無いラリー (下書きが無い) には出さない
  for (const s of shots) {
    const d = out.get(s.rallyId)
    if (!d || d.shots.some(g => g.targetId === s.id)) continue
    d.shots.push({ kind: 'shot', targetId: s.id, shotNumber: s.shotNumber, fields: [
      { targetType: 'shot', targetId: s.id, field: 'timestamp_ms', state: 'manual', predictionId: null, predicted: null, resolved: null, score: null, low: false }
    ] })
  }
  for (const d of out.values()) {
    // 手で足したラリーの補い (ADL-14): 予測の無いラリー属性を manual の行で出す (記録の列に人の値が出る)
    for (const field of MANUAL_RALLY_FIELDS) {
      if (!d.rallyFields.some(f => f.field === field)) {
        d.rallyFields.push({ targetType: 'rally', targetId: d.rallyId, field, state: 'manual', predictionId: null, predicted: null, resolved: null, score: null, low: false })
      }
    }
    d.rallyFields.sort((x, y) => orderOf(RALLY_FIELD_ORDER, x.field) - orderOf(RALLY_FIELD_ORDER, y.field))
    d.shots.sort((x, y) => x.shotNumber - y.shotNumber || (x.kind === 'shot' ? -1 : 1))
    applyServerToFirstShot(d, serverOf(d.rallyId))
    for (const g of d.shots) g.fields.sort((x, y) => orderOf(SHOT_FIELD_ORDER, x.field) - orderOf(SHOT_FIELD_ORDER, y.field))
    const all = [...d.rallyFields, ...d.shots.flatMap(g => g.fields)]
    d.unconfirmed = all.filter(f => f.state === 'draft' && f.field !== HINT_FIELD).length // ヒントは未確認に数えない (ML-16)
    d.low = all.filter(f => f.field !== HINT_FIELD).filter(f => f.low).length
  }
  return out
}

/**
 * 1 打目 (サーブ) の打者はラリーのサーバーと同じはずなので二択で聞かない (ADL-17 #357、inbox #355)。
 * - 未確認 (draft) なら state = server にし、値はサーバー。焦点にも未確認にも入れない。一括確認の前に serverFixups で corrected を書く
 * - 確認・訂正済みでサーバーと違えば serverMismatch を立てる (直すのは人。焦点には残す)
 */
function applyServerToFirstShot(d: RallyDraft, server: string | null): void {
  if (!server) return
  const first = liveShotGroups(d)[0] // 1 打目 = 生きているショットの先頭 (ADL-34 #469。候補 1 を却下した後は次の行)
  for (const g of d.shots) {
    if (g !== first) continue
    for (const f of g.fields) {
      if (f.field !== 'hit_player_id') continue
      if (f.state === 'draft') {
        f.state = 'server'
        f.resolved = server
        f.low = false
      } else if (f.state !== 'rejected') {
        const cur = scalarOf(f.resolved ?? f.predicted)
        if (cur !== null && cur !== server) f.serverMismatch = true
      }
    }
  }
}

/** 一括確認の前に書く訂正: state = server の項目で AI の予測がサーバーと違うもの (一括確認は予測の値で確定するため)。同じなら不要 */
export function serverFixups(draft: RallyDraft | null): ResolutionInput[] {
  if (!draft) return []
  const out: ResolutionInput[] = []
  for (const g of draft.shots) {
    for (const f of g.fields) {
      if (f.state !== 'server') continue
      const server = scalarOf(f.resolved)
      if (server === null || scalarOf(f.predicted) === server) continue
      out.push({ prediction_id: f.predictionId, target_type: f.targetType, target_id: f.targetId, field: f.field, kind: 'corrected', value: server, lead_time_ms: 0 })
    }
  }
  return out
}

/** 「このショットは無い」の計画 (ADL-23 #434): 候補には却下の判断、行には論理削除 (+ 元の候補の却下) */
export interface RejectShotPlan {
  items: ResolutionInput[]
  /** 論理削除する shot 行 (打順の大きい順。削除のたびに以降が −1 されるため) */
  shotIds: string[]
}

/**
 * 焦点のショット (行になった shot も、行の無い候補も) を「無い」とする計画 (ADL-23 #434、作者の報告 2026-12-31)。
 * 段 1 の Enter (ADL-21a) や「ここにショットを足す」(ADL-22) で候補は行になるので、候補だけを対象にした rejectCandidateItems では − が効かなくなる。
 * - 候補: 従来どおり全項目に rejected
 * - 行: 論理削除。元の候補 (anchor.shotId で辿る) があればその全項目に rejected (学習用の負例 no_shot を保つ、REQ-027)。手で足した行は削除だけ
 * - through = true は同じラリーの以降 (打順が大きい) の行と候補も
 */
export function rejectShotPlan(
  draft: RallyDraft | null, rows: FieldStateRow[], anchors: CandidateAnchor[], target: FocusTarget | null,
  opts: { through: boolean, leadTimeMs: number }
): RejectShotPlan {
  const none: RejectShotPlan = { items: [], shotIds: [] }
  if (!draft || !target || target.shotNumber === null || (target.targetType !== 'shot' && target.targetType !== 'shot_candidate')) return none
  const from = target.shotNumber
  const groups = draft.shots.filter(g => g.targetId === target.targetId || (opts.through && g.shotNumber > from))
  const items: ResolutionInput[] = []
  const shotIds: string[] = []
  const pushCandidate = (candidateId: string, fields: Array<{ field: string, state: DraftFieldState, predictionId: string | null }>): void => {
    for (const f of fields) {
      if (f.state === 'rejected') continue
      items.push({ prediction_id: f.predictionId, target_type: 'shot_candidate', target_id: candidateId, field: f.field, kind: 'rejected', value: null, lead_time_ms: items.length === 0 ? opts.leadTimeMs : 0 })
    }
  }
  for (const g of groups) { // 判断は打順の昇順 (焦点のものが先頭 = lead_time を持つ)
    if (g.kind === 'candidate') {
      pushCandidate(g.targetId, g.fields)
      continue
    }
    shotIds.push(g.targetId)
    const source = anchors.find(a => a.shotId === g.targetId)
    if (!source) continue
    const candRows = rows.filter(r => r.target_type === 'shot_candidate' && r.target_id === source.candidateId && !(AUX_SHOT_FIELDS as readonly string[]).includes(r.field))
    pushCandidate(source.candidateId, candRows.map(r => ({ field: r.field, state: r.state, predictionId: r.prediction_id })))
  }
  const numberOf = new Map(groups.map(g => [g.targetId, g.shotNumber]))
  shotIds.sort((a, b) => (numberOf.get(b) ?? 0) - (numberOf.get(a) ?? 0)) // 削除は打順の大きい順
  return { items, shotIds }
}

/**
 * 現在のフレームに足すショットの挿入位置 (0 始まり。ADL-22 #432、REQ-037 の手動追加)。
 * 行は打順で並んでいる前提。時刻が ms 以上の最初の行の前に入れる (同じ時刻なら前)。時刻の無い行は比べない (飛ばす)
 */
export function shotInsertPosition(shots: Array<{ timeMs: number | null }>, ms: number): number {
  const i = shots.findIndex(s => s.timeMs !== null && s.timeMs >= ms)
  return i === -1 ? shots.length : i
}

/** 巡回順: ラリー属性 → ショット (打順) の項目。サーバーで埋めた項目 (state = server) は飛ばす。段 (ADL-21a) を渡すとその段の項目だけ */
export function focusTargets(draft: RallyDraft | null, pass: ConfirmPass = 'all'): FocusTarget[] {
  if (!draft) return []
  return [
    ...draft.rallyFields.filter(f => inPass(pass, f.targetType, f.field)).map(f => ({ targetType: f.targetType, targetId: f.targetId, field: f.field, shotNumber: null })),
    ...draft.shots.flatMap(g => g.fields.filter(f => f.state !== 'server' && inPass(pass, f.targetType, f.field)).map(f => ({ targetType: f.targetType, targetId: f.targetId, field: f.field, shotNumber: g.shotNumber })))
  ]
}

/** 段 3 の打球窓の開始の上限: 直前の打がこれより前でも、ここから流す (クリアの滞空 1.5 秒前後が収まる長さ) */
export const SHOT_FOCUS_BEFORE_MAX_MS = 2000

/**
 * 段 3 (球種) の焦点のショットの打球窓 (ADL-27 #444): 直前の打球時刻 (2 秒より前なら 2 秒前。直前の打が無い 1 打目は
 * 種別パスと同じ 0.9 秒前) から、打球の 0.9 秒後 (行き先が見える長さ、`hitSearch`) まで。球種は飛んでくる軌道と打った後の
 * 行き先で決まるので、静止画ではなく直前の打から流す (種別パスの 2026-08-03 再設計と同じ理由)。
 * shots は同じラリーの行 (打順と時刻)。直前の打は shotNumber が小さい行のうち時刻のある最後のもの
 */
export function shotFocusWindow(anchorMs: number, shotNumber: number | null, shots: { shotNumber: number, ms: number | null }[]): LoopWindow {
  const base = loopWindowFor('hitSearch', anchorMs)
  const prev = shotNumber === null
    ? null
    : shots.filter(s => s.shotNumber < shotNumber && s.ms !== null).sort((a, b) => a.shotNumber - b.shotNumber).pop()?.ms ?? null
  if (prev === null || prev >= anchorMs) return base
  return { fromMs: Math.max(prev, anchorMs - SHOT_FOCUS_BEFORE_MAX_MS, 0), toMs: base.toMs }
}

export function findField(draft: RallyDraft | null, target: FocusTarget | null): DraftField | null {
  if (!draft || !target) return null
  const pool = target.targetType === 'rally' ? draft.rallyFields : draft.shots.find(g => g.targetId === target.targetId)?.fields ?? []
  return pool.find(f => f.field === target.field) ?? null
}

/** from の次 (末尾なら先頭へ回る) の確信度の低い項目。無ければ null (REQ-014) */
export function nextLowIndex(draft: RallyDraft | null, targets: FocusTarget[], from: number): number | null {
  if (!draft || targets.length === 0) return null
  for (let step = 1; step <= targets.length; step++) {
    const i = (from + step) % targets.length
    const f = findField(draft, targets[i] ?? null)
    if (f?.low) return i
  }
  return null
}

/**
 * 次の未確認ラリー (REQ-011): from より後ろを順に見て、無ければ先頭から from の手前まで。
 * 下書きの無いラリーは飛ばす。全部確認済みなら null。
 */
export function nextUnconfirmedRallyId(order: string[], drafts: Map<string, RallyDraft>, from: number, pass: ConfirmPass = 'all'): string | null {
  const n = order.length
  for (let step = 1; step <= n; step++) {
    const id = order[(from + step) % n]
    if (!id) continue
    const d = drafts.get(id)
    if (d && passUnconfirmed(d, pass) > 0) return id
  }
  return null
}

/** モードバーの進捗: 下書きのあるラリーのうち、未確認が 0 のもの (段を渡せばその段の未確認で数える、ADL-21a) */
export function confirmProgress(order: string[], drafts: Map<string, RallyDraft>, pass: ConfirmPass = 'all'): { done: number, total: number, nextRallyId: string | null } {
  const withDraft = order.filter(id => drafts.has(id))
  const done = withDraft.filter((id) => {
    const d = drafts.get(id)
    return !d || passUnconfirmed(d, pass) === 0
  }).length
  return { done, total: withDraft.length, nextRallyId: nextUnconfirmedRallyId(order, drafts, -1, pass) }
}

/** 候補の名前 (打者の二択は何打目かの偶奇で決まる: 奇数打 = サーブ側)。shotNumber は生きているショットの並び順 (draftShotOrdinal、ADL-34 #469) */
export function hitterCandidates(roster: AnnotationRosterEntry[], servingTeam: 'A' | 'B', shotNumber: number): AnnotationRosterEntry[] {
  const team = hitterTeamOf(shotNumber, servingTeam)
  return roster.filter(p => p.team === team)
}

/** 生きているショット (行、または却下されていない候補) の中での並び順 (1 始まり)。ADL-34 #469: 却下で shot_number に穴が空いても 2 打目はレシーブ側。
 * 見つからなければ shotNumber をそのまま返す */
export function draftShotOrdinal(draft: RallyDraft | null, target: { targetId: string, shotNumber: number | null }): number | null {
  if (target.shotNumber === null) return null
  if (!draft) return target.shotNumber
  const live = liveShotGroups(draft)
  const i = live.findIndex(g => g.targetId === target.targetId)
  return i === -1 ? target.shotNumber : i + 1
}

function liveShotGroups(draft: RallyDraft): DraftShotGroup[] {
  return draft.shots
    .filter(g => g.kind === 'shot' || g.fields.some(f => f.state !== 'rejected'))
    .sort((a, b) => a.shotNumber - b.shotNumber)
}

export interface HitterChoice {
  key: string
  playerId: string
  name: string
  /** サーブ時点の画面のスロット (手前 / 奥 × 画面の左 / 右)。ラリーの情報が足りなければ null */
  slot: ServerSlot | null
  /** AI の予測 (焦点の項目の predicted) と同じ選手 */
  predicted: boolean
}

/** 打者の二択に名前・サーブ時点のコート位置・AI の予測の印を添える (ADL-16 #349)。
 * 位置は rallies の確定値 (サーブ側 / 左右 / サーバー / レシーバー / カメラ手前) とチームの選手から slotPlayersOf (VAJ-4d) で引く。
 * 引けない (camera_near_team が無い、相方が揃わない) ときは名前だけ */
export function hitterChoices(
  roster: AnnotationRosterEntry[],
  rally: { servingTeam: 'A' | 'B', serverPosition?: 'left' | 'right' | null, serverPlayerId: string, receiverPlayerId: string, cameraNearTeam?: 'A' | 'B' | null },
  shotNumber: number,
  predictedPlayerId: string | null
): HitterChoice[] {
  const cands = hitterCandidates(roster, rally.servingTeam, shotNumber).slice(0, 2)
  let slotOf = new Map<string, ServerSlot>()
  if (rally.serverPosition && rally.cameraNearTeam) {
    const teams = { A: roster.filter(p => p.team === 'A').map(p => p.playerId), B: roster.filter(p => p.team === 'B').map(p => p.playerId) }
    const sp = slotPlayersOf({
      serving_team: rally.servingTeam, server_position: rally.serverPosition, server_player_id: rally.serverPlayerId,
      receiver_player_id: rally.receiverPlayerId, camera_near_team: rally.cameraNearTeam
    }, teams)
    if (sp) slotOf = new Map(Object.entries(sp).map(([slot, pid]) => [pid as string, slot as ServerSlot]))
  }
  return cands.map((p, i) => ({ key: String(i + 1), playerId: p.playerId, name: p.name, slot: slotOf.get(p.playerId) ?? null, predicted: predictedPlayerId !== null && p.playerId === predictedPlayerId }))
}

export interface ShotTypeChoice {
  /** 種別パスと同じ固定キー (1 打目はサーブ 3 択)。キーの無い種別は null (unknown 以外は全部ある) */
  key: string | null
  type: ShotType
  /** 候補の確率 (0〜1) */
  score: number
  /** AI の 1 位 (= 現在の値になる top) */
  top: boolean
}

const SHOT_TYPE_SET: ReadonlySet<string> = new Set(SHOT_TYPES)

/** 球種の候補 (VAJ-7c #415、shot-type-draft.md §3-4): 予測が `{ top, candidates }` の候補形なら score 降順に 3 つまで、種別パスのキーを添えて返す。
 * 文字列だけの予測 (旧版の下書き) や候補が無いときは空 (画面は今までの hint のまま)。知らない種別は捨てる */
export function shotTypeChoices(predicted: unknown, shotNumber: number, limit = 3): ShotTypeChoice[] {
  if (!predicted || typeof predicted !== 'object') return []
  const v = predicted as { top?: unknown, candidates?: unknown }
  if (!Array.isArray(v.candidates)) return []
  const keyOf = new Map<string, string>((shotNumber === 1 ? SERVE_KEY_BINDINGS : TYPE_KEY_BINDINGS).map(([k, t]) => [t, k]))
  const seen = new Set<string>()
  return v.candidates
    .filter((c): c is { value: string, score: number } => !!c && typeof c === 'object' && typeof (c as { value?: unknown }).value === 'string' && SHOT_TYPE_SET.has((c as { value: string }).value))
    .map(c => ({ value: c.value as ShotType, score: typeof c.score === 'number' ? c.score : 0 }))
    .sort((a, b) => b.score - a.score)
    .filter(c => !seen.has(c.value) && seen.add(c.value))
    .slice(0, limit)
    .map(c => ({ key: keyOf.get(c.value) ?? null, type: c.value, score: c.score, top: c.value === v.top }))
}

export interface KeyContext {
  roster: AnnotationRosterEntry[]
  servingTeam: 'A' | 'B'
}

/**
 * 焦点の項目に対するキー入力を訂正値に変える (REQ-013: 種別と打者はキー)。該当しなければ null。
 * - shot_type: 種別パスと同じ割当 (1 打目はサーブ三択)
 * - hit_player_id: 1 / 2 で二択
 * - end_reason: クイックパスと同じ 1〜6
 */
export function keyToCorrection(target: FocusTarget, key: string, ctx: KeyContext): { value: ShotType | EndReason | string } | null {
  if (target.field === 'shot_type' && target.shotNumber !== null) {
    const t = keyToShotType(key, target.shotNumber)
    return t ? { value: t } : null
  }
  if (target.field === 'hit_player_id' && target.shotNumber !== null) {
    const idx = key === '1' ? 0 : key === '2' ? 1 : null
    if (idx === null) return null
    const p = hitterCandidates(ctx.roster, ctx.servingTeam, target.shotNumber)[idx]
    return p ? { value: p.playerId } : null
  }
  if (target.field === 'end_reason') {
    const r = END_REASON_KEYS.find(([k]) => k === key)?.[1]
    return r ? { value: r } : null
  }
  return null
}

/**
 * ショット候補 (行の無いショット) を「無い」とする却下の項目 (ADL-7 #296、REQ-005 追補 2026-12-27)。
 * 焦点が候補でなければ空。through = true なら同じラリーの以降 (打順が大きい) の候補も一緒に却下する「ここから後は無い」。
 * 候補の全項目 (状態を問わず、既に却下済みは除く) に kind = rejected を書く。全項目が rejected の候補は一括確認で shot 行を作らない
 * (confirm_rally_drafts の条件)。既存の shot 行は対象にしない (行の削除は別のパス)。lead_time は先頭の 1 件だけに付ける
 */
export function rejectCandidateItems(draft: RallyDraft | null, target: FocusTarget | null, opts: { through: boolean, leadTimeMs: number }): ResolutionInput[] {
  if (!draft || !target || target.targetType !== 'shot_candidate' || target.shotNumber === null) return []
  const from = target.shotNumber
  const groups = draft.shots.filter(g => g.kind === 'candidate' && (g.targetId === target.targetId || (opts.through && g.shotNumber > from)))
  const items: ResolutionInput[] = []
  for (const g of groups) {
    for (const f of g.fields) {
      if (f.state === 'rejected') continue
      items.push({
        prediction_id: f.predictionId, target_type: 'shot_candidate', target_id: g.targetId, field: f.field,
        kind: 'rejected', value: null, lead_time_ms: items.length === 0 ? opts.leadTimeMs : 0
      })
    }
  }
  return items
}

/**
 * 焦点の項目で動画を止めて見せる時刻 (ADL-9 #313、作者の指示 2026-12-27)。
 * 打球時刻 / 開始時刻 / 終了時刻の項目なら、現在の値 (行の値) を優先し、無ければ予測 (訂正済みならその値)。時刻以外の項目は null (動画を動かさない)
 */
export function focusSeekMs(target: FocusTarget | null, field: DraftField | null, currentValue: string | number | null): number | null {
  if (!target || !isTimeField(target.field)) return null
  if (typeof currentValue === 'number') return currentValue
  const p = field ? scalarOf(field.resolved ?? field.predicted) : null
  return typeof p === 'number' ? p : null
}

/** フレーム送り (30 fps 固定の近似。REQ-013「時刻はフレーム送り」) */
export function stepFrames(ms: number, frames: number): number {
  return Math.max(0, Math.round(ms + frames * FRAME_MS))
}

/** 予測値の表示用 (shot_type は { top } 形式も来る。設計 draft-json-v1) */
export function scalarOf(value: unknown): string | number | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'number' || typeof value === 'string') return value
  if (typeof value === 'object') {
    const v = value as Record<string, unknown>
    if (typeof v.top === 'string') return v.top
    if (typeof v.x === 'number' && typeof v.y === 'number') return `(${v.x.toFixed(2)}, ${v.y.toFixed(2)})`
  }
  return String(value)
}
