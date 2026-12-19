/**
 * Every kind of window measure against a reference that works the window out
 * row by row from the same query without the window measure.
 *
 * The reference puts empty values last in either direction, so a group without
 * a total never outranks one with a total, on every database.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { eq, sql } from 'drizzle-orm'
import { getLocale, loadLocale, t } from '../src/i18n/runtime'
import { defineCube } from '../src/server/cube-utils'
import { QueryExecutor } from '../src/server/executor'
import type { Cube, Measure, QueryContext, SemanticQuery } from '../src/server/types'
import { createTestDatabaseExecutor, getTestDatabaseType, getTestSchema } from './helpers/test-database'
import { testSecurityContexts } from './helpers/enhanced-test-data'
import { expectRefusedBeforeSql } from './helpers/refused-before-sql'

const { departments, employees, timeEntries } = await getTestSchema()
const org = (ctx: QueryContext) => ctx.securityContext.organisationId

type Config = NonNullable<Measure['windowConfig']>
type Row = Record<string, unknown>

const whole = { type: 'rows', start: 'unbounded', end: 'unbounded' } as const
/** Window measures over `total`. `department` is the department dimension that the query groups by. */
const windows = (department: string): Record<string, [Measure['type'], Config]> => {
  const byDepartment = [{ field: department, direction: 'asc' }] as const
  const byTotal = [{ field: 'total', direction: 'desc' }, ...byDepartment] as const
  return {
    rank: ['rank', { orderBy: [{ field: 'total', direction: 'desc' }] }],
    rankUp: ['rank', { orderBy: [{ field: 'total', direction: 'asc' }] }],
    rankInside: ['rank', { partitionBy: ['active'], orderBy: [{ field: 'total', direction: 'desc' }] }],
    rankQualified: ['rank', { partitionBy: ['Staff.active'], orderBy: [{ field: 'Staff.total', direction: 'desc' }] }],
    rankByCount: ['denseRank', { orderBy: [{ field: 'count', direction: 'desc' }] }],
    number: ['rowNumber', { partitionBy: ['active'], orderBy: [...byTotal] }],
    buckets: ['ntile', { partitionBy: ['active'], nTile: 3, orderBy: [...byTotal] }],
    previous: ['lag', { partitionBy: ['active'], operation: 'raw', orderBy: [...byDepartment] }],
    change: ['lag', { partitionBy: ['active'], orderBy: [...byDepartment] }],
    changeDown: ['lag', { partitionBy: ['active'], orderBy: [{ field: department, direction: 'desc' }] }],
    ratio: ['lag', { partitionBy: ['active'], operation: 'ratio', orderBy: [...byDepartment] }],
    percent: ['lag', { partitionBy: ['active'], operation: 'percentChange', orderBy: [...byDepartment] }],
    countRatio: ['lag', { measure: 'count', partitionBy: ['active'], operation: 'ratio', orderBy: [...byDepartment] }],
    mixedPercent: ['lag', { measure: 'mixed', partitionBy: ['active'], operation: 'percentChange', orderBy: [...byDepartment] }],
    secondNext: ['lead', { partitionBy: ['active'], operation: 'raw', offset: 2, defaultValue: 0, orderBy: [...byDepartment] }],
    first: ['firstValue', { partitionBy: ['active'], orderBy: [...byTotal] }],
    last: ['lastValue', { partitionBy: ['active'], orderBy: [...byTotal], frame: whole }],
    moving: ['movingSum', { partitionBy: ['active'], orderBy: [...byDepartment], frame: { type: 'rows', start: 1, end: 'current' } }],
    movingMean: ['movingAvg', { partitionBy: ['active'], orderBy: [...byDepartment], frame: { type: 'rows', start: 1, end: 1 } }],
    running: ['movingSum', { partitionBy: ['active'], orderBy: [...byDepartment] }],
    share: ['movingSum', { measure: 'count', partitionBy: ['active'], operation: 'ratio', orderBy: [...byDepartment], frame: whole }]
  }
}

