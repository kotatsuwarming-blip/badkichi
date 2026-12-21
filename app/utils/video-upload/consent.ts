/**
 * 同意の 4 点 (video-upload REQ-002 / REQ-009)。文言と版は docs/legal/video-consent-and-privacy.md §1
 */
import type { ConsentTerms } from '~/types/video-upload'

/** 表示した文言の版。本文 (i18n video.consent.*) を変えたら上げる */
export const CONSENT_VERSION = '2026-12'

/** (1)〜(3) は必須。(4) は任意 (既定オン) */
export function consentComplete(terms: Pick<ConsentTerms, 'upload' | 'analyze' | 'delete_after_input'>): boolean {
  return terms.upload && terms.analyze && terms.delete_after_input
}

export function buildConsentTerms(input: { upload: boolean, analyze: boolean, delete_after_input: boolean, learning_opt_in: boolean }): ConsentTerms {
  return { version: CONSENT_VERSION, ...input }
}
