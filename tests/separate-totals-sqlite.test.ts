import Database from 'better-sqlite3'
import { aliasedTable, and, eq, gt, lt, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { SemanticLayerCompiler } from '../src/server/compiler'
import { defineCube } from '../src/server/cube-utils'
import type { CubeJoin, Filter, QueryContext, SemanticQuery } from '../src/server/types'
import { getTestDatabaseType } from './helpers/test-database'

const branches = sqliteTable('branches', { id: text().primaryKey(), org: integer(), budget: integer() })
const badges = sqliteTable('badges', { id: text().primaryKey(), org: integer() })
const awards = sqliteTable('awards', { badge: text(), member: text(), org: integer() })
const cards = sqliteTable('cards', { id: text().primaryKey(), member: text(), credit: integer() })
const clubs = sqliteTable('clubs', { id: text().primaryKey(), org: integer(), fee: integer(), chair: text() })
const shelves = sqliteTable('shelves', { id: text().primaryKey(), size: integer() })
const loans = sqliteTable('loans', {
  id: text().primaryKey(), org: integer(), member: text(), kind: text(), days: integer(), shelf: text()
})

interface LibraryOptions {
  requireLoan?: true | 'onlyJoin'
  secureMemberships?: boolean
  sharedMembers?: boolean
  membersTable?: string
  membersAlias?: string
  membershipsTable?: string
  /** The name of the dimension for a member's key. */
  memberKey?: string
  /** How the member of a loan is compared. */
  loanJoin?: CubeJoin['on'][number]['as']
  /** Leaves out members without a card, with a join inside the cube. */
  onlyCardHolders?: boolean
  /** Clubs also have a member who chairs them, a second path to a member. */
  clubChair?: boolean
  /** A loan can name a club by kind, independently of its borrower's memberships. */
  clubByKind?: boolean
  /** A shelf has many loans and a borrower can hold several cards. */
  shelfLoans?: boolean
  /** Members have a two-part key, with one part declared as a function. */
  twoPartKey?: boolean
  /** Joins are declared only from a branch to its members and from them to their loans. */
  oneWay?: boolean
}

/** A library: branches have members, who borrow items from a shelf, earn badges, join clubs and can have a card. */
function registerLibrary(layer: SemanticLayerCompiler, options: LibraryOptions = {}) {
  const memberships = sqliteTable(options.membershipsTable ?? 'memberships', { club: text(), member: text(), org: integer() })
  const membersTable = sqliteTable(options.membersTable ?? 'members', {
    id: text().primaryKey(), org: integer(), branch: text(), dues: integer()
  })
  const members = options.membersAlias ? aliasedTable(membersTable, options.membersAlias) : membersTable
  const org = (ctx: QueryContext) => Number(ctx.securityContext.org)
  layer.registerCube(defineCube('Branches', {
    sql: ctx => ({ from: branches, where: eq(branches.org, org(ctx)) }),
    dimensions: {
      id: { name: 'id', type: 'string', sql: branches.id, primaryKey: true },
      size: { name: 'size', type: 'number', sql: branches.budget }
    },
    measures: {
      count: { name: 'count', type: 'countDistinct', sql: branches.id },
      budget: { name: 'budget', type: 'sum', sql: branches.budget },
      avgBudget: { name: 'avgBudget', type: 'avg', sql: branches.budget },
      lowest: { name: 'lowest', type: 'min', sql: branches.budget }
    },
    joins: { Members: { targetCube: 'Members', relationship: 'hasMany', on: [{ source: branches.id, target: members.branch }] } }
  }))
  const memberLoans: CubeJoin = {
    targetCube: 'Loans', relationship: 'hasMany', sqlJoinType: options.requireLoan ? 'inner' : undefined,
    on: [{ source: members.id, target: loans.member, as: options.loanJoin }]
  }
  layer.registerCube(defineCube('Members', {
    sql: ctx => ({
      from: members,
      where: options.sharedMembers ? sql`${members.org} = ${org(ctx)} or ${members.org} is null` : eq(members.org, org(ctx)),
      joins: options.onlyCardHolders ? [{ table: cards, type: 'inner', on: eq(cards.member, members.id) }] : undefined
    }),
    dimensions: {
      [options.memberKey ?? 'id']: { name: 'id', type: 'string', sql: options.twoPartKey ? () => members.id : members.id, primaryKey: true },
      branch: { name: 'branch', type: 'string', sql: members.branch, primaryKey: options.twoPartKey }
    },
    measures: {
      count: { name: 'count', type: 'count', sql: members.id },
      Dues: { name: 'Dues', type: 'count', sql: members.dues },
      dues: { name: 'dues', type: 'sum', sql: members.dues },
      dueRates: { name: 'dueRates', type: 'countDistinctApprox', sql: members.dues },
      avgDues: { name: 'avgDues', type: 'avg', sql: members.dues },
      avgHighDues: { name: 'avgHighDues', type: 'avg', sql: members.dues, filters: [() => gt(members.dues, 5)] },
      listedDues: { name: 'listedDues', type: 'avg', sql: ctx => ctx.ungrouped ? members.dues : sql`100 * ${members.dues}` },
      rates: { name: 'rates', type: 'number', sql: sql`count(distinct ${members.dues})` },
      duesEach: { name: 'duesEach', type: 'calculated', calculatedSql: '1.0 * {dues} / NULLIF({count}, 0)' },
      duesRank: {
        name: 'duesRank', type: 'rank', sql: members.dues,
        windowConfig: { measure: 'dues', orderBy: [{ field: 'dues', direction: 'desc' }] }
      }
    },
    joins: options.requireLoan === 'onlyJoin' ? { Loans: memberLoans } : {
      ...options.oneWay ? {} : {
        Branches: { targetCube: 'Branches', relationship: 'belongsTo', on: [{ source: members.branch, target: branches.id }] }
      },
      ...options.clubByKind ? {} : { Loans: memberLoans },
      Cards: { targetCube: 'Cards', relationship: options.shelfLoans ? 'hasMany' : 'hasOne', on: [{ source: members.id, target: cards.member }] },
      Clubs: {
        targetCube: 'Clubs', relationship: 'belongsToMany', on: [],
        through: {
          table: memberships,
          securitySql: options.secureMemberships ? ctx => eq(memberships.org, Number(ctx.org)) : undefined,
          sourceKey: [{ source: members.id, target: memberships.member }],
          targetKey: [{ source: memberships.club, target: clubs.id }]
        }
      }
    }
  }))
  layer.registerCube(defineCube('Loans', {
    sql: ctx => ({ from: loans, where: eq(loans.org, org(ctx)) }),
    dimensions: {
      id: { name: 'id', type: 'string', sql: loans.id, primaryKey: true },
      member: { name: 'member', type: 'string', sql: loans.member },
      kind: { name: 'kind', type: 'string', sql: loans.kind },
      due: { name: 'due', type: 'time', sql: sql`${loans.days} * 86400` },
      credit: {
        name: 'credit', type: 'number', correlatesOn: loans.member,
        sql: sql`(select max(c.credit) from ${cards} c where c.member = ${loans.member})`
      }
    },
    measures: {
      count: { name: 'count', type: 'count', sql: loans.id },
      duesEach: { name: 'duesEach', type: 'calculated', calculatedSql: '1.0 * {Members.dues} / NULLIF({count}, 0)' },
      memberDues: { name: 'memberDues', type: 'calculated', calculatedSql: '{Members.dues}' },
      days: { name: 'days', type: 'sum', sql: loans.days },
      avgDays: { name: 'avgDays', type: 'avg', sql: loans.days },
      lengths: { name: 'lengths', type: 'countDistinct', sql: sql`coalesce(${loans.days}, 0)` },
      shelves: { name: 'shelves', type: 'countDistinct', sql: loans.shelf },
      firstShelf: { name: 'firstShelf', type: 'min', sql: loans.shelf },
      lastShelf: { name: 'lastShelf', type: 'max', sql: loans.shelf }
    },
    joins: options.loanJoin || options.oneWay ? {} : {
      Members: { targetCube: 'Members', relationship: 'belongsTo', on: [{ source: loans.member, target: members.id }] },
      Shelves: { targetCube: 'Shelves', relationship: 'belongsTo', on: [{ source: loans.shelf, target: shelves.id }] },
      ...options.clubByKind && {
        Clubs: { targetCube: 'Clubs', relationship: 'belongsTo', on: [{ source: loans.kind, target: clubs.id }] }
      }
    }
  }))
  layer.registerCube(defineCube('Shelves', {
    sql: () => ({ from: shelves }),
    dimensions: { id: { name: 'id', type: 'string', sql: shelves.id, primaryKey: true } },
    joins: options.shelfLoans
      ? { Loans: { targetCube: 'Loans', relationship: 'hasMany', on: [{ source: shelves.id, target: loans.shelf }] } }
      : {},
    measures: {
      count: { name: 'count', type: 'countDistinct', sql: shelves.id },
      size: { name: 'size', type: 'sum', sql: shelves.size }
    }
  }))
  layer.registerCube(defineCube('Cards', {
    sql: () => ({ from: cards }),
    dimensions: { id: { name: 'id', type: 'string', sql: cards.id, primaryKey: true } },
    measures: {
      credit: { name: 'credit', type: 'sum', sql: cards.credit },
      highest: { name: 'highest', type: 'max', sql: cards.credit },
      credits: { name: 'credits', type: 'countDistinct', sql: sql`coalesce(${cards.credit}, 0)` }
    }
  }))
  layer.registerCube(defineCube('Clubs', {
    sql: ctx => ({ from: clubs, where: eq(clubs.org, org(ctx)) }),
    dimensions: { id: { name: 'id', type: 'string', sql: clubs.id, primaryKey: true } },
    measures: {
      count: { name: 'count', type: 'countDistinct', sql: clubs.id },
      fees: { name: 'fees', type: 'sum', sql: clubs.fee },
      avgFee: { name: 'avgFee', type: 'avg', sql: clubs.fee }
    },
    joins: options.clubChair
      ? { Members: { targetCube: 'Members', relationship: 'belongsTo', on: [{ source: clubs.chair, target: members.id }] } }
      : {}
  }))
  layer.registerCube(defineCube('Badges', {
    sql: ctx => ({
      from: badges, where: eq(badges.org, org(ctx)),
      joins: [{ table: awards, type: 'left', on: and(eq(awards.badge, badges.id), eq(awards.org, badges.org))! }]
    }),
    dimensions: {
      key: { name: 'key', type: 'string', sql: sql`${badges.id} || ':' || coalesce(${awards.member}, '')`, primaryKey: true },
      id: { name: 'id', type: 'string', sql: badges.id }
    },
    measures: {
      awards: { name: 'awards', type: 'count', sql: awards.member },
      members: { name: 'members', type: 'countDistinct', sql: awards.member }
    },
    joins: { Members: { targetCube: 'Members', relationship: 'belongsTo', on: [{ source: awards.member, target: members.id }] } }
  }))
}

describe.skipIf(getTestDatabaseType() !== 'sqlite')('separate totals on known rows', () => {
  let db: InstanceType<typeof Database>
  let layer: SemanticLayerCompiler
  const run = async (query: SemanticQuery, org = 1) => (await layer.execute(query, { org })).data
  const newLayer = () => new SemanticLayerCompiler({ drizzle: drizzle(db), engineType: 'sqlite' })

  beforeEach(() => {
    db = new Database(':memory:')
    db.exec(`
      CREATE TABLE branches (id TEXT PRIMARY KEY, org INTEGER, budget INTEGER);
      CREATE TABLE members (id TEXT PRIMARY KEY, org INTEGER, branch TEXT, dues INTEGER);
      CREATE TABLE badges (id TEXT PRIMARY KEY, org INTEGER);
      CREATE TABLE awards (badge TEXT, member TEXT, org INTEGER, PRIMARY KEY (badge, member));
      CREATE TABLE loans (id TEXT PRIMARY KEY, org INTEGER, member TEXT, kind TEXT, days INTEGER, shelf TEXT COLLATE NOCASE);
      CREATE TABLE shelves (id TEXT COLLATE NOCASE PRIMARY KEY, size INTEGER);
      CREATE TABLE cards (id TEXT PRIMARY KEY, member TEXT, credit INTEGER);
      CREATE TABLE clubs (id TEXT PRIMARY KEY, org INTEGER, fee INTEGER, chair TEXT);
      CREATE TABLE memberships (club TEXT, member TEXT, PRIMARY KEY (club, member));
      INSERT INTO shelves VALUES ('x', 30), ('y', 40), ('z', 50);
      INSERT INTO cards VALUES ('1', 'a', 7), ('2', 'b', 8), ('3', 'gone', 500);
      INSERT INTO clubs VALUES ('chess', 1, 6, 'b'), ('film', 1, NULL, 'b'), ('empty', 1, 70, 'b'), ('golf', 2, 900, 'z'), ('rugby', 2, 900, 'z');
      INSERT INTO memberships VALUES ('chess', 'a'), ('film', 'a'), ('chess', 'c'), ('golf', 'b'), ('rugby', 'b');
      INSERT INTO branches VALUES ('north', 1, 100), ('south', 1, 100), ('empty', 1, 40), ('other', 2, 900);
      INSERT INTO members VALUES ('a', 1, 'north', 10), ('b', 1, 'north', 10), ('c', 1, 'south', 40), ('d', 1, 'south', 5), ('z', 2, 'other', 900);
      INSERT INTO badges VALUES ('gold', 1), ('silver', 1), ('tin', 2);
      INSERT INTO awards VALUES ('gold', 'a', 1), ('silver', 'a', 1), ('gold', 'c', 1), ('tin', 'z', 2);
      INSERT INTO loans VALUES ('1', 1, 'a', 'book', 2, 'x'), ('2', 1, 'a', 'book', 3, 'X'), ('3', 1, 'a', 'film', 4, 'y'),
        ('4', 1, 'b', 'book', 1, 'x'), ('5', 1, 'c', 'film', 10, 'Z'), ('6', 2, 'z', 'book', 900, 'x');
    `)
    layer = newLayer()
    registerLibrary(layer)
  })

  afterEach(() => { db.close() })

  it('counts members without a badge, in either order and in each tenant', async () => {
    const measures = ['Members.count', 'Badges.members']
    const expected = { 'Members.count': 4, 'Badges.members': 2 }
    expect(await run({ measures })).toEqual([expected])
    expect(await run({ measures: [...measures].reverse() })).toEqual([expected])
    expect(await run({ measures }, 2)).toEqual([{ 'Members.count': 1, 'Badges.members': 1 }])
    expect(await run({ measures })).toEqual([expected])
  })

  it('requires a visible loan only when the join explicitly requires one', async () => {
    const query = { measures: ['Members.dues', 'Loans.avgDays'], dimensions: ['Members.branch'], order: { 'Members.branch': 'asc' } } satisfies SemanticQuery
    const north = { 'Members.branch': 'north', 'Members.dues': 20, 'Loans.avgDays': 2.5 }
    expect(await run(query)).toEqual([north, { 'Members.branch': 'south', 'Members.dues': 45, 'Loans.avgDays': 10 }])
    layer = newLayer()
    registerLibrary(layer, { requireLoan: true })
    expect(await run(query)).toEqual([north, { 'Members.branch': 'south', 'Members.dues': 40, 'Loans.avgDays': 10 }])
    db.exec("UPDATE loans SET org = 2 WHERE member = 'c'")
    expect(await run(query)).toEqual([north])
  })

  it('keeps the required loan match when the ungrouped query starts from loans', async () => {
    layer = newLayer()
    registerLibrary(layer, { requireLoan: 'onlyJoin' })
    const measures = ['Members.dues', 'Loans.avgDays']
    expect(await run({ measures })).toEqual([{ 'Members.dues': 60, 'Loans.avgDays': 4 }])
    db.exec("UPDATE loans SET org = 2 WHERE member = 'c'")
    expect(await run({ measures })).toEqual([{ 'Members.dues': 20, 'Loans.avgDays': 2.5 }])
  })

  it('limits both totals to visible memberships even when both endpoints are visible', async () => {
    db.exec(`
      ALTER TABLE memberships ADD COLUMN org INTEGER;
      DELETE FROM memberships;
      INSERT INTO memberships VALUES ('chess', 'a', 1), ('empty', 'c', 2);
    `)
    layer = newLayer()
    registerLibrary(layer, { secureMemberships: true })
    const measures = ['Members.dues', 'Clubs.fees']
    expect(await run({ measures })).toEqual([{ 'Members.dues': 10, 'Clubs.fees': 6 }])
    db.exec('UPDATE memberships SET org = 1')
    expect(await run({ measures })).toEqual([{ 'Members.dues': 50, 'Clubs.fees': 76 }])
  })

  it('applies a member filter to both sides of a tenant or shared condition', async () => {
    layer = newLayer()
    registerLibrary(layer, { sharedMembers: true })
    db.exec("UPDATE members SET org = NULL WHERE id = 'a'")
    const rows = await run({
      measures: ['Branches.budget', 'Members.count', 'Loans.count'], dimensions: ['Branches.id', 'Loans.kind'],
      filters: [only('Members.id', 'a')]
    })
    expect(rows).toHaveLength(4)
    expect(rows).toContainEqual({ 'Branches.id': 'south', 'Loans.kind': null, 'Branches.budget': 100, 'Members.count': 0, 'Loans.count': 0 })
    expect(rows).toContainEqual({ 'Branches.id': 'north', 'Loans.kind': 'book', 'Branches.budget': 100, 'Members.count': 1, 'Loans.count': 2 })
  })

  it('omits a branch when none of its loans can join to a shelf', async () => {
    db.exec("DELETE FROM shelves WHERE id = 'z'")
    expect(await run({ measures: ['Loans.count', 'Shelves.count'], dimensions: ['Members.branch'] })).toEqual([
      { 'Members.branch': 'north', 'Loans.count': 4, 'Shelves.count': 2 }
    ])
  })

  it('requires a shelf for each branch before combining branches of the same size', async () => {
    const query = { measures: ['Loans.count', 'Shelves.count'], dimensions: ['Branches.size'] }
    db.exec("DELETE FROM shelves WHERE id = 'z'")
    const north = { 'Branches.size': 100, 'Loans.count': 4, 'Shelves.count': 2 }
    expect(await run(query)).toEqual([north])
    db.exec("UPDATE branches SET budget = 60 WHERE id = 'south'")
    expect(await run(query)).toEqual([north])
  })

  it('checks for a shelf per borrower before combining their loan totals by branch', async () => {
    const query = { measures: ['Loans.count', 'Shelves.count'], dimensions: ['Members.branch'], order: { 'Members.branch': 'asc' } } satisfies SemanticQuery
    db.exec("DELETE FROM shelves WHERE id = 'y'")
    const south = { 'Members.branch': 'south', 'Loans.count': 1, 'Shelves.count': 1 }
    expect(await run(query)).toEqual([{ 'Members.branch': 'north', 'Loans.count': 4, 'Shelves.count': 1 }, south])
    expect(await run({ ...query, measures: [...query.measures, 'Loans.avgDays'] })).toEqual([
      { 'Members.branch': 'north', 'Loans.count': 4, 'Shelves.count': 1, 'Loans.avgDays': 2.5 },
      { ...south, 'Loans.avgDays': 10 }
    ])
    db.exec("UPDATE loans SET shelf = 'y' WHERE member = 'b'")
    expect(await run(query)).toEqual([{ 'Members.branch': 'north', 'Loans.count': 3, 'Shelves.count': 1 }, south])
  })

  it('keeps all loans of a branch with a matching shelf for averages and distinct counts', async () => {
    db.exec("UPDATE branches SET budget = 60 WHERE id = 'south'; DELETE FROM shelves WHERE id = 'y'")
    expect(await run({
      measures: ['Loans.avgDays', 'Loans.shelves', 'Shelves.count'], dimensions: ['Branches.size'], order: { 'Branches.size': 'asc' }
    })).toEqual([
      { 'Branches.size': 60, 'Loans.avgDays': 10, 'Loans.shelves': 1, 'Shelves.count': 1 },
      { 'Branches.size': 100, 'Loans.avgDays': 2.5, 'Loans.shelves': 2, 'Shelves.count': 1 }
    ])
  })

  it('counts distinct loan expressions across branches that each have a shelf', async () => {
    db.exec("UPDATE branches SET budget = 60 WHERE id = 'south'; DELETE FROM shelves WHERE id = 'y'")
    const query = {
      measures: ['Loans.lengths', 'Shelves.count'], dimensions: ['Branches.size'], order: { 'Branches.size': 'asc' }
    } satisfies SemanticQuery
    expect(await run(query)).toEqual([
      { 'Branches.size': 60, 'Loans.lengths': 1, 'Shelves.count': 1 },
      { 'Branches.size': 100, 'Loans.lengths': 4, 'Shelves.count': 1 }
    ])
    db.exec("UPDATE branches SET budget = 100 WHERE id = 'south'; UPDATE loans SET days = 2 WHERE id = '5'")
    expect(await run(query)).toEqual([{ 'Branches.size': 100, 'Loans.lengths': 4, 'Shelves.count': 2 }])
  })

  it('keeps all loans of qualifying borrowers when another child filters them', async () => {
    layer = newLayer()
    registerLibrary(layer, { shelfLoans: true })
    db.exec("DELETE FROM shelves WHERE id = 'y'")
    const query = {
      measures: ['Loans.days', 'Shelves.count'], dimensions: ['Members.branch'],
      filters: [{ member: 'Cards.id', operator: 'equals', values: ['1', '2', '4'] }]
    } satisfies SemanticQuery
    const north = { 'Members.branch': 'north', 'Loans.days': 10, 'Shelves.count': 1 }
    expect(await run(query)).toEqual([north])
    db.exec("INSERT INTO cards VALUES ('4', 'a', 5)")
    expect(await run(query)).toEqual([north])
    db.exec("UPDATE loans SET shelf = 'y' WHERE member = 'b'")
    expect(await run(query)).toEqual([{ ...north, 'Loans.days': 9 }])
  })

  it('checks for a visible branch per shelf before counting each member once', async () => {
    layer = newLayer()
    registerLibrary(layer, { shelfLoans: true })
    db.exec("DELETE FROM loans WHERE id = '2'; UPDATE members SET branch = 'other' WHERE id = 'b'")
    const query = { measures: ['Members.dues', 'Branches.budget'], dimensions: ['Shelves.id'], order: { 'Shelves.id': 'asc' } } satisfies SemanticQuery
    const x = { 'Shelves.id': 'x', 'Members.dues': 20, 'Branches.budget': 100 }
    const y = { 'Shelves.id': 'y', 'Members.dues': 10, 'Branches.budget': 100 }
    const z = { 'Shelves.id': 'z', 'Members.dues': 40, 'Branches.budget': 100 }
    expect(await run(query)).toEqual([x, y, z])
    const above = (dues: number) => run({ ...query, filters: [{ member: 'Members.dues', operator: 'gt', values: [dues] }] })
    expect(await above(0)).toEqual([x, y, z])
    expect(await above(15)).toEqual([x, z])
    db.exec("UPDATE members SET branch = 'other' WHERE id = 'a'")
    expect(await run(query)).toEqual([z])
    expect(await above(15)).toEqual([z])
  })

  it('counts all dues in a branch with a shelf while following its club memberships', async () => {
    layer = newLayer()
    registerLibrary(layer, { shelfLoans: true })
    const query = {
      measures: ['Members.dueRates', 'Shelves.count', 'Clubs.count'],
      dimensions: ['Branches.id'], order: { 'Branches.id': 'asc' }
    } satisfies SemanticQuery
    const north = { 'Branches.id': 'north', 'Members.dueRates': 1, 'Shelves.count': 2, 'Clubs.count': 2 }
    const south = { 'Branches.id': 'south', 'Members.dueRates': 2, 'Shelves.count': 1, 'Clubs.count': 1 }
    expect(await run(query)).toEqual([north, south])
    db.exec("INSERT INTO memberships VALUES ('film', 'd')")
    expect(await run(query)).toEqual([north, { ...south, 'Clubs.count': 2 }])
    db.exec("UPDATE loans SET org = 2 WHERE member = 'c'")
    expect(await run(query)).toEqual([north])
  })

  it('keeps distinct dues on a qualifying shelf when the report has no dimensions', async () => {
    layer = newLayer()
    registerLibrary(layer, { shelfLoans: true, clubByKind: true })
    db.exec("DELETE FROM loans WHERE id IN ('3','5'); UPDATE members SET dues = 20, branch = 'other' WHERE id = 'b'")
    const measures = ['Shelves.count', 'Members.dueRates', 'Branches.count']
    // Only the first borrower reaches a visible branch. Both borrow from the same shelf.
    const expected = [{ 'Shelves.count': 1, 'Members.dueRates': 2, 'Branches.count': 1 }]
    expect(await run({ measures })).toEqual(expected)
    expect(await run({ measures, filters: [{ member: 'Members.dueRates', operator: 'gt', values: [1] }] })).toEqual(expected)
    db.exec("UPDATE members SET org = 2 WHERE id = 'b'")
    expect(await run({ measures })).toEqual([{ 'Shelves.count': 1, 'Members.dueRates': 1, 'Branches.count': 1 }])
  })

  it('preserves the original shelf match through a hidden borrower', async () => {
    layer = newLayer()
    registerLibrary(layer, { shelfLoans: true })
    db.exec("DELETE FROM loans WHERE id = '2'; UPDATE members SET org = 2 WHERE id = 'b'")
    const group = { dimensions: ['Shelves.id'], order: { 'Shelves.id': 'asc' } } satisfies SemanticQuery
    const budgets = ['x', 'y', 'z'].map(id => ({ 'Shelves.id': id, 'Branches.budget': 100 }))
    // The keyed query joins each loan directly to its borrower.
    expect(await run({ ...group, measures: ['Loans.count', 'Branches.budget'] })).toEqual(
      budgets.map(row => ({ ...row, 'Loans.count': 1 }))
    )
    // These plans join independent subtotals on the shelf key.
    expect(await run({ ...group, measures: ['Loans.avgDays', 'Branches.budget'] })).toEqual([
      { ...budgets[0], 'Loans.avgDays': 1.5 }, { ...budgets[1], 'Loans.avgDays': 4 }, { ...budgets[2], 'Loans.avgDays': 10 }
    ])
    expect(await run({ ...group, measures: ['Loans.count', 'Members.dues', 'Branches.budget'] })).toEqual([
      { ...budgets[0], 'Loans.count': 2, 'Members.dues': 10 },
      { ...budgets[1], 'Loans.count': 1, 'Members.dues': 10 },
      { ...budgets[2], 'Loans.count': 1, 'Members.dues': 40 }
    ])
  })

  it('keeps the loan subtotal independent of missing shelves on the same branch', async () => {
    db.exec("DELETE FROM shelves WHERE id = 'y'")
    const rows = await run({ measures: ['Branches.budget', 'Loans.days', 'Shelves.size'], dimensions: ['Branches.id'] })
    expect(rows).toContainEqual({ 'Branches.id': 'north', 'Branches.budget': 100, 'Loans.days': 10, 'Shelves.size': 30 })
  })

  it('requires the loan match when grouping the shelf subtotal by loan month', async () => {
    layer = newLayer()
    registerLibrary(layer, { shelfLoans: true })
    const rows = await run({
      measures: ['Members.dueRates', 'Loans.shelves', 'Shelves.count'], dimensions: ['Branches.size', 'Members.id'],
      timeDimensions: [{ dimension: 'Loans.due', granularity: 'month' }], order: { 'Members.id': 'asc' }
    })
    expect(rows.map(row => [row['Members.id'], row['Loans.due'], row['Loans.shelves'], row['Shelves.count']])).toEqual([
      ['a', new Date('1970-01-01'), 2, 2], ['b', new Date('1970-01-01'), 1, 1], ['c', new Date('1970-01-01'), 1, 1]
    ])
  })

  it('keeps the monthly average when a day bucket shares its output name', async () => {
    const rows = await run({
      measures: ['Members.dues', 'Loans.avgDays'],
      timeDimensions: [
        { dimension: 'Loans.due', granularity: 'day', fillMissingDates: false },
        { dimension: 'Loans.due', granularity: 'month', fillMissingDates: false }
      ]
    })
    expect(rows).toContainEqual(expect.objectContaining({ 'Loans.due': new Date('1970-01-01'), 'Loans.avgDays': 4 }))
  })

  it('filters on the displayed zero when a member has no loan days', async () => {
    const query = { measures: ['Members.dues', 'Loans.days', 'Cards.credit'], dimensions: ['Members.id'] }
    const member = 'Loans.days'
    expect(await run({ ...query, filters: [{ member, operator: 'lte', values: [0] }] })).toEqual([
      { 'Members.id': 'd', 'Members.dues': 5, 'Loans.days': 0, 'Cards.credit': 0 }
    ])
    expect(await run({ ...query, filters: [{ member, operator: 'notSet', values: [] }] })).toEqual([])
  })

  it('describes the joins used by the calculated measure in the final groups', async () => {
    const query = { measures: ['Loans.duesEach', 'Shelves.size'] }
    const analysis = layer.analyzeQuery(query, { org: 1 })
    expect(analysis.cubesInvolved).toEqual(['Loans', 'Members', 'Shelves'])
    expect(analysis.cubeCount).toBe(3)
    expect(analysis.querySummary.joinCount).toBe(2)
    expect(analysis.joinPaths.map(path => path.targetCube).sort()).toEqual(['Members', 'Shelves'])
    expect(analysis.warnings ?? []).toEqual([])
    const { sql } = await layer.dryRun(query, { org: 1 })
    expect(sql).toMatch(/join "members"/i)
    expect(sql).toMatch(/join "shelves"/i)
  })

  it('keeps two collections of the same member apart', async () => {
    const measures = ['Badges.awards', 'Badges.members', 'Loans.count']
    expect(await run({ measures })).toEqual([{ 'Badges.awards': 3, 'Badges.members': 2, 'Loans.count': 5 }])
    expect(await run({ measures, dimensions: ['Members.id'], order: { 'Members.id': 'asc' } })).toEqual([
      { 'Members.id': 'a', 'Badges.awards': 2, 'Badges.members': 1, 'Loans.count': 3 },
      { 'Members.id': 'b', 'Badges.awards': 0, 'Badges.members': 0, 'Loans.count': 1 },
      { 'Members.id': 'c', 'Badges.awards': 1, 'Badges.members': 1, 'Loans.count': 1 },
      { 'Members.id': 'd', 'Badges.awards': 0, 'Badges.members': 0, 'Loans.count': 0 }
    ])
  })

  it('adds up members and branches once in each group of their loans', async () => {
    db.exec("INSERT INTO loans VALUES ('7', 1, 'd', NULL, 6, NULL), ('8', 1, 'd', NULL, 8, NULL)")
    const query = { measures: ['Loans.avgDays', 'Members.dues', 'Branches.budget'], dimensions: ['Loans.kind'] }
    const [none, book, film] = [
      { 'Loans.kind': null, 'Loans.avgDays': 7, 'Members.dues': 5, 'Branches.budget': 100 },
      { 'Loans.kind': 'book', 'Loans.avgDays': 2, 'Members.dues': 20, 'Branches.budget': 100 },
      { 'Loans.kind': 'film', 'Loans.avgDays': 7, 'Members.dues': 50, 'Branches.budget': 200 }
    ]
    expect(await run({ ...query, order: { 'Loans.kind': 'asc' } })).toEqual([none, book, film])
    expect(await run({ ...query, order: { 'Members.dues': 'desc' }, limit: 1, offset: 1 })).toEqual([book])
    const above = (member: string, value: number) =>
      run({ ...query, order: { 'Loans.kind': 'asc' }, filters: [{ member, operator: 'gt', values: [value] }] })
    expect(await above('Members.count', 1)).toEqual([book, film])
    expect(await above('Members.duesEach', 5)).toEqual([book, film])
    expect(await above('Members.duesEach', 10)).toEqual([film])
  })

  it.each([0, 10, 15])('counts each borrower once when the second borrower owes %i', async dues => {
    db.prepare("UPDATE members SET dues = ? WHERE id = 'b'").run(dues)
    const query: SemanticQuery = {
      measures: ['Loans.count', 'Members.dues', 'Members.dueRates'],
      dimensions: ['Loans.kind'], order: { 'Loans.kind': 'asc' }
    }
    const add = db.prepare("INSERT INTO loans VALUES (?, ?, ?, 'book', 1, 'x')")
    for (const borrowers of [[], ['a'], ['b'], ['a', 'a'], ['a', 'b'], ['a', 'a', 'b']]) {
      db.exec("DELETE FROM loans WHERE kind = 'book'")
      borrowers.forEach((member, i) => add.run(`book-${i}`, 1, member))
      // Two loans can share a borrower, and two borrowers can owe the same amount.
      const amounts = [...new Set(borrowers)].map(member => member === 'a' ? 10 : dues)
      const rows = await run(query)
      const books = rows.filter(row => row['Loans.kind'] === 'book')
      expect(books, borrowers.join(',')).toEqual(borrowers.length ? [{
        'Loans.kind': 'book',
        'Loans.count': borrowers.length,
        'Members.dues': amounts.reduce((sum, value) => sum + value, 0),
        'Members.dueRates': new Set(amounts).size
      }] : [])
      add.run('hidden', 2, 'a')
      expect(await run(query)).toEqual(rows)
    }
  })

  it('counts different dues beside their sum', async () => {
    expect(await run({
      measures: ['Members.dueRates', 'Members.dues'], dimensions: ['Loans.kind'], order: { 'Loans.kind': 'asc' }
    })).toEqual([
      { 'Loans.kind': 'book', 'Members.dueRates': 1, 'Members.dues': 20 },
      { 'Loans.kind': 'film', 'Members.dueRates': 2, 'Members.dues': 50 }
    ])
  })

  it('counts the same dues once in a group with several members', async () => {
    const query = { measures: ['Members.dueRates'], order: { 'Branches.id': 'asc' as const } }
    expect(await run({ ...query, dimensions: ['Branches.id', 'Loans.kind'], filters: [{ member: 'Loans.kind', operator: 'set', values: [] }] })).toEqual([
      { 'Branches.id': 'north', 'Loans.kind': 'book', 'Members.dueRates': 1 },
      { 'Branches.id': 'north', 'Loans.kind': 'film', 'Members.dueRates': 1 },
      { 'Branches.id': 'south', 'Loans.kind': 'film', 'Members.dueRates': 1 }
    ])
    expect(await run({
      measures: ['Branches.budget'], dimensions: ['Branches.id'], order: { 'Branches.id': 'asc' },
      filters: [{ member: 'Members.dueRates', operator: 'lte', values: [1] }]
    })).toEqual([{ 'Branches.id': 'empty', 'Branches.budget': 40 }, { 'Branches.id': 'north', 'Branches.budget': 100 }])
  })

  it('adds up members once for each shelf they borrow from', async () => {
    const query = { dimensions: ['Shelves.id'], order: { 'Shelves.id': 'asc' as const } }
    expect(await run({ ...query, measures: ['Members.dueRates', 'Loans.count', 'Members.dues'] })).toEqual([
      { 'Shelves.id': 'x', 'Members.dueRates': 1, 'Loans.count': 3, 'Members.dues': 20 },
      { 'Shelves.id': 'y', 'Members.dueRates': 1, 'Loans.count': 1, 'Members.dues': 10 },
      { 'Shelves.id': 'z', 'Members.dueRates': 1, 'Loans.count': 1, 'Members.dues': 40 }
    ])
    expect(await run({ ...query, measures: ['Loans.avgDays', 'Shelves.count'], dimensions: ['Shelves.id', 'Cards.id'] })).toEqual([
      { 'Shelves.id': 'x', 'Cards.id': '1', 'Loans.avgDays': 2.5, 'Shelves.count': 1 },
      { 'Shelves.id': 'x', 'Cards.id': '2', 'Loans.avgDays': 1, 'Shelves.count': 1 },
      { 'Shelves.id': 'y', 'Cards.id': '1', 'Loans.avgDays': 4, 'Shelves.count': 1 },
      { 'Shelves.id': 'z', 'Cards.id': null, 'Loans.avgDays': 10, 'Shelves.count': 1 }
    ])
  })

  it('calculates a measure from a cube that the query does not name', async () => {
    expect(await run({ measures: ['Loans.duesEach', 'Shelves.size'] })).toEqual([{ 'Loans.duesEach': 13, 'Shelves.size': 120 }])
  })

  it('applies an average that is not selected to each loan', async () => {
    expect(await run({
      measures: ['Members.dues'], dimensions: ['Loans.id'], order: { 'Loans.id': 'asc' },
      filters: [{ member: 'Loans.avgDays', operator: 'gt', values: [3] }]
    })).toEqual([{ 'Loans.id': '3', 'Members.dues': 10 }, { 'Loans.id': '5', 'Members.dues': 40 }])
  })

  it('averages every loan equally and returns no sum for members without dues', async () => {
    const measures = ['Members.dues', 'Loans.avgDays']
    expect(await run({ measures })).toEqual([{ 'Members.dues': 65, 'Loans.avgDays': 4 }])
    db.exec('UPDATE members SET dues = NULL')
    expect(await run({ measures })).toEqual([{ 'Members.dues': null, 'Loans.avgDays': 4 }])
    expect(await run({ measures }, 3)).toEqual([{ 'Members.dues': null, 'Loans.avgDays': 0 }])
    expect(await run({ measures, dimensions: ['Loans.kind'] }, 3)).toEqual([])
  })

  it('lists a branch without members with the totals of its own rows', async () => {
    expect(await run({
      measures: ['Branches.budget', 'Members.count', 'Loans.count'], dimensions: ['Branches.id'], order: { 'Branches.id': 'asc' }
    })).toEqual([
      { 'Branches.id': 'empty', 'Branches.budget': 40, 'Members.count': 0, 'Loans.count': 0 },
      { 'Branches.id': 'north', 'Branches.budget': 100, 'Members.count': 2, 'Loans.count': 4 },
      { 'Branches.id': 'south', 'Branches.budget': 100, 'Members.count': 2, 'Loans.count': 1 }
    ])
  })

  it('keeps a branch without a loan in a date range, in a group without a date', async () => {
    const rows = await run({
      measures: ['Branches.budget', 'Members.dues', 'Loans.count'], dimensions: ['Branches.id'], order: { 'Branches.id': 'asc' },
      timeDimensions: [{ dimension: 'Loans.due', granularity: 'month', dateRange: ['1970-01-03', '1970-01-05'] }]
    })
    expect(rows).toMatchObject([
      { 'Branches.id': 'empty', 'Loans.due': null, 'Branches.budget': 40, 'Members.dues': null, 'Loans.count': 0 },
      { 'Branches.id': 'north', 'Loans.due': null, 'Branches.budget': 100, 'Members.dues': 10, 'Loans.count': 0 },
      { 'Branches.id': 'north', 'Branches.budget': 100, 'Members.dues': 10, 'Loans.count': 3 },
      { 'Branches.id': 'south', 'Loans.due': null, 'Branches.budget': 100, 'Members.dues': 45, 'Loans.count': 0 }
    ])
  })

  it('keeps branches with no loans in the month when averaging loan lengths', async () => {
    const rows = await run({
      measures: ['Loans.avgDays'], dimensions: ['Branches.size'],
      timeDimensions: [{ dimension: 'Loans.due', granularity: 'month', dateRange: ['1970-01-03', '1970-01-05'] }]
    })
    expect(rows).toHaveLength(3)
    expect(rows).toEqual(expect.arrayContaining([
      { 'Branches.size': 40, 'Loans.due': null, 'Loans.avgDays': 0 },
      { 'Branches.size': 100, 'Loans.due': null, 'Loans.avgDays': 0 },
      { 'Branches.size': 100, 'Loans.due': new Date('1970-01-01T00:00:00.000Z'), 'Loans.avgDays': 3 }
    ]))
  })

  it('averages the members in each group once, with the filter of the average', async () => {
    db.exec("INSERT INTO loans VALUES ('7', 1, 'd', 'film', 6, 'x')")
    const [book, film] = await run({
      measures: ['Members.avgDues', 'Members.avgHighDues', 'Branches.budget'], dimensions: ['Loans.kind'], order: { 'Loans.kind': 'asc' }
    })
    expect(book).toEqual({ 'Loans.kind': 'book', 'Members.avgDues': 10, 'Members.avgHighDues': 10, 'Branches.budget': 100 })
    expect(film).toEqual({ 'Loans.kind': 'film', 'Members.avgDues': expect.closeTo(55 / 3, 6), 'Members.avgHighDues': 25, 'Branches.budget': 200 })
  })

  it('leaves out rows whose member or branch is missing', async () => {
    db.exec("INSERT INTO members VALUES ('e', 1, 'closed', 300); INSERT INTO loans VALUES ('7', 1, 'e', 'book', 6, 'x'), ('8', 1, 'gone', 'book', 6, 'x')")
    expect(await run({ measures: ['Branches.budget', 'Members.dues', 'Loans.count'] })).toEqual([
      { 'Branches.budget': 240, 'Members.dues': 65, 'Loans.count': 5 }
    ])
    expect(await run({ measures: ['Members.dues', 'Loans.count', 'Cards.credit'] })).toEqual([
      { 'Members.dues': 365, 'Loans.count': 6, 'Cards.credit': 15 }
    ])
  })

  it('leaves out members whose filtered loans have no shelf', async () => {
    db.exec("DELETE FROM shelves WHERE id = 'z'")
    expect(await run({
      measures: ['Members.dueRates', 'Members.dues', 'Shelves.size'], filters: [{ member: 'Loans.kind', operator: 'equals', values: ['film'] }]
    })).toEqual([{ 'Members.dueRates': 1, 'Members.dues': 10, 'Shelves.size': 40 }])
  })

  it('reads nothing from a missing card', async () => {
    expect(await run({
      measures: ['Members.dues', 'Cards.credits', 'Loans.count'], filters: [{ member: 'Members.id', operator: 'equals', values: ['c'] }]
    })).toEqual([{ 'Members.dues': 40, 'Cards.credits': 0, 'Loans.count': 1 }])
  })

  it('leaves out loans of members that a join inside their cube leaves out', async () => {
    layer = newLayer()
    registerLibrary(layer, { onlyCardHolders: true })
    expect(await run({ measures: ['Branches.budget', 'Loans.count'] })).toMatchObject([{ 'Loans.count': 4 }])
  })

  it('counts an award once when a join inside their cube repeats a member', async () => {
    db.exec("INSERT INTO cards VALUES ('4', 'a', 9)")
    layer = newLayer()
    registerLibrary(layer, { onlyCardHolders: true })
    expect(await run({ measures: ['Badges.awards', 'Members.dueRates'] })).toEqual([{ 'Badges.awards': 2, 'Members.dueRates': 1 }])
  })

  it('keeps measures apart whose names differ in case', async () => {
    expect(await run({ measures: ['Members.dues', 'Members.Dues', 'Loans.avgDays'] })).toMatchObject([{ 'Members.dues': 65, 'Members.Dues': 4 }])
  })

  it('calculates a custom aggregate over all members', async () => {
    expect(await run({ measures: ['Branches.budget', 'Members.rates'] })).toEqual([{ 'Branches.budget': 240, 'Members.rates': 3 }])
    expect(await run({ measures: ['Branches.budget', 'Members.rates'], dimensions: ['Branches.size'], order: { 'Branches.size': 'desc' } })).toMatchObject([
      { 'Branches.size': 100, 'Branches.budget': 200, 'Members.rates': 3 },
      { 'Branches.size': 40, 'Branches.budget': 40 }
    ])
  })

  it('counts clubs once for the members who joined them', async () => {
    const measures = ['Members.dues', 'Clubs.fees', 'Clubs.avgFee']
    expect(await run({ measures, dimensions: ['Members.id'], filters: [{ member: 'Members.id', operator: 'equals', values: ['a', 'b'] }], order: { 'Members.id': 'asc' } })).toEqual([
      { 'Members.id': 'a', 'Members.dues': 10, 'Clubs.fees': 6, 'Clubs.avgFee': 6 },
      { 'Members.id': 'b', 'Members.dues': 10, 'Clubs.fees': null, 'Clubs.avgFee': 0 }
    ])
    expect(await run({ measures: ['Branches.budget', 'Clubs.fees'] })).toEqual([{ 'Branches.budget': 240, 'Clubs.fees': 76 }])
  })

  it('answers an `or` filter over two cubes', async () => {
    const either = { or: [{ member: 'Members.id', operator: 'equals' as const, values: ['a'] }, { member: 'Loans.kind', operator: 'equals' as const, values: ['film'] }] }
    expect(await run({ measures: ['Branches.budget', 'Loans.count'], filters: [either] })).toEqual([{ 'Branches.budget': 200, 'Loans.count': 4 }])
  })

  it('compares text the way its column does', async () => {
    expect(await run({ measures: ['Members.dues', 'Loans.shelves', 'Loans.firstShelf', 'Loans.lastShelf'] })).toEqual([
      { 'Members.dues': 65, 'Loans.shelves': 3, 'Loans.firstShelf': 'x', 'Loans.lastShelf': 'Z' }
    ])
  })

  it('counts a member once when one collection groups it and another filters it', async () => {
    expect(await run({
      measures: ['Members.avgDues', 'Members.count'], dimensions: ['Loans.kind'], order: { 'Loans.kind': 'asc' },
      filters: [{ member: 'Badges.id', operator: 'equals', values: ['gold'] }]
    })).toEqual([
      { 'Loans.kind': 'book', 'Members.avgDues': 10, 'Members.count': 1 },
      { 'Loans.kind': 'film', 'Members.avgDues': 25, 'Members.count': 2 }
    ])
  })

  it('uses the comparison a join declares to find the members of the filtered loans', async () => {
    layer = newLayer()
    registerLibrary(layer, { loanJoin: lt })
    // 'a' and 'b' sort before the member of the loan of 10 days, 'c'.
    expect(await run({
      measures: ['Members.dues', 'Members.count'], filters: [{ member: 'Loans.id', operator: 'equals', values: ['5'] }]
    })).toEqual([{ 'Members.dues': 20, 'Members.count': 2 }])
  })

  const only = (member: string, ...values: string[]): Filter => ({ member, operator: values.length > 0 ? 'equals' : 'set', values })

  // Expected rows list the dimensions first and then the measures.
  it.each<[string, SemanticQuery, unknown[][], LibraryOptions?]>([
    ['applies a filter on members to their cards', {
      measures: ['Members.dues', 'Loans.days', 'Cards.credit'], filters: [only('Members.id', 'c'), only('Loans.kind')]
    }, [[40, 10, 0]]],
    ['keeps the loans of a member without a card', {
      measures: ['Loans.lengths', 'Loans.avgDays', 'Members.dues'], dimensions: ['Cards.id']
    }, [[null, 1, 10, 45], ['1', 3, 3, 10], ['2', 1, 1, 10]]],
    ['keeps the clubs of a member without a card', {
      measures: ['Clubs.fees', 'Branches.budget'], dimensions: ['Cards.id']
    }, [[null, 6, 140], ['1', 6, 100], ['2', 0, 100]]],
    ['keeps a member with a card and without a club', {
      measures: ['Cards.credit', 'Members.dues'], dimensions: ['Clubs.id', 'Loans.member']
    }, [[null, 'b', 8, 10], ['chess', 'a', 7, 10], ['film', 'a', 7, 10]], { onlyCardHolders: true }],
    ['adds up a branch for each member who borrows', {
      measures: ['Branches.budget', 'Members.dues'], dimensions: ['Loans.member']
    }, [['a', 100, 10], ['b', 100, 10], ['c', 100, 40]]],
    ['counts no loan for a branch without members', {
      measures: ['Loans.lengths'], dimensions: ['Branches.size']
    }, [[40, 0], [100, 5]]],
    ['shows no credit for a branch without members', {
      measures: ['Branches.lowest', 'Cards.credit'], dimensions: ['Branches.size']
    }, [[40, 40, null], [100, 100, 15]]],
    ['averages branches once for each club', {
      measures: ['Branches.avgBudget', 'Clubs.fees'], dimensions: ['Clubs.id']
    }, [[null, 80, 0], ['chess', 100, 6], ['empty', null, 70], ['film', 100, 0]]],
    ['adds up a member of two hidden clubs once', {
      measures: ['Cards.highest', 'Members.dues'], dimensions: ['Clubs.id']
    }, [[null, 8, 15], ['chess', 7, 50], ['film', 7, 10]]],
    ['relates cards to branches over their members and not over a club', {
      measures: ['Cards.credit', 'Loans.lengths'], filters: [{ member: 'Branches.id', operator: 'notEquals', values: ['south'] }]
    }, [[15, 4]], { clubChair: true }],
    ['counts the members and loans of a branch over one path', {
      measures: ['Loans.count', 'Members.count'], dimensions: ['Branches.id'], filters: [only('Loans.kind')]
    }, [['empty', 0, 0], ['north', 4, 2], ['south', 1, 2]], { clubChair: true }],
    ['keeps a filter on loans away from the totals of their members and branches', {
      measures: ['Branches.budget', 'Members.count', 'Loans.count'], dimensions: ['Branches.id'], filters: [only('Loans.kind', 'film')]
    }, [['empty', 40, 0, 0], ['north', 100, 2, 1], ['south', 100, 2, 1]]],
    ['counts each shelf once when filtering on total loan days', {
      measures: ['Branches.budget', 'Loans.days', 'Shelves.size'], dimensions: ['Branches.id'],
      filters: [{ member: 'Loans.days', operator: 'gt', values: [1] }]
    }, [['north', 100, 10, 70], ['south', 100, 10, 50]]],
    ['filters on total shelf size after adding up each branch once', {
      measures: ['Branches.budget', 'Loans.days', 'Shelves.size'], dimensions: ['Branches.id'],
      filters: [{ member: 'Shelves.size', operator: 'gt', values: [55] }]
    }, [['north', 100, 10, 70]]],
    ['counts the three loans from the selected shelf without repeating the shelf or branch', {
      measures: ['Branches.budget', 'Loans.days', 'Shelves.size'], dimensions: ['Branches.id'], filters: [only('Shelves.id', 'x')]
    }, [['north', 100, 6, 30]]],
    ['applies a filter on members to their loans and not to their branches', {
      measures: ['Branches.budget', 'Members.count', 'Loans.count'], dimensions: ['Branches.id'], filters: [only('Members.id', 'a')]
    }, [['empty', 40, 0, 0], ['north', 100, 1, 3], ['south', 100, 0, 0]]],
    ['keeps a branch whose members a filter leaves out, without a kind of loan', {
      measures: ['Branches.budget', 'Members.count', 'Loans.count'], dimensions: ['Branches.id', 'Loans.kind'], filters: [only('Members.id', 'a')]
    }, [['empty', null, 40, 0, 0], ['north', 'book', 100, 1, 2], ['north', 'film', 100, 1, 1], ['south', null, 100, 0, 0]]],
    ['leaves out members without a loan that passes the filter', {
      measures: ['Branches.budget', 'Members.count', 'Loans.count'], dimensions: ['Members.id'], filters: [only('Loans.kind', 'film')]
    }, [['a', 100, 1, 1], ['c', 100, 1, 1]]],
    ['applies a filter on loans to every total that their kind groups', {
      measures: ['Branches.budget', 'Members.count', 'Loans.count'], dimensions: ['Loans.kind'], filters: [only('Loans.kind', 'film')]
    }, [['film', 200, 2, 2]]],
    ['adds up loans once when only a filter reads the members', {
      measures: ['Badges.members', 'Loans.days'], filters: [{ member: 'Members.count', operator: 'gt', values: [1] }]
    }, [[2, 20]], { clubChair: true }],
    ['adds up the members of a branch whose loans a filter reads', {
      measures: ['Branches.budget', 'Members.dues'], dimensions: ['Branches.id'], filters: [only('Loans.kind')]
    }, [['north', 100, 20], ['south', 100, 40]]],
    ['applies a filter on members to every total when a filter on loans needs them', {
      measures: ['Branches.budget', 'Members.dueRates'], dimensions: ['Branches.id'], filters: [only('Members.id', 'a', 'b'), only('Loans.kind')]
    }, [['north', 100, 1]], { oneWay: true }],
    ['keeps the group without a card when only a filter names the badges', {
      measures: ['Cards.highest', 'Cards.credit'], dimensions: ['Cards.id'],
      filters: [{ member: 'Badges.id', operator: 'notEquals', values: ['silver'] }]
    }, [[null, null, null], ['1', 7, 7]]],
    ['keeps the branch matched by a separate condition on the same member field', {
      measures: ['Branches.count', 'Members.dueRates', 'Loans.avgDays'], dimensions: ['Branches.id'],
      filters: [only('Members.id', 'a'), { or: [only('Branches.id', 'south'), only('Members.id', 'b')] }]
    }, [['north', 1, null, 3], ['south', 1, null, 0]]],
    ['reads each condition of a group on its own', {
      measures: ['Members.dues', 'Loans.shelves'], dimensions: ['Branches.id'],
      filters: [{ and: [only('Branches.id', 'north', 'empty'), only('Loans.kind', 'book')] }]
    }, [['empty', null, 0], ['north', 20, 1]]],
    ['tells members apart by a key part that is a function', {
      measures: ['Loans.avgDays', 'Members.dues'], dimensions: ['Loans.kind'], filters: [only('Loans.id', '3')]
    }, [['film', 4, 10]], { twoPartKey: true }],
    ['lists the average of a member for each loan without grouping', {
      measures: ['Members.avgDues', 'Members.listedDues'], dimensions: ['Loans.id'], ungrouped: true
    }, [['1', 10, 10], ['2', 10, 10], ['3', 10, 10], ['4', 10, 10], ['5', 40, 40]]],
    ['tells the dues of a member from a key with a similar name', {
      measures: ['Members.dues', 'Loans.avgDays'], dimensions: ['Branches.id', 'Loans.kind'], filters: [only('Loans.kind', 'book')]
    }, [['empty', null, null, 0], ['north', 'book', 20, 2], ['south', null, 45, 0]], { memberKey: 'DUES' }],
    ['keeps two uses of one table apart', {
      measures: ['Branches.avgBudget', 'Cards.credits']
    }, [[80, 2]], { onlyCardHolders: true }],
    ['ranks the total dues of a member', {
      measures: ['Members.duesRank', 'Loans.count', 'Badges.awards'], dimensions: ['Members.id'], filters: [only('Members.id', 'c')]
    }, [['c', 1, 1, 1]]]
  ])('%s', async (_, query, expected, options = {}) => {
    layer = newLayer()
    registerLibrary(layer, options)
    const { dimensions = [], measures = [] } = query
    const rows = await run({ ...query, order: Object.fromEntries(dimensions.map(dimension => [dimension, 'asc' as const])) })
    expect(rows.map(row => [...dimensions, ...measures].map(member => row[member]))).toEqual(expected)
  })

  it('tells the dues of a member from a key with the same name', async () => {
    db.exec("DELETE FROM members WHERE id IN ('b', 'c')")
    layer = newLayer()
    registerLibrary(layer, { memberKey: 'dues' })
    expect(await run({
      measures: ['Members.dues', 'Loans.avgDays'], dimensions: ['Branches.id', 'Loans.kind'],
      filters: [only('Loans.kind', 'book')], order: { 'Branches.id': 'asc' }
    })).toEqual([
      { 'Branches.id': 'empty', 'Loans.kind': null, 'Members.dues': null, 'Loans.avgDays': 0 },
      { 'Branches.id': 'north', 'Loans.kind': 'book', 'Members.dues': 10, 'Loans.avgDays': 2.5 },
      { 'Branches.id': 'south', 'Loans.kind': null, 'Members.dues': 5, 'Loans.avgDays': 0 }
    ])
  })

  it('keeps a branch matched by its shelves when the loan subtotal has a filter', async () => {
    // Each branch has a shelf. Only north has a book loan.
    db.exec("DELETE FROM loans WHERE id NOT IN ('1', '5')")
    expect(await run({
      measures: ['Branches.budget', 'Loans.days', 'Shelves.size'], dimensions: ['Branches.id'],
      filters: [only('Loans.kind', 'book')], order: { 'Branches.id': 'asc' }
    })).toEqual([
      { 'Branches.id': 'north', 'Branches.budget': 100, 'Loans.days': 2, 'Shelves.size': 30 },
      { 'Branches.id': 'south', 'Branches.budget': 100, 'Loans.days': null, 'Shelves.size': 50 }
    ])
  })

  it('omits the shelf when the borrower required by the loan is hidden', async () => {
    db.exec('UPDATE members SET org = 2')
    layer = newLayer()
    registerLibrary(layer, { shelfLoans: true })
    expect(await run({
      measures: ['Members.dueRates', 'Cards.credit'], dimensions: ['Shelves.id']
    })).toEqual([])
    expect(await run({
      measures: ['Loans.duesEach', 'Cards.credits'], dimensions: ['Shelves.id']
    })).toEqual([])
  })

  it('groups a loan by its own club even when the borrower belongs to another club', async () => {
    db.exec(`
      DELETE FROM loans WHERE id <> '4';
      UPDATE loans SET days = 20;
      DELETE FROM memberships;
      INSERT INTO memberships VALUES ('chess', 'b');
    `)
    layer = newLayer()
    registerLibrary(layer, { clubByKind: true })
    // The borrower plays chess, but no club matches the loan's kind (book).
    expect(await run({
      measures: ['Loans.days', 'Members.duesEach', 'Clubs.fees'], dimensions: ['Clubs.id']
    })).toEqual([{ 'Clubs.id': null, 'Loans.days': 20, 'Members.duesEach': 10, 'Clubs.fees': null }])
  })

  it('keeps members apart when a subquery gives them the same value', async () => {
    db.exec("UPDATE cards SET credit = 7; UPDATE members SET dues = 11 WHERE id = 'b'")
    const rows = await run({ measures: ['Members.dues', 'Loans.avgDays'], dimensions: ['Loans.credit'], order: { 'Members.dues': 'asc' } })
    expect(rows).toEqual([
      { 'Loans.credit': 7, 'Members.dues': 10, 'Loans.avgDays': 3 },
      { 'Loans.credit': 7, 'Members.dues': 11, 'Loans.avgDays': 1 },
      { 'Loans.credit': null, 'Members.dues': 40, 'Loans.avgDays': 10 }
    ])
  })

  it('tells members without dues from a group without members', async () => {
    db.exec("UPDATE members SET dues = NULL WHERE id IN ('a', 'b')")
    expect(await run({
      measures: ['Members.dues', 'Members.avgDues', 'Loans.avgDays', 'Members.duesEach'], dimensions: ['Loans.kind'], order: { 'Loans.kind': 'asc' }
    })).toEqual([
      { 'Loans.kind': 'book', 'Members.dues': null, 'Members.avgDues': 0, 'Loans.avgDays': 2, 'Members.duesEach': null },
      { 'Loans.kind': 'film', 'Members.dues': 40, 'Members.avgDues': 40, 'Loans.avgDays': 7, 'Members.duesEach': 20 }
    ])
  })

  it.each<[string, SemanticQuery, number, LibraryOptions?]>([
    ['a calculated measure that only reads another cube', { measures: ['Loans.memberDues', 'Branches.budget'] }, 1],
    ['a cube that a subtotal reads on the way to another', {
      measures: ['Loans.lengths', 'Members.count'], dimensions: ['Cards.id', 'Branches.id']
    }, 4, { clubChair: true }]
  ])('still answers for %s', async (_, query, rows, options = {}) => {
    layer = newLayer()
    registerLibrary(layer, options)
    expect(await run(query)).toHaveLength(rows)
  })

  it.each(['mf_group_1', 'mf_rows'])('still answers when a membership table is called %s', async membershipsTable => {
    db.exec(`ALTER TABLE memberships RENAME TO ${membershipsTable}`)
    layer = newLayer()
    registerLibrary(layer, { membershipsTable })
    expect(await run({
      measures: ['Branches.budget', 'Members.dueRates'], dimensions: ['Branches.id'],
      filters: [only('Clubs.id', 'chess')], order: { 'Branches.id': 'asc' }
    })).toEqual([
      { 'Branches.id': 'north', 'Branches.budget': 100, 'Members.dueRates': 1 },
      { 'Branches.id': 'south', 'Branches.budget': 100, 'Members.dueRates': 1 }
    ])
  })

  it.each<[string, string?]>([
    ['mf_group_1'], ['mf_rows'], ['members_keys'], ['MEMBERS_PK_AGG'], ['members_keys', 'borrowers']
  ])('still answers when a table has the generated name %s', async (membersTable, membersAlias) => {
    db.exec(`ALTER TABLE members RENAME TO ${membersTable}`)
    layer = newLayer()
    registerLibrary(layer, { membersTable, membersAlias })
    expect(await run({ measures: ['Members.dues', 'Loans.avgDays'] })).toHaveLength(1)
    expect(await run({ measures: ['Members.dues', 'Loans.avgDays'], dimensions: ['Loans.kind'] })).toHaveLength(2)
    expect(await run({
      measures: ['Branches.budget', 'Loans.avgDays'], filters: [{ member: 'Members.id', operator: 'equals', values: ['a'] }]
    })).toHaveLength(1)
  })
})
