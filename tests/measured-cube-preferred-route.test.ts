import { describe, expect, it } from 'vitest'
import Database from 'better-sqlite3'
import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { SemanticLayerCompiler } from '../src/server/compiler'
import { defineCube } from '../src/server/cube-utils'
import type { Cube, Filter } from '../src/server/types'

const parties = sqliteTable('parties', { id: integer('id').primaryKey(), name: text('name').notNull() })
const documents = sqliteTable('documents', { id: integer('id').primaryKey(), partyId: integer('party_id').notNull() })
const requests = sqliteTable('requests', { id: integer('id').primaryKey(), partyId: integer('party_id').notNull(), status: text('status').notNull() })
const checks = sqliteTable('checks', { id: integer('id').primaryKey(), requestId: integer('request_id').notNull(), result: text('result').notNull() })
const assignments = sqliteTable('assignments', {
  id: integer('id').primaryKey(),
  documentId: integer('document_id').notNull(),
  requestId: integer('request_id').notNull(),
  partyId: integer('party_id').notNull(),
  kind: text('kind').notNull()
})

/**
 * One party with two documents and three requests, two of them compliant. Document 1 is
 * assigned to a compliant request and document 2 to the pending one. Documents names its route to Requests through
 * Assignments; Requests also belongs to the party. With `partyKeyJoin`, Documents also joins
 * Assignments on the party key, and Requests reaches the party only through Assignments.
 */
function layerFor(options: { comparator?: boolean; partyAssignments?: boolean; partyKeyJoin?: boolean } = {}) {
  const client = new Database(':memory:')
  client.exec(`
    CREATE TABLE parties (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE documents (id INTEGER PRIMARY KEY, party_id INTEGER NOT NULL);
    CREATE TABLE requests (id INTEGER PRIMARY KEY, party_id INTEGER NOT NULL, status TEXT NOT NULL);
    CREATE TABLE assignments (id INTEGER PRIMARY KEY, document_id INTEGER NOT NULL, request_id INTEGER NOT NULL, party_id INTEGER NOT NULL, kind TEXT NOT NULL);
    CREATE TABLE checks (id INTEGER PRIMARY KEY, request_id INTEGER NOT NULL, result TEXT NOT NULL);
    INSERT INTO parties VALUES (1, 'North');
    INSERT INTO documents VALUES (1, 1), (2, 1);
    INSERT INTO requests VALUES (10, 1, 'compliant'), (11, 1, 'compliant'), (12, 1, 'pending');
    INSERT INTO assignments VALUES (100, 1, 10, 1, 'main'), (101, 2, 12, 1, 'other');
    INSERT INTO checks VALUES (1000, 10, 'failed'), (1001, 11, 'passed');
  `)
  const party: Cube = defineCube('Parties', {
    sql: () => ({ from: parties }),
    joins: {
      Documents: { targetCube: () => document, relationship: 'hasMany', on: [{ source: parties.id, target: documents.partyId }] },
      ...(options.partyAssignments && {
        Assignments: { targetCube: () => assignment, relationship: 'hasMany' as const, on: [{ source: parties.id, target: assignments.partyId }] }
      })
    },
    dimensions: {
      id: { name: 'id', type: 'number', sql: parties.id, primaryKey: true },
      name: { name: 'name', type: 'string', sql: parties.name }
    },
    measures: {}
  })
  const document: Cube = defineCube('Documents', {
    sql: () => ({ from: documents }),
    joins: {
      Parties: { targetCube: () => party, relationship: 'belongsTo', preferredFor: ['Parties'], on: [{ source: documents.partyId, target: parties.id }] },
      ...(options.partyKeyJoin && {
        PartyAssignments: { targetCube: () => assignment, relationship: 'hasMany' as const, on: [{ source: documents.partyId, target: assignments.partyId }] }
      }),
      Assignments: {
        targetCube: () => assignment,
        relationship: 'hasMany',
        preferredFor: ['Requests'],
        on: [{ source: documents.id, target: assignments.documentId, ...(options.comparator && { as: eq }) }]
      }
    },
    dimensions: { id: { name: 'id', type: 'number', sql: documents.id, primaryKey: true } },
    measures: { count: { name: 'count', type: 'count', sql: documents.id } }
  })
  const assignment: Cube = defineCube('Assignments', {
    sql: () => ({ from: assignments }),
    joins: {
      Documents: { targetCube: () => document, relationship: 'belongsTo', on: [{ source: assignments.documentId, target: documents.id }] },
      Requests: { targetCube: () => request, relationship: 'belongsTo', on: [{ source: assignments.requestId, target: requests.id }] }
    },
    dimensions: {
      id: { name: 'id', type: 'number', sql: assignments.id, primaryKey: true },
      kind: { name: 'kind', type: 'string', sql: assignments.kind }
    },
    measures: {}
  })
  const request: Cube = defineCube('Requests', {
    sql: () => ({ from: requests }),
    joins: {
      ...(!options.partyKeyJoin && {
        Parties: { targetCube: () => party, relationship: 'belongsTo' as const, preferredFor: ['Parties'], on: [{ source: requests.partyId, target: parties.id }] }
      }),
      Checks: { targetCube: () => check, relationship: 'hasMany', on: [{ source: requests.id, target: checks.requestId }] }
    },
    dimensions: {
      id: { name: 'id', type: 'number', sql: requests.id, primaryKey: true },
      status: { name: 'status', type: 'string', sql: requests.status }
    },
    measures: { count: { name: 'count', type: 'count', sql: requests.id } }
  })
  const check: Cube = defineCube('Checks', {
    sql: () => ({ from: checks }),
    joins: {
      Requests: { targetCube: () => request, relationship: 'belongsTo', on: [{ source: checks.requestId, target: requests.id }] }
    },
    dimensions: {
      id: { name: 'id', type: 'number', sql: checks.id, primaryKey: true },
      result: { name: 'result', type: 'string', sql: checks.result }
    },
    measures: {}
  })
  const layer = new SemanticLayerCompiler({ drizzle: drizzle(client), engineType: 'sqlite' })
  for (const cube of [party, document, assignment, request, check]) layer.registerCube(cube)
  return layer
}

