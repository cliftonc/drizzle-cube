/**
 * A query can join one table for two reasons: two relationships through one
 * junction table, or two cubes on one table. SQL allows each table name once,
 * so the second join needs its own name, has to be the same join, or must be
 * refused. It must never read the first join's row, nor lose its access rule.
 *
 * Employees are linked to teams as lead or as member. Expected rows are worked
 * out from the links, read with a query on one cube.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { aliasedTable, and, eq, inArray, ne, sql, type SQL } from 'drizzle-orm'
import { defineCube } from '../src/server/cube-utils'
import { QueryExecutor } from '../src/server/executor'
import type { Cube, CubeJoin, QueryContext, SemanticQuery } from '../src/server/types'
import { t } from '../src/i18n/runtime'
import { createTestDatabaseExecutor, getTestDatabaseType, getTestSchema } from './helpers/test-database'
import { testSecurityContexts } from './helpers/enhanced-test-data'
import { expectRefusedBeforeSql } from './helpers/refused-before-sql'

interface Link { employee: number; team: number; role: string }

const { departments, employees, employeeTeams, productivity, teams } = await getTestSchema()
const org = (ctx: QueryContext) => ctx.securityContext.organisationId
const key = (column: any) => ({ name: 'id', type: 'number' as const, sql: column, primaryKey: true })

/** Teams that employees reach through employee_teams, under an access rule on the link. */
function linked(name: string, rule: () => SQL, sqlJoinType?: CubeJoin['sqlJoinType'], joins?: Record<string, CubeJoin>): [Cube, CubeJoin] {
  const table: any = aliasedTable(teams, name.toLowerCase())
  const cube = defineCube(name, {
    sql: ctx => ({ from: table, where: eq(table.organisationId, org(ctx)) }),
    joins,
    dimensions: { id: key(table.id) },
    measures: { ids: { name: 'ids', type: 'sum', sql: table.id } }
  })
  return [cube, {
    targetCube: () => cube,
    relationship: 'belongsToMany',
    sqlJoinType,
    on: [],
    through: {
      table: employeeTeams,
      sourceKey: [{ source: employees.id, target: employeeTeams.employeeId }],
      targetKey: [{ source: employeeTeams.teamId, target: table.id }],
      securitySql: context => [eq(employeeTeams.organisationId, context.organisationId), rule()]
    }
  }]
}

