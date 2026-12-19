/**
 * useMultiCubeLoadQuery - TanStack Query hook for multi-cube data loading
 *
 * Features:
 * - Execute multiple cube queries in parallel
 * - Merge results using configurable strategies
 * - Built-in debouncing to prevent excessive API calls
 * - Per-query error tracking
 * - BatchCoordinator integration for dashboard-level batching
 */

import { useQuery } from '@tanstack/react-query'
import { useCallback, useMemo, useState } from 'react'
import { useRefetchCurrentQuery } from './useRefetchCurrentQuery.js'
import { useCubeApi } from '../../providers/CubeApiProvider.js'
import type { MultiQueryConfig, CubeQuery, CubeResultSet } from '../../types.js'
import { cleanQueryForServer } from '../../shared/utils.js'
import { mergeQueryResults } from '../../utils/multiQueryUtils.js'
import { stableStringify } from '../../shared/queryKey.js'
import { useDebounceQuery } from '../useDebounceQuery.js'
import { withChartGapFilling, type ChartGapFillOptions } from '../../utils/gapFilling.js'
import { createRefetchMaxAgeTracker, type MaxAgeOptions } from '../../client/maxAge.js'
import { resultSetServedAgeMs } from '../../utils/freshness.js'
import { useShownRowsAge } from './useShownRowsAge.js'

type MultiQueryServerConfig = MultiQueryConfig & { queries: CubeQuery[] }

/**
 * Gap-fill each successful query's result set for a chart, then re-derive the
 * merged and per-query data from the filled rows.
 */
function fillMultiQueryData(
  resultSets: CubeResultSet[],
  errors: (Error | null)[],
  config: MultiQueryServerConfig,
  gapFill: ChartGapFillOptions
): { resultSets: CubeResultSet[]; data: unknown[]; perQueryData: (unknown[] | null)[] } {
  const filled = resultSets.map((rs, i) => (errors[i] || !rs ? rs : withChartGapFilling(rs, gapFill)))
  const successful = filled.filter((_, i) => !errors[i])
  const successfulQueries = config.queries.filter((_, i) => !errors[i])
  return {
    resultSets: filled,
    data: successful.length > 0
      ? mergeQueryResults(successful, successfulQueries, config.mergeStrategy, config.mergeKeys, config.queryLabels)
      : [],
    perQueryData: filled.map((rs, i) => (errors[i] ? null : rs.rawData()))
  }
}

// Default debounce delay in milliseconds
const DEFAULT_DEBOUNCE_MS = 300

/**
 * Create a stable query key for multi-query
 */
export function createMultiQueryKey(
  config: MultiQueryConfig | null
): readonly unknown[] {
  if (!config) return ['cube', 'multiLoad', null] as const
  return ['cube', 'multiLoad', stableStringify(config)] as const
}

export interface UseMultiCubeLoadQueryOptions {
  /**
   * Whether to skip the query
   * @default false
   */
  skip?: boolean
  /**
   * Whether the query may fetch. Unlike `skip`, false keeps the query key and
   * its data; a refetch while disabled marks the query stale, and it fetches
   * once enabled again.
   * @default true
   */
  enabled?: boolean
  /**
   * Debounce delay in milliseconds
   * @default 300
   */
  debounceMs?: number
  /**
   * Whether to reset result set when query changes
   * @default true
   */
  resetResultSetOnChange?: boolean
  /**
   * Stale time in milliseconds
   * @default 60 * 1000 (1 minute)
   */
  staleTime?: number
  /**
   * Whether to keep previous data while loading new data
   * @default true
   */
  keepPreviousData?: boolean
  /**
   * Fill missing time buckets for a chart (Cube.js-style, client-side). When
   * set, each query's rows are gap-filled per `ChartGapFillOptions` before
   * merging. Omit for raw rows.
   */
  gapFill?: ChartGapFillOptions
}

