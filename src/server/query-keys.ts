/**
 * The keys a query may carry
 *
 * Drizzle Cube accepts its own keys and every key of a Cube.js query, so a query
 * a Cube.js client sends runs. A key it accepts but does not apply leaves the
 * result as it would be without the key, and the result says so in a warning.
 * The validator refuses a key neither defines, as Cube.js does, so a misspelt
 * key cannot leave the result wrong.
 */

import type { ExecutionOptions, QueryResult, QueryWarning, SemanticQuery } from './types/index.js'
import type { QueryMode } from './query-modes.js'
import type { TranslationKey, TranslationParams } from '../i18n/types.js'
import { t } from '../i18n/runtime.js'

/** Typed by `SemanticQuery`, so a key added to it must be added here. */
const SEMANTIC_QUERY_KEYS: Record<keyof SemanticQuery, true> = {
  measures: true, dimensions: true, filters: true, timeDimensions: true, order: true, limit: true, offset: true,
  total: true, ungrouped: true, fillMissingDatesValue: true, funnel: true, flow: true, retention: true
}

/**
 * The other keys of Cube.js's query schema (`querySchema` in its api-gateway
 * `query.ts`), and `renewQuery`, which `cache` replaced there. Cube.js refuses
 * `subqueryJoins` in a query it is sent, so it is not one of them.
 */
const CUBE_JS_QUERY_KEYS = [
  'segments', 'timezone', 'renewQuery', 'cache', 'cacheMode', 'responseFormat', 'joinHints', 'maskedMembers', 'subQueryFilters'
]

export const QUERY_KEYS: ReadonlySet<string> = new Set([...Object.keys(SEMANTIC_QUERY_KEYS), ...CUBE_JS_QUERY_KEYS])

/** Cube.js's cache modes. Without one that revalidates, a cached result can be returned, as it is by default. */
const CACHE_MODES = new Set(['stale-if-slow', 'stale-while-revalidate', 'must-revalidate', 'no-cache'])

const revalidates = (cacheMode: unknown) => cacheMode === 'must-revalidate' || cacheMode === 'no-cache'

type CacheReadOptions = Pick<ExecutionOptions, 'skipCache' | 'maxAgeMs'>

/**
 * The options of the query's cache read. A query that asks for a fresh result,
 * with `renewQuery: true` or a cache mode that revalidates, skips the read, and
 * the fresh result is stored as usual.
 */
export function cacheReadOptions(query: SemanticQuery, options?: CacheReadOptions): CacheReadOptions | undefined {
  const fields = new Map<string, unknown>(Object.entries(query))
  const asksForFreshResult = fields.get('renewQuery') === true || revalidates(fields.get('cache')) || revalidates(fields.get('cacheMode'))
  return asksForFreshResult ? { ...options, skipCache: true } : options
}

/** Top-level keys a funnel, flow or retention does not read. Top-level filters, a date range and `ungrouped` are refused instead. */
const KEYS_ANALYSES_IGNORE = new Set([
  'measures', 'dimensions', 'segments', 'timeDimensions', 'order', 'limit', 'offset', 'total', 'fillMissingDatesValue'
])

/**
 * The result with a warning added for each key of the query that Drizzle Cube
 * accepts but does not apply. They are added to a cached result too: the cache
 * key leaves most of these keys out.
 */
export function withUnappliedKeyWarnings(result: QueryResult, query: SemanticQuery, mode: QueryMode): QueryResult {
  const warnings = unappliedKeyWarnings(query, mode)
  return warnings.length > 0 ? { ...result, warnings: [...(result.warnings ?? []), ...warnings] } : result
}

/**
 * The warnings for the keys of a query that Drizzle Cube accepts but does not
 * apply, in the query's key order. Each says what is not applied and what the
 * result is instead.
 */
function unappliedKeyWarnings(query: SemanticQuery, mode: QueryMode): QueryWarning[] {
  const analysis = mode === 'funnel' || mode === 'flow' || mode === 'retention' ? mode : undefined
  return Object.entries(query).flatMap(([key, value]) => {
    const found = analysis && KEYS_ANALYSES_IGNORE.has(key)
      ? ignoredInAnalysisWarning(query, analysis, key, value)
      : KEY_WARNINGS.get(key)?.(value, key)
    return found ? [found] : []
  })
}

type KeyWarning = (value: unknown, key: string) => QueryWarning | undefined

const KEY_WARNINGS = new Map<string, KeyWarning>([
  ['timezone', timeZoneWarning],
  ['responseFormat', responseFormatWarning],
  ['cache', cacheModeWarning],
  ['cacheMode', cacheModeWarning],
  ['joinHints', unsupportedKeyWarning],
  ['maskedMembers', unsupportedKeyWarning],
  ['subQueryFilters', unsupportedKeyWarning]
])

function warning(code: string, key: TranslationKey, params: TranslationParams): QueryWarning {
  return { code, severity: 'warning', message: t(key, params) }
}

function isUnset(value: unknown): value is null | undefined {
  return value === undefined || value === null
}

/** An empty list or object, `false` and null ask for nothing. */
function asksForSomething(value: unknown): boolean {
  if (isUnset(value) || value === false) return false
  if (Array.isArray(value)) return value.length > 0
  return typeof value !== 'object' || Object.keys(value).length > 0
}

/** Dates are grouped and compared in UTC. Cube.js reads an empty time zone as its default, UTC. */
function timeZoneWarning(value: unknown): QueryWarning | undefined {
  if (isUnset(value) || value === '') return undefined
  const zone = canonicalTimeZone(value)
  if (zone === 'UTC') return undefined
  const params = { timezone: JSON.stringify(value) }
  return zone
    ? warning('UNSUPPORTED_TIME_ZONE', 'server.warnings.query.timeZoneNotSupported', params)
    : warning('INVALID_TIME_ZONE', 'server.warnings.query.invalidTimeZone', params)
}

/** The runtime's IANA name for a time zone, which is 'UTC' for every name of UTC, or undefined for a name that is no time zone. */
function canonicalTimeZone(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: value }).resolvedOptions().timeZone
  } catch {
    return undefined
  }
}

function responseFormatWarning(value: unknown): QueryWarning | undefined {
  if (isUnset(value) || value === 'default') return undefined
  return warning('UNSUPPORTED_RESPONSE_FORMAT', 'server.warnings.query.responseFormatNotSupported', { format: JSON.stringify(value) })
}

function cacheModeWarning(value: unknown): QueryWarning | undefined {
  if (isUnset(value) || (typeof value === 'string' && CACHE_MODES.has(value))) return undefined
  return warning('UNSUPPORTED_CACHE_MODE', 'server.warnings.query.cacheModeNotSupported', { mode: JSON.stringify(value) })
}

function unsupportedKeyWarning(value: unknown, key: string): QueryWarning | undefined {
  return asksForSomething(value) ? warning('UNSUPPORTED_QUERY_KEY', 'server.warnings.query.keyNotSupported', { key }) : undefined
}

/** A time dimension without a granularity asks for nothing beside an analysis; one with a date range is refused. */
function ignoredInAnalysisWarning(query: SemanticQuery, mode: string, key: string, value: unknown): QueryWarning | undefined {
  const asked = key === 'timeDimensions' ? query.timeDimensions?.filter(td => td.granularity) : value
  return asksForSomething(asked)
    ? warning('IGNORED_IN_ANALYSIS', 'server.warnings.query.keyIgnoredInAnalysisMode', { mode, key })
    : undefined
}