describe('One table joined twice in a query', () => {
  let executor: QueryExecutor
  let close: () => void
  let links: Link[]

  async function run(cubes: Cube[], query: SemanticQuery): Promise<unknown[][]> {
    const { data } = await executor.execute(new Map(cubes.map(cube => [cube.name, cube])), query, testSecurityContexts.org1)
    const members = [...query.dimensions ?? [], ...query.measures ?? []]
    return sorted(data.map(row => members.map(member => row[member] === null || member.endsWith('.role') ? row[member] : Number(row[member]))))
  }

  const sorted = (rows: unknown[][]) => rows.map(row => JSON.stringify(row)).sort().map(row => JSON.parse(row))

  const employeesWith = (joins: Array<[Cube, CubeJoin]>) => defineCube('Employees', {
    sql: ctx => ({ from: employees, where: eq(employees.organisationId, org(ctx)) }),
    joins: Object.fromEntries(joins.map(([cube, join]) => [cube.name, join])),
    dimensions: { id: key(employees.id) },
    measures: { salary: { name: 'salary', type: 'sum', sql: employees.salary } }
  })

  const linksCube = defineCube('Links', {
    sql: ctx => ({ from: employeeTeams, where: eq(employeeTeams.organisationId, org(ctx)) }),
    dimensions: {
      id: key(employeeTeams.id),
      employee: { name: 'employee', type: 'number', sql: employeeTeams.employeeId },
      team: { name: 'team', type: 'number', sql: employeeTeams.teamId },
      role: { name: 'role', type: 'string', sql: employeeTeams.role }
    },
    measures: { count: { name: 'count', type: 'count', sql: employeeTeams.id } }
  })

  beforeAll(async () => {
    const database = await createTestDatabaseExecutor()
    executor = new QueryExecutor(database.executor)
    close = database.close
    links = (await run([linksCube], { dimensions: ['Links.employee', 'Links.team', 'Links.role'] }))
      .map(([employee, team, role]) => ({ employee: Number(employee), team: Number(team), role: String(role) }))
  })

  afterAll(() => close?.())

  const withRole = (role: string) => links.filter(link => link.role === role)
  /** Each employee's pairs of a team they lead and a team they are a member of. */
  const leadAndMember = () => withRole('lead').flatMap(lead => withRole('member').filter(member => member.employee === lead.employee).map(member => ({ lead, member })))

  describe('two relationships through one junction table', () => {
    const led = linked('Led', () => eq(employeeTeams.role, 'lead'))
    const joined = linked('Joined', () => eq(employeeTeams.role, 'member'))
    const alsoJoined = linked('AlsoJoined', () => eq(employeeTeams.role, 'member'))

    it.each([[[led, joined]], [[joined, led]]])('follow their own links and rules', async relationships => {
      const cubes = [employeesWith(relationships), ...relationships.map(([cube]) => cube)]
      const expected = leadAndMember().map(({ lead, member }) => [lead.employee, lead.team, member.team])
      expect(expected.length).toBeGreaterThan(1)

      expect(await run(cubes, { dimensions: ['Employees.id', 'Led.id', 'Joined.id'] })).toEqual(sorted(expected))
    })

    it('share a link when both have the same rule, whichever way they join it', async () => {
      const inner = linked('AlsoJoined', () => eq(employeeTeams.role, 'member'), 'inner')
      const expected = withRole('member').map(link => [link.employee, link.team, link.team])
      expect(new Set(expected.map(([employee]) => employee)).size).toBeLessThan(expected.length)

      for (const other of [alsoJoined, inner]) {
        expect(await run([employeesWith([joined, other]), joined[0], other[0]], { dimensions: ['Employees.id', 'Joined.id', 'AlsoJoined.id'] })).toEqual(sorted(expected))
      }
    })

    it('share the link that has the same rule when a third one differs', async () => {
      const cubes = [employeesWith([led, joined, alsoJoined]), led[0], joined[0], alsoJoined[0]]
      const expected = leadAndMember().map(({ lead, member }) => [lead.employee, lead.team, member.team, member.team])

      expect(await run(cubes, { dimensions: ['Employees.id', 'Led.id', 'Joined.id', 'AlsoJoined.id'] })).toEqual(sorted(expected))
    })

    it('are separate when they start from different cubes', async () => {
      const isLink = () => sql`1 = 1`
      const table: any = aliasedTable(employees, 'mates')
      const mates = defineCube('Mates', {
        sql: ctx => ({ from: table, where: eq(table.organisationId, org(ctx)) }),
        dimensions: { id: key(table.id) },
        measures: {}
      })
      const [team, toTeam] = linked('Joined', isLink, 'left', {
        Mates: {
          targetCube: () => mates,
          relationship: 'belongsToMany',
          on: [],
          through: {
            table: employeeTeams,
            sourceKey: [{ source: aliasedTable(teams, 'joined').id, target: employeeTeams.teamId }],
            targetKey: [{ source: employeeTeams.employeeId, target: table.id }],
            securitySql: context => [eq(employeeTeams.organisationId, context.organisationId), isLink()]
          }
        }
      })
      const expected = links.flatMap(link => links.filter(other => other.team === link.team).map(other => [link.employee, link.team, other.employee]))
      expect(expected.length).toBeGreaterThan(links.length)

      expect(await run([employeesWith([[team, toTeam]]), team, mates], { dimensions: ['Employees.id', 'Joined.id', 'Mates.id'] })).toEqual(sorted(expected))
    })

    it('limit the totals of the cube that has the links', async () => {
      const cubes = [employeesWith([led, joined]), led[0], joined[0]]
      const salaries = new Map((await run(cubes, { dimensions: ['Employees.id'], measures: ['Employees.salary'] })).map(([id, salary]) => [id, salary]))
      const expected = leadAndMember().map(({ lead, member }) => [lead.team, member.team, salaries.get(lead.employee)])

      expect(await run(cubes, { dimensions: ['Led.id', 'Joined.id'], measures: ['Employees.salary'] })).toEqual(sorted(expected))
    })

    it('give each linked cube its own total', async () => {
      const cubes = [employeesWith([led, joined]), led[0], joined[0]]
      const teamsOf = (role: string, employee: number) => [...new Set(withRole(role).filter(link => link.employee === employee).map(link => link.team))].reduce((sum, id) => sum + id, 0)
      const expected = [...new Set(leadAndMember().map(({ lead }) => lead.employee))].map(id => [id, teamsOf('lead', id), teamsOf('member', id)])
      expect(expected.some(([, leads, joins]) => leads !== joins)).toBe(true)

      expect(await run(cubes, { dimensions: ['Employees.id'], measures: ['Led.ids', 'Joined.ids'] })).toEqual(sorted(expected))
    })

    it('keep the rows that a right join adds', async () => {
      const right = linked('Led', () => eq(employeeTeams.role, 'lead'), 'right')
      const teamIds = (await run([right[0]], { dimensions: ['Led.id'] })).map(([id]) => Number(id))
      const leads = new Map(withRole('lead').map(link => [link.team, link.employee]))
      const expected = teamIds.map(id => [leads.get(id) ?? null, id])
      expect(leads.size).toBeGreaterThan(0)

      expect(await run([employeesWith([right]), right[0]], { dimensions: ['Employees.id', 'Led.id'] })).toEqual(sorted(expected))
    })

    it.each<[string, () => SQL]>([
      ['a column in raw SQL', () => sql`${employeeTeams.role} = 'member'`],
      ['a subquery on another table', () => and(eq(employeeTeams.role, 'member'), inArray(employeeTeams.teamId, sql`(select id from teams)`))!]
    ])('work with a rule that has %s', async (_name, rule) => {
      const raw = linked('Joined', rule)
      const expected = leadAndMember().map(({ lead, member }) => [lead.employee, lead.team, member.team])

      expect(await run([employeesWith([led, raw]), led[0], raw[0]], { dimensions: ['Employees.id', 'Led.id', 'Joined.id'] })).toEqual(sorted(expected))
    })

    it('are refused when a rule names the table in raw SQL', async () => {
      const raw = linked('Joined', () => sql`employee_teams.role = 'member'`)

      await expect(run([employeesWith([led, raw]), led[0], raw[0]], { dimensions: ['Employees.id', 'Led.id', 'Joined.id'] }))
        .rejects.toThrow(/'Joined' joins through the table 'employee_teams'/)
    })

    it('count each link once next to a filter on another relationship through the same junction', async () => {
      const counted = defineCube('Led', { ...led[0], measures: { count: { name: 'count', type: 'count', sql: led[0].dimensions.id.sql } } })
      const cubes = [employeesWith([[counted, { ...led[1], targetCube: () => counted }], joined]), counted, joined[0]]
      const members = new Set(withRole('member').map(link => link.employee))
      const ledByMember = withRole('lead').filter(link => members.has(link.employee))
      const expected = [...new Set(ledByMember.map(link => link.employee))]
        .map(id => [id, ledByMember.filter(link => link.employee === id).length])
      expect(expected.length).toBeGreaterThan(0)

      expect(await run(cubes, { dimensions: ['Employees.id'], measures: ['Led.count'], filters: [{ member: 'Joined.id', operator: 'set', values: [] }] }))
        .toEqual(sorted(expected))
    })

    it('are refused next to an un-regrouped total, which each link of one would repeat for the other', async () => {
      const employeesWithWindow = defineCube('Employees', {
        ...employeesWith([led, joined]),
        measures: {
          ...employeesWith([led, joined]).measures,
          rank: { name: 'rank', type: 'rank', windowConfig: { measure: 'salary', orderBy: [{ field: 'salary', direction: 'desc' }] } }
        }
      })
      const cubes = [employeesWithWindow, led[0], joined[0]]

      await expect(run(cubes, {
        dimensions: ['Employees.id'],
        measures: ['Led.ids'],
        filters: [
          { member: 'Employees.rank', operator: 'gte', values: [1] },
          { or: [{ member: 'Employees.id', operator: 'gt', values: [0] }, { member: 'Joined.id', operator: 'set', values: [] }] }
        ]
      })).rejects.toThrow(/'Led' and 'Joined'|'Joined' and 'Led'/)
    })

    it('are refused by name when a filter on one would repeat the un-regrouped total of the other, before any SQL runs', async () => {
      const people = employeesWith([led, joined])
      const ranked = defineCube('Employees', {
        ...people,
        measures: { ...people.measures, rank: { name: 'rank', type: 'rank', windowConfig: { measure: 'salary', orderBy: [{ field: 'salary', direction: 'desc' }] } } }
      })
      const message = t('server.errors.join.totalsRepeatPerLink', { cubeName: 'Joined', otherCube: 'Led', table: 'employee_teams' })

      await expectRefusedBeforeSql([ranked, led[0], joined[0]], {
        dimensions: ['Employees.id'],
        measures: ['Led.ids'],
        filters: [{ member: 'Employees.rank', operator: 'gte', values: [1] }, { member: 'Joined.id', operator: 'set', values: [] }]
      }, message)
    })

    it.skipIf(getTestDatabaseType() !== 'sqlite')('are separate when their rules differ only in a binary value', async () => {
      const byByte = (byte: number) => () => sql`${employeeTeams.role} = case when ${Buffer.from([byte])} = x'ff' then 'lead' else 'member' end`
      const relationships = [linked('Led', byByte(0xff)), linked('Joined', byByte(0xfe))]
      const expected = leadAndMember().map(({ lead, member }) => [lead.employee, lead.team, member.team])

      expect(await run([employeesWith(relationships), ...relationships.map(([cube]) => cube)], { dimensions: ['Employees.id', 'Led.id', 'Joined.id'] })).toEqual(sorted(expected))
    })

    describe('when the junction table is a joined cube too', () => {
      it.each([['Links', 'Led'], ['Led', 'Links']])('keep their own links when the cube joins it on another key (%s)', async (first, second) => {
        const onDepartment: [Cube, CubeJoin] = [linksCube, { targetCube: () => linksCube, relationship: 'hasMany', sqlJoinType: 'inner', on: [{ source: employees.departmentId, target: employeeTeams.teamId }] }]
        const byName: Record<string, [Cube, CubeJoin]> = { Links: onDepartment, Led: led }
        const cubes = [employeesWith([byName[first], byName[second]]), linksCube, led[0]]
        const people = await run([defineCube('Employees', { ...employeesWith([]), dimensions: { id: key(employees.id), department: { name: 'department', type: 'number', sql: employees.departmentId } } })], { dimensions: ['Employees.id', 'Employees.department'] })
        const expected = withRole('lead').flatMap(lead => links.filter(link => link.team === people.find(([id]) => id === lead.employee)?.[1]).map(link => [lead.employee, link.employee, lead.team]))
        expect(expected.some(([employee, other]) => employee !== other)).toBe(true)

        expect(await run(cubes, { dimensions: ['Employees.id', 'Links.employee', 'Led.id'] })).toEqual(sorted(expected))
      })
      // Hides one team's links, so the cube's rule and the junction's rule differ
      const someLinks = () => defineCube('Links', { ...linksCube, sql: ctx => ({ from: employeeTeams, where: and(eq(employeeTeams.organisationId, org(ctx)), ne(employeeTeams.teamId, withRole('lead')[0].team)) }) })
      const withLinks = (order: string[], sqlJoinType?: CubeJoin['sqlJoinType'], visibleLinks = someLinks(), led = linked('Led', () => eq(employeeTeams.role, 'lead'))) => {
        const joins: Record<string, [Cube, CubeJoin]> = {
          Led: led,
          Links: [visibleLinks, { targetCube: () => visibleLinks, relationship: 'hasMany', sqlJoinType, on: [{ source: employees.id, target: employeeTeams.employeeId }] }]
        }
        return [employeesWith(order.map(name => joins[name])), led[0], visibleLinks]
      }
      const visibleLeads = () => withRole('lead').slice(1)

      it.each([[['Links', 'Led']], [['Led', 'Links']]])('apply both rules (%s)', async order => {
        const dimensions = order.map(name => name === 'Led' ? 'Led.id' : 'Links.role')
        const cells = (link: Link) => order.map(name => name === 'Led' ? link.team : 'lead')
        const cubes = withLinks(order)
        const salaries = new Map((await run(cubes, { dimensions: ['Employees.id'], measures: ['Employees.salary'] })).map(([id, salary]) => [id, salary]))
        expect(visibleLeads().length).toBeGreaterThan(1)

        expect(await run(cubes, { dimensions: ['Employees.id', ...dimensions] })).toEqual(sorted(visibleLeads().map(link => [link.employee, ...cells(link)])))
        expect(await run(cubes, { dimensions, measures: ['Employees.salary'] })).toEqual(sorted(visibleLeads().map(link => [...cells(link), salaries.get(link.employee)])))
      })

      it.each([[['Links', 'Led']], [['Led', 'Links']]])('are refused with a right join (%s)', async order => {
        await expect(run(withLinks(order, 'right'), { dimensions: ['Employees.id', 'Links.role', 'Led.id'] }))
          .rejects.toThrow(/read the same table 'employee_teams'/)
      })

      it.each([[['Links', 'Led']], [['Led', 'Links']]])('count the links that lead to each record (%s)', async order => {
        expect(visibleLeads().some(lead => links.filter(link => link.employee === lead.employee).length > 1)).toBe(true)
        const employeesLeading = [...new Set(visibleLeads().map(link => link.employee))]
        const led = (employee: number) => visibleLeads().filter(link => link.employee === employee).map(link => link.team)

        expect(await run(withLinks(order), { dimensions: ['Employees.id', 'Led.id'], measures: ['Links.count'] })).toEqual(sorted(visibleLeads().map(link => [link.employee, link.team, 1])))
        expect(await run(withLinks(order), { dimensions: ['Employees.id'], measures: ['Links.count', 'Led.ids'] }))
          .toEqual(sorted(employeesLeading.map(id => [id, led(id).length, led(id).reduce((sum, team) => sum + team, 0)])))
      })

      it('count them in a right join when both have the same rule', async () => {
        const all = linked('Led', () => sql`1 = 1`)
        all[1].through!.securitySql = context => eq(employeeTeams.organisationId, context.organisationId)
        expect(await run(withLinks(['Led', 'Links'], 'right', linksCube, all), { dimensions: ['Employees.id', 'Led.id'], measures: ['Links.count'] }))
          .toEqual(sorted(links.map(link => [link.employee, link.team, 1])))
      })
    })
  })

  describe('a cube on a table that the primary cube joins itself', () => {
    const named = (hidden?: number) => defineCube('Departments', {
      sql: ctx => ({ from: departments, where: and(eq(departments.organisationId, org(ctx)), hidden === undefined ? undefined : ne(departments.id, hidden)) }),
      dimensions: { id: key(departments.id) },
      measures: {}
    })
    const employeesIn = (cube: Cube, sqlJoinType: CubeJoin['sqlJoinType'], on: (ctx: QueryContext) => SQL) => defineCube('Employees', {
      sql: ctx => ({ from: employees, joins: [{ table: departments, type: 'left', on: on(ctx) }], where: eq(employees.organisationId, org(ctx)) }),
      joins: { Departments: { targetCube: () => cube, relationship: 'belongsTo', sqlJoinType, on: [{ source: employees.departmentId, target: departments.id }] } },
      dimensions: { id: key(employees.id), department: { name: 'department', type: 'number', sql: employees.departmentId } },
      measures: { count: { name: 'count', type: 'count', sql: employees.id } }
    })
    const sameKey = () => eq(departments.id, employees.departmentId)
    const pairs = async () => await run([employeesIn(named(), 'left', sameKey)], { dimensions: ['Employees.id', 'Employees.department'] }) as Array<[number, number | null]>

    it('shares the record of an inner join, under the rule of the cube', async () => {
      const all = await pairs()
      const hidden = all.find(([, department]) => department !== null)![1]!
      const visible = all.filter((pair): pair is [number, number] => pair[1] !== null && pair[1] !== hidden)
      const cubes = [employeesIn(named(hidden), 'inner', sameKey), named(hidden)]
      const counts = new Map<number, number>()
      for (const [, department] of visible) counts.set(department, (counts.get(department) ?? 0) + 1)
      expect(visible.length).toBeGreaterThan(1)
      expect(visible.length).toBeLessThan(all.length)

      expect(await run(cubes, { dimensions: ['Employees.id', 'Departments.id'] })).toEqual(sorted(visible))
      expect(await run(cubes, { dimensions: ['Departments.id'], measures: ['Employees.count'] })).toEqual(sorted([...counts]))
    })

    it('shares the record of a left join that has the same rule', async () => {
      const all = await pairs()
      const hidden = all.find(([, department]) => department !== null)![1]!
      const cubes = (joinType: 'left' | 'inner') => [employeesIn(named(hidden), joinType, ctx => and(sameKey(), eq(departments.organisationId, org(ctx)), ne(departments.id, hidden))!), named(hidden)]
      const shown = all.map(([id, department]) => [id, department === hidden ? null : department])
      const matched = shown.filter(([, department]) => department !== null)

      expect(await run(cubes('left'), { dimensions: ['Employees.id', 'Departments.id'] })).toEqual(sorted(shown))
      expect(await run(cubes('inner'), { dimensions: ['Employees.id', 'Departments.id'] })).toEqual(sorted(matched))
      // With a count measure, the primary cube keeps its own join so JoinedTables shares it directly
      expect(await run(cubes('left'), { dimensions: ['Employees.id', 'Departments.id'], measures: ['Employees.count'] }))
        .toEqual(sorted(shown.map(([id, department]) => [id, department, 1])))
      expect(await run(cubes('inner'), { dimensions: ['Employees.id', 'Departments.id'], measures: ['Employees.count'] }))
        .toEqual(sorted(matched.map(([id, department]) => [id, department, 1])))
    })

    it('hides a record that only the rule of the cube hides', async () => {
      const all = await pairs()
      const hidden = all.find(([, department]) => department !== null)![1]!
      const cube = named(hidden)
      const cubes = [employeesIn(cube, 'left', sameKey), cube]
      const visible = all.filter(([, department]) => department !== null && department !== hidden)
      const rows = await run(cubes, { dimensions: ['Employees.id', 'Departments.id'] })

      expect(rows.filter(([, department]) => department !== null)).toEqual(sorted(visible))
      expect(await run(cubes, { dimensions: ['Employees.id', 'Departments.id'], measures: ['Employees.count'] }))
        .toEqual(sorted(visible.map(([id, department]) => [id, department, 1])))
    })

    it('refuses to reuse a narrower own join for the full set of departments', async () => {
      const hidden = (await pairs()).find(([, department]) => department !== null)![1]!
      const cube = named()
      const cubes = [employeesIn(cube, 'inner', () => and(sameKey(), ne(departments.id, hidden))!), cube]
      const dimensions = ['Employees.id', 'Departments.id']
      expect((await run(cubes, { dimensions })).some(([, department]) => department === hidden)).toBe(true)
      await expect(run(cubes, { dimensions, measures: ['Employees.count'] }))
        .rejects.toThrow(/read the same table 'departments'/)
    })

    it('refuses to read a different key from an own join that must stay in the query', async () => {
      const hidden = (await pairs()).find(([, department]) => department !== null)![1]!
      const cube = named(hidden)
      const cubes = [employeesIn(cube, 'left', () => eq(departments.id, employees.id)), cube]
      const rows = await run(cubes, { dimensions: ['Employees.id', 'Departments.id'] })
      expect(rows.filter(([, department]) => department !== null)).toEqual(sorted(
        (await pairs()).filter(([, department]) => department !== null && department !== hidden)
      ))
      await expect(run(cubes, { dimensions: ['Employees.id', 'Departments.id'], measures: ['Employees.count'] }))
        .rejects.toThrow(/read the same table 'departments'/)
    })
  })

  describe('two cubes on one table', () => {
    /** Three employees with events. */
    let ids: number[]
    beforeAll(async () => {
      const booked = defineCube('Events', { sql: ctx => ({ from: productivity, where: eq(productivity.organisationId, org(ctx)) }), dimensions: { employee: { name: 'employee', type: 'number', sql: productivity.employeeId } }, measures: {} })
      ids = (await run([booked], { dimensions: ['Events.employee'] })).map(([id]) => Number(id)).slice(0, 3)
      expect(ids.length).toBe(3)
    })

    const onEmployees = (name: string, hidden = () => ids[0], joins?: Record<string, CubeJoin>, table: any = employees) => defineCube(name, {
      sql: ctx => ({ from: table, where: and(eq(table.organisationId, org(ctx)), ne(table.id, hidden())) }),
      joins,
      dimensions: { id: key(table.id), department: { name: 'department', type: 'number', sql: table.departmentId } },
      measures: {}
    })
    const eventsOf = (...targets: Array<[Cube, any, any?]>) => defineCube('Events', {
      sql: ctx => ({ from: productivity, where: and(eq(productivity.organisationId, org(ctx)), inArray(productivity.employeeId, ids)) }),
      joins: Object.fromEntries(targets.map(([cube, source, target]) => [cube.name, { targetCube: () => cube, relationship: 'belongsTo', sqlJoinType: 'left', on: [{ source, target: target ?? employees.id }] }])),
      dimensions: { id: key(productivity.id), employee: { name: 'employee', type: 'number', sql: productivity.employeeId }, happiness: { name: 'happiness', type: 'number', sql: productivity.happinessIndex } },
      measures: {}
    })
    const people = onEmployees('People')
    const shown = (id: number) => id === ids[0] ? null : id

    it('asks for an alias when a second cube joins an already used table in its own SQL', async () => {
      const teams = defineCube('Departments', {
        sql: () => ({
          from: departments,
          joins: [{ table: employees, type: 'left', on: eq(employees.departmentId, departments.id) }]
        }),
        dimensions: { person: { name: 'person', type: 'number', sql: employees.id } },
        measures: {}
      })
      const events = eventsOf([people, productivity.employeeId], [teams, productivity.happinessIndex, departments.id])
      await expect(run([events, people, teams], { dimensions: ['Events.id', 'People.id', 'Departments.person'] }))
        .rejects.toThrow(/read the same table 'employees'/)
    })

    it('show one record when both join it in the same way', async () => {
      const cards = onEmployees('Cards')
      const events = eventsOf([people, productivity.employeeId], [cards, productivity.employeeId])
      const rows = await run([events, people, cards], { dimensions: ['Events.employee', 'People.id', 'Cards.id'] })

      expect(rows).toEqual(sorted(ids.map(id => [id, shown(id), shown(id)])))
    })

    it('show one record when one joins the other on its key', async () => {
      const cards = onEmployees('Cards')
      const linkedPeople = onEmployees('People', undefined, { Cards: { targetCube: () => cards, relationship: 'hasOne', sqlJoinType: 'left', on: [{ source: employees.id, target: employees.id }] } })
      const rows = await run([eventsOf([linkedPeople, productivity.employeeId]), linkedPeople, cards], { dimensions: ['Events.employee', 'People.id', 'Cards.id'] })

      expect(rows).toEqual(sorted(ids.map(id => [id, shown(id), shown(id)])))
    })

    it('show only events with a visible record when the other joins it with an inner join', async () => {
      const cards = onEmployees('Cards')
      const linkedPeople = onEmployees('People', undefined, { Cards: { targetCube: () => cards, relationship: 'hasOne', sqlJoinType: 'inner', on: [{ source: employees.id, target: employees.id }] } })
      const cubes = [eventsOf([linkedPeople, productivity.employeeId]), linkedPeople, cards]
      const query: SemanticQuery = { dimensions: ['Events.employee', 'People.id', 'Cards.id'] }
      const rows = await run(cubes, query)

      expect(rows).toEqual(sorted(ids.slice(1).map(id => [id, id, id])))
      // Databend folds `x = x` to TRUE even when `x` is NULL; the inner-join guard must check IS NOT NULL instead.
      const { sql: generated } = await executor.dryRunSQL(new Map(cubes.map(cube => [cube.name, cube])), query, testSecurityContexts.org1)
      expect(generated).not.toMatch(/([`"\w.]+)\s*=\s*\1(?!\w)/i)
      expect(generated).toMatch(/\bis not null\b/i)
    })

    it('show only events with a visible record when a composite-key cube joins the other with an inner join', async () => {
      const compositeOnEmployees = (name: string, joins?: Record<string, CubeJoin>) => defineCube(name, {
        sql: ctx => ({ from: employees, where: and(eq(employees.organisationId, org(ctx)), ne(employees.id, ids[0])) }),
        joins,
        dimensions: {
          id: key(employees.id),
          organisation: { name: 'organisation', type: 'number', sql: employees.organisationId, primaryKey: true }
        },
        measures: {}
      })
      const cards = compositeOnEmployees('Cards')
      const linkedPeople = compositeOnEmployees('People', {
        Cards: {
          targetCube: () => cards,
          relationship: 'hasOne',
          sqlJoinType: 'inner',
          on: [
            { source: employees.id, target: employees.id },
            { source: employees.organisationId, target: employees.organisationId }
          ]
        }
      })
      const cubes = [eventsOf([linkedPeople, productivity.employeeId]), linkedPeople, cards]
      const query: SemanticQuery = { dimensions: ['Events.employee', 'People.id', 'Cards.id'] }
      const rows = await run(cubes, query)

      expect(rows).toEqual(sorted(ids.slice(1).map(id => [id, id, id])))
      const { sql: generated } = await executor.dryRunSQL(new Map(cubes.map(cube => [cube.name, cube])), query, testSecurityContexts.org1)
      expect(generated).not.toMatch(/([`"\w.]+)\s*=\s*\1(?!\w)/i)
      expect(generated).toMatch(/\bis not null\b/i)
    })

    it('show only events with a visible record when a second cube inner-joins the same key', async () => {
      const cards = onEmployees('Cards')
      const events = defineCube('Events', {
        sql: ctx => ({ from: productivity, where: and(eq(productivity.organisationId, org(ctx)), inArray(productivity.employeeId, ids)) }),
        joins: {
          People: { targetCube: () => people, relationship: 'belongsTo', sqlJoinType: 'left', on: [{ source: productivity.employeeId, target: employees.id }] },
          Cards: { targetCube: () => cards, relationship: 'belongsTo', sqlJoinType: 'inner', on: [{ source: employees.id, target: productivity.employeeId }] }
        },
        dimensions: { id: key(productivity.id), employee: { name: 'employee', type: 'number', sql: productivity.employeeId } },
        measures: {}
      })
      const rows = await run([events, people, cards], { dimensions: ['Events.employee', 'People.id', 'Cards.id'] })

      expect(rows).toEqual(sorted(ids.slice(1).map(id => [id, id, id])))
    })

    it.each<[string, Cube, any]>([
      ['join it on another column', onEmployees('Others'), productivity.happinessIndex],
      ['hide other records', onEmployees('Others', () => ids[1]), productivity.employeeId]
    ])('are refused when they %s', async (_name, others, source) => {
      const events = eventsOf([people, productivity.employeeId], [others, source])

      await expect(run([events, people, others], { dimensions: ['Events.id', 'People.id', 'Others.id'] }))
        .rejects.toThrow(/read the same table 'employees'/)
    })

    it('show their own records when one gives the table its own name', async () => {
      const table = aliasedTable(employees, 'others')
      const others = onEmployees('Others', () => ids[1], undefined, table)
      const rows = await run([eventsOf([people, productivity.employeeId], [others, productivity.employeeId, table.id]), people, others], { dimensions: ['Events.employee', 'People.id', 'Others.id'] })

      expect(rows).toEqual(sorted(ids.map(id => [id, shown(id), id === ids[1] ? null : id])))
    })
  })

  describe('A junction table that a cube reads', () => {
    const onEmployees = (name: string, table: any, joins?: Record<string, CubeJoin>) => defineCube(name, {
      sql: ctx => ({ from: table, where: eq(table.organisationId, org(ctx)) }),
      joins,
      dimensions: { id: key(table.id), department: { name: 'department', type: 'number', sql: table.departmentId } },
      measures: { count: { name: 'count', type: 'count', sql: table.id } }
    })
    const sameDepartment = (targetCube: () => Cube, target: any): CubeJoin => ({
      targetCube,
      relationship: 'belongsToMany',
      on: [],
      through: {
        table: employees,
        sourceKey: [{ source: productivity.employeeId, target: employees.id }],
        targetKey: [{ source: employees.departmentId, target }]
      }
    })

    it.each<[string, SemanticQuery]>([
      ['dimension', { dimensions: ['Days.employee', 'Colleagues.id'] }],
      ['measure', { dimensions: ['Days.employee'], measures: ['Colleagues.count'] }]
    ])('should join it apart from a %s of the cube it leads to', async (_kind, query) => {
      const colleagues = onEmployees('Colleagues', employees)
      const days = defineCube('Days', {
        sql: ctx => ({ from: productivity, where: eq(productivity.organisationId, org(ctx)) }),
        joins: { Colleagues: sameDepartment(() => colleagues, employees.departmentId) },
        dimensions: { id: key(productivity.id), employee: { name: 'employee', type: 'number', sql: productivity.employeeId } },
        measures: {}
      })
      const staff = await run([colleagues], { dimensions: ['Colleagues.id', 'Colleagues.department'] })
      const seen = new Set((await run([days], { dimensions: ['Days.employee'] })).map(([id]) => id))
      const pairs = staff.filter(([id]) => seen.has(id)).flatMap(([id, department]) =>
        staff.filter(([, other]) => other === department && department !== null).map(([colleague]) => [id, colleague]))
      const counted = [...new Set(pairs.map(([id]) => id))].map(id => [id, pairs.filter(([other]) => other === id).length])

      expect(pairs.some(([id, colleague]) => id !== colleague)).toBe(true)
      const rows = await run([days, colleagues], query)
      expect(rows.filter(row => row[1] !== null && (!query.measures || row[1] !== 0))).toEqual(sorted(query.measures ? counted : pairs))
    })

    it('should join it apart from the cube that the query starts from', async () => {
      const mates = onEmployees('Mates', aliasedTable(employees, 'mates'))
      const table: any = aliasedTable(employees, 'mates')
      const staffCube = onEmployees('Staff', employees, {
        Mates: {
          targetCube: () => mates,
          relationship: 'belongsToMany',
          on: [],
          through: { table: employees, sourceKey: [{ source: employees.id, target: employees.id }], targetKey: [{ source: employees.departmentId, target: table.departmentId }] }
        }
      })
      const staff = await run([staffCube], { dimensions: ['Staff.id', 'Staff.department'] })
      const pairs = staff.flatMap(([id, department]) => staff.filter(([, other]) => other === department && department !== null).map(([mate]) => [id, mate]))

      const rows = await run([staffCube, mates], { dimensions: ['Staff.id', 'Mates.id'] })
      expect(rows.filter(row => row[1] !== null)).toEqual(sorted(pairs))
    })
  })
})
