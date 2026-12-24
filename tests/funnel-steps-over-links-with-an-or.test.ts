/**
 * A funnel step that filters by another cube, over a link whose own comparison (`as`) is an "or": a call belongs to its agent or to a second one. The
 * link has a second pair of keys, the tenant or the office, which holds for both halves: (agent or second) and same tenant.
 *
 *   person   day 1, asks           day 2, buys          day 3, gets care
 *   10       Ann                   Bea, Cy as second    Ann
 *   11       Bea, Ann as second    Zed                  Bea, Zed as second
 *   12       Zed                   nobody               Cy
 *   13       Cy, in office 2       only Zed as second   Zed
 *
 * Ann and Bea work in office 1, Cy in office 2, and Zed in office 1 of tenant 2. The other calls are in office 1. Person 20 calls Zed on all three days
 * and belongs to tenant 2. Tenant 1 asks, and the calls always have an access rule. All counts are by hand from this table: a person reaches a step with
 * a call that fits it, later than the first call that fits the step before.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { eq, or, sql, type AnyColumn, type SQL } from 'drizzle-orm'
import { integer, pgTable, timestamp, varchar } from 'drizzle-orm/pg-core'
import { defineCube } from '../src/server/cube-utils'
import { QueryExecutor } from '../src/server/executor'
import type { Cube, Filter } from '../src/server/types'
import { openOwnTables, ownTablesEngine, type OwnTables } from './helpers/own-tables'

const engine = ownTablesEngine()

const agents = pgTable('fo_agents', { id: integer('id'), org: integer('org'), office: integer('office'), name: varchar('name', { length: 5 }), since: timestamp('since') })
const calls = pgTable('fo_calls', {
  id: integer('id'), org: integer('org'), office: integer('office'), person: integer('person'), kind: varchar('kind', { length: 5 }),
  agentId: integer('agent_id'), secondId: integer('second_id'), at: timestamp('happened_at')
})

/** How the author writes "a = b or a = c" */
const WRITTEN = {
  'without parentheses': (a: AnyColumn, b: AnyColumn, c: AnyColumn): SQL => sql`${a} = ${b} or ${a} = ${c}`,
  'with or()': (a: AnyColumn, b: AnyColumn, c: AnyColumn): SQL => or(eq(a, b), eq(a, c))!,
  'with a comment at the end': (a: AnyColumn, b: AnyColumn, c: AnyColumn): SQL => sql`${a} = ${b} or ${a} = ${c} -- either agent`
}
type Written = keyof typeof WRITTEN
/** Where the link stands, its second pair of keys, and whether the agents have an access rule. */
const DECLARED = ['on the calls', 'on the agents'] as const
type Link = { key: 'org' | 'office'; rule: boolean }

function cubes(written: Written, declared: typeof DECLARED[number], { key, rule }: Link): Map<string, Cube> {
  const either = WRITTEN[written]
  return new Map([
    defineCube('Calls', {
      sql: ({ securityContext }) => ({ from: calls, where: eq(calls.org, Number(securityContext.org)) }), measures: {},
      joins: declared === 'on the calls' ? { Agents: { targetCube: 'Agents', relationship: 'belongsTo', on: [{ source: calls.agentId, target: agents.id, as: (a, b) => either(b, a, calls.secondId) }, { source: calls[key], target: agents[key] }] } } : {},
      dimensions: {
        id: { name: 'id', type: 'number', sql: calls.id, primaryKey: true }, person: { name: 'person', type: 'number', sql: calls.person },
        kind: { name: 'kind', type: 'string', sql: calls.kind }, at: { name: 'at', type: 'time', sql: calls.at }
      }
    }),
    defineCube('Agents', {
      sql: ({ securityContext }) => ({ from: agents, ...(rule && { where: eq(agents.org, Number(securityContext.org)) }) }), measures: {},
      joins: declared === 'on the agents' ? { Calls: { targetCube: 'Calls', relationship: 'hasMany', on: [{ source: agents.id, target: calls.agentId, as: (a, b) => either(a, b, calls.secondId) }, { source: agents[key], target: calls[key] }] } } : {},
      dimensions: { id: { name: 'id', type: 'number', sql: agents.id, primaryKey: true }, name: { name: 'name', type: 'string', sql: agents.name }, since: { name: 'since', type: 'time', sql: agents.since } }
    })
  ].map(cube => [cube.name, cube]))
}

const kind = (value: string): Filter => ({ member: 'Calls.kind', operator: 'equals', values: [value] })
const agent = (name: string): Filter => ({ member: 'Agents.name', operator: 'equals', values: [name] })
const NO_AGENT: Filter = { member: 'Agents.name', operator: 'notSet', values: [] }, AN_AGENT: Filter = { member: 'Agents.name', operator: 'set', values: [] }
const byTenant: Link = { key: 'org', rule: false }, byTenantWithRule: Link = { key: 'org', rule: true }, byOffice: Link = { key: 'office', rule: true }

