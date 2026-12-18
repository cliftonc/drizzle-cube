/**
 * Query Warnings Tests
 *
 * Tests for the query warning system that alerts users to potential issues
 * with their queries, such as fan-out edge cases.
 *
 * Key scenarios:
 * - FAN_OUT_NO_DIMENSIONS: Multi-cube query with hasMany but no dimensions
 * - Reject totals that would repeat records of a cube without a key
 * - No warning when dimensions are present
 * - No warning for single-cube queries
 * - No warning when time dimensions with granularity are present
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { aliasedTable, eq } from 'drizzle-orm'
import { getCubeTools } from '../src/adapters/mcp-tools'
import { SemanticLayerCompiler } from '../src/server/compiler'
import { defineCube } from '../src/server/cube-utils'
import type { Cube, QueryContext, BaseQueryDefinition, QueryWarning, SemanticQuery } from '../src/server/types'
import { QueryExecutor } from '../src/server/executor'
import { createTestDatabaseExecutor, getTestSchema } from './helpers/test-database'
import { TestQueryBuilder, TestExecutor } from './helpers/test-utilities'
import { testSecurityContexts } from './helpers/enhanced-test-data'

describe('Query Warnings System', () => {
  let testExecutor: TestExecutor
  let cubes: Map<string, Cube>
  let close: () => void

  beforeAll(async () => {
    const { executor: dbExecutor, close: cleanup } = await createTestDatabaseExecutor()
    close = cleanup

    cubes = await createWarningTestCubes()

    const executor = new QueryExecutor(dbExecutor)
    testExecutor = new TestExecutor(executor, cubes, testSecurityContexts.org1)
  })

  afterAll(() => {
    if (close) {
      close()
    }
  })

  it('reports unsupported segments to legacy callers without discarding the query', async () => {
    const query = { measures: ['Employees.count'], segments: ['Employees.active'] }
    const { data, warnings } = await testExecutor.executeQuery(query)
    expect(data).toEqual((await testExecutor.executeQuery({ measures: query.measures })).data)
    expect(warnings).toContainEqual({
      code: 'UNSUPPORTED_SEGMENTS', severity: 'warning',
      message: 'Segments are not supported: Employees.active. Use filters instead.'
    })
  })

  describe('FAN_OUT_NO_DIMENSIONS Warning', () => {
    /**
     * Test: Multi-cube query without dimensions should produce warning
     *
     * When querying measures from multiple cubes with hasMany relationships
     * but without any dimensions, users may be confused by the aggregated results.
     */
    it('should produce FAN_OUT_NO_DIMENSIONS warning for multi-cube query without dimensions', async () => {
      const query = TestQueryBuilder.create()
        .measures(['Employees.count', 'Productivity.totalLinesOfCode'])
        // No dimensions - this is the edge case
        .build()

      const result = await testExecutor.executeQuery(query)

      // Should have warnings
      expect(result.warnings).toBeDefined()
      expect(result.warnings!.length).toBeGreaterThan(0)

      // Find the fan-out warning
      const fanOutWarning = result.warnings!.find(
        (w: QueryWarning) => w.code === 'FAN_OUT_NO_DIMENSIONS'
      )
      expect(fanOutWarning).toBeDefined()

      // Verify warning structure
      expect(fanOutWarning!.severity).toBe('warning')
      expect(fanOutWarning!.message).toContain('hasMany')
      expect(fanOutWarning!.message).toContain('no dimensions')
      expect(fanOutWarning!.suggestion).toBeDefined()
      expect(fanOutWarning!.cubes).toBeDefined()
      expect(fanOutWarning!.cubes!.length).toBeGreaterThanOrEqual(2)
      expect(fanOutWarning!.measures).toBeDefined()
    })

    /**
     * Test: Multi-cube query WITH dimensions should NOT produce warning
     */
    it('should NOT produce warning when dimensions are present', async () => {
      const query = TestQueryBuilder.create()
        .measures(['Employees.count', 'Productivity.totalLinesOfCode'])
        .dimensions(['Employees.name']) // Has dimension
        .build()

      const result = await testExecutor.executeQuery(query)

      // Should have no warnings (or empty array)
      if (result.warnings) {
        const fanOutWarning = result.warnings.find(
          (w: QueryWarning) => w.code === 'FAN_OUT_NO_DIMENSIONS'
        )
        expect(fanOutWarning).toBeUndefined()
      }
    })

    /**
     * Test: Single-cube query without dimensions should NOT produce warning
     */
    it('should NOT produce warning for single-cube query without dimensions', async () => {
      const query = TestQueryBuilder.create()
        .measures(['Employees.count'])
        // No dimensions, but only one cube
        .build()

      const result = await testExecutor.executeQuery(query)

      // Should have no FAN_OUT_NO_DIMENSIONS warning
      if (result.warnings) {
        const fanOutWarning = result.warnings.find(
          (w: QueryWarning) => w.code === 'FAN_OUT_NO_DIMENSIONS'
        )
        expect(fanOutWarning).toBeUndefined()
      }
    })

    /**
     * Test: Time dimension with granularity should NOT produce warning
     *
     * When a time dimension has granularity, it acts as a grouping dimension
     * and provides context for the aggregated results.
     */
    it('should NOT produce warning when time dimension with granularity is present', async () => {
      const query = TestQueryBuilder.create()
        .measures(['Employees.count', 'Productivity.totalLinesOfCode'])
        // No regular dimensions, but has time dimension with granularity
        .timeDimensions([{
          dimension: 'Productivity.date',
          granularity: 'month'
        }])
        .build()

      const result = await testExecutor.executeQuery(query)

      // Should have no FAN_OUT_NO_DIMENSIONS warning
      if (result.warnings) {
        const fanOutWarning = result.warnings.find(
          (w: QueryWarning) => w.code === 'FAN_OUT_NO_DIMENSIONS'
        )
        expect(fanOutWarning).toBeUndefined()
      }
    })

    /**
     * Test: Time dimension WITHOUT granularity should produce warning
     *
     * A time dimension without granularity doesn't provide grouping context,
     * so the warning should still appear.
     */
    it('should produce warning when time dimension has no granularity', async () => {
      const query = TestQueryBuilder.create()
        .measures(['Employees.count', 'Productivity.totalLinesOfCode'])
        // Time dimension without granularity - doesn't count as grouping
        .timeDimensions([{
          dimension: 'Productivity.date',
          dateRange: ['2024-01-01', '2024-12-31']
        }])
        .build()

      const result = await testExecutor.executeQuery(query)

      // Should have the warning
      expect(result.warnings).toBeDefined()
      const fanOutWarning = result.warnings!.find(
        (w: QueryWarning) => w.code === 'FAN_OUT_NO_DIMENSIONS'
      )
      expect(fanOutWarning).toBeDefined()
    })
  })

  describe('Warning Structure', () => {
    /**
     * Test: Warning contains all required fields
     */
    it('should include all required fields in warning', async () => {
      const query = TestQueryBuilder.create()
        .measures(['Employees.count', 'Productivity.totalLinesOfCode'])
        .build()

      const result = await testExecutor.executeQuery(query)

      expect(result.warnings).toBeDefined()
      const warning = result.warnings![0]

      // Required fields
      expect(warning.code).toBeDefined()
      expect(typeof warning.code).toBe('string')
      expect(warning.message).toBeDefined()
      expect(typeof warning.message).toBe('string')
      expect(warning.severity).toBeDefined()
      expect(['info', 'warning', 'error']).toContain(warning.severity)

      // Optional but expected fields
      expect(warning.suggestion).toBeDefined()
    })

    /**
     * Test: Warning cubes list contains all queried cubes
     */
    it('should list all involved cubes in warning', async () => {
      const query = TestQueryBuilder.create()
        .measures(['Employees.count', 'Productivity.totalLinesOfCode'])
        .build()

      const result = await testExecutor.executeQuery(query)

      expect(result.warnings).toBeDefined()
      const fanOutWarning = result.warnings!.find(
        (w: QueryWarning) => w.code === 'FAN_OUT_NO_DIMENSIONS'
      )

      expect(fanOutWarning!.cubes).toBeDefined()
      expect(fanOutWarning!.cubes).toContain('Employees')
      expect(fanOutWarning!.cubes).toContain('Productivity')
    })
  })
})

