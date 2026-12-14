import { randomUUID } from 'node:crypto'
import Database from 'better-sqlite3'
import { Column, getTableName, is, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { drizzle as pgDrizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { SemanticLayerCompiler } from '../src/server/compiler'
import type { SemanticQuery } from '../src/server/types'
import { createDatabendConnection } from './helpers/databases/databend/setup'
import { createInMemoryDuckDBConnection } from './helpers/databases/duckdb/setup'
import { createMySQLFixtureTables } from './helpers/databases/mysql/schema'
import { createMySQLConnection } from './helpers/databases/mysql/setup'
import { createSnowflakeConnection } from './helpers/databases/snowflake/setup'
import { getTestCubes } from './helpers/test-cubes'
import { getTestDatabaseType } from './helpers/test-database'

const fixture = `
  CREATE TABLE departments (id INTEGER PRIMARY KEY, organisation_id INTEGER DEFAULT 1, budget INTEGER);
  CREATE TABLE employees (id INTEGER PRIMARY KEY, organisation_id INTEGER DEFAULT 1, department_id INTEGER, salary INTEGER);
  CREATE TABLE productivity (id INTEGER PRIMARY KEY, organisation_id INTEGER DEFAULT 1, employee_id INTEGER, lines_of_code INTEGER);
  INSERT INTO departments (id, budget) VALUES (1, 1000), (2, 1000), (3, 4000);
  INSERT INTO employees (id, department_id, salary) VALUES (1, 1, 100), (2, 2, 100), (3, 3, 400);
  INSERT INTO productivity (id, employee_id, lines_of_code) VALUES
    (1, 1, 10), (2, 1, 10), (3, 1, 20), (4, 2, 10), (5, 3, 0);
  INSERT INTO departments (id, organisation_id, budget) VALUES (4, 2, 7), (5, 3, NULL);
  INSERT INTO employees (id, organisation_id, department_id, salary) VALUES
    (4, 2, 4, 100), (5, 2, 4, 100), (6, 2, NULL, 200), (7, 3, 5, NULL);
  INSERT INTO productivity (id, organisation_id, employee_id, lines_of_code) VALUES
    (6, 2, 4, 10), (7, 2, 4, 20), (8, 2, 5, 10), (9, 2, 6, 10), (10, 3, 7, 10);
  INSERT INTO employees (id, organisation_id, salary) VALUES
    (8, 5, 100), (9, 5, 100), (10, 5, 400), (11, 5, 700), (12, 5, 900);
  INSERT INTO productivity (id, organisation_id, employee_id, lines_of_code) VALUES
    (11, 5, 8, 10), (12, 5, 8, 10), (13, 5, 8, 10), (14, 5, 8, 10), (15, 5, 8, 20),
    (16, 5, 9, 10), (17, 5, 10, 10), (18, 5, 10, 20), (19, 5, 10, 20), (20, 5, 10, 20),
    (21, 5, 11, 10), (22, 5, 12, 0);
`

const dispersionTypes = ['stddev', 'stddevSamp', 'variance', 'varianceSamp'] as const
const percentileTypes = ['median', 'p95', 'p99', 'percentile'] as const
const statisticalTypes = [...dispersionTypes, ...percentileTypes]
type StatisticalType = (typeof statisticalTypes)[number]
type StatisticalValues = Record<StatisticalType, number | null>

const engine = getTestDatabaseType()
// MySQL and Databend lack percentile aggregates. SQLite keeps its NULL fallback assertions.
const testedStatistics = engine === 'mysql' || engine === 'databend' ? dispersionTypes : statisticalTypes
const statisticalMeasures = testedStatistics.map(type => `Employees.${type}`)

function statisticalResult(values: StatisticalValues) {
  return Object.fromEntries(testedStatistics.map(type => {
    const value = values[type]
    if (engine === 'sqlite' || value === null) return [`Employees.${type}`, null]
    return [`Employees.${type}`, Number.isNaN(value) ? value : expect.closeTo(value)]
  }))
}

describe.skipIf(engine === 'both')('Aggregate totals across matching productivity rows (#1530)', () => {
  let mysqlFixture: ReturnType<typeof createMySQLFixtureTables> | undefined
  const getCubes = () => getTestCubes(undefined, mysqlFixture)
  let pg: ReturnType<typeof postgres> | undefined
  let layer: SemanticLayerCompiler
  let optionalEmployeeLayer: SemanticLayerCompiler
  let createLayer: () => SemanticLayerCompiler
  const qualifyingCalls = new Map<number, number>()
  let close: (() => void | Promise<void>) | undefined
  const context = { organisationId: 1 }
  const filters = [{ member: 'Productivity.linesOfCode', operator: 'gt' as const, values: [0] }]

  beforeAll(async () => {
    if (engine === 'postgres') {
      pg = postgres(process.env.TEST_DATABASE_URL ?? 'postgresql://test:test@localhost:54333/drizzle_cube_test', { max: 1 })
      const client = pg
      close = () => client.end()
      // Temporary relations shadow the shared seed only on this connection.
      await client.unsafe(fixture.replaceAll('CREATE TABLE', 'CREATE TEMPORARY TABLE')
        .replace('salary INTEGER', 'salary REAL').replace('budget INTEGER', 'budget REAL')).simple()
      createLayer = () => new SemanticLayerCompiler({ drizzle: pgDrizzle(client), engineType: 'postgres' })
    } else if (engine === 'mysql') {
      const prefix = `fanout_1530_${randomUUID().replaceAll('-', '')}_`
      mysqlFixture = createMySQLFixtureTables(prefix)
      const { db, close: endConnection } = await createMySQLConnection()
      const tables = Object.values(mysqlFixture).map(table => sql.identifier(getTableName(table)))
      // MySQL cannot reopen a temporary table in one query. Give each fixture
      // its own tables in the test database and drop them even if setup fails.
      close = async () => {
        try {
          await db.execute(sql`DROP TABLE IF EXISTS ${sql.join(tables, sql`, `)}`)
        } finally {
          await endConnection()
        }
      }
      const statements = fixture.replace(/\b(departments|employees|productivity)\b/g, `${prefix}$1`).split(';')
      for (const statement of statements) {
        if (statement.trim()) await db.execute(sql.raw(statement))
      }
      createLayer = () => new SemanticLayerCompiler({ drizzle: db, engineType: 'mysql' })
    } else if (engine === 'databend') {
      const connection = await createDatabendConnection()
      close = connection.close
      // Databend temporary tables shadow the seed only within this session.
      const statements = fixture.replaceAll('CREATE TABLE', 'CREATE TEMPORARY TABLE')
        .replaceAll('INTEGER PRIMARY KEY', 'INTEGER NOT NULL').split(';')
      for (const statement of statements) {
        if (statement.trim()) await connection.db.execute(sql.raw(statement))
      }
      createLayer = () => new SemanticLayerCompiler({ drizzle: connection.db, engineType: 'databend' })
    } else if (engine === 'snowflake') {
      const connection = await createSnowflakeConnection()
      close = connection.close
      // The test helper uses one session, so the temporary tables shadow the shared seed.
      const statements = fixture.replaceAll('CREATE TABLE', 'CREATE TEMPORARY TABLE')
        .replace(/\b(departments|employees|productivity|id|organisation_id|budget|department_id|salary|employee_id|lines_of_code)\b/g, '"$1"')
        .split(';')
      for (const statement of statements) {
        if (statement.trim()) await connection.db.execute(sql.raw(statement))
      }
      createLayer = () => new SemanticLayerCompiler({ drizzle: connection.db, engineType: 'snowflake' })
    } else if (engine === 'duckdb') {
      const db = await createInMemoryDuckDBConnection()
      close = async () => {
        await db.close()
        db.instance.closeSync()
      }
      await db.connection.run(fixture)
      createLayer = () => new SemanticLayerCompiler({ drizzle: db.db, engineType: 'duckdb' })
    } else if (engine === 'sqlite') {
      const client = new Database(':memory:')
      close = () => { client.close() }
      client.exec(fixture)
      client.function('first_matching_row', (employeeId: number) => {
        const calls = (qualifyingCalls.get(employeeId) ?? 0) + 1
        qualifyingCalls.set(employeeId, calls)
        return calls === 1 ? 1 : 0
      })
      createLayer = () => new SemanticLayerCompiler({ drizzle: drizzle(client), engineType: 'sqlite' })
    } else {
      throw new Error('The #1530 regression fixture requires one database engine')
    }
    layer = createLayer()
    optionalEmployeeLayer = createLayer()
    for (const cube of (await getCubes()).values()) {
      if (cube.name === 'Productivity' && engine === 'sqlite') {
        const employeeId = cube.dimensions.employeeId.sql
        if (!is(employeeId, Column)) throw new Error('Expected a direct productivity employee column')
        cube.dimensions.firstMatchingRow = {
          name: 'firstMatchingRow',
          type: 'number',
          sql: sql`first_matching_row(${employeeId})`
        }
      }
      if (cube.name === 'Employees') {
        const salary = cube.dimensions.salary.sql
        for (const type of statisticalTypes) {
          cube.measures[type] = {
            name: type, type, sql: salary, statisticalConfig: type === 'percentile' ? { percentile: 75 } : undefined
          }
        }
        cube.measures.approxSalaries = { name: 'approxSalaries', type: 'countDistinctApprox', sql: salary }
        cube.measures.salaryPerEmployee = {
          name: 'salaryPerEmployee', type: 'calculated', calculatedSql: '{totalSalary} / NULLIF({count}, 0)'
        }
        cube.measures.countRatio = {
          name: 'countRatio', type: 'calculated', calculatedSql: '{count} / {count}'
        }
      }
      layer.registerCube(cube)
      const employeeJoin = cube.name === 'Productivity' && cube.joins?.Employees
      optionalEmployeeLayer.registerCube(employeeJoin ? {
        ...cube,
        joins: { ...cube.joins, Employees: { ...employeeJoin, sqlJoinType: 'left' } }
      } : cube)
    }
  })

  afterAll(async () => { await close?.() })

  it('sums the salaries of the two qualifying employees when also counting them', async () => {
    const { data } = await layer.execute({
      measures: ['Employees.totalSalary', 'Employees.count'], filters
    }, context)
    expect(data).toEqual([{ 'Employees.totalSalary': 200, 'Employees.count': 2 }])
  })

  it('adds each qualifying salary and each qualifying department budget once', async () => {
    const { data } = await layer.execute({
      measures: ['Employees.totalSalary', 'Departments.totalBudget'], filters
    }, context)
    expect(data).toEqual([{ 'Employees.totalSalary': 200, 'Departments.totalBudget': 2000 }])
  })

  it('counts each employee and includes their salary once in each matching group', async () => {
    const { data } = await layer.execute({
      dimensions: ['Productivity.linesOfCode'],
      measures: ['Employees.totalSalary', 'Employees.count'], filters,
      order: { 'Productivity.linesOfCode': 'asc' }
    }, context)
    expect(data).toEqual([
      { 'Productivity.linesOfCode': 10, 'Employees.totalSalary': 200, 'Employees.count': 2 },
      { 'Productivity.linesOfCode': 20, 'Employees.totalSalary': 100, 'Employees.count': 1 }
    ])
  })

  it('counts a shared department once and keeps the planned inner join population', async () => {
    const scope = { organisationId: 2 }
    const mixed = await layer.execute({ measures: ['Employees.totalSalary', 'Departments.totalBudget'], filters }, scope)
    const control = await layer.execute({ measures: ['Employees.totalSalary', 'Employees.count'], filters }, scope)
    expect(mixed.data).toEqual([{ 'Employees.totalSalary': 200, 'Departments.totalBudget': 7 }])
    expect(control.data).toEqual([{ 'Employees.totalSalary': 400, 'Employees.count': 3 }])
  })

  it('counts a shared department once while averaging individual productivity rows', async () => {
    const { data } = await layer.execute({
      measures: ['Employees.totalSalary', 'Productivity.avgLinesOfCode', 'Departments.count'],
      dimensions: ['Departments.id']
    }, { organisationId: 2 })
    expect(data).toEqual([{
      'Departments.id': 4, 'Employees.totalSalary': 200,
      'Productivity.avgLinesOfCode': expect.closeTo(40 / 3, 3), 'Departments.count': 1
    }])
  })

  it('does not average employee averages when a third owner supplies the budget', async () => {
    const scope = { organisationId: 2 }
    const measures = ['Employees.avgSalary', 'Productivity.avgLinesOfCode', 'Departments.totalBudget']
    // Employees 4 and 5 have [10, 20] and [10]. The mean is 40/3, not (15 + 10)/2.
    await expect(layer.execute({ measures, dimensions: ['Departments.id'] }, scope)).rejects.toMatchObject({
      reasons: [{ code: 'server.errors.mixedAggregateGrain', members: ['Productivity.avgLinesOfCode'] }]
    })
    const { data } = await layer.execute({
      measures, dimensions: ['Departments.id', 'Employees.id'], order: { 'Employees.id': 'asc' }
    }, scope)
    expect(data).toEqual([4, 5].map(id => ({
      'Departments.id': 4, 'Employees.id': id, 'Employees.avgSalary': 100,
      'Productivity.avgLinesOfCode': id === 4 ? 15 : 10, 'Departments.totalBudget': 7
    })))
  })

  it('preserves empty scalar sums and grouped NULL sums with a qualifying owner', async () => {
    const measures = ['Employees.totalSalary', 'Departments.totalBudget']
    for (const organisationId of [3, 4]) {
      const result = await layer.execute({ measures, filters }, { organisationId })
      expect(result.data).toEqual([{ 'Employees.totalSalary': null, 'Departments.totalBudget': null }])
    }
    const grouped = { measures: ['Employees.count', 'Employees.totalSalary'], dimensions: ['Productivity.linesOfCode'], filters }
    expect((await layer.execute(grouped, { organisationId: 3 })).data).toEqual([
      { 'Productivity.linesOfCode': 10, 'Employees.count': 1, 'Employees.totalSalary': null }
    ])
    expect((await layer.execute(grouped, { organisationId: 4 })).data).toEqual([])
  })

  it.skipIf(engine !== 'sqlite')('uses the same volatile-filter matches for both totals', async () => {
    const result = await layer.execute({
      measures: ['Employees.totalSalary', 'Departments.totalBudget'],
      filters: [...filters, { member: 'Productivity.firstMatchingRow', operator: 'equals', values: [1] }]
    }, context)
    expect(result.data).toEqual([{ 'Employees.totalSalary': 200, 'Departments.totalBudget': 2000 }])
    expect(qualifyingCalls.get(1)).toBe(3)
    expect(qualifyingCalls.get(2)).toBe(1)
  })

  it('preserves the correlation key of a declared dimension', async () => {
    const cubes = await getCubes()
    const productivity = cubes.get('Productivity')
    const lines = productivity?.dimensions.linesOfCode.sql
    const employeeId = productivity?.dimensions.employeeId.sql
    if (!productivity || !is(lines, Column) || !is(employeeId, Column)) {
      throw new Error('Expected direct productivity columns in the fixture')
    }
    const guardedLayer = createLayer()
    for (const cube of cubes.values()) guardedLayer.registerCube(cube === productivity ? {
      ...cube,
      dimensions: {
        ...cube.dimensions,
        linesOfCode: { ...cube.dimensions.linesOfCode, correlatesOn: employeeId }
      }
    } : cube)
    const result = await guardedLayer.execute({
      dimensions: ['Productivity.linesOfCode'],
      measures: ['Employees.totalSalary', 'Employees.count'], filters,
      order: { 'Productivity.linesOfCode': 'asc' }
    }, context)
    expect(result.data).toEqual([
      { 'Productivity.linesOfCode': 10, 'Employees.totalSalary': 100, 'Employees.count': 1 },
      { 'Productivity.linesOfCode': 10, 'Employees.totalSalary': 100, 'Employees.count': 1 },
      { 'Productivity.linesOfCode': 20, 'Employees.totalSalary': 100, 'Employees.count': 1 }
    ])
  })

  it('filters on a hidden employee count while preserving the grain of the selected measure', async () => {
    const grouped = {
      dimensions: ['Productivity.linesOfCode'],
      filters: [...filters, { member: 'Employees.count', operator: 'gt' as const, values: [1] }]
    }
    const pay = await layer.execute({ ...grouped, measures: ['Employees.totalSalary'] }, context)
    expect(pay.data).toEqual([{ 'Productivity.linesOfCode': 10, 'Employees.totalSalary': 200 }])
    const work = await layer.execute({ ...grouped, measures: ['Productivity.recordCount'] }, context)
    expect(work.data).toEqual([{ 'Productivity.linesOfCode': 10, 'Productivity.recordCount': 3 }])
  })

  it('evaluates a hidden calculated HAVING predicate on the contributing employees', async () => {
    const result = await layer.execute({
      dimensions: ['Productivity.linesOfCode'], measures: ['Employees.totalSalary'],
      filters: [...filters, { member: 'Employees.salaryPerEmployee', operator: 'gt', values: [300] }]
    }, { organisationId: 5 })
    expect(result.data).toEqual([{ 'Productivity.linesOfCode': 10, 'Employees.totalSalary': 1300 }])
  })

  it('keeps groups whose optional employee fails an employee filter', async () => {
    const result = await optionalEmployeeLayer.execute({
      dimensions: ['Productivity.linesOfCode'],
      measures: ['Employees.totalSalary', 'Employees.count'],
      filters: [...filters, { member: 'Employees.salary', operator: 'gt', values: [1000] }],
      order: { 'Productivity.linesOfCode': 'asc' }
    }, context)
    expect(result.data).toEqual([
      { 'Productivity.linesOfCode': 10, 'Employees.totalSalary': null, 'Employees.count': 0 },
      { 'Productivity.linesOfCode': 20, 'Employees.totalSalary': null, 'Employees.count': 0 }
    ])
  })

  it('aggregates matching optional employees and keeps the group with no matching employee', async () => {
    const { data } = await optionalEmployeeLayer.execute({
      dimensions: ['Productivity.linesOfCode'],
      measures: ['Employees.count', 'Employees.approxSalaries', 'Employees.totalSalary', 'Employees.salaryPerEmployee', ...statisticalMeasures],
      filters: [...filters, { member: 'Employees.id', operator: 'gt', values: [4] }],
      order: { 'Productivity.linesOfCode': 'asc' }
    }, { organisationId: 2 })

    // Group 10 has qualifying salaries 100 and 200. Group 20 only references employee 4.
    expect(data).toEqual([
      {
        'Productivity.linesOfCode': 10, 'Employees.count': 2, 'Employees.approxSalaries': 2,
        'Employees.totalSalary': 300, 'Employees.salaryPerEmployee': 150,
        ...statisticalResult({
          stddev: 50, stddevSamp: Math.sqrt(5000), variance: 2500, varianceSamp: 5000,
          median: 150, p95: 195, p99: 199, percentile: 175
        })
      },
      {
        'Productivity.linesOfCode': 20, 'Employees.count': 0, 'Employees.approxSalaries': 0,
        'Employees.totalSalary': null, 'Employees.salaryPerEmployee': null,
        ...statisticalResult({
          stddev: engine === 'databend' ? NaN : 0, stddevSamp: 0, variance: 0, varianceSamp: 0,
          median: null, p95: null, p99: null, percentile: null
        })
      }
    ])
  })

  it('keeps an unguarded count ratio NULL when the optional group has no employee', async () => {
    const { data } = await optionalEmployeeLayer.execute({
      dimensions: ['Productivity.linesOfCode'], measures: ['Employees.countRatio'],
      filters: [...filters, { member: 'Employees.id', operator: 'gt', values: [4] }],
      order: { 'Productivity.linesOfCode': 'asc' }
    }, { organisationId: 2 })
    expect(data).toEqual([
      { 'Productivity.linesOfCode': 10, 'Employees.countRatio': 1 },
      { 'Productivity.linesOfCode': 20, 'Employees.countRatio': null }
    ])
  })

  it.skipIf(engine !== 'postgres')('preserves the PostgreSQL integer SUM result type across two owners', async () => {
    if (!pg) throw new Error('Expected the PostgreSQL fixture')
    const cubes = await getCubes()
    const departments = cubes.get('Departments')
    if (!departments) throw new Error('Expected a departments cube')
    const compiler = createLayer()
    for (const cube of cubes.values()) compiler.registerCube(cube === departments ? {
      ...cube,
      measures: { ...cube.measures, idSum: { name: 'idSum', type: 'sum', sql: cube.dimensions.id.sql } }
    } : cube)
    const query = { measures: ['Employees.totalSalary', 'Departments.idSum'], filters }
    const compiled = await compiler.dryRun(query, context)
    const rows = await pg.unsafe(compiled.sql, compiled.params)
    expect(rows.columns.find(column => column.name === 'Departments.idSum')?.type).toBe(20) // int8
    expect((await compiler.execute(query, context)).data).toEqual([
      { 'Employees.totalSalary': 200, 'Departments.idSum': 3 }
    ])
  })

  it('orders the combined group totals before applying the offset and limit', async () => {
    const result = await layer.execute({
      dimensions: ['Productivity.linesOfCode'], measures: ['Employees.totalSalary', 'Employees.count'], filters,
      order: { 'Employees.totalSalary': 'desc' }, limit: 1, offset: 1
    }, context)
    expect(result.data).toEqual([{ 'Productivity.linesOfCode': 20, 'Employees.totalSalary': 100, 'Employees.count': 1 }])
  })

  describe.each([
    { name: 'filter-only', grouping: {}, expected: [{ lines: undefined, salaries: 3, total: 1300, ratio: 325 }] },
    {
      name: 'grouped by productivity',
      grouping: {
        dimensions: ['Productivity.linesOfCode'], order: { 'Productivity.linesOfCode': 'asc' }
      } satisfies Pick<SemanticQuery, 'dimensions' | 'order'>,
      expected: [
        { lines: 10, salaries: 3, total: 1300, ratio: 325 },
        { lines: 20, salaries: 2, total: 500, ratio: 250 }
      ]
    }
  ])('$name aggregates for unevenly repeated employees', ({ grouping, expected }) => {
    const execute = async (measures: string[]) =>
      (await layer.execute({ ...grouping, measures, filters }, { organisationId: 5 })).data

    it('preserves both an approximate distinct count and a salary sum', async () => {
      expect(await execute(['Employees.approxSalaries', 'Employees.totalSalary'])).toEqual(
        expected.map(({ lines, salaries, total }) => ({
          ...(lines === undefined ? {} : { 'Productivity.linesOfCode': lines }),
          'Employees.approxSalaries': salaries,
          'Employees.totalSalary': total
        }))
      )
    })

    it('calculates the ratio from the qualifying employees', async () => {
      expect(await execute(['Employees.salaryPerEmployee'])).toEqual(expected.map(({ lines, ratio }) => ({
        ...(lines === undefined ? {} : { 'Productivity.linesOfCode': lines }),
        'Employees.salaryPerEmployee': ratio
      })))
    })

    it('evaluates statistics once per employee, preserving employees with equal salaries', async () => {
      // Group 10 and the filter-only query match salaries 100, 100, 400, 700.
      const allEmployees: StatisticalValues = {
        stddev: Math.sqrt(61875), stddevSamp: Math.sqrt(82500), variance: 61875, varianceSamp: 82500,
        median: 250, p95: 655, p99: 691, percentile: 475
      }
      // Group 20 matches salaries 100 and 400.
      const group20: StatisticalValues = {
        stddev: 150, stddevSamp: Math.sqrt(45000), variance: 22500, varianceSamp: 45000,
        median: 250, p95: 385, p99: 397, percentile: 325
      }
      expect(await execute(statisticalMeasures)).toEqual(expected.map(({ lines }) => ({
        ...(lines === undefined ? {} : { 'Productivity.linesOfCode': lines }),
        ...statisticalResult(lines === 20 ? group20 : allEmployees)
      })))
    })
  })
})
