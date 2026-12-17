/**
 * Totals over linked cubes, compared with totals worked out from rows.
 *
 * A measure's total for a group covers the records that are linked to the group,
 * each once, whatever else the query measures, groups or filters by. The expected
 * totals come from the rows of each cube, read alone, and are linked and added up
 * here. The query plan only says which cube the rows start from.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { eq, sql, type AnyColumn } from 'drizzle-orm'
import { defineCube } from '../src/server/cube-utils'
import { QueryExecutor } from '../src/server/executor'
import type { Cube, CubeJoin, Filter, QueryContext, SemanticQuery } from '../src/server/types'
import { createTestDatabaseExecutor, getTestSchema } from './helpers/test-database'
import { testSecurityContexts } from './helpers/enhanced-test-data'

const { departments, employees, timeEntries } = await getTestSchema()
const org = (ctx: QueryContext) => ctx.securityContext.organisationId

type Row = Record<string, number | string | boolean | null>
type Link = Record<'Departments' | 'Staff' | 'Entries', Row | null>
type CubeName = keyof Link
const cubeNames: CubeName[] = ['Departments', 'Staff', 'Entries']

const numbers = (rows: Row[], field: string) => rows.flatMap(row => row[field] === null ? [] : [Number(row[field])])
const sum = (values: number[]) => values.length === 0 ? null : values.reduce((a, b) => a + b, 0)
const average = (values: number[]) => values.length === 0 ? null : sum(values)! / values.length
const least = (values: number[]) => values.length === 0 ? null : Math.min(...values)
const most = (values: number[]) => values.length === 0 ? null : Math.max(...values)
const ends = (values: number[]) => values.length === 0 ? null : most(values)! + least(values)!
const plus = (value: number | null, more: number) => value === null ? null : value + more

/** One measure of every kind for a cube's amount, as the cube declares it and as a total over rows. */
const kinds = {
  count: { of: (id: AnyColumn) => ({ type: 'count', sql: id }), total: (rows: Row[]) => rows.length },
  sum: { of: (_: AnyColumn, amount: AnyColumn) => ({ type: 'sum', sql: amount }), total: (rows: Row[], amount: string) => sum(numbers(rows, amount)) },
  avg: { of: (_: AnyColumn, amount: AnyColumn) => ({ type: 'avg', sql: amount }), total: (rows: Row[], amount: string) => average(numbers(rows, amount)) },
  min: { of: (_: AnyColumn, amount: AnyColumn) => ({ type: 'min', sql: amount }), total: (rows: Row[], amount: string) => least(numbers(rows, amount)) },
  max: { of: (_: AnyColumn, amount: AnyColumn) => ({ type: 'max', sql: amount }), total: (rows: Row[], amount: string) => most(numbers(rows, amount)) },
  distinct: { of: (_: AnyColumn, amount: AnyColumn) => ({ type: 'countDistinct', sql: amount }), total: (rows: Row[], amount: string) => new Set(numbers(rows, amount)).size },
  own: { of: (_: AnyColumn, amount: AnyColumn) => ({ type: 'number', sql: sql`max(${amount}) + min(${amount})` }), total: (rows: Row[], amount: string) => ends(numbers(rows, amount)) },
  formula: { of: () => ({ type: 'calculated', calculatedSql: '{max} + {count}' }), total: (rows: Row[], amount: string) => plus(most(numbers(rows, amount)), rows.length) },
  nested: { of: () => ({ type: 'calculated', calculatedSql: '{formula} + {count}' }), total: (rows: Row[], amount: string) => plus(most(numbers(rows, amount)), 2 * rows.length) }
}
type Kind = keyof typeof kinds
const amounts: Record<CubeName, string> = { Departments: 'amount', Staff: 'amount', Entries: 'amount' }

