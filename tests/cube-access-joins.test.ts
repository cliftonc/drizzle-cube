/**
 * A cube can limit its rows with an inner join in its own `sql`, for example to
 * a table of grants, or with a subquery in its filter. Every query must apply
 * that rule, whichever way it reads the cube.
 *
 * Each query runs on cubes that state one rule in five ways: as an inner join,
 * as an inner join whose condition has a subquery, as a subquery in the filter,
 * as a list of employee ids read beforehand, and not at all. The first four
 * must agree. The last must differ, or the query could not show that the rule
 * was lost.
 *
 * The rule is team membership. Some employees are on two teams, so the inner
 * join repeats their rows and the list does not. For events the rule also hides
 * the largest ones, so one employee has visible and hidden events and every
 * step of an analysis has to apply it.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { aliasedTable, and, eq, inArray, lte, sql, type SQL } from 'drizzle-orm'
import { defineCube } from '../src/server/cube-utils'
import { QueryExecutor } from '../src/server/executor'
import type { BaseQueryDefinition, Cube, CubeJoin, Filter, FilterCondition, QueryContext, SemanticQuery } from '../src/server/types'
import { createTestDatabaseExecutor, getTestDatabaseType, getTestSchema } from './helpers/test-database'
import { enhancedEmployeeTeams, enhancedTeams, testSecurityContexts } from './helpers/enhanced-test-data'

const RULES = ['join', 'joinSubquery', 'subquery', 'ids', 'none'] as const
type Rule = typeof RULES[number]
/**
 * Which employees each cube keeps: members of any team, or team leads. A
 * department counts as the employee with its id. No
 * employee leads two teams. `leadByFilter` joins the teams with a left join and
 * picks the leads in the cube's `where`.
 */
type Limits = Partial<Record<'Departments' | 'Employees' | 'Events', 'member' | 'lead' | 'leadByFilter'>>

const engine = getTestDatabaseType()

type Grant = { employeeId: number; role: string }

