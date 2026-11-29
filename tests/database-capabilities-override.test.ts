/**
 * SemanticLayerCompiler `databaseCapabilities`: a Postgres-dialect engine without
 * LATERAL. No database: SQL is generated through a pg-proxy that is never called.
 */

import { describe, it, expect } from 'vitest'
import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/pg-proxy'
import { pgTable, integer, text, timestamp } from 'drizzle-orm/pg-core'
import { SemanticLayerCompiler } from '../src/server'
import type { DatabaseCapabilities } from '../src/server'
import { defineCube } from '../src/server/cube-utils'
import type { QueryContext, SemanticQuery } from '../src/server/types'

const events = pgTable('events', {
  id: integer('id').primaryKey(),
  orgId: text('org_id').notNull(),
  userId: integer('user_id').notNull(),
  name: text('name').notNull(),
  ts: timestamp('ts').notNull(),
})

const schema = { events }

const eventsCube = defineCube('Events', {
  sql: (ctx: QueryContext) => ({ from: events, where: eq(events.orgId, ctx.securityContext.orgId as string) }),
  measures: { count: { name: 'count', type: 'count', sql: events.id } },
  dimensions: {
    id: { name: 'id', type: 'number', sql: events.id, primaryKey: true },
    userId: { name: 'userId', type: 'number', sql: events.userId },
    name: { name: 'name', type: 'string', sql: events.name },
    ts: { name: 'ts', type: 'time', sql: events.ts },
  },
})

function flowQuery(joinStrategy?: 'auto' | 'lateral' | 'window'): SemanticQuery {
  return {
    flow: {
      bindingKey: 'Events.userId',
      timeDimension: 'Events.ts',
      eventDimension: 'Events.name',
      stepsBefore: 1,
      stepsAfter: 2,
      startingStep: { name: 'Start', filter: { member: 'Events.name', operator: 'equals', values: ['signup'] } },
      ...(joinStrategy ? { joinStrategy } : {}),
    },
  }
}

function compiler(databaseCapabilities?: Partial<DatabaseCapabilities>) {
  const db = drizzle(async () => { throw new Error('no database in this test') }, { schema })
  const layer = new SemanticLayerCompiler({ drizzle: db, schema, engineType: 'postgres', databaseCapabilities })
  layer.registerCube(eventsCube)
  return layer
}

const ctx = { orgId: 'org-1' }

describe('SemanticLayerCompiler databaseCapabilities', () => {
  it('postgres flow queries use LATERAL by default', async () => {
    const { sql } = await compiler().dryRunFlow(flowQuery(), ctx)
    expect(sql).toMatch(/lateral/i)
  })

  it('with LATERAL turned off, auto flow queries use the window strategy', async () => {
    const layer = compiler({ supportsLateralJoins: false, supportsLateralSubqueriesInCTE: false })
    const auto = await layer.dryRunFlow(flowQuery(), ctx)
    expect(auto.sql).not.toMatch(/lateral/i)
    const window = await layer.dryRunFlow(flowQuery('window'), ctx)
    expect(auto.sql).toBe(window.sql)
  })

  it('with LATERAL turned off, an explicit lateral strategy is rejected', async () => {
    const layer = compiler({ supportsLateralSubqueriesInCTE: false })
    await expect(layer.dryRunFlow(flowQuery('lateral'), ctx)).rejects.toThrow(/lateral/i)
  })
})
