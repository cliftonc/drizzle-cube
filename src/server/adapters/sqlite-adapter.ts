/**
 * SQLite Database Adapter
 * Implements SQLite-specific SQL generation for time dimensions, string matching, and type casting
 * Supports local SQLite with better-sqlite3 driver
 *
 * SQLite is the biggest outlier: timestamps are stored as integer milliseconds, there is no
 * native ILIKE/STDDEV/VARIANCE, booleans are 1/0, and CASE WHEN must handle embedded SQL objects.
 * It therefore overrides more of BaseDatabaseAdapter's shared defaults than any other engine.
 */

import { is, sql, type SQL, type AnyColumn } from 'drizzle-orm'
import { SQLiteTimestamp } from 'drizzle-orm/sqlite-core'
import type { TimeGranularity } from '../types/index.js'
import { BaseDatabaseAdapter, type DatabaseCapabilities } from './base-adapter.js'

export class SQLiteAdapter extends BaseDatabaseAdapter {
  getEngineType(): 'sqlite' {
    return 'sqlite'
  }

  // ============================================
  // Funnel Analysis Methods
  // ============================================

  /** Funnel intervals use Unix seconds. Preserve fractional seconds for millisecond columns. */
  normalizeFunnelTimestamp(time: AnyColumn | SQL): AnyColumn | SQL {
    return is(time, SQLiteTimestamp) && time.mode === 'timestamp_ms' ? sql`(${time} / 1000.0)` : time
  }

  /**
   * Build SQLite INTERVAL from ISO 8601 duration
   * SQLite doesn't have native interval types, so we convert to seconds
   * for arithmetic operations on Unix timestamps
   */
  buildIntervalFromISO(duration: string): SQL {
    const totalSeconds = this.durationToSeconds(duration)
    return sql`${totalSeconds}`
  }

  /**
   * Build SQLite time difference in seconds
   * SQLite timestamps are stored as Unix seconds, so simple subtraction works
   * Returns (end - start) as seconds
   */
  buildTimeDifferenceSeconds(end: SQL, start: SQL): SQL {
    return sql`(${end} - ${start})`
  }

  /**
   * Build SQLite timestamp + interval expression on Unix seconds
   * Years and months move the calendar date. A day that the target month does
   * not have becomes its last day, as on the other engines, where SQLite alone
   * would continue into the next month.
   */
  buildDateAddInterval(timestamp: SQL, duration: string): SQL {
    const { years, months, days, hours, minutes, seconds } = this.parseISODuration(duration)
    const restSeconds = ((days * 24 + hours) * 60 + minutes) * 60 + seconds
    const calendarMonths = years * 12 + months
    if (calendarMonths === 0) {
      return sql`(${timestamp} + ${restSeconds})`
    }
    const startOfDay = sql`cast(strftime('%s', ${timestamp}, 'unixepoch', 'start of day') as integer)`
    const sameDay = sql`cast(strftime('%s', ${timestamp}, 'unixepoch', 'start of day', ${`+${calendarMonths} months`}) as integer)`
    const lastDay = sql`cast(strftime('%s', ${timestamp}, 'unixepoch', 'start of month', ${`+${calendarMonths + 1} months`}, '-1 day') as integer)`
    return sql`(min(${sameDay}, ${lastDay}) + (${timestamp} - ${startOfDay}) + ${restSeconds})`
  }

  /**
   * Build SQLite date difference in periods
   * SQLite uses Julian day calculations for date arithmetic
   * Note: SQLite timestamps are stored as Unix seconds
   */
  buildDateDiffPeriods(startDate: SQL, endDate: SQL, unit: 'day' | 'week' | 'month'): SQL {
    switch (unit) {
      case 'day':
        // Calculate day difference using Julian day
        return sql`CAST((julianday(datetime(${endDate}, 'unixepoch')) - julianday(datetime(${startDate}, 'unixepoch'))) AS INTEGER)`
      case 'week':
        // Calculate week difference
        return sql`CAST((julianday(datetime(${endDate}, 'unixepoch')) - julianday(datetime(${startDate}, 'unixepoch'))) / 7 AS INTEGER)`
      case 'month':
        // Calculate month difference using string manipulation
        return sql`((CAST(strftime('%Y', datetime(${endDate}, 'unixepoch')) AS INTEGER) - CAST(strftime('%Y', datetime(${startDate}, 'unixepoch')) AS INTEGER)) * 12 + (CAST(strftime('%m', datetime(${endDate}, 'unixepoch')) AS INTEGER) - CAST(strftime('%m', datetime(${startDate}, 'unixepoch')) AS INTEGER)))`
      default:
        throw new Error(`Unsupported date diff unit for SQLite: ${unit}`)
    }
  }