async function createCubes(rule: Rule, limits: Limits, grants: Grant[] = [], aliased = false): Promise<Map<string, Cube>> {
  const schema = await getTestSchema()
  const { departments, employeeTeams, productivity, teams } = schema
  const sites = aliasedTable(departments, 'sites')
  const logs = aliasedTable(productivity, 'logs')
  const grantees = aliasedTable(schema.employees, 'grantees')
  const employees = aliased ? aliasedTable(schema.employees, 'people') : schema.employees
  const org = (ctx: QueryContext) => ctx.securityContext.organisationId

  /** The employees of the organisation in a team, or only those who lead one. */
  const grantedEmployees = (ctx: QueryContext, leadsOnly: boolean) => ctx.db.select({ id: employeeTeams.employeeId }).from(employeeTeams)
    .where(and(eq(employeeTeams.organisationId, org(ctx)), leadsOnly ? eq(employeeTeams.role, 'lead') : undefined))

  const limit = (name: keyof Limits, ctx: QueryContext, employeeId: any, where: SQL, visible?: SQL): Omit<BaseQueryDefinition, 'from'> => {
    if (rule === 'none' || !limits[name]) {
      return { where }
    }
    const leadsOnly = limits[name] !== 'member'
    if (rule === 'subquery' || rule === 'joinSubquery') {
      const granted = grantedEmployees(ctx, leadsOnly)
      return rule === 'subquery'
        ? { where: and(visible, inArray(employeeId, granted)) } // the subquery alone, as it already limits the organisation
        : { where, joins: [{ table: grantees, type: 'inner', on: and(eq(grantees.id, employeeId), inArray(grantees.id, granted), visible)! }] }
    }
    if (rule === 'ids') {
      const granted = grants.filter(({ role }) => !leadsOnly || role === 'lead')
      return { where: and(where, visible, inArray(employeeId, granted.map(grant => grant.employeeId))) }
    }
    const grant = and(eq(employeeTeams.employeeId, employeeId), eq(employeeTeams.organisationId, org(ctx)))!
    if (limits[name] === 'leadByFilter') {
      return { where: and(where, visible, eq(employeeTeams.role, 'lead')), joins: [{ table: employeeTeams, type: 'left', on: grant }] }
    }
    const on = and(
      grant,
      leadsOnly ? eq(employeeTeams.role, 'lead') : undefined,
      visible
    )!
    return { where, joins: [{ table: employeeTeams, type: 'inner', on }] }
  }

  return new Map<string, Cube>([
    defineCube('Sites', {
      sql: ctx => ({ from: sites, where: eq(sites.organisationId, org(ctx)) }),
      joins: {
        Departments: { targetCube: 'Departments', relationship: 'hasMany', on: [{ source: sites.id, target: departments.id }] }
      },
      dimensions: { id: { name: 'id', type: 'number', sql: sites.id, primaryKey: true } },
      measures: { count: { name: 'count', type: 'countDistinct', sql: sites.id } }
    }),
    // Only Logs declares its join to Employees, so a query on both starts from Logs
    defineCube('Logs', {
      sql: ctx => ({ from: logs, where: eq(logs.organisationId, org(ctx)) }),
      joins: {
        Employees: { targetCube: 'Employees', relationship: 'belongsTo', sqlJoinType: 'left', on: [{ source: logs.employeeId, target: employees.id }] }
      },
      dimensions: {
        id: { name: 'id', type: 'number', sql: logs.id, primaryKey: true },
        linesOfCode: { name: 'linesOfCode', type: 'number', sql: logs.linesOfCode }
      },
      measures: { lines: { name: 'lines', type: 'sum', sql: logs.linesOfCode } }
    }),
    defineCube('Departments', {
      sql: ctx => ({ from: departments, ...limit('Departments', ctx, departments.id, eq(departments.organisationId, org(ctx))) }),
      joins: {
        Employees: { targetCube: 'Employees', relationship: 'hasMany', on: [{ source: departments.id, target: employees.departmentId }] }
      },
      dimensions: {
        id: { name: 'id', type: 'number', sql: departments.id, primaryKey: true },
        name: { name: 'name', type: 'string', sql: departments.name }
      },
      measures: { count: { name: 'count', type: 'countDistinct', sql: departments.id } }
    }),
    defineCube('Employees', {
      sql: ctx => ({ from: employees, ...limit('Employees', ctx, employees.id, eq(employees.organisationId, org(ctx))) }),
      joins: {
        Departments: { targetCube: 'Departments', relationship: 'belongsTo', on: [{ source: employees.departmentId, target: departments.id }] },
        Events: { targetCube: 'Events', relationship: 'hasMany', on: [{ source: employees.id, target: productivity.employeeId }] },
        Teams: {
          targetCube: 'Teams',
          relationship: 'belongsToMany',
          on: [],
          through: {
            table: employeeTeams,
            sourceKey: [{ source: employees.id, target: employeeTeams.employeeId }],
            targetKey: [{ source: employeeTeams.teamId, target: teams.id }],
            // Memberships of employees who lead a team
            securitySql: ({ organisationId }) => [
              eq(employeeTeams.organisationId, organisationId),
              sql`${employeeTeams.employeeId} in (select ${employeeTeams.employeeId} from ${employeeTeams} where ${employeeTeams.role} = 'lead')`
            ]
          }
        }
      },
      dimensions: {
        id: { name: 'id', type: 'number', sql: employees.id, primaryKey: true },
        name: { name: 'name', type: 'string', sql: employees.name }
      },
      measures: { count: { name: 'count', type: 'countDistinct', sql: employees.id } }
    }),
    defineCube('Teams', {
      sql: ctx => ({ from: teams, where: eq(teams.organisationId, org(ctx)) }),
      dimensions: {
        id: { name: 'id', type: 'number', sql: teams.id, primaryKey: true },
        name: { name: 'name', type: 'string', sql: teams.name }
      },
      measures: { count: { name: 'count', type: 'countDistinct', sql: teams.id } }
    }),
    defineCube('Events', {
      sql: ctx => ({ from: productivity, ...limit('Events', ctx, productivity.employeeId, eq(productivity.organisationId, org(ctx)), lte(productivity.linesOfCode, 150)) }),
      joins: {
        Employees: { targetCube: 'Employees', relationship: 'belongsTo', on: [{ source: productivity.employeeId, target: employees.id }] }
      },
      dimensions: {
        id: { name: 'id', type: 'number', sql: productivity.id, primaryKey: true },
        userId: { name: 'userId', type: 'number', sql: productivity.employeeId },
        at: { name: 'at', type: 'time', sql: productivity.date },
        linesOfCode: { name: 'linesOfCode', type: 'number', sql: productivity.linesOfCode },
        kind: {
          name: 'kind',
          type: 'string',
          sql: sql`CASE WHEN ${productivity.linesOfCode} > 150 THEN 'high' WHEN ${productivity.linesOfCode} > 50 THEN 'medium' ELSE 'low' END`
        }
      },
      measures: {
        count: { name: 'count', type: 'countDistinct', sql: productivity.id },
        lines: { name: 'lines', type: 'sum', sql: productivity.linesOfCode }
      }
    })
  ].map(cube => [cube.name, cube]))
}

