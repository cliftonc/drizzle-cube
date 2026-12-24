import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { eq, sql } from 'drizzle-orm'
import { defineCube } from '../src/server/cube-utils'
import { QueryExecutor } from '../src/server/executor'
import type { Measure, SemanticQuery } from '../src/server/types'
import { testSecurityContexts } from './helpers/enhanced-test-data'
import { createTestDatabaseExecutor, getTestSchema } from './helpers/test-database'

const { departments, employees } = await getTestSchema()
const salary = sql`${employees.salary} / 1000`

const PEOPLE = [
  'Alex Chen', 'Mike Rodriguez', 'Sarah Johnson', 'Emily Davis', 'James Wilson',
  'Lisa Martinez', 'David Kim', 'Rachel Green'
]

type Window = [title: string, type: Measure['type'], config: Measure['windowConfig'], expected: (number | null)[]]

const highestFirst = [{ field: 'total', direction: 'desc' as const }]
const inDepartment = { partitionBy: ['department'], orderBy: highestFirst }
const byNameFromZ = { partitionBy: ['department'], orderBy: [{ field: 'name', direction: 'desc' as const }] }

describe('Values of window measures', () => {
  let executor: QueryExecutor
  let close: () => void

  beforeAll(async () => {
    const database = await createTestDatabaseExecutor()
    executor = new QueryExecutor(database.executor)
    close = database.close
  })
  afterAll(() => close?.())

  /** Runs the query. Both cubes get a measure `window` of this type and config. */
  async function report(type: Measure['type'], windowConfig: Measure['windowConfig'], query: SemanticQuery) {
    const window: Measure = { name: 'window', type, sql: salary, windowConfig }
    const cubes = [
      defineCube('Staff', {
        sql: ({ securityContext }) => ({ from: employees, where: eq(employees.organisationId, securityContext.organisationId) }),
        dimensions: {
          id: { name: 'id', type: 'number', sql: employees.id, primaryKey: true },
          name: { name: 'name', type: 'string', sql: employees.name },
          department: { name: 'department', type: 'number', sql: employees.departmentId },
          active: { name: 'active', type: 'boolean', sql: employees.active },
          createdAt: { name: 'createdAt', type: 'time', sql: employees.createdAt },
          startedAt: { name: 'startedAt', type: 'time', sql: employees.createdAt }
        },
        measures: {
          count: { name: 'count', type: 'count', sql: employees.id },
          total: { name: 'total', type: 'sum', sql: salary },
          activeCount: { name: 'activeCount', type: 'count', sql: employees.id, filters: [() => eq(employees.active, true)] },
          rank: { name: 'rank', type: 'rank', windowConfig: { measure: 'activeCount', orderBy: [{ field: 'activeCount', direction: 'desc' }] } },
          change: { name: 'change', type: 'lag', windowConfig: { measure: 'activeCount' } },
          window
        }
      }),
      defineCube('Departments', {
        sql: ({ securityContext }) => ({ from: departments, where: eq(departments.organisationId, securityContext.organisationId) }),
        joins: { Staff: { targetCube: 'Staff', relationship: 'hasMany', on: [{ source: departments.id, target: employees.departmentId }] } },
        dimensions: {
          id: { name: 'id', type: 'number', sql: departments.id, primaryKey: true },
          name: { name: 'name', type: 'string', sql: departments.name }
        },
        measures: { count: { name: 'count', type: 'count', sql: departments.id }, window }
      })
    ]
    return (await executor.execute(new Map(cubes.map(cube => [cube.name, cube])), query, testSecurityContexts.org1)).data
  }

  const value = (cell: unknown) => cell === null ? null : Math.round(Number(cell) * 100) / 100
  const column = (rows: Record<string, unknown>[], measure: string) => rows.map(row => value(row[measure]))
  const theEight = { member: 'Staff.name', operator: 'equals' as const, values: PEOPLE }
  const named = (...values: string[]) => ({ member: 'Departments.name', operator: 'equals' as const, values })

  /** The window value of each person, in the order of PEOPLE */
  async function byPerson(type: Measure['type'], config: Measure['windowConfig'], query: SemanticQuery = { dimensions: ['Staff.name', 'Staff.department', 'Staff.active'] }) {
    const rows = await report(type, config, { measures: ['Staff.window'], filters: [theEight], ...query })
    expect(rows).toHaveLength(PEOPLE.length)
    return PEOPLE.map(name => value(rows.find(row => row['Staff.name'] === name)?.['Staff.window']))
  }

  // One row for each person, so the total is the person's salary in the test data, here in thousands:
  //     Engineering                             Marketing
  //     Alex    Mike    Sarah   Emily   James   Lisa    David   Rachel (the only one who is not active)
  //     125     110     95      85      75      85      72      68
  const windows: Window[] = [
    ['rank, highest first', 'rank', { orderBy: highestFirst },
      [1,      2,      3,      4,      6,      4,      7,      8]],
    ['rank, lowest first', 'rank', { orderBy: [{ field: 'total', direction: 'asc' }] },
      [8,      7,      6,      4,      3,      4,      2,      1]],
    ['rank by department and active, with the cube’s name before each field', 'rank', { partitionBy: ['Staff.department', 'Staff.active'], orderBy: [{ field: 'Staff.total', direction: 'desc' }] },
      [1,      2,      3,      4,      5,      1,      2,      1]],
    ['dense rank, highest first', 'denseRank', { orderBy: highestFirst },
      [1,      2,      3,      4,      5,      4,      6,      7]],
    ['row number, highest first and equal totals by name from Z to A', 'rowNumber', { orderBy: [...highestFirst, { field: 'name', direction: 'desc' }] },
      [1,      2,      3,      5,      6,      4,      7,      8]],
    ['four groups when nTile is missing, highest first and equal totals by name from A to Z', 'ntile', { orderBy: [...highestFirst, { field: 'name', direction: 'asc' }] },
      [1,      1,      2,      2,      3,      3,      4,      4]],
    ['two halves of the department, the first one larger', 'ntile', { ...inDepartment, nTile: 2 },
      [1,      1,      1,      2,      2,      1,      1,      2]],
    ['previous total', 'lag', { ...inDepartment, operation: 'raw' },
      [null,   125,    110,    95,     85,     null,   85,     72]],
    ['total from two rows later, or 0 when there is no such row', 'lead', { ...inDepartment, operation: 'raw', offset: 2, defaultValue: 0 },
      [95,     85,     75,     0,      0,      68,     0,      0]],
    ['total of the department’s first person by name from Z to A', 'firstValue', byNameFromZ,
      [95,     95,     95,     95,     95,     68,     68,     68]],
    ['total of the department’s last person by name from Z to A', 'lastValue', { ...byNameFromZ, frame: { type: 'rows', start: 'unbounded', end: 'unbounded' } },
      [125,    125,    125,    125,    125,    72,     72,     72]],
    ['running sum, the same for rows with equal totals', 'movingSum', { orderBy: highestFirst, frame: { type: 'range', start: 'unbounded', end: 'current' } },
      [125,    235,    330,    500,    575,    500,    647,    715]],
    ['average of the row and the next two', 'movingAvg', { ...inDepartment, frame: { type: 'rows', start: 0, end: 2 } },
      [110,    96.67,  85,     80,     75,     75,     70,     68]]
  ]
  it.each(windows)('%s', async (_, type, config, expected) => {
    expect(await byPerson(type, { measure: 'total', ...config })).toEqual(expected)
  })
  // Without `measure` a window measure reads the records, not totals. Each person is one record, so the values are the same.
  it.each(windows)('over the records of a joined cube: %s', async (_, type, config, expected) => {
    expect(await byPerson(type, config, { dimensions: ['Departments.name', 'Staff.name'] })).toEqual(expected)
  })

  // `operation` compares the total of the row with the value of the window. Without it, `lag` and `lead` give the difference.
  // `measure` can have the cube’s name before it, as here.
  it.each<Window>([
    ['change from the previous total', 'lag', inDepartment,
      [null,   -15,    -15,    -10,    -10,    null,   -13,    -4]],
    ['how much higher than the next total', 'lead', inDepartment,
      [15,     15,     10,     10,     null,   13,     4,      null]],
    // With `defaultValue: 0` the previous total of Alex and Lisa is 0. The result is null then, not a division by 0.
    ['ratio to the previous total, or null when that is 0', 'lag', { ...inDepartment, operation: 'ratio', defaultValue: 0 },
      [null,   0.88,   0.86,   0.89,   0.88,   null,   0.85,   0.94]],
    ['change from the previous total in percent, or null when that is 0', 'lag', { ...inDepartment, operation: 'percentChange', defaultValue: 0 },
      [null,   -12,    -13.64, -10.53, -11.76, null,   -15.29, -5.56]],
    ['share of the department’s total', 'movingSum', { partitionBy: ['department'], operation: 'ratio' },
      [0.26,   0.22,   0.19,   0.17,   0.15,   0.38,   0.32,   0.3]]
  ])('%s', async (_, type, config, expected) => {
    expect(await byPerson(type, { measure: 'Staff.total', ...config })).toEqual(expected)
  })

  // Emily and Lisa both earn 85. The database picks who comes first, so the two values can be either way round.
  it.each<Window>([
    ['row numbers', 'rowNumber', {}, [4, 5]],
    ['running sums when the frame counts rows', 'movingSum', { frame: { type: 'rows', start: 'unbounded', end: 'current' } }, [415, 500]]
  ])('gives rows with equal totals different %s', async (_, type, config, expected) => {
    const [, , , emily, , lisa] = await byPerson(type, { measure: 'total', orderBy: highestFirst, ...config })
    expect(new Set([emily, lisa])).toEqual(new Set(expected))
  })

  // The same salaries by the year of `createdAt`:
  //                     2020    2021    2022    2023    2024
  //     Engineering     125     110     95      85      75
  //     Marketing               85      68      72
  //     both            125     195     163     157     75
  it('running sum by year in each department, earliest year first when the window has no orderBy', async () => {
    const rows = await report('movingSum', { measure: 'total', partitionBy: ['department'] }, {
      dimensions: ['Staff.department'], measures: ['Staff.window'], timeDimensions: [{ dimension: 'Staff.createdAt', granularity: 'year' }],
      filters: [theEight], order: { 'Staff.department': 'asc', 'Staff.createdAt': 'asc' }
    })
    expect(column(rows, 'Staff.window')).toEqual([125, 235, 330, 415, 490, 85, 153, 225])
  })

  it('shows three windows side by side, by year: the rank and the change of the number of active people, and the average of the year’s total and the one before', async () => {
    const rows = await report('movingAvg', { measure: 'total', orderBy: [{ field: 'createdAt', direction: 'asc' }], frame: { type: 'rows', start: 1, end: 0 } }, {
      measures: ['Staff.activeCount', 'Staff.rank', 'Staff.change', 'Staff.window'], timeDimensions: [{ dimension: 'Staff.createdAt', granularity: 'year' }],
      filters: [theEight], order: { 'Staff.createdAt': 'asc' }
    })
    expect(column(rows, 'Staff.activeCount')).toEqual([1, 2, 1, 2, 1])
    expect(column(rows, 'Staff.rank')).toEqual([3, 1, 3, 1, 3])
    expect(column(rows, 'Staff.change')).toEqual([null, 1, -1, 1, -1])
    expect(column(rows, 'Staff.window')).toEqual([125, 160, 179, 160, 116])
  })

  // `startedAt` is the same date as `createdAt`. Sarah and Rachel started in the same quarter, so both get the sum that includes the other.
  //     Alex    Mike    Sarah   Emily   James   Lisa    David   Rachel
  //     2020-Q1 2021-Q3 2022-Q1 2023-Q1 2024-Q1 2021-Q4 2023-Q2 2022-Q1
  //     125     110     95      85      75      85      72      68
  it('running sum by quarter, latest first, in a report that also has the year', async () => {
    expect(await byPerson('movingSum', { measure: 'total', orderBy: [{ field: 'startedAt', direction: 'desc' }], frame: { type: 'range', start: 'unbounded', end: 'current' } }, {
      dimensions: ['Staff.name'], timeDimensions: [{ dimension: 'Staff.createdAt', granularity: 'year' }, { dimension: 'Staff.startedAt', granularity: 'quarter' }]
    })).toEqual(
      [715,    590,    395,    232,    75,     480,    147,    395])
  })

  // The line `both` of the table above, with the people found by the names of their departments. Both cubes have a window over `Staff.total`.
  it.each<Window>([
    ['change from the year before', 'lag', {}, [null, 70, -32, -6, -82]],
    ['running sum, earliest year first when the window has no orderBy', 'movingSum', {}, [125, 320, 483, 640, 715]],
    ['running sum, latest year first when orderBy is createdAt descending', 'movingSum', { orderBy: [{ field: 'Staff.createdAt', direction: 'desc' }] }, [715, 590, 395, 232, 75]]
  ])('by year in a joined cube: %s', async (_, type, config, expected) => {
    const rows = await report(type, { measure: 'Staff.total', ...config }, {
      measures: ['Staff.window', 'Departments.window'], timeDimensions: [{ dimension: 'Staff.createdAt', granularity: 'year' }],
      filters: [named('Engineering', 'Marketing')], order: { 'Staff.createdAt': 'asc' }
    })
    expect(column(rows, 'Staff.window')).toEqual(expected)
    expect(column(rows, 'Departments.window')).toEqual(expected)
  })

  it('running sum by year in each department, with the window in the departments cube', async () => {
    const rows = await report('movingSum', { measure: 'Staff.total', partitionBy: ['name'], orderBy: [{ field: 'Staff.createdAt', direction: 'asc' }] }, {
      dimensions: ['Departments.name'], measures: ['Staff.total', 'Departments.window'], timeDimensions: [{ dimension: 'Staff.createdAt', granularity: 'year' }],
      filters: [named('Engineering', 'Marketing')], order: { 'Departments.name': 'asc', 'Staff.createdAt': 'asc' }
    })
    expect(column(rows, 'Departments.window')).toEqual([125, 235, 330, 415, 490, 85, 153, 225])
  })

  // `count` without a cube's name is the count of the window's own cube. Each row is one department, so `Departments.count` is always 1.
  it.each<[string, number[]]>([
    ['count', [1, 1, 1]],
    ['Staff.count', [1, 2, 3]]
  ])('ranks departments by `%s`, with a window in the joined cube and one in the departments cube', async (count, inDepartments) => {
    const rows = await report('rank', { measure: count, orderBy: [{ field: count, direction: 'desc' }] }, {
      dimensions: ['Departments.name'], measures: ['Staff.count', 'Staff.window', 'Departments.window'],
      filters: [named('Engineering', 'Marketing', 'Finance')], order: { 'Staff.count': 'desc' }
    })
    expect(column(rows, 'Staff.count')).toEqual([5, 3, 2])
    expect(column(rows, 'Staff.window')).toEqual([1, 2, 3])
    expect(column(rows, 'Departments.window')).toEqual(inDepartments)
  })

  it('adds up the people of the departments by name from Z to A, and shows 0 people for a department without any', async () => {
    const rows = await report('movingSum', { measure: 'Staff.count', orderBy: [{ field: 'name', direction: 'desc' }] }, {
      dimensions: ['Departments.name'], measures: ['Staff.count', 'Departments.window'],
      filters: [named('Finance', 'Engineering', 'Consulting')], order: { 'Departments.name': 'desc' }
    })
    expect(column(rows, 'Staff.count')).toEqual([2, 5, 0])
    expect(column(rows, 'Departments.window')).toEqual([2, 7, 7])
  })
})
