/**
 * useCubeLoadQuery - TanStack Query hook for cube data loading
 *
 * Features:
 * - Built-in debouncing to prevent excessive API calls
 * - Automatic query deduplication
 * - Background refetch support
 * - Proper loading/error states
 * - Query key based on query content for caching
 *
 * This hook replaces the manual debouncing and query execution
 * in useQueryExecution.
 */

import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useMemo, useState, useCallback, useEffect } from 'react'
import { useRefetchCurrentQuery } from './useRefetchCurrentQuery.js'
import { useCubeApi } from '../../providers/CubeApiProvider.js'
import { useCubeFeatures } from '../../providers/CubeFeaturesProvider.js'
import type { CubeQuery, CubeResultSet } from '../../types.js'
import type { QueryWarning } from '../../shared/types.js'
import { cleanQueryForServer } from '../../shared/utils.js'
import { stableStringify } from '../../shared/queryKey.js'
import { useDebounceQuery } from '../useDebounceQuery.js'
import { withChartGapFilling, type ChartGapFillOptions } from '../../utils/gapFilling.js'
import { createRefetchMaxAgeTracker, type MaxAgeOptions } from '../../client/maxAge.js'
import { resolveSubscribeIntervalSeconds, scheduleSubscription } from '../../client/subscription.js'
import { resultSetServedAgeMs } from '../../utils/freshness.js'
import { useShownRowsAge } from './useShownRowsAge.js'

// Default debounce delay in milliseconds
const DEFAULT_DEBOUNCE_MS = 300

/**
 * Create a stable query key from a CubeQuery
 * The key includes all query parameters to ensure proper caching
 */
export function createQueryKey(query: CubeQuery | null): readonly unknown[] {
  if (!query) return ['cube', 'load', null] as const
  // Use JSON.stringify for deep equality comparison
  return ['cube', 'load', stableStringify(query)] as const
}

export interface UseCubeLoadQueryOptions {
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
   * Fill missing time buckets for a chart (Cube.js-style, client-side). The
   * server returns observed rows only; when set, the returned result set's rows
   * are gap-filled per `ChartGapFillOptions`. Omit for raw rows.
   */
  gapFill?: ChartGapFillOptions
  /**
   * Keep the query current (Cube.js `subscribe`): every 10 seconds, raised to
   * `features.refresh.minIntervalSeconds` when that is larger, refetch with
   * max-age equal to the interval, lowered to just under the age of the rows
   * shown so a tick never gets them back. Works with `features.refresh` off. Stops while the query is skipped or
   * disabled, and in `manualRefresh` mode.
   * @default false
   */
  subscribe?: boolean
}

/**
 * Options for the refetch function. `maxAgeSeconds` is the oldest cached
 * server result accepted; `bustCache: true` is max-age 0.
 */
export type RefetchOptions = MaxAgeOptions

export interface UseCubeLoadQueryResult {
  /** The result set from the query */
  resultSet: CubeResultSet | null
  /** Raw data from the result set */
  rawData: unknown[] | null
  /** Whether the query is loading (initial load) */
  isLoading: boolean
  /** Whether the query is fetching (includes refetch) */
  isFetching: boolean
  /** Whether the data belongs to a previous query rather than the current query */
  isPlaceholderData: boolean
  /** Whether query is debouncing (waiting for user to stop typing) */
  isDebouncing: boolean
  /** Error if the query failed */
  error: Error | null
  /** The debounced query that was executed */
  debouncedQuery: CubeQuery | null
  /** Whether the current query is valid */
  isValidQuery: boolean
  /**
   * Manually refetch the data. Pass `{ maxAgeSeconds }` to accept a cached
   * server result at most that old, or `{ bustCache: true }` to bypass caches.
   */
  refetch: (options?: RefetchOptions) => void
  /** Clear the query cache */
  clearCache: () => void
  /**
   * Whether the query needs to be refreshed (manual refresh mode only).
   * True when the current query config differs from the last executed query.
   */
  needsRefresh: boolean
  /**
   * Execute the current query (manual refresh mode only).
   * In auto-refresh mode, this is the same as refetch().
   */
  executeQuery: (options?: RefetchOptions) => void
  /** Warnings from query planning (e.g., fan-out without dimensions) */
  warnings: QueryWarning[] | undefined
}

/**
 * Check if a query is valid (has at least one measure or dimension)
 */
