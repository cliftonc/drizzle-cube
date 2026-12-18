import { and, Column, is } from 'drizzle-orm'
import { buildSemiJoinCondition, toKeyPairs } from './semi-join.js'
import type { DatabaseAdapter } from '../adapters/base-adapter.js'
import type { DrizzleSqlBuilder } from './drizzle-sql-builder.js'
import type { CTEBuilder } from '../builders/cte-builder.js'
import type {
  Cube,
  JoinCubePlanEntry,
  PhysicalQueryPlan,
  QueryContext,
  QueryWarning,
  SemanticQuery
} from '../types/index.js'
import type {
  LogicalNode,
  QueryNode,
  SimpleSource,
  FullKeyAggregate,
  KeysDeduplication,
  MultiFactMerge,
  JoinRef
} from '../logical-plan/index.js'
import { refusal } from '../validation-diagnostic.js'
import { cubeJoinRelation } from './join-relation.js'
import { visibleRows } from './visible-rows.js'
import { measureOf, neededTotals } from './processors/merged-totals.js'
import { t } from '../../i18n/runtime.js'
import { measureDependencies } from '../measure-classification.js'
import { collectDimensionCubeNames } from '../logical-plan/cte-planner-helpers.js'
import { withOwnTableCubes } from './own-table-cubes.js'
import { buildRegularJoinCondition, expandBelongsToManyJoin, getPrimaryKeyDimensions, hasOwnComparison, resolveCubeBase } from '../cube-utils.js'
import {
  buildCTEState,
  buildModifiedSelections,
  applyJoins,
  applyRowPredicates,
  applyGroupingAndPagination,
  buildMultiFactMergeQuery,
  getCubesFromPlan
} from './processors/index.js'
import { buildRegroupedTotalsQuery, findCubesWithoutRecordKey, withTestsToAddUp } from './processors/regrouped-totals-processor.js'
import type { PhysicalBuildDependencies, PreparedRows, SelectionMap } from './processors/shared.js'

/**
 * Converts optimised logical plans into runtime physical query plans,
 * then builds executable Drizzle queries.
 */
export class DrizzlePlanBuilder {
  constructor(
    private readonly queryBuilder: DrizzleSqlBuilder,
    private readonly cteBuilder: CTEBuilder,
    private readonly databaseAdapter: DatabaseAdapter
  ) {}

  /**
   * Build runtime physical context from an optimised logical plan.
   * This is the physical-builder input for SQL generation.
   */
  derivePhysicalPlanContext(plan: QueryNode): PhysicalQueryPlan {
    const source = plan.source

    if (source.type === 'multiFactMerge') {
      return this.derivePhysicalPlanContextFromMultiFact(plan, source as MultiFactMerge)
    }
    if (source.type === 'fullKeyAggregate') {
      return this.derivePhysicalPlanContextFromFullKeyAggregate(plan, source as FullKeyAggregate)
    }

    const simpleSource = this.resolvePhysicalSimpleSource(source)

    return {
      primaryCube: simpleSource.primaryCube.cube,
      joinCubes: simpleSource.joins.map(join => this.materializeJoin(join)),
      preAggregationCTEs: simpleSource.ctes.map(cte => ({
        cube: cte.cube.cube,
        alias: cte.alias,
        cteAlias: cte.cteAlias,
        joinKeys: cte.joinKeys,
        measures: cte.measures,
        propagatingFilters: cte.propagatingFilters,
        downstreamJoinKeys: cte.downstreamJoinKeys,
        intermediateJoins: cte.intermediateJoins,
        directLink: cte.directLink,
        cteType: cte.cteType,
        cteReason: cte.cteReason
      })),
      keysDeduplication: this.resolveKeysDeduplicationMeta(source),
      existenceJoins: plan.existenceJoins,
      warnings: plan.warnings.length > 0 ? plan.warnings : undefined
    }
  }

