/**
 * Measure window-function classification.
 *
 * Pure, SQL-free helpers for classifying measures (window vs aggregate,
 * post-aggregation windows, base-measure dependencies) and for walking the
 * members a measure reads. These live outside the `builders/` (SQL-generation)
 * layer so the planning layer and query validation can use them without
 * depending on a SQL builder. `MeasureBuilder` re-exposes these as static
 * methods for the physical-plan/builder call sites.
 */

import type { Cube, Measure, SemanticQuery } from './types/index.js'
import { flattenFilters } from './filter-cache.js'
import { getMemberReferences } from './template-substitution.js'

/**
 * Measure types that are window functions. Window functions require special
 * handling: no GROUP BY in the CTE, no re-aggregation in the outer query, and
 * they return individual rows rather than grouped results.
 */
export const WINDOW_FUNCTION_TYPES = [
  'lag', 'lead', 'rank', 'denseRank', 'rowNumber',
  'ntile', 'firstValue', 'lastValue', 'movingAvg', 'movingSum'
] as const

/** A filter on a name shared by a dimension and a measure refers to the dimension. */
export function measureForFilter(cube: Cube | undefined, field: string): Measure | undefined {
  return cube?.dimensions?.[field] ? undefined : cube?.measures?.[field]
}

export function measuresInFilters(filters: SemanticQuery['filters'], cubes: Map<string, Cube>): string[] {
  return flattenFilters(filters ?? []).map(({ member }) => member).filter(member => {
    const [cubeName, field] = member.split('.')
    return measureForFilter(cubes.get(cubeName), field)
  })
}

/** Check if a measure type is a window function. */
export function isWindowFunction(measureType: string): boolean {
  return (WINDOW_FUNCTION_TYPES as readonly string[]).includes(measureType)
}

/**
 * Check if a measure is a post-aggregation window function.
 * Post-aggregation windows reference a base `measure` in their windowConfig,
 * indicating they operate on aggregated data rather than raw rows.
 */
export function isPostAggregationWindow(measure: any): boolean {
  return (
    isWindowFunction(measure.type) &&
    measure.windowConfig?.measure !== undefined
  )
}

/**
 * Resolve the base-measure reference for a post-aggregation window function to a
 * fully qualified name (e.g. 'totalRevenue' -> 'Sales.totalRevenue').
 * Returns null when the measure is not a post-aggregation window.
 */
export function getWindowBaseMeasure(measure: any, cubeName: string): string | null {
  if (!measure.windowConfig?.measure) {
    return null
  }
  const ref = measure.windowConfig.measure
  return ref.includes('.') ? ref : `${cubeName}.${ref}`
}

/**
 * The member that a window's `orderBy` field names. A short name is a dimension of
 * the window's cube, else its base measure, else another measure of its cube.
 */
export function windowOrderMember(field: string, measure: Measure, cube: Cube): string {
  if (field.includes('.')) return field
  const base = getWindowBaseMeasure(measure, cube.name)
  return !cube.dimensions?.[field] && base?.split('.')[1] === field ? base : `${cube.name}.${field}`
}

export function selectWindowMembers(query: SemanticQuery, cubes: Map<string, Cube>): SemanticQuery {
  if (!query.measures) return query
  const measureOf = (member: string) => {
    const [cubeName, field] = member.split('.')
    const cube = cubes.get(cubeName)
    return { cube, measure: cube?.measures?.[field], dimension: cube?.dimensions?.[field] }
  }
  const seen = new Set(query.measures)
  const withMembers = (member: string): string[] => {
    const { cube, measure } = measureOf(member)
    if (!cube || !measure || !isPostAggregationWindow(measure)) return [member]
    // Only the base is explicitly a measure. An order field can be the
    // selected dimension, whose value a namesake total would overwrite.
    const order = (measure.windowConfig?.orderBy ?? [])
      .map(({ field }) => windowOrderMember(field, measure, cube))
      .filter(name => !measureOf(name).dimension)
    const read = [getWindowBaseMeasure(measure, cube.name)!, ...order]
    const added = read.filter(name => measureOf(name).measure && !seen.has(name) && seen.add(name))
    return [...added.flatMap(withMembers), member]
  }
  const measures = query.measures.flatMap(withMembers)
  return measures.length === query.measures.length ? query : { ...query, measures }
}

