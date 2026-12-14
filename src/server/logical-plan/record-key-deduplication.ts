import type { OwnerAggregateInput } from './aggregate-source.js'
import { Column, Table, getTableName, is } from 'drizzle-orm'
import { resolveCubeBase } from '../cube-utils.js'
import { flattenFilters } from '../filter-cache.js'
import { measureDependencies } from '../measure-classification.js'
import { CalculatedMeasureResolver } from '../resolvers/calculated-measure-resolver.js'
import { isCountStar } from '../count-measure.js'
import { filterReadsOnly } from '../predicate-inspection.js'
import type { Cube, Measure, QueryContext } from '../types/index.js'
import type { ValidationDiagnostic } from '../validation-diagnostic.js'
import type { OptimiserEngineType } from './optimiser.js'
import { groupsByWitnessKey } from './related-aggregates.js'
import { sqliteKeyCanMatchSeveralRows } from './sqlite-join-keys.js'
import { getDeclaredPrimaryKey, getNonNullablePrimaryKey } from './table-primary-key.js'
import type { ColumnRef, JoinRef } from './types.js'

// Each of these consumes a single column from the contributing owner records.
// The measure builder applies the engine's ordinary aggregate to those records.
const recordMeasureTypes = new Set<Measure['type']>([
  'count', 'countDistinct', 'countDistinctApprox', 'sum', 'min', 'max', 'avg',
  'stddev', 'stddevSamp', 'variance', 'varianceSamp', 'median', 'percentile', 'p95', 'p99'
])

type RecordDeduplication =
  | { type: 'rowLevel' }
  | { type: 'joinBack'; keys: ColumnRef[]; keepFilteredKeys: boolean }
  | { type: 'invalidKey'; diagnostic: ValidationDiagnostic }

/** Plan aggregation of one multiplied owner with a unique record key. */
export function planRecordDeduplication({ primaryCube, joins, preAggregations, cubes, query, context, engine, preferLegacyKeys }:
  OwnerAggregateInput & { preferLegacyKeys: boolean }): RecordDeduplication | undefined {
  if (query.ungrouped || !query.measures?.length || joins.some(join =>
    isRightOrFull(join.joinType) || isRightOrFull(join.junctionTable?.joinType)
  )) return

  const [preAggregation] = preAggregations
  const owner = preAggregation?.cube ?? primaryCube
  const ownerJoin = joins.find(join => join.target.name === owner.name)
  const comparesOwner = preAggregation && ownerJoin?.joinDef.on.some(key => key.as)
  if (preAggregation
    ? preAggregations.length !== 1 || preAggregation.cteReason !== 'fanOutPrevention' || !ownerJoin ||
        (comparesOwner && ownerJoin.joinType !== 'inner')
    : !joins.some(join => join.relationship === 'hasMany' || join.relationship === 'belongsToMany')) return
  // A downstream entry for the primary FROM relation is never joined.
  // Other downstream or absorbed joins must retain their planned route.
  if (preAggregation?.downstreamJoinKeys?.some(join => join.targetCubeName !== primaryCube.name)) return

  const primaryTable = ownTable(primaryCube, context)
  const ownerTable = owner === primaryCube ? primaryTable : ownTable(owner, context)
  if (!primaryTable || !ownerTable || !hasDistinctRelations(primaryTable, joins, context)) return

  // A multiplying join can start at the measured table even when the
  // cube exposes no key dimension. Its physical identity is still available.
  const [edge] = ownerJoin?.joinDef.on ?? []
  const directOwner = joins.length === 1 && ownerJoin && !ownerJoin.junctionTable && !comparesOwner &&
    ownerJoin.joinDef.on.length === 1 && getDeclaredPrimaryKey(ownerTable).some(key => key === edge.source || key === edge.target)
  const keys = recordKeys(owner, ownerTable, engine, !preAggregation || directOwner)
  if (!keys || (keys !== 'invalidComposite' && keys.length === 1 &&
    isNumericKey(keys[0].column) && preferLegacyKeys)) return
  const filters = flattenFilters(query.filters ?? [])
  const filteredMeasures = filters.map(({ member }) => member).filter(member => {
    const [cube, field] = member.split('.')
    return Boolean(cubes.get(cube)?.measures[field])
  })
  const dependencies = measureDependencies(cubes, [...query.measures, ...filteredMeasures])
  if (keys === 'invalidComposite') {
    // With one witness per join and group, the raw rows already have owner grain.
    if (!preAggregation && joins.every(join => groupsByWitnessKey(query.dimensions ?? [], join, context, engine)) &&
      [...dependencies].every(member => member.startsWith(`${owner.name}.`))) {
      return { type: 'rowLevel' }
    }
  }

  const groupMembers = [...(query.dimensions ?? []), ...(query.timeDimensions ?? []).map(time => time.dimension)]
  if (new Set(groupMembers).size !== groupMembers.length) return

  // SQLite may use a different collation if the CTE puts the other column
  // on the left. Forward joins with the same ordered pairs are unaffected.
  const comparesSQLiteKey = preAggregation && keys !== 'invalidComposite' &&
    ownerJoin?.joinDef.on.some(({ source, target }) => sqliteKeyCanMatchSeveralRows(source, target, true) &&
      !preAggregation.joinKeys.some(key => key.sourceColumnObj === source && key.targetColumnObj === target))
  let keepFilteredKeys = Boolean(comparesOwner || comparesSQLiteKey || preAggregation?.propagatingFilters?.length)
  const ownerGroups = groupMembers.filter(member => member.startsWith(`${owner.name}.`))
  const directOwnerGroups = ownerGroups.every(member => {
    const dimension = owner.dimensions[member.split('.')[1]]
    return is(dimension?.sql, Column) && dimension.sql.table === ownerTable && !dimension.correlatesOn &&
      !query.timeDimensions?.some(time => time.dimension === member)
  })
  // Removing a CTE on the nullable side can move its row filters from inside
  // the joined relation into WHERE and discard a preserved output group.
  if (preAggregation && joins.some(join => join.target.cube === owner && join.joinType !== 'inner')) {
    const ownerDimension = (member: string) => {
      const [cube, field] = member.split('.')
      return cube === owner.name && Boolean(owner.dimensions[field])
    }
    // A bare owner column can travel with the matched key. An unmatched
    // owner contributes a NULL group and no record to either formula input.
    if (!comparesSQLiteKey && !directOwnerGroups) return
    keepFilteredKeys ||= Boolean(filters.some(({ member }) => ownerDimension(member)) ||
        query.timeDimensions?.some(time => time.dateRange && ownerDimension(time.dimension)))
  }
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
    // COUNT(*) will use a non-null owner key so a missing match counts zero.
    if (isCountStar(measure)) {
      hasRecordMeasure = true
      needsOwnerRows = true
      continue
    }
    const value = typeof measure.sql === 'function' ? measure.sql(context) : measure.sql
    if (!is(value, Column) || value.table !== ownerTable) return
    if (measure.filters?.some(filter => !filterReadsOnly(filter(context), [ownerTable]))) return
    hasRecordMeasure = true
    needsOwnerRows ||= measure.type !== 'countDistinct' && measure.type !== 'countDistinctApprox'
  }

  if (!hasRecordMeasure || (!preAggregation && !needsOwnerRows)) return
  if (keys === 'invalidComposite') {
    if (needsOwnerRows || keepFilteredKeys) {
      return { type: 'invalidKey', diagnostic: incompleteRecordKey(owner, query.measures) }
    }
    return
  }
  const intermediates = preAggregation?.intermediateJoins ?? []
  if (preAggregation && keepFilteredKeys && (
    preAggregation.joinKeys.length !== keys.length ||
    !keys.every(({ column }) => preAggregation.joinKeys.some(join => join.targetColumnObj === column)) ||
    (ownerGroups.length && (!directOwnerGroups || comparesSQLiteKey || comparesOwner)) || intermediates.length > 0
  )) {
    if (comparesSQLiteKey) {
      return {
        type: 'invalidKey',
        diagnostic: {
          key: 'server.errors.aggregateJoinCollation',
          params: { cubeName: owner.name },
          members: query.measures
        }
      }
    }
    return
  }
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
  return { type: 'joinBack', keys, keepFilteredKeys }
}

