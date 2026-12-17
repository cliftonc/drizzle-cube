/**
 * Totals of linked cubes beside an average of the cube that the query starts from.
 *
 * A time entry belongs to one employee, so many entries of a group lead to the same
 * employee and department. Each counts once in the group, not only the largest one.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { and, eq, sql } from 'drizzle-orm'
import { QueryExecutor } from '../src/server/executor'
import type { Cube, SemanticQuery } from '../src/server/types'
import { createTestDatabaseExecutor, getTestSchema } from './helpers/test-database'
import { getTestCubes } from './helpers/test-cubes'
import { testSecurityContexts } from './helpers/enhanced-test-data'

const { departments, employees, timeEntries } = await getTestSchema()
const context = testSecurityContexts.org1
const [hours, salary, budget] = ['TimeEntries.avgHours', 'Employees.totalSalary', 'Departments.totalBudget']

type Entry = { type: string; date: Date; employee: number; salary: number; ownDepartment: number; department: number }

describe('Totals of several measured cubes', () => {
  let executor: QueryExecutor
  let close: () => void
  let cubes: Map<string, Cube>
  let entries: Entry[]
  let budgets: Map<number, number>

  beforeAll(async () => {
    const database = await createTestDatabaseExecutor()
    executor = new QueryExecutor(database.executor)
    close = database.close
    cubes = await getTestCubes()
    const db = (database.executor as unknown as { db: any }).db
    const ours = (table: typeof departments | typeof employees | typeof timeEntries) => eq(table.organisationId, context.organisationId)
    entries = (await db.select({
      type: timeEntries.allocationType, date: timeEntries.date, employee: employees.id, salary: sql`coalesce(${employees.salary}, 0)`,
      ownDepartment: employees.departmentId, department: timeEntries.departmentId
    }).from(timeEntries).innerJoin(employees, and(eq(timeEntries.employeeId, employees.id), ours(employees))).where(ours(timeEntries)))
      .map((row: any) => ({ ...row, date: new Date(row.date), salary: Number(row.salary) }))
    budgets = new Map((await db.select({ id: departments.id, budget: departments.budget }).from(departments).where(ours(departments)))
      .map((row: any) => [row.id, Number(row.budget)]))
  })
  afterAll(() => close?.())

  const run = async (query: SemanticQuery) => (await executor.execute(cubes, query, context)).data
  const add = (values: Iterable<number>) => [...values].reduce((total, value) => total + value, 0)
  const groupsBy = (key: (entry: Entry) => string) => {
    const groups = new Map<string, Entry[]>()
    for (const entry of entries) groups.get(key(entry))?.push(entry) ?? groups.set(key(entry), [entry])
    return [...groups]
  }
  const salaryOf = (group: Entry[]) => add(new Map(group.map(entry => [entry.employee, entry.salary])).values())

  it.each(['year', 'quarter', 'month'] as const)('adds up every salary of a %s', async granularity => {
    const rows = await run({ measures: [hours, salary], timeDimensions: [{ dimension: 'TimeEntries.date', granularity }] })
    const size = { year: 4, quarter: 7, month: 7 }[granularity]
    const startOf = (date: Date) => {
      const month = granularity === 'year' ? 0 : granularity === 'quarter' ? Math.floor(date.getUTCMonth() / 3) * 3 : date.getUTCMonth()
      return new Date(Date.UTC(date.getUTCFullYear(), month, 1)).toISOString().slice(0, size)
    }
    const expected = new Map(groupsBy(entry => startOf(entry.date)).map(([start, group]) => [start, salaryOf(group)]))
    expect(expected.size).toBeGreaterThan(0)
    expect(Object.fromEntries(rows.map(row => [new Date(row['TimeEntries.date'] as string).toISOString().slice(0, size), Number(row[salary])]))).toEqual(Object.fromEntries(expected))
  })

  it.each([[hours], ['TimeEntries.totalHours']])('adds up every salary and budget beside %s', async measure => {
    const query: SemanticQuery = { measures: [measure, salary, budget], dimensions: ['TimeEntries.allocationType'] }
    const throughEmployee = executor.analyzeQuery(cubes, query, context).joinPaths
      .some(({ path }) => path?.some(step => step.fromCube === 'Employees' && step.toCube === 'Departments'))
    const rows = await run(query)
    const expected = groupsBy(entry => entry.type).map(([type, group]) => {
      const linked = new Set(group.map(entry => throughEmployee ? entry.ownDepartment : entry.department))
      return [type, [salaryOf(group), add([...linked].map(id => budgets.get(id) ?? 0))]]
    })
    expect(Object.fromEntries(rows.map(row => [row['TimeEntries.allocationType'], [Number(row[salary]), Number(row[budget])]]))).toEqual(Object.fromEntries(expected))
  })
})
