/**
 * A cube that joins a second table has several rows for one record. A filter, a group or
 * a link's security filter that reads the second table chooses among those rows, so a
 * total has to follow the rows and not the whole record.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { and, eq, sql, type SQL } from 'drizzle-orm'
import { QueryExecutor } from '../src/server/executor'
import { defineCube } from '../src/server/cube-utils'
import type { Cube, SemanticQuery } from '../src/server/types'
import { createTestDatabaseExecutor, getTestSchema } from './helpers/test-database'
import { testSecurityContexts } from './helpers/enhanced-test-data'

const { employees, employeeTeams, teams, timeEntries } = await getTestSchema()
const context = testSecurityContexts.org1
const organisation = context.organisationId as number

type Row = { entry: number; type: string; minutes: number; link: number; team: number; role: string | null }

describe('Conditions on the rows that a cube joins', () => {
  let executor: QueryExecutor
  let close: () => void
  let rows: Row[]

  /** Employees with their time entries, linked to teams. */
  const cubesWith = ({ where, security, linksInside, measure }: { where?: SQL; security?: SQL; linksInside?: boolean; measure?: SQL } = {}): Map<string, Cube> => {
    const teamCube = defineCube('Crews', {
      sql: () => ({ from: teams, where: eq(teams.organisationId, organisation) }),
      dimensions: { id: { name: 'id', type: 'number', sql: teams.id, primaryKey: true } },
      measures: { count: { name: 'count', type: 'count', sql: teams.id } }
    }) as Cube
    const work = defineCube('Work', {
      sql: () => ({
        from: employees,
        joins: [
          { table: timeEntries, type: 'inner', on: eq(timeEntries.employeeId, employees.id) },
          ...linksInside ? [{ table: employeeTeams, type: 'inner' as const, on: eq(employeeTeams.employeeId, employees.id) }] : []
        ],
        where: and(eq(employees.organisationId, organisation), eq(timeEntries.organisationId, organisation), where)
      }),
      joins: {
        Crews: {
          targetCube: () => teamCube,
          relationship: 'belongsToMany',
          on: [],
          through: {
            table: employeeTeams,
            sourceKey: [{ source: employees.id, target: employeeTeams.employeeId }],
            targetKey: [{ source: employeeTeams.teamId, target: teams.id }],
            securitySql: () => and(eq(employeeTeams.organisationId, organisation), security)!
          }
        }
      },
      dimensions: {
        id: { name: 'id', type: 'number', sql: employees.id, primaryKey: true },
        type: { name: 'type', type: 'string', sql: timeEntries.allocationType }
      },
      measures: {
        entries: { name: 'entries', type: 'count', sql: timeEntries.id },
        hours: { name: 'hours', type: 'sum', sql: timeEntries.hours },
        longest: { name: 'longest', type: 'max', sql: timeEntries.hours },
        average: { name: 'average', type: 'avg', sql: timeEntries.hours },
        ...measure ? { linked: { name: 'linked', type: 'sum', sql: measure } } : {}
      }
    }) as Cube
    return new Map([['Work', work], ['Crews', teamCube]])
  }

  beforeAll(async () => {
    const database = await createTestDatabaseExecutor()
    executor = new QueryExecutor(database.executor)
    close = database.close
    const db = (database.executor as unknown as { db: any }).db
    rows = (await db.select({
      entry: timeEntries.id, type: timeEntries.allocationType, minutes: timeEntries.hours, link: employeeTeams.id, team: teams.id, role: employeeTeams.role
    }).from(employees)
      .innerJoin(timeEntries, and(eq(timeEntries.employeeId, employees.id), eq(timeEntries.organisationId, organisation)))
      .innerJoin(employeeTeams, and(eq(employeeTeams.employeeId, employees.id), eq(employeeTeams.organisationId, organisation)))
      .innerJoin(teams, and(eq(teams.id, employeeTeams.teamId), eq(teams.organisationId, organisation)))
      .where(eq(employees.organisationId, organisation)))
      .map((row: Record<string, unknown>) => ({ ...row, minutes: Number(row.minutes) })) as Row[]
  })
  afterAll(() => close?.())

  const measures = ['Work.entries', 'Work.hours', 'Work.longest', 'Work.average', 'Crews.count']
  /** The totals of some rows, with each time entry and team once. */
  const totalsOf = (some: Row[]) => {
    const minutes = [...new Map(some.map(row => [row.entry, row.minutes])).values()]
    const hours = minutes.reduce((total, value) => total + value, 0)
    return [minutes.length, hours, Math.max(...minutes), hours / minutes.length, new Set(some.map(row => row.team)).size]
  }
  const run = async (cubes: Map<string, Cube>, query: SemanticQuery) => (await executor.execute(cubes, query, context)).data
  const numbers = (row: Record<string, unknown>, members: string[]) => members.map(member => Number(row[member]))
  const closeTo = (values: number[]) => values.map(value => expect.closeTo(value, 2))
  const ofType = (type: string) => rows.filter(row => row.type === type)
  const linkedOnly = { member: 'Crews.id', operator: 'set' as const, values: [] }

  it('has employees with entries of several types in several teams', () => {
    expect(new Set(rows.map(row => row.type)).size).toBeGreaterThan(1)
    expect(rows.length).toBeGreaterThan(new Set(rows.map(row => row.entry)).size)
  })

  it('adds up only the rows that a filter keeps', async () => {
    const data = await run(cubesWith(), { measures, filters: [linkedOnly, { member: 'Work.type', operator: 'equals', values: ['development'] }] })
    expect(data.map(row => numbers(row, measures))).toEqual([closeTo(totalsOf(ofType('development')))])
  })

  it('adds up only the rows of each group', async () => {
    const data = await run(cubesWith(), { measures, dimensions: ['Work.type'], filters: [linkedOnly] })
    expect(Object.fromEntries(data.map(row => [row['Work.type'], numbers(row, measures)])))
      .toEqual(Object.fromEntries([...new Set(rows.map(row => row.type))].map(type => [type, closeTo(totalsOf(ofType(type)))])))
  })

  it.each([[false], [true]])('adds up only the rows that the link\'s security filter keeps, by team: %s', async byTeam => {
    const cubes = cubesWith({ security: eq(timeEntries.allocationType, 'development') })
    const data = await run(cubes, { measures, dimensions: byTeam ? ['Crews.id'] : [], filters: [linkedOnly] })
    const kept = ofType('development')
    const expected = byTeam ? [...new Set(kept.map(row => row.team))].map(team => [team, kept.filter(row => row.team === team)] as const) : [[undefined, kept] as const]
    expect(Object.fromEntries(data.map(row => [String(row['Crews.id']), numbers(row, measures)])))
      .toEqual(Object.fromEntries(expected.map(([team, some]) => [String(team), closeTo(totalsOf(some))])))
  })

  it('adds up only the rows that a raw security filter keeps', async () => {
    const cubes = cubesWith({ security: sql`time_entries.allocation_type = 'development'` })
    const data = await run(cubes, { measures, filters: [linkedOnly] })
    expect(data.map(row => numbers(row, measures))).toEqual([closeTo(totalsOf(ofType('development')))])
  })

  it('adds up only the rows that the cube\'s filter on the link keeps', async () => {
    const lead = rows.flatMap(row => row.role ? [row.role] : []).sort()[0]
    const data = await run(cubesWith({ where: eq(employeeTeams.role, lead) }), { measures, dimensions: ['Crews.id'], filters: [linkedOnly] })
    const kept = rows.filter(row => row.role === lead)
    expect(Object.fromEntries(data.map(row => [row['Crews.id'], numbers(row, measures)])))
      .toEqual(Object.fromEntries([...new Set(kept.map(row => row.team))].map(team => [team, closeTo(totalsOf(kept.filter(row => row.team === team)))])))
  })

  it.each([
    ['column', sql`${timeEntries.hours} * ${employeeTeams.id}`],
    ['name', sql`time_entries.hours * employee_teams.id`]
  ])('reads the link in a measure by %s', async (_, measure) => {
    const data = await run(cubesWith({ measure }), { measures: ['Work.linked', 'Crews.count'], dimensions: ['Crews.id'], filters: [linkedOnly] })
    expect(Object.fromEntries(data.map(row => [row['Crews.id'], numbers(row, ['Work.linked', 'Crews.count'])])))
      .toEqual(Object.fromEntries([...new Set(rows.map(row => row.team))].map(team => [team, closeTo([
        rows.filter(row => row.team === team).reduce((total, row) => total + row.minutes * row.link, 0), 1])])))
  })
})
