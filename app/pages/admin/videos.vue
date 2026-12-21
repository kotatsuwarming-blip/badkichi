<script setup lang="ts">
/**
 * admin/videos.vue — 運営者の原本の使用量 (video-upload REQ-302、VU-5 #136)。Group ごとの保管量と保持の理由の内訳。
 * 見られるのは runtimeConfig.analysis.operatorUserIds の利用者だけ (サーバーが 403)
 */
import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { formatBytes } from '~/utils/video-upload/file-check'

interface GroupUsage { group_id: string, group_name: string | null, videos: number, total_bytes: number, holds: Record<string, number> }
const { t } = useI18n()
const groups = ref<GroupUsage[]>([])
const forbidden = ref(false)
const loading = ref(false)

onMounted(async () => {
  loading.value = true
  try {
    const r = await $fetch<{ data: { groups: GroupUsage[] } }>('/api/videos/admin/usage')
    groups.value = r.data.groups
  } catch (e) {
    forbidden.value = (e as { statusCode?: number }).statusCode === 403
  } finally {
    loading.value = false
  }
})
const total = computed(() => groups.value.reduce((a, g) => a + g.total_bytes, 0))
const count = computed(() => groups.value.reduce((a, g) => a + g.videos, 0))
const HOLD_KINDS = ['correction', 'learning', 'eval'] as const
</script>

<template>
  <div class="mx-auto max-w-4xl space-y-4 p-4">
    <h1 class="text-lg font-semibold">
      {{ t('video.usage.title') }}
    </h1>
    <UAlert
      v-if="forbidden"
      color="error"
      variant="soft"
      :title="t('video.admin.forbidden')"
      data-testid="usage-forbidden"
    />
    <template v-else>
      <p class="text-sm text-muted">
        {{ t('video.usage.summary', { groups: groups.length, videos: count, size: formatBytes(total) }) }}
      </p>
      <p
        v-if="!loading && groups.length === 0"
        class="text-sm text-muted"
      >
        {{ t('video.usage.empty') }}
      </p>
      <table
        v-else
        class="w-full text-left text-sm"
      >
        <thead>
          <tr class="border-b border-default">
            <th class="p-1">
              {{ t('video.usage.columns.group') }}
            </th>
            <th class="p-1">
              {{ t('video.usage.columns.videos') }}
            </th>
            <th class="p-1">
              {{ t('video.usage.columns.size') }}
            </th>
            <th
              v-for="k in HOLD_KINDS"
              :key="k"
              class="p-1"
            >
              {{ t(`video.usage.holds.${k}`) }}
            </th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="g in groups"
            :key="g.group_id"
            class="border-b border-default"
            :data-testid="`usage-${g.group_id}`"
          >
            <td class="p-1">
              {{ g.group_name ?? g.group_id.slice(0, 8) }}
            </td>
            <td class="p-1">
              {{ g.videos }}
            </td>
            <td class="p-1">
              {{ formatBytes(g.total_bytes) }}
            </td>
            <td
              v-for="k in HOLD_KINDS"
              :key="k"
              class="p-1"
            >
              {{ g.holds[k] ?? 0 }}
            </td>
          </tr>
        </tbody>
      </table>
    </template>
  </div>
</template>