  /**
   * Build SQLite period series using recursive CTE
   * SQLite 3.8.3+ supports recursive CTEs for generating sequences
   */
  buildPeriodSeriesSubquery(maxPeriod: number): SQL {
    return sql`(
      WITH RECURSIVE periods(period_number) AS (
        SELECT 0
        UNION ALL
        SELECT period_number + 1 FROM periods WHERE period_number < ${maxPeriod}
      )
      SELECT period_number FROM periods
    ) p`
  }

  /**
   * Build SQLite time dimension using date/datetime functions with modifiers
   * For integer timestamp columns (milliseconds), first convert to datetime
   * SQLite doesn't have DATE_TRUNC like PostgreSQL, so we use strftime and date modifiers
   * Returns datetime strings for consistency with other databases
   */
  buildTimeDimension(granularity: TimeGranularity, fieldExpr: AnyColumn | SQL): SQL {
    // For SQLite with Drizzle's { mode: 'timestamp' }, timestamps are stored as Unix seconds
    // The datetime() function with 'unixepoch' expects seconds, so no conversion needed
    // For SQLite, we need to apply modifiers directly in the datetime conversion
    // to avoid nested datetime() calls which don't work properly

    switch (granularity) {
      case 'year':
        // Start of year: 2023-01-01 00:00:00
        return sql`datetime(${fieldExpr}, 'unixepoch', 'start of year')`
      case 'quarter': {
        // Calculate quarter start date using SQLite's date arithmetic
        // First convert to datetime, then calculate quarter
        const dateForQuarter = sql`datetime(${fieldExpr}, 'unixepoch')`
        return sql`datetime(${dateForQuarter}, 'start of year',
          '+' || (((CAST(strftime('%m', ${dateForQuarter}) AS INTEGER) - 1) / 3) * 3) || ' months')`
      }
      case 'month':
        // Start of month: 2023-05-01 00:00:00
        return sql`datetime(${fieldExpr}, 'unixepoch', 'start of month')`
      case 'week':
        // SQLite advances to the next matching weekday, including the starting day.
        return sql`date(datetime(${fieldExpr}, 'unixepoch'), '-6 days', 'weekday 1')`
      case 'day':
        // Start of day: 2023-05-15 00:00:00
        return sql`datetime(${fieldExpr}, 'unixepoch', 'start of day')`
      case 'hour': {
        // Truncate to hour: 2023-05-15 14:00:00
        const dateForHour = sql`datetime(${fieldExpr}, 'unixepoch')`
        return sql`datetime(strftime('%Y-%m-%d %H:00:00', ${dateForHour}))`
      }
      case 'minute': {
        // Truncate to minute: 2023-05-15 14:30:00
        const dateForMinute = sql`datetime(${fieldExpr}, 'unixepoch')`
        return sql`datetime(strftime('%Y-%m-%d %H:%M:00', ${dateForMinute}))`
      }
      case 'second': {
        // Already at second precision: 2023-05-15 14:30:25
        const dateForSecond = sql`datetime(${fieldExpr}, 'unixepoch')`
        return sql`datetime(strftime('%Y-%m-%d %H:%M:%S', ${dateForSecond}))`
      }
      default:
        // Fallback to converting the timestamp to datetime without truncation
        return sql`datetime(${fieldExpr}, 'unixepoch')`
    }
  }

  /**
   * SQLite has no ILIKE — use LOWER()+LIKE with the pattern lowercased in JS.
   */
  protected caseInsensitiveLike(fieldExpr: AnyColumn | SQL, pattern: string, negated: boolean): SQL {
    const lowered = pattern.toLowerCase()
    return negated
      ? sql`LOWER(${fieldExpr}) NOT LIKE ${lowered}`
      : sql`LOWER(${fieldExpr}) LIKE ${lowered}`
  }

  /**
   * SQLite regex requires loading an extension, so GLOB is used as a fallback.
   */
  protected regexCondition(fieldExpr: AnyColumn | SQL, value: string, negated: boolean): SQL {
    return negated
      ? sql`${fieldExpr} NOT GLOB ${value}`
      : sql`${fieldExpr} GLOB ${value}`
  }

