import Database from 'better-sqlite3'
import { aliasedTable, and, eq, type AnyColumn } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { SemanticLayerCompiler } from '../src/server/compiler'
import { defineCube } from '../src/server/cube-utils'
import type { CubeJoin } from '../src/server/types'

const people = sqliteTable('people', { id: integer('id').primaryKey(), org: integer('org'), item: integer('item') })
const items = sqliteTable('items', {
  id: integer('id').primaryKey(), org: integer('org'), folded: text('folded'), exact: text('exact')
})
const links = sqliteTable('links', { person: integer('person'), team: integer('team') })
const teams = sqliteTable('teams', { id: integer('id').primaryKey(), org: integer('org') })
const work = sqliteTable('work', { id: integer('id').primaryKey(), person: integer('person'), org: integer('org') })
const db = new Database(':memory:')
const context = { org: 1 }
beforeAll(() => {
  db.exec(`
    CREATE TABLE people (id INTEGER PRIMARY KEY, org INTEGER, item INTEGER);
    CREATE TABLE items (id INTEGER PRIMARY KEY, org INTEGER, folded TEXT COLLATE NOCASE, exact TEXT COLLATE BINARY);
    CREATE TABLE links (person INTEGER, team INTEGER);
    CREATE TABLE teams (id INTEGER PRIMARY KEY, org INTEGER);
    CREATE TABLE work (id INTEGER PRIMARY KEY, person INTEGER, org INTEGER);
    INSERT INTO people VALUES (1,1,11),(2,1,12),(3,2,13);
    INSERT INTO items VALUES (11,1,'abc','ABC'),(12,1,'XYZ','XYZ'),(13,2,'def','DEF');
    INSERT INTO links VALUES (1,10),(1,11),(3,13);
    INSERT INTO teams VALUES (10,1),(11,1),(13,2);
    INSERT INTO work VALUES (21,1,1),(22,4,1),(23,3,2);
  `)
})
afterAll(() => { db.close() })

const key = (sql: AnyColumn) => ({ name: 'id', type: 'number' as const, sql, primaryKey: true })
const compiler = () => new SemanticLayerCompiler({ drizzle: drizzle(db), engineType: 'sqlite' })

it.each([false, true])('only shares rows when the two access rules agree (strict first %s)', async strictFirst => {
  const run = async (alias: boolean, sameRule: boolean) => {
    const layer = compiler()
    const item = (name: string, table: typeof items, strict: boolean) => {
      layer.registerCube(defineCube(name, {
        sql: ctx => ({
          from: table,
          where: and(eq(table.org, ctx.securityContext.org as number),
            strict ? eq(table.exact, table.folded) : eq(table.folded, table.exact))
        }),
        dimensions: { id: key(table.id) },
        measures: {}
      }))
      return { targetCube: name, relationship: 'belongsTo', sqlJoinType: 'left', on: [{ source: people.item, target: table.id }] } satisfies CubeJoin
    }
    const Folded = item('Folded', items, false)
    const Strict = item('Strict', alias ? aliasedTable(items, 'strict_items') : items, !sameRule)
    layer.registerCube(defineCube('People', {
      sql: ctx => ({ from: people, where: eq(people.org, ctx.securityContext.org as number) }),
      joins: strictFirst ? { Strict, Folded } : { Folded, Strict },
      dimensions: { id: key(people.id), item: { name: 'item', type: 'number', sql: people.item } },
      measures: {}
    }))
    const names = strictFirst ? ['Strict.id', 'Folded.id'] : ['Folded.id', 'Strict.id']
    const { data } = await layer.executeMultiCubeQuery({
      dimensions: ['People.id', 'People.item', ...names], order: { 'People.id': 'asc' }
    }, context)
    return data.map(row => [row['People.id'], row['Folded.id'], row['Strict.id']])
  }
  expect(await run(true, false)).toEqual([[1, 11, null], [2, 12, 12]])
  expect(await run(false, true)).toEqual([[1, 11, 11], [2, 12, 12]])
  await expect(run(false, false)).rejects.toThrow(/read the same table 'items'/)
})

it.each(['right', 'full'] as const)('shares an unfiltered membership before a %s join', async sqlJoinType => {
  const run = async (rule?: NonNullable<CubeJoin['through']>['securitySql']) => {
    const layer = compiler()
    layer.registerCube(defineCube('People', {
      sql: ctx => ({
        from: people, where: eq(people.org, ctx.securityContext.org as number),
        joins: [{ table: links, type: 'left', on: eq(people.id, links.person) }]
      }),
      joins: {
        Teams: {
          targetCube: 'Teams', relationship: 'belongsToMany', sqlJoinType: 'left', on: [],
          through: {
            table: links, sourceKey: [{ source: people.id, target: links.person }],
            targetKey: [{ source: links.team, target: teams.id }], securitySql: rule
          }
        },
        Work: { targetCube: 'Work', relationship: 'hasMany', sqlJoinType, on: [{ source: people.id, target: work.person }] }
      },
      dimensions: { id: key(people.id), team: { name: 'team', type: 'number', sql: links.team } },
      measures: {}
    }))
    layer.registerCube(defineCube('Teams', {
      sql: ctx => ({ from: teams, where: eq(teams.org, ctx.securityContext.org as number) }),
      dimensions: { id: key(teams.id) }, measures: {}
    }))
    layer.registerCube(defineCube('Work', {
      sql: ctx => ({ from: work, where: eq(work.org, ctx.securityContext.org as number) }),
      dimensions: { id: key(work.id) }, measures: {}
    }))
    const dimensions = ['People.id', 'People.team', 'Teams.id', 'Work.id']
    const { data } = await layer.executeMultiCubeQuery({ dimensions }, context)
    return data.map(row => dimensions.map(name => row[name])).sort()
  }
  const expected = [[null, null, null, 22], [1, 10, 10, 21], [1, 11, 11, 21]]
  if (sqlJoinType === 'full') expected.push([2, null, null, null])
  expect(await run()).toEqual(expected)
  expect(await run(() => [])).toEqual(expected)
  await expect(run(() => eq(links.team, 10))).rejects.toThrow(/read the same table 'links'/)
})
