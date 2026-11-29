/**
 * Compact tick labels for time-series X axes.
 *
 * Chart rows carry the full time label (`formatTimeValue`, e.g.
 * `2026-11-28 21:00`), which the tooltip keeps showing. Ticks only need the part
 * that changes between neighbours, so this formats them from the query
 * granularity and the span of the data instead:
 *
 * | granularity        | single day | across days                              |
 * |--------------------|------------|------------------------------------------|
 * | minute/hour/second | `21:00`    | `28 Nov` at midnight, `28 Nov, 21:00` on |
 * |                    |            | the first tick of any other day, else    |
 * |                    |            | `03:00`                                  |
 * | day / week         | `28 Nov`   | (year added on year change when spanning)|
 * | month              | `Nov 2026` on the first tick and in January, else `Nov` |
 * | quarter            | `Q4 2026`                                             |
 * | year               | `2026`                                                |
 *
 * Dates are formatted in UTC, matching `parseTimestampParts`: the server
 * returns buckets already in the query timezone, so shifting them to the
 * viewer's clock would misplace them. Words come from `Intl.DateTimeFormat`
 * with the viewer's locale.
 */

import { parseTimestampParts } from './timeValueFormatting.js'

export type TimeAxisGranularity =
  | 'year'
  | 'quarter'
  | 'month'
  | 'week'
  | 'day'
  | 'hour'
  | 'minute'
  | 'second'

const GRANULARITIES: readonly TimeAxisGranularity[] = [
  'year', 'quarter', 'month', 'week', 'day', 'hour', 'minute', 'second'
]

function isGranularity(value: string): value is TimeAxisGranularity {
  return (GRANULARITIES as readonly string[]).includes(value)
}

export interface ParsedTimeLabel {
  date: Date
  /** The granularity the label's shape implies (week reads as day). */
  shape: TimeAxisGranularity
}

/**
 * Parse an X-axis value back to a UTC date. Accepts the labels
 * `formatTimeValue` produces (`2026`, `2026-Q4`, `2026-11`, `2026-11-28`,
 * `2026-11-28 21:00`) and raw ISO / PostgreSQL timestamps. Returns null for
 * anything else, e.g. a category name.
 */
export function parseTimeAxisLabel(value: unknown): ParsedTimeLabel | null {
  if (value === null || value === undefined) return null
  const str = String(value).trim()
  let m: RegExpMatchArray | null

  if ((m = str.match(/^(\d{4})$/))) {
    return { date: new Date(Date.UTC(Number(m[1]), 0, 1)), shape: 'year' }
  }
  if ((m = str.match(/^(\d{4})-Q([1-4])$/))) {
    return { date: new Date(Date.UTC(Number(m[1]), (Number(m[2]) - 1) * 3, 1)), shape: 'quarter' }
  }
  if ((m = str.match(/^(\d{4})-(\d{2})$/))) {
    return validDate(Date.UTC(Number(m[1]), Number(m[2]) - 1, 1), 'month')
  }
  if ((m = str.match(/^(\d{4})-(\d{2})-(\d{2})$/))) {
    return validDate(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])), 'day')
  }
  if ((m = str.match(/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/))) {
    const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]))
    return validDate(ms, m[5] === '00' ? 'hour' : 'minute')
  }

  const parts = parseTimestampParts(str)
  if (!parts) return null
  const { date } = parts
  const shape: TimeAxisGranularity =
    date.getUTCSeconds() !== 0 || date.getUTCMilliseconds() !== 0
      ? 'second'
      : date.getUTCMinutes() !== 0
        ? 'minute'
        : date.getUTCHours() !== 0
          ? 'hour'
          : 'day'
  return { date, shape }
}

function validDate(ms: number, shape: TimeAxisGranularity): ParsedTimeLabel | null {
  return Number.isNaN(ms) ? null : { date: new Date(ms), shape }
}

export interface TimeAxisFormatOptions {
  /** Query granularity of the X-axis time dimension; inferred from the labels when absent. */
  granularity?: string
  /** BCP 47 locale for month names and the clock (default `en-GB`). */
  locale?: string
  /** Quarter label, e.g. `(4, '2026') => 'Q4 2026'`. Pass a translated template. */
  formatQuarter?: (quarter: number, year: string) => string
}

/** What the tick formatter needs to know about the whole axis. */
export interface TimeAxisContext {
  granularity: TimeAxisGranularity
  /** First and last points fall on different UTC days. */
  spansDays: boolean
  /** First and last points fall in different years. */
  spansYears: boolean
}

const dayKey = (d: Date) => `${d.getUTCFullYear()}-${d.getUTCMonth()}-${d.getUTCDate()}`
const isMidnight = (d: Date) =>
  d.getUTCHours() === 0 && d.getUTCMinutes() === 0 && d.getUTCSeconds() === 0

/** Build the axis context from every X value; null when they aren't all times. */
export function buildTimeAxisContext(
  values: unknown[],
  granularity?: string
): TimeAxisContext | null {
  const parsed: ParsedTimeLabel[] = []
  for (const value of values) {
    if (value === null || value === undefined || value === '') continue
    const p = parseTimeAxisLabel(value)
    if (!p) return null
    parsed.push(p)
  }
  if (parsed.length === 0) return null

  const g = granularity?.toLowerCase()
  const resolved: TimeAxisGranularity = g && isGranularity(g) ? g : finestShape(parsed)

  let min = parsed[0].date.getTime()
  let max = min
  for (const { date } of parsed) {
    const t = date.getTime()
    if (t < min) min = t
    if (t > max) max = t
  }
  const first = new Date(min)
  const last = new Date(max)
  return {
    granularity: resolved,
    spansDays: dayKey(first) !== dayKey(last),
    spansYears: first.getUTCFullYear() !== last.getUTCFullYear()
  }
}

