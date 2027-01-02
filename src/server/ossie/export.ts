/**
 * drizzle-cube → Apache Ossie export.
 *
 * Turns live cube definitions into one Ossie semantic-model document. Pure and
 * DB-free: cube `sql` functions run against a stub context and their Drizzle
 * SQL is rendered with the engine's dialect. Anything Ossie cannot express is
 * either kept in a `DRIZZLE_CUBE` non-portable extension or reported as a
 * warning, never dropped silently. See `src/server/ossie/CLAUDE.md`.
 */

import { Column, getTableColumns, is, Table, type AnyColumn, type SQL } from 'drizzle-orm'
import { resolveCubeReference, resolveSqlExpression } from '../cube-utils.js'
import { createDatabaseAdapter } from '../database-utils.js'
import { readDimensionCategorySettings } from '../dimension-category-meta.js'
import type { SecurityContext } from '../types/core.js'
import type { BaseQueryDefinition, Cube, CubeJoin, Dimension, Measure, QueryContext } from '../types/cube.js'
import type { DrizzleDatabase } from '../types/core.js'
import { isAggregateMeasureType, parseAggregate, renderAggregate, type AggregateMeasureType } from './aggregates.js'
import {
  columnTable,
  CONTEXT_SENTINEL,
  createRenderDialect,
  ENGINE_DIALECT,
  renderExpression,
  tableBaseName,
  tableSourceName,
  type OssieEngine,
  type RenderedExpression
} from './render-sql.js'
import { formatIdentifier, formatName } from './sql-tokens.js'
import {
  DRIZZLE_CUBE_VENDOR,
  OSSIE_DATA_TYPES,
  OSSIE_SPEC_VERSION,
  type OssieAiContextObject,
  type OssieDataType,
  type OssieDataset,
  type OssieExpression,
  type OssieField,
  type OssieJsonObject,
  type OssieJsonValue,
  type OssieMetric,
  type OssieModel,
  type OssieNonportableExtension,
  type OssieRelationship,
  type OssieWarning
} from './types.js'
import { isJsonValue } from './validate.js'

export interface OssieExportOptions {
  /** Ossie model `name`. */
  name: string
  /** Engine whose Drizzle dialect renders SQL expressions. */
  engine: OssieEngine
  description?: string
  /**
   * Values for `securityContext` while cube `sql` functions run. Keys not
   * given resolve to sentinels, so tenant filters are recognised by key.
   */
  securityContext?: SecurityContext
}

export interface OssieExportResult {
  model: OssieModel
  warnings: OssieWarning[]
}

/** Measure types that only exist as post-aggregation window calculations. */
const WINDOW_TYPES = new Set(['runningTotal', 'lag', 'lead', 'rank', 'denseRank', 'rowNumber', 'ntile', 'firstValue', 'lastValue', 'movingAvg', 'movingSum'])

type Obj = { [key: string]: unknown }

