import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { aliasedTable, eq, sql, type SQL } from 'drizzle-orm'
import { date, integer, pgTable, primaryKey, QueryBuilder, text, timestamp } from 'drizzle-orm/pg-core'
import { drizzle } from 'drizzle-orm/postgres-js'
import postgres from 'postgres'
import { fillChartRows } from '../src/client/utils/gapFilling'
import { defineCube, SemanticLayerCompiler } from '../src/server'
import type { BaseQueryDefinition, CubeJoin, Dimension, Filter, SemanticQuery } from '../src/server/types'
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
    id: integer('id').notNull(),
    eventId: integer('event_id').notNull(),
    tenant: integer('tenant').notNull(),
    fee: integer('fee').notNull(),
    code: integer('code')
  }, table => [primaryKey({ columns: [table.tenant, table.id] })])
  const links = pgTable('utc_bucket_links', {
    visitId: integer('visit_id'), eventId: integer('event_id'), tenant: integer('tenant')
  })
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
        DaySchedule: { targetCube: 'DaySchedule', relationship: 'belongsTo', on: [{ source: events.calendarDate, target: schedule.calendarDate }] },
        OptionalSchedule: { targetCube: 'OptionalSchedule', relationship: 'belongsTo', sqlJoinType: 'left', on: [{ source: events.wallClock, target: schedule.wallClock }] },
        TenantEvents: { targetCube: 'TenantEvents', relationship: 'hasMany', on: [{ source: events.userId, target: visits.id }] }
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
        distinctEvents: { name: 'distinctEvents', type: 'countDistinct', sql: events.id },
        position: { name: 'position', type: 'rowNumber', sql: events.id },
        eventRank: { name: 'eventRank', type: 'rank', windowConfig: { measure: 'distinctEvents' } }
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
    // Visit IDs repeat across tenants, so both columns identify one visit.
    const visitKey = {
      id: { name: 'id', type: 'number' as const, primaryKey: true, sql: visits.id },
      tenant: { name: 'tenant', type: 'number' as const, primaryKey: true, sql: visits.tenant }
    }
    compiler.registerCube(defineCube('TenantVisits', {
      sql: ctx => ({ from: visits, where: eq(visits.tenant, Number(ctx.securityContext.organisationId)) }),
      joins: {
        Events: { targetCube: 'Events', relationship: 'belongsTo', on: [{ source: visits.tenant, target: events.tenantId }] }
      },
      dimensions: visitKey,
      measures: { count: { name: 'count', type: 'count', sql: visits.id } }
    }))
    type LinkKeys = NonNullable<CubeJoin['through']>['sourceKey']
    const byVisitId: LinkKeys = [{ source: visits.id, target: links.visitId }]
    const byEventId: LinkKeys = [{ source: links.eventId, target: events.id }]
    const linkedEvents = (securitySql?: () => SQL, sourceKey = byVisitId, targetKey = byEventId, table = links): CubeJoin => ({
      targetCube: 'Events', relationship: 'belongsToMany', on: [],
      through: {
        table,
        sourceKey,
        targetKey,
        securitySql
      }
    })
    for (const name of ['Visits', 'LinkedVisits', 'VisitsWithFees']) {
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
            : linkedEvents()
        },
        dimensions: visitKey,
        measures: {
          count: { name: 'count', type: 'count', sql: visits.id },
          fees: { name: 'fees', type: 'sum', sql: name === 'VisitsWithFees' ? fees.amount : visits.fee }
        }
      }))
    }
    const feeLines = { table: fees, type: 'inner' as const, on: eq(visits.id, fees.visitId) }
    const attended = aliasedTable(links, 'attended')
    const line = { name: 'line', type: 'number' as const, sql: fees.amount }
    const variants: Record<string, {
      joins?: BaseQueryDefinition['joins'], where?: SQL, link?: CubeJoin, dimensions?: Record<string, Dimension>
    }> = {
      AllLinks: {
        dimensions: {
          ...visitKey,
          linked: { name: 'linked', type: 'number', sql: links.eventId },
          linkedEvent: { name: 'linkedEvent', type: 'number', sql: sql`(${new QueryBuilder().select({ id: events.id }).from(events).where(eq(events.id, links.eventId))})` }
        }
      },
      AliasedLinks: { link: linkedEvents(undefined, [{ source: visits.id, target: attended.visitId }], [{ source: attended.eventId, target: events.id }], attended) },
      OwnLinks: { link: linkedEvents(() => eq(links.tenant, 7)) },
      MatchingLinks: { link: linkedEvents(() => eq(links.tenant, visits.tenant)) },
      FullLinks: { link: { ...linkedEvents(() => eq(links.tenant, 7)), sqlJoinType: 'full' } },
      TenantEvents: { link: linkedEvents(undefined, byVisitId, [...byEventId, { source: links.tenant, target: events.tenantId }]) },
      TenantLinks: {
        where: sql`${visits.tenant} = 7 and ${fees.amount} > 0`,
        link: linkedEvents(undefined, [...byVisitId, { source: visits.tenant, target: links.tenant }])
      },
      CodeLinks: { link: linkedEvents(undefined, [{ source: visits.code, target: links.visitId }]) },
      BothLinks: { where: sql`${links.tenant} is null`, joins: [feeLines, { table: links, type: 'inner', on: eq(visits.id, links.visitId) }] },
      PositiveLinks: {
        where: sql`${visits.tenant} = ${3} and ${fees.amount} > 0`,
        joins: [feeLines, { table: links, type: 'inner', on: eq(visits.id, links.visitId) }]
      },
      JoiningLinks: { joins: [feeLines, { table: links, type: 'inner', on: eq(visits.id, links.visitId) }] },
      FeeFilter: { link: linkedEvents(() => eq(fees.amount, 5)) },
      LinkFilter: { where: sql`${links.tenant} is null` },
      FeeKey: { joins: [{ ...feeLines, type: 'left' }], dimensions: { ...visitKey, line: { ...line, primaryKey: true } } },
      AllFees: { joins: [{ ...feeLines, type: 'right' }], dimensions: { ...visitKey, line } }
    }
    for (const [name, { joins = [feeLines], where, link = linkedEvents(), dimensions = visitKey }] of Object.entries(variants)) {
      compiler.registerCube(defineCube(name, {
        sql: () => ({ from: visits, joins, where }),
        joins: { Events: link },
        dimensions,
        measures: {
          count: { name: 'count', type: 'count', sql: visits.id },
          fees: { name: 'fees', type: 'sum', sql: fees.amount },
          weighted: { name: 'weighted', type: 'sum', sql: sql`${fees.amount} * ${name === 'AliasedLinks' ? attended.eventId : links.eventId}` },
          weightedByName: { name: 'weightedByName', type: 'sum', sql: sql`${fees.amount} * UTC_BUCKET_LINKS.event_id` },
          weightedById: { name: 'weightedById', type: 'sum', sql: sql`${fees.amount} * ${sql.identifier('utc_bucket_links')}.event_id` }
        }
      }))
    }
    for (const name of ['Schedule', 'WallSchedule', 'DaySchedule', 'OptionalSchedule']) {
      compiler.registerCube(defineCube(name, {
        sql: () => ({ from: schedule, where: sql`true` }),
        dimensions: { label: { name: 'label', type: 'string', sql: schedule.label } },
        measures: { amount: { name: 'amount', type: 'sum', sql: schedule.amount } }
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
      (13, 6, '2026-12-07 09:30:00+00', NULL, '2026-12-07 09:30:00', NULL),
      (14, 7, '2026-12-07 10:00:00+00', NULL, '2026-12-07 10:00:00', NULL)`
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
      id integer, event_id integer NOT NULL, tenant integer, fee integer NOT NULL, code integer, PRIMARY KEY (tenant, id)
    )`
    await client`INSERT INTO utc_bucket_visits VALUES (1, 5, 3, 1), (2, 6, 3, 2), (3, 12, 6, 5), (4, 13, 6, 7),
      (5, 14, 7, 0), (6, 14, 7, 0), (7, 14, 7, 0), (7, 14, 8, 0)`
    await client`CREATE TEMP TABLE utc_bucket_links (visit_id integer, event_id integer, tenant integer)`
    await client`INSERT INTO utc_bucket_links VALUES
      (1, 5), (1, 6), (2, 6),
      (3, 12), (3, 12), (3, 13), (4, 13)`
    // Tenant 7's visit 5 repeats its link, visit 6 has only tenant 8's link and visit 7 has none.
    // Tenant 8 has its own visit 7, with a link.
    await client`INSERT INTO utc_bucket_links VALUES (5, 14, 7), (5, 14, 7), (6, 14, 8), (7, 14, 8)`
    await client`CREATE TEMP TABLE utc_bucket_fees (visit_id integer, amount integer)`
    await client`INSERT INTO utc_bucket_fees VALUES
      (1, 5), (1, 7), (3, 5), (3, 7), (4, 4), (4, 4),
      (5, 5), (5, 8), (6, 100), (7, 1000), (99, 3)`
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

  it('joins each event to its schedule before combining times for the tenant', async () => {
    const tenant = { organisationId: 3 }
    const measures = ['EventTenants.count', 'Events.count', 'WallSchedule.amount']
    const totals = { 'EventTenants.id': 3, 'EventTenants.count': 1, 'Events.count': 2, 'WallSchedule.amount': 30 }
    const dimension = 'Events.wallClock'
    const dimensions = ['EventTenants.id']
    const raw = await compiler.execute({ measures, dimensions: [...dimensions, dimension], order: { [dimension]: 'asc' } }, tenant)
    expect(raw.data).toEqual([
      { ...totals, [dimension]: '2026-12-07 08:00:00', 'Events.count': 1, 'WallSchedule.amount': 10 },
      { ...totals, [dimension]: '2026-12-07 08:30:00', 'Events.count': 1, 'WallSchedule.amount': 20 }
    ])
    const hourly = await compiler.execute({ measures, dimensions, timeDimensions: [{ dimension, granularity: 'hour' }] }, tenant)
    expect(JSON.parse(JSON.stringify(hourly.data))).toEqual([{ ...totals, [dimension]: '2026-12-07T08:00:00.000Z' }])
    expect((await compiler.execute({ measures, dimensions }, tenant)).data).toEqual([totals])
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

  it('preserves both fee lines on a visit linked to two events', async () => {
    const result = await compiler.execute({
      measures: ['VisitsWithFees.fees', 'Events.count', 'WallSchedule.amount']
    }, { organisationId: 3 })
    expect(result.data).toEqual([{ 'VisitsWithFees.fees': 12, 'Events.count': 2, 'WallSchedule.amount': 30 }])
  })

  it.each(['VisitsWithFees', 'JoiningLinks', 'BothLinks'])('adds every fee line once despite repeated links in %s', async cube => {
    const measures = [`${cube}.count`, `${cube}.fees`, 'Events.count', 'WallSchedule.amount']
    // The two lines of 4 are genuine fees. The two copies of (3, 12) describe the same link.
    const totals = { [`${cube}.count`]: 4, [`${cube}.fees`]: 20, 'Events.count': 2, 'WallSchedule.amount': 20 }
    const tenant = { organisationId: 6 }
    const hourly = await compiler.execute({
      measures,
      timeDimensions: [{ dimension: 'Events.wallClock', granularity: 'hour' }]
    }, tenant)
    expect(JSON.parse(JSON.stringify(hourly.data))).toEqual([{ ...totals, 'Events.wallClock': '2026-12-07T09:00:00.000Z' }])
    const scalar = await compiler.execute({ measures }, tenant)
    expect(scalar.data).toEqual([totals])
  })

  it.each(['AllLinks', 'JoiningLinks', 'PositiveLinks', 'LinkFilter', 'BothLinks', 'AliasedLinks'])('uses the event in one measure without repeating plain fees in %s', async cube => {
    const measures = [`${cube}.fees`, `${cube}.weighted`, 'Events.count', 'WallSchedule.amount']
    const result = await compiler.execute({ measures }, { organisationId: 3 })
    expect(result.data).toEqual([{
      [`${cube}.fees`]: 12, [`${cube}.weighted`]: 12 * (5 + 6), 'Events.count': 2, 'WallSchedule.amount': 30
    }])
  })

  it.each([
    ['one tenant', 'OwnLinks.fees', 13],
    ['the tenant of the visit', 'MatchingLinks.fees', 1013]
  ])('leaves out visits without a link when the security filter allows %s', async (_, fees, total) => {
    const result = await compiler.execute({
      measures: [fees, 'Events.count', 'OptionalSchedule.amount']
    }, { organisationId: 7 })
    expect(result.data).toEqual([{ [fees]: total, 'Events.count': 1, 'OptionalSchedule.amount': null }])
  })

  it('applies an or filter across visits and events linked by a composite key', async () => {
    const result = await compiler.execute({
      measures: ['TenantEvents.fees', 'Events.count', 'OptionalSchedule.amount'],
      dimensions: ['TenantEvents.id'],
      filters: [{ or: [
        { member: 'TenantEvents.id', operator: 'equals', values: [6] },
        { member: 'Events.id', operator: 'equals', values: [14] }
      ] }],
      order: { 'TenantEvents.id': 'asc' }
    }, { organisationId: 7 })
    expect(result.data).toEqual([
      { 'TenantEvents.id': 5, 'TenantEvents.fees': 13, 'Events.count': 1, 'OptionalSchedule.amount': null },
      { 'TenantEvents.id': 6, 'TenantEvents.fees': 100, 'Events.count': 0, 'OptionalSchedule.amount': null }
    ])
  })

  it('gives a visit none of the links of another tenant\'s visit with the same ID', async () => {
    const query: SemanticQuery = {
      measures: ['TenantLinks.fees', 'Events.count', 'OptionalSchedule.amount'],
      dimensions: ['Events.id'],
      order: { 'Events.id': 'asc' }
    }
    const result = await compiler.execute(query, { organisationId: 7 })
    expect(result.data).toEqual([
      { 'Events.id': null, 'TenantLinks.fees': 1100, 'Events.count': 0, 'OptionalSchedule.amount': null },
      { 'Events.id': 14, 'TenantLinks.fees': 13, 'Events.count': 1, 'OptionalSchedule.amount': null }
    ])
    // Removing the other tenant's visit and link cannot change the matched or unmatched total.
    await client`BEGIN`
    try {
      await client`DELETE FROM utc_bucket_visits WHERE tenant = 8 AND id = 7`
      await client`DELETE FROM utc_bucket_links WHERE tenant = 8 AND visit_id = 7`
      expect((await compiler.execute(query, { organisationId: 7 })).data).toEqual(result.data)
    } finally {
      await client`ROLLBACK`
    }
  })

  it.each([
    ['a visit whose linked events are all left out', { member: 'AllLinks.id', operator: 'equals', values: [1] }, 12],
    ['a visit without a link code', { member: 'CodeLinks.id', operator: 'equals', values: [5] }, 13],
    ['a visit whose link a full join filters out', { member: 'FullLinks.id', operator: 'equals', values: [6] }, 100],
    ['a fee line without a visit', { member: 'AllFees.line', operator: 'equals', values: [3] }, 3]
  ] as [string, Filter & { member: string }, number][])('adds the fees once for %s', async (_, filter, total) => {
    const fees = `${filter.member.split('.')[0]}.fees`
    const result = await compiler.execute({
      measures: [fees, 'Events.count', 'OptionalSchedule.amount'],
      filters: [filter]
    }, { organisationId: 7 })
    expect(result.data).toEqual([{ [fees]: total, 'Events.count': 0, 'OptionalSchedule.amount': null }])
  })

  it.each([
    ['the visit cube joins the links itself', 'JoiningLinks.fees', 12, 12],
    ['the link filter reads a fee line', 'FeeFilter.fees', 5, 5],
    ['the primary key includes a fee line that a visit can lack', 'FeeKey.count', 2, 3],
    ['the cube filter reads the link', 'LinkFilter.fees', 12, 12],
    ['a query filter reads the link', 'AllLinks.fees', 12, 12, [{ member: 'AllLinks.linked', operator: 'set', values: [] }]],
    ['a query filter reads the link in a nested query', 'AllLinks.fees', 12, 12, [{ member: 'AllLinks.linkedEvent', operator: 'set', values: [] }]],
    ['a measure reads the link', 'AllLinks.weighted', 60, 72],
    ['a measure names the link table in text', 'AllLinks.weightedByName', 60, 72],
    ['a measure names the link table by identifier', 'AllLinks.weightedById', 60, 72]
  ] as [string, string, number, number, Filter[]?][])('keeps each event total when %s', async (_, measure, first, second, filters) => {
    const result = await compiler.execute({
      measures: [measure, 'Events.count', 'WallSchedule.amount'],
      dimensions: ['Events.id'],
      filters,
      order: { 'Events.id': 'asc' }
    }, { organisationId: 3 })
    expect(result.data).toEqual([
      { 'Events.id': 5, [measure]: first, 'Events.count': 1, 'WallSchedule.amount': 10 },
      { 'Events.id': 6, [measure]: second, 'Events.count': 1, 'WallSchedule.amount': 20 }
    ])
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

  it('keeps distinct counts when a daily bucket preserves the DATE join key', async () => {
    const result = await compiler.execute({
      measures: ['TenantVisits.count', 'Events.distinctEvents', 'DaySchedule.amount'],
      timeDimensions: [{ dimension: 'Events.calendarDate', granularity: 'day' }]
    }, { organisationId: 3 })
    expect(JSON.parse(JSON.stringify(result.data))).toEqual([{
      'Events.calendarDate': '2026-12-07T00:00:00.000Z', 'TenantVisits.count': 2, 'Events.distinctEvents': 2, 'DaySchedule.amount': 50
    }])
  })

  it('counts distinct events once across times and for each event ID', async () => {
    const tenant = { organisationId: 3 }
    const measures = ['TenantVisits.count', 'Events.distinctEvents', 'WallSchedule.amount']
    expect((await compiler.execute({ measures }, tenant)).data).toEqual([
      { 'TenantVisits.count': 2, 'Events.distinctEvents': 2, 'WallSchedule.amount': 30 }
    ])
    const result = await compiler.execute({
      measures, dimensions: ['Events.id'], order: { 'Events.id': 'asc' }
    }, tenant)
    expect(result.data).toEqual([
      { 'Events.id': 5, 'TenantVisits.count': 2, 'Events.distinctEvents': 1, 'WallSchedule.amount': 10 },
      { 'Events.id': 6, 'TenantVisits.count': 2, 'Events.distinctEvents': 1, 'WallSchedule.amount': 20 }
    ])
  })

  it('rejects unsafe time joins for row windows and window filters before producing repeated totals', () => {
    const tenant = { organisationId: 3 }
    const measures = ['TenantVisits.count', 'Events.distinctEvents', 'WallSchedule.amount']
    const unsafe = [{ code: 'server.errors.unsafeTimeJoin', members: ['Events.wallClock'] }]
    expect(compiler.validateQuery({ measures: [...measures, 'Events.position'] }, tenant).reasons).toEqual(unsafe)
    expect(compiler.validateQuery({
      measures, filters: [{ member: 'Events.eventRank', operator: 'gt', values: [0] }]
    }, tenant).reasons).toEqual(unsafe)
    expect(compiler.validateQuery({ measures, ungrouped: true }, tenant).reasons).toContainEqual({
      code: 'server.validation.query.ungroupedIncompatibleMeasureType', members: ['Events.distinctEvents']
    })
  })

  it('ranks distinct counts after regrouping a time join', async () => {
    const measures = ['TenantVisits.count', 'Events.distinctEvents', 'WallSchedule.amount', 'Events.eventRank']
    const result = await compiler.execute({ measures }, { organisationId: 3 })
    expect(result.data).toEqual([
      { 'TenantVisits.count': 2, 'Events.distinctEvents': 2, 'WallSchedule.amount': 30, 'Events.eventRank': 1 }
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
