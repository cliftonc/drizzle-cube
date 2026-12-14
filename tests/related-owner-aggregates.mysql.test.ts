import { eq, sql } from 'drizzle-orm'
import { customType, int as mysqlInt, mysqlTable, varchar } from 'drizzle-orm/mysql-core'
import { drizzle as mysqlDrizzle } from 'drizzle-orm/mysql2'
import { expect, it } from 'vitest'
import { SemanticLayerCompiler } from '../src/server/compiler'
import { defineCube } from '../src/server/cube-utils'
import { createMySQLConnection } from './helpers/databases/mysql/setup'
import { getTestDatabaseType } from './helpers/test-database'

it.skipIf(getTestDatabaseType() !== 'mysql').each([false, true])(
  'checks MySQL text keys on both sides of a subtotal join (custom column: %s)', async custom => {
  const code = custom ? customType<{ data: string }>({
    dataType: () => 'varchar (12) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci'
  })() : varchar({ length: 12 })
  const codeDimension = custom ? 'Code' : 'code'
  const codeMember = `Departments.${codeDimension}`
  const departments = mysqlTable('collation_departments', { id: mysqlInt().primaryKey() })
  const budgets = mysqlTable('collation_budgets', {
    id: mysqlInt().primaryKey(), departmentId: mysqlInt(), code, amount: mysqlInt()
  })
  const employees = mysqlTable('collation_employees', {
    departmentId: mysqlInt(), ref: varchar({ length: 12 }), salary: mysqlInt()
  })
  const codes = mysqlTable('collation_codes', { id: mysqlInt(), code: varchar({ length: 12 }).primaryKey(), weight: mysqlInt() })
  const codeCube = defineCube('Codes', {
    sql: () => ({ from: codes, where: sql`true` }),
    dimensions: {
      id: { name: 'id', type: 'number', sql: codes.id },
      code: { name: 'code', type: 'string', primaryKey: true, sql: codes.code }
    },
    measures: { maximum: { name: 'maximum', type: 'max', sql: codes.weight } }
  })
  const parent = defineCube('Departments', {
    sql: () => ({ from: departments, where: sql`true`,
      joins: [{ table: budgets, on: eq(departments.id, budgets.departmentId), type: 'inner' }] }),
    dimensions: {
      id: { name: 'id', type: 'number', primaryKey: true, sql: departments.id },
      [codeDimension]: { name: codeDimension, type: 'string', sql: budgets.code },
      budgetId: { name: 'budgetId', type: 'number', sql: budgets.id }
    },
    measures: {
      budget: { name: 'budget', type: 'sum', sql: budgets.amount },
      maximum: { name: 'maximum', type: 'max', sql: budgets.amount }
    },
    joins: { Codes: { targetCube: codeCube, relationship: 'belongsTo', sqlJoinType: 'inner',
      on: [{ source: budgets.code, target: codes.code }] } }
  })
  const child = defineCube('Employees', {
    sql: () => ({ from: employees, where: sql`true` }),
    dimensions: {},
    measures: {
      salary: { name: 'salary', type: 'sum', sql: employees.salary },
      average: { name: 'average', type: 'avg', sql: employees.salary }
    },
    joins: { Departments: { targetCube: parent, relationship: 'belongsTo', sqlJoinType: 'left',
      on: [{ source: employees.ref, target: budgets.code }] } }
  })
  const { connection: database, close } = await createMySQLConnection()
  try {
    await database.query('CREATE TEMPORARY TABLE collation_departments (id INTEGER PRIMARY KEY)')
    await database.query(`CREATE TEMPORARY TABLE collation_budgets (id INTEGER PRIMARY KEY, departmentId INTEGER,
      code VARCHAR(12) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci, amount INTEGER)`)
    await database.query(`CREATE TEMPORARY TABLE collation_employees (departmentId INTEGER,
      ref VARCHAR(12) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin, salary INTEGER)`)
    await database.query(`CREATE TEMPORARY TABLE collation_codes (id INTEGER,
      code VARCHAR(12) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin PRIMARY KEY, weight INTEGER)`)
    await database.query('INSERT INTO collation_departments VALUES (1)')
    await database.query("INSERT INTO collation_budgets VALUES (3, 1, 'A', 100), (4, 1, 'a', 200)")
    await database.query("INSERT INTO collation_employees VALUES (1, 'A', 50), (1, 'a', 70)")
    await database.query("INSERT INTO collation_codes VALUES (3, 'A', 10), (4, 'a', 20)")
    const layer = new SemanticLayerCompiler({ drizzle: mysqlDrizzle(database), engineType: 'mysql' })
    layer.registerCube(child)
    layer.registerCube(parent)
    const measures = ['Employees.salary', 'Departments.budget']
    await expect(layer.execute({ measures, dimensions: ['Departments.id', codeMember] }, {}))
      .rejects.toMatchObject({ reasons: [{ code: 'server.errors.mixedAggregateGrain' }] })
    const { data } = await layer.execute({ measures, dimensions: ['Departments.id', 'Departments.budgetId'],
      order: { 'Departments.budgetId': 'asc' } }, {})
    expect(data).toEqual([
      { 'Departments.id': 1, 'Departments.budgetId': 3, 'Employees.salary': 50, 'Departments.budget': 100 },
      { 'Departments.id': 1, 'Departments.budgetId': 4, 'Employees.salary': 70, 'Departments.budget': 200 }
    ])

    const downstream = new SemanticLayerCompiler({ drizzle: mysqlDrizzle(database), engineType: 'mysql' })
    downstream.registerCube(parent)
    downstream.registerCube(codeCube)
    downstream.registerCube(defineCube('Employees', {
      ...child,
      joins: { Departments: { targetCube: parent, relationship: 'belongsTo', sqlJoinType: 'inner',
        on: [{ source: employees.departmentId, target: departments.id }] } }
    }))
    const downstreamMeasures = ['Employees.average', 'Departments.maximum']
    await expect(downstream.execute({ measures: downstreamMeasures, dimensions: ['Codes.id'] }, {}))
      .rejects.toMatchObject({ reasons: [{ code: 'server.errors.mixedAggregateGrain' }] })
    const keyed = await downstream.execute({ measures: downstreamMeasures, dimensions: ['Codes.id', 'Codes.code', 'Departments.budgetId'],
      order: { 'Codes.id': 'asc' } }, {})
    expect(keyed.data).toEqual([
      { 'Codes.id': 3, 'Codes.code': 'A', 'Departments.budgetId': 3, 'Employees.average': 60, 'Departments.maximum': 100 },
      { 'Codes.id': 4, 'Codes.code': 'a', 'Departments.budgetId': 4, 'Employees.average': 60, 'Departments.maximum': 200 }
    ])

    const measureOnly = [...downstreamMeasures, 'Codes.maximum']
    await expect(downstream.execute({ measures: measureOnly, dimensions: [codeMember] }, {}))
      .rejects.toMatchObject({ reasons: [{ code: 'server.errors.mixedAggregateGrain' }] })
    const keyedSubtotals = await downstream.execute({
      measures: measureOnly,
      dimensions: [codeMember, 'Departments.budgetId'],
      order: { 'Departments.budgetId': 'asc' }
    }, {})
    expect(keyedSubtotals.data).toEqual([
      { [codeMember]: 'A', 'Departments.budgetId': 3, 'Employees.average': 60, 'Departments.maximum': 100, 'Codes.maximum': 10 },
      { [codeMember]: 'a', 'Departments.budgetId': 4, 'Employees.average': 60, 'Departments.maximum': 200, 'Codes.maximum': 20 }
    ])
  } finally {
    await close()
  }
})
