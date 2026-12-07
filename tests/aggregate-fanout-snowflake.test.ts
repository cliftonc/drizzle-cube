import { eq } from 'drizzle-orm'
import { drizzle, integer, primaryKey, snowflakeTable } from 'drizzle-snowflake'
import { describe, expect, it } from 'vitest'
import { SemanticLayerCompiler } from '../src/server/compiler'
import { defineCube } from '../src/server/cube-utils'
import type { DrizzleDatabase, SemanticQuery } from '../src/server/types'
import { departments, employees, productivity } from './helpers/databases/snowflake/schema'

function createOfflineDatabase() {
  return drizzle({
    client: {
      async acquire() { throw new Error('SQL generation must stay offline') },
      release() {}
    }
  })
}

function createLayer(db: DrizzleDatabase) {
  const layer = new SemanticLayerCompiler({ drizzle: db, engineType: 'snowflake' })
  const department = defineCube('Departments', {
    sql: ({ securityContext }) => ({
      from: departments, where: eq(departments.organisationId, securityContext.organisationId)
    }),
    dimensions: { id: { name: 'id', type: 'number', sql: departments.id, primaryKey: true } },
    measures: { budget: { name: 'budget', type: 'sum', sql: departments.budget } }
  })
  const employee = defineCube('Employees', {
    sql: ({ securityContext }) => ({
      from: employees, where: eq(employees.organisationId, securityContext.organisationId)
    }),
    dimensions: { id: { name: 'id', type: 'number', sql: employees.id, primaryKey: true } },
    measures: {
      salaryPercentile: {
        name: 'salaryPercentile', type: 'percentile', sql: employees.salary, statisticalConfig: { percentile: 75 }
      },
      salary: { name: 'salary', type: 'sum', sql: employees.salary },
      count: { name: 'count', type: 'count', sql: employees.id }
    },
    joins: {
      Departments: {
        targetCube: department, relationship: 'belongsTo',
        on: [{ source: employees.departmentId, target: departments.id }]
      }
    }
  })
  const work = defineCube('Productivity', {
    sql: ({ securityContext }) => ({
      from: productivity, where: eq(productivity.organisationId, securityContext.organisationId)
    }),
    dimensions: { lines: { name: 'lines', type: 'number', sql: productivity.linesOfCode } },
    measures: {},
    joins: {
      Employees: {
        targetCube: employee, relationship: 'belongsTo',
        on: [{ source: productivity.employeeId, target: employees.id }]
      }
    }
  })
  for (const cube of [department, employee, work]) layer.registerCube(cube)
  return layer
}

const context = { organisationId: 1 }
const byLines = {
  dimensions: ['Productivity.lines'],
  filters: [{ member: 'Productivity.lines', operator: 'gt', values: [0] }],
  order: { 'Productivity.lines': 'asc' }
} satisfies SemanticQuery
const recordGrain = {
  ...byLines,
  filters: [...byLines.filters, { member: 'Employees.count', operator: 'gt', values: [1] }],
  measures: ['Employees.salaryPercentile']
} satisfies SemanticQuery
const relatedSums = { ...byLines, measures: ['Employees.salary', 'Departments.budget'] }

describe('Snowflake SQL for aggregate fanout', () => {
  const compiler = createLayer(createOfflineDatabase())

  it('deduplicates each matching employee per group before aggregating the joined owner rows', async () => {
    const { sql: statement, params } = await compiler.dryRun(recordGrain, context)
    const normalized = statement.replace(/\s+/g, ' ')
    expect(normalized).toContain('"record_keys"')
    expect(normalized).toMatch(/group by 1, 2/i)
    expect(normalized).toMatch(/left join "employees"/i)
    expect(normalized).toMatch(/percentile_cont\(0\.75\) within group \(\s*order by "employees"\."salary"\s*\)/i)
    expect(normalized).toMatch(/having.*count\("employees"\."id"\)\)* > \?/i)
    expect(params).toEqual([1, 1, 0, 1, 1])
  })

  it('emits an ordered window for the department subtotal', async () => {
    const { sql: statement, params } = await compiler.dryRun(relatedSums, context)
    expect(statement).toContain('"matched_records"')
    expect(statement.replace(/\s+/g, ' ')).toMatch(/row_number\(\) over \(\s*partition by .* order by "employees"\."id"\s*\)/i)
    expect(params).toEqual([1, 1, 1, 0])
  })

  it('groups and rejoins both columns of a Snowflake table-level primary key', async () => {
    const items = snowflakeTable('items', {
      batch: integer('batch').notNull(),
      item: integer('item').notNull(),
      price: integer('price'),
      organisationId: integer('organisation_id').notNull()
    }, table => [primaryKey({ columns: [table.batch, table.item] })])
    const scans = snowflakeTable('scans', {
      batch: integer('batch').notNull(),
      item: integer('item').notNull(),
      aisle: integer('aisle').notNull(),
      organisationId: integer('organisation_id').notNull()
    })
    const itemsCube = defineCube('Items', {
      sql: ({ securityContext }) => ({
        from: items, where: eq(items.organisationId, securityContext.organisationId)
      }),
      dimensions: {
        batch: { name: 'batch', type: 'number', sql: items.batch, primaryKey: true },
        item: { name: 'item', type: 'number', sql: items.item, primaryKey: true }
      },
      measures: {
        price: { name: 'price', type: 'sum', sql: items.price },
        count: { name: 'count', type: 'count', sql: items.item }
      }
    })
    const scansCube = defineCube('Scans', {
      sql: ({ securityContext }) => ({
        from: scans, where: eq(scans.organisationId, securityContext.organisationId)
      }),
      dimensions: { aisle: { name: 'aisle', type: 'number', sql: scans.aisle } },
      measures: {},
      joins: {
        Items: {
          targetCube: itemsCube, relationship: 'belongsTo',
          on: [{ source: scans.batch, target: items.batch }, { source: scans.item, target: items.item }]
        }
      }
    })
    const layer = new SemanticLayerCompiler({ drizzle: createOfflineDatabase(), engineType: 'snowflake' })
    layer.registerCube(itemsCube)
    layer.registerCube(scansCube)

    const result = await layer.dryRun({
      dimensions: ['Scans.aisle'],
      measures: ['Items.price'],
      filters: [
        { member: 'Scans.aisle', operator: 'gt', values: [4] },
        { member: 'Items.count', operator: 'gt', values: [2] }
      ]
    }, context)
    const statement = result.sql.replace(/\s+/g, ' ')
    expect(statement).toMatch(/group by 1, 2, 3/i)
    expect(statement).toMatch(/"items"\."batch" = "record_keys"\."owner_key"/i)
    expect(statement).toMatch(/"items"\."item" = "record_keys"\."owner_key_1"/i)
    expect(result.params).toEqual([1, 1, 4, 1, 2])
  })
})
