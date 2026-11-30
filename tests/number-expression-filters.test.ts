import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { sql } from 'drizzle-orm'
import { createTestDatabaseExecutor, getTestSchema } from './helpers/test-database'
import { testSecurityContexts } from './helpers/enhanced-test-data'
import { QueryExecutor } from '../src/server/executor'
import type { Cube, Filter, FilterOperator } from '../src/server/types'
import { getTestCubes } from './helpers/test-cubes'

const OFFSET = 1152921504606846976n

describe('Filters on a number dimension defined by an SQL expression, with string values', () => {
  let executor: QueryExecutor
  let close: () => void
  let cubes: Map<string, Cube>
  let all: number[]
  let low: number
  let high: number

  const ids = async (filters: Filter[]): Promise<number[]> =>
    (await executor.execute(cubes, { dimensions: ['Employees.id'], filters, order: { 'Employees.id': 'asc' } }, testSecurityContexts.org1))
      .data.map(row => Number(row['Employees.id']))

  beforeAll(async () => {
    const db = await createTestDatabaseExecutor()
    close = db.close
    executor = new QueryExecutor(db.executor)
    const { employees } = await getTestSchema()
    cubes = await getTestCubes(['Employees'])
    const base = cubes.get('Employees')!
    cubes.set('Employees', {
      ...base,
      dimensions: {
        ...base.dimensions,
        idPlusZero: { name: 'idPlusZero', type: 'number', sql: sql`${employees.id} + 0` },
        idPlusTwoToThe60: { name: 'idPlusTwoToThe60', type: 'number', sql: sql`${employees.id} + 1152921504606846976` },
        exactDecimal: { name: 'exactDecimal', type: 'number', sql: sql`CAST(0.100000000000000001 AS DECIMAL(30, 18))` },
        exactWideInteger: { name: 'exactWideInteger', type: 'number', sql: sql`CAST(18446744073709551614 AS DECIMAL(30, 0))` }
      }
    })
    all = await ids([])
    low = all[2]
    high = all[5]
  })

  afterAll(() => close())

  const cases: Array<[FilterOperator, (a: number, b: number) => number[], (ids: number[], a: number, b: number) => number[]]> = [
    ['equals', a => [a], (_, a) => [a]],
    ['notEquals', a => [a], (ids, a) => ids.filter(id => id !== a)],
    ['in', (a, b) => [a, b], (_, a, b) => [a, b]],
    ['notIn', (a, b) => [a, b], (ids, a, b) => ids.filter(id => id !== a && id !== b)],
    ['gt', a => [a], (ids, a) => ids.filter(id => id > a)],
    ['gte', a => [a], (ids, a) => ids.filter(id => id >= a)],
    ['lt', (_, b) => [b], (ids, _, b) => ids.filter(id => id < b)],
    ['lte', (_, b) => [b], (ids, _, b) => ids.filter(id => id <= b)],
    ['between', (a, b) => [a, b], (ids, a, b) => ids.filter(id => id >= a && id <= b)],
    ['notBetween', (a, b) => [a, b], (ids, a, b) => ids.filter(id => id < a || id > b)]
  ]

  it.each(cases)('should compare %s by number on a small expression', async (operator, values, expected) => {
    const filter: Filter = { member: 'Employees.idPlusZero', operator, values: values(low, high).map(String) }
    expect(await ids([filter])).toEqual(expected(all, low, high))
  })

  it.each(cases)('should compare %s exactly on an expression beyond 2^53', async (operator, values, expected) => {
    const filter: Filter = { member: 'Employees.idPlusTwoToThe60', operator, values: values(low, high).map(n => (OFFSET + BigInt(n)).toString()) }
    expect(await ids([filter])).toEqual(expected(all, low, high))
  })

  it.each([
    ['Employees.exactDecimal', '0.100000000000000001'],
    ['Employees.exactWideInteger', '18446744073709551614']
  ])('should keep the digits of a number string beyond a double on %s', async (member, value) => {
    expect(await ids([{ member, operator: 'equals', values: [value] }])).toEqual(all)
  })

  it('should compare a string threshold on a count measure by number', async () => {
    const counts = async (values: Array<string | number>) => (await executor.execute(cubes, {
      measures: ['Employees.count'],
      dimensions: ['Employees.departmentId'],
      filters: [{ member: 'Employees.count', operator: 'gt', values }],
      order: { 'Employees.departmentId': 'asc' }
    }, testSecurityContexts.org1)).data
    const expected = await counts([1])
    expect(expected.length).toBeGreaterThan(0)
    expect(await counts(['1'])).toEqual(expected)
  })
})
