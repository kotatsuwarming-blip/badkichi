/** Nitro の中で依存を組む (統合テストは start.ts / complete.ts を直接呼ぶ) */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database } from '../../../app/types/supabase'
import { useVideoStorage } from '../video-storage'
import { analysisConfig } from './config'
import { providerFor } from './provider'
import type { StartDeps } from './start'
import type { CompleteDeps } from './complete'

export function startDepsFromRuntime(service: SupabaseClient<Database>): StartDeps {
  const cfg = analysisConfig()
  return { service, storage: useVideoStorage(), provider: providerFor(cfg), cfg }
}

export function completeDepsFromRuntime(service: SupabaseClient<Database>): CompleteDeps {
  const cfg = analysisConfig()
  return { service, storage: useVideoStorage(), gpuPricePerSec: cfg.gpuPricePerSec }
}