export interface UseMultiCubeLoadQueryResult {
  /** Merged data from all queries */
  data: unknown[] | null
  /** Individual result sets from each query */
  resultSets: (CubeResultSet | null)[] | null
  /** Per-query raw data */
  perQueryData: (unknown[] | null)[] | null
  /** Whether any query is still loading (initial load) */
  isLoading: boolean
  /** Whether any query is fetching (includes refetch) */
  isFetching: boolean
  /** Whether the data belongs to a previous query rather than the current query */
  isPlaceholderData: boolean
  /** Whether query is debouncing (waiting for user to stop typing) */
  isDebouncing: boolean
  /** First error encountered */
  error: Error | null
  /** Per-query errors */
  errors: (Error | null)[]
  /** The debounced config that was executed */
  debouncedConfig: MultiQueryConfig | null
  /** Whether the current config is valid */
  isValidConfig: boolean
  /**
   * Manually refetch the data. Pass `{ maxAgeSeconds }` to accept cached server
   * results at most that old, or `{ bustCache: true }` to bypass caches.
   */
  refetch: (options?: MaxAgeOptions) => void
}

/**
 * Check if a MultiQueryConfig is valid (has at least 2 valid queries)
 */
function isValidMultiQueryConfig(config: MultiQueryConfig | null): boolean {
  if (!config || !config.queries || config.queries.length < 2) return false

  const validQueries = config.queries.filter(
    (q) =>
      (q.measures && q.measures.length > 0) ||
      (q.dimensions && q.dimensions.length > 0) ||
      (q.timeDimensions && q.timeDimensions.length > 0)
  )

  return validQueries.length >= 2
}

/**
 * TanStack Query hook for loading multi-cube data with debouncing
 *
 * Usage:
 * ```tsx
 * const { data, isLoading, error } = useMultiCubeLoadQuery(config, {
 *   debounceMs: 300,
 *   skip: !isMultiQueryMode
 * })
 * ```
 */