const measuresOf = (department: string, prefix: string): Record<string, Measure> =>
  Object.fromEntries(Object.entries(windows(department)).map(([name, [type, config]]) => [
    prefix + name, { name: prefix + name, type, windowConfig: { measure: 'total', ...config } }
  ]))

const orderedBy = (field: string): Measure => ({ name: 'x', type: 'rank', windowConfig: { measure: 'total', orderBy: [{ field, direction: 'asc' }] } })
const partitionedBy = (...partitionBy: string[]): Measure => ({ name: 'x', type: 'rank', windowConfig: { measure: 'total', partitionBy, orderBy: [{ field: 'total', direction: 'desc' }] } })

const cubes = new Map<string, Cube>([
  defineCube('Departments', {
    sql: ctx => ({ from: departments, where: eq(departments.organisationId, org(ctx)) }),
    joins: { Staff: { targetCube: 'Staff', relationship: 'hasMany', on: [{ source: departments.id, target: employees.departmentId }] } },
    dimensions: { id: { name: 'id', type: 'number', sql: departments.id, primaryKey: true } },
    measures: { count: { name: 'count', type: 'count', sql: departments.id } }
  }),
  defineCube('Staff', {
    sql: ctx => ({ from: employees, where: eq(employees.organisationId, org(ctx)) }),
    dimensions: {
      id: { name: 'id', type: 'number', sql: employees.id, primaryKey: true },
      name: { name: 'name', type: 'string', sql: employees.name },
      department: { name: 'department', type: 'number', sql: employees.departmentId },
      active: { name: 'active', type: 'boolean', sql: employees.active },
      createdAt: { name: 'createdAt', type: 'time', sql: employees.createdAt }
    },
    measures: {
      total: { name: 'total', type: 'sum', sql: employees.salary },
      count: { name: 'count', type: 'count', sql: employees.id },
      // Whole numbers whose percentages have fractions
      mixed: { name: 'mixed', type: 'sum', sql: sql`${employees.id} % 7 + 3` },
      ...measuresOf('department', 'own_'),
      ...measuresOf('Departments.id', 'linked_'),
      byTime: { name: 'byTime', type: 'lag', windowConfig: { measure: 'count' } },
      timeRank: { name: 'timeRank', type: 'rank', windowConfig: { measure: 'count' } },
      unknownOrder: { ...orderedBy('nope'), name: 'unknownOrder' },
      unknownPartition: { ...partitionedBy('nope'), name: 'unknownPartition' },
      unselectedOrder: { ...orderedBy('name'), name: 'unselectedOrder' },
      byName: { ...orderedBy('name'), name: 'byName' },
      bounded: { name: 'bounded', type: 'movingSum', windowConfig: { measure: 'total', frame: { type: 'rows', start: 1, end: 'current' } } },
      withoutOrder: { name: 'withoutOrder', type: 'lag', windowConfig: { measure: 'total' } },
      rowsUnknown: { name: 'rowsUnknown', type: 'rank', sql: employees.salary, windowConfig: { orderBy: [{ field: 'nope', direction: 'asc' }] } },
      rowsElsewhere: { name: 'rowsElsewhere', type: 'rank', sql: employees.salary, windowConfig: { partitionBy: ['Departments.id'], orderBy: [{ field: 'id', direction: 'asc' }] } },
      unselectedPartition: { ...partitionedBy('Departments.id'), name: 'unselectedPartition' }
    }
  })
].map(cube => [cube.name, cube]))

