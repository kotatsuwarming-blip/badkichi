<script setup lang="ts">
/**
 * admin/analysis.vue — 運営者の解析ジョブ一覧 (video-analysis-job NFR-302 / REQ-303 / EDGE-201、VAJ-5 #140)。
 * 全 Group のジョブの状態・処理時間・GPU 時間・推定費用・エラーの詳細。「実行中」のまま残ったジョブを手で失敗にする。
 * 基盤の鍵が入る前に溜まった queued をまとめて起動する。見られるのは runtimeConfig.analysis.operatorUserIds の利用者だけ (サーバーが 403)。
 */
import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import type { AnalysisJob } from '~/types/video-analysis-job'
import { progressPercent } from '~/utils/video-analysis-job/status'

type AdminJob = AnalysisJob & { group_id: string | null, match_name: string | null }
const { t } = useI18n()
const jobs = ref<AdminJob[]>([])
const providerConfigured = ref(true)
const forbidden = ref(false)
const loading = ref(false)
const status = ref<'all' | 'queued' | 'running' | 'done' | 'failed'>('all')
const message = ref<string | null>(null)

async function load() {
  loading.value = true
  try {
    const r = await $fetch<{ data: { jobs: AdminJob[], provider_configured: boolean } }>('/api/analysis/admin/jobs', { query: status.value === 'all' ? {} : { status: status.value } })
    jobs.value = r.data.jobs
    providerConfigured.value = r.data.provider_configured
    forbidden.value = false
  } catch (e) {
    forbidden.value = (e as { statusCode?: number }).statusCode === 403
  } finally {
    loading.value = false
  }
}
onMounted(load)

async function failJob(id: string) {
  await $fetch(`/api/analysis/jobs/${id}/fail`, { method: 'POST' })
  message.value = t('video.admin.failed')
  await load()
}
async function launchQueued() {
  const r = await $fetch<{ data: { launched: number } }>('/api/analysis/admin/launch-queued', { method: 'POST' })
  message.value = t('video.admin.launched', { n: r.data.launched })
  await load()
}
const summary = computed(() => {
  const failed = jobs.value.filter(j => j.status === 'failed').length
  const dur = Math.round(jobs.value.reduce((a, j) => a + (j.duration_sec ?? 0), 0) / 60)
  const cost = Math.round(jobs.value.reduce((a, j) => a + Number(j.cost_estimate ?? 0), 0))
  return t('video.admin.summary', { n: jobs.value.length, failed, dur, cost })
})
const filters = ['all', 'queued', 'running', 'done', 'failed'] as const
</script>

<template>
  <div class="mx-auto max-w-6xl space-y-4 p-4">
    <h1 class="text-lg font-semibold">
      {{ t('video.admin.title') }}
    </h1>
    <UAlert
      v-if="forbidden"
      color="error"
      variant="soft"
      :title="t('video.admin.forbidden')"
      data-testid="admin-forbidden"
    />
    <template v-else>
      <UAlert
        v-if="!providerConfigured"
        color="warning"
        variant="soft"
        icon="i-lucide-triangle-alert"
        :title="t('video.admin.providerOff')"
      />
      <div class="flex flex-wrap items-center gap-2">
        <UButton
          v-for="f in filters"
          :key="f"
          size="xs"
          :variant="status === f ? 'solid' : 'outline'"
          @click="status = f; load()"
        >
          {{ t(`video.admin.filter.${f}`) }}
        </UButton>
        <UButton
          size="xs"
          variant="soft"
          icon="i-lucide-play"
          :disabled="!providerConfigured"
          data-testid="launch-queued"
          @click="launchQueued"
        >
          {{ t('video.admin.launchQueued') }}
        </UButton>
        <span
          v-if="message"
          class="text-sm"
        >{{ message }}</span>
      </div>
      <p class="text-sm text-muted">
        {{ summary }}
      </p>
      <p
        v-if="!loading && jobs.length === 0"
        class="text-sm text-muted"
      >
        {{ t('video.admin.empty') }}
      </p>
      <div
        v-else
        class="overflow-x-auto"
      >
        <table class="w-full text-left text-xs">
          <thead>
            <tr class="border-b border-default">
              <th class="p-1">
                {{ t('video.admin.columns.created') }}
              </th>
              <th class="p-1">
                {{ t('video.admin.columns.match') }}
              </th>
              <th class="p-1">
                {{ t('video.admin.columns.stage') }}
              </th>
              <th class="p-1">
                {{ t('video.admin.columns.status') }}
              </th>
              <th class="p-1">
                {{ t('video.admin.columns.progress') }}
              </th>
              <th class="p-1">
                {{ t('video.admin.columns.duration') }}
              </th>
              <th class="p-1">
                {{ t('video.admin.columns.gpu') }}
              </th>
              <th class="p-1">
                {{ t('video.admin.columns.cost') }}
              </th>
              <th class="p-1">
                {{ t('video.admin.columns.error') }}
              </th>
              <th class="p-1">
                {{ t('video.admin.columns.actions') }}
              </th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="j in jobs"
              :key="j.id"
              class="border-b border-default"
              :data-testid="`job-${j.id}`"
            >
              <td class="p-1 whitespace-nowrap">
                {{ new Date(j.created_at).toLocaleString() }}
              </td>
              <td class="p-1">
                {{ j.match_name ?? j.match_id.slice(0, 8) }}
              </td>
              <td class="p-1">
                {{ j.stage }}
              </td>
              <td class="p-1">
                {{ j.status }}
              </td>
              <td class="p-1">
                {{ progressPercent(j) }}%
              </td>
              <td class="p-1">
                {{ j.duration_sec ?? '' }}
              </td>
              <td class="p-1">
                {{ j.gpu_sec ?? '' }}
              </td>
              <td class="p-1">
                {{ j.cost_estimate ?? '' }}
              </td>
              <td
                class="p-1 max-w-64 truncate"
                :title="j.error_detail ?? ''"
              >
                {{ j.error_kind ?? '' }} {{ j.error_detail ?? '' }}
              </td>
              <td class="p-1">
                <UButton
                  v-if="j.status === 'running' || j.status === 'queued'"
                  size="xs"
                  color="error"
                  variant="soft"
                  :data-testid="`fail-${j.id}`"
                  @click="failJob(j.id)"
                >
                  {{ t('video.admin.failButton') }}
                </UButton>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </template>
  </div>
</template>
