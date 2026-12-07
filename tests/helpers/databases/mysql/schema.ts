/**
 * MySQL-specific test database schema
 * Converted from PostgreSQL schema to MySQL equivalents
 */

import { mysqlTable, int, varchar, decimal, boolean, timestamp, json, text } from 'drizzle-orm/mysql-core'
import { relations } from 'drizzle-orm'

export function createMySQLFixtureTables<Prefix extends string>(prefix: Prefix) {
  // Employee table - MySQL version
  const employees = mysqlTable(`${prefix}employees` as const, {
    id: int('id').primaryKey().autoincrement(),
    name: varchar('name', { length: 255 }).notNull(),
    email: varchar('email', { length: 255 }),
    active: boolean('active').default(true),
    departmentId: int('department_id'),
    organisationId: int('organisation_id').notNull(),
    salary: decimal('salary', { precision: 10, scale: 2 }),
    createdAt: timestamp('created_at').defaultNow()
  })

  // Department table - MySQL version
  const departments = mysqlTable(`${prefix}departments` as const, {
    id: int('id').primaryKey().autoincrement(),
    name: varchar('name', { length: 255 }).notNull(),
    organisationId: int('organisation_id').notNull(),
    budget: decimal('budget', { precision: 12, scale: 2 })
  })

  // Productivity metrics table - MySQL version
  const productivity = mysqlTable(`${prefix}productivity` as const, {
    id: int('id').primaryKey().autoincrement(),
    employeeId: int('employee_id').notNull(),
    date: timestamp('date').notNull(),
    linesOfCode: int('lines_of_code').default(0),
    pullRequests: int('pull_requests').default(0),
    liveDeployments: int('live_deployments').default(0),
    daysOff: boolean('days_off').default(false),
    happinessIndex: int('happiness_index'),
    organisationId: int('organisation_id').notNull(),
    createdAt: timestamp('created_at').defaultNow()
  })
  return { employees, departments, productivity }
}

export const { employees, departments, productivity } = createMySQLFixtureTables('')

// Time Entries table - MySQL version with fan-out scenarios
export const timeEntries = mysqlTable('time_entries', {
  id: int('id').primaryKey().autoincrement(),
  employeeId: int('employee_id').notNull(),
  departmentId: int('department_id').notNull(),
  date: timestamp('date').notNull(),
  allocationType: varchar('allocation_type', { length: 50 }).notNull(), // 'development', 'maintenance', 'meetings', 'research'
  hours: decimal('hours', { precision: 4, scale: 2 }).notNull(),
  description: text('description'),
  billableHours: decimal('billable_hours', { precision: 4, scale: 2 }).default('0.00'),
  organisationId: int('organisation_id').notNull(),
  createdAt: timestamp('created_at').defaultNow()
})

// Analytics pages table - MySQL version
export const analyticsPages = mysqlTable('analytics_pages', {
  id: int('id').primaryKey().autoincrement(),
  name: varchar('name', { length: 255 }).notNull(),
  description: varchar('description', { length: 255 }),
  organisationId: int('organisation_id').notNull(),
  config: json('config').notNull(),
  order: int('order').default(0),
  isActive: boolean('is_active').default(true),
  createdAt: timestamp('created_at').defaultNow(),
  updatedAt: timestamp('updated_at').defaultNow()
})

// Teams table - for testing belongsToMany relationships with employees
export const teams = mysqlTable('teams', {
  id: int('id').primaryKey().autoincrement(),
  name: varchar('name', { length: 255 }).notNull(),
  description: text('description'),
  organisationId: int('organisation_id').notNull(),
  createdAt: timestamp('created_at').defaultNow()
})

// EmployeeTeams junction table - many-to-many relationship between employees and teams
export const employeeTeams = mysqlTable('employee_teams', {
  id: int('id').primaryKey().autoincrement(),
  employeeId: int('employee_id').notNull(),
  teamId: int('team_id').notNull(),
  role: varchar('role', { length: 50 }), // e.g., 'member', 'lead', 'contributor'
  joinedAt: timestamp('joined_at').defaultNow(),
  organisationId: int('organisation_id').notNull(),
  createdAt: timestamp('created_at').defaultNow()
})

// Star Schema Tables - for testing fact-dimension-fact join patterns

// Products table - dimension table shared by multiple fact tables
export const products = mysqlTable('products', {
  id: int('id').primaryKey().autoincrement(),
  name: varchar('name', { length: 255 }).notNull(),
  category: varchar('category', { length: 100 }).notNull(),
  sku: varchar('sku', { length: 50 }).notNull(),
  price: decimal('price', { precision: 10, scale: 2 }).notNull(),
  organisationId: int('organisation_id').notNull(),
  createdAt: timestamp('created_at').defaultNow()
})

// Sales table - fact table #1
export const sales = mysqlTable('sales', {
  id: int('id').primaryKey().autoincrement(),
  productId: int('product_id').notNull(),
  quantity: int('quantity').notNull(),
  revenue: decimal('revenue', { precision: 10, scale: 2 }).notNull(),
  saleDate: timestamp('sale_date').notNull(),
  organisationId: int('organisation_id').notNull(),
  createdAt: timestamp('created_at').defaultNow()
})

// Inventory table - fact table #2
export const inventory = mysqlTable('inventory', {
  id: int('id').primaryKey().autoincrement(),
  productId: int('product_id').notNull(),
  warehouse: varchar('warehouse', { length: 100 }).notNull(),
  stockLevel: int('stock_level').notNull(),
  organisationId: int('organisation_id').notNull(),
  createdAt: timestamp('created_at').defaultNow()
})

// Relations (same as PostgreSQL schema)
export const employeesRelations = relations(employees, ({ one, many }) => ({
  department: one(departments, {
    fields: [employees.departmentId],
    references: [departments.id],
  }),
  productivity: many(productivity),
  timeEntries: many(timeEntries)
}))

export const departmentsRelations = relations(departments, ({ many }) => ({
  employees: many(employees),
  timeEntries: many(timeEntries)
}))

export const productivityRelations = relations(productivity, ({ one }) => ({
  employee: one(employees, {
    fields: [productivity.employeeId],
    references: [employees.id],
  })
}))

export const timeEntriesRelations = relations(timeEntries, ({ one }) => ({
  employee: one(employees, {
    fields: [timeEntries.employeeId],
    references: [employees.id]
  }),
  department: one(departments, {
    fields: [timeEntries.departmentId],
    references: [departments.id]
  })
}))

// Star schema relations
export const productsRelations = relations(products, ({ many }) => ({
  sales: many(sales),
  inventory: many(inventory)
}))

export const salesRelations = relations(sales, ({ one }) => ({
  product: one(products, {
    fields: [sales.productId],
    references: [products.id]
  })
}))

export const inventoryRelations = relations(inventory, ({ one }) => ({
  product: one(products, {
    fields: [inventory.productId],
    references: [products.id]
  })
}))

// Create combined schema object for MySQL
export const mysqlTestSchema = {
  employees,
  departments,
  productivity,
  timeEntries,
  analyticsPages,
  teams,
  employeeTeams,
  products,
  sales,
  inventory,
  employeesRelations,
  departmentsRelations,
  productivityRelations,
  timeEntriesRelations,
  productsRelations,
  salesRelations,
  inventoryRelations
}

// Type export
export type MySQLTestSchema = typeof mysqlTestSchema