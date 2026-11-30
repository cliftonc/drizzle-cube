import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { SemanticLayerCompiler } from '../src/server/compiler'
import { defineCube } from '../src/server/cube-utils'
import type { Cube } from '../src/server/types'

const parties = sqliteTable('parties', { id: integer('id').primaryKey(), name: text('name').notNull() })
const documents = sqliteTable('documents', { id: integer('id').primaryKey(), partyId: integer('party_id').notNull() })
const requests = sqliteTable('requests', { id: integer('id').primaryKey(), partyId: integer('party_id').notNull(), status: text('status').notNull() })
const assignments = sqliteTable('assignments', { id: integer('id').primaryKey(), documentId: integer('document_id').notNull(), requestId: integer('request_id').notNull() })

describe('a measured cube that names its own route to a filtered cube', () => {
  const client = new Database(':memory:')
  const layer = new SemanticLayerCompiler({ drizzle: drizzle(client), engineType: 'sqlite' })

  beforeAll(() => {
    // One party with two documents and two requests. Each document is assigned to one request.
    client.exec(`
      CREATE TABLE parties (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
      CREATE TABLE documents (id INTEGER PRIMARY KEY, party_id INTEGER NOT NULL);
      CREATE TABLE requests (id INTEGER PRIMARY KEY, party_id INTEGER NOT NULL, status TEXT NOT NULL);
      CREATE TABLE assignments (id INTEGER PRIMARY KEY, document_id INTEGER NOT NULL, request_id INTEGER NOT NULL);
      INSERT INTO parties VALUES (1, 'North');
      INSERT INTO documents VALUES (1, 1), (2, 1);
      INSERT INTO requests VALUES (10, 1, 'compliant'), (11, 1, 'pending');
      INSERT INTO assignments VALUES (100, 1, 10), (101, 2, 11);
    `)
    const party: Cube = defineCube('Parties', {
      sql: () => ({ from: parties }),
      joins: {
        Documents: { targetCube: () => document, relationship: 'hasMany', on: [{ source: parties.id, target: documents.partyId }] }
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
        Assignments: { targetCube: () => assignment, relationship: 'hasMany', preferredFor: ['Requests'], on: [{ source: documents.id, target: assignments.documentId }] }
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
      dimensions: { id: { name: 'id', type: 'number', sql: assignments.id, primaryKey: true } },
      measures: {}
    })
    const request: Cube = defineCube('Requests', {
      sql: () => ({ from: requests }),
      joins: {
        Parties: { targetCube: () => party, relationship: 'belongsTo', preferredFor: ['Parties'], on: [{ source: requests.partyId, target: parties.id }] }
      },
      dimensions: {
        id: { name: 'id', type: 'number', sql: requests.id, primaryKey: true },
        status: { name: 'status', type: 'string', sql: requests.status }
      },
      measures: { count: { name: 'count', type: 'count', sql: requests.id } }
    })
    for (const cube of [party, document, assignment, request]) layer.registerCube(cube)
  })

  afterAll(() => client.close())

  it('should filter each document by its own requests when grouped by party', async () => {
    const { data } = await layer.execute({
      measures: ['Documents.count'],
      dimensions: ['Parties.name'],
      filters: [{ member: 'Requests.status', operator: 'equals', values: ['compliant'] }]
    }, {})
    expect(data).toEqual([{ 'Parties.name': 'North', 'Documents.count': 1 }])
  })

  it('should keep the direct party route for a measured request cube', async () => {
    const { data } = await layer.execute({
      measures: ['Documents.count', 'Requests.count'],
      dimensions: ['Parties.name']
    }, {})
    expect(data).toEqual([{ 'Parties.name': 'North', 'Documents.count': 2, 'Requests.count': 2 }])
  })
})