/** Windows without a partition, over salaries and time entries as two facts of a department */
const unpartitioned = ['rank', 'rankUp', 'change'] as const
const overSalaries = [...unpartitioned, 'meanRankUp', 'rankUpByDouble']
const twoFacts = new Map<string, Cube>([
  defineCube('Departments', {
    sql: ctx => ({ from: departments, where: eq(departments.organisationId, org(ctx)) }),
    joins: {
      Staff: { targetCube: 'Staff', relationship: 'hasMany', on: [{ source: departments.id, target: employees.departmentId }] },
      Entries: { targetCube: 'Entries', relationship: 'hasMany', on: [{ source: departments.id, target: timeEntries.departmentId }] }
    },
    dimensions: { id: { name: 'id', type: 'number', sql: departments.id, primaryKey: true } },
    measures: { count: { name: 'count', type: 'count', sql: departments.id } }
  }),
  defineCube('Staff', {
    sql: ctx => ({ from: employees, where: eq(employees.organisationId, org(ctx)) }),
    joins: { Departments: { targetCube: 'Departments', relationship: 'belongsTo', on: [{ source: employees.departmentId, target: departments.id }] } },
    dimensions: { id: { name: 'id', type: 'number', sql: employees.id, primaryKey: true } },
    measures: {
      total: { name: 'total', type: 'sum', sql: employees.salary },
      mean: { name: 'mean', type: 'avg', sql: employees.salary },
      double: { name: 'double', type: 'calculated', calculatedSql: '{total} * 2' },
      ...Object.fromEntries(unpartitioned.map(name => {
        const [type, { partitionBy: _partition, ...config }] = windows('Departments.id')[name]
        return [name, { name, type, windowConfig: { measure: 'total', ...config } }]
      })),
      meanRankUp: { name: 'meanRankUp', type: 'rank', windowConfig: { measure: 'mean', orderBy: [{ field: 'mean', direction: 'asc' }] } },
      rankUpByDouble: { name: 'rankUpByDouble', type: 'rank', windowConfig: { measure: 'total', orderBy: [{ field: 'double', direction: 'asc' }] } }
    }
  }),
  defineCube('Entries', {
    sql: ctx => ({ from: timeEntries, where: eq(timeEntries.organisationId, org(ctx)) }),
    joins: { Departments: { targetCube: 'Departments', relationship: 'belongsTo', on: [{ source: timeEntries.departmentId, target: departments.id }] } },
    dimensions: { id: { name: 'id', type: 'number', sql: timeEntries.id, primaryKey: true } },
    measures: { count: { name: 'count', type: 'count', sql: timeEntries.id } }
  })
].map(cube => [cube.name, cube]))

const round = (value: unknown) => value === null || value === undefined ? null : Math.round(Number(value) * 1000) / 1000
const truth = (value: unknown) => typeof value === 'boolean' ? Number(value) : value === null || value === undefined ? null : Number(value)

/** The window's value for every row, worked out from the rows alone. */
function reference(rows: Row[], type: Measure['type'], config: Config & { measure: string }): (number | null)[] {
  const read = (row: Row, field: string) => truth(row[field.includes('.') ? field : `Staff.${field}`])
  const order = config.orderBy ?? []
  const compare = (a: Row, b: Row) => {
    for (const { field, direction } of order) {
      const x = read(a, field), y = read(b, field)
      if (x === y) continue
      if (x === null) return 1
      if (y === null) return -1
      return direction === 'desc' ? y - x : x - y
    }
    return 0
  }
  const partitionOf = (row: Row) => JSON.stringify((config.partitionBy ?? []).map(field => read(row, field)))
  const sum = (values: (number | null)[]) => {
    const known = values.filter((value): value is number => value !== null)
    return known.length === 0 ? null : known.reduce((a, b) => a + b, 0)
  }
  return rows.map(row => {
    const part = rows.filter(other => partitionOf(other) === partitionOf(row)).sort(compare)
    const at = part.indexOf(row), values = part.map(other => read(other, config.measure)), current = values[at]
    const peersEnd = part.findLastIndex(other => compare(other, row) === 0)
    const [from, to] = frameBounds(config.frame, at, peersEnd, part.length)
    const framed = values.slice(from, to + 1)
    const offset = config.offset ?? 1
    const small = Math.floor(part.length / (config.nTile ?? 4)), large = part.length % (config.nTile ?? 4)
    const result = ({
      rank: () => 1 + part.filter(other => compare(other, row) < 0).length,
      denseRank: () => 1 + part.filter((other, i) => compare(other, row) < 0 && (i === 0 || compare(part[i - 1], other) !== 0)).length,
      rowNumber: () => at + 1,
      ntile: () => at < large * (small + 1) ? Math.floor(at / (small + 1)) + 1 : large + Math.floor((at - large * (small + 1)) / small) + 1,
      lag: () => at - offset < 0 ? config.defaultValue ?? null : values[at - offset],
      lead: () => at + offset >= part.length ? config.defaultValue ?? null : values[at + offset],
      firstValue: () => framed[0],
      lastValue: () => framed[framed.length - 1],
      movingSum: () => sum(framed),
      movingAvg: () => { const total = sum(framed); return total === null ? null : total / framed.filter(value => value !== null).length }
    } as Record<string, () => number | null>)[type]()
    const operation = config.operation ?? (type === 'lag' || type === 'lead' ? 'difference' : 'raw')
    return applyOperation(operation, current, result)
  })
}

