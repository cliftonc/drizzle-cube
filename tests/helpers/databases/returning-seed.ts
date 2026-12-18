/**
 * Test data that PostgreSQL, SQLite and DuckDB insert the same way, since their inserts return the new rows.
 * DuckDB inserts only the star schema this way, as it stores its employees' tags differently.
 */

import { enhancedDepartments, enhancedEmployees, enhancedTeams, enhancedEmployeeTeams, generateComprehensiveProductivityData, generateComprehensiveTimeEntriesData, enhancedProducts } from '../enhanced-test-data'
import { insertedId, insertSalesAndInventory } from './shared-seed'

type Inserted = Record<string, unknown>

/** What the seed needs of a Drizzle database whose inserts can return the new rows */
export interface ReturningDatabase<Table> {
  insert(table: Table): {
    values(rows: object[]): PromiseLike<unknown> & {
      returning(fields: Record<string, unknown>): PromiseLike<Inserted[]>
    }
  }
}

/** The tables that the seed fills, with the columns it reads back */
export interface EmployeeTables<Table> {
  departments: Table & { id: unknown, name: unknown, organisationId: unknown }
  employees: Table & { id: unknown, name: unknown, organisationId: unknown, active: unknown, departmentId: unknown }
  productivity: Table
  timeEntries: Table
  teams: Table & { id: unknown, name: unknown, organisationId: unknown }
  employeeTeams: Table
}

/** The star schema tables, with the product columns the seed reads back */
export interface StarSchemaTables<Table> {
  products: Table & { id: unknown, name: unknown, organisationId: unknown }
  sales: Table
  inventory: Table
}

/**
 * Departments, employees with their productivity and time entries, teams and team memberships.
 * A row that points to another table uses the id that the insert of that table returned.
 */
export async function insertEmployeesAndTeams<Table>(db: ReturningDatabase<Table>, tables: EmployeeTables<Table>): Promise<void> {
  const { departments, employees, productivity, timeEntries, teams, employeeTeams } = tables

  // Insert departments first (dependencies)
  const insertedDepartments = await db.insert(departments)
    .values(enhancedDepartments)
    .returning({ id: departments.id, name: departments.name, organisationId: departments.organisationId })

  // Insert employees, with their department IDs updated to the actual inserted department IDs
  const insertedEmployees = await db.insert(employees)
    .values(enhancedEmployees.map(emp => ({
      ...emp,
      departmentId: emp.departmentId ? insertedId(insertedDepartments, emp.departmentId) || null : null
    })))
    .returning({ id: employees.id, name: employees.name, organisationId: employees.organisationId, active: employees.active, departmentId: employees.departmentId })

  // Insert comprehensive productivity data
  await insertInBatches(db, productivity, generateComprehensiveProductivityData(insertedEmployees), 100)

  // Insert comprehensive time entries data for fan-out testing (large dataset)
  await insertInBatches(db, timeEntries, generateComprehensiveTimeEntriesData(insertedEmployees, insertedDepartments), 200)

  // Insert teams data
  const insertedTeams = await db.insert(teams)
    .values(enhancedTeams)
    .returning({ id: teams.id, name: teams.name, organisationId: teams.organisationId })

  // Insert employee-team relationships, with the actual inserted IDs
  await db.insert(employeeTeams).values(enhancedEmployeeTeams.map(et => ({
    ...et,
    employeeId: insertedId(insertedEmployees, et.employeeId) || et.employeeId,
    teamId: insertedId(insertedTeams, et.teamId) || et.teamId
  })))
}

/** Products, then the sales and inventory that point to the ids that the insert of products returned */
export async function insertStarSchema<Table>(db: ReturningDatabase<Table>, tables: StarSchemaTables<Table>): Promise<void> {
  const { products, sales, inventory } = tables

  // Insert products (dimension) first
  const insertedProducts = await db.insert(products)
    .values(enhancedProducts)
    .returning({ id: products.id, name: products.name, organisationId: products.organisationId })

  await insertSalesAndInventory(db, { sales, inventory }, insertedProducts)
}

/** Insert in batches to avoid overwhelming the database */
async function insertInBatches<Table>(db: ReturningDatabase<Table>, table: Table, rows: object[], size: number): Promise<void> {
  for (let i = 0; i < rows.length; i += size) {
    await db.insert(table).values(rows.slice(i, i + size))
  }
}
