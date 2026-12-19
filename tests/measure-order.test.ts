/**
 * Behavioral regression tests for measure and dimension order invariance,
 * ungrouped totals under declared joins, and valid filters.
 *
 * Covers the #1615 / #1708 integration contract:
 * - TimeEntries -> Employees (belongsTo, inner) yields 1,550,000 totalSalary
 *   (18 employees with time entries; employee 19 has salary 50,000 and no entries),
 *   independent of which TimeEntries measure is selected or measure order.
 * - TimeEntries -> Departments (belongsTo, inner on timeEntries.departmentId)
 *   yields 2,290,000 totalBudget for allocationType = 'meetings', independent of
 *   measure order.
 * - Dimension reordering preserves the exact group set and per-group totals
 *   without multiplying groups.
 */

import { and, eq, sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { QueryExecutor } from '../src/server/executor'
import type { Cube, SemanticQuery } from '../src/server/types'
import { testSecurityContexts } from './helpers/enhanced-test-data'
import { getTestCubes } from './helpers/test-cubes'
import { createTestDatabaseExecutor, getTestSchema } from './helpers/test-database'

interface JoinedTimeEntry {
  employeeId: number
  employeeName: string
  salary: number | null
  departmentId: number
  departmentName: string
  budget: number | null
  allocationType: string | null
  hours: number
}

const WORKING_TIME_ENTRY_MEASURES = [
  'TimeEntries.count',
  'TimeEntries.totalHours',
  'TimeEntries.avgHours',
  'TimeEntries.minHours',
  'TimeEntries.maxHours',
  'TimeEntries.totalBillableHours',
  'TimeEntries.avgBillableHours',
  'TimeEntries.distinctEmployees',
  'TimeEntries.distinctDepartments',
  'TimeEntries.distinctAllocations',
  'TimeEntries.utilizationRate',
  'TimeEntries.avgDailyHours'
] as const

const sumNumbers = (values: Iterable<number | null>) => {
  let total = 0
  for (const value of values) {
    if (value !== null) total += value
  }
  return total
}

const sumUnique = (rows: JoinedTimeEntry[], key: (row: JoinedTimeEntry) => number, value: (row: JoinedTimeEntry) => number | null) =>
  sumNumbers(new Map(rows.map(row => [key(row), value(row)])).values())

const isDefaultSeed = !process.env.TEST_DATA_SEED || process.env.TEST_DATA_SEED === '1'

describe('measure and dimension order invariance with repeated totals', () => {
  let executor: QueryExecutor
  let close: (() => void) | undefined
  let cubes: Map<string, Cube>
  let org1Entries: JoinedTimeEntry[]
  let org2Entries: JoinedTimeEntry[]
  let work: { employeeId: number; lines: number | null }[]
  let org1AllSalary: number
  let org1AllEmployees: number

  const run = async (query: SemanticQuery, context = testSecurityContexts.org1) =>
    (await executor.execute(cubes, query, context)).data

  beforeAll(async () => {
    const created = await createTestDatabaseExecutor()
    close = created.close
    executor = new QueryExecutor(created.executor)
    cubes = await getTestCubes()

    const { db } = created.executor
    const { employees, departments, timeEntries, productivity } = await getTestSchema()

    const loadEntries = async (orgId: number): Promise<JoinedTimeEntry[]> => {
      const rows = await db
        .select({
          employeeId: employees.id,
          employeeName: employees.name,
          salary: employees.salary,
          departmentId: departments.id,
          departmentName: departments.name,
          budget: departments.budget,
          allocationType: timeEntries.allocationType,
          hours: timeEntries.hours
        })
        .from(timeEntries)
        .innerJoin(employees, and(eq(employees.id, timeEntries.employeeId), eq(employees.organisationId, orgId)))
        .innerJoin(departments, and(eq(departments.id, timeEntries.departmentId), eq(departments.organisationId, orgId)))
        .where(eq(timeEntries.organisationId, orgId))
      return rows.map((row: Record<string, unknown>) => ({
        employeeId: Number(row.employeeId),
        employeeName: String(row.employeeName),
        salary: row.salary == null ? null : Number(row.salary),
        departmentId: Number(row.departmentId),
        departmentName: String(row.departmentName),
        budget: row.budget == null ? null : Number(row.budget),
        allocationType: row.allocationType == null ? null : String(row.allocationType),
        hours: Number(row.hours)
      }))
    }

    org1Entries = await loadEntries(testSecurityContexts.org1.organisationId)
    org2Entries = await loadEntries(testSecurityContexts.org2.organisationId)

    work = await db
      .select({ employeeId: productivity.employeeId, lines: productivity.linesOfCode })
      .from(productivity)
      .where(eq(productivity.organisationId, testSecurityContexts.org1.organisationId))
    const org1Staff = await db
      .select({ id: employees.id, salary: sql<number | null>`${employees.salary}` })
      .from(employees)
      .where(eq(employees.organisationId, testSecurityContexts.org1.organisationId))
    org1AllEmployees = org1Staff.length
    org1AllSalary = sumNumbers(org1Staff.map((row: { salary: number | null }) => (row.salary == null ? null : Number(row.salary))))
  })

  afterAll(() => close?.())

  const SALARY = 'Employees.totalSalary'
  const EMP_COUNT = 'Employees.count'
  const BUDGET = 'Departments.totalBudget'
  const AVG_HOURS = 'TimeEntries.avgHours'
  const TOTAL_HOURS = 'TimeEntries.totalHours'
  const ALLOCATION = 'TimeEntries.allocationType'

  const entriesByType = (entries: JoinedTimeEntry[]) => {
    const byType = new Map<string, JoinedTimeEntry[]>()
    for (const entry of entries) {
      const key = String(entry.allocationType)
      const list = byType.get(key)
      if (list) list.push(entry)
      else byType.set(key, [entry])
    }
    return byType
  }

  /** Each selected measure of the row is the total of its group's entries, counting each department's budget and employee's salary once. */
  const expectGroupTotals = (row: Record<string, unknown>, group: JoinedTimeEntry[], measures: string[]) => {
    if (measures.includes(BUDGET)) {
      expect(Number(row[BUDGET])).toBe(sumUnique(group, r => r.departmentId, r => r.budget))
    }
    if (measures.includes(SALARY)) {
      expect(Number(row[SALARY])).toBe(sumUnique(group, r => r.employeeId, r => r.salary))
    }
    if (measures.includes(TOTAL_HOURS)) {
      expect(Number(row[TOTAL_HOURS])).toBeCloseTo(sumNumbers(group.map(r => r.hours)), 3)
    }
    if (measures.includes(AVG_HOURS)) {
      expect(Number(row[AVG_HOURS])).toBeCloseTo(sumNumbers(group.map(r => r.hours)) / group.length, 3)
    }
  }

  it('counts work by the employees who booked time to a department', async () => {
    const lines = 'Productivity.avgLinesOfCode'
    const department = 'Departments.name'
    const names = [...new Set(org1Entries.map(entry => entry.departmentName))]
    for (const measures of [[TOTAL_HOURS, lines], [lines, TOTAL_HOURS]]) {
      const rows = await run({ dimensions: [department], measures })
      expect(rows.map(row => row[department]).sort()).toEqual([...names].sort())
      for (const row of rows) {
        const entries = org1Entries.filter(entry => entry.departmentName === row[department])
        const employees = new Set(entries.map(entry => entry.employeeId))
        const values = work.filter(item => employees.has(Number(item.employeeId)) && item.lines != null)
        const average = values.length ? sumNumbers(values.map(item => Number(item.lines))) / values.length : 0
        expect(Number(row[TOTAL_HOURS])).toBeCloseTo(sumNumbers(entries.map(entry => entry.hours)), 3)
        expect(Number(row[lines]), String(row[department])).toBeCloseTo(average, 3)
      }
    }
  })

  it('keeps totalSalary alone at 1,600,000 across all 19 org-1 employees', async () => {
    const rows = await run({ measures: [SALARY, EMP_COUNT] })
    expect(rows).toEqual([{ [SALARY]: 1600000, [EMP_COUNT]: 19 }])
    expect(org1AllSalary).toBe(1600000)
    expect(org1AllEmployees).toBe(19)
  })

  it.each(WORKING_TIME_ENTRY_MEASURES)(
    'keeps ungrouped totalSalary at 1,550,000 and employee count at 18 beside %s in either order',
    async teMeasure => {
      const expectedSalary = sumUnique(org1Entries, row => row.employeeId, row => row.salary)
      const expectedEmployees = new Set(org1Entries.map(row => row.employeeId)).size
      expect(expectedSalary).toBe(1550000)
      expect(expectedEmployees).toBe(18)

      for (const measures of [
        [SALARY, teMeasure],
        [teMeasure, SALARY]
      ]) {
        const rows = await run({ measures })
        expect(rows).toHaveLength(1)
        expect(Number(rows[0][SALARY])).toBe(expectedSalary)
      }

      for (const measures of [
        [EMP_COUNT, teMeasure],
        [teMeasure, EMP_COUNT]
      ]) {
        const rows = await run({ measures })
        expect(rows).toHaveLength(1)
        expect(Number(rows[0][EMP_COUNT])).toBe(expectedEmployees)
      }
    }
  )

  it.each([
    [[BUDGET]],
    [[BUDGET, SALARY]],
    [[SALARY, BUDGET]],
    [[AVG_HOURS, BUDGET, SALARY]],
    [[AVG_HOURS, SALARY, BUDGET]],
    [[SALARY, BUDGET, AVG_HOURS]],
    [[BUDGET, AVG_HOURS, SALARY]],
    [[TOTAL_HOURS, BUDGET, SALARY]],
    [[TOTAL_HOURS, SALARY, BUDGET]],
    [[SALARY, TOTAL_HOURS, BUDGET]]
  ])('computes meetings budget 2,290,000 and exact group totals for measure order %j', async measures => {
    const rows = await run({ measures, dimensions: [ALLOCATION] })

    const byType = entriesByType(org1Entries)

    // No multiplied or dropped groups
    expect(rows).toHaveLength(byType.size)
    expect(new Set(rows.map(row => String(row[ALLOCATION]))).size).toBe(byType.size)

    for (const row of rows) {
      const type = String(row[ALLOCATION])
      const group = byType.get(type)
      expect(group, `unexpected group ${type}`).toBeDefined()
      expectGroupTotals(row, group!, measures)
    }

    const meetings = rows.find(row => row[ALLOCATION] === 'meetings')
    expect(meetings).toBeDefined()
    if (isDefaultSeed) {
      expect(Number(meetings![BUDGET])).toBe(2290000)
      if (measures.includes(SALARY)) {
        expect(Number(meetings![SALARY])).toBe(1550000)
      }
    }
  })

  it('preserves meetings budget 2,290,000 and salary 1,550,000 under a valid allocation filter in every measure order', async () => {
    const meetingsEntries = org1Entries.filter(row => row.allocationType === 'meetings')
    const expectedBudget = sumUnique(meetingsEntries, r => r.departmentId, r => r.budget)
    const expectedSalary = sumUnique(meetingsEntries, r => r.employeeId, r => r.salary)
    const expectedAvgHours = sumNumbers(meetingsEntries.map(r => r.hours)) / meetingsEntries.length
    if (isDefaultSeed) {
      expect(expectedBudget).toBe(2290000)
      expect(expectedSalary).toBe(1550000)
    }

    const filter = [{ member: ALLOCATION, operator: 'equals' as const, values: ['meetings'] }]
    for (const measures of [
      [AVG_HOURS, BUDGET, SALARY],
      [AVG_HOURS, SALARY, BUDGET],
      [SALARY, BUDGET, AVG_HOURS]
    ]) {
      const rows = await run({ measures, filters: filter })
      expect(rows).toHaveLength(1)
      expect(Number(rows[0][BUDGET])).toBe(expectedBudget)
      expect(Number(rows[0][SALARY])).toBe(expectedSalary)
      expect(Number(rows[0][AVG_HOURS])).toBeCloseTo(expectedAvgHours, 3)
    }
  })

  it('preserves exact groups and entry counts regardless of dimension order (Departments.name vs Employees.name)', async () => {
    const expected = new Map<string, number>()
    for (const entry of org1Entries) {
      const key = `${entry.departmentName}\0${entry.employeeName}`
      expected.set(key, (expected.get(key) ?? 0) + 1)
    }

    const toMap = (rows: Record<string, unknown>[]) => {
      const map = new Map<string, number>()
      for (const row of rows) {
        const key = `${row['Departments.name']}\0${row['Employees.name']}`
        // Guard against duplicate/multiplied groups
        expect(map.has(key), `duplicate group ${key}`).toBe(false)
        map.set(key, Number(row['TimeEntries.count']))
      }
      return map
    }

    const deptFirst = await run({
      measures: ['TimeEntries.count'],
      dimensions: ['Departments.name', 'Employees.name']
    })
    const empFirst = await run({
      measures: ['TimeEntries.count'],
      dimensions: ['Employees.name', 'Departments.name']
    })

    const deptFirstMap = toMap(deptFirst)
    const empFirstMap = toMap(empFirst)

    expect(deptFirstMap).toEqual(expected)
    expect(empFirstMap).toEqual(expected)
    if (isDefaultSeed) {
      expect(deptFirst).toHaveLength(115)
      expect(empFirst).toHaveLength(115)
      expect(sumNumbers(deptFirstMap.values())).toBe(8881)
      expect(sumNumbers(empFirstMap.values())).toBe(8881)
    }
  })

  it('preserves multi-cube totals regardless of dimension order (employeeId vs departmentId)', async () => {
    const expected = new Map<string, JoinedTimeEntry[]>()
    for (const entry of org1Entries) {
      const key = `${entry.employeeId}:${entry.departmentId}`
      const list = expected.get(key)
      if (list) list.push(entry)
      else expected.set(key, [entry])
    }

    const normalize = (rows: Record<string, unknown>[]) => {
      const result = new Map<string, { avgHours: number; salary: number; budget: number }>()
      for (const row of rows) {
        const key = `${row['TimeEntries.employeeId']}:${row['TimeEntries.departmentId']}`
        expect(result.has(key), `duplicate group ${key}`).toBe(false)
        result.set(key, {
          avgHours: Number(row[AVG_HOURS]),
          salary: Number(row[SALARY]),
          budget: Number(row[BUDGET])
        })
      }
      return result
    }

    const measures = [AVG_HOURS, SALARY, BUDGET]
    const first = normalize(await run({ measures, dimensions: ['TimeEntries.employeeId', 'TimeEntries.departmentId'] }))
    const second = normalize(await run({ measures, dimensions: ['TimeEntries.departmentId', 'TimeEntries.employeeId'] }))

    expect(first.size).toBe(expected.size)
    expect(second.size).toBe(expected.size)
    for (const [key, group] of expected) {
      const expectedSalary = sumUnique(group, r => r.employeeId, r => r.salary)
      const expectedBudget = sumUnique(group, r => r.departmentId, r => r.budget)
      const expectedAvg = sumNumbers(group.map(r => r.hours)) / group.length

      for (const actual of [first.get(key), second.get(key)]) {
        expect(actual, `missing group ${key}`).toBeDefined()
        expect(actual!.salary).toBe(expectedSalary)
        expect(actual!.budget).toBe(expectedBudget)
        expect(actual!.avgHours).toBeCloseTo(expectedAvg, 3)
      }
    }
  })

  it('keeps tenant totals isolated across security contexts regardless of measure order', async () => {
    const org2ExpectedSalary = sumUnique(org2Entries, r => r.employeeId, r => r.salary)
    const org2ExpectedBudget = sumUnique(org2Entries, r => r.departmentId, r => r.budget)
    expect(org2ExpectedSalary).toBeGreaterThan(0)
    expect(org2ExpectedBudget).toBeGreaterThan(0)

    for (const measures of [
      [AVG_HOURS, BUDGET, SALARY],
      [SALARY, BUDGET, AVG_HOURS]
    ]) {
      const org1Rows = await run({ measures }, testSecurityContexts.org1)
      const org2Rows = await run({ measures }, testSecurityContexts.org2)
      expect(org1Rows).toHaveLength(1)
      expect(org2Rows).toHaveLength(1)
      expect(Number(org1Rows[0][SALARY])).toBe(1550000)
      expect(Number(org2Rows[0][SALARY])).toBe(org2ExpectedSalary)
      expect(Number(org2Rows[0][BUDGET])).toBe(org2ExpectedBudget)
    }
  })
})
