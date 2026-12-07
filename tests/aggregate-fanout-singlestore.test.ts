import { randomUUID } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import { drizzle, type SingleStoreDriverDatabase } from 'drizzle-orm/singlestore'
import { int, singlestoreTable } from 'drizzle-orm/singlestore-core'
import { createConnection } from 'mysql2/promise'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { SemanticLayerCompiler } from '../src/server/compiler'
import { defineCube } from '../src/server/cube-utils'
import type { SemanticQuery } from '../src/server/types'

const departments = singlestoreTable('departments', {
  id: int('id').primaryKey(),
  organisationId: int('organisation_id').notNull(),
  budget: int('budget')
})
const employees = singlestoreTable('employees', {
  id: int('id').primaryKey(),
  organisationId: int('organisation_id').notNull(),
  departmentId: int('department_id').notNull(),
  salary: int('salary')
})
const events = singlestoreTable('events', {
  id: int('id').primaryKey(),
  organisationId: int('organisation_id').notNull(),
  employeeId: int('employee_id').notNull(),
  bucket: int('bucket')
})

function singleStoreLayer(db: SingleStoreDriverDatabase) {
  const departmentsCube = defineCube('Departments', {
    sql: ({ securityContext }) => ({
      from: departments, where: eq(departments.organisationId, Number(securityContext.organisationId))
    }),
    dimensions: { id: { name: 'id', type: 'number', primaryKey: true, sql: departments.id } },
    measures: {
      total: { name: 'total', type: 'sum', sql: departments.budget },
      count: { name: 'count', type: 'count', sql: departments.id }
    }
  })
  const employeesCube = defineCube('Employees', {
    sql: ({ securityContext }) => ({
      from: employees, where: eq(employees.organisationId, Number(securityContext.organisationId))
    }),
    dimensions: { id: { name: 'id', type: 'number', primaryKey: true, sql: employees.id } },
    measures: {
      total: { name: 'total', type: 'sum', sql: employees.salary },
      sumIds: { name: 'sumIds', type: 'sum', sql: employees.id },
      percentile: {
        name: 'percentile', type: 'percentile', sql: employees.salary, statisticalConfig: { percentile: 75 }
      },
      variance: { name: 'variance', type: 'varianceSamp', sql: employees.salary }
    },
    joins: {
      Departments: { targetCube: departmentsCube, relationship: 'belongsTo', on: [{ source: employees.departmentId, target: departments.id }] }
    }
  })
  const eventsCube = defineCube('Events', {
    sql: ({ securityContext }) => ({
      from: events, where: eq(events.organisationId, Number(securityContext.organisationId))
    }),
    dimensions: {
      id: { name: 'id', type: 'number', primaryKey: true, sql: events.id },
      bucket: { name: 'bucket', type: 'number', sql: events.bucket }
    },
    measures: {},
    joins: {
      Employees: { targetCube: employeesCube, relationship: 'belongsTo', on: [{ source: events.employeeId, target: employees.id }] }
    }
  })
  const layer = new SemanticLayerCompiler({ drizzle: db, engineType: 'singlestore' })
  layer.registerCube(departmentsCube)
  layer.registerCube(employeesCube)
  layer.registerCube(eventsCube)
  return layer
}

const context = { organisationId: 17 }
const query = {
  dimensions: ['Events.bucket'],
  measures: ['Employees.total', 'Employees.percentile', 'Employees.variance'],
  filters: [{ member: 'Events.bucket', operator: 'gt', values: [0] }],
  order: { 'Events.bucket': 'asc' }
} satisfies SemanticQuery
const relatedAggregates = {
  ...query,
  measures: ['Employees.total', 'Employees.sumIds', 'Departments.total', 'Departments.count']
} satisfies SemanticQuery

it('joins grouped owner keys back to build statistical aggregates in the SingleStore dialect', async () => {
  const { sql: querySQL, params } = await singleStoreLayer(drizzle.mock()).dryRun(query, context)
  expect(querySQL).toContain('`record_keys`')
  expect(querySQL).toMatch(/PERCENTILE_CONT\s*\(\?\)/)
  expect(params).toContain(0.75)
})

