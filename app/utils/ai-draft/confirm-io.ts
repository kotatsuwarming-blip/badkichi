/**
 * 確認モードの DB 往復 (ADL-3)。Supabase client を受けて useConfirmPass の io を作る。
 * 予測の読みは RPC `ai_draft_field_states` (RLS で自 Group)、候補の宛先は ai_predictions.anchor。
 * 確定は confirm_rally_drafts / reject_rally_drafts / resolve_ai_drafts (すべて ADL-1 / 2 の SQL 関数)。
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { CandidateAnchor, FieldStateRow, ResolutionInput } from '~/types/ai-draft'
import type { ConfirmPassIo } from '~/composables/useConfirmPass'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyClient = SupabaseClient<any, any, any>

/** PostgREST は 1 回の応答を 1000 行で切る (max_rows)。1 試合の項目は数千行になるのでページで読む */
const PAGE = 1000

async function readAll<T>(fetchPage: (from: number, to: number) => PromiseLike<{ data: T[] | null, error: { message: string } | null }>): Promise<T[]> {
  const out: T[] = []
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await fetchPage(from, from + PAGE - 1)
    if (error) throw new Error(error.message)
    const rows = data ?? []
    out.push(...rows)
    if (rows.length < PAGE) return out
  }
}

export function createConfirmIo(client: AnyClient, matchId: string): ConfirmPassIo {
  return {
    async fetchStates() {
      return readAll<FieldStateRow>((from, to) => client.rpc('ai_draft_field_states', { p_match_id: matchId }).order('target_id').order('field').range(from, to))
    },
    async fetchAnchors() {
      // 候補の宛先 (anchor) と、候補の予測の写し先 (shot 行)。写しがあれば候補は行になっている (番号ではなく写しで辿る、ADL-22 #432)
      const [data, copies] = await Promise.all([
        readAll<{ id: string, target_id: string, anchor: { rally_id?: string, shot_number?: number } | null }>((from, to) => client
          .from('ai_predictions')
          .select('id, target_id, anchor')
          .eq('match_id', matchId)
          .eq('target_type', 'shot_candidate')
          .order('id')
          .range(from, to)),
        readAll<{ target_id: string, source_prediction_id: string | null }>((from, to) => client
          .from('ai_predictions')
          .select('target_id, source_prediction_id')
          .eq('match_id', matchId)
          .eq('target_type', 'shot')
          .not('source_prediction_id', 'is', null)
          .order('id')
          .range(from, to))
      ])
      const copiedTo = new Map<string, string>() // 候補の予測 id → 写し先の shot id
      for (const c of copies) if (c.source_prediction_id) copiedTo.set(c.source_prediction_id, c.target_id)
      const seen = new Map<string, CandidateAnchor>()
      for (const row of data) {
        if (!row.anchor?.rally_id || typeof row.anchor.shot_number !== 'number') continue
        let a = seen.get(row.target_id)
        if (!a) {
          a = { candidateId: row.target_id, rallyId: row.anchor.rally_id, shotNumber: row.anchor.shot_number, shotId: null }
          seen.set(row.target_id, a)
        }
        const shotId = copiedTo.get(row.id)
        if (shotId) a.shotId = shotId
      }
      return [...seen.values()]
    },
    async confirmRally(rallyId, leadTimeMs, fields) {
      // fields を渡すとその項目だけ確定 (段 2 = 時刻だけ、ADL-21a #425)。null は全項目 (p_fields を省く = 従来)
      const args = fields ? { p_rally_id: rallyId, p_lead_time_ms: leadTimeMs, p_fields: fields } : { p_rally_id: rallyId, p_lead_time_ms: leadTimeMs }
      const { data, error } = await client.rpc('confirm_rally_drafts', args)
      if (error) throw new Error(error.message)
      return (data as number | null) ?? 0
    },
    async rejectRally(rallyId, leadTimeMs) {
      const { data, error } = await client.rpc('reject_rally_drafts', { p_rally_id: rallyId, p_lead_time_ms: leadTimeMs })
      if (error) throw new Error(error.message)
      return (data as number | null) ?? 0
    },
    async resolve(items: ResolutionInput[]) {
      const { error } = await client.rpc('resolve_ai_drafts', { p_match_id: matchId, p_items: items })
      if (error) throw new Error(error.message)
    }
  }
}
