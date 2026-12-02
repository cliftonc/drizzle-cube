import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createTestDatabaseExecutor, getTestSchema } from './helpers/test-database'
import { testSecurityContexts } from './helpers/enhanced-test-data'
import { QueryExecutor } from '../src/server/executor'
import type { Cube, SemanticQuery } from '../src/server/types'
import { getTestCubes } from './helpers/test-cubes'

describe('countDistinctApprox counts distinct values', () => {
  let executor: QueryExecutor
  let close: () => void
  let cubes: Map<string, Cube>

  const run = async (query: SemanticQuery) =>
    (await executor.execute(cubes, query, testSecurityContexts.org1)).data

  beforeAll(async () => {
    const db = await createTestDatabaseExecutor()
    close = db.close
    executor = new QueryExecutor(db.executor)
    const { employees, productivity } = await getTestSchema()
    cubes = await getTestCubes(['Employees', 'Departments', 'Productivity'])
    const base = cubes.get('Employees')!
    cubes.set('Employees', {
      ...base,
      measures: {
        ...base.measures,
        approxDepartments: { name: 'approxDepartments', type: 'countDistinctApprox', sql: employees.departmentId },
        exactDepartments: { name: 'exactDepartments', type: 'countDistinct', sql: employees.departmentId }
      }
    })
    const facts = cubes.get('Productivity')!
    cubes.set('Productivity', {
      ...facts,
      measures: {
        ...facts.measures,
        approxDays: { name: 'approxDays', type: 'countDistinctApprox', sql: productivity.date },
        exactDays: { name: 'exactDays', type: 'countDistinct', sql: productivity.date },
        approxDaysTwice: { name: 'approxDaysTwice', type: 'calculated', calculatedSql: '{approxDays} * 2' },
        exactDaysTwice: { name: 'exactDaysTwice', type: 'calculated', calculatedSql: '{exactDays} * 2' }
      }
    })
  })

  afterAll(() => close())

  it('should return the distinct count, not the row count', async () => {
    const [row] = await run({ measures: ['Employees.approxDepartments', 'Employees.exactDepartments', 'Employees.count'] })
    expect(Number(row['Employees.exactDepartments'])).toBeLessThan(Number(row['Employees.count']))
    expect(Number(row['Employees.approxDepartments'])).toBe(Number(row['Employees.exactDepartments']))
  })

  it('should match countDistinct in every group', async () => {
    const rows = await run({
      measures: ['Employees.approxDepartments', 'Employees.exactDepartments'],
      dimensions: ['Employees.isActive']
    })
    expect(rows.length).toBeGreaterThan(1)
    for (const row of rows) {
      expect(Number(row['Employees.approxDepartments'])).toBe(Number(row['Employees.exactDepartments']))
    }
  })

  it('should group by the query dimensions when it is the only measure', async () => {
    const approx = await run({ measures: ['Employees.approxDepartments'], dimensions: ['Employees.isActive'] })
    const exact = await run({ measures: ['Employees.exactDepartments'], dimensions: ['Employees.isActive'] })
    expect(approx.map(row => [row['Employees.isActive'], Number(row['Employees.approxDepartments'])]).sort())
      .toEqual(exact.map(row => [row['Employees.isActive'], Number(row['Employees.exactDepartments'])]).sort())
  })

  it.each(['Productivity.approxDays', 'Productivity.approxDaysTwice'])(
    'counts distinct values inside the existing hasMany subtotal for %s', async measure => {
      const statement = (await executor.generateMultiCubeSQL(cubes, {
        measures: [measure], dimensions: ['Employees.name']
      }, testSecurityContexts.org1)).sql
      expect(statement).toMatch(/productivity_agg/i)
      expect(statement).toMatch(/count\(distinct/i)
    }
  )

  it('should match countDistinct under a hasMany join that multiplies employee rows', async () => {
    const alone = await run({ measures: ['Employees.exactDepartments'], dimensions: ['Employees.isActive'] })
    const joined = await run({
      measures: ['Employees.approxDepartments', 'Employees.exactDepartments', 'Productivity.totalLinesOfCode'],
      dimensions: ['Employees.isActive']
    })
    const exactAlone = new Map(alone.map(row => [String(row['Employees.isActive']), Number(row['Employees.exactDepartments'])]))
    expect(joined.length).toBe(alone.length)
    for (const row of joined) {
      expect(Number(row['Employees.approxDepartments'])).toBe(Number(row['Employees.exactDepartments']))
      expect(Number(row['Employees.approxDepartments'])).toBe(exactAlone.get(String(row['Employees.isActive'])))
    }
  })
})
