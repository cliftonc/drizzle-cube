import Database from 'better-sqlite3'
import { eq, gte, type AnyColumn, type Table } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { defineCube } from '../src/server/cube-utils'
import { QueryExecutor } from '../src/server/executor'
import { createSQLiteExecutor } from '../src/server/executors/sqlite-executor'
import type { Cube, CubeJoin, SemanticQuery } from '../src/server/types'
import { getTestDatabaseType } from './helpers/test-database'

const workdays = sqliteTable('workdays', {
  id: integer('id').primaryKey(), ownerId: integer('owner_id'), teamId: integer('team_id'),
  kind: text('kind'), organisationId: integer('organisation_id')
})
const owners = sqliteTable('owners', {
  id: integer('id').primaryKey(), amount: integer('amount'), teamId: integer('team_id'),
  organisationId: integer('organisation_id')
})
const teams = sqliteTable('teams', {
  id: integer('id').primaryKey(), name: text('name'), organisationId: integer('organisation_id')
})
const eligibility = sqliteTable('eligibility', {
  id: integer('id').primaryKey(), ownerId: integer('owner_id'), status: text('status'),
  organisationId: integer('organisation_id')
})

type FixtureTable = Table & { organisationId: AnyColumn<{ data: number }> }
type CubeMembers = Pick<Cube, 'dimensions'> & Partial<Pick<Cube, 'measures' | 'joins'>>

function cube(name: string, table: FixtureTable, members: CubeMembers): Cube {
  return defineCube(name, {
    sql: ctx => ({ from: table, where: eq(table.organisationId, Number(ctx.securityContext.organisationId)) }),
    measures: {},
    ...members
  })
}

function link(targetCube: Cube, relationship: CubeJoin['relationship'], on: CubeJoin['on'][number], preferredFor?: string[]): CubeJoin {
  return { targetCube, relationship, on: [on], preferredFor }
}

const ownerId = { name: 'id', type: 'number', sql: owners.id, primaryKey: true } satisfies Cube['dimensions'][string]
const distinctCount = { name: 'distinctCount', type: 'countDistinct', sql: owners.id } satisfies Cube['measures'][string]

function teamRouteCubes(route: 'downstream' | 'propagated') {
  const owner = cube('Owners', owners, { dimensions: { id: ownerId }, measures: { distinctCount } })
  const team = cube('Teams', teams, { dimensions: { name: { name: 'name', type: 'string', sql: teams.name } } })
  if (route === 'downstream') {
    owner.joins = { Teams: link(team, 'belongsTo', { source: owners.teamId, target: teams.id }) }
  } else {
    team.joins = { Owners: link(owner, 'hasMany', { source: teams.id, target: owners.teamId }) }
  }
  const workday = cube('Workdays', workdays, {
    dimensions: {
      id: { name: 'id', type: 'number', sql: workdays.id, primaryKey: true },
      kind: { name: 'kind', type: 'string', sql: workdays.kind }
    },
    joins: {
      Owners: link(owner, 'belongsTo', { source: workdays.ownerId, target: owners.id },
        route === 'propagated' ? ['Owners'] : undefined),
      Teams: link(team, 'belongsTo', { source: workdays.teamId, target: teams.id }, ['Teams'])
    }
  })
  return [owner, workday, team]
}

