/**
 * Ossie model → drizzle-cube generation IR.
 *
 * Pure: no filesystem, no database. Follows the generator conventions in
 * `src/cli/CLAUDE.md`: warn-and-skip what cannot be mapped (and cascade the
 * skip to anything referencing it), keep composite keys, and never infer the
 * tenant column. The mapping is documented in `src/server/ossie/CLAUDE.md`.
 */

import { parseAggregate } from '../../server/ossie/aggregates.js'
import { readDimensionCategories } from '../../server/dimension-category-meta.js'
import { findExtension } from '../../server/ossie/validate.js'
import {
  findReferences,
  formatName,
  isIdentifierToken,
  joinTokens,
  matchingParen,
  nextSignificant,
  tokenizeSql,
  type SqlToken
} from '../../server/ossie/sql-tokens.js'
import {
  DRIZZLE_CUBE_VENDOR,
  OSSIE_DATA_TYPES,
  type OssieCardinality,
  type OssieDataType,
  type OssieDataset,
  type OssieExpression,
  type OssieField,
  type OssieJsonObject,
  type OssieJsonValue,
  type OssieMetric,
  type OssieModel,
  type OssieNonportableExtension,
  type OssieRelationship
} from '../../server/ossie/types.js'
import type { DimensionType, MeasureType, TimeGranularity } from '../../server/types/core.js'
import { makeUniqueIdentifier, toCamelCase, toKebabCase, toPascalCase } from '../dbt/naming.js'
import type { GeneratorWarning, PgColumnBuilder } from '../dbt/types.js'
import type {
  ImportColumn,
  ImportCube,
  ImportDimension,
  ImportJoin,
  ImportMeasure,
  ImportRelationship,
  ImportSecurity,
  NormalizedOssieModel,
  OssieSecurityOption,
  SqlTemplate
} from './types.js'

const MEASURE_TYPES: readonly MeasureType[] = [
  'count', 'countDistinct', 'countDistinctApprox', 'sum', 'avg', 'min', 'max', 'runningTotal', 'number', 'calculated',
  'stddev', 'stddevSamp', 'variance', 'varianceSamp', 'percentile', 'median', 'p95', 'p99',
  'lag', 'lead', 'rank', 'denseRank', 'rowNumber', 'ntile', 'firstValue', 'lastValue', 'movingAvg', 'movingSum'
]
const GRANULARITIES: readonly TimeGranularity[] = ['second', 'minute', 'hour', 'day', 'week', 'month', 'quarter', 'year']
const DIMENSION_TYPES: readonly DimensionType[] = ['string', 'number', 'time', 'boolean']
const JOIN_TYPES = ['inner', 'left', 'right', 'full'] as const
const RELATIONSHIPS: readonly ImportRelationship[] = ['belongsTo', 'hasOne', 'hasMany']
const TEMPORAL: ReadonlySet<OssieDataType> = new Set(['Date', 'Time', 'DateTime', 'DateTimeTz'])

/** Aggregate functions recognised when splitting a model-scoped metric into per-dataset parts. */
const AGGREGATE_FUNCTIONS = new Set([
  'COUNT', 'SUM', 'AVG', 'MIN', 'MAX', 'APPROX_COUNT_DISTINCT', 'STDDEV', 'STDDEV_POP', 'STDDEV_SAMP',
  'VARIANCE', 'VAR_POP', 'VAR_SAMP', 'MEDIAN', 'PERCENTILE_CONT', 'PERCENTILE_DISC', 'APPROX_PERCENTILE', 'AGG'
])

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/

// -----------------------------------------------------------------------------
// Small helpers
// -----------------------------------------------------------------------------

function pick<T extends string>(values: readonly T[], value: unknown): T | undefined {
  return values.find((candidate) => candidate === value)
}

function isObject(value: OssieJsonValue | undefined): value is OssieJsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stringList(value: OssieJsonValue | undefined): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const strings = value.filter((item): item is string => typeof item === 'string')
  return strings.length === value.length ? strings : undefined
}

function extString(data: OssieJsonObject | undefined, key: string): string | undefined {
  const value = data?.[key]
  return typeof value === 'string' ? value : undefined
}

function lower(value: string): string {
  return value.toLowerCase()
}

/** Escape literal SQL text for a TypeScript template literal body. */
function escapeTemplate(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/\$\{/g, '\\${')
}

function builderFor(datatype: OssieDataType | undefined): { builder: PgColumnBuilder; withTimezone: boolean } {
  switch (datatype) {
    case 'Integer': return { builder: 'bigint', withTimezone: false }
    case 'Decimal': return { builder: 'numeric', withTimezone: false }
    case 'Float': return { builder: 'doublePrecision', withTimezone: false }
    case 'Boolean': return { builder: 'boolean', withTimezone: false }
    case 'Date': return { builder: 'date', withTimezone: false }
    case 'Time': return { builder: 'time', withTimezone: false }
    case 'DateTime': return { builder: 'timestamp', withTimezone: false }
    case 'DateTimeTz': return { builder: 'timestamp', withTimezone: true }
    default: return { builder: 'text', withTimezone: false }
  }
}

