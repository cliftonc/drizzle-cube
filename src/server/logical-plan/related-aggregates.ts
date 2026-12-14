import type { OwnerAggregateInput } from './aggregate-source.js'
import { Column, Param, SQL, StringChunk, Table, getTableName, is } from 'drizzle-orm'
import { SQLiteTable } from 'drizzle-orm/sqlite-core'
import { projectedColumnDimension, resolveCubeBase, resolveSqlExpression, sameColumn, sameTable } from '../cube-utils.js'
import { isCountStar } from '../count-measure.js'
import { flattenFilters } from '../filter-cache.js'
import { measureDependencies } from '../measure-classification.js'
import { bindsValue, filterReadsOnly } from '../predicate-inspection.js'
import type { Cube, Filter, Measure, PreAggregationCTEInfo, QueryContext, RelatedAggregateOwners, SemanticQuery } from '../types/index.js'
import type { OptimiserEngineType } from './optimiser.js'
import { getNonNullablePrimaryKey, isRecordKey } from './table-primary-key.js'
import { sqliteKeyCanMatchSeveralRows } from './sqlite-join-keys.js'
import { refusal } from '../validation-diagnostic.js'
import { hasDistinctRelationNames, multipliesRows } from './existence-joins.js'
import { deduplicationRowSource } from './planner-utils.js'
import type { CTEPreAggregate, JoinRef, MeasureRef, QueryNode, SimpleSource } from './types.js'
import { canGroupChildCounts } from './grouped-count.js'
import { orientJoinKeys } from './cte-planner-helpers.js'

function integral(column: Column) {
  return /^(?:(?:tiny|small|medium|big)?int(?:eger)?|(?:small|big)?serial)(?: unsigned)?$/i.test(column.getSQLType())
}

function exactEquality(left: Column, right: Column, engine?: OptimiserEngineType) {
  return integral(left) && integral(right) ||
    engine === 'postgres' && left.getSQLType() === 'uuid' && right.getSQLType() === 'uuid'
}

function directEqualityJoin(join: JoinRef) {
  return !join.junctionTable && !join.joinDef.on.some(edge => edge.as)
}

const supportedMeasures = new Set<Measure['type']>(['sum', 'avg', 'min', 'max', 'count', 'countDistinct'])

// A filter local to a counted record changes that count, not which
// records contribute to neighbouring measures.
function isPopulationCount(measure: Measure | undefined, context: QueryContext) {
  if (!measure || (measure.type !== 'count' && measure.type !== 'countDistinct')) return false
  const key = measure.sql
  if (!is(key, Column) || !key.primary) return false
  return !measure.filters?.length || (measure.type === 'countDistinct' && integral(key) &&
    measure.filters.every(filter => filterReadsOnly(filter(context), [key.table])))
}

