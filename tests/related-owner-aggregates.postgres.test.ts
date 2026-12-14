import { sql } from 'drizzle-orm'
import { drizzle as postgresDrizzle } from 'drizzle-orm/postgres-js'
import { integer as pgInteger, pgTable, primaryKey as pgPrimaryKey, real, uuid } from 'drizzle-orm/pg-core'
import postgres from 'postgres'
import { describe, expect, it } from 'vitest'
import { SemanticLayerCompiler } from '../src/server/compiler'
import { defineCube } from '../src/server/cube-utils'
import type { DrizzleDatabase } from '../src/server/types'
import { getTestDatabaseType } from './helpers/test-database'

it.skipIf(getTestDatabaseType() !== 'postgres')('uses native AVG for REAL values on the grouped keys route', async () => {
  const owners = pgTable('avg_owners', { id: pgInteger().primaryKey(), amount: real() })
  const events = pgTable('avg_events', { id: pgInteger().primaryKey(), ownerId: pgInteger('owner_id') })
  const ownerCube = defineCube('Owners', {
    sql: () => ({ from: owners, where: sql`true` }),
    dimensions: { id: { name: 'id', type: 'number', sql: owners.id, primaryKey: true } },
    measures: { average: { name: 'average', type: 'avg', sql: owners.amount } }
  })
  const eventCube = defineCube('Events', {
    sql: () => ({ from: events, where: sql`true` }),
    dimensions: { bucket: { name: 'bucket', type: 'string', sql: sql`case when ${events.id} > ${0} then 'All' end` } },
    measures: { count: { name: 'count', type: 'count', sql: events.id } },
    joins: { Owners: { targetCube: ownerCube, relationship: 'belongsTo', on: [{ source: events.ownerId, target: owners.id }] } }
  })
  const client = postgres(process.env.TEST_DATABASE_URL ?? 'postgresql://test:test@localhost:54333/drizzle_cube_test', { max: 1 })
  try {
    await client.unsafe(`
      CREATE TEMP TABLE avg_owners (id integer PRIMARY KEY, amount real);
      CREATE TEMP TABLE avg_events (id integer PRIMARY KEY, owner_id integer);
      INSERT INTO avg_owners VALUES (1, 16777216), (2, 1);
      INSERT INTO avg_events VALUES (1, 1), (2, 1), (3, 2);
    `).simple()
    const layer = new SemanticLayerCompiler({ drizzle: postgresDrizzle(client), engineType: 'postgres' })
    layer.registerCube(ownerCube)
    layer.registerCube(eventCube)
    const { data } = await layer.execute({ measures: ['Events.count', 'Owners.average'], dimensions: ['Events.bucket'] }, {})
    expect(data).toEqual([{ 'Events.bucket': 'All', 'Events.count': 3, 'Owners.average': 8388608.5 }])
  } finally {
    await client.end()
  }
})

