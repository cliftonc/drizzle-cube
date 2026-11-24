import { t } from '../i18n/runtime.js'
import type { TranslationKey, TranslationParams } from '../i18n/types.js'

/**
 * A member the query references that no cube provides, reported alongside the
 * human-readable errors.
 *
 * The joined error string cannot be split back apart reliably — the per-field
 * "did you mean" hints contain the same separator — so a caller that wants to
 * react to a *specific* missing member (a dashboard dropping a column for a
 * deleted attribute, say) needs this rather than the prose. `source` is the
 * part that matters: dropping a projected member narrows what is displayed,
 * whereas dropping a filter would widen the result set, so the two cannot be
 * treated alike.
 */
export interface QueryValidationIssue {
  source: 'measure' | 'dimension' | 'timeDimension' | 'filter'
  /** The full `Cube.field` reference as the query wrote it. */
  member: string
  message: string
}

/**
 * Thrown when a query fails validation during execution.
 *
 * Carries the structured issues alongside the joined message so a caller can
 * react to a specific unknown member — the batch endpoint, which validates
 * inside execution rather than ahead of it, would otherwise only have prose.
 */
export class QueryValidationError extends Error {
  readonly issues: QueryValidationIssue[]
  readonly reasons: QueryValidationReason[]

  constructor(message: string, issues: QueryValidationIssue[], reasons: QueryValidationReason[] = []) {
    super(message)
    this.name = 'QueryValidationError'
    this.issues = issues
    this.reasons = reasons
  }
}

/**
 * Why validation refused a query, in a form a monitor can count and group.
 *
 * Every validation error has one, in the order of the messages. It names the
 * kind of error and the members it is about, and never holds a value the query
 * sent, so it can be logged where the message cannot: some messages quote the
 * value they refuse.
 */
export interface QueryValidationReason {
  /**
   * The translation key of the error's message, for example
   * `server.validation.query.filterValuesRequired`. It is fixed for each kind
   * of error, whatever the locale of the message.
   */
  code: string
  /**
   * The `Cube.field` references the error is about, as the query wrote them:
   * one for a filter, several for a group of filters, none for an error about
   * the whole query.
   */
  members: string[]
  /** The filter's operator, when the error is about one filter. */
  operator?: string
}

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