function cubesWith(declaredOn: 'one' | 'many'): Map<string, Cube> {
  const join = (target: CubeName, one: AnyColumn, many: AnyColumn): Record<string, CubeJoin> => ({
    [target]: declaredOn === 'one'
      ? { targetCube: target, relationship: 'hasMany', on: [{ source: one, target: many }] }
      : { targetCube: target, relationship: 'belongsTo', on: [{ source: many, target: one }] }
  })
  const staff = (name: CubeName) => join(name, departments.id, employees.departmentId)
  const entries = (name: CubeName) => join(name, employees.id, timeEntries.employeeId)
  const measures = (id: AnyColumn, amount: AnyColumn) => Object.fromEntries(Object.entries(kinds)
    .map(([name, kind]) => [name, { name, ...kind.of(id, amount) }])) as Cube['measures']
  const number = (name: string, column: AnyColumn, more = {}) => ({ [name]: { name, type: 'number' as const, sql: column, ...more } })
  const one = declaredOn === 'one'

  return new Map([
    defineCube('Departments', {
      sql: ctx => ({ from: departments, where: eq(departments.organisationId, org(ctx)) }),
      joins: one ? staff('Staff') : {},
      dimensions: {
        ...number('id', departments.id, { primaryKey: true }), ...number('amount', departments.budget),
        half: { name: 'half', type: 'number', sql: sql`${departments.id} % 2` }
      },
      measures: measures(departments.id, departments.budget)
    }),
    defineCube('Staff', {
      sql: ctx => ({ from: employees, where: eq(employees.organisationId, org(ctx)) }),
      joins: one ? entries('Entries') : staff('Departments'),
      dimensions: {
        ...number('id', employees.id, { primaryKey: true }), ...number('department', employees.departmentId), ...number('amount', employees.salary),
        active: { name: 'active', type: 'boolean', sql: employees.active }
      },
      measures: measures(employees.id, employees.salary)
    }),
    defineCube('Entries', {
      sql: ctx => ({ from: timeEntries, where: eq(timeEntries.organisationId, org(ctx)) }),
      joins: one ? {} : entries('Staff'),
      dimensions: {
        ...number('id', timeEntries.id, { primaryKey: true }), ...number('person', timeEntries.employeeId), ...number('amount', timeEntries.hours),
        type: { name: 'type', type: 'string', sql: timeEntries.allocationType }
      },
      measures: measures(timeEntries.id, timeEntries.hours)
    })
  ].map(cube => [cube.name, cube]))
}

const groupings = [
  [], ['Departments.id'], ['Departments.half'], ['Staff.id'], ['Staff.active'], ['Entries.type'],
  ['Departments.half', 'Staff.active'], ['Departments.half', 'Entries.type'], ['Staff.active', 'Entries.type']
]
const subsets = [1, 2, 3, 4, 5, 6, 7].map(bits => cubeNames.filter((_, i) => bits & (1 << i)))

