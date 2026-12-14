import Database from 'better-sqlite3'
import { eq, gt, lte, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { alias, integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { expect, it } from 'vitest'
import { SemanticLayerCompiler } from '../src/server/compiler'
import { defineCube } from '../src/server/cube-utils'
import type { SemanticQuery } from '../src/server/types'

it.each([
  { keyName: 'budget_id', composite: false, cast: false },
  { keyName: 'id', composite: false, cast: false },
  { keyName: 'id', composite: true, cast: false },
  { keyName: 'id', composite: false, cast: true }
])('preserves the budget row identity ($keyName, composite=$composite, cast=$cast)', async ({ keyName, composite, cast }) => {
  const departments = sqliteTable('departments', { id: integer().primaryKey() })
  const budgets = sqliteTable('budgets', {
    id: integer(keyName).primaryKey(), departmentId: integer('department_id'), amount: integer()
  })
  const employees = sqliteTable('employees', {
    id: integer().primaryKey(), budgetId: integer('budget_id'), ref: text(),
    departmentId: integer('department_id'), otherId: integer('other_id'), salary: integer()
  })
  const departmentCube = defineCube('Departments', {
    sql: () => ({
      from: departments, where: sql`true`,
      joins: [{ table: budgets, on: eq(departments.id, budgets.departmentId), type: 'inner' }]
    }),
    dimensions: {
      id: { name: 'id', type: 'number', sql: departments.id, primaryKey: true },
      budgetId: { name: 'budgetId', type: 'number', sql: budgets.id }
    },
    measures: { budget: { name: 'budget', type: 'sum', sql: budgets.amount } }
  })
  const otherBudgets = defineCube('OtherBudgets', {
    sql: () => ({ from: budgets, where: sql`true` }),
    dimensions: { id: { name: 'id', type: 'number', sql: budgets.id } },
    measures: {}
  })
  const employeeCube = defineCube('Employees', {
    sql: () => ({ from: employees, where: sql`true` }),
    dimensions: {
      budgetId: { name: 'budgetId', type: 'number', sql: employees.budgetId },
      band: { name: 'band', type: 'string', sql: sql`case when ${employees.salary} > 0 then 'paid' end` }
    },
    measures: {
      average: { name: 'average', type: 'avg', sql: employees.salary },
      salary: { name: 'salary', type: 'sum', sql: employees.salary }
    },
    joins: {
      Departments: {
        targetCube: departmentCube, relationship: 'belongsTo', sqlJoinType: 'inner',
        on: [
          ...(composite ? [{ source: employees.departmentId, target: departments.id }] : []),
          cast
            ? {
                source: employees.ref, target: budgets.id,
                as: (source, target) => eq(sql`cast(substr(${source}, 2) as integer)`, target)
              }
            : { source: employees.budgetId, target: budgets.id }
        ]
      },
      OtherBudgets: {
        targetCube: otherBudgets, relationship: 'belongsTo', sqlJoinType: 'left',
        on: [{ source: employees.otherId, target: budgets.id }]
      }
    }
  })

  const database = new Database(':memory:')
  try {
    database.exec(`
      CREATE TABLE departments (id INTEGER PRIMARY KEY);
      CREATE TABLE budgets (${keyName} INTEGER PRIMARY KEY, department_id INTEGER, amount INTEGER);
      CREATE TABLE employees (id INTEGER PRIMARY KEY, budget_id INTEGER, ref TEXT, department_id INTEGER, other_id INTEGER, salary INTEGER);
      INSERT INTO departments VALUES (1);
      INSERT INTO budgets VALUES (10, 1, 100), (20, 1, 200);
      INSERT INTO employees VALUES (1, 10, 'B10', 1, 10, 50), (2, 20, 'B20', 1, 10, 70);
    `)
    const layer = new SemanticLayerCompiler({ drizzle: drizzle(database), engineType: 'sqlite' })
    layer.registerCube(employeeCube)
    layer.registerCube(departmentCube)
    layer.registerCube(otherBudgets)
    for (const salary of ['Employees.average', 'Employees.salary']) {
      const measures = [salary, 'Departments.budget']
      const dimensions = ['Departments.id']
      const diagnostic = { reasons: [{
        code: 'server.errors.mixedAggregateGrain',
        members: cast ? expect.arrayContaining(['Departments.budget']) : ['Departments.budget']
      }] }
      for (const extra of [[], ['OtherBudgets.id'], ['OtherBudgets.id', 'Employees.band']]) {
        await expect(layer.execute({ measures, dimensions: [...dimensions, ...extra] }, {})).rejects.toMatchObject(diagnostic)
      }
      for (const key of ['Departments.budgetId', 'Employees.budgetId']) {
        const query = { measures, dimensions: [...dimensions, key], order: { [key]: 'asc' as const } }
        if (cast) {
          await expect(layer.execute(query, {})).rejects.toMatchObject(diagnostic)
          continue
        }
        const { data } = await layer.execute(query, {})
        expect(data).toEqual([
          { 'Departments.id': 1, [key]: 10, [salary]: 50, 'Departments.budget': 100 },
          { 'Departments.id': 1, [key]: 20, [salary]: 70, 'Departments.budget': 200 }
        ])
      }
    }
  } finally {
    database.close()
  }
})

it('identifies an aliased SQLite parent key and checks parent measures used only by HAVING', async () => {
  const parent = alias(sqliteTable('departments', { id: integer().primaryKey(), budget: integer(), ref: text() }), 'd')
  const staff = sqliteTable('staff', { id: integer().primaryKey(), dept: integer(), salary: integer() })
  const db = new Database(':memory:')
  try {
    db.exec(`
      CREATE TABLE departments(id INTEGER PRIMARY KEY, budget INTEGER, ref TEXT);
      CREATE TABLE staff(id INTEGER PRIMARY KEY, dept INTEGER, salary INTEGER);
      INSERT INTO departments VALUES(1,100,'a'),(2,300,'a');
      INSERT INTO staff VALUES(1,1,200),(2,1,250),(3,1,300),(4,2,400);
    `)
    const layer = new SemanticLayerCompiler({ drizzle: drizzle(db), engineType: 'sqlite' })
    layer.registerCube(defineCube('Departments', {
      sql: () => ({ from: parent, where: sql`true` }),
      dimensions: {
        key: { name: 'key', type: 'number', sql: parent.id, primaryKey: true },
        ref: { name: 'ref', type: 'string', sql: parent.ref }
      },
      measures: {
        budget: { name: 'budget', type: 'sum', sql: parent.budget },
        average: { name: 'average', type: 'avg', sql: parent.budget },
        count: { name: 'count', type: 'count', sql: parent.id }
      }
    }))
    layer.registerCube(defineCube('Staff', {
      sql: () => ({ from: staff, where: sql`true` }), dimensions: {},
      measures: { salary: { name: 'salary', type: 'sum', sql: staff.salary }, min: { name: 'min', type: 'min', sql: staff.salary } },
      joins: { dept: { targetCube: 'Departments', relationship: 'belongsTo', sqlJoinType: 'inner',
        on: [{ source: staff.dept, target: parent.id }] } }
    }))
    const having = (member: string, dimensions: string[], value = 150) => layer.execute({
      measures: ['Staff.min'], dimensions, filters: [{ member, operator: 'gt', values: [value] }]
    }, {})
    const unsafe = { reasons: [{ code: 'server.errors.mixedAggregateGrain' }] }
    await expect.soft(having('Departments.average', [])).rejects.toMatchObject(unsafe)
    await expect.soft(having('Departments.average', ['Departments.ref'])).rejects.toMatchObject(unsafe)
    await expect.soft(having('Departments.count', ['Departments.ref'], 2)).rejects.toMatchObject(unsafe)
    await expect.soft(having('Departments.budget', ['Departments.key'])).rejects.toMatchObject(unsafe)
    expect((await having('Departments.average', ['Departments.key'])).data)
      .toEqual([{ 'Departments.key': 2, 'Staff.min': 400 }])
    expect((await layer.execute({ measures: ['Staff.salary', 'Departments.budget'],
      dimensions: ['Departments.key'], order: { 'Departments.key': 'asc' } }, {})).data).toEqual([
      { 'Departments.key': 1, 'Staff.salary': 750, 'Departments.budget': 100 },
      { 'Departments.key': 2, 'Staff.salary': 400, 'Departments.budget': 300 }
    ])
  } finally {
    db.close()
  }
})

it('uses the selected raw join key when another CTE dimension buckets the same column', async () => {
  const departments = sqliteTable('departments', { id: integer().primaryKey(), code: integer(), amount: integer() })
  const employees = sqliteTable('employees', { dept: integer(), salary: integer() })
  const codes = sqliteTable('codes', { code: integer().primaryKey(), amount: integer() })
  const code = defineCube('Codes', {
    sql: () => ({ from: codes, where: sql`true` }), dimensions: {},
    measures: { maximum: { name: 'maximum', type: 'max', sql: codes.amount } }
  })
  const parent = defineCube('Departments', {
    sql: () => ({ from: departments, where: sql`true` }),
    dimensions: {
      bucket: { name: 'bucket', type: 'time', sql: departments.code },
      rawCode: { name: 'rawCode', type: 'number', sql: departments.code }
    },
    measures: { maximum: { name: 'maximum', type: 'max', sql: departments.amount } },
    joins: { Codes: { targetCube: code, relationship: 'belongsTo', sqlJoinType: 'inner',
      on: [{ source: departments.code, target: codes.code }] } }
  })
  const child = defineCube('Employees', {
    sql: () => ({ from: employees, where: sql`true` }), dimensions: {},
    measures: { average: { name: 'average', type: 'avg', sql: employees.salary } },
    joins: { Departments: { targetCube: parent, relationship: 'belongsTo', sqlJoinType: 'inner',
      on: [{ source: employees.dept, target: departments.id }] } }
  })
  const database = new Database(':memory:')
  try {
    database.exec(`
      CREATE TABLE departments (id INTEGER PRIMARY KEY, code INTEGER, amount INTEGER);
      CREATE TABLE employees (dept INTEGER, salary INTEGER);
      CREATE TABLE codes (code INTEGER PRIMARY KEY, amount INTEGER);
      INSERT INTO departments VALUES (1, 5, 100);
      INSERT INTO employees VALUES (1, 50);
      INSERT INTO codes VALUES (5, 10);
    `)
    const layer = new SemanticLayerCompiler({ drizzle: drizzle(database), engineType: 'sqlite' })
    for (const cube of [child, parent, code]) layer.registerCube(cube)
    const query: SemanticQuery = {
      measures: ['Employees.average', 'Departments.maximum', 'Codes.maximum'], dimensions: ['Departments.rawCode']
    }
    for (const timeDimensions of [undefined, [{ dimension: 'Departments.bucket', granularity: 'day' as const }]]) {
      const requested = { ...query, timeDimensions }
      expect((await layer.dryRun(requested, {})).sql).toContain('"departments_agg"."rawCode" = "codes_agg"."code"')
      expect((await layer.execute(requested, {})).data).toEqual([expect.objectContaining({
        'Departments.rawCode': 5, 'Employees.average': 50, 'Departments.maximum': 100, 'Codes.maximum': 10
      })])
    }
  } finally {
    database.close()
  }
})

it.each([false, true])('combines multiple parent subtotals in a formula and HAVING (optional owner: %s)', async optional => {
  const scope = { organisationId: 1 }
  const parents = sqliteTable('parents', { org: integer(), id: integer().primaryKey(), budget: integer() })
  const children = sqliteTable('children', { org: integer(), id: integer().primaryKey(), parentId: integer('parent_id'), tag: text() })
  const parent = defineCube('Parents', {
    sql: ctx => ({ from: parents, where: eq(parents.org, Number(ctx.securityContext.organisationId)) }),
    dimensions: optional ? {
      id: { name: 'id', type: 'number', sql: parents.id, primaryKey: true },
      amount: { name: 'amount', type: 'number', sql: parents.budget }
    } : {},
    measures: {
      budget: { name: 'budget', type: 'sum', sql: parents.budget },
      rows: { name: 'rows', type: 'count', sql: sql`*` },
      average: { name: 'average', type: 'avg', sql: parents.budget },
      overNine: { name: 'overNine', type: 'avg', sql: parents.budget, filters: [() => gt(parents.budget, 9)] },
      people: { name: 'people', type: 'countDistinct', sql: parents.id },
      mean: { name: 'mean', type: 'calculated', calculatedSql: '{budget} / NULLIF({people}, 0)' },
      double: { name: 'double', type: 'calculated', calculatedSql: '{budget} * 2' }
    }
  })
  const child = defineCube('Children', {
    sql: ctx => ({ from: children, where: eq(children.org, Number(ctx.securityContext.organisationId)) }),
    dimensions: { tag: { name: 'tag', type: 'string', sql: children.tag } },
    measures: {},
    joins: { Parents: { targetCube: parent, relationship: 'belongsTo', sqlJoinType: optional ? 'left' : undefined, on: [{ source: children.parentId, target: parents.id }] } }
  })
  const database = new Database(':memory:')
  try {
    database.exec(`
      CREATE TABLE parents (org INTEGER, id INTEGER PRIMARY KEY, budget INTEGER);
      CREATE TABLE children (org INTEGER, id INTEGER PRIMARY KEY, parent_id INTEGER, tag TEXT);
      INSERT INTO parents VALUES (1, 1, 7), (1, 2, 10);
      INSERT INTO children VALUES (1, 1, 1, 'a'), (1, 2, 2, 'a');
    `)
    const layer = new SemanticLayerCompiler({ drizzle: drizzle(database), engineType: 'sqlite' })
    layer.registerCube(parent)
    layer.registerCube(child)
    const query = { dimensions: ['Children.tag'], measures: ['Parents.double'] }
    const expected = [{ 'Children.tag': 'a', 'Parents.double': 34 }]
    expect((await layer.execute(query, scope)).data).toEqual(expected)
    expect((await layer.execute({
      ...query, filters: [{ member: 'Parents.double', operator: 'gt', values: [25] }]
    }, scope)).data).toEqual(expected)
    database.exec("INSERT INTO children VALUES (1, 3, 1, 'a'), (1, 4, 9, 'b')")
    // The additional child of parent 1 must not add 7 to either formula.
    expect((await layer.execute(query, scope)).data).toContainEqual(expected[0])
    expect((await layer.execute({
      ...query, filters: [{ member: 'Parents.double', operator: 'gt', values: [40] }]
    }, scope)).data).toEqual([])
    const values = async (...measures: string[]) => (await layer.execute({ ...query, measures }, scope)).data
    expect(await values('Parents.mean')).toContainEqual({ 'Children.tag': 'a', 'Parents.mean': 8.5 })
    expect(await values('Parents.average', 'Parents.overNine')).toContainEqual({
      'Children.tag': 'a', 'Parents.average': 8.5, 'Parents.overNine': 10
    })
    const totals = await values('Parents.budget', 'Parents.rows', 'Parents.people')
    expect(totals).toContainEqual({
      'Children.tag': 'a', 'Parents.budget': 17, 'Parents.rows': 2, 'Parents.people': 2
    })
    if (!optional) return
    expect(totals).toContainEqual({
      'Children.tag': 'b', 'Parents.budget': null, 'Parents.rows': 0, 'Parents.people': 0
    })
    const meanQuery: SemanticQuery = {
      dimensions: ['Children.tag', 'Parents.amount'], measures: ['Parents.mean'],
      order: { 'Children.tag': 'asc', 'Parents.amount': 'asc' }
    }
    const averages = await layer.execute(meanQuery, scope)
    expect(averages.data).toEqual([
      { 'Children.tag': 'a', 'Parents.amount': 7, 'Parents.mean': 7 },
      { 'Children.tag': 'a', 'Parents.amount': 10, 'Parents.mean': 10 },
      { 'Children.tag': 'b', 'Parents.amount': null, 'Parents.mean': null }
    ])
    const filtered = await layer.execute({
      ...meanQuery, filters: [{ member: 'Parents.amount', operator: 'lt', values: [9] }]
    }, scope)
    expect(filtered.data).toEqual([
      { 'Children.tag': 'a', 'Parents.amount': null, 'Parents.mean': null },
      { 'Children.tag': 'a', 'Parents.amount': 7, 'Parents.mean': 7 },
      { 'Children.tag': 'b', 'Parents.amount': null, 'Parents.mean': null }
    ])
  } finally {
    database.close()
  }
})

it.each(['TEXT', 'INTEGER'])('uses both parts of each related owner key in each group (%s)', async affinity => {
  const branches = sqliteTable('branches', {
    organisation: integer(),
    region: integer().notNull(),
    branch: (affinity === 'INTEGER' ? integer() : text()).notNull(),
    budget: integer()
  }, table => [primaryKey({ columns: [table.region, table.branch] })])
  const staff = sqliteTable('staff', {
    organisation: integer(),
    region: integer().notNull(),
    staffId: integer('staff_id').notNull(),
    branch: (affinity === 'INTEGER' ? integer() : text()).notNull(),
    salary: integer()
  }, table => [primaryKey({ columns: [table.region, table.staffId] })])
  const tasks = sqliteTable('tasks', {
    organisation: integer(),
    region: integer().notNull(),
    staffId: integer('staff_id').notNull(),
    category: text().notNull()
  })
  const database = new Database(':memory:')
  try {
    database.exec(`
      CREATE TABLE branches (organisation INTEGER, region INTEGER NOT NULL, branch ${affinity} NOT NULL, budget INTEGER, PRIMARY KEY (region, branch));
      CREATE TABLE staff (organisation INTEGER, region INTEGER NOT NULL, staff_id INTEGER NOT NULL, branch ${affinity} COLLATE NOCASE NOT NULL, salary INTEGER, PRIMARY KEY (region, staff_id));
      CREATE TABLE tasks (organisation INTEGER, region INTEGER NOT NULL, staff_id INTEGER NOT NULL, category TEXT NOT NULL);
      INSERT INTO branches VALUES (1, 1, 'a', 100), (1, 2, 'a', 100), (1, 3, 'A', 200), (1, 3, 'a', 100), (1, 4, 'a', NULL);
      INSERT INTO staff VALUES (1, 1, 1, 'a', 10), (1, 1, 2, 'a', 20), (1, 2, 1, 'a', 30), (1, 3, 1, 'a', 40), (1, 4, 1, 'a', 50);
      INSERT INTO tasks VALUES (1, 1, 1, 'A'), (1, 1, 1, 'A'), (1, 1, 2, 'A'), (1, 2, 1, 'A'), (1, 2, 1, 'B'), (1, 3, 1, 'A'), (1, 3, 1, 'C'), (1, 4, 1, 'D');
      INSERT INTO branches VALUES (2, 5, 'a', 900);
      INSERT INTO staff VALUES (2, 5, 1, 'a', 900);
      INSERT INTO tasks VALUES (2, 5, 1, 'A');
    `)
    const branchesCube = defineCube('Branches', {
      sql: ctx => ({ from: branches, where: eq(branches.organisation, Number(ctx.securityContext.organisationId)) }),
      dimensions: {
        region: { name: 'region', type: 'number', sql: branches.region, primaryKey: true },
        branch: { name: 'branch', type: 'string', sql: branches.branch, primaryKey: true }
      },
      measures: {
        budget: { name: 'budget', type: 'sum', sql: branches.budget },
        countWithBudget: { name: 'countWithBudget', type: 'count', sql: branches.budget }
      }
    })
    const tasksCube = defineCube('Tasks', {
      sql: ctx => ({ from: tasks, where: eq(tasks.organisation, Number(ctx.securityContext.organisationId)) }),
      dimensions: {
        category: { name: 'category', type: 'string', sql: tasks.category },
        bucket: { name: 'bucket', type: 'string', sql: () => sql`case when ${tasks.category} = ${'A'} then ${'first'} end` }
      },
      measures: {}
    })
    const staffCube = defineCube('Staff', {
      sql: ctx => ({ from: staff, where: eq(staff.organisation, Number(ctx.securityContext.organisationId)) }),
      dimensions: {
        region: { name: 'region', type: 'number', sql: staff.region, primaryKey: true },
        id: { name: 'id', type: 'number', sql: staff.staffId, primaryKey: true }
      },
      measures: { salary: { name: 'salary', type: 'sum', sql: staff.salary } },
      joins: {
        Branches: {
          targetCube: branchesCube,
          relationship: 'belongsTo',
          sqlJoinType: 'inner',
          on: [
            { source: staff.region, target: branches.region },
            { source: staff.branch, target: branches.branch }
          ]
        },
        Tasks: {
          targetCube: tasksCube,
          relationship: 'hasMany',
          sqlJoinType: 'inner',
          on: [
            { source: staff.region, target: tasks.region },
            { source: staff.staffId, target: tasks.staffId }
          ]
        }
      }
    })
    const layer = new SemanticLayerCompiler({ drizzle: drizzle(database), engineType: 'sqlite' })
    for (const cube of [staffCube, branchesCube, tasksCube]) layer.registerCube(cube)
    const { data } = await layer.execute({
      measures: ['Staff.salary', 'Branches.budget', 'Branches.countWithBudget'],
      dimensions: ['Tasks.category'],
      order: { 'Tasks.category': 'asc' }
    }, { organisationId: 1 })
    expect(data).toEqual([
      { 'Tasks.category': 'A', 'Staff.salary': 100, 'Branches.budget': 500, 'Branches.countWithBudget': 4 },
      { 'Tasks.category': 'B', 'Staff.salary': 30, 'Branches.budget': 100, 'Branches.countWithBudget': 1 },
      { 'Tasks.category': 'C', 'Staff.salary': 40, 'Branches.budget': 300, 'Branches.countWithBudget': 2 },
      { 'Tasks.category': 'D', 'Staff.salary': 50, 'Branches.budget': null, 'Branches.countWithBudget': 0 }
    ])
    const bucketQuery: SemanticQuery = {
      measures: ['Staff.salary', 'Branches.budget'],
      dimensions: ['Tasks.bucket'],
      order: { 'Tasks.bucket': 'asc' }
    }
    const { params } = await layer.dryRun(bucketQuery, { organisationId: 1 })
    expect(params?.filter(value => typeof value === 'string')).toEqual(['A', 'first'])
    expect((await layer.execute(bucketQuery, { organisationId: 2 })).data)
      .toEqual([{ 'Tasks.bucket': 'first', 'Staff.salary': 900, 'Branches.budget': 900 }])
    const buckets = await layer.execute(bucketQuery, { organisationId: 1 })
    expect(buckets.data).toEqual([
      { 'Tasks.bucket': null, 'Staff.salary': 120, 'Branches.budget': 400 },
      { 'Tasks.bucket': 'first', 'Staff.salary': 100, 'Branches.budget': 500 }
    ])
    await expect(layer.execute({
      ...bucketQuery, filters: [{ member: 'Staff.salary', operator: 'gt', values: [0] }]
    }, { organisationId: 1 })).rejects.toThrow(/cannot preserve aggregate totals/i)
  } finally {
    database.close()
  }
})

async function withWorkEntries(
  lookup: 'id' | 'team',
  check: (layer: SemanticLayerCompiler, db: Database.Database, scope: { team: number; employee: number }) => Promise<void>,
  declareEntryKey = true
) {
  const work = sqliteTable('work', { id: integer().primaryKey(), employee: integer(), team: integer(), lines: integer() })
  const people = sqliteTable('people', { id: integer().primaryKey(), team: integer(), salary: integer() })
  const entries = sqliteTable('entries', { id: integer().primaryKey(), employee: integer(), hours: integer() })
  const db = new Database(':memory:')
  try {
    db.exec(`
      CREATE TABLE work (id INTEGER PRIMARY KEY, employee INTEGER, team INTEGER, lines INTEGER);
      CREATE TABLE people (id INTEGER PRIMARY KEY, team INTEGER, salary INTEGER COLLATE NOCASE);
      CREATE TABLE entries (id INTEGER PRIMARY KEY, employee INTEGER, hours INTEGER COLLATE NOCASE);
      INSERT INTO work VALUES (1,1,10,50),(2,1,10,60);
      INSERT INTO people VALUES (1,10,100),(2,10,200);
      INSERT INTO entries VALUES (1,1,10),(2,1,20),(3,1,30);
    `)
    const layer = new SemanticLayerCompiler({ drizzle: drizzle(db), engineType: 'sqlite' })
    layer.registerCube(defineCube('Productivity', {
      sql: ctx => ({ from: work, where: eq(work.team, Number(ctx.securityContext.team)) }),
      dimensions: {
        team: { name: 'team', type: 'number', sql: work.team },
        employee: { name: 'employee', type: 'number', sql: work.employee }
      },
      measures: {
        lines: { name: 'lines', type: 'sum', sql: work.lines },
        firstId: { name: 'firstId', type: 'min', sql: work.id }
      },
      joins: { employee: { targetCube: 'Employees', relationship: 'belongsTo',
        on: [{ source: lookup === 'id' ? work.employee : work.team, target: people[lookup] }] } }
    }))
    layer.registerCube(defineCube('Employees', {
      sql: ctx => ({ from: people, where: eq(people.team, Number(ctx.securityContext.team)) }),
      dimensions: { id: { name: 'id', type: 'number', sql: people.id, primaryKey: true } },
      measures: {
        salary: { name: 'salary', type: 'sum', sql: people.salary },
        headcount: { name: 'headcount', type: 'countDistinct', sql: people.id },
        higherPaid: { name: 'higherPaid', type: 'countDistinct', sql: people.id, filters: [() => gt(people.salary, 150)] },
        lowest: { name: 'lowest', type: 'min', sql: people.salary },
        highest: { name: 'highest', type: 'max', sql: people.salary }
      },
      joins: { entries: { targetCube: 'TimeEntries', relationship: 'hasMany',
        on: [{ source: people.id, target: entries.employee }] } }
    }))
    layer.registerCube(defineCube('TimeEntries', {
      sql: ctx => ({ from: entries, where: lte(entries.employee, Number(ctx.securityContext.employee)) }),
      dimensions: { id: { name: 'id', type: 'number', sql: entries.id, primaryKey: declareEntryKey } },
      measures: {
        hours: { name: 'hours', type: 'sum', sql: entries.hours },
        avgHours: { name: 'avgHours', type: 'avg', sql: entries.hours },
        uniqueHours: { name: 'uniqueHours', type: 'countDistinct', sql: entries.hours },
        lastId: { name: 'lastId', type: 'max', sql: entries.id }
      }
    }))
    await check(layer, db, { team: 10, employee: 1 })
  } finally {
    db.close()
  }
}

it.each(['id', 'team'] as const)('checks the regular rows in the keys plan (employee lookup by %s)', lookup =>
  withWorkEntries(lookup, async (layer, _db, scope) => {
    const pair = ['Productivity.lines', 'Employees.salary']
    const triple = [...pair, 'TimeEntries.hours']
    const refused = { reasons: [{ code: 'server.errors.mixedAggregateGrain' }] }
    if (lookup === 'team') {
      await expect(layer.execute({ measures: pair }, scope)).rejects.toMatchObject(refused)
      return
    }
    for (const measures of [triple, [...triple].reverse()]) {
      await expect.soft(layer.execute({ measures }, scope)).rejects.toMatchObject(refused)
    }
    const totals = { 'Productivity.lines': 110, 'Employees.salary': 100 }
    expect((await layer.execute({ measures: pair }, scope)).data).toEqual([totals])
    const filters = [{ member: pair[0], operator: 'gt' as const, values: [999] }]
    const grouped = { measures: pair, dimensions: ['Productivity.team'] }
    await expect.soft(layer.execute({ ...grouped, filters }, scope)).rejects.toMatchObject(refused)
    // With the parent fixed, the ordinary CTE route can actually apply HAVING.
    const keyed = { measures: pair, dimensions: ['Productivity.employee'] }
    expect.soft((await layer.execute({ ...keyed, filters: [{ and: filters }] }, scope)).data).toEqual([])
    expect((await layer.execute({ ...keyed, filters: [{ ...filters[0], values: [109] }] }, scope)).data)
      .toEqual([{ 'Productivity.employee': 1, ...totals }])
  }))

it('keeps MIN and MAX of record IDs when both collections repeat', () =>
  withWorkEntries('id', async (layer, _db, scope) => {
    const extrema = ['Productivity.firstId', 'Employees.salary', 'TimeEntries.lastId']
    const expected = { 'Productivity.firstId': 1, 'Employees.salary': 100, 'TimeEntries.lastId': 3 }
    for (const dimensions of [[], ['Productivity.team'], ['Productivity.employee']]) {
      const group = dimensions.length ? { [dimensions[0]]: dimensions[0] === 'Productivity.team' ? 10 : 1 } : {}
      await expect.soft(layer.execute({ measures: extrema, dimensions }, scope)).resolves.toMatchObject({
        data: [{ ...group, ...expected }]
      })
    }
  }))

it('weights every child equally with and without a child HAVING clause', () =>
  withWorkEntries('id', async (layer, db, scope) => {
    db.exec('INSERT INTO entries VALUES (4,2,0)')
    const measures = ['Employees.salary', 'TimeEntries.avgHours']
    const always = { member: 'TimeEntries.avgHours', operator: 'gte' as const, values: [0] }
    for (const filters of [[], [always]]) {
      const result = await layer.execute({ measures, filters }, { ...scope, employee: 2 })
      expect(result.data).toEqual([{ 'Employees.salary': 300, 'TimeEntries.avgHours': 15 }])
    }
    db.exec('UPDATE entries SET hours = 10 WHERE id = 4')
    const distinct = await layer.execute({
      measures: ['Employees.salary', 'TimeEntries.uniqueHours']
    }, { ...scope, employee: 2 })
    expect(distinct.data).toEqual([{ 'Employees.salary': 300, 'TimeEntries.uniqueHours': 3 }])
  }))

it('keeps unmatched people in a headcount and applies a filtered count before averaging entries', () =>
  withWorkEntries('id', async (layer, _db, scope) => {
    const filters = [{ member: 'TimeEntries.id', operator: 'equals' as const, values: [1] }]
    const totals = (counts: string[]) => layer.execute({
      measures: [...counts, 'TimeEntries.hours'], filters
    }, scope).then(result => result.data)
    expect(await totals(['Employees.headcount'])).toEqual([{ 'Employees.headcount': 2, 'TimeEntries.hours': 10 }])
    expect(await totals(['Employees.headcount', 'Employees.higherPaid'])).toEqual([{
      'Employees.headcount': 2, 'Employees.higherPaid': 1, 'TimeEntries.hours': 10
    }])

    const measures = ['Employees.headcount', 'Employees.higherPaid', 'TimeEntries.avgHours']
    expect((await layer.execute({ measures }, scope)).data).toEqual([{
      'Employees.headcount': 2, 'Employees.higherPaid': 1, 'TimeEntries.avgHours': 20
    }])
  }))

it('filters child rows before selecting or filtering the parent total', () =>
  withWorkEntries('id', async (layer, _db, scope) => {
    const measures = ['Employees.salary', 'TimeEntries.hours']
    const entry = { member: 'TimeEntries.id', operator: 'equals' as const, values: [1] }
    const salary = { member: 'Employees.salary', operator: 'gt' as const, values: [150] }
    const missing = { member: 'TimeEntries.id', operator: 'notSet' as const, values: [] }
    expect((await layer.execute({ measures, filters: [entry] }, scope)).data)
      .toEqual([{ 'Employees.salary': 100, 'TimeEntries.hours': 10 }])
    expect((await layer.execute({ measures, filters: [entry, salary] }, scope)).data).toEqual([])
    expect((await layer.execute({ measures, filters: [missing] }, scope)).data)
      .toEqual([{ 'Employees.salary': 200, 'TimeEntries.hours': null }])
  }))

it('keeps the raw hours average when repeated rows cannot change the parent measures', () =>
  withWorkEntries('id', async (layer, db, scope) => {
    db.exec('INSERT INTO entries VALUES (4,2,0)')
    // The four entries average 15. Averaging the two employee averages gives 10.
    const byAverage = (minimum: number) => layer.execute({
      measures: ['Employees.headcount', 'Employees.highest'],
      filters: [{ member: 'TimeEntries.avgHours', operator: 'gt', values: [minimum] }]
    }, { ...scope, employee: 2 }).then(result => result.data)
    expect(await byAverage(14)).toEqual([{ 'Employees.headcount': 2, 'Employees.highest': 200 }])
    expect(await byAverage(15)).toEqual([])
  }))

it.each([false, true])('keeps salary and the hours cutoff when hours are shown or hidden (shown: %s)', shown =>
  withWorkEntries('id', async (layer, db, scope) => {
    db.exec('UPDATE people SET team = 11 WHERE id = 2')
    const measures = shown ? ['Employees.salary', 'TimeEntries.hours'] : ['Employees.salary']
    const totals = { 'Employees.salary': 100, ...(shown && { 'TimeEntries.hours': 60 }) }
    for (const dimensions of [[], ['Employees.id'], ['Productivity.employee']]) {
      const group = dimensions.length ? { [dimensions[0]]: 1 } : {}
      const byHours = (minimum: number) => layer.execute({
        measures, dimensions,
        filters: [{ member: 'TimeEntries.hours', operator: 'gt', values: [minimum] }]
      }, scope).then(result => result.data)
      await expect.soft(byHours(50)).resolves.toEqual([{ ...group, ...totals }])
      await expect.soft(byHours(60)).resolves.toEqual([])
    }
  }))

it.each([false, true])('restricts salary to employees with matching entries before HAVING (hours shown: %s)', shown =>
  withWorkEntries('id', async (layer, db, scope) => {
    db.exec('INSERT INTO entries VALUES (4,2,60)')
    const measures = shown ? ['Employees.salary', 'TimeEntries.hours'] : ['Employees.salary']
    const result = await layer.execute({
      measures,
      filters: [
        { member: 'TimeEntries.id', operator: 'equals', values: [1] },
        { member: 'TimeEntries.hours', operator: 'gt', values: [0] }
      ]
    }, { ...scope, employee: 2 })
    expect(result.data).toEqual([{ 'Employees.salary': 100, ...(shown && { 'TimeEntries.hours': 10 }) }])
  }))

it('uses the same eligible parents for nested HAVING and the returned salary', () =>
  withWorkEntries('id', async (layer, db, scope) => {
    db.exec('INSERT INTO entries VALUES (4,2,60)')
    const query = (limit: number) => layer.execute({
      measures: ['Employees.salary'],
      filters: [
        { member: 'TimeEntries.id', operator: 'equals', values: [1] },
        { and: [
          { member: 'TimeEntries.hours', operator: 'gt', values: [0] },
          { member: 'Employees.salary', operator: 'lt', values: [limit] }
        ] }
      ]
    }, { ...scope, employee: 2 })
    expect((await query(101)).data).toEqual([{ 'Employees.salary': 100 }])
    expect((await query(100)).data).toEqual([])
  }))

it('keeps SQLite comparison rules for distinct inputs and extrema across both owners', () =>
  withWorkEntries('id', async (layer, db, scope) => {
    // SQLite permits text in an INTEGER column. The declared NOCASE comparison still applies.
    db.exec(`
      UPDATE entries SET hours = CASE id WHEN 1 THEN 'a' ELSE 'A' END;
      UPDATE people SET salary = CASE id WHEN 1 THEN 'a' ELSE 'B' END;
    `)
    const measures = ['Employees.lowest', 'Employees.highest']
    const distinct = 'TimeEntries.uniqueHours'
    const filters = [{ member: distinct, operator: 'gt' as const, values: [0] }]
    const visible = await layer.execute({ measures: [...measures, distinct], filters }, scope)
    expect.soft(visible.data).toEqual([{ 'Employees.lowest': 'a', 'Employees.highest': 'B', [distinct]: 1 }])
    const hidden = await layer.execute({
      measures, dimensions: ['Employees.id'], filters: [{ ...filters[0], values: [1] }]
    }, scope)
    expect(hidden.data).toEqual([])
  }))

it('keeps the empty average at zero when several work rows reach the same employee', () =>
  withWorkEntries('id', async (layer, db, scope) => {
    db.exec('DELETE FROM entries')
    for (const shown of [false, true]) {
      const result = await layer.execute({
        measures: shown ? ['Employees.salary', 'TimeEntries.avgHours'] : ['Employees.salary'],
        dimensions: ['Productivity.employee'],
        filters: [{ member: 'TimeEntries.avgHours', operator: 'equals', values: [0] }]
      }, scope)
      expect.soft(result.data).toEqual([{
        'Productivity.employee': 1, 'Employees.salary': 100, ...(shown && { 'TimeEntries.avgHours': 0 })
      }])
    }
  }))

it('uses a fixed subtotal without a declared entry key but refuses an ambiguous filtered join', () =>
  withWorkEntries('id', async (layer, db, scope) => {
    const measures = ['Employees.salary', 'TimeEntries.avgHours']
    const filters = [{ member: 'TimeEntries.avgHours', operator: 'equals' as const, values: [0] }]
    const entry = { member: 'TimeEntries.id', operator: 'equals' as const, values: [1] }
    await expect(layer.execute({ measures, filters: [entry, ...filters] }, scope)).rejects.toMatchObject({
      reasons: [{ code: 'server.errors.mixedAggregateGrain' }]
    })
    db.exec('DELETE FROM entries')
    for (const dimension of ['Employees.id', 'Productivity.employee']) {
      const result = await layer.execute({ measures, dimensions: [dimension], filters }, scope)
      expect(result.data).toContainEqual({ [dimension]: 1, 'Employees.salary': 100, 'TimeEntries.avgHours': 0 })
    }
  }, false))

it('applies a hidden average at the complete entry key', () =>
  withWorkEntries('id', async (layer, _db, scope) => {
    const result = await layer.execute({
      measures: ['Employees.salary'],
      dimensions: ['TimeEntries.id'],
      filters: [{ member: 'TimeEntries.avgHours', operator: 'gt', values: [15] }]
    }, scope)
    expect(result.data).toHaveLength(2)
    expect(result.data).toEqual(expect.arrayContaining([
      { 'TimeEntries.id': 2, 'Employees.salary': 100 },
      { 'TimeEntries.id': 3, 'Employees.salary': 100 }
    ]))
  }))

it('distinguishes missing entries from entries that fail WHERE before evaluating the average', () =>
  withWorkEntries('id', async (layer, db, scope) => {
    db.exec('INSERT INTO people VALUES (3,10,200); INSERT INTO work VALUES (3,2,10,40),(4,3,10,50)')
    const measures = ['Employees.salary', 'TimeEntries.avgHours']
    const missing = { member: 'TimeEntries.id', operator: 'notSet' as const, values: [] }
    const zero = { member: 'TimeEntries.avgHours', operator: 'equals' as const, values: [0] }
    const filtered = await layer.execute({ measures, filters: [missing, zero] }, scope)
    expect(filtered.data).toEqual([{ 'Employees.salary': 400, 'TimeEntries.avgHours': 0 }])
    const entry = { member: 'TimeEntries.id', operator: 'equals' as const, values: [1, 2] }
    const result = await layer.execute({
      measures,
      dimensions: ['Productivity.employee'],
      filters: [entry, zero]
    }, scope)
    expect(result.data).toEqual([])
    const all = await layer.execute({
      measures,
      filters: [
        { or: [missing, entry] },
        { member: 'Employees.id', operator: 'gt', values: [0] },
        { member: 'TimeEntries.avgHours', operator: 'gt', values: [14] }
      ]
    }, scope)
    expect(all.data).toEqual([{ 'Employees.salary': 500, 'TimeEntries.avgHours': 15 }])
  }))

it('counts children with text keys without multiplying the parent budget', async () => {
  const parents = sqliteTable('accounts', { id: text().primaryKey(), org: integer(), budget: integer() })
  const children = sqliteTable('items', { id: text().primaryKey(), org: integer(), account: text() })
  const database = new Database(':memory:')
  try {
    database.exec(`
      CREATE TABLE accounts (id TEXT PRIMARY KEY NOT NULL, org INTEGER, budget INTEGER);
      CREATE TABLE items (id TEXT PRIMARY KEY NOT NULL, org INTEGER, account TEXT);
      INSERT INTO accounts VALUES ('a', 1, 10), ('b', 1, 10), ('c', 2, 99);
      INSERT INTO items VALUES ('x', 1, 'a'), ('y', 1, 'a'), ('z', 2, 'b');
    `)
    const layer = new SemanticLayerCompiler({ drizzle: drizzle(database), engineType: 'sqlite' })
    layer.registerCube(defineCube('Accounts', {
      sql: ctx => ({ from: parents, where: eq(parents.org, Number(ctx.securityContext.org)) }),
      dimensions: {
        id: { name: 'id', sql: parents.id, type: 'string', primaryKey: true },
        org: { name: 'org', sql: parents.org, type: 'number' }
      },
      measures: { budget: { name: 'budget', sql: parents.budget, type: 'sum' } },
      joins: { Items: { targetCube: 'Items', relationship: 'hasMany',
        on: [{ source: parents.id, target: children.account }] } }
    }))
    layer.registerCube(defineCube('Items', {
      sql: ctx => ({ from: children, where: eq(children.org, Number(ctx.securityContext.org)) }),
      dimensions: { id: { name: 'id', sql: children.id, type: 'string', primaryKey: true } },
      measures: { count: { name: 'count', sql: children.id, type: 'count' } }
    }))
    const { data } = await layer.execute({
      measures: ['Accounts.budget', 'Items.count'], dimensions: ['Accounts.org']
    }, { org: 1 })
    expect(data).toEqual([{ 'Accounts.org': 1, 'Accounts.budget': 20, 'Items.count': 2 }])
  } finally {
    database.close()
  }
})
