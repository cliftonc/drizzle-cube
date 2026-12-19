/**
 * Utility functions for cube definitions and query processing
 * Runtime utilities for working with cubes and SQL expressions
 */

import type { AnyColumn, SQLWrapper } from 'drizzle-orm'
import { and, Column, eq, getTableColumns, getTableName, getViewName, getViewSelectedFields, is, isSQLWrapper, Param, sql, SQL, StringChunk, Subquery, Table, View, ViewBaseConfig } from 'drizzle-orm'
import { MySqlDialect } from 'drizzle-orm/mysql-core'
import { SQLiteTimestamp } from 'drizzle-orm/sqlite-core'
import type {
  BaseQueryDefinition,
  QueryableRelation,
  Cube,
  CubeJoin,
  Dimension,
  QueryContext,
  MultiCubeQueryContext,
  SqlExpression
} from './types/index.js'

interface AliasedRelationNames {
  originalName: string
  schema: string | undefined
  alias: string
}

/** Drizzle wraps an aliased column's table again. Views also expose columns through table proxies. */
export function ownsColumn(relation: QueryableRelation, table: Table): boolean {
  if (relation === table) return true
  const owner = aliasedRelationNames(table)
  if (!owner) return false
  const candidate = aliasedRelationNames(relation, true)
  return candidate?.alias === owner.alias && candidate.schema === owner.schema && candidate.originalName === owner.originalName
}

/**
 * Read Drizzle's runtime alias metadata, which its public typings omit. Table
 * metadata lives on symbols Drizzle registers globally (`Symbol.for`); a view's
 * lives on the exported ViewBaseConfig symbol. Every value is checked at
 * runtime, so an unexpected shape reads as "not aliased" instead of a cast.
 */
export function aliasedRelationNames(relation: QueryableRelation, includeView = false): AliasedRelationNames | undefined {
  if (is(relation, Table)) {
    if (Reflect.get(relation, Symbol.for('drizzle:IsAlias')) !== true) {
      return undefined
    }
    return toAliasedNames(
      Reflect.get(relation, Symbol.for('drizzle:OriginalName')),
      Reflect.get(relation, Symbol.for('drizzle:Schema')),
      Reflect.get(relation, Symbol.for('drizzle:Name'))
    )
  }
  if (is(relation, View)) {
    const config: unknown = Reflect.get(relation, ViewBaseConfig)
    if (typeof config !== 'object' || config === null || (!includeView && Reflect.get(config, 'isAlias') !== true)) {
      return undefined
    }
    return toAliasedNames(
      Reflect.get(config, 'originalName'),
      Reflect.get(config, 'schema'),
      Reflect.get(config, 'name')
    )
  }
  return undefined
}

function toAliasedNames(originalName: unknown, schema: unknown, alias: unknown): AliasedRelationNames | undefined {
  if (typeof originalName !== 'string' || typeof alias !== 'string') {
    return undefined
  }
  return { originalName, schema: typeof schema === 'string' ? schema : undefined, alias }
}

export function relationName(relation: QueryableRelation): string | undefined {
  if (is(relation, Table)) return getTableName(relation)
  if (is(relation, View)) return getViewName(relation)
  return is(relation, Subquery) ? relation._.alias : undefined
}

/**
 * Resolve cube reference (handles direct, lazy, and string name references)
 *
 * String references are resolved from the optional `cubes` registry map.
 * Returns `null` when a string ref cannot be resolved (logs a warning).
 */
export function resolveCubeReference(
  ref: Cube | (() => Cube) | string,
  cubes?: Map<string, Cube>
): Cube | null {
  if (typeof ref === 'string') {
    if (!cubes) {
      console.warn(
        `[drizzle-cube] Cannot resolve string cube reference '${ref}': no cube registry provided. Join will be skipped.`
      )
      return null
    }
    const cube = cubes.get(ref)
    if (!cube) {
      console.warn(
        `[drizzle-cube] Cannot resolve cube reference '${ref}': no cube with that name is registered. ` +
        `Registered cubes: ${Array.from(cubes.keys()).join(', ') || '(none)'}. Join will be skipped.`
      )
      return null
    }
    return cube
  }
  return typeof ref === 'function' ? ref() : ref
}

