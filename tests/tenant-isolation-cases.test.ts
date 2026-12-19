/**
 * Organisation 1's result must not change when organisation 2's rows are
 * added, as in tenant-isolation-matrix.test.ts. Each case runs organisation 1's
 * query on the rows it may see, then again with organisation 2's rows added.
 */

import { describe, it, expect } from 'vitest'
import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { alias, integer, primaryKey, QueryBuilder, sqliteTable, sqliteView, text, type AnySQLiteColumn } from 'drizzle-orm/sqlite-core'
import { and, eq, or, isNull, sql, type AnyColumn, type SQL } from 'drizzle-orm'
import { QueryExecutor } from '../src/server/executor'
import { createSQLiteExecutor } from '../src/server/executors/sqlite-executor'
import { defineCube } from '../src/server/cube-utils'
import type { BaseQueryDefinition, Cube, CubeJoin, FilterCondition, QueryContext, SemanticQuery } from '../src/server/types'
import { getTestDatabaseType } from './helpers/test-database'

const accounts = sqliteTable('accounts', {
  id: integer('id').primaryKey(),
  organisationId: integer('organisation_id'),
  code: text('code').notNull(),
  name: text('name').notNull()
})
const invoices = sqliteTable('invoices', {
  id: integer('id').primaryKey(),
  organisationId: integer('organisation_id'),
  accountCode: text('account_code'),
  label: text('label').notNull()
})
const payments = sqliteTable('payments', {
  id: integer('id').primaryKey(),
  organisationId: integer('organisation_id'),
  invoiceId: integer('invoice_id'),
  label: text('label').notNull()
})
const departments = sqliteTable('departments', {
  id: integer('id').primaryKey(),
  organisationId: integer('organisation_id'),
  name: text('name').notNull()
})
const employees = sqliteTable('employees', {
  id: integer('id').primaryKey(),
  organisationId: integer('organisation_id'),
  departmentId: integer('department_id'),
  name: text('name').notNull()
})
const staff = sqliteTable('staff', {
  id: integer('id').primaryKey(),
  organisationId: integer('organisation_id'),
  name: text('name').notNull(),
  salary: integer('salary').notNull(),
  active: integer('active', { mode: 'boolean' }).notNull()
})
/** People assigned to projects. Ids repeat across organisations, and an assignment can have no task. */
const assignments = sqliteTable('assignments', {
  personId: integer('person_id').notNull(),
  taskId: integer('task_id'),
  organisationId: integer('organisation_id'),
  departmentId: integer('department_id'),
  projectId: integer('project_id')
})
const projects = sqliteTable('projects', {
  id: integer('id').primaryKey(),
  organisationId: integer('organisation_id'),
  hours: integer('hours').notNull()
})
const grants = sqliteTable('grants', {
  personId: integer('person_id').notNull(),
  projectId: integer('project_id'),
  organisationId: integer('organisation_id'),
  active: integer('active').notNull()
})
const visits = sqliteTable('visits', {
  id: integer('id').primaryKey(),
  organisationId: integer('organisation_id'),
  visitorId: integer('visitor_id').notNull(),
  employeeId: integer('employee_id'),
  kind: text('kind').notNull(),
  at: integer('at', { mode: 'timestamp' }).notNull()
})
const visitTags = sqliteTable('visit_tags', {
  visitId: integer('visit_id').notNull(),
  tagId: integer('tag_id').notNull(),
  organisationId: integer('organisation_id')
})
const tags = sqliteTable('tags', {
  id: integer('id').primaryKey(),
  organisationId: integer('organisation_id'),
  name: text('name').notNull()
})

