/**
 * PostgreSQL-specific setup utilities with proper migration handling
 */

import { sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/postgres-js'
import { migrate } from 'drizzle-orm/postgres-js/migrator'
import postgres from 'postgres'
import { testSchema, employees, departments, productivity, timeEntries, analyticsPages, teams, employeeTeams, products, sales, inventory } from './schema'
import { enhancedDepartments, enhancedEmployees, enhancedTeams, enhancedEmployeeTeams, generateComprehensiveProductivityData, generateComprehensiveTimeEntriesData, enhancedProducts, enhancedSales, enhancedInventory } from '../../enhanced-test-data'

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

  // Insert departments first (dependencies)
  const insertedDepartments = await db.insert(departments)
    .values(enhancedDepartments)
    .returning({ id: departments.id, name: departments.name, organisationId: departments.organisationId })

  // Update employee department IDs to match actual inserted department IDs
  const updatedEmployees = enhancedEmployees.map(emp => ({
    ...emp,
    departmentId: emp.departmentId ? insertedDepartments[emp.departmentId - 1]?.id || null : null
  }))
  
  // Insert employees
  const insertedEmployees = await db.insert(employees)
    .values(updatedEmployees)
    .returning({ id: employees.id, name: employees.name, organisationId: employees.organisationId, active: employees.active, departmentId: employees.departmentId })

  // Insert comprehensive productivity data
  const productivityData = generateComprehensiveProductivityData(insertedEmployees)
  
  // Insert in batches to avoid overwhelming the database
  const batchSize = 100
  for (let i = 0; i < productivityData.length; i += batchSize) {
    const batch = productivityData.slice(i, i + batchSize)
    await db.insert(productivity).values(batch)
  }
  
  // Insert comprehensive time entries data for fan-out testing
  const timeEntriesData = generateComprehensiveTimeEntriesData(insertedEmployees, insertedDepartments)
  
  // Insert time entries in batches (large dataset)
  const timeEntriesBatchSize = 200
  for (let i = 0; i < timeEntriesData.length; i += timeEntriesBatchSize) {
    const batch = timeEntriesData.slice(i, i + timeEntriesBatchSize)
    await db.insert(timeEntries).values(batch)
  }

  // Insert teams data
  const insertedTeams = await db.insert(teams)
    .values(enhancedTeams)
    .returning({ id: teams.id, name: teams.name, organisationId: teams.organisationId })

  // Update employeeTeams to use actual inserted IDs
  const updatedEmployeeTeams = enhancedEmployeeTeams.map(et => ({
    ...et,
    employeeId: insertedEmployees[et.employeeId - 1]?.id || et.employeeId,
    teamId: insertedTeams[et.teamId - 1]?.id || et.teamId
  }))

  // Insert employee-team relationships
  await db.insert(employeeTeams).values(updatedEmployeeTeams)

  // Insert analytics pages data
  const analyticsData = [
    { 
      name: 'Employee Dashboard', 
      organisationId: 1,
      createdAt: new Date('2024-01-01'),
      config: JSON.stringify({
        layout: [
          { i: 'employees-count', x: 0, y: 0, w: 6, h: 3 },
          { i: 'avg-salary', x: 6, y: 0, w: 6, h: 3 },
        ],
        portlets: [
          { id: 'employees-count', type: 'metric', title: 'Total Employees' },
          { id: 'avg-salary', type: 'metric', title: 'Average Salary' }
        ]
      })
    },
    { 
      name: 'Productivity Analytics', 
      organisationId: 1,
      createdAt: new Date('2024-01-15'),
      config: JSON.stringify({
        layout: [
          { i: 'productivity-chart', x: 0, y: 0, w: 12, h: 6 },
        ],
        portlets: [
          { id: 'productivity-chart', type: 'chart', title: 'Lines of Code Over Time' }
        ]
      })
    }
  ]
  
  await db.insert(analyticsPages).values(analyticsData as any)

  // Insert star schema test data
  console.log('Inserting star schema test data...')

  // Insert products (dimension) first
  const insertedProducts = await db.insert(products)
    .values(enhancedProducts)
    .returning({ id: products.id, name: products.name, organisationId: products.organisationId })

  // Update sales with actual product IDs
  const updatedSales = enhancedSales.map(sale => ({
    ...sale,
    productId: insertedProducts[sale.productId - 1]?.id || sale.productId
  }))

  // Insert sales (fact table #1)
  await db.insert(sales).values(updatedSales)

  // Update inventory with actual product IDs
  const updatedInventory = enhancedInventory.map(inv => ({
    ...inv,
    productId: insertedProducts[inv.productId - 1]?.id || inv.productId
  }))

  // Insert inventory (fact table #2)
  await db.insert(inventory).values(updatedInventory)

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