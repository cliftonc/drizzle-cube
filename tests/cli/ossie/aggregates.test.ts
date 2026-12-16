import { describe, expect, it } from 'vitest'
import { parseAggregate, renderAggregate, type AggregateMeasureType } from '../../../src/server/ossie/aggregates'
import { findReferences, formatIdentifier, formatName, tokenizeSql } from '../../../src/server/ossie/sql-tokens'

describe('Ossie aggregates', () => {
  it.each<[AggregateMeasureType, string]>([
    ['count', 'COUNT(x)'],
    ['countDistinct', 'COUNT(DISTINCT x)'],
    ['countDistinctApprox', 'APPROX_COUNT_DISTINCT(x)'],
    ['sum', 'SUM(x)'],
    ['avg', 'AVG(x)'],
    ['min', 'MIN(x)'],
    ['max', 'MAX(x)'],
    ['stddev', 'STDDEV_POP(x)'],
    ['stddevSamp', 'STDDEV_SAMP(x)'],
    ['variance', 'VAR_POP(x)'],
    ['varianceSamp', 'VAR_SAMP(x)'],
    ['median', 'MEDIAN(x)']
  ])('renders %s as %s and parses it back', (type, expected) => {
    expect(renderAggregate(type, 'x')).toBe(expected)
    expect(parseAggregate(expected)).toEqual({ type, argument: 'x' })
  })

  it('renders COUNT(*) for a row count and parses it without an argument', () => {
    expect(renderAggregate('count', undefined)).toBe('COUNT(*)')
    expect(parseAggregate('count(*)')).toEqual({ type: 'count' })
  })

  it('maps percentiles through PERCENTILE_CONT', () => {
    expect(renderAggregate('percentile', 'x', { percentile: 75 })).toBe('PERCENTILE_CONT(0.75) WITHIN GROUP (ORDER BY x)')
    expect(parseAggregate('PERCENTILE_CONT(0.75) WITHIN GROUP (ORDER BY x)')).toEqual({ type: 'percentile', argument: 'x', percentile: 75 })
    expect(parseAggregate('percentile_cont(0.5) within group (order by x)')).toEqual({ type: 'median', argument: 'x' })
  })

  it('reads a trailing FILTER (WHERE ...) as the measure filter', () => {
    expect(parseAggregate("SUM(amount) FILTER (WHERE status = 'paid')")).toEqual({ type: 'sum', argument: 'amount', filter: "status = 'paid'" })
  })

  it('does not treat composite or windowed expressions as one aggregate', () => {
    expect(parseAggregate('SUM(a) / COUNT(b)')).toBeUndefined()
    expect(parseAggregate('SUM(a) OVER (ORDER BY d)')).toBeUndefined()
    expect(parseAggregate('SUM(DISTINCT a)')).toBeUndefined()
    expect(parseAggregate('UPPER(a)')).toBeUndefined()
  })
})

describe('SQL tokens', () => {
  it('round-trips text exactly', () => {
    const text = `SUM(CASE WHEN "a"."b" = 'it''s' THEN x::numeric END) / $1`
    expect(tokenizeSql(text).map((token) => token.text).join('')).toBe(text)
  })

  it('finds column references but not functions, keywords, strings or cast types', () => {
    const tokens = tokenizeSql(`LOWER(email) || ' ' || orders.status || CAST(x AS text) || y::int`)
    expect(findReferences(tokens).map((reference) => reference.parts.join('.'))).toEqual(['email', 'orders.status', 'x', 'y'])
  })

  it('accepts a keyword as a reference when the model declares that name', () => {
    expect(findReferences(tokenizeSql('MAX(date)'), (name) => name === 'date').map((reference) => reference.parts[0])).toEqual(['date'])
    expect(findReferences(tokenizeSql('MAX(date)'))).toEqual([])
  })

  it('quotes source columns that would fold case, but not case-insensitive Ossie names', () => {
    expect(formatIdentifier('created_at')).toBe('created_at')
    expect(formatIdentifier('createdAt')).toBe('"createdAt"')
    expect(formatIdentifier('date')).toBe('"date"')
    expect(formatName('createdAt')).toBe('createdAt')
  })
})