const VISIBLE = `
  CREATE TABLE accounts (id INTEGER PRIMARY KEY, organisation_id INTEGER, code TEXT NOT NULL, name TEXT NOT NULL);
  CREATE TABLE invoices (id INTEGER PRIMARY KEY, organisation_id INTEGER, account_code TEXT, label TEXT NOT NULL);
  CREATE TABLE payments (id INTEGER PRIMARY KEY, organisation_id INTEGER, invoice_id INTEGER, label TEXT NOT NULL);
  CREATE TABLE departments (id INTEGER PRIMARY KEY, organisation_id INTEGER, name TEXT NOT NULL);
  CREATE TABLE employees (id INTEGER PRIMARY KEY, organisation_id INTEGER, department_id INTEGER, name TEXT NOT NULL);
  CREATE TABLE staff (id INTEGER PRIMARY KEY, organisation_id INTEGER, name TEXT NOT NULL, salary INTEGER NOT NULL, active INTEGER NOT NULL);
  CREATE TABLE assignments (person_id INTEGER NOT NULL, task_id INTEGER, organisation_id INTEGER, department_id INTEGER, project_id INTEGER);
  CREATE VIEW assigned AS SELECT * FROM assignments;
  CREATE VIEW quoted_assignments AS SELECT person_id, task_id AS "task""id", organisation_id, department_id, project_id FROM assignments;
  CREATE TABLE projects (id INTEGER PRIMARY KEY, organisation_id INTEGER, hours INTEGER NOT NULL);
  CREATE TABLE grants (person_id INTEGER NOT NULL, project_id INTEGER, organisation_id INTEGER, active INTEGER NOT NULL);
  CREATE TABLE visits (id INTEGER PRIMARY KEY, organisation_id INTEGER, visitor_id INTEGER NOT NULL, employee_id INTEGER, kind TEXT NOT NULL, at INTEGER NOT NULL);
  CREATE TABLE visit_tags (visit_id INTEGER NOT NULL, tag_id INTEGER NOT NULL, organisation_id INTEGER);
  CREATE TABLE tags (id INTEGER PRIMARY KEY, organisation_id INTEGER, name TEXT NOT NULL);
  INSERT INTO accounts VALUES (1, NULL, 'A', 'shared: A'), (2, 1, 'B', 'org1: B');
  INSERT INTO invoices VALUES (1, 1, 'A', 'org1: I-A'), (2, 1, 'X', 'org1: I-X'), (5, 1, 'B', 'org1: I-B');
  INSERT INTO payments VALUES (1, 1, 1, 'org1: P-1'), (2, 1, 77, 'org1: P-77');
  INSERT INTO departments VALUES (1, 1, 'org1: D1'), (3, NULL, 'shared: D3');
  INSERT INTO employees VALUES (1, 1, 1, 'org1: E1'), (2, 1, 3, 'org1: E2');
  INSERT INTO staff VALUES (1, 1, 'org1: low inactive', 50000, 0), (2, 1, 'org1: high inactive', 90000, 0), (3, 1, 'org1: low active', 50000, 1);
  INSERT INTO assignments VALUES (1, NULL, 1, 1, 10), (2, 7, 1, 1, 20), (3, 8, 1, 1, 30);
  INSERT INTO projects VALUES (10, 1, 30), (20, 1, 40), (30, 1, 500);
  INSERT INTO grants VALUES (1, 10, 1, 1), (1, 10, 1, 1), (2, 20, 1, 1), (3, 30, 1, 0);
  INSERT INTO visits VALUES (1, 1, 1, 99, 'view', 100), (2, 1, 1, 99, 'buy', 200), (3, 1, 2, 1, 'other', 100), (4, 1, 2, 1, 'buy', 200);
  INSERT INTO visit_tags VALUES (3, 10, 1);
  INSERT INTO tags VALUES (10, 1, 'org1: T');
`

const ORG1: QueryContext['securityContext'] = { organisationId: 1 }

type Filter = 'strict' | 'nullPassing' | 'none'
type JoinType = NonNullable<CubeJoin['sqlJoinType']>

const organisation = (ctx: QueryContext) => Number(ctx.securityContext.organisationId)

function tenantFilter(column: AnySQLiteColumn, filter: Filter, organisationId: number): SQL | undefined {
  if (filter === 'none') return undefined
  return filter === 'strict' ? eq(column, organisationId) : or(eq(column, organisationId), isNull(column))
}

function paymentsCube(): Cube {
  return defineCube('Payments', {
    sql: (ctx: QueryContext) => ({ from: payments, where: eq(payments.organisationId, organisation(ctx)) }),
    dimensions: {
      id: { name: 'id', type: 'number', sql: payments.id, primaryKey: true },
      label: { name: 'label', type: 'string', sql: payments.label }
    },
    measures: { count: { name: 'count', type: 'count', sql: payments.id } }
  })
}

function invoicesCube(
  filter: Filter,
  options: { internalJoin?: JoinType; payments?: { cube: Cube; joinType: JoinType } } = {}
): Cube {
  return defineCube('Invoices', {
    sql: (ctx: QueryContext) => ({
      from: invoices,
      joins: options.internalJoin
        ? [{ table: payments, on: eq(invoices.id, payments.invoiceId), type: options.internalJoin }]
        : undefined,
      where: tenantFilter(invoices.organisationId, filter, organisation(ctx))
    }),
    joins: options.payments
      ? {
          Payments: {
            targetCube: () => options.payments!.cube,
            relationship: 'hasMany',
            sqlJoinType: options.payments.joinType,
            on: [{ source: invoices.id, target: payments.invoiceId }]
          }
        }
      : undefined,
    dimensions: {
      id: { name: 'id', type: 'number', sql: invoices.id, primaryKey: true },
      label: { name: 'label', type: 'string', sql: invoices.label },
      paymentLabel: { name: 'paymentLabel', type: 'string', sql: payments.label }
    },
    measures: { count: { name: 'count', type: 'count', sql: invoices.id } }
  })
}

