/**
 * A measure may share its name with a dimension of its cube, or with a column
 * that joins the cube. Expected totals are those of the same measure under a
 * name of its own.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { eq, sql } from 'drizzle-orm'
import { defineCube } from '../src/server/cube-utils'
import { QueryExecutor } from '../src/server/executor'
import type { Cube, QueryContext, SemanticQuery } from '../src/server/types'
import { createTestDatabaseExecutor, getTestSchema } from './helpers/test-database'
import { testSecurityContexts } from './helpers/enhanced-test-data'

const { departments, employees, employeeTeams, productivity, teams } = await getTestSchema()
const org = (ctx: QueryContext) => ctx.securityContext.organisationId
const staffKey = `__own_${employees.departmentId.name}`
const absorbedKey = `__key_${employees.departmentId.name}`

const cubes = new Map<string, Cube>([
  defineCube('Departments', {
    sql: ctx => ({ from: departments, where: eq(departments.organisationId, org(ctx)) }),
    joins: { Staff: { targetCube: 'Staff', relationship: 'hasMany', on: [{ source: departments.id, target: employees.departmentId }] } },
    dimensions: {
      id: { name: 'id', type: 'number', sql: departments.id, primaryKey: true },
      half: { name: 'half', type: 'number', sql: sql`${departments.id} % 2` }
    },
    measures: {
      count: { name: 'count', type: 'count', sql: departments.id },
      half: { name: 'half', type: 'calculated', calculatedSql: '{Staff.total}' },
      payroll: { name: 'payroll', type: 'calculated', calculatedSql: '{Staff.total}' }
    }
  }),
  defineCube('Days', {
    sql: ctx => ({ from: productivity, where: eq(productivity.organisationId, org(ctx)) }),
    joins: { Staff: { targetCube: 'Staff', relationship: 'belongsTo', on: [{ source: productivity.employeeId, target: employees.id }] } },
    dimensions: {
      id: { name: 'id', type: 'number', sql: productivity.id, primaryKey: true },
      // Not the column that joins the cube
      [productivity.employeeId.name]: { name: productivity.employeeId.name, type: 'number', sql: sql`${productivity.employeeId} % 3` },
      third: { name: 'third', type: 'number', sql: sql`${productivity.employeeId} % 3` }
    },
    measures: {
      lines: { name: 'lines', type: 'sum', sql: productivity.linesOfCode },
      peak: { name: 'peak', type: 'max', sql: productivity.linesOfCode },
      [absorbedKey]: { name: absorbedKey, type: 'max', sql: productivity.linesOfCode }
    }
  }),
  defineCube('Teams', {
    sql: ctx => ({ from: teams, where: eq(teams.organisationId, org(ctx)) }),
    dimensions: { number: { name: 'number', type: 'number', sql: teams.id, primaryKey: true } },
    measures: {}
  }),
  defineCube('Staff', {
    sql: ctx => ({ from: employees, where: eq(employees.organisationId, org(ctx)) }),
    joins: {
      Departments: { targetCube: 'Departments', relationship: 'belongsTo', sqlJoinType: 'left', on: [{ source: employees.departmentId, target: departments.id }] },
      Days: { targetCube: 'Days', relationship: 'hasMany', on: [{ source: employees.id, target: productivity.employeeId }] },
      Teams: { targetCube: 'Teams', relationship: 'belongsToMany', on: [], through: {
        table: employeeTeams,
        sourceKey: [{ source: employees.id, target: employeeTeams.employeeId }],
        targetKey: [{ source: employeeTeams.teamId, target: teams.id }],
        securitySql: security => eq(employeeTeams.organisationId, security.organisationId)
      } }
    },
    dimensions: {
      id: { name: 'id', type: 'number', sql: employees.id, primaryKey: true },
      salary: { name: 'salary', type: 'number', sql: employees.salary },
      active: { name: 'active', type: 'boolean', sql: employees.active }
    },
    measures: {
      count: { name: 'count', type: 'count', sql: employees.id },
      payRank: { name: 'payRank', type: 'rank', windowConfig: { measure: 'count', orderBy: [{ field: 'salary', direction: 'asc' }] } },
      total: { name: 'total', type: 'sum', sql: employees.salary },
      // Named like a dimension, the primary key, and the column that joins the cube
      id: { name: 'id', type: 'sum', sql: employees.salary },
      salary: { name: 'salary', type: 'sum', sql: employees.salary },
      [employees.departmentId.name]: { name: employees.departmentId.name, type: 'sum', sql: employees.salary },
      [staffKey]: { name: staffKey, type: 'sum', sql: employees.salary },
      __jk_1: { name: '__jk_1', type: 'sum', sql: employees.salary }
    }
  })
].map(cube => [cube.name, cube]))

describe('Measures that share a name', () => {
  let executor: QueryExecutor
  let close: () => void

  beforeAll(async () => {
    const database = await createTestDatabaseExecutor()
    executor = new QueryExecutor(database.executor)
    close = database.close
  })
  afterAll(() => close?.())

  const totals = async (measure: string, query: SemanticQuery) => {
    const { data } = await executor.execute(cubes, { ...query, measures: [...query.measures ?? [], `Staff.${measure}`] }, testSecurityContexts.org1)
    return data.map(row => JSON.stringify([...(query.dimensions ?? []).map(key => String(row[key])), Math.round(Number(row[`Staff.${measure}`]))])).sort()
  }

  it.each([
    ['Staff.total', `Staff.${staffKey}`],
    ['Staff.total', 'Staff.__jk_1'],
    ['Days.peak', `Days.${absorbedKey}`]
  ])('keeps the same department totals for %s under the name %s', async (ordinary, conflicting) => {
    const byDepartment = async (measure: string) => {
      const { data } = await executor.execute(cubes, {
        measures: [measure], dimensions: ['Departments.id'], order: { 'Departments.id': 'asc' }
      }, testSecurityContexts.org1)
      return data.map(row => [row['Departments.id'], row[measure]])
    }
    const expected = await byDepartment(ordinary)
    expect(expected.some(([, value]) => Number(value) > 0)).toBe(true)
    expect(await byDepartment(conflicting)).toEqual(expected)
  })

  describe.each([
    ['one cube', { dimensions: ['Staff.active'] }],
    ['one linked group', { dimensions: ['Departments.id'] }],
    ['several linked groups', { dimensions: ['Departments.half'] }],
    ['one total', { measures: ['Departments.count'] }],
    ['a staff dimension', { dimensions: ['Staff.active'], measures: ['Departments.count'] }],
    ['beside a linked fact', { dimensions: ['Staff.active'], measures: ['Days.lines'] }],
    ['groups read through staff', { dimensions: ['Departments.half'], measures: ['Days.lines'] }],
    ['staff counted once per group', { dimensions: ['Departments.half', 'Days.third'], measures: ['Days.lines'] }],
    ['teams', { dimensions: ['Teams.number'] }],
    ['teams beside departments', { dimensions: ['Teams.number'], measures: ['Departments.count'] }]
  ] as [string, SemanticQuery][])('%s', (_name, query) => {
    it.each(['salary', 'id', employees.departmentId.name])('%s', async measure => {
      expect(await totals(measure, query)).toEqual(await totals('total', query))
    })
  })

  it('orders a rank by the salary dimension without replacing it by its sum', async () => {
    const query: SemanticQuery = { dimensions: ['Staff.salary'], measures: ['Staff.payRank'], filters: [{ member: 'Staff.salary', operator: 'set', values: [] }] }
    const { data } = await executor.execute(cubes, query, testSecurityContexts.org1)
    const salaries = (await executor.execute(cubes, { dimensions: query.dimensions, filters: query.filters }, testSecurityContexts.org1)).data
      .map(row => Number(row['Staff.salary'])).sort((a, b) => a - b)
    const ranked = data.map(row => [Number(row['Staff.salary']), Number(row['Staff.payRank'])]).sort(([a], [b]) => a - b)
    expect(salaries).toContain(95000)
    expect(ranked).toEqual(salaries.map((salary, i) => [salary, i + 1]))
  })

  it('follows the selected formula even when a dimension has the same name', async () => {
    const payroll = async (member: string) => {
      const query = { dimensions: ['Departments.id'], measures: [member] }
      const { data } = await executor.execute(cubes, query, testSecurityContexts.org1)
      return data.map(row => [row['Departments.id'], row[member]]).sort()
    }
    const expected = await payroll('Departments.payroll')
    expect(expected.length).toBeGreaterThan(1)
    expect(await payroll('Departments.half')).toEqual(expected)
  })

  it('filters staff before counting both sides of a left join when a measure has the same name', async () => {
    const { data } = await executor.execute(cubes, {
      dimensions: ['Departments.id'],
      measures: ['Departments.count', 'Staff.count'],
      filters: [{ member: 'Staff.salary', operator: 'lt', values: [80000] }]
    }, testSecurityContexts.org1)

    // Marketing has two qualifying salaries (72000 and 68000), but their sum exceeds the threshold.
    const counts = data.map(row => [Number(row['Departments.count']), Number(row['Staff.count'])])
    expect(counts.filter(([, staff]) => staff > 0).sort()).toEqual([[1, 1], [1, 1], [1, 1], [1, 2]])
    expect(counts).toContainEqual([0, 0])
  })

  it('filters the dimension while selecting its namesake measure and filtering a separate total', async () => {
    const totalsAt = async (total: number) => {
      const { data } = await executor.execute(cubes, {
        measures: ['Staff.salary'],
        filters: [
          { member: 'Staff.salary', operator: 'equals', values: [95000] },
          { member: 'Staff.total', operator: 'equals', values: [total] }
        ]
      }, testSecurityContexts.org1)
      return data.map(row => Number(row['Staff.salary']))
    }

    expect(await totalsAt(190000)).toEqual([190000])
    expect(await totalsAt(95000)).toEqual([])
  })

  it('groups by a dimension named like the column that joins its cube', async () => {
    const rows = async (dimension: string) => {
      const { data } = await executor.execute(cubes, { dimensions: ['Staff.active', `Days.${dimension}`], measures: ['Staff.total', 'Days.lines'] }, testSecurityContexts.org1)
      return data.map(row => JSON.stringify([row['Staff.active'], row[`Days.${dimension}`], row['Days.lines']].map(String))).sort()
    }

    expect(await rows(productivity.employeeId.name)).toEqual(await rows('third'))
  })

  it('counts records whose key is named like a column of the plan', async () => {
    const staff = cubes.get('Staff')!
    const { id, ...dimensions } = staff.dimensions
    const renamed = new Map(cubes).set('Staff', { ...staff, dimensions: { ...dimensions, key_1: { ...id, name: 'key_1' } } })
    const query = { dimensions: ['Days.third'], measures: ['Staff.total', 'Days.lines'] }
    const [rows, expected] = await Promise.all([renamed, cubes].map(async each => (await executor.execute(each, query, testSecurityContexts.org1)).data))

    expect(expected.length).toBeGreaterThan(1)
    expect(rows).toEqual(expected)
  })
})