/** Adds the totals of other cubes that a query's formulas read, so that the plan has those cubes. */
export function withFormulaTotals(query: SemanticQuery, cubes: Map<string, Cube>): SemanticQuery {
  const added = totalsOfOtherCubes(query, cubes).filter(member => !query.measures?.includes(member))
  return added.length === 0 ? query : { ...query, measures: [...query.measures ?? [], ...added] }
}

/** The totals that a query's formulas, selected or filtered by, read from other cubes than their own. */
export function totalsOfOtherCubes(query: SemanticQuery, cubes: Map<string, Cube>): string[] {
  const formulas = [...query.measures ?? [], ...measuresInFilters(query.filters, cubes)].filter(member => {
    const [cubeName, field] = member.split('.')
    return cubes.get(cubeName)?.measures?.[field]?.calculatedSql
  })
  return [...new Set(formulas.flatMap(formula => [...measureDependencies(cubes, [formula])].filter(member => {
    const [cubeName, field] = member.split('.')
    return cubeName !== formula.split('.')[0] && cubes.get(cubeName)?.measures?.[field] && !cubes.get(cubeName)!.measures[field].calculatedSql
  })))]
}

/**
 * The given measures and every member they read, directly or through a
 * calculated or post-aggregation window measure.
 *
 * @param cubes - Every registered cube
 * @param measures - Qualified measure names to start from
 * @returns Qualified names of the given measures and of each member that a calculated measure's template or a window measure's base refers to, however deep
 */
export function measureDependencies(cubes: Map<string, Cube>, measures: string[]): Set<string> {
  const members = new Set<string>()
  const visit = (member: string) => {
    if (members.has(member)) return
    members.add(member)
    const [cubeName, field] = member.split('.')
    const measure = cubes.get(cubeName)?.measures?.[field]
    if (!measure) return
    if (measure.calculatedSql) getMemberReferences(measure.calculatedSql, cubeName).forEach(visit)
    const windowBase = getWindowBaseMeasure(measure, cubeName)
    if (windowBase) visit(windowBase)
  }
  measures.forEach(visit)
  return members
}

/**
 * Default operation for a window function type.
 * - lag/lead default to 'difference' (compare current vs previous/next)
 * - all others default to 'raw'
 */
export function getDefaultWindowOperation(windowType: string): 'raw' | 'difference' | 'ratio' | 'percentChange' {
  switch (windowType) {
    case 'lag':
    case 'lead':
      return 'difference'
    default:
      return 'raw'
  }
}

/**
 * Categorize measures for post-aggregation window-function handling.
 * - aggregateMeasures: regular aggregates (count, sum, avg, etc.)
 * - postAggWindowMeasures: window functions referencing a base measure
 * - requiredBaseMeasures: base measures those windows depend on (auto-added)
 */
export function categorizeForPostAggregation(
  measureNames: string[],
  cubeMap: Map<string, Cube>
): {
  aggregateMeasures: string[]
  postAggWindowMeasures: string[]
  requiredBaseMeasures: Set<string>
} {
  const aggregateMeasures: string[] = []
  const postAggWindowMeasures: string[] = []
  const requiredBaseMeasures = new Set<string>()

  for (const measureName of measureNames) {
    const [cubeName, fieldName] = measureName.split('.')
    const cube = cubeMap.get(cubeName)

    if (cube?.measures?.[fieldName]) {
      const measure = cube.measures[fieldName]

      if (isPostAggregationWindow(measure)) {
        postAggWindowMeasures.push(measureName)

        const baseMeasure = getWindowBaseMeasure(measure, cubeName)
        if (baseMeasure) {
          requiredBaseMeasures.add(baseMeasure)
        }
      } else if (!isWindowFunction(measure.type)) {
        aggregateMeasures.push(measureName)
      }
    }
  }

  return { aggregateMeasures, postAggWindowMeasures, requiredBaseMeasures }
}

/** Whether any measure in the list is a post-aggregation window function. */
export function hasPostAggregationWindows(
  measureNames: string[],
  cubeMap: Map<string, Cube>
): boolean {
  return categorizeForPostAggregation(measureNames, cubeMap).postAggWindowMeasures.length > 0
}
