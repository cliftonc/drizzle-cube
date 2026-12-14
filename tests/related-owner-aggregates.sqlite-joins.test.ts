import Database from 'better-sqlite3'
import { and, eq, sql } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { alias, integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core'
import { expect, it } from 'vitest'
import { SemanticLayerCompiler } from '../src/server/compiler'
import { defineCube } from '../src/server/cube-utils'
import type { SemanticQuery } from '../src/server/types'

it('preserves case-sensitive join matches across SQLite subtotal grouping', async () => {
  const departments = sqliteTable('departments', { id: integer().primaryKey() })
  const budgets = sqliteTable('budgets', {
    id: integer().primaryKey(), departmentId: integer(), code: text(), amount: integer()
  })
  const employees = sqliteTable('employees', { ref: text(), salary: integer() })
  const parent = defineCube('Departments', {
    sql: () => ({ from: departments, where: sql`true`,
      joins: [{ table: budgets, on: eq(departments.id, budgets.departmentId), type: 'inner' }] }),
    dimensions: {
      id: { name: 'id', type: 'number', primaryKey: true, sql: departments.id },
      code: { name: 'code', type: 'string', sql: budgets.code },
      budgetId: { name: 'budgetId', type: 'number', sql: budgets.id }
    },
    measures: { budget: { name: 'budget', type: 'sum', sql: budgets.amount } }
  })
  const child = defineCube('Employees', {
    sql: () => ({ from: employees, where: sql`true` }),
    dimensions: {},
    measures: { average: { name: 'average', type: 'avg', sql: employees.salary } },
    joins: { Departments: { targetCube: parent, relationship: 'belongsTo', sqlJoinType: 'inner',
      on: [{ source: employees.ref, target: budgets.code }] } }
  })
  const database = new Database(':memory:')
  try {
    database.exec(`
      CREATE TABLE departments (id INTEGER PRIMARY KEY);
      CREATE TABLE budgets (id INTEGER PRIMARY KEY, departmentId INTEGER, code TEXT COLLATE NOCASE, amount INTEGER);
      CREATE TABLE employees (ref TEXT COLLATE BINARY, salary INTEGER);
      INSERT INTO departments VALUES (1);
      INSERT INTO budgets VALUES (3, 1, 'A', 100), (4, 1, 'a', 200);
      INSERT INTO employees VALUES ('A', 50), ('a', 70);
    `)
    const layer = new SemanticLayerCompiler({ drizzle: drizzle(database), engineType: 'sqlite' })
    layer.registerCube(child)
    layer.registerCube(parent)
    const measures = ['Employees.average', 'Departments.budget']
    await expect(layer.execute({ measures, dimensions: ['Departments.id', 'Departments.code'] }, {}))
      .rejects.toMatchObject({ reasons: [{ code: 'server.errors.mixedAggregateGrain' }] })
    const { data } = await layer.execute({ measures, dimensions: ['Departments.id', 'Departments.budgetId'],
      order: { 'Departments.budgetId': 'asc' } }, {})
    expect(data).toEqual([
      { 'Departments.id': 1, 'Departments.budgetId': 3, 'Employees.average': 50, 'Departments.budget': 100 },
      { 'Departments.id': 1, 'Departments.budgetId': 4, 'Employees.average': 70, 'Departments.budget': 200 }
    ])
  } finally {
    database.close()
  }
})

it.each(['belongsTo', 'hasMany'] as const)('checks SQLite text join keys on the subtotal base table (%s)', async relationship => {
  const departments = sqliteTable('departments', { id: integer().primaryKey(), code: text(), amount: integer() })
  const employees = sqliteTable('employees', { ref: text(), salary: integer() })
  const parent = defineCube('Departments', {
    sql: () => ({ from: departments, where: sql`true` }),
    dimensions: {
      id: { name: 'id', type: 'number', primaryKey: true, sql: departments.id },
      code: { name: 'code', type: 'string', sql: departments.code }
    },
    measures: { minimum: { name: 'minimum', type: 'min', sql: departments.amount } }
  })
  const child = defineCube('Employees', {
    sql: () => ({ from: employees, where: sql`true` }),
    dimensions: { ref: { name: 'ref', type: 'string', sql: employees.ref } },
    measures: { average: { name: 'average', type: 'avg', sql: employees.salary } },
    joins: { Departments: { targetCube: parent, relationship, sqlJoinType: 'inner',
      on: [{ source: employees.ref, target: departments.code }] } }
  })
  const database = new Database(':memory:')
  try {
    database.exec(`
      CREATE TABLE departments (id INTEGER PRIMARY KEY, code TEXT COLLATE NOCASE, amount INTEGER);
      CREATE TABLE employees (ref TEXT COLLATE BINARY, salary INTEGER);
      INSERT INTO departments VALUES (1, 'A', 100), (2, 'a', 200);
      INSERT INTO employees VALUES ('A', 50), ('a', 70);
    `)
    const layer = new SemanticLayerCompiler({ drizzle: drizzle(database), engineType: 'sqlite' })
    layer.registerCube(child)
    layer.registerCube(parent)
    const measures = ['Employees.average', 'Departments.minimum']
    const reason = { reasons: [{ code: 'server.errors.mixedAggregateGrain' }] }
    for (const dimensions of [['Employees.ref'], ['Departments.code'], []]) {
      await expect(layer.execute({ measures, dimensions }, {})).rejects.toMatchObject(reason)
    }
    await expect(layer.execute({
      measures: ['Departments.minimum'], dimensions: ['Employees.ref'],
      filters: [{ member: 'Employees.average', operator: 'gt', values: [60] }]
    }, {})).rejects.toMatchObject(reason)
    const { data } = await layer.execute({ measures, dimensions: ['Employees.ref', 'Departments.id'],
      order: { 'Departments.id': 'asc' } }, {})
    expect(data).toEqual([
      { 'Employees.ref': 'A', 'Departments.id': 1, 'Employees.average': 50, 'Departments.minimum': 100 },
      { 'Employees.ref': 'a', 'Departments.id': 2, 'Employees.average': 70, 'Departments.minimum': 200 }
    ])
  } finally {
    database.close()
  }
})

it.each(['maximum by code', 'rollup by budget', 'aliased rollup by budget'] as const)('preserves SQLite downstream grain (%s)', async grouping => {
  const departments = sqliteTable('departments', { id: integer().primaryKey() })
  const budgetTable = sqliteTable('budgets', { id: integer().primaryKey(), dept: integer(), code: text(), amount: integer() })
  const budgets = grouping === 'aliased rollup by budget' ? alias(budgetTable, 'budget_alias') : budgetTable
  const employees = sqliteTable('employees', { dept: integer(), salary: integer() })
  const codes = sqliteTable('codes', { id: integer().primaryKey(), code: text(), label: text() })
  const codeCube = defineCube('Codes', {
    sql: () => ({ from: codes, where: sql`true` }),
    dimensions: {
      id: { name: 'id', type: 'number', primaryKey: true, sql: codes.id },
      label: { name: 'label', type: 'string', sql: codes.label }
    },
    measures: {}
  })
  const departmentCube = defineCube('Departments', {
    sql: () => ({ from: departments, where: sql`true`, joins: [
      { table: budgets, on: eq(departments.id, budgets.dept), type: 'inner' }
    ] }),
    dimensions: {
      id: { name: 'id', type: 'number', primaryKey: true, sql: departments.id },
      budgetId: { name: 'budgetId', type: 'number', sql: budgets.id }
    },
    measures: {
      maximum: { name: 'maximum', type: 'max', sql: budgets.amount },
      budget: { name: 'budget', type: 'sum', sql: budgets.amount }
    },
    joins: { Codes: { targetCube: codeCube, relationship: 'belongsTo', sqlJoinType: 'inner',
      on: [{ source: budgets.code, target: codes.code }] } }
  })
  const employeeCube = defineCube('Employees', {
    sql: () => ({ from: employees, where: sql`true` }),
    dimensions: {},
    measures: {
      average: { name: 'average', type: 'avg', sql: employees.salary },
      salary: { name: 'salary', type: 'sum', sql: employees.salary }
    },
    joins: { Departments: { targetCube: departmentCube, relationship: 'belongsTo', sqlJoinType: 'inner',
      on: [{ source: employees.dept, target: departments.id }] } }
  })
  const database = new Database(':memory:')
  try {
    database.exec(`
      CREATE TABLE departments (id INTEGER PRIMARY KEY);
      CREATE TABLE budgets (id INTEGER PRIMARY KEY, dept INTEGER, code TEXT COLLATE NOCASE, amount INTEGER);
      CREATE TABLE employees (dept INTEGER, salary INTEGER);
      CREATE TABLE codes (id INTEGER PRIMARY KEY, code TEXT COLLATE BINARY UNIQUE, label TEXT);
      INSERT INTO departments VALUES (1), (2);
      INSERT INTO budgets VALUES (3, 1, 'A', 100), (4, 1, 'a', 200), (5, 2, 'B', 300);
      INSERT INTO employees VALUES (1, 50), (1, 70), (2, 90);
      INSERT INTO codes VALUES (3, 'a', 'common'), (5, 'b', 'common');
    `)
    const layer = new SemanticLayerCompiler({ drizzle: drizzle(database), engineType: 'sqlite' })
    for (const cube of [employeeCube, departmentCube, codeCube]) layer.registerCube(cube)
    const byCode = { dimensions: ['Codes.id'], order: { 'Codes.id': 'asc' as const } }
    if (grouping === 'maximum by code') {
      const average = await layer.execute({ ...byCode, measures: ['Employees.average', 'Departments.maximum'] }, {})
      expect(average.data).toEqual([
        { 'Codes.id': 3, 'Employees.average': 60, 'Departments.maximum': 200 },
        { 'Codes.id': 5, 'Employees.average': 90, 'Departments.maximum': 300 }
      ])
      return
    }

    database.exec("UPDATE budgets SET code = 'C' WHERE id = 4; INSERT INTO codes VALUES (4, 'c', 'common');")
    const departmentGroups = await layer.execute({
      measures: ['Employees.salary', 'Departments.budget'], dimensions: ['Departments.id'],
      order: { 'Departments.id': 'asc' }
    }, {})
    expect(departmentGroups.data).toEqual([
      { 'Departments.id': 1, 'Employees.salary': 120, 'Departments.budget': 300 },
      { 'Departments.id': 2, 'Employees.salary': 90, 'Departments.budget': 300 }
    ])
    expect((await layer.execute({ ...byCode, measures: ['Employees.salary', 'Departments.maximum'] }, {})).data).toEqual([
      { 'Codes.id': 3, 'Employees.salary': 120, 'Departments.maximum': 100 },
      { 'Codes.id': 4, 'Employees.salary': 120, 'Departments.maximum': 200 },
      { 'Codes.id': 5, 'Employees.salary': 90, 'Departments.maximum': 300 }
    ])
    for (const parent of ['Departments.maximum', 'Departments.budget']) {
      const query = {
        ...byCode, measures: ['Employees.salary', parent],
        dimensions: [...byCode.dimensions, 'Departments.budgetId', ...(parent.endsWith('budget') ? ['Departments.id'] : [])]
      }
      const owner = parent.endsWith('budget')
      expect((await layer.execute(query, {})).data).toEqual([
        { 'Codes.id': 3, 'Departments.budgetId': 3, 'Employees.salary': 120, [parent]: 100, ...(owner ? { 'Departments.id': 1 } : {}) },
        { 'Codes.id': 4, 'Departments.budgetId': 4, 'Employees.salary': 120, [parent]: 200, ...(owner ? { 'Departments.id': 1 } : {}) },
        { 'Codes.id': 5, 'Departments.budgetId': 5, 'Employees.salary': 90, [parent]: 300, ...(owner ? { 'Departments.id': 2 } : {}) }
      ])
    }
    const internalGroups = await layer.execute({
      measures: ['Employees.salary', 'Departments.budget'],
      dimensions: ['Departments.id', 'Departments.budgetId'],
      order: { 'Departments.budgetId': 'asc' }
    }, {})
    expect(internalGroups.data).toEqual([
      { 'Departments.id': 1, 'Departments.budgetId': 3, 'Employees.salary': 120, 'Departments.budget': 100 },
      { 'Departments.id': 1, 'Departments.budgetId': 4, 'Employees.salary': 120, 'Departments.budget': 200 },
      { 'Departments.id': 2, 'Departments.budgetId': 5, 'Employees.salary': 90, 'Departments.budget': 300 }
    ])
    await expect(layer.execute({ measures: ['Employees.salary', 'Departments.maximum'], dimensions: ['Codes.label'] }, {}))
      .rejects.toMatchObject({ reasons: [{ code: 'server.errors.mixedAggregateGrain' }] })
  } finally {
    database.close()
  }
})

it.each(['bare OR', 'parenthesized OR', 'bound comparison'] as const)(
  'keeps internal-join keys and downstream groups at their actual grain (%s)', async condition => {
    const departments = sqliteTable('departments', { id: integer().primaryKey(), preferred: integer() })
    const budgets = sqliteTable('budgets', {
      id: integer().primaryKey(), active: integer(), fallback: integer(), code: integer(), amount: integer()
    })
    const employees = sqliteTable('employees', { budgetId: integer(), salary: integer() })
    const codes = sqliteTable('codes', { id: integer().primaryKey(), label: text() })
    const code = defineCube('Codes', {
      sql: () => ({ from: codes, where: sql`true` }),
      dimensions: { label: { name: 'label', type: 'string', sql: codes.label } },
      measures: {}
    })
    const extra = condition === 'bare OR' ? sql`${budgets.active} = 1 OR ${budgets.fallback} = 1`
      : condition === 'parenthesized OR' ? sql`(${budgets.active} = 1 OR ${budgets.fallback} = 1)`
        : eq(budgets.active, 1)
    const parent = defineCube('Departments', {
      sql: () => ({ from: departments, where: sql`true`, joins: [{
        table: budgets, on: and(eq(departments.preferred, budgets.id), extra)!, type: 'inner'
      }] }),
      dimensions: {
        id: { name: 'id', type: 'number', primaryKey: true, sql: departments.id },
        budgetId: { name: 'budgetId', type: 'number', sql: budgets.id }
      },
      measures: {
        budget: { name: 'budget', type: 'sum', sql: budgets.amount },
        maximum: { name: 'maximum', type: 'max', sql: budgets.amount }
      },
      joins: { Codes: { targetCube: code, relationship: 'belongsTo', sqlJoinType: 'inner',
        on: [{ source: budgets.code, target: codes.id }] } }
    })
    const child = defineCube('Employees', {
      sql: () => ({ from: employees, where: sql`true` }),
      dimensions: {},
      measures: {
        salary: { name: 'salary', type: 'sum', sql: employees.salary },
        average: { name: 'average', type: 'avg', sql: employees.salary }
      },
      joins: { Departments: { targetCube: parent, relationship: 'belongsTo', sqlJoinType: 'inner',
        on: [{ source: employees.budgetId, target: budgets.id }] } }
    })
    const database = new Database(':memory:')
    try {
      database.exec(`
        CREATE TABLE departments (id INTEGER PRIMARY KEY, preferred INTEGER);
        CREATE TABLE budgets (id INTEGER PRIMARY KEY, active INTEGER, fallback INTEGER, code INTEGER, amount INTEGER);
        CREATE TABLE employees (budgetId INTEGER, salary INTEGER);
        CREATE TABLE codes (id INTEGER PRIMARY KEY, label TEXT);
        INSERT INTO departments VALUES (1, 3);
        INSERT INTO budgets VALUES (3, 1, 0, 5, 100), (4, 0, 1, 6, 200);
        INSERT INTO employees VALUES (3, 50);
        INSERT INTO codes VALUES (5, 'Shared'), (6, 'Shared');
      `)
      const layer = new SemanticLayerCompiler({ drizzle: drizzle(database), engineType: 'sqlite' })
      for (const cube of [child, parent, code]) layer.registerCube(cube)
      const keyed = { measures: ['Employees.salary', 'Departments.budget'],
        dimensions: ['Departments.id', 'Departments.budgetId'] }
      expect((await layer.execute(keyed, {})).data).toEqual([
        { 'Departments.id': 1, 'Departments.budgetId': 3, 'Employees.salary': 50, 'Departments.budget': 100 }
      ])
      if (condition !== 'bare OR') {
        expect((await layer.dryRun(keyed, {})).sql).toContain('departments_keys')
      }
      if (condition === 'bound comparison') {
        database.exec(`
          INSERT INTO departments VALUES (2, 4);
          UPDATE budgets SET active = 1 WHERE id = 4;
          INSERT INTO employees VALUES (3, 70), (4, 90);
        `)
        expect((await layer.execute({
          measures: ['Employees.average', 'Departments.maximum'], dimensions: ['Codes.label']
        }, {})).data).toEqual([{ 'Codes.label': 'Shared', 'Employees.average': 70, 'Departments.maximum': 200 }])
      }
    } finally {
      database.close()
    }
  }
)

it('does not repeat a primary measure through a downstream SQLite comparison when HAVING selects the CTE route', async () => {
  const departments = sqliteTable('departments', { id: integer().primaryKey(), code: text(), amount: integer() })
  const employees = sqliteTable('employees', { dept: integer(), salary: integer() })
  const codes = sqliteTable('codes', { id: integer().primaryKey(), code: text(), label: text() })
  const code = defineCube('Codes', {
    sql: () => ({ from: codes, where: sql`true` }),
    dimensions: {
      id: { name: 'id', type: 'number', primaryKey: true, sql: codes.id },
      label: { name: 'label', type: 'string', sql: codes.label }
    },
    measures: {}
  })
  const parent = defineCube('Departments', {
    sql: () => ({ from: departments, where: sql`true` }),
    dimensions: { id: { name: 'id', type: 'number', primaryKey: true, sql: departments.id } },
    measures: { maximum: { name: 'maximum', type: 'max', sql: departments.amount } },
    joins: { Codes: { targetCube: code, relationship: 'belongsTo', sqlJoinType: 'inner',
      on: [{ source: departments.code, target: codes.code }] } }
  })
  const child = defineCube('Employees', {
    sql: () => ({ from: employees, where: sql`true` }),
    dimensions: {},
    measures: { salary: { name: 'salary', type: 'sum', sql: employees.salary } },
    joins: { Departments: { targetCube: parent, relationship: 'belongsTo', sqlJoinType: 'inner',
      on: [{ source: employees.dept, target: departments.id }] } }
  })
  const database = new Database(':memory:')
  try {
    database.exec(`
      CREATE TABLE departments (id INTEGER PRIMARY KEY, code TEXT COLLATE NOCASE, amount INTEGER);
      CREATE TABLE employees (dept INTEGER, salary INTEGER);
      CREATE TABLE codes (id INTEGER PRIMARY KEY, code TEXT COLLATE BINARY UNIQUE, label TEXT);
      INSERT INTO departments VALUES (1, 'A', 100);
      INSERT INTO employees VALUES (1, 50);
      INSERT INTO codes VALUES (3, 'A', 'common'), (4, 'a', 'common');
    `)
    const layer = new SemanticLayerCompiler({ drizzle: drizzle(database), engineType: 'sqlite' })
    for (const cube of [child, parent, code]) layer.registerCube(cube)
    const query: SemanticQuery = {
      measures: ['Employees.salary', 'Departments.maximum'], dimensions: ['Codes.label'],
      filters: [{ member: 'Departments.maximum', operator: 'gt', values: [0] }]
    }
    await expect(layer.execute(query, {})).rejects.toMatchObject({ reasons: [{ code: 'server.errors.mixedAggregateGrain' }] })
    expect((await layer.execute({ ...query, dimensions: ['Codes.id'], order: { 'Codes.id': 'asc' } }, {})).data).toEqual([
      { 'Codes.id': 3, 'Employees.salary': 50, 'Departments.maximum': 100 },
      { 'Codes.id': 4, 'Employees.salary': 50, 'Departments.maximum': 100 }
    ])
  } finally {
    database.close()
  }
})

it.each(['text key', 'text comparison', 'custom comparison'] as const)(
  'refuses a legacy keys rollup without a valid record grain (%s)', async comparison => {
    const departments = sqliteTable('departments', {
      id: comparison === 'text key' ? integer() : integer().primaryKey(), code: text().notNull(), amount: integer()
    },
      table => comparison === 'text key' ? [primaryKey({ columns: [table.code] })] : [])
    const employees = sqliteTable('employees', { dept: integer(), ref: text(), salary: integer() })
    const parent = defineCube('Departments', {
      sql: () => ({ from: departments, where: sql`true` }),
      dimensions: {
        id: { name: 'id', type: 'number', primaryKey: comparison !== 'text key', sql: departments.id },
        code: { name: 'code', type: 'string', primaryKey: comparison === 'text key', sql: departments.code }
      },
      measures: { budget: { name: 'budget', type: 'sum', sql: departments.amount } }
    })
    const child = defineCube('Employees', {
      sql: () => ({ from: employees, where: sql`true` }),
      dimensions: { ref: { name: 'ref', type: 'string', sql: employees.ref } },
      measures: { salary: { name: 'salary', type: 'sum', sql: employees.salary } },
      joins: { Departments: { targetCube: parent, relationship: 'belongsTo', sqlJoinType: 'left', on: [
        comparison === 'custom comparison'
          ? { source: employees.dept, target: departments.id, as: (source, target) => sql`${target} <= ${source}` }
          : { source: employees.ref, target: departments.code }
      ] } }
    })
    const database = new Database(':memory:')
    try {
      database.exec(comparison === 'text key' ? `
        CREATE TABLE departments (id INTEGER, code TEXT NOT NULL COLLATE NOCASE, amount INTEGER,
          PRIMARY KEY (code COLLATE BINARY));
        CREATE TABLE employees (dept INTEGER, ref TEXT COLLATE BINARY, salary INTEGER);
      ` : `
        CREATE TABLE departments (id INTEGER PRIMARY KEY, code TEXT COLLATE BINARY UNIQUE, amount INTEGER);
        CREATE TABLE employees (dept INTEGER, ref TEXT COLLATE NOCASE, salary INTEGER);
      `)
      database.exec("INSERT INTO departments VALUES (1, 'A', 100), (2, 'a', 200); INSERT INTO employees VALUES (2, 'A', 50);")
      const layer = new SemanticLayerCompiler({ drizzle: drizzle(database), engineType: 'sqlite' })
      layer.registerCube(child)
      layer.registerCube(parent)
      await expect(layer.execute({
        measures: ['Employees.salary', 'Departments.budget'],
        dimensions: comparison === 'text key' ? ['Employees.ref'] : []
      }, {})).rejects.toMatchObject({ reasons: [{ code: 'server.errors.mixedAggregateGrain' }] })
    } finally {
      database.close()
    }
  }
)
