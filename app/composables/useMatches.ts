/**
 * 【機能概要】: 所属 Group の未削除試合を match_date 降順→created_at 降順で返す Read composable
 * 【実装方針】: useAsyncData<MatchListItem[]>('matches', handler) 固定キー (ADR-007 D4)。
 *             usePlayers.ts と同型。4 選手名は PostgREST 埋め込みで解決 (EDGE-007)。
 *             matches→players は複合 FK のため、埋め込みヒントは **制約名** を使う
 *             (実地検証 2026-06-05: 単一列ヒントは PGRST200、制約名ヒントは 200 で解決。§TASK-0003 §1)。
 * interfaces.ts UseMatchesReturn / REQ-001 / REQ-201 / NFR-001 / NFR-203
 */
import type { Database } from '~/types/supabase'
import type { MatchListItem, MatchType, VideoSourceType } from '~/types/match'
import { useCurrentGroup } from '~/composables/useCurrentGroup'
import { unseenCompletion } from '~/utils/video-analysis-job/status'
import { getSeenAt } from '~/utils/video-analysis-job/seen'

export function useMatches() {
  const client = useSupabaseClient<Database>()
  const currentGroup = useCurrentGroup()

  return useAsyncData<MatchListItem[]>('matches', async () => {
    const gid = currentGroup.data.value?.group_id
    // 【未取得ガード】: group_id 未取得 (未所属/未認証) はクエリ未発行で空配列 (REQ-201)
    if (!gid) return []

    // 【埋め込み select】: 複合 FK は制約名ヒントで解決 (実地検証済)。削除済 player も name を維持
    //   するため players 側に deleted_at フィルタをかけない (EDGE-007)。
    const { data, error } = await client
      .from('matches')
      .select('id, name, match_date, match_type, created_at, video_source_type, video_source_url, completed_at, ta1:players!matches_group_id_team_a_player1_id_fkey(id, name), ta2:players!matches_group_id_team_a_player2_id_fkey(id, name), tb1:players!matches_group_id_team_b_player1_id_fkey(id, name), tb2:players!matches_group_id_team_b_player2_id_fkey(id, name), sets(winner, deleted_at), analysis_job_events(kind, created_at)')
      .eq('group_id', gid)
      .is('deleted_at', null)
      .order('match_date', { ascending: false })
      .order('created_at', { ascending: false })

    if (error) throw error

    // 【マッピング】: snake_case 列 + 埋め込み → MatchListItem[]
    return (data ?? []).map((row): MatchListItem => {
      // 録画状態を sets.winner から導出 (② B-7 / best-of-3)
      const liveSets = (row.sets ?? []).filter(s => s.deleted_at === null)
      const setsWonA = liveSets.filter(s => s.winner === 'A').length
      const setsWonB = liveSets.filter(s => s.winner === 'B').length
      // 完了は明示フラグ (completed_at) で判定。未完了でセットがあれば「記録中」。
      const recordingStatus: MatchListItem['recordingStatus']
        = row.completed_at !== null ? 'done' : liveSets.length > 0 ? 'recording' : 'none'
      return {
        id: row.id,
        name: row.name,
        matchDate: row.match_date,
        matchType: row.match_type as MatchType,
        // singles は player2 の埋め込みが null → 1 人構成
        teamA: [row.ta1, row.ta2].flatMap(p => (p ? [{ id: p.id, name: p.name }] : [])),
        teamB: [row.tb1, row.tb2].flatMap(p => (p ? [{ id: p.id, name: p.name }] : [])),
        videoSourceType: row.video_source_type as VideoSourceType,
        videoSourceUrl: row.video_source_url,
        recordingStatus,
        setsWonA,
        setsWonB,
        // 解析の完了通知 (video-analysis-job REQ-301): done / failed のうち端末でまだ見ていないもの (既読は localStorage)
        analysisNotice: unseenCompletion((row.analysis_job_events ?? []) as Array<{ kind: string, created_at: string }>, getSeenAt(row.id))?.kind ?? null
      }
    })
  })
}
