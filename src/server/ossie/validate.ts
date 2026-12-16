/**
 * Structural validator for Apache Ossie documents.
 *
 * Builds a typed `OssieModel` from untrusted parsed YAML/JSON. Every value is
 * checked as it is copied, so callers never cast around this guard. It checks
 * the shape drizzle-cube relies on; the upstream JSON Schema and
 * `validation/validate.py` remain the authority on full spec conformance.
 */

import {
  OSSIE_DATA_TYPES,
  type OssieAiContext,
  type OssieAiContextObject,
  type OssieCardinality,
  type OssieDataType,
  type OssieDataset,
  type OssieDialectExpression,
  type OssieExpression,
  type OssieExtendedMetadata,
  type OssieField,
  type OssieJsonObject,
  type OssieJsonValue,
  type OssieMetric,
  type OssieModel,
  type OssieNonportableExtension,
  type OssieRelationship
} from './types.js'

export type OssieParseResult =
  | { ok: true; model: OssieModel }
  | { ok: false; errors: string[] }

type Obj = { [key: string]: unknown }

function isObject(value: unknown): value is Obj {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isJsonValue(value: unknown): value is OssieJsonValue {
  if (value === null) return true
  if (typeof value === 'string' || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (Array.isArray(value)) return value.every(isJsonValue)
  if (isObject(value)) return Object.values(value).every(isJsonValue)
  return false
}

function toJsonObject(value: Obj): OssieJsonObject | undefined {
  const result: OssieJsonObject = {}
  for (const [key, item] of Object.entries(value)) {
    if (!isJsonValue(item)) return undefined
    result[key] = item
  }
  return result
}

class Collector {
  readonly errors: string[] = []

  fail(path: string, message: string): undefined {
    this.errors.push(`${path}: ${message}`)
    return undefined
  }

  string(value: unknown, path: string, required: boolean): string | undefined {
    if (value === undefined && !required) return undefined
    if (typeof value === 'string' && (value.length > 0 || !required)) return value
    return this.fail(path, required ? 'must be a non-empty string' : 'must be a string')
  }

  stringArray(value: unknown, path: string): string[] | undefined {
    if (value === undefined) return undefined
    if (Array.isArray(value) && value.every((item): item is string => typeof item === 'string')) return [...value]
    return this.fail(path, 'must be an array of strings')
  }

  /** A primary key may be written as a single field name or an array. */
  keyList(value: unknown, path: string): string[] | undefined {
    if (typeof value === 'string') return [value]
    return this.stringArray(value, path)
  }

  boolean(value: unknown, path: string): boolean | undefined {
    if (value === undefined) return undefined
    if (typeof value === 'boolean') return value
    return this.fail(path, 'must be a boolean')
  }

  datatype(value: unknown, path: string): OssieDataType | undefined {
    if (value === undefined) return undefined
    const match = OSSIE_DATA_TYPES.find((candidate) => candidate === value)
    if (match) return match
    return this.fail(path, `must be one of ${OSSIE_DATA_TYPES.join(', ')}`)
  }

  aiContext(value: unknown, path: string): OssieAiContext | undefined {
    if (value === undefined) return undefined
    if (typeof value === 'string') return value
    if (!isObject(value)) return this.fail(path, 'must be a string or an object')
    const result: OssieAiContextObject = {}
    for (const [key, item] of Object.entries(value)) {
      if (key === 'synonyms' || key === 'examples') {
        const list = this.stringArray(item, `${path}.${key}`)
        if (list) result[key] = list
      } else if (key === 'instructions') {
        const text = this.string(item, `${path}.instructions`, false)
        if (text !== undefined) result.instructions = text
      } else if (isJsonValue(item)) {
        result[key] = item
      } else {
        this.fail(`${path}.${key}`, 'must be JSON-representable')
      }
    }
    return result
  }

  extensions(value: unknown, path: string): OssieNonportableExtension[] | undefined {
    if (value === undefined) return undefined
    if (!Array.isArray(value)) return this.fail(path, 'must be an array')
    const result: OssieNonportableExtension[] = []
    value.forEach((entry, index) => {
      const entryPath = `${path}[${index}]`
      if (!isObject(entry)) return this.fail(entryPath, 'must be an object')
      const vendorName = this.string(entry.vendor_name, `${entryPath}.vendor_name`, true)
      const data = isObject(entry.data) ? toJsonObject(entry.data) : undefined
      if (!data) return this.fail(`${entryPath}.data`, 'must be a JSON object')
      if (vendorName) result.push({ vendor_name: vendorName, data })
      return undefined
    })
    return result
  }

  expression(value: unknown, path: string): OssieExpression | undefined {
    if (!isObject(value)) return this.fail(path, 'must be an object')
    const result: OssieExpression = {}
    const sqlText = this.string(value.sql, `${path}.sql`, false)
    if (sqlText !== undefined) result.sql = sqlText
    if (value.nonportable_dialects !== undefined) {
      if (!Array.isArray(value.nonportable_dialects)) return this.fail(`${path}.nonportable_dialects`, 'must be an array')
      const dialects: OssieDialectExpression[] = []
      value.nonportable_dialects.forEach((entry, index) => {
        const entryPath = `${path}.nonportable_dialects[${index}]`
        if (!isObject(entry)) return this.fail(entryPath, 'must be an object')
        const dialect = this.string(entry.dialect, `${entryPath}.dialect`, true)
        const expression = this.string(entry.expression, `${entryPath}.expression`, true)
        if (dialect && expression) dialects.push({ dialect, expression })
        return undefined
      })
      result.nonportable_dialects = dialects
    }
    if (result.sql === undefined && (result.nonportable_dialects?.length ?? 0) === 0) {
      return this.fail(path, 'needs `sql` or at least one `nonportable_dialects` entry')
    }
    return result
  }

  extendedMetadata(value: unknown, path: string): OssieExtendedMetadata | undefined {
    if (value === undefined) return undefined
    if (!isObject(value)) return this.fail(path, 'must be an object')
    const result: OssieExtendedMetadata = {}
    const groups = this.stringArray(value.group_labels, `${path}.group_labels`)
    if (groups) result.group_labels = groups
    const hidden = this.boolean(value.hidden, `${path}.hidden`)
    if (hidden !== undefined) result.hidden = hidden
    if (value.desired_direction === 'higher_is_better' || value.desired_direction === 'lower_is_better' || value.desired_direction === 'neutral') {
      result.desired_direction = value.desired_direction
    } else if (value.desired_direction !== undefined) {
      this.fail(`${path}.desired_direction`, 'must be higher_is_better, lower_is_better or neutral')
    }
    const aggregation = this.string(value.default_aggregation, `${path}.default_aggregation`, false)
    if (aggregation !== undefined) result.default_aggregation = aggregation
    const granularity = this.string(value.default_time_granularity, `${path}.default_time_granularity`, false)
    if (granularity !== undefined) result.default_time_granularity = granularity
    return result
  }

  /** Shared optional members of fields and metrics. */
  memberCommon(value: Obj, path: string): Partial<OssieMetric> {
    const result: Partial<OssieMetric> = {}
    const displayName = this.string(value.display_name, `${path}.display_name`, false)
    if (displayName !== undefined) result.display_name = displayName
    const description = this.string(value.description, `${path}.description`, false)
    if (description !== undefined) result.description = description
    const datatype = this.datatype(value.datatype, `${path}.datatype`)
    if (datatype) result.datatype = datatype
    const aiContext = this.aiContext(value.ai_context, `${path}.ai_context`)
    if (aiContext !== undefined) result.ai_context = aiContext
    const extended = this.extendedMetadata(value.extended_metadata, `${path}.extended_metadata`)
    if (extended) result.extended_metadata = extended
    const extensions = this.extensions(value.nonportable_extensions, `${path}.nonportable_extensions`)
    if (extensions) result.nonportable_extensions = extensions
    return result
  }

  /** Name, expression and the shared member keys; every error is collected before giving up. */
  private member(value: unknown, path: string): (OssieMetric & { raw: Record<string, unknown> }) | undefined {
    if (!isObject(value)) return this.fail(path, 'must be an object')
    const name = this.string(value.name, `${path}.name`, true)
    const expression = this.expression(value.expression, `${path}.expression`)
    const common = this.memberCommon(value, path)
    if (!name || !expression) return undefined
    return { name, expression, ...common, raw: value }
  }

  field(value: unknown, path: string): OssieField | undefined {
    const member = this.member(value, path)
    if (!member) return undefined
    const { raw, ...rest } = member
    const field: OssieField = rest
    if (raw.dimension !== undefined) {
      if (!isObject(raw.dimension)) return this.fail(`${path}.dimension`, 'must be an object')
      const isTime = this.boolean(raw.dimension.is_time, `${path}.dimension.is_time`)
      field.dimension = isTime === undefined ? {} : { is_time: isTime }
    }
    const label = this.string(raw.label, `${path}.label`, false)
    if (label !== undefined) field.label = label
    return field
  }

  metric(value: unknown, path: string): OssieMetric | undefined {
    const member = this.member(value, path)
    if (!member) return undefined
    const { raw: _raw, ...metric } = member
    return metric
  }

  list<T>(value: unknown, path: string, item: (entry: unknown, entryPath: string) => T | undefined): T[] | undefined {
    if (value === undefined) return undefined
    if (!Array.isArray(value)) return this.fail(path, 'must be an array')
    const result: T[] = []
    value.forEach((entry, index) => {
      const parsed = item(entry, `${path}[${index}]`)
      if (parsed !== undefined) result.push(parsed)
    })
    return result
  }

  dataset(value: unknown, path: string): OssieDataset | undefined {
    if (!isObject(value)) return this.fail(path, 'must be an object')
    const name = this.string(value.name, `${path}.name`, true)
    const source = this.string(value.source, `${path}.source`, true)
    if (!name || !source) return undefined
    const dataset: OssieDataset = { name, source }
    const primaryKey = value.primary_key === undefined ? undefined : this.keyList(value.primary_key, `${path}.primary_key`)
    if (primaryKey) dataset.primary_key = primaryKey
    if (value.unique_keys !== undefined) {
      const keys = this.list(value.unique_keys, `${path}.unique_keys`, (entry, entryPath) => this.keyList(entry, entryPath))
      if (keys) dataset.unique_keys = keys
    }
    const description = this.string(value.description, `${path}.description`, false)
    if (description !== undefined) dataset.description = description
    const aiContext = this.aiContext(value.ai_context, `${path}.ai_context`)
    if (aiContext !== undefined) dataset.ai_context = aiContext
    const fields = this.list(value.fields, `${path}.fields`, (entry, entryPath) => this.field(entry, entryPath))
    if (fields) dataset.fields = fields
    const metrics = this.list(value.metrics, `${path}.metrics`, (entry, entryPath) => this.metric(entry, entryPath))
    if (metrics) dataset.metrics = metrics
    const extensions = this.extensions(value.nonportable_extensions, `${path}.nonportable_extensions`)
    if (extensions) dataset.nonportable_extensions = extensions
    return dataset
  }

  relationship(value: unknown, path: string): OssieRelationship | undefined {
    if (!isObject(value)) return this.fail(path, 'must be an object')
    const name = this.string(value.name, `${path}.name`, true)
    const from = this.string(value.from, `${path}.from`, true)
    const to = this.string(value.to, `${path}.to`, true)
    const fromColumns = this.stringArray(value.from_columns, `${path}.from_columns`)
    const toColumns = this.stringArray(value.to_columns, `${path}.to_columns`)
    if (!name || !from || !to || !fromColumns || !toColumns) return this.fail(path, 'needs name, from, to, from_columns and to_columns')
    if (fromColumns.length === 0 || fromColumns.length !== toColumns.length) {
      return this.fail(path, 'from_columns and to_columns must be non-empty and the same length')
    }
    const relationship: OssieRelationship = { name, from, to, from_columns: fromColumns, to_columns: toColumns }
    if (value.cardinality !== undefined) {
      const cardinalities: OssieCardinality[] = ['ManyToOne', 'OneToMany', 'OneToOne']
      const cardinality = cardinalities.find((candidate) => candidate === value.cardinality)
      if (cardinality) relationship.cardinality = cardinality
      else this.fail(`${path}.cardinality`, 'must be ManyToOne, OneToMany or OneToOne')
    }
    const aiContext = this.aiContext(value.ai_context, `${path}.ai_context`)
    if (aiContext !== undefined) relationship.ai_context = aiContext
    const extensions = this.extensions(value.nonportable_extensions, `${path}.nonportable_extensions`)
    if (extensions) relationship.nonportable_extensions = extensions
    return relationship
  }
}

/** Validate a parsed Ossie document and return it typed, or every problem found. */
export function parseOssieModel(input: unknown): OssieParseResult {
  const c = new Collector()
  if (!isObject(input)) return { ok: false, errors: ['document: must be an object (one semantic model per document)'] }
  if (input.semantic_model !== undefined) {
    return { ok: false, errors: ['document: legacy `semantic_model` wrapper; migrate to the flat core format (see the spec\'s "Migrating earlier document shapes")'] }
  }
  const version = c.string(input.version, 'version', true)
  const name = c.string(input.name, 'name', true)
  const datasets = c.list(input.datasets, 'datasets', (entry, path) => c.dataset(entry, path))
  if (input.datasets === undefined || (datasets && datasets.length === 0)) c.fail('datasets', 'must be a non-empty array')
  const model: OssieModel = { version: version ?? '', name: name ?? '', datasets: datasets ?? [] }
  const description = c.string(input.description, 'description', false)
  if (description !== undefined) model.description = description
  const aiContext = c.aiContext(input.ai_context, 'ai_context')
  if (aiContext !== undefined) model.ai_context = aiContext
  const relationships = c.list(input.relationships, 'relationships', (entry, path) => c.relationship(entry, path))
  if (relationships) model.relationships = relationships
  const metrics = c.list(input.metrics, 'metrics', (entry, path) => c.metric(entry, path))
  if (metrics) model.metrics = metrics
  const extensions = c.extensions(input.nonportable_extensions, 'nonportable_extensions')
  if (extensions) model.nonportable_extensions = extensions
  return c.errors.length > 0 ? { ok: false, errors: c.errors } : { ok: true, model }
}

/** Read a vendor's extension payload from a list, if present. */
export function findExtension(
  extensions: OssieNonportableExtension[] | undefined,
  vendorName: string
): OssieJsonObject | undefined {
  return extensions?.find((extension) => extension.vendor_name === vendorName)?.data
}

export { isJsonValue }