  /**
   * Materialize a symbolic JoinRef into a runtime JoinCubePlanEntry, building
   * the Drizzle join condition(s) from the join definition. This is the seam
   * where the logical plan's symbolic join refs become executable SQL — the
   * planner no longer pre-builds any join SQL.
   *
   * Junction-table security is NOT materialized here: the stored
   * `through.securitySql` function is applied at build time with the request's security context.
   */
  private materializeJoin(join: JoinRef): JoinCubePlanEntry {
    if (join.junctionTable) {
      const expanded = expandBelongsToManyJoin(join.joinDef)
      return {
        cube: join.target.cube,
        alias: join.alias,
        joinType: join.joinType,
        explicitJoinType: !!join.joinDef.sqlJoinType,
        // junctionJoins[1] = junction -> target cube condition
        joinCondition: expanded.junctionJoins[1].condition,
        relationship: join.relationship,
        junctionTable: {
          table: join.junctionTable.table,
          alias: join.junctionTable.alias,
          joinType: join.junctionTable.joinType,
          // junctionJoins[0] = source -> junction condition
          joinCondition: expanded.junctionJoins[0].condition,
          securitySql: join.joinDef.through?.securitySql,
          sourceCubeName: join.junctionTable.sourceCubeName,
          keys: join.joinDef.through
        }
      }
    }

    return {
      cube: join.target.cube,
      alias: join.alias,
      joinType: join.joinType,
      explicitJoinType: !!join.joinDef.sqlJoinType,
      joinCondition: buildRegularJoinCondition(join.joinDef),
      relationship: join.relationship,
      link: { from: join.sourceCubeName, on: join.joinDef.on, implicit: !join.joinDef.sqlJoinType && !join.reversed }
    }
  }

  private derivePhysicalPlanContextFromMultiFact(
    plan: QueryNode,
    source: MultiFactMerge
  ): PhysicalQueryPlan {
    const groups = source.groups
      .map((groupNode, index) => {
        if (groupNode.type !== 'query') {
          return null
        }

        const groupQueryNode = groupNode as QueryNode
        const groupPhysicalPlan = this.derivePhysicalPlanContext(groupQueryNode)
        const groupQuery = this.toSemanticQuery(groupQueryNode)

        return {
          alias: `mf_group_${index + 1}`,
          query: groupQuery,
          queryPlan: groupPhysicalPlan,
          measures: groupQuery.measures ?? []
        }
      })
      .filter((group): group is NonNullable<typeof group> => Boolean(group))

    if (groups.length === 0) {
      throw new Error('multiFactMerge requires at least one query group')
    }

    const baseGroup = groups[0]

    return {
      primaryCube: baseGroup.queryPlan.primaryCube,
      joinCubes: baseGroup.queryPlan.joinCubes,
      preAggregationCTEs: baseGroup.queryPlan.preAggregationCTEs,
      warnings: plan.warnings.length > 0 ? plan.warnings : undefined,
      multiFactMerge: {
        mergeStrategy: source.mergeStrategy,
        sharedDimensions: source.sharedDimensions.map(dimension => dimension.name),
        groups
      }
    }
  }

  private derivePhysicalPlanContextFromFullKeyAggregate(
    plan: QueryNode,
    source: FullKeyAggregate
  ): PhysicalQueryPlan {
    const groups = source.subqueries.map((subqueryNode, index) => {
      if (subqueryNode.type !== 'query') {
        throw new Error('fullKeyAggregate currently requires query subqueries')
      }

      const groupQueryNode = subqueryNode as QueryNode
      const groupPhysicalPlan = this.derivePhysicalPlanContext(groupQueryNode)
      const groupQuery = this.toSemanticQuery(groupQueryNode)

      return {
        alias: `fka_group_${index + 1}`,
        query: groupQuery,
        queryPlan: groupPhysicalPlan,
        measures: groupQuery.measures ?? []
      }
    })

    if (groups.length === 0) {
      throw new Error('fullKeyAggregate requires at least one subquery')
    }

    const baseGroup = groups[0]
    return {
      primaryCube: baseGroup.queryPlan.primaryCube,
      joinCubes: baseGroup.queryPlan.joinCubes,
      preAggregationCTEs: baseGroup.queryPlan.preAggregationCTEs,
      warnings: plan.warnings.length > 0 ? plan.warnings : undefined,
      multiFactMerge: {
        mergeStrategy: 'fullJoin',
        sharedDimensions: source.dimensions.map(dimension => dimension.name),
        groups
      }
    }
  }

