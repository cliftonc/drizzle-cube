import { eq, sql } from 'drizzle-orm'
import { integer, pgSchema, pgTable, text } from 'drizzle-orm/pg-core'
import { describe, expect, it } from 'vitest'
import { stringify as stringifyYaml } from 'yaml'
import { defineCube } from '../../../src/server'
import { exportOssieModel } from '../../../src/server/ossie/export'
import { allCubes } from './fixtures/cubes'
import { readFixture, schemaErrors } from './helpers'

const exported = exportOssieModel(allCubes, { name: 'fixture_model', engine: 'postgres', securityContext: { organisationId: 1 } })
const { model } = exported

function dataset(name: string) {
  const found = model.datasets.find((candidate) => candidate.name === name)
  if (!found) throw new Error(`no dataset ${name}`)
  return found
}

describe('exportOssieModel', () => {
  it('matches the committed fixture byte-for-byte (regenerate with the ossie export command)', () => {
    expect(stringifyYaml(model, { lineWidth: 0 })).toBe(readFixture('fixture-cubes.ossie.yaml'))
  })

  it('passes the upstream Ossie JSON Schema', () => {
    expect(schemaErrors(model)).toEqual([])
  })

  it('maps tables, keys and the tenant filter', () => {
    expect(dataset('Employees').source).toBe('employees')
    expect(dataset('OrderLines').primary_key).toEqual(['orderId', 'lineNo'])
    expect(dataset('Employees').nonportable_extensions?.[0]?.data.security).toEqual({ column: 'organisation_id', contextProperty: 'organisationId', datatype: 'Integer' })
  })

  it('writes passthrough fields as bare columns and computed ones with a dialect copy', () => {
    const fields = dataset('Employees').fields ?? []
    expect(fields.find((field) => field.name === 'createdAt')).toMatchObject({ expression: { sql: 'created_at' }, datatype: 'DateTimeTz', dimension: { is_time: true } })
    expect(fields.find((field) => field.name === 'emailDomain')?.expression).toEqual({
      sql: "split_part(email, '@', 2)",
      nonportable_dialects: [{ dialect: 'POSTGRES', expression: "split_part(email, '@', 2)" }]
    })
    expect(fields.find((field) => field.name === 'id')?.extended_metadata).toEqual({ hidden: true })
  })

  it('writes measures as dataset-scoped aggregates over field names or source columns', () => {
    const metrics = Object.fromEntries((dataset('Employees').metrics ?? []).map((metric) => [metric.name, metric.expression.sql]))
    expect(metrics).toMatchObject({
      count: 'COUNT(DISTINCT id)',
      activeCount: 'COUNT(id) FILTER (WHERE active = true)',
      totalSalary: 'SUM(salary)',
      medianSalary: 'MEDIAN(salary)'
    })
    expect(dataset('Departments').metrics?.find((metric) => metric.name === 'totalBudget')?.expression.sql).toBe('SUM(source.budget)')
  })

  it('records a measure type that has no exact aggregate inverse', () => {
    const p95 = dataset('OrderLines').metrics?.find((metric) => metric.name === 'p95Amount')
    expect(p95?.expression.sql).toBe('PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY source.amount)')
    expect(p95?.nonportable_extensions?.[0]?.data.type).toBe('p95')
  })

  it('turns calculated measures into model metrics over AGG(dataset.metric)', () => {
    expect(model.metrics?.find((metric) => metric.name === 'salaryPerHead')?.expression.sql).toBe('AGG(Employees.totalSalary) / NULLIF(AGG(Employees.count), 0)')
  })

  it('deduplicates a belongsTo and its inverse hasMany into one relationship', () => {
    const relationship = model.relationships?.find((candidate) => candidate.name === 'Employees_to_Departments')
    expect(relationship).toMatchObject({ from: 'Employees', to: 'Departments', from_columns: ['departmentId'], to_columns: ['id'], cardinality: 'ManyToOne' })
    expect(relationship?.nonportable_extensions?.[0]?.data.joins).toHaveLength(2)
    expect(model.relationships).toHaveLength(2)
  })

  it('adds a hidden join-key field when no dimension exposes a join column', () => {
    expect(dataset('Badges').fields?.find((field) => field.name === 'employee_id')).toMatchObject({ extended_metadata: { hidden: true }, datatype: 'Integer' })
  })

  it('warns about measures with no Ossie form instead of dropping them silently', () => {
    expect(exported.warnings).toEqual([expect.objectContaining({ code: 'measure_not_portable', member: 'runningSalary' })])
  })

  it('keeps the schema in the source and works without a security context', () => {
    const analytics = pgSchema('analytics')
    const events = analytics.table('events', { id: integer('id'), orgId: integer('org_id'), kind: text('kind') })
    const Events = defineCube('Events', {
      sql: (ctx) => ({ from: events, where: eq(events.orgId, Number(ctx.securityContext.orgId)) }),
      dimensions: { kind: { name: 'kind', type: 'string', sql: events.kind } },
      measures: { count: { name: 'count', type: 'count', sql: events.id } }
    })
    const result = exportOssieModel([Events], { name: 'm', engine: 'postgres' })
    expect(result.model.datasets[0]?.source).toBe('analytics.events')
    expect(result.model.datasets[0]?.fields?.[0]?.expression).toEqual({ sql: 'kind' })
  })

  it('exports context-dependent SQL only as a non-portable dialect, with a warning', () => {
    const items = pgTable('items', { id: integer('id'), orgId: integer('org_id'), label: text('label') })
    const Items = defineCube('Items', {
      sql: (ctx) => ({ from: items, where: eq(items.orgId, 1) , ...(ctx ? {} : {}) }),
      dimensions: {
        mine: { name: 'mine', type: 'boolean', sql: (ctx) => sql`${items.orgId} = ${ctx.securityContext.orgId}` }
      },
      measures: { count: { name: 'count', type: 'count', sql: items.id } }
    })
    const result = exportOssieModel([Items], { name: 'm', engine: 'postgres' })
    expect(result.model.datasets[0]?.fields?.[0]?.expression).toEqual({ nonportable_dialects: [{ dialect: 'POSTGRES', expression: 'org_id = :securityContext.orgId' }] })
    expect(result.warnings.map((warning) => warning.code)).toEqual(expect.arrayContaining(['dimension_not_portable', 'security_filter_not_portable']))
  })

  it('renders identifiers in the engine dialect', () => {
    const result = exportOssieModel(allCubes, { name: 'm', engine: 'mysql', securityContext: { organisationId: 1 } })
    const emailDomain = result.model.datasets[0]?.fields?.find((field) => field.name === 'emailDomain')
    expect(emailDomain?.expression.nonportable_dialects?.[0]?.dialect).toBe('MYSQL')
    expect(schemaErrors(result.model)).toEqual([])
  })
})
