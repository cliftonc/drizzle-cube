import Database from 'better-sqlite3'
import { and, countDistinct, eq, gt, gte, isNotNull, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { customType, int as mysqlInt, mysqlTable, varchar } from 'drizzle-orm/mysql-core'
import { drizzle as mysqlDrizzle } from 'drizzle-orm/mysql2'
import { drizzle as postgresDrizzle } from 'drizzle-orm/postgres-js'
import { integer as pgInteger, pgTable, primaryKey as pgPrimaryKey, real, uuid } from 'drizzle-orm/pg-core'
import postgres from 'postgres'
import { alias, integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { SemanticLayerCompiler } from '../src/server/compiler'
import { defineCube } from '../src/server/cube-utils'
import { LogicalPlanBuilder, LogicalPlanner } from '../src/server/logical-plan'
import { testCastHelpers } from './helpers/query-context'
import { QueryExecutor } from '../src/server/executor'
import type { DatabaseExecutor, DrizzleDatabase, SemanticQuery } from '../src/server/types'
import { createMySQLConnection } from './helpers/databases/mysql/setup'
import { testSecurityContexts } from './helpers/enhanced-test-data'
import { getTestCubes } from './helpers/test-cubes'
import { createTestDatabaseExecutor, getTestDatabaseType, getTestSchema } from './helpers/test-database'
import { TestExecutor } from './helpers/test-utilities'

describe('aggregates from related record owners', () => {
  let executor: TestExecutor
  let comparatorExecutor: TestExecutor
  let database: DatabaseExecutor
  let close: (() => void) | undefined
  const filters = [{ member: 'Productivity.linesOfCode', operator: 'gt' as const, values: [0] }]
  const level = 'Productivity.happinessLevel'
  const salary = 'Employees.totalSalary'

  beforeAll(async () => {
    const { executor: db, close: cleanup } = await createTestDatabaseExecutor()
    database = db
    close = cleanup
    const cubes = await getTestCubes()
    const employees = cubes.get('Employees')!
    const { employees: table, departments: departmentsTable, productivity, timeEntries } = await getTestSchema()
    cubes.set('Employees', {
      ...employees,
      measures: {
        ...employees.measures,
        avgActiveSalary: { name: 'avgActiveSalary', type: 'avg', sql: table.salary, filters: [() => eq(table.active, true)] },
        sumEmployeeIds: { name: 'sumEmployeeIds', type: 'sum', sql: table.id },
        doubleSalary: { name: 'doubleSalary', type: 'calculated', calculatedSql: '{totalSalary} * 2' },
        salaryRange: { name: 'salaryRange', type: 'calculated', calculatedSql: '{maxSalary} - {minSalary}' }
      }
    })
    const departments = cubes.get('Departments')!
    cubes.set('Departments', {
      ...departments,
      measures: {
        ...departments.measures,
        doubleBudget: { name: 'doubleBudget', type: 'calculated', calculatedSql: '{totalBudget} * 2' },
        countWithBudget: { name: 'countWithBudget', type: 'count', sql: departmentsTable.budget },
        countAll: { name: 'countAll', type: 'count', sql: sql`*` },
        positiveBudget: {
          name: 'positiveBudget', type: 'sum', sql: departmentsTable.budget,
          filters: [() => gt(departmentsTable.budget, 0)]
        }
      }
    })
    const workdays = cubes.get('Productivity')!
    cubes.set('Productivity', {
      ...workdays,
      dimensions: {
        ...workdays.dimensions,
        correlatedLabel: {
          name: 'correlatedLabel', type: 'string', correlatesOn: productivity.id,
          sql: sql`(select 'workday' where ${productivity.id} > 0)`
        }
      },
      measures: {
        ...workdays.measures,
        distinctHappinessScores: {
          name: 'distinctHappinessScores', type: 'number',
          sql: sql`count(distinct ${productivity.happinessIndex})`
        }
      }
    })
    const entries = cubes.get('TimeEntries')!
    cubes.set('TimeEntries', {
      ...entries,
      dimensions: {
        ...entries.dimensions,
        hoursBand: {
          name: 'hoursBand', type: 'string',
          sql: sql`case when ${timeEntries.hours} >= 4 then 'Long' else 'Short' end`
        }
      }
    })
    executor = new TestExecutor(new QueryExecutor(database), cubes, testSecurityContexts.org1)
    const registeredWorkdays = cubes.get('Productivity')!
    const customJoinCubes = new Map(cubes).set('Productivity', {
      ...registeredWorkdays,
      joins: {
        Employees: {
          ...registeredWorkdays.joins!.Employees,
          on: [{ source: productivity.employeeId, target: table.id, as: gte }]
        }
      }
    })
    comparatorExecutor = new TestExecutor(new QueryExecutor(database), customJoinCubes, testSecurityContexts.org1)
  })

  afterAll(() => close?.())

  it('counts every time entry but includes productivity once per matched employee', async () => {
    const entries = ['TimeEntries.count', 'TimeEntries.distinctEmployees']
    const work = ['Productivity.recordCount', 'Productivity.totalLinesOfCode']
    const { data: byEmployee } = await executor.executeQuery({
      measures: entries, dimensions: ['TimeEntries.employeeId']
    })
    const ids = new Set(byEmployee.map(row => Number(row['TimeEntries.employeeId'])))
    const { data: productivity } = await executor.executeQuery({
      measures: work, dimensions: ['Productivity.employeeId']
    })
    const matched = productivity.filter(row => ids.has(Number(row['Productivity.employeeId'])))
    const count = byEmployee.reduce((sum, row) => sum + Number(row[entries[0]]), 0)
    expect(count).toBeGreaterThan(ids.size)
    expect(matched.length).toBeGreaterThan(1)
    const { data } = await executor.executeQuery({ measures: [...entries, ...work] })
    expect(data).toEqual([{
      'TimeEntries.count': count,
      'TimeEntries.distinctEmployees': ids.size,
      'Productivity.recordCount': matched.reduce((sum, row) => sum + Number(row[work[0]]), 0),
      'Productivity.totalLinesOfCode': matched.reduce((sum, row) => sum + Number(row[work[1]]), 0)
    }])
  })

  async function salariesByLevel(rowFilters?: SemanticQuery['filters']) {
    const { data: employees } = await executor.executeQuery({ dimensions: ['Employees.id'], measures: [salary] })
    const { data: members } = await executor.executeQuery({ dimensions: [level, 'Productivity.employeeId'], filters: rowFilters })

    const salaries = new Map(employees.map(row => [Number(row['Employees.id']), row[salary]]))
    const totals = new Map<string, number | null>()
    for (const row of members) {
      const group = String(row[level])
      const value = salaries.get(Number(row['Productivity.employeeId']))
      if (value === null && !totals.has(group)) totals.set(group, null)
      if (value != null) totals.set(group, (totals.get(group) ?? 0) + Number(value))
    }
    return totals
  }

  it('counts each salary once per computed happiness level alongside the productivity average', async () => {
    const average = 'Productivity.avgLinesOfCode'
    const totals = await salariesByLevel()
    const { data: averages } = await executor.executeQuery({ dimensions: [level], measures: [average] })
    const { data } = await executor.executeQuery({ measures: [average, salary], dimensions: [level] })
    expect(totals.size).toBeGreaterThan(1)
    expect(new Map(data.map(row => [String(row[level]), row[salary]]))).toEqual(totals)
    expect(data).toHaveLength(averages.length)
    for (const row of averages) {
      expect(Number(data.find(group => group[level] === row[level])?.[average])).toBeCloseTo(Number(row[average]))
    }
  })

  it.each([undefined, filters])('keeps the keys plan by computed happiness level (row filter: %j)', async rowFilters => {
    const count = 'Productivity.recordCount'
    const groupQuery = { dimensions: [level], filters: rowFilters, order: { [level]: 'asc' } } satisfies SemanticQuery
    const totals = await salariesByLevel(rowFilters)
    const { data: counts } = await executor.executeQuery({ ...groupQuery, measures: [count] })
    expect(counts.length).toBeGreaterThan(1)
    expect(counts).toHaveLength(totals.size)

    const { data } = await executor.executeQuery({ ...groupQuery, measures: [count, salary] })
    expect(data).toEqual(counts.map(row => ({ ...row, [salary]: totals.get(String(row[level])) })))
  })

  it.each([
    { dimensions: ['Productivity.isWorkDay'] },
    { dimensions: [level], timeDimensions: [{ dimension: 'Productivity.date', granularity: 'year' as const }] }
  ])('preserves the computed group for regular sums and parent budgets (%j)', async grouping => {
    const lines = 'Productivity.totalLinesOfCode'
    const budget = 'Departments.totalBudget'
    const department = 'Employees.departmentId'
    const groupQuery = { ...grouping, filters: [{ member: department, operator: 'set' as const, values: [] }] }
    const { data: departments } = await executor.executeQuery({ dimensions: ['Departments.id'], measures: [budget] })
    const budgets = new Map(departments.map(row => [row['Departments.id'], Number(row[budget])]))
    const { data: members } = await executor.executeQuery({ ...groupQuery, dimensions: [...grouping.dimensions, department] })
    const { data: lineTotals } = await executor.executeQuery({ ...groupQuery, measures: [lines] })
    const { data } = await executor.executeQuery({ ...groupQuery, measures: [lines, budget] })
    const groupMembers = [...grouping.dimensions, ...(grouping.timeDimensions ?? []).map(({ dimension }) => dimension)]
    const groupKey = (row: Record<string, unknown>) => JSON.stringify(groupMembers.map(member => row[member]))
    expect(data.length).toBeGreaterThan(1)
    expect(new Map(data.map(row => [groupKey(row), Number(row[lines])]))).toEqual(
      new Map(lineTotals.map(row => [groupKey(row), Number(row[lines])]))
    )
    for (const row of data) {
      const keys = new Set(members.filter(member => groupKey(member) === groupKey(row)).map(member => member[department]))
      expect(Number(row[budget])).toBe([...keys].reduce<number>((sum, key) => sum + (budgets.get(key) ?? 0), 0))
    }
  })

  it('preserves native empty SUM and AVG results on the grouped keys route', async () => {
    const count = 'Productivity.recordCount'
    const average = 'Employees.avgSalary'
    const { data } = await executor.executeQuery({
      measures: [count, salary, average], dimensions: [level],
      filters: [{ member: 'Employees.name', operator: 'equals', values: ['Employee With NULL Salary'] }]
    })
    expect(data.length).toBeGreaterThan(0)
    for (const row of data) {
      expect(Number(row[count])).toBeGreaterThan(0)
      expect(row[salary]).toBeNull()
      expect(row[average]).toBe(0)
    }
  })

  it('keeps a correlated dimension out of the legacy keys route', async () => {
    await expect(executor.executeQuery({
      measures: ['Productivity.recordCount', salary], dimensions: ['Productivity.correlatedLabel']
    })).rejects.toMatchObject({
      reasons: [{ code: 'server.errors.mixedAggregateGrain', members: [salary] }]
    })
  })

  it('refuses the keys route when a custom join can repeat each child for several parents', async () => {
    await expect(comparatorExecutor.executeQuery({
      measures: ['Productivity.recordCount', salary], dimensions: [level]
    })).rejects.toMatchObject({
      reasons: [{ code: 'server.errors.mixedAggregateGrain', members: [salary] }]
    })
  })

  it('refuses a computed group when HAVING introduces a third measure owner', async () => {
    await expect(executor.executeQuery({
      measures: ['TimeEntries.avgHours', salary],
      dimensions: ['TimeEntries.hoursBand'],
      filters: [{ member: 'Departments.totalBudget', operator: 'gt', values: [0] }]
    })).rejects.toMatchObject({
      reasons: [{ code: 'server.errors.mixedAggregateGrain', members: [salary, 'Departments.totalBudget'] }]
    })
  })

  it.each([{ dimensions: [] }, { dimensions: ['Departments.name'] }])('refuses a department budget without a department key ($dimensions)', async ({ dimensions }) => {
    await expect(executor.executeQuery({
      measures: ['Employees.count', 'Productivity.recordCount', 'Departments.totalBudget'],
      dimensions
    })).rejects.toMatchObject({
      reasons: [{ code: 'server.errors.mixedAggregateGrain', members: ['Departments.totalBudget'] }]
    })
  })

  it('uses the displayed parent budget in calculations and HAVING when several employees share it', async () => {
    const key = 'Employees.departmentId'
    const budget = 'Departments.totalBudget'
    const doubled = 'Departments.doubleBudget'
    const query = { measures: ['Employees.avgSalary', budget, doubled], dimensions: [key] }
    const { data } = await executor.executeQuery(query)
    const departments = await executor.executeQuery({ dimensions: ['Departments.id'], measures: [budget] })
    const budgets = new Map(departments.data.map(row => [row['Departments.id'], Number(row[budget])]))
    expect(data.length).toBeGreaterThan(1)
    for (const row of data) {
      const value = budgets.get(row[key])
      expect(value).toBeDefined()
      expect(row[budget]).toBe(value)
      expect(row[doubled]).toBe(2 * value!)
    }
    for (const member of [budget, doubled]) {
      const cutoff = Math.max(...data.map(row => Number(row[member])))
      const filtered = await executor.executeQuery({ ...query, filters: [{ member, operator: 'gt', values: [cutoff] }] })
      expect(filtered.data).toEqual([])
    }
  })

  it('refuses a hasOne subtotal shared across multiple records in an output group', async () => {
    const cubes = await getTestCubes()
    const cube = cubes.get('Employees')!
    const { employees, departments } = await getTestSchema()
    cubes.set('Employees', {
      ...cube,
      joins: {
        ...cube.joins,
        Departments: {
          targetCube: cubes.get('Departments')!, relationship: 'hasOne', sqlJoinType: 'inner',
          on: [{ source: employees.id, target: departments.id }]
        }
      }
    })
    const run = new TestExecutor(new QueryExecutor(database), cubes, testSecurityContexts.org1)
    await expect(run.executeQuery({
      measures: ['Employees.avgSalary', 'Departments.totalBudget', 'Productivity.recordCount']
    })).rejects.toMatchObject({
      reasons: [{ code: 'server.errors.mixedAggregateGrain', members: ['Departments.totalBudget'] }]
    })
  })

  it('counts distinct department IDs across repeated parent subtotals', async () => {
    const { employees, departments } = await getTestSchema()
    const { organisationId } = testSecurityContexts.org1
    const [expected] = await database.db.select({ n: countDistinct(departments.id) })
      .from(employees)
      .innerJoin(departments, eq(employees.departmentId, departments.id))
      .where(and(eq(employees.organisationId, organisationId), eq(departments.organisationId, organisationId)))
    const { data } = await executor.executeQuery({
      measures: ['Employees.count', 'Productivity.recordCount', 'Departments.count']
    })
    expect(Number(expected.n)).toBeGreaterThan(1)
    expect(data).toHaveLength(1)
    expect(Number(data[0]['Departments.count'])).toBe(Number(expected.n))
  })

  describe('time entry aggregates', () => {
    const avgHours = 'TimeEntries.avgHours'
    const totalHours = 'TimeEntries.totalHours'
    const budget = 'Departments.totalBudget'
    const date = 'TimeEntries.date'
    const allocation = 'TimeEntries.allocationType'
    const employee = 'TimeEntries.employeeId'
    const department = 'TimeEntries.departmentId'
    // Excludes days from both the first and second quarter.
    const dateRange = ['2024-02-01', '2024-05-31']

    interface Entry {
      entry_date: Date | string
      allocation: string
      hours: number | string
      employee_id: number
      department_id: number
      salary: number | string | null
      budget: number | string | null
    }

    let entries: Entry[]

    beforeAll(async () => {
      const { timeEntries, employees, departments } = await getTestSchema()
      const { organisationId } = testSecurityContexts.org1
      entries = await database.db.select({
        entry_date: timeEntries.date,
        allocation: timeEntries.allocationType,
        hours: timeEntries.hours,
        employee_id: timeEntries.employeeId,
        department_id: timeEntries.departmentId,
        salary: employees.salary,
        budget: departments.budget
      }).from(timeEntries)
        .leftJoin(employees, and(eq(employees.id, timeEntries.employeeId), eq(employees.organisationId, organisationId)))
        .leftJoin(departments, and(eq(departments.id, timeEntries.departmentId), eq(departments.organisationId, organisationId)))
        .where(eq(timeEntries.organisationId, organisationId))
    })

    function calendarDate(value: unknown) {
      return (value instanceof Date ? value.toISOString() : String(value)).slice(0, 10)
    }

    function ownerTotal(
      group: Entry[],
      id: 'employee_id' | 'department_id',
      measure: 'salary' | 'budget'
    ) {
      const byId = new Map<number, number>()
      for (const entry of group) {
        if (entry[measure] != null) byId.set(Number(entry[id]), Number(entry[measure]))
      }
      return byId.size ? [...byId.values()].reduce((sum, value) => sum + value, 0) : null
    }

    async function expectEntryTotals(
      dimensions: string[],
      options: { granularity?: 'year' | 'quarter'; range?: string[]; includeBudget?: boolean } = {}
    ) {
      const { granularity, range, includeBudget } = options
      const groupMembers = granularity ? [...dimensions, date] : dimensions
      const groupKey = (row: Record<string, unknown>) => JSON.stringify(groupMembers.map(member => {
        if (member === date) return calendarDate(row[member])
        if (member === employee || member === department) return Number(row[member])
        return row[member]
      }))
      const groups = new Map<string, Entry[]>()
      for (const entry of entries) {
        const day = calendarDate(entry.entry_date)
        if (range && (day < range[0] || day > range[1])) continue
        const month = Number(day.slice(5, 7))
        const bucketMonth = granularity === 'quarter' ? 1 + 3 * Math.floor((month - 1) / 3) : 1
        const key = groupKey({
          [allocation]: entry.allocation,
          [employee]: entry.employee_id,
          [department]: entry.department_id,
          [date]: `${day.slice(0, 4)}-${String(bucketMonth).padStart(2, '0')}-01`
        })
        const group = groups.get(key) ?? []
        group.push(entry)
        groups.set(key, group)
      }
      expect(groups.size).toBeGreaterThan(0)

      const { data } = await executor.executeQuery({
        dimensions,
        measures: includeBudget ? [avgHours, salary, budget] : [avgHours, salary],
        timeDimensions: granularity || range ? [{ dimension: date, granularity, dateRange: range }] : undefined
      })
      expect(data).toHaveLength(groups.size)
      for (const row of data) {
        if (!granularity) expect(row).not.toHaveProperty([date])
        const key = groupKey(row)
        const group = groups.get(key)
        expect(group, key).toBeDefined()
        if (!group) throw new Error(`Unexpected or repeated group ${key}`)

        const hours = group.reduce((sum, entry) => sum + Number(entry.hours), 0)
        expect(Number(row[avgHours]), key).toBeCloseTo(hours / group.length, 5)
        expect(row[salary], key).toBe(ownerTotal(group, 'employee_id', 'salary'))
        if (includeBudget) expect(row[budget], key).toBe(ownerTotal(group, 'department_id', 'budget'))
        groups.delete(key)
      }
    }

    it.each(['year', 'quarter'] as const)('counts salaries by employee within each %s bucket', async granularity => {
      await expectEntryTotals([], { granularity })
    })

    it('groups by allocation and quarter within a partial date range', async () => {
      await expectEntryTotals([allocation], { granularity: 'quarter', range: dateRange })
    })

    it('filters entries by date without adding a grouping bucket', async () => {
      await expectEntryTotals([], { range: dateRange })
    })

    it.each([
      { child: avgHours, dimensions: [allocation], affected: [salary, budget] },
      { child: totalHours, dimensions: [allocation], affected: [salary, budget] },
      { child: avgHours, dimensions: ['TimeEntries.hoursBand'], affected: [salary, budget] },
      { child: avgHours, dimensions: [employee], affected: [budget] },
      { child: avgHours, dimensions: [department], affected: [salary] }
    ])('refuses subtotals for $affected with $child grouped by $dimensions', async ({ child, dimensions, affected }) => {
      await expect(executor.executeQuery({
        measures: [child, salary, budget],
        dimensions
      })).rejects.toMatchObject({
        reasons: [{ code: 'server.errors.mixedAggregateGrain', members: affected }]
      })
    })

    it('retains three-owner totals when both parent IDs are grouped', async () => {
      await expectEntryTotals([employee, department], { includeBudget: true })
    })
  })

  it.each([
    { measures: ['Productivity.distinctHappinessScores', salary], parent: salary },
    { measures: ['Productivity.recordCount', 'Employees.avgActiveSalary'], parent: 'Employees.avgActiveSalary' }
  ])('refuses unsupported keys aggregation for $measures', async ({ measures, parent }) => {
    await expect(executor.executeQuery({
      measures, dimensions: [level]
    })).rejects.toMatchObject({
      reasons: [{ code: 'server.errors.mixedAggregateGrain', members: [parent] }]
    })
  })

  async function qualifyingRecords() {
    const qualifying = await executor.executeQuery({
      dimensions: ['Productivity.employeeId'],
      filters
    })
    const employeeIds = new Set(qualifying.data.map(row => Number(row['Productivity.employeeId'])))
    const employeeRows = await executor.executeQuery({
      dimensions: ['Employees.id', 'Employees.departmentId'],
      measures: ['Employees.totalSalary']
    })
    const budgets = await executor.executeQuery({
      dimensions: ['Departments.id'],
      measures: ['Departments.totalBudget']
    })
    const budgetsById = new Map(budgets.data.map(row => [Number(row['Departments.id']), Number(row['Departments.totalBudget'])]))
    const employees = employeeRows.data.filter(row =>
      employeeIds.has(Number(row['Employees.id'])) && budgetsById.has(Number(row['Employees.departmentId']))
    )
    const departments = new Set(employees.map(row => Number(row['Employees.departmentId'])))
    expect(employees.length).toBeGreaterThan(departments.size)
    return { employees, departments, budgetsById }
  }

  it('sums multiple columns per employee while counting the shared department budget once', async () => {
    const { employees, departments, budgetsById } = await qualifyingRecords()

    const { data } = await executor.executeQuery({
      measures: ['Employees.totalSalary', 'Departments.totalBudget', 'Employees.sumEmployeeIds'],
      filters
    })

    expect(data).toHaveLength(1)
    const row = data[0]
    expect([
      Number(row['Employees.totalSalary']),
      Number(row['Departments.totalBudget']),
      Number(row['Employees.sumEmployeeIds'])
    ]).toEqual([
      employees.reduce((total, row) => total + Number(row['Employees.totalSalary']), 0),
      [...departments].reduce((total, id) => total + (budgetsById.get(id) ?? 0), 0),
      employees.reduce((total, row) => total + Number(row['Employees.id']), 0)
    ])
  })

  it.each([
    ['Departments.avgBudget', (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length],
    ['Departments.minBudget', (values: number[]) => Math.min(...values)],
    ['Departments.maxBudget', (values: number[]) => Math.max(...values)],
    ['Departments.count', (values: number[]) => values.length],
    ['Departments.countWithBudget', (values: number[]) => values.length]
  ])('sums each employee once alongside %s', async (measure, expectedBudget) => {
    const { employees, departments, budgetsById } = await qualifyingRecords()
    const values = [...departments].map(id => budgetsById.get(id)!)
    const { data } = await executor.executeQuery({
      measures: ['Employees.totalSalary', measure],
      filters
    })

    expect(data).toHaveLength(1)
    expect(Number(data[0]['Employees.totalSalary'])).toBe(employees.reduce((total, row) => total + Number(row['Employees.totalSalary']), 0))
    expect(Number(data[0][measure])).toBeCloseTo(expectedBudget(values))
  })

  it.each([
    {
      measures: ['Employees.totalSalary', 'Departments.totalBudget'],
      filters: [...filters, { member: 'Employees.totalSalary', operator: 'gt', values: [1000000] }]
    },
    {
      measures: ['Productivity.avgLinesOfCode', 'Employees.totalSalary'],
      dimensions: ['Productivity.happinessLevel'],
      filters: [{ member: 'Employees.totalSalary', operator: 'gt', values: [1000000] }]
    },
    {
      measures: ['Productivity.recordCount', salary],
      dimensions: [level],
      filters: [{ member: 'Productivity.avgLinesOfCode', operator: 'gt', values: [5] }]
    },
    {
      measures: ['Productivity.avgLinesOfCode'],
      dimensions: ['Productivity.happinessLevel'],
      filters: [{ member: 'Employees.totalSalary', operator: 'gt', values: [1000000] }]
    },
    {
      measures: ['Employees.totalSalary', 'Departments.totalBudget'],
      filters,
      timeDimensions: [{ dimension: 'Productivity.date', granularity: 'year' }]
    },
    {
      measures: ['Employees.totalSalary', 'Departments.totalBudget'],
      dimensions: ['Employees.departmentId'],
      filters: [...filters, { member: 'Employees.totalSalary', operator: 'gt', values: [1000000] }]
    },
    {
      measures: ['Employees.totalSalary'],
      dimensions: ['Employees.departmentId', 'Employees.name', 'Productivity.linesOfCode'],
      filters: [...filters, { member: 'Departments.totalBudget', operator: 'gt', values: [10000000] }]
    },
    {
      measures: ['Employees.doubleSalary'],
      dimensions: ['Employees.departmentId', 'Employees.name', 'Productivity.linesOfCode'],
      filters: [...filters, { member: 'Departments.totalBudget', operator: 'gt', values: [10000000] }]
    },
    { measures: ['Employees.doubleSalary', 'Departments.totalBudget'], filters },
    {
      measures: ['Employees.minSalary', 'Departments.totalBudget'],
      filters: [...filters, { member: 'Employees.doubleSalary', operator: 'gt', values: [2000000] }]
    },
    { measures: ['Employees.totalSalary', 'Departments.countAll'], filters },
    { measures: ['Employees.totalSalary', 'Departments.positiveBudget'], filters }
  ] satisfies SemanticQuery[])('refuses the mixed fallback for %j', async query => {
    await expect(executor.executeQuery(query)).rejects.toThrow(/cannot preserve aggregate totals.*joined rows/i)
  })

  it('keeps the parent subtotal when the computed group also identifies one employee', async () => {
    const query = {
      measures: ['Productivity.avgLinesOfCode', 'Employees.totalSalary'],
      dimensions: ['Productivity.happinessLevel', 'Productivity.employeeId']
    }
    const { data } = await executor.executeQuery(query)
    const filtered = await executor.executeQuery({
      ...query, filters: [{ member: 'Productivity.avgLinesOfCode', operator: 'gt', values: [0] }]
    })
    const expected = data.filter(row => Number(row['Productivity.avgLinesOfCode']) > 0)
    expect(expected.length).toBeGreaterThan(0)
    expect(filtered.data).toHaveLength(expected.length)
    expect(filtered.data).toEqual(expect.arrayContaining(expected))
  })

  it.each([true, false])('keeps a parent average in HAVING when grouped by its FK (selected: %s)', async selected => {
    const dimensions = ['Productivity.happinessLevel', 'Productivity.employeeId']
    const child = 'Productivity.avgLinesOfCode'
    const parent = 'Employees.avgSalary'
    const measures = selected ? [child, parent] : [child]
    const { data } = await executor.executeQuery({ dimensions, measures: [child, parent] })
    const expected = data.filter(row => Number(row[parent]) > 100000).map(row =>
      Object.fromEntries([...dimensions, ...measures].map(key => [key, row[key]])))
    expect(expected.length).toBeGreaterThan(0)
    expect(expected.length).toBeLessThan(data.length)
    const result = await executor.executeQuery({
      dimensions, measures, filters: [{ member: parent, operator: 'gt', values: [100000] }]
    })
    expect(result.data).toHaveLength(expected.length)
    expect(result.data).toEqual(expect.arrayContaining(expected))
  })

  it('keeps calculated measures and HAVING that use duplicate-insensitive inputs', async () => {
    const { employees, budgetsById } = await qualifyingRecords()
    const { data } = await executor.executeQuery({
      measures: ['Employees.salaryRange', 'Employees.countDistinctDepartments', 'Departments.totalBudget'],
      dimensions: ['Employees.departmentId'],
      filters: [...filters, { member: 'Employees.maxSalary', operator: 'gt', values: [0] }]
    })
    const salariesByDepartment = new Map<number, number[]>()
    for (const row of employees) {
      const id = Number(row['Employees.departmentId'])
      const salaries = salariesByDepartment.get(id) ?? []
      salaries.push(Number(row['Employees.totalSalary']))
      salariesByDepartment.set(id, salaries)
    }
    const matchingDepartments = [...salariesByDepartment].filter(([, salaries]) => Math.max(...salaries) > 0)
    expect(data).toHaveLength(matchingDepartments.length)
    for (const row of data) {
      const id = Number(row['Employees.departmentId'])
      const salaries = salariesByDepartment.get(id)!
      expect(Number(row['Employees.salaryRange'])).toBe(Math.max(...salaries) - Math.min(...salaries))
      expect(Number(row['Employees.countDistinctDepartments'])).toBe(1)
      expect(Number(row['Departments.totalBudget'])).toBe(budgetsById.get(id))
    }
  })

  it('keeps a mixed parent aggregate when the complete witness key defines the group', async () => {
    const query: SemanticQuery = {
      measures: ['Employees.totalSalary', 'Departments.totalBudget'],
      dimensions: ['Employees.departmentId', 'Employees.name', 'Productivity.id'],
      filters,
      order: { 'Productivity.id': 'asc' },
      limit: 1
    }
    const expected = await executor.executeQuery(query)
    const result = await executor.executeQuery({
      ...query,
      filters: [...filters, { member: 'Employees.totalSalary', operator: 'gte', values: [0] }]
    })
    expect(expected.data).toHaveLength(1)
    expect(result.data).toEqual(expected.data)
  })
})

it.skipIf(getTestDatabaseType() !== 'postgres')('uses native AVG for REAL values on the grouped keys route', async () => {
  const owners = pgTable('avg_owners', { id: pgInteger().primaryKey(), amount: real() })
  const events = pgTable('avg_events', { id: pgInteger().primaryKey(), ownerId: pgInteger('owner_id') })
  const ownerCube = defineCube('Owners', {
    sql: () => ({ from: owners, where: sql`true` }),
    dimensions: { id: { name: 'id', type: 'number', sql: owners.id, primaryKey: true } },
    measures: { average: { name: 'average', type: 'avg', sql: owners.amount } }
  })
  const eventCube = defineCube('Events', {
    sql: () => ({ from: events, where: sql`true` }),
    dimensions: { bucket: { name: 'bucket', type: 'string', sql: sql`case when ${events.id} > ${0} then 'All' end` } },
    measures: { count: { name: 'count', type: 'count', sql: events.id } },
    joins: { Owners: { targetCube: ownerCube, relationship: 'belongsTo', on: [{ source: events.ownerId, target: owners.id }] } }
  })
  const client = postgres(process.env.TEST_DATABASE_URL ?? 'postgresql://test:test@localhost:54333/drizzle_cube_test', { max: 1 })
  try {
    await client.unsafe(`
      CREATE TEMP TABLE avg_owners (id integer PRIMARY KEY, amount real);
      CREATE TEMP TABLE avg_events (id integer PRIMARY KEY, owner_id integer);
      INSERT INTO avg_owners VALUES (1, 16777216), (2, 1);
      INSERT INTO avg_events VALUES (1, 1), (2, 1), (3, 2);
    `).simple()
    const layer = new SemanticLayerCompiler({ drizzle: postgresDrizzle(client), engineType: 'postgres' })
    layer.registerCube(ownerCube)
    layer.registerCube(eventCube)
    const { data } = await layer.execute({ measures: ['Events.count', 'Owners.average'], dimensions: ['Events.bucket'] }, {})
    expect(data).toEqual([{ 'Events.bucket': 'All', 'Events.count': 3, 'Owners.average': 8388608.5 }])
  } finally {
    await client.end()
  }
})

it.each([
  { keyName: 'budget_id', composite: false, cast: false },
  { keyName: 'id', composite: false, cast: false },
  { keyName: 'id', composite: true, cast: false },
  { keyName: 'id', composite: false, cast: true }
])('preserves the budget row identity ($keyName, composite=$composite, cast=$cast)', async ({ keyName, composite, cast }) => {
  const departments = sqliteTable('departments', { id: integer().primaryKey() })
  const budgets = sqliteTable('budgets', {
    id: integer(keyName).primaryKey(), departmentId: integer('department_id'), amount: integer()
  })
  const employees = sqliteTable('employees', {
    id: integer().primaryKey(), budgetId: integer('budget_id'), ref: text(),
    departmentId: integer('department_id'), otherId: integer('other_id'), salary: integer()
  })
  const departmentCube = defineCube('Departments', {
    sql: () => ({
      from: departments, where: sql`true`,
      joins: [{ table: budgets, on: eq(departments.id, budgets.departmentId), type: 'inner' }]
    }),
    dimensions: {
      id: { name: 'id', type: 'number', sql: departments.id, primaryKey: true },
      budgetId: { name: 'budgetId', type: 'number', sql: budgets.id }
    },
    measures: { budget: { name: 'budget', type: 'sum', sql: budgets.amount } }
  })
  const otherBudgets = defineCube('OtherBudgets', {
    sql: () => ({ from: budgets, where: sql`true` }),
    dimensions: { id: { name: 'id', type: 'number', sql: budgets.id } },
    measures: {}
  })
  const employeeCube = defineCube('Employees', {
    sql: () => ({ from: employees, where: sql`true` }),
    dimensions: {
      budgetId: { name: 'budgetId', type: 'number', sql: employees.budgetId },
      band: { name: 'band', type: 'string', sql: sql`case when ${employees.salary} > 0 then 'paid' end` }
    },
    measures: {
      average: { name: 'average', type: 'avg', sql: employees.salary },
      salary: { name: 'salary', type: 'sum', sql: employees.salary }
    },
    joins: {
      Departments: {
        targetCube: departmentCube, relationship: 'belongsTo', sqlJoinType: 'inner',
        on: [
          ...(composite ? [{ source: employees.departmentId, target: departments.id }] : []),
          cast
            ? {
                source: employees.ref, target: budgets.id,
                as: (source, target) => eq(sql`cast(substr(${source}, 2) as integer)`, target)
              }
            : { source: employees.budgetId, target: budgets.id }
        ]
      },
      OtherBudgets: {
        targetCube: otherBudgets, relationship: 'belongsTo', sqlJoinType: 'left',
        on: [{ source: employees.otherId, target: budgets.id }]
      }
    }
  })

  const database = new Database(':memory:')
  try {
    database.exec(`
      CREATE TABLE departments (id INTEGER PRIMARY KEY);
      CREATE TABLE budgets (${keyName} INTEGER PRIMARY KEY, department_id INTEGER, amount INTEGER);
      CREATE TABLE employees (id INTEGER PRIMARY KEY, budget_id INTEGER, ref TEXT, department_id INTEGER, other_id INTEGER, salary INTEGER);
      INSERT INTO departments VALUES (1);
      INSERT INTO budgets VALUES (10, 1, 100), (20, 1, 200);
      INSERT INTO employees VALUES (1, 10, 'B10', 1, 10, 50), (2, 20, 'B20', 1, 10, 70);
    `)
    const layer = new SemanticLayerCompiler({ drizzle: drizzle(database), engineType: 'sqlite' })
    layer.registerCube(employeeCube)
    layer.registerCube(departmentCube)
    layer.registerCube(otherBudgets)
    for (const salary of ['Employees.average', 'Employees.salary']) {
      const measures = [salary, 'Departments.budget']
      const dimensions = ['Departments.id']
      const diagnostic = { reasons: [{
        code: 'server.errors.mixedAggregateGrain',
        members: cast ? expect.arrayContaining(['Departments.budget']) : ['Departments.budget']
      }] }
      for (const extra of [[], ['OtherBudgets.id'], ['OtherBudgets.id', 'Employees.band']]) {
        await expect(layer.execute({ measures, dimensions: [...dimensions, ...extra] }, {})).rejects.toMatchObject(diagnostic)
      }
      for (const key of ['Departments.budgetId', 'Employees.budgetId']) {
        const query = { measures, dimensions: [...dimensions, key], order: { [key]: 'asc' as const } }
        if (cast) {
          await expect(layer.execute(query, {})).rejects.toMatchObject(diagnostic)
          continue
        }
        const { data } = await layer.execute(query, {})
        expect(data).toEqual([
          { 'Departments.id': 1, [key]: 10, [salary]: 50, 'Departments.budget': 100 },
          { 'Departments.id': 1, [key]: 20, [salary]: 70, 'Departments.budget': 200 }
        ])
      }
    }
  } finally {
    database.close()
  }
})

it('preserves case-sensitive join matches across SQLite subtotal grouping', async () => {
  const departments = sqliteTable('departments', { id: integer().primaryKey() })
  const budgets = sqliteTable('budgets', {
    id: integer().primaryKey(), departmentId: integer(), code: text(), amount: integer()
  })
  const employees = sqliteTable('employees', { ref: text(), salary: integer() })
  const parent = defineCube('Departments', {
    sql: () => ({ from: departments, where: sql`true`,
      joins: [{ table: budgets, on: eq(departments.id, budgets.departmentId), type: 'inner' }] }),
    dimensions: {
      id: { name: 'id', type: 'number', primaryKey: true, sql: departments.id },
      code: { name: 'code', type: 'string', sql: budgets.code },
      budgetId: { name: 'budgetId', type: 'number', sql: budgets.id }
    },
    measures: { budget: { name: 'budget', type: 'sum', sql: budgets.amount } }
  })
  const child = defineCube('Employees', {
    sql: () => ({ from: employees, where: sql`true` }),
    dimensions: {},
    measures: { average: { name: 'average', type: 'avg', sql: employees.salary } },
    joins: { Departments: { targetCube: parent, relationship: 'belongsTo', sqlJoinType: 'inner',
      on: [{ source: employees.ref, target: budgets.code }] } }
  })
  const database = new Database(':memory:')
  try {
    database.exec(`
      CREATE TABLE departments (id INTEGER PRIMARY KEY);
      CREATE TABLE budgets (id INTEGER PRIMARY KEY, departmentId INTEGER, code TEXT COLLATE NOCASE, amount INTEGER);
      CREATE TABLE employees (ref TEXT COLLATE BINARY, salary INTEGER);
      INSERT INTO departments VALUES (1);
      INSERT INTO budgets VALUES (3, 1, 'A', 100), (4, 1, 'a', 200);
      INSERT INTO employees VALUES ('A', 50), ('a', 70);
    `)
    const layer = new SemanticLayerCompiler({ drizzle: drizzle(database), engineType: 'sqlite' })
    layer.registerCube(child)
    layer.registerCube(parent)
    const measures = ['Employees.average', 'Departments.budget']
    await expect(layer.execute({ measures, dimensions: ['Departments.id', 'Departments.code'] }, {}))
      .rejects.toMatchObject({ reasons: [{ code: 'server.errors.mixedAggregateGrain' }] })
    const { data } = await layer.execute({ measures, dimensions: ['Departments.id', 'Departments.budgetId'],
      order: { 'Departments.budgetId': 'asc' } }, {})
    expect(data).toEqual([
      { 'Departments.id': 1, 'Departments.budgetId': 3, 'Employees.average': 50, 'Departments.budget': 100 },
      { 'Departments.id': 1, 'Departments.budgetId': 4, 'Employees.average': 70, 'Departments.budget': 200 }
    ])
  } finally {
    database.close()
  }
})

describe('mixed measures through repeated lookups', () => {
  const visits = sqliteTable('visits', {
    id: integer().primaryKey(), party: integer(), tag: integer(), day: integer({ mode: 'timestamp' }), label: text()
  })
  const parties = sqliteTable('parties', { id: integer().primaryKey(), branch: integer(), code: integer() })
  const branches = sqliteTable('branches', { id: integer().primaryKey() })
  const docs = sqliteTable('docs', { id: integer().primaryKey(), owner: integer(), amount: integer(), code: integer(), label: text() })
  const measures = ['Visits.count', 'Documents.owner', 'Documents.amount']
  const by = (member: string) => ({ measures, dimensions: [member], order: { [member]: 'asc' as const } })
  const row = (count: number, documents: number, amount: number) =>
    ({ 'Visits.count': count, 'Documents.owner': documents, 'Documents.amount': amount })

  const helpers = sqliteTable('helpers', { id: integer().primaryKey(), doc: integer() })
  type Path = 'direct' | 'extra' | 'reverse' | 'code' | 'nocase' | 'lookup' | 'duplicate'
  async function check(path: Path, test: (layer: SemanticLayerCompiler, db: Database.Database) => Promise<void>) {
    const db = new Database(':memory:')
    try {
      db.exec(`
        CREATE TABLE visits(id INTEGER PRIMARY KEY, party INTEGER, tag INTEGER, day INTEGER, label TEXT COLLATE NOCASE);
        CREATE TABLE parties(id INTEGER PRIMARY KEY, branch INTEGER, code INTEGER COLLATE NOCASE);
        CREATE TABLE branches(id INTEGER PRIMARY KEY);
        CREATE TABLE docs(id INTEGER PRIMARY KEY, owner INTEGER, amount INTEGER, code INTEGER COLLATE ${path === 'nocase' ? 'NOCASE' : 'BINARY'}, label TEXT COLLATE NOCASE);
        CREATE TABLE helpers(id INTEGER PRIMARY KEY, doc INTEGER);
        INSERT INTO helpers VALUES(101,101),(102,102),(103,103),(104,101);
        INSERT INTO visits VALUES(1,10,1,0,'X'),(2,10,2,86400,'x'),(3,20,1,0,'Z');
        INSERT INTO parties VALUES(10,1,'A'),(20,2,'B');
        INSERT INTO branches VALUES(1),(2);
        INSERT INTO docs VALUES(101,10,5,'A','a'),(102,10,0,'a',NULL),(103,20,5,'B','B');
      `)
      const layer = new SemanticLayerCompiler({ drizzle: drizzle(db), engineType: 'sqlite' })
      layer.registerCube(defineCube('Visits', {
        sql: () => ({ from: visits, where: sql`true` }),
        dimensions: {
          party: { name: 'party', type: 'number', sql: visits.party },
          tag: { name: 'tag', type: 'number', sql: visits.tag },
          day: { name: 'day', type: 'time', sql: visits.day }
        },
        measures: {
          count: { name: 'count', type: 'count', sql: visits.id },
          labels: { name: 'labels', type: 'countDistinct', sql: visits.label },
          first: { name: 'first', type: 'min', sql: visits.label },
          last: { name: 'last', type: 'max', sql: visits.label }
        },
        joins: path === 'reverse' ? {} : { party: { targetCube: 'Parties', relationship: 'belongsTo',
          on: [{ source: visits.party, target: parties.id }] } }
      }))
      layer.registerCube(defineCube('Parties', {
        sql: () => ({ from: parties, where: sql`true` }),
        dimensions: {
          id: { name: 'id', type: 'number', sql: parties.id },
          code: { name: 'code', type: 'number', sql: parties.code },
          category: { name: 'category', type: 'number', sql: sql`${parties.id} % ${10}` }
        },
        measures: {},
        joins: path === 'extra' ? { branch: { targetCube: 'Branches', relationship: 'belongsTo',
          on: [{ source: parties.branch, target: branches.id }] } } : {
          ...(path === 'reverse' && { visits: { targetCube: 'Visits', relationship: 'hasMany' as const,
            on: [{ source: parties.id, target: visits.party }] } }),
          docs: { targetCube: 'Documents', relationship: 'hasMany', on: path === 'code' || path === 'nocase'
            ? [{ source: parties.code, target: docs.code }] : [{ source: parties.id, target: docs.owner }] }
        }
      }))
      if (path === 'extra') {
        db.exec('UPDATE docs SET owner = owner / 10')
        layer.registerCube(defineCube('Branches', {
          sql: () => ({ from: branches, where: sql`true` }), dimensions: {}, measures: {},
          joins: { docs: { targetCube: 'Documents', relationship: 'hasMany', on: [{ source: branches.id, target: docs.owner }] } }
        }))
      }
      layer.registerCube(defineCube('Documents', {
        sql: () => ({
          from: docs, where: sql`true`,
          joins: path === 'lookup' || path === 'duplicate'
            ? [{ type: 'left', table: helpers, on: eq(docs.id, path === 'lookup' ? helpers.id : helpers.doc) }] : []
        }),
        dimensions: {
          Owner: { name: 'Owner', type: 'number', sql: docs.owner },
          value: { name: 'value', type: 'number', sql: docs.amount }
        },
        measures: {
          owner: { name: 'owner', type: 'count', sql: docs.id },
          codes: { name: 'codes', type: 'countDistinct', sql: docs.code },
          first: { name: 'first', type: 'min', sql: docs.label },
          last: { name: 'last', type: 'max', sql: docs.label },
          ids: { name: 'ids', type: 'countDistinct', sql: docs.id },
          average: { name: 'average', type: 'avg', sql: docs.amount },
          amount: { name: 'amount', type: 'sum', sql: docs.amount },
          all: { name: 'all', type: 'count', sql: sql`*` },
          net: { name: 'net', type: 'sum', sql: sql`distinct ${docs.amount}` },
          unique: { name: 'unique', type: 'count', sql: sql`distinct ${docs.amount}` }
        }
      }))
      await test(layer, db)
    } finally {
      db.close()
    }
  }

  it.each(['direct', 'reverse', 'extra', 'code'] as const)('counts each contribution once (%s)', path =>
    check(path, async (layer, db) => {
      expect.soft((await layer.execute({ measures }, {})).data).toEqual([row(3, 3, 10)])
      expect.soft((await layer.execute(by('Visits.party'), {})).data).toEqual([
        { 'Visits.party': 10, ...row(2, 2, 5) }, { 'Visits.party': 20, ...row(1, 1, 5) }
      ])
      expect.soft((await layer.execute(by('Visits.tag'), {})).data).toEqual([
        { 'Visits.tag': 1, ...row(2, 3, 10) }, { 'Visits.tag': 2, ...row(1, 2, 5) }
      ])
      expect.soft((await layer.execute(by('Parties.category'), {})).data).toEqual([
        { 'Parties.category': 0, ...row(3, 3, 10) }
      ])
      const monthly = await layer.execute({ measures, timeDimensions: [{ dimension: 'Visits.day', granularity: 'month' }] }, {})
      expect.soft(monthly.data).toMatchObject([row(3, 3, 10)])
      db.exec('UPDATE docs SET amount = 1 WHERE id = 102')
      expect.soft((await layer.execute({ measures }, {})).data).toEqual([row(3, 3, 11)])
    }))

  it.each(['code', 'nocase'] as const)('keeps DISTINCT collation on both sides (%s)', path =>
    check(path, async layer => {
      const counts = ['Visits.labels', 'Documents.codes']
      const expected = { 'Visits.labels': 2, 'Documents.codes': path === 'code' ? 3 : 2 }
      expect.soft((await layer.execute({ measures: counts }, {})).data).toEqual([expected])
      expect((await layer.execute({ measures: counts, dimensions: ['Parties.category'] }, {})).data)
        .toEqual([{ 'Parties.category': 0, ...expected }])
    }))

  it('keeps the primary MIN and MAX collation while deduplicating sums', () => check('code', async (layer, db) => {
    db.exec("UPDATE visits SET label = CASE id WHEN 1 THEN 'a' WHEN 2 THEN 'B' END")
    const measures = ['Visits.first', 'Visits.last', 'Documents.amount']
    const expected = { 'Visits.first': 'a', 'Visits.last': 'B', 'Documents.amount': 10 }
    expect.soft((await layer.execute({ measures }, {})).data).toEqual([expected])
    expect((await layer.execute({ measures, dimensions: ['Parties.category'] }, {})).data)
      .toEqual([{ 'Parties.category': 0, ...expected }])
  }))

  it('refuses to compare SQLite child extrema after losing the declared collation', () => check('direct', async (layer, db) => {
    expect(db.prepare('SELECT MIN(label), MAX(label) FROM docs').raw().get()).toEqual(['a', 'B'])
    const measures = ['Visits.count', 'Documents.amount', 'Documents.first', 'Documents.last']
    for (const dimensions of [[], ['Parties.category']]) {
      await expect.soft(layer.execute({ measures, dimensions }, {}))
        .rejects.toMatchObject({ reasons: [{ code: 'server.errors.mixedAggregateGrain' }] })
    }
  }))

  it('refuses a helper join that can multiply documents before aggregation', () => check('duplicate', async layer => {
    for (const member of ['Documents.owner', 'Documents.amount', 'Documents.all']) {
      await expect.soft(layer.execute({ measures: ['Visits.count', member] }, {})).rejects.toMatchObject({
        reasons: [{ code: 'server.errors.mixedAggregateGrain', members: [member] }]
      })
    }
  }))

  it('retains one-to-one document lookups', () => check('lookup', async layer => {
    expect((await layer.execute({ measures }, {})).data).toEqual([row(3, 3, 10)])
  }))

  it('reads a non-additive subtotal only at its complete parent key', () => check('direct', async layer => {
    const totals = ['Visits.count', 'Documents.average', 'Documents.ids', 'Documents.net']
    for (const dimensions of [['Parties.category'], ['Parties.id', 'Documents.value']]) {
      await expect(layer.execute({ measures: totals, dimensions }, {})).rejects.toMatchObject({
        reasons: [{ code: 'server.errors.mixedAggregateGrain' }]
      })
    }
    expect((await layer.execute({ ...by('Parties.id'), measures: totals }, {})).data).toEqual([
      { 'Parties.id': 10, 'Visits.count': 2, 'Documents.average': 2.5, 'Documents.ids': 2, 'Documents.net': 5 },
      { 'Parties.id': 20, 'Visits.count': 1, 'Documents.average': 5, 'Documents.ids': 1, 'Documents.net': 5 }
    ])
  }))

  it('does not assume a case-insensitive lookup fixes one binary subtotal', () => check('code', async layer => {
    await expect(layer.execute({ measures: ['Visits.count', 'Documents.average'], dimensions: ['Parties.code'] }, {}))
      .rejects.toMatchObject({ reasons: [{ code: 'server.errors.mixedAggregateGrain' }] })
  }))

  it('accepts count(*) and refuses non-additive SQL arguments', () => check('direct', async layer => {
    expect((await layer.execute({ measures: ['Visits.count', 'Documents.all'] }, {})).data)
      .toEqual([{ 'Visits.count': 3, 'Documents.all': 3 }])
    for (const member of ['Documents.net', 'Documents.unique']) {
      await expect.soft(layer.execute({ measures: ['Visits.count', member] }, {})).rejects.toMatchObject({
        reasons: [{ code: 'server.errors.mixedAggregateGrain', members: [member] }]
      })
    }
  }))
})

it('identifies an aliased SQLite parent key and checks parent measures used only by HAVING', async () => {
  const parent = alias(sqliteTable('departments', { id: integer().primaryKey(), budget: integer(), ref: text() }), 'd')
  const staff = sqliteTable('staff', { id: integer().primaryKey(), dept: integer(), salary: integer() })
  const db = new Database(':memory:')
  try {
    db.exec(`
      CREATE TABLE departments(id INTEGER PRIMARY KEY, budget INTEGER, ref TEXT);
      CREATE TABLE staff(id INTEGER PRIMARY KEY, dept INTEGER, salary INTEGER);
      INSERT INTO departments VALUES(1,100,'a'),(2,300,'a');
      INSERT INTO staff VALUES(1,1,200),(2,1,250),(3,1,300),(4,2,400);
    `)
    const layer = new SemanticLayerCompiler({ drizzle: drizzle(db), engineType: 'sqlite' })
    layer.registerCube(defineCube('Departments', {
      sql: () => ({ from: parent, where: sql`true` }),
      dimensions: {
        key: { name: 'key', type: 'number', sql: parent.id, primaryKey: true },
        ref: { name: 'ref', type: 'string', sql: parent.ref }
      },
      measures: {
        budget: { name: 'budget', type: 'sum', sql: parent.budget },
        average: { name: 'average', type: 'avg', sql: parent.budget },
        count: { name: 'count', type: 'count', sql: parent.id }
      }
    }))
    layer.registerCube(defineCube('Staff', {
      sql: () => ({ from: staff, where: sql`true` }), dimensions: {},
      measures: { salary: { name: 'salary', type: 'sum', sql: staff.salary }, min: { name: 'min', type: 'min', sql: staff.salary } },
      joins: { dept: { targetCube: 'Departments', relationship: 'belongsTo', sqlJoinType: 'inner',
        on: [{ source: staff.dept, target: parent.id }] } }
    }))
    const having = (member: string, dimensions: string[], value = 150) => layer.execute({
      measures: ['Staff.min'], dimensions, filters: [{ member, operator: 'gt', values: [value] }]
    }, {})
    const unsafe = { reasons: [{ code: 'server.errors.mixedAggregateGrain' }] }
    await expect.soft(having('Departments.average', [])).rejects.toMatchObject(unsafe)
    await expect.soft(having('Departments.average', ['Departments.ref'])).rejects.toMatchObject(unsafe)
    await expect.soft(having('Departments.count', ['Departments.ref'], 2)).rejects.toMatchObject(unsafe)
    await expect.soft(having('Departments.budget', ['Departments.key'])).rejects.toMatchObject(unsafe)
    expect((await having('Departments.average', ['Departments.key'])).data)
      .toEqual([{ 'Departments.key': 2, 'Staff.min': 400 }])
    expect((await layer.execute({ measures: ['Staff.salary', 'Departments.budget'],
      dimensions: ['Departments.key'], order: { 'Departments.key': 'asc' } }, {})).data).toEqual([
      { 'Departments.key': 1, 'Staff.salary': 750, 'Departments.budget': 100 },
      { 'Departments.key': 2, 'Staff.salary': 400, 'Departments.budget': 300 }
    ])
  } finally {
    db.close()
  }
})

function partyReporting(database: Database.Database, parentName = 'parties', helperAlias?: string) {
  const tags = sqliteTable('tags', { id: integer().primaryKey(), workspace: integer() })
  const assignments = sqliteTable('assignments', {
    party: integer().notNull(), tag: integer().notNull(), workspace: integer()
  }, table => [primaryKey({ columns: [table.party, table.tag] })])
  const parties = sqliteTable(parentName, { id: integer().primaryKey(), workspace: integer(), active: integer() })
  const documents = sqliteTable('documents', { id: integer().primaryKey(), party: integer(), workspace: integer() })
  const primaryRecords = defineCube('PrimaryRecords', {
    sql: () => ({ from: parties, where: and(eq(parties.workspace, 1), eq(parties.active, 1))! }),
    dimensions: { id: { name: 'id', type: 'number', primaryKey: true, sql: parties.id } },
    measures: { count: { name: 'count', type: 'count', sql: parties.id } },
    joins: { documents: { targetCube: 'Documents', relationship: 'hasMany',
      on: [{ source: parties.id, target: documents.party }] } }
  })
  const documentCube = defineCube('Documents', {
    sql: () => ({ from: documents, where: eq(documents.workspace, 1) }),
    dimensions: { id: { name: 'id', type: 'number', primaryKey: true, sql: documents.id } },
    measures: {
      count: { name: 'count', type: 'count', sql: documents.id },
      recent: { name: 'recent', type: 'count', sql: documents.id, filters: [() => gt(documents.id, 100)] },
      parties: { name: 'parties', type: 'countDistinct', sql: documents.party },
      unique: { name: 'unique', type: 'countDistinct', sql: documents.id },
      approx: { name: 'approx', type: 'countDistinctApprox', sql: documents.id },
      custom: { name: 'custom', type: 'number', sql: sql`count(${documents.id})` },
      first: { name: 'first', type: 'min', sql: documents.id },
      last: { name: 'last', type: 'max', sql: documents.id }
    },
    joins: { party: { targetCube: primaryRecords, relationship: 'belongsTo',
      on: [{ source: documents.party, target: parties.id }] } }
  })
  const helper = helperAlias && drizzle(database).select({
    workspace: sql`1`.as('workspace'), active: sql`1`.as('active')
  }).from(tags).limit(1).as(helperAlias)
  const partyTags = defineCube('PartyTags', {
    sql: () => ({
      from: tags, where: eq(tags.workspace, 1),
      joins: [
        { table: assignments, type: 'left',
          on: and(eq(assignments.tag, tags.id), eq(assignments.workspace, tags.workspace))! },
        ...(helper ? [{ table: helper, type: 'left' as const, on: sql`true` }] : [])
      ]
    }),
    dimensions: {
      tagId: { name: 'tagId', type: 'number', sql: tags.id },
      id: { name: 'id', type: 'string', primaryKey: true, sql: sql`${tags.id} || ':' || coalesce(${assignments.party}, '')` }
    },
    measures: {
      count: { name: 'count', type: 'count', sql: assignments.party, filters: [() => isNotNull(assignments.party)] },
      partyCount: { name: 'partyCount', type: 'countDistinct', sql: assignments.party }
    },
    joins: { party: { targetCube: primaryRecords, relationship: 'belongsTo', on: [
      { source: assignments.party, target: parties.id }, { source: tags.workspace, target: parties.workspace }
    ] } }
  })
  database.exec(`
    CREATE TABLE tags (id INTEGER PRIMARY KEY, workspace INTEGER);
    CREATE TABLE ${parentName} (id INTEGER PRIMARY KEY, workspace INTEGER, active INTEGER DEFAULT 1);
    CREATE TABLE assignments (party INTEGER NOT NULL, tag INTEGER NOT NULL, workspace INTEGER, PRIMARY KEY (party, tag));
    CREATE TABLE documents (id INTEGER PRIMARY KEY, party INTEGER, workspace INTEGER);
    INSERT INTO tags VALUES (10, 1), (20, 1);
    INSERT INTO ${parentName} (id, workspace) VALUES (1, 1), (2, 1);
    INSERT INTO assignments VALUES (1, 10, 1), (1, 20, 1), (2, 10, 1);
    INSERT INTO documents VALUES (100, 1, 1), (101, 1, 1), (102, 2, 1), (103, 1, 2);
  `)
  const layer = new SemanticLayerCompiler({ drizzle: drizzle(database), engineType: 'sqlite' })
  for (const cube of [partyTags, primaryRecords, documentCube]) layer.registerCube(cube)
  return { layer, partyTags, primaryRecords, documentCube, tags, assignments, parties }
}

it.each([
  { measures: ['PrimaryRecords.count'], expected: { 'PrimaryRecords.count': 3 } },
  { measures: ['PartyTags.partyCount'], expected: { 'PartyTags.partyCount': 2 } },
  { measures: ['PrimaryRecords.count', 'PartyTags.partyCount'], expected: { 'PrimaryRecords.count': 3, 'PartyTags.partyCount': 2 } },
  { measures: ['PartyTags.partyCount', 'PrimaryRecords.count'], expected: { 'PartyTags.partyCount': 2, 'PrimaryRecords.count': 3 } }
])('counts all active parties including the untagged party ($measures)', async ({ measures, expected }) => {
  const database = new Database(':memory:')
  try {
    const { layer } = partyReporting(database)
    database.exec('INSERT INTO parties VALUES (3, 1, 1), (4, 1, 0), (5, 2, 1)')
    expect((await layer.execute({ measures }, {})).data).toEqual([expected])
  } finally {
    database.close()
  }
})

it.each([
  { parent: 'parties', helper: 'parties', refuse: true },
  { parent: 'parties', helper: 'PARTIES', refuse: true },
  { parent: 'parties', helper: 'other', refuse: false },
  { parent: 'fka_group_1', helper: undefined, refuse: false },
  { parent: 'fka_group_2', helper: undefined, refuse: false }
])('keeps scalar merge names local (parent $parent, helper $helper)', async ({ parent, helper, refuse }) => {
  const database = new Database(':memory:')
  try {
    const { layer } = partyReporting(database, parent, helper)
    // If the helper hides the parent, the inactive party gets counted too.
    database.exec(`INSERT INTO ${parent} VALUES (3, 1, 1), (4, 1, 0); INSERT INTO assignments VALUES (4, 10, 1)`)
    const measures = ['PrimaryRecords.count', 'PartyTags.partyCount']
    for (const order of [measures, [...measures].reverse()]) {
      const result = layer.execute({ measures: order }, {})
      if (refuse) {
        await expect.soft(result).rejects.toMatchObject({ reasons: [{ code: 'server.errors.mixedAggregateGrain' }] })
      } else {
        expect((await result).data).toEqual([{ 'PrimaryRecords.count': 3, 'PartyTags.partyCount': 2 }])
      }
    }
  } finally {
    database.close()
  }
})

it('applies the same grain check and decision trace through the public planner', () => {
  const builder = new LogicalPlanBuilder(new LogicalPlanner(), 'sqlite')
  const query = { measures: ['PrimaryRecords.count', 'PartyTags.partyCount'] }
  for (const alias of ['other', 'parties']) {
    const database = new Database(':memory:')
    try {
      const { layer } = partyReporting(database, 'parties', alias)
      const cubes = layer.getAllCubesMap({})
      const context = { db: drizzle(database), securityContext: {}, ...testCastHelpers('sqlite') }
      if (alias === 'parties') {
        expect(() => builder.plan(cubes, query, context)).toThrow(/cannot preserve aggregate totals/i)
      } else {
        expect(builder.plan(cubes, query, context).source.type).toBe('fullKeyAggregate')
        const filtered = { ...query, filters: [{ member: 'PartyTags.tagId', operator: 'equals' as const, values: [20] }] }
        const removeFilter = builder.planWithAnalysis(cubes, filtered, context, plan => ({
          plan: { ...plan, filters: [] }, query
        }))
        expect(removeFilter.plan.source.type).toBe('fullKeyAggregate')
        expect(removeFilter.analysis.querySummary.cteCount).toBe(0)
        expect(layer.analyzeQuery(query, {}).querySummary).toMatchObject({
          cteCount: 0, hasPreAggregation: false, measureStrategy: 'multiFactMerge'
        })
      }
    } finally {
      database.close()
    }
  }
})

it('keeps the population separate from eligible assignments only for unfiltered totals', async () => {
  const database = new Database(':memory:')
  try {
    const { layer } = partyReporting(database)
    const measures = ['PrimaryRecords.count', 'PartyTags.partyCount']
    const totals = (all: number, tagged: number) => [{ 'PrimaryRecords.count': all, 'PartyTags.partyCount': tagged }]
    database.exec(`
      INSERT INTO parties VALUES (3, 1, 1), (4, 1, 0), (5, 2, 1);
      INSERT INTO assignments VALUES (3, 10, 2), (4, 10, 1), (5, 10, 1), (6, 10, 1);
    `)
    expect((await layer.execute({ measures }, {})).data).toEqual(totals(3, 2))
    expect((await layer.execute({ measures, dimensions: ['PrimaryRecords.id'], order: { 'PrimaryRecords.id': 'asc' } }, {})).data)
      .toEqual([1, 2].map(id => ({ 'PrimaryRecords.id': id, ...totals(1, 1)[0] })))
    await expect(layer.execute({
      measures, filters: [{ member: 'PartyTags.tagId', operator: 'equals', values: [20] }]
    }, {})).rejects.toMatchObject({ reasons: [{ code: 'server.errors.mixedAggregateGrain' }] })
    database.exec('DELETE FROM assignments')
    expect((await layer.execute({ measures }, {})).data).toEqual(totals(3, 0))
    database.exec('DELETE FROM parties')
    expect((await layer.execute({ measures }, {})).data).toEqual(totals(0, 0))
  } finally {
    database.close()
  }
})

it('counts documents once per party while retaining every tag assignment', async () => {
  const database = new Database(':memory:')
  try {
    const { layer, partyTags, primaryRecords, documentCube, tags, assignments, parties } = partyReporting(database)
    const measures = ['PartyTags.count', 'PartyTags.partyCount', 'Documents.count']
    expect((await layer.execute({ measures: ['Documents.count'] }, {})).data).toEqual([{ 'Documents.count': 3 }])
    expect((await layer.execute({ measures, dimensions: ['PrimaryRecords.id'], order: { 'PrimaryRecords.id': 'asc' } }, {})).data)
      .toEqual([
        { 'PrimaryRecords.id': 1, 'PartyTags.count': 2, 'PartyTags.partyCount': 1, 'Documents.count': 2 },
        { 'PrimaryRecords.id': 2, 'PartyTags.count': 1, 'PartyTags.partyCount': 1, 'Documents.count': 1 }
      ])
    const totals = (assignments: number, parties: number, documents: number) => [{
      'PartyTags.count': assignments, 'PartyTags.partyCount': parties, 'Documents.count': documents
    }]
    expect((await layer.execute({ measures }, {})).data).toEqual(totals(3, 2, 3))
    const reversed = new SemanticLayerCompiler({ drizzle: drizzle(database), engineType: 'sqlite' })
    reversed.registerCube({ ...partyTags, joins: {} })
    reversed.registerCube({ ...primaryRecords, joins: {
      ...primaryRecords.joins,
      tags: { targetCube: 'PartyTags', relationship: 'hasMany', on: [
        { source: parties.id, target: assignments.party }, { source: parties.workspace, target: tags.workspace }
      ] }
    } })
    reversed.registerCube(documentCube)
    expect((await reversed.execute({ measures }, {})).data).toEqual(totals(3, 2, 3))
    const forTag = (id: number) => layer.execute({
      measures, filters: [{ member: 'PartyTags.tagId', operator: 'equals', values: [id] }]
    }, {})
    expect((await forTag(20)).data).toEqual(totals(1, 1, 2))
    expect((await forTag(99)).data).toEqual(totals(0, 0, 0))
    expect((await layer.execute({
      measures, filters: [{ member: 'Documents.id', operator: 'gt', values: [101] }]
    }, {})).data).toEqual(totals(3, 2, 1))

    // Equal nonzero subtotals belong to different records. The third party
    // contributes an assignment even though the document join has no match.
    database.exec(`
      INSERT INTO documents VALUES (104, 2, 1);
      INSERT INTO parties VALUES (3, 1, 1);
      INSERT INTO assignments VALUES (3, 10, 1);
    `)
    expect((await layer.execute({ measures: [...measures, 'Documents.recent'] }, {})).data)
      .toEqual([{ ...totals(4, 3, 4)[0], 'Documents.recent': 3 }])
    const unsafe = { reasons: [{ code: 'server.errors.mixedAggregateGrain', members: ['Documents.count'] }] }
    const having: SemanticQuery = { measures, filters: [{ member: 'Documents.count', operator: 'gt', values: [1] }] }
    await expect(layer.execute(having, {})).rejects.toMatchObject(unsafe)
    await expect(layer.dryRun(having, {})).rejects.toMatchObject(unsafe)
    await expect(layer.execute({ measures, filters: [{ or: [
      { member: 'PartyTags.tagId', operator: 'equals', values: [20] },
      { member: 'Documents.id', operator: 'gt', values: [101] }
    ] }] }, {})).rejects.toMatchObject(unsafe)
    const nonUnique = new SemanticLayerCompiler({ drizzle: drizzle(database), engineType: 'sqlite' })
    nonUnique.registerCube({
      ...partyTags,
      joins: { party: { targetCube: primaryRecords, relationship: 'belongsTo',
        on: [{ source: tags.workspace, target: parties.workspace }] } }
    })
    nonUnique.registerCube(primaryRecords)
    nonUnique.registerCube(documentCube)
    await expect(nonUnique.execute({ measures }, {})).rejects.toMatchObject(unsafe)
    expect((await layer.execute({ measures: ['PartyTags.count', 'Documents.parties'] }, {})).data)
      .toEqual([{ 'PartyTags.count': 4, 'Documents.parties': 2 }])
    for (const member of ['Documents.unique', 'Documents.approx', 'Documents.custom']) {
      await expect(layer.execute({ measures: ['PartyTags.count', member] }, {})).rejects.toMatchObject({
        reasons: [{ code: 'server.errors.mixedAggregateGrain', members: [member] }]
      })
    }
    expect((await layer.execute({ measures: ['PartyTags.count', 'Documents.first', 'Documents.last'] }, {})).data)
      .toEqual([{ 'PartyTags.count': 4, 'Documents.first': 100, 'Documents.last': 104 }])
  } finally {
    database.close()
  }
})

it.each(['belongsTo', 'hasMany'] as const)('checks SQLite text join keys on the subtotal base table (%s)', async relationship => {
  const departments = sqliteTable('departments', { id: integer().primaryKey(), code: text(), amount: integer() })
  const employees = sqliteTable('employees', { ref: text(), salary: integer() })
  const parent = defineCube('Departments', {
    sql: () => ({ from: departments, where: sql`true` }),
    dimensions: {
      id: { name: 'id', type: 'number', primaryKey: true, sql: departments.id },
      code: { name: 'code', type: 'string', sql: departments.code }
    },
    measures: { minimum: { name: 'minimum', type: 'min', sql: departments.amount } }
  })
  const child = defineCube('Employees', {
    sql: () => ({ from: employees, where: sql`true` }),
    dimensions: { ref: { name: 'ref', type: 'string', sql: employees.ref } },
    measures: { average: { name: 'average', type: 'avg', sql: employees.salary } },
    joins: { Departments: { targetCube: parent, relationship, sqlJoinType: 'inner',
      on: [{ source: employees.ref, target: departments.code }] } }
  })
  const database = new Database(':memory:')
  try {
    database.exec(`
      CREATE TABLE departments (id INTEGER PRIMARY KEY, code TEXT COLLATE NOCASE, amount INTEGER);
      CREATE TABLE employees (ref TEXT COLLATE BINARY, salary INTEGER);
      INSERT INTO departments VALUES (1, 'A', 100), (2, 'a', 200);
      INSERT INTO employees VALUES ('A', 50), ('a', 70);
    `)
    const layer = new SemanticLayerCompiler({ drizzle: drizzle(database), engineType: 'sqlite' })
    layer.registerCube(child)
    layer.registerCube(parent)
    const measures = ['Employees.average', 'Departments.minimum']
    const reason = { reasons: [{ code: 'server.errors.mixedAggregateGrain' }] }
    for (const dimensions of [['Employees.ref'], ['Departments.code'], []]) {
      await expect(layer.execute({ measures, dimensions }, {})).rejects.toMatchObject(reason)
    }
    await expect(layer.execute({
      measures: ['Departments.minimum'], dimensions: ['Employees.ref'],
      filters: [{ member: 'Employees.average', operator: 'gt', values: [60] }]
    }, {})).rejects.toMatchObject(reason)
    const { data } = await layer.execute({ measures, dimensions: ['Employees.ref', 'Departments.id'],
      order: { 'Departments.id': 'asc' } }, {})
    expect(data).toEqual([
      { 'Employees.ref': 'A', 'Departments.id': 1, 'Employees.average': 50, 'Departments.minimum': 100 },
      { 'Employees.ref': 'a', 'Departments.id': 2, 'Employees.average': 70, 'Departments.minimum': 200 }
    ])
  } finally {
    database.close()
  }
})

it.skipIf(getTestDatabaseType() !== 'mysql').each([false, true])(
  'checks MySQL text keys on both sides of a subtotal join (custom column: %s)', async custom => {
  const code = custom ? customType<{ data: string }>({
    dataType: () => 'varchar (12) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci'
  })() : varchar({ length: 12 })
  const codeDimension = custom ? 'Code' : 'code'
  const codeMember = `Departments.${codeDimension}`
  const departments = mysqlTable('collation_departments', { id: mysqlInt().primaryKey() })
  const budgets = mysqlTable('collation_budgets', {
    id: mysqlInt().primaryKey(), departmentId: mysqlInt(), code, amount: mysqlInt()
  })
  const employees = mysqlTable('collation_employees', {
    departmentId: mysqlInt(), ref: varchar({ length: 12 }), salary: mysqlInt()
  })
  const codes = mysqlTable('collation_codes', { id: mysqlInt(), code: varchar({ length: 12 }).primaryKey(), weight: mysqlInt() })
  const codeCube = defineCube('Codes', {
    sql: () => ({ from: codes, where: sql`true` }),
    dimensions: {
      id: { name: 'id', type: 'number', sql: codes.id },
      code: { name: 'code', type: 'string', primaryKey: true, sql: codes.code }
    },
    measures: { maximum: { name: 'maximum', type: 'max', sql: codes.weight } }
  })
  const parent = defineCube('Departments', {
    sql: () => ({ from: departments, where: sql`true`,
      joins: [{ table: budgets, on: eq(departments.id, budgets.departmentId), type: 'inner' }] }),
    dimensions: {
      id: { name: 'id', type: 'number', primaryKey: true, sql: departments.id },
      [codeDimension]: { name: codeDimension, type: 'string', sql: budgets.code },
      budgetId: { name: 'budgetId', type: 'number', sql: budgets.id }
    },
    measures: {
      budget: { name: 'budget', type: 'sum', sql: budgets.amount },
      maximum: { name: 'maximum', type: 'max', sql: budgets.amount }
    },
    joins: { Codes: { targetCube: codeCube, relationship: 'belongsTo', sqlJoinType: 'inner',
      on: [{ source: budgets.code, target: codes.code }] } }
  })
  const child = defineCube('Employees', {
    sql: () => ({ from: employees, where: sql`true` }),
    dimensions: {},
    measures: {
      salary: { name: 'salary', type: 'sum', sql: employees.salary },
      average: { name: 'average', type: 'avg', sql: employees.salary }
    },
    joins: { Departments: { targetCube: parent, relationship: 'belongsTo', sqlJoinType: 'left',
      on: [{ source: employees.ref, target: budgets.code }] } }
  })
  const { connection: database, close } = await createMySQLConnection()
  try {
    await database.query('CREATE TEMPORARY TABLE collation_departments (id INTEGER PRIMARY KEY)')
    await database.query(`CREATE TEMPORARY TABLE collation_budgets (id INTEGER PRIMARY KEY, departmentId INTEGER,
      code VARCHAR(12) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci, amount INTEGER)`)
    await database.query(`CREATE TEMPORARY TABLE collation_employees (departmentId INTEGER,
      ref VARCHAR(12) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin, salary INTEGER)`)
    await database.query(`CREATE TEMPORARY TABLE collation_codes (id INTEGER,
      code VARCHAR(12) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin PRIMARY KEY, weight INTEGER)`)
    await database.query('INSERT INTO collation_departments VALUES (1)')
    await database.query("INSERT INTO collation_budgets VALUES (3, 1, 'A', 100), (4, 1, 'a', 200)")
    await database.query("INSERT INTO collation_employees VALUES (1, 'A', 50), (1, 'a', 70)")
    await database.query("INSERT INTO collation_codes VALUES (3, 'A', 10), (4, 'a', 20)")
    const layer = new SemanticLayerCompiler({ drizzle: mysqlDrizzle(database), engineType: 'mysql' })
    layer.registerCube(child)
    layer.registerCube(parent)
    const measures = ['Employees.salary', 'Departments.budget']
    await expect(layer.execute({ measures, dimensions: ['Departments.id', codeMember] }, {}))
      .rejects.toMatchObject({ reasons: [{ code: 'server.errors.mixedAggregateGrain' }] })
    const { data } = await layer.execute({ measures, dimensions: ['Departments.id', 'Departments.budgetId'],
      order: { 'Departments.budgetId': 'asc' } }, {})
    expect(data).toEqual([
      { 'Departments.id': 1, 'Departments.budgetId': 3, 'Employees.salary': 50, 'Departments.budget': 100 },
      { 'Departments.id': 1, 'Departments.budgetId': 4, 'Employees.salary': 70, 'Departments.budget': 200 }
    ])

    const downstream = new SemanticLayerCompiler({ drizzle: mysqlDrizzle(database), engineType: 'mysql' })
    downstream.registerCube(parent)
    downstream.registerCube(codeCube)
    downstream.registerCube(defineCube('Employees', {
      ...child,
      joins: { Departments: { targetCube: parent, relationship: 'belongsTo', sqlJoinType: 'inner',
        on: [{ source: employees.departmentId, target: departments.id }] } }
    }))
    const downstreamMeasures = ['Employees.average', 'Departments.maximum']
    await expect(downstream.execute({ measures: downstreamMeasures, dimensions: ['Codes.id'] }, {}))
      .rejects.toMatchObject({ reasons: [{ code: 'server.errors.mixedAggregateGrain' }] })
    const keyed = await downstream.execute({ measures: downstreamMeasures, dimensions: ['Codes.id', 'Codes.code', 'Departments.budgetId'],
      order: { 'Codes.id': 'asc' } }, {})
    expect(keyed.data).toEqual([
      { 'Codes.id': 3, 'Codes.code': 'A', 'Departments.budgetId': 3, 'Employees.average': 60, 'Departments.maximum': 100 },
      { 'Codes.id': 4, 'Codes.code': 'a', 'Departments.budgetId': 4, 'Employees.average': 60, 'Departments.maximum': 200 }
    ])

    const measureOnly = [...downstreamMeasures, 'Codes.maximum']
    await expect(downstream.execute({ measures: measureOnly, dimensions: [codeMember] }, {}))
      .rejects.toMatchObject({ reasons: [{ code: 'server.errors.mixedAggregateGrain' }] })
    const keyedSubtotals = await downstream.execute({
      measures: measureOnly,
      dimensions: [codeMember, 'Departments.budgetId'],
      order: { 'Departments.budgetId': 'asc' }
    }, {})
    expect(keyedSubtotals.data).toEqual([
      { [codeMember]: 'A', 'Departments.budgetId': 3, 'Employees.average': 60, 'Departments.maximum': 100, 'Codes.maximum': 10 },
      { [codeMember]: 'a', 'Departments.budgetId': 4, 'Employees.average': 60, 'Departments.maximum': 200, 'Codes.maximum': 20 }
    ])
  } finally {
    await close()
  }
})

it.each(['maximum by code', 'rollup by budget', 'aliased rollup by budget'] as const)('preserves SQLite downstream grain (%s)', async grouping => {
  const departments = sqliteTable('departments', { id: integer().primaryKey() })
  const budgetTable = sqliteTable('budgets', { id: integer().primaryKey(), dept: integer(), code: text(), amount: integer() })
  const budgets = grouping === 'aliased rollup by budget' ? alias(budgetTable, 'budget_alias') : budgetTable
  const employees = sqliteTable('employees', { dept: integer(), salary: integer() })
  const codes = sqliteTable('codes', { id: integer().primaryKey(), code: text(), label: text() })
  const codeCube = defineCube('Codes', {
    sql: () => ({ from: codes, where: sql`true` }),
    dimensions: {
      id: { name: 'id', type: 'number', primaryKey: true, sql: codes.id },
      label: { name: 'label', type: 'string', sql: codes.label }
    },
    measures: {}
  })
  const departmentCube = defineCube('Departments', {
    sql: () => ({ from: departments, where: sql`true`, joins: [
      { table: budgets, on: eq(departments.id, budgets.dept), type: 'inner' }
    ] }),
    dimensions: {
      id: { name: 'id', type: 'number', primaryKey: true, sql: departments.id },
      budgetId: { name: 'budgetId', type: 'number', sql: budgets.id }
    },
    measures: {
      maximum: { name: 'maximum', type: 'max', sql: budgets.amount },
      budget: { name: 'budget', type: 'sum', sql: budgets.amount }
    },
    joins: { Codes: { targetCube: codeCube, relationship: 'belongsTo', sqlJoinType: 'inner',
      on: [{ source: budgets.code, target: codes.code }] } }
  })
  const employeeCube = defineCube('Employees', {
    sql: () => ({ from: employees, where: sql`true` }),
    dimensions: {},
    measures: {
      average: { name: 'average', type: 'avg', sql: employees.salary },
      salary: { name: 'salary', type: 'sum', sql: employees.salary }
    },
    joins: { Departments: { targetCube: departmentCube, relationship: 'belongsTo', sqlJoinType: 'inner',
      on: [{ source: employees.dept, target: departments.id }] } }
  })
  const database = new Database(':memory:')
  try {
    database.exec(`
      CREATE TABLE departments (id INTEGER PRIMARY KEY);
      CREATE TABLE budgets (id INTEGER PRIMARY KEY, dept INTEGER, code TEXT COLLATE NOCASE, amount INTEGER);
      CREATE TABLE employees (dept INTEGER, salary INTEGER);
      CREATE TABLE codes (id INTEGER PRIMARY KEY, code TEXT COLLATE BINARY UNIQUE, label TEXT);
      INSERT INTO departments VALUES (1), (2);
      INSERT INTO budgets VALUES (3, 1, 'A', 100), (4, 1, 'a', 200), (5, 2, 'B', 300);
      INSERT INTO employees VALUES (1, 50), (1, 70), (2, 90);
      INSERT INTO codes VALUES (3, 'a', 'common'), (5, 'b', 'common');
    `)
    const layer = new SemanticLayerCompiler({ drizzle: drizzle(database), engineType: 'sqlite' })
    for (const cube of [employeeCube, departmentCube, codeCube]) layer.registerCube(cube)
    const byCode = { dimensions: ['Codes.id'], order: { 'Codes.id': 'asc' as const } }
    if (grouping === 'maximum by code') {
      const average = await layer.execute({ ...byCode, measures: ['Employees.average', 'Departments.maximum'] }, {})
      expect(average.data).toEqual([
        { 'Codes.id': 3, 'Employees.average': 60, 'Departments.maximum': 200 },
        { 'Codes.id': 5, 'Employees.average': 90, 'Departments.maximum': 300 }
      ])
      return
    }

    database.exec("UPDATE budgets SET code = 'C' WHERE id = 4; INSERT INTO codes VALUES (4, 'c', 'common');")
    const departmentGroups = await layer.execute({
      measures: ['Employees.salary', 'Departments.budget'], dimensions: ['Departments.id'],
      order: { 'Departments.id': 'asc' }
    }, {})
    expect(departmentGroups.data).toEqual([
      { 'Departments.id': 1, 'Employees.salary': 120, 'Departments.budget': 300 },
      { 'Departments.id': 2, 'Employees.salary': 90, 'Departments.budget': 300 }
    ])
    expect((await layer.execute({ ...byCode, measures: ['Employees.salary', 'Departments.maximum'] }, {})).data).toEqual([
      { 'Codes.id': 3, 'Employees.salary': 120, 'Departments.maximum': 100 },
      { 'Codes.id': 4, 'Employees.salary': 120, 'Departments.maximum': 200 },
      { 'Codes.id': 5, 'Employees.salary': 90, 'Departments.maximum': 300 }
    ])
    for (const parent of ['Departments.maximum', 'Departments.budget']) {
      const query = {
        ...byCode, measures: ['Employees.salary', parent],
        dimensions: [...byCode.dimensions, 'Departments.budgetId', ...(parent.endsWith('budget') ? ['Departments.id'] : [])]
      }
      const owner = parent.endsWith('budget')
      expect((await layer.execute(query, {})).data).toEqual([
        { 'Codes.id': 3, 'Departments.budgetId': 3, 'Employees.salary': 120, [parent]: 100, ...(owner ? { 'Departments.id': 1 } : {}) },
        { 'Codes.id': 4, 'Departments.budgetId': 4, 'Employees.salary': 120, [parent]: 200, ...(owner ? { 'Departments.id': 1 } : {}) },
        { 'Codes.id': 5, 'Departments.budgetId': 5, 'Employees.salary': 90, [parent]: 300, ...(owner ? { 'Departments.id': 2 } : {}) }
      ])
    }
    const internalGroups = await layer.execute({
      measures: ['Employees.salary', 'Departments.budget'],
      dimensions: ['Departments.id', 'Departments.budgetId'],
      order: { 'Departments.budgetId': 'asc' }
    }, {})
    expect(internalGroups.data).toEqual([
      { 'Departments.id': 1, 'Departments.budgetId': 3, 'Employees.salary': 120, 'Departments.budget': 100 },
      { 'Departments.id': 1, 'Departments.budgetId': 4, 'Employees.salary': 120, 'Departments.budget': 200 },
      { 'Departments.id': 2, 'Departments.budgetId': 5, 'Employees.salary': 90, 'Departments.budget': 300 }
    ])
    await expect(layer.execute({ measures: ['Employees.salary', 'Departments.maximum'], dimensions: ['Codes.label'] }, {}))
      .rejects.toMatchObject({ reasons: [{ code: 'server.errors.mixedAggregateGrain' }] })
  } finally {
    database.close()
  }
})

it.each(['bare OR', 'parenthesized OR', 'bound comparison'] as const)(
  'keeps internal-join keys and downstream groups at their actual grain (%s)', async condition => {
    const departments = sqliteTable('departments', { id: integer().primaryKey(), preferred: integer() })
    const budgets = sqliteTable('budgets', {
      id: integer().primaryKey(), active: integer(), fallback: integer(), code: integer(), amount: integer()
    })
    const employees = sqliteTable('employees', { budgetId: integer(), salary: integer() })
    const codes = sqliteTable('codes', { id: integer().primaryKey(), label: text() })
    const code = defineCube('Codes', {
      sql: () => ({ from: codes, where: sql`true` }),
      dimensions: { label: { name: 'label', type: 'string', sql: codes.label } },
      measures: {}
    })
    const extra = condition === 'bare OR' ? sql`${budgets.active} = 1 OR ${budgets.fallback} = 1`
      : condition === 'parenthesized OR' ? sql`(${budgets.active} = 1 OR ${budgets.fallback} = 1)`
        : eq(budgets.active, 1)
    const parent = defineCube('Departments', {
      sql: () => ({ from: departments, where: sql`true`, joins: [{
        table: budgets, on: and(eq(departments.preferred, budgets.id), extra)!, type: 'inner'
      }] }),
      dimensions: {
        id: { name: 'id', type: 'number', primaryKey: true, sql: departments.id },
        budgetId: { name: 'budgetId', type: 'number', sql: budgets.id }
      },
      measures: {
        budget: { name: 'budget', type: 'sum', sql: budgets.amount },
        maximum: { name: 'maximum', type: 'max', sql: budgets.amount }
      },
      joins: { Codes: { targetCube: code, relationship: 'belongsTo', sqlJoinType: 'inner',
        on: [{ source: budgets.code, target: codes.id }] } }
    })
    const child = defineCube('Employees', {
      sql: () => ({ from: employees, where: sql`true` }),
      dimensions: {},
      measures: {
        salary: { name: 'salary', type: 'sum', sql: employees.salary },
        average: { name: 'average', type: 'avg', sql: employees.salary }
      },
      joins: { Departments: { targetCube: parent, relationship: 'belongsTo', sqlJoinType: 'inner',
        on: [{ source: employees.budgetId, target: budgets.id }] } }
    })
    const database = new Database(':memory:')
    try {
      database.exec(`
        CREATE TABLE departments (id INTEGER PRIMARY KEY, preferred INTEGER);
        CREATE TABLE budgets (id INTEGER PRIMARY KEY, active INTEGER, fallback INTEGER, code INTEGER, amount INTEGER);
        CREATE TABLE employees (budgetId INTEGER, salary INTEGER);
        CREATE TABLE codes (id INTEGER PRIMARY KEY, label TEXT);
        INSERT INTO departments VALUES (1, 3);
        INSERT INTO budgets VALUES (3, 1, 0, 5, 100), (4, 0, 1, 6, 200);
        INSERT INTO employees VALUES (3, 50);
        INSERT INTO codes VALUES (5, 'Shared'), (6, 'Shared');
      `)
      const layer = new SemanticLayerCompiler({ drizzle: drizzle(database), engineType: 'sqlite' })
      for (const cube of [child, parent, code]) layer.registerCube(cube)
      const keyed = { measures: ['Employees.salary', 'Departments.budget'],
        dimensions: ['Departments.id', 'Departments.budgetId'] }
      expect((await layer.execute(keyed, {})).data).toEqual([
        { 'Departments.id': 1, 'Departments.budgetId': 3, 'Employees.salary': 50, 'Departments.budget': 100 }
      ])
      if (condition !== 'bare OR') {
        expect((await layer.dryRun(keyed, {})).sql).toContain('departments_keys')
      }
      if (condition === 'bound comparison') {
        database.exec(`
          INSERT INTO departments VALUES (2, 4);
          UPDATE budgets SET active = 1 WHERE id = 4;
          INSERT INTO employees VALUES (3, 70), (4, 90);
        `)
        expect((await layer.execute({
          measures: ['Employees.average', 'Departments.maximum'], dimensions: ['Codes.label']
        }, {})).data).toEqual([{ 'Codes.label': 'Shared', 'Employees.average': 70, 'Departments.maximum': 200 }])
      }
    } finally {
      database.close()
    }
  }
)

it('does not repeat a primary measure through a downstream SQLite comparison when HAVING selects the CTE route', async () => {
  const departments = sqliteTable('departments', { id: integer().primaryKey(), code: text(), amount: integer() })
  const employees = sqliteTable('employees', { dept: integer(), salary: integer() })
  const codes = sqliteTable('codes', { id: integer().primaryKey(), code: text(), label: text() })
  const code = defineCube('Codes', {
    sql: () => ({ from: codes, where: sql`true` }),
    dimensions: {
      id: { name: 'id', type: 'number', primaryKey: true, sql: codes.id },
      label: { name: 'label', type: 'string', sql: codes.label }
    },
    measures: {}
  })
  const parent = defineCube('Departments', {
    sql: () => ({ from: departments, where: sql`true` }),
    dimensions: { id: { name: 'id', type: 'number', primaryKey: true, sql: departments.id } },
    measures: { maximum: { name: 'maximum', type: 'max', sql: departments.amount } },
    joins: { Codes: { targetCube: code, relationship: 'belongsTo', sqlJoinType: 'inner',
      on: [{ source: departments.code, target: codes.code }] } }
  })
  const child = defineCube('Employees', {
    sql: () => ({ from: employees, where: sql`true` }),
    dimensions: {},
    measures: { salary: { name: 'salary', type: 'sum', sql: employees.salary } },
    joins: { Departments: { targetCube: parent, relationship: 'belongsTo', sqlJoinType: 'inner',
      on: [{ source: employees.dept, target: departments.id }] } }
  })
  const database = new Database(':memory:')
  try {
    database.exec(`
      CREATE TABLE departments (id INTEGER PRIMARY KEY, code TEXT COLLATE NOCASE, amount INTEGER);
      CREATE TABLE employees (dept INTEGER, salary INTEGER);
      CREATE TABLE codes (id INTEGER PRIMARY KEY, code TEXT COLLATE BINARY UNIQUE, label TEXT);
      INSERT INTO departments VALUES (1, 'A', 100);
      INSERT INTO employees VALUES (1, 50);
      INSERT INTO codes VALUES (3, 'A', 'common'), (4, 'a', 'common');
    `)
    const layer = new SemanticLayerCompiler({ drizzle: drizzle(database), engineType: 'sqlite' })
    for (const cube of [child, parent, code]) layer.registerCube(cube)
    const query: SemanticQuery = {
      measures: ['Employees.salary', 'Departments.maximum'], dimensions: ['Codes.label'],
      filters: [{ member: 'Departments.maximum', operator: 'gt', values: [0] }]
    }
    await expect(layer.execute(query, {})).rejects.toMatchObject({ reasons: [{ code: 'server.errors.mixedAggregateGrain' }] })
    expect((await layer.execute({ ...query, dimensions: ['Codes.id'], order: { 'Codes.id': 'asc' } }, {})).data).toEqual([
      { 'Codes.id': 3, 'Employees.salary': 50, 'Departments.maximum': 100 },
      { 'Codes.id': 4, 'Employees.salary': 50, 'Departments.maximum': 100 }
    ])
  } finally {
    database.close()
  }
})

it('uses the selected raw join key when another CTE dimension buckets the same column', async () => {
  const departments = sqliteTable('departments', { id: integer().primaryKey(), code: integer(), amount: integer() })
  const employees = sqliteTable('employees', { dept: integer(), salary: integer() })
  const codes = sqliteTable('codes', { code: integer().primaryKey(), amount: integer() })
  const code = defineCube('Codes', {
    sql: () => ({ from: codes, where: sql`true` }), dimensions: {},
    measures: { maximum: { name: 'maximum', type: 'max', sql: codes.amount } }
  })
  const parent = defineCube('Departments', {
    sql: () => ({ from: departments, where: sql`true` }),
    dimensions: {
      bucket: { name: 'bucket', type: 'time', sql: departments.code },
      rawCode: { name: 'rawCode', type: 'number', sql: departments.code }
    },
    measures: { maximum: { name: 'maximum', type: 'max', sql: departments.amount } },
    joins: { Codes: { targetCube: code, relationship: 'belongsTo', sqlJoinType: 'inner',
      on: [{ source: departments.code, target: codes.code }] } }
  })
  const child = defineCube('Employees', {
    sql: () => ({ from: employees, where: sql`true` }), dimensions: {},
    measures: { average: { name: 'average', type: 'avg', sql: employees.salary } },
    joins: { Departments: { targetCube: parent, relationship: 'belongsTo', sqlJoinType: 'inner',
      on: [{ source: employees.dept, target: departments.id }] } }
  })
  const database = new Database(':memory:')
  try {
    database.exec(`
      CREATE TABLE departments (id INTEGER PRIMARY KEY, code INTEGER, amount INTEGER);
      CREATE TABLE employees (dept INTEGER, salary INTEGER);
      CREATE TABLE codes (code INTEGER PRIMARY KEY, amount INTEGER);
      INSERT INTO departments VALUES (1, 5, 100);
      INSERT INTO employees VALUES (1, 50);
      INSERT INTO codes VALUES (5, 10);
    `)
    const layer = new SemanticLayerCompiler({ drizzle: drizzle(database), engineType: 'sqlite' })
    for (const cube of [child, parent, code]) layer.registerCube(cube)
    const query: SemanticQuery = {
      measures: ['Employees.average', 'Departments.maximum', 'Codes.maximum'], dimensions: ['Departments.rawCode']
    }
    for (const timeDimensions of [undefined, [{ dimension: 'Departments.bucket', granularity: 'day' as const }]]) {
      const requested = { ...query, timeDimensions }
      expect((await layer.dryRun(requested, {})).sql).toContain('"departments_agg"."rawCode" = "codes_agg"."code"')
      expect((await layer.execute(requested, {})).data).toEqual([expect.objectContaining({
        'Departments.rawCode': 5, 'Employees.average': 50, 'Departments.maximum': 100, 'Codes.maximum': 10
      })])
    }
  } finally {
    database.close()
  }
})

it.each(['text key', 'text comparison', 'custom comparison'] as const)(
  'refuses a legacy keys rollup without a valid record grain (%s)', async comparison => {
    const departments = sqliteTable('departments', {
      id: comparison === 'text key' ? integer() : integer().primaryKey(), code: text().notNull(), amount: integer()
    },
      table => comparison === 'text key' ? [primaryKey({ columns: [table.code] })] : [])
    const employees = sqliteTable('employees', { dept: integer(), ref: text(), salary: integer() })
    const parent = defineCube('Departments', {
      sql: () => ({ from: departments, where: sql`true` }),
      dimensions: {
        id: { name: 'id', type: 'number', primaryKey: comparison !== 'text key', sql: departments.id },
        code: { name: 'code', type: 'string', primaryKey: comparison === 'text key', sql: departments.code }
      },
      measures: { budget: { name: 'budget', type: 'sum', sql: departments.amount } }
    })
    const child = defineCube('Employees', {
      sql: () => ({ from: employees, where: sql`true` }),
      dimensions: { ref: { name: 'ref', type: 'string', sql: employees.ref } },
      measures: { salary: { name: 'salary', type: 'sum', sql: employees.salary } },
      joins: { Departments: { targetCube: parent, relationship: 'belongsTo', sqlJoinType: 'left', on: [
        comparison === 'custom comparison'
          ? { source: employees.dept, target: departments.id, as: (source, target) => sql`${target} <= ${source}` }
          : { source: employees.ref, target: departments.code }
      ] } }
    })
    const database = new Database(':memory:')
    try {
      database.exec(comparison === 'text key' ? `
        CREATE TABLE departments (id INTEGER, code TEXT NOT NULL COLLATE NOCASE, amount INTEGER,
          PRIMARY KEY (code COLLATE BINARY));
        CREATE TABLE employees (dept INTEGER, ref TEXT COLLATE BINARY, salary INTEGER);
      ` : `
        CREATE TABLE departments (id INTEGER PRIMARY KEY, code TEXT COLLATE BINARY UNIQUE, amount INTEGER);
        CREATE TABLE employees (dept INTEGER, ref TEXT COLLATE NOCASE, salary INTEGER);
      `)
      database.exec("INSERT INTO departments VALUES (1, 'A', 100), (2, 'a', 200); INSERT INTO employees VALUES (2, 'A', 50);")
      const layer = new SemanticLayerCompiler({ drizzle: drizzle(database), engineType: 'sqlite' })
      layer.registerCube(child)
      layer.registerCube(parent)
      await expect(layer.execute({
        measures: ['Employees.salary', 'Departments.budget'],
        dimensions: comparison === 'text key' ? ['Employees.ref'] : []
      }, {})).rejects.toMatchObject({ reasons: [{ code: 'server.errors.mixedAggregateGrain' }] })
    } finally {
      database.close()
    }
  }
)

it.each([false, true])('combines multiple parent subtotals in a formula and HAVING (optional owner: %s)', async optional => {
  const parents = sqliteTable('parents', { id: integer().primaryKey(), budget: integer() })
  const children = sqliteTable('children', { id: integer().primaryKey(), parentId: integer('parent_id'), tag: text() })
  const parent = defineCube('Parents', {
    sql: () => ({ from: parents, where: sql`true` }),
    dimensions: optional ? {
      id: { name: 'id', type: 'number', sql: parents.id, primaryKey: true },
      amount: { name: 'amount', type: 'number', sql: parents.budget }
    } : {},
    measures: {
      budget: { name: 'budget', type: 'sum', sql: parents.budget },
      people: { name: 'people', type: 'countDistinct', sql: parents.id },
      mean: { name: 'mean', type: 'calculated', calculatedSql: '{budget} / NULLIF({people}, 0)' },
      double: { name: 'double', type: 'calculated', calculatedSql: '{budget} * 2' }
    }
  })
  const child = defineCube('Children', {
    sql: () => ({ from: children, where: sql`true` }),
    dimensions: { tag: { name: 'tag', type: 'string', sql: children.tag } },
    measures: {},
    joins: { Parents: { targetCube: parent, relationship: 'belongsTo', sqlJoinType: optional ? 'left' : undefined, on: [{ source: children.parentId, target: parents.id }] } }
  })
  const database = new Database(':memory:')
  try {
    database.exec(`
      CREATE TABLE parents (id INTEGER PRIMARY KEY, budget INTEGER);
      CREATE TABLE children (id INTEGER PRIMARY KEY, parent_id INTEGER, tag TEXT);
      INSERT INTO parents VALUES (1, 7), (2, 10);
      INSERT INTO children VALUES (1, 1, 'a'), (2, 2, 'a');
    `)
    const layer = new SemanticLayerCompiler({ drizzle: drizzle(database), engineType: 'sqlite' })
    layer.registerCube(parent)
    layer.registerCube(child)
    const query = { dimensions: ['Children.tag'], measures: ['Parents.double'] }
    const expected = [{ 'Children.tag': 'a', 'Parents.double': 34 }]
    expect((await layer.execute(query, {})).data).toEqual(expected)
    expect((await layer.execute({
      ...query, filters: [{ member: 'Parents.double', operator: 'gt', values: [25] }]
    }, {})).data).toEqual(expected)
    database.exec("INSERT INTO children VALUES (3, 1, 'a'), (4, 9, 'b')")
    if (!optional) {
      // Without an exposed owner key the two formula inputs cannot be reduced together.
      await expect(layer.execute({ ...query, measures: ['Parents.mean'] }, {}))
        .rejects.toMatchObject({ reasons: [{ code: 'server.errors.mixedAggregateGrain' }] })
      return
    }
    const meanQuery: SemanticQuery = {
      dimensions: ['Children.tag', 'Parents.amount'], measures: ['Parents.mean'],
      order: { 'Children.tag': 'asc', 'Parents.amount': 'asc' }
    }
    const averages = await layer.execute(meanQuery, {})
    expect(averages.data).toEqual([
      { 'Children.tag': 'a', 'Parents.amount': 7, 'Parents.mean': 7 },
      { 'Children.tag': 'a', 'Parents.amount': 10, 'Parents.mean': 10 },
      { 'Children.tag': 'b', 'Parents.amount': null, 'Parents.mean': null }
    ])
    const filtered = await layer.execute({
      ...meanQuery, filters: [{ member: 'Parents.amount', operator: 'lt', values: [9] }]
    }, {})
    expect(filtered.data).toEqual([
      { 'Children.tag': 'a', 'Parents.amount': null, 'Parents.mean': null },
      { 'Children.tag': 'a', 'Parents.amount': 7, 'Parents.mean': 7 },
      { 'Children.tag': 'b', 'Parents.amount': null, 'Parents.mean': null }
    ])
  } finally {
    database.close()
  }
})

it.each(['TEXT', 'INTEGER'])('uses both parts of each related owner key in each group (%s)', async affinity => {
  const branches = sqliteTable('branches', {
    region: integer().notNull(),
    branch: (affinity === 'INTEGER' ? integer() : text()).notNull(),
    budget: integer()
  }, table => [primaryKey({ columns: [table.region, table.branch] })])
  const staff = sqliteTable('staff', {
    region: integer().notNull(),
    staffId: integer('staff_id').notNull(),
    branch: (affinity === 'INTEGER' ? integer() : text()).notNull(),
    salary: integer()
  }, table => [primaryKey({ columns: [table.region, table.staffId] })])
  const tasks = sqliteTable('tasks', {
    region: integer().notNull(),
    staffId: integer('staff_id').notNull(),
    category: text().notNull()
  })
  const database = new Database(':memory:')
  try {
    database.exec(`
      CREATE TABLE branches (region INTEGER NOT NULL, branch ${affinity} NOT NULL, budget INTEGER, PRIMARY KEY (region, branch));
      CREATE TABLE staff (region INTEGER NOT NULL, staff_id INTEGER NOT NULL, branch ${affinity} COLLATE NOCASE NOT NULL, salary INTEGER, PRIMARY KEY (region, staff_id));
      CREATE TABLE tasks (region INTEGER NOT NULL, staff_id INTEGER NOT NULL, category TEXT NOT NULL);
      INSERT INTO branches VALUES (1, 'a', 100), (2, 'a', 100), (3, 'A', 200), (3, 'a', 100), (4, 'a', NULL);
      INSERT INTO staff VALUES (1, 1, 'a', 10), (1, 2, 'a', 20), (2, 1, 'a', 30), (3, 1, 'a', 40), (4, 1, 'a', 50);
      INSERT INTO tasks VALUES (1, 1, 'A'), (1, 1, 'A'), (1, 2, 'A'), (2, 1, 'A'), (2, 1, 'B'), (3, 1, 'A'), (3, 1, 'C'), (4, 1, 'D');
    `)
    const branchesCube = defineCube('Branches', {
      sql: () => ({ from: branches, where: sql`true` }),
      dimensions: {
        region: { name: 'region', type: 'number', sql: branches.region, primaryKey: true },
        branch: { name: 'branch', type: 'string', sql: branches.branch, primaryKey: true }
      },
      measures: {
        budget: { name: 'budget', type: 'sum', sql: branches.budget },
        countWithBudget: { name: 'countWithBudget', type: 'count', sql: branches.budget }
      }
    })
    const tasksCube = defineCube('Tasks', {
      sql: () => ({ from: tasks, where: sql`true` }),
      dimensions: {
        category: { name: 'category', type: 'string', sql: tasks.category },
        bucket: { name: 'bucket', type: 'string', sql: () => sql`case when ${tasks.category} = ${'A'} then ${'first'} end` }
      },
      measures: {}
    })
    const staffCube = defineCube('Staff', {
      sql: () => ({ from: staff, where: sql`true` }),
      dimensions: {
        region: { name: 'region', type: 'number', sql: staff.region, primaryKey: true },
        id: { name: 'id', type: 'number', sql: staff.staffId, primaryKey: true }
      },
      measures: { salary: { name: 'salary', type: 'sum', sql: staff.salary } },
      joins: {
        Branches: {
          targetCube: branchesCube,
          relationship: 'belongsTo',
          sqlJoinType: 'inner',
          on: [
            { source: staff.region, target: branches.region },
            { source: staff.branch, target: branches.branch }
          ]
        },
        Tasks: {
          targetCube: tasksCube,
          relationship: 'hasMany',
          sqlJoinType: 'inner',
          on: [
            { source: staff.region, target: tasks.region },
            { source: staff.staffId, target: tasks.staffId }
          ]
        }
      }
    })
    const layer = new SemanticLayerCompiler({ drizzle: drizzle(database), engineType: 'sqlite' })
    for (const cube of [staffCube, branchesCube, tasksCube]) layer.registerCube(cube)
    const { data } = await layer.execute({
      measures: ['Staff.salary', 'Branches.budget', 'Branches.countWithBudget'],
      dimensions: ['Tasks.category'],
      order: { 'Tasks.category': 'asc' }
    }, { organisationId: 1 })
    expect(data).toEqual([
      { 'Tasks.category': 'A', 'Staff.salary': 100, 'Branches.budget': 500, 'Branches.countWithBudget': 4 },
      { 'Tasks.category': 'B', 'Staff.salary': 30, 'Branches.budget': 100, 'Branches.countWithBudget': 1 },
      { 'Tasks.category': 'C', 'Staff.salary': 40, 'Branches.budget': 300, 'Branches.countWithBudget': 2 },
      { 'Tasks.category': 'D', 'Staff.salary': 50, 'Branches.budget': null, 'Branches.countWithBudget': 0 }
    ])
    const bucketQuery: SemanticQuery = {
      measures: ['Staff.salary', 'Branches.budget'],
      dimensions: ['Tasks.bucket'],
      order: { 'Tasks.bucket': 'asc' }
    }
    const { params } = await layer.dryRun(bucketQuery, { organisationId: 1 })
    expect(params).toEqual(['A', 'first'])
    const buckets = await layer.execute(bucketQuery, { organisationId: 1 })
    expect(buckets.data).toEqual([
      { 'Tasks.bucket': null, 'Staff.salary': 120, 'Branches.budget': 400 },
      { 'Tasks.bucket': 'first', 'Staff.salary': 100, 'Branches.budget': 500 }
    ])
    await expect(layer.execute({
      ...bucketQuery, filters: [{ member: 'Staff.salary', operator: 'gt', values: [0] }]
    }, { organisationId: 1 })).rejects.toThrow(/cannot preserve aggregate totals/i)
  } finally {
    database.close()
  }
})

describe('PostgreSQL UUID owner keys', () => {
  const branches = pgTable('pg_branches', {
    region: pgInteger(),
    id: uuid(),
    budget: pgInteger()
  }, table => [pgPrimaryKey({ columns: [table.region, table.id] })])
  const staff = pgTable('pg_staff', {
    id: uuid().primaryKey(),
    region: pgInteger(),
    branch: uuid(),
    salary: pgInteger()
  })
  const tasks = pgTable('pg_tasks', { staffId: uuid('staff_id'), category: pgInteger() })
  const branchesCube = defineCube('Branches', {
    sql: () => ({ from: branches, where: sql`true` }),
    dimensions: {
      region: { name: 'region', type: 'number', sql: branches.region, primaryKey: true },
      id: { name: 'id', type: 'string', sql: branches.id, primaryKey: true }
    },
    measures: { budget: { name: 'budget', type: 'sum', sql: branches.budget } }
  })
  const tasksCube = defineCube('Tasks', {
    sql: () => ({ from: tasks, where: sql`true` }),
    dimensions: { category: { name: 'category', type: 'number', sql: tasks.category } },
    measures: {}
  })
  const staffCube = defineCube('Staff', {
    sql: () => ({ from: staff, where: sql`true` }),
    dimensions: { id: { name: 'id', type: 'string', sql: staff.id, primaryKey: true } },
    measures: {
      salary: { name: 'salary', type: 'sum', sql: staff.salary },
      count: { name: 'count', type: 'countDistinct', sql: staff.id }
    },
    joins: {
      Branches: {
        targetCube: branchesCube, relationship: 'belongsTo', sqlJoinType: 'inner',
        on: [{ source: staff.region, target: branches.region }, { source: staff.branch, target: branches.id }]
      },
      Tasks: {
        targetCube: tasksCube, relationship: 'hasMany', sqlJoinType: 'inner',
        on: [{ source: staff.id, target: tasks.staffId }]
      }
    }
  })
  function compiler(db: DrizzleDatabase) {
    const layer = new SemanticLayerCompiler({ drizzle: db, engineType: 'postgres' })
    for (const cube of [staffCube, branchesCube, tasksCube]) layer.registerCube(cube)
    return layer
  }
  const dimensions = ['Tasks.category']
  const related = { measures: ['Staff.salary', 'Branches.budget'], dimensions }
  it('uses both columns of an implicitly non-null composite parent key', async () => {
    const { sql: statement } = await compiler(postgresDrizzle.mock()).dryRun(related, {})
    expect(statement.replace(/\s+/g, ' ')).toMatch(/partition by [^)]*"pg_branches"\."region", "pg_branches"\."id"/i)
  })

  it.skipIf(getTestDatabaseType() !== 'postgres')('counts each UUID owner once despite repeated witnesses and equal values', async () => {
    const client = postgres(process.env.TEST_DATABASE_URL ?? 'postgresql://test:test@localhost:54333/drizzle_cube_test', { max: 1 })
    try {
      await client.unsafe(`
        CREATE TEMP TABLE pg_branches (region integer, id uuid, budget integer, PRIMARY KEY (region,id));
        CREATE TEMP TABLE pg_staff (id uuid PRIMARY KEY, region integer, branch uuid, salary integer);
        CREATE TEMP TABLE pg_tasks (staff_id uuid, category integer);
      `).simple()
      const db = postgresDrizzle(client)
      const first = '00000000-0000-0000-0000-000000000001'
      const second = '00000000-0000-0000-0000-000000000002'
      await db.insert(branches).values({ region: 1, id: first, budget: 7 })
      await db.insert(staff).values([first, second].map(id => ({ id, branch: first, region: 1, salary: 1000 })))
      await db.insert(tasks).values([first, first, second].map(staffId => ({ staffId, category: 1 })))
      const leftJoin = new SemanticLayerCompiler({ drizzle: db, engineType: 'postgres' })
      leftJoin.registerCube(branchesCube)
      leftJoin.registerCube({
        ...staffCube,
        dimensions: {
          ...staffCube.dimensions,
          region: { name: 'region', type: 'number', sql: staff.region },
          branch: { name: 'branch', type: 'string', sql: staff.branch }
        },
        measures: { average: { name: 'average', type: 'avg', sql: staff.salary } },
        joins: { Branches: { ...staffCube.joins!.Branches, sqlJoinType: 'left' } }
      })
      for (const group of [['Staff.region', 'Staff.branch'], ['Branches.region', 'Branches.id'], ['Staff.id']]) {
        const { data } = await leftJoin.execute({ measures: ['Staff.average', 'Branches.budget'], dimensions: group }, {})
        expect(data).toHaveLength(group[0] === 'Staff.id' ? 2 : 1)
        for (const row of data) expect(row).toMatchObject({ 'Staff.average': 1000, 'Branches.budget': 7 })
      }
      const layer = compiler(db)
      expect((await layer.execute({ measures: ['Staff.salary', 'Staff.count'], dimensions }, {})).data)
        .toEqual([{ 'Tasks.category': 1, 'Staff.salary': 2000, 'Staff.count': 2 }])
      expect((await layer.execute(related, {})).data)
        .toEqual([{ 'Tasks.category': 1, 'Staff.salary': 2000, 'Branches.budget': 7 }])
    } finally {
      await client.end()
    }
  })
})
