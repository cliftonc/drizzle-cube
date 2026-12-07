import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { and, eq, sql } from 'drizzle-orm'
import { defineCube } from '../src/server/cube-utils'
import { QueryExecutor } from '../src/server/executor'
import type { BaseQueryDefinition, Cube, DatabaseExecutor, QueryContext, SemanticQuery } from '../src/server/types'
import { createTestDatabaseExecutor, getTestSchema } from './helpers/test-database'
import { testSecurityContexts } from './helpers/enhanced-test-data'

const caller = testSecurityContexts.org1
const tenant = caller.organisationId
const { employees, productivity, dbTrue } = await getTestSchema()

const staff: Cube = defineCube('Staff', {
  sql: (ctx: QueryContext): BaseQueryDefinition => ({
    from: employees,
    where: eq(employees.organisationId, ctx.securityContext.organisationId)
  }),
  dimensions: {
    id: { name: 'id', type: 'number', sql: employees.id, primaryKey: true }
  },
  measures: {
    count: { name: 'count', type: 'countDistinct', sql: employees.id },
    activeCount: { name: 'activeCount', type: 'countDistinct', sql: employees.id, filters: [() => eq(employees.active, dbTrue)] },
    totalSalary: { name: 'totalSalary', type: 'sum', sql: employees.salary },
    activeSalary: { name: 'activeSalary', type: 'sum', sql: employees.salary, filters: [() => eq(employees.active, dbTrue)] },
    approxSalaries: { name: 'approxSalaries', type: 'countDistinctApprox', sql: employees.salary },
    salaryStddev: { name: 'salaryStddev', type: 'stddev', sql: employees.salary },
    salaryVariance: { name: 'salaryVariance', type: 'varianceSamp', sql: employees.salary },
    activeRate: { name: 'activeRate', type: 'calculated', calculatedSql: '100.0 * {activeCount} / NULLIF({count}, 0)' },
    activeSalaryRate: { name: 'activeSalaryRate', type: 'calculated', calculatedSql: '100.0 * {activeSalary} / NULLIF({totalSalary}, 0)' }
  }
})

const workdays: Cube = defineCube('Workdays', {
  sql: (ctx: QueryContext): BaseQueryDefinition => ({
    from: productivity,
    where: eq(productivity.organisationId, ctx.securityContext.organisationId)
  }),
  joins: {
    Staff: {
      targetCube: () => staff,
      relationship: 'belongsTo',
      on: [{ source: productivity.employeeId, target: employees.id }]
    }
  },
  dimensions: {
    id: { name: 'id', type: 'number', sql: productivity.id, primaryKey: true },
    happinessLevel: {
      name: 'happinessLevel',
      type: 'string',
      sql: sql`CASE WHEN ${productivity.happinessIndex} <= 3 THEN 'Low' WHEN ${productivity.happinessIndex} <= 6 THEN 'Medium' WHEN ${productivity.happinessIndex} <= 8 THEN 'High' ELSE 'Very High' END`
    }
  },
  measures: {
    recordCount: { name: 'recordCount', type: 'count', sql: productivity.id }
  }
})

const cubes = new Map<string, Cube>([['Staff', staff], ['Workdays', workdays]])

type StaffMeasure = 'count' | 'activeCount' | 'totalSalary' | 'activeSalary' | 'activeRate' | 'activeSalaryRate'