/**
 * Reverse a semantic relationship type for bidirectional join path resolution.
 * When traversing a join edge in reverse (target→source instead of source→target),
 * the relationship semantics flip: belongsTo↔hasMany, hasOne stays hasOne,
 * belongsToMany stays belongsToMany (symmetric).
 */
export function reverseRelationship(relationship: string): string {
  switch (relationship) {
    case 'belongsTo':     return 'hasMany'
    case 'hasMany':       return 'belongsTo'
    case 'hasOne':        return 'hasOne'
    case 'belongsToMany': return 'belongsToMany'
    default:              return relationship
  }
}

/**
 * Derive SQL join type from semantic relationship
 */
export function getJoinType(relationship: string, override?: string): string {
  if (override) return override

  switch (relationship) {
    case 'belongsTo':      return 'inner'  // FK should exist
    case 'hasOne':         return 'left'   // Parent may have no child
    case 'hasMany':        return 'left'   // Parent may have no children
    case 'belongsToMany':  return 'left'   // Many-to-many through junction table
    default:               return 'left'   // Safe default
  }
}

/**
 * DRIZZLE ORM LIMITATION: SQL Object Mutation Protection
 *
 * Create an isolated copy of a SQL expression to prevent mutation issues
 * when the expression will be reused across multiple query contexts.
 *
 * ## Background
 *
 * Drizzle SQL objects are mutable - their internal `queryChunks` array can be
 * modified during query construction. When column objects (like employees.id)
 * are reused across multiple parts of a query (SELECT, WHERE, GROUP BY), this
 * mutation can cause:
 * - Duplicate SQL fragments in generated queries
 * - Incorrect parameter binding order
 * - Query execution failures
 *
 * ## Evidence from Drizzle Source Code
 *
 * Investigation of Drizzle ORM source code (/tmp/drizzle-orm/drizzle-orm/src/sql/sql.ts)
 * revealed:
 *
 * 1. SQL objects have a mutable `queryChunks` array (line 133)
 * 2. The `append()` method directly mutates this array
 * 3. No public `clone()` method exists (only internal SQL.Aliased.clone())
 * 4. The `sql` template function creates NEW arrays but chunks are pushed by reference
 *
 * ## The Double Wrapping Pattern
 *
 * `sql`${sql`${expr}`}`` creates two layers of SQL isolation:
 *
 * **Single wrap** (`sql`${expr}``):
 * - Creates a new SQL object
 * - But queryChunks contains REFERENCES to original objects
 * - Original objects can still be mutated
 *
 * **Double wrap** (`sql`${sql`${expr}`}``):
 * - Inner wrap: Creates fresh SQL from original expression
 * - Outer wrap: Creates complete isolation from shared state
 * - When Drizzle processes nested SQL, it recursively builds from inner chunks
 * - This prevents corruption when SQL expressions are reused
 *
 * ## When to Use
 *
 * - **resolveSqlExpression()**: ALWAYS (expressions may be reused)
 * - **buildMeasureExpression()**: ALWAYS (after resolveSqlExpression)
 * - **New aggregations**: Single wrap OK (creating fresh SQL for first time)
 *
 * ## Alternatives Investigated
 *
 * - ❌ Use Drizzle's clone() - Doesn't exist publicly
 * - ❌ Store SQL factory functions - Still returns same column objects
 * - ❌ Create fresh column references - Impossible, columns are singletons
 * - ❌ Avoid SQL reuse - Unavoidable (same dimension in SELECT, WHERE, GROUP BY)
 *
 * ## Performance Impact
 *
 * - Memory: ~200 bytes per wrap (negligible)
 * - CPU: Two function calls during query building (microseconds)
 * - No runtime query performance impact
 *
 * @param expr - SQL expression that may be reused across query contexts
 * @returns Isolated SQL expression safe for reuse
 */
