/**
 * A join can compare its keys with a function of its own (`as`), for example to
 * link a department only to its active staff. Totals over such a join must use
 * the same links as rows do, whichever cube declares the join.
 *
 * Expected totals are worked out from the rows of each cube, read alone and
 * linked here.
 */

import { describe, it, expect, expectTypeOf, beforeAll, afterAll } from 'vitest'
import { and, eq, gte, type AnyColumn, type SQL } from 'drizzle-orm'
import { CTEBuilder, defineCube, DrizzlePlanBuilder, DrizzleSqlBuilder, QueryExecutor } from '../src/server'
import type { Cube, CubeJoin, JoinCubePlanEntry, QueryContext, SemanticQuery } from '../src/server'
import { t } from '../src/i18n/runtime'
import { createTestDatabaseExecutor, getTestSchema } from './helpers/test-database'
import { testSecurityContexts } from './helpers/enhanced-test-data'
import { expectRefusedBeforeSql } from './helpers/refused-before-sql'

const { departments, employees, employeeTeams, teams, timeEntries } = await getTestSchema()
const org = (ctx: QueryContext) => ctx.securityContext.organisationId

interface Person { id: number; department: number | null; active: boolean; salary: number }
interface Entry { id: number; person: number; type: string; hours: number }

/** Each comparison as SQL on the department's or person's key and the other cube's, and as a check on rows. */
const staffLinks = {
  equal: { sql: undefined, matches: (department: number, person: Person) => person.department === department },
  eq: { sql: eq, matches: (department: number, person: Person) => person.department === department },
  'active only': {
    sql: (department: AnyColumn, key: AnyColumn) => and(eq(department, key), eq(employees.active, true))!,
    matches: (department: number, person: Person) => person.department === department && person.active
  },
  'up to': {
    sql: (department: AnyColumn, key: AnyColumn) => gte(department, key),
    matches: (department: number, person: Person) => person.department !== null && department >= person.department
  }
}
const entryLinks = {
  equal: { sql: undefined, matches: (person: Person, entry: Entry) => entry.person === person.id },
  'development only': {
    sql: (person: AnyColumn, key: AnyColumn) => and(eq(person, key), eq(timeEntries.allocationType, 'development'))!,
    matches: (person: Person, entry: Entry) => entry.person === person.id && entry.type === 'development'
  }
}
type Compare = ((source: AnyColumn, target: AnyColumn) => SQL) | undefined

function cubesWith(staffLink: keyof typeof staffLinks, entryLink: keyof typeof entryLinks, declaredOn: 'one' | 'many'): Map<string, Cube> {
  const join = (name: string, one: AnyColumn, many: AnyColumn, compare: Compare): CubeJoin => declaredOn === 'one'
    ? { targetCube: name, relationship: 'hasMany', on: [{ source: one, target: many, ...(compare && { as: compare }) }] }
    : { targetCube: name, relationship: 'belongsTo', sqlJoinType: 'left', on: [{ source: many, target: one, ...(compare && { as: (source, target) => compare(target, source) }) }] }
  const staff = (name: string) => join(name, departments.id, employees.departmentId, staffLinks[staffLink].sql)
  const entries = (name: string) => join(name, employees.id, timeEntries.employeeId, entryLinks[entryLink].sql)
  const one = declaredOn === 'one'
  return new Map([
    defineCube('Departments', {
      sql: ctx => ({ from: departments, where: eq(departments.organisationId, org(ctx)) }),
      joins: one ? { Staff: staff('Staff') } : {},
      dimensions: {
        id: { name: 'id', type: 'number', sql: departments.id, primaryKey: true },
        org: { name: 'org', type: 'number', sql: departments.organisationId }
      },
      measures: { count: { name: 'count', type: 'countDistinct', sql: departments.id } }
    }),
    defineCube('Staff', {
      sql: ctx => ({ from: employees, where: eq(employees.organisationId, org(ctx)) }),
      joins: one ? { Entries: entries('Entries') } : { Departments: staff('Departments') },
      dimensions: {
        id: { name: 'id', type: 'number', sql: employees.id, primaryKey: true },
        department: { name: 'department', type: 'number', sql: employees.departmentId },
        active: { name: 'active', type: 'boolean', sql: employees.active },
        salary: { name: 'salary', type: 'number', sql: employees.salary }
      },
      measures: {
        pay: { name: 'pay', type: 'sum', sql: employees.salary },
        distinctPeople: { name: 'distinctPeople', type: 'countDistinct', sql: employees.id },
        people: { name: 'people', type: 'count', sql: employees.id }
      }
    }),
    defineCube('Entries', {
      sql: ctx => ({ from: timeEntries, where: eq(timeEntries.organisationId, org(ctx)) }),
      joins: one ? {} : { Staff: entries('Staff') },
      dimensions: {
        id: { name: 'id', type: 'number', sql: timeEntries.id, primaryKey: true },
        person: { name: 'person', type: 'number', sql: timeEntries.employeeId },
        type: { name: 'type', type: 'string', sql: timeEntries.allocationType },
        hours: { name: 'hours', type: 'number', sql: timeEntries.hours }
      },
      measures: { total: { name: 'total', type: 'sum', sql: timeEntries.hours } }
    })
  ].map(cube => [cube.name, cube]))
}

