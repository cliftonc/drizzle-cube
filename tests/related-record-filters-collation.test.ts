import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import Database from 'better-sqlite3'
import { eq, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { SemanticLayerCompiler } from '../src/server/compiler'
import { defineCube } from '../src/server/cube-utils'
import type { Cube, Filter, SemanticQuery } from '../src/server/types'
import { onRowLevelJoin } from './helpers/row-level-filter'

type KeyCount = 'one key' | 'two keys'

it('should aggregate over a forward SQLite join with equivalent text affinities', async () => {
  const parents = sqliteTable('parents', { code: text('code', { length: 20 }).primaryKey(), name: text('name').notNull() })
  const children = sqliteTable('children', { id: integer('id').primaryKey(), parentCode: text('parent_code').notNull(), org: integer('org').notNull() })
  const client = new Database(':memory:')
  try {
    client.exec(`
      CREATE TABLE parents (code TEXT(20) PRIMARY KEY, name TEXT NOT NULL);
      CREATE TABLE children (id INTEGER PRIMARY KEY, parent_code TEXT NOT NULL, org INTEGER NOT NULL);
      INSERT INTO parents VALUES ('A', 'group'), ('B', 'group');
      INSERT INTO children VALUES (1, 'A', 1), (2, 'B', 1);
    `)
    const parent = defineCube('Parents', {
      sql: () => ({ from: parents }),
      joins: {
        Children: { targetCube: () => child, relationship: 'hasMany', on: [{ source: parents.code, target: children.parentCode }] }
      },
      dimensions: {
        code: { name: 'code', type: 'string', sql: parents.code, primaryKey: true },
        name: { name: 'name', type: 'string', sql: parents.name }
      },
      measures: {}
    })
    const child = defineCube('Children', {
      sql: () => ({ from: children }),
      dimensions: {},
      measures: { organisations: { name: 'organisations', type: 'countDistinct', sql: children.org } }
    })
    const layer = new SemanticLayerCompiler({ drizzle: drizzle(client), engineType: 'sqlite' })
    layer.registerCube(parent)
    layer.registerCube(child)

    const { data } = await layer.execute({
      dimensions: ['Parents.name'],
      measures: ['Children.organisations']
    }, { organisationId: 1 })
    expect(data).toEqual([{ 'Parents.name': 'group', 'Children.organisations': 1 }])
  } finally {
    client.close()
  }
})

it('should keep pre-aggregation when SQLite join key affinities differ', async () => {
  const parents = sqliteTable('parents', { code: text('code').primaryKey(), name: text('name').notNull() })
  const children = sqliteTable('children', { id: integer('id').primaryKey(), parentCode: integer('parent_code').notNull() })
  const client = new Database(':memory:')
  try {
    client.exec(`
      CREATE TABLE parents (code TEXT PRIMARY KEY, name TEXT NOT NULL);
      CREATE TABLE children (id INTEGER PRIMARY KEY, parent_code INTEGER NOT NULL);
      INSERT INTO parents VALUES ('1', 'group'), ('01', 'group');
      INSERT INTO children VALUES (1, 1);
    `)
    const parent = defineCube('Parents', {
      sql: () => ({ from: parents }),
      joins: {
        Children: { targetCube: () => child, relationship: 'hasMany', on: [{ source: parents.code, target: children.parentCode }] }
      },
      dimensions: {
        code: { name: 'code', type: 'string', sql: parents.code, primaryKey: true },
        name: { name: 'name', type: 'string', sql: parents.name }
      },
      measures: {}
    })
    const child = defineCube('Children', {
      sql: () => ({ from: children }),
      dimensions: {},
      measures: { count: { name: 'count', type: 'number', sql: sql`COUNT(${children.id})` } }
    })
    const layer = new SemanticLayerCompiler({ drizzle: drizzle(client), engineType: 'sqlite' })
    layer.registerCube(parent)
    layer.registerCube(child)

    const { data } = await layer.execute({
      dimensions: ['Parents.name'],
      measures: ['Children.count']
    }, { organisationId: 1 })
    expect(data).toEqual([{ 'Parents.name': 'group', 'Children.count': 1 }])
  } finally {
    client.close()
  }
})

it('should aggregate a reversed child join with the parent key collation on SQLite', async () => {
  const parents = sqliteTable('parents', { code: text('code').primaryKey() })
  const children = sqliteTable('children', { id: integer('id').primaryKey(), parentCode: text('parent_code').notNull() })
  const client = new Database(':memory:')
  try {
    client.exec(`
      CREATE TABLE parents (code TEXT PRIMARY KEY);
      CREATE TABLE children (id INTEGER PRIMARY KEY, parent_code TEXT COLLATE NOCASE NOT NULL);
      INSERT INTO parents VALUES ('A'), ('a');
      INSERT INTO children VALUES (1, 'A');
    `)
    const parent = defineCube('Parents', {
      sql: () => ({ from: parents }),
      joins: {
        Children: { targetCube: () => child, relationship: 'hasMany', on: [{ source: parents.code, target: children.parentCode }] }
      },
      dimensions: { code: { name: 'code', type: 'string', sql: parents.code, primaryKey: true } },
      measures: {}
    })
    const child = defineCube('Children', {
      sql: () => ({ from: children }),
      joins: {
        Parents: {
          targetCube: () => parent,
          relationship: 'belongsTo',
          on: [{ source: children.parentCode, target: parents.code }],
          preferredFor: ['Parents']
        }
      },
      dimensions: {},
      measures: { count: { name: 'count', type: 'count', sql: children.id } }
    })
    const layer = new SemanticLayerCompiler({ drizzle: drizzle(client), engineType: 'sqlite' })
    layer.registerCube(parent)
    layer.registerCube(child)

    const query: SemanticQuery = {
      dimensions: ['Parents.code'],
      measures: ['Children.count'],
      order: { 'Parents.code': 'asc' }
    }
    const security = { organisationId: 1 }
    const plan = layer.analyzeQuery(query, security)
    expect(plan.primaryCube.selectedCube).toBe('Parents')
    expect(plan.joinPaths[0].path?.[0].reversed).toBe(true)
    const { data } = await layer.execute(query, security)

    expect(data).toEqual([
      { 'Parents.code': 'A', 'Children.count': 1 },
      { 'Parents.code': 'a', 'Children.count': 0 }
    ])
  } finally {
    client.close()
  }
})

it('should count a measured row once when its to-one key matches two filtered parents through the collation', async () => {
  const parents = sqliteTable('parents', { code: text('code').primaryKey(), name: text('name').notNull() })
  const children = sqliteTable('children', { id: integer('id').primaryKey(), parentCode: text('parent_code').notNull() })
  const client = new Database(':memory:')
  try {
    client.exec(`
      CREATE TABLE parents (code TEXT PRIMARY KEY, name TEXT NOT NULL);
      CREATE TABLE children (id INTEGER PRIMARY KEY, parent_code TEXT COLLATE NOCASE NOT NULL);
      INSERT INTO parents VALUES ('A', 'Engineering'), ('a', 'Engineering');
      INSERT INTO children VALUES (1, 'A');
    `)
    const parent = defineCube('Parents', {
      sql: () => ({ from: parents }),
      dimensions: {
        code: { name: 'code', type: 'string', sql: parents.code, primaryKey: true },
        name: { name: 'name', type: 'string', sql: parents.name }
      },
      measures: {}
    })
    const child = defineCube('Children', {
      sql: () => ({ from: children }),
      joins: {
        Parents: { targetCube: () => parent, relationship: 'belongsTo', on: [{ source: children.parentCode, target: parents.code }] }
      },
      dimensions: { id: { name: 'id', type: 'number', sql: children.id, primaryKey: true } },
      measures: { count: { name: 'count', type: 'count', sql: children.id } }
    })
    const layer = new SemanticLayerCompiler({ drizzle: drizzle(client), engineType: 'sqlite' })
    layer.registerCube(parent)
    layer.registerCube(child)

    const { data } = await layer.execute({
      measures: ['Children.count'],
      filters: [{ member: 'Parents.name', operator: 'equals', values: ['Engineering'] }]
    }, { organisationId: 1 })

    expect(data).toEqual([{ 'Children.count': 1 }])
  } finally {
    client.close()
  }
})

it('should keep a sibling hasMany filter as an existence check when a text-keyed to-one filter uses a custom comparator', async () => {
  const parents = sqliteTable('parents', { code: text('code').primaryKey(), name: text('name').notNull() })
  const children = sqliteTable('children', { id: integer('id').primaryKey(), parentCode: text('parent_code').notNull() })
  const toys = sqliteTable('toys', { id: integer('id').primaryKey(), childId: integer('child_id').notNull(), color: text('color').notNull() })
  const client = new Database(':memory:')
  try {
    client.exec(`
      CREATE TABLE parents (code TEXT PRIMARY KEY, name TEXT NOT NULL);
      CREATE TABLE children (id INTEGER PRIMARY KEY, parent_code TEXT NOT NULL);
      CREATE TABLE toys (id INTEGER PRIMARY KEY, child_id INTEGER NOT NULL, color TEXT NOT NULL);
      INSERT INTO parents VALUES ('A', 'Engineering');
      INSERT INTO children VALUES (1, 'A');
      INSERT INTO toys VALUES (1, 1, 'red'), (2, 1, 'red');
    `)
    const parent = defineCube('Parents', {
      sql: () => ({ from: parents }),
      dimensions: {
        code: { name: 'code', type: 'string', sql: parents.code, primaryKey: true },
        name: { name: 'name', type: 'string', sql: parents.name }
      },
      measures: {}
    })
    const toy = defineCube('Toys', {
      sql: () => ({ from: toys }),
      dimensions: {
        id: { name: 'id', type: 'number', sql: toys.id, primaryKey: true },
        color: { name: 'color', type: 'string', sql: toys.color }
      },
      measures: {}
    })
    const child = defineCube('Children', {
      sql: () => ({ from: children }),
      joins: {
        Parents: {
          targetCube: () => parent,
          relationship: 'belongsTo',
          on: [{ source: children.parentCode, target: parents.code, as: (source, target) => eq(source, target) }]
        },
        Toys: { targetCube: () => toy, relationship: 'hasMany', on: [{ source: children.id, target: toys.childId }] }
      },
      dimensions: { id: { name: 'id', type: 'number', sql: children.id, primaryKey: true } },
      measures: { count: { name: 'count', type: 'count', sql: children.id } }
    })
    const layer = new SemanticLayerCompiler({ drizzle: drizzle(client), engineType: 'sqlite' })
    for (const cube of [parent, toy, child]) layer.registerCube(cube)

    const { data } = await layer.execute({
      measures: ['Children.count'],
      filters: [
        { member: 'Parents.name', operator: 'equals', values: ['Engineering'] },
        { member: 'Toys.color', operator: 'equals', values: ['red'] },
        { member: 'Children.count', operator: 'gt', values: [0] }
      ]
    }, { organisationId: 1 })

    expect(data).toEqual([{ 'Children.count': 1 }])
  } finally {
    client.close()
  }
})

describe('Filters on cubes used only for filtering, joined on keys with different collations (SQLite)', () => {
  const parents = sqliteTable('collation_parents', {
    organisationId: integer('organisation_id').notNull(),
    code: text('code').notNull(),
    name: text('name').notNull()
  })
  const children = sqliteTable('collation_children', {
    organisationId: integer('organisation_id').notNull(),
    parentCode: text('parent_code').notNull(),
    flag: integer('flag').notNull()
  })
  const client = new Database(':memory:')
  const db = drizzle(client)
  const securityContext = { organisationId: 1 }
  const flagged: Filter = { member: 'Children.flag', operator: 'equals', values: [1] }

  beforeAll(() => {
    client.exec(`CREATE TABLE collation_parents (
      organisation_id INTEGER NOT NULL, code TEXT COLLATE NOCASE NOT NULL, name TEXT NOT NULL
    )`)
    client.exec(`CREATE TABLE collation_children (
      organisation_id INTEGER NOT NULL, parent_code TEXT NOT NULL, flag INTEGER NOT NULL
    )`)
    db.insert(parents).values([
      { organisationId: 1, code: 'abc', name: 'Lower' },
      { organisationId: 1, code: 'XYZ', name: 'Upper' }
    ]).run()
    db.insert(children).values([
      { organisationId: 1, parentCode: 'ABC', flag: 1 },
      { organisationId: 1, parentCode: 'XYZ', flag: 1 }
    ]).run()
  })

  afterAll(() => client.close())

  const keyCounts: KeyCount[] = ['one key', 'two keys']

  function layerWithJoinDeclaredOn(cubeName: 'Parents' | 'Children', keyCount: KeyCount): SemanticLayerCompiler {
    const withOrganisation = keyCount === 'two keys'
    const parentCube: Cube = defineCube('Parents', {
      sql: ctx => ({ from: parents, where: eq(parents.organisationId, ctx.securityContext.organisationId as number) }),
      joins: cubeName === 'Parents'
        ? {
            Children: {
              targetCube: () => childCube,
              relationship: 'hasMany',
              on: [
                ...(withOrganisation ? [{ source: parents.organisationId, target: children.organisationId }] : []),
                { source: parents.code, target: children.parentCode }
              ]
            }
          }
        : {},
      dimensions: { name: { name: 'name', type: 'string', sql: parents.name } },
      measures: {}
    })
    const childCube: Cube = defineCube('Children', {
      sql: ctx => ({ from: children, where: eq(children.organisationId, ctx.securityContext.organisationId as number) }),
      joins: cubeName === 'Children'
        ? {
            Parents: {
              targetCube: () => parentCube,
              relationship: 'belongsTo',
              on: [
                ...(withOrganisation ? [{ source: children.organisationId, target: parents.organisationId }] : []),
                { source: children.parentCode, target: parents.code }
              ]
            }
          }
        : {},
      dimensions: { flag: { name: 'flag', type: 'number', sql: children.flag } },
      measures: { count: { name: 'count', type: 'count', sql: children.flag } }
    })
    const layer = new SemanticLayerCompiler({ drizzle: db, engineType: 'sqlite' })
    layer.registerCube(parentCube)
    layer.registerCube(childCube)
    return layer
  }

  async function parentNames(layer: SemanticLayerCompiler, filters: Filter[]): Promise<unknown[]> {
    const result = await layer.execute({ dimensions: ['Parents.name'], filters, order: { 'Parents.name': 'asc' } }, securityContext)
    return result.data.map(row => row['Parents.name'])
  }

  it('should match the children that the join matches in an or group over both cubes on composite keys', async () => {
    const layer = layerWithJoinDeclaredOn('Parents', 'two keys')
    const { data } = await layer.execute({
      dimensions: ['Parents.name'],
      measures: ['Children.count'],
      filters: [{ or: [{ member: 'Parents.name', operator: 'equals', values: ['Other'] }, flagged] }]
    }, securityContext)

    expect(data).toEqual([{ 'Parents.name': 'Lower', 'Children.count': 1 }, { 'Parents.name': 'Upper', 'Children.count': 1 }])
  })

  it.each(keyCounts)('should match the parents that the row-level join matches when the parent cube declares the join on %s', async keyCount => {
    const layer = layerWithJoinDeclaredOn('Parents', keyCount)
    const joined = await parentNames(layer, [onRowLevelJoin(flagged)])

    expect(joined).toEqual(['Lower', 'Upper'])
    expect(await parentNames(layer, [flagged])).toEqual(joined)
  })

  it.each(keyCounts)('should match the parents that the row-level join matches when the child cube declares the join on %s', async keyCount => {
    const layer = layerWithJoinDeclaredOn('Children', keyCount)
    const joined = await parentNames(layer, [onRowLevelJoin(flagged)])

    expect(joined).toEqual(['Upper'])
    expect(await parentNames(layer, [flagged])).toEqual(joined)
  })
})

/**
 * A measure cube that joins another cube on a key with another collation than
 * the primary cube's key. The row-level plan pre-aggregates the measure cube
 * and joins that cube on its rows, compared in the collation of its key.
 *
 * Topology:
 *   Owners (primary, BINARY code) ──hasMany──→ Records (measures, NOCASE code) ──belongsTo──→ Labels (BINARY code)
 *   Owners ──belongsTo or hasMany──→ Labels ──hasMany──→ Marks
 */
describe('Filters on cubes used only for filtering beside a measure cube joined on keys with different collations (SQLite)', () => {
  const owners = sqliteTable('collation_owners', {
    organisationId: integer('organisation_id').notNull(),
    code: text('code').notNull(),
    name: text('name').notNull()
  })
  const records = sqliteTable('collation_records', {
    organisationId: integer('organisation_id').notNull(),
    id: integer('id').notNull(),
    ownerCode: text('owner_code').notNull()
  })
  const labels = sqliteTable('collation_labels', {
    organisationId: integer('organisation_id').notNull(),
    code: text('code').notNull(),
    name: text('name').notNull(),
    flag: integer('flag').notNull()
  })
  const marks = sqliteTable('collation_marks', {
    organisationId: integer('organisation_id').notNull(),
    labelName: text('label_name').notNull(),
    flag: integer('flag').notNull()
  })
  const client = new Database(':memory:')
  const db = drizzle(client)
  const securityContext = { organisationId: 1 }
  const flagged: Filter = { member: 'Labels.flag', operator: 'equals', values: [1] }
  const marked: Filter = { member: 'Marks.flag', operator: 'equals', values: [1] }

  beforeAll(() => {
    client.exec(`CREATE TABLE collation_owners (
      organisation_id INTEGER NOT NULL, code TEXT NOT NULL, name TEXT NOT NULL
    )`)
    client.exec(`CREATE TABLE collation_records (
      organisation_id INTEGER NOT NULL, id INTEGER NOT NULL, owner_code TEXT COLLATE NOCASE NOT NULL
    )`)
    client.exec(`CREATE TABLE collation_labels (
      organisation_id INTEGER NOT NULL, code TEXT NOT NULL, name TEXT NOT NULL, flag INTEGER NOT NULL
    )`)
    client.exec(`CREATE TABLE collation_marks (
      organisation_id INTEGER NOT NULL, label_name TEXT NOT NULL, flag INTEGER NOT NULL
    )`)
    db.insert(owners).values({ organisationId: 1, code: 'A', name: 'Owner' }).run()
    db.insert(records).values({ organisationId: 1, id: 1, ownerCode: 'A' }).run()
    db.insert(labels).values({ organisationId: 1, code: 'a', name: 'Label', flag: 1 }).run()
    db.insert(marks).values({ organisationId: 1, labelName: 'Label', flag: 1 }).run()
  })

  afterAll(() => client.close())

  function layerWhere(options: { ownersJoinLabels?: 'belongsTo' | 'hasMany'; labelsComparedFirst?: boolean }): SemanticLayerCompiler {
    const ownerCube: Cube = defineCube('Owners', {
      sql: ctx => ({ from: owners, where: eq(owners.organisationId, ctx.securityContext.organisationId as number) }),
      joins: {
        Records: {
          targetCube: () => recordCube,
          relationship: 'hasMany',
          on: [{ source: owners.code, target: records.ownerCode }]
        },
        ...(options.ownersJoinLabels && {
          Labels: {
            targetCube: () => labelCube,
            relationship: options.ownersJoinLabels,
            on: [{ source: owners.code, target: labels.code }]
          }
        })
      },
      dimensions: { name: { name: 'name', type: 'string', sql: owners.name } },
      measures: {}
    })
    const recordCube: Cube = defineCube('Records', {
      sql: ctx => ({ from: records, where: eq(records.organisationId, ctx.securityContext.organisationId as number) }),
      joins: {
        Labels: {
          targetCube: () => labelCube,
          relationship: 'belongsTo',
          on: [{
            source: records.ownerCode,
            target: labels.code,
            ...(options.labelsComparedFirst && { as: (source, target) => sql`${target} = ${source}` })
          }]
        }
      },
      dimensions: { id: { name: 'id', type: 'number', sql: records.id, primaryKey: true } },
      measures: { count: { name: 'count', type: 'count', sql: records.id } }
    })
    const labelCube: Cube = defineCube('Labels', {
      sql: ctx => ({ from: labels, where: eq(labels.organisationId, ctx.securityContext.organisationId as number) }),
      joins: {
        Marks: {
          targetCube: () => markCube,
          relationship: 'hasMany',
          on: [{ source: labels.name, target: marks.labelName }]
        }
      },
      dimensions: {
        name: { name: 'name', type: 'string', sql: labels.name },
        flag: { name: 'flag', type: 'number', sql: labels.flag }
      },
      measures: {}
    })
    const markCube: Cube = defineCube('Marks', {
      sql: ctx => ({ from: marks, where: eq(marks.organisationId, ctx.securityContext.organisationId as number) }),
      dimensions: { flag: { name: 'flag', type: 'number', sql: marks.flag } },
      measures: {}
    })
    const layer = new SemanticLayerCompiler({ drizzle: db, engineType: 'sqlite' })
    for (const cube of [ownerCube, recordCube, labelCube, markCube]) {
      layer.registerCube(cube)
    }
    return layer
  }

  async function recordCounts(layer: SemanticLayerCompiler, dimensions: string[], filters: Filter[]): Promise<unknown[][]> {
    const query: SemanticQuery = { measures: ['Records.count'], dimensions, filters }
    const result = await layer.execute(query, securityContext)
    return result.data.map(row => [...dimensions.map(dimension => row[dimension]), Number(row['Records.count'])])
  }

  it('should join a grouping cube on the measure cube rows, compared in the collation of the measure cube key', async () => {
    const layer = layerWhere({ ownersJoinLabels: 'belongsTo' })
    const joined = await recordCounts(layer, ['Owners.name', 'Labels.name'], [onRowLevelJoin(marked)])

    expect(joined).toEqual([['Owner', 'Label', 1]])
    expect(await recordCounts(layer, ['Owners.name', 'Labels.name'], [marked])).toEqual(joined)
  })

  it('should test the filter cube from the measure cube, compared in the collation of the measure cube key', async () => {
    const layer = layerWhere({ ownersJoinLabels: 'hasMany' })
    const joined = await recordCounts(layer, ['Owners.name'], [onRowLevelJoin(flagged)])

    expect(joined).toEqual([['Owner', 1]])
    expect(await recordCounts(layer, ['Owners.name'], [flagged])).toEqual(joined)
  })

  it('should compare grouping cube rows with the custom comparator that the measure cube joins it with', async () => {
    const layer = layerWhere({ labelsComparedFirst: true })
    const joined = await recordCounts(layer, ['Owners.name', 'Labels.name'], [onRowLevelJoin(marked)])

    // The comparator puts the label's case-sensitive code first, so 'a' does not match 'A'
    expect(joined).toEqual([])
    expect(await recordCounts(layer, ['Owners.name', 'Labels.name'], [marked])).toEqual(joined)
  })

  it('should compare filter cube rows with the custom comparator that the measure cube joins it with', async () => {
    const layer = layerWhere({ ownersJoinLabels: 'hasMany', labelsComparedFirst: true })
    const joined = await recordCounts(layer, ['Owners.name'], [onRowLevelJoin(flagged)])

    // The comparator puts the label's case-sensitive code first, so 'a' does not match 'A'
    expect(joined).toEqual([])
    expect(await recordCounts(layer, ['Owners.name'], [flagged])).toEqual(joined)
  })
})
