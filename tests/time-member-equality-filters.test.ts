import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createTestDatabaseExecutor } from './helpers/test-database'
import { testSecurityContexts } from './helpers/enhanced-test-data'
import { QueryExecutor } from '../src/server/executor'
import type { Cube, Filter } from '../src/server/types'
import { TestExecutor, TestQueryBuilder } from './helpers/test-utilities'
import { getTestCubes } from './helpers/test-cubes'

describe('Equality filters on a time member with ISO date values', () => {
  let testExecutor: TestExecutor
  let close: () => void
  let all: number

  const oneDay = ['2020-03-15T00:00:00.000Z']
  const severalDays = ['2020-03-15T00:00:00.000Z', '2022-07-20T00:00:00.000Z']

  const employeeCount = async (filters: Filter[] = []): Promise<number> => {
    const result = await testExecutor.executeQuery(TestQueryBuilder.create().measures(['Employees.count']).filters(filters).build())
    return Number(result.data[0]['Employees.count'])
  }
  const createdAt = (operator: 'equals' | 'notEquals' | 'in' | 'notIn', values: string[]): Filter[] =>
    [{ member: 'Employees.createdAt', operator, values }]

  beforeAll(async () => {
    const { executor: dbExecutor, close: cleanup } = await createTestDatabaseExecutor()
    close = cleanup
    const cubes: Map<string, Cube> = await getTestCubes(['Employees'])
    testExecutor = new TestExecutor(new QueryExecutor(dbExecutor), cubes, testSecurityContexts.org1)
    all = await employeeCount()
  })

  afterAll(() => close())

  it.each([['one day', oneDay], ['several days', severalDays]])('should keep only the employees created on %s with equals', async (_label, days) => {
    const matching = await employeeCount(createdAt('equals', days))
    expect(matching).toBeGreaterThan(0)
    expect(matching).toBeLessThan(all)
  })

  it.each([['one day', oneDay], ['several days', severalDays]])('should drop the employees created on %s with notEquals', async (_label, days) => {
    expect(await employeeCount(createdAt('notEquals', days))).toBe(all - await employeeCount(createdAt('equals', days)))
  })

  it('should keep the same employees with in as with equals', async () => {
    expect(await employeeCount(createdAt('in', severalDays))).toBe(await employeeCount(createdAt('equals', severalDays)))
  })

  it('should drop the same employees with notIn as with notEquals', async () => {
    expect(await employeeCount(createdAt('notIn', severalDays))).toBe(all - await employeeCount(createdAt('equals', severalDays)))
  })
})
