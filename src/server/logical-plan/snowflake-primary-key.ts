import { Column, entityKind, is, type Table } from 'drizzle-orm'

const extraConfigBuilder = Symbol.for('drizzle:ExtraConfigBuilder')
const extraConfigColumns = Symbol.for('drizzle:ExtraConfigColumns')

/** Read the same extra config as drizzle-snowflake without loading the optional driver. */
export function getSnowflakePrimaryKeys(table: Table): { columns: readonly Column[] }[] {
  if (Reflect.get(table.constructor, entityKind) !== 'SnowflakeTable') return []
  const buildConfig: unknown = Reflect.get(table, extraConfigBuilder)
  if (typeof buildConfig !== 'function') return []
  const config: unknown = buildConfig(Reflect.get(table, extraConfigColumns))
  if (typeof config !== 'object' || config === null) return []

  const entries: unknown[] = Array.isArray(config) ? config.flat(1) : Object.values(config)
  const keys: { columns: readonly Column[] }[] = []
  for (const builder of entries) {
    if (typeof builder !== 'object' || builder === null || typeof builder.constructor !== 'function' ||
      Reflect.get(builder.constructor, entityKind) !== 'SnowflakePrimaryKeyBuilder') continue
    const columns: unknown = Reflect.get(builder, 'columns')
    if (Array.isArray(columns) && columns.every((column): column is Column => is(column, Column) && column.table === table)) {
      keys.push({ columns })
    }
  }
  return keys
}
