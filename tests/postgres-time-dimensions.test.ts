import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { eq, sql } from 'drizzle-orm'
import { date, integer, pgTable, primaryKey, text, timestamp } from 'drizzle-orm/pg-core'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { fillChartRows } from '../src/client/utils/gapFilling'
import { defineCube, SemanticLayerCompiler } from '../src/server'
import type { SemanticQuery } from '../src/server/types'
import { getTestDatabaseType } from './helpers/test-database'

describe.skipIf(getTestDatabaseType() !== 'postgres')('PostgreSQL time dimension buckets', () => {
  const events = pgTable('utc_bucket_events', {
    id: integer('id').primaryKey(),
    userId: integer('user_id'),
    tenantId: integer().notNull(),
    occurredAt: timestamp({ withTimezone: true }).notNull(),
    atString: timestamp('at_string', { withTimezone: true, mode: 'string' }).notNull(),
    wallClock: timestamp().notNull(),
    calendarDate: date('calendar_date').notNull()
  })
  const tenants = pgTable('utc_bucket_tenants', { id: integer('id').primaryKey() })
  const visits = pgTable('utc_bucket_visits', {
    id: integer('id').primaryKey(),
    eventId: integer('event_id').notNull(),
    tenant: integer('tenant').notNull(),
    fee: integer('fee').notNull()
  })
  const links = pgTable('utc_bucket_links', { visitId: integer('visit_id'), eventId: integer('event_id') })
  const fees = pgTable('utc_bucket_fees', { visitId: integer('visit_id'), amount: integer('amount') })
  const schedule = pgTable('utc_bucket_schedule', {
    occurredAt: timestamp({ withTimezone: true }).primaryKey(),
    wallClock: timestamp().notNull(),
    calendarDate: date('calendar_date'),
    amount: integer('amount').notNull(),
    label: text('label').notNull()
  })
  const firstWeek = ['2026-12-07', '2026-12-13']
  const context = { organisationId: 1 }
  let client: ReturnType<typeof postgres>
  let compiler: SemanticLayerCompiler

  beforeAll(async () => {
    // Keep the temporary tables and session time zone on one connection.
    client = postgres(process.env.TEST_DATABASE_URL || 'postgresql://test:test@localhost:54333/drizzle_cube_test', { max: 1 })
    compiler = new SemanticLayerCompiler({ drizzle: drizzle(client, { casing: 'snake_case' }), engineType: 'postgres' })
    compiler.registerCube(defineCube('Events', {
      sql: ctx => ({ from: events, where: eq(events.tenantId, Number(ctx.securityContext.organisationId)) }),
      joins: {
        Schedule: { targetCube: 'Schedule', relationship: 'belongsTo', on: [{ source: events.occurredAt, target: schedule.occurredAt }] },
        WallSchedule: { targetCube: 'WallSchedule', relationship: 'belongsTo', on: [{ source: events.wallClock, target: schedule.wallClock }] },
        DaySchedule: { targetCube: 'DaySchedule', relationship: 'belongsTo', on: [{ source: events.calendarDate, target: schedule.calendarDate }] }
      },
      dimensions: {
        id: { name: 'id', type: 'number', primaryKey: true, sql: () => events.id },
        userId: { name: 'userId', type: 'number', sql: events.userId },
        occurredAt: { name: 'occurredAt', type: 'time', sql: events.occurredAt },
        atString: { name: 'atString', type: 'time', sql: () => events.atString },
        wallClock: { name: 'wallClock', type: 'time', sql: events.wallClock },
        calendarDate: { name: 'calendarDate', type: 'time', sql: events.calendarDate },
        localAt: { name: 'localAt', type: 'time', sql: sql`${events.occurredAt}::timestamp` }
      },
      measures: {
        count: { name: 'count', type: 'count', sql: events.id },
        minimum: { name: 'minimum', type: 'min', sql: events.id },
        averageId: { name: 'averageId', type: 'avg', sql: events.id },
        distinctEvents: { name: 'distinctEvents', type: 'countDistinct', sql: events.id }
      }
    }))
    compiler.registerCube(defineCube('EventTenants', {
      sql: ctx => ({ from: tenants, where: eq(tenants.id, Number(ctx.securityContext.organisationId)) }),
      joins: {
        Events: { targetCube: 'Events', relationship: 'hasMany', on: [{ source: tenants.id, target: events.tenantId }] }
      },
      dimensions: { id: { name: 'id', type: 'number', primaryKey: true, sql: tenants.id } },
      measures: { count: { name: 'count', type: 'count', sql: tenants.id } }
    }))
    compiler.registerCube(defineCube('TenantVisits', {
      sql: ctx => ({ from: visits, where: eq(visits.tenant, Number(ctx.securityContext.organisationId)) }),
      joins: {
        Events: { targetCube: 'Events', relationship: 'belongsTo', on: [{ source: visits.tenant, target: events.tenantId }] }
      },
      dimensions: { id: { name: 'id', type: 'number', primaryKey: true, sql: visits.id } },
      measures: { count: { name: 'count', type: 'count', sql: visits.id } }
    }))
    for (const name of ['Visits', 'LinkedVisits', 'VisitsWithFees', 'ShiftedVisits']) {
      compiler.registerCube(defineCube(name, {
        sql: () => ({
          from: visits,
          where: sql`true`,
          joins: name === 'VisitsWithFees'
            ? [{ table: fees, type: 'inner', on: eq(visits.id, fees.visitId) }]
            : []
        }),
        joins: {
          Events: name === 'Visits'
            ? { targetCube: 'Events', relationship: 'belongsTo', on: [{ source: visits.eventId, target: events.id }] }
            : {
                targetCube: 'Events', relationship: 'belongsToMany', on: [],
                through: {
                  table: links,
                  sourceKey: [{ source: visits.id, target: links.visitId }],
                  targetKey: [{
                    source: links.eventId, target: events.id,
                    as: name === 'ShiftedVisits' ? (link, event) => sql`${link} + 1 = ${event}` : undefined
                  }]
                }
              }
        },
        dimensions: { id: { name: 'id', type: 'number', primaryKey: true, sql: visits.id } },
        measures: {
          count: { name: 'count', type: 'count', sql: visits.id },
          fees: { name: 'fees', type: 'sum', sql: name === 'VisitsWithFees' ? fees.amount : visits.fee }
        }
      }))
    }
    for (const name of ['Schedule', 'WallSchedule', 'DaySchedule']) {
      compiler.registerCube(defineCube(name, {
        sql: () => ({ from: schedule, where: sql`true` }),
        dimensions: { label: { name: 'label', type: 'string', sql: schedule.label } },
        measures: {
          amount: { name: 'amount', type: 'sum', sql: schedule.amount },
          minimum: { name: 'minimum', type: 'min', sql: schedule.amount },
          distinctAmount: { name: 'distinctAmount', type: 'sum', sql: sql`distinct ${schedule.amount}` },
          distinctCount: { name: 'distinctCount', type: 'count', sql: sql`distinct ${schedule.amount}` }
        }
      }))
    }

    await client`CREATE TEMP TABLE utc_bucket_events (
      id integer PRIMARY KEY, tenant_id integer NOT NULL, occurred_at timestamptz NOT NULL,
      at_string timestamptz, wall_clock timestamp, calendar_date date, user_id integer
    )`
    await client`INSERT INTO utc_bucket_events VALUES
      (1, 1, '2026-12-07 00:30:00+00', '2026-12-07 00:30:00+00', '2026-12-07 00:30:00', '2026-12-07'),
      (2, 1, '2026-12-20 23:30:00+00', NULL, NULL, NULL),
      (3, 1, '2026-12-06 23:30:00+00', NULL, NULL, NULL),
      (4, 2, '2026-12-07 00:30:00+00', NULL, NULL, NULL),
      (5, 3, '2026-12-07 08:00:00+00', NULL, '2026-12-07 08:00:00', '2026-12-07'),
      (6, 3, '2026-12-07 08:30:00+00', NULL, '2026-12-07 08:30:00', '2026-12-07'),
      (12, 6, '2026-12-07 09:10:00+00', NULL, '2026-12-07 09:10:00', NULL),
      (13, 6, '2026-12-07 09:30:00+00', NULL, '2026-12-07 09:30:00', NULL)`
    // The last hour of this UTC week falls after the US daylight-saving transition.
    await client`INSERT INTO utc_bucket_events (id, tenant_id, user_id, occurred_at) VALUES
      (7, 4, 1, '2026-03-02 00:30:00+00'),
      (8, 4, 2, '2026-03-08 23:30:00+00'),
      (9, 4, 1, '2026-03-09 00:30:00+00'),
      (10, 4, 3, '2026-03-09 00:00:00+00'),
      (11, 5, 4, '2026-03-05 12:00:00+00')`
    await client`CREATE TEMP TABLE utc_bucket_tenants (id integer PRIMARY KEY)`
    await client`INSERT INTO utc_bucket_tenants VALUES (3)`
    await client`CREATE TEMP TABLE utc_bucket_visits (
      id integer PRIMARY KEY, event_id integer NOT NULL, tenant integer NOT NULL, fee integer NOT NULL
    )`
    await client`INSERT INTO utc_bucket_visits VALUES (1, 5, 3, 1), (2, 6, 3, 2), (3, 12, 6, 5), (4, 13, 6, 7)`
    await client`CREATE TEMP TABLE utc_bucket_links (visit_id integer, event_id integer)`
    await client`INSERT INTO utc_bucket_links VALUES
      (1, 5), (1, 6), (2, 6),
      (3, 12), (3, 12), (3, 13), (4, 13)`
    await client`CREATE TEMP TABLE utc_bucket_fees (visit_id integer, amount integer)`
    await client`INSERT INTO utc_bucket_fees VALUES (1, 5), (1, 7)`
    await client`CREATE TEMP TABLE utc_bucket_schedule (
      occurred_at timestamptz PRIMARY KEY, wall_clock timestamp UNIQUE NOT NULL, amount integer NOT NULL, label text NOT NULL,
      calendar_date date GENERATED ALWAYS AS (wall_clock::date) STORED
    )`
    await client`INSERT INTO utc_bucket_schedule VALUES
      ('2026-12-07 08:00:00+00', '2026-12-07 08:00:00', 10, 'exact'),
      ('2026-12-07 08:30:00+00', '2026-12-07 08:30:00', 20, 'within hour'),
      ('2026-12-07 09:10:00+00', '2026-12-07 09:10:00', 10, 'first'),
      ('2026-12-07 09:30:00+00', '2026-12-07 09:30:00', 10, 'second')`
  })

  afterAll(async () => { await client?.end() })

  it.each([
    ['UTC', firstWeek],
    ['America/Los_Angeles', firstWeek],
    ['Pacific/Auckland', ['2026-12-14', '2026-12-20']]
  ] as const)('keeps the observed UTC week in raw and filled results in %s', async (zone, dates) => {
    await client`SELECT set_config('TimeZone', ${zone}, false)`
    const timeDimension = { dimension: 'Events.occurredAt', granularity: 'week' as const, dateRange: [...dates] }
    const query: SemanticQuery = { measures: ['Events.count'], timeDimensions: [timeDimension] }
    const expected = [{ 'Events.occurredAt': `${dates[0]}T00:00:00.000Z`, 'Events.count': 1 }]

    const raw = await compiler.execute(query, context)
    const chartRows = JSON.parse(JSON.stringify(raw.data))
    const api = await compiler.execute({
      ...query,
      timeDimensions: [{ ...timeDimension, fillMissingDates: true }]
    }, context)

    expect.soft(chartRows).toEqual(expected)
    expect.soft(JSON.parse(JSON.stringify(api.data))).toEqual(expected)
    expect(fillChartRows(chartRows, query, undefined)).toEqual(expected)
  })

  it.each([
    ['Events.atString', '2026-12-07'],
    ['Events.wallClock', '2026-12-07'],
    ['Events.calendarDate', '2026-12-07'],
    ['Events.localAt', '2026-12-06']
  ])('groups %s using its declared timestamp semantics', async (dimension, day) => {
    await client`SET TIME ZONE 'America/Los_Angeles'`
    const result = await compiler.execute({
      measures: ['Events.count'],
      timeDimensions: [{ dimension, granularity: 'day' }, { dimension: 'Events.occurredAt', dateRange: firstWeek }]
    }, context)

    expect(JSON.parse(JSON.stringify(result.data))).toEqual([
      { [dimension]: `${day}T00:00:00.000Z`, 'Events.count': 1 }
    ])
  })

  it.each(['UTC', 'America/Los_Angeles', 'Pacific/Auckland'])('keeps UTC cohort entry and return weeks in %s', async zone => {
    await client`SELECT set_config('TimeZone', ${zone}, false)`
    const query: SemanticQuery = {
      retention: {
        timeDimension: 'Events.occurredAt', bindingKey: 'Events.userId',
        dateRange: { start: '2026-03-02', end: '2026-03-08' },
        granularity: 'week', periods: 1, retentionType: 'classic'
      }
    }
    const tenant = { organisationId: 4 }
    const result = await compiler.execute(query, tenant)
    expect(result.data).toEqual([
      { period: 0, cohortSize: 2, retainedUsers: 2, retentionRate: 1 },
      { period: 1, cohortSize: 2, retainedUsers: 1, retentionRate: 0.5 }
    ])
    const { sql: querySql } = await compiler.dryRun(query, tenant)
    expect(querySql.match(/"occurred_at" >= /g)).toHaveLength(2)
    expect(querySql).toMatch(/"occurred_at" < /)
  })

  it.each([
    ['Events.atString', '2026-12-07', 1],
    ['Events.wallClock', '2026-12-07', 1],
    ['Events.calendarDate', '2026-12-07', 1],
    ['Events.localAt', '2026-12-06', 2]
  ] as const)('respects the calendar of %s for rolling retention', async (timeDimension, day, expected) => {
    await client`SET TIME ZONE 'America/Los_Angeles'`
    const result = await compiler.execute({
      retention: {
        timeDimension, bindingKey: 'Events.id',
        dateRange: { start: day, end: day },
        granularity: 'day', periods: 1, retentionType: 'rolling'
      }
    }, context)
    expect(result.data[0]).toMatchObject({ period: 0, cohortSize: expected, retainedUsers: expected })
  })

  it('uses the original timestamp for range predicates', async () => {
    const timeDimension = { dimension: 'Events.occurredAt', dateRange: firstWeek }
    const query: SemanticQuery = { measures: ['Events.count'], timeDimensions: [timeDimension] }
    const filtered = await compiler.execute(query, context)
    const granular = await compiler.dryRun({
      ...query,
      timeDimensions: [{ ...timeDimension, granularity: 'week' }]
    }, context)
    expect(filtered.data).toEqual([{ 'Events.count': 1 }])
    expect(granular.sql).toMatch(/"utc_bucket_events"\."occurred_at" >= \$\d+/)
    expect(granular.sql).toMatch(/"utc_bucket_events"\."occurred_at" <= \$\d+/)
  })

  it.each([
    ['Events.occurredAt', 'Schedule.label'],
    ['Events.wallClock', 'WallSchedule.label']
  ])('keeps the raw %s join key alongside its hourly bucket', async (dimension, label) => {
    await client`SET TIME ZONE 'America/Los_Angeles'`
    const query: SemanticQuery = {
      measures: ['EventTenants.count', 'Events.count'],
      dimensions: [label],
      order: { [label]: 'asc' },
      timeDimensions: [{ dimension, granularity: 'hour', fillMissingDates: false }]
    }
    const tenant = { organisationId: 3 }
    const { sql: querySql } = await compiler.dryRun(query, tenant)
    expect(querySql).toContain('"events_agg"')
    const result = await compiler.execute(query, tenant)
    expect(JSON.parse(JSON.stringify(result.data))).toMatchObject([
      { 'Events.count': 1, [dimension]: '2026-12-07T08:00:00.000Z', [label]: 'exact' },
      { 'Events.count': 1, [dimension]: '2026-12-07T08:00:00.000Z', [label]: 'within hour' }
    ])
  })

  describe.each([
    ['Visits', 1, 10],
    ['LinkedVisits', 2, 30]
  ] as const)('%s', (cube, eventsForFirstVisit, amountForFirstVisit) => {
    it.each([true, false])('joins two CTEs on the original time when hourly grouping is %s', async hourly => {
      const id = `${cube}.id`
      const result = await compiler.execute({
        measures: [`${cube}.count`, 'Events.count', 'WallSchedule.amount'],
        dimensions: [id],
        timeDimensions: hourly ? [{ dimension: 'Events.wallClock', granularity: 'hour' }] : [],
        order: { [id]: 'asc' }
      }, { organisationId: 3 })
      const bucket = hourly ? { 'Events.wallClock': '2026-12-07T08:00:00.000Z' } : {}
      expect(JSON.parse(JSON.stringify(result.data))).toEqual([
        { [id]: 1, [`${cube}.count`]: 1, 'Events.count': eventsForFirstVisit, 'WallSchedule.amount': amountForFirstVisit, ...bucket },
        { [id]: 2, [`${cube}.count`]: 1, 'Events.count': 1, 'WallSchedule.amount': 20, ...bucket }
      ])
    })
  })

  it('counts shared events and equal schedule amounts once despite repeated links', async () => {
    const measures = ['LinkedVisits.count', 'LinkedVisits.fees', 'Events.count', 'WallSchedule.amount']
    const totals = { 'LinkedVisits.count': 2, 'LinkedVisits.fees': 12, 'Events.count': 2, 'WallSchedule.amount': 20 }
    const tenant = { organisationId: 6 }
    const hourly = await compiler.execute({
      measures,
      timeDimensions: [{ dimension: 'Events.wallClock', granularity: 'hour' }]
    }, tenant)
    expect(JSON.parse(JSON.stringify(hourly.data))).toEqual([{ ...totals, 'Events.wallClock': '2026-12-07T09:00:00.000Z' }])
    const scalar = await compiler.execute({ measures }, tenant)
    expect(scalar.data).toEqual([totals])
  })

  it.each(['amount', 'minimum'])('refuses a custom link comparison when selecting schedule %s', field => {
    const result = compiler.validateQuery({
      measures: ['ShiftedVisits.count', 'Events.count', `WallSchedule.${field}`],
      dimensions: ['WallSchedule.label']
    }, { organisationId: 3 })
    expect(result.reasons).toMatchObject([{ code: 'server.errors.mixedAggregateGrain' }])
  })

  it('refuses to count three links as three visits when the event average cannot roll up', () => {
    const result = compiler.validateQuery({
      measures: ['LinkedVisits.count', 'Events.averageId', 'WallSchedule.minimum']
    }, { organisationId: 3 })
    expect(result.reasons).toMatchObject([{ code: 'server.errors.mixedAggregateGrain' }])
  })

  it('preserves both fee lines on a visit linked to two events', async () => {
    const result = await compiler.execute({
      measures: ['VisitsWithFees.fees', 'Events.count', 'WallSchedule.amount']
    }, { organisationId: 3 })
    expect(result.data).toEqual([{ 'VisitsWithFees.fees': 12, 'Events.count': 2, 'WallSchedule.amount': 30 }])
  })

  it.each([
    [3, '2026-12-07T08:00:00.000Z', 30],
    [6, '2026-12-07T09:00:00.000Z', 20]
  ] as const)('counts visits, events and schedules once when the join key is tenant %i', async (organisationId, hour, amount) => {
    const measures = ['TenantVisits.count', 'Events.count', 'WallSchedule.amount']
    const totals = { 'TenantVisits.count': 2, 'Events.count': 2, 'WallSchedule.amount': amount }
    const hourly = await compiler.execute({
      measures,
      timeDimensions: [{ dimension: 'Events.wallClock', granularity: 'hour' }]
    }, { organisationId })
    expect(JSON.parse(JSON.stringify(hourly.data))).toEqual([{ ...totals, 'Events.wallClock': hour }])
    const scalar = await compiler.execute({ measures }, { organisationId })
    expect(scalar.data).toEqual([totals])
  })

  it('adds the subtotals of different event IDs in one hour', async () => {
    const result = await compiler.execute({
      measures: ['Visits.count', 'Events.count', 'WallSchedule.amount'],
      timeDimensions: [{ dimension: 'Events.wallClock', granularity: 'hour' }]
    }, { organisationId: 3 })
    expect(JSON.parse(JSON.stringify(result.data))).toEqual([{
      'Events.wallClock': '2026-12-07T08:00:00.000Z', 'Visits.count': 2, 'Events.count': 2, 'WallSchedule.amount': 30
    }])
  })

  it('keeps a schedule label grouped by the raw time used for its join', async () => {
    const result = await compiler.execute({
      measures: ['Visits.count', 'Events.count', 'WallSchedule.amount'],
      dimensions: ['WallSchedule.label'], order: { 'WallSchedule.label': 'asc' }
    }, { organisationId: 3 })
    expect(result.data).toEqual([
      { 'WallSchedule.label': 'exact', 'Visits.count': 1, 'Events.count': 1, 'WallSchedule.amount': 10 },
      { 'WallSchedule.label': 'within hour', 'Visits.count': 1, 'Events.count': 1, 'WallSchedule.amount': 20 }
    ])
  })

  it('refuses an OR across visits and events that changes the visits for each schedule', async () => {
    const query = {
      measures: ['TenantVisits.count', 'Events.count', 'WallSchedule.amount'],
      dimensions: ['WallSchedule.label'], order: { 'WallSchedule.label': 'asc' as const }
    }
    const visit = { member: 'TenantVisits.id', operator: 'equals' as const, values: [1] }
    const event = { member: 'Events.id', operator: 'equals' as const, values: [6] }
    const tenant = { organisationId: 3 }
    const filters = [{ and: [{ or: [visit, event] }] }]
    await expect(compiler.execute({ ...query, filters }, tenant))
      .rejects.toMatchObject({ reasons: [{ code: 'server.errors.unsafeTimeJoin' }] })
    await expect(compiler.execute({
      measures: ['TenantVisits.count', 'Events.minimum', 'WallSchedule.minimum'],
      dimensions: ['Events.wallClock', 'WallSchedule.label'], filters
    }, tenant)).rejects.toMatchObject({ reasons: [{ code: 'server.errors.mixedAggregateGrain' }] })
    const result = await compiler.execute({
      ...query, filters: [{ or: [event, { ...event, values: [99] }] }]
    }, tenant)
    expect(result.data).toEqual([
      { 'WallSchedule.label': 'within hour', 'TenantVisits.count': 2, 'Events.count': 1, 'WallSchedule.amount': 20 }
    ])
  })

  it.each(['distinctAmount', 'distinctCount'])('refuses to add %s across equal amounts at two times', member => {
    const result = compiler.validateQuery({
      measures: ['Visits.count', 'Events.count', `WallSchedule.${member}`],
      timeDimensions: [{ dimension: 'Events.wallClock', granularity: 'hour' }]
    }, { organisationId: 6 })
    expect(result.reasons).toMatchObject([{ code: 'server.errors.mixedAggregateGrain' }])
  })

  it('distinguishes the event key from a tenant key shared by both events', async () => {
    const tenant = { organisationId: 3 }
    const layer = new SemanticLayerCompiler({ drizzle: drizzle(client, { casing: 'snake_case' }), engineType: 'postgres' })
    for (const name of ['Visits', 'DaySchedule']) layer.registerCube(compiler.getCube(name, tenant)!)
    const source = compiler.getCube('Events', tenant)!
    layer.registerCube({
      ...source,
      sql: ctx => ({
        ...source.sql(ctx), joins: [{ table: tenants, type: 'inner', on: eq(events.tenantId, tenants.id) }]
      }),
      measures: { ...source.measures, tenants: { name: 'tenants', type: 'countDistinct', sql: tenants.id } }
    })
    const query: SemanticQuery = {
      measures: ['Visits.count', 'Events.tenants', 'DaySchedule.amount'],
      timeDimensions: [{ dimension: 'Events.calendarDate', granularity: 'day' }]
    }
    expect(layer.validateQuery(query, tenant).reasons).toMatchObject([{ code: 'server.errors.mixedAggregateGrain' }])
    const control = await layer.execute({
      ...query, measures: ['Visits.count', 'Events.distinctEvents', 'DaySchedule.amount']
    }, tenant)
    expect(control.data).toMatchObject([{ 'Events.distinctEvents': 2 }])
  })

  it('requires every component of a linked visit key', () => {
    const lines = pgTable('visit_lines', {
      id: integer().notNull(), line: integer().notNull(), tenant: integer().notNull()
    }, table => [primaryKey({ columns: [table.id, table.line] })])
    const tenant = { organisationId: 3 }
    for (const complete of [false, true]) {
      const layer = new SemanticLayerCompiler({ drizzle: drizzle(client), engineType: 'postgres' })
      for (const name of ['Events', 'WallSchedule']) layer.registerCube(compiler.getCube(name, tenant)!)
      layer.registerCube(defineCube('Lines', {
        sql: ctx => ({ from: lines, where: eq(lines.tenant, Number(ctx.securityContext.organisationId)) }),
        dimensions: {
          id: { name: 'id', type: 'number', sql: lines.id, primaryKey: true },
          line: { name: 'line', type: 'number', sql: lines.line, primaryKey: complete }
        },
        measures: { count: { name: 'count', type: 'count', sql: lines.id } },
        joins: {
          Events: {
            targetCube: 'Events', relationship: 'belongsToMany', on: [],
            through: {
              table: links, sourceKey: [{ source: lines.id, target: links.visitId }],
              targetKey: [{ source: links.eventId, target: events.id }]
            }
          }
        }
      }))
      const query = { measures: ['Lines.count', 'Events.count', 'WallSchedule.amount'] }
      expect(layer.validateQuery(query, tenant).reasons).toMatchObject(complete ? [] : [{ code: 'server.errors.incompleteRecordKey' }])
    }
  })

  it('refuses an average that would collapse two event subtotals to their maximum', () => {
    const measures = ['Visits.count', 'Events.count', 'WallSchedule.amount']
    for (const query of [
      { measures: [...measures, 'Events.averageId'] },
      { measures, filters: [{ member: 'Events.averageId', operator: 'gt' as const, values: [1] }] }
    ]) {
      const result = compiler.validateQuery({
        ...query, timeDimensions: [{ dimension: 'Events.wallClock', granularity: 'hour' }]
      }, { organisationId: 3 })
      expect(result.reasons).toMatchObject([{ code: 'server.errors.mixedAggregateGrain' }])
    }
  })

  it('keeps distinct counts when a daily bucket preserves the DATE join key', async () => {
    const result = await compiler.execute({
      measures: ['TenantVisits.count', 'Events.distinctEvents', 'DaySchedule.amount'],
      timeDimensions: [{ dimension: 'Events.calendarDate', granularity: 'day' }]
    }, { organisationId: 3 })
    expect(JSON.parse(JSON.stringify(result.data))).toEqual([{
      'Events.calendarDate': '2026-12-07T00:00:00.000Z', 'TenantVisits.count': 2, 'Events.distinctEvents': 2, 'DaySchedule.amount': 50
    }])
  })

  it('refuses to sum distinct counts across times but allows grouping by event ID', async () => {
    const tenant = { organisationId: 3 }
    const measures = ['TenantVisits.count', 'Events.distinctEvents', 'WallSchedule.amount']
    expect(compiler.validateQuery({ measures }, tenant).reasons).toEqual([
      { code: 'server.errors.unsafeTimeJoin', members: ['Events.wallClock'] }
    ])
    const result = await compiler.execute({
      measures, dimensions: ['Events.id'], order: { 'Events.id': 'asc' }
    }, tenant)
    expect(result.data).toEqual([
      { 'Events.id': 5, 'TenantVisits.count': 2, 'Events.distinctEvents': 1, 'WallSchedule.amount': 10 },
      { 'Events.id': 6, 'TenantVisits.count': 2, 'Events.distinctEvents': 1, 'WallSchedule.amount': 20 }
    ])
  })

  it('preserves the CTE join key name under snake_case without a time bucket', async () => {
    const result = await compiler.execute({
      measures: ['EventTenants.count', 'Events.count'],
      dimensions: ['Schedule.label'],
      order: { 'Schedule.label': 'asc' }
    }, { organisationId: 3 })
    expect(result.data).toMatchObject([
      { 'Events.count': 1, 'Schedule.label': 'exact' },
      { 'Events.count': 1, 'Schedule.label': 'within hour' }
    ])
  })
})