export function isolateSqlExpression(expr: AnyColumn | SQL): SQL {
  if (expr && typeof expr === 'object') {
    return sql`${sql`${expr}`}`
  }
  return expr as SQL
}

/**
 * Sanitize a property key to prevent prototype pollution.
 * Keys in this codebase come from validated cube field names (e.g., "Cube.measure")
 * but CodeQL cannot trace that validation across module boundaries.
 */
export function safeKey(key: string): string {
  if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
    throw new Error(`Unsafe property key: ${key}`)
  }
  return key
}

/**
 * Helper to resolve SQL expressions with mutation protection
 *
 * Evaluates function-based SQL expressions and applies isolation to prevent
 * Drizzle's internal mutation from corrupting reused SQL objects.
 *
 * @param expr - Column, SQL object, or function that returns one
 * @param ctx - Query context for function evaluation
 * @returns Isolated SQL expression safe for reuse
 */
export function resolveSqlExpression(
  expr: AnyColumn | SQL | ((ctx: QueryContext) => AnyColumn | SQL),
  ctx: QueryContext
): AnyColumn | SQL {
  const result = typeof expr === 'function' ? expr(ctx) : expr
  return isolateSqlExpression(result)
}

/**
 * Resolve a dimension's SQL expression for use in a filter condition.
 *
 * For non-time dimensions, use the raw column so Drizzle preserves column type
 * metadata for proper parameter binding (e.g. UUID columns need type info) — this
 * deliberately bypasses isolateSqlExpression. For time dimensions, keep isolated
 * SQL because normalizeDate() returns strings.
 *
 * Centralises the filter-field resolution that was previously copy-pasted across
 * the filter builder, executor, and funnel/flow/retention builders.
 */
export function resolveFilterFieldExpr(
  dimension: Dimension,
  ctx: QueryContext
): AnyColumn | SQL {
  const expression = typeof dimension.sql === 'function' ? dimension.sql(ctx) : dimension.sql
  // The filter builder isolates SQLite timestamp columns after reading their storage mode.
  return dimension.type === 'time' && !is(expression, SQLiteTimestamp)
    ? isolateSqlExpression(expression)
    : expression
}

/**
 * Parenthesize a member's SQL before a filter operator is applied to it.
 * Drizzle's operators and `and()` don't parenthesize their operands, so a
 * compound member such as `${salary} > 80000 OR ${active}` would otherwise
 * bind looser than the cube's security filter it is ANDed with
 * (GHSA-57v3-9jh5-x27m). A plain column is returned as-is so Drizzle keeps its
 * type metadata for parameter binding.
 */
export function parenthesizeExpression(expr: AnyColumn | SQL): AnyColumn | SQL {
  return is(expr, Column) ? expr : sql`(${expr})`
}

/**
 * A cube's base query for this request, with its security `where`
 * parenthesized so it stays one predicate wherever it is ANDed into a WHERE or
 * JOIN ON clause. A raw template such as
 * sql`${eq(t.org, org)} or ${isNull(t.org)}` would otherwise let the OR bind
 * loosest and escape the conditions around it (GHSA-57v3-9jh5-x27m). Every
 * read of a cube's `sql` for query building goes through here.
 */
export function resolveCubeBase(cube: Cube, ctx: QueryContext): BaseQueryDefinition {
  const base = cube.sql(ctx)
  return {
    ...base,
    ...(base.joins && { joins: base.joins.map(join => ({ ...join, on: conditionInJoin(join.on, ctx) })) }),
    ...(base.where && { where: sql`(${base.where})` })
  }
}

/**
 * A condition as it must be written in a JOIN's ON clause, for conditions that
 * can hold a subquery: a cube's filter, a junction's security, and the joins in
 * a cube's own `sql`.
 *
 * MySQL (seen on 8.4, 26.7 and 26.10) can return rows that the subquery excludes
 * when it turns `IN` or `EXISTS` in the ON clause of an outer join, or of a join
 * inside one, into a semi-join. Whether it does depends on the plan it picks. A
 * function around the condition prevents that, where `IS TRUE` alone does not.
 * The meaning is the same, because ON treats NULL as false.
 */