  /**
   * Build SQLite type casting using CAST() function
   * SQLite has dynamic typing but supports CAST for consistency
   */
  castToType(fieldExpr: AnyColumn | SQL, targetType: 'timestamp' | 'decimal' | 'integer'): SQL {
    switch (targetType) {
      case 'timestamp':
        // For integer timestamp columns, convert to datetime
        // Assumes millisecond Unix timestamps
        return sql`datetime(${fieldExpr} / 1000, 'unixepoch')`
      case 'decimal':
        // Cast to REAL for decimal numbers
        return sql`CAST(${fieldExpr} AS REAL)`
      case 'integer':
        return sql`CAST(${fieldExpr} AS INTEGER)`
      default:
        throw new Error(`Unsupported cast type: ${targetType}`)
    }
  }

  /**
   * Build SQLite tolerant type casting: NULL on unparseable input instead of SQLite's usual
   * dynamic-typing behaviour. SQLite's CAST-to-numeric applies "prefix" conversion — the
   * longest numeric prefix of the string is used, or 0 if there is none — so `CAST('n/a' AS
   * REAL)` silently yields 0.0 rather than erroring or returning NULL.
   *
   * SQLite has no REGEXP operator by default (it requires loading an extension, same
   * limitation regexCondition() works around with GLOB). GLOB's `*`/`?`/`[...]` syntax can't
   * express "one or more digits" directly, but the standard SQLite idiom for "string contains
   * only characters from a set" is `NOT x GLOB '*[^set]*'` — true only if no character outside
   * the set appears anywhere. That's what's used below to validate the trimmed value contains
   * only the characters a valid decimal/integer/epoch-ms value could use, before attempting
   * the cast; empty/whitespace-only strings are excluded separately.
   *
   * Known limitation: this is a character-set check, not a full grammar check, so a malformed
   * value that still only uses allowed characters (e.g. '1.2.3' or '+-5') passes the guard and
   * is then handled by SQLite's own prefix-based numeric parsing (never an error, but not
   * necessarily NULL either). Clearly non-numeric input (letters, 'n/a', punctuation outside
   * the allowed set) is reliably rejected to NULL, which is the case this method exists for.
   */
  tryCastToType(fieldExpr: AnyColumn | SQL, targetType: 'timestamp' | 'decimal' | 'integer'): SQL {
    switch (targetType) {
      case 'timestamp':
        // castToType assumes fieldExpr is a millisecond Unix epoch; only digits (and an
        // optional leading '-' for pre-1970 epochs) are valid here.
        return sql`CASE WHEN TRIM(${fieldExpr}) = '' OR TRIM(${fieldExpr}) GLOB '*[^0-9-]*' THEN NULL ELSE datetime(${fieldExpr} / 1000, 'unixepoch') END`
      case 'decimal':
        return sql`CASE WHEN TRIM(${fieldExpr}) = '' OR TRIM(${fieldExpr}) GLOB '*[^0-9.+-]*' THEN NULL ELSE CAST(${fieldExpr} AS REAL) END`
      case 'integer':
        return sql`CASE WHEN TRIM(${fieldExpr}) = '' OR TRIM(${fieldExpr}) GLOB '*[^0-9+-]*' THEN NULL ELSE CAST(${fieldExpr} AS INTEGER) END`
      default:
        throw new Error(`Unsupported cast type: ${targetType}`)
    }
  }

  /**
   * SQLite AVG uses IFNULL rather than COALESCE for null-to-zero handling.
   */
  protected nullToZero(expr: SQL): SQL {
    return sql`IFNULL(${expr}, 0)`
  }

  /**
   * Build SQLite CASE WHEN conditional expression.
   * Unlike the base implementation, SQLite must detect embedded SQL objects in THEN/ELSE
   * and inline them rather than binding them as parameters.
   */
  buildCaseWhen(conditions: Array<{ when: SQL; then: any }>, elseValue?: any): SQL {
    // Check if 'then' values are SQL objects (they have queryChunks property)
    // If so, we need to treat them as SQL expressions, not bound parameters
    const cases = conditions.map(c => {
      // Check if it's a SQL object by checking for SQL-like properties
      const isSqlObject = c.then && typeof c.then === 'object' &&
                         (c.then.queryChunks || c.then._ || c.then.sql);

      if (isSqlObject) {
        // It's a SQL expression, embed it directly without parameterization
        return sql`WHEN ${c.when} THEN ${sql.raw('(') }${c.then}${sql.raw(')')}`
      } else {
        // It's a regular value, parameterize it
        return sql`WHEN ${c.when} THEN ${c.then}`
      }
    }).reduce((acc, curr) => sql`${acc} ${curr}`)

    if (elseValue !== undefined) {
      const isElseSqlObject = elseValue && typeof elseValue === 'object' &&
                              (elseValue.queryChunks || elseValue._ || elseValue.sql);
      if (isElseSqlObject) {
        return sql`CASE ${cases} ELSE ${sql.raw('(')}${elseValue}${sql.raw(')')} END`
      } else {
        return sql`CASE ${cases} ELSE ${elseValue} END`
      }
    }
    return sql`CASE ${cases} END`
  }