function isObject(value: unknown): value is Obj {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** The `ossie` block import writes into a member's `meta`. */
function ossieMeta(meta: Record<string, unknown> | undefined): Obj {
  const value = meta?.ossie
  return isObject(value) ? value : {}
}

function metaString(meta: Obj, key: string): string | undefined {
  const value = meta[key]
  return typeof value === 'string' ? value : undefined
}

function metaDatatype(meta: Obj): OssieDataType | undefined {
  return OSSIE_DATA_TYPES.find((candidate) => candidate === meta.datatype)
}

/** JSON-safe copy of user `meta`, without the converter's own `ossie` block. */
function userMeta(meta: Record<string, unknown> | undefined): OssieJsonObject | undefined {
  if (!meta) return undefined
  const result: OssieJsonObject = {}
  for (const [key, value] of Object.entries(meta)) {
    if (key !== 'ossie' && isJsonValue(value)) result[key] = value
  }
  return Object.keys(result).length > 0 ? result : undefined
}

function compact(data: { [key: string]: OssieJsonValue | undefined }): OssieJsonObject | undefined {
  const result: OssieJsonObject = {}
  for (const [key, value] of Object.entries(data)) {
    if (value !== undefined) result[key] = value
  }
  return Object.keys(result).length > 0 ? result : undefined
}

function extension(data: OssieJsonObject | undefined): OssieNonportableExtension[] | undefined {
  return data ? [{ vendor_name: DRIZZLE_CUBE_VENDOR, data }] : undefined
}

function aiContext(synonyms: string[] | undefined, examples?: string[]): OssieAiContextObject | undefined {
  const context: OssieAiContextObject = {}
  if (synonyms && synonyms.length > 0) context.synonyms = [...synonyms]
  if (examples && examples.length > 0) context.examples = [...examples]
  return Object.keys(context).length > 0 ? context : undefined
}

function sameName(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase()
}

/** Logical Ossie type of a Drizzle column, from its column class. */
export function columnDatatype(column: Column): OssieDataType | undefined {
  const type = column.columnType.replace(/^(Pg|MySql|SQLite|SingleStore|Gel)/, '').toLowerCase()
  if (/timestamp|datetime/.test(type)) {
    return 'withTimezone' in column && column.withTimezone === true ? 'DateTimeTz' : 'DateTime'
  }
  if (/date/.test(type)) return 'Date'
  if (/time/.test(type)) return 'Time'
  if (/bool/.test(type)) return 'Boolean'
  if (/int|serial/.test(type)) return 'Integer'
  if (/numeric|decimal/.test(type)) return 'Decimal'
  if (/real|double|float/.test(type)) return 'Float'
  if (/text|char|uuid|enum|string/.test(type)) return 'String'
  if (/json/.test(type)) return 'Opaque'
  return undefined
}

function dimensionDatatype(dimension: Dimension, expr: AnyColumn | SQL): OssieDataType | undefined {
  const explicit = metaDatatype(ossieMeta(dimension.meta))
  if (explicit) return explicit
  if (ossieMeta(dimension.meta).untyped === true) return undefined
  if (is(expr, Column)) {
    const fromColumn = columnDatatype(expr)
    if (fromColumn) return fromColumn
  }
  switch (dimension.type) {
    case 'string': return 'String'
    case 'number': return 'Decimal'
    case 'boolean': return 'Boolean'
    case 'time': return 'DateTime'
  }
}

const TEMPORAL: ReadonlySet<OssieDataType> = new Set(['Date', 'Time', 'DateTime', 'DateTimeTz'])

/** A DB-free `QueryContext`: unknown security-context keys become sentinels. */
function stubContext(engine: OssieEngine, given: SecurityContext): QueryContext {
  const adapter = createDatabaseAdapter(engine)
  const securityContext = new Proxy<SecurityContext>({ ...given }, {
    get(target, key) {
      if (typeof key !== 'string') return undefined
      return key in target ? target[key] : `${CONTEXT_SENTINEL}${key}`
    }
  })
  const refuse = (): never => {
    throw new Error('Ossie export does not connect to a database; cube definitions must not query `ctx.db` while being described.')
  }
  const db: DrizzleDatabase = { select: refuse, insert: refuse, update: refuse, delete: refuse, $with: refuse, with: refuse }
  return {
    db,
    securityContext,
    cast: (fieldExpr, targetType) => adapter.castToType(fieldExpr, targetType),
    tryCast: (fieldExpr, targetType) => adapter.tryCastToType(fieldExpr, targetType)
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Per-cube state shared by fields, metrics and relationships. */
interface DatasetState {
  cube: Cube
  dataset: OssieDataset
  fields: OssieField[]
  metrics: OssieMetric[]
  ownTable?: string
  table?: Table
  /** source column → field name, for fields that are exactly one column */
  fieldByColumn: Map<string, string>
  /** Columns referenced by joins, with their Drizzle column for the datatype. */
  extra: Map<string, Column>
  /** normalised dataset-scope SQL → field name, for computed fields */
  fieldBySql: Map<string, string>
}

interface MetricExpression {
  sql: string
  portable: boolean
  sourceColumns?: OssieJsonObject
}

/** `COUNT(1)` is how drizzle-cube spells a row count; Ossie writes `COUNT(*)`. */
function countArgument(type: AggregateMeasureType, argument: RenderedExpression | undefined): string | undefined {
  return type === 'count' && argument?.sql === '1' ? undefined : argument?.sql
}

/** Strip whitespace differences and redundant outer parentheses, to compare rendered SQL. */
function normaliseSql(text: string): string {
  let sql = text.replace(/\s+/g, ' ').trim()
  while (sql.startsWith('(') && sql.endsWith(')') && wrapsWhole(sql)) sql = sql.slice(1, -1).trim()
  return sql
}

function wrapsWhole(sql: string): boolean {
  let depth = 0
  for (let index = 0; index < sql.length; index += 1) {
    if (sql[index] === '(') depth += 1
    if (sql[index] === ')') depth -= 1
    if (depth === 0 && index < sql.length - 1) return false
  }
  return true
}

/** Relationship name recorded by import in `meta.ossie.relationships[joinName]`. */
function recordedRelationshipName(cube: Cube, joinName: string): string | undefined {
  const names = ossieMeta(cube.meta).relationships
  if (typeof names !== 'object' || names === null || Array.isArray(names)) return undefined
  const name: unknown = Object.entries(names).find(([key]) => key === joinName)?.[1]
  return typeof name === 'string' ? name : undefined
}

function uniqueRelationshipName(relationships: OssieRelationship[], base: string): string {
  let name = base
  for (let suffix = 2; relationships.some((relationship) => sameName(relationship.name, name)); suffix += 1) name = `${base}_${suffix}`
  return name
}

class OssieExporter {
  private readonly warnings: OssieWarning[] = []
  private readonly dialect
  private readonly ctx: QueryContext
  private readonly contextValues = new Map<unknown, string>()
  private readonly cubesByName: Map<string, Cube>
  private readonly states = new Map<string, DatasetState>()
  private readonly modelMetrics: OssieMetric[] = []

  constructor(private readonly cubes: Cube[], private readonly options: OssieExportOptions) {
    this.dialect = createRenderDialect(options.engine)
    this.ctx = stubContext(options.engine, options.securityContext ?? {})
    for (const [key, value] of Object.entries(options.securityContext ?? {})) {
      if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') this.contextValues.set(value, key)
    }
    this.cubesByName = new Map(cubes.map((cube) => [cube.name, cube]))
  }

  private warn(code: string, message: string, dataset?: string, member?: string): void {
    this.warnings.push({ code, message, ...(dataset ? { dataset } : {}), ...(member ? { member } : {}) })
  }

  run(): OssieExportResult {
    for (const cube of this.cubes) this.states.set(cube.name, this.describeCube(cube))
    for (const state of this.states.values()) this.describeMeasures(state)
    const relationships = this.describeJoins()
    const datasets = Array.from(this.states.values()).map((state) => this.finishDataset(state))
    const model: OssieModel = {
      version: OSSIE_SPEC_VERSION,
      name: this.options.name,
      ...(this.options.description ? { description: this.options.description } : {}),
      datasets
    }
    if (relationships.length > 0) model.relationships = relationships
    if (this.modelMetrics.length > 0) model.metrics = this.modelMetrics
    return { model, warnings: this.warnings }
  }

  private datasetName(cube: Cube): string {
    return metaString(ossieMeta(cube.meta), 'name') ?? cube.name
  }

  private render(expr: AnyColumn | SQL, ownTable: string | undefined, mapColumn?: (column: string) => string): RenderedExpression {
    return renderExpression(this.dialect, expr, { ownTable, contextValues: this.contextValues, mapColumn })
  }

  // ---------------------------------------------------------------------------
  // Datasets and fields
  // ---------------------------------------------------------------------------

  private describeCube(cube: Cube): DatasetState {
    const name = this.datasetName(cube)
    let base: BaseQueryDefinition | undefined
    try {
      base = cube.sql(this.ctx)
    } catch (error) {
      this.warn('cube_sql_failed', `Cube '${cube.name}' sql() threw (${errorMessage(error)}); its source was taken from its dimension columns and its security filter is not recorded. Pass a security context with the values it expects.`, name)
    }
    const table = base && is(base.from, Table) ? base.from : this.tableFromDimensions(cube)
    const ownTable = table ? tableBaseName(table) : undefined
    const source = metaString(ossieMeta(cube.meta), 'source') ?? this.describeSource(cube, base, table)

    const dataset: OssieDataset = { name, source }
    const state: DatasetState = { cube, dataset, fields: [], metrics: [], ownTable, table, fieldByColumn: new Map(), extra: new Map(), fieldBySql: new Map() }
    const primaryKey: string[] = []
    for (const [key, dimension] of Object.entries(cube.dimensions)) {
      const field = this.describeDimension(state, key, dimension)
      if (!field) continue
      state.fields.push(field)
      if (dimension.primaryKey) primaryKey.push(field.name)
    }
    if (primaryKey.length > 0) dataset.primary_key = primaryKey
    if (cube.description) dataset.description = cube.description
    const context = aiContext(undefined, cube.exampleQuestions)
    if (context) dataset.ai_context = context

    const security = base?.where ? this.describeSecurity(base.where, table, name) : undefined
    const hierarchies = cube.hierarchies
      ? Object.values(cube.hierarchies).map((hierarchy) => compact({ name: hierarchy.name, title: hierarchy.title, levels: [...hierarchy.levels] }) ?? {})
      : undefined
    state.dataset.nonportable_extensions = extension(compact({
      // Ossie datasets have no display name, so the cube title rides here.
      title: cube.title,
      security,
      hierarchies,
      public: cube.public,
      avoidJoinThrough: cube.avoidJoinThrough,
      sqlAlias: cube.sqlAlias,
      dataSource: cube.dataSource,
      meta: userMeta(cube.meta)
    }))
    return state
  }

  private tableFromDimensions(cube: Cube): Table | undefined {
    for (const dimension of Object.values(cube.dimensions)) {
      if (typeof dimension.sql === 'function') continue
      const table = columnTable(dimension.sql)
      if (table) return table
    }
    return undefined
  }

  private describeSource(cube: Cube, base: BaseQueryDefinition | undefined, table: Table | undefined): string {
    if (table) return tableSourceName(table)
    if (base && !is(base.from, Table)) {
      this.warn('unsupported_source', `Cube '${cube.name}' reads from a view, subquery or SQL fragment; Ossie needs a table or SELECT source, so the cube name is used as a placeholder source.`, cube.name)
    }
    return cube.name
  }

  /** Record a tenant filter: `column = securityContext.key` is kept structurally, anything else as SQL text. */
  private describeSecurity(where: SQL, table: Table | undefined, dataset: string): OssieJsonObject {
    const rendered = this.render(where, table ? tableBaseName(table) : undefined)
    const column = rendered.columns[0]
    const contextKey = rendered.contextKeys[0]
    if (rendered.columns.length === 1 && rendered.contextKeys.length === 1 && column && contextKey &&
      rendered.foreignColumns.length === 0 && rendered.sql === `${formatIdentifier(column)} = :securityContext.${contextKey}`) {
      const tableColumn = table ? Object.values(getTableColumns(table)).find((candidate) => candidate.name === column) : undefined
      const datatype = tableColumn ? columnDatatype(tableColumn) : undefined
      return { column, contextProperty: contextKey, ...(datatype ? { datatype } : {}) }
    }
    this.warn('security_filter_not_portable', `The security filter of '${dataset}' is not a single column = context-value comparison; it is recorded as SQL text and import will not regenerate it.`, dataset)
    return { sql: rendered.sql }
  }

  private expression(rendered: RenderedExpression, portable: boolean): OssieExpression {
    const dialectEntry = { dialect: ENGINE_DIALECT[this.options.engine], expression: rendered.sql }
    if (!portable) return { nonportable_dialects: [dialectEntry] }
    return rendered.isBareColumn ? { sql: rendered.sql } : { sql: rendered.sql, nonportable_dialects: [dialectEntry] }
  }

  private describeDimension(state: DatasetState, key: string, dimension: Dimension): OssieField | undefined {
    const datasetName = state.dataset.name
    const meta = ossieMeta(dimension.meta)
    const name = metaString(meta, 'name') ?? key
    let expr: AnyColumn | SQL
    try {
      expr = resolveSqlExpression(dimension.sql, this.ctx)
    } catch (error) {
      this.warn('dimension_sql_failed', `Dimension '${key}' could not be evaluated (${errorMessage(error)}); skipped.`, datasetName, key)
      return undefined
    }
    const rendered = this.render(expr, state.ownTable)
    const portable = rendered.contextKeys.length === 0 && rendered.foreignColumns.length === 0
    if (!portable) {
      this.warn('dimension_not_portable', `Dimension '${key}' reads the security context or another table; it is exported only as ${ENGINE_DIALECT[this.options.engine]} SQL.`, datasetName, key)
    }
    const field: OssieField = { name, expression: this.expression(rendered, portable) }
    const sourceColumn = rendered.columns[0]
    if (rendered.isBareColumn && sourceColumn !== undefined && !state.fieldByColumn.has(sourceColumn)) state.fieldByColumn.set(sourceColumn, name)
    if (!rendered.isBareColumn && portable && !state.fieldBySql.has(normaliseSql(rendered.sql))) state.fieldBySql.set(normaliseSql(rendered.sql), name)

    const datatype = dimensionDatatype(dimension, is(dimension.sql, Column) ? dimension.sql : expr)
    if (datatype) field.datatype = datatype
    // Always emit the dimension block: other converters read its absence as "a fact".
    const isTime = dimension.type === 'time'
    field.dimension = isTime ? { is_time: true } : datatype && TEMPORAL.has(datatype) ? { is_time: false } : {}
    if (dimension.title) field.display_name = dimension.title
    if (dimension.description) field.description = dimension.description
    const context = aiContext(dimension.synonyms)
    if (context) field.ai_context = context
    if (dimension.shown === false) field.extended_metadata = { hidden: true }

    let correlatesOn: string | undefined
    if (dimension.correlatesOn) correlatesOn = this.render(dimension.correlatesOn, state.ownTable).sql
    field.nonportable_extensions = extension(compact({
      type: this.recoveredDimensionType(datatype, isTime) === dimension.type ? undefined : dimension.type,
      format: dimension.format,
      granularities: dimension.granularities ? [...dimension.granularities] : undefined,
      fillMissingDates: dimension.fillMissingDates,
      correlatesOn,
      ...(dimension.type === 'string' && readDimensionCategorySettings(dimension)),
      meta: userMeta(dimension.meta)
    }))
    if (!field.nonportable_extensions) delete field.nonportable_extensions
    return field
  }

  /** The dimension type import would derive; the extension records the type only when it differs. */
  private recoveredDimensionType(datatype: OssieDataType | undefined, isTime: boolean): Dimension['type'] {
    if (isTime) return 'time'
    if (datatype === 'Integer' || datatype === 'Decimal' || datatype === 'Float') return 'number'
    if (datatype === 'Boolean') return 'boolean'
    return 'string'
  }

  /** A field naming `column`, adding a hidden one when no dimension exposes it. */
  private ensureField(state: DatasetState, column: Column): string {
    const existing = state.fieldByColumn.get(column.name)
    if (existing) return existing
    let name = column.name
    let suffix = 2
    while (state.fields.some((field) => sameName(field.name, name))) {
      name = `${column.name}_${suffix}`
      suffix += 1
    }
    const field: OssieField = {
      name,
      expression: { sql: formatIdentifier(column.name) },
      dimension: {},
      extended_metadata: { hidden: true },
      nonportable_extensions: extension({ role: 'join_key' })
    }
    const datatype = columnDatatype(column)
    if (datatype) field.datatype = datatype
    state.fields.push(field)
    state.fieldByColumn.set(column.name, name)
    return name
  }

  // ---------------------------------------------------------------------------
  // Metrics
  // ---------------------------------------------------------------------------

  private describeMeasures(state: DatasetState): void {
    for (const [key, measure] of Object.entries(state.cube.measures)) {
      const meta = ossieMeta(measure.meta)
      if (metaString(meta, 'partOf')) continue // rendered inline into the calculated metric it belongs to
      if (meta.generated === true) continue // the baseline count import adds; not part of the Ossie model
      if (measure.type === 'calculated' || measure.calculatedSql) {
        this.describeCalculated(state, key, measure)
        continue
      }
      if (WINDOW_TYPES.has(measure.type) || measure.rollingWindow || measure.windowConfig) {
        this.warn('measure_not_portable', `Measure '${key}' (${measure.type}) is a window or rolling calculation with no Ossie form; skipped.`, state.dataset.name, key)
        continue
      }
      const modelScope = meta.scope === 'model'
      const expression = this.aggregateExpression(state, key, measure, modelScope)
      if (!expression) continue
      const metric = this.metricShell(state, key, measure, expression, modelScope)
      if (modelScope) this.modelMetrics.push(metric)
      else state.metrics.push(metric)
    }
  }

  /** Column spelling inside a metric: a field name, or `source.column` for undeclared columns. */
  private metricColumn(state: DatasetState, modelScope: boolean): (column: string) => string {
    return (column) => {
      const field = state.fieldByColumn.get(column)
      if (modelScope) {
        const name = field ?? this.ensureFieldByName(state, column)
        return `${formatName(state.dataset.name)}.${formatName(name)}`
      }
      return field ? formatName(field) : `source.${formatIdentifier(column)}`
    }
  }

  /** Model-scoped metrics can only reach fields, so expose a referenced raw column as a hidden field. */
  private ensureFieldByName(state: DatasetState, column: string): string {
    for (const dimension of Object.values(state.cube.dimensions)) {
      if (is(dimension.sql, Column) && dimension.sql.name === column) return this.ensureField(state, dimension.sql)
    }
    for (const measure of Object.values(state.cube.measures)) {
      if (measure.sql && is(measure.sql, Column) && measure.sql.name === column) return this.ensureField(state, measure.sql)
    }
    const name = column
    state.fields.push({ name, expression: { sql: formatIdentifier(column) }, dimension: {}, extended_metadata: { hidden: true }, nonportable_extensions: extension({ role: 'join_key' }) })
    state.fieldByColumn.set(column, name)
    return name
  }

  private aggregateExpression(state: DatasetState, key: string, measure: Measure, modelScope: boolean): MetricExpression | undefined {
    const datasetName = state.dataset.name
    if (!isAggregateMeasureType(measure.type) && measure.type !== 'number') {
      this.warn('measure_not_portable', `Measure '${key}' has type '${measure.type}', which has no Ossie aggregate; skipped.`, datasetName, key)
      return undefined
    }
    const rendered = this.renderMeasureParts(state, key, measure, modelScope)
    if (!rendered) return undefined
    const { argument, filters } = rendered
    const parts = [argument, ...filters].filter((part): part is RenderedExpression => part !== undefined)
    const portable = parts.every((part) => part.contextKeys.length === 0 && part.foreignColumns.length === 0)
    if (!portable) this.warn('measure_not_portable', `Measure '${key}' reads the security context or another table; it is exported only as ${ENGINE_DIALECT[this.options.engine]} SQL.`, datasetName, key)
    if (measure.type === 'number' && !argument) {
      this.warn('measure_not_portable', `Measure '${key}' has type 'number' but no sql; skipped.`, datasetName, key)
      return undefined
    }
    let sqlText = measure.type === 'number' ? argument?.sql ?? '' : renderAggregate(measure.type, countArgument(measure.type, argument), {
      useSample: measure.statisticalConfig?.useSample,
      percentile: measure.statisticalConfig?.percentile
    })
    if (filters.length > 0) {
      const predicate = filters.length === 1 ? filters[0]?.sql ?? '' : filters.map((filter) => `(${filter.sql})`).join(' AND ')
      sqlText = `${sqlText} FILTER (WHERE ${predicate})`
    }
    const sourceColumns = this.sourceColumnTypes(state, parts.flatMap((part) => part.columns))
    return { sql: sqlText, portable, ...(sourceColumns ? { sourceColumns } : {}) }
  }

  /** Render a measure's argument and filters; undefined (with a warning) when one throws. */
  private renderMeasureParts(state: DatasetState, key: string, measure: Measure, modelScope: boolean): { argument?: RenderedExpression; filters: RenderedExpression[] } | undefined {
    const mapColumn = this.metricColumn(state, modelScope)
    let stage = 'measure_sql_failed'
    try {
      const expr = measure.sql ? resolveSqlExpression(measure.sql, this.ctx) : undefined
      const argument = expr ? this.fieldArgument(state, expr, modelScope) ?? this.render(expr, state.ownTable, mapColumn) : undefined
      stage = 'measure_filter_failed'
      const filters = (measure.filters ?? []).map((filter) => this.render(filter(this.ctx), state.ownTable, mapColumn))
      return { argument, filters }
    } catch (error) {
      const what = stage === 'measure_sql_failed' ? `Measure '${key}' could not be evaluated` : `A filter of measure '${key}' could not be evaluated`
      this.warn(stage, `${what} (${errorMessage(error)}); ${stage === 'measure_sql_failed' ? 'skipped' : 'measure skipped'}.`, state.dataset.name, key)
      return undefined
    }
  }

  /**
   * A measure over exactly a computed field's expression references the field
   * (`SUM(total_usd)`) rather than repeating its SQL over the raw columns.
   */
  private fieldArgument(state: DatasetState, expr: AnyColumn | SQL, modelScope: boolean): RenderedExpression | undefined {
    const raw = this.render(expr, state.ownTable)
    const field = raw.isBareColumn ? undefined : state.fieldBySql.get(normaliseSql(raw.sql))
    if (!field) return undefined
    const sql = modelScope ? `${formatName(state.dataset.name)}.${formatName(field)}` : formatName(field)
    return { sql, columns: [], foreignColumns: [], contextKeys: [], isBareColumn: false }
  }

  /** Types of raw `source.column` references, so import can declare those columns correctly. */
  private sourceColumnTypes(state: DatasetState, columns: string[]): OssieJsonObject | undefined {
    const table = state.table
    if (!table) return undefined
    const types: OssieJsonObject = {}
    for (const column of columns) {
      if (state.fieldByColumn.has(column)) continue
      const tableColumn = Object.values(getTableColumns(table)).find((candidate) => candidate.name === column)
      const datatype = tableColumn ? columnDatatype(tableColumn) : undefined
      if (datatype) types[column] = datatype
    }
    return Object.keys(types).length > 0 ? types : undefined
  }


  private metricShell(state: DatasetState, key: string, measure: Measure, expression: MetricExpression, modelScope: boolean): OssieMetric {
    const meta = ossieMeta(measure.meta)
    const name = this.metricName(state, metaString(meta, 'name') ?? key, modelScope)
    const dialect = ENGINE_DIALECT[this.options.engine]
    const metric: OssieMetric = {
      name,
      expression: expression.portable ? { sql: expression.sql } : { nonportable_dialects: [{ dialect, expression: expression.sql }] }
    }
    const datatype = metaDatatype(meta) ?? (measure.type === 'count' || measure.type === 'countDistinct' || measure.type === 'countDistinctApprox' ? 'Integer' : undefined)
    if (datatype) metric.datatype = datatype
    if (measure.title) metric.display_name = measure.title
    if (measure.description) metric.description = measure.description
    const context = aiContext(measure.synonyms)
    if (context) metric.ai_context = context
    if (measure.shown === false) metric.extended_metadata = { hidden: true }

    const recovered = parseAggregate(expression.sql)
    const typeRecovered = measure.type === 'calculated' || (measure.type === 'number' ? recovered === undefined : recovered?.type === measure.type)
    metric.nonportable_extensions = extension(compact({
      type: typeRecovered ? undefined : measure.type,
      statisticalConfig: measure.statisticalConfig ? compact({ ...measure.statisticalConfig }) : undefined,
      cube: modelScope ? state.dataset.name : undefined,
      name: name === key ? undefined : key,
      format: measure.format,
      drillMembers: measure.drillMembers ? [...measure.drillMembers] : undefined,
      sourceColumns: expression.sourceColumns,
      meta: userMeta(measure.meta)
    }))
    if (!metric.nonportable_extensions) delete metric.nonportable_extensions
    return metric
  }

  /** Dataset metrics share a namespace with fields; model metrics must be unique model-wide. */
  private metricName(state: DatasetState, wanted: string, modelScope: boolean): string {
    const taken = (candidate: string): boolean => modelScope
      ? this.modelMetrics.some((metric) => sameName(metric.name, candidate))
      : state.fields.some((field) => sameName(field.name, candidate)) || state.metrics.some((metric) => sameName(metric.name, candidate))
    if (!taken(wanted)) return wanted
    const base = modelScope ? `${state.dataset.name}_${wanted}` : `${wanted}_metric`
    let candidate = base
    let suffix = 2
    while (taken(candidate)) {
      candidate = `${base}_${suffix}`
      suffix += 1
    }
    this.warn('name_collision', `'${wanted}' collides with another name in ${modelScope ? 'the model' : `dataset '${state.dataset.name}'`} (Ossie names are case-insensitive); exported as '${candidate}'.`, state.dataset.name, wanted)
    return candidate
  }

  /** `calculatedSql` → a model-scoped metric; `{m}` becomes `AGG(dataset.m)`, hidden parts are inlined. */
  private describeCalculated(state: DatasetState, key: string, measure: Measure): void {
    const template = measure.calculatedSql
    if (!template) {
      this.warn('measure_not_portable', `Calculated measure '${key}' has no calculatedSql; skipped.`, state.dataset.name, key)
      return
    }
    let failed = false
    const sqlText = template.replace(/\{([^}]+)\}/g, (_match, reference: string) => {
      const [cubeName, measureName] = reference.includes('.') ? reference.split('.', 2) : [state.cube.name, reference]
      const targetState = cubeName ? this.states.get(cubeName) : undefined
      const target = measureName ? targetState?.cube.measures[measureName] : undefined
      if (!targetState || !target || !measureName) {
        failed = true
        return reference
      }
      const targetMeta = ossieMeta(target.meta)
      if (metaString(targetMeta, 'partOf') || targetMeta.scope === 'model') {
        const inline = this.aggregateExpression(targetState, measureName, target, true)
        if (!inline) failed = true
        return inline ? (metaString(targetMeta, 'partOf') ? inline.sql : `(${inline.sql})`) : reference
      }
      const metricName = metaString(targetMeta, 'name') ?? measureName
      return `AGG(${formatName(targetState.dataset.name)}.${formatName(metricName)})`
    })
    if (failed) {
      this.warn('measure_not_portable', `Calculated measure '${key}' references a measure that is not exported; skipped.`, state.dataset.name, key)
      return
    }
    this.modelMetrics.push(this.metricShell(state, key, measure, { sql: sqlText, portable: true }, true))
  }

  // ---------------------------------------------------------------------------
  // Relationships
  // ---------------------------------------------------------------------------

  private describeJoins(): OssieRelationship[] {
    const relationships: OssieRelationship[] = []
    const byKey = new Map<string, OssieRelationship>()
    for (const state of this.states.values()) {
      for (const [joinName, join] of Object.entries(state.cube.joins ?? {})) {
        const endpoints = this.joinEndpoints(state, joinName, join)
        if (!endpoints) continue
        const descriptor = compact({
          cube: state.dataset.name,
          name: joinName,
          relationship: join.relationship,
          sqlJoinType: join.sqlJoinType,
          preferredFor: join.preferredFor ? [...join.preferredFor] : undefined
        }) ?? {}
        const { from, to, fromColumns, toColumns } = endpoints
        // A belongsTo and its inverse hasMany describe one relationship: merge their descriptors.
        const dedupeKey = [from, to, fromColumns.join(','), toColumns.join(',')].join('|')
        const existing = byKey.get(dedupeKey)
        const joins = existing?.nonportable_extensions?.[0]?.data.joins
        if (existing && Array.isArray(joins)) {
          joins.push(descriptor)
          // The original name may be recorded on either side of the pair.
          const recorded = recordedRelationshipName(state.cube, joinName)
          if (recorded && !relationships.some((other) => sameName(other.name, recorded))) existing.name = recorded
          continue
        }
        const recorded = recordedRelationshipName(state.cube, joinName)
        const relationship: OssieRelationship = {
          name: recorded && !relationships.some((other) => sameName(other.name, recorded)) ? recorded : uniqueRelationshipName(relationships, `${from}_to_${to}`),
          from,
          to,
          from_columns: fromColumns,
          to_columns: toColumns,
          cardinality: join.relationship === 'hasOne' ? 'OneToOne' : 'ManyToOne',
          nonportable_extensions: extension({ joins: [descriptor] })
        }
        byKey.set(dedupeKey, relationship)
        relationships.push(relationship)
      }
    }
    return relationships
  }

  /** Relationship endpoints for a join (hasMany flipped to the many side), or undefined with a warning. */
  private joinEndpoints(state: DatasetState, joinName: string, join: CubeJoin): { from: string; to: string; fromColumns: string[]; toColumns: string[] } | undefined {
    const target = resolveCubeReference(join.targetCube, this.cubesByName)
    const targetState = target ? this.states.get(target.name) : undefined
    if (!targetState) {
      this.warn('join_target_missing', `Join '${joinName}' targets a cube that is not being exported; skipped.`, state.dataset.name, joinName)
      return undefined
    }
    if (join.relationship === 'belongsToMany' || join.on.some((pair) => pair.as !== undefined)) {
      this.warn('join_not_portable', `Join '${joinName}' uses ${join.relationship === 'belongsToMany' ? 'a junction table (belongsToMany)' : 'a custom comparator'}, which Ossie relationships cannot express; skipped.`, state.dataset.name, joinName)
      return undefined
    }
    const sourceFields = join.on.map((pair) => this.ensureField(state, pair.source))
    const targetFields = join.on.map((pair) => this.ensureField(targetState, pair.target))
    return join.relationship === 'hasMany'
      ? { from: targetState.dataset.name, to: state.dataset.name, fromColumns: targetFields, toColumns: sourceFields }
      : { from: state.dataset.name, to: targetState.dataset.name, fromColumns: sourceFields, toColumns: targetFields }
  }


  private finishDataset(state: DatasetState): OssieDataset {
    const { dataset } = state
    const result: OssieDataset = { name: dataset.name, source: dataset.source }
    if (dataset.primary_key) result.primary_key = dataset.primary_key
    if (dataset.description) result.description = dataset.description
    if (dataset.ai_context) result.ai_context = dataset.ai_context
    result.fields = state.fields
    if (state.metrics.length > 0) result.metrics = state.metrics
    if (dataset.nonportable_extensions) result.nonportable_extensions = dataset.nonportable_extensions
    return result
  }
}

/**
 * Describe `cubes` as one Apache Ossie semantic model.
 *
 * No database is used. Cube `sql` functions run against a stub context whose
 * security-context values are `options.securityContext` (or sentinels), so a
 * tenant filter of the form `eq(table.column, ctx.securityContext.key)` is
 * recorded in the dataset's DRIZZLE_CUBE extension rather than lost.
 */
export function exportOssieModel(cubes: Cube[], options: OssieExportOptions): OssieExportResult {
  return new OssieExporter(cubes, options).run()
}