/** The datatype export reads back from a column builder (`Opaque` has no builder of its own). */
function builderDatatype(column: ImportColumn): OssieDataType {
  switch (column.builder) {
    case 'bigint':
    case 'integer': return 'Integer'
    case 'numeric': return 'Decimal'
    case 'doublePrecision':
    case 'real': return 'Float'
    case 'boolean': return 'Boolean'
    case 'date': return 'Date'
    case 'time': return 'Time'
    case 'timestamp': return column.withTimezone ? 'DateTimeTz' : 'DateTime'
    default: return 'String'
  }
}

/** The datatype export derives for a computed dimension of this type. */
function typeDatatype(type: DimensionType): OssieDataType {
  switch (type) {
    case 'number': return 'Decimal'
    case 'boolean': return 'Boolean'
    case 'time': return 'DateTime'
    case 'string': return 'String'
  }
}

function dimensionType(field: OssieField): DimensionType {
  const isTime = field.dimension?.is_time
  if (isTime === true) return 'time'
  if (field.datatype && TEMPORAL.has(field.datatype) && isTime !== false) return 'time'
  if (field.datatype === 'Integer' || field.datatype === 'Decimal' || field.datatype === 'Float') return 'number'
  if (field.datatype === 'Boolean') return 'boolean'
  return 'string'
}

/** Prefer the Postgres rendering, then the portable SQL, then ANSI. */
function pickExpression(expression: OssieExpression): string | undefined {
  const dialect = (name: string): string | undefined =>
    expression.nonportable_dialects?.find((entry) => entry.dialect.toUpperCase() === name)?.expression
  return dialect('POSTGRES') ?? expression.sql ?? dialect('OSSIE_SQL_2026') ?? dialect('ANSI_SQL')
}

/** Split a dotted source name, honouring double quotes. */
function splitSource(source: string): string[] | undefined {
  const tokens = tokenizeSql(source.trim())
  const parts: string[] = []
  let expectPart = true
  for (const token of tokens) {
    if (expectPart && isIdentifierToken(token)) {
      parts.push(token.value)
      expectPart = false
    } else if (!expectPart && token.text === '.') {
      expectPart = true
    } else {
      return undefined
    }
  }
  return parts.length > 0 && !expectPart && parts.length <= 3 ? parts : undefined
}

type Replacement = { start: number; end: number; text: string }

/** Rebuild token text with `replacements` applied; `escape` transforms the untouched text. */
function rewrite(tokens: SqlToken[], replacements: Replacement[], escape: (text: string) => string = (text) => text): string {
  const sorted = [...replacements].sort((a, b) => a.start - b.start)
  let body = ''
  let cursor = 0
  for (const replacement of sorted) {
    body += escape(joinTokens(tokens, cursor, replacement.start)) + replacement.text
    cursor = replacement.end
  }
  return (body + escape(joinTokens(tokens, cursor, tokens.length))).trim()
}

/** Token index just past an aggregate call, including `WITHIN GROUP (...)` / `FILTER (...)`; -1 if unbalanced. */
function aggregateEnd(tokens: SqlToken[], open: number): number {
  let end = matchingParen(tokens, open) + 1
  if (end <= 0) return -1
  for (const keyword of ['WITHIN', 'FILTER']) {
    const next = nextSignificant(tokens, end)
    if (tokens[next]?.kind !== 'word' || tokens[next]?.value.toUpperCase() !== keyword) continue
    const groupOpen = tokens.findIndex((candidate, position) => position > next && candidate.text === '(')
    const close = groupOpen < 0 ? -1 : matchingParen(tokens, groupOpen)
    if (close < 0) return -1
    end = close + 1
  }
  return end
}

function statisticalConfigOf(ext: OssieJsonObject | undefined): ImportMeasure['statisticalConfig'] {
  const config = ext?.statisticalConfig
  if (!isObject(config)) return undefined
  return {
    percentile: typeof config.percentile === 'number' ? config.percentile : undefined,
    useSample: typeof config.useSample === 'boolean' ? config.useSample : undefined
  }
}

function nonEmpty<T>(list: T[] | undefined): T[] | undefined {
  return list && list.length > 0 ? [...list] : undefined
}

function synonymsOf(member: { ai_context?: OssieField['ai_context'] }): string[] | undefined {
  return typeof member.ai_context === 'object' ? nonEmpty(member.ai_context.synonyms) : undefined
}

function hierarchiesOf(ext: OssieJsonObject | undefined): ImportCube['hierarchies'] {
  const hierarchies = ext?.hierarchies
  if (!Array.isArray(hierarchies)) return []
  return hierarchies.filter(isObject).flatMap((hierarchy) => {
    const key = extString(hierarchy, 'name')
    const levels = stringList(hierarchy.levels)
    return key && levels ? [{ key, levels, title: extString(hierarchy, 'title') }] : []
  })
}

function granularitiesOf(ext: OssieJsonObject | undefined): TimeGranularity[] | undefined {
  const values = stringList(ext?.granularities)?.map((value) => pick(GRANULARITIES, value))
  return nonEmpty(values?.filter((value): value is TimeGranularity => value !== undefined))
}