export function conditionInJoin(condition: SQL, ctx: QueryContext): SQL {
  return isMySql(ctx.db) && hasSubquery(condition) ? sql`coalesce((${condition}), false)` : condition
}

/** Reads the dialect, because `withReplicas()` returns a plain object that is no MySqlDatabase. */
function isMySql(db: QueryContext['db']): boolean {
  return is(Reflect.get(db, 'dialect'), MySqlDialect)
}

function hasSubquery(chunk: unknown): boolean {
  if (Array.isArray(chunk)) return chunk.some(hasSubquery)
  if (is(chunk, SQL)) return chunk.queryChunks.some(hasSubquery)
  if (is(chunk, SQL.Aliased)) return hasSubquery(chunk.sql)
  if (is(chunk, StringChunk)) return chunk.value.some(text => /\b(?:select|table)\b/i.test(text))
  if (is(chunk, Column) || is(chunk, Table) || is(chunk, View) || is(chunk, Param)) return false
  return isSQLWrapper(chunk)
}

/**
 * A junction table's security conditions, each parenthesized for the same
 * reason as a cube's `where` (see resolveCubeBase).
 */
export function resolveJunctionSecurity(
  securitySql: (securityContext: QueryContext['securityContext']) => SQL | SQL[],
  ctx: QueryContext
): SQL[] {
  const security = securitySql(ctx.securityContext)
  return (Array.isArray(security) ? security : [security]).map(condition => sql`(${condition})`)
}

/**
 * Helper to create multi-cube query context
 */
export function createMultiCubeContext(
  baseContext: QueryContext,
  cubes: Map<string, Cube>,
  currentCube: Cube
): MultiCubeQueryContext {
  return {
    ...baseContext,
    cubes,
    currentCube
  }
}

/**
 * Type guard to check if value is a function-based SQL expression
 */
export function isFunctionSqlExpression(
  expr: SqlExpression
): expr is (ctx: QueryContext) => AnyColumn | SQL {
  return typeof expr === 'function'
}

/**
 * Helper function to create cubes
 */
export function defineCube(
  name: string,
  definition: Omit<Cube, 'name'>
): Cube {
  return {
    name,
    ...definition
  }
}

/**
 * Compare one pair of join keys. A custom comparator can return raw SQL with a
 * top-level OR, and `and()` adds no parentheses around its operands. Without
 * these, the OR would bypass the tenant filter in the same ON clause.
 */
export function compareJoinKey(comparator: CubeJoin['on'][number]['as'], source: AnyColumn | SQLWrapper, target: AnyColumn | SQLWrapper): SQL {
  // A comparator is typed for columns. A pre-aggregation's key column is SQL that stands for one.
  const [left, right] = [source as AnyColumn, target as AnyColumn]
  return comparator ? sql`(${comparator(left, right)})` : eq(left, right)
}

/** True when a join links rows by more, less or something else than equal keys. */
export function hasOwnComparison(keys: Array<{ as?: CubeJoin['on'][number]['as'] }>): boolean {
  return keys.some(key => key.as && key.as !== eq)
}

/**
 * Build the Drizzle join condition for a regular (belongsTo/hasOne/hasMany)
 * join from its symbolic CubeJoin definition. A custom comparison needs the
 * declared columns, including their methods. Isolate its resulting SQL to
 * protect reused expressions from Drizzle's mutable queryChunks.
 */
export function buildRegularJoinCondition(joinDef: CubeJoin): SQL {
  return and(...joinDef.on.map(({ as, source, target }) =>
    isolateSqlExpression(compareJoinKey(as, source, target))
  ))!
}

/**
 * Expanded join information for belongsToMany relationships
 */
export interface ExpandedBelongsToManyJoin {
  /** Junction table joins */
  junctionJoins: Array<{
    joinType: 'inner' | 'left' | 'right' | 'full'
    table: any
    condition: SQL
  }>
}

