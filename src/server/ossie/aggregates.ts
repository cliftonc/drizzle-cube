/**
 * Mapping between drizzle-cube measure types and Ossie aggregate SQL.
 *
 * Export and import share this module, so a measure that exports as
 * `SUM(x)` imports back as `type: 'sum'`. When a type has no exact inverse
 * (`number`, `p95`, ...) the exporter records the original type in the
 * DRIZZLE_CUBE extension.
 */

import type { MeasureType } from '../types/core.js'
import { joinTokens, matchingParen, nextSignificant, tokenizeSql, type SqlToken } from './sql-tokens.js'

/** Measure types with a single-aggregate Ossie form. */
export type AggregateMeasureType = Extract<MeasureType,
  'count' | 'countDistinct' | 'countDistinctApprox' | 'sum' | 'avg' | 'min' | 'max' |
  'stddev' | 'stddevSamp' | 'variance' | 'varianceSamp' | 'median' | 'percentile' | 'p95' | 'p99'>

const AGGREGATE_TYPES: readonly AggregateMeasureType[] = [
  'count', 'countDistinct', 'countDistinctApprox', 'sum', 'avg', 'min', 'max',
  'stddev', 'stddevSamp', 'variance', 'varianceSamp', 'median', 'percentile', 'p95', 'p99'
]

export function isAggregateMeasureType(type: MeasureType): type is AggregateMeasureType {
  return AGGREGATE_TYPES.some((candidate) => candidate === type)
}

export interface AggregateOptions {
  /** `statisticalConfig.useSample` */
  useSample?: boolean
  /** `statisticalConfig.percentile`, 0-100 */
  percentile?: number
}

/** Render `type` over argument `x` (undefined means "all rows"). */
export function renderAggregate(type: AggregateMeasureType, x: string | undefined, options: AggregateOptions = {}): string {
  const arg = x ?? '*'
  switch (type) {
    case 'count': return `COUNT(${arg})`
    case 'countDistinct': return `COUNT(DISTINCT ${arg})`
    case 'countDistinctApprox': return `APPROX_COUNT_DISTINCT(${arg})`
    case 'sum': return `SUM(${arg})`
    case 'avg': return `AVG(${arg})`
    case 'min': return `MIN(${arg})`
    case 'max': return `MAX(${arg})`
    case 'stddev': return options.useSample ? `STDDEV_SAMP(${arg})` : `STDDEV_POP(${arg})`
    case 'stddevSamp': return `STDDEV_SAMP(${arg})`
    case 'variance': return options.useSample ? `VAR_SAMP(${arg})` : `VAR_POP(${arg})`
    case 'varianceSamp': return `VAR_SAMP(${arg})`
    case 'median': return `MEDIAN(${arg})`
    case 'p95': return `PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY ${arg})`
    case 'p99': return `PERCENTILE_CONT(0.99) WITHIN GROUP (ORDER BY ${arg})`
    case 'percentile': return `PERCENTILE_CONT(${(options.percentile ?? 50) / 100}) WITHIN GROUP (ORDER BY ${arg})`
  }
}

/** A recognised single aggregate, the whole of an expression. */
export interface ParsedAggregate {
  type: AggregateMeasureType
  /** Argument SQL; undefined for `COUNT(*)`. */
  argument?: string
  /** Predicate of a trailing `FILTER (WHERE ...)`. */
  filter?: string
  /** 0-100, for `percentile`. */
  percentile?: number
}

function joinTrimmed(tokens: SqlToken[], start: number, end: number): string {
  return joinTokens(tokens, start, end).trim()
}

function upper(token: SqlToken | undefined): string {
  return token?.kind === 'word' ? token.value.toUpperCase() : ''
}

