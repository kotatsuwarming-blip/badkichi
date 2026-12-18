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

export function createConfirmIo(client: AnyClient, matchId: string): ConfirmPassIo {
  return {
    async fetchStates() {
      const { data, error } = await client.rpc('ai_draft_field_states', { p_match_id: matchId })
      if (error) throw new Error(error.message)
      return (data ?? []) as FieldStateRow[]
    },
    async fetchAnchors() {
      const { data, error } = await client
        .from('ai_predictions')
        .select('target_id, anchor')
        .eq('match_id', matchId)
        .eq('target_type', 'shot_candidate')
      if (error) throw new Error(error.message)
      const seen = new Map<string, CandidateAnchor>()
      for (const row of (data ?? []) as Array<{ target_id: string, anchor: { rally_id?: string, shot_number?: number } | null }>) {
        if (seen.has(row.target_id) || !row.anchor?.rally_id || typeof row.anchor.shot_number !== 'number') continue
        seen.set(row.target_id, { candidateId: row.target_id, rallyId: row.anchor.rally_id, shotNumber: row.anchor.shot_number })
      }
      return [...seen.values()]
    },
    async confirmRally(rallyId, leadTimeMs) {
      const { data, error } = await client.rpc('confirm_rally_drafts', { p_rally_id: rallyId, p_lead_time_ms: leadTimeMs })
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