/** A join comparator whose OR binds looser than the conditions ANDed beside it */
const equalOrAny: NonNullable<CubeJoin['on'][number]['as']> = (source, target) => sql`${source} = ${target} or ${target} = ${'*'}`

/** Accounts linked to payments through invoices, with the loose comparator on one side of the junction */
function accountsWithPaymentsCube(Payments: Cube, loose: 'source' | 'target'): Cube {
  return defineCube('Accounts', {
    sql: (ctx: QueryContext) => ({ from: accounts, where: tenantFilter(accounts.organisationId, 'strict', organisation(ctx)) }),
    joins: {
      Payments: {
        targetCube: () => Payments,
        relationship: 'belongsToMany',
        on: [],
        through: {
          table: invoices,
          sourceKey: [
            { source: accounts.code, target: invoices.accountCode, as: loose === 'source' ? equalOrAny : undefined },
            { source: accounts.organisationId, target: invoices.organisationId }
          ],
          targetKey: [{ source: invoices.id, target: payments.invoiceId, as: loose === 'target' ? equalOrAny : undefined }]
        }
      }
    },
    dimensions: {
      id: { name: 'id', type: 'number', sql: accounts.id, primaryKey: true },
      name: { name: 'name', type: 'string', sql: accounts.name }
    },
    measures: { count: { name: 'count', type: 'count', sql: accounts.id } }
  })
}

function accountsCube(filter: Filter, target: Cube, joinType: JoinType, as?: CubeJoin['on'][number]['as']): Cube {
  return defineCube('Accounts', {
    sql: (ctx: QueryContext) => ({ from: accounts, where: tenantFilter(accounts.organisationId, filter, organisation(ctx)) }),
    joins: {
      Invoices: {
        targetCube: () => target,
        relationship: 'hasMany',
        sqlJoinType: joinType,
        on: [{ source: accounts.code, target: invoices.accountCode, as }]
      }
    },
    dimensions: {
      id: { name: 'id', type: 'number', sql: accounts.id, primaryKey: true },
      name: { name: 'name', type: 'string', sql: accounts.name }
    },
    measures: { count: { name: 'count', type: 'count', sql: accounts.id } }
  })
}

function departmentsCube(): Cube {
  return defineCube('Departments', {
    sql: (ctx: QueryContext) => ({
      from: departments,
      where: sql`${eq(departments.organisationId, organisation(ctx))} or ${isNull(departments.organisationId)}`
    }),
    dimensions: {
      id: { name: 'id', type: 'number', sql: departments.id, primaryKey: true },
      name: { name: 'name', type: 'string', sql: departments.name }
    },
    measures: { count: { name: 'count', type: 'count', sql: departments.id } }
  })
}

function employeesCube(target: Cube): Cube {
  return defineCube('Employees', {
    sql: (ctx: QueryContext) => ({ from: employees, where: eq(employees.organisationId, organisation(ctx)) }),
    joins: {
      Departments: {
        targetCube: () => target,
        relationship: 'belongsTo',
        on: [{ source: employees.departmentId, target: departments.id }]
      }
    },
    dimensions: {
      id: { name: 'id', type: 'number', sql: employees.id, primaryKey: true },
      name: { name: 'name', type: 'string', sql: employees.name }
    },
    measures: { count: { name: 'count', type: 'count', sql: employees.id } }
  })
}

function staffCube(): Cube {
  return defineCube('Staff', {
    sql: (ctx: QueryContext) => ({ from: staff, where: eq(staff.organisationId, organisation(ctx)) }),
    dimensions: {
      id: { name: 'id', type: 'number', sql: staff.id, primaryKey: true },
      name: { name: 'name', type: 'string', sql: staff.name },
      bigOrActive: { name: 'bigOrActive', type: 'boolean', sql: sql`${staff.salary} > 80000 OR ${staff.active}` }
    },
    measures: { count: { name: 'count', type: 'count', sql: staff.id } }
  })
}

type AssignmentSource = BaseQueryDefinition['from'] & Record<'personId' | 'taskId' | 'organisationId' | 'departmentId' | 'projectId', AnyColumn> & {
  /** The project a grant must name, when that is not the project column itself */
  grantedProject?: SQL.Aliased<number | null>
}

/**
 * Departments linked to projects through assignments. An assignment counts only
 * with an active grant, so projects 10 and 20 do (70 hours) and 30 does not.
 */
