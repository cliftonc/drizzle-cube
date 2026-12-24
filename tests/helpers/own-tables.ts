/**
 * Tables that a test creates for itself on the test engine, for a fixture small enough to count
 * by hand. SQLite and DuckDB get a fresh in-memory database. PostgreSQL and MySQL use the test
 * database: the named tables are dropped before they are created, and again on close, so each
 * test file must use table names of its own.
 */

import Database from 'better-sqlite3'
import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { createDuckDBExecutor, createMySQLExecutor, createPostgresExecutor, createSQLiteExecutor } from '../../src/server'
import type { DatabaseExecutor } from '../../src/server/types'
import { resolveTestEngine } from './query-context'

export type OwnTablesEngine = 'postgres' | 'mysql' | 'sqlite' | 'duckdb'

/** The test engine, when it is one that `openOwnTables` supports. */
export function ownTablesEngine(): OwnTablesEngine | undefined {
  const engine = resolveTestEngine()
  return engine === 'postgres' || engine === 'mysql' || engine === 'sqlite' || engine === 'duckdb' ? engine : undefined
}

export interface OwnTables {
  engine: OwnTablesEngine
  executor: DatabaseExecutor
  close: () => Promise<void>
}

/**
 * Create `tables` with `statements` (one SQL statement each, in portable SQL) on the test engine.
 */
export async function openOwnTables(tables: string[], statements: string[]): Promise<OwnTables> {
  const engine = ownTablesEngine()
  if (engine === undefined) {
    throw new Error(`openOwnTables does not support ${resolveTestEngine()}`)
  }
  if (engine === 'sqlite') {
    const client = new Database(':memory:')
    for (const statement of statements) client.exec(statement)
    return { engine, executor: createSQLiteExecutor(drizzle(client)), close: async () => { client.close() } }
  }
  if (engine === 'duckdb') {
    const { createInMemoryDuckDBConnection } = await import('./databases/duckdb/setup')
    const connection = await createInMemoryDuckDBConnection()
    for (const statement of statements) await connection.db.execute(sql.raw(statement))
    return {
      engine,
      executor: createDuckDBExecutor(connection.db),
      close: async () => {
        await connection.close()
        connection.instance.closeSync()
      }
    }
  }
  if (engine === 'postgres') {
    const { createPostgresConnection } = await import('./databases/postgres/setup')
    const connection = createPostgresConnection()
    const run = async (statement: string) => { await connection.db.execute(sql.raw(statement)) }
    await createTables(tables, statements, run)
    return {
      engine,
      executor: createPostgresExecutor(connection.db),
      close: async () => {
        await dropTables(tables, run)
        await connection.close()
      }
    }
  }
  const { createMySQLConnection } = await import('./databases/mysql/setup')
  const connection = await createMySQLConnection()
  const run = async (statement: string) => { await connection.db.execute(sql.raw(statement)) }
  await createTables(tables, statements, run)
  return {
    engine,
    executor: createMySQLExecutor(connection.db),
    close: async () => {
      await dropTables(tables, run)
      await connection.close()
    }
  }
}

async function dropTables(tables: string[], run: (statement: string) => Promise<void>): Promise<void> {
  for (const table of [...tables].reverse()) await run(`DROP TABLE IF EXISTS ${table}`)
}

async function createTables(tables: string[], statements: string[], run: (statement: string) => Promise<void>): Promise<void> {
  await dropTables(tables, run)
  for (const statement of statements) await run(statement)
}