function isValidCubeQuery(query: CubeQuery | null): boolean {
  if (!query) return false
  const hasMeasures = Boolean(query.measures && query.measures.length > 0)
  const hasDimensions = Boolean(query.dimensions && query.dimensions.length > 0)
  const hasTimeDimensions = Boolean(query.timeDimensions && query.timeDimensions.length > 0)
  return hasMeasures || hasDimensions || hasTimeDimensions
}

/**
 * TanStack Query hook for loading cube data with debouncing
 *
 * Usage:
 * ```tsx
 * const { resultSet, rawData, isLoading, error } = useCubeLoadQuery(query, {
 *   debounceMs: 300,
 *   skip: !isReady
 * })
 * ```
 */
export function useCubeLoadQuery(
  query: CubeQuery | null,
  options: UseCubeLoadQueryOptions = {}
): UseCubeLoadQueryResult {
  const {
    skip = false,
    enabled = true,
    debounceMs = DEFAULT_DEBOUNCE_MS,
    resetResultSetOnChange = true,
    staleTime = 60 * 1000,
    keepPreviousData = true,
    gapFill,
    subscribe = false,
  } = options
  // Primitives, so an inline `gapFill` object doesn't re-wrap on every render
  const gapFillEnabled = !!gapFill
  const gapFillMissingDates = gapFill?.fillMissingDates

  const { cubeApi, batchCoordinator, enableBatching } = useCubeApi()
  const queryClient = useQueryClient()

  // Get manual refresh mode from features
  const { features } = useCubeFeatures()
  const manualRefresh = features.manualRefresh ?? false

  // Track the last executed query (for manual refresh mode)
  // This is the query that was last sent to the server
  const [executedQueryKey, setExecutedQueryKey] = useState<string | null>(null)

  // Validate query
  const isValidQuery = isValidCubeQuery(query)

  // Silence unused variable warning - used for future functionality
  void resetResultSetOnChange

  // Use shared debounce hook
  const { debouncedValue: debouncedQuery, isDebouncing } = useDebounceQuery(query, {
    isValid: isValidQuery,
    skip,
    debounceMs,
  })

  // Transform query for server (converts filter groups)
  const serverQuery = useMemo(() => {
    if (!debouncedQuery) return null
    return cleanQueryForServer(debouncedQuery)
  }, [debouncedQuery])

  // Calculate if the current query differs from the last executed query
  const currentQueryKey = serverQuery ? stableStringify(serverQuery) : null
  const needsRefresh = useMemo(() => {
    if (!manualRefresh) return false
    if (!currentQueryKey) return false
    // On first load (executedQueryKey is null), don't show "needs refresh" - we'll auto-execute
    if (executedQueryKey === null) return false
    // After initial execution, show "needs refresh" when query has changed
    return currentQueryKey !== executedQueryKey
  }, [manualRefresh, currentQueryKey, executedQueryKey])

  // In manual refresh mode, only execute when explicitly triggered
  // In auto mode, execute whenever serverQuery is valid and not skipped
  const shouldExecute = useMemo(() => {
    if (!serverQuery || skip) return false
    if (!manualRefresh) return true // Auto mode: always execute
    // Manual mode: auto-execute on first load (executedQueryKey is null),
    // then require explicit trigger for subsequent changes
    if (executedQueryKey === null) return true // First load: auto-execute
    return executedQueryKey === currentQueryKey
  }, [serverQuery, skip, manualRefresh, executedQueryKey, currentQueryKey])

  // Max-age recorded by refetch, kept until a fetch with it succeeds
  const [refetchMaxAge] = useState(createRefetchMaxAgeTracker)

  // Execute query with TanStack Query
  const queryKey = createQueryKey(serverQuery)
  const queryResult = useQuery({
    queryKey,
    queryFn: async () => {
      if (!serverQuery) throw new Error('No query provided')

      // With the max-age asked for by the refetch that triggered this fetch, if any
      return refetchMaxAge.runFetch((loadOptions) => {
        // Use batch coordinator if enabled (collects queries for a short window,
        // one queue per max-age, so a bust is the max-age 0 queue)
        if (enableBatching && batchCoordinator) {
          return batchCoordinator.register(serverQuery, loadOptions)
        }

        // Fall back to direct load when batching disabled
        return cubeApi.load(serverQuery, loadOptions)
      })
    },
    enabled: shouldExecute && enabled,
    // A max-age recorded while skipped or disabled makes the cached result stale,
    // so the query fetches with it once enabled
    staleTime: () => (refetchMaxAge.hasPendingMaxAge() ? 0 : staleTime),
    placeholderData: keepPreviousData ? (prevData) => prevData : undefined,
  })

  // In auto mode, track executed query for consistency
  // This ensures needsRefresh stays false when query auto-executes
  useEffect(() => {
    if (!manualRefresh && serverQuery && !skip) {
      setExecutedQueryKey(currentQueryKey)
    }
  }, [manualRefresh, serverQuery, skip, currentQueryKey])

  // Track when query successfully executes in manual refresh mode
  // This ensures executedQueryKey is set after the first auto-execution,
  // preventing subsequent auto-executions until user clicks refresh
  useEffect(() => {
    // Only relevant in manual refresh mode
    if (!manualRefresh) return

    // When query successfully completes (and we were executing)
    // update the executed query key
    if (shouldExecute && queryResult.isSuccess && !queryResult.isFetching && serverQuery) {
      setExecutedQueryKey(currentQueryKey)
    }
  }, [manualRefresh, shouldExecute, queryResult.isSuccess, queryResult.isFetching, serverQuery, currentQueryKey])

  // The fetched result set, gap-filled for a chart when asked. The cached
  // result stays raw, so changing the chart setting never refetches.
  const fetchedResultSet = useMemo(() => {
    if (!queryResult.data) return null
    if (!gapFillEnabled) return queryResult.data
    return withChartGapFilling(queryResult.data, { fillMissingDates: gapFillMissingDates })
  }, [queryResult.data, gapFillEnabled, gapFillMissingDates])

  // Extract raw data from result set
  const rawData = useMemo(() => {
    if (!fetchedResultSet) return null
    try {
      return fetchedResultSet.rawData()
    } catch {
      return null
    }
  }, [fetchedResultSet])

  // Extract warnings from result set
  const warnings = useMemo((): QueryWarning[] | undefined => {
    if (!queryResult.data?.loadResponse) return undefined
    const lr = queryResult.data.loadResponse
    // Handle nested structure: loadResponse.results[0].warnings
    if (lr.results && lr.results[0]?.warnings) {
      return lr.results[0].warnings
    }
    // Handle flat structure: loadResponse.warnings
    return lr.warnings
  }, [queryResult.data])

  // Execute query function - for manual refresh mode, triggers execution
  // Also serves as refetch in auto mode
  // While the hook is skipped (an off-screen portlet) the max-age waits until
  // the query is enabled and fetches.
  const refetchQuery = useRefetchCurrentQuery(queryResult.refetch, queryKey)
  const shownRowsAge = useShownRowsAge(
    queryResult.isPlaceholderData ? undefined : resultSetServedAgeMs(queryResult.data),
    queryResult.dataUpdatedAt
  )
  const executeQuery = useCallback((options?: RefetchOptions) => {
    const cancelRefetch = refetchMaxAge.recordMaxAge(options, shownRowsAge())
    if (!serverQuery || skip) return

    // Mark this query as executed (for manual refresh mode)
    setExecutedQueryKey(currentQueryKey)

    // A disabled query (scrolled away) fetches with the max-age once enabled;
    // the observer's refetch would run it now
    if (enabled) void refetchQuery({ cancelRefetch })
  }, [refetchMaxAge, shownRowsAge, serverQuery, skip, enabled, currentQueryKey, refetchQuery])

  // Refetch is an alias for executeQuery for backward compatibility
  const refetch = executeQuery

  // Subscription: refetch on the subscribe interval while the query runs.
  // executeQuery changes with the query, so a new query restarts the timer.
  const subscribeIntervalSeconds = resolveSubscribeIntervalSeconds(features.refresh?.minIntervalSeconds)
  const subscriptionActive = subscribe && !manualRefresh && shouldExecute && enabled
  useEffect(() => {
    if (!subscriptionActive) return
    return scheduleSubscription(subscribeIntervalSeconds, executeQuery)
  }, [subscriptionActive, subscribeIntervalSeconds, executeQuery])

  // Clear cache function
  const clearCache = () => {
    queryClient.removeQueries({ queryKey: ['cube', 'load'] })
  }

  // Handle resetResultSetOnChange
  const resultSet = useMemo(() => {
    if (resetResultSetOnChange && isDebouncing) {
      // Keep showing old data while debouncing
      return fetchedResultSet
    }
    return fetchedResultSet
  }, [fetchedResultSet, isDebouncing, resetResultSetOnChange])

  return {
    resultSet,
    rawData,
    isLoading: queryResult.isLoading || isDebouncing,
    isFetching: queryResult.isFetching,
    isPlaceholderData: queryResult.isPlaceholderData,
    isDebouncing,
    error: queryResult.error,
    debouncedQuery,
    isValidQuery,
    refetch,
    clearCache,
    needsRefresh,
    executeQuery,
    warnings,
  }
}