describe('Record keys for joined totals', () => {
  it.each(['table', 'joined tables'])('counts each record once for a cube without a primary key on %s, or rejects an unsafe total', async base => {
    const { executor: dbExecutor, close } = await createTestDatabaseExecutor()
    try {
      const { departments, employees } = await getTestSchema()
      const manager = aliasedTable(employees, 'manager')
      const { organisationId } = testSecurityContexts.org1
      const units: Cube = defineCube('Units', {
        sql: (ctx: QueryContext): BaseQueryDefinition => ({
          from: departments,
          where: eq(departments.organisationId, ctx.securityContext.organisationId as number),
          ...(base === 'joined tables' && { joins: [{ table: manager, on: eq(manager.id, departments.id), type: 'left' as const }] })
        }),
        dimensions: { name: { name: 'name', type: 'string', sql: departments.name } },
        measures: { budget: { name: 'budget', type: 'sum', sql: departments.budget } }
      })
      const staff: Cube = defineCube('Staff', {
        sql: (ctx: QueryContext): BaseQueryDefinition => ({ from: employees, where: eq(employees.organisationId, ctx.securityContext.organisationId as number) }),
        joins: { Units: { targetCube: () => units, relationship: 'belongsTo', sqlJoinType: 'left', on: [{ source: employees.departmentId, target: departments.id }] } },
        dimensions: {
          id: { name: 'id', type: 'number', sql: employees.id, primaryKey: true },
          active: { name: 'active', type: 'boolean', sql: employees.active },
          createdAt: { name: 'createdAt', type: 'time', sql: employees.createdAt }
        },
        measures: { count: { name: 'count', type: 'count', sql: employees.id } }
      })
      const query: SemanticQuery = { measures: ['Staff.count', 'Units.budget'], dimensions: ['Staff.active'] }
      const run = (from: SemanticQuery) => new QueryExecutor(dbExecutor).execute(new Map([['Units', units], ['Staff', staff]]), from, testSecurityContexts.org1)
      const result = await run(query)
      const acrossCubes = { ...query, filters: [{ or: [
        { member: 'Units.name', operator: 'equals', values: ['Engineering'] },
        { member: 'Staff.active', operator: 'set', values: [] }
      ] }] } satisfies SemanticQuery

      expect(result.warnings).toBeUndefined()
      expect((await run(acrossCubes)).data).toEqual(result.data)
      const people: Array<{ active: unknown, departmentId: number | null }> = await dbExecutor.db
        .select({ active: employees.active, departmentId: employees.departmentId }).from(employees).where(eq(employees.organisationId, organisationId))
      const rows: Array<{ id: number, budget: number | null }> = await dbExecutor.db
        .select({ id: departments.id, budget: departments.budget }).from(departments).where(eq(departments.organisationId, organisationId))
      const budgets = new Map(rows.map(unit => [unit.id, Number(unit.budget)]))
      const expected = [true, false].map(active => {
        const inGroup = people.filter(person => Boolean(person.active) === active)
        return [active, inGroup.length, [...new Set(inGroup.map(person => person.departmentId))].reduce<number>((sum, id) => sum + (budgets.get(id!) ?? 0), 0)]
      })
      expect(result.data
        .map(row => [Boolean(row['Staff.active']), Number(row['Staff.count']), Number(row['Units.budget'])])
        .sort(([a], [b]) => Number(b) - Number(a))).toEqual(expected)

      // From the units, each staff record repeats its unit, and nothing tells the repeats apart
      const manyStaff: Cube = { ...units, joins: { Staff: { targetCube: () => staff, relationship: 'hasMany', on: [{ source: departments.id, target: employees.departmentId }] } } }
      const semanticLayer = new SemanticLayerCompiler({ databaseExecutor: dbExecutor })
      semanticLayer.registerCube(manyStaff)
      semanticLayer.registerCube({ ...staff, joins: {} })
      const byActivity = { measures: ['Units.budget'], dimensions: ['Staff.active'] }
      const context = testSecurityContexts.org1
      if (base === 'table') {
        // The table's key suffices even without a primary key dimension.
        expect((await semanticLayer.execute(byActivity, context)).warnings).toBeUndefined()
      } else {
        await expect(semanticLayer.execute(byActivity, context)).rejects.toMatchObject({
          reasons: [{ code: 'server.errors.join.missingRecordKey', members: ['Units.budget'] }]
        })
      }

      const tools = getCubeTools({ semanticLayer, getSecurityContext: () => context })
      for (const name of ['load', 'chart']) {
        const response = await tools.handle(name, { query: {
          ...byActivity, segments: ['Staff.active'],
          timeDimensions: [{
            dimension: 'Staff.createdAt', granularity: 'day',
            compareDateRange: [['2024-03-01', '2024-03-07'], ['2024-02-01', '2024-02-07']]
          }]
        } })
        if (base === 'joined tables') {
          expect(response.isError).toBe(true)
          expect(response.content[0].text).toContain('Units')
        } else {
          expect(response.isError, response.content[0].text).toBe(false)
          const result = JSON.parse(response.content[0].text)
          expect(result.annotation.periods.ranges).toHaveLength(2)
          expect(result.warnings).toEqual([expect.objectContaining({ code: 'UNSUPPORTED_SEGMENTS' })])
        }
      }
    } finally {
      close()
    }
  })
})

