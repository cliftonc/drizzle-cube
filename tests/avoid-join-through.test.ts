/**
 * Tests for `avoidJoinThrough`: a cube that most other cubes belong to must not
 * become the bridge between two cubes that have their own link.
 *
 * Employees and TimeEntries both belong to Departments, and they have a direct
 * link that both cubes declare.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { and, eq } from 'drizzle-orm'
import { defineCube } from '../src/server/cube-utils'
import { JoinPathResolver } from '../src/server/resolvers/join-path-resolver'
import type { Cube, QueryContext, BaseQueryDefinition } from '../src/server/types'
import { QueryExecutor } from '../src/server/executor'
import { createTestDatabaseExecutor, getTestSchema } from './helpers/test-database'
import { TestQueryBuilder, TestExecutor } from './helpers/test-utilities'
import { testSecurityContexts } from './helpers/enhanced-test-data'

interface CubeOptions {
  avoidJoinThrough?: boolean
  /** Whether Employees and TimeEntries declare their own link */
  directLink?: boolean
}

async function createCubes({ avoidJoinThrough, directLink = true }: CubeOptions): Promise<Map<string, Cube>> {
  const { departments, employees, timeEntries } = await getTestSchema()

  const departmentsCube: Cube = defineCube('Departments', {
    avoidJoinThrough,
    sql: (ctx: QueryContext): BaseQueryDefinition => ({
      from: departments,
      where: eq(departments.organisationId, ctx.securityContext.organisationId as any)
    }),
    dimensions: {
      id: { name: 'id', type: 'number', sql: departments.id, primaryKey: true },
      name: { name: 'name', type: 'string', sql: departments.name }
    },
    measures: {}
  })

  const employeesCube: Cube = defineCube('Employees', {
    sql: (ctx: QueryContext): BaseQueryDefinition => ({
      from: employees,
      where: eq(employees.organisationId, ctx.securityContext.organisationId as any)
    }),
    joins: {
      Departments: {
        targetCube: () => departmentsCube,
        relationship: 'belongsTo',
        on: [{ source: employees.departmentId, target: departments.id }]
      },
      ...(directLink && {
        TimeEntries: {
          targetCube: () => timeEntriesCube,
          relationship: 'hasMany' as const,
          on: [{ source: employees.id, target: timeEntries.employeeId }]
        }
      })
    },
    dimensions: {
      id: { name: 'id', type: 'number', sql: employees.id, primaryKey: true },
      name: { name: 'name', type: 'string', sql: employees.name }
    },
    measures: {}
  })

  const timeEntriesCube: Cube = defineCube('TimeEntries', {
    sql: (ctx: QueryContext): BaseQueryDefinition => ({
      from: timeEntries,
      where: eq(timeEntries.organisationId, ctx.securityContext.organisationId as any)
    }),
    joins: {
      Departments: {
        targetCube: () => departmentsCube,
        relationship: 'belongsTo',
        on: [{ source: timeEntries.departmentId, target: departments.id }]
      },
      ...(directLink && {
        Employees: {
          targetCube: () => employeesCube,
          relationship: 'belongsTo' as const,
          on: [{ source: timeEntries.employeeId, target: employees.id }]
        }
      })
    },
    dimensions: {
      id: { name: 'id', type: 'number', sql: timeEntries.id, primaryKey: true }
    },
    measures: {}
  })

  return new Map([
    ['Departments', departmentsCube],
    ['Employees', employeesCube],
    ['TimeEntries', timeEntriesCube]
  ])
}

const QUERIED = new Set(['Employees', 'Departments', 'TimeEntries'])

/** The path the join planner takes when it has already joined Departments. */
function plannedPath(cubes: Map<string, Cube>): string[] | undefined {
  return new JoinPathResolver(cubes)
    .findPathPreferring('Employees', 'TimeEntries', QUERIED, new Set(['Employees', 'Departments']))
    ?.map(step => step.toCube)
}