describe('PostgreSQL UUID owner keys', () => {
  const branches = pgTable('pg_branches', {
    region: pgInteger(),
    id: uuid(),
    budget: pgInteger()
  }, table => [pgPrimaryKey({ columns: [table.region, table.id] })])
  const staff = pgTable('pg_staff', {
    id: uuid().primaryKey(),
    region: pgInteger(),
    branch: uuid(),
    salary: pgInteger()
  })
  const tasks = pgTable('pg_tasks', { staffId: uuid('staff_id'), category: pgInteger() })
  const branchesCube = defineCube('Branches', {
    sql: () => ({ from: branches, where: sql`true` }),
    dimensions: {
      region: { name: 'region', type: 'number', sql: branches.region, primaryKey: true },
      id: { name: 'id', type: 'string', sql: branches.id, primaryKey: true }
    },
    measures: { budget: { name: 'budget', type: 'sum', sql: branches.budget } }
  })
  const tasksCube = defineCube('Tasks', {
    sql: () => ({ from: tasks, where: sql`true` }),
    dimensions: { category: { name: 'category', type: 'number', sql: tasks.category } },
    measures: {}
  })
  const staffCube = defineCube('Staff', {
    sql: () => ({ from: staff, where: sql`true` }),
    dimensions: { id: { name: 'id', type: 'string', sql: staff.id, primaryKey: true } },
    measures: {
      salary: { name: 'salary', type: 'sum', sql: staff.salary },
      count: { name: 'count', type: 'countDistinct', sql: staff.id }
    },
    joins: {
      Branches: {
        targetCube: branchesCube, relationship: 'belongsTo', sqlJoinType: 'inner',
        on: [{ source: staff.region, target: branches.region }, { source: staff.branch, target: branches.id }]
      },
      Tasks: {
        targetCube: tasksCube, relationship: 'hasMany', sqlJoinType: 'inner',
        on: [{ source: staff.id, target: tasks.staffId }]
      }
    }
  })
  function compiler(db: DrizzleDatabase) {
    const layer = new SemanticLayerCompiler({ drizzle: db, engineType: 'postgres' })
    for (const cube of [staffCube, branchesCube, tasksCube]) layer.registerCube(cube)
    return layer
  }
  const dimensions = ['Tasks.category']
  const related = { measures: ['Staff.salary', 'Branches.budget'], dimensions }
  it('uses both columns of an implicitly non-null composite parent key', async () => {
    const { sql: statement } = await compiler(postgresDrizzle.mock()).dryRun(related, {})
    expect(statement.replace(/\s+/g, ' ')).toMatch(/partition by [^)]*"pg_branches"\."region", "pg_branches"\."id"/i)
  })

  it.skipIf(getTestDatabaseType() !== 'postgres')('counts each UUID owner once despite repeated witnesses and equal values', async () => {
    const client = postgres(process.env.TEST_DATABASE_URL ?? 'postgresql://test:test@localhost:54333/drizzle_cube_test', { max: 1 })
    try {
      await client.unsafe(`
        CREATE TEMP TABLE pg_branches (region integer, id uuid, budget integer, PRIMARY KEY (region,id));
        CREATE TEMP TABLE pg_staff (id uuid PRIMARY KEY, region integer, branch uuid, salary integer);
        CREATE TEMP TABLE pg_tasks (staff_id uuid, category integer);
      `).simple()
      const db = postgresDrizzle(client)
      const first = '00000000-0000-0000-0000-000000000001'
      const second = '00000000-0000-0000-0000-000000000002'
      await db.insert(branches).values({ region: 1, id: first, budget: 7 })
      await db.insert(staff).values([first, second].map(id => ({ id, branch: first, region: 1, salary: 1000 })))
      await db.insert(tasks).values([first, first, second].map(staffId => ({ staffId, category: 1 })))
      const leftJoin = new SemanticLayerCompiler({ drizzle: db, engineType: 'postgres' })
      leftJoin.registerCube(branchesCube)
      leftJoin.registerCube({
        ...staffCube,
        dimensions: {
          ...staffCube.dimensions,
          region: { name: 'region', type: 'number', sql: staff.region },
          branch: { name: 'branch', type: 'string', sql: staff.branch }
        },
        measures: { average: { name: 'average', type: 'avg', sql: staff.salary } },
        joins: { Branches: { ...staffCube.joins!.Branches, sqlJoinType: 'left' } }
      })
      for (const group of [['Staff.region', 'Staff.branch'], ['Branches.region', 'Branches.id'], ['Staff.id']]) {
        const { data } = await leftJoin.execute({ measures: ['Staff.average', 'Branches.budget'], dimensions: group }, {})
        expect(data).toHaveLength(group[0] === 'Staff.id' ? 2 : 1)
        for (const row of data) expect(row).toMatchObject({ 'Staff.average': 1000, 'Branches.budget': 7 })
      }
      const layer = compiler(db)
      expect((await layer.execute({ measures: ['Staff.salary', 'Staff.count'], dimensions }, {})).data)
        .toEqual([{ 'Tasks.category': 1, 'Staff.salary': 2000, 'Staff.count': 2 }])
      expect((await layer.execute(related, {})).data)
        .toEqual([{ 'Tasks.category': 1, 'Staff.salary': 2000, 'Branches.budget': 7 }])
    } finally {
      await client.end()
    }
  })
})