/**
 * Create cubes for warning testing
 */
async function createWarningTestCubes(): Promise<Map<string, Cube>> {
  const { employees, departments, productivity } = await getTestSchema()

  let employeesCube: Cube
  let departmentsCube: Cube
  let productivityCube: Cube

  employeesCube = defineCube('Employees', {
    title: 'Employees',
    description: 'Employee data',

    sql: (ctx: QueryContext): BaseQueryDefinition => ({
      from: employees,
      where: eq(employees.organisationId, ctx.securityContext.organisationId as any)
    }),

    joins: {
      Productivity: {
        targetCube: () => productivityCube,
        relationship: 'hasMany',
        on: [{ source: employees.id, target: productivity.employeeId }]
      },
      Departments: {
        targetCube: () => departmentsCube,
        relationship: 'belongsTo',
        on: [{ source: employees.departmentId, target: departments.id }]
      }
    },

    dimensions: {
      id: {
        name: 'id',
        title: 'Employee ID',
        type: 'number',
        sql: employees.id,
        primaryKey: true
      },
      name: {
        name: 'name',
        title: 'Employee Name',
        type: 'string',
        sql: employees.name
      }
    },

    measures: {
      count: {
        name: 'count',
        title: 'Employee Count',
        type: 'count',
        sql: employees.id
      }
    }
  })

  departmentsCube = defineCube('Departments', {
    title: 'Departments',
    description: 'Department data',

    sql: (ctx: QueryContext): BaseQueryDefinition => ({
      from: departments,
      where: eq(departments.organisationId, ctx.securityContext.organisationId as any)
    }),

    joins: {
      Employees: {
        targetCube: () => employeesCube,
        relationship: 'hasMany',
        on: [{ source: departments.id, target: employees.departmentId }]
      }
    },

    dimensions: {
      id: {
        name: 'id',
        title: 'Department ID',
        type: 'number',
        sql: departments.id,
        primaryKey: true
      },
      name: {
        name: 'name',
        title: 'Department Name',
        type: 'string',
        sql: departments.name
      }
    },

    measures: {
      count: {
        name: 'count',
        title: 'Department Count',
        type: 'count',
        sql: departments.id
      }
    }
  })

  productivityCube = defineCube('Productivity', {
    title: 'Productivity',
    description: 'Productivity metrics',

    sql: (ctx: QueryContext): BaseQueryDefinition => ({
      from: productivity,
      where: eq(productivity.organisationId, ctx.securityContext.organisationId as any)
    }),

    joins: {
      Employees: {
        targetCube: () => employeesCube,
        relationship: 'belongsTo',
        on: [{ source: productivity.employeeId, target: employees.id }]
      }
    },

    dimensions: {
      id: {
        name: 'id',
        title: 'Record ID',
        type: 'number',
        sql: productivity.id,
        primaryKey: true
      },
      employeeId: {
        name: 'employeeId',
        title: 'Employee ID',
        type: 'number',
        sql: productivity.employeeId
      },
      date: {
        name: 'date',
        title: 'Date',
        type: 'time',
        sql: productivity.date
      }
    },

    measures: {
      recordCount: {
        name: 'recordCount',
        title: 'Record Count',
        type: 'count',
        sql: productivity.id
      },
      totalLinesOfCode: {
        name: 'totalLinesOfCode',
        title: 'Total Lines of Code',
        type: 'sum',
        sql: productivity.linesOfCode
      }
    }
  })

  return new Map([
    ['Employees', employeesCube],
    ['Departments', departmentsCube],
    ['Productivity', productivityCube]
  ])
}
