import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { handleDryRun } from '../src/adapters/utils'
import { createTestCubesForCurrentDatabase } from './helpers/test-cubes'
import { createTestSemanticLayer, getTestDatabaseType } from './helpers/test-database'
import { testSecurityContexts } from './helpers/enhanced-test-data'

const dbType = getTestDatabaseType()

describe(`Team Membership Path Regression (${dbType})`, () => {
  let semanticLayer: any
  let close: () => void

  const query = {
    measures: ['Employees.count', 'EmployeeTeams.count'],
    dimensions: ['Teams.name']
  }

  // Each team's members in the seeded assignments.
  const teamSizes = {
    'Backend Team': 3, 'Data Team': 1, 'DevOps Team': 2, 'Frontend Team': 3, 'Mobile Team': 2, 'Security Team': 1
  }
  const byTeam = (data: Record<string, unknown>[], measure: string) =>
    Object.fromEntries(data.map(row => [row['Teams.name'], Number(row[measure])]))

  beforeAll(async () => {
    const created = await createTestSemanticLayer()
    semanticLayer = created.semanticLayer
    close = created.close

    const cubes = await createTestCubesForCurrentDatabase()
    semanticLayer.registerCube(cubes.testEmployeesCube)
    semanticLayer.registerCube(cubes.testDepartmentsCube)
    semanticLayer.registerCube(cubes.testProductivityCube)
    semanticLayer.registerCube(cubes.testTimeEntriesCube)
    semanticLayer.registerCube(cubes.testTeamsCube)
    semanticLayer.registerCube(cubes.testEmployeeTeamsCube)
  })

  afterAll(() => {
    if (close) {
      close()
    }
  })

  it('executes Teams.name + Employees.count + EmployeeTeams.count without invalid alias joins', async () => {
    const { data } = await semanticLayer.execute(query, testSecurityContexts.org1)
    expect(byTeam(data, 'Employees.count')).toEqual(teamSizes)
    expect(byTeam(data, 'EmployeeTeams.count')).toEqual(teamSizes)

    const sqlResult = await semanticLayer.dryRun(query, testSecurityContexts.org1)
    const sqlText = sqlResult.sql.toLowerCase()

    expect(sqlText).toContain('employee_teams')
    expect(sqlText).not.toContain('departments')
  })

  it('surfaces membership-path planning in analysis and dry-run response', async () => {
    const analysis = semanticLayer.analyzeQuery(query, testSecurityContexts.org1)
    const employeesPath = analysis.joinPaths.find((path: any) => path.targetCube === 'Employees')

    expect(employeesPath?.pathFound).toBe(true)
    expect(employeesPath?.path?.[0]?.fromCube).toBe('Teams')
    expect(employeesPath?.path?.[0]?.toCube).toBe('EmployeeTeams')

    const dryRun = await handleDryRun(query, testSecurityContexts.org1, semanticLayer)
    expect(dryRun.analysis).toBeDefined()

    const dryRunEmployeesPath = dryRun.analysis?.joinPaths?.find(
      (path: any) => path.targetCube === 'Employees'
    )

    expect(dryRunEmployeesPath?.pathFound).toBe(true)
    expect(dryRunEmployeesPath?.path?.[0]?.toCube).toBe('EmployeeTeams')
  })

  it('executes Teams.name + Employees.count + Productivity.totalLinesOfCode + EmployeeTeams.count', async () => {
    const multiMeasureQuery = {
      measures: ['Employees.count', 'Productivity.totalLinesOfCode', 'EmployeeTeams.count'],
      dimensions: ['Teams.name']
    }

    const { data } = await semanticLayer.execute(multiMeasureQuery, testSecurityContexts.org1)
    expect(byTeam(data, 'Employees.count')).toEqual(teamSizes)
    expect(byTeam(data, 'EmployeeTeams.count')).toEqual(teamSizes)

    const lines = 'Productivity.totalLinesOfCode'
    const alone = await semanticLayer.execute({ ...multiMeasureQuery, measures: [lines] }, testSecurityContexts.org1)
    expect(byTeam(data, lines)).toEqual(byTeam(alone.data, lines))
  })

  it('uses membership path for Teams.name + Productivity.avgLinesOfCode by month', async () => {
    const avgQuery = {
      measures: ['Productivity.avgLinesOfCode'],
      dimensions: ['Teams.name'],
      timeDimensions: [
        {
          dimension: 'Productivity.date',
          granularity: 'month' as const
        }
      ]
    }

    const analysis = semanticLayer.analyzeQuery(avgQuery, testSecurityContexts.org1)
    const productivityPath = analysis.joinPaths.find((path: any) => path.targetCube === 'Productivity')

    expect(productivityPath?.pathFound).toBe(true)
    expect(productivityPath?.path?.[0]?.fromCube).toBe('Teams')
    expect(productivityPath?.path?.[0]?.toCube).toBe('EmployeeTeams')
    expect(productivityPath?.selection?.strategy).toBe('preferred')
    expect(productivityPath?.selection?.candidates?.length).toBeGreaterThan(0)
    expect(productivityPath?.selection?.selectedRank).toBe(1)
    expect(typeof productivityPath?.selection?.selectedScore).toBe('number')

    const sqlResult = await semanticLayer.dryRun(avgQuery, testSecurityContexts.org1)
    const sqlText = sqlResult.sql.toLowerCase()

    expect(sqlText).toContain('employee_teams')
    expect(sqlText).toContain('productivity_agg')
    expect(sqlText).not.toContain('departments')
  })
})
