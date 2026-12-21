/** video-analysis-job の値 (runtimeConfig.analysis)。秘密は env だけ (NFR-102、ADR-010 追補の条件 1) */
import type { AnalysisProvider } from '../../../app/types/video-analysis-job'

export interface AnalysisConfig {
  provider: AnalysisProvider
  providerEndpoint: string
  providerApiKey: string
  callbackSecret: string
  callbackBaseUrl: string
  signedUrlTtlSec: number
  progressIntervalSec: number
  /** 円/秒 (cost_estimate は円、numeric(10,2)) */
  gpuPricePerSec: number
  etaFactor: number
  operatorUserIds: string[]
  cronSecret: string
  etaFactor: number
  operatorUserIds: string[]
}

export function analysisConfig(): AnalysisConfig {
  const rc = useRuntimeConfig()
  const c = rc.analysis
  return {
    provider: (c.provider as AnalysisProvider) || 'modal',
    providerEndpoint: String(c.providerEndpoint ?? ''),
    providerApiKey: String(c.providerApiKey ?? ''),
    callbackSecret: String(c.callbackSecret ?? ''),
    callbackBaseUrl: String(c.callbackBaseUrl ?? '').replace(/\/+$/, ''),
    signedUrlTtlSec: Number(c.signedUrlTtlSec),
    progressIntervalSec: Number(c.progressIntervalSec),
    gpuPricePerSec: Number(c.gpuPricePerSec),
    etaFactor: Number(c.etaFactor) || 1.5,
    operatorUserIds: String(c.operatorUserIds ?? '').split(',').map(x => x.trim()).filter(Boolean),
    cronSecret: String(rc.cronSecret ?? '')
  }
}

/** 起動に必要な設定が揃っているか。揃っていなければジョブは queued のまま (基盤の鍵の投入前の本番、#202) */
export function providerConfigured(c: Pick<AnalysisConfig, 'provider' | 'providerEndpoint' | 'providerApiKey' | 'callbackSecret' | 'callbackBaseUrl'>): boolean {
  if (!c.callbackSecret || !c.callbackBaseUrl) return false
  if (c.provider === 'fake') return true
  return !!(c.providerEndpoint && c.providerApiKey)
}