const compliant: Filter = { member: 'Requests.status', operator: 'equals', values: ['compliant'] }

describe('a measured cube that names its own route to a filtered cube', () => {
  it('should filter each document by its own requests when grouped by party', async () => {
    const { data } = await layerFor().execute({
      measures: ['Documents.count'],
      dimensions: ['Parties.name'],
      filters: [compliant]
    }, {})
    expect(data).toEqual([{ 'Parties.name': 'North', 'Documents.count': 1 }])
  })

  it('should keep the direct party route for a measured request cube', async () => {
    const { data } = await layerFor().execute({
      measures: ['Documents.count', 'Requests.count'],
      dimensions: ['Parties.name']
    }, {})
    expect(data).toEqual([{ 'Parties.name': 'North', 'Documents.count': 2, 'Requests.count': 3 }])
  })

  it('should keep the party route and count each document once when the preferred join cannot be an existence check', async () => {
    const { data } = await layerFor({ comparator: true }).execute({
      measures: ['Documents.count'],
      dimensions: ['Parties.name'],
      filters: [compliant]
    }, {})
    expect(data).toEqual([{ 'Parties.name': 'North', 'Documents.count': 2 }])
  })

  it('should keep the party route when the route would move another filtered cube off its own join', async () => {
    const { data } = await layerFor({ partyAssignments: true }).execute({
      measures: ['Documents.count'],
      dimensions: ['Parties.name'],
      filters: [compliant, { member: 'Assignments.kind', operator: 'equals', values: ['other'] }]
    }, {})
    expect(data).toEqual([{ 'Parties.name': 'North', 'Documents.count': 2 }])
  })

  it('should keep the party route when the route would move a filtered cube joined beyond the target', async () => {
    const { data } = await layerFor().execute({
      measures: ['Documents.count'],
      dimensions: ['Parties.name'],
      filters: [compliant, { member: 'Checks.result', operator: 'equals', values: ['passed'] }]
    }, {})
    expect(data).toEqual([{ 'Parties.name': 'North', 'Documents.count': 2 }])
  })

  it('should follow the preferred join when another join connects the same cubes on a different key', async () => {
    const { data } = await layerFor({ partyKeyJoin: true }).execute({
      measures: ['Documents.count'],
      dimensions: ['Parties.name'],
      filters: [compliant]
    }, {})
    expect(data).toEqual([{ 'Parties.name': 'North', 'Documents.count': 1 }])
  })
})
