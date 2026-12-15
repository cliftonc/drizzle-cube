import { describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'

import { CTEBuilder } from '../src/server/builders/cte-builder'
import { SQLiteAdapter } from '../src/server/adapters/sqlite-adapter'
import { DrizzleSqlBuilder } from '../src/server/physical-plan/drizzle-sql-builder'
import { findTimeJoins } from '../src/server/logical-plan/time-join'
import { getTestSchema } from './helpers/test-database'
import type { Cube, PhysicalQueryPlan } from '../src/server/types'

function renderSql(sqlExpr: any): string {
  const rendered = sqlExpr.toQuery({
    escapeName: (name: string) => `"${name}"`,
    escapeParam: (index: number) => `$${index + 1}`,
    escapeString: (value: string) => `'${value.replace(/'/g, "''")}'`
  })
  return rendered.sql
}

describe('CTEBuilder CTE-to-CTE join rewriting', () => {
  it('projects the raw time from the declared role when two CTEs share a table', async () => {
    const { employees } = await getTestSchema()
    const role = (name: string) => ({
      cube: {
        name, sql: () => ({ from: employees, where: eq(employees.organisationId, 1) }), measures: {},
        dimensions: { createdAt: { name: 'createdAt', type: 'time' as const, sql: employees.createdAt } }
      },
      alias: name, cteAlias: name + '_agg', measures: [], cteReason: 'fanOutPrevention' as const, joinKeys: []
    })
    const first = role('First')
    const second = role('Second')
    const target = {
      ...role('Target'),
      joinKeys: [{
        sourceCubeName: 'Second', sourceColumn: 'createdAt', sourceColumnObj: employees.createdAt,
        targetColumn: 'createdAt', targetColumnObj: employees.createdAt
      }]
    }
    const joins = findTimeJoins([first, second, target])
    expect(joins.map(join => join.source.cube.name)).toEqual(['Second'])
    const builder = new CTEBuilder(new DrizzleSqlBuilder(new SQLiteAdapter()))
    const plan: PhysicalQueryPlan = {
      primaryCube: first.cube,
      joinCubes: [{ cube: target.cube, alias: target.alias, joinType: 'inner', joinCondition: eq(employees.id, employees.id) }],
      preAggregationCTEs: [first, second, target]
    }
    const condition = builder.buildCTEJoinCondition(plan.joinCubes[0], target.cteAlias, plan,
      joins.map(join => `${join.source.cube.name}.${join.timeColumn}`))
    expect(renderSql(condition)).toContain('"Second_agg"."createdAt" = "Target_agg"."createdAt"')
  })

  it('uses upstream CTE alias when join source cube is also pre-aggregated', async () => {
    const { employees, departments } = await getTestSchema()

    const departmentsCube = {
      name: 'Departments',
      sql: () => ({ from: departments }),
      dimensions: {
        id: { name: 'id', type: 'number', sql: departments.id, primaryKey: true }
      },
      measures: {}
    } as unknown as Cube

    const employeesCube = {
      name: 'Employees',
      sql: () => ({ from: employees }),
      dimensions: {
        id: { name: 'id', type: 'number', sql: employees.id, primaryKey: true },
        departmentId: { name: 'departmentId', type: 'number', sql: employees.departmentId }
      },
      measures: {}
    } as unknown as Cube

    const queryPlan: PhysicalQueryPlan = {
      primaryCube: departmentsCube,
      joinCubes: [
        {
          cube: employeesCube,
          alias: 'employees',
          joinType: 'left',
          joinCondition: eq(departments.id as any, employees.departmentId as any)
        }
      ],
      preAggregationCTEs: [
        {
          cube: departmentsCube,
          alias: 'departments',
          cteAlias: 'departments_agg',
          joinKeys: [
            {
              sourceColumn: 'id',
              targetColumn: 'id',
              sourceColumnObj: departments.id as any,
              targetColumnObj: departments.id as any
            }
          ],
          measures: ['Departments.totalBudget'],
          cteType: 'aggregate',
          cteReason: 'fanOutPrevention'
        },
        {
          cube: employeesCube,
          alias: 'employees',
          cteAlias: 'employees_agg',
          joinKeys: [
            {
              sourceColumn: 'id',
              targetColumn: 'department_id',
              sourceColumnObj: departments.id as any,
              targetColumnObj: employees.departmentId as any
            }
          ],
          measures: ['Employees.count'],
          cteType: 'aggregate',
          cteReason: 'hasMany'
        }
      ]
    }

    const builder = new CTEBuilder({} as any)
    const joinCondition = builder.buildCTEJoinCondition(
      queryPlan.joinCubes[0],
      'employees_agg',
      queryPlan
    )

    const sqlText = renderSql(joinCondition)
    expect(sqlText).toContain('"departments_agg"."id" = "employees_agg"."department_id"')
    expect(sqlText).not.toContain('"departments"."id" = "employees_agg"."department_id"')
  })
})

