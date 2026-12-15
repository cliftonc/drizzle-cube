import Database from 'better-sqlite3'
import { eq, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { describe, expect, it } from 'vitest'
import { SemanticLayerCompiler } from '../src/server/compiler'
import { defineCube } from '../src/server/cube-utils'

describe('mixed measures through repeated lookups', () => {
  const visits = sqliteTable('visits', {
    id: integer().primaryKey(), party: integer(), tag: integer(), day: integer({ mode: 'timestamp' }), label: text()
  })
  const parties = sqliteTable('parties', { id: integer().primaryKey(), branch: integer(), code: integer(), day: integer({ mode: 'timestamp' }) })
  const branches = sqliteTable('branches', { id: integer().primaryKey() })
  const docs = sqliteTable('docs', { id: integer().primaryKey(), owner: integer(), amount: integer(), code: integer(), label: text() })
  const measures = ['Visits.count', 'Documents.owner', 'Documents.amount']
  const by = (member: string) => ({ measures, dimensions: [member], order: { [member]: 'asc' as const } })
  const row = (count: number, documents: number, amount: number) =>
    ({ 'Visits.count': count, 'Documents.owner': documents, 'Documents.amount': amount })

  const helpers = sqliteTable('helpers', { id: integer().primaryKey(), doc: integer() })
  type Path = 'time' | 'direct' | 'extra' | 'reverse' | 'code' | 'nocase' | 'lookup' | 'duplicate'
  async function check(path: Path, test: (layer: SemanticLayerCompiler, db: Database.Database) => Promise<void>) {
    const db = new Database(':memory:')
    try {
      db.exec(`
        CREATE TABLE visits(id INTEGER PRIMARY KEY, party INTEGER, tag INTEGER, day INTEGER, label TEXT COLLATE NOCASE);
        CREATE TABLE parties(id INTEGER PRIMARY KEY, branch INTEGER, code INTEGER COLLATE NOCASE, day INTEGER);
        CREATE TABLE branches(id INTEGER PRIMARY KEY);
        CREATE TABLE docs(id INTEGER PRIMARY KEY, owner INTEGER, amount INTEGER, code INTEGER COLLATE ${path === 'nocase' ? 'NOCASE' : 'BINARY'}, label TEXT COLLATE NOCASE);
        CREATE TABLE helpers(id INTEGER PRIMARY KEY, doc INTEGER);
        INSERT INTO helpers VALUES(101,101),(102,102),(103,103),(104,101);
        INSERT INTO visits VALUES(1,10,1,0,'X'),(2,10,2,86400,'x'),(3,20,1,0,'Z');
        INSERT INTO parties VALUES(10,1,'A',10),(20,2,'B',20);
        INSERT INTO branches VALUES(1),(2);
        INSERT INTO docs VALUES(101,10,5,'A','a'),(102,10,0,'a',NULL),(103,20,5,'B','B');
      `)
      const layer = new SemanticLayerCompiler({ drizzle: drizzle(db), engineType: 'sqlite' })
      layer.registerCube(defineCube('Visits', {
        sql: () => ({ from: visits, where: sql`true` }),
        dimensions: {
          party: { name: 'party', type: 'number', sql: visits.party },
          tag: { name: 'tag', type: 'number', sql: visits.tag },
          day: { name: 'day', type: 'time', sql: visits.day }
        },
        measures: {
          count: { name: 'count', type: 'count', sql: visits.id },
          labels: { name: 'labels', type: 'countDistinct', sql: visits.label },
          first: { name: 'first', type: 'min', sql: visits.label },
          last: { name: 'last', type: 'max', sql: visits.label }
        },
        joins: path === 'reverse' ? {} : { party: { targetCube: 'Parties', relationship: 'belongsTo',
          on: [{ source: visits.party, target: parties.id }] } }
      }))
      layer.registerCube(defineCube('Parties', {
        sql: () => ({ from: parties, where: sql`true` }),
        dimensions: {
          id: { name: 'id', type: 'number', sql: parties.id },
          day: { name: 'day', type: 'time', sql: parties.day },
          code: { name: 'code', type: 'number', sql: parties.code },
          category: { name: 'category', type: 'number', sql: sql`${parties.id} % ${10}` }
        },
        measures: { count: { name: 'count', type: 'count', sql: parties.id } },
        joins: path === 'time' ? {
          docs: { targetCube: 'Documents', relationship: 'belongsTo', on: [{ source: parties.day, target: docs.owner }] }
        } : path === 'extra' ? { branch: { targetCube: 'Branches', relationship: 'belongsTo',
          on: [{ source: parties.branch, target: branches.id }] } } : {
          ...(path === 'reverse' && { visits: { targetCube: 'Visits', relationship: 'hasMany' as const,
            on: [{ source: parties.id, target: visits.party }] } }),
          docs: { targetCube: 'Documents', relationship: 'hasMany', on: path === 'code' || path === 'nocase'
            ? [{ source: parties.code, target: docs.code }] : [{ source: parties.id, target: docs.owner }] }
        }
      }))
      if (path === 'extra') {
        db.exec('UPDATE docs SET owner = owner / 10')
        layer.registerCube(defineCube('Branches', {
          sql: () => ({ from: branches, where: sql`true` }), dimensions: {}, measures: {},
          joins: { docs: { targetCube: 'Documents', relationship: 'hasMany', on: [{ source: branches.id, target: docs.owner }] } }
        }))
      }
      layer.registerCube(defineCube('Documents', {
        sql: () => ({
          from: docs, where: sql`true`,
          joins: path === 'lookup' || path === 'duplicate'
            ? [{ type: 'left', table: helpers, on: eq(docs.id, path === 'lookup' ? helpers.id : helpers.doc) }] : []
        }),
        dimensions: {
          correlated: { name: 'correlated', type: 'number', sql: sql`(select ${docs.id})`, correlatesOn: docs.id },
          Owner: { name: 'Owner', type: 'number', sql: docs.owner },
          value: { name: 'value', type: 'number', sql: docs.amount }
        },
        measures: {
          owner: { name: 'owner', type: 'count', sql: docs.id },
          codes: { name: 'codes', type: 'countDistinct', sql: docs.code },
          minId: { name: 'minId', type: 'min', sql: docs.id },
          first: { name: 'first', type: 'min', sql: docs.label },
          last: { name: 'last', type: 'max', sql: docs.label },
          ids: { name: 'ids', type: 'countDistinct', sql: docs.id },
          average: { name: 'average', type: 'avg', sql: docs.amount },
          amount: { name: 'amount', type: 'sum', sql: docs.amount },
          all: { name: 'all', type: 'count', sql: sql`*` },
          net: { name: 'net', type: 'sum', sql: sql`distinct ${docs.amount}` },
          unique: { name: 'unique', type: 'count', sql: sql`distinct ${docs.amount}` }
        }
      }))
      await test(layer, db)
    } finally {
      db.close()
    }
  }

  it.each(['direct', 'reverse', 'extra', 'code'] as const)('counts each contribution once (%s)', path =>
    check(path, async (layer, db) => {
      expect.soft((await layer.execute({ measures }, {})).data).toEqual([row(3, 3, 10)])
      expect.soft((await layer.execute(by('Visits.party'), {})).data).toEqual([
        { 'Visits.party': 10, ...row(2, 2, 5) }, { 'Visits.party': 20, ...row(1, 1, 5) }
      ])
      expect.soft((await layer.execute(by('Visits.tag'), {})).data).toEqual([
        { 'Visits.tag': 1, ...row(2, 3, 10) }, { 'Visits.tag': 2, ...row(1, 2, 5) }
      ])
      expect.soft((await layer.execute(by('Parties.category'), {})).data).toEqual([
        { 'Parties.category': 0, ...row(3, 3, 10) }
      ])
      const monthly = await layer.execute({ measures, timeDimensions: [{ dimension: 'Visits.day', granularity: 'month' }] }, {})
      expect.soft(monthly.data).toMatchObject([row(3, 3, 10)])
      db.exec('UPDATE docs SET amount = 1 WHERE id = 102')
      expect.soft((await layer.execute({ measures }, {})).data).toEqual([row(3, 3, 11)])
    }))

  it.each(['code', 'nocase'] as const)('keeps DISTINCT collation on both sides (%s)', path =>
    check(path, async layer => {
      const counts = ['Visits.labels', 'Documents.codes']
      const expected = { 'Visits.labels': 2, 'Documents.codes': path === 'code' ? 3 : 2 }
      expect.soft((await layer.execute({ measures: counts }, {})).data).toEqual([expected])
      expect((await layer.execute({ measures: counts, dimensions: ['Parties.category'] }, {})).data)
        .toEqual([{ 'Parties.category': 0, ...expected }])
    }))

  it('keeps the primary MIN and MAX collation while deduplicating sums', () => check('code', async (layer, db) => {
    db.exec("UPDATE visits SET label = CASE id WHEN 1 THEN 'a' WHEN 2 THEN 'B' END")
    const measures = ['Visits.first', 'Visits.last', 'Documents.amount']
    const expected = { 'Visits.first': 'a', 'Visits.last': 'B', 'Documents.amount': 10 }
    expect.soft((await layer.execute({ measures }, {})).data).toEqual([expected])
    expect((await layer.execute({ measures, dimensions: ['Parties.category'] }, {})).data)
      .toEqual([{ 'Parties.category': 0, ...expected }])
  }))

  it('keeps integer timestamps but refuses to merge NOCASE extrema by time', () => check('time', async (layer, db) => {
    const measures = ['Visits.count', 'Parties.count', 'Documents.amount']
    expect((await layer.execute({ measures }, {})).data).toEqual([
      { 'Visits.count': 3, 'Parties.count': 2, 'Documents.amount': 10 }
    ])
    expect(db.prepare('SELECT MIN(label), MAX(label) FROM docs').raw().get()).toEqual(['a', 'B'])
    await expect(layer.execute({ measures: [...measures, 'Documents.first', 'Documents.last'] }, {}))
      .rejects.toMatchObject({ reasons: [{ code: 'server.errors.mixedAggregateGrain' }] })
  }))

  it('refuses to compare SQLite child extrema after losing the declared collation', () => check('direct', async (layer, db) => {
    expect(db.prepare('SELECT MIN(label), MAX(label) FROM docs').raw().get()).toEqual(['a', 'B'])
    const measures = ['Visits.count', 'Documents.amount', 'Documents.first', 'Documents.last']
    for (const dimensions of [[], ['Parties.category']]) {
      await expect.soft(layer.execute({ measures, dimensions }, {}))
        .rejects.toMatchObject({ reasons: [{ code: 'server.errors.mixedAggregateGrain' }] })
    }
  }))

  it('refuses a helper join that can multiply documents before aggregation', () => check('duplicate', async layer => {
    for (const member of ['Documents.owner', 'Documents.amount', 'Documents.all']) {
      await expect.soft(layer.execute({ measures: ['Visits.count', member] }, {})).rejects.toMatchObject({
        reasons: [{ code: 'server.errors.mixedAggregateGrain', members: [member] }]
      })
    }
  }))

  it('retains one-to-one document lookups', () => check('lookup', async layer => {
    expect((await layer.execute({ measures }, {})).data).toEqual([row(3, 3, 10)])
  }))

  it('reads a non-additive subtotal only at its complete parent key', () => check('direct', async layer => {
    const totals = ['Visits.count', 'Documents.average', 'Documents.ids', 'Documents.net']
    for (const dimensions of [['Parties.category'], ['Parties.id', 'Documents.value']]) {
      await expect(layer.execute({ measures: totals, dimensions }, {})).rejects.toMatchObject({
        reasons: [{ code: 'server.errors.mixedAggregateGrain' }]
      })
    }
    expect((await layer.execute({ ...by('Parties.id'), measures: totals }, {})).data).toEqual([
      { 'Parties.id': 10, 'Visits.count': 2, 'Documents.average': 2.5, 'Documents.ids': 2, 'Documents.net': 5 },
      { 'Parties.id': 20, 'Visits.count': 1, 'Documents.average': 5, 'Documents.ids': 1, 'Documents.net': 5 }
    ])
  }))

  it('does not assume a case-insensitive lookup fixes one binary subtotal', () => check('code', async layer => {
    await expect(layer.execute({ measures: ['Visits.count', 'Documents.average'], dimensions: ['Parties.code'] }, {}))
      .rejects.toMatchObject({ reasons: [{ code: 'server.errors.mixedAggregateGrain' }] })
  }))

  it('accepts count(*) and refuses non-additive SQL arguments', () => check('direct', async layer => {
    expect((await layer.execute({ measures: ['Visits.count', 'Documents.all'] }, {})).data)
      .toEqual([{ 'Visits.count': 3, 'Documents.all': 3 }])
    for (const member of ['Documents.net', 'Documents.unique']) {
      await expect.soft(layer.execute({ measures: ['Visits.count', member] }, {})).rejects.toMatchObject({
        reasons: [{ code: 'server.errors.mixedAggregateGrain', members: [member] }]
      })
    }
  }))

  it.each(['direct', 'reverse'] as const)('counts a child once in each group without a primary measure (%s)', path => check(path, async (layer, db) => {
    db.exec('INSERT INTO visits VALUES (4,10,1,0,NULL)')
    const amounts = async (member: string) => (await layer.execute({
      ...by(member), measures: ['Documents.amount']
    }, {})).data.map(row => row['Documents.amount'])
    expect.soft(await amounts('Visits.tag')).toEqual([10, 5])
    expect.soft(await amounts('Visits.party')).toEqual([5, 5])
    // Change one record without changing its eligibility or groups.
    db.exec('UPDATE docs SET amount = 1 WHERE id = 102')
    expect.soft(await amounts('Visits.tag')).toEqual([11, 6])
    expect.soft(await amounts('Visits.party')).toEqual([6, 5])
    expect((await layer.execute({
      measures: ['Documents.owner'], timeDimensions: [{ dimension: 'Visits.day', granularity: 'month' }]
    }, {})).data).toMatchObject([{ 'Documents.owner': 3 }])
  }))

  it.each(['Documents.correlated', 'Documents.Owner'])('refuses an unavailable or ambiguous CTE group %s', dimension =>
    check('direct', async layer => {
      await expect(layer.dryRun(by(dimension), {})).rejects.toMatchObject({
        reasons: [{ code: 'server.errors.mixedAggregateGrain' }]
      })
    }))

  it('does not test HAVING against copies introduced by a case-insensitive lookup', () => check('code', async layer => {
    await expect(layer.execute({
      measures: ['Visits.count', 'Documents.minId'], filters: [{ member: 'Visits.count', operator: 'gt', values: [3] }]
    }, {})).rejects.toMatchObject({ reasons: [{ code: 'server.errors.mixedAggregateGrain' }] })
  }))
})
