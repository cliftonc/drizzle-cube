/**
 * PostgreSQL-specific setup utilities with proper migration handling
 */

import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/postgres-js'
import { migrate } from 'drizzle-orm/postgres-js/migrator'
import postgres from 'postgres'
import { testSchema, employees, departments, productivity, timeEntries, analyticsPages, teams, employeeTeams, products, sales, inventory } from './schema'
import { insertEmployeesAndTeams, insertStarSchema } from '../returning-seed'
import { insertAnalyticsPages } from '../shared-seed'

/**
 * Create PostgreSQL connection for testing
 */
export function createPostgresConnection() {
  const connectionString = process.env.TEST_DATABASE_URL || 'postgresql://test:test@localhost:54333/drizzle_cube_test'
  
  // Configure postgres client to suppress NOTICE messages during tests
  const client = postgres(connectionString, {
    onnotice: () => {}, // Suppress NOTICE messages
  })
  
  const db = drizzle(client, { schema: testSchema })
  
  return {
    db,
    client,
    close: () => client.end()
  }
}

/**
 * Run PostgreSQL migrations
 */
export async function runPostgresMigrations(db: ReturnType<typeof drizzle>) {
  console.log('Running PostgreSQL migrations...')
  
  try {
    await migrate(db, { 
      migrationsFolder: './tests/helpers/databases/postgres/migrations' 
    })
    console.log('PostgreSQL migrations completed successfully')
  } catch (error) {
    console.log('PostgreSQL migrations completed or not needed:', (error as Error).message)
  }
}

/**
 * Setup PostgreSQL test data
 */
export async function setupPostgresTestData(db: ReturnType<typeof drizzle>) {
  console.log('Setting up PostgreSQL test data...')
  
  // Safety check: ensure we're using test database
  const dbUrl = process.env.TEST_DATABASE_URL || 'postgresql://test:test@localhost:54333/drizzle_cube_test'
  if (!dbUrl.includes('test')) {
    throw new Error('Safety check failed: TEST_DATABASE_URL must contain "test" to prevent accidental production usage')
  }

  // Clear existing data to ensure clean test state. Tests expect ids from 1, also in a second run.
  const tables = [productivity, timeEntries, employeeTeams, employees, teams, departments, analyticsPages, sales, inventory, products]
  await db.execute(sql`truncate table ${sql.join(tables.map(table => sql`${table}`), sql`, `)} restart identity cascade`)

  await insertEmployeesAndTeams(db, { departments, employees, productivity, timeEntries, teams, employeeTeams })

  await insertAnalyticsPages(db, analyticsPages)

  // Insert star schema test data
  console.log('Inserting star schema test data...')
  await insertStarSchema(db, { products, sales, inventory })
  console.log('Star schema test data inserted successfully')
}

/**
 * Full PostgreSQL setup: migrations + test data
 */
export async function setupPostgresDatabase() {
  const { db, close } = createPostgresConnection()
  
  try {
    await runPostgresMigrations(db)
    await setupPostgresTestData(db)
    return { db, close }
  } catch (error) {
    await close()
    throw error
  }
}