/** Table and schema of a source; undefined for SQL sources. A `public` schema is the default. */
function tableOf(source: string): { tableName: string; schemaName?: string } | undefined {
  const parts = splitSource(source)
  const tableName = parts?.[parts.length - 1]
  if (!parts || !tableName) return undefined
  const schemaPart = parts.length >= 2 ? parts[parts.length - 2] : undefined
  return { tableName, schemaName: schemaPart && schemaPart.toLowerCase() !== 'public' ? schemaPart : undefined }
}

// -----------------------------------------------------------------------------
// Normaliser
// -----------------------------------------------------------------------------

interface FieldEntry {
  name: string
  /** Dimension key (absent for join-key-only fields). */
  key?: string
  template: SqlTemplate
  /** Source column for a passthrough field. */
  column?: ImportColumn
}

/** Joins generated for a relationship without our extension: [on `from`, on `to`]. */
const DEFAULT_JOINS: Record<OssieCardinality, [ImportRelationship, ImportRelationship]> = {
  ManyToOne: ['belongsTo', 'hasMany'],
  OneToOne: ['hasOne', 'belongsTo'],
  OneToMany: ['hasMany', 'belongsTo']
}

/** One aggregate call inside a model-scoped metric, rewritten into its dataset's scope. */
interface AggregateSpan {
  start: number
  end: number
  state: DatasetState
  /** Dataset-scope SQL of the aggregate (empty for `AGG(...)`). */
  local: string
  isAgg: boolean
  /** Dataset metric named by `AGG(dataset.metric)`. */
  metric?: string
}

interface DatasetState {
  dataset: OssieDataset
  cube: ImportCube
  columns: Map<string, ImportColumn>
  usedProperties: Set<string>
  usedMembers: Set<string>
  fields: Map<string, FieldEntry>
  /** lowercased Ossie metric name → measure key */
  metrics: Map<string, string>
}

class OssieNormalizer {
  private readonly warnings: GeneratorWarning[] = []
  private readonly states = new Map<string, DatasetState>()
  private readonly usedExports = new Set<string>()
  private readonly usedFiles = new Set<string>()
  private readonly foreignVendors = new Set<string>()
  private readonly unsecured: string[] = []

  constructor(private readonly model: OssieModel, private readonly security: OssieSecurityOption) {}

  private warn(code: string, message: string, modelName?: string, columnName?: string): void {
    this.warnings.push({ code, message, ...(modelName ? { modelName } : {}), ...(columnName ? { columnName } : {}) })
  }

  /** Our own extension payload; other vendors' payloads are noted and dropped. */
  private ours(extensions: OssieNonportableExtension[] | undefined): OssieJsonObject | undefined {
    for (const extension of extensions ?? []) {
      if (extension.vendor_name !== DRIZZLE_CUBE_VENDOR) this.foreignVendors.add(extension.vendor_name)
    }
    return findExtension(extensions, DRIZZLE_CUBE_VENDOR)
  }

  run(): NormalizedOssieModel {
    this.ours(this.model.nonportable_extensions)
    for (const dataset of this.model.datasets) {
      const state = this.createDataset(dataset)
      if (state) this.states.set(lower(dataset.name), state)
    }
    for (const state of this.states.values()) {
      this.describeFields(state)
      this.describeDatasetMetrics(state)
    }
    for (const metric of this.model.metrics ?? []) this.describeModelMetric(metric)
    for (const relationship of this.model.relationships ?? []) this.describeRelationship(relationship)
    for (const state of this.states.values()) this.finishCube(state)
    if (this.unsecured.length > 0) {
      this.warn('no_security', `No tenant filter was generated for ${this.unsecured.join(', ')}; their sql() throws a TODO error until one is added. Pass --security-column and --security-context to generate one.`)
    }
    if (this.foreignVendors.size > 0) {
      this.warn('foreign_extensions_dropped', `Non-portable extensions for ${Array.from(this.foreignVendors).sort().join(', ')} have no drizzle-cube form and were not carried into the generated code.`)
    }
    return { modelName: this.model.name, cubes: Array.from(this.states.values()).map((state) => state.cube), warnings: this.warnings }
  }

  // ---------------------------------------------------------------------------
  // Datasets
  // ---------------------------------------------------------------------------

  private createDataset(dataset: OssieDataset): DatasetState | undefined {
    const table = tableOf(dataset.source)
    if (!table) {
      this.warn('unsupported_source', `Dataset '${dataset.name}' has source '${dataset.source}', which is not a table name (SQL sources are not supported); skipped.`, dataset.name)
      return undefined
    }
    const { tableName, schemaName } = table
    const ext = this.ours(dataset.nonportable_extensions)
    const cubeName = IDENTIFIER.test(dataset.name) ? dataset.name : toPascalCase(dataset.name)
    const ossie: OssieJsonObject = {}
    if (cubeName !== dataset.name) ossie.name = dataset.name
    if ((schemaName ? `${schemaName}.${tableName}` : tableName) !== dataset.source) ossie.source = dataset.source

    const cube: ImportCube = {
      datasetName: dataset.name,
      cubeName,
      cubeExportName: this.exportName(toPascalCase(dataset.name)),
      fileName: this.fileName(toKebabCase(dataset.name)),
      tableName,
      schemaName,
      tableExportName: this.exportName(`${toCamelCase(tableName)}Table`),
      title: extString(ext, 'title'),
      description: dataset.description,
      exampleQuestions: typeof dataset.ai_context === 'object' ? nonEmpty(dataset.ai_context.examples) : undefined,
      columns: [],
      dimensions: [],
      measures: [],
      joins: [],
      hierarchies: hierarchiesOf(ext),
      security: { kind: 'todo', reason: 'no tenant filter configured' },
      public: typeof ext?.public === 'boolean' ? ext.public : undefined,
      sqlAlias: extString(ext, 'sqlAlias'),
      dataSource: extString(ext, 'dataSource'),
      meta: this.mergeMeta(ext?.meta, ossie)
    }
    return { dataset, cube, columns: new Map(), usedProperties: new Set(), usedMembers: new Set(), fields: new Map(), metrics: new Map() }
  }

