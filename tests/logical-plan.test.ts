/**
 * Logical Plan Pipeline Tests
 *
 * Verifies the multi-stage planning pipeline:
 * SemanticQuery → LogicalPlanBuilder → Optimiser → execution.
 */

import { describe, it, expect, beforeAll } from 'vitest'
import {
  createTestDatabaseExecutor,
  createTestSemanticLayer,
  getTestDatabaseType
} from './helpers/test-database'
import { createTestCubesForCurrentDatabase } from './helpers/test-cubes'
import {
  LogicalPlanBuilder,
  IdentityOptimiser,
  OptimiserPipeline,
  LogicalPlanner,
  QueryExecutor
} from '../src/server'
import type {
  SimpleSource,
  Cube,
  QueryContext,
  SecurityContext,
  DatabaseExecutor,
  SemanticQuery,
  PlanOptimiser,
  OptimiserContext,
  QueryNode
} from '../src/server'
import { testCastHelpers } from './helpers/query-context'

const dbType = getTestDatabaseType()

describe(`Logical Plan Pipeline (${dbType})`, () => {
  let cubes: Map<string, Cube>
  let dbExecutor: DatabaseExecutor
  let queryPlanner: LogicalPlanner
  let logicalPlanBuilder: LogicalPlanBuilder
  let securityContext: SecurityContext
  let ctx: QueryContext

  beforeAll(async () => {
    const testCubes = await createTestCubesForCurrentDatabase()
    const { executor: rawExecutor } = await createTestDatabaseExecutor()
    dbExecutor = rawExecutor

    cubes = new Map<string, Cube>()
    cubes.set('Employees', testCubes.testEmployeesCube)
    cubes.set('Departments', testCubes.testDepartmentsCube)
    cubes.set('Productivity', testCubes.testProductivityCube)

    queryPlanner = new LogicalPlanner()
    logicalPlanBuilder = new LogicalPlanBuilder(queryPlanner)

    securityContext = { organisationId: 1 }
    ctx = {
      db: (dbExecutor as any).db,
      schema: (dbExecutor as any).schema,
      securityContext,
      ...testCastHelpers()
    }
  })

  // ---------------------------------------------------------------------------
  // Plan structure tests
  // ---------------------------------------------------------------------------

  describe('Plan Structure', () => {
    it('keeps computed groups on the query references alone for related owners', () => {
      const plan = logicalPlanBuilder.plan(cubes, {
        measures: ['Productivity.avgLinesOfCode', 'Employees.totalSalary'],
        dimensions: ['Productivity.happinessLevel']
      }, ctx)
      expect(plan.dimensions.map(ref => ref.name)).toEqual(['Productivity.happinessLevel'])
      if (plan.source.type !== 'simpleSource') throw new Error('Expected a simple source')
      expect(plan.source.relatedAggregates).toBeDefined()
      expect(plan.source.relatedAggregates).not.toHaveProperty('groups')
    })

    it('should produce a QueryNode root for a simple single-cube query', () => {
      const query: SemanticQuery = {
        measures: ['Employees.count'],
        dimensions: ['Employees.name']
      }

      const plan = logicalPlanBuilder.plan(cubes, query, ctx)

      expect(plan.type).toBe('query')
      expect(plan.measures).toHaveLength(1)
      expect(plan.measures[0].name).toBe('Employees.count')
      expect(plan.dimensions).toHaveLength(1)
      expect(plan.dimensions[0].name).toBe('Employees.name')
    })

    it('should produce a SimpleSource for single-cube queries', () => {
      const query: SemanticQuery = {
        measures: ['Employees.count']
      }

      const plan = logicalPlanBuilder.plan(cubes, query, ctx)
      const source = plan.source as SimpleSource

      expect(source.type).toBe('simpleSource')
      expect(source.primaryCube.name).toBe('Employees')
      expect(source.joins).toHaveLength(0)
      expect(source.ctes).toHaveLength(0)
    })

    it('should include joins for multi-cube queries', () => {
      const query: SemanticQuery = {
        measures: ['Employees.count'],
        dimensions: ['Departments.name']
      }

      const plan = logicalPlanBuilder.plan(cubes, query, ctx)
      const source = plan.source as SimpleSource

      expect(source.type).toBe('simpleSource')
      expect(source.joins.length).toBeGreaterThanOrEqual(1)
      const deptJoin = source.joins.find(j => j.target.name === 'Departments')
      expect(deptJoin).toBeDefined()
    })

    it('should include CTEs for hasMany relationships', () => {
      const query: SemanticQuery = {
        measures: ['Employees.count', 'Productivity.totalLinesOfCode'],
        dimensions: ['Employees.name']
      }

      const plan = logicalPlanBuilder.plan(cubes, query, ctx)
      const source = plan.source as SimpleSource

      expect(source.ctes.length).toBeGreaterThanOrEqual(1)
      const productivityCTE = source.ctes.find(c => c.cube.name === 'Productivity')
      expect(productivityCTE).toBeDefined()
      expect(productivityCTE!.type).toBe('ctePreAggregate')
      expect(productivityCTE!.cteReason).toBe('hasMany')
    })

    it('should capture filters from the query', () => {
      const query: SemanticQuery = {
        measures: ['Employees.count'],
        filters: [
          { member: 'Employees.name', operator: 'equals', values: ['Alice'] }
        ]
      }

      const plan = logicalPlanBuilder.plan(cubes, query, ctx)

      expect(plan.filters).toHaveLength(1)
      expect(plan.filters[0]).toEqual({
        member: 'Employees.name',
        operator: 'equals',
        values: ['Alice']
      })
    })

    it('should capture time dimensions', () => {
      const query: SemanticQuery = {
        measures: ['Employees.count'],
        timeDimensions: [
          { dimension: 'Employees.createdAt', granularity: 'month' }
        ]
      }

      const plan = logicalPlanBuilder.plan(cubes, query, ctx)

      expect(plan.timeDimensions).toHaveLength(1)
      expect(plan.timeDimensions[0].name).toBe('Employees.createdAt')
      expect(plan.timeDimensions[0].granularity).toBe('month')
    })

    it('should capture order, limit, and offset', () => {
      const query: SemanticQuery = {
        measures: ['Employees.count'],
        dimensions: ['Employees.name'],
        order: { 'Employees.count': 'desc' },
        limit: 10,
        offset: 5
      }

      const plan = logicalPlanBuilder.plan(cubes, query, ctx)

      expect(plan.orderBy).toEqual([{ name: 'Employees.count', direction: 'desc' }])
      expect(plan.limit).toBe(10)
      expect(plan.offset).toBe(5)
    })

    it('should capture warnings from query planning', () => {
      // Query with hasMany and no dimensions → fan-out warning
      const query: SemanticQuery = {
        measures: ['Employees.count', 'Productivity.totalLinesOfCode']
      }

      const plan = logicalPlanBuilder.plan(cubes, query, ctx)

      // Warnings may or may not be present depending on exact planner behavior,
      // but the field should exist
      expect(Array.isArray(plan.warnings)).toBe(true)
    })
  })

  // ---------------------------------------------------------------------------
  // Optimiser tests
  // ---------------------------------------------------------------------------

  describe('Optimiser', () => {
    it('IdentityOptimiser should return the plan unchanged', () => {
      const query: SemanticQuery = {
        measures: ['Employees.count'],
        dimensions: ['Employees.name']
      }

      const plan = logicalPlanBuilder.plan(cubes, query, ctx)
      const optimiser = new IdentityOptimiser()
      const optimised = optimiser.optimise(plan)

      // Should be the exact same reference
      expect(optimised).toBe(plan)
    })

    it('OptimiserPipeline should run passes in order', () => {
      const query: SemanticQuery = {
        measures: ['Employees.count']
      }

      const plan = logicalPlanBuilder.plan(cubes, query, ctx)
      const pipeline = new OptimiserPipeline([
        new IdentityOptimiser(),
        new IdentityOptimiser()
      ])

      const optimised = pipeline.optimise(plan, { engineType: 'postgres' })
      // After two identity passes, should still equal the original
      expect(optimised).toBe(plan)
    })

    it('an injected PlanOptimiser is used by the executor pipeline', () => {
      // A custom optimiser that rewrites the root QueryNode: drop the last
      // measure and force a limit. This proves the executor threads the
      // injected optimiser into its planning pipeline (Stage 1).
      const seenEngines: string[] = []
      const customOptimiser: PlanOptimiser = {
        name: 'test-rewrite',
        optimise(plan, context: OptimiserContext) {
          seenEngines.push(context.engineType)
          const node = plan as QueryNode
          if (node.type !== 'query') return plan
          return {
            ...node,
            measures: node.measures.slice(0, 1),
            limit: 42
          }
        }
      }

      const executor = new QueryExecutor(dbExecutor, undefined, undefined, customOptimiser)
      const query: SemanticQuery = {
        measures: ['Employees.count', 'Employees.avgSalary'],
        dimensions: ['Employees.name']
      }

      const optimisedPlan = executor.buildLogicalPlan(cubes, query, securityContext)

      // The optimiser's rewrites are reflected in the plan the executor uses.
      expect(optimisedPlan.measures).toHaveLength(1)
      expect(optimisedPlan.limit).toBe(42)
      // The real engine type was passed through (no collapsing to a subset).
      expect(seenEngines).toContain(dbType === 'both' ? 'postgres' : dbType)
    })

    it('an optimiser rewrite changes the generated SQL (Stage 2)', async () => {
      const query: SemanticQuery = {
        measures: ['Employees.count', 'Employees.avgSalary'],
        dimensions: ['Employees.name']
      }

      // Baseline: no optimiser rewrites (IdentityOptimiser).
      const baseExecutor = new QueryExecutor(dbExecutor)
      const baseSql = await baseExecutor.generateMultiCubeSQL(cubes, query, securityContext)

      // Optimiser that drops the second measure and forces a limit. Because
      // build() now derives its clauses from the optimised plan, these rewrites
      // must surface in the generated SQL.
      const rewriteOptimiser: PlanOptimiser = {
        name: 'test-sql-rewrite',
        optimise(plan) {
          const node = plan as QueryNode
          if (node.type !== 'query') return plan
          return { ...node, measures: node.measures.slice(0, 1), limit: 7 }
        }
      }
      const rewriteExecutor = new QueryExecutor(dbExecutor, undefined, undefined, rewriteOptimiser)
      const rewriteSql = await rewriteExecutor.generateMultiCubeSQL(cubes, query, securityContext)

      // The optimised SQL differs from the baseline.
      expect(rewriteSql.sql).not.toBe(baseSql.sql)
      // The dropped measure's alias is gone from the optimised SQL.
      expect(baseSql.sql).toContain('Employees.avgSalary')
      expect(rewriteSql.sql).not.toContain('Employees.avgSalary')
      // The forced limit is applied (inline or parameterised).
      const limitApplied =
        /limit/i.test(rewriteSql.sql) &&
        (/\b7\b/.test(rewriteSql.sql) || (rewriteSql.params ?? []).includes(7))
      expect(limitApplied).toBe(true)
    })

    it.each([false, true])('replans legacy keys when replacing a measure (copied source: %s)', async copy => {
      const query = {
        measures: ['Productivity.recordCount', 'Employees.totalSalary'],
        dimensions: ['Productivity.happinessLevel']
      }
      const distinct: PlanOptimiser = {
        name: 'count-employees',
        optimise(node) {
          if (node.type !== 'query' || node.source.type !== 'keysDeduplication' || node.source.joinBack) {
            throw new Error('Expected legacy keys')
          }
          const [count, salary] = node.measures
          return { ...node, source: copy ? { ...node.source } : node.source, measures: [count, { ...salary, name: 'Employees.count', localName: 'count' }] }
        }
      }
      const expected = await new QueryExecutor(dbExecutor).execute(cubes, {
        ...query, measures: ['Productivity.recordCount', 'Employees.count']
      }, securityContext)
      const actual = await new QueryExecutor(dbExecutor, undefined, undefined, distinct).execute(cubes, query, securityContext)
      expect(expected.data.length).toBeGreaterThan(1)
      expect(actual.data).toHaveLength(expected.data.length)
      expect(actual.data).toEqual(expect.arrayContaining(expected.data))
    })

    it('removes a dropped measure from a copied keys source', async () => {
      const optimiser: PlanOptimiser = {
        name: 'only-salary',
        optimise(node) {
          if (node.type !== 'query' || node.source.type !== 'keysDeduplication') throw new Error('Expected keys')
          return { ...node, source: { ...node.source }, measures: node.measures.slice(1) }
        }
      }
      const executor = new QueryExecutor(dbExecutor, undefined, undefined, optimiser)
      const query = {
        measures: ['Productivity.recordCount', 'Employees.totalSalary'],
        dimensions: ['Productivity.happinessLevel']
      }
      const { sql } = await executor.generateMultiCubeSQL(cubes, query, securityContext)
      expect(sql).not.toContain('Productivity.recordCount')
      const { data } = await executor.execute(cubes, query, securityContext)
      expect(data.length).toBeGreaterThan(1)
      expect(Object.keys(data[0]).sort()).toEqual(['Employees.totalSalary', 'Productivity.happinessLevel'])
    })

    it('rechecks the aggregate grain when an optimiser changes only the join', () => {
      const query: SemanticQuery = {
        measures: ['Employees.totalSalary', 'Departments.totalBudget'],
        filters: [{ member: 'Productivity.linesOfCode', operator: 'gt', values: [0] }]
      }
      const preserveParents: PlanOptimiser = {
        name: 'preserve-unmatched-parents',
        optimise(node) {
          if (node.type !== 'query' || node.source.type !== 'simpleSource' || !node.source.relatedAggregates) {
            throw new Error('Expected a related-owner plan')
          }
          const joins = node.source.joins.map(join =>
            join.target.name === 'Departments' ? { ...join, joinType: 'right' as const } : join)
          return { ...node, source: { ...node.source, joins } }
        }
      }
      const rewritten = new QueryExecutor(dbExecutor, undefined, undefined, preserveParents)
      expect(() => rewritten.buildSQL(cubes, query, securityContext)).toThrow(/Cannot preserve aggregate totals/)
    })

    it(
      'recomputes the two owner totals when an optimiser removes the grouping dimension', async () => {
        const scalar: SemanticQuery = {
          measures: ['Employees.totalSalary', 'Departments.totalBudget'],
          filters: [{ member: 'Productivity.linesOfCode', operator: 'gt', values: [0] }]
        }
        const grouped = { ...scalar, dimensions: ['Productivity.linesOfCode'] }
        const collapseGroups: PlanOptimiser = {
          name: 'collapse-groups',
          optimise: node => node.type === 'query' ? { ...node, source: { ...node.source }, dimensions: [] } : node
        }
        const expected = await new QueryExecutor(dbExecutor).execute(cubes, scalar, securityContext)
        const actual = await new QueryExecutor(dbExecutor, undefined, undefined, collapseGroups).execute(cubes, grouped, securityContext)
        expect(expected.data).toHaveLength(1)
        expect(actual.data).toEqual(expected.data)
      }
    )
  })

  // ---------------------------------------------------------------------------
  // Integration test: end-to-end execution through logical plan pipeline
  // ---------------------------------------------------------------------------

  describe('Integration: end-to-end execution', () => {
    const integrationQueries: Array<{ name: string; query: SemanticQuery }> = [
      {
        name: 'single cube count',
        query: { measures: ['Employees.count'] }
      },
      {
        name: 'single cube with dimensions',
        query: {
          measures: ['Employees.count', 'Employees.avgSalary'],
          dimensions: ['Employees.name']
        }
      },
      {
        name: 'multi-cube join',
        query: {
          measures: ['Employees.count'],
          dimensions: ['Departments.name']
        }
      },
      {
        name: 'multi-cube hasMany CTE',
        query: {
          measures: ['Employees.count', 'Productivity.totalLinesOfCode'],
          dimensions: ['Employees.name']
        }
      },
      {
        name: 'with filter',
        query: {
          measures: ['Employees.count'],
          dimensions: ['Employees.name'],
          filters: [
            { member: 'Employees.name', operator: 'contains', values: ['o'] }
          ]
        }
      }
    ]

    for (const { name, query } of integrationQueries) {
      it(`should execute successfully: ${name}`, async () => {
        const { semanticLayer, close } = await createTestSemanticLayer()
        try {
          const testCubes = await createTestCubesForCurrentDatabase()
          semanticLayer.registerCube(testCubes.testEmployeesCube)
          semanticLayer.registerCube(testCubes.testDepartmentsCube)
          semanticLayer.registerCube(testCubes.testProductivityCube)

          const result = await semanticLayer.execute(query, securityContext)

          expect(result.data).toBeDefined()
          expect(Array.isArray(result.data)).toBe(true)
          expect(result.annotation).toBeDefined()

          // Verify expected measures/dimensions in annotations
          for (const m of query.measures ?? []) {
            expect(result.annotation.measures).toHaveProperty(m)
          }
          for (const d of query.dimensions ?? []) {
            expect(result.annotation.dimensions).toHaveProperty(d)
          }
        } finally {
          close()
        }
      })
    }
  })
})
