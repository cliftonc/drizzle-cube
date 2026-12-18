/**
 * Test data that PostgreSQL and SQLite insert the same way, since both return the new rows of an insert
 */

import { enhancedDepartments, enhancedEmployees, enhancedTeams, enhancedEmployeeTeams, generateComprehensiveProductivityData, generateComprehensiveTimeEntriesData } from '../enhanced-test-data'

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

/** The id that an insert returned for a row of the seed data, whose ids count from 1 */
const insertedId = (inserted: Inserted[], seedId: number) => inserted[seedId - 1]?.id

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

/** Insert in batches to avoid overwhelming the database */
async function insertInBatches<Table>(db: ReturningDatabase<Table>, table: Table, rows: object[], size: number): Promise<void> {
  for (let i = 0; i < rows.length; i += size) {
    await db.insert(table).values(rows.slice(i, i + size))
  }
}