describe('Measures of a cube that the join repeats, grouped by the other cube', () => {
  let executor: QueryExecutor
  let db: DatabaseExecutor['db']
  let close: () => void

  beforeAll(async () => {
    const created = await createTestDatabaseExecutor()
    close = created.close
    db = created.executor.db
    executor = new QueryExecutor(created.executor)
  })

  afterAll(() => {
    close?.()
  })

  /** Each Staff measure by happiness level, over each staff member with a workday of that level once. */
  async function expectedByLevel(): Promise<Map<string, Record<StaffMeasure, number> & { ids: number[] }>> {
    const rows: { happinessIndex: number | null, id: number, active: unknown, salary: unknown }[] = await db
      .select({ happinessIndex: productivity.happinessIndex, id: employees.id, active: employees.active, salary: employees.salary })
      .from(productivity)
      .innerJoin(employees, and(eq(productivity.employeeId, employees.id), eq(employees.organisationId, tenant)))
      .where(eq(productivity.organisationId, tenant))
    const level = (index: number | null) =>
      index === null ? 'Very High' : index <= 3 ? 'Low' : index <= 6 ? 'Medium' : index <= 8 ? 'High' : 'Very High'
    const members = new Map<string, Map<number, { active: boolean, salary: number }>>()
    for (const row of rows) {
      const group = members.get(level(row.happinessIndex)) ?? new Map<number, { active: boolean, salary: number }>()
      group.set(Number(row.id), { active: Boolean(row.active), salary: Number(row.salary ?? 0) })
      members.set(level(row.happinessIndex), group)
    }
    return new Map(Array.from(members, ([group, byId]) => {
      const all = [...byId.values()]
      const active = all.filter(member => member.active)
      const totalSalary = all.reduce((total, member) => total + member.salary, 0)
      const activeSalary = active.reduce((total, member) => total + member.salary, 0)
      return [group, {
        ids: [...byId.keys()],
        count: all.length,
        activeCount: active.length,
        totalSalary,
        activeSalary,
        activeRate: 100 * active.length / all.length,
        activeSalaryRate: 100 * activeSalary / totalSalary
      }]
    }))
  }

  async function byLevel(query: SemanticQuery): Promise<Map<string, Record<string, unknown>>> {
    const data = (await executor.execute(cubes, query, caller)).data
    return new Map(data.map(row => [String(row['Workdays.happinessLevel']), row]))
  }

  it.each([
    ['a count of distinct values', ['count']],
    ['a sum beside a count of distinct values', ['totalSalary', 'count']],
    ['a calculated measure over counts of distinct values', ['activeRate']],
    ['a calculated measure over sums', ['activeSalaryRate']]
  ] satisfies [string, StaffMeasure[]][])('should count each staff member once in each group for %s', async (_label, measures) => {
    const expected = await expectedByLevel()
    const got = await byLevel({ measures: measures.map(measure => `Staff.${measure}`), dimensions: ['Workdays.happinessLevel'] })

    expect(new Set(got.keys())).toEqual(new Set(expected.keys()))
    for (const [group, values] of expected) {
      for (const measure of measures) {
        expect(Number(got.get(group)?.[`Staff.${measure}`]), `${group} ${measure}`).toBeCloseTo(values[measure], 4)
      }
    }
  })

  it('preserves approximate, statistical, and calculated measures beside a sum', async () => {
    const expected = await expectedByLevel()
    const nativeMeasures = ['Staff.approxSalaries', 'Staff.salaryStddev', 'Staff.salaryVariance']
    const got = await byLevel({
      measures: [...nativeMeasures, 'Staff.totalSalary', 'Staff.activeSalaryRate'],
      dimensions: ['Workdays.happinessLevel']
    })

    expect(new Set(got.keys())).toEqual(new Set(expected.keys()))
    for (const [group, values] of expected) {
      const row = got.get(group)
      expect(Number(row?.['Staff.totalSalary']), group).toBe(values.totalSalary)
      expect(Number(row?.['Staff.activeSalaryRate']), group).toBeCloseTo(values.activeSalaryRate, 4)

      // The engine aggregates the same staff directly, with no workday join.
      const { data: [baseline] } = await executor.execute(cubes, {
        measures: nativeMeasures,
        filters: [{ member: 'Staff.id', operator: 'equals', values: values.ids }]
      }, caller)
      expect(baseline).toBeDefined()
      for (const measure of nativeMeasures) {
        const value = baseline[measure]
        expect(row?.[measure], `${group} ${measure}`).toEqual(
          value === null ? null : expect.closeTo(Number(value), 4)
        )
      }
    }
  })

  it('should keep the groups whose count of distinct staff members passes a filter on it', async () => {
    const expected = await expectedByLevel()
    const threshold = Math.min(...Array.from(expected.values(), values => values.count))
    const got = await byLevel({
      measures: ['Staff.count'],
      dimensions: ['Workdays.happinessLevel'],
      filters: [{ member: 'Staff.count', operator: 'gt', values: [threshold] }]
    })

    const kept = Array.from(expected).filter(([, values]) => values.count > threshold)
    expect(kept.length).toBeGreaterThan(0)
    expect(new Set(got.keys())).toEqual(new Set(kept.map(([group]) => group)))
    for (const [group, values] of kept) {
      expect(Number(got.get(group)?.['Staff.count'])).toBe(values.count)
    }
  })
})