  private fileName(base: string): string {
    let name = base
    for (let suffix = 2; this.usedFiles.has(name); suffix += 1) name = `${base}-${suffix}`
    this.usedFiles.add(name)
    return name
  }

  /** A module-level identifier, unique across the generated files (keeps PascalCase). */
  private exportName(wanted: string): string {
    const base = IDENTIFIER.test(wanted) && !['schema', 'Schema', 'allCubes'].includes(wanted) ? wanted : `_${wanted.replace(/[^A-Za-z0-9_]/g, '')}`
    let name = base
    for (let suffix = 2; this.usedExports.has(name); suffix += 1) name = `${base}${suffix}`
    this.usedExports.add(name)
    return name
  }

  private mergeMeta(userMeta: OssieJsonValue | undefined, ossie: OssieJsonObject): OssieJsonObject | undefined {
    const meta: OssieJsonObject = isObject(userMeta) ? { ...userMeta } : {}
    if (Object.keys(ossie).length > 0) meta.ossie = ossie
    return Object.keys(meta).length > 0 ? meta : undefined
  }

  /** The table column `sqlName`, created on first use. */
  private column(state: DatasetState, sqlName: string, datatype: OssieDataType | undefined): ImportColumn {
    const existing = state.columns.get(sqlName)
    if (existing) {
      if (existing.assumed && datatype) Object.assign(existing, builderFor(datatype), { assumed: false })
      return existing
    }
    const property = makeUniqueIdentifier(sqlName, state.usedProperties, 'column')
    state.usedProperties.add(property.identifier)
    const column: ImportColumn = { sqlName, propertyName: property.identifier, ...builderFor(datatype), assumed: datatype === undefined }
    state.columns.set(sqlName, column)
    state.cube.columns.push(column)
    return column
  }

  private memberKey(state: DatasetState, name: string): string {
    const wanted = IDENTIFIER.test(name) && !state.usedMembers.has(name) ? name : makeUniqueIdentifier(name, state.usedMembers, 'member').identifier
    state.usedMembers.add(wanted)
    return wanted
  }

  // ---------------------------------------------------------------------------
  // Fields → columns + dimensions
  // ---------------------------------------------------------------------------

  private describeFields(state: DatasetState): void {
    const untyped: string[] = []
    const datasetName = state.dataset.name
    for (const field of state.dataset.fields ?? []) {
      const expression = pickExpression(field.expression)
      if (expression === undefined) {
        this.warn('no_usable_dialect', `Field '${field.name}' has no POSTGRES, OSSIE_SQL_2026 or ANSI_SQL expression; skipped.`, datasetName, field.name)
        continue
      }
      const template = this.fieldTemplate(state, field, expression)
      if (!template) continue
      const ext = this.ours(field.nonportable_extensions)
      const entry: FieldEntry = { name: field.name, template: template.template, column: template.column }
      state.fields.set(lower(field.name), entry)
      if (extString(ext, 'role') === 'join_key') continue
      if (template.column && !field.datatype) untyped.push(field.name)
      const dimension = this.dimension(state, field, entry, ext)
      entry.key = dimension.key
      state.cube.dimensions.push(dimension)
    }
    if (untyped.length > 0) {
      this.warn('untyped_fields', `${untyped.length} field(s) declare no datatype and were emitted as text columns and string dimensions: ${untyped.join(', ')}. Adjust schema.ts if the columns hold other types.`, datasetName)
    }
    this.markPrimaryKey(state)
  }

  private dimension(state: DatasetState, field: OssieField, entry: FieldEntry, ext: OssieJsonObject | undefined): ImportDimension {
    const key = this.memberKey(state, field.name)
    const type = pick(DIMENSION_TYPES, ext?.type) ?? dimensionType(field)
    // Record the datatype only when export would not derive it from the column or type.
    const derived = entry.column ? builderDatatype(entry.column) : typeDatatype(type)
    const ossie: OssieJsonObject = {}
    if (key !== field.name) ossie.name = field.name
    if (!field.datatype) ossie.untyped = true
    else if (field.datatype !== derived) ossie.datatype = field.datatype
    return {
      key,
      type,
      sql: entry.template,
      primaryKey: false,
      title: field.display_name,
      description: field.description,
      synonyms: synonymsOf(field),
      shown: field.extended_metadata?.hidden ? false : undefined,
      format: extString(ext, 'format'),
      granularities: granularitiesOf(ext),
      fillMissingDates: typeof ext?.fillMissingDates === 'boolean' ? ext.fillMissingDates : undefined,
      categories: type === 'string' ? readDimensionCategories(ext?.categories) : undefined,
      meta: this.mergeMeta(ext?.meta, ossie)
    }
  }

