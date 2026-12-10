import type { OwnerAggregateInput } from './aggregate-source.js'
import { Column, Table, getTableName, is } from 'drizzle-orm'
import { SQLiteTable } from 'drizzle-orm/sqlite-core'
import { resolveCubeBase } from '../cube-utils.js'
import { flattenFilters } from '../filter-cache.js'
import { measureDependencies } from '../measure-classification.js'
import { filterReadsOnly } from '../physical-plan/processors/joins-processor.js'
import type { Cube, Measure, QueryContext, RelatedAggregates } from '../types/index.js'
import type { OptimiserEngineType } from './optimiser.js'
import { getNonNullablePrimaryKey, isRecordKey } from './table-primary-key.js'
import { sqliteKeyCanMatchSeveralRows } from './sqlite-join-keys.js'
import type { ValidationDiagnostic } from '../validation-diagnostic.js'
import { multipliesRows } from './existence-joins.js'
import { deduplicationRowSource } from './planner-utils.js'
import type { CTEPreAggregate, JoinRef, QueryNode } from './types.js'
import { orientJoinKeys } from './cte-planner-helpers.js'

function integral(column: Column) {
  return /^(?:(?:tiny|small|medium|big)?int(?:eger)?|(?:small|big)?serial)(?: unsigned)?$/i.test(column.getSQLType())
}

const supportedMeasures = new Set<Measure['type']>(['sum', 'avg', 'min', 'max', 'count', 'countDistinct'])

