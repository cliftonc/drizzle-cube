/**
 * Apache Ossie core semantic-model types (flat document shape, spec version 0.3.0.dev0).
 *
 * Only the parts drizzle-cube reads or writes are typed precisely; vendor
 * payloads stay `OssieJsonValue` because Ossie carries them without interpreting them.
 * Spec: https://github.com/apache/ossie/blob/main/core-spec/spec.md
 */

export const OSSIE_SPEC_VERSION = '0.3.0.dev0'

/** `vendor_name` drizzle-cube uses for its own non-portable extensions. */
export const DRIZZLE_CUBE_VENDOR = 'DRIZZLE_CUBE'

export type OssieJsonValue =
  | string
  | number
  | boolean
  | null
  | OssieJsonValue[]
  | { [key: string]: OssieJsonValue }

export type OssieJsonObject = { [key: string]: OssieJsonValue }

export type OssieDataType =
  | 'String'
  | 'Integer'
  | 'Decimal'
  | 'Float'
  | 'Boolean'
  | 'Date'
  | 'Time'
  | 'DateTime'
  | 'DateTimeTz'
  | 'Opaque'

export const OSSIE_DATA_TYPES: readonly OssieDataType[] = [
  'String', 'Integer', 'Decimal', 'Float', 'Boolean', 'Date', 'Time', 'DateTime', 'DateTimeTz', 'Opaque'
]

export type OssieCardinality = 'ManyToOne' | 'OneToMany' | 'OneToOne'

export interface OssieAiContextObject {
  instructions?: string
  synonyms?: string[]
  examples?: string[]
  [key: string]: OssieJsonValue | undefined
}

export type OssieAiContext = string | OssieAiContextObject

export interface OssieNonportableExtension {
  vendor_name: string
  data: OssieJsonObject
}

export interface OssieDialectExpression {
  dialect: string
  expression: string
}

export interface OssieExpression {
  /** Primary, portable OSSIE_SQL_2026 form. */
  sql?: string
  nonportable_dialects?: OssieDialectExpression[]
}

export interface OssieExtendedMetadata {
  group_labels?: string[]
  hidden?: boolean
  desired_direction?: 'higher_is_better' | 'lower_is_better' | 'neutral'
  default_aggregation?: string
  default_time_granularity?: string
}

export interface OssieField {
  name: string
  expression: OssieExpression
  dimension?: { is_time?: boolean }
  label?: string
  display_name?: string
  description?: string
  datatype?: OssieDataType
  ai_context?: OssieAiContext
  extended_metadata?: OssieExtendedMetadata
  nonportable_extensions?: OssieNonportableExtension[]
}

export interface OssieMetric {
  name: string
  expression: OssieExpression
  display_name?: string
  description?: string
  datatype?: OssieDataType
  ai_context?: OssieAiContext
  extended_metadata?: OssieExtendedMetadata
  nonportable_extensions?: OssieNonportableExtension[]
}

export interface OssieDataset {
  name: string
  source: string
  primary_key?: string[]
  unique_keys?: string[][]
  description?: string
  ai_context?: OssieAiContext
  fields?: OssieField[]
  metrics?: OssieMetric[]
  nonportable_extensions?: OssieNonportableExtension[]
}

export interface OssieRelationship {
  name: string
  from: string
  to: string
  from_columns: string[]
  to_columns: string[]
  cardinality?: OssieCardinality
  ai_context?: OssieAiContext
  nonportable_extensions?: OssieNonportableExtension[]
}

export interface OssieModel {
  version: string
  name: string
  description?: string
  ai_context?: OssieAiContext
  datasets: OssieDataset[]
  relationships?: OssieRelationship[]
  metrics?: OssieMetric[]
  nonportable_extensions?: OssieNonportableExtension[]
}

/** A non-fatal conversion note: something approximated, preserved elsewhere, or skipped. */
export interface OssieWarning {
  code: string
  message: string
  dataset?: string
  member?: string
}
