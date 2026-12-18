/**
 * A window measure works on the totals of its base measure. Asking for the
 * window must not change those totals, whether or not the query also selects
 * the base measure.
 *
 * Expected ranks and differences are worked out from the same query with the
 * base measure in place of the window measure.
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { eq, sql } from 'drizzle-orm'
import { getLocale, loadLocale, t } from '../src/i18n/runtime'
import type { DatabaseAdapter } from '../src/server/adapters/base-adapter'
import { defineCube } from '../src/server/cube-utils'
import { QueryExecutor } from '../src/server/executor'
import { selectWindowMembers } from '../src/server/measure-classification'
import type { Cube, Measure, QueryContext, SemanticQuery } from '../src/server/types'
import { createTestDatabaseExecutor, getTestSchema } from './helpers/test-database'
import { testSecurityContexts } from './helpers/enhanced-test-data'

const { departments, employees, timeEntries } = await getTestSchema()
const org = (ctx: QueryContext) => ctx.securityContext.organisationId

const bases = ['total', 'count', 'distinct', 'max', 'min', 'avg', 'spread'] as const
type Base = typeof bases[number]

/** A rank and a running difference over each base measure, named in this cube or through the other one. */
function windows(prefix = ''): Record<string, Measure> {
  return Object.fromEntries(bases.flatMap((base): [string, Measure][] => [
    [`${base}Rank`, { name: `${base}Rank`, type: 'rank', windowConfig: { measure: prefix + base, orderBy: [{ field: base, direction: 'desc' }] } }],
    [`${base}Change`, { name: `${base}Change`, type: 'lag', windowConfig: { measure: prefix + base, orderBy: [{ field: base, direction: 'asc' }] } }]
  ]))
}

const cubes = new Map<string, Cube>([
  defineCube('Departments', {
    sql: ctx => ({ from: departments, where: eq(departments.organisationId, org(ctx)) }),
    joins: { Staff: { targetCube: 'Staff', relationship: 'hasMany', on: [{ source: departments.id, target: employees.departmentId }] } },
    dimensions: {
      id: { name: 'id', type: 'number', sql: departments.id, primaryKey: true },
      half: { name: 'half', type: 'number', sql: sql`${departments.id} % 2` }
    },
    measures: {
      count: { name: 'count', type: 'count', sql: departments.id },
      ...Object.fromEntries(Object.entries(windows('Staff.')).map(([name, measure]) => [`staff_${name}`, { ...measure, name: `staff_${name}` }]))
    }
  }),
  defineCube('Staff', {
    sql: ctx => ({ from: employees, where: eq(employees.organisationId, org(ctx)) }),
    dimensions: {
      id: { name: 'id', type: 'number', sql: employees.id, primaryKey: true },
      department: { name: 'department', type: 'number', sql: employees.departmentId },
      active: { name: 'active', type: 'boolean', sql: employees.active }
    },
    measures: {
      total: { name: 'total', type: 'sum', sql: employees.salary },
      count: { name: 'count', type: 'count', sql: employees.id },
      distinct: { name: 'distinct', type: 'countDistinct', sql: employees.salary },
      max: { name: 'max', type: 'max', sql: employees.salary },
      min: { name: 'min', type: 'min', sql: employees.salary },
      avg: { name: 'avg', type: 'avg', sql: employees.salary },
      spread: { name: 'spread', type: 'calculated', calculatedSql: '{max} - {min}' },
      ...windows()
    }
  })
].map(cube => [cube.name, cube]))

const groupings: [string, SemanticQuery][] = [
  ['one cube', { dimensions: ['Staff.department'], measures: ['Staff.count'] }],
  ['one cube, one group', { measures: ['Staff.count'] }],
  ['each department', { dimensions: ['Departments.id'], measures: ['Departments.count'] }],
  ['groups of departments', { dimensions: ['Departments.half'], measures: ['Departments.count'] }],
  ['all departments', { measures: ['Departments.count'] }],
  ['a staff dimension', { dimensions: ['Staff.active'], measures: ['Departments.count'] }]
]

