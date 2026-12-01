import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createTestDatabaseExecutor } from './helpers/test-database'
import { testSecurityContexts } from './helpers/enhanced-test-data'
import { QueryExecutor } from '../src/server/executor'
import type { Cube, FilterOperator } from '../src/server/types'
import { TestExecutor, TestQueryBuilder } from './helpers/test-utilities'
import { getTestCubes } from './helpers/test-cubes'

describe('String filters match % _ and ! literally', () => {
  let testExecutor: TestExecutor
  let executor: QueryExecutor
  let cubes: Map<string, Cube>
  let close: () => void
  let allDepartments: number

  const departmentCount = async (operator?: FilterOperator, value?: string | number): Promise<number> => {
    const builder = TestQueryBuilder.create().measures(['Departments.count'])
    const query = operator && value !== undefined
      ? builder.filters([{ member: 'Departments.name', operator, values: [value] }]).build()
      : builder.build()
    const result = await testExecutor.executeQuery(query)
    return Number(result.data[0]['Departments.count'])
  }

  beforeAll(async () => {
    const { executor: dbExecutor, close: cleanup } = await createTestDatabaseExecutor()
    close = cleanup
    cubes = await getTestCubes(['Departments'])
    executor = new QueryExecutor(dbExecutor)
    testExecutor = new TestExecutor(executor, cubes, testSecurityContexts.org1)
    allDepartments = await departmentCount()
  })

  afterAll(() => close())

  it.each<[FilterOperator, string]>([
    ['contains', '%'],
    ['contains', '_'],
    ['contains', '!'],
    ['contains', 'R_D'],
    ['startsWith', '%'],
    ['startsWith', '_'],
    ['endsWith', '%'],
    ['endsWith', '_']
  ])('should match no department for %s "%s"', async (operator, value) => {
    expect(allDepartments).toBeGreaterThan(1)
    expect(await departmentCount(operator, value)).toBe(0)
  })

  it.each<[FilterOperator, string]>([
    ['notContains', '%'],
    ['notContains', '_'],
    ['notStartsWith', '%'],
    ['notEndsWith', '_']
  ])('should keep every department for %s "%s"', async (operator, value) => {
    expect(await departmentCount(operator, value)).toBe(allDepartments)
  })

  it('should still match a value that contains no wildcard', async () => {
    expect(await departmentCount('contains', 'r&d')).toBe(1)
  })

  it('declares the escape character used by literal operands', async () => {
    const preview = await executor.dryRunSQL(cubes, {
      measures: ['Departments.count'],
      filters: [{ member: 'Departments.name', operator: 'contains', values: ['_%!'] }]
    }, testSecurityContexts.org1)
    expect(preview.sql).toMatch(/\bESCAPE '!'/i)
    expect(preview.params).toContain('%!_!%!!%')
  })

  it('should keep ilike patterns as wildcards', async () => {
    expect(await departmentCount('ilike', 'r_d')).toBe(1)
  })

  it.each<FilterOperator>(['contains', 'notContains', 'startsWith', 'notStartsWith', 'endsWith', 'notEndsWith'])(
    'should match a number value as its text with %s', async (operator) => {
      expect(await departmentCount(operator, 1)).toBe(await departmentCount(operator, '1'))
    }
  )
})
