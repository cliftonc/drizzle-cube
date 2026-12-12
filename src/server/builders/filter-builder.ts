/**
 * Filter Builder
 * Handles all filter-related SQL generation:
 * - Individual filter conditions (equals, contains, gt, etc.)
 * - Logical filter combinations (AND/OR)
 * - Date and array operators
 */

import {
  and,
  or,
  is,
  SQL,
  type AnyColumn
} from 'drizzle-orm'
import { SQLiteTimestamp } from 'drizzle-orm/sqlite-core'

import type {
  FilterOperator,
  Filter,
  FilterCondition,
  Dimension,
  Cube,
  QueryContext
} from '../types/index.js'

import { isolateSqlExpression, parenthesizeExpression, resolveFilterFieldExpr } from '../cube-utils.js'
import type { DatabaseAdapter } from '../adapters/base-adapter.js'
import { categoryKeyExpression, selectableCategoryKey } from '../adapters/category-key.js'
import { DateTimeBuilder } from './date-time-builder.js'
import { applyFilterOperator } from './filter-operators.js'
import { isDiscardedFilterValue, NO_VALUE_FILTER_OPERATORS } from '../filter-values.js'
import { asGroupFilter } from './analysis-utils.js'
import { validateInDateRange, dateRangeInputDiagnostic } from './in-date-range-validation.js'

export class FilterBuilder {
  constructor(
    private databaseAdapter: DatabaseAdapter,
    private dateTimeBuilder: DateTimeBuilder
  ) {}

  /**
   * Build filter condition using Drizzle operators
   */
  buildFilterCondition(
    memberExpr: AnyColumn | SQL,
    operator: FilterOperator,
    values: any[],
    field?: any,
    dateRangeInput?: string | string[] | null
  ): SQL | null {
    // Every filter (regular, funnel, flow, retention; WHERE and HAVING) comes
    // through here, so a compound member expression is parenthesized once,
    // before any operator is applied to it.
    const timestampColumn = field?.type === 'time' && is(memberExpr, SQLiteTimestamp) ? memberExpr : undefined
    const fieldExpr = timestampColumn ? parenthesizeExpression(isolateSqlExpression(timestampColumn)) : parenthesizeExpression(memberExpr)
    // `null` has always meant "not provided"; never let it reach the builders as a range.
    const dateRange = dateRangeInput ?? undefined
    if (operator === 'inDateRange') {
      const result = validateInDateRange(values, dateRange)
      if (!result.valid) throw new Error(dateRangeInputDiagnostic(result))
      if (dateRange === undefined && values.length === 1) {
        return this.dateTimeBuilder.buildDateRangeCondition(fieldExpr, values[0])
      }
    }

    // Handle dateRange for date filters
    if (dateRange !== undefined) {
      // Validate: dateRange only works with inDateRange operator
      if (operator !== 'inDateRange') {
        throw new Error(
          `dateRange can only be used with 'inDateRange' operator, but got '${operator}'. ` +
          `Use explicit date values in the 'values' array for other date operators.`
        )
      }

      // Validate: field must be a time dimension
      if (field && field.type !== 'time') {
        throw new Error(
          `dateRange can only be used on time dimensions, but field '${field.name || 'unknown'}' has type '${field.type}'`
        )
      }

      // Any values present were validated above as the same range.
      return this.dateTimeBuilder.buildDateRangeCondition(fieldExpr, dateRange)
    }

    // Operators that take no values (set/notSet/isEmpty/isNotEmpty) must not be
    // dropped by the empty-values guards below.
    if (NO_VALUE_FILTER_OPERATORS.has(operator)) {
      return applyFilterOperator(operator, {
        fieldExpr,
        values: values ?? [],
        filteredValues: [],
        value: undefined,
        field,
        databaseAdapter: this.databaseAdapter,
        dateTimeBuilder: this.dateTimeBuilder
      })
    }

    // Handle empty values
    if (!values || values.length === 0) {
      // For empty equals filter, return condition that matches nothing
      if (operator === 'equals') {
        return this.databaseAdapter.buildBooleanLiteral(false)
      }
      return null
    }

    // Filter out empty/null values and values containing null bytes for security
    // For date operators, don't convert values yet - we'll normalize to Date first
    const filteredValues = values.filter(v => !isDiscardedFilterValue(v)).map(value =>
      field?.type === 'time' && value instanceof Date ? value : this.databaseAdapter.convertFilterValue(value)
    )

    // Every remaining operator needs at least one non-empty value
    if (filteredValues.length === 0) {
      // For empty equals filter, return condition that matches nothing
      if (operator === 'equals') {
        return this.databaseAdapter.buildBooleanLiteral(false)
      }
      return null
    }

    const value = filteredValues[0]

    return applyFilterOperator(operator, {
      fieldExpr,
      values,
      filteredValues,
      value,
      field,
      sqliteTimestampMode: timestampColumn?.mode,
      databaseAdapter: this.databaseAdapter,
      dateTimeBuilder: this.dateTimeBuilder
    })
  }