  /**
   * Reconstruct a SemanticQuery from a (possibly optimised) QueryNode.
   *
   * This is the materialization seam that makes the logical plan a real IR:
   * the executor derives the query the physical builder consumes from the
   * optimised plan, so optimiser rewrites of measures/filters/limit/etc. take
   * effect in the generated SQL. Must faithfully round-trip every field the
   * physical builder and processors read off a SemanticQuery.
   */
  toSemanticQuery(node: QueryNode): SemanticQuery {
    const order =
      node.orderBy.length > 0
        ? Object.fromEntries(node.orderBy.map(entry => [entry.name, entry.direction]))
        : undefined

    return {
      measures: node.measures.map(measure => measure.name),
      dimensions: node.dimensions.map(dimension => dimension.name),
      timeDimensions: node.timeDimensions.map(timeDimension => ({
        dimension: timeDimension.name,
        granularity: timeDimension.granularity,
        dateRange: timeDimension.dateRange,
        fillMissingDates: timeDimension.fillMissingDates,
        compareDateRange: timeDimension.compareDateRange
      })),
      filters: node.filters,
      order,
      limit: node.limit,
      offset: node.offset,
      ungrouped: node.ungrouped
    }
  }

  private resolvePhysicalSimpleSource(source: LogicalNode): SimpleSource {
    switch (source.type) {
      case 'simpleSource':
        return source as SimpleSource
      case 'keysDeduplication':
        return this.resolvePhysicalSimpleSourceFromKeysDedup(source as KeysDeduplication)
      default:
        throw new Error(
          `Current SQL builder does not support logical node '${source.type}' in physical conversion`
        )
    }
  }

  private resolvePhysicalSimpleSourceFromKeysDedup(source: KeysDeduplication): SimpleSource {
    const measureSource = source.measureSource
    if (measureSource.type === 'simpleSource') {
      return measureSource as SimpleSource
    }

    const keysSource = source.keysSource
    if (keysSource.type === 'simpleSource') {
      return keysSource as SimpleSource
    }

    throw new Error(
      'keysDeduplication requires at least one simpleSource child for SQL physical conversion'
    )
  }

  private resolveKeysDeduplicationMeta(source: LogicalNode): PhysicalQueryPlan['keysDeduplication'] {
    if (source.type !== 'keysDeduplication') return undefined

    let multipliedCubeName: string | undefined
    const primaryKeyDimensions: string[] = []
    for (const { alias } of source.joinOn) {
      const [cube, dimension] = alias?.split('.') ?? []
      if (!cube || !dimension) continue
      if (multipliedCubeName && multipliedCubeName !== cube) return undefined
      multipliedCubeName = cube
      primaryKeyDimensions.push(dimension)
    }
    return multipliedCubeName
      ? { multipliedCubeName, primaryKeyDimensions, regularMeasures: source.regularMeasures }
      : undefined
  }

  /**
   * Build unified query that works for both single and multi-cube queries.
   */
  build(
    queryPlan: PhysicalQueryPlan,
    query: SemanticQuery,
    context: QueryContext
  ) {
    const deps: PhysicalBuildDependencies = {
      queryBuilder: this.queryBuilder,
      cteBuilder: this.cteBuilder,
      databaseAdapter: this.databaseAdapter
    }

    const multiFactMergeQuery = buildMultiFactMergeQuery(
      queryPlan,
      query,
      context,
      deps,
      (groupPlan, groupQuery, groupContext) => this.build(groupPlan, groupQuery, groupContext)
    )
    if (multiFactMergeQuery) {
      return multiFactMergeQuery
    }

    // Merged groups are built one by one, so this applies to each of them
    queryPlan = preserveOuterGroups(queryPlan, query, context)
    queryPlan = withOwnTableCubes(preserveOptionalChildren(queryPlan, query, context), query, context)
    queryPlan = withParentMeasures(queryPlan, query, context)

    const regroupedQuery = buildRegroupedTotalsQuery(
      queryPlan, query, context, deps, plan => this.prepareRows(plan, query, context, deps)
    )
    if (regroupedQuery) {
      return regroupedQuery
    }
    queryPlan = withTestsToAddUp(queryPlan, query, context, deps)

    const { allCubes, selections, selectRows } = this.prepareRows(queryPlan, query, context, deps)

    return applyGroupingAndPagination(selectRows(selections), queryPlan, query, context, allCubes, deps)
  }

  /** Warns about totals that can count a record several times, because nothing tells a cube's records apart. */
  findWarnings(queryPlan: PhysicalQueryPlan, query: SemanticQuery, context: QueryContext): QueryWarning[] {
    const plans = queryPlan.multiFactMerge?.groups ?? [{ queryPlan, query }]
    const cubes = [...new Set(plans.flatMap(plan => findCubesWithoutRecordKey(plan.queryPlan, plan.query, context, this.cteBuilder)).map(cube => cube.name))]
    if (cubes.length === 0) return []
    return [{
      code: 'CUBE_WITHOUT_PRIMARY_KEY',
      message: t('server.warnings.cubeWithoutPrimaryKey', { cubes: cubes.join(', ') }),
      severity: 'warning',
      cubes,
      suggestion: t('server.warnings.cubeWithoutPrimaryKey.suggestion')
    }]
  }