  private markPrimaryKey(state: DatasetState): void {
    for (const name of state.dataset.primary_key ?? []) {
      const entry = state.fields.get(lower(name))
      const dimension = entry?.key ? state.cube.dimensions.find((candidate) => candidate.key === entry.key) : undefined
      if (dimension) dimension.primaryKey = true
      else this.warn('primary_key_missing', `Primary key field '${name}' is not an emitted dimension; the key is incomplete.`, state.dataset.name, name)
    }
  }

  /** A field's SQL as a template over its dataset's source columns. */
  private fieldTemplate(state: DatasetState, field: OssieField, expression: string): { template: SqlTemplate; column?: ImportColumn } | undefined {
    const tokens = tokenizeSql(expression.trim())
    const first = nextSignificant(tokens, 0)
    const only = tokens[first]
    if (only && isIdentifierToken(only) && nextSignificant(tokens, first + 1) < 0) {
      const column = this.column(state, only.value, field.datatype === 'Opaque' ? undefined : field.datatype)
      return { template: { body: `\${${state.cube.tableExportName}.${column.propertyName}}`, column: column.propertyName }, column }
    }
    const references = findReferences(tokens)
    const replacements: Replacement[] = []
    for (const reference of references) {
      const columnName = reference.parts[0]
      if (reference.parts.length !== 1 || columnName === undefined) {
        this.warn('unsupported_reference', `Field '${field.name}' references '${reference.parts.join('.')}', which is not a column of its own source; skipped.`, state.dataset.name, field.name)
        return undefined
      }
      const column = this.column(state, columnName, undefined)
      replacements.push({ start: reference.start, end: reference.end, text: `\${${state.cube.tableExportName}.${column.propertyName}}` })
    }
    return { template: { body: rewrite(tokens, replacements, escapeTemplate) } }
  }

  // ---------------------------------------------------------------------------
  // Metrics → measures
  // ---------------------------------------------------------------------------

  private describeDatasetMetrics(state: DatasetState): void {
    for (const metric of state.dataset.metrics ?? []) {
      const expression = pickExpression(metric.expression)
      if (expression === undefined) {
        this.warn('no_usable_dialect', `Metric '${metric.name}' has no POSTGRES, OSSIE_SQL_2026 or ANSI_SQL expression; skipped.`, state.dataset.name, metric.name)
        continue
      }
      const measure = this.measure(state, metric, expression, {})
      if (measure) {
        state.cube.measures.push(measure)
        state.metrics.set(lower(metric.name), measure.key)
      }
    }
  }

  /** Translate a dataset-scope metric expression (fields by name, `source.column`). */
  private metricTemplate(state: DatasetState, expression: string, metricName: string): SqlTemplate | undefined {
    const tokens = tokenizeSql(expression.trim())
    const references = findReferences(tokens, (name) => state.fields.has(lower(name)))
    const replacements: Replacement[] = []
    for (const reference of references) {
      const [first, second] = reference.parts
      if (reference.parts.length === 1 && first !== undefined) {
        const field = state.fields.get(lower(first))
        if (!field) {
          this.warn('unsupported_reference', `Metric '${metricName}' references '${first}', which is not a field of '${state.dataset.name}'; skipped.`, state.dataset.name, metricName)
          return undefined
        }
        replacements.push({ start: reference.start, end: reference.end, text: field.template.column ? field.template.body : `(${field.template.body})` })
      } else if (reference.parts.length === 2 && first !== undefined && second !== undefined && lower(first) === 'source') {
        const column = this.column(state, second, undefined)
        replacements.push({ start: reference.start, end: reference.end, text: `\${${state.cube.tableExportName}.${column.propertyName}}` })
      } else {
        this.warn('unsupported_reference', `Metric '${metricName}' references '${reference.parts.join('.')}', which dataset scope cannot reach; skipped.`, state.dataset.name, metricName)
        return undefined
      }
    }
    const firstToken = nextSignificant(tokens, 0)
    const onlyReference = references.length === 1 && references[0]?.start === firstToken && nextSignificant(tokens, references[0].end) < 0
    const body = rewrite(tokens, replacements, escapeTemplate)
    const column = onlyReference ? /^\$\{([A-Za-z0-9_$]+\.[A-Za-z0-9_$]+)\}$/.exec(body)?.[1]?.split('.')[1] : undefined
    return column ? { body, column } : { body }
  }

