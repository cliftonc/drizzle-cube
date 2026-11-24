import { t } from '../i18n/runtime.js'
import type { TranslationKey, TranslationParams } from '../i18n/types.js'

/**
 * A validation error before it is put into words, for the checks query
 * validation shares with the planner and the SQL builders.
 */
export interface ValidationDiagnostic {
  /** The translation key of the message. It is the error's fixed code. */
  key: TranslationKey
  params: TranslationParams
  /** The members the error is about, when `params.member` does not name them. */
  members?: string[]
}

export function diagnosticMessage({ key, params }: ValidationDiagnostic): string {
  return t(key, params)
}