  /**
   * The plan's joined rows before grouping: each cube's visible records along the
   * planned routes, with every filter on records applied.
   */
  private prepareRows(
    queryPlan: PhysicalQueryPlan,
    query: SemanticQuery,
    context: QueryContext,
    deps: PhysicalBuildDependencies
  ): PreparedRows {
    const cteState = buildCTEState(queryPlan, query, context, deps)
    const primaryCubeBase = resolveCubeBase(queryPlan.primaryCube, context)
    const allCubes = getCubesFromPlan(queryPlan)
    const selections = buildModifiedSelections(queryPlan, query, context, allCubes, deps)

    const selectRows = (selected: SelectionMap, ctes = cteState.ctes) => {
      const joins = applyJoins(queryPlan, context, primaryCubeBase, selected, { ...cteState, ctes }, deps)
      return applyRowPredicates(queryPlan, query, context, allCubes, primaryCubeBase, cteState, joins, deps)
    }
    return { cteState, allCubes, selections, selectRows }
  }
}

/**
 * Reopening the path to a subtotal must not turn a missing record into
 * a missing group. A join used only to reach the subtotal is optional.
 * Keep declared join types and joins whose groups or filters the query reads.
 */
function preserveOuterGroups(plan: PhysicalQueryPlan, query: SemanticQuery, context: QueryContext): PhysicalQueryPlan {
  if (query.ungrouped || plan.joinCubes.length < 2) return plan
  const owners = new Set([...measureDependencies(getCubesFromPlan(plan), query.measures ?? [])].map(member => member.split('.')[0]))
  const read = collectDimensionCubeNames(query, '')
  if (!query.dimensions?.some(member => member.startsWith(`${plan.primaryCube.name}.`))) return plan
  if (plan.joinCubes.some(join => join.joinType === 'right' || join.joinType === 'full')) return plan
  if (owners.size > 1) {
    // A second total on the same junction counts the links themselves.
    // Only independent collections can retain groups without a link.
    const siblings = plan.joinCubes.filter(join => owners.has(join.cube.name) &&
      (join.junctionTable?.sourceCubeName ?? join.link?.from) === plan.primaryCube.name &&
      (join.relationship === 'hasMany' || join.junctionTable))
    if (siblings.length < 2) return plan
    const contributions = siblings.map(join => join.junctionTable?.table ?? resolveCubeBase(join.cube, context).from)
    const joinCubes = plan.joinCubes.map(join => {
      const junction = join.junctionTable
      if (!junction || join.joinType !== 'left' || !siblings.includes(join) || read.has(join.cube.name)) return join
      if (contributions.filter(table => table === junction.table).length !== 1) return join
      return { ...join, junctionTable: { ...junction, preserveUnmatched: true } }
    })
    return { ...plan, joinCubes }
  }
  if (owners.size !== 1 || owners.has(plan.primaryCube.name)) return plan
  const path = new Set<string>()
  for (const join of [...plan.joinCubes].reverse()) {
    if (!owners.has(join.cube.name) && !path.has(join.cube.name)) continue
    const from = join.link?.from ?? join.junctionTable?.sourceCubeName
    if (from) path.add(from)
  }
  const groupsOnLink = plan.joinCubes.some(join => join.junctionTable?.sourceCubeName &&
    owners.has(join.junctionTable.sourceCubeName) && read.has(join.cube.name))
  if (!groupsOnLink && path.size < 2) return plan
  const joinCubes = plan.joinCubes.map(join => {
    const bridge = !join.explicitJoinType && path.has(join.cube.name) && !read.has(join.cube.name)
    const joinType = bridge ? 'left' as const : join.joinType
    const junctionTable = join.junctionTable && joinType === 'left'
      ? { ...join.junctionTable, joinType, preserveUnmatched: true }
      : join.junctionTable
    return { ...join, joinType, junctionTable }
  })
  return { ...plan, joinCubes }
}

/**
 * On an optional path from a group to a subtotal, a lookup between two
 * collections must not erase the group. Scope the first collection to
 * visible lookup records before joining it. Missing unscoped lookups leave
 * the first collection intact. An explicitly required join stays required.
 */