function departmentProjects(
  from: AssignmentSource,
  rule: (organisationId: number) => Pick<BaseQueryDefinition, 'joins' | 'where'>,
  keys: Array<AnyColumn | (() => AnyColumn)>
): Cube[] {
  const Projects = defineCube('Projects', {
    sql: (ctx: QueryContext) => ({ from: projects, where: eq(projects.organisationId, organisation(ctx)) }),
    dimensions: { id: { name: 'id', type: 'number', sql: projects.id, primaryKey: true } },
    measures: { hours: { name: 'hours', type: 'sum', sql: projects.hours } }
  })
  const Assignments = defineCube('Assignments', {
    sql: (ctx: QueryContext) => ({ from, ...rule(organisation(ctx)) }),
    joins: { Projects: { targetCube: () => Projects, relationship: 'belongsTo', on: [{ source: from.projectId, target: projects.id }] } },
    dimensions: Object.fromEntries(keys.map((key, index) => [`key${index}`, { name: `key${index}`, type: 'number', sql: key, primaryKey: true }])),
    measures: {}
  })
  const Departments = defineCube('Departments', {
    sql: (ctx: QueryContext) => ({ from: departments, where: eq(departments.organisationId, organisation(ctx)) }),
    joins: { Assignments: { targetCube: () => Assignments, relationship: 'hasMany', on: [{ source: departments.id, target: from.departmentId }] } },
    dimensions: { id: { name: 'id', type: 'number', sql: departments.id, primaryKey: true } },
    measures: { count: { name: 'count', type: 'countDistinct', sql: departments.id } }
  })
  return [Departments, Assignments, Projects]
}

const activeGrant = (from: AssignmentSource, type: JoinType) => (organisationId: number): Pick<BaseQueryDefinition, 'joins' | 'where'> => ({
  joins: [{
    table: grants,
    type,
    on: and(eq(grants.personId, from.personId), eq(grants.projectId, from.grantedProject ?? from.projectId), eq(grants.organisationId, organisationId))!
  }],
  where: and(eq(from.organisationId, organisationId), eq(grants.active, 1))
})

const PROJECT_HOURS: SemanticQuery = { measures: ['Departments.count', 'Projects.hours'], dimensions: ['Departments.id'] }
const departmentHours = (id: number, hours: number) =>
  JSON.stringify([['Departments.count', 1], ['Departments.id', id], ['Projects.hours', hours]])
const SEVENTY_HOURS = [departmentHours(1, 70)]
/** Hides the assignments after the third. Nothing that the Drizzle table declares tells them apart. */
const firstThree = (organisationId: number) => ({
  joins: [{ table: grants, type: 'inner' as const, on: and(eq(grants.personId, assignments.personId), eq(grants.organisationId, organisationId), eq(grants.active, 1))! }],
  where: sql`assignments.rowid <= 3`
})
/** Person 1 also has an assignment without a grant, and one in organisation 2. */
const HIDDEN_ASSIGNMENT = [`INSERT INTO assignments VALUES (1, NULL, 1, 1, 30), (1, NULL, 2, 1, 30);`, `INSERT INTO grants VALUES (1, 30, 2, 1);`]
// Person 2 has project 20 in department 1 via task 7. Only task 9 would add it to department 2.
const SECOND_DEPARTMENT = [
  `INSERT INTO departments VALUES (2, 1, 'org1: D2');`,
  `INSERT INTO assignments VALUES (4, NULL, 1, 2, 10);`,
  `INSERT INTO grants VALUES (4, 10, 1, 1);`
]
const WITH_TASK_9 = [...HIDDEN_ASSIGNMENT, `INSERT INTO assignments VALUES (2, 9, 1, 2, 20);`]
const HOURS_WITHOUT_TASK_9 = [departmentHours(1, 70), departmentHours(2, 30)]
const keyedAssignments = sqliteTable('assignments', {
  personId: integer('person_id').notNull(),
  taskId: integer('task_id'),
  organisationId: integer('organisation_id').notNull(),
  departmentId: integer('department_id'),
  projectId: integer('project_id').notNull()
}, table => [primaryKey({ columns: [table.personId, table.projectId, table.organisationId] })])
const aliasedAssignments = alias(assignments, 'people')
/** Its column names come from the database's `casing` option. */
const casedAssignments = sqliteTable('assignments', {
  personId: integer().notNull(),
  taskId: integer(),
  organisationId: integer(),
  departmentId: integer(),
  projectId: integer()
})
/** One column name holds a double quote. */
const quotedAssignments = sqliteTable('quoted_assignments', {
  personId: integer('person_id').notNull(),
  taskId: integer('task"id'),
  organisationId: integer('organisation_id'),
  departmentId: integer('department_id'),
  projectId: integer('project_id')
})
const assignedView = sqliteView('assigned').as(query => query.select().from(assignments))
const assignedSubquery = new QueryBuilder()
  .select({
    personId: assignments.personId,
    taskId: assignments.taskId,
    organisationId: assignments.organisationId,
    departmentId: assignments.departmentId,
    projectId: assignments.projectId,
    grantedProject: sql<number | null>`${assignments.projectId}`.as('granted_project'),
    chore: sql<number>`coalesce(${assignments.taskId}, 0)`.as('chore'),
    taskTag: tags.name
  })
  .from(assignments)
  .leftJoin(tags, eq(tags.id, assignments.taskId))
  .as('assigned_people')