const funnel = (filter: Filter): SemanticQuery => ({
  funnel: {
    bindingKey: 'Events.userId',
    timeDimension: 'Events.at',
    steps: [
      { name: 'Any', filter },
      { name: 'High', filter: { and: [filter, { member: 'Events.kind', operator: 'equals', values: ['high'] }] } }
    ]
  }
})

const flow = (joinStrategy: 'lateral' | 'window'): SemanticQuery => ({
  flow: {
    bindingKey: 'Events.userId',
    timeDimension: 'Events.at',
    eventDimension: 'Events.kind',
    startingStep: { name: 'Medium', filter: { member: 'Events.kind', operator: 'equals', values: ['medium'] } },
    stepsBefore: 1,
    stepsAfter: 2,
    joinStrategy
  }
})

const retention = (retentionType: 'classic' | 'rolling'): SemanticQuery => ({
  retention: {
    bindingKey: 'Events.userId',
    timeDimension: 'Events.at',
    dateRange: { start: '2024-01-01', end: '2024-12-31' },
    granularity: 'day',
    periods: 5,
    retentionType
  }
})

const byDepartment: SemanticQuery = {
  measures: ['Departments.count', 'Events.lines', 'Events.count'],
  dimensions: ['Departments.name']
}
const anyEvent: FilterCondition = { member: 'Events.id', operator: 'set', values: [] }

