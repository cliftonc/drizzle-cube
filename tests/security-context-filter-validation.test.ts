import { afterAll, beforeAll, expect, it } from 'vitest'
import { and, countDistinct, eq } from 'drizzle-orm'
import { createTestSemanticLayer, getTestSchema } from './helpers/test-database'
import { getTestCubes } from './helpers/test-cubes'
import { testSecurityContexts } from './helpers/enhanced-test-data'

let fixture: Awaited<ReturnType<typeof createTestSemanticLayer>>
beforeAll(async () => {
  fixture = await createTestSemanticLayer()
  const cubes = await getTestCubes(['Employees', 'Teams'])
  const employees = cubes.get('Employees')!
  const teams = { ...cubes.get('Teams')!, joins: {} }
  const membership = employees.joins!.Teams
  fixture.semanticLayer.registerCube(teams)
  fixture.semanticLayer.registerCube({
    ...employees,
    joins: { Teams: { ...membership, targetCube: teams, sqlJoinType: 'inner' } }
  })
})
afterAll(() => fixture?.close())

it.each([testSecurityContexts.org1, testSecurityContexts.org2])(
  'validates and executes the secured membership query for organisation $organisationId',
  async context => {
    const query = {
      measures: ['Employees.count'],
      dimensions: ['Teams.id'],
      filters: [{ member: 'Teams.id', operator: 'gt' as const, values: [0] }]
    }
    const { semanticLayer, db } = fixture
    const { employeeTeams, employees, teams } = await getTestSchema()
    const organisationId = context.organisationId
    const expected = await db.select({ id: teams.id, members: countDistinct(employees.id) })
      .from(employees)
      .innerJoin(employeeTeams, eq(employeeTeams.employeeId, employees.id))
      .innerJoin(teams, eq(teams.id, employeeTeams.teamId))
      .where(and(eq(employees.organisationId, organisationId), eq(employeeTeams.organisationId, organisationId), eq(teams.organisationId, organisationId)))
      .groupBy(teams.id)
    expect(semanticLayer.validateQuery(query, context).isValid).toBe(true)
    const generated = await semanticLayer.dryRun(query, context)
    const statement = generated.sql.replace(/["`]/g, '').toLowerCase()
    for (const relation of ['employees', 'employee_teams', 'teams']) {
      expect(statement).toContain(relation + '.organisation_id')
    }
    const result = await semanticLayer.execute(query, context)
    const rows = result.data.map(row => [Number(row['Teams.id']), Number(row['Employees.count'])])
    expect(rows.sort()).toEqual(expected.map((row: { id: number; members: number }) => [Number(row.id), Number(row.members)]).sort())
  }
)