  private measure(state: DatasetState, metric: OssieMetric, expression: string, ossie: OssieJsonObject): ImportMeasure | undefined {
    const ext = this.ours(metric.nonportable_extensions)
    const sourceColumns = ext?.sourceColumns
    if (isObject(sourceColumns)) {
      for (const [columnName, datatype] of Object.entries(sourceColumns)) this.column(state, columnName, pick(OSSIE_DATA_TYPES, datatype))
    }
    const body = this.measureBody(state, metric.name, expression, pick(MEASURE_TYPES, ext?.type))
    if (!body) return undefined
    const configured = statisticalConfigOf(ext)
    if (configured) body.statisticalConfig = configured
    const key = this.memberKey(state, extString(ext, 'name') ?? metric.name)
    if (key !== metric.name) ossie.name = metric.name
    // Export infers Integer for the count family; record any other datatype.
    const countType = body.type === 'count' || body.type === 'countDistinct' || body.type === 'countDistinctApprox'
    if (metric.datatype && !(countType && metric.datatype === 'Integer')) ossie.datatype = metric.datatype
    return this.measureShell(metric, key, body.type, ext, ossie, body)
  }

  /** Measure type and SQL for a dataset-scope aggregate expression. */
  private measureBody(state: DatasetState, metricName: string, expression: string, override: MeasureType | undefined): (Pick<ImportMeasure, 'sql' | 'filters' | 'statisticalConfig'> & { type: MeasureType }) | undefined {
    const parsed = override === 'number' ? undefined : parseAggregate(expression)
    if (!parsed) {
      const sqlTemplate = this.metricTemplate(state, expression, metricName)
      return sqlTemplate ? { type: 'number', sql: sqlTemplate } : undefined
    }
    const type = override ?? parsed.type
    const sqlTemplate = parsed.argument === undefined ? { body: '1' } : this.metricTemplate(state, parsed.argument, metricName)
    const filter = parsed.filter === undefined ? undefined : this.metricTemplate(state, parsed.filter, metricName)
    if (!sqlTemplate || (parsed.filter !== undefined && !filter)) return undefined
    return {
      type,
      sql: sqlTemplate,
      filters: filter ? [filter] : undefined,
      statisticalConfig: parsed.percentile !== undefined && type === 'percentile' ? { percentile: parsed.percentile } : undefined
    }
  }

  private measureShell(
    metric: OssieMetric,
    key: string,
    type: MeasureType,
    ext: OssieJsonObject | undefined,
    ossie: OssieJsonObject,
    body: Pick<ImportMeasure, 'sql' | 'filters' | 'statisticalConfig' | 'calculatedSql'>
  ): ImportMeasure {
    return {
      key,
      type,
      sql: body.sql,
      filters: body.filters,
      calculatedSql: body.calculatedSql,
      statisticalConfig: body.statisticalConfig,
      title: metric.display_name,
      description: metric.description,
      synonyms: synonymsOf(metric),
      shown: metric.extended_metadata?.hidden ? false : undefined,
      format: extString(ext, 'format'),
      drillMembers: nonEmpty(stringList(ext?.drillMembers)),
      meta: this.mergeMeta(ext?.meta, ossie)
    }
  }

  /**
   * A model-scoped metric. A single aggregate over one dataset becomes a
   * measure on that dataset; a composite becomes hidden per-dataset part
   * measures plus a `calculated` measure, so each aggregate runs on its own
   * cube (fan-out safe). `AGG(dataset.metric)` becomes a `{Cube.measure}` reference.
   */
  private describeModelMetric(metric: OssieMetric): void {
    const parsed = this.modelMetricSpans(metric)
    if (!parsed) return
    const { tokens, spans } = parsed
    const first = spans[0]
    if (first && spans.length === 1 && !first.isAgg && nextSignificant(tokens, 0) === first.start && nextSignificant(tokens, first.end) < 0) {
      const measure = this.measure(first.state, metric, first.local, { scope: 'model' })
      if (measure) first.state.cube.measures.push(measure)
      return
    }
    this.composeModelMetric(metric, tokens, spans)
  }

  /** Tokens and aggregate spans of a model metric, or undefined (with a warning) when it cannot be imported. */
  private modelMetricSpans(metric: OssieMetric): { tokens: SqlToken[]; spans: AggregateSpan[] } | undefined {
    const expression = pickExpression(metric.expression)
    const skip = (code: string, reason: string): undefined => {
      this.warn(code, `Model metric '${metric.name}' ${reason}`, undefined, metric.name)
      return undefined
    }
    if (expression === undefined) return skip('no_usable_dialect', 'has no POSTGRES, OSSIE_SQL_2026 or ANSI_SQL expression; skipped.')
    const tokens = tokenizeSql(expression.trim())
    if (tokens.some((token) => token.kind === 'word' && token.value.toUpperCase() === 'OVER')) {
      return skip('window_metric_skipped', 'uses a window function (OVER); drizzle-cube expresses these as window measure types, which import does not generate. Skipped.')
    }
    const spans = this.aggregateSpans(tokens)
    if (!spans) return skip('unsupported_metric', 'references fields outside an aggregate, or one aggregate spans several datasets; skipped.')
    if (spans.length === 0) return skip('unsupported_metric', 'contains no aggregate; skipped.')
    return { tokens, spans }
  }

