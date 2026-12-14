import Database from 'better-sqlite3'
import { and, eq, gt, isNotNull, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { integer, primaryKey, sqliteTable } from 'drizzle-orm/sqlite-core'
import { expect, it } from 'vitest'
import { SemanticLayerCompiler } from '../src/server/compiler'
import { defineCube } from '../src/server/cube-utils'
import { LogicalPlanBuilder, LogicalPlanner } from '../src/server/logical-plan'
import { testCastHelpers } from './helpers/query-context'
import type { SemanticQuery } from '../src/server/types'

function partyReporting(database: Database.Database, parentName = 'parties', helperAlias?: string) {
  const tags = sqliteTable('tags', { id: integer().primaryKey(), workspace: integer() })
  const assignments = sqliteTable('assignments', {
    party: integer().notNull(), tag: integer().notNull(), workspace: integer()
  }, table => [primaryKey({ columns: [table.party, table.tag] })])
  const parties = sqliteTable(parentName, { id: integer().primaryKey(), workspace: integer(), active: integer() })
  const documents = sqliteTable('documents', { id: integer().primaryKey(), party: integer(), workspace: integer() })
  const primaryRecords = defineCube('PrimaryRecords', {
    sql: ctx => ({ from: parties, where: and(eq(parties.workspace, Number(ctx.securityContext.workspace ?? 1)), eq(parties.active, 1))! }),
    dimensions: { id: { name: 'id', type: 'number', primaryKey: true, sql: parties.id } },
    measures: { count: { name: 'count', type: 'count', sql: parties.id } },
    joins: { documents: { targetCube: 'Documents', relationship: 'hasMany',
      on: [{ source: parties.id, target: documents.party }] } }
  })
  const documentCube = defineCube('Documents', {
    sql: ctx => ({ from: documents, where: eq(documents.workspace, Number(ctx.securityContext.workspace ?? 1)) }),
    dimensions: { id: { name: 'id', type: 'number', primaryKey: true, sql: documents.id } },
    measures: {
      count: { name: 'count', type: 'count', sql: documents.id },
      recent: { name: 'recent', type: 'count', sql: documents.id, filters: [() => gt(documents.id, 100)] },
      parties: { name: 'parties', type: 'countDistinct', sql: documents.party },
      unique: { name: 'unique', type: 'countDistinct', sql: documents.id },
      approx: { name: 'approx', type: 'countDistinctApprox', sql: documents.id },
      custom: { name: 'custom', type: 'number', sql: sql`count(${documents.id})` },
      first: { name: 'first', type: 'min', sql: documents.id },
      last: { name: 'last', type: 'max', sql: documents.id }
    },
    joins: { party: { targetCube: primaryRecords, relationship: 'belongsTo',
      on: [{ source: documents.party, target: parties.id }] } }
  })
  const helper = helperAlias && drizzle(database).select({
    workspace: sql`1`.as('workspace'), active: sql`1`.as('active')
  }).from(tags).limit(1).as(helperAlias)
  const partyTags = defineCube('PartyTags', {
    sql: ctx => ({
      from: tags, where: eq(tags.workspace, Number(ctx.securityContext.workspace ?? 1)),
      joins: [
        { table: assignments, type: 'left',
          on: and(eq(assignments.tag, tags.id), eq(assignments.workspace, tags.workspace))! },
        ...(helper ? [{ table: helper, type: 'left' as const, on: sql`true` }] : [])
      ]
    }),
    dimensions: {
      tagId: { name: 'tagId', type: 'number', sql: tags.id },
      id: { name: 'id', type: 'string', primaryKey: true, sql: sql`${tags.id} || ':' || coalesce(${assignments.party}, '')` }
    },
    measures: {
      count: { name: 'count', type: 'count', sql: assignments.party, filters: [() => isNotNull(assignments.party)] },
      partyCount: { name: 'partyCount', type: 'countDistinct', sql: assignments.party }
    },
    joins: { party: { targetCube: primaryRecords, relationship: 'belongsTo', on: [
      { source: assignments.party, target: parties.id }, { source: tags.workspace, target: parties.workspace }
    ] } }
  })
  database.exec(`
    CREATE TABLE tags (id INTEGER PRIMARY KEY, workspace INTEGER);
    CREATE TABLE ${parentName} (id INTEGER PRIMARY KEY, workspace INTEGER, active INTEGER DEFAULT 1);
    CREATE TABLE assignments (party INTEGER NOT NULL, tag INTEGER NOT NULL, workspace INTEGER, PRIMARY KEY (party, tag));
    CREATE TABLE documents (id INTEGER PRIMARY KEY, party INTEGER, workspace INTEGER);
    INSERT INTO tags VALUES (10, 1), (20, 1);
    INSERT INTO ${parentName} (id, workspace) VALUES (1, 1), (2, 1);
    INSERT INTO assignments VALUES (1, 10, 1), (1, 20, 1), (2, 10, 1);
    INSERT INTO documents VALUES (100, 1, 1), (101, 1, 1), (102, 2, 1), (103, 1, 2);
  `)
  const layer = new SemanticLayerCompiler({ drizzle: drizzle(database), engineType: 'sqlite' })
  for (const cube of [partyTags, primaryRecords, documentCube]) layer.registerCube(cube)
  return { layer, partyTags, primaryRecords, documentCube, tags, assignments, parties }
}

it.each([
  { measures: ['PrimaryRecords.count'], expected: { 'PrimaryRecords.count': 3 } },
  { measures: ['PartyTags.partyCount'], expected: { 'PartyTags.partyCount': 2 } },
  { measures: ['PrimaryRecords.count', 'PartyTags.partyCount'], expected: { 'PrimaryRecords.count': 3, 'PartyTags.partyCount': 2 } },
  { measures: ['PartyTags.partyCount', 'PrimaryRecords.count'], expected: { 'PartyTags.partyCount': 2, 'PrimaryRecords.count': 3 } }
])('counts all active parties including the untagged party ($measures)', async ({ measures, expected }) => {
  const database = new Database(':memory:')
  try {
    const { layer } = partyReporting(database)
    database.exec('INSERT INTO parties VALUES (3, 1, 1), (4, 1, 0), (5, 2, 1)')
    expect((await layer.execute({ measures }, {})).data).toEqual([expected])
  } finally {
    database.close()
  }
})

it.each([
  { parent: 'parties', helper: 'parties', refuse: true },
  { parent: 'parties', helper: 'PARTIES', refuse: true },
  { parent: 'parties', helper: 'other', refuse: false },
  { parent: 'fka_group_1', helper: undefined, refuse: false },
  { parent: 'fka_group_2', helper: undefined, refuse: false }
])('keeps scalar merge names local (parent $parent, helper $helper)', async ({ parent, helper, refuse }) => {
  const database = new Database(':memory:')
  try {
    const { layer } = partyReporting(database, parent, helper)
    // If the helper hides the parent, the inactive party gets counted too.
    database.exec(`INSERT INTO ${parent} VALUES (3, 1, 1), (4, 1, 0); INSERT INTO assignments VALUES (4, 10, 1)`)
    const measures = ['PrimaryRecords.count', 'PartyTags.partyCount']
    for (const order of [measures, [...measures].reverse()]) {
      const result = layer.execute({ measures: order }, {})
      if (refuse) {
        await expect.soft(result).rejects.toMatchObject({ reasons: [{ code: 'server.errors.mixedAggregateGrain' }] })
      } else {
        expect((await result).data).toEqual([{ 'PrimaryRecords.count': 3, 'PartyTags.partyCount': 2 }])
      }
    }
  } finally {
    database.close()
  }
})

it('applies the same grain check and decision trace through the public planner', () => {
  const builder = new LogicalPlanBuilder(new LogicalPlanner(), 'sqlite')
  const query = { measures: ['PrimaryRecords.count', 'PartyTags.partyCount'] }
  for (const alias of ['other', 'parties']) {
    const database = new Database(':memory:')
    try {
      const { layer } = partyReporting(database, 'parties', alias)
      const cubes = layer.getAllCubesMap({})
      const context = { db: drizzle(database), securityContext: {}, ...testCastHelpers('sqlite') }
      if (alias === 'parties') {
        expect(() => builder.plan(cubes, query, context)).toThrow(/cannot preserve aggregate totals/i)
      } else {
        expect(builder.plan(cubes, query, context).source.type).toBe('fullKeyAggregate')
        const filtered = { ...query, filters: [{ member: 'PartyTags.tagId', operator: 'equals' as const, values: [20] }] }
        const removeFilter = builder.planWithAnalysis(cubes, filtered, context, plan => ({
          plan: { ...plan, filters: [] }, query
        }))
        expect(removeFilter.plan.source.type).toBe('fullKeyAggregate')
        expect(removeFilter.analysis.querySummary.cteCount).toBe(0)
        expect(layer.analyzeQuery(query, {}).querySummary).toMatchObject({
          cteCount: 0, hasPreAggregation: false, measureStrategy: 'multiFactMerge'
        })
      }
    } finally {
      database.close()
    }
  }
})

it('keeps the population separate from eligible assignments only for unfiltered totals', async () => {
  const database = new Database(':memory:')
  try {
    const { layer } = partyReporting(database)
    const measures = ['PrimaryRecords.count', 'PartyTags.partyCount']
    const totals = (all: number, tagged: number) => [{ 'PrimaryRecords.count': all, 'PartyTags.partyCount': tagged }]
    database.exec(`
      INSERT INTO parties VALUES (3, 1, 1), (4, 1, 0), (5, 2, 1);
      INSERT INTO assignments VALUES (3, 10, 2), (4, 10, 1), (5, 10, 1), (6, 10, 1);
    `)
    expect((await layer.execute({ measures }, {})).data).toEqual(totals(3, 2))
    expect((await layer.execute({ measures, dimensions: ['PrimaryRecords.id'], order: { 'PrimaryRecords.id': 'asc' } }, {})).data)
      .toEqual([1, 2].map(id => ({ 'PrimaryRecords.id': id, ...totals(1, 1)[0] })))
    await expect(layer.execute({
      measures, filters: [{ member: 'PartyTags.tagId', operator: 'equals', values: [20] }]
    }, {})).rejects.toMatchObject({ reasons: [{ code: 'server.errors.mixedAggregateGrain' }] })
    database.exec('DELETE FROM assignments')
    expect((await layer.execute({ measures }, {})).data).toEqual(totals(3, 0))
    database.exec('DELETE FROM parties')
    expect((await layer.execute({ measures }, {})).data).toEqual(totals(0, 0))
  } finally {
    database.close()
  }
})

it('isolates the document rollup when the same compiler changes workspace', async () => {
  const database = new Database(':memory:')
  try {
    const { layer } = partyReporting(database)
    database.exec(`
      INSERT INTO tags VALUES (30, 2);
      INSERT INTO parties VALUES (4, 2, 1);
      INSERT INTO assignments VALUES (4, 30, 2);
      INSERT INTO documents VALUES (201, 4, 2), (202, 4, 1), (203, 1, 2);
    `)
    const measures = ['PartyTags.count', 'PartyTags.partyCount', 'Documents.count']
    for (const [workspace, rows, tagged] of [[1, 3, 2], [2, 1, 1], [1, 3, 2]]) {
      expect((await layer.execute({ measures }, { workspace })).data).toEqual([{
        'PartyTags.count': rows, 'PartyTags.partyCount': tagged, 'Documents.count': rows
      }])
    }
  } finally {
    database.close()
  }
})

it('counts documents once per party while retaining every tag assignment', async () => {
  const database = new Database(':memory:')
  try {
    const { layer, partyTags, primaryRecords, documentCube, tags, assignments, parties } = partyReporting(database)
    const measures = ['PartyTags.count', 'PartyTags.partyCount', 'Documents.count']
    expect((await layer.execute({ measures: ['Documents.count'] }, {})).data).toEqual([{ 'Documents.count': 3 }])
    expect((await layer.execute({ measures, dimensions: ['PrimaryRecords.id'], order: { 'PrimaryRecords.id': 'asc' } }, {})).data)
      .toEqual([
        { 'PrimaryRecords.id': 1, 'PartyTags.count': 2, 'PartyTags.partyCount': 1, 'Documents.count': 2 },
        { 'PrimaryRecords.id': 2, 'PartyTags.count': 1, 'PartyTags.partyCount': 1, 'Documents.count': 1 }
      ])
    const totals = (assignments: number, parties: number, documents: number) => [{
      'PartyTags.count': assignments, 'PartyTags.partyCount': parties, 'Documents.count': documents
    }]
    expect((await layer.execute({ measures }, {})).data).toEqual(totals(3, 2, 3))
    const reversed = new SemanticLayerCompiler({ drizzle: drizzle(database), engineType: 'sqlite' })
    reversed.registerCube({ ...partyTags, joins: {} })
    reversed.registerCube({ ...primaryRecords, joins: {
      ...primaryRecords.joins,
      tags: { targetCube: 'PartyTags', relationship: 'hasMany', on: [
        { source: parties.id, target: assignments.party }, { source: parties.workspace, target: tags.workspace }
      ] }
    } })
    reversed.registerCube(documentCube)
    expect((await reversed.execute({ measures }, {})).data).toEqual(totals(3, 2, 3))
    const forTag = (id: number) => layer.execute({
      measures, filters: [{ member: 'PartyTags.tagId', operator: 'equals', values: [id] }]
    }, {})
    expect((await forTag(20)).data).toEqual(totals(1, 1, 2))
    expect((await forTag(99)).data).toEqual(totals(0, 0, 0))
    expect((await layer.execute({
      measures, filters: [{ member: 'Documents.id', operator: 'gt', values: [101] }]
    }, {})).data).toEqual(totals(3, 2, 1))

    // Equal nonzero subtotals belong to different records. The third party
    // contributes an assignment even though the document join has no match.
    database.exec(`
      INSERT INTO documents VALUES (104, 2, 1);
      INSERT INTO parties VALUES (3, 1, 1);
      INSERT INTO assignments VALUES (3, 10, 1);
    `)
    expect((await layer.execute({ measures: [...measures, 'Documents.recent'] }, {})).data)
      .toEqual([{ ...totals(4, 3, 4)[0], 'Documents.recent': 3 }])
    const unsafe = { reasons: [{ code: 'server.errors.mixedAggregateGrain', members: ['Documents.count'] }] }
    const having: SemanticQuery = { measures, filters: [{ member: 'Documents.count', operator: 'gt', values: [1] }] }
    await expect(layer.execute(having, {})).rejects.toMatchObject(unsafe)
    await expect(layer.dryRun(having, {})).rejects.toMatchObject(unsafe)
    await expect(layer.execute({ measures, filters: [{ or: [
      { member: 'PartyTags.tagId', operator: 'equals', values: [20] },
      { member: 'Documents.id', operator: 'gt', values: [101] }
    ] }] }, {})).rejects.toMatchObject(unsafe)
    const nonUnique = new SemanticLayerCompiler({ drizzle: drizzle(database), engineType: 'sqlite' })
    nonUnique.registerCube({
      ...partyTags,
      joins: { party: { targetCube: primaryRecords, relationship: 'belongsTo',
        on: [{ source: tags.workspace, target: parties.workspace }] } }
    })
    nonUnique.registerCube(primaryRecords)
    nonUnique.registerCube(documentCube)
    await expect(nonUnique.execute({ measures }, {})).rejects.toMatchObject(unsafe)
    expect((await layer.execute({ measures: ['PartyTags.count', 'Documents.parties'] }, {})).data)
      .toEqual([{ 'PartyTags.count': 4, 'Documents.parties': 2 }])
    for (const member of ['Documents.unique', 'Documents.approx', 'Documents.custom']) {
      await expect(layer.execute({ measures: ['PartyTags.count', member] }, {})).rejects.toMatchObject({
        reasons: [{ code: 'server.errors.mixedAggregateGrain', members: [member] }]
      })
    }
    expect((await layer.execute({ measures: ['PartyTags.count', 'Documents.first', 'Documents.last'] }, {})).data)
      .toEqual([{ 'PartyTags.count': 4, 'Documents.first': 100, 'Documents.last': 104 }])
  } finally {
    database.close()
  }
})
