/**
 * Random cubes, records and queries, each checked against totals worked out from the records.
 *
 * A case is plain data: `generateCase(seed)` makes it, `findProblem(case)` runs it in an
 * in-memory SQLite database, and `shrink(case)` makes a failing one small. The query and fixture
 * determine the start and routes. The plan breaks ties between equally direct routes and tells
 * us when to calculate each fact separately. Fixed examples can also specify exact rows.
 */
import Database from 'better-sqlite3'
import { and, eq, isNotNull, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { integer, sqliteTable } from 'drizzle-orm/sqlite-core'
import { defineCube, SemanticLayerCompiler } from '../../src/server'
import type { Cube, CubeJoin, Filter, FilterCondition, Measure, QueryAnalysis, SemanticQuery } from '../../src/server/types'

type Value = number | null
type Row = Record<string, Value>
/** One joined row: a record of each cube, or null where a left join found none. */
type Tuple = Record<string, Row | null>

interface GeneratedCube {
  name: string
  /** Its primary key is `id` and `part`. The part can be empty. */
  compositeKey: boolean
  /** Whether the cube says which dimensions are its key. If not, its table does. */
  declaresKey: boolean
  /** The cube whose sum the measure `withOther` adds. Only a cube registered before this one can be. */
  other?: string
  /**
   * How the cube's own `sql` joins its detail table, if it does. A record with `detail` 1 has a
   * row there, with the value `w`. An inner join hides the others.
   */
  detail?: 'left' | 'inner'
  /**
   * Whether members have the names of key columns: the measure `id` sums `v`, and a dimension named
   * like a foreign key that the cube does not show gives `v`.
   */
  misleadingNames?: boolean
  rows: Row[]
}

interface Link {
  parent: string
  child: string
  /** The relationship as the parent sees it */
  kind: 'hasMany' | 'hasOne' | 'belongsTo' | 'belongsToMany'
  declaredOn: 'parent' | 'child'
  /** The compiler also sees the inverse lookup. It cannot change the reference population. */
  declareInverseLookup?: boolean
  /** Set when neither cube declares the join, and only a junction reads its keys */
  undeclared?: boolean
  join: 'left' | 'inner'
  /** Whether the cube that has the foreign key shows it as a dimension */
  keyIsDimension: boolean
  /** The rows of a belongsToMany link's junction table */
  junction: Row[]
  /** The cube whose table is the junction table instead */
  through?: string
  /** Whether the junction's own access rule hides rows whose `g` is empty. Its cube shows them. */
  strict?: boolean
  /** What the names of its key columns start with. A second link between the same cubes has its own columns. */
  prefix: string
}

export interface GeneratedCase {
  seed: number
  expectedRows?: Row[]
  cubes: GeneratedCube[]
  links: Link[]
  query: SemanticQuery
}

const ORGANISATION = 1
const MONTH_STARTS = [0, 1, 2].map(month => Date.UTC(2024, month, 1) / 1000)
const DAY = 24 * 60 * 60

// Measures ------------------------------------------------------------------

const amounts = (rows: Row[]) => rows.flatMap(row => row.v ?? [])
const sum = (values: number[]): Value => values.length > 0 ? values.reduce((total, value) => total + value, 0) : null
const sumOf = (rows: Row[]) => sum(amounts(rows))
const unlessEmpty = (rows: Row[], total: (values: number[]) => number): Value => amounts(rows).length > 0 ? total(amounts(rows)) : null

type MeasureParts = Pick<Measure, 'type'> & Partial<Measure>
/** Each kind of measure, with its total for a set of records. */
const measureKinds: Record<string, { define: (table: any) => MeasureParts, total: (rows: Row[]) => Value }> = {
  count: { define: table => ({ type: 'count', sql: table.id }), total: rows => rows.length },
  sum: { define: table => ({ type: 'sum', sql: table.v }), total: sumOf },
  avg: { define: table => ({ type: 'avg', sql: table.v }), total: rows => unlessEmpty(rows, values => sum(values)! / values.length) },
  min: { define: table => ({ type: 'min', sql: table.v }), total: rows => unlessEmpty(rows, values => Math.min(...values)) },
  max: { define: table => ({ type: 'max', sql: table.v }), total: rows => unlessEmpty(rows, values => Math.max(...values)) },
  distinct: { define: table => ({ type: 'countDistinct', sql: table.v }), total: rows => new Set(amounts(rows)).size },
  large: {
    define: table => ({ type: 'count', sql: table.id, filters: [() => sql`${table.v} > 4`] }),
    total: rows => amounts(rows).filter(value => value > 4).length
  },
  custom: {
    define: table => ({ type: 'number', sql: sql`max(${table.v}) + count(${table.v})` }),
    total: rows => unlessEmpty(rows, values => Math.max(...values) + values.length)
  },
  formula: {
    // Some plans give a sum over nothing as 0, others as empty
    define: () => ({ type: 'calculated', calculatedSql: 'COALESCE({sum}, 0) + {count}' }),
    total: rows => (sumOf(rows) ?? 0) + rows.length
  },
  ratio: {
    define: () => ({ type: 'calculated', calculatedSql: '{sum} * 1.0 / NULLIF({count}, 0)' }),
    total: rows => unlessEmpty(rows, values => sum(values)! / rows.length)
  }
}

/** Window measures over the cube's `sum`, worked out from that sum in every group of the result. */
const windowKinds: Record<string, { define: () => MeasureParts, total: (own: number, all: number[]) => number }> = {
  rank: {
    define: () => ({ type: 'rank', windowConfig: { measure: 'sum', orderBy: [{ field: 'sum', direction: 'desc' }] } }),
    total: (own, all) => 1 + all.filter(value => value > own).length
  },
  whole: {
    define: () => ({ type: 'movingSum', windowConfig: { measure: 'sum', orderBy: [{ field: 'sum', direction: 'desc' }], frame: { type: 'rows', start: 'unbounded', end: 'unbounded' } } }),
    total: (_own, all) => sum(all)!
  }
}

// Generation ----------------------------------------------------------------

function randomFrom(seed: number): () => number {
  let state = seed | 0
  return () => {
    state = state + 0x6D2B79F5 | 0
    let mixed = Math.imul(state ^ state >>> 15, 1 | state)
    mixed = mixed + Math.imul(mixed ^ mixed >>> 7, 61 | mixed) ^ mixed
    return ((mixed ^ mixed >>> 14) >>> 0) / 4294967296
  }
}

/**
 * Random choices from one seed. Every helper that generates part of a case draws from the same
 * source, so a case stays the same only while the choices are made in the same order.
 */
interface Draw {
  below: (limit: number) => number
  pick: <T>(from: readonly T[]) => T
  chance: (probability: number) => boolean
}

function drawFrom(seed: number): Draw {
  const random = randomFrom(seed)
  const below = (limit: number) => Math.floor(random() * limit)
  const pick = <T>(from: readonly T[]) => from[below(from.length)]
  const chance = (probability: number) => random() < probability
  return { below, pick, chance }
}

const listOf = <T>(length: number, make: (index: number) => T) => Array.from({ length }, (_, index) => make(index))
const unique = <T>(values: T[]) => [...new Set(values)]

export function generateCase(seed: number): GeneratedCase {
  const draw = drawFrom(seed)
  const cubes = generateCubes(draw)
  const links = generateLinks(draw, cubes)

  hideUnlinked(cubes, links)

  const names = cubes.map(cube => cube.name)
  const { measures, dimensions } = generateMembers(draw, { cubes, links })
  const filters = generateFilters(draw, names)
  const timeDimensions = generateTimeDimensions(draw, names)
  const { pick, below, chance } = draw
  const limited = chance(0.25)

  return {
    seed,
    cubes,
    links,
    query: {
      measures,
      dimensions,
      ...(filters.length > 0 && { filters }),
      ...(timeDimensions.length > 0 && { timeDimensions }),
      ...(limited && { order: { [pick(measures)]: pick(['asc', 'desc'] as const) }, limit: 1 + below(3), ...(chance(0.3) && { offset: 1 }) })
    }
  }
}

function generateCubes(draw: Draw): GeneratedCube[] {
  const { below, pick, chance } = draw
  const cubes: GeneratedCube[] = ['Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon'].slice(0, 2 + below(3) + (chance(0.15) ? 1 : 0)).map((name, index, names) => {
    const compositeKey = chance(0.2)
    return { name, compositeKey, declaresKey: compositeKey || chance(0.9), other: names[below(index)], rows: [] }
  })
  for (const cube of cubes) {
    if (!cube.compositeKey && chance(0.15)) cube.detail = pick(['left', 'inner'] as const)
    if (chance(0.15)) cube.misleadingNames = true
    cube.rows = generateRows(draw, cube)
  }
  return cubes
}

function generateRows({ below, pick, chance }: Draw, cube: GeneratedCube): Row[] {
  const keys = cube.compositeKey
    ? [1, 2, 3].flatMap(id => [0, 1, null].map(part => ({ id, part }))).filter(() => chance(0.7))
    : listOf(3 + below(5), index => ({ id: index + 1 }))
  const rows: Row[] = keys.map(key => ({
    ...key,
    org: chance(0.88) ? ORGANISATION : ORGANISATION + 1,
    v: chance(0.12) ? null : below(10),
    g: chance(0.15) ? null : below(2),
    t: chance(0.1) ? null : pick(MONTH_STARTS) + below(28) * DAY + below(DAY),
    ...(cube.detail && { detail: chance(0.8) ? 1 : 0, w: below(6) })
  }))
  for (const row of rows) if (row.detail === 0) row.w = null
  return rows
}

type Pair = { parent: GeneratedCube, child: GeneratedCube, prefix: string }

function generateLinks(draw: Draw, cubes: GeneratedCube[]): Link[] {
  const links = generatePairs(draw, cubes).map(pair => generateLink(draw, pair))
  addJunctionCube(draw, cubes, links)
  return links
}

/** Each cube after the first gets a parent from before it. */
function generatePairs({ below, pick, chance }: Draw, cubes: GeneratedCube[]): Pair[] {
  const pairs = cubes.slice(1).map((child, index) => ({ parent: cubes[below(index + 1)], child, prefix: '' }))
  // Sometimes there are two ways from one cube to another
  if (cubes.length > 2 && chance(0.15)) {
    const [parent, child] = pick(cubes.flatMap((parent, index) => cubes.slice(index + 1).map(child => [parent, child]))
      .filter(([parent, child]) => !pairs.some(pair => pair.parent === parent && pair.child === child)))
    pairs.push({ parent, child, prefix: '' })
  } else if (chance(0.1)) {
    pairs.push({ ...pick(pairs), prefix: 'other_' })
  }
  return pairs
}

/** A link between the pair, with its keys written into the records that hold them. */
function generateLink(draw: Draw, { parent, child, prefix }: Pair): Link {
  const { below, pick, chance } = draw
  const kind = pick(['hasMany', 'hasMany', 'hasOne', 'belongsTo', 'belongsTo', 'belongsToMany'] as const)
  const join = chance(0.5) ? 'left' : 'inner'
  const keyOf = (cube: GeneratedCube): Row => foreignKey(cube, prefix, kind !== 'belongsToMany' && chance(0.12) ? undefined : pick(cube.rows))
  const junction = kind === 'belongsToMany'
    ? listOf(4 + below(6), () => ({ org: chance(0.9) ? ORGANISATION : ORGANISATION + 1, ...keyOf(parent), ...keyOf(child) }))
    : []
  if (kind === 'belongsTo') parent.rows.forEach(row => Object.assign(row, keyOf(child)))
  if (kind === 'hasMany' || kind === 'hasOne') child.rows.forEach(row => Object.assign(row, keyOf(parent)))
  if (kind === 'hasOne') unlinkRepeatedChildren(parent, child, prefix)
  return { parent: parent.name, child: child.name, kind, declaredOn: chance(0.5) ? 'parent' : 'child', join, keyIsDimension: chance(0.6), junction, prefix }
}

/** A parent has one child at most: later children of the same parent lose their key. */
function unlinkRepeatedChildren(parent: GeneratedCube, child: GeneratedCube, prefix: string): void {
  const taken = new Set<string>()
  for (const row of child.rows) {
    const key = JSON.stringify(Object.keys(foreignKey(parent, prefix)).map(column => row[column]))
    if (taken.has(key)) Object.assign(row, foreignKey(parent, prefix))
    taken.add(key)
  }
}

/** A cube with keys of two others can be the junction between them */
function addJunctionCube({ chance }: Draw, cubes: GeneratedCube[], links: Link[]): void {
  const keysOn = (name: string) => links.flatMap(({ parent, child, kind, prefix }) =>
    prefix || kind === 'belongsToMany' ? [] : kind === 'belongsTo' ? (parent === name ? [child] : []) : child === name ? [parent] : [])
  const hub = cubes.map(({ name }) => ({ through: name, ends: keysOn(name) })).find(({ ends }) => ends.length > 1)
  if (hub && chance(0.3)) {
    const [parent, child] = hub.ends
    if (!links.some(link => [link.parent, link.child].every(name => [parent, child].includes(name)))) {
      const toEnd = links.find(link => !link.prefix && link.kind !== 'belongsToMany' && [link.parent, link.child].includes(hub.through) && [link.parent, link.child].includes(child))!
      if (chance(0.3)) Object.assign(toEnd, { undeclared: true, join: 'left' })
      links.push({ parent, child, kind: 'belongsToMany', declaredOn: chance(0.5) ? 'parent' : 'child', join: 'left', keyIsDimension: false, junction: [], through: hub.through, prefix: '', ...(chance(0.3) && { strict: true }) })
    }
  }
}

function generateMembers(draw: Draw, generated: Pick<GeneratedCase, 'cubes' | 'links'>): { measures: string[], dimensions: string[] } {
  const { pick, chance } = draw
  const { cubes } = generated
  const measures = generateMeasures(draw, cubes)
  const dimensions = generateDimensions(draw, generated)
  const misleading = cubes.filter(cube => cube.misleadingNames)
  if (misleading.length > 0 && chance(0.5)) {
    const cube = pick(misleading)
    const keys = hiddenKeysOf(generated, cube)
    if (keys.length > 0 && chance(0.5)) dimensions.push(`${cube.name}.${pick(keys)}`)
    else if (!dimensions.includes(`${cube.name}.id`)) measures.push(`${cube.name}.id`)
  }
  const detailed = cubes.filter(cube => cube.detail)
  if (detailed.length > 0 && chance(0.4)) dimensions.push(`${pick(detailed).name}.w`)
  return { measures, dimensions }
}

function generateMeasures({ below, pick, chance }: Draw, cubes: GeneratedCube[]): string[] {
  const names = cubes.map(cube => cube.name)
  const measured = names.filter(() => chance(0.5))
  if (measured.length === 0) measured.push(pick(names))
  const measures = unique(measured.flatMap(name => listOf(1 + below(2), () => `${name}.${chance(0.04) && name !== 'Alpha' ? 'withOther' : pick(Object.keys(measureKinds))}`)))
  for (const { name, detail } of cubes) if (detail && measured.includes(name) && chance(0.5)) measures.push(`${name}.detail`)
  // The sum beside its window tells which groups have nothing to rank
  if (chance(0.12)) measures.push(...[`${measured[0]}.sum`, `${measured[0]}.${pick(Object.keys(windowKinds))}`].filter(measure => !measures.includes(measure)))
  return measures
}

function generateDimensions({ below, pick, chance }: Draw, generated: Pick<GeneratedCase, 'cubes' | 'links'>): string[] {
  const { cubes } = generated
  const names = cubes.map(cube => cube.name)
  const dimensions = unique(listOf(below(3), () => `${pick(names)}.${pick(['g', 'g', 'id'])}`))
  const foreignKeys = cubes.flatMap(cube => keyDimensionsOf(generated, cube).filter(column => !['id', 'part'].includes(column)).map(column => `${cube.name}.${column}`))
  if (foreignKeys.length > 0 && chance(0.2)) dimensions.push(pick(foreignKeys))
  return dimensions
}

function generateFilters({ below, pick, chance }: Draw, names: string[]): Filter[] {
  const condition = (): Filter => pick<() => Filter>([
    () => ({ member: `${pick(names)}.v`, operator: 'gt', values: [1 + below(5)] }),
    () => ({ member: `${pick(names)}.v`, operator: 'lt', values: [4 + below(5)] }),
    () => ({ member: `${pick(names)}.g`, operator: 'equals', values: [below(2)] }),
    () => ({ member: `${pick(names)}.g`, operator: 'set', values: [] }),
    () => ({ member: `${pick(names)}.g`, operator: 'notSet', values: [] }),
    () => ({ member: `${pick(names)}.g`, operator: 'notEquals', values: [below(2)] })
  ])()
  const totalCondition = (): Filter => ({ member: `${pick(names)}.${pick(['count', 'sum', 'distinct', 'formula', 'max'])}`, operator: 'gt', values: [1 + below(6)] })
  return [
    ...listOf(pick([0, 0, 1, 1, 2]), condition),
    ...(chance(0.15) ? [{ or: [condition(), condition()] }] : []),
    ...(chance(0.2) ? [totalCondition()] : []),
    ...(chance(0.05) ? [{ or: [totalCondition(), totalCondition()] }] : [])
  ]
}

function generateTimeDimensions({ pick, chance }: Draw, names: string[]) {
  return chance(0.25) ? [{
    dimension: `${pick(names)}.t`,
    ...(chance(0.7) && { granularity: 'month' as const }),
    ...(chance(0.5) && { dateRange: pick([['2024-01-01', '2024-02-29'], ['2024-02-01', '2024-03-31']]) as [string, string] })
  }].filter(time => time.granularity || time.dateRange) : []
}

/**
 * Hide the records that an inner join would leave out. Plans leave them out per record or per
 * group, and which is right is not settled. Without them an inner join gives what a left join gives.
 */
function hideUnlinked(cubes: GeneratedCube[], links: Link[]): void {
  const visible = (name: string) => visibleRows(cubes.find(cube => cube.name === name)!)
  for (let hidden = true; hidden;) {
    hidden = false
    for (const { parent, child, kind, prefix } of links.filter(link => link.join === 'inner' && link.kind !== 'belongsToMany')) {
      const [holder, pointedTo] = kind === 'belongsTo' ? [parent, child] : [child, parent]
      const target = cubes.find(cube => cube.name === pointedTo)!
      for (const row of visible(holder).filter(each => !visible(pointedTo).some(record => pointsTo(each, target, record, prefix)))) { row.org = ORGANISATION + 1; hidden = true }
      for (const row of visible(pointedTo).filter(each => !visible(holder).some(record => pointsTo(record, target, each, prefix)))) { row.org = ORGANISATION + 1; hidden = true }
    }
  }
}

function pointsTo(holder: Row, cube: GeneratedCube, record: Row, prefix = ''): boolean {
  return Object.entries(foreignKey(cube, prefix, record)).every(([column, value]) => value !== null && (holder[column] ?? null) === value)
}

/** The columns that point to a record of the cube, filled with the record's key. */
function foreignKey(cube: GeneratedCube, prefix: string, record?: Row): Row {
  const name = prefix + cube.name.toLowerCase()
  return { [`${name}_id`]: record?.id ?? null, ...(cube.compositeKey && { [`${name}_part`]: record?.part ?? null }) }
}

function visibleRows({ rows, detail }: GeneratedCube): Row[] {
  return rows.filter(row => row.org === ORGANISATION && (detail !== 'inner' || row.detail === 1))
}

const junctionName = ({ parent, child, prefix, through }: Link) => (through ?? `${prefix}${parent}_${child}`).toLowerCase()

// The semantic layer ----------------------------------------------------------

function columnsOf({ cubes, links }: Pick<GeneratedCase, 'cubes' | 'links'>, cube: GeneratedCube): string[] {
  const named = (name: string) => cubes.find(each => each.name === name)!
  return [
    'id', ...(cube.compositeKey ? ['part'] : []), 'org', 'v', 'g', 't',
    ...links.filter(link => link.kind === 'belongsTo' && link.parent === cube.name).flatMap(link => Object.keys(foreignKey(named(link.child), link.prefix))),
    ...links.filter(link => ['hasMany', 'hasOne'].includes(link.kind) && link.child === cube.name).flatMap(link => Object.keys(foreignKey(named(link.parent), link.prefix)))
  ]
}

/** The key columns that the cube shows as dimensions. */
function keyDimensionsOf({ cubes, links }: Pick<GeneratedCase, 'cubes' | 'links'>, cube: GeneratedCube): string[] {
  const shown = links.filter(link => link.keyIsDimension).flatMap(link =>
    [link.parent, link.child].flatMap(name => Object.keys(foreignKey(cubes.find(each => each.name === name)!, link.prefix))))
  return columnsOf({ cubes, links }, cube).filter(column => ['id', 'part'].includes(column) || shown.includes(column))
}

/** The foreign key columns that the cube does not show. */
function hiddenKeysOf(generated: Pick<GeneratedCase, 'cubes' | 'links'>, cube: GeneratedCube): string[] {
  const shown = [...keyDimensionsOf(generated, cube), 'org', 'v', 'g', 't']
  return columnsOf(generated, cube).filter(column => !shown.includes(column))
}

type CreateTable = (name: string, columns: string[], rows: Row[], key?: string) => any

/**
 * What the joins of a layer are built from: the table of each cube, a way to add a junction table,
 * and the cubes, which a join reads only once they are all registered.
 */
interface LayerParts {
  generated: GeneratedCase
  tables: Record<string, any>
  createTable: CreateTable
  registered: Record<string, Cube>
}

function createLayer(generated: GeneratedCase) {
  const { cubes } = generated
  const database = new Database(':memory:')
  const createTable: CreateTable = (name, columns, rows, key) => {
    database.exec(`create table ${name} (${columns.map(column => `${column} integer`).join(', ')})`)
    const insert = database.prepare(`insert into ${name} values (${columns.map(() => '?').join(', ')})`)
    for (const row of rows) insert.run(columns.map(column => row[column] ?? null))
    return sqliteTable(name, Object.fromEntries(columns.map(column =>
      [column, column === 't' ? integer(column, { mode: 'timestamp' }) : column === key ? integer(column).primaryKey() : integer(column)])))
  }
  const tables = Object.fromEntries(cubes.map(cube => [cube.name, createTable(cube.name.toLowerCase(), columnsOf(generated, cube), cube.rows, cube.compositeKey ? undefined : 'id')]))

  const registered: Record<string, Cube> = {}
  const joins = declareJoins({ generated, tables, createTable, registered })

  const layer = new SemanticLayerCompiler({ drizzle: drizzle(database), engineType: 'sqlite' })
  for (const cube of cubes) {
    const details = cube.detail && createTable(`${cube.name.toLowerCase()}_details`, ['id', 'w'], cube.rows.filter(row => row.detail === 1))
    registered[cube.name] = defineGeneratedCube(generated, cube, tables[cube.name], details, joins[cube.name])
  }
  Object.values(registered).forEach(cube => layer.registerCube(cube))
  return { layer, close: () => database.close() }
}

/** The joins that each cube declares, by cube name. */
function declareJoins(parts: LayerParts): Record<string, Record<string, CubeJoin>> {
  const { cubes, links } = parts.generated
  const joins: Record<string, Record<string, CubeJoin>> = Object.fromEntries(cubes.map(cube => [cube.name, {}]))
  for (const link of links.filter(each => !each.undeclared)) {
    const [owner, target] = link.declaredOn === 'parent' ? [link.parent, link.child] : [link.child, link.parent]
    if (link.kind === 'belongsToMany') joins[owner][link.prefix + target] = junctionJoin(parts, link, owner, target)
    else declareKeyJoin(parts, joins, link, owner, target)
  }
  return joins
}

/** A join on a foreign key, from the cube that declares it, and the inverse lookup when the link declares one. */
function declareKeyJoin(parts: LayerParts, joins: Record<string, Record<string, CubeJoin>>, link: Link, owner: string, target: string): void {
  const holder = link.kind === 'belongsTo' ? link.parent : link.child
  const pointedTo = link.kind === 'belongsTo' ? link.child : link.parent
  const pairs = keyPairs(parts, link, parts.tables[holder], pointedTo)
  joins[owner][link.prefix + target] = {
    targetCube: () => parts.registered[target],
    relationship: owner === holder ? 'belongsTo' : link.kind === 'hasOne' ? 'hasOne' : 'hasMany',
    sqlJoinType: link.join,
    on: pairs.map(({ foreign, own }) => owner === holder ? { source: foreign, target: own } : { source: own, target: foreign })
  }
  if (link.declareInverseLookup) {
    joins[holder][link.prefix + pointedTo] = {
      targetCube: () => parts.registered[pointedTo], relationship: 'belongsTo',
      on: pairs.map(({ foreign, own }) => ({ source: foreign, target: own }))
    }
  }
}

/** Each foreign key column of the holder's table, with the key column of the cube it points to. */
function keyPairs({ generated, tables }: LayerParts, link: Link, holder: any, pointedTo: string) {
  const cube = generated.cubes.find(each => each.name === pointedTo)!
  return Object.keys(foreignKey(cube, link.prefix)).map(column => ({
    foreign: holder[column], own: tables[pointedTo][column.endsWith('_part') ? 'part' : 'id']
  }))
}

/** A belongsToMany join through the link's junction table, or through the table of the cube it names. */
function junctionJoin(parts: LayerParts, link: Link, owner: string, target: string): CubeJoin {
  const { generated, tables, createTable, registered } = parts
  const named = (name: string) => generated.cubes.find(cube => cube.name === name)!
  const table = link.through ? tables[link.through] : createTable(junctionName(link), ['org', ...[link.parent, link.child].flatMap(name => Object.keys(foreignKey(named(name), link.prefix)))], link.junction)
  return {
    targetCube: () => registered[target], relationship: 'belongsToMany', on: [],
    through: {
      table,
      sourceKey: keyPairs(parts, link, table, owner).map(({ foreign, own }) => ({ source: own, target: foreign })),
      targetKey: keyPairs(parts, link, table, target).map(({ foreign, own }) => ({ source: foreign, target: own })),
      securitySql: securityContext => link.strict ? and(eq(table.org, securityContext.org), isNotNull(table.g))! : eq(table.org, securityContext.org)
    }
  }
}

function defineGeneratedCube(generated: GeneratedCase, cube: GeneratedCube, table: any, details: any, joins: Record<string, CubeJoin>): Cube {
  const dimensions = [...keyDimensionsOf(generated, cube), 'v', 'g', 't']
  return defineCube(cube.name, {
    sql: context => ({
      from: table,
      ...(cube.detail && { joins: [{ table: details, type: cube.detail, on: eq(details.id, table.id) }] }),
      where: eq(table.org, context.securityContext.org)
    }),
    joins,
    dimensions: {
      ...Object.fromEntries(dimensions.map(name => [name, {
        name, type: name === 't' ? 'time' : 'number', sql: table[name], ...((cube.declaresKey || cube.detail) && (name === 'id' || name === 'part') && { primaryKey: true })
      }])),
      ...(cube.misleadingNames && Object.fromEntries(hiddenKeysOf(generated, cube).map(name => [name, { name, type: 'number', sql: table.v }]))),
      ...(cube.detail && { w: { name: 'w', type: 'number', sql: details.w } })
    },
    measures: {
      ...(cube.detail && { detail: { name: 'detail', type: 'sum', sql: details.w } }),
      ...(cube.misleadingNames && { id: { name: 'id', type: 'sum', sql: table.v } }),
      ...Object.fromEntries(Object.entries(windowKinds).map(([name, kind]) => [name, { name, ...kind.define() }])),
      ...Object.fromEntries(Object.entries(measureKinds).map(([name, kind]) => [name, { name, ...kind.define(table) }])),
      ...(cube.other && { withOther: { name: 'withOther', type: 'calculated', calculatedSql: `COALESCE({${cube.other}.sum}, 0) + {count}` } })
    }
  } as Omit<Cube, 'name'>)
}

// The expected totals -----------------------------------------------------------

type Step = { fromCube: string, toCube: string, link: Link }

function memberCubes({ cubes }: GeneratedCase, members: string[]): string[] {
  return [...new Set(members.flatMap(member => {
    const [name, field] = split(member)
    return field === 'withOther' ? [name, cubes.find(cube => cube.name === name)!.other!] : [name]
  }))]
}

function cubesInQuery(generated: GeneratedCase) {
  const { query } = generated
  return memberCubes(generated, [
    ...query.measures!, ...query.dimensions!, ...(query.timeDimensions ?? []).map(time => time.dimension),
    ...(query.filters ?? []).flatMap(leaves).map(({ member }) => member)
  ])
}

type Paths = (fromCube: string, target: string) => Step[][]

/** Enumerate paths in the small fixture graph, independently of the planner. */
function referenceRoute(generated: GeneratedCase, analysis: QueryAnalysis) {
  const { query, cubes, links } = generated
  const measured = memberCubes(generated, query.measures!)
  const used = cubesInQuery(generated).sort()
  const edges = links.filter(link => !link.undeclared)
  const paths = (fromCube: string, target: string, seen: string[] = []): Step[][] => {
    if (fromCube === target) return [[]]
    if (seen.includes(fromCube)) return []
    return edges.flatMap(link => {
      // The generated junctions are optional, so only the declaring end owns the relationship.
      if (link.kind === 'belongsToMany' && link[link.declaredOn] !== fromCube) return []
      const toCube = link.parent === fromCube ? link.child : link.child === fromCube ? link.parent : undefined
      return !toCube ? [] : paths(toCube, target, [...seen, fromCube]).map(rest => [{ fromCube, toCube, link }, ...rest])
    })
  }
  const start = routeStart(generated, used, paths)

  const steps = used.filter(target => target !== start).flatMap(target => {
    const options = paths(start, target)
    // A junction row is already specific to the source. Joining back from its
    // other end matches unrelated rows that happen to share that end.
    const cost = (path: Step[]) => path.filter((step, i) =>
      !used.includes(step.toCube) || path[i - 1]?.link.through === step.toCube).length
    if (!options.length) throw new Error(`Missing fixture route from ${start} to ${target}`)
    const best = Math.min(...options.map(cost))
    const tied = options.filter(path => cost(path) === best)
    if (tied.length === 1) return tied[0]
    const hint = analysis.joinPaths.find(route => route.targetCube === target)?.path
    if (!hint) return tied[0]
    return tied.find(path => path.length === hint.length && path.every(({ fromCube, toCube, link }, i) => {
      const step = hint[i]
      if (step.fromCube !== fromCube || step.toCube !== toCube) return false
      if (link.kind === 'belongsToMany') return step.junctionTable?.tableName === junctionName(link)
      const keys = step.joinColumns.flatMap(pair => [pair.sourceColumn, pair.targetColumn])
      return !step.junctionTable && [fromCube, toCube].some(name => keys.includes(Object.keys(foreignKey(cubes.find(c => c.name === name)!, link.prefix))[0]))
    })) ?? tied[0]
  })
  // An optional bridge to a single subtotal preserves the requested parent
  // groups, even when no visible link can supply a value for that subtotal.
  const optional = dimensionsOn(query, start) > 0 && measured.length === 1 && measured[0] !== start &&
    steps.some(step => (step.fromCube !== start && step.toCube === measured[0]) ||
      (step.fromCube === measured[0] && step.link.kind === 'belongsToMany'))
  return { start, steps, optional }
}

const dimensionsOn = (query: SemanticQuery, name: string) => query.dimensions!.filter(field => split(field)[0] === name).length

/** The cube the reference route starts from. */
function routeStart(generated: GeneratedCase, used: string[], paths: Paths): string {
  const { query, links } = generated
  const edges = links.filter(link => !link.undeclared)
  // A directed left join preserves the declaring cube's groups even when only its
  // child is measured. Among possible roots use the requested dimensions, the
  // number of declared links and finally the sorted names.
  const forward = ({ fromCube, link }: Step) => fromCube === link[link.declaredOn]
  const roots = used.filter(name => used.every(target => paths(name, target).some(path => path.every(forward))))
  const degree = (name: string) => edges.filter(link => link[link.declaredOn] === name).length
  // For a single total the measured side owns the records. A filter
  // on an optional lookup can match when the lookup has no record.
  const facts = memberCubes(generated, [...query.measures!, ...(query.filters ?? []).filter(filtersTotal).flatMap(leaves).map(f => f.member)])
  // A time dimension without a granularity is only a date filter
  const oneFact = facts.length === 1 && !query.dimensions!.length && !query.timeDimensions?.some(time => time.granularity) &&
    used.every(name => paths(facts[0], name).length > 0) && roots.length <= 1
  return oneFact ? facts[0] : roots.sort((a, b) => dimensionsOn(query, b) - dimensionsOn(query, a) || degree(b) - degree(a))[0] ?? used[0]
}

/** Every combination of linked, visible records on the chosen routes. */
function joinRecords(generated: GeneratedCase, analysis: QueryAnalysis): Tuple[] {
  const named = (name: string) => generated.cubes.find(cube => cube.name === name)!
  const visible = (name: string) => visibleRows(named(name))
  const { start, steps, optional } = referenceRoute(generated, analysis)
  let tuples: Tuple[] = visible(start).map(row => ({ [start]: row }))
  const joined = new Set([start])
  // A cube that is the junction of another step from the same cube gives that step its record
  const giveRecord = steps.filter(({ fromCube, toCube, link }) => link.kind !== 'belongsToMany' && steps.some(step => step.fromCube === fromCube && step.link.through === toCube))
  const stepsBefore = (cube: string): Step[] => steps.filter(step => step.toCube === cube).slice(0, 1).flatMap(step => [...stepsBefore(step.fromCube), step])
  for (const { fromCube, toCube, link } of [...giveRecord.flatMap(step => [...stepsBefore(step.fromCube), step]), ...steps]) {
    if (joined.has(toCube)) continue
    joined.add(toCube)
    const linked = link.kind === 'belongsToMany' ? linkedThroughJunction : linkedByKey
    const step = { generated, fromCube, toCube, link, optional }
    tuples = tuples.flatMap(tuple => linked(step, tuple[fromCube] ?? null, tuple).map(records => ({ ...tuple, ...records })))
  }
  return tuples
}

/** A step of the reference join, with the case its records come from. */
type JoinStep = Step & { generated: GeneratedCase, optional: boolean }

// A junction that is also a cube's table gives the link's own record of that cube, when both are linked the same way
const junctionOf = (cube: string, end: string) => `${cube} between ${end} and others`

/** The records linked to a record by a foreign key that either of them holds. */
function linkedByKey({ generated, fromCube, toCube, link }: JoinStep, from: Row | null, tuple: Tuple): Tuple[] {
  const named = (name: string) => generated.cubes.find(cube => cube.name === name)!
  const unmatched = link.join === 'left' ? [null] : []
  if (!from) return unmatched.map(record => ({ [toCube]: record }))
  const fromHolds = (link.kind === 'belongsTo') === (link.parent === fromCube)
  const [holder, pointedTo] = fromHolds ? [fromCube, toCube] : [toCube, fromCube]
  const isJunction = !link.prefix
  const shared = isJunction && !fromHolds ? tuple[junctionOf(holder, pointedTo)] : undefined
  const records = shared ? [shared] : visibleRows(named(toCube)).filter(to => fromHolds ? pointsTo(from, named(toCube), to, link.prefix) : pointsTo(to, named(fromCube), from, link.prefix))
  return (records.length > 0 ? records : unmatched).map(record => ({ [toCube]: record, ...(isJunction && { [junctionOf(holder, pointedTo)]: fromHolds ? from : record }) }))
}

/** The records linked to a record by the rows of a junction table, or of a cube that is the junction. */
function linkedThroughJunction({ generated, fromCube, toCube, link, optional }: JoinStep, from: Row | null, tuple: Tuple): Tuple[] {
  const named = (name: string) => generated.cubes.find(cube => cube.name === name)!
  const missing = optional ? [{ [toCube]: null }] : []
  const shared = link.through && tuple[junctionOf(link.through, fromCube)]
  if (!from && !shared) return missing
  const rows = link.through ? shared ? [shared] : shared === null ? [] : named(link.through).rows : link.junction
  const matches = rows.filter(row => row.org === ORGANISATION && (!link.strict || row.g !== null) && (shared || pointsTo(row, named(fromCube), from!, link.prefix))).map(row => ({
    [toCube]: visibleRows(named(toCube)).find(to => pointsTo(row, named(toCube), to, link.prefix)) ?? null,
    ...(link.through && { [junctionOf(link.through, fromCube)]: row })
  }))
  return matches.length ? matches : missing
}

const split = (member: string) => member.split('.') as [string, string]
const recordsOf = (tuples: Tuple[], cube: string) => [...new Set(tuples.map(tuple => tuple[cube]).filter((row): row is Row => Boolean(row)))]
const measureTotal = (tuples: Tuple[], member: string, cubes: GeneratedCube[]): Value => {
  const [name, kind] = split(member)
  if (kind === 'id') return sumOf(recordsOf(tuples, name))
  if (kind === 'detail') return sum(recordsOf(tuples, name).flatMap(row => row.w ?? []))
  if (kind !== 'withOther') return measureKinds[kind].total(recordsOf(tuples, name))
  return (sumOf(recordsOf(tuples, cubes.find(cube => cube.name === name)!.other!)) ?? 0) + recordsOf(tuples, name).length
}

/**
 * A group's result from its children's. As in Cube.js's BaseGroupFilter, it leaves out the children
 * that build no condition (undefined) and builds none when none are left.
 */
function groupResult(all: boolean, children: (boolean | undefined)[]): boolean | undefined {
  const results = children.filter(result => result !== undefined)
  if (results.length === 0) return undefined
  return all ? results.every(Boolean) : results.some(Boolean)
}

/** Whether a record passes, or undefined when the filter builds no condition, which only the top level reads, as no filter. */
function matches(filter: Filter, valueOf: (member: string) => Value): boolean | undefined {
  if ('or' in filter && filter.or) return groupResult(false, filter.or.map(each => matches(each, valueOf)))
  if ('and' in filter && filter.and) return groupResult(true, filter.and.map(each => matches(each, valueOf)))
  const condition = filter as FilterCondition
  return conditionMatches(condition, valueOf(condition.member))
}

function conditionMatches({ operator, values }: FilterCondition, value: Value): boolean {
  if (operator === 'notSet') return value === null
  // A negative filter keeps an empty value, as in Cube.js: null differs from every number
  if (operator === 'notEquals') return value !== Number(values?.[0])
  if (value === null) return false
  const limit = Number(values?.[0])
  return operator === 'gt' ? value > limit : operator === 'lt' ? value < limit : operator === 'equals' ? value === limit : true
}

const leaves = (filter: Filter): FilterCondition[] =>
  'or' in filter && filter.or ? filter.or.flatMap(leaves) : 'and' in filter && filter.and ? filter.and.flatMap(leaves) : [filter as FilterCondition]
const filtersTotal = (filter: Filter) => leaves(filter).some(({ member }) => [...Object.keys(measureKinds), 'withOther'].includes(split(member)[1]))
const sumBehind = (member: string) => split(member)[1] in windowKinds ? `${split(member)[0]}.sum` : undefined
const monthOf = (seconds: Value) => seconds === null ? null : new Date(seconds * 1000).toISOString().slice(0, 7)

type Totals = Map<string, (member: string) => Value>

function expectedTotals(generated: GeneratedCase, analysis: QueryAnalysis): Totals {
  const { query } = generated
  const groups = new Map<string, Tuple[]>()
  // An aggregate without a GROUP BY has one result even with no input rows.
  if (!query.dimensions!.length && !query.timeDimensions?.some(time => time.granularity)) groups.set('[]', [])
  const misleading = new Set(generated.cubes.filter(cube => cube.misleadingNames).flatMap(cube => hiddenKeysOf(generated, cube).map(name => `${cube.name}.${name}`)))
  for (const tuple of joinRecords(generated, analysis)) {
    const valueOf = (member: string) => { const [cube, field] = split(member); return tuple[cube]?.[misleading.has(member) ? 'v' : field] ?? null }
    if (!inDateRanges(query, valueOf) || !(query.filters ?? []).filter(filter => !filtersTotal(filter)).every(filter => matches(filter, valueOf) !== false)) continue
    const key = groupOf(query, valueOf)
    groups.set(key, [...groups.get(key) ?? [], tuple])
  }
  return new Map([...groups].map(([key, tuples]) => [key, (member: string) => measureTotal(tuples, member, generated.cubes)]))
}

function inDateRanges(query: SemanticQuery, valueOf: (member: string) => Value): boolean {
  return (query.timeDimensions ?? []).every(({ dimension, dateRange }) => {
    if (!dateRange) return true
    const [from, to] = (dateRange as [string, string]).map(day => Date.parse(`${day}T00:00:00Z`) / 1000)
    const time = valueOf(dimension)
    return time !== null && time >= from && time < to + DAY
  })
}

/** The group of a joined row: its dimensions, then the month of each time dimension with a granularity. */
function groupOf(query: SemanticQuery, valueOf: (member: string) => Value): string {
  return JSON.stringify([
    ...query.dimensions!.map(valueOf),
    ...(query.timeDimensions ?? []).filter(time => time.granularity).map(time => monthOf(valueOf(time.dimension)))
  ])
}

// Checks --------------------------------------------------------------------

export interface Problem {
  kind: string
  detail: string
}

const roundNumber = (value: number) => Number(value.toPrecision(9))
const rounded = (value: unknown) => value === null || value === undefined ? null : roundNumber(Number(value))
const countLike = (member: string) => ['count', 'distinct', 'large'].includes(split(member)[1])
// Some execution paths present an empty non-count measure as zero.
const comparable = (member: string, value: unknown) => !countLike(member) && value === 0 ? null : rounded(value)

/**
 * Compare every group, even one whose measures are all null or zero.
 * Reordering members must preserve every returned group and value.
 *
 * @returns What went wrong, or undefined. `refused` problems are queries that the layer says it cannot answer.
 */
type ResultRow = Record<string, unknown>

/** A case's layer with the query it runs, and how the checks read its rows. */
interface CaseRun {
  generated: GeneratedCase
  layer: SemanticLayerCompiler
  context: { org: number }
  /** The query without its order, limit and offset */
  unlimited: SemanticQuery
  fields: string[]
  keyOf: (row: ResultRow) => string
}

export async function findProblem(generated: GeneratedCase): Promise<Problem | undefined> {
  const { query } = generated
  const { order: _order, limit, offset: _offset, ...unlimited } = query
  const context = { org: ORGANISATION }
  const { layer, close } = createLayer(generated)
  try {
    const keyOf = (row: ResultRow) => JSON.stringify([
      ...query.dimensions!.map(member => row[member] ?? null),
      ...(query.timeDimensions ?? []).filter(time => time.granularity)
        .map(time => row[time.dimension] ? new Date(row[time.dimension] as string).toISOString().slice(0, 7) : null)
    ])

    const analysis = layer.analyzeQuery(unlimited, context)
    const expected = analysis.querySummary.measureStrategy === 'multiFactMerge'
      ? mergedTotals(generated, unlimited, fact => layer.analyzeQuery(fact, context))
      : expectedTotals(generated, analysis)
    const want = wantedTotals(query, expected)

    const fields = [...query.measures!, ...query.dimensions!, ...(query.timeDimensions ?? []).filter(time => time.granularity).map(time => time.dimension)]
    const run: CaseRun = { generated, layer, context, unlimited, fields, keyOf }
    const { data } = await layer.execute(unlimited, context)
    const problem = totalsProblem(run, analysis, data, want) ?? await reorderedProblem(run, analysis, data)
    if (problem) return problem
    return limit === undefined ? undefined : await pageProblem(run, data, limit)
  } catch (error) {
    const { name, message, cause } = error as Error
    const reason = String((cause as Error | undefined)?.message ?? message)
    return { kind: name === 'QueryValidationError' || reason.includes('No join path found') ? 'refused' : 'error', detail: reason }
  } finally {
    close()
  }
}

const withTotals = (totals: [string, (number | null)[]][]) =>
  Object.fromEntries(totals.sort(([a], [b]) => a < b ? -1 : 1))
const isFact = (member: string, cube: string) => split(member)[0] === cube

/** The measures of each group that passes the filters on totals. */
function wantedTotals(query: SemanticQuery, expected: Totals) {
  const totalFilters = (query.filters ?? []).filter(filtersTotal)
  const groups = [...expected].filter(([, total]) => totalFilters.every(filter => matches(filter, total) !== false))
  const windowTotal = (member: string, summed: string, total: (member: string) => Value) => {
    const own = total(summed)
    // Some plans show a sum over nothing as 0
    return own === null || own === 0 ? null : windowKinds[split(member)[1]].total(own, groups.flatMap(([, other]) => other(summed) ?? []))
  }
  return withTotals(groups.map(([key, total]) => [key, query.measures!.map(member => {
    const summed = sumBehind(member)
    return comparable(member, summed ? windowTotal(member, summed, total) : total(member))
  })]))
}

/** Each fact is counted on its own. A filter on one fact does not apply to the others. */
function mergedTotals(generated: GeneratedCase, unlimited: SemanticQuery, analyze: (fact: SemanticQuery) => QueryAnalysis): Totals {
  const { query } = generated
  const otherOf = (member: string) => generated.cubes.find(cube => isFact(member, cube.name))!.other
  const partsOf = (member: string) => split(member)[1] === 'withOther' ? [`${otherOf(member)}.sum`, `${split(member)[0]}.count`] : [sumBehind(member) ?? member]
  const filtered = (query.filters ?? []).filter(filtersTotal).flatMap(leaves).map(({ member }) => member)
  const totals = [...query.measures!, ...filtered].flatMap(partsOf)
  const expected: Totals = new Map()
  const shared = split(query.dimensions![0] ?? query.timeDimensions!.find(time => time.granularity)!.dimension)[0]
  for (const cube of new Set(totals.map(member => split(member)[0]))) {
    const reads = (member: string) => [cube, shared].includes(split(member)[0])
    const fact = { ...unlimited, timeDimensions: query.timeDimensions?.filter(time => reads(time.dimension)), measures: totals.filter(member => isFact(member, cube)), filters: query.filters?.filter(filter => !filtersTotal(filter) && leaves(filter).every(({ member }) => reads(member))) }
    for (const [key, total] of expectedTotals({ ...generated, query: fact }, analyze(fact))) {
      const others = expected.get(key)
      expected.set(key, member => isFact(member, cube) ? total(member) : others?.(member) ?? (countLike(member) ? 0 : null))
    }
  }
  for (const [key, total] of expected) {
    expected.set(key, member => split(member)[1] === 'withOther' ? partsOf(member).reduce((added, part) => added + (total(part) ?? 0), 0) : total(member))
  }
  return expected
}

function checkRows({ fields, keyOf }: CaseRun, rows: ResultRow[]): Problem | undefined {
  for (const row of rows) {
    const missing = fields.filter(member => !Object.hasOwn(row, member) || row[member] === undefined)
    if (missing.length) return { kind: 'missing field', detail: JSON.stringify({ missing, row }) }
  }
  if (new Set(rows.map(keyOf)).size < rows.length) return { kind: 'repeated group', detail: JSON.stringify(rows) }
}

/** The rows that the query returned, against the wanted groups and totals. */
function totalsProblem(run: CaseRun, analysis: QueryAnalysis, data: ResultRow[], want: ReturnType<typeof withTotals>): Problem | undefined {
  const problem = checkRows(run, data)
  if (problem) return problem
  const measures = run.generated.query.measures!
  const got = withTotals(data.map(row => [run.keyOf(row), measures.map(member => {
    const summed = sumBehind(member)
    return comparable(member, summed && comparable(summed, row[summed]) === null ? null : row[member])
  })]))
  const sameGroups = JSON.stringify(Object.keys(got)) === JSON.stringify(Object.keys(want))
  if (!sameGroups || JSON.stringify(got) !== JSON.stringify(want)) {
    return { kind: sameGroups ? 'wrong totals' : 'wrong groups', detail: `${analysis.querySummary.measureStrategy} from ${analysis.primaryCube.selectedCube}\n  got  ${JSON.stringify(got)}\n  want ${JSON.stringify(want)}` }
  }
}

const routeOf = ({ primaryCube, joinPaths }: QueryAnalysis) => `${primaryCube.selectedCube}: ${(joinPaths ?? []).map(({ path }) => (path ?? []).map(step => `${step.fromCube}>${step.toCube}`).join(' ')).sort().join(', ')}`

/** The same query with its members in another order, and the fixed rows of the case if it has them. */
async function reorderedProblem(run: CaseRun, analysis: QueryAnalysis, data: ResultRow[]): Promise<Problem | undefined> {
  const { generated, layer, context, unlimited, fields } = run
  const { query } = generated
  const measures = query.measures!
  // The same query with its members in another order
  const reordered: SemanticQuery = { ...unlimited, measures: [...measures].reverse(), dimensions: [...query.dimensions!].reverse(), filters: query.filters && [...query.filters].reverse() }
  const reversed = (await layer.execute(reordered, context)).data
  const reversedProblem = checkRows(run, reversed)
  if (reversedProblem) return reversedProblem
  // checkRows has rejected absent fields. Keep every row, including all-null and
  // all-zero groups, and compare window values even when their underlying sum is empty.
  const rowsInFieldOrder = (rows: ResultRow[]) => rows.map(row => JSON.stringify(fields.map(member => {
    const value = row[member]
    if (typeof value !== 'number') return value
    if (!Number.isFinite(value)) return String(value)
    return measures.includes(member) ? roundNumber(value) : value
  }))).sort()
  const originalRows = rowsInFieldOrder(data)
  if (generated.expectedRows && JSON.stringify(originalRows) !== JSON.stringify(rowsInFieldOrder(generated.expectedRows))) {
    return { kind: 'wrong fixed rows', detail: `got ${JSON.stringify(data)}\n  want ${JSON.stringify(generated.expectedRows)}` }
  }
  const reversedRows = rowsInFieldOrder(reversed)
  if (originalRows.length !== reversedRows.length || originalRows.some((row, index) => row !== reversedRows[index])) {
    return { kind: 'order of members', detail: `fields ${JSON.stringify(fields)}\n  by ${routeOf(analysis)}\n  got  [${originalRows.join(', ')}]\n  reversed, by ${routeOf(layer.analyzeQuery(reordered, context))}\n  got  [${reversedRows.join(', ')}]` }
  }
}

/** The page of a limited query: rows of the whole result, in order, and its total. */
async function pageProblem(run: CaseRun, data: ResultRow[], limit: number): Promise<Problem | undefined> {
  const { generated: { query }, layer, context, keyOf } = run
  const { order, offset = 0 } = query
  const measures = query.measures!
  const page = await layer.execute({ ...query, total: true }, context)
  const problem = checkRows(run, page.data)
  if (problem) return problem
  const [member, direction] = Object.entries(order!)[0] as [string, 'asc' | 'desc']
  // SQLite sorts empty values first
  const value = (row: ResultRow) => row[member] === null ? -Infinity : Number(row[member])
  const sorted = data.map(value).sort((a, b) => direction === 'asc' ? a - b : b - a).slice(offset, offset + limit)
  const all = new Set(data.map(row => JSON.stringify([keyOf(row), measures.map(each => rounded(row[each]))])))
  const strangers = page.data.filter(row => !all.has(JSON.stringify([keyOf(row), measures.map(each => rounded(row[each]))])))
  if (JSON.stringify(page.data.map(value)) !== JSON.stringify(sorted) || strangers.length > 0 || page.total !== data.length) {
    return { kind: 'wrong page', detail: `got ${JSON.stringify(page.data)} of ${page.total}\n  want ${JSON.stringify(sorted)} of ${JSON.stringify(data)}` }
  }
}

/** A smaller case with the same kind of problem. */
export async function shrink(generated: GeneratedCase, kind: string): Promise<GeneratedCase> {
  const smaller = function* (from: GeneratedCase): Generator<GeneratedCase> {
    yield* withoutUnusedCube(from)
    yield* withoutQueryPart(from)
    yield* withoutRecord(from)
  }
  let current = generated
  for (let found = true; found;) {
    found = false
    for (const each of smaller(current)) {
      const candidate = structuredClone(each)
      hideUnlinked(candidate.cubes, candidate.links)
      if (candidate.query.order && !candidate.query.measures!.includes(Object.keys(candidate.query.order)[0])) continue
      if ((await findProblem(candidate))?.kind !== kind) continue
      current = candidate
      found = true
      break
    }
  }
  return current
}

const without = <T>(values: T[], index: number) => values.filter((_, each) => each !== index)

/** The case without one cube that the query does not use and that has one link at most. */
function* withoutUnusedCube(from: GeneratedCase): Generator<GeneratedCase> {
  const usedCubes = new Set(cubesInQuery(from))
  for (const cube of from.cubes) {
    const touching = from.links.filter(link => link.parent === cube.name || link.child === cube.name)
    if (usedCubes.has(cube.name) || touching.length > 1) continue
    yield { ...from, cubes: from.cubes.filter(each => each !== cube).map(each => each.other === cube.name ? { ...each, other: undefined } : each), links: from.links.filter(link => !touching.includes(link)) }
  }
}

/** The case without its page, its time dimensions, or one filter, measure or dimension. */
function* withoutQueryPart(from: GeneratedCase): Generator<GeneratedCase> {
  const { query } = from
  if (query.limit !== undefined) { const { limit: _limit, order: _order, offset: _offset, ...rest } = query; yield { ...from, query: rest } }
  if (query.timeDimensions) { const { timeDimensions: _time, ...rest } = query; yield { ...from, query: rest } }
  for (const index of query.filters?.keys() ?? []) yield { ...from, query: { ...query, filters: without(query.filters!, index) } }
  yield* withoutMeasure(from)
  for (const index of query.dimensions!.keys()) yield { ...from, query: { ...query, dimensions: without(query.dimensions!, index) } }
}

/** The case without one measure, unless a window that is left needs it. */
function* withoutMeasure(from: GeneratedCase): Generator<GeneratedCase> {
  const { query } = from
  if (query.measures!.length > 1) for (const index of query.measures!.keys()) {
    const measures = without(query.measures!, index)
    if (measures.every(member => measures.includes(sumBehind(member) ?? member))) yield { ...from, query: { ...query, measures } }
  }
}

/** The case without one record of a cube or one row of a junction. */
function* withoutRecord(from: GeneratedCase): Generator<GeneratedCase> {
  for (const [at, cube] of from.cubes.entries()) {
    for (const index of cube.rows.keys()) yield { ...from, cubes: from.cubes.map((each, position) => position === at ? { ...cube, rows: without(cube.rows, index) } : each) }
  }
  for (const [at, link] of from.links.entries()) {
    for (const index of link.junction.keys()) yield { ...from, links: from.links.map((each, position) => position === at ? { ...link, junction: without(link.junction, index) } : each) }
  }
}

/** A case as text, for a failure message. */
export async function describeCase(generated: GeneratedCase): Promise<string> {
  const { layer, close } = createLayer(generated)
  let statement: string
  try {
    statement = (await layer.dryRun(generated.query, { org: ORGANISATION })).sql
  } catch (error) {
    statement = String(error)
  }
  close()
  return [
    `seed ${generated.seed}`,
    ...generated.links.map(link => `${link.parent} ${link.kind} ${link.child}${link.through ? ` through ${link.through}` : ''}${link.strict ? ' where g is set' : ''}${link.prefix ? ` by ${link.prefix}keys` : ''}, ${link.undeclared ? 'not declared' : `declared on the ${link.declaredOn}`}, ${link.join} join${link.junction.length > 0 ? ` ${JSON.stringify(link.junction)}` : ''}`),
    ...generated.cubes.map(cube => `${cube.name}${cube.compositeKey ? ' (key: id, part)' : ''}${cube.detail ? ` (${cube.detail} join to its details)` : ''}${cube.misleadingNames ? ' (misleading names)' : ''} ${JSON.stringify(cube.rows)}`),
    JSON.stringify(generated.query),
    statement
  ].join('\n')
}
