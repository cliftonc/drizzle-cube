/**
 * Hand-written cubes covering what the Ossie converter maps: a tenant filter,
 * computed dimensions, composite keys, measure filters, statistical and
 * calculated measures, hierarchies, and belongsTo / hasMany / hasOne joins.
 */

import { eq, sql } from 'drizzle-orm'
import { boolean, integer, numeric, pgTable, primaryKey, real, serial, text, timestamp } from 'drizzle-orm/pg-core'
import { defineCube, type Cube, type QueryContext } from '../../../../src/server'

const employees = pgTable('employees', {
  id: serial('id').primaryKey(),
  organisationId: integer('organisation_id').notNull(),
  name: text('name').notNull(),
  email: text('email'),
  departmentId: integer('department_id'),
  salary: numeric('salary'),
  active: boolean('active'),
  createdAt: timestamp('created_at', { withTimezone: true })
})

const departments = pgTable('departments', {
  id: serial('id').primaryKey(),
  organisationId: integer('organisation_id').notNull(),
  name: text('name').notNull(),
  budget: real('budget')
})

const badges = pgTable('badges', {
  id: serial('id').primaryKey(),
  organisationId: integer('organisation_id').notNull(),
  employeeId: integer('employee_id').notNull(),
  label: text('label')
})

const orderLines = pgTable('order_lines', {
  orderId: integer('order_id').notNull(),
  lineNo: integer('line_no').notNull(),
  organisationId: integer('organisation_id').notNull(),
  amount: numeric('amount')
}, (table) => [primaryKey({ columns: [table.orderId, table.lineNo] })])

function orgId(ctx: QueryContext): number {
  const value = ctx.securityContext.organisationId
  if (typeof value !== 'number') throw new Error('Missing number security context value organisationId.')
  return value
}

const Employees: Cube = defineCube('Employees', {
  title: 'Employees',
  description: 'People on the payroll',
  exampleQuestions: ['How many active employees are there?'],
  sql: (ctx) => ({ from: employees, where: eq(employees.organisationId, orgId(ctx)) }),
  dimensions: {
    id: { name: 'id', type: 'number', sql: employees.id, primaryKey: true, shown: false },
    name: { name: 'name', title: 'Employee Name', type: 'string', sql: employees.name, synonyms: ['staff name'] },
    emailDomain: { name: 'emailDomain', type: 'string', sql: sql`split_part(${employees.email}, '@', 2)` },
    departmentId: { name: 'departmentId', type: 'number', sql: employees.departmentId },
    salary: { name: 'salary', type: 'number', sql: employees.salary, format: 'currency' },
    active: { name: 'active', type: 'boolean', sql: employees.active },
    createdAt: { name: 'createdAt', type: 'time', sql: employees.createdAt, granularities: ['day', 'month'] }
  },
  measures: {
    count: { name: 'count', type: 'countDistinct', sql: employees.id },
    activeCount: { name: 'activeCount', type: 'count', sql: employees.id, filters: [() => sql`${employees.active} = true`] },
    totalSalary: { name: 'totalSalary', title: 'Total Salary', type: 'sum', sql: employees.salary, synonyms: ['payroll'] },
    avgSalary: { name: 'avgSalary', type: 'avg', sql: employees.salary },
    medianSalary: { name: 'medianSalary', type: 'median', sql: employees.salary },
    salaryPerHead: { name: 'salaryPerHead', type: 'calculated', calculatedSql: '{totalSalary} / NULLIF({count}, 0)' },
    runningSalary: { name: 'runningSalary', type: 'runningTotal', sql: employees.salary }
  },
  hierarchies: {
    org: { name: 'org', title: 'Organisation', levels: ['departmentId', 'name'] }
  },
  joins: {
    Departments: {
      targetCube: () => Departments,
      relationship: 'belongsTo',
      on: [{ source: employees.departmentId, target: departments.id }]
    },
    Badges: {
      targetCube: () => Badges,
      relationship: 'hasMany',
      on: [{ source: employees.id, target: badges.employeeId }]
    }
  }
})

const Departments: Cube = defineCube('Departments', {
  title: 'Departments',
  sql: (ctx) => ({ from: departments, where: eq(departments.organisationId, orgId(ctx)) }),
  dimensions: {
    id: { name: 'id', type: 'number', sql: departments.id, primaryKey: true },
    name: { name: 'name', type: 'string', sql: departments.name }
  },
  measures: {
    count: { name: 'count', type: 'count', sql: departments.id },
    totalBudget: { name: 'totalBudget', type: 'sum', sql: departments.budget }
  },
  joins: {
    Employees: {
      targetCube: () => Employees,
      relationship: 'hasMany',
      on: [{ source: departments.id, target: employees.departmentId }]
    }
  }
})

const Badges: Cube = defineCube('Badges', {
  sql: (ctx) => ({ from: badges, where: eq(badges.organisationId, orgId(ctx)) }),
  dimensions: {
    id: { name: 'id', type: 'number', sql: badges.id, primaryKey: true },
    label: { name: 'label', type: 'string', sql: badges.label }
  },
  measures: {
    count: { name: 'count', type: 'count', sql: badges.id }
  },
  joins: {
    Employees: {
      targetCube: () => Employees,
      relationship: 'belongsTo',
      on: [{ source: badges.employeeId, target: employees.id }]
    }
  }
})

const OrderLines: Cube = defineCube('OrderLines', {
  sql: (ctx) => ({ from: orderLines, where: eq(orderLines.organisationId, orgId(ctx)) }),
  dimensions: {
    orderId: { name: 'orderId', type: 'number', sql: orderLines.orderId, primaryKey: true },
    lineNo: { name: 'lineNo', type: 'number', sql: orderLines.lineNo, primaryKey: true }
  },
  measures: {
    count: { name: 'count', type: 'countDistinct', sql: sql`concat_ws('|', ${orderLines.orderId}, ${orderLines.lineNo})` },
    totalAmount: { name: 'totalAmount', type: 'sum', sql: orderLines.amount },
    p95Amount: { name: 'p95Amount', type: 'p95', sql: orderLines.amount }
  }
})

export const allCubes: Cube[] = [Employees, Departments, Badges, OrderLines]
