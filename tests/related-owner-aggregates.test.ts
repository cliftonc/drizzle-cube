import Database from 'better-sqlite3'
import { gt, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { drizzle as postgresDrizzle } from 'drizzle-orm/postgres-js'
import { integer as pgInteger, pgTable, primaryKey as pgPrimaryKey, uuid } from 'drizzle-orm/pg-core'
import postgres from 'postgres'
import { integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { SemanticLayerCompiler } from '../src/server/compiler'
import { defineCube } from '../src/server/cube-utils'
import { QueryExecutor } from '../src/server/executor'
import type { DrizzleDatabase, SemanticQuery } from '../src/server/types'
import { testSecurityContexts } from './helpers/enhanced-test-data'
import { getTestCubes } from './helpers/test-cubes'
import { createTestDatabaseExecutor, getTestDatabaseType, getTestSchema } from './helpers/test-database'
import { TestExecutor } from './helpers/test-utilities'

describe('aggregates from related record owners', () => {
  let executor: TestExecutor
  let close: (() => void) | undefined
  const filters = [{ member: 'Productivity.linesOfCode', operator: 'gt' as const, values: [0] }]

  beforeAll(async () => {
    const { executor: database, close: cleanup } = await createTestDatabaseExecutor()
    close = cleanup
    const cubes = await getTestCubes()
    const employees = cubes.get('Employees')!
    const { employees: table, departments: departmentsTable } = await getTestSchema()
    cubes.set('Employees', {
      ...employees,
      measures: {
        ...employees.measures,
        sumEmployeeIds: { name: 'sumEmployeeIds', type: 'sum', sql: table.id },
        doubleSalary: { name: 'doubleSalary', type: 'calculated', calculatedSql: '{totalSalary} * 2' },
        salaryRange: { name: 'salaryRange', type: 'calculated', calculatedSql: '{maxSalary} - {minSalary}' }
      }
    })
    const departments = cubes.get('Departments')!
    cubes.set('Departments', {
      ...departments,
      measures: {
        ...departments.measures,
        countWithBudget: { name: 'countWithBudget', type: 'count', sql: departmentsTable.budget },
        countAll: { name: 'countAll', type: 'count', sql: sql`*` },
        positiveBudget: {
          name: 'positiveBudget', type: 'sum', sql: departmentsTable.budget,
          filters: [() => gt(departmentsTable.budget, 0)]
        }
      }
    })
    executor = new TestExecutor(new QueryExecutor(database), cubes, testSecurityContexts.org1)
  })

  afterAll(() => close?.())

  it('counts each salary once per computed happiness level alongside the productivity average', async () => {
    const level = 'Productivity.happinessLevel'
    const average = 'Productivity.avgLinesOfCode'
    const salary = 'Employees.totalSalary'
    const { data: employees } = await executor.executeQuery({ dimensions: ['Employees.id'], measures: [salary] })
    const { data: members } = await executor.executeQuery({ dimensions: [level, 'Productivity.employeeId'] })
    const { data: averages } = await executor.executeQuery({ dimensions: [level], measures: [average] })

    const salaries = new Map(employees.map(row => [Number(row['Employees.id']), Number(row[salary])]))
    const totals = new Map<string, number>()
    for (const row of members) {
      const group = String(row[level])
      const value = salaries.get(Number(row['Productivity.employeeId']))
      if (value !== undefined) totals.set(group, (totals.get(group) ?? 0) + value)
    }

    const { data } = await executor.executeQuery({ measures: [average, salary], dimensions: [level] })
    expect(totals.size).toBeGreaterThan(1)
    expect(new Map(data.map(row => [String(row[level]), Number(row[salary])]))).toEqual(totals)
    expect(data).toHaveLength(averages.length)
    for (const row of averages) {
      expect(Number(data.find(group => group[level] === row[level])?.[average])).toBeCloseTo(Number(row[average]))
    }
  })

  async function qualifyingRecords() {
    const qualifying = await executor.executeQuery({
      dimensions: ['Productivity.employeeId'],
      filters
    })
    const employeeIds = new Set(qualifying.data.map(row => Number(row['Productivity.employeeId'])))
    const employeeRows = await executor.executeQuery({
      dimensions: ['Employees.id', 'Employees.departmentId'],
      measures: ['Employees.totalSalary']
    })
    const budgets = await executor.executeQuery({
      dimensions: ['Departments.id'],
      measures: ['Departments.totalBudget']
    })
    const budgetsById = new Map(budgets.data.map(row => [Number(row['Departments.id']), Number(row['Departments.totalBudget'])]))
    const employees = employeeRows.data.filter(row =>
      employeeIds.has(Number(row['Employees.id'])) && budgetsById.has(Number(row['Employees.departmentId']))
    )
    const departments = new Set(employees.map(row => Number(row['Employees.departmentId'])))
    expect(employees.length).toBeGreaterThan(departments.size)
    return { employees, departments, budgetsById }
  }

  it('sums multiple columns per employee while counting the shared department budget once', async () => {
    const { employees, departments, budgetsById } = await qualifyingRecords()

    const { data } = await executor.executeQuery({
      measures: ['Employees.totalSalary', 'Departments.totalBudget', 'Employees.sumEmployeeIds'],
      filters
    })

    expect(data).toHaveLength(1)
    const row = data[0]
    expect([
      Number(row['Employees.totalSalary']),
      Number(row['Departments.totalBudget']),
      Number(row['Employees.sumEmployeeIds'])
    ]).toEqual([
      employees.reduce((total, row) => total + Number(row['Employees.totalSalary']), 0),
      [...departments].reduce((total, id) => total + (budgetsById.get(id) ?? 0), 0),
      employees.reduce((total, row) => total + Number(row['Employees.id']), 0)
    ])
  })

  it.each([
    ['Departments.avgBudget', (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length],
    ['Departments.minBudget', (values: number[]) => Math.min(...values)],
    ['Departments.maxBudget', (values: number[]) => Math.max(...values)],
    ['Departments.count', (values: number[]) => values.length],
    ['Departments.countWithBudget', (values: number[]) => values.length]
  ])('sums each employee once alongside %s', async (measure, expectedBudget) => {
    const { employees, departments, budgetsById } = await qualifyingRecords()
    const values = [...departments].map(id => budgetsById.get(id)!)
    const { data } = await executor.executeQuery({
      measures: ['Employees.totalSalary', measure],
      filters
    })

    expect(data).toHaveLength(1)
    expect(Number(data[0]['Employees.totalSalary'])).toBe(employees.reduce((total, row) => total + Number(row['Employees.totalSalary']), 0))
    expect(Number(data[0][measure])).toBeCloseTo(expectedBudget(values))
  })

  it.each([
    {
      measures: ['Employees.totalSalary', 'Departments.totalBudget'],
      filters: [...filters, { member: 'Employees.totalSalary', operator: 'gt', values: [1000000] }]
    },
    {
      measures: ['Productivity.avgLinesOfCode', 'Employees.totalSalary'],
      dimensions: ['Productivity.happinessLevel'],
      filters: [{ member: 'Employees.totalSalary', operator: 'gt', values: [1000000] }]
    },
    {
      measures: ['Productivity.avgLinesOfCode'],
      dimensions: ['Productivity.happinessLevel'],
      filters: [{ member: 'Employees.totalSalary', operator: 'gt', values: [1000000] }]
    },
    {
      measures: ['Employees.totalSalary', 'Departments.totalBudget'],
      filters,
      timeDimensions: [{ dimension: 'Productivity.date', granularity: 'year' }]
    },
    {
      measures: ['Employees.totalSalary', 'Departments.totalBudget'],
      dimensions: ['Employees.departmentId'],
      filters: [...filters, { member: 'Employees.totalSalary', operator: 'gt', values: [1000000] }]
    },
    {
      measures: ['Employees.totalSalary'],
      dimensions: ['Employees.departmentId', 'Employees.name', 'Productivity.linesOfCode'],
      filters: [...filters, { member: 'Departments.totalBudget', operator: 'gt', values: [10000000] }]
    },
    {
      measures: ['Employees.doubleSalary'],
      dimensions: ['Employees.departmentId', 'Employees.name', 'Productivity.linesOfCode'],
      filters: [...filters, { member: 'Departments.totalBudget', operator: 'gt', values: [10000000] }]
    },
    { measures: ['Employees.doubleSalary', 'Departments.totalBudget'], filters },
    {
      measures: ['Employees.minSalary', 'Departments.totalBudget'],
      filters: [...filters, { member: 'Employees.doubleSalary', operator: 'gt', values: [2000000] }]
    },
    { measures: ['Employees.totalSalary', 'Departments.countAll'], filters },
    { measures: ['Employees.totalSalary', 'Departments.positiveBudget'], filters }
  ] satisfies SemanticQuery[])('refuses the mixed fallback for %j', async query => {
    await expect(executor.executeQuery(query)).rejects.toThrow(/cannot preserve aggregate totals.*joined rows/i)
  })

  it('keeps the parent subtotal when the computed group also identifies one employee', async () => {
    const query = {
      measures: ['Productivity.avgLinesOfCode', 'Employees.totalSalary'],
      dimensions: ['Productivity.happinessLevel', 'Productivity.employeeId']
    }
    const { data } = await executor.executeQuery(query)
    const filtered = await executor.executeQuery({
      ...query, filters: [{ member: 'Productivity.avgLinesOfCode', operator: 'gt', values: [0] }]
    })
    const expected = data.filter(row => Number(row['Productivity.avgLinesOfCode']) > 0)
    expect(expected.length).toBeGreaterThan(0)
    expect(filtered.data).toHaveLength(expected.length)
    expect(filtered.data).toEqual(expect.arrayContaining(expected))
  })

  it.each([true, false])('keeps a parent average in HAVING when grouped by its FK (selected: %s)', async selected => {
    const dimensions = ['Productivity.happinessLevel', 'Productivity.employeeId']
    const child = 'Productivity.avgLinesOfCode'
    const parent = 'Employees.avgSalary'
    const measures = selected ? [child, parent] : [child]
    const { data } = await executor.executeQuery({ dimensions, measures: [child, parent] })
    const expected = data.filter(row => Number(row[parent]) > 100000).map(row =>
      Object.fromEntries([...dimensions, ...measures].map(key => [key, row[key]])))
    expect(expected.length).toBeGreaterThan(0)
    expect(expected.length).toBeLessThan(data.length)
    const result = await executor.executeQuery({
      dimensions, measures, filters: [{ member: parent, operator: 'gt', values: [100000] }]
    })
    expect(result.data).toHaveLength(expected.length)
    expect(result.data).toEqual(expect.arrayContaining(expected))
  })

  it('keeps calculated measures and HAVING that use duplicate-insensitive inputs', async () => {
    const { employees, budgetsById } = await qualifyingRecords()
    const { data } = await executor.executeQuery({
      measures: ['Employees.salaryRange', 'Employees.countDistinctDepartments', 'Departments.totalBudget'],
      dimensions: ['Employees.departmentId'],
      filters: [...filters, { member: 'Employees.maxSalary', operator: 'gt', values: [0] }]
    })
    const salariesByDepartment = new Map<number, number[]>()
    for (const row of employees) {
      const id = Number(row['Employees.departmentId'])
      const salaries = salariesByDepartment.get(id) ?? []
      salaries.push(Number(row['Employees.totalSalary']))
      salariesByDepartment.set(id, salaries)
    }
    const matchingDepartments = [...salariesByDepartment].filter(([, salaries]) => Math.max(...salaries) > 0)
    expect(data).toHaveLength(matchingDepartments.length)
    for (const row of data) {
      const id = Number(row['Employees.departmentId'])
      const salaries = salariesByDepartment.get(id)!
      expect(Number(row['Employees.salaryRange'])).toBe(Math.max(...salaries) - Math.min(...salaries))
      expect(Number(row['Employees.countDistinctDepartments'])).toBe(1)
      expect(Number(row['Departments.totalBudget'])).toBe(budgetsById.get(id))
    }
  })

  it('keeps a mixed parent aggregate when the complete witness key defines the group', async () => {
    const query: SemanticQuery = {
      measures: ['Employees.totalSalary', 'Departments.totalBudget'],
      dimensions: ['Employees.departmentId', 'Employees.name', 'Productivity.id'],
      filters,
      order: { 'Productivity.id': 'asc' },
      limit: 1
    }
    const expected = await executor.executeQuery(query)
    const result = await executor.executeQuery({
      ...query,
      filters: [...filters, { member: 'Employees.totalSalary', operator: 'gte', values: [0] }]
    })
    expect(expected.data).toHaveLength(1)
    expect(result.data).toEqual(expected.data)
  })
})

it('uses both parts of each related owner key in each group', async () => {
  const branches = sqliteTable('branches', {
    region: integer().notNull(),
    branch: text().notNull(),
    budget: integer()
  }, table => [primaryKey({ columns: [table.region, table.branch] })])
  const staff = sqliteTable('staff', {
    region: integer().notNull(),
    staffId: integer('staff_id').notNull(),
    branch: text().notNull(),
    salary: integer()
  }, table => [primaryKey({ columns: [table.region, table.staffId] })])
  const tasks = sqliteTable('tasks', {
    region: integer().notNull(),
    staffId: integer('staff_id').notNull(),
    category: text().notNull()
  })
  const database = new Database(':memory:')
  try {
    database.exec(`
      CREATE TABLE branches (region INTEGER NOT NULL, branch TEXT NOT NULL, budget INTEGER, PRIMARY KEY (region, branch));
      CREATE TABLE staff (region INTEGER NOT NULL, staff_id INTEGER NOT NULL, branch TEXT COLLATE NOCASE NOT NULL, salary INTEGER, PRIMARY KEY (region, staff_id));
      CREATE TABLE tasks (region INTEGER NOT NULL, staff_id INTEGER NOT NULL, category TEXT NOT NULL);
      INSERT INTO branches VALUES (1, 'a', 100), (2, 'a', 100), (3, 'A', 200), (3, 'a', NULL), (4, 'a', NULL);
      INSERT INTO staff VALUES (1, 1, 'a', 10), (1, 2, 'a', 20), (2, 1, 'a', 30), (3, 1, 'a', 40), (4, 1, 'a', 50);
      INSERT INTO tasks VALUES (1, 1, 'A'), (1, 1, 'A'), (1, 2, 'A'), (2, 1, 'A'), (2, 1, 'B'), (3, 1, 'A'), (3, 1, 'C'), (4, 1, 'D');
    `)
    const branchesCube = defineCube('Branches', {
      sql: () => ({ from: branches, where: sql`true` }),
      dimensions: {
        region: { name: 'region', type: 'number', sql: branches.region, primaryKey: true },
        branch: { name: 'branch', type: 'string', sql: branches.branch, primaryKey: true }
      },
      measures: {
        budget: { name: 'budget', type: 'sum', sql: branches.budget },
        countWithBudget: { name: 'countWithBudget', type: 'count', sql: branches.budget }
      }
    })
    const tasksCube = defineCube('Tasks', {
      sql: () => ({ from: tasks, where: sql`true` }),
      dimensions: {
        category: { name: 'category', type: 'string', sql: tasks.category },
        bucket: { name: 'bucket', type: 'string', sql: () => sql`case when ${tasks.category} = ${'A'} then ${'first'} end` }
      },
      measures: {}
    })
    const staffCube = defineCube('Staff', {
      sql: () => ({ from: staff, where: sql`true` }),
      dimensions: {
        region: { name: 'region', type: 'number', sql: staff.region, primaryKey: true },
        id: { name: 'id', type: 'number', sql: staff.staffId, primaryKey: true }
      },
      measures: { salary: { name: 'salary', type: 'sum', sql: staff.salary } },
      joins: {
        Branches: {
          targetCube: branchesCube,
          relationship: 'belongsTo',
          sqlJoinType: 'inner',
          on: [
            { source: staff.region, target: branches.region },
            { source: staff.branch, target: branches.branch }
          ]
        },
        Tasks: {
          targetCube: tasksCube,
          relationship: 'hasMany',
          sqlJoinType: 'inner',
          on: [
            { source: staff.region, target: tasks.region },
            { source: staff.staffId, target: tasks.staffId }
          ]
        }
      }
    })
    const layer = new SemanticLayerCompiler({ drizzle: drizzle(database), engineType: 'sqlite' })
    for (const cube of [staffCube, branchesCube, tasksCube]) layer.registerCube(cube)
    const { data } = await layer.execute({
      measures: ['Staff.salary', 'Branches.budget', 'Branches.countWithBudget'],
      dimensions: ['Tasks.category'],
      order: { 'Tasks.category': 'asc' }
    }, { organisationId: 1 })
    expect(data).toEqual([
      { 'Tasks.category': 'A', 'Staff.salary': 100, 'Branches.budget': 400, 'Branches.countWithBudget': 3 },
      { 'Tasks.category': 'B', 'Staff.salary': 30, 'Branches.budget': 100, 'Branches.countWithBudget': 1 },
      { 'Tasks.category': 'C', 'Staff.salary': 40, 'Branches.budget': 200, 'Branches.countWithBudget': 1 },
      { 'Tasks.category': 'D', 'Staff.salary': 50, 'Branches.budget': null, 'Branches.countWithBudget': 0 }
    ])
    const bucketQuery: SemanticQuery = {
      measures: ['Staff.salary', 'Branches.budget'],
      dimensions: ['Tasks.bucket'],
      order: { 'Tasks.bucket': 'asc' }
    }
    const { params } = await layer.dryRun(bucketQuery, { organisationId: 1 })
    expect(params).toEqual(['A', 'first'])
    const buckets = await layer.execute(bucketQuery, { organisationId: 1 })
    expect(buckets.data).toEqual([
      { 'Tasks.bucket': null, 'Staff.salary': 120, 'Branches.budget': 300 },
      { 'Tasks.bucket': 'first', 'Staff.salary': 100, 'Branches.budget': 400 }
    ])
    await expect(layer.execute({
      ...bucketQuery, filters: [{ member: 'Staff.salary', operator: 'gt', values: [0] }]
    }, { organisationId: 1 })).rejects.toThrow(/cannot preserve aggregate totals/i)
  } finally {
    database.close()
  }
})

describe('PostgreSQL UUID owner keys', () => {
  const branches = pgTable('pg_branches', {
    region: pgInteger(),
    id: uuid(),
    budget: pgInteger()
  }, table => [pgPrimaryKey({ columns: [table.region, table.id] })])
  const staff = pgTable('pg_staff', {
    id: uuid().primaryKey(),
    region: pgInteger(),
    branch: uuid(),
    salary: pgInteger()
  })
  const tasks = pgTable('pg_tasks', { staffId: uuid('staff_id'), category: pgInteger() })
  const branchesCube = defineCube('Branches', {
    sql: () => ({ from: branches, where: sql`true` }),
    dimensions: {
      region: { name: 'region', type: 'number', sql: branches.region, primaryKey: true },
      id: { name: 'id', type: 'string', sql: branches.id, primaryKey: true }
    },
    measures: { budget: { name: 'budget', type: 'sum', sql: branches.budget } }
  })
  const tasksCube = defineCube('Tasks', {
    sql: () => ({ from: tasks, where: sql`true` }),
    dimensions: { category: { name: 'category', type: 'number', sql: tasks.category } },
    measures: {}
  })
  const staffCube = defineCube('Staff', {
    sql: () => ({ from: staff, where: sql`true` }),
    dimensions: { id: { name: 'id', type: 'string', sql: staff.id, primaryKey: true } },
    measures: {
      salary: { name: 'salary', type: 'sum', sql: staff.salary },
      count: { name: 'count', type: 'countDistinct', sql: staff.id }
    },
    joins: {
      Branches: {
        targetCube: branchesCube, relationship: 'belongsTo', sqlJoinType: 'inner',
        on: [{ source: staff.region, target: branches.region }, { source: staff.branch, target: branches.id }]
      },
      Tasks: {
        targetCube: tasksCube, relationship: 'hasMany', sqlJoinType: 'inner',
        on: [{ source: staff.id, target: tasks.staffId }]
      }
    }
  })
  function compiler(db: DrizzleDatabase) {
    const layer = new SemanticLayerCompiler({ drizzle: db, engineType: 'postgres' })
    for (const cube of [staffCube, branchesCube, tasksCube]) layer.registerCube(cube)
    return layer
  }
  const dimensions = ['Tasks.category']
  const related = { measures: ['Staff.salary', 'Branches.budget'], dimensions }
  it('uses both columns of an implicitly non-null composite parent key', async () => {
    const { sql: statement } = await compiler(postgresDrizzle.mock()).dryRun(related, {})
    expect(statement.replace(/\s+/g, ' ')).toMatch(/partition by [^)]*"pg_branches"\."region", "pg_branches"\."id"/i)
  })

  it.skipIf(getTestDatabaseType() !== 'postgres')('counts each UUID owner once despite repeated witnesses and equal values', async () => {
    const client = postgres(process.env.TEST_DATABASE_URL ?? 'postgresql://test:test@localhost:54333/drizzle_cube_test', { max: 1 })
    try {
      await client.unsafe(`
        CREATE TEMP TABLE pg_branches (region integer, id uuid, budget integer, PRIMARY KEY (region,id));
        CREATE TEMP TABLE pg_staff (id uuid PRIMARY KEY, region integer, branch uuid, salary integer);
        CREATE TEMP TABLE pg_tasks (staff_id uuid, category integer);
      `).simple()
      const db = postgresDrizzle(client)
      const first = '00000000-0000-0000-0000-000000000001'
      const second = '00000000-0000-0000-0000-000000000002'
      await db.insert(branches).values({ region: 1, id: first, budget: 7 })
      await db.insert(staff).values([first, second].map(id => ({ id, branch: first, region: 1, salary: 1000 })))
      await db.insert(tasks).values([first, first, second].map(staffId => ({ staffId, category: 1 })))
      const layer = compiler(db)
      expect((await layer.execute({ measures: ['Staff.salary', 'Staff.count'], dimensions }, {})).data)
        .toEqual([{ 'Tasks.category': 1, 'Staff.salary': 2000, 'Staff.count': 2 }])
      expect((await layer.execute(related, {})).data)
        .toEqual([{ 'Tasks.category': 1, 'Staff.salary': 2000, 'Branches.budget': 7 }])
    } finally {
      await client.end()
    }
  })
})