  /** Hidden per-dataset part measures plus one `calculated` measure on the host cube. */
  private composeModelMetric(metric: OssieMetric, tokens: SqlToken[], spans: AggregateSpan[]): void {
    const ext = this.ours(metric.nonportable_extensions)
    const hostName = extString(ext, 'cube')
    const host = (hostName ? this.states.get(lower(hostName)) : undefined) ?? spans[0]?.state
    if (!host) return
    const key = this.memberKey(host, extString(ext, 'name') ?? metric.name)
    const replacements: Replacement[] = []
    for (const [index, span] of spans.entries()) {
      const measureKey = span.isAgg ? span.state.metrics.get(lower(span.metric ?? '')) : this.addPart(span, key, index)
      if (!measureKey) {
        this.warn('unsupported_metric', `Model metric '${metric.name}' has a part that is not an imported dataset metric or could not be translated; skipped.`, undefined, metric.name)
        return
      }
      replacements.push({ start: span.start, end: span.end, text: this.measureReference(host, span.state, measureKey) })
    }
    const ossie: OssieJsonObject = {}
    if (key !== metric.name) ossie.name = metric.name
    if (metric.datatype) ossie.datatype = metric.datatype
    host.cube.measures.push(this.measureShell(metric, key, 'calculated', ext, ossie, { calculatedSql: rewrite(tokens, replacements) }))
  }

  private addPart(span: AggregateSpan, parentKey: string, index: number): string | undefined {
    const partMetric: OssieMetric = { name: `${parentKey}_part${index + 1}`, expression: { sql: span.local }, extended_metadata: { hidden: true } }
    const part = this.measure(span.state, partMetric, span.local, { partOf: parentKey })
    if (part) span.state.cube.measures.push(part)
    return part?.key
  }

  private measureReference(host: DatasetState, target: DatasetState, measureKey: string): string {
    return host === target ? `{${measureKey}}` : `{${target.cube.cubeName}.${measureKey}}`
  }

  /**
   * Find the top-level aggregate calls of a model-scoped expression. Each
   * must read exactly one dataset. Returns undefined when a field is used
   * outside any aggregate.
   */
  private aggregateSpans(tokens: SqlToken[]): AggregateSpan[] | undefined {
    const spans: AggregateSpan[] = []
    let index = 0
    while (index < tokens.length) {
      const token = tokens[index]
      const open = nextSignificant(tokens, index + 1)
      if (token?.kind === 'word' && AGGREGATE_FUNCTIONS.has(token.value.toUpperCase()) && tokens[open]?.text === '(') {
        const end = aggregateEnd(tokens, open)
        const span = end < 0 ? undefined : this.localizeSpan(tokens, index, end, token.value.toUpperCase() === 'AGG')
        if (!span) return undefined
        spans.push(span)
        index = end
        continue
      }
      if (isIdentifierToken(token) && tokens[index + 1]?.text === '.') return undefined
      index += 1
    }
    return spans
  }

  /** Rewrite `dataset.field` references inside one aggregate into dataset scope. */
  private localizeSpan(tokens: SqlToken[], start: number, end: number, isAgg: boolean): AggregateSpan | undefined {
    const inner = tokens.slice(start, end)
    const references = findReferences(inner)
    let state: DatasetState | undefined
    const replacements: Replacement[] = []
    for (const reference of references) {
      const [datasetName, member] = reference.parts
      if (reference.parts.length !== 2 || !datasetName || !member) return undefined
      const target = this.states.get(lower(datasetName))
      if (!target || (state && state !== target)) return undefined
      state = target
      replacements.push({ start: reference.start, end: reference.end, text: formatName(member) })
    }
    if (!state) return undefined
    if (isAgg) {
      const member = references[0]?.parts[1]
      return member ? { start, end, state, local: '', isAgg, metric: member } : undefined
    }
    return { start, end, state, local: rewrite(inner, replacements), isAgg }
  }

  // ---------------------------------------------------------------------------
  // Relationships → joins
  // ---------------------------------------------------------------------------

  private describeRelationship(relationship: OssieRelationship): void {
    const from = this.states.get(lower(relationship.from))
    const to = this.states.get(lower(relationship.to))
    if (!from || !to) {
      this.warn('relationship_skipped', `Relationship '${relationship.name}' joins a dataset that was not imported; skipped.`, relationship.from)
      return
    }
    const fromColumns = relationship.from_columns.map((name) => from.fields.get(lower(name))?.column?.propertyName)
    const toColumns = relationship.to_columns.map((name) => to.fields.get(lower(name))?.column?.propertyName)
    const pairs: Array<{ from: string; to: string }> = []
    for (const [index, fromColumn] of fromColumns.entries()) {
      const toColumn = toColumns[index]
      if (!fromColumn || !toColumn) {
        this.warn('relationship_skipped', `Relationship '${relationship.name}' joins on a field that is not a plain column; skipped.`, relationship.from)
        return
      }
      pairs.push({ from: fromColumn, to: toColumn })
    }
    const first = this.addJoins(relationship, from, to, pairs)
    // Export names relationships `<from>_to_<to>`; keep any other name for the round trip.
    if (first && relationship.name !== `${from.dataset.name}_to_${to.dataset.name}`) {
      const meta = first.owner.cube.meta ?? {}
      const ossie = isObject(meta.ossie) ? meta.ossie : {}
      const names = isObject(ossie.relationships) ? ossie.relationships : {}
      first.owner.cube.meta = { ...meta, ossie: { ...ossie, relationships: { ...names, [first.key]: relationship.name } } }
    }
  }

