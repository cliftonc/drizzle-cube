import Database from 'better-sqlite3'
import { aliasedTable, and, eq, gt, isNotNull, lt, not, or, sql, type AnyColumn } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { SemanticLayerCompiler } from '../src/server/compiler'
import { defineCube } from '../src/server/cube-utils'
import type { CubeJoin, Filter, QueryContext, SecurityContext, SemanticQuery } from '../src/server/types'
import { onRowLevelJoin } from './helpers/row-level-filter'
import { getTestDatabaseType } from './helpers/test-database'

const branches = sqliteTable('branches', { id: text().primaryKey(), org: integer(), budget: integer() })
const badges = sqliteTable('badges', { id: text().primaryKey(), org: integer() })
const awardsTable = sqliteTable('awards', { badge: text(), member: text(), org: integer() })
const cards = sqliteTable('cards', { id: text().primaryKey(), member: text(), credit: integer() })
const clubs = sqliteTable('clubs', { id: text().primaryKey(), org: integer(), fee: integer(), chair: text() })
const shelves = sqliteTable('shelves', { id: text().primaryKey(), size: integer(), org: integer() })
const loans = sqliteTable('loans', {
  id: text().primaryKey(), org: integer(), member: text(), kind: text(), days: integer(), shelf: text()
})

