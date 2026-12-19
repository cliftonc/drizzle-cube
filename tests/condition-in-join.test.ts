/**
 * MySQL can ignore a subquery in a join's ON clause (see conditionInJoin), so
 * the condition is wrapped on every kind of MySQL database object.
 */

import { describe, it, expect } from 'vitest'
import { drizzle as mysql } from 'drizzle-orm/mysql2'
import { eq, inArray, type SQL } from 'drizzle-orm'
import { int, mysqlTable, withReplicas } from 'drizzle-orm/mysql-core'
import { drizzle as postgres } from 'drizzle-orm/postgres-js'
import { conditionInJoin } from '../src/server/cube-utils'
import type { DrizzleDatabase, QueryContext } from '../src/server/types'

const staff = mysqlTable('staff', { id: int('id').primaryKey() })
const members = mysqlTable('members', { staffId: int('staff_id') })
const db = mysql.mock()
const subquery = () => inArray(staff.id, db.select({ id: members.staffId }).from(members))

const written = (condition: SQL, database: DrizzleDatabase) => {
  const context: Pick<QueryContext, 'db'> = { db: database }
  return db.select().from(staff).where(conditionInJoin(condition, context as QueryContext)).toSQL().sql.split(' where ').slice(1).join(' where ')
}

describe('A condition in a join', () => {
  it.each<[string, DrizzleDatabase]>([['MySQL', db], ['MySQL with read replicas', withReplicas(db, [mysql.mock()])]])('is wrapped when it has a subquery on %s', (_name, database) => {
    expect(written(subquery(), database)).toMatch(/^coalesce\(\(.* in \(select .*\)\), false\)$/)
    expect(written(eq(staff.id, 1), database)).not.toContain('coalesce')
  })

  it('stays as written on other engines', () => {
    expect(written(subquery(), postgres.mock())).not.toContain('coalesce')
  })
})