  /** The joins for one relationship; returns the first join created. */
  private addJoins(relationship: OssieRelationship, from: DatasetState, to: DatasetState, pairs: Array<{ from: string; to: string }>): { owner: DatasetState; key: string } | undefined {
    const ext = this.ours(relationship.nonportable_extensions)
    const descriptors = Array.isArray(ext?.joins) ? ext.joins.filter(isObject) : []
    const reversed = pairs.map((pair) => ({ from: pair.to, to: pair.from }))
    if (descriptors.length > 0) {
      let first: { owner: DatasetState; key: string } | undefined
      for (const descriptor of descriptors) {
        const owner = this.states.get(lower(extString(descriptor, 'cube') ?? ''))
        const kind = pick(RELATIONSHIPS, descriptor.relationship)
        if (!owner || !kind || (owner !== from && owner !== to)) continue
        const key = this.addJoin(owner, owner === from ? to : from, kind, owner === from ? pairs : reversed, descriptor)
        first ??= { owner, key }
      }
      return first
    }
    const [forward, backward] = DEFAULT_JOINS[relationship.cardinality ?? 'ManyToOne']
    const key = this.addJoin(from, to, forward, pairs)
    this.addJoin(to, from, backward, reversed)
    return { owner: from, key }
  }

  private addJoin(owner: DatasetState, target: DatasetState, relationship: ImportRelationship, pairs: Array<{ from: string; to: string }>, descriptor?: OssieJsonObject): string {
    const used = new Set(owner.cube.joins.map((join) => join.key))
    const wanted = extString(descriptor, 'name') ?? target.cube.cubeName
    const key = IDENTIFIER.test(wanted) && !used.has(wanted) ? wanted : makeUniqueIdentifier(wanted, used, 'join').identifier
    const sqlJoinType = pick(JOIN_TYPES, descriptor?.sqlJoinType)
    const preferredFor = stringList(descriptor?.preferredFor)
    const join: ImportJoin = {
      key,
      targetCube: target.cube.cubeName,
      targetTableExportName: target.cube.tableExportName,
      relationship,
      on: pairs.map((pair) => ({ source: pair.from, target: pair.to })),
      ...(sqlJoinType ? { sqlJoinType } : {}),
      ...(preferredFor?.length ? { preferredFor } : {})
    }
    owner.cube.joins.push(join)
    return key
  }

  // ---------------------------------------------------------------------------
  // Security and baseline count
  // ---------------------------------------------------------------------------

  private finishCube(state: DatasetState): void {
    state.cube.security = this.securityFor(state)
    if (!state.usedMembers.has('count')) {
      const keys = state.cube.dimensions.filter((dimension) => dimension.primaryKey)
      const single = keys.length === 1 ? keys[0] : undefined
      state.usedMembers.add('count')
      state.cube.measures.push({
        key: 'count',
        type: single ? 'countDistinct' : 'count',
        sql: single ? single.sql : { body: '1' },
        meta: { ossie: { generated: true } }
      })
    }
  }

  private securityFor(state: DatasetState): ImportSecurity {
    const datasetName = state.dataset.name
    const ext = findExtension(state.dataset.nonportable_extensions, DRIZZLE_CUBE_VENDOR)?.security
    const recorded = isObject(ext) ? ext : undefined
    let columnName: string | undefined
    let contextProperty: string | undefined
    let datatype: OssieDataType | undefined
    if (this.security.kind === 'filter') {
      columnName = this.security.columnName
      contextProperty = this.security.contextProperty
      // A tenant column is rarely a declared field; our own export records its type.
      if (recorded && extString(recorded, 'column') === columnName) datatype = pick(OSSIE_DATA_TYPES, recorded.datatype)
    } else if (recorded && extString(recorded, 'column') && extString(recorded, 'contextProperty')) {
      columnName = extString(recorded, 'column')
      contextProperty = extString(recorded, 'contextProperty')
      datatype = pick(OSSIE_DATA_TYPES, recorded.datatype)
    }
    if (!columnName || !contextProperty) {
      this.unsecured.push(state.cube.cubeName)
      return { kind: 'todo', reason: 'no tenant filter configured' }
    }
    let column = state.columns.get(columnName)
    if (!column && datatype) column = this.column(state, columnName, datatype)
    if (!column) {
      this.warn('security_column_missing', `Dataset '${datasetName}' has no field for security column '${columnName}'; its sql() throws until a tenant filter is added.`, datasetName, columnName)
      return { kind: 'todo', reason: `the dataset does not expose security column '${columnName}'` }
    }
    const valueType = column.builder === 'boolean' ? 'boolean' : ['bigint', 'integer', 'doublePrecision', 'real'].includes(column.builder) ? 'number' : 'string'
    return { kind: 'filter', propertyName: column.propertyName, valueType, contextProperty }
  }
}

export function normalizeOssieModel(model: OssieModel, options: { security: OssieSecurityOption }): NormalizedOssieModel {
  return new OssieNormalizer(model, options.security).run()
}