/** Visits linked to an employee and to tags, whose tenant filters also pass rows without a tenant. */
function visitCubes(): Cube[] {
  const Tags = defineCube('Tags', {
    sql: (ctx: QueryContext) => ({ from: tags, where: tenantFilter(tags.organisationId, 'nullPassing', organisation(ctx)) }),
    dimensions: { name: { name: 'name', type: 'string', sql: tags.name } },
    measures: {}
  })
  const Employees = defineCube('Employees', {
    sql: (ctx: QueryContext) => ({ from: employees, where: tenantFilter(employees.organisationId, 'nullPassing', organisation(ctx)) }),
    dimensions: { name: { name: 'name', type: 'string', sql: employees.name } },
    measures: {}
  })
  const Visits = defineCube('Visits', {
    sql: (ctx: QueryContext) => ({ from: visits, where: eq(visits.organisationId, organisation(ctx)) }),
    joins: {
      Employees: { targetCube: () => Employees, relationship: 'belongsTo', on: [{ source: visits.employeeId, target: employees.id }] },
      Tags: {
        targetCube: () => Tags,
        relationship: 'belongsToMany',
        on: [],
        through: {
          table: visitTags,
          sourceKey: [{ source: visits.id, target: visitTags.visitId }],
          targetKey: [{ source: visitTags.tagId, target: tags.id }],
          securitySql: ctx => eq(visitTags.organisationId, Number(ctx.organisationId))
        }
      }
    },
    dimensions: {
      id: { name: 'id', type: 'number', sql: visits.id, primaryKey: true },
      visitorId: { name: 'visitorId', type: 'number', sql: visits.visitorId },
      kind: { name: 'kind', type: 'string', sql: visits.kind },
      at: { name: 'at', type: 'time', sql: visits.at }
    },
    measures: {}
  })
  return [Visits, Employees, Tags]
}

/** Visitors who viewed, or meet `other`, and then bought. */
const viewedOr = (other: FilterCondition): SemanticQuery => ({
  funnel: {
    bindingKey: 'Visits.visitorId',
    timeDimension: 'Visits.at',
    steps: [
      { name: 'First', filter: { or: [{ member: 'Visits.kind', operator: 'equals', values: ['view'] }, other] } },
      { name: 'Bought', filter: { member: 'Visits.kind', operator: 'equals', values: ['buy'] } }
    ]
  }
})

async function run(cubes: Cube[], query: SemanticQuery, extraRows: string[]): Promise<string[]> {
  const client = new Database(':memory:')
  try {
    client.exec(VISIBLE + extraRows.join('\n'))
    const executor = new QueryExecutor(createSQLiteExecutor(drizzle(client, { casing: 'snake_case' })))
    const result = await executor.execute(new Map(cubes.map(cube => [cube.name, cube])), query, ORG1)
    return result.data
      .map(row => JSON.stringify(Object.keys(row).sort().map(key => [key, typeof row[key] === 'number' || typeof row[key] === 'bigint' ? Number(row[key]) : row[key] ?? null])))
      .sort()
  } finally {
    client.close()
  }
}

interface Case {
  name: string
  cubes: () => Cube[]
  query: SemanticQuery
  /** Extra visible rows included in both runs. */
  visible?: string[]
  /** Organisation 2's rows, or rows a cube's own rule hides; organisation 1's result must not change when they are added. */
  hidden?: string[]
  /** Organisation 1's result. */
  expected?: string[]
  /** Organisation 1's count for each step, for a funnel. */
  expectedCounts?: number[]
}