interface LibraryOptions {
  oneMemberPerBranch?: boolean
  memberScope?: 'north' | 'or' | 'not' | 'self' | 'user'
  /** Anyone else sees only the members of the north branch. */
  isAdmin?: (context: SecurityContext) => boolean
  scopedShelves?: boolean
  positiveSizes?: boolean
  sharedClubs?: 'all' | 'paid'
  requireLoan?: true | 'onlyJoin'
  secureMemberships?: boolean
  sharedMembers?: boolean
  membersTable?: string
  membersAlias?: string
  awardsAlias?: string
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

const org = (ctx: QueryContext) => Number(ctx.securityContext.org)

/** The tables of members and their club memberships, which a library can rename or alias */
function memberTables(options: LibraryOptions) {
  const memberships = sqliteTable(options.membershipsTable ?? 'memberships', { club: text(), member: text(), org: integer() })
  const membersTable = sqliteTable(options.membersTable ?? 'members', {
    id: text().primaryKey(), org: integer(), branch: text(), dues: integer()
  })
  const members = options.membersAlias ? aliasedTable(membersTable, options.membersAlias) : membersTable
  return { memberships, members }
}
type MemberTables = ReturnType<typeof memberTables>

/** A library: branches have members, who borrow items from a shelf, earn badges, join clubs and can have a card. */
function registerLibrary(layer: SemanticLayerCompiler, options: LibraryOptions = {}) {
  const tables = memberTables(options)
  layer.registerCube(branchesCube(options, tables))
  layer.registerCube(membersCube(options, tables))
  layer.registerCube(loansCube(options, tables))
  layer.registerCube(shelvesCube(options))
  layer.registerCube(cardsCube())
  layer.registerCube(clubsCube(options, tables))
  layer.registerCube(badgesCube(options, tables))
}

function branchesCube(options: LibraryOptions, { members }: MemberTables) {
  return defineCube('Branches', {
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
    joins: { Members: { targetCube: 'Members', relationship: options.oneMemberPerBranch ? 'hasOne' : 'hasMany', on: [{ source: branches.id, target: members.branch }] } }
  })
}

/** The members a context sees, by the library's member scope */
function memberFilter(options: LibraryOptions, { members }: MemberTables, ctx: QueryContext) {
  const own = eq(members.org, org(ctx))
  if (options.isAdmin && !options.isAdmin(ctx.securityContext)) return and(own, eq(members.branch, 'north'))
  switch (options.memberScope) {
    case 'north': return and(eq(members.branch, 'north'), own, isNotNull(members.id))
    case 'self': return and(own, eq(members.id, String(ctx.securityContext.memberId)))
    case 'user': return and(own, eq(members.id, userId(ctx)))
    case 'or': return or(own, gt(members.dues, 0))
    case 'not': return not(own)
    default: return options.sharedMembers ? sql`${members.org} = ${org(ctx)} or ${members.org} is null` : own
  }
}

function userId(ctx: QueryContext): string {
  const user = ctx.securityContext.user
  if (!user || typeof user !== 'object' || !('id' in user)) throw new Error('Missing user')
  return String(user.id)
}

function membersCube(options: LibraryOptions, tables: MemberTables) {
  const { members } = tables
  return defineCube('Members', {
    sql: ctx => ({
      from: members,
      where: memberFilter(options, tables, ctx),
      joins: options.onlyCardHolders ? [{ table: cards, type: 'inner', on: eq(cards.member, members.id) }] : undefined
    }),
    dimensions: {
      [options.memberKey ?? 'id']: { name: 'id', type: 'string', sql: options.twoPartKey ? () => members.id : members.id, primaryKey: true },
      branch: { name: 'branch', type: 'string', sql: members.branch, primaryKey: options.twoPartKey },
      branchOrNone: { name: 'branchOrNone', type: 'string', sql: sql`coalesce(${members.branch}, 'none')` }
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
    joins: memberJoins(options, tables)
  })
}

function memberJoins(options: LibraryOptions, { members, memberships }: MemberTables): Record<string, CubeJoin> {
  const memberLoans: CubeJoin = {
    targetCube: 'Loans', relationship: 'hasMany', sqlJoinType: options.requireLoan ? 'inner' : undefined,
    on: [{ source: members.id, target: loans.member, as: options.loanJoin }]
  }
  return options.requireLoan === 'onlyJoin' ? { Loans: memberLoans } : {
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
}

function loansCube(options: LibraryOptions, { members }: MemberTables) {
  return defineCube('Loans', {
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
  })
}

function shelvesCube(options: LibraryOptions) {
  return defineCube('Shelves', {
    sql: ctx => ({
      from: shelves,
      where: options.scopedShelves ? eq(shelves.org, org(ctx)) : options.positiveSizes ? gt(shelves.size, 0) : undefined
    }),
    dimensions: { id: { name: 'id', type: 'string', sql: shelves.id, primaryKey: true } },
    joins: options.shelfLoans
      ? { Loans: { targetCube: 'Loans', relationship: 'hasMany', on: [{ source: shelves.id, target: loans.shelf }] } }
      : {},
    measures: {
      count: { name: 'count', type: 'countDistinct', sql: shelves.id },
      avgSize: { name: 'avgSize', type: 'avg', sql: shelves.size },
      size: { name: 'size', type: 'sum', sql: shelves.size }
    }
  })
}

function cardsCube() {
  return defineCube('Cards', {
    sql: () => ({ from: cards }),
    dimensions: { id: { name: 'id', type: 'string', sql: cards.id, primaryKey: true } },
    measures: {
      credit: { name: 'credit', type: 'sum', sql: cards.credit },
      highest: { name: 'highest', type: 'max', sql: cards.credit },
      credits: { name: 'credits', type: 'countDistinct', sql: sql`coalesce(${cards.credit}, 0)` }
    }
  })
}

function clubsCube(options: LibraryOptions, { members }: MemberTables) {
  return defineCube('Clubs', {
    sql: ctx => ({
      from: clubs,
      where: options.sharedClubs === 'paid' ? gt(clubs.fee, 0) : options.sharedClubs ? undefined : eq(clubs.org, org(ctx))
    }),
    dimensions: { id: { name: 'id', type: 'string', sql: clubs.id, primaryKey: true } },
    measures: {
      count: { name: 'count', type: 'countDistinct', sql: clubs.id },
      fees: { name: 'fees', type: 'sum', sql: clubs.fee },
      avgFee: { name: 'avgFee', type: 'avg', sql: clubs.fee }
    },
    joins: options.clubChair
      ? { Members: { targetCube: 'Members', relationship: 'belongsTo', on: [{ source: clubs.chair, target: members.id }] } }
      : {}
  })
}

function badgesCube(options: LibraryOptions, { members }: MemberTables) {
  const awards = options.awardsAlias ? aliasedTable(awardsTable, options.awardsAlias) : awardsTable
  return defineCube('Badges', {
    sql: ctx => ({
      from: badges,
      where: options.memberScope === 'north' ? and(eq(badges.org, org(ctx)), isNotNull(badges.id)) : eq(badges.org, org(ctx)),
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
  })
}

// Parents and children whose keys match by case, type affinity, both parts of a key or the child's collation, or children without a key

function keyTables(kind: string) {
  const numeric = kind === 'affinity'
  const keyless = kind === 'keyless'
  const parents = sqliteTable('parents', { id: numeric ? integer().primaryKey() : text().primaryKey(), org: integer() })
  const children = sqliteTable('children', { id: keyless ? integer().notNull() : integer().primaryKey(), parent: text(), org: integer() })
  return { parents, children }
}

function createKeyTables(kind: string) {
  const numeric = kind === 'affinity'
  const childCollation = kind === 'child collation'
  const keyless = kind === 'keyless'
  return `CREATE TABLE parents (id ${numeric ? 'INTEGER' : childCollation || keyless ? 'TEXT' : 'TEXT COLLATE NOCASE'} PRIMARY KEY, org INTEGER);
      CREATE TABLE children (id INTEGER ${keyless ? 'NOT NULL' : 'PRIMARY KEY'}, parent TEXT ${childCollation ? 'COLLATE NOCASE' : ''}, org INTEGER);`
}

function insertKeyRows(kind: string) {
  const numeric = kind === 'affinity'
  const keyless = kind === 'keyless'
  return `INSERT INTO parents VALUES (${numeric ? "1" : "'A'"}, 1), (${numeric ? "2" : "'B'"}, 1);
      INSERT INTO children VALUES (1, '${numeric ? "1" : "A"}', 1), (2, '${numeric ? "01" : keyless ? "A" : "a"}', 1);`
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

  it('counts card credit only for borrowers with a loan in the group, even for a null kind', async () => {
    layer = newLayer()
    registerLibrary(layer, { shelfLoans: true })
    db.exec("DELETE FROM loans WHERE id != '1'")
    const query = {
      measures: ['Members.count', 'Cards.credit'], dimensions: ['Loans.kind'], order: { 'Loans.kind': 'asc' }
    } satisfies SemanticQuery
    const book = { 'Loans.kind': 'book', 'Members.count': 1, 'Cards.credit': 7 }
    expect(await run(query)).toEqual([book])
    db.exec("INSERT INTO loans VALUES ('7', 1, 'a', NULL, 1, 'x')")
    expect(await run(query)).toEqual([{ ...book, 'Loans.kind': null }, book])
  })

  it.each([false, true])('requires a match through the only member of a branch to a shelf (scoped %s)', async scopedShelves => {
    if (scopedShelves) db.exec('ALTER TABLE shelves ADD COLUMN org INTEGER DEFAULT 1')
    db.exec("DELETE FROM members WHERE id IN ('b', 'c'); DELETE FROM loans WHERE id NOT IN ('1', '2')")
    layer = newLayer()
    registerLibrary(layer, { oneMemberPerBranch: true, shelfLoans: true, scopedShelves })
    expect(await run({ measures: ['Branches.budget', 'Shelves.avgSize'] })).toEqual([
      { 'Branches.budget': 100, 'Shelves.avgSize': 30 }
    ])
  })

  it('counts awards only for members who reach a required shelf', async () => {
    db.exec("DELETE FROM loans WHERE id = '5'")
    expect(await run({ measures: ['Badges.awards', 'Shelves.avgSize'] })).toEqual([
      { 'Badges.awards': 2, 'Shelves.avgSize': 35 }
    ])
  })

  // Under declared joins (Badges -> Members INNER, Members -> Loans LEFT, Loans -> Shelves INNER),
  // only member 'a' has both a badge and remaining loans (1, 2, 3 on shelves x, y) after loan 5 is deleted.
  it('follows declared joins across scoped shelves, loans and awards', async () => {
    db.exec("ALTER TABLE shelves ADD COLUMN org INTEGER DEFAULT 1; DELETE FROM loans WHERE id = '5'")
    layer = newLayer()
    registerLibrary(layer, { scopedShelves: true })
    expect(await run({ measures: ['Shelves.size', 'Loans.count', 'Badges.awards'] })).toEqual([
      { 'Shelves.size': 70, 'Loans.count': 3, 'Badges.awards': 2 }
    ])
  })

  it.each([
    ['nothing else', {}],
    ['an undefined field', { user: undefined }],
    ['an empty field', { user: null }],
    ['a field that no cube reads', { user: 'u1', role: undefined }]
  ])('keeps identical joined totals when the context has %s', async (_, context) => {
    db.exec("ALTER TABLE shelves ADD COLUMN org INTEGER DEFAULT 1; DELETE FROM loans WHERE id = '5'")
    layer = newLayer()
    registerLibrary(layer, { scopedShelves: true, memberScope: 'north' })
    expect((await layer.execute({ measures: ['Shelves.size', 'Loans.count', 'Badges.awards'] }, { org: 1, ...context })).data).toEqual([
      { 'Shelves.size': 70, 'Loans.count': 3, 'Badges.awards': 2 }
    ])
  })

  it.each([
    ['self', { memberId: 'a' }],
    ['self', { memberId: 7 }],
    ['user', { user: { id: 'a' } }]
  ] as const)('keeps a member restriction from %s with context %j', async (memberScope, context) => {
    if ('memberId' in context && context.memberId === 7) {
      db.exec("UPDATE members SET id = '7' WHERE id = 'a'; UPDATE loans SET member = '7' WHERE member = 'a'")
    }
    layer = newLayer()
    registerLibrary(layer, { memberScope })
    const measures = ['Members.dues', 'Branches.avgBudget', 'Loans.avgDays']
    expect((await layer.execute({ measures }, { org: 1, ...context })).data).toEqual([
      { 'Members.dues': 10, 'Branches.avgBudget': 100, 'Loans.avgDays': 3 }
    ])
  })

  class Account {
    [key: string]: unknown
    #role = 'guest'
    constructor(readonly org: number) {}
    hasRole(role: string) { return this.#role === role }
  }

  const guest = { org: 1 }
  const guests = new WeakSet<SecurityContext>([guest])

  it.each<[string, (context: SecurityContext) => boolean, SecurityContext]>([
    ['a field that can be missing', context => 'admin' in context, { org: 1 }],
    ['its own fields', context => Object.hasOwn(context, 'admin'), { org: 1 }],
    ['a list of its fields', context => Object.keys(context).length > 1, { org: 1 }],
    ['a method that reads a private field', context => context instanceof Account && context.hasRole('admin'), new Account(1)],
    ['a lookup of the context itself', context => !guests.has(context), guest]
  ])('keeps a member restriction that depends on %s', async (_, isAdmin, context) => {
    layer = newLayer()
    registerLibrary(layer, { isAdmin })
    const measures = ['Members.dues', 'Branches.avgBudget', 'Loans.avgDays']
    expect((await layer.execute({ measures }, context)).data).toEqual([
      { 'Members.dues': 20, 'Branches.avgBudget': 100, 'Loans.avgDays': 2.5 }
    ])
  })

  /** Visits have no restriction of their own: one is to a branch of another tenant. A gift can come without a visit. */
  function registerVisits(relationship: 'belongsTo' | 'hasOne') {
    const visits = sqliteTable('visits', { id: text().primaryKey(), branch: text() })
    const gifts = sqliteTable('gifts', { id: text().primaryKey(), visit: text(), worth: integer() })
    db.exec(`
      CREATE TABLE visits (id TEXT PRIMARY KEY, branch TEXT);
      CREATE TABLE gifts (id TEXT PRIMARY KEY, visit TEXT, worth INTEGER);
      INSERT INTO visits VALUES ('v1', 'north'), ('v2', 'other');
      INSERT INTO gifts VALUES ('g1', 'v1', 100), ('g2', NULL, 200);
    `)
    const { Branches, Members, Loans } = Object.fromEntries(layer.getAllCubes({ org: 1 }).map(cube => [cube.name, cube]))
    if (!Branches.joins || !Members.joins) throw new Error('Missing library joins')
    layer = newLayer()
    layer.registerCube(defineCube('Gifts', {
      sql: () => ({ from: gifts }),
      dimensions: { id: { name: 'id', type: 'string', sql: gifts.id, primaryKey: true } },
      measures: { worth: { name: 'worth', type: 'sum', sql: gifts.worth } },
      joins: { Visits: { targetCube: 'Visits', relationship: 'belongsTo', sqlJoinType: 'left', on: [{ source: gifts.visit, target: visits.id }] } }
    }))
    layer.registerCube(defineCube('Visits', {
      sql: () => ({ from: visits }),
      dimensions: { id: { name: 'id', type: 'string', sql: visits.id, primaryKey: true } },
      measures: { count: { name: 'count', type: 'countDistinct', sql: visits.id } },
      joins: { Branches: { targetCube: 'Branches', relationship, sqlJoinType: relationship === 'hasOne' ? 'inner' : undefined, on: [{ source: visits.branch, target: branches.id }] } }
    }))
    layer.registerCube({ ...Branches, joins: {
      Members: Branches.joins.Members,
      Visits: { targetCube: 'Visits', relationship: 'hasMany', on: [{ source: branches.id, target: visits.branch }] }
    } })
    layer.registerCube({ ...Members, joins: { Loans: Members.joins.Loans } })
    layer.registerCube({ ...Loans, measures: { avgDays: Loans.measures.avgDays }, joins: {} })
  }

  // Visits is primary and joins Branches via INNER (both belongsTo and hasOne with sqlJoinType: 'inner'),
  // keeping only branch 'north' (v1) and excluding org-2 visit v2 and unvisited branch 'south'.
  it.each([
    ['belongsTo', 20, 2.5], ['hasOne', 20, 2.5]
  ] as const)('keeps the branch restriction on visits when a loan subtotal also joins branches (%s)', async (relationship, dues, days) => {
    registerVisits(relationship)
    const measures = ['Members.dues', 'Visits.count', 'Loans.avgDays']
    expect(await run({ measures })).toEqual([{ 'Members.dues': dues, 'Visits.count': 1, 'Loans.avgDays': days }])
  })

  // Gifts LEFT JOIN Visits INNER JOIN Branches (org 1) excludes g2 (visit NULL) and v2 (org 2), keeping g1 (worth 100) and north loans (avgDays 2.5).
  it('limits gifts and loans to visits that reach a visible branch', async () => {
    registerVisits('belongsTo')
    expect(await run({ measures: ['Gifts.worth', 'Loans.avgDays'] })).toEqual([{ 'Gifts.worth': 100, 'Loans.avgDays': 2.5 }])
  })

  it.each([
    ['inner', 10], ['left', 10]
  ] as const)('keeps a branch filter on members and loans when adding the count of branches (%s join to members)', async (sqlJoinType, days) => {
    const { Loans, Members, Branches } = Object.fromEntries(layer.getAllCubes({ org: 1 }).map(cube => [cube.name, cube]))
    if (!Loans.joins || !Members.joins) throw new Error('Missing library joins')
    layer = newLayer()
    layer.registerCube({ ...Loans, measures: { days: Loans.measures.days }, joins: { Members: { ...Loans.joins.Members, sqlJoinType } } })
    layer.registerCube({ ...Members, joins: { Branches: { ...Members.joins.Branches, sqlJoinType: 'left' } } })
    layer.registerCube(Branches)
    const measures = ['Members.dues', 'Loans.days']
    const filters: Filter[] = [{ member: 'Branches.id', operator: 'equals', values: ['north'] }]
    const expected = { 'Members.dues': 20, 'Loans.days': 10 }
    expect(await run({ measures, filters })).toEqual([expected])
    // Adding Branches.count must preserve the report-level Branches.id = 'north' filter on Loans.days.
    expect(await run({ measures: [...measures, 'Branches.count'], filters })).toEqual([{ ...expected, 'Loans.days': days, 'Branches.count': 1 }])
  })

  it('limits branch totals to the members allowed by an internal inner join', async () => {
    layer = newLayer()
    registerLibrary(layer, { onlyCardHolders: true })
    expect(await run({ measures: ['Members.dues', 'Branches.avgBudget', 'Loans.avgDays'] })).toEqual([
      { 'Members.dues': 20, 'Branches.avgBudget': 100, 'Loans.avgDays': 2.5 }
    ])
    expect(await run({ measures: ['Loans.avgDays', 'Branches.avgBudget'] })).toEqual([
      { 'Loans.avgDays': 2.5, 'Branches.avgBudget': 100 }
    ])
  })

  it('applies the row filter from the plan optimiser before computing both totals', async () => {
    layer = new SemanticLayerCompiler({
      drizzle: drizzle(db), engineType: 'sqlite',
      planOptimiser: {
        name: 'only-a',
        optimise(plan) {
          if (plan.type !== 'query') return plan
          return { ...plan, filters: [...plan.filters, { member: 'Members.id', operator: 'equals', values: ['a'] }] }
        }
      }
    })
    registerLibrary(layer)
    expect(await run({ measures: ['Members.dues', 'Loans.avgDays'], dimensions: ['Members.branch'] })).toEqual([
      { 'Members.branch': 'north', 'Members.dues': 10, 'Loans.avgDays': 3 }
    ])
  })

  it('recomputes both totals when the optimiser removes a grouping dimension', async () => {
    layer = new SemanticLayerCompiler({
      drizzle: drizzle(db), engineType: 'sqlite',
      planOptimiser: {
        name: 'overall',
        optimise: plan => plan.type === 'query' ? { ...plan, dimensions: [] } : plan
      }
    })
    registerLibrary(layer)
    expect(await run({ measures: ['Members.dues', 'Loans.avgDays'], dimensions: ['Members.branch'] })).toEqual([
      { 'Members.dues': 65, 'Loans.avgDays': 4 }
    ])
  })

  it('keeps shelves limited to visible loans when filtering on a total', async () => {
    db.exec("UPDATE loans SET org = 2 WHERE id NOT IN ('1', '2')")
    const measures = ['Loans.count', 'Shelves.size']
    const expected = [{ 'Loans.count': 2, 'Shelves.size': 30 }]
    expect(await run({ measures })).toEqual(expected)
    expect(await run({ measures, filters: [{ member: 'Loans.days', operator: 'gt', values: [0] }] })).toEqual(expected)
  })

  it('keeps the loan restriction when a shelf has its own unrelated filter', async () => {
    db.exec("UPDATE loans SET org = 2 WHERE id NOT IN ('1', '2')")
    layer = newLayer()
    registerLibrary(layer, { positiveSizes: true })
    const measures = ['Shelves.size', 'Loans.count']
    const filters: Filter[] = [{ member: 'Shelves.size', operator: 'gte', values: [0] }]
    expect(await run({ measures, filters, dimensions: ['Shelves.id'] })).toEqual([
      { 'Shelves.id': 'x', 'Shelves.size': 30, 'Loans.count': 2 }
    ])
    expect(await run({ measures: [...measures, 'Loans.avgDays'] })).toEqual([
      { 'Shelves.size': 30, 'Loans.count': 2, 'Loans.avgDays': 2.5 }
    ])
  })

  it('keeps the borrowers of a keyed report when filtering on either total', async () => {
    layer = newLayer()
    registerLibrary(layer, { clubByKind: true })
    const measures = ['Loans.count', 'Members.dues']
    const expected = [{ 'Loans.count': 5, 'Members.dues': 60 }]
    expect(await run({ measures })).toEqual(expected)
    expect(await run({ measures, filters: [{ member: 'Loans.days', operator: 'gt', values: [0] }] })).toEqual(expected)
    expect(await run({ measures, filters: [{ member: 'Members.dues', operator: 'gt', values: [0] }] })).toEqual(expected)
  })

  // Loans -> Members is belongsTo (INNER): borrowers with loans are a (10), b (10), c (40), giving 2 distinct dues rates.
  it('computes a custom aggregate over joined borrowers when a keyed plan cannot compute it', async () => {
    layer = newLayer()
    registerLibrary(layer, { clubByKind: true })
    const measures = ['Loans.count', 'Members.rates']
    const expected = [{ 'Loans.count': 5, 'Members.rates': 2 }]
    expect(await run({ measures })).toEqual(expected)
    expect(await run({ measures, filters: [{ member: 'Members.rates', operator: 'gte', values: [1] }] })).toEqual(expected)
    expect(await run({ measures, filters: [{ member: 'Loans.days', operator: 'gt', values: [100] }] })).toEqual([])
  })

  it.each(['all', 'paid'] as const)('counts %s shared clubs through visible members only', async sharedClubs => {
    db.exec("DELETE FROM memberships; INSERT INTO memberships VALUES ('chess', 'a'), ('golf', 'z')")
    layer = newLayer()
    registerLibrary(layer, { sharedClubs })
    const measures = ['Members.count', 'Clubs.fees']
    expect(await run({ measures })).toEqual([{ 'Members.count': 4, 'Clubs.fees': 6 }])
    expect(await run({ measures }, 2)).toEqual([{ 'Members.count': 1, 'Clubs.fees': 900 }])
  })

  // Members is primary and joins Branches via belongsTo (INNER), so only branches with members (north 100 + south 100 = 200) contribute.
  it('counts a shared club once, and only for a member who joined it', async () => {
    const measures = ['Members.dues', 'Clubs.fees', 'Clubs.avgFee', 'Branches.budget']
    expect(await run({ measures })).toEqual([{ 'Members.dues': 65, 'Clubs.fees': 6, 'Clubs.avgFee': 6, 'Branches.budget': 200 }])
    expect(await run({ measures: measures.slice(0, 2) })).toEqual([{ 'Members.dues': 65, 'Clubs.fees': 6 }])
  })

  it('counts the clubs of visible members when the clubs belong to nobody', async () => {
    db.exec("INSERT INTO memberships VALUES ('golf', 'a'), ('empty', 'z')")
    layer = newLayer()
    registerLibrary(layer, { sharedClubs: 'all' })
    const measures = ['Members.dues', 'Clubs.fees', 'Branches.budget']
    expect(await run({ measures })).toEqual([{ 'Members.dues': 65, 'Clubs.fees': 1806, 'Branches.budget': 200 }])
    expect(await run({ measures }, 2)).toEqual([{ 'Members.dues': 900, 'Clubs.fees': 70, 'Branches.budget': 900 }])
  })

  // Worker w7 is missing and w2 is from another tenant. Only a limit on workers leaves out their entries.
  it.each([
    [false, [[1, 2, 3], [2, 0, 1]], [13, 4, 30]], [true, [[1, 1, 1], [2, 0, 0]], [5, 1, 30]]
  ] as const)('keeps the entries of missing workers when a subtotal of notes joins the workers (tenant limit %s)', async (isLimited, byKind, totals) => {
    const shifts = sqliteTable('shifts', { id: text().primaryKey(), day: integer(), kind: integer() })
    const entries = sqliteTable('entries', { id: text().primaryKey(), day: integer(), worker: text() })
    const workers = sqliteTable('workers', { id: text().primaryKey(), org: integer() })
    const notes = sqliteTable('notes', { id: text().primaryKey(), worker: text(), size: integer() })
    db.exec(`
      CREATE TABLE shifts (id TEXT PRIMARY KEY, day INTEGER, kind INTEGER);
      CREATE TABLE entries (id TEXT PRIMARY KEY, day INTEGER, worker TEXT);
      CREATE TABLE workers (id TEXT PRIMARY KEY, org INTEGER);
      CREATE TABLE notes (id TEXT PRIMARY KEY, worker TEXT, size INTEGER);
      INSERT INTO shifts VALUES ('s1', 10, 1), ('s2', 20, 2);
      INSERT INTO entries VALUES ('e1', 10, 'w1'), ('e2', 10, 'w2'), ('e3', 10, 'w7'), ('e4', 20, 'w7');
      INSERT INTO workers VALUES ('w1', 1), ('w2', 2);
      INSERT INTO notes VALUES ('n1', 'w1', 5), ('n2', 'w2', 8);
    `)
    layer = newLayer()
    layer.registerCube(defineCube('Shifts', {
      sql: () => ({ from: shifts }),
      dimensions: { id: { name: 'id', type: 'string', sql: shifts.id, primaryKey: true }, kind: { name: 'kind', type: 'number', sql: shifts.kind } },
      measures: { days: { name: 'days', type: 'sum', sql: shifts.day } },
      joins: { Entries: { targetCube: 'Entries', relationship: 'hasMany', on: [{ source: shifts.day, target: entries.day }] } }
    }))
    layer.registerCube(defineCube('Entries', {
      sql: () => ({ from: entries }),
      dimensions: { id: { name: 'id', type: 'string', sql: entries.id, primaryKey: true } },
      measures: { count: { name: 'count', type: 'countDistinct', sql: entries.id } },
      joins: { Workers: { targetCube: 'Workers', relationship: 'belongsTo', on: [{ source: entries.worker, target: workers.id }] } }
    }))
    layer.registerCube(defineCube('Workers', {
      sql: ctx => ({ from: workers, where: isLimited ? eq(workers.org, Number(ctx.securityContext.org)) : undefined }),
      dimensions: { id: { name: 'id', type: 'string', sql: workers.id, primaryKey: true } },
      measures: {},
      joins: { Notes: { targetCube: 'Notes', relationship: 'hasMany', on: [{ source: workers.id, target: notes.worker }] } }
    }))
    layer.registerCube(defineCube('Notes', {
      sql: () => ({ from: notes }),
      dimensions: { id: { name: 'id', type: 'string', sql: notes.id, primaryKey: true } },
      measures: { count: { name: 'count', type: 'countDistinct', sql: notes.id }, size: { name: 'size', type: 'sum', sql: notes.size } }
    }))
    const dimensions = ['Shifts.kind'], order = { 'Shifts.kind': 'asc' } as const
    expect(await run({ measures: ['Notes.count'], dimensions, order })).toEqual(byKind.map(([kind, count]) => ({ 'Shifts.kind': kind, 'Notes.count': count })))
    expect(await run({ measures: ['Notes.count', 'Entries.count'], dimensions, order })).toEqual(
      byKind.map(([kind, count, entered]) => ({ 'Shifts.kind': kind, 'Notes.count': count, 'Entries.count': entered })))
    expect(await run({ measures: ['Notes.size', 'Entries.count', 'Shifts.days'] })).toEqual([{ 'Notes.size': totals[0], 'Entries.count': totals[1], 'Shifts.days': totals[2] }])
  })

  // Card 2 is of a member without a visible club, and card 3 of nobody. Member 'c' has a club but no card.
  it.each([['right', 10], ['full', 50]] as const)('leaves out a card without a club member when a %s join adds it', async (sqlJoinType, dues) => {
    const { Cards, Members, Clubs } = Object.fromEntries(layer.getAllCubes({ org: 1 }).map(cube => [cube.name, cube]))
    if (!Members.joins) throw new Error('Missing library joins')
    layer = newLayer()
    layer.registerCube(Cards)
    layer.registerCube({ ...Members, joins: {
      Cards: { ...Members.joins.Cards, sqlJoinType }, Clubs: { ...Members.joins.Clubs, sqlJoinType: 'inner' }
    } })
    layer.registerCube(Clubs)
    expect(await run({ measures: ['Cards.credit', 'Members.dues', 'Clubs.fees'] })).toEqual([
      { 'Cards.credit': 7, 'Members.dues': dues, 'Clubs.fees': 6 }
    ])
  })

  it('keeps equal dues for different borrowers and refuses to count one borrower twice without a key', async () => {
    // Member a has two books, b has one. They each owe 10.
    const borrowers = sqliteTable('members', { id: text(), org: integer(), dues: integer() })
    const loansCube = layer.getAllCubes({ org: 1 }).find(cube => cube.name === 'Loans')!
    layer = newLayer()
    layer.registerCube({ ...loansCube, joins: {}, measures: { avgDays: loansCube.measures.avgDays } })
    layer.registerCube(defineCube('Borrowers', {
      sql: ctx => ({ from: borrowers, where: eq(borrowers.org, Number(ctx.securityContext.org)) }),
      dimensions: { id: { name: 'id', type: 'string', sql: borrowers.id } },
      measures: {
        dues: { name: 'dues', type: 'sum', sql: borrowers.dues },
        people: { name: 'people', type: 'countDistinct', sql: borrowers.id },
        position: { name: 'position', type: 'rowNumber', sql: borrowers.id }
      },
      joins: { Loans: { targetCube: 'Loans', relationship: 'hasMany', on: [{ source: borrowers.id, target: loans.member }] } }
    }))
    const measures = ['Borrowers.dues', 'Borrowers.people']
    const books: Filter = { member: 'Loans.kind', operator: 'equals', values: ['book'] }
    expect(await run({ measures, filters: [books] })).toEqual([{ 'Borrowers.dues': 20, 'Borrowers.people': 2 }])

    const filters = [onRowLevelJoin(books), { member: 'Borrowers.id', operator: 'equals', values: ['a'] }] satisfies Filter[]
    expect(await run({ measures: ['Borrowers.people'], filters })).toEqual([{ 'Borrowers.people': 1 }])
    expect(await run({ measures: ['Borrowers.people', 'Loans.avgDays'] })).toEqual([
      { 'Borrowers.people': 4, 'Loans.avgDays': 4 }
    ])
    const query = { measures, filters }
    const reasons = [{ code: 'server.errors.join.missingRecordKey', members: measures }]
    await expect(run(query)).rejects.toMatchObject({ name: 'QueryValidationError', reasons })
    await expect(layer.dryRun(query, { org: 1 })).rejects.toMatchObject({ reasons })
    expect(layer.validateQuery(query, { org: 1 })).toMatchObject({ isValid: false, reasons })
    const withPosition = [...measures, 'Borrowers.position']
    await expect(run({ measures: withPosition, filters })).rejects.toMatchObject({
      reasons: [{ code: 'server.errors.join.unsafeWindowTotals', members: measures }]
    })
    expect(await run({ measures: withPosition, filters: [books] })).toEqual([
      { 'Borrowers.dues': 20, 'Borrowers.people': 2, 'Borrowers.position': 1 }
    ])
  })

  it('still answers when a full join leads to a cube without a primary key', async () => {
    const { Loans, Members, Branches } = Object.fromEntries(layer.getAllCubes({ org: 1 }).map(cube => [cube.name, cube]))
    if (!Loans.joins || !Members.joins) throw new Error('Missing library joins')
    layer = newLayer()
    layer.registerCube({ ...Loans, dimensions: { kind: Loans.dimensions.kind }, measures: { days: Loans.measures.days }, joins: { Members: { ...Loans.joins.Members, sqlJoinType: 'full' } } })
    layer.registerCube({ ...Members, joins: { Branches: Members.joins.Branches } })
    layer.registerCube({ ...Branches, joins: {} })
    expect(await run({
      measures: ['Loans.days', 'Members.dues'], dimensions: ['Loans.kind'], order: { 'Loans.kind': 'asc' },
      filters: [{ member: 'Branches.budget', operator: 'gt', values: [1] }]
    })).toEqual([
      { 'Loans.kind': null, 'Loans.days': null, 'Members.dues': 5 },
      { 'Loans.kind': 'book', 'Loans.days': 6, 'Members.dues': 20 },
      { 'Loans.kind': 'film', 'Loans.days': 14, 'Members.dues': 50 }
    ])
  })

  it('keeps the original plan when clubs lead back to their members through a branch', async () => {
    const { Badges, Members, Clubs, Branches } = Object.fromEntries(layer.getAllCubes({ org: 1 }).map(cube => [cube.name, cube]))
    const toClubs = Members.joins?.Clubs
    if (!Members.joins || !toClubs?.through) throw new Error('Missing library joins')
    const { table, sourceKey, targetKey } = toClubs.through
    const flip = ({ source, target }: CubeJoin['on'][number]) => ({ source: target, target: source })
    layer = newLayer()
    layer.registerCube(Badges)
    layer.registerCube({ ...Members, joins: { Branches: Members.joins.Branches } })
    // Without a key, the clubs of a branch can't be told apart, so the planner tries to only check for their members.
    layer.registerCube({ ...Clubs, dimensions: {}, joins: {
      Members: { ...toClubs, targetCube: 'Members', through: { table, sourceKey: targetKey.map(flip), targetKey: sourceKey.map(flip) } },
      Branches: { targetCube: 'Branches', relationship: 'belongsTo', on: [{ source: clubs.chair, target: branches.id }] }
    } })
    layer.registerCube({ ...Branches, joins: {} })
    const query = { measures: ['Clubs.fees', 'Badges.awards'], dimensions: ['Members.branch'] }
    expect((await layer.dryRun(query, { org: 1 })).sql).toContain('LEFT JOIN "clubs_agg"')
  })

  // Two students share lesson l1. Student 'c', lesson 'l3' and slot 860 (pay 40) are linked to nothing, and 'z' is from another tenant.
  // Under left joins from Students or Lessons, reached slots are 800 (10) + 830 (20) = 30 (unlinked slot 860 is not reached).
  it.each([
    ['Students', 'left', 1112, 2, 30], ['Lessons', 'left', 112, 3, 30], ['Students', 'inner', 112, 2, 30], ['Lessons', 'inner', 112, 2, 30]
  ] as const)('adds up students and the time slots of their lessons once (link on %s, %s join)', async (linkedFrom, sqlJoinType, fees, count, pay) => {
    const students = sqliteTable('students', { id: text().primaryKey(), org: integer(), fee: integer() })
    const lessons = sqliteTable('lessons', { id: text().primaryKey(), org: integer(), at: integer({ mode: 'timestamp' }) })
    const slots = sqliteTable('slots', { at: integer({ mode: 'timestamp' }).primaryKey(), org: integer(), pay: integer() })
    const seats = sqliteTable('seats', { student: text(), lesson: text() })
    db.exec(`
      CREATE TABLE students (id TEXT PRIMARY KEY, org INTEGER, fee INTEGER);
      CREATE TABLE lessons (id TEXT PRIMARY KEY, org INTEGER, at INTEGER);
      CREATE TABLE slots (at INTEGER PRIMARY KEY, org INTEGER, pay INTEGER);
      CREATE TABLE seats (student TEXT, lesson TEXT);
      INSERT INTO students VALUES ('a', 1, 12), ('b', 1, 100), ('c', 1, 1000), ('z', 2, 5000);
      INSERT INTO lessons VALUES ('l1', 1, 800), ('l2', 1, 830), ('l3', 1, 830);
      INSERT INTO slots VALUES (800, 1, 10), (830, 1, 20), (860, 1, 40);
      INSERT INTO seats VALUES ('a', 'l1'), ('b', 'l1'), ('b', 'l2'), ('z', 'l2');
    `)
    const link = (targetCube: string, near: AnyColumn, own: AnyColumn, far: AnyColumn, target: AnyColumn): CubeJoin => ({
      targetCube, relationship: 'belongsToMany', sqlJoinType, on: [],
      through: { table: seats, sourceKey: [{ source: own, target: near }], targetKey: [{ source: far, target }] }
    })
    layer = newLayer()
    layer.registerCube(defineCube('Students', {
      sql: ctx => ({ from: students, where: eq(students.org, Number(ctx.securityContext.org)) }),
      dimensions: { id: { name: 'id', type: 'string', sql: students.id, primaryKey: true } },
      measures: { fees: { name: 'fees', type: 'sum', sql: students.fee } },
      joins: linkedFrom === 'Students' ? { Lessons: link('Lessons', seats.student, students.id, seats.lesson, lessons.id) } : {}
    }))
    layer.registerCube(defineCube('Lessons', {
      sql: ctx => ({ from: lessons, where: eq(lessons.org, Number(ctx.securityContext.org)) }),
      dimensions: {
        id: { name: 'id', type: 'string', sql: lessons.id, primaryKey: true },
        at: { name: 'at', type: 'time', sql: lessons.at }
      },
      measures: { count: { name: 'count', type: 'count', sql: lessons.id } },
      joins: {
        Slots: { targetCube: 'Slots', relationship: 'belongsTo', sqlJoinType, on: [{ source: lessons.at, target: slots.at }] },
        ...linkedFrom === 'Lessons' ? { Students: link('Students', seats.lesson, lessons.id, seats.student, students.id) } : {}
      }
    }))
    layer.registerCube(defineCube('Slots', {
      sql: ctx => ({ from: slots, where: eq(slots.org, Number(ctx.securityContext.org)) }),
      dimensions: { at: { name: 'at', type: 'time', sql: slots.at, primaryKey: true } },
      measures: { pay: { name: 'pay', type: 'sum', sql: slots.pay } }
    }))
    expect(await run({ measures: ['Students.fees', 'Lessons.count', 'Slots.pay'] })).toEqual([{ 'Students.fees': fees, 'Lessons.count': count, 'Slots.pay': pay }])
  })

  it('follows a filter across overlapping subtotals without revisiting the same join', async () => {
    db.exec(`
      INSERT INTO branches VALUES ('x', 1, 10);
      DELETE FROM loans WHERE id != '1';
      DELETE FROM awards WHERE badge != 'gold' OR member != 'a';
    `)
    const { Members, Loans, Shelves, Branches, Badges } = Object.fromEntries(
      layer.getAllCubes({ org: 1 }).map(cube => [cube.name, cube])
    )
    layer = newLayer()
    if (!Members.joins || !Badges.joins) throw new Error('Missing library joins')
    layer.registerCube({ ...Loans, name: 'Activity', measures: { count: Loans.measures.count }, joins: {} })
    layer.registerCube({ ...Members, name: 'Borrowers', joins: {
      Activity: { ...Members.joins.Loans, targetCube: 'Activity' }
    } })
    layer.registerCube({ ...Badges, joins: { Borrowers: { ...Badges.joins.Members, targetCube: 'Borrowers' } } })
    layer.registerCube({ ...Shelves, name: 'Stacks', joins: {
      Activity: { targetCube: 'Activity', relationship: 'hasMany', on: [{ source: shelves.id, target: loans.shelf }] },
      Zones: { targetCube: 'Zones', relationship: 'belongsTo', on: [{ source: shelves.id, target: branches.id }] }
    } })
    layer.registerCube({ ...Branches, name: 'Zones', joins: {} })
    expect(await run({
      measures: ['Borrowers.count', 'Zones.count', 'Badges.awards'],
      filters: [
        { or: [only('Borrowers.branch', 'north'), only('Activity.kind', 'film')] },
        { member: 'Zones.size', operator: 'gt', values: [1] }
      ]
    })).toEqual([{ 'Borrowers.count': 1, 'Zones.count': 1, 'Badges.awards': 1 }])
  })

  // The assignment is optional. The member total covers the members visible
  // under their own rule. The badge total counts only visible assignments.
  it('counts members without a badge when both tenant filters include other conditions', async () => {
    layer = newLayer()
    registerLibrary(layer, { memberScope: 'north' })
    const measures = ['Members.count', 'Badges.members']
    const expected = [{ 'Members.count': 2, 'Badges.members': 1 }]
    expect(await run({ measures })).toEqual(expected)
    expect(await run({ measures: [...measures].reverse() })).toEqual(expected)
  })

  it.each(['or', 'not'] as const)('keeps the badge path when the member filter uses %s', async memberScope => {
    layer = newLayer()
    registerLibrary(layer, { memberScope })
    const measures = ['Members.count', 'Badges.members']
    const [visible] = await run({ measures: ['Members.count'] })
    expect(visible).toEqual({ 'Members.count': memberScope === 'or' ? 5 : 1 })
    expect(await run({ measures })).toEqual([{ ...visible, 'Badges.members': memberScope === 'or' ? 2 : 0 }])
  })

  it('keeps an empty branch when counting branches and their members', async () => {
    const b = 'Branches.count', m = 'Members.count'
    db.exec("INSERT INTO members VALUES ('orphan', 1, NULL, 10), ('hidden', 2, 'empty', 10)")
    for (const measures of [[b, m], [m, b]]) {
      expect(await run({ measures })).toEqual([{ [b]: 3, [m]: 4 }])
      expect(await run({ measures, filters: [only('Branches.id', 'empty')] })).toEqual([{ [b]: 1, [m]: 0 }])
      expect(await run({ measures, filters: [only('Members.id', 'a')] })).toEqual([{ [b]: 1, [m]: 1 }])
      expect(await run({ measures, filters: [{ member: 'Members.id', operator: 'notSet', values: [] }] }))
        .toEqual([{ [b]: 0, [m]: 0 }])
      expect(await run({ measures }, 2)).toEqual([{ [b]: 1, [m]: 1 }])
    }
  })

  it('keeps empty branches when the member table has an alias', async () => {
    layer = newLayer()
    registerLibrary(layer, { membersAlias: 'borrowers' })
    expect(await run({ measures: ['Members.count', 'Branches.count'] })).toEqual([
      { 'Branches.count': 3, 'Members.count': 4 }
    ])
  })

  it.each([
    { kind: 'case', childrenCount: 2 },
    { kind: 'case', childrenCount: 2, inferred: true },
    { kind: 'affinity', childrenCount: 2 },
    { kind: 'composite', childrenCount: 2 },
    { kind: 'child collation', childrenCount: 1 },
    { kind: 'affinity', childrenCount: 2, preferred: true },
    { kind: 'child collation', childrenCount: 1, preferred: true },
    { kind: 'keyless', childrenCount: 2, oneWay: true },
    { kind: 'keyless', childrenCount: 2 }
  ])('counts each parent once across matching keys %j', async ({ kind, childrenCount, preferred, oneWay, inferred }) => {
    const numeric = kind === 'affinity'
    const keyless = kind === 'keyless'
    const preferredFor = preferred ? ['Parents'] : undefined
    const { parents, children } = keyTables(kind)
    db.exec(`
      ${createKeyTables(kind)}
      ${insertKeyRows(kind)}
    `)
    const on: CubeJoin['on'] = [{ source: parents.id, target: children.parent }]
    if (kind === 'composite') on.push({ source: parents.org, target: children.org })
    const inverse = on.map(({ source, target }) => ({ source: target, target: source, as: kind === 'composite' ? eq : undefined })).reverse()
    layer.registerCube(defineCube('Parents', {
      sql: ctx => ({ from: parents, where: eq(parents.org, Number(ctx.securityContext.org)) }),
      dimensions: { id: { name: 'id', type: numeric ? 'number' : 'string', sql: parents.id, primaryKey: !inferred } },
      measures: { count: { name: 'count', type: 'count', sql: parents.id } },
      joins: { children: { targetCube: 'Children', relationship: 'hasMany', on } }
    }))
    layer.registerCube(defineCube('Children', {
      sql: ctx => ({ from: children, where: eq(children.org, Number(ctx.securityContext.org)) }),
      dimensions: { id: { name: 'id', type: 'number', sql: children.id, primaryKey: !keyless } },
      measures: { count: { name: 'count', type: 'count', sql: children.id } },
      joins: oneWay ? {} : { parent: { targetCube: 'Parents', relationship: 'belongsTo', on: inverse, preferredFor } }
    }))
    const expected = { 'Parents.count': 2, 'Children.count': childrenCount }
    expect(db.prepare(`
      SELECT count(DISTINCT p.id) AS "Parents.count", count(c.id) AS "Children.count"
      FROM parents p LEFT JOIN children c ON p.id = c.parent AND p.org = c.org WHERE p.org = 1
    `).get()).toEqual(expected)
    for (const measures of [['Children.count', 'Parents.count'], ['Parents.count', 'Children.count']]) {
      expect(await run({ measures })).toEqual([expected])
    }
  })

  it('respects a required collection and a lookup that keeps unmatched members', async () => {
    const measures = ['Branches.count', 'Members.count']
    const { Branches, Members } = Object.fromEntries(layer.getAllCubes({ org: 1 }).map(cube => [cube.name, cube]))
    if (!Branches.joins || !Members.joins) throw new Error('Missing library joins')
    layer.registerCube({ ...Branches, joins: { Members: { ...Branches.joins.Members, sqlJoinType: 'inner' } } })
    expect(await run({ measures })).toEqual([{ 'Branches.count': 2, 'Members.count': 4 }])
    layer.registerCube(Branches)
    db.exec("INSERT INTO members VALUES ('orphan', 1, NULL, 10)")
    layer.registerCube({ ...Members, joins: { ...Members.joins, Branches: { ...Members.joins.Branches, sqlJoinType: 'left' } } })
    expect(await run({ measures })).toEqual([{ 'Branches.count': 2, 'Members.count': 5 }])
  })

  it('does not treat another role or a custom join as the inverse of the member lookup', async () => {
    const branch = layer.getCube('Branches', { org: 1 })
    const link = branch?.joins?.Members
    if (!branch || !link) throw new Error('Missing branch collection')
    const members = sqliteTable('members', { id: text() })
    const key = link.on[0]
    for (const on of [[{ ...key, target: members.id }], [{ ...key, as: () => sql`1 = 0` }]]) {
      layer.registerCube({ ...branch, joins: { Members: { ...link, on } } })
      expect(await run({ measures: ['Branches.count', 'Members.count'] })).toEqual([
        { 'Branches.count': 2, 'Members.count': 4 }
      ])
    }
  })

  it('counts members without a badge in either order and in each tenant', async () => {
    const measures = ['Members.count', 'Badges.members']
    const expected = { 'Members.count': 4, 'Badges.members': 2 }
    expect(await run({ measures })).toEqual([expected])
    expect(await run({ measures: [...measures].reverse() })).toEqual([expected])
    expect(await run({ measures }, 2)).toEqual([{ 'Members.count': 1, 'Badges.members': 1 }])
    expect(await run({ measures })).toEqual([expected])
  })

  it('keeps members without a badge when filtering the members themselves', async () => {
    const measures = ['Members.count', 'Badges.members']
    expect(await run({ measures, filters: [only('Members.id')] })).toEqual([{ 'Members.count': 4, 'Badges.members': 2 }])
    expect(await run({ measures, filters: [only('Members.branch', 'north')] })).toEqual([{ 'Members.count': 2, 'Badges.members': 1 }])
    expect(await run({ measures, filters: [only('Badges.id', 'silver')] })).toEqual([{ 'Members.count': 1, 'Badges.members': 1 }])
  })

  it('keeps members and their loans when adding the number of members with badges', async () => {
    const m = 'Members.count', b = 'Badges.members', l = 'Loans.count'
    // Member b has one loan and no badge. Member d has neither.
    for (const measures of [[m, b, l], [m, l, b], [b, m, l], [b, l, m], [l, m, b], [l, b, m]]) {
      expect(await run({ measures })).toEqual([{ [m]: 4, [b]: 2, [l]: 5 }])
    }
    const measures = [m, b, l]
    expect(await run({ measures, filters: [only('Members.id', 'b')] })).toEqual([{ [m]: 1, [b]: 0, [l]: 1 }])
    expect(await run({ measures, filters: [only('Loans.member', 'b')] })).toEqual([{ [m]: 1, [b]: 0, [l]: 1 }])
    expect(await run({ measures, filters: [{ member: l, operator: 'gte', values: [5] }] })).toEqual([{ [m]: 4, [b]: 2, [l]: 5 }])
    expect(await run({ measures, filters: [only('Badges.id', 'silver')] })).toEqual([{ [m]: 1, [b]: 1, [l]: 3 }])
    expect(await run({ measures }, 2)).toEqual([{ [m]: 1, [b]: 1, [l]: 1 }])

    layer = newLayer()
    registerLibrary(layer, { requireLoan: true })
    expect(await run({ measures })).toEqual([{ [m]: 3, [b]: 2, [l]: 5 }])
  })

  it('keeps members without a badge when grouping by member, with or without loans', async () => {
    const m = 'Members.count', b = 'Badges.members', l = 'Loans.count', id = 'Members.id'
    const groups = { dimensions: [id], order: { [id]: 'asc' } } satisfies SemanticQuery
    const rows = [
      { [id]: 'a', [m]: 1, [b]: 1, [l]: 3 },
      { [id]: 'b', [m]: 1, [b]: 0, [l]: 1 },
      { [id]: 'c', [m]: 1, [b]: 1, [l]: 1 },
      { [id]: 'd', [m]: 1, [b]: 0, [l]: 0 }
    ]
    const withoutLoans = rows.map(row => ({ [id]: row[id], [m]: row[m], [b]: row[b] }))
    for (const measures of [[m, b], [b, m], [m, b, l], [m, l, b], [b, m, l], [b, l, m], [l, m, b], [l, b, m]]) {
      expect(await run({ ...groups, measures })).toEqual(measures.includes(l) ? rows : withoutLoans)
    }
    const query = { ...groups, measures: [m, b, l] }
    expect(await run({ ...query, filters: [only('Loans.member', 'b')] })).toEqual([rows[1]])
    expect(await run({ ...query, filters: [only('Badges.id', 'silver')] })).toEqual([rows[0]])
    expect(await run(query, 2)).toEqual([{ [id]: 'z', [m]: 1, [b]: 1, [l]: 1 }])

    // Starting from Members can prefer the same loan link declared in reverse.
    const loanCube = layer.getCube('Loans', { org: 1 })
    if (!loanCube?.joins) throw new Error('Missing loan joins')
    const lookup = { ...loanCube.joins.Members, preferredFor: ['Members'] }
    layer.registerCube({ ...loanCube, joins: { Members: lookup } })
    expect(await run(query)).toEqual(rows)
    expect(await run({ measures: query.measures })).toEqual([{ [m]: 4, [b]: 2, [l]: 5 }])

    // A different role, comparison or join type must keep the original route.
    const key = lookup.on[0]
    for (const change of [
      { on: [{ ...key, source: loans.id }] },
      { on: [{ ...key, as: () => sql`1 = 0` }] },
      { sqlJoinType: 'inner' as const }
    ]) {
      layer.registerCube({ ...loanCube, joins: { Members: { ...lookup, ...change } } })
      expect(await run(query)).toEqual([rows[0], rows[2]])
    }

    layer = newLayer()
    registerLibrary(layer, { requireLoan: true })
    expect(await run(query)).toEqual(rows.slice(0, 3))
    db.exec("UPDATE loans SET org = 2 WHERE member = 'b'")
    expect(await run(query)).toEqual([rows[0], rows[2]])
  })

  it('keeps every member in a shared group even when nobody has a badge and the assignment is aliased', async () => {
    layer = newLayer()
    registerLibrary(layer, { awardsAlias: 'my_awards' })
    const query = {
      measures: ['Members.count', 'Badges.members'], dimensions: ['Members.branch'], order: { 'Members.branch': 'asc' }
    } satisfies SemanticQuery
    expect(await run(query)).toEqual([
      { 'Members.branch': 'north', 'Members.count': 2, 'Badges.members': 1 },
      { 'Members.branch': 'south', 'Members.count': 2, 'Badges.members': 1 }
    ])
    db.exec('DELETE FROM awards WHERE org = 1')
    expect(await run(query)).toEqual([
      { 'Members.branch': 'north', 'Members.count': 2, 'Badges.members': 0 },
      { 'Members.branch': 'south', 'Members.count': 2, 'Badges.members': 0 }
    ])
  })

  it('groups the same members by branch id as by the member branch, and keeps the empty branch', async () => {
    const m = 'Members.count', b = 'Badges.members', branch = 'Branches.id', id = 'Members.id'
    const byBranch = [
      { [branch]: 'empty', [m]: 0, [b]: 0 },
      { [branch]: 'north', [m]: 2, [b]: 1 },
      { [branch]: 'south', [m]: 2, [b]: 1 }
    ]
    // Each visible branch, its visible members and those of them with a visible badge.
    expect(db.prepare(`
      SELECT br.id AS "${branch}", count(DISTINCT mb.id) AS "${m}", count(DISTINCT held.member) AS "${b}"
      FROM branches br
      LEFT JOIN members mb ON mb.branch = br.id AND mb.org = 1
      LEFT JOIN (SELECT aw.member FROM badges bd JOIN awards aw ON aw.badge = bd.id AND aw.org = bd.org WHERE bd.org = 1) held
        ON held.member = mb.id
      WHERE br.org = 1 GROUP BY br.id ORDER BY br.id
    `).all()).toEqual(byBranch)
    // Members b and d have no badge. The empty branch keeps the group it has when counting members alone.
    const byMember = [
      { [id]: null, [branch]: 'empty', [m]: 0, [b]: 0 },
      { [id]: 'a', [branch]: 'north', [m]: 1, [b]: 1 },
      { [id]: 'b', [branch]: 'north', [m]: 1, [b]: 0 },
      { [id]: 'c', [branch]: 'south', [m]: 1, [b]: 1 },
      { [id]: 'd', [branch]: 'south', [m]: 1, [b]: 0 }
    ]
    for (const measures of [[m, b], [b, m]]) {
      expect(await run({ measures, dimensions: [branch], order: { [branch]: 'asc' } })).toEqual(byBranch)
      expect(await run({ measures, dimensions: [id, branch], order: { [id]: 'asc' } })).toEqual(byMember)
      expect(await run({ measures, dimensions: ['Members.branch'], order: { 'Members.branch': 'asc' } })).toEqual(
        byBranch.slice(1).map(({ [branch]: name, ...totals }) => ({ 'Members.branch': name, ...totals }))
      )
    }
    for (const [dimensions, rows] of [[[branch], byBranch], [[id, branch], byMember]] as const) {
      expect(await run({ measures: [m], dimensions: [...dimensions], order: { [dimensions[0]]: 'asc' } })).toEqual(
        rows.map(({ [b]: _, ...row }) => row)
      )
    }

    // Declared on one side only, the link keeps the groups of the member count alone:
    // from branches to their members it keeps the empty branch, from members to their branch it doesn't.
    for (const declaredOn of ['Branches', 'Members']) {
      layer = newLayer()
      registerLibrary(layer, { oneWay: declaredOn === 'Branches' })
      const branches = layer.getCube('Branches', { org: 1 })
      if (!branches) throw new Error('Missing branches')
      if (declaredOn === 'Members') layer.registerCube({ ...branches, joins: {} })
      const rows = declaredOn === 'Branches' ? byBranch : byBranch.slice(1)
      const query = { dimensions: [branch], order: { [branch]: 'asc' } } satisfies SemanticQuery
      expect(await run({ ...query, measures: [m] })).toEqual(rows.map(({ [b]: _, ...row }) => row))
      for (const measures of [[m, b], [b, m]]) expect(await run({ ...query, measures })).toEqual(rows)
    }
  })

  it('keeps members whose badge count is zero when filtering the grouped count', async () => {
    expect(await run({
      dimensions: ['Members.id'], measures: ['Members.count', 'Badges.members'], order: { 'Members.id': 'asc' },
      filters: [{ member: 'Badges.members', operator: 'equals', values: [0] }]
    })).toEqual([
      { 'Members.id': 'b', 'Members.count': 1, 'Badges.members': 0 },
      { 'Members.id': 'd', 'Members.count': 1, 'Badges.members': 0 }
    ])
  })

  it.each(['Members', 'Loans'])('keeps the preferred badge route through cards to %s', async targetCube => {
    const { Cards, Badges, Members, Loans } = Object.fromEntries(layer.getAllCubes({ org: 1 }).map(cube => [cube.name, cube]))
    if (!Badges.joins || !Members.joins || !Loans.joins) throw new Error('Missing library joins')
    const { source, target } = Badges.joins.Members.on[0]
    layer.registerCube({ ...Members, joins: { Loans: Members.joins.Loans } })
    layer.registerCube({ ...Badges, joins: {
      ...Badges.joins,
      Cards: { targetCube: 'Cards', relationship: 'belongsTo', preferredFor: [targetCube], on: [{ source, target: cards.member }] }
    } })
    const link: CubeJoin = targetCube === 'Members'
      ? { targetCube, relationship: 'belongsTo', on: [{ source: cards.member, target }] }
      : { targetCube, relationship: 'hasMany', sqlJoinType: 'inner', on: [{ source: cards.member, target: Loans.joins.Members.on[0].source }] }
    layer.registerCube({ ...Cards, joins: { [targetCube]: link } })
    // Both a and c have a badge, but only a has a card.
    const measures = ['Members.count', 'Badges.members']
    if (targetCube === 'Loans') measures.push('Loans.count')
    const member = { 'Members.id': 'a', 'Members.count': 1, 'Badges.members': 1 }
    expect(await run({ dimensions: ['Members.id'], measures })).toEqual([
      targetCube === 'Loans' ? { ...member, 'Loans.count': 3 } : member
    ])
  })

  it('still requires a badge when grouping by badge or explicitly requesting a match', async () => {
    const measures = ['Members.count', 'Badges.members']
    const query = { measures, dimensions: ['Members.id'], order: { 'Members.id': 'asc' } } satisfies SemanticQuery
    const a = { 'Members.id': 'a', 'Members.count': 1, 'Badges.members': 1 }
    const c = { ...a, 'Members.id': 'c' }
    expect(await run({ measures, dimensions: ['Members.id', 'Badges.id'], order: { ...query.order, 'Badges.id': 'asc' } })).toEqual([
      { ...a, 'Badges.id': 'gold' }, { ...a, 'Badges.id': 'silver' }, { ...c, 'Badges.id': 'gold' }
    ])
    const badges = layer.getCube('Badges', { org: 1 })
    if (!badges?.joins) throw new Error('Missing badge joins')
    layer.registerCube({ ...badges, joins: { Members: { ...badges.joins.Members, sqlJoinType: 'inner' } } })
    expect(await run(query)).toEqual([a, c])
  })

  it('uses the registered member joins when a badge references the original cube', async () => {
    const { Members, Badges } = Object.fromEntries(layer.getAllCubes({ org: 1 }).map(cube => [cube.name, cube]))
    if (!Badges.joins) throw new Error('Missing badge joins')
    const original = { ...Members, joins: {} }
    layer.registerCube({ ...Badges, joins: {
      Members: { ...Badges.joins.Members, targetCube: () => original }
    } })
    expect(await run({ measures: ['Members.count', 'Badges.members', 'Loans.count'] })).toEqual([
      { 'Members.count': 4, 'Badges.members': 2, 'Loans.count': 5 }
    ])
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
    expect(rows).toHaveLength(2)
    expect(rows).toContainEqual({ 'Branches.id': 'north', 'Loans.kind': 'film', 'Branches.budget': 100, 'Members.count': 1, 'Loans.count': 1 })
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

  // Loans -> Shelves is belongsTo (INNER): deleting shelf 'y' excludes loan 3 (days 4, shelf y),
  // leaving loans 1 (2), 2 (3), 4 (1) for north (count 3, avgDays 2). Moving b's loan 4 to 'y' leaves loans 1, 2 (count 2).
  it('excludes loans whose shelf is missing before combining loan totals by branch', async () => {
    const query = { measures: ['Loans.count', 'Shelves.count'], dimensions: ['Members.branch'], order: { 'Members.branch': 'asc' } } satisfies SemanticQuery
    db.exec("DELETE FROM shelves WHERE id = 'y'")
    const south = { 'Members.branch': 'south', 'Loans.count': 1, 'Shelves.count': 1 }
    expect(await run(query)).toEqual([{ 'Members.branch': 'north', 'Loans.count': 3, 'Shelves.count': 1 }, south])
    expect(await run({ ...query, measures: [...query.measures, 'Loans.avgDays'] })).toEqual([
      { 'Members.branch': 'north', 'Loans.count': 3, 'Shelves.count': 1, 'Loans.avgDays': 2 },
      { ...south, 'Loans.avgDays': 10 }
    ])
    db.exec("UPDATE loans SET shelf = 'y' WHERE member = 'b'")
    expect(await run(query)).toEqual([{ 'Members.branch': 'north', 'Loans.count': 2, 'Shelves.count': 1 }, south])
  })

  it('keeps only loans with a matching shelf for averages and distinct counts', async () => {
    db.exec("UPDATE branches SET budget = 60 WHERE id = 'south'; DELETE FROM shelves WHERE id = 'y'")
    expect(await run({
      measures: ['Loans.avgDays', 'Loans.shelves', 'Shelves.count'], dimensions: ['Branches.size'], order: { 'Branches.size': 'asc' }
    })).toEqual([
      { 'Branches.size': 60, 'Loans.avgDays': 10, 'Loans.shelves': 1, 'Shelves.count': 1 },
      { 'Branches.size': 100, 'Loans.avgDays': 2, 'Loans.shelves': 1, 'Shelves.count': 1 }
    ])
  })

  it('counts distinct loan expressions over loans with a matching shelf across branches', async () => {
    db.exec("UPDATE branches SET budget = 60 WHERE id = 'south'; DELETE FROM shelves WHERE id = 'y'")
    const query = {
      measures: ['Loans.lengths', 'Shelves.count'], dimensions: ['Branches.size'], order: { 'Branches.size': 'asc' }
    } satisfies SemanticQuery
    expect(await run(query)).toEqual([
      { 'Branches.size': 60, 'Loans.lengths': 1, 'Shelves.count': 1 },
      { 'Branches.size': 100, 'Loans.lengths': 3, 'Shelves.count': 1 }
    ])
    db.exec("UPDATE branches SET budget = 100 WHERE id = 'south'; UPDATE loans SET days = 2 WHERE id = '5'")
    expect(await run(query)).toEqual([{ 'Branches.size': 100, 'Loans.lengths': 3, 'Shelves.count': 2 }])
  })

  it('keeps loans with a matching shelf for qualifying borrowers without repeating when another child fans out', async () => {
    layer = newLayer()
    registerLibrary(layer, { shelfLoans: true })
    db.exec("DELETE FROM shelves WHERE id = 'y'")
    const query = {
      measures: ['Loans.days', 'Shelves.count'], dimensions: ['Members.branch'],
      filters: [{ member: 'Cards.id', operator: 'equals', values: ['1', '2', '4'] }]
    } satisfies SemanticQuery
    const north = { 'Members.branch': 'north', 'Loans.days': 6, 'Shelves.count': 1 }
    expect(await run(query)).toEqual([north])
    db.exec("INSERT INTO cards VALUES ('4', 'a', 5)")
    expect(await run(query)).toEqual([north])
    db.exec("UPDATE loans SET shelf = 'y' WHERE member = 'b'")
    expect(await run(query)).toEqual([{ ...north, 'Loans.days': 5 }])
  })

  // Members -> Branches is belongsTo (INNER) scoped to org 1: moving b to org-2 branch 'other' excludes b from shelf x.
  it('excludes borrowers whose branch belongs to another tenant when grouping by shelf', async () => {
    layer = newLayer()
    registerLibrary(layer, { shelfLoans: true })
    db.exec("DELETE FROM loans WHERE id = '2'; UPDATE members SET branch = 'other' WHERE id = 'b'")
    const query = { measures: ['Members.dues', 'Branches.budget'], dimensions: ['Shelves.id'], order: { 'Shelves.id': 'asc' } } satisfies SemanticQuery
    const x = { 'Shelves.id': 'x', 'Members.dues': 10, 'Branches.budget': 100 }
    const y = { 'Shelves.id': 'y', 'Members.dues': 10, 'Branches.budget': 100 }
    const z = { 'Shelves.id': 'z', 'Members.dues': 40, 'Branches.budget': 100 }
    expect(await run(query)).toEqual([x, y, z])
    const above = (dues: number) => run({ ...query, filters: [{ member: 'Members.dues', operator: 'gt', values: [dues] }] })
    expect(await above(0)).toEqual([x, y, z])
    expect(await above(15)).toEqual([z])
    db.exec("UPDATE members SET branch = 'other' WHERE id = 'a'")
    expect(await run(query)).toEqual([z])
    expect(await above(15)).toEqual([z])
  })

  // Loans -> Shelves is belongsTo (INNER): member 'd' (south, dues 5) has no loan and no shelf, so only 'c' contributes in south.
  it('counts joined borrowers with a shelf while following their club memberships', async () => {
    layer = newLayer()
    registerLibrary(layer, { shelfLoans: true })
    const query = {
      measures: ['Members.dueRates', 'Shelves.count', 'Clubs.count'],
      dimensions: ['Branches.id'], order: { 'Branches.id': 'asc' }
    } satisfies SemanticQuery
    const north = { 'Branches.id': 'north', 'Members.dueRates': 1, 'Shelves.count': 2, 'Clubs.count': 2 }
    const south = { 'Branches.id': 'south', 'Members.dueRates': 1, 'Shelves.count': 1, 'Clubs.count': 1 }
    expect(await run(query)).toEqual([north, south])
    db.exec("INSERT INTO memberships VALUES ('film', 'd')")
    expect(await run(query)).toEqual([north, south])
    db.exec("INSERT INTO memberships VALUES ('film', 'c')")
    expect(await run(query)).toEqual([north, { ...south, 'Clubs.count': 2 }])
    db.exec("UPDATE loans SET org = 2 WHERE member = 'c'")
    expect(await run(query)).toEqual([north])
  })

  // Only member 'a' reaches a visible org-1 branch; 'b' points to org-2 branch 'other', so hiding 'b' leaves totals unchanged (R1).
  it('keeps distinct dues of borrowers reaching a visible branch when the report has no dimensions', async () => {
    layer = newLayer()
    registerLibrary(layer, { shelfLoans: true, clubByKind: true })
    db.exec("DELETE FROM loans WHERE id IN ('3','5'); UPDATE members SET dues = 20, branch = 'other' WHERE id = 'b'")
    const measures = ['Shelves.count', 'Members.dueRates', 'Branches.count']
    const expected = [{ 'Shelves.count': 1, 'Members.dueRates': 1, 'Branches.count': 1 }]
    expect(await run({ measures })).toEqual(expected)
    expect(await run({ measures, filters: [{ member: 'Members.dueRates', operator: 'gte', values: [1] }] })).toEqual(expected)
    expect(await run({ measures, filters: [{ member: 'Members.dueRates', operator: 'gt', values: [1] }] })).toEqual([])
    db.exec("UPDATE members SET org = 2 WHERE id = 'b'")
    expect(await run({ measures })).toEqual(expected)
  })

  // R1 tenant isolation: member 'b' is in org 2, so loan 4 (member 'b', days 1) must be excluded across every measure combination.
  it('excludes a hidden tenant borrower consistently across every shelf measure combination', async () => {
    layer = newLayer()
    registerLibrary(layer, { shelfLoans: true })
    db.exec("DELETE FROM loans WHERE id = '2'; UPDATE members SET org = 2 WHERE id = 'b'")
    const group = { dimensions: ['Shelves.id'], order: { 'Shelves.id': 'asc' } } satisfies SemanticQuery
    const budgets = ['x', 'y', 'z'].map(id => ({ 'Shelves.id': id, 'Branches.budget': 100 }))
    expect(await run({ ...group, measures: ['Loans.count', 'Branches.budget'] })).toEqual(
      budgets.map(row => ({ ...row, 'Loans.count': 1 }))
    )
    expect(await run({ ...group, measures: ['Loans.avgDays', 'Branches.budget'] })).toEqual([
      { ...budgets[0], 'Loans.avgDays': 2 }, { ...budgets[1], 'Loans.avgDays': 4 }, { ...budgets[2], 'Loans.avgDays': 10 }
    ])
    expect(await run({ ...group, measures: ['Loans.count', 'Members.dues', 'Branches.budget'] })).toEqual([
      { ...budgets[0], 'Loans.count': 1, 'Members.dues': 10 },
      { ...budgets[1], 'Loans.count': 1, 'Members.dues': 10 },
      { ...budgets[2], 'Loans.count': 1, 'Members.dues': 40 }
    ])
  })

  // Deleting shelf 'y' excludes loan 3 (days 4) via Loans -> Shelves INNER join, leaving north with loans 1+2+4 = 6 days on shelf x (30).
  it('excludes loans without a matching shelf when totalling branch budget, loan days and shelf size', async () => {
    db.exec("DELETE FROM shelves WHERE id = 'y'")
    const rows = await run({ measures: ['Branches.budget', 'Loans.days', 'Shelves.size'], dimensions: ['Branches.id'], order: { 'Branches.id': 'asc' } })
    expect(rows).toEqual([
      { 'Branches.id': 'north', 'Branches.budget': 100, 'Loans.days': 6, 'Shelves.size': 30 },
      { 'Branches.id': 'south', 'Branches.budget': 100, 'Loans.days': 10, 'Shelves.size': 50 }
    ])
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

  it('evaluates a computed dimension on the empty side of a left join', async () => {
    const dimensions = ['Branches.id', 'Members.branchOrNone']
    const order = { 'Branches.id': 'asc' } as const
    expect(await run({ dimensions, order, measures: ['Branches.budget', 'Members.count'] })).toEqual([
      { 'Branches.id': 'empty', 'Members.branchOrNone': 'none', 'Branches.budget': 40, 'Members.count': 0 },
      { 'Branches.id': 'north', 'Members.branchOrNone': 'north', 'Branches.budget': 100, 'Members.count': 2 },
      { 'Branches.id': 'south', 'Members.branchOrNone': 'south', 'Branches.budget': 100, 'Members.count': 2 }
    ])
  })

  it('requires a match for both a column and the equivalent computed filter', async () => {
    const query = { dimensions: ['Branches.id'], measures: ['Branches.budget', 'Members.count'], order: { 'Branches.id': 'asc' } as const }
    const plain = await run({ ...query, filters: [only('Members.branch', 'north')] })
    expect(plain).toEqual([{ 'Branches.id': 'north', 'Branches.budget': 100, 'Members.count': 2 }])
    expect(await run({ ...query, filters: [only('Members.branchOrNone', 'north')] })).toEqual(plain)
  })

  it('follows a preferred membership back to clubs instead of pairing everyone at the same branch', async () => {
    db.exec(`
      ALTER TABLE clubs ADD COLUMN branch TEXT DEFAULT 'north';
      ALTER TABLE memberships ADD COLUMN org INTEGER DEFAULT 1;
      INSERT INTO memberships VALUES ('film', 'c', 2);
    `)
    const members = sqliteTable('members', { id: text() })
    const programs = sqliteTable('clubs', { id: text(), org: integer(), branch: text() })
    const links = sqliteTable('memberships', { club: text(), member: text(), org: integer() })
    layer.registerCube(defineCube('Programs', {
      sql: ctx => ({ from: programs, where: eq(programs.org, Number(ctx.securityContext.org)) }),
      dimensions: { id: { name: 'id', type: 'string', sql: programs.id, primaryKey: true } },
      measures: { count: { name: 'count', type: 'count', sql: programs.id } },
      joins: {
        Branches: { targetCube: 'Branches', relationship: 'belongsTo', on: [{ source: programs.branch, target: branches.id }] },
        Members: {
          targetCube: 'Members', relationship: 'belongsToMany', sqlJoinType: 'inner', preferredFor: ['Members'], on: [],
          through: {
            table: links,
            sourceKey: [{ source: programs.id, target: links.club }],
            targetKey: [{ source: links.member, target: members.id }],
            securitySql: ctx => eq(links.org, Number(ctx.org))
          }
        }
      }
    }))
    for (const measures of [['Badges.awards', 'Members.count'], ['Members.count', 'Badges.awards']]) {
      expect(await run({ measures, dimensions: ['Programs.id'], order: { 'Programs.id': 'asc' } })).toEqual([
        { 'Programs.id': 'chess', 'Badges.awards': 3, 'Members.count': 2 },
        { 'Programs.id': 'film', 'Badges.awards': 2, 'Members.count': 1 }
      ])
    }
  })

  it('checks a computed filter against a missing row of an aliased table', async () => {
    layer = newLayer()
    registerLibrary(layer, { membersAlias: 'borrowers' })
    const rows = await run({
      dimensions: ['Branches.id'], measures: ['Branches.budget', 'Members.count'],
      filters: [only('Members.branchOrNone', 'none')], order: { 'Branches.id': 'asc' }
    })
    expect(rows).toEqual([{ 'Branches.id': 'empty', 'Branches.budget': 40, 'Members.count': 0 }])
  })

  it('does not restore matched groups rejected by a missing-record filter', async () => {
    const query = { dimensions: ['Branches.id'], measures: ['Branches.budget', 'Members.count'] }
    const missing = (member: string): Filter => ({ member, operator: 'notSet', values: [] })
    expect(await run({ ...query, filters: [missing('Members.id')] }))
      .toEqual([{ 'Branches.id': 'empty', 'Branches.budget': 40, 'Members.count': 0 }])
    layer = newLayer()
    registerLibrary(layer, { onlyCardHolders: true })
    expect(await run({ ...query, filters: [{ or: [missing('Members.branchOrNone'), only('Branches.id', 'absent')] }] }))
      .toEqual([])
  })

  // Beta 1 has no Alpha, Beta 2 has Alphas with g 0 and 1, Beta 5 has one with no g. Alpha 9 is
  // another tenant's. Of the left joined rows, (B1, none) and (B5, A5) have no Alpha.g.
  it.each([false, true])('keeps a parent for notSet on its children only when a joined row passes (inverse declared: %s)', async inverse => {
    const beta = sqliteTable('beta', { id: integer().primaryKey(), org: integer(), g: integer() })
    const alpha = sqliteTable('alpha', { id: integer().primaryKey(), org: integer(), g: integer(), v: integer(), beta: integer() })
    db.exec(`
      CREATE TABLE beta (id INTEGER PRIMARY KEY, org INTEGER, g INTEGER);
      CREATE TABLE alpha (id INTEGER PRIMARY KEY, org INTEGER, g INTEGER, v INTEGER, beta INTEGER);
      INSERT INTO beta VALUES (1, 1, 1), (2, 1, 0), (5, 1, 2);
      INSERT INTO alpha VALUES (2, 1, 0, 0, 2), (3, 1, 1, 8, 2), (5, 1, NULL, 4, 5), (9, 2, NULL, 100, 2);
    `)
    layer = newLayer()
    layer.registerCube(defineCube('Beta', {
      sql: ctx => ({ from: beta, where: eq(beta.org, Number(ctx.securityContext.org)) }),
      dimensions: {
        id: { name: 'id', type: 'number', sql: beta.id, primaryKey: true },
        g: { name: 'g', type: 'number', sql: beta.g }
      },
      measures: { count: { name: 'count', type: 'count', sql: beta.id } },
      joins: { Alpha: { targetCube: 'Alpha', relationship: 'hasMany', sqlJoinType: 'left', on: [{ source: beta.id, target: alpha.beta }] } }
    }))
    layer.registerCube(defineCube('Alpha', {
      sql: ctx => ({ from: alpha, where: eq(alpha.org, Number(ctx.securityContext.org)) }),
      dimensions: {
        id: { name: 'id', type: 'number', sql: alpha.id, primaryKey: true },
        g: { name: 'g', type: 'number', sql: alpha.g },
        v: { name: 'v', type: 'number', sql: alpha.v }
      },
      measures: {
        count: { name: 'count', type: 'count', sql: alpha.id },
        sum: { name: 'sum', type: 'sum', sql: alpha.v },
        max: { name: 'max', type: 'max', sql: alpha.v },
        values: { name: 'values', type: 'countDistinct', sql: alpha.v }
      },
      joins: inverse ? { Beta: { targetCube: 'Beta', relationship: 'belongsTo', on: [{ source: alpha.beta, target: beta.id }] } } : {}
    }))
    const empty: Filter = { member: 'Alpha.g', operator: 'notSet', values: [] }
    const by = (dimension: string, measures: string[], filters: Filter[] = [empty]) =>
      run({ measures, dimensions: [dimension], filters, order: { [dimension]: 'asc' } })
    expect(db.prepare(`
      SELECT b.g AS "Beta.g", max(a.v) AS "Alpha.max", count(a.id) AS "Alpha.count", sum(a.v) AS "Alpha.sum"
      FROM beta b LEFT JOIN alpha a ON a.beta = b.id AND a.org = 1 WHERE b.org = 1 AND a.g IS NULL GROUP BY b.g ORDER BY b.g
    `).all()).toEqual([
      { 'Beta.g': 1, 'Alpha.max': null, 'Alpha.count': 0, 'Alpha.sum': null },
      { 'Beta.g': 2, 'Alpha.max': 4, 'Alpha.count': 1, 'Alpha.sum': 4 }
    ])

    expect(await by('Beta.g', ['Alpha.max'])).toEqual([{ 'Beta.g': 1, 'Alpha.max': null }, { 'Beta.g': 2, 'Alpha.max': 4 }])
    expect(await by('Beta.g', ['Alpha.count'])).toEqual([{ 'Beta.g': 1, 'Alpha.count': 0 }, { 'Beta.g': 2, 'Alpha.count': 1 }])
    expect(await by('Beta.g', ['Alpha.sum'])).toEqual([{ 'Beta.g': 1, 'Alpha.sum': null }, { 'Beta.g': 2, 'Alpha.sum': 4 }])
    expect(await by('Beta.g', ['Alpha.max'], [{ or: [empty, { member: 'Alpha.v', operator: 'gt', values: [100] }] }]))
      .toEqual([{ 'Beta.g': 1, 'Alpha.max': null }, { 'Beta.g': 2, 'Alpha.max': 4 }])
    expect(await by('Beta.id', ['Alpha.max'])).toEqual([{ 'Beta.id': 1, 'Alpha.max': null }, { 'Beta.id': 5, 'Alpha.max': 4 }])
    expect(await by('Beta.id', ['Alpha.values'])).toEqual([{ 'Beta.id': 1, 'Alpha.values': 0 }, { 'Beta.id': 5, 'Alpha.values': 1 }])
    // Already right: with a total of Beta, with a total that does not add up, with a filter that a missing row fails, and without a filter
    expect(await by('Beta.g', ['Alpha.max', 'Beta.count'])).toEqual([
      { 'Beta.g': 1, 'Alpha.max': null, 'Beta.count': 1 }, { 'Beta.g': 2, 'Alpha.max': 4, 'Beta.count': 1 }
    ])
    expect(await by('Beta.g', ['Alpha.values'])).toEqual([{ 'Beta.g': 1, 'Alpha.values': 0 }, { 'Beta.g': 2, 'Alpha.values': 1 }])
    expect(await by('Beta.g', ['Alpha.max'], [{ member: 'Alpha.g', operator: 'equals', values: [1] }])).toEqual([{ 'Beta.g': 0, 'Alpha.max': 8 }])
    expect(await by('Beta.g', ['Alpha.max'], [])).toEqual([
      { 'Beta.g': 0, 'Alpha.max': 8 }, { 'Beta.g': 1, 'Alpha.max': null }, { 'Beta.g': 2, 'Alpha.max': 4 }
    ])
  })

  it('distinguishes an unknown fee from a zero fee when a second total repeats the club', async () => {
    const query = { measures: ['Branches.avgBudget', 'Clubs.fees'], dimensions: ['Clubs.id'] }
    const filmFees = async () => (await run(query)).find(row => row['Clubs.id'] === 'film')?.['Clubs.fees']
    const free = { ...query, filters: [{ member: 'Clubs.fees', operator: 'lte' as const, values: [0] }] }
    expect(await filmFees()).toBeNull()
    expect(await run(free)).toEqual([])
    db.exec("UPDATE clubs SET fee = 0 WHERE id = 'film'")
    expect(await filmFees()).toBe(0)
    expect(await run(free)).toEqual([{ 'Clubs.id': 'film', 'Branches.avgBudget': 100, 'Clubs.fees': 0 }])
  })

  // SUM over no rows is NULL, so notSet matches member 'd' and lte 0 matches none.
  it('filters on null when a member has no loan days', async () => {
    const query = { measures: ['Members.dues', 'Loans.days', 'Cards.credit'], dimensions: ['Members.id'] }
    const member = 'Loans.days'
    expect(await run({ ...query, filters: [{ member, operator: 'notSet', values: [] }] })).toEqual([
      { 'Members.id': 'd', 'Members.dues': 5, 'Loans.days': null, 'Cards.credit': null }
    ])
    expect(await run({ ...query, filters: [{ member, operator: 'lte', values: [0] }] })).toEqual([])
  })

  // Borrowers with loans are a (10), b (10), c (40) = 60 across 5 loans => 12; unused shelf (500) is excluded by Loans -> Shelves INNER join.
  it('describes the joins used by the calculated measure in the final groups', async () => {
    const query = { measures: ['Loans.duesEach', 'Shelves.size'] }
    db.exec("INSERT INTO shelves VALUES ('unused', 500)")
    expect(await run(query)).toEqual([{ 'Loans.duesEach': 12, 'Shelves.size': 120 }])
    const analysis = layer.analyzeQuery(query, { org: 1 })
    expect(analysis.cubesInvolved.slice().sort()).toEqual(['Loans', 'Members', 'Shelves'])
    expect(analysis.cubeCount).toBe(3)
    const { sql } = await layer.dryRun(query, { org: 1 })
    expect(sql).toMatch(/(?:from|join)\s+"members"/i)
    expect(sql).toMatch(/(?:from|join)\s+"loans"/i)
    expect(sql).toMatch(/(?:from|join)\s+"shelves"/i)
  })

  // Ungrouped: Badges -> Members (INNER) keeps badged members a (3 loans) and c (1 loan) = 4 loans.
  // Grouped by Members.id: Members is primary with LEFT joins to Badges and Loans, keeping all 4 members.
  it('keeps two collections of the same member apart', async () => {
    const measures = ['Badges.awards', 'Badges.members', 'Loans.count']
    expect(await run({ measures })).toEqual([{ 'Badges.awards': 3, 'Badges.members': 2, 'Loans.count': 4 }])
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
    const query = { measures: ['Members.dueRates'], order: { 'Branches.id': 'asc', 'Loans.kind': 'asc' } as const }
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
    expect(await run({ measures: ['Loans.avgDays', 'Shelves.count'], dimensions: ['Shelves.id', 'Cards.id'], order: { 'Shelves.id': 'asc', 'Cards.id': 'asc' } })).toEqual([
      { 'Shelves.id': 'x', 'Cards.id': '1', 'Loans.avgDays': 2.5, 'Shelves.count': 1 },
      { 'Shelves.id': 'x', 'Cards.id': '2', 'Loans.avgDays': 1, 'Shelves.count': 1 },
      { 'Shelves.id': 'y', 'Cards.id': '1', 'Loans.avgDays': 4, 'Shelves.count': 1 },
      { 'Shelves.id': 'z', 'Cards.id': null, 'Loans.avgDays': 10, 'Shelves.count': 1 }
    ])
  })

  // Borrowers with loans sum to 60 across 5 loans => duesEach = 12; shelves x+y+z = 120.
  it('calculates a measure from a cube that the query does not name', async () => {
    expect(await run({ measures: ['Loans.duesEach', 'Shelves.size'] })).toEqual([{ 'Loans.duesEach': 12, 'Shelves.size': 120 }])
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

  it('requires a loan in range even when only the loan count is selected', async () => {
    const query = { measures: ['Loans.count'], dimensions: ['Members.id'] }
    const range = { dimension: 'Loans.due', dateRange: ['1970-01-03', '1970-01-05'] }
    const member = { 'Members.id': 'a', 'Loans.count': 3 }
    expect(await run({ ...query, timeDimensions: [range] })).toEqual([member])
    expect(await run({ ...query, timeDimensions: [{ ...range, granularity: 'month' }] })).toEqual([
      { ...member, 'Loans.due': new Date('1970-01-01T00:00:00.000Z') }
    ])
  })

  it('requires a date match only when every alternative needs one', async () => {
    const range = { member: 'Loans.due', operator: 'inDateRange' as const, values: [], dateRange: ['1970-01-03', '1970-01-05'] }
    const books = { member: 'Loans.kind', operator: 'equals' as const, values: ['book'] }
    const counts = async (filter: Filter) => (await run({
      measures: ['Loans.count'], dimensions: ['Members.id'], order: { 'Members.id': 'asc' }, filters: [filter]
    })).map(row => [row['Members.id'], row['Loans.count']])
    expect(await counts({ and: [range, books] })).toEqual([['a', 2]])
    expect(await counts({ or: [range, books] })).toEqual([['a', 3], ['b', 1], ['c', 0], ['d', 0]])
    expect(await counts({ or: [range, { ...range, dateRange: ['1970-01-11', '1970-01-11'] }] })).toEqual([['a', 3], ['c', 1]])
  })

  it('counts only branches and members with loans in the requested month, without a null bucket', async () => {
    const rows = await run({
      measures: ['Branches.budget', 'Members.dues', 'Loans.count'], dimensions: ['Branches.id'], order: { 'Branches.id': 'asc' },
      timeDimensions: [{ dimension: 'Loans.due', granularity: 'month', dateRange: ['1970-01-03', '1970-01-05'] }]
    })
    expect(rows).toEqual([
      { 'Branches.id': 'north', 'Loans.due': new Date('1970-01-01T00:00:00.000Z'), 'Branches.budget': 100, 'Members.dues': 10, 'Loans.count': 3 }
    ])
  })

  it('requires both a matching card and a loan in range', async () => {
    layer = newLayer()
    registerLibrary(layer, { shelfLoans: true })
    const byCard = (id: string) => run({
      measures: ['Members.count', 'Loans.count', 'Cards.credits'], dimensions: ['Members.branch'],
      timeDimensions: [{ dimension: 'Loans.due', dateRange: ['1970-01-03', '1970-01-05'] }],
      filters: [only('Cards.id', id)]
    })
    expect(await byCard('absent')).toEqual([])
    expect(await byCard('2')).toEqual([]) // Its only loan falls before the range.
    expect(await byCard('1')).toEqual([{ 'Members.branch': 'north', 'Members.count': 1, 'Loans.count': 3, 'Cards.credits': 1 }])
  })

  it('averages only the loans in the requested month', async () => {
    const rows = await run({
      measures: ['Loans.avgDays'], dimensions: ['Branches.size'],
      timeDimensions: [{ dimension: 'Loans.due', granularity: 'month', dateRange: ['1970-01-03', '1970-01-05'] }]
    })
    expect(rows).toEqual([
      { 'Branches.size': 100, 'Loans.due': new Date('1970-01-01T00:00:00.000Z'), 'Loans.avgDays': 3 }
    ])
  })

  it('averages the members in each group once, with the filter of the average', async () => {
    db.exec("INSERT INTO loans VALUES ('7', 1, 'd', 'film', 6, 'x')")
    const [book, film] = await run({
      measures: ['Members.avgDues', 'Members.avgHighDues', 'Branches.budget'], dimensions: ['Loans.kind'], order: { 'Loans.kind': 'asc' }
    })
    expect(book).toEqual({ 'Loans.kind': 'book', 'Members.avgDues': 10, 'Members.avgHighDues': 10, 'Branches.budget': 100 })
    expect(film).toEqual({ 'Loans.kind': 'film', 'Members.avgDues': expect.closeTo(55 / 3, 6), 'Members.avgHighDues': 25, 'Branches.budget': 200 })
  })

  // Members is primary and joins Branches via belongsTo (INNER), so branch 'empty' (no members) is excluded (200),
  // as are member 'e' (branch 'closed' missing) and loan 8 (member 'gone' missing).
  it('leaves out rows whose member or branch is missing', async () => {
    db.exec("INSERT INTO members VALUES ('e', 1, 'closed', 300); INSERT INTO loans VALUES ('7', 1, 'e', 'book', 6, 'x'), ('8', 1, 'gone', 'book', 6, 'x')")
    expect(await run({ measures: ['Branches.budget', 'Members.dues', 'Loans.count'] })).toEqual([
      { 'Branches.budget': 200, 'Members.dues': 65, 'Loans.count': 5 }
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

  it('keeps a cube’s own joins when a formula or a filter needs its totals', async () => {
    db.exec("INSERT INTO cards VALUES ('4', 'a', 9); DELETE FROM loans WHERE id != '1'")
    const members = sqliteTable('members', { id: text(), dues: integer(), org: integer() })
    layer = newLayer()
    layer.registerCube(defineCube('Holders', {
      sql: ctx => ({
        from: members, where: eq(members.org, Number(ctx.securityContext.org)),
        joins: [{ table: cards, type: 'inner', on: eq(cards.member, members.id) }]
      }),
      dimensions: { id: { name: 'id', type: 'string', sql: members.id, primaryKey: true } },
      measures: {
        dues: { name: 'dues', type: 'sum', sql: members.dues },
        credit: { name: 'credit', type: 'sum', sql: cards.credit }
      },
      joins: { Borrowing: { targetCube: 'Borrowing', relationship: 'hasMany', on: [{ source: members.id, target: loans.member }] } }
    }))
    layer.registerCube(defineCube('Borrowing', {
      sql: ctx => ({ from: loans, where: eq(loans.org, Number(ctx.securityContext.org)) }),
      dimensions: { id: { name: 'id', type: 'string', sql: loans.id, primaryKey: true } },
      measures: {
        dues: { name: 'dues', type: 'calculated', calculatedSql: '{Holders.dues}' },
        credit: { name: 'credit', type: 'calculated', calculatedSql: '{Holders.credit}' }
      }
    }))
    const dimensions = ['Holders.id']
    const filters = [only('Holders.id', 'a')]
    expect(await run({ dimensions, filters, measures: ['Holders.dues'] })).toEqual([{ 'Holders.id': 'a', 'Holders.dues': 20 }])
    expect(await run({ dimensions, filters, measures: ['Borrowing.dues'] })).toEqual([{ 'Holders.id': 'a', 'Borrowing.dues': 20 }])
    expect(await run({ dimensions, filters, measures: ['Borrowing.credit'] })).toEqual([{ 'Holders.id': 'a', 'Borrowing.credit': 16 }])
    expect(await run({ dimensions, filters: [{ member: 'Borrowing.dues', operator: 'gte', values: [15] }] }))
      .toEqual([{ 'Holders.id': 'a' }])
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

  // Ungrouped Members -> Branches (INNER) totals north + south = 200; grouped by Branches.size starts from Branches and keeps empty (40).
  it('calculates a custom aggregate over all members', async () => {
    expect(await run({ measures: ['Branches.budget', 'Members.rates'] })).toEqual([{ 'Branches.budget': 200, 'Members.rates': 3 }])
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
    // The empty club has no membership. The chess club is linked twice.
    expect(await run({ measures: ['Branches.budget', 'Clubs.fees'] })).toEqual([{ 'Branches.budget': 240, 'Clubs.fees': 6 }])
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

  it('counts a loan matched by two members once per branch and once for each member', async () => {
    layer = newLayer()
    registerLibrary(layer, { loanJoin: lt })
    // Both north members match c's 10-day loan. Only a also matches b's one-day loan.
    const measures = ['Members.dues', 'Loans.days']
    const filters: Filter[] = [{ member: 'Members.branch', operator: 'equals', values: ['north'] }]
    expect(await run({ measures, filters, dimensions: ['Members.branch'] })).toEqual([
      { 'Members.branch': 'north', 'Members.dues': 20, 'Loans.days': 11 }
    ])
    expect(await run({ measures, filters, dimensions: ['Members.id'], order: { 'Members.id': 'asc' } })).toEqual([
      { 'Members.id': 'a', 'Members.dues': 10, 'Loans.days': 11 },
      { 'Members.id': 'b', 'Members.dues': 10, 'Loans.days': 10 }
    ])
  })

  it('allows a keyless sum by the full key of a comparison target but rejects overlapping groups', async () => {
    const borrowers = sqliteTable('members', { id: text(), org: integer(), dues: integer() })
    const loansCube = layer.getAllCubes({ org: 1 }).find(cube => cube.name === 'Loans')!
    layer = newLayer()
    layer.registerCube({ ...loansCube, joins: {}, measures: {} })
    layer.registerCube(defineCube('Borrowers', {
      sql: ctx => ({ from: borrowers, where: eq(borrowers.org, Number(ctx.securityContext.org)) }),
      dimensions: { id: { name: 'id', type: 'string', sql: borrowers.id } },
      measures: { dues: { name: 'dues', type: 'sum', sql: borrowers.dues } },
      joins: { Loans: { targetCube: 'Loans', relationship: 'belongsTo', on: [{ source: borrowers.id, target: loans.member, as: lt }] } }
    }))
    db.exec("INSERT INTO loans VALUES ('7', 1, 'c', 'film', 6, 'x')")
    const measures = ['Borrowers.dues']
    expect(await run({ measures, dimensions: ['Loans.id'], order: { 'Loans.id': 'asc' } })).toEqual([
      { 'Loans.id': '4', 'Borrowers.dues': 10 },
      { 'Loans.id': '5', 'Borrowers.dues': 20 },
      { 'Loans.id': '7', 'Borrowers.dues': 20 }
    ])
    await expect(run({ measures, dimensions: ['Loans.kind'] })).rejects.toMatchObject({
      reasons: [{ code: 'server.errors.join.missingRecordKey', members: measures }]
    })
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

  it('counts the same borrowers with and without the filtered loan measure', async () => {
    // A film loan qualifies its borrower once, regardless of which other
    // measures are requested. Empty branches can still appear with zeroes.
    const borrowers = db.prepare(`
      SELECT m.branch AS branch, count(*) AS n FROM members m
      WHERE m.org = 1 AND EXISTS (
        SELECT 1 FROM loans l WHERE l.org = 1 AND l.member = m.id AND l.kind = 'film'
      ) GROUP BY m.branch ORDER BY m.branch
    `).all()
    for (const measures of [['Members.count'], ['Members.count', 'Loans.count'], ['Loans.count', 'Branches.budget', 'Members.count']]) {
      const result = await run({ measures, dimensions: ['Branches.id'], filters: [only('Loans.kind', 'film')], order: { 'Branches.id': 'asc' } })
      expect(result.filter(row => row['Branches.id'] !== 'empty').map(row => ({
        branch: row['Branches.id'], n: row['Members.count']
      }))).toEqual(borrowers)
    }
  })

  // Expected rows list the dimensions first and then the measures.
  it.each<[string, SemanticQuery, unknown[][], LibraryOptions?]>([
    ['applies a filter on members to their cards', {
      measures: ['Members.dues', 'Loans.days', 'Cards.credit'], filters: [only('Members.id', 'c'), only('Loans.kind')]
    }, [[40, 10, null]]],
    ['keeps the loans of a member without a card', {
      measures: ['Loans.lengths', 'Loans.avgDays', 'Members.dues'], dimensions: ['Cards.id']
    }, [[null, 1, 10, 45], ['1', 3, 3, 10], ['2', 1, 1, 10]]],
    ['keeps the clubs of a member without a card', {
      measures: ['Clubs.fees', 'Branches.budget'], dimensions: ['Cards.id']
    }, [[null, 6, 140], ['1', 6, 100], ['2', null, 100]]],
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
    ['averages branches once for each joined club', {
      measures: ['Branches.avgBudget', 'Clubs.fees'], dimensions: ['Clubs.id']
    }, [[null, 80, null], ['chess', 100, 6], ['film', 100, null]]],
    ['adds up a member of two hidden clubs once', {
      measures: ['Cards.highest', 'Members.dues'], dimensions: ['Clubs.id']
    }, [[null, 8, 15], ['chess', 7, 50], ['film', 7, 10]]],
    ['relates cards to branches over their members and not over a club', {
      measures: ['Cards.credit', 'Loans.lengths'], filters: [{ member: 'Branches.id', operator: 'notEquals', values: ['south'] }]
    }, [[15, 4]], { clubChair: true }],
    ['counts the members and loans of a branch over one path', {
      measures: ['Loans.count', 'Members.count'], dimensions: ['Branches.id'], filters: [only('Loans.kind')]
    }, [['north', 4, 2], ['south', 1, 1]], { clubChair: true }],
    ['counts only branches and borrowers with film loans', {
      measures: ['Branches.budget', 'Members.count', 'Loans.count'], dimensions: ['Branches.id'], filters: [only('Loans.kind', 'film')]
    }, [['north', 100, 1, 1], ['south', 100, 1, 1]]],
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
    ['applies a member filter to all contributing records', {
      measures: ['Branches.budget', 'Members.count', 'Loans.count'], dimensions: ['Branches.id'], filters: [only('Members.id', 'a')]
    }, [['north', 100, 1, 3]]],
    ['shows each kind of loan for the selected member’s branch', {
      measures: ['Branches.budget', 'Members.count', 'Loans.count'], dimensions: ['Branches.id', 'Loans.kind'], filters: [only('Members.id', 'a')]
    }, [['north', 'book', 100, 1, 2], ['north', 'film', 100, 1, 1]]],
    ['shows only members with a matching film loan', {
      measures: ['Branches.budget', 'Members.count', 'Loans.count'], dimensions: ['Members.id'], filters: [only('Loans.kind', 'film')]
    }, [['a', 100, 1, 1], ['c', 100, 1, 1]]],
    ['applies a filter on loans to every total that their kind groups', {
      measures: ['Branches.budget', 'Members.count', 'Loans.count'], dimensions: ['Loans.kind'], filters: [only('Loans.kind', 'film')]
    }, [['film', 200, 2, 2]]],
    // Badges -> Members (INNER) keeps a (loans 1,2,3 = 9 days) and c (loan 5 = 10 days) = 19 days; b has no badge.
    ['adds up joined loans once when only a filter reads the members', {
      measures: ['Badges.members', 'Loans.days'], filters: [{ member: 'Members.count', operator: 'gt', values: [1] }]
    }, [[2, 19]], { clubChair: true }],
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
    // Unsatisfiable report predicate: Members.id = 'a' (north) AND (Branches.id = 'south' OR Members.id = 'b') matches no rows.
    ['returns no branch for an unsatisfiable combination on the same member field', {
      measures: ['Branches.count', 'Members.dueRates', 'Loans.avgDays'], dimensions: ['Branches.id'],
      filters: [only('Members.id', 'a'), { or: [only('Branches.id', 'south'), only('Members.id', 'b')] }]
    }, []],
    ['reads each condition of a group on its own', {
      measures: ['Members.dues', 'Loans.shelves'], dimensions: ['Branches.id'],
      filters: [{ and: [only('Branches.id', 'north', 'empty'), only('Loans.kind', 'book')] }]
    }, [['north', 20, 1]]],
    ['tells members apart by a key part that is a function', {
      measures: ['Loans.avgDays', 'Members.dues'], dimensions: ['Loans.kind'], filters: [only('Loans.id', '3')]
    }, [['film', 4, 10]], { twoPartKey: true }],
    ['lists the average of a member for each loan without grouping', {
      measures: ['Members.avgDues', 'Members.listedDues'], dimensions: ['Loans.id'], ungrouped: true
    }, [['1', 10, 10], ['2', 10, 10], ['3', 10, 10], ['4', 10, 10], ['5', 40, 40]]],
    ['tells the dues of a member from a key with a similar name', {
      measures: ['Members.dues', 'Loans.avgDays'], dimensions: ['Branches.id', 'Loans.kind'], filters: [only('Loans.kind', 'book')]
    }, [['north', 'book', 20, 2]], { memberKey: 'DUES' }],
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
      { 'Branches.id': 'north', 'Loans.kind': 'book', 'Members.dues': 10, 'Loans.avgDays': 2.5 }
    ])
  })

  // Each branch has a shelf, but only north has a book loan; south's loan 5 is 'film', so filtering Loans.kind = 'book' omits south and shelf Z.
  it('omits a branch whose loans all fail the loan filter when also summing shelves', async () => {
    db.exec("DELETE FROM loans WHERE id NOT IN ('1', '5')")
    expect(await run({
      measures: ['Branches.budget', 'Loans.days', 'Shelves.size'], dimensions: ['Branches.id'],
      filters: [only('Loans.kind', 'book')], order: { 'Branches.id': 'asc' }
    })).toEqual([
      { 'Branches.id': 'north', 'Branches.budget': 100, 'Loans.days': 2, 'Shelves.size': 30 }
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
    const query = {
      measures: ['Loans.days', 'Members.duesEach', 'Clubs.fees'], dimensions: ['Clubs.id']
    } satisfies SemanticQuery
    // The borrower plays chess, but no club matches the loan's kind ('book').
    // Under Loans -> Clubs belongsTo (INNER), the unmatched loan is omitted (never grouped under 'chess').
    expect(await run(query)).toEqual([])
    // Under an explicit left join from Loans -> Clubs, the loan stays in the null club group (never 'chess').
    const cubes = Object.fromEntries(layer.getAllCubes({ org: 1 }).map(cube => [cube.name, cube]))
    layer = newLayer()
    for (const cube of Object.values(cubes)) {
      layer.registerCube(cube.name === 'Loans'
        ? { ...cube, joins: { ...cube.joins, Clubs: { ...cube.joins!.Clubs, sqlJoinType: 'left' } } }
        : cube)
    }
    expect(await run(query)).toEqual([{ 'Clubs.id': null, 'Loans.days': 20, 'Members.duesEach': 10, 'Clubs.fees': null }])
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

  it.each(['m', 'mf_group_1', 'mf_rows'])('still answers when a membership table is called %s', async membershipsTable => {
    db.exec(`ALTER TABLE memberships RENAME TO ${membershipsTable}`)
    layer = newLayer()
    registerLibrary(layer, { membershipsTable })
    expect(await run({ measures: ['Members.dues', 'Clubs.fees'] })).toEqual([{ 'Members.dues': 65, 'Clubs.fees': 6 }])
    expect(await run({
      measures: ['Branches.budget', 'Members.dueRates'], dimensions: ['Branches.id'],
      filters: [only('Clubs.id', 'chess')], order: { 'Branches.id': 'asc' }
    })).toEqual([
      { 'Branches.id': 'north', 'Branches.budget': 100, 'Members.dueRates': 1 },
      { 'Branches.id': 'south', 'Branches.budget': 100, 'Members.dueRates': 1 }
    ])
  })

  it.each<[string, string?]>([
    ['merged'], ['merged_rows'], ['members_totals'], ['mf_group_1'], ['mf_rows'], ['members_keys'], ['MEMBERS_PK_AGG'], ['members_keys', 'borrowers']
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