function incompleteRecordKey(owner: Cube, members: string[]): ValidationDiagnostic {
  return {
    key: 'server.errors.incompleteRecordKey',
    params: { cubeName: owner.name },
    members
  }
}

/** The legacy aggregate scan uses key dimensions even for arbitrary measure SQL. */
export function incompleteLegacyRecordKey(
  owner: Cube,
  context: QueryContext,
  engine: OptimiserEngineType | undefined,
  members: string[]
): ValidationDiagnostic | undefined {
  const { from } = resolveCubeBase(owner, context)
  if (is(from, Table) && recordKeys(owner, from, engine) === 'invalidComposite') {
    return incompleteRecordKey(owner, members)
  }
}

function recordKeys(
  owner: Cube, table: Table, engine: OptimiserEngineType | undefined, allowHidden = false
): ColumnRef[] | 'invalidComposite' | undefined {
  const dimensions = Object.entries(owner.dimensions).filter(([, dimension]) => dimension.primaryKey)
  const declared = getDeclaredPrimaryKey(table)
  if (!declared.length) return
  const usable = getNonNullablePrimaryKey(table, engine)
  if (declared.length === 1 && !isSupportedKey(usable[0])) return
  if (declared.length === 1 && !dimensions.length) return allowHidden ? [{ column: declared[0] }] : undefined

  const aliases = new Map<Column, string>()
  for (const [name, dimension] of dimensions) {
    const column = dimension.sql
    if (!is(column, Column) || !declared.includes(column)) return
    aliases.set(column, `${owner.name}.${name}`)
  }
  if (aliases.size < declared.length) return 'invalidComposite'
  if (aliases.size !== dimensions.length || !usable.length) return
  return Array.from(aliases, ([column, alias]) => ({ column, alias }))
}

function isSupportedKey(column: Column | undefined): boolean {
  return !!column && (isNumericKey(column) || column.dataType === 'string')
}

function isNumericKey(column: Column): boolean {
  return column.dataType === 'number' || column.dataType === 'bigint'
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
