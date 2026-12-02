import { t } from '../i18n/runtime.js'
import type { TranslationKey, TranslationParams } from '../i18n/types.js'
import { QueryValidationError, type QueryValidationReason } from './query-validation-error.js'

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

export function multipleQueryModesDiagnostic(modes: readonly string[]): ValidationDiagnostic {
  return { key: 'server.validation.query.multipleQueryModes', params: { modes: modes.join(', ') } }
}

export function diagnosticMessage({ key, params }: ValidationDiagnostic): string {
  return t(key, params)
}

/** The reason of an error: its key as the code, the members it names, and its operator. */
export function diagnosticReason({ key, params, members }: ValidationDiagnostic): QueryValidationReason {
  return {
    code: key,
    members: members ?? (typeof params.member === 'string' ? [params.member] : []),
    ...(typeof params.operator === 'string' && { operator: params.operator })
  }
}

/**
 * The error for a query the planner refuses for a reason validation could not
 * see, carrying the same reason a validation error would.
 */
export function refusal(diagnostic: ValidationDiagnostic): QueryValidationError {
  return new QueryValidationError(diagnosticMessage(diagnostic), [], [diagnosticReason(diagnostic)])
}