it('builds multi-owner aggregates from matching records in the SingleStore dialect', async () => {
  const { sql: querySQL } = await singleStoreLayer(drizzle.mock()).dryRun(relatedAggregates, context)
  expect(querySQL).toContain('`matched_records`')
  expect(querySQL).toContain('`parent_position`')
})

// The port opts in to an existing disposable, loopback-only SingleStore dev server.
const port = process.env.TEST_SINGLESTORE_PORT

describe.skipIf(!port)('Aggregate owner grain on native SingleStore', () => {
  const database = sql.identifier(`drizzle_cube_test_${randomUUID().replaceAll('-', '')}`)
  let connection: Awaited<ReturnType<typeof createConnection>> | undefined
  let dropDatabase: (() => Promise<unknown>) | undefined
  let layer: SemanticLayerCompiler

  beforeAll(async () => {
    connection = await createConnection({
      host: '127.0.0.1', port: Number(port), user: 'root', password: process.env.TEST_SINGLESTORE_PASSWORD
    })
    const db = drizzle(connection)
    const [rows] = await connection.query('SELECT @@memsql_version AS version')
    expect(rows).toEqual([{ version: expect.any(String) }])
    await db.execute(sql`CREATE DATABASE ${database}`)
    dropDatabase = () => db.execute(sql`DROP DATABASE ${database}`)
    await db.execute(sql`USE ${database}`)
    await db.execute(sql`CREATE TABLE ${departments} (id INT PRIMARY KEY, organisation_id INT NOT NULL, budget INT)`)
    await db.execute(sql`CREATE TABLE ${employees} (id INT PRIMARY KEY, organisation_id INT NOT NULL, department_id INT NOT NULL, salary INT)`)
    await db.execute(sql`CREATE TABLE ${events} (id INT PRIMARY KEY, organisation_id INT NOT NULL, employee_id INT NOT NULL, bucket INT)`)
    await db.insert(departments).values([
      { id: 1, organisationId: 17, budget: 1000 }, { id: 2, organisationId: 17, budget: 1000 }
    ])
    await db.insert(employees).values([
      { id: 1, organisationId: 17, departmentId: 1, salary: 100 },
      { id: 2, organisationId: 17, departmentId: 1, salary: 100 },
      { id: 3, organisationId: 17, departmentId: 2, salary: 400 },
      { id: 4, organisationId: 17, departmentId: 2, salary: 900 }
    ])
    await db.insert(events).values([
      { id: 1, organisationId: 17, employeeId: 1, bucket: 10 },
      { id: 2, organisationId: 17, employeeId: 1, bucket: 10 },
      { id: 3, organisationId: 17, employeeId: 2, bucket: 10 },
      { id: 4, organisationId: 17, employeeId: 3, bucket: 10 },
      { id: 5, organisationId: 17, employeeId: 1, bucket: 20 },
      { id: 6, organisationId: 17, employeeId: 4, bucket: 0 }
    ])
    layer = singleStoreLayer(db)
  })

  afterAll(async () => {
    try {
      await dropDatabase?.()
    } finally {
      await connection?.end()
    }
  })

  it('calculates the percentile and sample variance from one occurrence of each employee per bucket', async () => {
    const { data } = await layer.execute(query, context)
    expect(data).toEqual([
      { 'Events.bucket': 10, 'Employees.total': 600, 'Employees.percentile': 250, 'Employees.variance': 30000 },
      { 'Events.bucket': 20, 'Employees.total': 100, 'Employees.percentile': 100, 'Employees.variance': 0 }
    ])
  })

  it('sums equal budgets from different departments and counts each related record once', async () => {
    const { data } = await layer.execute(relatedAggregates, context)
    expect(data).toEqual([
      { 'Events.bucket': 10, 'Employees.total': 600, 'Employees.sumIds': 6, 'Departments.total': 2000, 'Departments.count': 2 },
      { 'Events.bucket': 20, 'Employees.total': 100, 'Employees.sumIds': 1, 'Departments.total': 1000, 'Departments.count': 1 }
    ])
  })
})
