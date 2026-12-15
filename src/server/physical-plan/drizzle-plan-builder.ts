import { Column, is } from 'drizzle-orm'
import type { DatabaseAdapter } from '../adapters/base-adapter.js'
import type { DrizzleSqlBuilder } from './drizzle-sql-builder.js'
import type { CTEBuilder } from '../builders/cte-builder.js'
import type {
  Cube,
  JoinCubePlanEntry,
  PhysicalQueryPlan,
  QueryContext,
  RelatedAggregates,
  SemanticQuery
} from '../types/index.js'
import type {
  LogicalNode,
  QueryNode,
  DimensionRef,
  TimeDimensionRef,
  SimpleSource,
  FullKeyAggregate,
  MultiFactMerge,
  JoinRef
} from '../logical-plan/index.js'
import { deduplicationRowSource } from '../logical-plan/planner-utils.js'
import { buildRegularJoinCondition, expandBelongsToManyJoin, resolveCubeBase } from '../cube-utils.js'
import {
  buildCTEState,
  buildModifiedSelections,
  applyJoins,
  applyRowPredicates,
  applyGroupingAndPagination,
  buildKeysDeduplicationQuery,
  buildMultiFactMergeQuery,
  getCubesFromPlan
} from './processors/index.js'
import { materializeCTEKeys } from './processors/cte-processor.js'
import { isCountStar } from '../count-measure.js'
import { buildRecordKeyQuery } from './processors/record-key-processor.js'
import { buildMixedOwnerQuery } from './processors/mixed-owner-processor.js'
import { buildGroupedCountQuery, buildSubtotalQuery } from './processors/grouped-count-processor.js'
import { buildTimeJoinRollup } from './processors/time-join-rollup.js'
import type { PhysicalBuildDependencies, SelectionMap } from './processors/index.js'

