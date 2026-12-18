/**
 * People joins the links between employees and teams in its own sql, so an
 * employee on two teams is there twice. Other cubes' totals must not count that
 * employee twice (see cube-access-joins.test.ts), but a query that reads the
 * links through People still needs them.
 *
 * Expected rows are worked out from the links and employees, read with queries
 * on one cube.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { aliasedTable, and, eq, sql } from 'drizzle-orm'
import { defineCube } from '../src/server/cube-utils'
import { QueryExecutor } from '../src/server/executor'
import type { BaseQueryDefinition, Cube, CubeJoin, Dimension, Measure, QueryContext, SemanticQuery } from '../src/server/types'
import { createTestDatabaseExecutor, getTestSchema } from './helpers/test-database'
import { testSecurityContexts } from './helpers/enhanced-test-data'

const { departments, employees, employeeTeams, productivity, teams } = await getTestSchema()
const org = (ctx: QueryContext) => ctx.securityContext.organisationId
const number = (name: string, column: any, primaryKey = false): Dimension => ({ name, type: 'number', sql: column, primaryKey })

interface Link { id: number; employee: number; team: number; role: string; year: number }

/** The people and the cubes around them. Options replace one part of the cubes. */
function cubesWith(options: { people?: (ctx: QueryContext) => BaseQueryDefinition; dimensions?: Record<string, Dimension>; measures?: Record<string, Measure>; joins?: Record<string, CubeJoin>; teamJoins?: Record<string, CubeJoin> } = {}): Cube[] {
  return [
    defineCube('People', {
      sql: options.people ?? (ctx => ({
        from: employees,
        joins: [{ table: employeeTeams, type: 'inner', on: and(eq(employeeTeams.employeeId, employees.id), eq(employeeTeams.organisationId, org(ctx)))! }],
        where: eq(employees.organisationId, org(ctx))
      })),
      joins: {
        Departments: { targetCube: 'Departments', relationship: 'belongsTo', on: [{ source: employees.departmentId, target: departments.id }] },
        Events: { targetCube: 'Events', relationship: 'hasMany', on: [{ source: employees.id, target: productivity.employeeId }] },
        ...options.joins
      },
      dimensions: {
        id: number('id', employees.id, true),
        department: number('department', employees.departmentId),
        link: number('link', employeeTeams.id),
        role: { name: 'role', type: 'string', sql: employeeTeams.role },
        rawRole: { name: 'rawRole', type: 'string', sql: sql`lower(role)` },
        joinedAt: { name: 'joinedAt', type: 'time', sql: employeeTeams.joinedAt },
        ...options.dimensions
      },
      measures: {
        salary: { name: 'salary', type: 'sum', sql: employees.salary },
        people: { name: 'people', type: 'countDistinct', sql: employees.id },
        teams: { name: 'teams', type: 'countDistinct', sql: employeeTeams.teamId },
        leads: { name: 'leads', type: 'countDistinct', sql: employees.id, filters: [() => eq(employeeTeams.role, 'lead')] },
        ...options.measures
      }
    }),
    defineCube('Departments', {
      sql: ctx => ({ from: departments, where: eq(departments.organisationId, org(ctx)) }),
      dimensions: { id: number('id', departments.id, true) },
      measures: {}
    }),
    defineCube('Teams', {
      sql: ctx => ({ from: teams, where: eq(teams.organisationId, org(ctx)) }),
      joins: options.teamJoins,
      dimensions: { id: number('id', teams.id, true) },
      measures: {}
    }),
    defineCube('Events', {
      sql: ctx => ({ from: productivity, where: eq(productivity.organisationId, org(ctx)) }),
      dimensions: { id: number('id', productivity.id, true), employee: number('employee', productivity.employeeId) },
      measures: { lines: { name: 'lines', type: 'sum', sql: productivity.linesOfCode } }
    })
  ]
}

