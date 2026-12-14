import { Column, Param, SQL, StringChunk, Table, is } from 'drizzle-orm'
import { sameColumn, sameTable } from '../cube-utils.js'
import { bindsValue } from '../predicate-inspection.js'
import type { Cube } from '../types/index.js'
import { orientJoinKeys } from './cte-planner-helpers.js'
import type { OptimiserEngineType } from './optimiser.js'
import { getNonNullablePrimaryKey, isRecordKey } from './table-primary-key.js'
import type { JoinRef } from './types.js'

export function integral(column: Column) {
  return /^(?:(?:tiny|small|medium|big)?int(?:eger)?|(?:small|big)?serial)(?: unsigned)?$/i.test(column.getSQLType())
}

export function exactEquality(left: Column, right: Column, engine?: OptimiserEngineType) {
  return integral(left) && integral(right) ||
    engine === 'postgres' && left.getSQLType() === 'uuid' && right.getSQLType() === 'uuid'
}

export function directEqualityJoin(join: JoinRef) {
  return !join.junctionTable && !join.joinDef.on.some(edge => edge.as)
}

export function groupsRecord(table: Table, grouped: (column: Column) => boolean, engine?: OptimiserEngineType) {
  const keys = getNonNullablePrimaryKey(table, engine)
  return isRecordKey(table, keys, engine) && keys.every(grouped)
}

/** A limited raw predicate can act as a conjunct if its enclosing parentheses are intact. */
function enclosedPredicate(chunks: readonly unknown[]): boolean {
  let depth = 0
  for (const [index, chunk] of chunks.entries()) {
    if (is(chunk, Column) || is(chunk, Param) && bindsValue(chunk)) {
      if (!depth) return false
      continue
    }
    if (!is(chunk, StringChunk)) return false
    const text = chunk.value.join('').trim()
    if (!/^(?:[\s()=<>!+.\d]|\b(?:and|or|is|not|null|true|false)\b)*$/i.test(text)) return false
    for (let offset = 0; offset < text.length; offset++) {
      const character = text[offset]
      if (character === '(') depth++
      else if (depth === 0) return false
      else if (character === ')' && --depth === 0) {
        return index === chunks.length - 1 && offset === text.length - 1
      }
    }
  }
  return false
}

/** Collect bare column equalities that the join condition requires. */
function requiredEqualities(condition: SQL, enclosed = false): [Column, Column][] | undefined {
  const chunks = condition.queryChunks.filter(chunk => !is(chunk, StringChunk) || chunk.value.join('').trim())
  const text = (chunk: unknown) => is(chunk, StringChunk) ? chunk.value.join('').trim().toLowerCase() : ''
  const [first, second, third] = chunks
  if (chunks.length === 3 && text(second) === '=' && is(first, Column) && is(third, Column)) return [[first, third]]
  if (chunks.length === 3 && text(first) === '(' && text(third) === ')' && is(second, SQL)) return requiredEqualities(second, true)
  if (chunks.length === 3 && is(first, Column) && /^(?:=|<>|!=|[<>]=?)$/.test(text(second)) &&
      (is(third, Param) && bindsValue(third) ||
        /^[+-]?\d+(?:\.\d+)?$/.test(text(third)))) return []
  if (chunks.length === 1 && /^(?:true|false|[01])$/.test(text(first))) return []
  // A nested SQL fragment is interpolated without parentheses. An opaque
  // conjunct can change precedence, so it invalidates the whole proof.
  if (chunks.length % 2 && chunks.every((chunk, index) => index % 2
    ? text(chunk) === 'and' || enclosed && text(chunk) === 'or' : is(chunk, SQL))) {
    const equalities: [Column, Column][] = []
    const disjunction = chunks.some(chunk => text(chunk) === 'or')
    for (const chunk of chunks) {
      if (!is(chunk, SQL)) continue
      const required = requiredEqualities(chunk)
      if (!required) return
      if (!disjunction) equalities.push(...required)
    }
    return equalities
  }
  if (text(first).startsWith('(') && enclosedPredicate(chunks)) return []
}

export function joinFixesRecord(table: Table, on: SQL, engine?: OptimiserEngineType) {
  const equalities = requiredEqualities(on)?.filter(([left, right]) => exactEquality(left, right, engine)) ?? []
  return groupsRecord(table, key => equalities.some(([left, right]) =>
    sameColumn(left, key) && !sameTable(right.table, table) ||
    sameColumn(right, key) && !sameTable(left.table, table)
  ), engine)
}

/** Each internal join can contribute at most one row per input record. */
export function joinsKeepBaseGrain(joins: NonNullable<ReturnType<Cube['sql']>['joins']>, engine?: OptimiserEngineType) {
  return joins.every(({ table, on, type }) =>
    is(table, Table) && type !== 'right' && type !== 'full' && joinFixesRecord(table, on, engine))
}

/** A join may fix some components of a key and the group the rest. */
export function joinFixesOtherRole(
  join: JoinRef, reverse: boolean, table: unknown, grouped: (column: Column) => boolean, engine?: OptimiserEngineType
) {
  if (!is(table, Table)) return false
  const reversed = join.relationship !== join.joinDef.relationship
  const keys = orientJoinKeys(join.joinDef.on, reverse !== reversed)
  return groupsRecord(table, column => grouped(column) ||
    keys.some(key => sameColumn(key.targetColumnObj, column) && exactEquality(column, key.sourceColumnObj, engine)), engine)
}