describe('Window measures over linked measures', () => {
  let executor: QueryExecutor
  let adapter: DatabaseAdapter
  let close: () => void

  beforeAll(async () => {
    const database = await createTestDatabaseExecutor()
    adapter = database.executor.databaseAdapter
    executor = new QueryExecutor(database.executor)
    close = database.close
  })
  afterAll(() => close?.())

  const run = async (query: SemanticQuery) => (await executor.execute(cubes, query, testSecurityContexts.org1)).data
  const numeric = (value: unknown) => value === null || value === undefined ? null : Math.round(Number(value) * 100) / 100

  async function check(query: SemanticQuery, base: Base, window: (kind: 'Rank' | 'Change') => string) {
    const keys = query.dimensions ?? []
    const keyOf = (row: Record<string, unknown>) => JSON.stringify(keys.map(key => String(row[key])))
    const plain = await run({ ...query, measures: [...query.measures!, `Staff.${base}`] })
    const exact = plain.map(row => row[`Staff.${base}`] === null ? null : Number(row[`Staff.${base}`]))
    const totals = exact.map(numeric)
    const others = (row: Record<string, unknown>) => query.measures!.map(measure => numeric(row[measure]))
    const expected = Object.fromEntries(plain.map((row, i) => {
      const value = totals[i]
      const lower = totals.filter((other): other is number => value !== null && other !== null && other < value)
      const tied = totals.filter(other => other === value).length > 1
      return [keyOf(row), {
        others: others(row),
        rank: value === null ? null : 1 + totals.filter(other => other !== null && other > value).length,
        // The previous of two equal totals depends on the order the engine gives them
        change: value === null || tied || lower.length === 0 ? null : numeric(exact[i]! - Math.max(...exact.filter((other): other is number => other !== null && numeric(other)! < value)))
      }]
    }))

    for (const selected of [[], [`Staff.${base}`]]) {
      const rows = await run({ ...query, measures: [...query.measures!, ...selected, window('Rank'), window('Change')] })
      const actual = Object.fromEntries(rows.map(row => {
        const key = keyOf(row), value = numeric(row[`Staff.${base}`])
        const skip = value === null
        return [key, {
          others: others(row),
          rank: skip ? null : numeric(row[window('Rank')]),
          change: skip || totals.filter(other => other === value).length > 1 ? null : numeric(row[window('Change')])
        }]
      }))
      expect(actual, selected.length ? 'with the base measure' : 'window only').toEqual(expected)
      expect(rows.map(row => [keyOf(row), numeric(row[`Staff.${base}`])]).sort()).toEqual(plain.map((row, i) => [keyOf(row), totals[i]]).sort())
    }
  }

  it('translates an unsupported window with its type and engine', async ({ onTestFinished }) => {
    const locale = getLocale()
    onTestFinished(() => loadLocale(locale))
    await loadLocale('nl-NL')
    expect(getLocale()).toBe('nl-NL')
    const buildWindow = vi.spyOn(adapter, 'buildWindowFunction').mockReturnValue(null)
    onTestFinished(() => { buildWindow.mockRestore() })

    const engine = adapter.getEngineType()
    const message = t('server.errors.windowFunctionUnsupported', { type: 'rank', engine })
    expect(message).toContain('rank')
    expect(message).toContain(engine)
    const query = { dimensions: ['Staff.department'], measures: ['Staff.totalRank'] }
    expect(() => executor.buildSQL(cubes, query, testSecurityContexts.org1)).toThrow(message)
  })

  it('plans a window whose base leads back to itself', () => {
    const loop = (measure: string): Measure => ({ name: 'loop', type: 'rank', windowConfig: { measure } })
    const looping = new Map([['A', { ...cubes.get('Staff')!, name: 'A', measures: { x: loop('y'), y: loop('x'), z: loop('x') } }]])

    expect(selectWindowMembers({ measures: ['A.z'] }, looping).measures).toEqual(['A.y', 'A.x', 'A.z'])
  })

  // Departments have many time entries, each entry belongs to a staff member, and the window
  // lives on Staff: only the window brings Staff in, past the entries' subtotal
  it('ranks a linked measure when only the window brings its own cube in', async () => {
    const throughEntries = new Map<string, Cube>([
      defineCube('Departments', {
        sql: ctx => ({ from: departments, where: eq(departments.organisationId, org(ctx)) }),
        joins: { Entries: { targetCube: 'Entries', relationship: 'hasMany', on: [{ source: departments.id, target: timeEntries.departmentId }] } },
        dimensions: { id: { name: 'id', type: 'number', sql: departments.id, primaryKey: true } },
        measures: { count: { name: 'count', type: 'count', sql: departments.id } }
      }),
      defineCube('Entries', {
        sql: ctx => ({ from: timeEntries, where: eq(timeEntries.organisationId, org(ctx)) }),
        joins: { Staff: { targetCube: 'Staff', relationship: 'belongsTo', on: [{ source: timeEntries.employeeId, target: employees.id }] } },
        dimensions: {
          id: { name: 'id', type: 'number', sql: timeEntries.id, primaryKey: true },
          department: { name: 'department', type: 'number', sql: timeEntries.departmentId },
          employee: { name: 'employee', type: 'number', sql: timeEntries.employeeId }
        },
        measures: { hours: { name: 'hours', type: 'sum', sql: timeEntries.hours } }
      }),
      defineCube('Staff', {
        sql: ctx => ({ from: employees, where: eq(employees.organisationId, org(ctx)) }),
        dimensions: { id: { name: 'id', type: 'number', sql: employees.id, primaryKey: true } },
        measures: {
          count: { name: 'count', type: 'count', sql: employees.id },
          hoursRank: { name: 'hoursRank', type: 'rank', windowConfig: { measure: 'Entries.hours', orderBy: [{ field: 'Entries.hours', direction: 'desc' }] } }
        }
      })
    ].map(cube => [cube.name, cube]))
    const read = async (query: SemanticQuery) => (await executor.execute(throughEntries, query, testSecurityContexts.org1)).data
    const ranked = async (measures: string[]) => {
      const rows = await read({ dimensions: ['Departments.id'], measures })
      return Object.fromEntries(rows.map(row => [String(row['Departments.id']), [numeric(row['Entries.hours']), numeric(row['Staff.hoursRank'])]]))
    }
    // Read on one cube each. Every entry belongs to a visible staff member, so joining the
    // staff for the window leaves out no entry, and a department's hours are its entries' own.
    const staff = new Set((await read({ dimensions: ['Staff.id'] })).map(row => String(row['Staff.id'])))
    const entryStaff = (await read({ dimensions: ['Entries.employee'] })).map(row => String(row['Entries.employee']))
    expect(entryStaff.length).toBeGreaterThan(0)
    expect(entryStaff.filter(employee => !staff.has(employee))).toEqual([])
    const hoursOf = new Map((await read({ dimensions: ['Entries.department'], measures: ['Entries.hours'] }))
      .map(row => [String(row['Entries.department']), numeric(row['Entries.hours'])]))
    const hours = (await read({ dimensions: ['Departments.id'] }))
      .map(row => [String(row['Departments.id']), hoursOf.get(String(row['Departments.id'])) ?? null] as const)
    const expected = Object.fromEntries(hours.map(([id, value]) =>
      [id, [value, value === null ? null : 1 + hours.filter(([, other]) => other !== null && other > value).length]]))
    expect(hours.length).toBeGreaterThan(2)

    expect(await ranked(['Staff.hoursRank'])).toEqual(expected)
    expect(await ranked(['Entries.hours', 'Staff.hoursRank'])).toEqual(expected)
  })

  describe.each(groupings)('%s', (_name, query) => {
    it.each(bases)('ranks by %s', base => check(query, base, kind => `Staff.${base}${kind}`))
    // A Departments measure leaves out the staff without a department, so compare only with queries that do too
    if (!JSON.stringify(query).includes('Departments.')) return
    it.each(bases)('ranks by %s, declared on the other cube', base => check(query, base, kind => `Departments.staff_${base}${kind}`))
  })
})
