/**
 * Auto granularity (features.autoGranularity): picks a time-dimension
 * granularity from the span of the effective date range at query time, so an
 * `hour` chart over a 15-minute window shows minutes and over a year shows
 * weeks. The saved portlet config is never changed.
 *
 * The range of a time dimension is, in order: its own `dateRange` (which
 * carries an applied dashboard date filter), its first `compareDateRange`
 * period, a top-level `inDateRange` filter on the same member, then the host's
 * `dateRangeHint` (for a host whose server applies the time window itself).
 */

import type { CubeQuery, DateRangeHint, Filter, SimpleFilter, TimeGranularity } from '../types.js'
import { parseRelativeDateRange } from '../../shared/date-utils.js'

export type { DateRangeHint }

const MINUTE_MS = 60 * 1000
const HOUR_MS = 60 * MINUTE_MS
export const DAY_MS = 24 * HOUR_MS

/** Upper span bounds (inclusive) for each granularity; anything longer is `month`. */
const SPAN_STEPS: ReadonlyArray<readonly [number, TimeGranularity]> = [
  [2 * HOUR_MS, 'minute'],
  [2 * DAY_MS, 'hour'],
  [60 * DAY_MS, 'day'],
  [366 * DAY_MS, 'week']
]

/** The granularity for a span in milliseconds. */
export function granularityForSpan(spanMs: number): TimeGranularity {
  for (const [maxMs, granularity] of SPAN_STEPS) {
    if (spanMs <= maxMs) return granularity
  }
  return 'month'
}

function hasTime(value: string): boolean {
  return /[T ]\d{1,2}:\d{2}/.test(value)
}

/**
 * Span of a Cube date range: a relative expression (`last 7 days`) or a
 * `[start, end]` pair. A date-only end means the end of that day.
 */
export function dateRangeSpanMs(dateRange: string | readonly string[] | undefined): number | null {
  if (!dateRange) return null
  if (typeof dateRange === 'string') {
    const range = parseRelativeDateRange(dateRange)
    return range ? range.end.getTime() - range.start.getTime() : null
  }
  if (dateRange.length === 0) return null
  const startRaw = dateRange[0]
  const endRaw = dateRange[1] ?? dateRange[0]
  const start = Date.parse(startRaw)
  let end = Date.parse(endRaw)
  if (Number.isNaN(start) || Number.isNaN(end)) return null
  if (!hasTime(endRaw)) end += DAY_MS - 1
  return end >= start ? end - start : null
}

/** Span of a host hint, or null when it does not parse. */
export function hintSpanMs(hint: DateRangeHint | undefined): number | null {
  if (!hint) return null
  const from = Date.parse(hint.from)
  const to = Date.parse(hint.to)
  if (Number.isNaN(from) || Number.isNaN(to) || to < from) return null
  return to - from
}

/** The range of a simple date filter: its `dateRange`, else its string values, as the query reads them. */
export function simpleFilterDateRange(filter: SimpleFilter): string | string[] | undefined {
  if (filter.dateRange) return filter.dateRange
  const values = (filter.values ?? []).filter((value): value is string => typeof value === 'string')
  if (values.length === 0) return undefined
  return values.length === 1 ? values[0] : values
}

function filterRange(filters: Filter[] | undefined, member: string): string | string[] | undefined {
  const match = filters?.find((filter): filter is SimpleFilter =>
    'member' in filter && filter.member === member && filter.operator === 'inDateRange'
  )
  if (!match) return undefined
  return simpleFilterDateRange(match)
}

type TimeDimension = NonNullable<CubeQuery['timeDimensions']>[number]

function timeDimensionSpanMs(td: TimeDimension, query: CubeQuery, hint: DateRangeHint | undefined): number | null {
  const firstCompare = td.compareDateRange?.[0]
  return dateRangeSpanMs(td.dateRange)
    ?? dateRangeSpanMs(firstCompare)
    ?? dateRangeSpanMs(filterRange(query.filters, td.dimension))
    ?? hintSpanMs(hint)
}

/**
 * Rewrite the granularity of each time dimension that has one, from the span
 * of its effective date range. Time dimensions without a granularity, or
 * without any range to go on, are left alone. Returns the same query object
 * when nothing changes.
 */
export function applyAutoGranularity(query: CubeQuery, hint?: DateRangeHint): CubeQuery {
  const timeDimensions = query.timeDimensions
  if (!timeDimensions || timeDimensions.length === 0) return query

  let changed = false
  const next = timeDimensions.map(td => {
    if (!td.granularity) return td
    const spanMs = timeDimensionSpanMs(td, query, hint)
    if (spanMs === null) return td
    const granularity = granularityForSpan(spanMs)
    if (granularity === td.granularity) return td
    changed = true
    return { ...td, granularity }
  })

  return changed ? { ...query, timeDimensions: next } : query
}