function owner(members: string[], cube: Cube | undefined, table: Table | undefined, engine: OptimiserEngineType | undefined, context: QueryContext) {
  if (!cube || !table) return
  const declaredKeys = getNonNullablePrimaryKey(table, engine)
  const keyDimensions = Object.values(cube.dimensions).filter(dimension => dimension.primaryKey)
  if (!declaredKeys.length || keyDimensions.length !== declaredKeys.length ||
    declaredKeys.some(column => !(integral(column) || column.dataType === 'string') ||
      !keyDimensions.some(dimension => dimension.sql === column))) return
  const measures: RelatedAggregateOwners['child']['measures'] = []
  for (const member of members) {
    const measure = cube.measures[member.split('.')[1]]
    if (!measure || !supportedMeasures.has(measure.type) || measure.rollingWindow) return
    const value = measure.sql
    if (!is(value, Column) || value.table !== table) return
    if (!(measure.type === 'count' && value.dataType === 'string') && !integral(value) && !/^(?:real|double(?: precision)?|float(?:4|8)?|numeric|decimal)(?:\(|$)/i.test(value.getSQLType())) return
    if (measure.filters?.length && !isPopulationCount(measure, context)) return
    measures.push({ member, measure, value })
  }
  return { keys: declaredKeys, measures }
}

/** The parent is either the primary cube or an inner lookup from it.
 * Several primary rows may witness the same parent and child pair.
 */
function isParentChildPath(joins: JoinRef[], child: JoinRef, primary: string, lookupCount?: JoinRef) {
  if (joins.length === 1 || lookupCount) return child.sourceCubeName === primary
  const [lookup] = joins
  return joins.length === 2 && lookup.sourceCubeName === primary && lookup.target.name === child.sourceCubeName &&
    lookup.relationship === 'belongsTo' && lookup.joinType === 'inner' && directEqualityJoin(lookup)
}

function measureFilterMembers(filters: Filter[], cubes: Map<string, Cube>) {
  return new Set(flattenFilters(filters).map(({ member }) => member).filter(member => {
    const [cube, field] = member.split('.')
    return cubes.get(cube)?.measures[field] !== undefined
  }))
}

function relatedMembers(members: string[], having: Set<string>) {
  const membersByOwner = new Map<string, string[]>()
  for (const member of new Set([...members, ...having])) {
    const [name] = member.split('.')
    const members = membersByOwner.get(name) ?? []
    members.push(member)
    membersByOwner.set(name, members)
  }
  return membersByOwner
}

/** A propagated predicate is already applied by the original join only
 * when it follows that same edge from the same parent.
 */
function canReadJoinedRows(cte: PreAggregationCTEInfo, link: JoinRef) {
  const child = link.relationship === 'hasMany' && cte.cube.name === link.target.name
  if (cte.cteReason !== (child ? 'hasMany' : 'fanOutPrevention') || cte.intermediateJoins?.length) return false
  const edges = link.joinDef.on
  return !cte.propagatingFilters?.some(filter =>
    !child || filter.sourceCube.name !== link.sourceCubeName || filter.joinConditions.length !== edges.length ||
    filter.joinConditions.some(key => !edges.some(edge => key.source === edge.source && key.target === edge.target)))
}

function relatedLink(
  { joins, primaryCube, preAggregations }: OwnerAggregateInput,
  membersByOwner: Map<string, string[]>,
  having: Set<string>,
  lookupCount?: JoinRef
) {
  // A filtered child subtotal cannot distinguish missing children from
  // children removed by WHERE. Averages and distinct values also need the
  // individual records, whether or not a HAVING clause uses them.
  const link = joins.find(join => join.sourceCubeName && membersByOwner.has(join.sourceCubeName) &&
    membersByOwner.has(join.target.name) && (join.relationship === 'hasMany'
      ? isParentChildPath(joins, join, primaryCube.name, lookupCount)
      : !having.size && join.joinType === 'inner' && join.joinDef.relationship === 'belongsTo'))
  if (!link?.sourceCubeName) return
  const edges = link.joinDef.on
  if (!edges.length || edges.some(edge => edge.as || !(integral(edge.source) && integral(edge.target) ||
    edge.source.dataType === 'string' && edge.target.dataType === 'string'))) return

  if (preAggregations.some(cte => !(membersByOwner.has(cte.cube.name) || cte.cube.name === lookupCount?.target.name) ||
      !canReadJoinedRows(cte, link) ||
      !joins.some(join => join.target.name === cte.cube.name && (join === link || join.joinType === 'inner') &&
        directEqualityJoin(join)))) return
  return link
}

// A distinct count of an inner lookup's key depends only on the parent.
// It needs no third partition and cannot multiply either input.
function distinctLookup(input: OwnerAggregateInput, members: Map<string, string[]>) {
  const { primaryCube, joins, context, engine } = input
  if (joins.length !== 2 || !joins.some(join => join.relationship === 'hasMany')) return
  const lookup = joins.find(join => join.relationship === 'belongsTo')
  if (!lookup || lookup.sourceCubeName !== primaryCube.name || lookup.joinType !== 'inner' ||
      !directEqualityJoin(lookup) || lookup.joinDef.on.length !== 1) return
  const cube = lookup.target.cube
  const table = resolveCubeBase(cube, context).from
  if (!is(table, Table)) return
  const count = owner(members.get(cube.name) ?? [], cube, table, engine, context)
  if (!count || count.keys.length !== 1 || !integral(count.keys[0]) ||
      !joinFixesOtherRole(lookup, false, count.keys[0].table, () => false, engine) ||
      !count.measures.every(({ measure, value }) => measure.type === 'countDistinct' && !measure.filters?.length && value === count.keys[0])) return
  return { lookup, measures: count.measures }
}

/** A filtered LEFT JOIN subtotal retains unmatched parents. This is intentional
 * for parent counts beside additive child totals. Otherwise the filter must
 * run on the joined rows, before the planner reduces records or applies HAVING.
 */
function childFilterNeedsRows(
  query: SemanticQuery | QueryNode, parent: Cube, child: Cube, joins: JoinRef[], having: Set<string>, context: QueryContext
) {
  const prefix = child.name + '.'
  const filtered = flattenFilters(query.filters ?? []).some(({ member }) =>
    member.startsWith(prefix) && !having.has(member)) ||
    query.timeDimensions?.some(time => time.dateRange && ('dimension' in time ? time.dimension : time.name).startsWith(prefix))
  if (!filtered) return false
  if (joins.length !== 1 || joins[0].joinType !== 'left' || having.size) return true

  return !query.measures?.every(member => {
    const [name, field] = (typeof member === 'string' ? member : member.name).split('.')
    if (name === child.name) return ['sum', 'count'].includes(child.measures[field]?.type)
    return name === parent.name && isPopulationCount(parent.measures[field], context)
  })
}

/** Use original joins and row predicates when aggregates have two distinct record owners. */
export function planRelatedAggregates(input: OwnerAggregateInput): RelatedAggregateOwners | undefined {
  const { primaryCube, joins, preAggregations, cubes, query, context, engine } = input
  if (query.ungrouped || !query.measures?.length || !preAggregations.length ||
      joins.some(join => join.joinType === 'right' || join.joinType === 'full' || join.junctionTable)) return
  const having = measureFilterMembers(query.filters ?? [], cubes)
  const membersByOwner = relatedMembers(query.measures, having)
  const distinct = membersByOwner.size === 3 && !having.size ? distinctLookup(input, membersByOwner) : undefined
  if (distinct) membersByOwner.delete(distinct.lookup.target.name)
  if (membersByOwner.size !== 2) return
  const link = relatedLink(input, membersByOwner, having, distinct?.lookup)
  if (!link?.sourceCubeName) return
  const edges = link.joinDef.on
  const [[firstName, firstMembers], [secondName, secondMembers]] = membersByOwner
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

  const first = owner(firstMembers, cubes.get(firstName), tables.get(firstName), engine, context)
  const second = owner(secondMembers, cubes.get(secondName), tables.get(secondName), engine, context)
  if (!first || !second) return
  // Keep the ordinary additive child CTE when it has one subtotal per
  // parent and no child predicate can remove a parent from the group.
  if (link.relationship === 'hasMany' && joins.length === 1 && !having.size &&
      edges.every(edge => integral(edge.source) && integral(edge.target)) &&
      !childFilterNeedsRows(query, primaryCube, link.target.cube, joins, having, context) &&
      (firstName === link.target.name ? first : second).measures.every(({ measure }) =>
        measure.type === 'sum' || measure.type === 'count')) return
  const coversKey = (keys: readonly Column[], columns: readonly (Column | undefined)[]) =>
    keys.length === columns.length && keys.every(key => columns.includes(key))
  const declaredFromParent = link.joinDef.relationship === 'hasMany'
  const targetColumns = edges.map(edge => declaredFromParent ? edge.source : edge.target)
  const [child, parent] = coversKey(first.keys, targetColumns) ? [second, first] : [first, second]
  if (!coversKey(parent.keys, targetColumns) || edges.some(edge =>
    (declaredFromParent ? edge.target : edge.source).table !== child.keys[0].table)) return
  if (link.relationship === 'hasMany') {
    if (parent.keys[0].table !== tables.get(link.sourceCubeName)) return
    if (distinct) parent.measures.push(...distinct.measures)
  } else if (preAggregations.some(cte => {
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

  const dimensions = [
    ...[...new Set(query.dimensions)].map(dimension => ({ dimension, granularity: undefined })),
    ...(query.timeDimensions ?? [])
  ]
  if (new Set(dimensions.map(group => group.dimension)).size !== dimensions.length) return
  for (const { dimension: member, granularity } of dimensions) {
    const [cube, field] = member.split('.')
    const dimension = cubes.get(cube)?.dimensions[field]
    if (!dimension || dimension.correlatesOn || !tables.has(cube)) return
    if (is(dimension.sql, Column) && dimension.sql.table !== tables.get(cube)) return
    // Only bucket dates from the two record owners on this route.
    if (granularity && !membersByOwner.has(cube)) return
  }
  return { child, parent }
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
  return groupsRecord(base.from, key => dimensions.some(member => {
    const [cube, field] = member.split('.')
    const dimension = join.target.cube.dimensions[field]
    return cube === join.target.name && !dimension?.correlatesOn && sameColumn(dimension?.sql, key)
  }), engine)
}

const multiplicitySensitiveMeasures = new Set<Measure['type']>([
  'sum', 'count', 'avg', 'stddev', 'stddevSamp', 'variance', 'varianceSamp', 'median', 'percentile', 'p95', 'p99'
])

/** The keys query has no HAVING. Any measure filter needs the ordinary
 * aggregate path, including filters on a regular input or a third cube.
 */
export function canExecuteKeysDeduplication(
  members: string[], filters: Filter[], parent: Cube, cubes: Map<string, Cube>
): boolean {
  return members.length > 0 && members.every(member => {
    const [cube, name] = member.split('.')
    const measure = cubes.get(cube)?.measures[name]
    return measure && (['sum', 'count', 'number', 'min', 'max'].includes(measure.type) ||
      (cube === parent.name && measure.type === 'avg'))
  }) && !flattenFilters(filters).some(({ member }) => {
    const [cube, field] = member.split('.')
    return cubes.get(cube)?.measures[field]
  })
}

/** A distinct argument already projected as a CTE grouping key can be counted in the final group. */
export function distinctSubtotalKey(measure: Measure, cte: Partial<Pick<PreAggregationCTEInfo, 'joinKeys' | 'downstreamJoinKeys'>>) {
  const column = measure.sql
  if (measure.type !== 'countDistinct' || measure.filters?.length || measure.rollingWindow ||
      !is(column, Column) || !integral(column)) return
  return cte.joinKeys?.find(key => sameColumn(key.targetColumnObj, column))?.targetColumn ??
    cte.downstreamJoinKeys?.flatMap(edge => edge.joinKeys).find(key => sameColumn(key.sourceColumnObj, column))?.sourceColumn
}

function groupsRecord(table: Table, grouped: (column: Column) => boolean, engine?: OptimiserEngineType) {
  const keys = getNonNullablePrimaryKey(table, engine)
  return isRecordKey(table, keys, engine) && keys.every(grouped)
}

/** A limited raw predicate can act as a conjunct if its enclosing parentheses are intact. */
function enclosedPredicate(chunks: readonly unknown[]): boolean {
  let depth = 0
  for (const [index, chunk] of chunks.entries()) {
    if (is(chunk, Column) || is(chunk, Param) && bindsValue(chunk)) {
      if (!depth) return false
      continue
    }
    if (!is(chunk, StringChunk)) return false
    const text = chunk.value.join('').trim()
    if (!/^(?:[\s()=<>!+.\d]|\b(?:and|or|is|not|null|true|false)\b)*$/i.test(text)) return false
    for (let offset = 0; offset < text.length; offset++) {
      const character = text[offset]
      if (character === '(') depth++
      else if (depth === 0) return false
      else if (character === ')' && --depth === 0) {
        return index === chunks.length - 1 && offset === text.length - 1
      }
    }
  }
  return false
}

/** Collect bare column equalities that the join condition requires. */
function requiredEqualities(condition: SQL, enclosed = false): [Column, Column][] | undefined {
  const chunks = condition.queryChunks.filter(chunk => !is(chunk, StringChunk) || chunk.value.join('').trim())
  const text = (chunk: unknown) => is(chunk, StringChunk) ? chunk.value.join('').trim().toLowerCase() : ''
  const [first, second, third] = chunks
  if (chunks.length === 3 && text(second) === '=' && is(first, Column) && is(third, Column)) return [[first, third]]
  if (chunks.length === 3 && text(first) === '(' && text(third) === ')' && is(second, SQL)) return requiredEqualities(second, true)
  if (chunks.length === 3 && is(first, Column) && /^(?:=|<>|!=|[<>]=?)$/.test(text(second)) &&
      (is(third, Param) && bindsValue(third) ||
        /^[+-]?\d+(?:\.\d+)?$/.test(text(third)))) return []
  if (chunks.length === 1 && /^(?:true|false|[01])$/.test(text(first))) return []
  // A nested SQL fragment is interpolated without parentheses. An opaque
  // conjunct can change precedence, so it invalidates the whole proof.
  if (chunks.length % 2 && chunks.every((chunk, index) => index % 2
    ? text(chunk) === 'and' || enclosed && text(chunk) === 'or' : is(chunk, SQL))) {
    const equalities: [Column, Column][] = []
    const disjunction = chunks.some(chunk => text(chunk) === 'or')
    for (const chunk of chunks) {
      if (!is(chunk, SQL)) continue
      const required = requiredEqualities(chunk)
      if (!required) return
      if (!disjunction) equalities.push(...required)
    }
    return equalities
  }
  if (text(first).startsWith('(') && enclosedPredicate(chunks)) return []
}

function joinFixesRecord(table: Table, on: SQL, engine?: OptimiserEngineType) {
  const equalities = requiredEqualities(on)?.filter(([left, right]) => exactEquality(left, right, engine)) ?? []
  return groupsRecord(table, key => equalities.some(([left, right]) =>
    sameColumn(left, key) && !sameTable(right.table, table) ||
    sameColumn(right, key) && !sameTable(left.table, table)
  ), engine)
}

/** Each internal join can contribute at most one row per input record. */
function joinsKeepBaseGrain(joins: NonNullable<ReturnType<Cube['sql']>['joins']>, engine?: OptimiserEngineType) {
  return joins.every(({ table, on, type }) =>
    is(table, Table) && type !== 'right' && type !== 'full' && joinFixesRecord(table, on, engine))
}

/** The legacy scan must preserve both the parent subtotal and regular measure inputs. */
export function subtotalRequiresCte(
  cte: CTEPreAggregate, source: SimpleSource, query: SemanticQuery, regular: readonly MeasureRef[],
  context: QueryContext, engine?: OptimiserEngineType
): boolean {
  const cube = cte.cube.cube
  const { from, joins } = resolveCubeBase(cube, context)
  if (!joins?.length || joinsKeepBaseGrain(joins, engine)) return false
  // The keys route evaluates regular measures after joining every internal row.
  if (regular.some(({ cube, localName }) => {
    const measure = cube.cube.measures[localName]
    return measure && (multiplicitySensitiveMeasures.has(measure.type) || measure.type === 'number')
  })) return true
  if (cte.joinKeys.some(key => !sameTable(key.targetColumnObj?.table, from))) return true
  // The keys query uses the original joins, even where the CTE planner omitted exports.
  if (source.joins.some(join => join.sourceCubeName === cube.name &&
    [...join.joinDef.on, ...(join.joinDef.through?.sourceKey ?? [])].some(({ source, target }) =>
      joins.some(({ table }) => sameTable(table, source.table) || sameTable(table, target.table))))) return true
  const groups = [...(query.dimensions ?? []), ...(query.timeDimensions ?? []).filter(time => time.granularity).map(time => time.dimension)]
  return groups.some(member => {
    const [role, name] = member.split('.')
    const dimension = cube.dimensions[name]
    if (role !== cube.name || !dimension) return false
    const expression = resolveSqlExpression(dimension.sql, context)
    return is(expression, Column) ? !sameTable(expression.table, from) : !filterReadsOnly(expression, [from])
  })
}

/** The grouping inside the CTE must preserve every value the outer joins can distinguish. */
function subtotalCanMergeJoinValues(
  cte: CTEPreAggregate, plan: QueryNode, source: SimpleSource, engine?: OptimiserEngineType
): boolean {
  const members = plan.dimensions.map(({ name }) => name).filter(name =>
    !plan.timeDimensions.some(time => time.name === name))
  const cteGroupsBy = (column: Column) =>
    cte.joinKeys.some(key => sameColumn(key.targetColumnObj, column)) ||
    Boolean(cte.downstreamJoinKeys?.some(edge => edge.joinKeys.some(key => sameColumn(key.sourceColumnObj, column)))) ||
    Boolean(projectedColumnDimension(cte.cube.cube, column, members))
  const mergesJoinValues = (groupedKey?: Column, joinedKey?: Column, groupedKeyOnLeft = false) => {
    if (!groupedKey || !joinedKey) return false
    // A case-insensitive CTE key can group values that the join distinguishes.
    // The schema objects do not carry the deployed column collations.
    const comparisonCanDistinguishGroupedValues = engine === 'sqlite'
      ? sqliteKeyCanMatchSeveralRows(joinedKey, groupedKey, !groupedKeyOnLeft)
      : (engine === 'mysql' || engine === 'singlestore') &&
        /^(?:(?:national|long)\s+)?(?:char(?:acter)?|varchar|nchar|nvarchar|enum|set|(?:tiny|medium|long)?text)\b/i
          .test(groupedKey.getSQLType().trimStart())
    return comparisonCanDistinguishGroupedValues && !groupsRecord(groupedKey.table, cteGroupsBy, engine)
  }
  if (cte.joinKeys.some(key => mergesJoinValues(key.targetColumnObj, key.sourceColumnObj))) return true
  if (cte.downstreamJoinKeys?.some(edge => edge.targetCubeName !== source.primaryCube.name &&
    (edge.throughJunction || !source.ctes.some(consumer => consumer.cube.name === edge.targetCubeName)) &&
    edge.joinKeys.some(key => mergesJoinValues(key.sourceColumnObj, key.targetColumnObj, !edge.throughJunction)))) return true
  // A measured downstream cube also joins through the upstream subtotal when
  // its source key was projected as a dimension, without a downstream entry.
  return source.ctes.some(consumer => consumer !== cte && consumer.joinKeys.some(key =>
    key.sourceCubeName === cte.cube.name && key.sourceColumnObj &&
    (!cteGroupsBy(key.sourceColumnObj) || mergesJoinValues(key.sourceColumnObj, key.targetColumnObj, true))))
}

/** Can a downstream group select several internal slices for one input row? */
function downstreamMayRepeatSubtotal(
  cte: CTEPreAggregate, source: SimpleSource, grouped: (role: string, column: Column) => boolean,
  context: QueryContext, engine?: OptimiserEngineType
): boolean {
  const base = resolveCubeBase(cte.cube.cube, context)
  return Boolean(cte.downstreamJoinKeys?.some(edge => {
    if (edge.targetCubeName === source.primaryCube.name) return false
    const slices = base.joins?.length
      ? edge.joinKeys.filter(key => key.sourceColumnObj && !sameTable(key.sourceColumnObj.table, base.from)) : []
    const target = source.joins.find(join => join.target.name === edge.targetCubeName)?.target.cube
    const targetBase = target && resolveCubeBase(target, context)
    const canMatchMultiple = !edge.throughJunction && edge.joinKeys.some(({ sourceColumnObj, targetColumnObj }) =>
      sourceColumnObj && targetColumnObj && engine === 'sqlite' &&
      sqliteKeyCanMatchSeveralRows(sourceColumnObj, targetColumnObj, true))
    if (!slices.length && !canMatchMultiple) return false
    if (edge.throughJunction || !targetBase || !is(targetBase.from, Table) || targetBase.joins?.length) return true
    if (base.joins?.length && joinsKeepBaseGrain(base.joins, engine) &&
        groupsRecord(targetBase.from, column => edge.joinKeys.some(({ sourceColumnObj, targetColumnObj, customPredicate }) =>
          sourceColumnObj && targetColumnObj && !customPredicate && sameColumn(targetColumnObj, column) &&
          exactEquality(sourceColumnObj, targetColumnObj, engine)), engine)) return false
    if (!groupsRecord(targetBase.from, column => grouped(edge.targetCubeName, column), engine)) return true
    return slices.some(({ sourceColumnObj: column, targetColumnObj: compared }) => column && !(
      groupsRecord(column.table, key => grouped(cte.cube.name, key), engine) ||
      (compared && (integral(column) && integral(compared) ||
        engine === 'sqlite' && !sqliteKeyCanMatchSeveralRows(column, compared, false)))
    ))
  }))
}

/** Each group identifies one parent through its integral key or the equality-joined FK. */
function groupFixesParent(
  join: JoinRef, cte: CTEPreAggregate | undefined, grouped: (cube: string | undefined, column: Column) => boolean,
  context: QueryContext, engine?: OptimiserEngineType, fixedChild?: { role: string; table: Table }
) {
  const base = resolveCubeBase(join.target.cube, context)
  if (!is(base.from, Table) || (!cte && base.joins?.length) || cte?.intermediateJoins?.length) return false
  const keys = getNonNullablePrimaryKey(base.from, engine)
  const directRecordKey = isRecordKey(base.from, keys, engine)
  if (cte?.downstreamJoinKeys?.some(edge => edge.throughJunction)) return false
  const equalityJoin = join.joinType !== 'right' && join.joinType !== 'full' && !join.joinDef.on.some(edge => edge.as)
  const joinKeys = cte?.joinKeys ?? orientJoinKeys(join.joinDef.on, join.joinDef.relationship === 'hasMany')
  const fixedByJoin = (key: Column) => equalityJoin &&
    joinKeys.some(({ sourceColumnObj: fk, targetColumnObj, sourceCubeName = join.sourceCubeName, customPredicate }) =>
      !customPredicate && fk && sameColumn(targetColumnObj, key) &&
      exactEquality(key, fk, engine) &&
      (grouped(sourceCubeName, fk) || (sameTable(fixedChild?.table, fk.table) && fixedChild?.role === sourceCubeName)))
  if (!keys.length || !keys.every(key => grouped(join.target.name, key) && (integral(key) || directRecordKey) || fixedByJoin(key))) return false
  // An internal join can split one base record into a subtotal per joined key.
  const fixed = (column: Column | undefined) => column && (
    sameTable(column.table, base.from) || grouped(join.target.name, column) ||
    fixedByJoin(column) || groupsRecord(column.table, key => grouped(join.target.name, key), engine)
  )
  return !cte || (cte.joinKeys.every(({ targetColumnObj }) => fixed(targetColumnObj)) &&
    !cte.downstreamJoinKeys?.some(edge => edge.joinKeys.some(({ sourceColumnObj }) => !fixed(sourceColumnObj))))
}

/** A cross-owner OR can make the child population different for each primary row. */
function splitsSubtotal(filter: Filter, owner: string): boolean {
  if ('member' in filter) return false
  if (filter.or) {
    const sides = new Set(flattenFilters(filter.or).map(({ member }) => member.split('.')[0] === owner))
    return sides.size > 1
  }
  return filter.and?.some(child => splitsSubtotal(child, owner)) ?? false
}

// A SQLite aggregate result loses the argument's collation. Only an
// INTEGER PRIMARY KEY rules out stored text regardless of column affinity.
function canMergeExtrema(measure: Measure, engine?: OptimiserEngineType) {
  return (measure.type === 'min' || measure.type === 'max') &&
    (engine !== 'sqlite' || (is(measure.sql, Column) && isRecordKey(measure.sql.table, [measure.sql], engine)))
}

// The lookup comparison can match multiple separately grouped child keys.
// PostgreSQL may use a nondeterministic collation on either side of a text
// join. SQLite INTEGER affinity can also store text outside a rowid key.
function needsPrimaryRank(cte: CTEPreAggregate, source: SimpleSource, engine?: OptimiserEngineType) {
  if (engine === 'postgres') {
    return source.joins.some(join => join.joinDef.on.some(({ source: left, target }) =>
      !exactEquality(left, target, engine)))
  }
  const left = cte.joinKeys[0]?.sourceColumnObj
  return engine === 'sqlite' && !(left && cte.joinKeys.length === 1 && isRecordKey(left.table, [left], engine))
}

// A primary cube can itself represent assignments. Preserve the complete
// input tuple, including every internal relation, before reducing copies.
function primaryInputRank(
  plan: QueryNode, source: SimpleSource, context: QueryContext, engine?: OptimiserEngineType
): CTEPreAggregate['subtotalRollup'] {
  // DISTINCT and extrema can read every copy. No key is needed when
  // the only multiplicity-sensitive measures belong to the child.
  if (engine === 'postgres' && !plan.measures.some(({ cube, localName }) =>
    cube.name === source.primaryCube.name && multiplicitySensitiveMeasures.has(cube.cube.measures[localName].type))) return {}
  const { from, joins = [] } = resolveCubeBase(source.primaryCube.cube, context)
  if (joins.length && engine !== 'postgres') return
  const keys: Column[] = []
  for (const table of [from, ...joins.map(join => join.table)]) {
    if (!is(table, Table)) return
    const columns = getNonNullablePrimaryKey(table, engine)
    if (!isRecordKey(table, columns, engine)) return
    keys.push(...columns)
  }
  return { primaryKeys: keys, binaryKeys: engine === 'sqlite' }
}

function canRollUpChild(plan: QueryNode, child: CTEPreAggregate) {
  return !child.intermediateJoins?.length && !child.downstreamJoinKeys?.length &&
    !plan.filters.some(filter => splitsSubtotal(filter, child.cube.name))
}

/** When a group fixes the parent record, HAVING and SELECT can both
 * read its one child subtotal even if several rows reach that parent.
 */
function hasFixedChildSubtotal(
  plan: QueryNode, source: SimpleSource, child: CTEPreAggregate, fixedParents: Set<string>,
  context: QueryContext, engine?: OptimiserEngineType
) {
  const parent = child.joinKeys[0]?.sourceCubeName
  if (!parent || !fixedParents.has(parent) || source.ctes.some(cte => cte !== child && cte.cube.name !== parent) ||
      source.joins.some(join => join.joinType === 'right' || join.joinType === 'full') ||
      [...plan.dimensions, ...plan.timeDimensions].some(dim => dim.cube.name === child.cube.name)) return false
  const rows = resolveCubeBase(child.cube.cube, context)
  return !rows.joins?.length && child.joinKeys.every(({ sourceCubeName, sourceColumnObj: left, targetColumnObj: right, customPredicate }) =>
    sourceCubeName === parent && !customPredicate && left && right && sameTable(rows.from, right.table) &&
    exactEquality(left, right, engine) && (engine !== 'sqlite' || isRecordKey(left.table, [left], engine)))
}

function canCombineChildFilter(measure: Measure, engine?: OptimiserEngineType) {
  // A filter can span several parents. Their sums and counts add up, but
  // their averages would need weighting and DISTINCT can overlap.
  return canMergeExtrema(measure, engine) ||
    ((measure.type === 'sum' || measure.type === 'count') && is(measure.sql, Column))
}

/** Match one subtotal per complete key in each output group. Every other
 * lookup must preserve primary rows, including joins traversed in reverse.
 */
function planSubtotalRollup(
  plan: QueryNode, source: SimpleSource, cte: CTEPreAggregate, context: QueryContext, engine?: OptimiserEngineType
): CTEPreAggregate['subtotalRollup'] | 'fixed' {
  if (source.ctes.length !== 1) return
  const groups = [...plan.dimensions, ...plan.timeDimensions]
  const projected = [...groups, ...plan.measures].filter(member => member.cube.name === cte.cube.name)
  if (new Set(projected.map(dim => dim.localName.toLowerCase())).size !== projected.length) return
  const rows = resolveCubeBase(cte.cube.cube, context)
  if (!is(rows.from, Table)) return
  const belongsToRows = (column: Column) => sameTable(column.table, rows.from) ||
    Boolean(rows.joins?.some(join => sameTable(column.table, join.table)))
  const matches = (left: Column, right: Column) => exactEquality(left, right, engine) ||
    engine === 'postgres' && left.getSQLType() === right.getSQLType() &&
    /^(?:text|(?:var)?char(?:\(\d+\))?)$/i.test(left.getSQLType())

  const parents = new Map<string, Table>()
  for (const join of source.joins) {
    if (!directEqualityJoin(join) || join.joinType === 'right' || join.joinType === 'full') return
    if (join.relationship === 'hasMany' && join.target.name === cte.cube.name) continue
    if (join.relationship !== 'belongsTo') return
    const base = resolveCubeBase(join.target.cube, context)
    const keys = orientJoinKeys(join.joinDef.on, join.joinDef.relationship === 'hasMany')
    if (!is(base.from, Table) || base.joins?.length || !groupsRecord(base.from, key => keys.some(({ sourceColumnObj, targetColumnObj }) =>
      sameColumn(targetColumnObj, key) && matches(sourceColumnObj, key)), engine)) return
    parents.set(join.target.name, base.from)
  }
  if (!cte.joinKeys.length || cte.joinKeys.some(({ sourceColumnObj: left, targetColumnObj: right, sourceCubeName, customPredicate }) =>
    customPredicate || !sourceCubeName || !left || !right || !sameTable(left.table, parents.get(sourceCubeName)) ||
    !belongsToRows(right) || !matches(left, right))) return

  // Ranking a subtotal cannot undo duplicates inside it. When the measure
  // counts assignments on the joined side, prove uniqueness in reverse.
  const base = rows.from
  const keepsBase = !rows.joins?.length || joinsKeepBaseGrain(rows.joins, engine)
  const measuredOnce = (column: Column) => {
    if (sameTable(column.table, base)) return keepsBase
    const [join] = rows.joins ?? []
    return rows.joins?.length === 1 && sameTable(column.table, join.table) &&
      join.type !== 'right' && join.type !== 'full' && joinFixesRecord(base, join.on, engine)
  }

  const needsPrimaryKey = needsPrimaryRank(cte, source, engine)
  // Without a further child grouping, a complete source key selects one
  // subtotal. The ordinary MAX path can read even non-additive values.
  const fixed = !needsPrimaryKey && !groups.some(dim => dim.cube.name === cte.cube.name) &&
    cte.joinKeys.every(({ sourceColumnObj, sourceCubeName }) => sourceColumnObj &&
      plan.dimensions.some(({ cube, localName }) =>
        cube.name === sourceCubeName && sameColumn(cube.cube.dimensions[localName]?.sql, sourceColumnObj)))
  const supported = plan.measures.every(({ cube, name, localName }) => {
    const measure = cube.cube.measures[localName]
    if (!measure || measure.rollingWindow) return false
    if (cube.name === source.primaryCube.name) {
      return is(measure.sql, Column) && ['count', 'countDistinct', 'sum', 'avg', 'min', 'max'].includes(measure.type)
    }
    if (!cte.measures.includes(name)) return false
    if (measure.type === 'min' || measure.type === 'max') return fixed || canMergeExtrema(measure, engine)
    if (measure.type === 'countDistinct') return fixed || Boolean(distinctSubtotalKey(measure, cte))
    if (measure.type === 'avg') return fixed && is(measure.sql, Column) && measuredOnce(measure.sql)
    if (measure.type !== 'count' && measure.type !== 'sum') return false
    // Arbitrary SQL can include DISTINCT. Its per-key results are not additive.
    if (is(measure.sql, Column)) return measuredOnce(measure.sql)
    if (fixed && !rows.joins?.length && is(measure.sql, SQL)) return true
    return keepsBase && isCountStar(measure)
  })
  if (!supported) return
  if (fixed) return 'fixed'

  return needsPrimaryKey ? primaryInputRank(plan, source, context, engine) : {}
}

/**
 * An unfiltered population count includes parents with no assignments. Count
 * them at their own source. The distinct assignment key still needs the full
 * join, including both cubes' scope and any additional equality conditions.
 */
function planMembershipCounts(
  plan: QueryNode, source: SimpleSource, context: QueryContext, engine?: OptimiserEngineType
): QueryNode | undefined {
  if (plan.measures.length !== 2 || plan.dimensions.length || plan.timeDimensions.length ||
      plan.filters.length || plan.existenceJoins?.length || source.joins.length !== 1 || source.ctes.length !== 1) return
  const [join] = source.joins
  const [cte] = source.ctes
  if (join.sourceCubeName !== source.primaryCube.name || join.relationship !== 'belongsTo' ||
      join.joinType !== 'inner' || join.joinDef.sqlJoinType || !directEqualityJoin(join) ||
      cte.cteReason !== 'fanOutPrevention' || cte.cube.name !== join.target.name ||
      cte.intermediateJoins?.length || cte.propagatingFilters?.length) return

  const parent = plan.measures.find(ref => ref.cube.name === join.target.name)
  const child = plan.measures.find(ref => ref.cube.name === source.primaryCube.name)
  if (!parent || !child) return
  const total = parent.cube.cube.measures[parent.localName]
  const distinct = child.cube.cube.measures[child.localName]
  if (total?.type !== 'count' || distinct?.type !== 'countDistinct' || total.filters?.length ||
      distinct.filters?.length || total.rollingWindow || distinct.rollingWindow) return
  const key = total.sql
  const foreignKey = distinct.sql
  if (!is(key, Column) || !is(foreignKey, Column) ||
      !join.joinDef.on.some(edge => edge.source === foreignKey && edge.target === key)) return
  const population = resolveCubeBase(join.target.cube, context)
  const assignments = resolveCubeBase(source.primaryCube.cube, context)
  if (population.from !== key.table || population.joins?.length || !isRecordKey(key.table, [key], engine) ||
      sqliteKeyCanMatchSeveralRows(foreignKey, key, true)) return
  if (!assignments.joins?.some(({ table }) => table === foreignKey.table)) return
  if (!hasDistinctRelationNames([key.table, assignments.from, ...assignments.joins.map(join => join.table)])) return

  // Each group emits one scalar row even on empty input. Apply pagination
  // only after the merge and keep the caller's measure order.
  const subqueries = plan.measures.map((ref): QueryNode => {
    const measures = [ref]
    const schema = { ...plan.schema, measures }
    const rows: SimpleSource = {
      type: 'simpleSource', schema, primaryCube: ref.cube, joins: ref === child ? [join] : [], ctes: []
    }
    return { ...plan, source: rows, schema, measures, orderBy: [], limit: undefined, offset: undefined }
  })
  return { ...plan, source: { type: 'fullKeyAggregate', schema: plan.schema, dimensions: [], subqueries } }
}

function legacyKeyOwner(plan: QueryNode, cubes: Map<string, Cube>) {
  const source = plan.source
  if (source.type !== 'keysDeduplication' || source.joinBack) return
  const name = source.joinOn[0]?.alias?.split('.')[0]
  if (!name || !source.joinOn.every(key => key.alias?.startsWith(`${name}.`))) return
  const owner = cubes.get(name)
  if (owner && canExecuteKeysDeduplication(plan.measures.map(({ name }) => name), plan.filters, owner, cubes)) return owner
}

/** A grouped primary record also fixes its foreign keys, unless the group
 * can include several unmatched parents with a NULL child.
 */
function groupedPrimaryRecord(
  source: SimpleSource, grouped: (role: string, key: Column) => boolean,
  context: QueryContext, engine?: OptimiserEngineType
) {
  const { name: role, cube } = source.primaryCube
  const { from, joins } = resolveCubeBase(cube, context)
  if (!is(from, Table) || joins?.length || source.joins.some(join =>
    join.joinType === 'right' || join.joinType === 'full')) return
  if (groupsRecord(from, key => grouped(role, key), engine)) return { role, table: from }
}

/** A join may fix some components of a key and the group the rest. */
function joinFixesOtherRole(
  join: JoinRef, reverse: boolean, table: unknown, grouped: (column: Column) => boolean, engine?: OptimiserEngineType
) {
  if (!is(table, Table)) return false
  const reversed = join.relationship !== join.joinDef.relationship
  const keys = orientJoinKeys(join.joinDef.on, reverse !== reversed)
  return groupsRecord(table, column => grouped(column) ||
    keys.some(key => sameColumn(key.targetColumnObj, column) && exactEquality(column, key.sourceColumnObj, engine)), engine)
}

/** The keys scan sums regular inputs over raw joins. Walk from the measured
 * role, even if SQL starts at its parent (e.g. Department → Staff → Work).
 * A second independent collection can copy that input before SUM.
 */
function preservesRegularRows(
  source: SimpleSource, regular: string, grouped: (role: string, key: Column) => boolean,
  context: QueryContext, engine?: OptimiserEngineType
): boolean {
  const roles = [source.primaryCube, ...source.joins.map(join => join.target)]
  const tables = new Map(roles.map(role => [role.name, resolveCubeBase(role.cube, context)]))
  if (![...tables.values()].every(({ joins = [] }) => joinsKeepBaseGrain(joins, engine))) return false
  const known = new Set([regular])
  // Joins are in parent-first order. First follow the measured row back
  // to the root, then follow its remaining lookups in the forward direction.
  for (const join of [...source.joins].reverse().concat(source.joins)) {
    const from = join.sourceCubeName
    const to = join.target.name
    if (!from || !directEqualityJoin(join)) return false
    if (known.has(from) === known.has(to)) continue
    const reverse = known.has(to)
    const next = reverse ? from : to
    const table = tables.get(next)?.from
    if (!joinFixesOtherRole(join, reverse, table, key => grouped(next, key), engine)) return false
    known.add(next)
  }
  return known.size === roles.length
}

function usesCustomParentComparison(cte: CTEPreAggregate, join: JoinRef | undefined, primary: string) {
  if (cte.cteReason !== 'fanOutPrevention') return false
  return join?.joinDef.on.some(edge => edge.as) || cte.joinKeys.some(key => key.customPredicate) ||
    cte.intermediateJoins?.some(step => step.joinDef.on.some(edge => edge.as)) ||
    cte.downstreamJoinKeys?.some(edge => edge.targetCubeName !== primary && edge.joinKeys.some(key => key.customPredicate))
}

function usesGroupedCount(plan: QueryNode, source: SimpleSource, cubes: Map<string, Cube>, cte: CTEPreAggregate) {
  return source.ctes.length === 1 && plan.dimensions.length > 0 && !plan.timeDimensions.length &&
    canGroupChildCounts({
      cte, child: cte.cube.cube, primary: source.primaryCube.name, cubes, filters: plan.filters,
      dimensions: plan.dimensions.map(({ name }) => name),
      measures: plan.measures.map(({ name }) => name),
      joins: source.joins.map(({ target, relationship }) => ({ name: target.name, relationship }))
    })
}

function unprojectedGroups(plan: QueryNode, executesKeys: boolean, cteCubes: Set<string>) {
  if (executesKeys) return []
  return plan.dimensions.filter(({ cube, localName }) =>
    cteCubes.has(cube.name) && cube.cube.dimensions[localName]?.correlatesOn).map(({ name }) => name)
}

/** Bind fixed-parent subtotals to the final grouping and refuse unsafe mixed-owner rollups. */
export function resolveAggregateFallback(
  plan: QueryNode,
  cubes: Map<string, Cube>,
  context: QueryContext,
  engine?: OptimiserEngineType
): QueryNode {
  if (plan.ungrouped) return plan
  const plannedSource = plan.source
  const legacyKeys = plannedSource.type === 'keysDeduplication' && !plannedSource.joinBack
  const source = legacyKeys ? deduplicationRowSource(plannedSource) : plannedSource
  if (source.type !== 'simpleSource' || source.relatedAggregates) return plan
  if (!engine && is(resolveCubeBase(source.primaryCube.cube, context).from, SQLiteTable)) engine = 'sqlite'
  const cteCubes = new Set(source.ctes.map(cte => cte.cube.name))
  const dimensions = plan.dimensions.map(dimension => dimension.name)
  const retainsMultiplyingJoin = source.joins.some(join =>
    multipliesRows(join) && !cteCubes.has(join.target.name) &&
    (legacyKeys || !groupsByWitnessKey(dimensions, join, context, engine)))
  const groupDefinitions = plan.dimensions.map(({ cube, localName }) => cube.cube.dimensions[localName])
  const correlatedGroup = [...groupDefinitions, ...plan.timeDimensions.map(({ cube, localName }) =>
    cube.cube.dimensions[localName])].some(dim => dim?.correlatesOn)

  const primary = source.primaryCube.name
  const parentSubtotals = new Map(source.ctes.filter(cte => cte.cteReason === 'fanOutPrevention')
    .map(cte => [cte.cube.name, cte]))
  const parentJoins = new Map(source.joins.filter(join => join.relationship === 'belongsTo' || parentSubtotals.has(join.target.name))
    .map(join => [join.target.name, join]))
  if (!parentJoins.size && !source.ctes.length && (!legacyKeys || !plannedSource.regularMeasures?.length)) return plan

  const filteredMembers = measureFilterMembers(plan.filters, cubes)
  // The keys CTE aggregates regular measures after the joins. A child can
  // contribute once there only when every join matches at most one parent.
  const keyedCube = legacyKeyOwner(plan, cubes)
  const keyOwner = keyedCube?.name
  const executesKeys = keyedCube !== undefined
  const selectedOwners = new Set(plan.measures.map(({ cube }) => cube.name))
  const requestedMembers = new Set([...plan.measures.map(({ name }) => name), ...filteredMembers])
  // The same Drizzle column can appear under two independent cube roles.
  const grouped = (role: string | undefined, column: Column) => plan.dimensions.some(({ cube }, index) => {
    const dimension = groupDefinitions[index]
    return cube.name === role && (sameColumn(dimension?.sql, column) || (!legacyKeys && sameColumn(dimension?.correlatesOn, column)))
  })
  const fixedChild = groupedPrimaryRecord(source, grouped, context, engine)
  const fixedParents = new Set<string>()
  for (const [owner, join] of parentJoins) {
    if (groupFixesParent(join, parentSubtotals.get(owner), grouped, context, engine, fixedChild)) {
      fixedParents.add(owner)
    }
  }
  // Repeating an input cannot change either extremum if the outer
  // comparison uses the same ordering as the inner aggregate.
  const canCombineByKey = executesKeys && !correlatedGroup && [...selectedOwners].every(owner =>
    owner === keyOwner || plan.measures.every(({ cube, localName }) =>
      cube.name !== owner || canMergeExtrema(cube.cube.measures[localName], engine)) ||
    preservesRegularRows(source, owner, grouped, context, engine))
  // keys-aggregation reads the original joins and can safely bypass CTE
  // comparison checks, but its own PK grouping and raw measure inputs must
  // still preserve the records. A belongsTo declaration does not make an
  // arbitrary SQLite collation or a custom predicate unique.
  const legacyKeyTable = executesKeys && engine === 'sqlite' ? resolveCubeBase(keyedCube, context).from : undefined
  const legacyKeyMergesRecords = plannedSource.type === 'keysDeduplication' && is(legacyKeyTable, SQLiteTable) &&
    !isRecordKey(legacyKeyTable, plannedSource.joinOn.map(({ column }) => column), engine)
  const downstreamMayRepeatPrimary = !executesKeys && [...parentSubtotals.values()].some(cte =>
    downstreamMayRepeatSubtotal(cte, source, grouped, context, engine))
  // A subtotal reached through a lookup may repeat within any output
  // group, however many other lookups precede it.
  const repeatedSubtotals = executesKeys ? [] : source.ctes.filter(cte => cte.cteReason === 'hasMany' &&
    cte.joinKeys.some(key => key.sourceCubeName && parentJoins.get(key.sourceCubeName)?.relationship === 'belongsTo'))
  const [repeated] = repeatedSubtotals
  const groupedCount = repeated && usesGroupedCount(plan, source, cubes, repeated)
  const rollup = repeated && !groupedCount && !legacyKeys && canRollUpChild(plan, repeated) && (
    hasFixedChildSubtotal(plan, source, repeated, fixedParents, context, engine) ? 'fixed' :
      !filteredMembers.size && selectedOwners.has(repeated.cube.name) && planSubtotalRollup(plan, source, repeated, context, engine)
  )
  const owners = new Set<string>()
  const unsafeSubtotals = new Set<string>()
  // A measured lookup can fix its own budget without fixing the primary
  // record. Child averages and distinct counts still span several records.
  const measuredLookup = [...parentJoins.keys()].some(name => selectedOwners.has(name))
  const contributingChildren = executesKeys ? [] : source.ctes.filter(cte => cte.cteReason === 'hasMany' &&
    (cte.measures.some(member => filteredMembers.has(member)) ||
      (selectedOwners.has(primary) && selectedOwners.has(cte.cube.name) &&
        (source.joins.length === 1 || (measuredLookup && cte.joinKeys.some(key => key.sourceCubeName === primary))) &&
        cte.measures.some(member => requestedMembers.has(member)))))
  for (const child of contributingChildren) {
    if (source.joins.some(join => join.target.name === child.cube.name && join.joinType === 'left') &&
        childFilterNeedsRows(plan, source.primaryCube.cube, child.cube.cube, source.joins, filteredMembers, context)) {
      for (const member of child.measures) if (requestedMembers.has(member)) unsafeSubtotals.add(member)
    }
  }
  const combinedChildren = contributingChildren.filter(cte =>
    !(cte === repeated && rollup === 'fixed') && !(fixedChild && cte.joinKeys.every(key => key.sourceCubeName === fixedChild.role)))
  const inconsistentInputs = new Set<string>()
  let hasDistinctKey = false
  let hasRepeatedMeasure = false
  const multiplied: string[] = []
  const related: string[] = []
  for (const member of requestedMembers) {
    const [cubeName, field] = member.split('.')
    const requested = cubes.get(cubeName)?.measures[field]
    if (!requested) continue
    let readsMultipliedPrimary = false
    let readsRelated = false
    for (const dependency of measureDependencies(cubes, [member])) {
      const [owner, measureName] = dependency.split('.')
      const measure = cubes.get(owner)?.measures[measureName]
      if (!measure) continue
      owners.add(owner)
      if ((filteredMembers.has(member) || (!rollup && (measure.type === 'avg' || measure.type === 'countDistinct'))) &&
          combinedChildren.some(cte => cte.measures.includes(dependency)) && !canCombineChildFilter(measure, engine)) {
        unsafeSubtotals.add(member)
      }
      // Only extrema tolerate repeated subtotals. Check a selected formula
      // through its dependencies, including opaque SQL and nested subtotals.
      if (!rollup && repeatedSubtotals.some(cte => cte.measures.includes(dependency)) &&
          !canMergeExtrema(measure, engine) && !(measure.type === 'calculated' && dependency === member)) {
        unsafeSubtotals.add(member)
      }
      const parentJoin = parentJoins.get(owner)
      if (parentJoin && measure.type !== 'min' && measure.type !== 'max') {
        const subtotal = parentSubtotals.get(owner)
        const oneParent = fixedParents.has(owner)
        // A filter can introduce a raw measure even when the parent has a CTE
        // for another member. Only a projected subtotal uses the shared rollup.
        const projected = !executesKeys && subtotal?.measures.includes(dependency) ? subtotal : undefined
        const countsKey = projected && distinctSubtotalKey(measure, projected)
        if (projected && !oneParent) {
          hasDistinctKey ||= Boolean(countsKey)
          hasRepeatedMeasure ||= multiplicitySensitiveMeasures.has(measure.type)
        }
        const safeHaving = (projected && (oneParent || countsKey)) ||
          (measure.type === 'avg' && oneParent && is(measure.sql, Column) && !measure.filters?.length) ||
          (measure.type === 'countDistinct' && !subtotal?.measures.includes(dependency))
        const deduplicatesOwner = legacyKeys && canCombineByKey && owner === keyOwner &&
          keysCombineOwnerMeasures(plannedSource.joinOn.map(({ column }) => column), parentJoin, plan, context, engine)
        if ((filteredMembers.has(member) && !safeHaving) ||
            (subtotal && !oneParent && !deduplicatesOwner && !countsKey)) {
          unsafeSubtotals.add(member)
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
    // A direct parent subtotal would be displayed as MAX but filtered by
    // SUM. Calculated members share their expression in SELECT and HAVING.
    if (requested.type !== 'calculated' && filteredMembers.has(member) &&
        unsafeSubtotals.has(member) && parentSubtotals.get(cubeName)?.measures.includes(member)) {
      inconsistentInputs.add(member)
    }
    if (readsMultipliedPrimary) multiplied.push(member)
    if (readsRelated) related.push(member)
  }
  const mixedOwners = selectedOwners.size > 1 || owners.size > 1
  const changesJoinMatches = !executesKeys && source.ctes.some(cte =>
    (mixedOwners || cte.cteReason === 'fanOutPrevention' || repeatedSubtotals.includes(cte)) &&
    (subtotalCanMergeJoinValues(cte, plan, source, engine) ||
      usesCustomParentComparison(cte, parentJoins.get(cte.cube.name), primary)))
  // A complete parent group still cannot repair an already inflated regular
  // sum. Neither plain dimensions nor a scalar query imply join uniqueness.
  const unsafeRegularRows = executesKeys && mixedOwners && !canCombineByKey
  // Key counts and repeated values must agree across the whole selection,
  // including when they are dependencies of a single calculated measure.
  const checkSubtotals = mixedOwners || (hasDistinctKey && hasRepeatedMeasure) || (repeated && !groupedCount)
  const members = checkSubtotals ? unsafeSubtotals : inconsistentInputs
  if (changesJoinMatches || (!members.size && (legacyKeyMergesRecords || unsafeRegularRows))) {
    for (const member of requestedMembers) members.add(member)
  }
  // A correlated expression refers to the original table, which has been
  // replaced by the projected CTE in the outer query.
  for (const name of unprojectedGroups(plan, executesKeys, cteCubes)) members.add(name)
  // Even a duplicate-insensitive child MIN can repeat a primary COUNT if
  // one source matches several independently grouped lookup keys.
  const repeatsLookup = !rollup && repeatedSubtotals.some(cte => needsPrimaryRank(cte, source, engine))
  if (downstreamMayRepeatPrimary || repeatsLookup) {
    for (const member of multiplied) members.add(member)
  }
  if (retainsMultiplyingJoin && multiplied.length && related.length) {
    for (const member of [...multiplied, ...related]) members.add(member)
  }
  if (members.size) {
    const counts = !legacyKeys && planMembershipCounts(plan, source, context, engine)
    if (counts) return counts
    const affected = [...members]
    throw refusal({
      key: 'server.errors.mixedAggregateGrain',
      params: { members: affected.join(', ') },
      members: affected
    })
  }
  if (rollup && rollup !== 'fixed') {
    return { ...plan, source: { ...source, ctes: [{ ...repeated, subtotalRollup: rollup }] } }
  }
  const fixedParentSubtotals = [...fixedParents].filter(owner => parentSubtotals.has(owner))
  if (rollup === 'fixed') fixedParentSubtotals.push(repeated.cube.name)
  return fixedParentSubtotals.length ? { ...plan, fixedParentSubtotals } : plan
}

function keysCombineOwnerMeasures(
  keys: readonly Column[], parent: JoinRef, plan: QueryNode, context: QueryContext, engine?: OptimiserEngineType
): boolean {
  const { from, joins } = resolveCubeBase(parent.target.cube, context)
  if (!is(from, Table) || (joins?.length && !joinsKeepBaseGrain(joins, engine)) || !isRecordKey(from, keys, engine)) return false
  return plan.measures.every(({ cube, localName }) => {
    const measure = cube.cube.measures[localName]
    if (!measure || measure.rollingWindow) return false
    if (measure.type === 'avg') {
      return cube.name === parent.target.name && !measure.filters?.length && Boolean(recordAverageArgument(measure, from))
    }
    return measure.type === 'sum' || measure.type === 'count' || measure.type === 'min' || measure.type === 'max'
  })
}

export function recordAverageArgument(measure: Measure, table: Table): Column | undefined {
  const value = measure.sql
  if (measure.type === 'avg' && is(value, Column) && value.table === table &&
    (integral(value) || /^(?:real|double(?: precision)?|float(?:4|8)?|numeric|decimal)(?:\(|$)/i.test(value.getSQLType()))) {
    return value
  }
}
