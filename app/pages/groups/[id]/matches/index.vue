<script setup lang="ts">
/**
 * 【機能概要】: 試合管理一覧ページ (/groups/[id]/matches)
 * 【実装方針】:
 *   - 一覧取得: useMatches() で未削除試合を match_date 降順で取得・表示 (REQ-001 / TASK-0003)
 *   - 表示: 試合名（未入力時は対戦カード A1・A2 vs B1・B2）+ 試合日付 (NFR-203)
 *   - 空状態: 0 件で説明文 + 「試合を追加」CTA (REQ-201)
 *   - 選手不足: usePlayers 未削除ロスター < 2 人 (singles の最小) で追加 disabled + players 導線 (REQ-203)
 *   - 追加/編集: MatchesMatchFormModal を create/edit mode で開き saved 後 refresh (機能2/3)
 *   - 削除: 確認ダイアログ → 承認で useDeleteMatch → refresh (REQ-105 / 機能4)
 *   - layout 無指定: default.vue 自動継承 (ADR-011 D1)
 *   - page から supabase 直叩き禁止 (REQ-403)
 * 🔵 REQ-001 / REQ-004 / REQ-105 / REQ-201 / REQ-203 / REQ-403 / NFR-203 / EDGE-006 / EDGE-007
 */

import { computed, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { useMatches } from '~/composables/useMatches'
import { usePlayers } from '~/composables/usePlayers'
import { useDeleteMatch } from '~/composables/useDeleteMatch'
import { useToastErrors } from '~/composables/useToastErrors'
import type { MatchListItem } from '~/types/match'

const route = useRoute()
const { t } = useI18n()

// 一覧取得（composable 経由・supabase 直叩き禁止, REQ-403）
const { data: matches, pending, error, refresh } = useMatches()

// 選手不足判定（REQ-203）。選択肢は未削除ロスター
const { data: players } = usePlayers()
// singles なら 2 人で試合を作れる。doubles の 4 人要件はフォーム検証 (player_required) が担う
const hasEnoughPlayers = computed(() => (players.value?.length ?? 0) >= 2)
const playersPath = computed(() => `/groups/${route.params.id}/players`)

// 削除（確認ダイアログ → 承認で実行）
const { deleteMatch, pending: deletePending } = useDeleteMatch()
const { showError } = useToastErrors()

// モーダル状態
const modalOpen = ref(false)
const modalMode = ref<'create' | 'edit'>('create')
const editTarget = ref<MatchListItem | undefined>(undefined)

// 削除確認ダイアログ状態
const confirmOpen = ref(false)
const deleteTarget = ref<MatchListItem | null>(null)

// 試合名 or 対戦カード（NFR-203）。選手名は useMatches が埋め込みで解決済み（削除済も維持, EDGE-007）
function cardLabel(m: MatchListItem): string {
  const a = m.teamA.map(p => p.name).join('・') // singles=1 人 / doubles=2 人
  const b = m.teamB.map(p => p.name).join('・')
  return `${a} ${t('matches.versus')} ${b}`
}
function titleOf(m: MatchListItem): string {
  return m.name && m.name.length > 0 ? m.name : cardLabel(m)
}

function openCreate() {
  modalMode.value = 'create'
  editTarget.value = undefined
  modalOpen.value = true
}
function openEdit(m: MatchListItem) {
  modalMode.value = 'edit'
  editTarget.value = m
  modalOpen.value = true
}
async function onSaved() {
  modalOpen.value = false // モーダルを閉じる責務は本 page（TASK-0008 は emit のみ）
  await refresh()
}

function askDelete(m: MatchListItem) {
  deleteTarget.value = m
  confirmOpen.value = true // 確認ダイアログを開く（REQ-105）
}
async function onDeleteApprove() {
  if (!deleteTarget.value) return
  const { error: deleteError } = await deleteMatch(deleteTarget.value.id) // composable 経由（REQ-403）
  if (deleteError) {
    showError(deleteError) // 通信 / RLS → toast（EDGE-010）
    return
  }
  confirmOpen.value = false
  deleteTarget.value = null
  await refresh() // 一覧から除外（EDGE-006）
}

// 取得エラーを toast 通知（error-handling §6④）
watch(error, (e) => {
  if (e) showError(e)
})
</script>

<template>
  <UContainer class="py-8">
    <div class="flex max-w-2xl flex-col gap-6 mx-auto">
      <div class="flex items-center justify-between">
        <h1 class="text-2xl font-bold">
          {{ t('matches.title') }}
        </h1>
        <div class="flex items-center gap-2">
          <UButton
            color="neutral"
            variant="ghost"
            icon="i-lucide-bar-chart-3"
            :to="`/groups/${route.params.id}/stats`"
            :label="t('matches.groupStats')"
            data-testid="group-stats-link"
          />
          <UButton
            :label="t('matches.add')"
            icon="i-lucide-plus"
            :disabled="!hasEnoughPlayers"
            @click="openCreate"
          />
        </div>
      </div>

      <!-- 選手不足の説明 + 導線（REQ-203） -->
      <UAlert
        v-if="!hasEnoughPlayers"
        color="warning"
        variant="subtle"
        :title="t('matches.notEnoughPlayers')"
      >
        <template #actions>
          <UButton
            :to="playersPath"
            variant="link"
            :label="t('matches.goToPlayers')"
          />
        </template>
      </UAlert>

      <!-- ローディング -->
      <div v-if="pending">
        <USkeleton class="mb-2 h-14 w-full" />
        <USkeleton class="mb-2 h-14 w-full" />
        <USkeleton class="h-14 w-full" />
      </div>

      <!-- 空状態（REQ-201） -->
      <div
        v-else-if="!matches || matches.length === 0"
        class="rounded-lg border border-dashed border-gray-300 p-8 text-center text-gray-500"
      >
        <p class="mb-4">
          {{ t('matches.empty') }}
        </p>
        <UButton
          :label="t('matches.add')"
          icon="i-lucide-plus"
          :disabled="!hasEnoughPlayers"
          @click="openCreate"
        />
      </div>

      <!-- 一覧 -->
      <ul
        v-else
        class="flex flex-col gap-2"
      >
        <li
          v-for="m in matches"
          :key="m.id"
          class="flex items-center justify-between rounded-lg border border-gray-200 p-3"
        >
          <div class="flex flex-col gap-1">
            <span class="font-medium">{{ titleOf(m) }}</span>
            <div class="flex items-center gap-2">
              <span class="text-sm text-gray-500">{{ m.matchDate }}</span>
              <UBadge
                color="neutral"
                variant="outline"
                size="sm"
                :data-testid="`match-type-${m.id}`"
              >
                {{ t(`matches.matchTypeOptions.${m.matchType}`) }}
              </UBadge>
              <UBadge
                v-if="m.recordingStatus === 'done'"
                color="primary"
                variant="subtle"
                size="sm"
                :data-testid="`status-${m.id}`"
              >
                {{ t('matches.statusDone') }}（{{ m.setsWonA }}-{{ m.setsWonB }}）
              </UBadge>
              <UBadge
                v-else-if="m.recordingStatus === 'recording'"
                color="warning"
                variant="subtle"
                size="sm"
                :data-testid="`status-${m.id}`"
              >
                {{ t('matches.statusRecording') }}
              </UBadge>
            </div>
          </div>
          <div class="flex items-center gap-2">
            <UButton
              v-if="m.recordingStatus !== 'none'"
              color="primary"
              variant="ghost"
              size="sm"
              icon="i-lucide-bar-chart-3"
              :to="`/groups/${route.params.id}/matches/${m.id}/stats`"
              :aria-label="t('matches.stats')"
              :label="t('matches.stats')"
              :data-testid="`stats-${m.id}`"
            />
            <UButton
              v-if="m.recordingStatus !== 'none'"
              color="primary"
              variant="ghost"
              size="sm"
              icon="i-lucide-tags"
              :to="`/groups/${route.params.id}/matches/${m.id}/annotate`"
              :aria-label="t('matches.annotate')"
              :label="t('matches.annotate')"
              :data-testid="`annotate-${m.id}`"
            />
            <UButton
              color="primary"
              variant="ghost"
              size="sm"
              icon="i-lucide-upload"
              :to="`/groups/${route.params.id}/matches/${m.id}/video`"
              :aria-label="t('matches.video')"
              :label="t('matches.video')"
              :data-testid="`video-${m.id}`"
            />
            <UButton
              color="primary"
              variant="soft"
              size="sm"
              icon="i-lucide-list-checks"
              :to="`/groups/${route.params.id}/matches/${m.id}/review`"
              :aria-label="t('matches.review')"
              :label="t('matches.review')"
              :data-testid="`review-${m.id}`"
            />
            <!-- 解析結果のある試合はラリー確認が主経路。ライブ記録は動画の無い試合向けとして控えめに (serve-start-assist REQ-205) -->
            <UButton
              :color="m.hasCandidates ? 'neutral' : 'primary'"
              :variant="m.hasCandidates ? 'ghost' : 'soft'"
              size="sm"
              icon="i-lucide-circle-dot"
              :to="`/groups/${route.params.id}/matches/${m.id}/record`"
              :aria-label="m.hasCandidates ? t('matches.recordFallback') : t('matches.record')"
              :label="m.hasCandidates ? t('matches.recordFallback') : t('matches.record')"
              :data-testid="`record-${m.id}`"
            />
            <UButton
              color="neutral"
              variant="ghost"
              size="sm"
              icon="i-lucide-pencil"
              :aria-label="t('matches.edit')"
              :label="t('matches.edit')"
              @click="openEdit(m)"
            />
            <UButton
              color="error"
              variant="ghost"
              size="sm"
              icon="i-lucide-trash-2"
              :aria-label="t('matches.delete')"
              :label="t('matches.delete')"
              :disabled="deletePending"
              @click="askDelete(m)"
            />
          </div>
        </li>
      </ul>
    </div>

    <MatchesMatchFormModal
      v-model:open="modalOpen"
      :mode="modalMode"
      :match="editTarget"
      @saved="onSaved"
    />

    <!-- 削除確認ダイアログ（REQ-105） -->
    <UModal v-model:open="confirmOpen">
      <template #content>
        <div class="p-4">
          <h2 class="text-lg font-semibold mb-2">
            {{ t('matches.deleteConfirmTitle') }}
          </h2>
          <p class="mb-4 text-gray-600">
            {{ t('matches.deleteConfirmMessage') }}
          </p>
          <div class="flex justify-end gap-2">
            <UButton
              color="neutral"
              variant="ghost"
              :label="t('matches.cancel')"
              :disabled="deletePending"
              @click="confirmOpen = false"
            />
            <UButton
              color="error"
              :label="t('matches.deleteConfirmApprove')"
              :loading="deletePending"
              :disabled="deletePending"
              @click="onDeleteApprove"
            />
          </div>
        </div>
      </template>
    </UModal>
  </UContainer>
</template>