function finestShape(parsed: ParsedTimeLabel[]): TimeAxisGranularity {
  let finest = 0
  for (const { shape } of parsed) finest = Math.max(finest, GRANULARITIES.indexOf(shape))
  return GRANULARITIES[finest]
}

type Formatters = ReturnType<typeof makeIntlFormatters>

function makeIntlFormatters(locale: string, withSeconds: boolean) {
  const make = (options: Intl.DateTimeFormatOptions) => {
    try {
      return new Intl.DateTimeFormat(locale, { ...options, timeZone: 'UTC' })
    } catch {
      // Unknown locale tag: fall back rather than break the chart.
      return new Intl.DateTimeFormat('en-GB', { ...options, timeZone: 'UTC' })
    }
  }
  // 24-hour clocks read best zero-padded (`03:00`), 12-hour ones without (`3:00 AM`).
  const hourCycle = make({ hour: 'numeric' }).resolvedOptions().hourCycle
  const hour: Intl.DateTimeFormatOptions['hour'] =
    hourCycle === 'h23' || hourCycle === 'h24' ? '2-digit' : 'numeric'
  const clock: Intl.DateTimeFormatOptions = withSeconds
    ? { hour, minute: '2-digit', second: '2-digit' }
    : { hour, minute: '2-digit' }
  return {
    time: make(clock),
    dayMonth: make({ day: 'numeric', month: 'short' }),
    dayMonthYear: make({ day: 'numeric', month: 'short', year: 'numeric' }),
    dayMonthTime: make({ day: 'numeric', month: 'short', ...clock }),
    month: make({ month: 'short' }),
    monthYear: make({ month: 'short', year: 'numeric' }),
    year: make({ year: 'numeric' })
  }
}

const defaultQuarter = (quarter: number, year: string) => `Q${quarter} ${year}`

/**
 * Format one tick. `previous` is the tick drawn just before it (null for the
 * first), so the date or year is only repeated where it changes.
 */
export function formatTimeAxisTick(
  date: Date,
  context: TimeAxisContext,
  previous: Date | null,
  options: TimeAxisFormatOptions = {},
  formatters: Formatters = makeIntlFormatters(options.locale || 'en-GB', context.granularity === 'second')
): string {
  const yearChanged = !previous || previous.getUTCFullYear() !== date.getUTCFullYear()

  switch (context.granularity) {
    case 'year':
      return formatters.year.format(date)
    case 'quarter': {
      const quarter = Math.floor(date.getUTCMonth() / 3) + 1
      return (options.formatQuarter ?? defaultQuarter)(quarter, formatters.year.format(date))
    }
    case 'month':
      return yearChanged ? formatters.monthYear.format(date) : formatters.month.format(date)
    case 'week':
    case 'day':
      return context.spansYears && yearChanged
        ? formatters.dayMonthYear.format(date)
        : formatters.dayMonth.format(date)
    case 'hour':
    case 'minute':
    case 'second': {
      if (!context.spansDays) return formatters.time.format(date)
      const dayChanged = !previous || dayKey(previous) !== dayKey(date)
      if (!dayChanged) return formatters.time.format(date)
      return isMidnight(date) ? formatters.dayMonth.format(date) : formatters.dayMonthTime.format(date)
    }
  }
}

/**
 * Build a recharts `tickFormatter` for a time X axis, or undefined when the
 * values are not times (a category axis keeps its labels).
 *
 * Recharts calls the formatter once per drawn tick, in order, with the tick's
 * position among the drawn ticks as `index` - so the previous call is the
 * previous visible tick, which is what decides whether the date repeats. Calls
 * out of that sequence (recharts measuring candidate ticks while thinning) fall
 * back to the previous data point.
 */
export function createTimeAxisTickFormatter(
  values: unknown[],
  options: TimeAxisFormatOptions = {}
): ((value: unknown, index: number) => string) | undefined {
  const context = buildTimeAxisContext(values, options.granularity)
  if (!context) return undefined

  const formatters = makeIntlFormatters(options.locale || 'en-GB', context.granularity === 'second')
  const previousInData = new Map<string, Date | null>()
  let prior: Date | null = null
  for (const value of values) {
    const parsed = parseTimeAxisLabel(value)
    if (!parsed) continue
    const key = String(value)
    if (!previousInData.has(key)) previousInData.set(key, prior)
    prior = parsed.date
  }

  let lastIndex = -2
  let lastDate: Date | null = null
  return (value: unknown, index: number) => {
    const parsed = parseTimeAxisLabel(value)
    if (!parsed) return value === null || value === undefined ? '' : String(value)
    const previous =
      index === 0
        ? null
        : index === lastIndex + 1
          ? lastDate
          : previousInData.get(String(value)) ?? null
    lastIndex = index
    lastDate = parsed.date
    return formatTimeAxisTick(parsed.date, context, previous, options, formatters)
  }
}
