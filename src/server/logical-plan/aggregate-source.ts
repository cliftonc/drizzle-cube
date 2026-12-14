import type { Cube, PreAggregationCTEInfo, QueryContext, SemanticQuery } from '../types/index.js'
import type { ValidationDiagnostic } from '../validation-diagnostic.js'
import type { OptimiserEngineType } from './optimiser.js'
import { planRecordDeduplication } from './record-key-deduplication.js'
import { planRelatedAggregates } from './related-aggregates.js'
import type { JoinRef, KeysDeduplication, MeasureRef, SimpleSource } from './types.js'

export interface OwnerAggregateInput {
  primaryCube: Cube
  joins: JoinRef[]
  preAggregations: PreAggregationCTEInfo[]
  cubes: Map<string, Cube>
  query: SemanticQuery
  context: QueryContext
  engine?: OptimiserEngineType
}

type AggregateSourceResult =
  | { source: SimpleSource | KeysDeduplication; strategy: 'simple' | 'keysDeduplication'; preAggregationCTEs: PreAggregationCTEInfo[] }
  | { diagnostic: ValidationDiagnostic }

/** Choose the row population for the single-owner and related-owner reductions. */
export function buildOwnerAggregateSource(
  source: SimpleSource, input: OwnerAggregateInput, legacyKeys: boolean, hasExistenceJoins: boolean
): AggregateSourceResult | undefined {
  if (!legacyKeys || input.preAggregations.some(cte => cte.cteReason === 'hasMany')) {
    const relatedAggregates = planRelatedAggregates(input)
    if (relatedAggregates) {
      return { source: { ...source, ctes: [], relatedAggregates }, strategy: 'keysDeduplication', preAggregationCTEs: [] }
    }
  }

  const record = planRecordDeduplication({ ...input, preferLegacyKeys: legacyKeys && !hasExistenceJoins })
  if (!record) return
  if (record.type === 'invalidKey') return { diagnostic: record.diagnostic }
  if (record.type === 'rowLevel') return { source: { ...source, ctes: [] }, strategy: 'simple', preAggregationCTEs: [] }

  // A retained CTE selects keys using its original join and filter semantics.
  // Its measure arguments are read from the owner table after deduplication.
  const preAggregationCTEs = record.keepFilteredKeys ? input.preAggregations.map(cte => ({ ...cte, measures: [] })) : []
  const ctes = record.keepFilteredKeys
    ? source.ctes.map(cte => ({ ...cte, measures: [], schema: { ...cte.schema, measures: [] } }))
    : []
  const rows = { ...source, ctes }
  return {
    source: { type: 'keysDeduplication', schema: rows.schema, keysSource: rows, measureSource: rows, joinOn: record.keys, joinBack: true },
    strategy: 'keysDeduplication',
    preAggregationCTEs
  }
}

/** A measured CTE matches by equality. Its direct custom comparison can match different records. */
export function customJoinAggregateDiagnostic(source: SimpleSource, multiplied: MeasureRef[]): ValidationDiagnostic | undefined {
  if (!multiplied.some(({ cube }) => cube.name === source.primaryCube.name)) return
  const comparedCTE = source.ctes.find(cte => source.joins.some(join =>
    join.target.name === cte.cube.name && join.joinDef.on.some(key => key.as)))
  if (comparedCTE) {
    return {
      key: 'server.errors.aggregateCustomJoinComparison',
      params: { cubeName: comparedCTE.cube.name },
      members: [...new Set([...multiplied.map(({ name }) => name), ...comparedCTE.measures])]
    }
  }
}