function preserveOptionalChildren(plan: PhysicalQueryPlan, query: SemanticQuery, context: QueryContext): PhysicalQueryPlan {
  if (query.ungrouped || plan.joinCubes.length < 3 || plan.joinCubes.some(join => join.junctionTable ||
      join.joinType === 'right' || join.joinType === 'full')) return plan
  const read = collectDimensionCubeNames(query, '')
  const members = measureDependencies(getCubesFromPlan(plan), query.measures ?? [])
  const measures = new Set([...members].map(member => member.split('.')[0]))
  if (!read.has(plan.primaryCube.name) && !measures.has(plan.primaryCube.name)) return plan
  const children = new Map<string, Cube>()
  const joinCubes = plan.joinCubes.map(lookup => {
    const { link, cube } = lookup
    if (lookup.relationship !== 'belongsTo' || !link?.implicit || !link.on.length ||
        link.on.some(key => key.as) || read.has(cube.name) || measures.has(cube.name)) return lookup
    const parent = plan.joinCubes.find(join => join.cube.name === link.from)
    if (parent?.relationship !== 'hasMany' || parent.joinType !== 'left' || read.has(parent.cube.name) ||
        !plan.joinCubes.some(join => join.link?.from === cube.name && join.joinType === 'left' &&
          join.relationship === 'hasMany' && measures.has(join.cube.name))) return lookup
    const base = resolveCubeBase(cube, context)
    if (base.where || base.joins?.length) {
      const child = children.get(parent.cube.name) ?? parent.cube
      const sql: Cube['sql'] = ctx => {
        const own = resolveCubeBase(child, ctx)
        const visible = resolveCubeBase(cube, ctx)
        const allowed = buildSemiJoinCondition(ctx, visible, toKeyPairs(link.on), visible.where ? [visible.where] : [], { inDeclaredOrder: true })
        return { ...own, where: and(own.where, allowed) }
      }
      children.set(child.name, { ...child, sql })
    }
    return { ...lookup, joinType: 'left' as const }
  })
  const scoped = <T extends { cube: Cube }>(entry: T) => ({ ...entry, cube: children.get(entry.cube.name) ?? entry.cube })
  return { ...plan, joinCubes: joinCubes.map(scoped), preAggregationCTEs: plan.preAggregationCTEs?.map(scoped) }
}

/**
 * A child measure can sum a parent's column once per child. The outer
 * join cannot supply it inside the child's subtotal. Follow that same
 * join back to one visible parent, only when its whole key is known.
 */
function withParentMeasures(plan: PhysicalQueryPlan, query: SemanticQuery, context: QueryContext): PhysicalQueryPlan {
  if (!plan.preAggregationCTEs?.length) return plan
  const cubes = getCubesFromPlan(plan)
  const columns = neededTotals(query, cubes).flatMap(member => {
    const column = measureOf(member, cubes)?.sql
    return is(column, Column) ? [{ member, owner: member.split('.')[0], table: column.table }] : []
  })
  if (!columns.length) return plan
  const preAggregationCTEs = plan.preAggregationCTEs.map(cte => {
    const child = cte.cube
    const join = plan.joinCubes.find(entry => entry.cube.name === child.name)
    if (join?.relationship !== 'hasMany' || !join.link?.from || hasOwnComparison(join.link.on)) return cte
    const parent = cubes.get(join.link.from)
    if (!parent) return cte
    const source = resolveCubeBase(parent, context)
    const target = child.sql(context)
    if (target.from === source.from) return cte
    const ambiguous = columns.find(({ owner, table }) => owner === parent.name && table === target.from &&
      !source.joins?.some(own => own.table === table))
    if (ambiguous) {
      throw refusal({ key: 'server.errors.join.measureFromMany', params: { member: ambiguous.member, cube: child.name } })
    }
    if (!columns.some(({ owner, table }) => owner === child.name && table === source.from) ||
        target.joins?.some(own => own.table === source.from) || cte.intermediateJoins?.length) return cte
    const key = getPrimaryKeyDimensions(parent)
    if (!key.length || !key.every(field =>
      cte.joinKeys.some(pair => pair.sourceColumnObj === parent.dimensions[field].sql)
    )) return cte
    const visible = visibleRows(parent, source, '__measure_parent', context)
    const on = and(join.joinCondition, visible.where)!
    const joins = [...(target.joins ?? []), { table: cubeJoinRelation(visible), type: 'left' as const, on }]
    // Only the subtotal needs the extra join. The outer query already has the parent.
    return { ...cte, cube: { ...child, sql: () => ({ ...target, joins }) } }
  })
  return { ...plan, preAggregationCTEs }
}