const cases: Case[] = [
  ...(['left', 'inner'] as const).map(joinType => ({
    name: `${joinType} join onto a cube with an internal right join and a NULL-passing filter: a payment of an invoice that joins no account`,
    cubes: () => {
      const Invoices = invoicesCube('nullPassing', { internalJoin: 'right' })
      return [accountsCube('none', Invoices, joinType), Invoices]
    },
    query: { dimensions: ['Accounts.name', 'Invoices.label', 'Invoices.paymentLabel'] },
    hidden: [`INSERT INTO invoices VALUES (8, 2, 'Q', 'org2: I-Q');`, `INSERT INTO payments VALUES (8, 2, 8, 'org2: P-Q');`]
  })),
  ...(['right', 'full'] as const).map(joinType => ({
    name: `primary cube with a NULL-passing filter, ${joinType} join: a hidden account is the only match of a visible invoice`,
    cubes: () => {
      const Invoices = invoicesCube('strict')
      return [accountsCube('nullPassing', Invoices, joinType), Invoices]
    },
    query: { dimensions: ['Accounts.name', 'Invoices.label'] },
    hidden: [`INSERT INTO accounts VALUES (9, 2, 'X', 'org2: X');`]
  })),
  ...(['right', 'full'] as const).map(joinType => ({
    name: `three cubes, inner join then ${joinType} join: a hidden invoice is the only match of a visible payment`,
    cubes: () => {
      const Payments = paymentsCube()
      const Invoices = invoicesCube('nullPassing', { payments: { cube: Payments, joinType } })
      return [accountsCube('none', Invoices, 'inner'), Invoices, Payments]
    },
    query: { dimensions: ['Accounts.name', 'Invoices.label', 'Payments.label'] },
    hidden: [`INSERT INTO invoices VALUES (77, 2, 'A', 'org2: I-77');`]
  })),
  ...[
    { name: 'employees with their department', query: { dimensions: ['Employees.name', 'Departments.name'] } },
    { name: 'employees counted by department', query: { measures: ['Employees.count'], dimensions: ['Departments.name'] } }
  ].map(({ name, query }) => ({
    name: `a raw sql filter with a top-level OR on a joined cube: ${name}`,
    cubes: () => {
      const Departments = departmentsCube()
      return [employeesCube(Departments), Departments]
    },
    query,
    hidden: [`INSERT INTO departments VALUES (2, 2, 'org2: D2');`, `INSERT INTO employees VALUES (3, 2, 2, 'org2: E3'), (4, 2, 3, 'org2: E4');`]
  })),
  {
    name: 'a join comparator with a top-level OR: a hidden invoice matches a visible account',
    cubes: () => {
      const Invoices = invoicesCube('strict')
      return [accountsCube('strict', Invoices, 'left', equalOrAny), Invoices]
    },
    query: { dimensions: ['Accounts.name', 'Invoices.label'] },
    hidden: [`INSERT INTO invoices VALUES (9, 2, 'B', 'org2: I-9');`]
  },
  {
    name: 'a many-to-many comparator with a top-level OR: a hidden payment matches a visible junction row',
    cubes: () => {
      const Payments = paymentsCube()
      return [accountsWithPaymentsCube(Payments, 'target'), Payments]
    },
    query: { dimensions: ['Accounts.name', 'Payments.label'] },
    hidden: [`INSERT INTO payments VALUES (9, 2, 5, 'org2: P-9');`]
  },
  {
    name: 'a many-to-many comparator with a top-level OR: a hidden junction row links a visible account to a visible payment',
    cubes: () => {
      const Payments = paymentsCube()
      return [accountsWithPaymentsCube(Payments, 'source'), Payments]
    },
    query: { dimensions: ['Accounts.name', 'Payments.label'] },
    hidden: [`INSERT INTO invoices VALUES (77, 2, 'B', 'org2: I-77');`]
  },
  {
    name: 'a raw sql filter with a top-level OR on a single cube: a query filter that matches nothing returns no rows',
    cubes: () => [departmentsCube()],
    query: { dimensions: ['Departments.name'], filters: [{ member: 'Departments.name', operator: 'equals', values: ['nobody'] }] },
    expected: []
  },
  {
    name: 'a filter on a member whose sql is a compound OR: equals false',
    cubes: () => [staffCube()],
    query: { dimensions: ['Staff.name'], filters: [{ member: 'Staff.bigOrActive', operator: 'equals', values: [false] }] },
    hidden: [`INSERT INTO staff VALUES (4, 2, 'org2: low inactive', 50000, 0);`]
  },
  {
    name: 'a filter on a member whose sql is a compound OR: notSet returns no rows',
    cubes: () => [staffCube()],
    query: { dimensions: ['Staff.name'], filters: [{ member: 'Staff.bigOrActive', operator: 'notSet', values: [] }] },
    expected: []
  },
  ...[
    { name: 'a key that repeats across organisations', from: assignments, type: 'inner' as const, keys: [assignments.personId] },
    { name: 'a filter that reads a left join', from: assignments, type: 'left' as const, keys: [assignments.personId] },
    { name: 'a right join', from: assignments, type: 'right' as const, keys: [assignments.personId] },
    { name: 'a full join', from: assignments, type: 'full' as const, keys: [assignments.personId] },
    { name: 'a key with an empty part', from: assignments, type: 'inner' as const, keys: [assignments.personId, assignments.taskId] },
    { name: 'a key given as a function', from: assignments, type: 'inner' as const, keys: [() => assignments.personId] },
    { name: 'no key', from: assignments, type: 'inner' as const, keys: [] },
    { name: 'an aliased table', from: aliasedAssignments, type: 'inner' as const, keys: [aliasedAssignments.personId] },
    { name: 'a table whose column names are converted', from: casedAssignments, type: 'inner' as const, keys: [casedAssignments.personId] },
    { name: 'a view', from: assignedView, type: 'inner' as const, keys: [assignedView.personId] },
    { name: 'a subquery with a computed column', from: assignedSubquery, type: 'inner' as const, keys: [assignedSubquery.personId] }
  ].map(({ name, from, type, keys }) => ({
    name: `a total through a cube limited by its own join: ${name}`,
    cubes: () => departmentProjects(from, activeGrant(from, type), keys),
    query: PROJECT_HOURS,
    expected: SEVENTY_HOURS,
    hidden: HIDDEN_ASSIGNMENT
  })),
  {
    name: 'a total through a cube limited by its own join: a rule in raw sql',
    cubes: () => departmentProjects(assignments, organisationId => ({
      joins: [{ table: grants, type: 'inner', on: sql`grants.person_id = assignments.person_id and grants.project_id = assignments.project_id and grants.organisation_id = ${organisationId} and active = 1` }],
      where: sql`coalesce(assignments.organisation_id, 0) = ${organisationId} and coalesce(task_id, 0) <> 9`
    }), [assignments.personId]),
    query: PROJECT_HOURS,
    visible: SECOND_DEPARTMENT,
    expected: HOURS_WITHOUT_TASK_9,
    hidden: WITH_TASK_9
  },
  ...[
    { name: 'text that looks like a table name before a column', from: assignments, hidesTask9: sql`('task.' || task_id) is not 'task.9'` },
    { name: 'a number with a trailing point before a column', from: assignments, hidesTask9: sql`(1. * task_id) is not 9` },
    { name: 'quotes inside text around a column', from: assignments, hidesTask9: sql`'a"b' <> 'c' and coalesce(task_id, 0) <> 9 and 'd"e' <> 'f'` },
    { name: 'a computed column', from: assignedSubquery, hidesTask9: sql`${assignedSubquery.chore} <> 9` },
    { name: 'a quote inside a column name', from: quotedAssignments, hidesTask9: sql`coalesce(${quotedAssignments.taskId}, 0) <> 9` }
  ].map(({ name, from, hidesTask9 }) => ({
    name: `a total through a cube limited by its own join: a rule with ${name}`,
    cubes: () => departmentProjects(from, organisationId => {
      const { joins, where } = activeGrant(from, 'inner')(organisationId)
      return { joins, where: and(where, hidesTask9) }
    }, [from.personId]),
    query: PROJECT_HOURS,
    visible: SECOND_DEPARTMENT,
    expected: HOURS_WITHOUT_TASK_9,
    hidden: WITH_TASK_9
  })),
  {
    name: 'a total through a cube whose table declares a composite primary key',
    cubes: () => departmentProjects(keyedAssignments, firstThree, []),
    query: PROJECT_HOURS,
    expected: SEVENTY_HOURS,
    hidden: HIDDEN_ASSIGNMENT
  },
  {
    name: 'a total through a cube limited by its own join: a rule that reads a column the table does not declare',
    cubes: () => departmentProjects(assignments, firstThree, [assignments.personId, assignments.projectId]),
    query: PROJECT_HOURS,
    expected: SEVENTY_HOURS,
    hidden: [`INSERT INTO assignments VALUES (2, 7, 1, 1, 10);`]
  },
  {
    name: 'a total through a cube limited by its own join: a subquery column that a left join leaves empty',
    cubes: () => departmentProjects(assignedSubquery, organisationId => {
      const { joins, where } = activeGrant(assignedSubquery, 'inner')(organisationId)
      return { joins, where: and(where, isNull(assignedSubquery.taskTag)) }
    }, [assignedSubquery.personId]),
    query: PROJECT_HOURS,
    expected: SEVENTY_HOURS,
    hidden: HIDDEN_ASSIGNMENT
  },
  {
    name: 'a total through two cubes that are each limited by their own join',
    cubes: () => {
      const [Departments, Assignments, Projects] = departmentProjects(assignments, activeGrant(assignments, 'inner'), [assignments.personId])
      const StaffedDepartments: Cube = {
        ...Departments,
        sql: ctx => ({
          from: departments,
          joins: [{ table: employees, type: 'inner', on: and(eq(employees.departmentId, departments.id), eq(employees.organisationId, organisation(ctx)))! }],
          where: eq(departments.organisationId, organisation(ctx))
        })
      }
      const Accounts = defineCube('Accounts', {
        sql: (ctx: QueryContext) => ({ from: accounts, where: eq(accounts.organisationId, organisation(ctx)) }),
        joins: {
          Departments: { targetCube: () => StaffedDepartments, relationship: 'hasMany', on: [{ source: accounts.organisationId, target: departments.organisationId }] }
        },
        dimensions: { id: { name: 'id', type: 'number', sql: accounts.id, primaryKey: true } },
        measures: { count: { name: 'count', type: 'countDistinct', sql: accounts.id } }
      })
      return [Accounts, StaffedDepartments, Assignments, Projects]
    },
    query: { measures: ['Accounts.count', 'Projects.hours'], dimensions: ['Accounts.id'] },
    expected: [JSON.stringify([['Accounts.count', 1], ['Accounts.id', 2], ['Projects.hours', 70]])],
    hidden: [...HIDDEN_ASSIGNMENT, `INSERT INTO departments VALUES (2, 1, 'org1: no staff');`, `INSERT INTO assignments VALUES (2, 7, 1, 2, 20);`]
  },
  {
    name: 'a total through a cube whose own rule does not read its table',
    cubes: () => departmentProjects(assignments, organisationId => ({
      joins: [{ table: grants, type: 'inner', on: eq(grants.personId, 1) }],
      where: eq(grants.organisationId, organisationId)
    }), [assignments.personId]),
    query: PROJECT_HOURS,
    expected: [JSON.stringify([['Departments.count', 1], ['Departments.id', 1], ['Projects.hours', 570]])]
  },
  {
    name: 'a total through a cube whose own rule names none of its columns',
    cubes: () => departmentProjects(assignments, () => ({
      joins: [{ table: tags, type: 'inner', on: sql`true` }],
      where: sql`exists (select 1 from tags)`
    }), [assignments.personId]),
    query: PROJECT_HOURS,
    expected: [JSON.stringify([['Departments.count', 1], ['Departments.id', 1], ['Projects.hours', 570]])]
  },
  {
    name: 'a funnel step that may have no employee: a hidden employee matches a visible visit',
    cubes: visitCubes,
    query: viewedOr({ member: 'Employees.name', operator: 'equals', values: ['org1: E1'] }),
    expectedCounts: [2, 2],
    hidden: [`INSERT INTO employees VALUES (99, 2, 1, 'org2: E99');`]
  },
  {
    name: 'a funnel step that may have no tag: a hidden tag matches a visible visit',
    cubes: visitCubes,
    query: viewedOr({ member: 'Tags.name', operator: 'equals', values: ['org1: T'] }),
    expectedCounts: [2, 2],
    hidden: [`INSERT INTO tags VALUES (20, 2, 'org2: T');`, `INSERT INTO visit_tags VALUES (1, 20, 2), (1, 20, 1);`]
  }
]