/**
 * Expand a belongsToMany join into junction table joins
 * This converts a many-to-many relationship into two separate joins:
 * 1. Source cube -> Junction table
 * 2. Junction table -> Target cube
 *
 * Junction-table security is intentionally NOT materialized here: it must be
 * applied (in the WHERE clause) at physical-build time from the stored
 * `through.securitySql` function with the request's security context, so the
 * join conditions here are a pure function of the join definition.
 */
export function expandBelongsToManyJoin(
  joinDef: CubeJoin
): ExpandedBelongsToManyJoin {
  if (joinDef.relationship !== 'belongsToMany' || !joinDef.through) {
    throw new Error('expandBelongsToManyJoin can only be called on belongsToMany relationships with through configuration')
  }

  const { table, sourceKey, targetKey } = joinDef.through

  // Build join conditions
  const sourceConditions: SQL[] = []
  for (const joinOn of sourceKey) {
    sourceConditions.push(compareJoinKey(joinOn.as, joinOn.source, joinOn.target))
  }

  const targetConditions: SQL[] = []
  for (const joinOn of targetKey) {
    targetConditions.push(compareJoinKey(joinOn.as, joinOn.source, joinOn.target))
  }

  // Derive join type (belongsToMany uses LEFT joins)
  const joinType = getJoinType('belongsToMany', joinDef.sqlJoinType) as 'inner' | 'left' | 'right' | 'full'

  return {
    junctionJoins: [
      {
        joinType,
        table,
        condition: and(...sourceConditions)!
      },
      {
        joinType,
        table, // This will be replaced with target cube table in query planner
        condition: and(...targetConditions)!
      }
    ]
  }
}

/** The dimensions that together identify a record of the cube. */
export function getPrimaryKeyDimensions(cube: Cube): string[] {
  return Object.entries(cube.dimensions ?? {})
    .filter(([, dimension]) => Boolean(dimension.primaryKey))
    .map(([name]) => name)
}

/** A primary key's name in a CTE. Measures there go by their field, which may be the key's. */
const recordKeyAlias = (dimension: string) => `__pk__${dimension}`

/**
 * What tells the cube's records apart, by the name it has in a CTE: the cube's primary
 * key dimensions, or else the key column of its table. A cube that joins other tables
 * in its own `sql` can repeat its table's records, so only its dimensions tell.
 */
export function getRecordKey(cube: Cube, ctx: QueryContext): Record<string, AnyColumn | SQL> | undefined {
  const dimensions = getPrimaryKeyDimensions(cube)
  if (dimensions.length > 0) {
    return Object.fromEntries(dimensions.map(name => [recordKeyAlias(name), resolveSqlExpression(cube.dimensions[name].sql, ctx)]))
  }
  const { from, joins } = cube.sql(ctx)
  const key = is(from, Table) && !joins?.length ? Object.values(getTableColumns(from)).find(column => column.primary) : undefined
  return key && { [recordKeyAlias(key.name)]: key }
}

export function getJoinedRowKey(base: BaseQueryDefinition): Record<string, AnyColumn | SQL> {
  const columns = (base.joins ?? []).flatMap(({ table }) => {
    const fields: unknown[] = is(table, Table) ? Object.values(getTableColumns(table))
      : is(table, View) ? Object.values(getViewSelectedFields(table))
        : is(table, Subquery) ? Object.keys(table._.selectedFields).map(name => {
          const field = Reflect.get(table, name)
          // An SQL alias alone is ambiguous when two subqueries both project e.g. key0.
          return is(field, SQL.Aliased) ? sql`${sql.identifier(table._.alias)}.${sql.identifier(field.fieldAlias)}` : field
        }) : []
    const key = fields.find(field => is(field, Column) && field.primary)
    return (key ? [key] : fields.filter(field => !is(field, Column) || field.getSQLType() !== 'json')) as Array<AnyColumn | SQL>
  })
  return Object.fromEntries(columns.map((column, i) => [`__row__${i + 1}`, column]))
}