export function useMultiCubeLoadQuery(
  config: MultiQueryConfig | null,
  options: UseMultiCubeLoadQueryOptions = {}
): UseMultiCubeLoadQueryResult {
  const {
    skip = false,
    enabled = true,
    debounceMs = DEFAULT_DEBOUNCE_MS,
    resetResultSetOnChange: _resetResultSetOnChange = true,
    staleTime = 60 * 1000,
    keepPreviousData = true,
    gapFill,
  } = options
  // Primitives, so an inline `gapFill` object doesn't re-merge on every render
  const gapFillEnabled = !!gapFill
  const gapFillMissingDates = gapFill?.fillMissingDates

  // Silence unused variable warning - used for future functionality
  void _resetResultSetOnChange

  const { cubeApi, batchCoordinator, enableBatching } = useCubeApi()

  // Validate config
  const isValidConfig = isValidMultiQueryConfig(config)

  // Use shared debounce hook
  const { debouncedValue: debouncedConfig, isDebouncing } = useDebounceQuery(config, {
    isValid: isValidConfig,
    skip,
    debounceMs,
  })

  // Transform queries for server
  const serverConfig = useMemo(() => {
    if (!debouncedConfig) return null
    return {
      ...debouncedConfig,
      queries: debouncedConfig.queries.map((q) => cleanQueryForServer(q)),
    }
  }, [debouncedConfig])

  // Max-age recorded by refetch, kept until a fetch with it succeeds
  const [refetchMaxAge] = useState(createRefetchMaxAgeTracker)

  // Execute multi-query with TanStack Query
  const queryKey = createMultiQueryKey(serverConfig)
  const queryResult = useQuery({
    queryKey,
    queryFn: async () => {
      if (!serverConfig) throw new Error('No config provided')

      const resultSets: CubeResultSet[] = await refetchMaxAge.runFetch((loadOptions) => {
        // Use BatchCoordinator if enabled
        if (enableBatching && batchCoordinator) {
          return Promise.all(
            serverConfig.queries.map((query) => batchCoordinator.register(query, loadOptions))
          )
        }
        // Direct batch call
        return cubeApi.batchLoad(serverConfig.queries, loadOptions)
      })

      // Track per-query errors
      const errors: (Error | null)[] = resultSets.map((rs) => {
        if (rs && 'error' in rs && (rs as { error?: string }).error) {
          return new Error((rs as { error: string }).error)
        }
        return null
      })

      // Get per-query raw data
      const perQueryData: (unknown[] | null)[] = resultSets.map((rs, i) => {
        if (errors[i]) return null
        try {
          return rs.rawData()
        } catch {
          return null
        }
      })

      // Filter successful results for merging
      const successfulResults = resultSets.filter((_, i) => !errors[i])
      const successfulQueries = serverConfig.queries.filter((_, i) => !errors[i])

      // Merge results using configured strategy
      const data =
        successfulResults.length > 0
          ? mergeQueryResults(
              successfulResults,
              successfulQueries,
              serverConfig.mergeStrategy,
              serverConfig.mergeKeys,
              serverConfig.queryLabels
            )
          : []

      return {
        data,
        resultSets,
        perQueryData,
        errors,
        firstError: errors.find((e) => e !== null) || null,
        config: serverConfig,
      }
    },
    enabled: !!serverConfig && !skip && enabled,
    // A max-age recorded while skipped or disabled makes the cached result stale, so the query
    // fetches with it once enabled
    staleTime: () => (refetchMaxAge.hasPendingMaxAge() ? 0 : staleTime),
    placeholderData: keepPreviousData ? (prevData) => prevData : undefined,
  })

  // Refetch with the requested max-age. While the hook is skipped (an
  // off-screen portlet) the max-age waits until the query is enabled and
  // fetches.
  const refetchQuery = useRefetchCurrentQuery(queryResult.refetch, queryKey)
  // The youngest result: a max-age under its age is under every result's
  const servedAges = queryResult.isPlaceholderData
    ? []
    : (queryResult.data?.resultSets ?? []).map(resultSetServedAgeMs).filter((age) => age !== undefined)
  const shownRowsAge = useShownRowsAge(
    servedAges.length > 0 ? Math.min(...servedAges) : undefined,
    queryResult.dataUpdatedAt
  )
  const refetch = useCallback((options?: MaxAgeOptions) => {
    const cancelRefetch = refetchMaxAge.recordMaxAge(options, shownRowsAge())
    // A disabled query (scrolled away) fetches with the max-age once enabled
    if (serverConfig && !skip && enabled) void refetchQuery({ cancelRefetch })
  }, [refetchMaxAge, shownRowsAge, serverConfig, skip, enabled, refetchQuery])

  // Gap-fill for a chart when asked. Uses the config the result was fetched
  // with, so placeholder data from a previous config merges consistently.
  const filledResult = useMemo(() => {
    const result = queryResult.data
    if (!result || !gapFillEnabled) return result
    return {
      ...result,
      ...fillMultiQueryData(result.resultSets, result.errors, result.config, { fillMissingDates: gapFillMissingDates })
    }
  }, [queryResult.data, gapFillEnabled, gapFillMissingDates])

  // Extract data from query result
  const data = filledResult?.data ?? null
  const resultSets = filledResult?.resultSets ?? null
  const perQueryData = filledResult?.perQueryData ?? null
  const errors = filledResult?.errors ?? []
  const error = queryResult.data?.firstError ?? queryResult.error

  return {
    data,
    resultSets,
    perQueryData,
    isLoading: queryResult.isLoading || isDebouncing,
    isFetching: queryResult.isFetching,
    isPlaceholderData: queryResult.isPlaceholderData,
    isDebouncing,
    error,
    errors,
    debouncedConfig,
    isValidConfig,
    refetch,
  }
}