/** The first and last row of the frame. Without a frame it ends at the row's last peer. */
function frameBounds(frame: Config['frame'], at: number, peersEnd: number, size: number): [number, number] {
  const from = !frame || frame.start === 'unbounded' ? 0 : Math.max(0, at - frame.start)
  const to = !frame ? peersEnd : frame.end === 'unbounded' ? size - 1 : frame.end === 'current' ? at : at + frame.end
  return [from, to]
}

/** The window's result as is, or the row's own value compared with it. */
function applyOperation(operation: NonNullable<Config['operation']>, current: number | null, result: number | null): number | null {
  if (operation === 'raw') return result
  if (current === null || result === null) return null
  if (operation === 'difference') return current - result
  if (result === 0) return null
  return operation === 'ratio' ? current / result : (current - result) / result * 100
}

describe('Window measures against a reference', () => {
  let executor: QueryExecutor
  let close: () => void

  beforeAll(async () => {
    const database = await createTestDatabaseExecutor()
    executor = new QueryExecutor(database.executor)
    close = database.close
  })
  afterAll(() => close?.())

  const run = async (query: SemanticQuery): Promise<Row[]> => (await executor.execute(cubes, query, testSecurityContexts.org1)).data

  const keyed = (rows: Row[], keys: string[], values: (number | null)[]) =>
    Object.fromEntries(rows.map((row, i) => [keys.map(key => truth(row[key])).join(), round(values[i])]))

  describe.each([
    ['one cube', 'own_', 'department', { dimensions: ['Staff.department', 'Staff.active'], measures: ['Staff.total', 'Staff.count', 'Staff.mixed'] }],
    ['linked cubes', 'linked_', 'Departments.id', { dimensions: ['Departments.id', 'Staff.active'], measures: ['Departments.count', 'Staff.total', 'Staff.count', 'Staff.mixed'] }]
  ] as [string, string, string, SemanticQuery & { dimensions: string[]; measures: string[] }][])('%s', (_name, prefix, department, query) => {
    it.each(Object.keys(windows(department)))('%s', async name => {
      const [type, config] = windows(department)[name]
      const plain = await run(query)
      const expected = reference(plain, type, { measure: 'total', ...config })
      expect(new Set(expected).size).toBeGreaterThan(1)
      if (name === 'countRatio' || name === 'mixedPercent') expect(expected.some(value => value !== null && value % 1 !== 0)).toBe(true)

      const member = `Staff.${prefix}${name}`
      for (const measures of [[...query.measures, member], [member]]) {
        const rows = await run({ ...query, measures })
        expect(keyed(rows, query.dimensions, rows.map(row => row[member] as number | null)))
          .toEqual(keyed(plain, query.dimensions, expected))
      }
    })
  })

  it('orders by the time dimension when the window names no order', async () => {
    const query: SemanticQuery = { measures: ['Staff.count'], timeDimensions: [{ dimension: 'Staff.createdAt', granularity: 'month' }] }
    const rows = await run({ ...query, measures: ['Staff.count', 'Staff.byTime', 'Staff.timeRank'] })
    const ordered = [...rows].sort((a, b) => Number(new Date(a['Staff.createdAt'] as string)) - Number(new Date(b['Staff.createdAt'] as string)))

    expect(ordered.map(row => Number(row['Staff.timeRank']))).toEqual(ordered.map((_, i) => i + 1))
    expect(ordered.map(row => round(row['Staff.byTime'])))
      .toEqual(ordered.map((row, i) => i === 0 ? null : Number(row['Staff.count']) - Number(ordered[i - 1]['Staff.count'])))
  })

  // As in Cube.js, where a rolling window or time shift by month and store runs per store
  describe('takes its order from the time dimension', () => {
    const staff = cubes.get('Staff')!
    const inside: Measure = { name: 'timeRankInside', type: 'rank', windowConfig: { measure: 'count', partitionBy: ['active'] } }
    const withInside = new Map([...cubes, ['Staff', { ...staff, measures: { ...staff.measures, timeRankInside: inside } }]])
    const read = async (query: SemanticQuery) => (await executor.execute(withInside, query, testSecurityContexts.org1)).data
    const month = { dimension: 'Staff.createdAt', granularity: 'month' } as const
    const time = (row: Row) => Number(new Date(row['Staff.createdAt'] as string))

    /** Each row's rank by time and difference from the previous period, among the rows that `same` puts with it. */
    function expectedOf(plain: Row[], same: (a: Row, b: Row) => boolean) {
      return plain.map(row => {
        const before = plain.filter(other => same(other, row) && time(other) < time(row))
        const previous = before.reduce<Row | undefined>((latest, other) => latest && time(latest) > time(other) ? latest : other, undefined)
        return [1 + before.length, previous ? Number(row['Staff.count']) - Number(previous['Staff.count']) : null]
      })
    }

    it('within each group of the other dimensions', async () => {
      const query: SemanticQuery = { dimensions: ['Staff.department'], measures: ['Staff.count'], timeDimensions: [month] }
      const plain = await read(query)
      const key = (row: Row) => `${row['Staff.department']}|${time(row)}`
      const expected = expectedOf(plain, (a, b) => a['Staff.department'] === b['Staff.department'])
      expect(expected.some(([rank]) => rank! > 1)).toBe(true)
      expect(plain.some(row => plain.some(other => other['Staff.department'] !== row['Staff.department'] && time(other) < time(row)))).toBe(true)

      const rows = await read({ ...query, measures: ['Staff.count', 'Staff.byTime', 'Staff.timeRank'] })
      expect(Object.fromEntries(rows.map(row => [key(row), [Number(row['Staff.timeRank']), round(row['Staff.byTime'])]])))
        .toEqual(Object.fromEntries(plain.map((row, i) => [key(row), expected[i]])))
    })

    it('within the partition that the window names', async () => {
      const query: SemanticQuery = { dimensions: ['Staff.department', 'Staff.active'], measures: ['Staff.count'], timeDimensions: [month] }
      const plain = await read(query)
      const key = (row: Row) => `${row['Staff.department']}|${truth(row['Staff.active'])}|${time(row)}`
      const sameActive = (a: Row, b: Row) => truth(a['Staff.active']) === truth(b['Staff.active'])
      const expected = expectedOf(plain, sameActive).map(([rank]) => rank)
      expect(plain.some(row => plain.some(other => sameActive(other, row) &&
        other['Staff.department'] !== row['Staff.department'] && time(other) < time(row)))).toBe(true)

      const rows = await read({ ...query, measures: ['Staff.count', 'Staff.timeRankInside'] })
      expect(Object.fromEntries(rows.map(row => [key(row), Number(row['Staff.timeRankInside'])])))
        .toEqual(Object.fromEntries(plain.map((row, i) => [key(row), expected[i]])))
    })
  })

  it.each([
    ['unknownOrder', 'Staff.nope'],
    ['unknownPartition', 'Staff.nope'],
    ['unselectedOrder', 'Staff.name'],
    ['unselectedPartition', 'Departments.id'],
    ['bounded', 'has no order'],
    ['withoutOrder', 'has no order'],
    ['rowsUnknown', 'nope'],
    ['rowsElsewhere', 'Departments.id']
  ])('refuses %s instead of returning arbitrary values', async (name, field) => {
    await expect(run({ dimensions: ['Staff.department'], measures: [`Staff.${name}`] })).rejects.toThrow(field)
  })

  it.skipIf(['duckdb', 'databend'].includes(getTestDatabaseType()))('orders by a dimension that each group has one value for', async () => {
    const rows = await run({ dimensions: ['Staff.id'], measures: ['Staff.byName'] })
    const named = await run({ dimensions: ['Staff.id', 'Staff.name'], measures: ['Staff.byName'] })
    const ranks = (list: Row[]) => Object.fromEntries(list.map(row => [String(row['Staff.id']), Number(row['Staff.byName'])]))

    expect(new Set(Object.values(ranks(rows))).size).toBeGreaterThan(1)
    expect(ranks(rows)).toEqual(ranks(named))
  })

  // Departments 8 to 12 have time entries but no salary total: 8 has staff without salaries, 9 to 12 have none.
  // A merged report shows 0 for them. Rank (descending) puts a 0 last too, so it holds either way.
  it.each(overSalaries)('%s reads an empty total, not the 0 shown, when time entries join the report', async name => {
    const member = `Staff.${name}`
    const byDepartment = async (measures: string[]) => {
      const rows = (await executor.execute(twoFacts, { dimensions: ['Departments.id'], measures }, testSecurityContexts.org1)).data
      return keyed(rows, ['Departments.id'], rows.map(row => row[member] as number | null))
    }
    const salaries = (await executor.execute(twoFacts, { dimensions: ['Departments.id'], measures: ['Staff.total'] }, testSecurityContexts.org1)).data
    expect(salaries.filter(row => row['Staff.total'] === null).length).toBeGreaterThan(1)

    const alone = await byDepartment([member])
    expect(Object.keys(alone)).toHaveLength(salaries.length)
    for (const measures of [['Entries.count', member], ['Staff.total', 'Staff.mean', 'Staff.double', 'Entries.count', member]]) {
      expect(await byDepartment(measures)).toEqual(alone)
    }
  })

  // Cube.js filters after the window, over the windows of all groups. Until that is built, refuse
  // with a message that names the window, rather than fail inside the SQL builder.
  describe('refuses what would have to run after the window', () => {
    const staff = cubes.get('Staff')!
    const formulas: Record<string, Measure> = {
      rankPlusOne: { name: 'rankPlusOne', type: 'calculated', calculatedSql: '{own_rank} + 1' },
      rankPlusTwo: { name: 'rankPlusTwo', type: 'calculated', calculatedSql: '{rankPlusOne} + 1' },
      doubled: { name: 'doubled', type: 'calculated', calculatedSql: '{total} * 2' }
    }
    const withFormulas = new Map([...cubes, ['Staff', { ...staff, measures: { ...staff.measures, ...formulas } }]])
    const read = async (query: SemanticQuery, from = withFormulas) => (await executor.execute(from, query, testSecurityContexts.org1)).data
    const atMost = (member: string, value: number) => [{ member, operator: 'lte' as const, values: [value] }]
    const byDepartment = { dimensions: ['Staff.department'] }
    const merged = { dimensions: ['Departments.id'], measures: ['Staff.total', 'Entries.count'] }

    it.each<[string, SemanticQuery, Map<string, Cube>?]>([
      ['with the window selected', { ...byDepartment, measures: ['Staff.total', 'Staff.own_rank'], filters: atMost('Staff.own_rank', 2) }],
      ['without the window selected', { ...byDepartment, measures: ['Staff.total'], filters: atMost('Staff.own_rank', 2) }],
      ['on a running total', { ...byDepartment, measures: ['Staff.total'], filters: atMost('Staff.own_running', 100000) }],
      ['in a merged report', { ...merged, measures: [...merged.measures, 'Staff.rank'], filters: atMost('Staff.rank', 2) }, twoFacts]
    ])('a filter on a window, %s', async (_name, query, from) => {
      const member = (query.filters![0] as { member: string }).member
      await expect(read(query, from)).rejects.toThrow(t('server.validation.query.windowFilterNotSupported', { member }))
    })

    // An `or` over the pre-aggregated cube and another needs every total regrouped, which a window
    // filter rules out. Every cube has a primary key, so the `or` itself is not what fails.
    it('a filter on a window, beside an or group over cubes', async () => {
      const either = { or: [{ member: 'Staff.active', operator: 'equals' as const, values: [true] }, { member: 'Departments.id', operator: 'equals' as const, values: [1] }] }
      await expectRefusedBeforeSql(cubes.values(), {
        dimensions: ['Departments.id'], measures: ['Staff.count'], filters: [...atMost('Staff.own_rank', 2), either]
      }, t('server.validation.query.windowFilterNotSupported', { member: 'Staff.own_rank' }), [
        { code: 'server.validation.query.windowFilterNotSupported', members: ['Staff.own_rank'] }
      ])
    })

    it.each<[string, SemanticQuery]>([
      ['selected', { ...byDepartment, measures: ['Staff.total', 'Staff.rankPlusOne'] }],
      ['through another formula', { ...byDepartment, measures: ['Staff.total', 'Staff.rankPlusTwo'] }],
      ['filtered by', { ...byDepartment, measures: ['Staff.total'], filters: atMost('Staff.rankPlusOne', 3) }]
    ])('a formula over a window, %s', async (_name, query) => {
      await expect(read(query)).rejects.toThrow(t('server.validation.query.windowFormulaNotSupported', { measure: 'Staff.rankPlusOne', window: 'Staff.own_rank' }))
    })

    it('in the language of the request', async ({ onTestFinished }) => {
      const locale = getLocale()
      onTestFinished(() => loadLocale(locale))
      const messages = async (language: string) => {
        await loadLocale(language)
        return [
          t('server.validation.query.windowFilterNotSupported', { member: 'Staff.own_rank' }),
          t('server.validation.query.windowFormulaNotSupported', { measure: 'Staff.rankPlusOne', window: 'Staff.own_rank' })
        ]
      }
      const english = await messages('en')
      const dutch = await messages('nl-NL')
      for (const [i, message] of dutch.entries()) {
        expect(message).not.toBe(english[i])
        expect(message).toContain('Staff.')
      }
      await expect(read({ ...byDepartment, measures: ['Staff.total'], filters: atMost('Staff.own_rank', 2) })).rejects.toThrow(dutch[0])
    })

    // The windows and formulas themselves still work, and so do filters on their base
    it('keeps windows, formulas and filters on totals', async () => {
      const rows = await read({ ...byDepartment, measures: ['Staff.total', 'Staff.own_rank', 'Staff.doubled'], filters: [{ member: 'Staff.total', operator: 'gt', values: [0] }] })
      const totals = rows.map(row => Number(row['Staff.total']))
      expect(rows.length).toBeGreaterThan(1)
      expect(totals.every(total => total > 0)).toBe(true)
      expect(rows.map(row => Number(row['Staff.doubled']))).toEqual(totals.map(total => total * 2))
      expect(rows.map(row => Number(row['Staff.own_rank']))).toEqual(totals.map(total => 1 + totals.filter(other => other > total).length))
    })
  })

  it('needs no order for a single row', async () => {
    const [row] = await run({ measures: ['Staff.total', 'Staff.own_rank', 'Staff.own_running', 'Staff.own_moving', 'Staff.withoutOrder'] })

    expect(Number(row['Staff.own_rank'])).toBe(1)
    expect(Number(row['Staff.own_running'])).toBe(Number(row['Staff.total']))
    expect(Number(row['Staff.own_moving'])).toBe(Number(row['Staff.total']))
    expect(row['Staff.withoutOrder']).toBeNull()
  })
})