const CASES: Array<{ name: string; limits: Limits; query: SemanticQuery; aliased?: boolean; skip?: boolean }> = [
  {
    name: 'a cube joined to the measured cube',
    limits: { Employees: 'lead' },
    query: { measures: ['Events.count'], dimensions: ['Employees.name'] }
  },
  {
    name: 'a cube that its join repeats',
    limits: { Employees: 'member' },
    query: { measures: ['Events.count', 'Events.lines'], dimensions: ['Employees.name'] }
  },
  {
    name: 'a cube that its left join repeats',
    limits: { Employees: 'leadByFilter' },
    query: { measures: ['Events.count', 'Events.lines'], dimensions: ['Employees.name'] }
  },
  {
    name: 'a cube that its join repeats and that has a total of its own',
    limits: { Employees: 'member' },
    query: { measures: ['Employees.count', 'Events.lines'], dimensions: ['Employees.name'] }
  },
  {
    name: 'a cube that its join repeats and that only filters',
    limits: { Employees: 'member' },
    query: { measures: ['Events.lines'], dimensions: ['Events.kind'], filters: [{ member: 'Employees.name', operator: 'set', values: [] }] }
  },
  {
    name: 'a cube that its join repeats while another cube repeats the measured records',
    limits: { Employees: 'member' },
    query: { measures: ['Logs.lines'], dimensions: ['Employees.name', 'Events.kind'] }
  },
  {
    name: 'a cube that its join repeats, joined to the cube that starts the query',
    limits: { Employees: 'member' },
    query: { measures: ['Logs.lines'], dimensions: ['Employees.name'] }
  },
  {
    name: 'two cubes that both join the same grants table, without measures',
    limits: { Employees: 'member', Events: 'lead' },
    query: { dimensions: ['Employees.name', 'Events.kind'] }
  },
  {
    name: 'two joined cubes that both join the same grants table',
    limits: { Employees: 'member', Events: 'lead' },
    query: { measures: ['Events.count', 'Events.lines'], dimensions: ['Employees.name'] }
  },
  {
    name: 'a cube that joins the grants table that also links two other cubes',
    limits: { Events: 'lead' },
    query: { measures: ['Events.count'], dimensions: ['Teams.name'] }
  },
  {
    name: 'a cube joined without measures',
    limits: { Employees: 'lead' },
    query: { dimensions: ['Employees.name', 'Departments.name'] }
  },
  {
    name: 'a cube joined on its key to the cube that starts the query',
    limits: { Employees: 'lead' },
    query: { dimensions: ['Logs.linesOfCode', 'Employees.name'] }
  },
  {
    name: 'a cube joined on its key while another cube repeats the measured records',
    limits: { Employees: 'lead' },
    query: { measures: ['Logs.lines'], dimensions: ['Employees.name', 'Events.kind'] }
  },
  { name: 'a cube between the grouping cube and the measured cube', limits: { Employees: 'member' }, query: byDepartment },
  {
    name: 'a cube between two cubes that both join the same grants table',
    limits: { Employees: 'lead', Events: 'member' },
    query: { measures: ['Departments.count', 'Events.count'], dimensions: ['Departments.name'] }
  },
  {
    name: 'two cubes between the grouping cube and the measured cube',
    limits: { Departments: 'lead', Employees: 'member' },
    query: { measures: ['Sites.count', 'Events.lines'], dimensions: ['Sites.id'] }
  },
  { name: 'a cube between them whose filter reads its left join', limits: { Employees: 'leadByFilter' }, query: byDepartment },
  {
    name: 'an aliased cube between them',
    limits: { Employees: 'member' },
    query: byDepartment,
    aliased: true
  },
  {
    name: 'a funnel step filtered by a joined cube or the event',
    limits: { Employees: 'lead' },
    query: funnel({ or: [{ member: 'Employees.name', operator: 'set', values: [] }, { member: 'Events.linesOfCode', operator: 'lt', values: [20] }] })
  },
  {
    name: 'a funnel step filtered by a joined cube',
    limits: { Employees: 'lead' },
    query: funnel({ member: 'Employees.name', operator: 'set', values: [] })
  },
  {
    name: 'a funnel step filtered by a cube two joins away',
    limits: { Employees: 'lead' },
    query: funnel({ member: 'Departments.name', operator: 'set', values: [] })
  },
  ...(['lead', 'member'] as const).flatMap(limit => [
    { name: `a funnel by ${limit}s`, limits: { Events: limit }, query: funnel(anyEvent) },
    { name: `a flow with window functions by ${limit}s`, limits: { Events: limit }, query: flow('window'), skip: engine === 'sqlite' },
    {
      name: `a flow with lateral joins by ${limit}s`,
      limits: { Events: limit },
      query: flow('lateral'),
      skip: engine !== 'postgres' && engine !== 'mysql'
    },
    { name: `classic retention by ${limit}s`, limits: { Events: limit }, query: retention('classic'), skip: engine === 'sqlite' || engine === 'mysql' },
    { name: `rolling retention by ${limit}s`, limits: { Events: limit }, query: retention('rolling'), skip: engine === 'sqlite' || engine === 'mysql' }
  ])
]

