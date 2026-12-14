/**
 * useDraftUnconfirmed — 統計チャートの「未確認」の件数 (stats_draft_unconfirmed) の取得 (ADL-4 #115、ai-draft-loop REQ-023 / 024)
 *
 * useAnnotationCoverage と同じ形 (args はスコープ引数を返す関数、latest-wins)。注釈率のバッジと同じ位置に出す。
 */
import { computed, ref } from 'vue'
import type { DraftUnconfirmedRow } from '~/types/shot-stats'
import { callStatsRpc } from '~/utils/stats-dashboard/stats-rpc'
import { shouldWarn, sumUnconfirmed, unconfirmedRatio, unconfirmedTotal } from '~/utils/shot-stats/unconfirmed'

export function useDraftUnconfirmed(args: () => Record<string, unknown>) {
  const client = useSupabaseClient()
  const rows = ref<DraftUnconfirmedRow[]>([])
  const pending = ref(false)
  const loaded = ref(false)
  const error = ref<string | null>(null)
  let seq = 0

  async function execute(): Promise<void> {
    const req = ++seq
    pending.value = true
    error.value = null
    try {
      const result = await callStatsRpc<DraftUnconfirmedRow>(client, 'stats_draft_unconfirmed', args())
      if (req !== seq) return
      rows.value = result
      loaded.value = true
    } catch (e) {
      if (req !== seq) return
      error.value = e instanceof Error ? e.message : String(e)
    } finally {
      if (req === seq) pending.value = false
    }
  }

  const summary = computed(() => sumUnconfirmed(rows.value))
  const total = computed(() => unconfirmedTotal(summary.value))
  const ratio = computed(() => unconfirmedRatio(summary.value))
  const warn = computed(() => shouldWarn(summary.value))
  /** 下書きの無い試合 (群) では何も出さない */
  const hasDrafts = computed(() => rows.value.length > 0 && (total.value > 0 || summary.value.resolved_fields > 0))

  return { rows, summary, total, ratio, warn, hasDrafts, pending, loaded, error, execute }
}