  /**
   * Build SQLite boolean literal
   * SQLite uses 1/0 for true/false
   */
  buildBooleanLiteral(value: boolean): SQL {
    return value ? sql`1` : sql`0`
  }

  /**
   * Preprocess calculated measure templates for SQLite-specific handling
   *
   * SQLite performs integer division by default (5/2 = 2 instead of 2.5).
   * This method wraps division operands with CAST to REAL to ensure float division.
   *
   * Pattern matched: {measure1} / {measure2} or {measure1} / NULLIF({measure2}, 0)
   * Transforms to: CAST({measure1} AS REAL) / ...
   *
   * @param calculatedSql - Template string with {member} references
   * @returns Preprocessed template with CAST for division operations
   */
  preprocessCalculatedTemplate(calculatedSql: string): string {
    return this.rewriteDivisionNumerators(calculatedSql, numerator => `CAST(${numerator} AS REAL)`)
  }

  /**
   * Convert filter values to SQLite-compatible types
   * SQLite doesn't support boolean types - convert boolean to integer (1/0)
   * Convert Date objects to milliseconds for integer timestamp columns
   */
  convertFilterValue(value: any): any {
    if (typeof value === 'boolean') {
      return value ? 1 : 0
    }
    if (value instanceof Date) {
      return value.getTime()
    }
    if (Array.isArray(value)) {
      return value.map(v => this.convertFilterValue(v))
    }
    // If it's already a number (likely already converted timestamp), return as-is
    if (typeof value === 'number') {
      return value
    }
    return value
  }

  /**
   * Prepare date value for SQLite integer timestamp storage
   * Convert Date objects to milliseconds (Unix timestamp * 1000)
   */
  prepareDateValue(date: Date): any {
    if (!(date instanceof Date)) {
      // prepareDateValue called with non-Date value
      // Try to handle it gracefully
      if (typeof date === 'number') return date
      if (typeof date === 'string') return new Date(date).getTime()
      throw new Error(`prepareDateValue expects a Date object, got ${typeof date}`)
    }
    return date.getTime()
  }

  /**
   * SQLite stores timestamps as integers (milliseconds)
   */
  isTimestampInteger(): boolean {
    return true
  }

  /**
   * SQLite compares a text parameter with a number member as text unless the
   * member is a column with numeric affinity, so a number member defined by an
   * SQL expression never equals '3' and sorts below '1'. A numeric string is
   * bound as a number instead (see `exactNumber`).
   */
  numberFilterValue(value: unknown): unknown {
    return this.exactNumber(value)
  }

  // ============================================
  // Statistical & Window Function Methods
  // ============================================

  /**
   * SQLite has limited statistical support (no native STDDEV/VARIANCE/PERCENTILE)
   * but supports window functions since SQLite 3.25
   */
  getCapabilities(): DatabaseCapabilities {
    return {
      supportsPercentile: false,  // Requires extension
      supportsLateralJoins: false, // SQLite does not support LATERAL
      supportsPercentileSubqueries: false, // No percentile support anyway
      supportsLateralSubqueriesInCTE: false // SQLite doesn't support LATERAL at all
    }
  }

  /**
   * SQLite does not have native STDDEV
   * Returns null for graceful degradation
   */
  buildStddev(_fieldExpr: AnyColumn | SQL, _useSample = false): SQL | null {
    // SQLite doesn't have native STDDEV functions
    // Return null to trigger graceful degradation
    return null
  }

  /**
   * SQLite does not have native VARIANCE
   * Returns null for graceful degradation
   */
  buildVariance(_fieldExpr: AnyColumn | SQL, _useSample = false): SQL | null {
    // SQLite doesn't have native VARIANCE functions
    // Return null to trigger graceful degradation
    return null
  }

  /**
   * SQLite does not have native PERCENTILE
   * Returns null for graceful degradation
   */
  buildPercentile(_fieldExpr: AnyColumn | SQL, _percentile: number): SQL | null {
    // SQLite doesn't have native PERCENTILE functions
    // Return null to trigger graceful degradation
    return null
  }
}
