/**
 * Employees joins Entries twice: on the employee who booked the entry, which
 * the query uses, and on the department the entry was booked for. A filter on
 * Employees must limit the entries along the first join only.
 *
 * Every total is compared with one added up from the employees and entries,
 * which are read with queries on one cube.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { eq } from 'drizzle-orm'
import { defineCube } from '../src/server/cube-utils'
import { QueryExecutor } from '../src/server/executor'
import type { Cube, Filter, QueryContext, SemanticQuery } from '../src/server/types'
import type { CubeJoin } from '../src/server/types'
import { createTestDatabaseExecutor, getTestSchema } from './helpers/test-database'
import { testSecurityContexts } from './helpers/enhanced-test-data'

interface Person { id: number; department: number; hiredIn: number }

const HIRED_2021: Filter = { member: 'Employees.createdAt', operator: 'inDateRange', values: ['2021-01-01', '2021-12-31'] }
const hiredIn2021 = (person: Person) => person.hiredIn === 2021

describe.each([
  ['Employees', 'first'],
  ['Employees', 'second'],
  ['Entries', 'first'],
  ['Entries', 'second']
])('Filters on a cube with two joins to the measured cube, declared on %s with the used one %s', (declaredOn, position) => {
  let cubes: Map<string, Cube>
  let executor: QueryExecutor
  let close: () => void
  let people: Person[]
  let entriesByPerson: Map<number, number>

  const run = async (query: SemanticQuery) => (await executor.execute(cubes, query, testSecurityContexts.org1)).data

  beforeAll(async () => {
    const database = await createTestDatabaseExecutor()
    executor = new QueryExecutor(database.executor)
    close = database.close

    const { departments, employees, timeEntries } = await getTestSchema()
    const org = (ctx: QueryContext) => ctx.securityContext.organisationId
    const onEmployees: Array<[string, CubeJoin]> = [
      ['Booked', { targetCube: 'Entries', relationship: 'hasMany', preferredFor: ['Entries'], on: [{ source: employees.id, target: timeEntries.employeeId }] }],
      ['BookedForDepartment', { targetCube: 'Entries', relationship: 'hasMany', on: [{ source: employees.departmentId, target: timeEntries.departmentId }] }]
    ]
    const onEntries: Array<[string, CubeJoin]> = [
      ['BookedBy', { targetCube: 'Employees', relationship: 'belongsTo', preferredFor: ['Employees'], on: [{ source: timeEntries.employeeId, target: employees.id }] }],
      ['DepartmentStaff', { targetCube: 'Employees', relationship: 'belongsTo', on: [{ source: timeEntries.departmentId, target: employees.departmentId }] }]
    ]
    const joinsOf = (cubeName: string, joins: Array<[string, CubeJoin]>) =>
      cubeName === declaredOn ? Object.fromEntries(position === 'first' ? joins : [...joins].reverse()) : undefined
    cubes = new Map<string, Cube>([
      defineCube('Departments', {
        sql: ctx => ({ from: departments, where: eq(departments.organisationId, org(ctx)) }),
        joins: { Employees: { targetCube: 'Employees', relationship: 'hasMany', on: [{ source: departments.id, target: employees.departmentId }] } },
        dimensions: { id: { name: 'id', type: 'number', sql: departments.id, primaryKey: true } },
        measures: { count: { name: 'count', type: 'countDistinct', sql: departments.id } }
      }),
      defineCube('Employees', {
        sql: ctx => ({ from: employees, where: eq(employees.organisationId, org(ctx)) }),
        joins: joinsOf('Employees', onEmployees),
        dimensions: {
          id: { name: 'id', type: 'number', sql: employees.id, primaryKey: true },
          departmentId: { name: 'departmentId', type: 'number', sql: employees.departmentId },
          createdAt: { name: 'createdAt', type: 'time', sql: employees.createdAt }
        },
        measures: { count: { name: 'count', type: 'countDistinct', sql: employees.id } }
      }),
      defineCube('Entries', {
        sql: ctx => ({ from: timeEntries, where: eq(timeEntries.organisationId, org(ctx)) }),
        joins: joinsOf('Entries', onEntries),
        dimensions: {
          id: { name: 'id', type: 'number', sql: timeEntries.id, primaryKey: true },
          employeeId: { name: 'employeeId', type: 'number', sql: timeEntries.employeeId }
        },
        measures: { count: { name: 'count', type: 'countDistinct', sql: timeEntries.id } }
      })
    ].map(cube => [cube.name, cube]))

    people = (await run({
      dimensions: ['Employees.id', 'Employees.departmentId'],
      timeDimensions: [{ dimension: 'Employees.createdAt', granularity: 'day' }]
    })).map(row => ({
      id: Number(row['Employees.id']),
      department: Number(row['Employees.departmentId']),
      hiredIn: new Date(row['Employees.createdAt'] as string).getUTCFullYear()
    }))
    entriesByPerson = new Map((await run({ measures: ['Entries.count'], dimensions: ['Entries.employeeId'] }))
      .map(row => [Number(row['Entries.employeeId']), Number(row['Entries.count'])]))
  })

  afterAll(() => close?.())

  const entriesOf = (included: Person[]) => included.reduce((total, person) => total + (entriesByPerson.get(person.id) ?? 0), 0)

  async function entriesBy(dimension: string, query: Partial<SemanticQuery>): Promise<Record<string, number>> {
    const data = await run({ dimensions: [dimension], ...query })
    return Object.fromEntries(data.map(row => [String(row[dimension]), Number(row['Entries.count'] ?? 0)]).filter(([, count]) => Number(count) > 0))
  }

  it.each<[string, Partial<SemanticQuery>]>([
    ['a filter', { filters: [HIRED_2021] }],
    ['a date range', { timeDimensions: [{ dimension: 'Employees.createdAt', granularity: 'year', dateRange: ['2021-01-01', '2021-12-31'] }] }]
  ])('follows only the join that the query uses, with %s', async (_name, condition) => {
    const expected = people.filter(hiredIn2021).map(person => [String(person.id), entriesOf([person])]).filter(([, count]) => Number(count) > 0)
    expect(expected.length).toBeGreaterThan(0)
    expect(expected.length).toBeLessThan(people.length)

    const actual = await entriesBy('Employees.id', { measures: ['Employees.count', 'Entries.count'], ...condition })
    expect(actual).toEqual(Object.fromEntries(expected))
  })

  it('follows only the join that the query uses, from the cube before it', async () => {
    const hired = people.filter(hiredIn2021)
    const expected = [...new Set(hired.map(person => person.department))]
      .map(department => [String(department), entriesOf(hired.filter(person => person.department === department))])
      .filter(([, count]) => Number(count) > 0)
    expect(expected.length).toBeGreaterThan(0)

    const actual = await entriesBy('Departments.id', {
      measures: ['Departments.count', 'Employees.count', 'Entries.count'],
      timeDimensions: [{ dimension: 'Employees.createdAt', granularity: 'year', dateRange: ['2021-01-01', '2021-12-31'] }]
    })
    expect(actual).toEqual(Object.fromEntries(expected))
  })
})