const FUNNELS: [string, Link, Filter[][], number[]][] = [
  ['who reached Ann first', byTenant, [[agent('Ann')], [kind('buy')]], [2, 2]],
  ['who reached the agent of another tenant first', byTenant, [[agent('Zed')], [kind('care')]], [0, 0]],
  ['who reached the agent of another tenant after asking', byTenant, [[kind('ask')], [agent('Zed')]], [4, 0]],
  ['who reached the agent of another tenant in the third step', byTenant, [[kind('ask')], [kind('buy')], [agent('Zed')]], [4, 4, 0]],
  ['who reached Cy after asking', byTenant, [[kind('ask')], [agent('Cy')]], [4, 2]],
  ['who bought without an agent', byTenant, [[kind('ask')], [kind('buy'), NO_AGENT]], [4, 3]],
  ['who asked an agent and then got care from one', byTenant, [[kind('ask'), AN_AGENT], [kind('care'), AN_AGENT]], [3, 2]],
  ['who reached the agent of another tenant first, with an access rule on the agents', byTenantWithRule, [[agent('Zed')], [kind('care')]], [0, 0]],
  ['who reached the agent of another tenant after asking, with an access rule on the agents', byTenantWithRule, [[kind('ask')], [agent('Zed')]], [4, 0]],
  ['who reached an agent of the same office first', byOffice, [[agent('Cy')], [kind('care')]], [1, 1]],
  ['who reached an agent of the same office after asking', byOffice, [[kind('ask')], [agent('Cy')]], [4, 0]]
]

describe.skipIf(engine === undefined)('A funnel step over a link with an "or" of its own', () => {
  let own: OwnTables

  beforeAll(async () => {
    // SQLite keeps a time as seconds
    const time = engine === 'sqlite' ? 'INTEGER' : engine === 'mysql' ? 'DATETIME' : 'TIMESTAMP'
    const day = (n: number) => engine === 'sqlite' ? Date.UTC(2026, 0, n) / 1000 : `'2026-01-0${n} 00:00:00'`
    const call = (id: number, org: number, office: number, person: number, what: string, first: number | null, second: number | null, d: number) =>
      `(${id}, ${org}, ${office}, ${person}, '${what}', ${first ?? 'NULL'}, ${second ?? 'NULL'}, ${day(d)})`
    own = await openOwnTables(['fo_agents', 'fo_calls'], [
      `CREATE TABLE fo_agents (id INTEGER, org INTEGER, office INTEGER, name VARCHAR(5), since ${time})`,
      `CREATE TABLE fo_calls (id INTEGER, org INTEGER, office INTEGER, person INTEGER, kind VARCHAR(5), agent_id INTEGER, second_id INTEGER, happened_at ${time})`,
      `INSERT INTO fo_agents VALUES (1, 1, 1, 'Ann', ${day(1)}), (2, 1, 1, 'Bea', ${day(1)}), (3, 1, 2, 'Cy', ${day(1)}), (9, 2, 1, 'Zed', ${day(1)})`,
      `INSERT INTO fo_calls VALUES ${[
        call(1, 1, 1, 10, 'ask', 1, null, 1), call(2, 1, 1, 10, 'buy', 2, 3, 2), call(3, 1, 1, 10, 'care', 1, null, 3),
        call(4, 1, 1, 11, 'ask', 2, 1, 1), call(5, 1, 1, 11, 'buy', 9, null, 2), call(6, 1, 1, 11, 'care', 2, 9, 3),
        call(7, 1, 1, 12, 'ask', 9, null, 1), call(8, 1, 1, 12, 'buy', null, null, 2), call(9, 1, 1, 12, 'care', 3, null, 3),
        call(10, 1, 2, 13, 'ask', 3, null, 1), call(11, 1, 1, 13, 'buy', null, 9, 2), call(12, 1, 1, 13, 'care', 9, null, 3),
        call(13, 2, 1, 20, 'ask', 9, null, 1), call(14, 2, 1, 20, 'buy', 9, null, 2), call(15, 2, 1, 20, 'care', 9, null, 3)
      ].join(', ')}`
    ])
  })
  afterAll(async () => { await own?.close() })

  const counts = async (registered: Map<string, Cube>, bindingKey: string, timeDimension: string, steps: Filter[][]) => {
    const funnel = { bindingKey, timeDimension, steps: steps.map((filter, i) => ({ name: `Step ${i + 1}`, filter })) }
    return (await new QueryExecutor(own.executor).execute(registered, { funnel }, { org: 1 })).data.map(row => Number(row.count))
  }

  describe.each(Object.keys(WRITTEN) as Written[])('%s', written => {
    // The second direction only turns the keys around, so one way of writing covers it
    describe.each(DECLARED.slice(0, written === 'without parentheses' ? 2 : 1))('the link %s', declared => {
      for (const [name, link, steps, expected] of FUNNELS) {
        it(`counts the people ${name}`, async () => {
          expect(await counts(cubes(written, declared, link), 'Calls.person', 'Calls.at', steps)).toEqual(expected)
        })
      }

      // Every agent has one start date, so none reaches a second step. Zed takes care of person 13, who isn't of Zed's tenant
      it('counts the agents who gave care', async () => {
        expect(await counts(cubes(written, declared, byTenant), 'Agents.id', 'Agents.since', [[kind('care')], [kind('care')]])).toEqual([3, 0])
      })
    })
  })
})