describe.skipIf(getTestDatabaseType() !== 'sqlite')('Owner grain across alternate join routes', () => {
  let client: InstanceType<typeof Database>
  let executor: QueryExecutor
  const execute = async (cubes: Cube[], query: SemanticQuery) =>
    (await executor.execute(new Map(cubes.map(cube => [cube.name, cube])), query, { organisationId: 1 })).data

  beforeAll(() => {
    client = new Database(':memory:')
    executor = new QueryExecutor(createSQLiteExecutor(drizzle(client)))
    client.exec(`
      CREATE TABLE workdays (id INTEGER PRIMARY KEY, owner_id INTEGER, team_id INTEGER, kind TEXT, organisation_id INTEGER);
      CREATE TABLE owners (id INTEGER PRIMARY KEY, amount INTEGER, team_id INTEGER, organisation_id INTEGER);
      CREATE TABLE teams (id INTEGER PRIMARY KEY, name TEXT, organisation_id INTEGER);
      CREATE TABLE eligibility (id INTEGER PRIMARY KEY, owner_id INTEGER, status TEXT, organisation_id INTEGER);
      INSERT INTO teams VALUES (1, 'home', 1), (2, 'project', 1);
      INSERT INTO owners VALUES (1, 10, 1, 1), (2, 40, 1, 1);
      INSERT INTO workdays VALUES (1, 1, 2, 'X', 1), (2, 1, 2, 'X', 1), (3, 1, 2, 'X', 1), (4, 2, 2, 'X', 1);
      INSERT INTO workdays VALUES (5, NULL, NULL, 'unassigned', 2);
      INSERT INTO eligibility VALUES (1, 1, 'active', 1), (2, 2, 'active', 1);
    `)
  })

  afterAll(() => { client.close() })

  const byWorkday = {
    dimensions: ['Workdays.id', 'Workdays.kind', 'Teams.name'],
    measures: ['Owners.distinctCount'],
    order: { 'Workdays.id': 'asc' }
  } satisfies SemanticQuery

  it('groups workdays by the team reached through each owner', async () => {
    expect(await execute(teamRouteCubes('downstream'), byWorkday)).toEqual([
      { 'Workdays.id': 1, 'Workdays.kind': 'X', 'Teams.name': 'home', 'Owners.distinctCount': 1 },
      { 'Workdays.id': 2, 'Workdays.kind': 'X', 'Teams.name': 'home', 'Owners.distinctCount': 1 },
      { 'Workdays.id': 3, 'Workdays.kind': 'X', 'Teams.name': 'home', 'Owners.distinctCount': 1 },
      { 'Workdays.id': 4, 'Workdays.kind': 'X', 'Teams.name': 'home', 'Owners.distinctCount': 1 }
    ])
  })

  it('excludes owners who fail the team filter even when the workdays match it', async () => {
    expect(await execute(teamRouteCubes('propagated'), {
      ...byWorkday,
      filters: [{ member: 'Teams.name', operator: 'equals', values: ['project'] }]
    })).toEqual([])
  })

  it('retains the planned owner CTE when the direct join has a custom comparator', () => {
    const owner = cube('Owners', owners, { dimensions: { id: ownerId }, measures: { distinctCount } })
    const workday = cube('Workdays', workdays, {
      dimensions: { id: { name: 'id', type: 'number', sql: workdays.id, primaryKey: true } },
      joins: { Owners: link(owner, 'belongsTo', { source: workdays.ownerId, target: owners.id, as: gte }) }
    })
    const query = { dimensions: ['Workdays.id'], measures: ['Owners.distinctCount'] }
    const { sql } = executor.buildSQL(new Map([owner, workday].map(c => [c.name, c])), query, { organisationId: 1 })
    expect(sql).toContain('owners_agg')
  })

  it('keeps unmatched workdays when an optimiser changes the measure source to a left join and regroups', async () => {
    const owner = cube('Owners', owners, {
      dimensions: { id: ownerId }, measures: { distinctCount, total: { name: 'total', type: 'sum', sql: owners.amount } }
    })
    const workday = cube('Workdays', workdays, {
      dimensions: {
        id: { name: 'id', type: 'number', sql: workdays.id, primaryKey: true },
        kind: { name: 'kind', type: 'string', sql: workdays.kind }
      },
      joins: { Owners: link(owner, 'belongsTo', { source: workdays.ownerId, target: owners.id }) }
    })
    const regroup = new QueryExecutor(createSQLiteExecutor(drizzle(client)), undefined, undefined, {
      name: 'include-unmatched-workdays',
      optimise(node) {
        if (node.type !== 'query' || node.source.type !== 'keysDeduplication' || !node.source.joinBack ||
            node.source.measureSource.type !== 'simpleSource') throw new Error('Expected owner record aggregation')
        const rows = node.source.measureSource
        return {
          ...node, dimensions: node.dimensions.filter(dimension => dimension.name === 'Workdays.kind'),
          source: { ...node.source, measureSource: { ...rows, joins: rows.joins.map(join => ({ ...join, joinType: 'left' })) } }
        }
      }
    })
    const { data } = await regroup.execute(new Map([owner, workday].map(c => [c.name, c])), {
      dimensions: ['Workdays.id', 'Workdays.kind'], measures: ['Owners.total', 'Owners.distinctCount']
    }, { organisationId: 2 })
    expect(data).toEqual([{ 'Workdays.kind': 'unassigned', 'Owners.total': null, 'Owners.distinctCount': 0 }])
  })

  it('averages eligible owners once when their event counts differ', async () => {
    const events = cube('Events', workdays, {
      dimensions: { kind: { name: 'kind', type: 'string', sql: workdays.kind } }
    })
    const eligibilityStatus = cube('Eligibility', eligibility, {
      dimensions: { status: { name: 'status', type: 'string', sql: eligibility.status } }
    })
    const owner = cube('Owners', owners, {
      dimensions: { id: ownerId, group: { name: 'group', type: 'number', sql: owners.teamId } },
      measures: { distinctCount, avgAmount: { name: 'avgAmount', type: 'avg', sql: owners.amount } },
      joins: {
        Events: link(events, 'hasMany', { source: owners.id, target: workdays.ownerId }),
        Eligibility: link(eligibilityStatus, 'hasMany', { source: owners.id, target: eligibility.ownerId })
      }
    })
    const query = {
      dimensions: ['Events.kind', 'Owners.group'], measures: ['Owners.avgAmount', 'Owners.distinctCount']
    } satisfies SemanticQuery
    const cubes = [owner, events, eligibilityStatus]
    expect(await execute(cubes, {
      ...query, filters: [{ member: 'Eligibility.status', operator: 'equals', values: ['active'] }]
    })).toEqual([{ 'Events.kind': 'X', 'Owners.group': 1, 'Owners.avgAmount': 25, 'Owners.distinctCount': 2 }])
    expect(await execute(cubes, {
      ...query, filters: [{ member: 'Eligibility.status', operator: 'equals', values: ['inactive'] }]
    })).toEqual([])
  })
})