  /**
   * Build a logical filter (AND/OR) - used by executor for cache preloading
   * This handles nested filter structures and builds combined SQL
   */
  buildLogicalFilter(
    filter: Filter,
    cubes: Map<string, Cube>,
    context: QueryContext
  ): SQL | null {
    if ('and' in filter && filter.and) {
      return this.combineFilters(filter.and, true, cubes, context)
    }

    if ('or' in filter && filter.or) {
      return this.combineFilters(filter.or, false, cubes, context)
    }

    return null
  }

  /** Build + AND/OR-combine a list of sub-filters, collapsing the 0- and 1-element cases. */
  private combineFilters(
    filterList: Filter[],
    isAnd: boolean,
    cubes: Map<string, Cube>,
    context: QueryContext
  ): SQL | null {
    const conditions = filterList
      .map(f => this.buildSingleFilter(f, cubes, context))
      .filter((c): c is SQL => c !== null)
    if (conditions.length === 0) return null
    if (conditions.length === 1) return conditions[0]
    return isAnd ? and(...conditions) as SQL : or(...conditions) as SQL
  }

  /**
   * Build SQL for a single filter condition (simple or logical)
   * Used for cache preloading to build filters independently of query context
   */
  buildSingleFilter(
    filter: Filter,
    cubes: Map<string, Cube>,
    context: QueryContext
  ): SQL | null {
    // Handle logical filters recursively
    if ('and' in filter || 'or' in filter) {
      return this.buildLogicalFilter(filter, cubes, context)
    }

    // Handle client-style group filters ({ type: 'and' | 'or', filters: [...] })
    const group = asGroupFilter(filter)
    if (group) {
      return this.combineFilters(group.filters, group.isAnd, cubes, context)
    }

    // Simple filter
    const fc = filter as FilterCondition
    const [cubeName, fieldName] = fc.member.split('.')
    const cube = cubes.get(cubeName)
    if (!cube) return null

    const dimension = cube.dimensions?.[fieldName]
    if (!dimension) return null

    return this.buildDimensionFilter(dimension, context, fc)
  }

  buildDimensionFilter(dimension: Dimension, context: QueryContext, filter: FilterCondition): SQL | null {
    const expression = resolveFilterFieldExpr(dimension, context)
    let fieldExpr = expression
    if (dimension.type === 'string' && filter.compareAs === 'categoryKey') {
      const engine = this.databaseAdapter.getEngineType()
      fieldExpr = categoryKeyExpression(expression, engine, filter.operator)
      if (filter.operator === 'isNotEmpty') return selectableCategoryKey(fieldExpr, engine)
    }
    return this.buildFilterCondition(fieldExpr, filter.operator, filter.values, dimension, filter.dateRange)
  }
}
