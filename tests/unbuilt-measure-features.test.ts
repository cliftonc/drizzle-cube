import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createTestDatabaseExecutor, getTestSchema } from './helpers/test-database'
import { testSecurityContexts } from './helpers/enhanced-test-data'
import { QueryExecutor } from '../src/server/executor'
import { validateQueryAgainstCubes } from '../src/server/query-validator'
import type { Cube, SemanticQuery } from '../src/server/types'
import { t } from '../src/i18n/runtime'
import { getTestCubes } from './helpers/test-cubes'

const runningTotal = (measure: string) => t('server.validation.query.runningTotalNotSupported', { measure })
const rollingWindow = (measure: string) => t('server.validation.query.rollingWindowNotSupported', { measure })

describe('Measures drizzle-cube does not compute yet', () => {
  let executor: QueryExecutor
  let close: () => void
  let cubes: Map<string, Cube>

  beforeAll(async () => {
    const db = await createTestDatabaseExecutor()
    close = db.close
    executor = new QueryExecutor(db.executor)
    const { employees } = await getTestSchema()
    cubes = await getTestCubes(['Employees'])
    const base = cubes.get('Employees')!
    cubes.set('Employees', {
      ...base,
      measures: {
        ...base.measures,
        runningSalary: { name: 'runningSalary', type: 'runningTotal', sql: employees.salary },
        rollingSalary: { name: 'rollingSalary', type: 'sum', sql: employees.salary, rollingWindow: { trailing: '7 day' } },
        doubleRunningSalary: { name: 'doubleRunningSalary', type: 'calculated', calculatedSql: '{runningSalary} * 2' },
        doubleTotalSalary: { name: 'doubleTotalSalary', type: 'calculated', calculatedSql: '{totalSalary} * 2' },
        movingRollingSalary: { name: 'movingRollingSalary', type: 'movingSum', windowConfig: { measure: 'rollingSalary' } }
      }
    })
  })

  afterAll(() => close())

  it.each<[string, SemanticQuery, string[]]>([
    ['a selected runningTotal measure', { measures: ['Employees.runningSalary'] }, [runningTotal('Employees.runningSalary')]],
    ['a selected measure with a rollingWindow', { measures: ['Employees.rollingSalary'] }, [rollingWindow('Employees.rollingSalary')]],
    ['a filter on a runningTotal measure', {
      measures: ['Employees.count'],
      filters: [{ member: 'Employees.runningSalary', operator: 'gt', values: ['0'] }]
    }, [runningTotal('Employees.runningSalary')]],
    ['a calculated measure over a runningTotal measure', { measures: ['Employees.doubleRunningSalary'] }, [runningTotal('Employees.runningSalary')]],
    ['a calculated measure over a runningTotal measure named only in a filter', {
      measures: ['Employees.count'],
      filters: [{ or: [{ member: 'Employees.doubleRunningSalary', operator: 'gt', values: ['0'] }] }]
    }, [runningTotal('Employees.runningSalary')]],
    ['a window measure over a measure with a rollingWindow', { measures: ['Employees.movingRollingSalary'] }, [rollingWindow('Employees.rollingSalary')]],
    ['each such measure once, however often the query reads it', {
      measures: ['Employees.runningSalary', 'Employees.doubleRunningSalary', 'Employees.rollingSalary']
    }, [runningTotal('Employees.runningSalary'), rollingWindow('Employees.rollingSalary')]]
  ])('should refuse %s', (_label, query, errors) => {
    expect(validateQueryAgainstCubes(cubes, query).errors).toEqual(errors)
  })

  it('should accept plain and calculated measures that read neither', () => {
    expect(validateQueryAgainstCubes(cubes, { measures: ['Employees.totalSalary', 'Employees.doubleTotalSalary'] }).errors).toEqual([])
  })

  it('should refuse to run a runningTotal measure instead of returning a row count', async () => {
    await expect(executor.execute(cubes, { measures: ['Employees.runningSalary'] }, testSecurityContexts.org1))
      .rejects.toThrow(runningTotal('Employees.runningSalary'))
  })
})
