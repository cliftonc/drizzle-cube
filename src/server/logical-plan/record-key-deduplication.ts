import { Column, Table, getTableName, is } from 'drizzle-orm'
import { resolveCubeBase } from '../cube-utils.js'
import { flattenFilters } from '../filter-cache.js'
import { measureDependencies } from '../measure-classification.js'
import { CalculatedMeasureResolver } from '../resolvers/calculated-measure-resolver.js'
import { filterReadsOnly } from '../physical-plan/processors/joins-processor.js'
import type { Cube, Measure, PhysicalQueryPlan, QueryContext, SemanticQuery } from '../types/index.js'
import type { OptimiserEngineType } from './optimiser.js'
import type { ColumnRef, JoinRef } from './types.js'

// Each of these consumes a single column from the contributing owner records.
// The measure builder applies the engine's ordinary aggregate to those records.
const recordMeasureTypes = new Set<Measure['type']>([
  'count', 'countDistinct', 'countDistinctApprox', 'sum', 'min', 'max', 'avg',
  'stddev', 'stddevSamp', 'variance', 'varianceSamp', 'median', 'percentile', 'p95', 'p99'
])

export function supportsRecordAggregation(engine: OptimiserEngineType | undefined) {
  return engine === 'sqlite' || engine === 'postgres' || engine === 'duckdb' || engine === 'mysql'
}

type RecordDeduplication = { type: 'rowLevel' } | { type: 'joinBack'; key: ColumnRef; keepFilteredKeys: boolean }