function materializeRelatedGroups(plan: QueryNode): RelatedAggregates['groups'] {
  const groups: (DimensionRef | TimeDimensionRef)[] = [...plan.dimensions, ...plan.timeDimensions]
  return groups.map(ref => {
    const expression = ref.cube.cube.dimensions[ref.localName].sql
    const granularity = 'granularity' in ref ? ref.granularity : undefined
    return !granularity && is(expression, Column)
      ? { member: ref.name, column: expression }
      : { member: ref.name, expression, granularity }
  })
}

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
    const keysDeduplicationMeta = this.resolveKeysDeduplicationMeta(source)

    return {
      primaryCube: simpleSource.primaryCube.cube,
      joinCubes: simpleSource.joins.map(join => this.materializeJoin(join)),
      preAggregationCTEs: simpleSource.ctes.map(cte => ({
        cube: cte.cube.cube,
        alias: cte.alias,
        cteAlias: cte.cteAlias,
        ...materializeCTEKeys(cte, plan.timeDimensions),
        measures: cte.measures,
        propagatingFilters: cte.propagatingFilters,
        intermediateJoins: cte.intermediateJoins,
        cteType: cte.cteType,
        cteReason: cte.cteReason,
        subtotalRollup: cte.subtotalRollup,
        fixedParentSubtotal: plan.fixedParentSubtotals?.includes(cte.cube.name)
      })),
      keysDeduplication: keysDeduplicationMeta,
      relatedAggregates: simpleSource.relatedAggregates && {
        ...simpleSource.relatedAggregates,
        groups: materializeRelatedGroups(plan)
      },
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
   * `through.securitySql` function is carried forward and applied (in the WHERE
   * clause) at build time with the request's security context.
   */
  private materializeJoin(join: JoinRef): JoinCubePlanEntry {
    if (join.junctionTable) {
      const expanded = expandBelongsToManyJoin(join.joinDef)
      return {
        cube: join.target.cube,
        alias: join.alias,
        joinType: join.joinType,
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
          sourceCubeName: join.junctionTable.sourceCubeName
        }
      }
    }

    return {
      cube: join.target.cube,
      alias: join.alias,
      joinType: join.joinType,
      joinCondition: buildRegularJoinCondition(join.joinDef),
      relationship: join.relationship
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
        return deduplicationRowSource(source)
      default:
        throw new Error(
          `Current SQL builder does not support logical node '${source.type}' in physical conversion`
        )
    }
  }

  private resolveKeysDeduplicationMeta(
    source: LogicalNode
  ): PhysicalQueryPlan['keysDeduplication'] | undefined {
    if (source.type !== 'keysDeduplication') {
      return undefined
    }

    if (source.joinBack && source.joinOn.every(key => !key.alias)) {
      return {
        // A hidden physical key belongs to the sole measured cube, which
        // can be a lookup from the primary FROM relation.
        multipliedCubeName: source.schema.measures[0].cube.name,
        primaryKeyDimensions: [],
        primaryKeyColumns: source.joinOn.map(key => key.column),
        joinBack: true
      }
    }
    const aliases = source.joinOn.map(key => key.alias?.split('.'))
    const sourceAliases = new Set(aliases.flatMap(parts => parts?.[0] && parts[1] ? [parts[0]] : []))
    if (sourceAliases.size !== 1) return
    return {
      multipliedCubeName: Array.from(sourceAliases)[0],
      primaryKeyDimensions: aliases.flatMap(parts => parts?.[1] ? [parts[1]] : []),
      ...(source.joinBack && { joinBack: true }),
      regularMeasures: source.regularMeasures
    }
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

    const keysDedupQuery = buildKeysDeduplicationQuery(
      queryPlan,
      query,
      context,
      deps
    )
    if (keysDedupQuery) {
      return keysDedupQuery
    }

    const cteState = buildCTEState(queryPlan, query, context, deps)
    const primaryCubeBase = resolveCubeBase(queryPlan.primaryCube, context)

    const allCubes = queryPlan.joinCubes.length > 0
      ? getCubesFromPlan(queryPlan)
      : new Map<string, Cube>([[queryPlan.primaryCube.name, queryPlan.primaryCube]])

    // The subtotal rollup attaches its WITH clause to the outer SELECT.
    const subtotal = queryPlan.preAggregationCTEs?.[0]
    const joinState = subtotal?.subtotalRollup ? { ...cteState, ctes: [] } : cteState
    const selectFiltered = (selections: SelectionMap) => {
      const joins = applyJoins(queryPlan, context, primaryCubeBase, selections, joinState, deps)
      return applyRowPredicates(queryPlan, query, context, allCubes, primaryCubeBase, cteState, joins, deps)
    }

    if (queryPlan.relatedAggregates) {
      return buildMixedOwnerQuery(queryPlan.relatedAggregates, query, context, selectFiltered, this.queryBuilder, allCubes, queryPlan)
    }

    if (subtotal?.subtotalRollup) {
      const groups = this.queryBuilder.buildGroupByFields(allCubes, query, context, queryPlan)
      return buildSubtotalQuery(queryPlan.primaryCube, subtotal, query, context, groups, cteState, selectFiltered, this.queryBuilder)
    }

    // The join back preserves groups without a match. Count matched records
    // in selections, formulas and HAVING using the same non-null column.
    const keys = queryPlan.keysDeduplication
    if (keys?.joinBack) {
      const owner = allCubes.get(keys.multipliedCubeName)!
      const key = keys.primaryKeyColumns?.[0] ?? owner.dimensions[keys.primaryKeyDimensions[0]].sql
      const counts = Object.entries(owner.measures).filter(([, measure]) => isCountStar(measure))
      if (counts.length) {
        const measures = { ...owner.measures }
        for (const [name, measure] of counts) measures[name] = { ...measure, sql: key }
        allCubes.set(owner.name, { ...owner, measures })
      }
    }
    const modifiedSelections = buildModifiedSelections(queryPlan, query, context, allCubes, deps)
    const recordQuery = buildRecordKeyQuery(queryPlan, query, context, allCubes, modifiedSelections, selectFiltered, this.queryBuilder)
    if (recordQuery) return recordQuery

    if (cteState.timeJoins.length) {
      const rollup = buildTimeJoinRollup(
        cteState.timeJoins, queryPlan, query, context, allCubes, primaryCubeBase, modifiedSelections, selectFiltered, this.queryBuilder
      )
      if (rollup) return rollup
    }

    return buildGroupedCountQuery(
      queryPlan, query, context, allCubes, primaryCubeBase, modifiedSelections, selectFiltered, this.queryBuilder
    ) ?? applyGroupingAndPagination(selectFiltered(modifiedSelections), queryPlan, query, context, allCubes, deps)
  }
}