describe.skipIf(getTestDatabaseType() !== 'sqlite')('Tenant isolation cases', () => {
  for (const c of cases) {
    it(c.name, async () => {
      const visible = c.visible ?? []
      const visibleOnly = await run(c.cubes(), c.query, visible)
      if (c.expected) {
        expect(visibleOnly).toEqual(c.expected)
      } else {
        expect(visibleOnly.length).toBeGreaterThan(0)
      }
      if (c.expectedCounts) {
        expect(visibleOnly.map(row => Number(/"count",(\d+)/.exec(row)?.[1]))).toEqual(c.expectedCounts)
      }
      if (c.hidden) {
        expect(await run(c.cubes(), c.query, [...visible, ...c.hidden])).toEqual(visibleOnly)
      }
    })
  }
  it('includes project 20 in both departments when task 9 is allowed', async () => {
    const cubes = departmentProjects(assignments, activeGrant(assignments, 'inner'), [assignments.personId])
    expect(await run(cubes, PROJECT_HOURS, [...SECOND_DEPARTMENT, ...WITH_TASK_9]))
      .toEqual([departmentHours(1, 70), departmentHours(2, 70)])
  })
  it('a total through a cube limited by its own join is refused when no key tells hidden rows apart', async () => {
    await expect(run(departmentProjects(assignments, firstThree, []), PROJECT_HOURS, [])).rejects.toThrow(/'Assignments' has its own joins and no primary key/)
  })
})