describe('avoidJoinThrough', () => {
  describe('path selection', () => {
    it('uses the direct link instead of the avoided cube', async () => {
      expect(plannedPath(await createCubes({ avoidJoinThrough: true }))).toEqual(['TimeEntries'])
    })

    it('goes through the avoided cube when no other path exists', async () => {
      const cubes = await createCubes({ avoidJoinThrough: true, directLink: false })

      expect(plannedPath(cubes)).toEqual(['Departments', 'TimeEntries'])
      expect(new JoinPathResolver(cubes).findPath('Employees', 'TimeEntries')?.map(step => step.toCube))
        .toEqual(['Departments', 'TimeEntries'])
    })

    it('still joins to and from the avoided cube itself', async () => {
      const resolver = new JoinPathResolver(await createCubes({ avoidJoinThrough: true }))

      expect(resolver.findPath('Employees', 'Departments')?.map(step => step.toCube)).toEqual(['Departments'])
      expect(resolver.findPath('Departments', 'TimeEntries')?.map(step => step.toCube)).toEqual(['TimeEntries'])
    })

    it('does not change the path when the option is not set', async () => {
      expect(plannedPath(await createCubes({}))).toEqual(['Departments', 'TimeEntries'])
    })

    it('findPath takes a longer path around the avoided cube', async () => {
      const cubes = await createCubes({ avoidJoinThrough: true })
      const { sql, joins } = cubes.get('TimeEntries')!
      const approvals: Cube = defineCube('Approvals', { sql, joins, dimensions: {}, measures: {} })
      const reports: Cube = defineCube('Reports', {
        sql,
        joins: {
          Departments: joins!.Departments,
          Approvals: { ...joins!.Employees, targetCube: () => approvals }
        },
        dimensions: {},
        measures: {}
      })
      const resolver = new JoinPathResolver(new Map([...cubes, ['Approvals', approvals], ['Reports', reports]]))

      expect(resolver.findPath('Reports', 'Employees')?.map(step => step.toCube)).toEqual(['Approvals', 'Employees'])
    })
  })

  describe('paths longer than the search depth of findPathPreferring', () => {
    /** Start and End both belong to Tenant. A chain of `chainLength` joins also links them. */
    async function createChain(chainLength: number, avoidJoinThrough: boolean): Promise<Map<string, Cube>> {
      const { employees } = await getTestSchema()
      const names = ['Start', ...Array.from({ length: chainLength - 1 }, (_, i) => `Link${i + 1}`), 'End']
      const cubes = new Map<string, Cube>()
      const join = (targetCube: string) => ({
        targetCube,
        relationship: 'belongsTo' as const,
        on: [{ source: employees.id, target: employees.id }]
      })
      const add = (name: string, options: Partial<Cube>) =>
        cubes.set(name, defineCube(name, { sql: () => ({ from: employees }), dimensions: {}, measures: {}, ...options }))

      add('Tenant', { avoidJoinThrough })
      names.forEach((name, i) => add(name, {
        joins: {
          ...(name === 'Start' || name === 'End' ? { Tenant: join('Tenant') } : {}),
          ...(names[i + 1] ? { Next: join(names[i + 1]) } : {})
        }
      }))
      return cubes
    }

    const route = (cubes: Map<string, Cube>) =>
      new JoinPathResolver(cubes)
        .findPathPreferring('Start', 'End', new Set(['Start', 'Tenant', 'End']), new Set(['Start', 'Tenant']))
        ?.map(step => step.toCube)

    it('takes a path of six joins around the avoided cube', async () => {
      expect(route(await createChain(6, true))).toEqual(['Link1', 'Link2', 'Link3', 'Link4', 'Link5', 'End'])
    })

    it('keeps the short path when the option is not set', async () => {
      expect(route(await createChain(6, false))).toEqual(['Tenant', 'End'])
    })
  })

  describe('query execution', () => {
    let testExecutor: TestExecutor
    let close: () => void
    let expected: Array<{ employee: number; entry: number }>

    beforeAll(async () => {
      const { executor, close: cleanup } = await createTestDatabaseExecutor()
      close = cleanup
      testExecutor = new TestExecutor(
        new QueryExecutor(executor),
        await createCubes({ avoidJoinThrough: true }),
        testSecurityContexts.org1
      )
      const { employees, timeEntries } = await getTestSchema()
      const organisationId = testSecurityContexts.org1.organisationId as any
      expected = await (executor.db as any)
        .select({ employee: employees.id, entry: timeEntries.id })
        .from(timeEntries)
        .innerJoin(employees, eq(timeEntries.employeeId, employees.id))
        .where(and(eq(timeEntries.organisationId, organisationId), eq(employees.organisationId, organisationId)))
    })

    afterAll(() => close())

    it('returns only the time entries of each employee', async () => {
      const query = TestQueryBuilder.create()
        .dimensions(['Employees.id', 'Employees.name', 'Departments.name', 'TimeEntries.id'])
        .build()

      const { data } = await testExecutor.executeQuery(query)

      const pairs = data
        .filter(row => row['TimeEntries.id'] !== null)
        .map(row => `${row['Employees.id']}:${row['TimeEntries.id']}`)
        .sort()
      expect(expected.length).toBeGreaterThan(0)
      expect(pairs).toEqual(expected.map(row => `${row.employee}:${row.entry}`).sort())
    })
  })
})
