import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { eq, sql } from 'drizzle-orm'
import { date, integer, pgTable, text, timestamp } from 'drizzle-orm/pg-core'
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
    tenant: integer('tenant').notNull(),
    occurredAt: timestamp({ withTimezone: true }).notNull(),
    atString: timestamp('at_string', { withTimezone: true, mode: 'string' }).notNull(),
    wallClock: timestamp('wall_clock').notNull(),
    calendarDate: date('calendar_date').notNull()
  })
  const tenants = pgTable('utc_bucket_tenants', { id: integer('id').primaryKey() })
  const schedule = pgTable('utc_bucket_schedule', {
    occurredAt: timestamp({ withTimezone: true }).primaryKey(),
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
      sql: ctx => ({ from: events, where: eq(events.tenant, Number(ctx.securityContext.organisationId)) }),
      joins: {
        Schedule: { targetCube: 'Schedule', relationship: 'belongsTo', on: [{ source: events.occurredAt, target: schedule.occurredAt }] }
      },
      dimensions: {
        id: { name: 'id', type: 'number', primaryKey: true, sql: events.id },
        userId: { name: 'userId', type: 'number', sql: events.userId },
        occurredAt: { name: 'occurredAt', type: 'time', sql: events.occurredAt },
        atString: { name: 'atString', type: 'time', sql: () => events.atString },
        wallClock: { name: 'wallClock', type: 'time', sql: events.wallClock },
        calendarDate: { name: 'calendarDate', type: 'time', sql: events.calendarDate },
        localAt: { name: 'localAt', type: 'time', sql: sql`${events.occurredAt}::timestamp` }
      },
      measures: { count: { name: 'count', type: 'count', sql: events.id } }
    }))
    compiler.registerCube(defineCube('EventTenants', {
      sql: ctx => ({ from: tenants, where: eq(tenants.id, Number(ctx.securityContext.organisationId)) }),
      joins: {
        Events: { targetCube: 'Events', relationship: 'hasMany', on: [{ source: tenants.id, target: events.tenant }] }
      },
      dimensions: { id: { name: 'id', type: 'number', primaryKey: true, sql: tenants.id } },
      measures: { count: { name: 'count', type: 'count', sql: tenants.id } }
    }))
    compiler.registerCube(defineCube('Schedule', {
      sql: () => ({ from: schedule, where: sql`true` }),
      dimensions: { label: { name: 'label', type: 'string', sql: schedule.label } },
      measures: {}
    }))

    await client`CREATE TEMP TABLE utc_bucket_events (
      id integer PRIMARY KEY, tenant integer NOT NULL, occurred_at timestamptz NOT NULL,
      at_string timestamptz, wall_clock timestamp, calendar_date date, user_id integer
    )`
    await client`INSERT INTO utc_bucket_events VALUES
      (1, 1, '2026-12-07 00:30:00+00', '2026-12-07 00:30:00+00', '2026-12-07 00:30:00', '2026-12-07'),
      (2, 1, '2026-12-20 23:30:00+00', NULL, NULL, NULL),
      (3, 1, '2026-12-06 23:30:00+00', NULL, NULL, NULL),
      (4, 2, '2026-12-07 00:30:00+00', NULL, NULL, NULL),
      (5, 3, '2026-12-07 08:00:00+00', NULL, NULL, NULL),
      (6, 3, '2026-12-07 08:30:00+00', NULL, NULL, NULL)`
    // The last hour of this UTC week falls after the US daylight-saving transition.
    await client`INSERT INTO utc_bucket_events (id, tenant, user_id, occurred_at) VALUES
      (7, 4, 1, '2026-03-02 00:30:00+00'),
      (8, 4, 2, '2026-03-08 23:30:00+00'),
      (9, 4, 1, '2026-03-09 00:30:00+00'),
      (10, 4, 3, '2026-03-09 00:00:00+00'),
      (11, 5, 4, '2026-03-05 12:00:00+00')`
    await client`CREATE TEMP TABLE utc_bucket_tenants (id integer PRIMARY KEY)`
    await client`INSERT INTO utc_bucket_tenants VALUES (3)`
    await client`CREATE TEMP TABLE utc_bucket_schedule (occurred_at timestamptz PRIMARY KEY, label text NOT NULL)`
    await client`INSERT INTO utc_bucket_schedule VALUES
      ('2026-12-07 08:00:00+00', 'exact'), ('2026-12-07 08:30:00+00', 'within hour')`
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

  it('keeps the timestamp join key when the CTE also projects a bucket for that member', async () => {
    await client`SET TIME ZONE 'America/Los_Angeles'`
    const query: SemanticQuery = {
      measures: ['EventTenants.count', 'Events.count'],
      dimensions: ['Schedule.label'],
      order: { 'Schedule.label': 'asc' },
      timeDimensions: [{ dimension: 'Events.occurredAt', granularity: 'hour', fillMissingDates: false }]
    }
    const tenant = { organisationId: 3 }
    const { sql: querySql } = await compiler.dryRun(query, tenant)
    expect(querySql).toContain('"events_agg"')
    const result = await compiler.execute(query, tenant)
    expect(JSON.parse(JSON.stringify(result.data))).toMatchObject([
      { 'Events.count': 1, 'Events.occurredAt': '2026-12-07T08:00:00.000Z', 'Schedule.label': 'exact' },
      { 'Events.count': 1, 'Events.occurredAt': '2026-12-07T08:00:00.000Z', 'Schedule.label': 'within hour' }
    ])
  })
})
