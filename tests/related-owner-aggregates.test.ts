import { and, countDistinct, eq, gt, gte, sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { QueryExecutor } from '../src/server/executor'
import type { DatabaseExecutor, SemanticQuery } from '../src/server/types'
import { testSecurityContexts } from './helpers/enhanced-test-data'
import { getTestCubes } from './helpers/test-cubes'
import { createTestDatabaseExecutor, getTestSchema } from './helpers/test-database'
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

  it('keeps the salary total when productivity is used only in HAVING', async () => {
    const lines = 'Productivity.totalLinesOfCode'
    const { data: salaries } = await executor.executeQuery({ measures: [salary] })
    const { data: productivity } = await executor.executeQuery({ measures: [lines] })
    const total = Number(productivity[0][lines])
    expect(total).toBeGreaterThan(0)
    for (const measures of [[salary], [salary, lines]]) {
      const above = (minimum: number) => executor.executeQuery({
        measures, filters: [{ member: lines, operator: 'gt', values: [minimum] }]
      })
      expect((await above(0)).data).toMatchObject(salaries)
      expect((await above(total)).data).toEqual([])
    }
  })

  it('does not average employee averages for a filter on all productivity', async () => {
    const member = 'Productivity.avgLinesOfCode'
    const { data: values } = await executor.executeQuery({ measures: [member] })
    const { data: salaries } = await executor.executeQuery({ measures: [salary] })
    const average = Number(values[0][member])
    expect(average).toBeGreaterThan(0)
    for (const measures of [[salary], [salary, member]]) {
      const above = (minimum: number) => executor.executeQuery({
        measures, filters: [{ member, operator: 'gt', values: [minimum] }]
      })
      const { data } = await above(average - 0.01)
      expect(data).toMatchObject(salaries)
      if (measures.includes(member)) expect(Number(data[0][member])).toBeCloseTo(average)
      expect((await above(average + 0.01)).data).toEqual([])
    }
    const { data } = await executor.executeQuery({
      measures: [salary], dimensions: ['Employees.id'], filters: [{ member, operator: 'gt', values: [0] }]
    })
    expect(data.length).toBeGreaterThan(0)
  })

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
