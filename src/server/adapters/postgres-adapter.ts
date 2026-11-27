/**
 * PostgreSQL Database Adapter
 * Implements PostgreSQL-specific SQL generation for time dimensions, string matching, and type casting
 * Extracted from hardcoded logic in executor.ts and multi-cube-builder.ts
 *
 * Inherits shared defaults from BaseDatabaseAdapter (ILIKE string matching, ~* regex,
 * COALESCE null-handling, standard window functions, etc.). Only PostgreSQL-specific
 * SQL generation is implemented here.
 */

import { sql, type SQL, type AnyColumn } from 'drizzle-orm'
import type { TimeGranularity } from '../types/index.js'
import { BaseDatabaseAdapter, type DatabaseCapabilities } from './base-adapter.js'

const ARITHMETIC_VALUE = /\{[\w.]+\}|(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?/
const GROUPED_ARITHMETIC = String.raw`\(\s*([+-]?(?:${ARITHMETIC_VALUE.source})(?:\s*[+*-]\s*[+-]?(?:${ARITHMETIC_VALUE.source}))*)\s*\)`
const PRODUCT_NUMERATOR = String.raw`(${ARITHMETIC_VALUE.source})((?:\s*\*\s*[+-]?(?:${ARITHMETIC_VALUE.source}))*)`
const ARITHMETIC_DIVISION = new RegExp(String.raw`(?:${GROUPED_ARITHMETIC}|${PRODUCT_NUMERATOR})\s*/\s*|\s*/\s*`, 'gi')

function promote(value: string): string {
  return `(${value} * 1.0)`
}

export class PostgresAdapter extends BaseDatabaseAdapter {
  getEngineType(): 'postgres' {
    return 'postgres'
  }

  /**
   * PostgreSQL divides integers as integers, and COUNT returns bigint, so
   * `{activeCount} / {count}` would truncate. Multiply each division numerator
   * by 1.0: an integer becomes NUMERIC and a real becomes DOUBLE PRECISION.
   */
  preprocessCalculatedTemplate(calculatedSql: string): string {
    if (calculatedSql.length > 1000 || !calculatedSql.includes('/')) return calculatedSql
    // Recognize only arithmetic before rewriting bare division operators.
    const arithmetic = !/--|\/\*|\/\//.test(calculatedSql) && /^[+\-*/(),\s]*$/.test(
      calculatedSql.replace(new RegExp(String.raw`${ARITHMETIC_VALUE.source}|\b(?:NULLIF|COALESCE)\b`, 'gi'), '')
    )
    if (!arithmetic) return this.rewriteDivisionNumerators(calculatedSql, promote)

    return calculatedSql.replace(ARITHMETIC_DIVISION, (_, group?: string, first?: string, factors?: string) => {
      if (group) return `(${group.replace(new RegExp(ARITHMETIC_VALUE.source, 'gi'), promote)}) / `
      return first ? `${promote(first)}${factors ?? ''} / ` : ' * 1.0 / '
    })
  }

  // ============================================
  // Funnel Analysis Methods
  // ============================================

  /**
   * Build PostgreSQL INTERVAL from ISO 8601 duration
   * PostgreSQL supports INTERVAL literal syntax: INTERVAL '7 days'
   */
  buildIntervalFromISO(duration: string): SQL {
    const parsed = this.parseISODuration(duration)
    const parts: string[] = []

    if (parsed.years) parts.push(`${parsed.years} years`)
    if (parsed.months) parts.push(`${parsed.months} months`)
    if (parsed.days) parts.push(`${parsed.days} days`)
    if (parsed.hours) parts.push(`${parsed.hours} hours`)
    if (parsed.minutes) parts.push(`${parsed.minutes} minutes`)
    if (parsed.seconds) parts.push(`${parsed.seconds} seconds`)

    const intervalStr = parts.join(' ') || '0 seconds'
    return sql`INTERVAL '${sql.raw(intervalStr)}'`
  }

  /**
   * Build PostgreSQL time difference in seconds using EXTRACT(EPOCH FROM ...)
   * Returns (end - start) as seconds
   */
  buildTimeDifferenceSeconds(end: SQL, start: SQL): SQL {
    return sql`EXTRACT(EPOCH FROM (${end} - ${start}))`
  }

  /**
   * Build PostgreSQL timestamp + interval expression
   */
  buildDateAddInterval(timestamp: SQL, duration: string): SQL {
    const interval = this.buildIntervalFromISO(duration)
    return sql`(${timestamp} + ${interval})`
  }

  /**
   * Build PostgreSQL conditional aggregation using FILTER clause
   * PostgreSQL supports the standard SQL FILTER clause for efficient conditional aggregation
   * Example: AVG(time_diff) FILTER (WHERE step_1_time IS NOT NULL)
   */
  buildConditionalAggregation(
    aggFn: 'count' | 'avg' | 'min' | 'max' | 'sum',
    expr: SQL | null,
    condition: SQL
  ): SQL {
    const fnName = aggFn.toUpperCase()
    if (aggFn === 'count' && !expr) {
      return sql`COUNT(*) FILTER (WHERE ${condition})`
    }
    return sql`${sql.raw(fnName)}(${expr}) FILTER (WHERE ${condition})`
  }

  /**
   * Build PostgreSQL date difference in periods using AGE and EXTRACT
   * For retention analysis period calculations
   */
  buildDateDiffPeriods(startDate: SQL, endDate: SQL, unit: 'day' | 'week' | 'month'): SQL {
    switch (unit) {
      case 'day':
        // Use date subtraction for days
        return sql`(${endDate}::date - ${startDate}::date)`
      case 'week':
        // Calculate week difference
        return sql`FLOOR((${endDate}::date - ${startDate}::date) / 7)`
      case 'month':
        // Use AGE function for accurate month difference
        return sql`(EXTRACT(YEAR FROM AGE(${endDate}::timestamp, ${startDate}::timestamp)) * 12 + EXTRACT(MONTH FROM AGE(${endDate}::timestamp, ${startDate}::timestamp)))::integer`
      default:
        throw new Error(`Unsupported date diff unit: ${unit}`)
    }
  }

  /**
   * Build PostgreSQL period series using generate_series
   * PostgreSQL's generate_series returns a set directly usable as a table
   */
  buildPeriodSeriesSubquery(maxPeriod: number): SQL {
    return sql`(SELECT generate_series(0, ${maxPeriod}) as period_number) p`
  }

  /**
   * Build PostgreSQL time dimension using DATE_TRUNC function
   * Extracted from executor.ts:649-670 and multi-cube-builder.ts:306-320
   */
  buildTimeDimension(granularity: TimeGranularity, fieldExpr: AnyColumn | SQL): SQL {
    // PostgreSQL uses DATE_TRUNC with explicit timestamp casting
    switch (granularity) {
      case 'year':
        return sql`DATE_TRUNC('year', ${fieldExpr}::timestamp)`
      case 'quarter':
        return sql`DATE_TRUNC('quarter', ${fieldExpr}::timestamp)`
      case 'month':
        return sql`DATE_TRUNC('month', ${fieldExpr}::timestamp)`
      case 'week':
        return sql`DATE_TRUNC('week', ${fieldExpr}::timestamp)`
      case 'day':
        // Ensure we return the truncated date as a timestamp
        return sql`DATE_TRUNC('day', ${fieldExpr}::timestamp)::timestamp`
      case 'hour':
        return sql`DATE_TRUNC('hour', ${fieldExpr}::timestamp)`
      case 'minute':
        return sql`DATE_TRUNC('minute', ${fieldExpr}::timestamp)`
      case 'second':
        return sql`DATE_TRUNC('second', ${fieldExpr}::timestamp)`
      default:
        // Fallback to the original expression if granularity is not recognized
        return fieldExpr as SQL
    }
  }

  /**
   * Build PostgreSQL type casting using :: syntax
   * Extracted from various locations where ::timestamp was used
   */
  castToType(fieldExpr: AnyColumn | SQL, targetType: 'timestamp' | 'decimal' | 'integer'): SQL {
    switch (targetType) {
      case 'timestamp':
        return sql`${fieldExpr}::timestamp`
      case 'decimal':
        return sql`${fieldExpr}::decimal`
      case 'integer':
        return sql`${fieldExpr}::integer`
      default:
        throw new Error(`Unsupported cast type: ${targetType}`)
    }
  }

  /**
   * Build PostgreSQL tolerant type casting: NULL on unparseable input instead of an error.
   * PostgreSQL has no TRY_CAST, and `CAST(x AS type DEFAULT NULL ON ERROR)` (added in a
   * recent PostgreSQL release) requires a minimum server version. This repo pins no minimum
   * PostgreSQL version anywhere (CI/dev docker-compose both run `postgres:18`, but nothing
   * documents that as a floor for consumers), so we don't assume newer syntax is available.
   * Instead, guard the cast with a POSIX regex (`~`) so we only ever attempt to cast values
   * that already look like the target type; anything else short-circuits to NULL before the
   * cast runs, so PostgreSQL never gets a chance to raise.
   *
   * The timestamp guard only validates ISO 8601 *shape* (see timestampTryCastPattern) — it
   * will not catch calendar-invalid dates like 2024-02-30, which would still error. A full
   * guarantee would need a helper SQL function (out of scope here).
   */
  tryCastToType(fieldExpr: AnyColumn | SQL, targetType: 'timestamp' | 'decimal' | 'integer'): SQL {
    switch (targetType) {
      case 'timestamp':
        return sql`CASE WHEN ${fieldExpr} ~ ${this.timestampTryCastPattern()} THEN ${fieldExpr}::timestamp ELSE NULL END`
      case 'decimal':
        return sql`CASE WHEN ${fieldExpr} ~ ${this.decimalTryCastPattern()} THEN ${fieldExpr}::decimal ELSE NULL END`
      case 'integer':
        return sql`CASE WHEN ${fieldExpr} ~ ${this.integerTryCastPattern()} THEN ${fieldExpr}::integer ELSE NULL END`
      default:
        throw new Error(`Unsupported cast type: ${targetType}`)
    }
  }

  // ============================================
  // Statistical & Window Function Methods
  // ============================================

  /**
   * PostgreSQL has full support for statistical and window functions
   */
  getCapabilities(): DatabaseCapabilities {
    return {
      supportsPercentile: true,
      supportsLateralJoins: true,
      supportsPercentileSubqueries: true,
      supportsLateralSubqueriesInCTE: true
    }
  }

  /**
   * Build PostgreSQL PERCENTILE_CONT aggregation
   * Uses ordered-set aggregate function
   */
  buildPercentile(fieldExpr: AnyColumn | SQL, percentile: number): SQL {
    const pct = percentile / 100
    return sql`PERCENTILE_CONT(${pct}) WITHIN GROUP (ORDER BY ${fieldExpr})`
  }
}
