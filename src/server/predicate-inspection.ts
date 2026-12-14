import { Column, is, isSQLWrapper, Param, Placeholder, SQL, StringChunk } from 'drizzle-orm'
import type { QueryableRelation } from './types/index.js'

const OPERATOR_TEXT = /^(?:[\s(),=<>!]|\b(?:and|or|not|is|null|in|like|ilike|between|true|false)\b)*$/i

/**
 * True only when every part of `filter` is shown to read nothing but
 * `relations`: a column of one of them, a bound value, or operator text. Raw
 * SQL text, an identifier, another relation or its column, and anything else
 * it can't classify make it false, so false means "unknown", not "reads
 * another relation".
 */
export function filterReadsOnly(filter: SQL, relations: readonly QueryableRelation[]): boolean {
  return filter.queryChunks.every(chunk => chunkReadsOnly(chunk, relations))
}

function chunkReadsOnly(chunk: unknown, relations: readonly QueryableRelation[]): boolean {
  if (Array.isArray(chunk)) {
    return chunk.every(item => chunkReadsOnly(item, relations))
  }
  if (is(chunk, SQL)) {
    return filterReadsOnly(chunk, relations)
  }
  if (is(chunk, Column)) {
    return relations.includes(chunk.table)
  }
  if (is(chunk, Param)) {
    return bindsValue(chunk)
  }
  if (is(chunk, StringChunk)) {
    return chunk.value.every(text => OPERATOR_TEXT.test(text))
  }
  return is(chunk, Placeholder) || ['string', 'number', 'boolean', 'bigint'].includes(typeof chunk)
}

/** True when the parameter's encoder gives a driver value, not SQL of its own. */
export function bindsValue(param: Param): boolean {
  if (param.value === null) {
    return true
  }
  try {
    return !isSQLWrapper(param.encoder.mapToDriverValue(param.value))
  } catch {
    return false
  }
}