describe('Totals over linked cubes', () => {
  let executor: QueryExecutor
  let close: () => void
  let records: Record<CubeName, Row[]>

  const run = async (cubes: Map<string, Cube>, query: SemanticQuery) => (await executor.execute(cubes, query, testSecurityContexts.org1)).data

  beforeAll(async () => {
    const database = await createTestDatabaseExecutor()
    executor = new QueryExecutor(database.executor)
    close = database.close
    const cubes = cubesWith('one')
    const read = async (name: CubeName) => (await run(cubes, { dimensions: Object.keys(cubes.get(name)!.dimensions).map(field => `${name}.${field}`) }))
      .map(row => Object.fromEntries(Object.entries(row).map(([member, value]) => {
        const field = member.split('.')[1]
        return [field, value === null ? null : field === 'active' ? Boolean(value) : field === 'type' ? String(value) : Number(value)]
      })))
    records = { Departments: await read('Departments'), Staff: await read('Staff'), Entries: await read('Entries') }
  })
  afterAll(() => close?.())

  const linked = new Map<CubeName, Link[]>()
  /** Every way from a record of the first cube to the others. A record without a link has empty places. */
  function links(from: CubeName): Link[] {
    return linked.get(from) ?? linked.set(from, findLinks(from)).get(from)!
  }
  function findLinks(from: CubeName): Link[] {
    const or = (rows: Row[]) => rows.length > 0 ? rows : [null]
    const staffOf = (department: Row) => or(records.Staff.filter(person => person.department === department.id))
    const entriesOf = (person: Row | null) => person ? or(records.Entries.filter(entry => entry.person === person.id)) : [null]
    const departmentOf = (person: Row | null) => records.Departments.find(department => person && department.id === person.department) ?? null
    if (from === 'Departments') return records.Departments.flatMap(Departments => staffOf(Departments).flatMap(Staff => entriesOf(Staff).map(Entries => ({ Departments, Staff, Entries }))))
    if (from === 'Staff') return records.Staff.flatMap(Staff => entriesOf(Staff).map(Entries => ({ Departments: departmentOf(Staff), Staff, Entries })))
    return records.Entries.map(Entries => {
      const Staff = records.Staff.find(person => person.id === Entries.person) ?? null
      return { Departments: departmentOf(Staff), Staff, Entries }
    })
  }

  const valueOf = (link: Link, member: string) => {
    const [cube, field] = member.split('.')
    return link[cube as CubeName]?.[field] ?? null
  }
  const keyOf = (values: unknown[]) => JSON.stringify(values.map(value => value === null || value === undefined ? null : value === true || value === false ? Number(value) : isNaN(Number(value)) ? String(value) : Number(value)))

  /** The groups of a query with each measure's total. Empty totals, and groups with only those, are left out. */
  function expectedTotals(query: SemanticQuery, { from, needed }: { from: CubeName; needed: CubeName[] }, keeps: (link: Link) => boolean) {
    const groups = new Map<string, Link[]>()
    for (const link of links(from).filter(link => needed.every(cube => link[cube])).filter(keeps)) {
      const key = keyOf(query.dimensions!.map(member => valueOf(link, member)))
      groups.get(key)?.push(link) ?? groups.set(key, [link])
    }
    return new Map([...groups].map(([key, inGroup]) => [key, (member: string) => {
      const [cube, kind] = member.split('.') as [CubeName, Kind]
      const rows = [...new Set(inGroup.map(link => link[cube]).filter((row): row is Row => Boolean(row)))]
      return kinds[kind].total(rows, amounts[cube])
    }]))
  }

  /** Where the plan's rows start, and the cubes whose join leaves out rows without a link. */
  function startOf(cubes: Map<string, Cube>, query: SemanticQuery) {
    const { primaryCube, joinPaths } = executor.analyzeQuery(cubes, query, testSecurityContexts.org1)
    const needed = joinPaths.flatMap(path => path.path ?? []).filter(step => step.joinType === 'inner').map(step => step.toCube as CubeName)
    return { from: primaryCube.selectedCube as CubeName, needed }
  }

  type Totals = Map<string, (number | null)[]>
  const number = (value: unknown) => value === null || value === undefined || Number(value) === 0 ? null : Number(value)
  const present = (groups: [string, (number | null)[]][]): Totals => new Map(groups.filter(([, values]) => values.some(value => value !== null)))
  /** The expected total where the two differ only in how an engine stores or averages numbers. */
  const settle = (actual: Totals, expected: Totals) => Object.fromEntries([...actual].map(([key, values]) => [key, values.map((value, i) => {
    const wanted = expected.get(key)?.[i] ?? null
    return value !== null && wanted !== null && Math.abs(value - wanted) <= Math.abs(wanted) * 1e-5 ? wanted : value
  })]))

  async function check(cubes: Map<string, Cube>, query: SemanticQuery, keeps: (link: Link) => boolean = () => true, having: (total: (member: string) => number | null) => boolean = () => true) {
    const start = startOf(cubes, query)
    const rows = await run(cubes, query)
    const actual = present(rows.map(row => [keyOf(query.dimensions!.map(member => row[member])), query.measures!.map(member => number(row[member]))]))
    const expected = present([...expectedTotals(query, start, keeps)].filter(([, total]) => having(total))
      .map(([key, total]) => [key, query.measures!.map(member => number(total(member)))]))
    expect(settle(actual, expected), `${JSON.stringify(query)} from ${start.from}, needs ${start.needed}`).toEqual(Object.fromEntries(expected))
    return expected.size
  }

  describe.each(['one', 'many'] as const)('joins declared on the %s side', declaredOn => {
    const cubes = cubesWith(declaredOn)

    describe.each(groupings.map(dimensions => ({ name: dimensions.join(' and ') || 'nothing', dimensions })))('grouped by $name', ({ dimensions }) => {
      it.each(Object.keys(kinds) as Kind[])('totals every combination of cubes: %s', async kind => {
        let compared = 0
        for (const subset of subsets) compared += await check(cubes, { dimensions, measures: subset.map(cube => `${cube}.${kind}`) })
        expect(compared).toBeGreaterThan(0)
      })

      it('totals measures of different kinds together', async () => {
        const measures = ['Departments.count', 'Departments.sum', 'Staff.avg', 'Staff.formula', 'Entries.distinct', 'Entries.own', 'Entries.sum']
        expect(await check(cubes, { dimensions, measures })).toBeGreaterThan(0)
      })

      it('keeps to the records that a filter on staff lets through', async () => {
        const filters: Filter[] = [{ member: 'Staff.amount', operator: 'gt', values: [80000] }]
        for (const kind of ['count', 'sum', 'avg', 'distinct', 'formula'] as Kind[]) {
          for (const subset of [['Staff'], ['Entries'], ['Staff', 'Entries']]) {
            await check(cubes, { dimensions, measures: subset.map(cube => `${cube}.${kind}`), filters }, link => Number(link.Staff?.amount ?? 0) > 80000)
          }
        }
      })

      it.each(cubeNames)('keeps to the groups that a filter on a total of %s lets through', async filtered => {
        for (const kind of ['count', 'sum', 'avg', 'distinct', 'formula'] as Kind[]) {
          const member = `${filtered}.${kind}`
          for (const subset of subsets) {
            const start = startOf(cubes, { dimensions, measures: [...subset.map(cube => `${cube}.sum`), member] })
            const all = [...expectedTotals({ dimensions }, start, () => true).values()].flatMap(total => total(member) ?? []).sort((a, b) => a - b)
            const middle = all[Math.floor(all.length / 2)]
            // Just below a total, and whole for a count
            const limit = Number.isInteger(middle) ? middle - 1 : Number((middle * 0.999).toPrecision(4))
            await check(cubes, { dimensions, measures: subset.map(cube => `${cube}.sum`), filters: [{ member, operator: 'gt', values: [limit] }] }, undefined, total => Number(total(member) ?? 0) > limit)
          }
        }
      })
    })
  })
})
