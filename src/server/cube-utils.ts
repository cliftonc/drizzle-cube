/**
 * Utility functions for cube definitions and query processing
 * Runtime utilities for working with cubes and SQL expressions
 */

import type { AnyColumn } from 'drizzle-orm'
import { and, Column, eq, is, SQL, sql } from 'drizzle-orm'
import { SQLiteTimestamp } from 'drizzle-orm/sqlite-core'
import type {
  BaseQueryDefinition,
  Cube,
  CubeJoin,
  Dimension,
  QueryableRelation,
  QueryContext,
  MultiCubeQueryContext,
  SqlExpression
} from './types/index.js'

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
 * An app's condition in parentheses that hold when it ends in a comment. The
 * closing one starts a new line, so a line comment can't hide it. A block
 * comment that is left open does hide it, and would end in the comment of a
 * later access rule, with that rule inside. The empty comment ends it before
 * the rule, so a parenthesis is missing and the database refuses the query.
 */
export function encloseCondition(condition: SQL): SQL {
  return sql`(${condition}\n)/**/`
}

/**
 * A table of a cube. Raw SQL can end in a comment, which must not hide the join
 * condition or the access rule behind it, so the comment ends right here.
 */
function endComment(relation: QueryableRelation): QueryableRelation {
  return is(relation, SQL) ? sql`${relation}\n/**/` : relation
}

/**
 * A cube's base query for this request, with its security `where`
 * parenthesized so it stays one predicate wherever it is ANDed into a WHERE or
 * JOIN ON clause. A raw template such as
 * sql`${eq(t.org, org)} or ${isNull(t.org)}` would otherwise let the OR bind
 * loosest and escape the conditions around it (GHSA-57v3-9jh5-x27m). Every
 * read of a cube's `sql` for query building goes through here.
 *
 * The condition of a join in the cube's own `sql` is parenthesized as well. It
 * can end in a comment, which must not hide the `where` behind it (see
 * encloseCondition). The closing parenthesis of the `where` doesn't start a new
 * line: in a funnel step it would complete a filter that a comment had cut off,
 * and an error would become a wrong count.
 */
export function resolveCubeBase(cube: Cube, ctx: QueryContext): BaseQueryDefinition {
  const base = cube.sql(ctx)
  return {
    ...base,
    from: endComment(base.from),
    ...(base.joins && {
      joins: base.joins.map(join => ({ ...join, table: endComment(join.table), on: join.on && encloseCondition(join.on) }))
    }),
    ...(base.where && { where: sql`(${base.where})` })
  }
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
 * Compare one pair of join keys. The join's own comparison is parenthesized for
 * the same reason as a cube's `where` (see resolveCubeBase): it is ANDed with
 * the target cube's `where` and with the other key pairs. It can end in a
 * comment too (see encloseCondition).
 */
export function compareJoinKey(
  comparator: CubeJoin['on'][number]['as'],
  source: AnyColumn | SQL,
  target: AnyColumn | SQL
): SQL | undefined {
  if (!comparator) return eq(source as AnyColumn, target)
  // `and()` and `or()` give undefined when every part is left out; the pair is left out too
  const comparison: SQL | undefined = comparator(source as AnyColumn, target as AnyColumn)
  return comparison && encloseCondition(comparison)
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
 * Build the Drizzle join condition for a regular (belongsTo/hasOne/hasMany)
 * join from its symbolic CubeJoin definition. Columns are isolated to prevent
 * Drizzle's mutable queryChunks from corrupting reused expressions. The
 * condition is symmetric, so it is correct for reversed joins as-is.
 *
 * This is the materialization counterpart used by DrizzlePlanBuilder; it
 * mirrors JoinPathResolver.buildJoinCondition(joinDef, null, null).
 */
export function buildRegularJoinCondition(joinDef: CubeJoin): SQL {
  return and(...joinDef.on.map(({ as, source, target }) =>
    compareJoinKey(as, isolateSqlExpression(source), isolateSqlExpression(target))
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
  const sourceConditions = sourceKey.map(({ as, source, target }) => compareJoinKey(as, source, target))
  const targetConditions = targetKey.map(({ as, source, target }) => compareJoinKey(as, source, target))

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