/** Parse `PERCENTILE_CONT(p) WITHIN GROUP (ORDER BY x)` starting after the `(p)` group. */
function parseWithinGroup(tokens: SqlToken[], afterArgs: number): { argument: string; end: number } | undefined {
  const within = nextSignificant(tokens, afterArgs)
  const group = nextSignificant(tokens, within + 1)
  const open = nextSignificant(tokens, group + 1)
  if (upper(tokens[within]) !== 'WITHIN' || upper(tokens[group]) !== 'GROUP' || tokens[open]?.text !== '(') return undefined
  const close = matchingParen(tokens, open)
  const order = nextSignificant(tokens, open + 1)
  const by = nextSignificant(tokens, order + 1)
  if (close < 0 || upper(tokens[order]) !== 'ORDER' || upper(tokens[by]) !== 'BY') return undefined
  return { argument: joinTrimmed(tokens, by + 1, close), end: close + 1 }
}

function classify(name: string, args: string): { type: AggregateMeasureType; argument?: string } | undefined {
  const distinct = /^distinct\s+/i.exec(args)
  switch (name) {
    case 'COUNT':
      if (args === '*') return { type: 'count' }
      return distinct ? { type: 'countDistinct', argument: args.slice(distinct[0].length).trim() } : { type: 'count', argument: args }
    case 'APPROX_COUNT_DISTINCT': return { type: 'countDistinctApprox', argument: args }
    case 'SUM': return distinct ? undefined : { type: 'sum', argument: args }
    case 'AVG': return distinct ? undefined : { type: 'avg', argument: args }
    case 'MIN': return { type: 'min', argument: args }
    case 'MAX': return { type: 'max', argument: args }
    case 'STDDEV':
    case 'STDDEV_SAMP': return { type: 'stddevSamp', argument: args }
    case 'STDDEV_POP': return { type: 'stddev', argument: args }
    case 'VARIANCE':
    case 'VAR_SAMP': return { type: 'varianceSamp', argument: args }
    case 'VAR_POP': return { type: 'variance', argument: args }
    case 'MEDIAN': return { type: 'median', argument: args }
    default: return undefined
  }
}

/**
 * Recognise an expression that is exactly one aggregate call, optionally with
 * `FILTER (WHERE ...)`. Anything else (arithmetic, windows, nesting) returns
 * undefined and is treated as a custom `number` measure by import.
 */
export function parseAggregate(expression: string): ParsedAggregate | undefined {
  const tokens = tokenizeSql(expression)
  const nameIndex = nextSignificant(tokens, 0)
  const open = nextSignificant(tokens, nameIndex + 1)
  if (nameIndex < 0 || tokens[nameIndex]?.kind !== 'word' || tokens[open]?.text !== '(') return undefined
  const close = matchingParen(tokens, open)
  if (close < 0) return undefined
  const name = upper(tokens[nameIndex])
  const args = joinTrimmed(tokens, open + 1, close)
  let end = close + 1
  let result: ParsedAggregate | undefined

  if (name === 'PERCENTILE_CONT') {
    const fraction = Number(args)
    const within = parseWithinGroup(tokens, end)
    if (!within || !Number.isFinite(fraction) || fraction < 0 || fraction > 1) return undefined
    end = within.end
    const percentile = Math.round(fraction * 10000) / 100
    result = percentile === 50
      ? { type: 'median', argument: within.argument }
      : { type: 'percentile', argument: within.argument, percentile }
  } else {
    const classified = classify(name, args)
    if (!classified) return undefined
    result = classified.argument === undefined ? { type: classified.type } : { type: classified.type, argument: classified.argument }
  }

  const filterIndex = nextSignificant(tokens, end)
  if (filterIndex >= 0 && upper(tokens[filterIndex]) === 'FILTER') {
    const filterOpen = nextSignificant(tokens, filterIndex + 1)
    const where = nextSignificant(tokens, filterOpen + 1)
    if (tokens[filterOpen]?.text !== '(' || upper(tokens[where]) !== 'WHERE') return undefined
    const filterClose = matchingParen(tokens, filterOpen)
    if (filterClose < 0) return undefined
    result.filter = joinTrimmed(tokens, where + 1, filterClose)
    end = filterClose + 1
  }
  return nextSignificant(tokens, end) < 0 ? result : undefined
}