describe('A query that needs the tables a cube joins in its own sql', () => {
  let executor: QueryExecutor
  let close: () => void
  let links: Link[]
  let departmentOf: Map<number, number>
  let linesOf: Map<number, number>

  const value = (cell: unknown) => cell === null || (typeof cell === 'string' && /^[a-z]/.test(cell)) ? cell : Number(cell)
  const sorted = (rows: unknown[][]) => rows.map(row => JSON.stringify(row)).sort().map(row => JSON.parse(row))
  const distinct = (rows: unknown[][]) => sorted([...new Map(rows.map(row => [JSON.stringify(row), row])).values()])

  async function run(query: SemanticQuery, cubes = cubesWith()): Promise<unknown[][]> {
    const { data } = await executor.execute(new Map(cubes.map(cube => [cube.name, cube])), query, testSecurityContexts.org1)
    return sorted(data.map(row => [...query.dimensions ?? [], ...query.measures ?? []].map(member => value(row[member]))))
  }

  beforeAll(async () => {
    const database = await createTestDatabaseExecutor()
    executor = new QueryExecutor(database.executor)
    close = database.close

    const linksCube = defineCube('Links', {
      sql: ctx => ({ from: employeeTeams, where: eq(employeeTeams.organisationId, org(ctx)) }),
      dimensions: {
        id: number('id', employeeTeams.id, true),
        employee: number('employee', employeeTeams.employeeId),
        team: number('team', employeeTeams.teamId),
        role: { name: 'role', type: 'string', sql: employeeTeams.role },
        joinedAt: { name: 'joinedAt', type: 'time', sql: employeeTeams.joinedAt }
      },
      measures: {}
    })
    const { data } = await executor.execute(new Map([['Links', linksCube]]), {
      dimensions: ['Links.id', 'Links.employee', 'Links.team', 'Links.role'],
      timeDimensions: [{ dimension: 'Links.joinedAt', granularity: 'year' }]
    }, testSecurityContexts.org1)
    links = data.map(row => ({
      id: Number(row['Links.id']),
      employee: Number(row['Links.employee']),
      team: Number(row['Links.team']),
      role: String(row['Links.role']),
      year: new Date(row['Links.joinedAt'] as string).getUTCFullYear()
    }))
    const pairs = async (dimension: string, member: Partial<SemanticQuery>) => new Map((await run({ dimensions: [dimension], ...member })).map(row => [Number(row[0]), Number(row[1])]))
    departmentOf = new Map((await run({ dimensions: ['People.id', 'People.department'] })).map(([id, department]) => [Number(id), Number(department)]))
    linesOf = await pairs('Events.employee', { measures: ['Events.lines'] })
  })

  afterAll(() => close?.())

  const leads = () => links.filter(link => link.role === 'lead')
  const total = (counted: Link[]) => counted.reduce((sum, link) => sum + (linesOf.get(link.employee) ?? 0), 0)

  it('evaluates a group label when no visible record matches the left join', async () => {
    const cubes = cubesWith()
    const events = cubes.find(cube => cube.name === 'Events')!
    events.sql = ctx => ({
      from: productivity,
      joins: [{ table: employeeTeams, type: 'inner', on: eq(employeeTeams.employeeId, productivity.employeeId) }],
      where: and(eq(productivity.organisationId, org(ctx)), eq(employeeTeams.organisationId, org(ctx)), eq(productivity.id, -1))
    })
    events.dimensions.state = {
      name: 'state', type: 'string',
      sql: sql`case when ${employeeTeams.id} is null then 'missing' else 'present' end`
    }
    events.measures.count = { name: 'count', type: 'count', sql: productivity.id }
    const people = await run({ dimensions: ['People.id'] }, cubes)
    expect(people.length).toBeGreaterThan(0)
    expect(await run({ dimensions: ['People.id', 'Events.state'], measures: ['People.people', 'Events.count'] }, cubes))
      .toEqual(sorted(people.map(([id]) => [id, 'missing', 1, 0])))
  })

  it('counts an employee on two teams once', async () => {
    const people = [...new Map(links.map(link => [link.employee, link])).values()]
    expect(people.length).toBeLessThan(links.length)

    const rows = await run({ dimensions: ['People.department'], measures: ['Events.lines'] })
    expect(rows.reduce((sum, [, lines]) => sum + Number(lines), 0)).toBe(total(people))
  })

  it.each(['role', 'rawRole'])('groups and filters by %s', async dimension => {
    const filters = [{ member: `People.${dimension}`, operator: 'equals' as const, values: ['lead'] }]

    expect(await run({ dimensions: [`People.${dimension}`], measures: ['Events.lines'], filters })).toEqual([['lead', total(leads())]])
    expect(await run({ measures: ['Events.lines'], filters })).toEqual([[total(leads())]])
  })

  it('groups by a column that both tables have', async () => {
    expect(await run({ dimensions: ['People.link', 'Departments.id'] })).toEqual(sorted(links.map(link => [link.id, departmentOf.get(link.employee)])))
  })

  it('groups by a date', async () => {
    const query: SemanticQuery = { dimensions: ['Departments.id'], timeDimensions: [{ dimension: 'People.joinedAt', granularity: 'year' }] }
    const cubes = cubesWith()
    const { data } = await executor.execute(new Map(cubes.map(cube => [cube.name, cube])), query, testSecurityContexts.org1)
    const rows = data.map(row => [Number(row['Departments.id']), new Date(row['People.joinedAt'] as string).getUTCFullYear()])

    expect(sorted(rows)).toEqual(distinct(links.map(link => [departmentOf.get(link.employee), link.year])))
  })

  it('counts and filters by the links in its own totals', async () => {
    const byDepartment = (value: (inDepartment: Link[]) => number, counted: Link[]) => [...new Set(links.map(link => departmentOf.get(link.employee)))]
      .map(department => [department, value(counted.filter(link => departmentOf.get(link.employee) === department))])

    expect(await run({ dimensions: ['Departments.id'], measures: ['People.teams'] }))
      .toEqual(sorted(byDepartment(inDepartment => new Set(inDepartment.map(link => link.team)).size, links)))
    expect(await run({ dimensions: ['Departments.id'], measures: ['People.leads'] }))
      .toEqual(sorted(byDepartment(inDepartment => inDepartment.length, leads())))
  })

  it('gives the same sums as without other cubes', async () => {
    expect(await run({ dimensions: ['Departments.id'], measures: ['People.salary'] }))
      .toEqual(await run({ dimensions: ['People.department'], measures: ['People.salary'] }))
  })

  it.each<[string, Parameters<typeof cubesWith>[0]]>([
    ['from it', { joins: { Teams: { targetCube: 'Teams', relationship: 'belongsTo', on: [{ source: employeeTeams.teamId, target: teams.id }] } } }],
    ['to it', { teamJoins: { People: { targetCube: 'People', relationship: 'hasMany', on: [{ source: teams.id, target: employeeTeams.teamId }] } } }]
  ])('follows a join %s on a column of the links', async (_name, options) => {
    expect(await run({ dimensions: ['People.id', 'Teams.id'] }, cubesWith(options))).toEqual(sorted(links.map(link => [link.employee, link.team])))
  })

  it('filters by a team that is tested for instead of joined', async () => {
    const people = { targetCube: 'People', on: [{ source: teams.id, target: employeeTeams.teamId }] }
    const cubes = cubesWith({ teamJoins: { People: { ...people, relationship: 'belongsTo' } } }).map(cube => ({
      ...cube,
      ...(cube.name === 'People' && { joins: {} }),
      ...(cube.name === 'Departments' && { joins: { People: { targetCube: 'People', relationship: 'hasMany' as const, on: [{ source: departments.id, target: employees.departmentId }] } } })
    }))
    const [{ team }] = leads()
    const expected = links.filter(link => link.team === team).map(link => [departmentOf.get(link.employee), link.employee])

    expect(await run({ dimensions: ['Departments.id', 'People.id'], filters: [{ member: 'Teams.id', operator: 'equals', values: [team] }] }, cubes)).toEqual(sorted(expected))
  })

  it('adds up the events of each team through its people', async () => {
    const cubes = cubesWith({ teamJoins: { People: { targetCube: 'People', relationship: 'hasMany', on: [{ source: teams.id, target: employeeTeams.teamId }] } } })
    const teamIds = [...new Set(links.map(link => link.team))]

    const rows = await run({ dimensions: ['Teams.id'], measures: ['Events.lines'] }, cubes)
    expect(rows.filter(([, lines]) => lines !== null)).toEqual(sorted(teamIds.map(team => [team, total(links.filter(link => link.team === team))])))
  })

  describe('when another join in its sql repeats a person within a team', () => {
    // Each person's links are joined again as grants, so a person on two teams
    // is there twice for each team. Every event still counts once per team.
    const grants = aliasedTable(employeeTeams, 'grants')
    const people = (ctx: QueryContext): BaseQueryDefinition => ({
      from: employees,
      joins: [
        { table: grants, type: 'inner', on: and(eq(grants.employeeId, employees.id), eq(grants.organisationId, org(ctx)))! },
        { table: employeeTeams, type: 'left', on: and(eq(employeeTeams.employeeId, employees.id), eq(employeeTeams.organisationId, org(ctx)))! }
      ],
      where: eq(employees.organisationId, org(ctx))
    })
    const onLinks = [{ source: employeeTeams.teamId, target: teams.id }]
    const withEventsToPeople = (cubes: Cube[]) => cubes.map(cube => cube.name === 'Events'
      ? { ...cube, joins: { People: { targetCube: 'People', relationship: 'belongsTo' as const, on: [{ source: productivity.employeeId, target: employees.id }] } } }
      : cube)

    it.each<[string, Parameters<typeof cubesWith>[0]]>([
      ['the people join the teams', { people, joins: { Teams: { targetCube: 'Teams', relationship: 'belongsTo', on: onLinks } } }],
      ['the teams join the people too', {
        people,
        joins: { Teams: { targetCube: 'Teams', relationship: 'belongsTo', on: onLinks } },
        teamJoins: { People: { targetCube: 'People', relationship: 'hasMany', on: [{ source: teams.id, target: employeeTeams.teamId }] } }
      }]
    ])('adds up the events of each team, and of each event and team, when %s', async (_name, options) => {
      const cubes = withEventsToPeople(cubesWith(options))
      const teamsOf = (employee: number) => links.filter(link => link.employee === employee).map(link => link.team)
      expect(links.some(link => teamsOf(link.employee).length > 1)).toBe(true)
      expect(new Set(links.map(link => `${link.employee}:${link.team}`)).size).toBe(links.length)
      const events = await run({ dimensions: ['Events.id', 'Events.employee'], measures: ['Events.lines'] })
      const teamIds = [...new Set(links.map(link => link.team))]

      expect((await run({ dimensions: ['Teams.id'], measures: ['Events.lines'] }, cubes)).filter(([, lines]) => lines !== null))
        .toEqual(sorted(teamIds.map(team => [team, total(links.filter(link => link.team === team))])))
      expect(await run({ dimensions: ['Events.id', 'Teams.id'], measures: ['Events.lines'] }, cubes))
        .toEqual(sorted(events.flatMap(([id, employee, lines]) => teamsOf(Number(employee)).map(team => [id, team, lines]))))
    })
  })

  it('adds up the events of a department when a column of the links leads to them', async () => {
    // One link for each person, so nobody's events count twice
    const people = (ctx: QueryContext): BaseQueryDefinition => ({
      from: employees,
      joins: [{ table: employeeTeams, type: 'inner', on: and(eq(employeeTeams.employeeId, employees.id), eq(employeeTeams.role, 'lead'))! }],
      where: and(eq(employees.organisationId, org(ctx)), eq(employeeTeams.organisationId, org(ctx)))
    })
    const cubes = cubesWith({ people, joins: { Events: { targetCube: 'Events', relationship: 'hasMany', on: [{ source: employeeTeams.employeeId, target: productivity.employeeId }] } } })
      .map(cube => cube.name === 'Departments'
        ? { ...cube, joins: { People: { targetCube: 'People', relationship: 'hasMany' as const, on: [{ source: departments.id, target: employees.departmentId }] } } }
        : cube)
    const departmentIds = [...new Set(leads().map(link => departmentOf.get(link.employee)))]

    const rows = await run({ dimensions: ['Departments.id'], measures: ['Events.lines'] }, cubes)
    expect(rows.filter(([, lines]) => lines !== null))
      .toEqual(sorted(departmentIds.map(department => [department, total(leads().filter(link => departmentOf.get(link.employee) === department))])))
  })

  it('follows a join that compares the links too', async () => {
    const joins: Record<string, CubeJoin> = {
      Departments: {
        targetCube: 'Departments',
        relationship: 'belongsTo',
        on: [{ source: employees.departmentId, target: departments.id, as: (source, target) => sql`${source} = ${target} and ${employeeTeams.role} = 'lead'` }]
      }
    }

    expect(await run({ dimensions: ['People.id', 'Departments.id'] }, cubesWith({ joins }))).toEqual(sorted(leads().map(link => [link.employee, departmentOf.get(link.employee)])))
  })

  it('reads a joined query whose columns are not known', async () => {
    const people = (ctx: QueryContext): BaseQueryDefinition => ({
      from: employees,
      joins: [{ table: sql`(select employee_id as holder, role as duty from employee_teams where organisation_id = ${org(ctx)}) duties`, type: 'inner', on: sql`duties.holder = ${employees.id} and duties.duty = 'lead'` }],
      where: eq(employees.organisationId, org(ctx))
    })
    const dimensions: Record<string, Dimension> = { duty: { name: 'duty', type: 'string', sql: sql`duties.duty` } }

    expect(await run({ dimensions: ['People.duty'], measures: ['Events.lines'] }, cubesWith({ people, dimensions }))).toEqual([['lead', total(leads())]])
  })

  it('keeps the links without a person that a right join keeps', async () => {
    const people = (ctx: QueryContext): BaseQueryDefinition => ({
      from: employees,
      joins: [{ table: employeeTeams, type: 'right', on: and(eq(employeeTeams.employeeId, employees.id), eq(employeeTeams.role, 'lead'))! }],
      where: eq(employeeTeams.organisationId, org(ctx))
    })
    const joins: Record<string, CubeJoin> = {
      Departments: { targetCube: 'Departments', relationship: 'belongsTo', sqlJoinType: 'left', on: [{ source: employees.departmentId, target: departments.id }] }
    }

    expect(await run({ dimensions: ['People.id', 'Departments.id'] }, cubesWith({ people, joins })))
      .toEqual(sorted([...leads().map(link => [link.employee, departmentOf.get(link.employee)]), [null, null]]))
  })
})