const sum = (values: number[]) => Math.round(values.reduce((a, b) => a + b, 0) * 100) / 100

describe('Totals over a join with its own comparison', () => {
  let executor: QueryExecutor
  let builder: DrizzlePlanBuilder
  let close: () => void
  let ids: number[]
  let people: Person[]
  let entries: Entry[]

  const run = async (cubes: Map<string, Cube>, query: SemanticQuery) => (await executor.execute(cubes, query, testSecurityContexts.org1)).data

  beforeAll(async () => {
    const database = await createTestDatabaseExecutor()
    executor = new QueryExecutor(database.executor)
    const adapter = database.executor.databaseAdapter
    const sqlBuilder = new DrizzleSqlBuilder(adapter)
    builder = new DrizzlePlanBuilder(sqlBuilder, new CTEBuilder(sqlBuilder), adapter)
    close = database.close
    const cubes = cubesWith('equal', 'equal', 'one')
    const rows = (...dimensions: string[]) => run(cubes, { dimensions })
    ids = (await rows('Departments.id')).map(row => Number(row['Departments.id']))
    people = (await rows('Staff.id', 'Staff.department', 'Staff.active', 'Staff.salary')).map(row => ({
      id: Number(row['Staff.id']),
      department: row['Staff.department'] === null ? null : Number(row['Staff.department']),
      active: Boolean(row['Staff.active']),
      salary: Number(row['Staff.salary'] ?? 0)
    }))
    entries = (await rows('Entries.id', 'Entries.person', 'Entries.type', 'Entries.hours')).map(row => ({
      id: Number(row['Entries.id']), person: Number(row['Entries.person']), type: String(row['Entries.type']), hours: Number(row['Entries.hours'])
    }))
  })
  afterAll(() => close?.())

  /** Totals by group. A group without any total, or without a department, is left out on both sides. */
  const totals = (rows: Record<string, unknown>[], key: string, measure: string) => Object.fromEntries(rows
    .map(row => [String(row[key]), sum([Number(row[measure] ?? 0)])] as const)
    .filter(([group, total]) => group !== 'null' && total !== 0))
  const expectedTotals = (groups: [string | number, number[]][]) => Object.fromEntries(groups
    .map(([group, values]) => [String(group), sum(values)] as const).filter(([, total]) => total !== 0))

  it('passes the staff column to a downstream comparison that also reads the staff row', async () => {
    const cubes = cubesWith('equal', 'equal', 'one')
    const key = cubes.get('Staff')!.joins!.Entries.on[0]
    key.as = (person, employeeId) => {
      expect(person.getSQLType()).toBe(employees.id.getSQLType())
      expect(employeeId.getSQLType()).toBe(timeEntries.employeeId.getSQLType())
      return and(eq(person, employeeId), eq(employees.active, true))!
    }
    const rows = await run(cubes, { dimensions: ['Departments.id', 'Entries.type'], measures: ['Staff.pay'] })
    for (const type of new Set(entries.map(entry => entry.type))) {
      const staff = new Set(entries.filter(entry => entry.type === type).map(entry => entry.person))
      const expected = expectedTotals(ids.map(id => [id, people
        .filter(person => person.department === id && person.active && staff.has(person.id))
        .map(person => person.salary)]))
      expect(totals(rows.filter(row => row['Entries.type'] === type), 'Departments.id', 'Staff.pay'), type).toEqual(expected)
    }
  })

  it('counts pay once per organisation when a staff comparison matches several departments', async () => {
    const matches = (person: Person) => ids.filter(id => staffLinks['up to'].matches(id, person))
    const linked = people.filter(person => matches(person).length > 0)
    expect(linked.some(person => matches(person).length > 1)).toBe(true)
    const rows = await run(cubesWith('up to', 'equal', 'many'), {
      dimensions: ['Departments.org'], measures: ['Staff.pay', 'Staff.distinctPeople']
    })
    expect(rows.filter(row => row['Departments.org'] != null)).toEqual([{
      'Departments.org': testSecurityContexts.org1.organisationId,
      'Staff.pay': sum(linked.map(person => person.salary)),
      'Staff.distinctPeople': linked.length
    }])
  })

  it('exposes the multiplied cube, its key and the other measures in the physical plan', () => {
    const plan = executor.buildLogicalPlan(cubesWith('equal', 'equal', 'many'), {
      dimensions: ['Entries.type'], measures: ['Staff.pay', 'Entries.total']
    }, testSecurityContexts.org1)
    const { keysDeduplication } = builder.derivePhysicalPlanContext(plan)
    expect(keysDeduplication?.multipliedCubeName).toBe('Staff')
    expect(keysDeduplication?.primaryKeyDimensions).toEqual(['id'])
    expect(keysDeduplication?.regularMeasures).toEqual(['Entries.total'])
  })

  it('refuses a total over the comparison of a cube without a primary key, before any SQL runs', async () => {
    const cubes = cubesWith('active only', 'equal', 'one')
    const departmentsCube = cubes.get('Departments')!
    cubes.set('Departments', { ...departmentsCube, dimensions: { ...departmentsCube.dimensions, id: { ...departmentsCube.dimensions.id, primaryKey: false } } })
    const message = t('server.errors.join.comparisonNeedsPrimaryKey', { cube: 'Departments', target: 'Staff' })

    await expectRefusedBeforeSql(cubes.values(), { measures: ['Departments.count', 'Staff.pay'] }, message)
  })

  describe.each(['one', 'many'] as const)('declared on the %s side', declaredOn => {
    describe.each(Object.keys(staffLinks) as (keyof typeof staffLinks)[])('staff: %s', staffLink => {
      const { matches } = staffLinks[staffLink]
      const inDepartment = (id: number) => people.filter(person => matches(id, person))
      const cubes = cubesWith(staffLink, 'equal', declaredOn)

      it('totals the linked staff of each department', async () => {
        const expected = expectedTotals(ids.map(id => [id, inDepartment(id).map(person => person.salary)]))
        expect(Object.keys(expected).length).toBeGreaterThan(1)

        for (const measures of [['Staff.pay'], ['Departments.count', 'Staff.pay'], ['Departments.count', 'Staff.pay', 'Staff.people']]) {
          expect(totals(await run(cubes, { dimensions: ['Departments.id'], measures }), 'Departments.id', 'Staff.pay'), measures.join()).toEqual(expected)
        }
      })

      it('splits each department by a staff dimension', async () => {
        const rows = await run(cubes, { dimensions: ['Departments.id', 'Staff.active'], measures: ['Departments.count', 'Staff.pay'] })
        for (const active of [true, false]) {
          expect(totals(rows.filter(row => row['Staff.active'] !== null && Boolean(row['Staff.active']) === active), 'Departments.id', 'Staff.pay'))
            .toEqual(expectedTotals(ids.map(id => [id, inDepartment(id).filter(person => person.active === active).map(person => person.salary)])))
        }
      })

      it('filters on the department and on the staff', async () => {
        const chosen = ids.slice(-3)
        const query: SemanticQuery = { dimensions: ['Departments.id'], measures: ['Departments.count', 'Staff.pay'], filters: [{ member: 'Departments.id', operator: 'equals', values: chosen }] }
        expect(totals(await run(cubes, query), 'Departments.id', 'Staff.pay'))
          .toEqual(expectedTotals(chosen.map(id => [id, inDepartment(id).map(person => person.salary)])))

        const salary = 80000
        const paid: SemanticQuery = { ...query, filters: [{ member: 'Staff.salary', operator: 'gt', values: [salary] }] }
        expect(totals(await run(cubes, paid), 'Departments.id', 'Staff.pay'))
          .toEqual(expectedTotals(ids.map(id => [id, inDepartment(id).filter(person => person.salary > salary).map(person => person.salary)])))
      })

      describe.each(Object.keys(entryLinks) as (keyof typeof entryLinks)[])('entries: %s', entryLink => {
        const linked = cubesWith(staffLink, entryLink, declaredOn)
        const hours = (staff: Person[]) => staff.flatMap(person => entries.filter(entry => entryLinks[entryLink].matches(person, entry)).map(entry => entry.hours))

        it('totals two joins away', async () => {
          const expected = expectedTotals(ids.map(id => [id, hours(inDepartment(id))]))
          expect(Object.keys(expected).length).toBeGreaterThan(1)

          for (const measures of [['Departments.count', 'Entries.total'], ['Departments.count', 'Staff.pay', 'Entries.total']]) {
            const rows = await run(linked, { dimensions: ['Departments.id'], measures })
            expect(totals(rows, 'Departments.id', 'Entries.total'), measures.join()).toEqual(expected)
            if (measures.includes('Staff.pay')) {
              // Starting at Entries reaches only staff with a matching entry.
              const paid = (id: number) => inDepartment(id).filter(person => declaredOn === 'one' || hours([person]).length > 0)
              expect(totals(rows, 'Departments.id', 'Staff.pay')).toEqual(expectedTotals(ids.map(id => [id, paid(id).map(person => person.salary)])))
            }
          }
        })

        it('totals the entries of each person', async () => {
          const rows = await run(linked, { dimensions: ['Staff.id'], measures: ['Staff.people', 'Entries.total'] })
          expect(totals(rows, 'Staff.id', 'Entries.total')).toEqual(expectedTotals(people.map(person => [person.id, hours([person])])))
          // Joins declared on the many side start from the entries, so people without any are left out
          const shown = declaredOn === 'one' ? people : people.filter(person => hours([person]).length > 0 || entries.some(entry => entry.person === person.id && entryLink === 'equal'))
          expect(totals(rows, 'Staff.id', 'Staff.people')).toEqual(expectedTotals(shown.map(person => [person.id, [1]])))
        })
      })
    })
  })

  describe.each(['Staff', 'Teams'] as const)('many to many, declared on %s', declaredOn => {
    const leads = (one: AnyColumn, other: AnyColumn) => and(eq(one, other), eq(employeeTeams.role, 'lead'))!
    const staffKey = { one: employees.id, link: employeeTeams.employeeId }, teamKey = { one: teams.id, link: employeeTeams.teamId }

    /** Staff and teams, linked by a membership that one of the two key comparisons limits to leads. */
    function linkedCubes(limitedKey: 'Staff' | 'Teams'): Map<string, Cube> {
      const cubes = cubesWith('equal', 'equal', 'one')
      const [near, far] = declaredOn === 'Staff' ? [staffKey, teamKey] : [teamKey, staffKey]
      const as = (key: 'near' | 'far') => (limitedKey === declaredOn) === (key === 'near') ? { as: leads } : {}
      const toOther: CubeJoin = { targetCube: declaredOn === 'Staff' ? 'Teams' : 'Staff', relationship: 'belongsToMany', on: [], through: {
        table: employeeTeams,
        sourceKey: [{ source: near.one, target: near.link, ...as('near') }],
        targetKey: [{ source: far.link, target: far.one, ...as('far') }],
        securitySql: security => eq(employeeTeams.organisationId, security.organisationId)
      } }
      const staff = cubes.get('Staff')!
      if (declaredOn === 'Staff') cubes.set('Staff', { ...staff, joins: { ...staff.joins, Teams: toOther } })
      cubes.set('Teams', defineCube('Teams', {
        sql: ctx => ({ from: teams, where: eq(teams.organisationId, org(ctx)) }),
        joins: declaredOn === 'Teams' ? { Staff: toOther } : {},
        dimensions: { id: { name: 'id', type: 'number', sql: teams.id, primaryKey: true } },
        measures: { count: { name: 'count', type: 'count', sql: teams.id } }
      }))
      return cubes.set('Links', defineCube('Links', {
        sql: ctx => ({ from: employeeTeams, where: eq(employeeTeams.organisationId, org(ctx)) }),
        dimensions: {
          id: { name: 'id', type: 'number', sql: employeeTeams.id, primaryKey: true },
          person: { name: 'person', type: 'number', sql: employeeTeams.employeeId },
          team: { name: 'team', type: 'number', sql: employeeTeams.teamId },
          role: { name: 'role', type: 'string', sql: employeeTeams.role }
        },
        measures: {}
      }))
    }

    if (declaredOn === 'Staff') {
      it('marks downstream keys that point to the membership table in the physical plan', () => {
        const plan = executor.buildLogicalPlan(linkedCubes('Teams'), {
          dimensions: ['Departments.id', 'Teams.id'], measures: ['Staff.pay']
        }, testSecurityContexts.org1)
        const physical = builder.derivePhysicalPlanContext(plan)
        const staff = physical.preAggregationCTEs?.find(cte => cte.cube.name === 'Staff')
        expect(staff?.downstreamJoinKeys?.find(link => link.targetCubeName === 'Teams')?.throughJunction).toBe(true)
        type Junction = NonNullable<JoinCubePlanEntry['junctionTable']>
        expectTypeOf<Omit<Junction, 'keys'>>().toMatchTypeOf<Junction>()
      })
    }

    it.each(['Staff', 'Teams'] as const)('totals the staff of each team along memberships limited on the %s key', async limitedKey => {
      const cubes = linkedCubes(limitedKey)
      const links = (await run(cubes, { dimensions: ['Links.id', 'Links.person', 'Links.team', 'Links.role'] })).filter(link => link['Links.role'] === 'lead')
      const teamIds = [...new Set(links.map(link => Number(link['Links.team'])))]
      const members = (team: number) => people.filter(person => links.some(link => Number(link['Links.team']) === team && Number(link['Links.person']) === person.id))
      const expected = expectedTotals(teamIds.map(team => [team, members(team).map(person => person.salary)]))
      expect(Object.keys(expected).length).toBeGreaterThan(1)

      // Departments reach teams only through a membership that staff declare
      const throughStaff = declaredOn === 'Staff' ? [['Departments.count', 'Staff.pay']] : []
      for (const measures of [['Staff.pay'], ['Teams.count', 'Staff.pay'], ...throughStaff]) {
        expect(totals(await run(cubes, { dimensions: ['Teams.id'], measures }), 'Teams.id', 'Staff.pay'), measures.join()).toEqual(expected)
      }
      expect(totals(await run(cubes, { dimensions: ['Staff.id'], measures: ['Staff.people', 'Teams.count'] }), 'Staff.id', 'Teams.count'))
        .toEqual(expectedTotals(people.map(person => [person.id, teamIds.filter(team => members(team).includes(person)).map(() => 1)])))
    })
  })
})