describe('A cube that limits its rows in its own sql', () => {
  let executor: QueryExecutor
  let close: () => void
  let grants: Grant[]

  beforeAll(async () => {
    const database = await createTestDatabaseExecutor()
    executor = new QueryExecutor(database.executor)
    close = database.close

    const { employees, employeeTeams, productivity } = await getTestSchema()
    if (engine === 'mysql') {
      // Statistics affect how MySQL plans a subquery in a join condition
      await database.executor.execute(sql`analyze table ${employees}, ${employeeTeams}, ${productivity}`)
    }
    const grantsCube = defineCube('Grants', {
      sql: ctx => ({ from: employeeTeams, where: eq(employeeTeams.organisationId, ctx.securityContext.organisationId) }),
      dimensions: {
        employeeId: { name: 'employeeId', type: 'number', sql: employeeTeams.employeeId },
        role: { name: 'role', type: 'string', sql: employeeTeams.role }
      },
      measures: {}
    })
    const { data } = await executor.execute(
      new Map([['Grants', grantsCube]]),
      { dimensions: ['Grants.employeeId', 'Grants.role'] },
      testSecurityContexts.org1
    )
    grants = data.map(row => ({ employeeId: Number(row['Grants.employeeId']), role: String(row['Grants.role']) }))
  })

  afterAll(() => close?.())

  async function rows(rule: Rule, limits: Limits, query: SemanticQuery, aliased?: boolean): Promise<unknown[]> {
    const cubes = await createCubes(rule, limits, grants, aliased)
    const { data } = await executor.execute(cubes, structuredClone(query), testSecurityContexts.org1)
    return canonical(data) as unknown[]
  }

  for (const { name, limits, query, aliased, skip } of CASES) {
    it.skipIf(skip)(`applies the rule for ${name}`, async () => {
      // These queries share one connection. DuckDB can fail if they run at the same time.
      const results: unknown[][] = []
      for (const rule of RULES) {
        results.push(await rows(rule, limits, query, aliased))
      }
      const [joined, joinedSubquery, subquery, filtered, open] = results
      expect(filtered.length).toBeGreaterThan(0)
      expect(open).not.toEqual(filtered)
      expect(joined).toEqual(filtered)
      expect(joinedSubquery).toEqual(filtered)
      expect(subquery).toEqual(filtered)
    })
  }

  it('filters a funnel step through a many-to-many join and its junction filter', async () => {
    const cubes = await createCubes('none', {})
    const leads = new Set(enhancedEmployeeTeams.filter(({ role }) => role === 'lead').map(({ employeeId }) => employeeId))
    const members = enhancedEmployeeTeams.filter(({ teamId }) => enhancedTeams[teamId - 1].name === 'Frontend Team')
    const leadingMembers = members.filter(({ employeeId }) => leads.has(employeeId))
    // The second condition never holds. It keeps events without a team in the join.
    const inFrontendTeam = funnel({
      or: [{ member: 'Teams.name', operator: 'equals', values: ['Frontend Team'] }, { member: 'Events.linesOfCode', operator: 'lt', values: [0] }]
    })
    const { data } = await executor.execute(cubes, inFrontendTeam, testSecurityContexts.org1)
    expect(leadingMembers.length).toBeGreaterThan(0)
    expect(leadingMembers.length).toBeLessThan(members.length)
    expect(Number(data[0].count)).toBe(leadingMembers.length)
  })

  it('keeps funnel counts and tenant filters when the membership join is declared in reverse', async () => {
    const cubes = await createCubes('none', {})
    const employees = cubes.get('Employees')
    const teams = cubes.get('Teams')
    if (!employees?.joins?.Teams?.through || !teams) throw new Error('Missing membership fixture')
    const { Teams: membership, ...otherJoins } = employees.joins
    const through = employees.joins.Teams.through
    const { employeeTeams, employees: people, teams: groups } = await getTestSchema()
    const forward: CubeJoin = { ...membership, sqlJoinType: 'inner', preferredFor: ['Teams'] }
    const reverse: CubeJoin = {
      ...forward, targetCube: 'Employees', preferredFor: ['Employees'],
      through: {
        ...through,
        sourceKey: [{ source: groups.id, target: employeeTeams.teamId }],
        targetKey: [{ source: employeeTeams.employeeId, target: people.id }]
      }
    }
    // Keep the outer joins even when the optimizer can otherwise turn them into inner joins.
    const filter: Filter = {
      or: [{ member: 'Teams.name', operator: 'equals', values: ['Frontend Team'] }, { member: 'Events.linesOfCode', operator: 'lt', values: [0] }]
    }
    for (const reversed of [false, true]) {
      cubes.set('Employees', { ...employees, joins: reversed ? otherJoins : { ...otherJoins, Teams: forward } })
      cubes.set('Teams', { ...teams, joins: reversed ? { Employees: reverse } : {} })
      const counts = async (organisationId: number) => {
        const { data } = await executor.execute(cubes, {
          funnel: {
            bindingKey: 'Events.userId', timeDimension: 'Events.at',
            steps: [{ name: 'First', filter }, { name: 'Next', filter }]
          }
        }, { organisationId })
        return data.map(row => Number(row.count))
      }
      // Only one of the three Frontend members leads a team. All three belong to org 1.
      expect(await counts(1)).toEqual([1, 1])
      expect(await counts(2)).toEqual([0, 0])
    }
  })
})

/** Rows in a fixed order with numbers as numbers, because engines differ in both. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonical).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
  }
  if (value !== null && typeof value === 'object' && !(value instanceof Date)) {
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, canonical(item)]))
  }
  return typeof value === 'bigint' || (typeof value === 'string' && value !== '' && !Number.isNaN(Number(value))) ? Number(value) : value
}
