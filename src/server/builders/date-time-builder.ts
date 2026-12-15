/**
 * Date/Time Builder
 * Handles all date and time related SQL generation:
 * - Relative date range parsing (today, last 7 days, etc.)
 * - Date normalization across database engines
 * - Date range condition building
 * - Time dimension expression building with granularity
 */

import {
  sql,
  and,
  gte,
  lte,
  is,
  Column,
  SQL,
  type AnyColumn
} from 'drizzle-orm'

import type { TimeGranularity, QueryContext, SqlExpression } from '../types/index.js'
import { isolateSqlExpression } from '../cube-utils.js'
import type { DatabaseAdapter } from '../adapters/base-adapter.js'
import {
  dateToEngineValue,
  engineValueToDate,
  isDateOnlyString,
  normalizeDateValue,
  parseRelativeDateRangeValue
} from './date-time-helpers.js'
import { validateDateTuple, dateRangeInputDiagnostic } from './in-date-range-validation.js'

export class DateTimeBuilder {
  constructor(private databaseAdapter: DatabaseAdapter) {}

  /**
   * Build time dimension expression with granularity using database adapter
   */
  buildTimeDimensionExpression(
    dimensionSql: SqlExpression,
    granularity: string | undefined,
    context: QueryContext
  ): SQL {
    const fieldExpr = typeof dimensionSql === 'function' ? dimensionSql(context) : dimensionSql
    // PostgreSQL needs the column type before SQL wrapping hides it.
    const baseExpr = granularity && this.databaseAdapter.getEngineType() === 'postgres' && is(fieldExpr, Column)
      ? fieldExpr
      : isolateSqlExpression(fieldExpr)

    if (!granularity) {
      // Ensure we return SQL even when no granularity is applied
      return baseExpr instanceof SQL ? baseExpr : sql`${baseExpr}`
    }

    // Use database adapter for database-specific time dimension building
    return this.databaseAdapter.buildTimeDimension(granularity as TimeGranularity, baseExpr)
  }

  /**
   * Build date range condition for time dimensions
   */
  buildDateRangeCondition(
    fieldExpr: AnyColumn | SQL,
    dateRange: unknown
  ): SQL | null {
    if (dateRange === undefined || dateRange === null) return null

    if (Array.isArray(dateRange)) {
      // A one-element array (['last 7 days'], ['2024-01-15']) is a single expression
      if (dateRange.length === 1 && typeof dateRange[0] === 'string') {
        return this.buildStringDateRangeCondition(fieldExpr, dateRange[0])
      }
      return this.buildArrayDateRangeCondition(fieldExpr, dateRange)
    }

    if (typeof dateRange === 'string') {
      return this.buildStringDateRangeCondition(fieldExpr, dateRange)
    }

    throw new Error(dateRangeInputDiagnostic({ valid: false, reason: 'shape', input: 'dateRange' }))
  }

  private rangeBetween(
    fieldExpr: AnyColumn | SQL,
    start: string | number,
    end: string | number
  ): SQL {
    return and(
      gte(fieldExpr as AnyColumn, start),
      lte(fieldExpr as AnyColumn, end)
    ) as SQL
  }

  /** Shift a normalized end value to end-of-day when its source was a date-only string. */
  private endOfDayValue(endValue: string | number): string | number {
    const endOfDay = engineValueToDate(this.databaseAdapter, endValue)
    endOfDay.setUTCHours(23, 59, 59, 999)
    return dateToEngineValue(this.databaseAdapter, endOfDay)
  }

  private buildArrayDateRangeCondition(
    fieldExpr: AnyColumn | SQL,
    dateRange: string[]
  ): SQL {
    const reason = validateDateTuple(dateRange)
    if (reason) throw new Error(dateRangeInputDiagnostic({ valid: false, reason, input: 'dateRange' }))

    const startDate = this.normalizeDate(dateRange[0])
    let endDate = this.normalizeDate(dateRange[1])

    if (startDate === null || endDate === null) {
      throw new Error(dateRangeInputDiagnostic({ valid: false, reason: 'invalidDate', input: 'dateRange' }))
    }

    // For date-only strings, treat end date as end-of-day (23:59:59.999)
    // to include all records on that day
    if (isDateOnlyString(dateRange[1])) {
      endDate = this.endOfDayValue(endDate)
    }

    return this.rangeBetween(fieldExpr, startDate, endDate)
  }

  private buildStringDateRangeCondition(
    fieldExpr: AnyColumn | SQL,
    dateRange: string
  ): SQL | null {
    // Handle relative date expressions
    const relativeDates = this.parseRelativeDateRange(dateRange)
    if (relativeDates) {
      const start = dateToEngineValue(this.databaseAdapter, relativeDates.start)
      const end = dateToEngineValue(this.databaseAdapter, relativeDates.end)
      return this.rangeBetween(fieldExpr, start, end)
    }

    // Handle absolute date (single date)
    const normalizedDate = this.normalizeDate(dateRange)
    if (normalizedDate === null) {
      throw new Error(dateRangeInputDiagnostic({ valid: false, reason: 'invalidRelative', input: 'dateRange' }))
    }

    // For single date, create range for the whole day
    const dateObj = engineValueToDate(this.databaseAdapter, normalizedDate)
    const startOfDay = new Date(dateObj)
    startOfDay.setUTCHours(0, 0, 0, 0)  // Ensure we start at midnight UTC
    const endOfDay = new Date(dateObj)
    endOfDay.setUTCHours(23, 59, 59, 999)  // Ensure we end at 11:59:59.999 UTC

    return this.rangeBetween(
      fieldExpr,
      dateToEngineValue(this.databaseAdapter, startOfDay),
      dateToEngineValue(this.databaseAdapter, endOfDay)
    )
  }

  /**
   * Parse relative date range expressions like "today", "yesterday", "last 7 days", "this month", "next week", etc.
   */
  parseRelativeDateRange(dateRange: string): { start: Date; end: Date } | null {
    return parseRelativeDateRangeValue(dateRange)
  }

  /**
   * Normalize date values to handle strings, numbers, and Date objects
   * Returns ISO string for PostgreSQL/MySQL, Unix timestamp for SQLite, or null
   * Ensures dates are in the correct format for each database engine
   */
  normalizeDate(value: any): string | number | null {
    return normalizeDateValue(this.databaseAdapter, value)
  }
}
