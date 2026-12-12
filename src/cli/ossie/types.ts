import type { OssieJsonObject } from '../../server/ossie/types.js'
import type { DimensionCategory } from '../../server/types/dimension-categories.js'
import type { DimensionType, MeasureType, TimeGranularity } from '../../server/types/core.js'
import type { GeneratorWarning, PgColumnBuilder } from '../dbt/types.js'

export type OssieSecurityOption =
  | { kind: 'filter'; columnName: string; contextProperty: string }
  | { kind: 'none' }

export interface OssieImportOptions {
  inputPath: string
  dialect: 'postgres'
  outDir: string
  security: OssieSecurityOption
  dryRun: boolean
  check: boolean
  force: boolean
}

/**
 * Body of a TypeScript template literal for a `sql` tag: literal SQL text is
 * already escaped, and column references appear as `${table.property}`.
 */
export interface SqlTemplate {
  body: string
  /** Set when the expression is exactly one column: emitted as `table.property`. */
  column?: string
}

export interface ImportColumn {
  sqlName: string
  propertyName: string
  builder: PgColumnBuilder
  withTimezone: boolean
  /** True when no Ossie datatype was available and `text` was assumed. */
  assumed: boolean
}

export interface ImportDimension {
  key: string
  title?: string
  description?: string
  synonyms?: string[]
  type: DimensionType
  sql: SqlTemplate
  primaryKey: boolean
  shown?: false
  format?: string
  granularities?: TimeGranularity[]
  fillMissingDates?: boolean
  categories?: Record<string, DimensionCategory>
  unmappedValueDisplay?: DimensionCategory
  meta?: OssieJsonObject
}

export interface ImportMeasure {
  key: string
  type: MeasureType
  title?: string
  description?: string
  synonyms?: string[]
  sql?: SqlTemplate
  filters?: SqlTemplate[]
  calculatedSql?: string
  shown?: false
  format?: string
  drillMembers?: string[]
  statisticalConfig?: { percentile?: number; useSample?: boolean }
  meta?: OssieJsonObject
}

export type ImportRelationship = 'belongsTo' | 'hasOne' | 'hasMany'

export interface ImportJoin {
  key: string
  targetCube: string
  targetTableExportName: string
  relationship: ImportRelationship
  on: Array<{ source: string; target: string }>
  sqlJoinType?: 'inner' | 'left' | 'right' | 'full'
  preferredFor?: string[]
}

export type ImportSecurity =
  | { kind: 'filter'; propertyName: string; valueType: 'string' | 'number' | 'boolean'; contextProperty: string }
  | { kind: 'todo'; reason: string }

export interface ImportHierarchy {
  key: string
  title?: string
  levels: string[]
}

export interface ImportCube {
  datasetName: string
  cubeName: string
  cubeExportName: string
  fileName: string
  tableName: string
  schemaName?: string
  tableExportName: string
  title?: string
  description?: string
  exampleQuestions?: string[]
  columns: ImportColumn[]
  dimensions: ImportDimension[]
  measures: ImportMeasure[]
  joins: ImportJoin[]
  hierarchies: ImportHierarchy[]
  security: ImportSecurity
  public?: boolean
  sqlAlias?: string
  dataSource?: string
  meta?: OssieJsonObject
}

export interface NormalizedOssieModel {
  modelName: string
  cubes: ImportCube[]
  warnings: GeneratorWarning[]
}
