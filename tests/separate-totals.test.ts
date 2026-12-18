import { and, eq, sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { QueryExecutor } from '../src/server/executor'
import type { Filter, SemanticQuery } from '../src/server/types'
import { testSecurityContexts } from './helpers/enhanced-test-data'
import { getTestCubes } from './helpers/test-cubes'
import { createTestDatabaseExecutor, getTestSchema } from './helpers/test-database'
import { TestExecutor } from './helpers/test-utilities'

/** A time entry or a workday, with the employee and the department it belongs to. */
interface ChildRow {
  day: unknown
  employee: number
  salary: unknown
  active: unknown
  department: number | null
  budget: unknown
  hours?: unknown
  allocation?: string | null
  happiness?: number | null
  lines?: number | null
}

type Child = 'TimeEntries' | 'Productivity'

interface Case {
  child: Child
  measures: string[]
  dimensions?: string[]
  granularity?: 'day' | 'quarter' | 'year'
  /** Excludes days at both ends of the seeded year. */
  dateRange?: [string, string]
  /** Reads only workdays with lines of code. */
  withCode?: boolean
  /** Keeps the groups whose total of this measure is above the lowest one. */
  aboveLowest?: string
}

/** Whole numbers just below a value and at or just above it. PostgreSQL compares integer totals only with whole numbers. */
const around = (value: number) => [Math.ceil(value) - 1, Math.ceil(value)]
const total = (values: unknown[]) => values.reduce<number>((sum, value) => sum + Number(value ?? 0), 0)
/** An average of no values reads 0. */
const average = (values: unknown[]) => {
  const known = values.filter(value => value != null)
  return known.length > 0 ? total(known) / known.length : 0
}
/** One row for each employee or department. */
const once = (rows: ChildRow[], key: 'employee' | 'department') => [...new Map(rows.map(row => [row[key], row])).values()]
const salaries = (rows: ChildRow[]) => once(rows, 'employee').map(row => row.salary)
const budgets = (rows: ChildRow[]) => once(rows, 'department').map(row => row.budget)

const MEASURES: Record<string, (rows: ChildRow[]) => number> = {
  'TimeEntries.totalHours': rows => total(rows.map(row => row.hours)),
  'TimeEntries.avgHours': rows => average(rows.map(row => row.hours)),
  'Productivity.recordCount': rows => rows.length,
  'Productivity.moods': rows => new Set(rows.map(row => row.happiness).filter(value => value != null)).size,
  'Productivity.avgLinesOfCode': rows => average(rows.map(row => row.lines)),
  'Employees.count': rows => once(rows, 'employee').length,
  'Employees.activeShare': rows => once(rows, 'employee').filter(row => row.active).length / once(rows, 'employee').length,
  'Employees.avgSalary': rows => average(salaries(rows)),
  'Employees.totalSalary': rows => total(salaries(rows)),
  'Employees.doubleSalary': rows => 2 * total(salaries(rows)),
  'Departments.count': rows => once(rows, 'department').length,
  'Departments.totalBudget': rows => total(budgets(rows)),
  'Departments.doubleBudget': rows => 2 * total(budgets(rows)),
  'Departments.avgBudget': rows => average(budgets(rows)),
  'Departments.maxBudget': rows => Math.max(...budgets(rows).map(Number))
}

const DIMENSIONS: Record<string, (row: ChildRow) => unknown> = {
  'TimeEntries.allocationType': row => row.allocation,
  'TimeEntries.hoursBand': row => Number(row.hours) >= 4 ? 'Long' : 'Short',
  'TimeEntries.employeeId': row => row.employee,
  'TimeEntries.departmentId': row => row.department,
  'Productivity.linesOfCode': row => row.lines,
  'Productivity.happinessLevel': ({ happiness }) =>
    happiness == null || happiness > 8 ? 'Very High' : happiness <= 3 ? 'Low' : happiness <= 6 ? 'Medium' : 'High',
  'Employees.departmentId': row => row.department,
  'Departments.id': row => row.department
}

/** Each case with a title that names its query. */
const titled = (cases: Case[]) => cases.map(test => {
  const { measures, dimensions = [], granularity, dateRange, withCode, aboveLowest } = test
  const groupedBy = [...dimensions, ...granularity ? [granularity] : []]
  const name = (members: string[]) => members.map(member => member.split('.').pop()).join(', ')
  return [[
    name(measures), groupedBy.length > 0 && `by ${name(groupedBy)}`, withCode && 'on days with code',
    dateRange && 'in a date range', aboveLowest && `above the lowest ${name([aboveLowest])}`
  ].filter(Boolean).join(' '), test] as const
})

const calendarDay = (value: unknown) => (value instanceof Date ? value.toISOString() : String(value)).slice(0, 10)

const outsideRange = (day: string, dateRange: Case['dateRange']) => dateRange && (day < dateRange[0] || day > dateRange[1])

/** The time group of a day: none without a granularity, else the day or the first day of its quarter or year. */
const timeBucket = (day: string, granularity: Case['granularity']) => {
  const month = granularity === 'quarter' ? 1 + 3 * Math.floor((Number(day.slice(5, 7)) - 1) / 3) : 1
  return granularity ? [granularity === 'day' ? day : `${day.slice(0, 4)}-${String(month).padStart(2, '0')}-01`] : []
}

describe('totals of cubes that repeat each other\'s rows', () => {
  let executor: TestExecutor
  let close: (() => void) | undefined
  let children: Record<Child, ChildRow[]>

  beforeAll(async () => {
    const created = await createTestDatabaseExecutor()
    close = created.close
    const { db } = created.executor
    const { employees, departments, productivity, timeEntries } = await getTestSchema()
    const { organisationId } = testSecurityContexts.org1

    const cubes = await getTestCubes()
    const staff = cubes.get('Employees')!
    cubes.set('Employees', {
      ...staff,
      measures: {
        ...staff.measures,
        doubleSalary: { name: 'doubleSalary', type: 'calculated', calculatedSql: '{totalSalary} * 2' },
        budgetEach: { name: 'budgetEach', type: 'calculated', calculatedSql: '{Departments.totalBudget} / {count}' },
        activeShare: { name: 'activeShare', type: 'calculated', calculatedSql: '1.0 * {activeCount} / NULLIF({count}, 0)' }
      }
    })
    const units = cubes.get('Departments')!
    cubes.set('Departments', {
      ...units,
      measures: {
        ...units.measures,
        doubleBudget: { name: 'doubleBudget', type: 'calculated', calculatedSql: '{totalBudget} * 2' }
      }
    })
    const workdays = cubes.get('Productivity')!
    cubes.set('Productivity', {
      ...workdays,
      measures: {
        ...workdays.measures,
        moods: { name: 'moods', type: 'number', sql: sql`count(distinct ${productivity.happinessIndex})` }
      }
    })
    const entries = cubes.get('TimeEntries')!
    cubes.set('TimeEntries', {
      ...entries,
      dimensions: {
        ...entries.dimensions,
        hoursBand: { name: 'hoursBand', type: 'string', sql: sql`case when ${timeEntries.hours} >= 4 then 'Long' else 'Short' end` }
      }
    })
    executor = new TestExecutor(new QueryExecutor(created.executor), cubes, testSecurityContexts.org1)

    const owners = { employee: employees.id, salary: employees.salary, active: employees.active, department: departments.id, budget: departments.budget }
    const visible = (table: typeof employees | typeof departments) => eq(table.organisationId, organisationId)
    children = {
      TimeEntries: await db
        .select({ ...owners, day: timeEntries.date, hours: timeEntries.hours, allocation: timeEntries.allocationType })
        .from(timeEntries)
        .innerJoin(employees, and(eq(employees.id, timeEntries.employeeId), visible(employees)))
        .innerJoin(departments, and(eq(departments.id, timeEntries.departmentId), visible(departments)))
        .where(eq(timeEntries.organisationId, organisationId)),
      Productivity: await db
        .select({ ...owners, day: productivity.date, lines: productivity.linesOfCode, happiness: productivity.happinessIndex })
        .from(productivity)
        .innerJoin(employees, and(eq(employees.id, productivity.employeeId), visible(employees)))
        .leftJoin(departments, and(eq(departments.id, employees.departmentId), visible(departments)))
        .where(eq(productivity.organisationId, organisationId))
    }
  })

  afterAll(() => close?.())

  /** The query's result, worked out from the child rows: each employee and department counts once in a group. */
  function expectedGroups({ child, measures, dimensions = [], granularity, dateRange, withCode, aboveLowest }: Case) {
    const readsDepartments = [...measures, ...dimensions, aboveLowest].some(member => member?.match(/^Departments|departmentId$/))
    const groups = new Map<string, ChildRow[]>()
    for (const row of children[child]) {
      const day = calendarDay(row.day)
      if (outsideRange(day, dateRange)) continue
      if ((withCode && !(Number(row.lines) > 0)) || (readsDepartments && row.department === null)) continue
      const key = [...dimensions.map(dimension => String(DIMENSIONS[dimension](row))), ...timeBucket(day, granularity)].join()
      groups.set(key, [...groups.get(key) ?? [], row])
    }
    return groups
  }

  async function check(_title: string, test: Case) {
    const { child, measures, dimensions = [], granularity, dateRange, withCode, aboveLowest } = test
    const groups = expectedGroups(test)
    expect(groups.size).toBeGreaterThan(0)
    const time = `${child}.date`
    const filters: Filter[] = withCode ? [{ member: 'Productivity.linesOfCode', operator: 'gt', values: [0] }] : []
    const query: SemanticQuery = {
      measures, dimensions,
      timeDimensions: granularity || dateRange ? [{ dimension: time, granularity, dateRange }] : undefined
    }
    const lowest = aboveLowest ? Math.min(...[...groups.values()].map(MEASURES[aboveLowest])) : 0
    for (const minimum of aboveLowest ? around(lowest) : [undefined]) {
      const { data } = await executor.executeQuery({
        ...query,
        filters: minimum === undefined ? filters : [...filters, { member: aboveLowest!, operator: 'gt', values: [minimum] }]
      })
      const kept = [...groups].filter(([, rows]) => minimum === undefined || MEASURES[aboveLowest!](rows) > minimum)
      expect(data).toHaveLength(kept.length)
      const actualKeys = data.map(row => [...dimensions.map(dimension => String(row[dimension])), ...granularity ? [calendarDay(row[time])] : []].join())
      // Guard against multiplied/duplicate groups (R2, KTD2).
      expect(new Set(actualKeys).size).toBe(data.length)
      expect(Object.fromEntries(data.map((row, index) => [
        actualKeys[index],
        Object.fromEntries(measures.map(measure => [measure, Number(row[measure])]))
      ]))).toEqual(Object.fromEntries(kept.map(([key, rows]) => [
        key, Object.fromEntries(measures.map(measure => [measure, expect.closeTo(MEASURES[measure](rows), 3)]))
      ])))
    }
  }

  const [level, allocation, band] = ['Productivity.happinessLevel', 'TimeEntries.allocationType', 'TimeEntries.hoursBand']
  const [employee, department] = ['TimeEntries.employeeId', 'TimeEntries.departmentId']
  const [hours, salary, budget] = ['TimeEntries.avgHours', 'Employees.totalSalary', 'Departments.totalBudget']

  it.each(titled([
    { child: 'Productivity', measures: ['Productivity.avgLinesOfCode', salary], dimensions: [level] },
    { child: 'Productivity', measures: ['Productivity.recordCount', salary], dimensions: [level] },
    { child: 'Productivity', measures: ['Productivity.recordCount', salary, budget], dimensions: [level] },
    { child: 'Productivity', measures: ['Productivity.moods', salary], dimensions: [level] },
    { child: 'TimeEntries', measures: [hours, salary] },
    { child: 'TimeEntries', measures: [hours, salary, budget] },
    { child: 'TimeEntries', measures: [hours, salary], granularity: 'year' },
    { child: 'TimeEntries', measures: [hours, salary], granularity: 'quarter' },
    { child: 'TimeEntries', measures: [hours, salary], dimensions: [allocation], granularity: 'quarter', dateRange: ['2024-02-01', '2024-05-31'] },
    { child: 'TimeEntries', measures: [hours, salary], dateRange: ['2024-02-01', '2024-05-31'] },
    { child: 'TimeEntries', measures: [hours, salary, budget], dimensions: [allocation] },
    { child: 'TimeEntries', measures: ['TimeEntries.totalHours', salary, budget], dimensions: [allocation] },
    { child: 'TimeEntries', measures: [hours, salary, budget], dimensions: [band] },
    { child: 'TimeEntries', measures: [hours, salary, budget], dimensions: [employee] },
    { child: 'TimeEntries', measures: [hours, salary, budget], dimensions: [department] },
    { child: 'TimeEntries', measures: [hours, salary, budget], dimensions: [employee, department] },
    {
      child: 'TimeEntries', measures: ['TimeEntries.totalHours', salary, 'Departments.count'], dimensions: ['Departments.id'],
      granularity: 'day', dateRange: ['2024-02-01', '2024-02-14']
    }
  ]))('adds up each employee and department once beside their rows: %s', check)

  it.each(titled([
    { child: 'Productivity', measures: ['Employees.count'], dimensions: [level] },
    { child: 'Productivity', measures: [salary, 'Employees.count'], dimensions: [level] },
    { child: 'Productivity', measures: ['Employees.activeShare'], dimensions: [level] },
    { child: 'Productivity', measures: ['Employees.doubleSalary', budget], dimensions: [level] },
    { child: 'Productivity', measures: [salary, budget], withCode: true },
    { child: 'Productivity', measures: [salary, budget], withCode: true, dimensions: ['Employees.departmentId'] },
    { child: 'Productivity', measures: [salary, budget], withCode: true, dimensions: ['Productivity.linesOfCode'] },
    { child: 'Productivity', measures: [salary, 'Departments.avgBudget'], withCode: true },
    { child: 'Productivity', measures: [salary, 'Departments.maxBudget', 'Departments.count'], withCode: true }
  ]))('counts employees and departments once when rows only group or filter them: %s', check)

  it.each(titled([
    { child: 'TimeEntries', measures: [hours, salary], dimensions: [allocation], aboveLowest: budget },
    { child: 'TimeEntries', measures: [hours, salary], dimensions: [band], aboveLowest: budget },
    { child: 'Productivity', measures: ['Productivity.avgLinesOfCode'], dimensions: [level], aboveLowest: salary },
    { child: 'Productivity', measures: ['Productivity.recordCount', salary], dimensions: [level], aboveLowest: 'Productivity.avgLinesOfCode' },
    { child: 'Productivity', measures: ['Employees.count'], dimensions: [level], aboveLowest: 'Employees.count' },
    { child: 'Productivity', measures: [salary], dimensions: ['Employees.departmentId'], withCode: true, aboveLowest: budget },
    { child: 'Productivity', measures: [salary, budget], dimensions: ['Productivity.linesOfCode'], withCode: true, aboveLowest: 'Employees.doubleSalary' },
    {
      child: 'Productivity', measures: ['Employees.avgSalary', budget, 'Departments.doubleBudget'], dimensions: ['Employees.departmentId'],
      withCode: true, aboveLowest: 'Departments.doubleBudget'
    }
  ]))('applies a filter on a total to the groups: %s', check)

  it('still answers when a formula would divide by the number of employees in an empty department', async () => {
    const { data } = await executor.executeQuery({
      measures: ['Employees.budgetEach', 'Productivity.avgLinesOfCode'], dimensions: ['Departments.name']
    })
    expect(data.length).toBeGreaterThan(0)
    expect(new Set(data.map(row => String(row['Departments.name']))).size).toBe(data.length)
    for (const row of data) {
      const budgetEach = row['Employees.budgetEach']
      if (budgetEach !== null && budgetEach !== undefined) {
        expect(Number.isFinite(Number(budgetEach))).toBe(true)
      }
      const avgLines = row['Productivity.avgLinesOfCode']
      if (avgLines !== null && avgLines !== undefined) {
        expect(Number.isFinite(Number(avgLines))).toBe(true)
      }
    }
    const engineering = data.find(row => row['Departments.name'] === 'Engineering')
    expect(engineering).toBeDefined()
    // Engineering budget 500,000 / 5 employees = 100,000
    expect(Number(engineering!['Employees.budgetEach'])).toBeCloseTo(100000, 3)
  })

  it.each(['gt', 'equals'] as const)('requires a matching workday for happiness %s 100 even when counting workdays', async operator => {
    const filters: Filter[] = [{ member: 'Productivity.happinessIndex', operator, values: [100] }]
    for (const measures of [['Employees.count'], ['Employees.count', 'Productivity.recordCount']]) {
      const { data } = await executor.executeQuery({ measures, dimensions: ['Departments.name'], filters })
      expect(data).toEqual([])
    }
  })

  it.each(['lt', 'notSet'] as const)('applies %s to the original salary sum when adding hours', async operator => {
    const filters: Filter[] = [{ member: salary, operator, values: operator === 'lt' ? [10] : [] }]
    // Quality Assurance has one employee with unknown salary. Other departments
    // with time entries but no employees have no salary group at all.
    const totalHours = 'TimeEntries.totalHours'
    for (const measures of [[salary], [salary, totalHours], [totalHours, salary]]) {
      const { data } = await executor.executeQuery({ measures, dimensions: ['Departments.name'], filters })
      expect(data.map(row => [row['Departments.name'], row[salary]])).toEqual(operator === 'lt' ? [] : [['Quality Assurance', null]])
    }
  })

  it('omits departments and time buckets when no workday falls in the requested range', async () => {
    const measures = ['Employees.count', 'Productivity.totalLinesOfCode']
    const range = { dimension: 'Productivity.date', dateRange: ['2019-01-01', '2019-03-31'] }
    const departments = await executor.executeQuery({ measures, dimensions: ['Departments.name'], timeDimensions: [range] })
    expect(departments.data).toEqual([])
    const months = await executor.executeQuery({ measures, timeDimensions: [{ ...range, granularity: 'month' }] })
    expect(months.data).toEqual([])
  })

  it.each(['Productivity.totalLinesOfCode', 'Productivity.avgLinesOfCode'])(
    'keeps employees without workdays in a total filtered by %s', async member => {
      const [{ [member]: value }] = (await executor.executeQuery({ measures: [member] })).data
      const { data: [everyone] } = await executor.executeQuery({ measures: [salary] })
      const [below, above] = around(Number(value))
      for (const measures of [[salary], [salary, member]]) {
        const filtered = async (minimum: number) =>
          (await executor.executeQuery({ measures, filters: [{ member, operator: 'gt', values: [minimum] }] })).data
        expect(await filtered(below)).toMatchObject([everyone])
        expect(await filtered(above)).toEqual([])
      }
    }
  )
})