/** Plan aggregation of one multiplied owner with a unique record key. */
export function planRecordDeduplication({ primaryCube, joins, preAggregations, cubes, query, context }: {
  primaryCube: Cube
  joins: JoinRef[]
  preAggregations: NonNullable<PhysicalQueryPlan['preAggregationCTEs']>
  cubes: Map<string, Cube>
  query: SemanticQuery
  context: QueryContext
}): RecordDeduplication | undefined {
  if (query.ungrouped || !query.measures?.length || joins.some(join =>
    isRightOrFull(join.joinType) || isRightOrFull(join.junctionTable?.joinType)
  )) return

  const [preAggregation] = preAggregations
  const owner = preAggregation?.cube ?? primaryCube
  // A CTE joins by equality. A custom comparator on the direct join can
  // select a different population when the CTE is removed.
  const ownerJoin = joins.find(join => join.target.name === owner.name)
  if (preAggregation
    ? preAggregations.length !== 1 || preAggregation.cteReason !== 'fanOutPrevention' || !ownerJoin || ownerJoin.joinDef.on.some(key => key.as)
    : !joins.some(join => join.relationship === 'hasMany' || join.relationship === 'belongsToMany')) return
  // A downstream entry for the primary FROM relation is never joined.
  // Other downstream or absorbed joins must retain their planned route.
  if (preAggregation?.downstreamJoinKeys?.some(join => join.targetCubeName !== primaryCube.name)) return

  const primaryTable = ownTable(primaryCube, context)
  const ownerTable = owner === primaryCube ? primaryTable : ownTable(owner, context)
  if (!primaryTable || !ownerTable || !hasDistinctRelations(primaryTable, joins, context)) return

  const keys = Object.entries(owner.dimensions).filter(([, dimension]) => dimension.primaryKey)
  if (keys.length !== 1) return
  const [name, { sql: column }] = keys[0]
  if (!is(column, Column) || column.table !== ownerTable || !column.primary || !column.notNull ||
    (column.dataType !== 'number' && column.dataType !== 'bigint')) return

  const groupMembers = [...(query.dimensions ?? []), ...(query.timeDimensions ?? []).map(time => time.dimension)]
  if (new Set(groupMembers).size !== groupMembers.length) return

  const filters = flattenFilters(query.filters ?? [])
  let keepFilteredKeys = Boolean(preAggregation?.propagatingFilters?.length)
  // Removing a CTE on the nullable side can move its row filters from inside
  // the joined relation into WHERE and discard a preserved output group.
  if (preAggregation && joins.some(join => join.target.cube === owner && join.joinType !== 'inner')) {
    const ownerDimension = (member: string) => {
      const [cube, field] = member.split('.')
      return cube === owner.name && Boolean(owner.dimensions[field])
    }
    // The CTE group builder can group an unmatched owner by its source FK.
    if (groupMembers.some(ownerDimension)) return
    keepFilteredKeys ||= Boolean(filters.some(({ member }) => ownerDimension(member)) ||
        query.timeDimensions?.some(time => time.dateRange && ownerDimension(time.dimension)))
  }
  if (preAggregation && keepFilteredKeys && (preAggregation.joinKeys.length !== 1 ||
    preAggregation.joinKeys[0].targetColumnObj !== column || groupMembers.some(member => member.startsWith(`${owner.name}.`)))) return
  const filteredMeasures = filters.map(({ member }) => member).filter(member => {
    const [cube, field] = member.split('.')
    return Boolean(cubes.get(cube)?.measures[field])
  })
  const dependencies = measureDependencies(cubes, [...query.measures, ...filteredMeasures])
  let hasRecordMeasure = false
  let needsOwnerRows = false
  for (const member of dependencies) {
    const [cube, field] = member.split('.')
    const measure = owner.measures[field]
    if (cube !== owner.name || !measure || measure.rollingWindow) return
    if (measure.type === 'calculated') {
      if (measure.filters?.length || !measure.calculatedSql) return
      // Bypassing a subtotal can expose a zero count where its missing row
      // previously supplied NULL to an unguarded denominator.
      if (!CalculatedMeasureResolver.dividesOnlyBySafeDivisors(measure.calculatedSql)) return
      // Reduce the inputs once before evaluating a formula with several aggregates.
      needsOwnerRows = true
      continue
    }
    if (!recordMeasureTypes.has(measure.type) || !measure.sql) return
    // An unmatched LEFT JOIN has no owner record. A direct column stays NULL
    // there, while count(*) or an expression returning a constant could count it.
    const value = typeof measure.sql === 'function' ? measure.sql(context) : measure.sql
    if (!is(value, Column) || value.table !== ownerTable) return
    if (measure.filters?.some(filter => !filterReadsOnly(filter(context), [ownerTable]))) return
    hasRecordMeasure = true
    needsOwnerRows ||= measure.type !== 'countDistinct' && measure.type !== 'countDistinctApprox'
  }

  if (!hasRecordMeasure || (!preAggregation && !needsOwnerRows)) return
  const intermediates = preAggregation?.intermediateJoins ?? []
  if (intermediates.length) {
    // A filter on an absorbed relation needs that relation in the row input.
    // Use the plain distinct aggregate only over the very same join path.
    const readsIntermediate = filters.some(({ member }) => intermediates.some(({ cube }) => cube.name === member.split('.')[0]))
    if (needsOwnerRows || keepFilteredKeys || !readsIntermediate || !intermediates.every(({ cube, joinDef }, i) =>
      joins.some(join => join.sourceCubeName === cube.name && join.target.cube === (intermediates[i + 1]?.cube ?? owner) &&
        join.joinDef === joinDef))) return
  }
  // Repeated copies of a record cannot change a count of distinct values.
  if (!needsOwnerRows && !keepFilteredKeys) return { type: 'rowLevel' }
  return { type: 'joinBack', key: { column, alias: `${owner.name}.${name}` }, keepFilteredKeys }
}

function isRightOrFull(type: string | undefined): boolean {
  return type === 'right' || type === 'full'
}

function ownTable(cube: Cube, context: QueryContext): Table | undefined {
  const base = resolveCubeBase(cube, context)
  if (is(base.from, Table) && !base.joins?.length && (!base.where || filterReadsOnly(base.where, [base.from]))) {
    return base.from
  }
}

function hasDistinctRelations(primary: Table, joins: JoinRef[], context: QueryContext): boolean {
  const names = new Set([getTableName(primary).toLowerCase()])
  for (const join of joins) {
    const base = resolveCubeBase(join.target.cube, context)
    if (base.joins?.some(internal => isRightOrFull(internal.type))) return false
    const relations = [base.from, ...(base.joins ?? []).map(internal => internal.table)]
    if (join.junctionTable) relations.push(join.junctionTable.table)
    for (const relation of relations) {
      if (!is(relation, Table)) return false
      const name = getTableName(relation).toLowerCase()
      if (names.has(name)) return false
      names.add(name)
    }
  }
  return true
}