function owner(members: string[], cube: Cube | undefined, table: Table | undefined, engine: OptimiserEngineType | undefined) {
  if (!cube || !table) return
  const declaredKeys = getNonNullablePrimaryKey(table, engine)
  const keyDimensions = Object.values(cube.dimensions).filter(dimension => dimension.primaryKey)
  if (!declaredKeys.length || keyDimensions.length !== declaredKeys.length ||
    declaredKeys.some(column => !(integral(column) || column.dataType === 'string') ||
      !keyDimensions.some(dimension => dimension.sql === column))) return
  const measures: RelatedAggregates['child']['measures'] = []
  for (const member of members) {
    const measure = cube.measures[member.split('.')[1]]
    if (!measure || !supportedMeasures.has(measure.type) || measure.filters?.length || measure.rollingWindow) return
    const value = measure.sql
    if (!is(value, Column) || value.table !== table) return
    if (!integral(value) && !/^(?:real|double(?: precision)?|float(?:4|8)?|numeric|decimal)(?:\(|$)/i.test(value.getSQLType())) return
    measures.push({ member, measure, value })
  }
  return { keys: declaredKeys, measures }
}

/** Use original joins and row predicates when aggregates have two distinct record owners. */
export function planRelatedAggregates({ primaryCube, joins, preAggregations, cubes, query, context, engine }: OwnerAggregateInput): RelatedAggregates | undefined {
  if (query.ungrouped || query.timeDimensions?.length || !query.measures?.length || !preAggregations.length ||
      joins.some(join => join.joinType === 'right' || join.joinType === 'full' || join.junctionTable)) return
  const membersByOwner = new Map<string, string[]>()
  for (const member of query.measures) {
    const [name] = member.split('.')
    const members = membersByOwner.get(name) ?? []
    members.push(member)
    membersByOwner.set(name, members)
  }
  if (membersByOwner.size !== 2) return
  const [[firstName, firstMembers], [secondName, secondMembers]] = membersByOwner
  const link = joins.find(join => join.joinType === 'inner' && join.sourceCubeName &&
    membersByOwner.has(join.sourceCubeName) && membersByOwner.has(join.target.name))
  if (!link || link.joinDef.relationship !== 'belongsTo') return
  const edges = link.joinDef.on
  if (!edges.length || edges.some(edge => edge.as || !(integral(edge.source) && integral(edge.target) ||
    edge.source.dataType === 'string' && edge.target.dataType === 'string'))) return

  // Replacing CTEs can change the matching rows if a CTE absorbs another
  // relation or applies its own propagated filters, or if the join is optional.
  if (preAggregations.some(cte => !membersByOwner.has(cte.cube.name) || cte.cteReason !== 'fanOutPrevention' ||
      cte.intermediateJoins?.length || cte.propagatingFilters?.length ||
      !joins.some(join => join.target.name === cte.cube.name && join.joinType === 'inner' &&
        join.joinDef.on.every(key => !key.as)))) return
  if (flattenFilters(query.filters ?? []).some(({ member }) => {
    const [cube, field] = member.split('.')
    return cubes.get(cube)?.measures[field] !== undefined
  })) return

  const tables = new Map<string, Table>()
  const tableNames = new Set<string>()
  for (const cube of [primaryCube, ...joins.map(join => join.target.cube)]) {
    const base = resolveCubeBase(cube, context)
    if (!is(base.from, Table) || base.joins?.length || (base.where && !filterReadsOnly(base.where, [base.from]))) return
    const name = getTableName(base.from).toLowerCase()
    if (tableNames.has(name)) return
    tableNames.add(name)
    tables.set(cube.name, base.from)
  }

  const first = owner(firstMembers, cubes.get(firstName), tables.get(firstName), engine)
  const second = owner(secondMembers, cubes.get(secondName), tables.get(secondName), engine)
  if (!first || !second) return
  const coversKey = (keys: readonly Column[], columns: readonly (Column | undefined)[]) =>
    keys.length === columns.length && keys.every(key => columns.includes(key))
  const targetColumns = edges.map(edge => edge.target)
  const [child, parent] = coversKey(first.keys, targetColumns) ? [second, first] : [first, second]
  if (!coversKey(parent.keys, targetColumns) || edges.some(edge => edge.source.table !== child.keys[0].table)) return
  if (preAggregations.some(cte => {
    const { keys } = cte.cube.name === firstName ? first : second
    if (!coversKey(keys, cte.joinKeys.map(key => key.targetColumnObj))) return true
    // Reversing a SQLite text comparison can change which rows qualify.
    const original = joins.find(join => join.target.cube === cte.cube)
    if (original?.joinDef.on.some(({ source, target }) => sqliteKeyCanMatchSeveralRows(source, target, true) &&
      !cte.joinKeys.some(key => key.sourceColumnObj === source && key.targetColumnObj === target))) return true
    // A downstream CTE entry can replace a different planned join. Its
    // primary FROM entry is never joined, and the same child-to-parent edge
    // can be lowered directly without changing the selected parent.
    return cte.downstreamJoinKeys?.some(downstream => downstream.targetCubeName !== primaryCube.name && (
      cte.cube.name !== link.sourceCubeName || downstream.targetCubeName !== link.target.name ||
      downstream.throughJunction || downstream.joinKeys.length !== edges.length ||
      !edges.every(edge => downstream.joinKeys.some(key => key.sourceColumnObj === edge.source && key.targetColumnObj === edge.target))
    ))
  })) return

  const groups: RelatedAggregates['groups'] = []
  const dimensions = query.dimensions ?? []
  if (new Set(dimensions).size !== dimensions.length) return
  for (const member of dimensions) {
    const [cube, field] = member.split('.')
    const dimension = cubes.get(cube)?.dimensions[field]
    if (!dimension || dimension.correlatesOn || !tables.has(cube)) return
    if (is(dimension.sql, Column)) {
      if (dimension.sql.table !== tables.get(cube)) return
      groups.push({ member, column: dimension.sql })
    } else {
      groups.push({ member, expression: dimension.sql })
    }
  }
  return { child, parent, groups }
}

export function groupsByWitnessKey(
  dimensions: readonly string[],
  join: JoinRef,
  context: QueryContext,
  engine?: OptimiserEngineType
): boolean {
  if (join.relationship !== 'hasMany' || join.junctionTable) return false
  const base = resolveCubeBase(join.target.cube, context)
  if (!is(base.from, Table) || base.joins?.length) return false
  const keys = getNonNullablePrimaryKey(base.from, engine)
  // SQLite grouping can use a different collation from the key constraint.
  if (is(base.from, SQLiteTable) &&
    (keys.length !== 1 || !keys[0].primary || keys[0].getSQLType().toLowerCase() !== 'integer')) return false
  return keys.length > 0 && keys.every(key => dimensions.some(member => {
    const [cube, field] = member.split('.')
    const dimension = join.target.cube.dimensions[field]
    return cube === join.target.name && !dimension?.correlatesOn && dimension?.sql === key
  }))
}

const multiplicitySensitiveMeasures = new Set<Measure['type']>([
  'sum', 'count', 'avg', 'stddev', 'stddevSamp', 'variance', 'varianceSamp', 'median', 'percentile', 'p95', 'p99'
])

/** Each group identifies one parent through its integral key or the equality-joined FK. */
function groupFixesParent(join: JoinRef, cte: CTEPreAggregate | undefined, grouped: Set<Column>, context: QueryContext, engine?: OptimiserEngineType) {
  const base = resolveCubeBase(join.target.cube, context)
  if (!is(base.from, Table) || base.joins?.length || cte?.intermediateJoins?.length) return false
  const keys = getNonNullablePrimaryKey(base.from, engine)
  // Re-projecting an owner key for a downstream join adds no new CTE groups.
  if (cte?.downstreamJoinKeys?.some(edge => edge.throughJunction || edge.joinKeys.some(
    ({ sourceColumnObj }) => !sourceColumnObj || !keys.includes(sourceColumnObj)
  ))) return false
  const equalityJoin = !join.joinDef.on.some(edge => edge.as)
  const joinKeys = cte?.joinKeys ?? orientJoinKeys(join.joinDef.on, join.joinDef.relationship === 'hasMany')
  return keys.length > 0 && keys.every(key => integral(key) && (grouped.has(key) || equalityJoin && joinKeys.some(
    ({ sourceColumnObj, targetColumnObj }) => targetColumnObj === key && sourceColumnObj && integral(sourceColumnObj) && grouped.has(sourceColumnObj)
  )))
}

/** Refuse a fallback that repeats owner rows or collapses distinct parent subtotals. */
export function mixedAggregateFallbackDiagnostic(
  plan: QueryNode,
  cubes: Map<string, Cube>,
  context: QueryContext,
  engine?: OptimiserEngineType
): ValidationDiagnostic | undefined {
  if (plan.ungrouped) return
  const plannedSource = plan.source
  const legacyKeys = plannedSource.type === 'keysDeduplication' && !plannedSource.joinBack
  const source = legacyKeys ? deduplicationRowSource(plannedSource) : plannedSource
  if (source.type !== 'simpleSource' || source.relatedAggregates) return
  const cteCubes = new Set(source.ctes.map(cte => cte.cube.name))
  const dimensions = plan.dimensions.map(dimension => dimension.name)
  const retainsMultiplyingJoin = source.joins.some(join =>
    multipliesRows(join) && !cteCubes.has(join.target.name) &&
    (legacyKeys || !groupsByWitnessKey(dimensions, join, context, engine)))
  // Even without a hasMany join, one computed group can contain several
  // parents. MAX of their subtotals would discard all but the largest.
  const groupDefinitions = plan.dimensions.map(({ cube, localName }) => cube.cube.dimensions[localName])
  const correlatedGroup = [...groupDefinitions, ...plan.timeDimensions.map(({ cube, localName }) =>
    cube.cube.dimensions[localName])].some(dim => dim?.correlatesOn)
  const computedGroup = groupDefinitions.some(dim => dim && (dim.correlatesOn || !is(dim.sql, Column)))
  if (!retainsMultiplyingJoin && !computedGroup) return

  const primary = source.primaryCube.name
  const parentJoins = new Map(source.joins.filter(join => join.relationship === 'belongsTo').map(join => [join.target.name, join]))
  if (!parentJoins.size) return

  const filteredMembers = new Set(flattenFilters(plan.filters).map(({ member }) => member).filter(member => {
    const [cube, field] = member.split('.')
    return cubes.get(cube)?.measures[field] !== undefined
  }))
  // The keys CTE aggregates regular measures after the joins. A child can
  // contribute once there only when every join matches at most one parent.
  const canCombineByKey = computedGroup && legacyKeys && !correlatedGroup && !filteredMembers.size &&
    !resolveCubeBase(source.primaryCube.cube, context).joins?.length && source.joins.every(join =>
      join.relationship === 'belongsTo' && !join.junctionTable && join.joinType !== 'right' && join.joinType !== 'full' &&
      join.joinDef.on.every(edge => !edge.as) &&
      groupFixesParent(join, undefined, new Set(join.joinDef.on.map(({ source }) => source)), context, engine))
  const selectedOwners = new Set(plan.measures.map(({ cube }) => cube.name))
  const requestedMembers = new Set([...plan.measures.map(({ name }) => name), ...filteredMembers])
  const groupedColumns = new Set(groupDefinitions.flatMap(dim =>
    [dim?.sql, dim?.correlatesOn].filter((column): column is Column => is(column, Column))))
  const parentSubtotals = new Map(source.ctes.filter(cte =>
    cte.cteReason === 'fanOutPrevention' && parentJoins.has(cte.cube.name)).map(cte => [cte.cube.name, cte]))
  const owners = new Set<string>()
  const unsafeComputed = new Set<string>()
  const multiplied: string[] = []
  const related: string[] = []
  for (const member of requestedMembers) {
    const [cubeName, field] = member.split('.')
    if (!cubes.get(cubeName)?.measures[field]) continue
    let readsMultipliedPrimary = false
    let readsRelated = false
    for (const dependency of measureDependencies(cubes, [member])) {
      const [owner, measureName] = dependency.split('.')
      const measure = cubes.get(owner)?.measures[measureName]
      if (!measure) continue
      owners.add(owner)
      const parentJoin = parentJoins.get(owner)
      if (computedGroup && parentJoin && measure.type !== 'min' && measure.type !== 'max') {
        const subtotal = parentSubtotals.get(owner)
        const oneParent = groupFixesParent(parentJoin, subtotal, groupedColumns, context, engine)
        // Raw COUNT DISTINCT ignores repeated rows. A CTE count in HAVING
        // is re-summed instead. AVG of one parent's repeated value is safe.
        const safeHaving = (measure.type === 'avg' && oneParent && is(measure.sql, Column) && !measure.filters?.length) ||
          (measure.type === 'countDistinct' && !subtotal?.measures.includes(dependency))
        const deduplicatesOwner = canCombineByKey && plannedSource.joinOn.every(({ alias }) => alias?.startsWith(`${owner}.`)) &&
          keysCombineOwnerMeasures(plannedSource.joinOn.map(({ column }) => column), parentJoin, plan, context, engine)
        if ((filteredMembers.has(member) && !safeHaving) || (subtotal && !oneParent && !deduplicatesOwner)) {
          unsafeComputed.add(member)
        }
      }
      if (owner === primary && (legacyKeys || multiplicitySensitiveMeasures.has(measure.type))) {
        readsMultipliedPrimary = true
      }
      // Legacy keys SQL has no HAVING. A parent read only by HAVING may
      // remain a raw join because the CTE planner uses the selected measures.
      if (parentJoin?.sourceCubeName === primary && (filteredMembers.has(member) || !legacyKeys && parentSubtotals.has(owner))) {
        readsRelated = true
      }
    }
    if (readsMultipliedPrimary) multiplied.push(member)
    if (readsRelated) related.push(member)
  }
  // The computed-group check follows the two-owner contract of planRelatedAggregates.
  const members = new Set(selectedOwners.size === 2 || owners.size === 2 ? unsafeComputed : [])
  if (retainsMultiplyingJoin && multiplied.length && related.length) {
    for (const member of [...multiplied, ...related]) members.add(member)
  }
  if (!members.size) return
  const affected = [...members]
  return {
    key: 'server.errors.mixedAggregateGrain',
    params: { members: affected.join(', ') },
    members: affected
  }
}

function keysCombineOwnerMeasures(
  keys: readonly Column[], parent: JoinRef, plan: QueryNode, context: QueryContext, engine?: OptimiserEngineType
): boolean {
  const { from, joins } = resolveCubeBase(parent.target.cube, context)
  if (!is(from, Table) || joins?.length || !isRecordKey(from, keys, engine)) return false
  return plan.measures.every(({ cube, localName }) => {
    const measure = cube.cube.measures[localName]
    if (!measure || measure.rollingWindow) return false
    if (measure.type === 'avg') {
      return cube.name === parent.target.name && Boolean(recordAverageArgument(measure, from))
    }
    return measure.type === 'sum' || measure.type === 'count' || measure.type === 'min' || measure.type === 'max'
  })
}

export function recordAverageArgument(measure: Measure, table: Table): Column | undefined {
  const value = measure.sql
  if (measure.type === 'avg' && !measure.filters?.length && is(value, Column) && value.table === table &&
    (integral(value) || /^(?:real|double(?: precision)?|float(?:4|8)?|numeric|decimal)(?:\(|$)/i.test(value.getSQLType()))) {
    return value
  }
}
