/**
 * useFlowQuery - Hook for server-side flow query execution
 *
 * Executes flow queries on the server for bidirectional Sankey chart data.
 * Flow queries explore paths BEFORE and AFTER a defined starting step.
 *
 * The server returns { nodes: [], links: [] } structure ready for Sankey visualization.
 */

import { useMemo, useCallback, useState, useEffect } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useRefetchCurrentQuery } from './useRefetchCurrentQuery.js'
import { useCubeApi } from '../../providers/CubeApiProvider.js'
import { useCubeFeatures } from '../../providers/CubeFeaturesProvider.js'
import { useDebounceQuery } from '../useDebounceQuery.js'
import { stableStringify } from '../../shared/queryKey.js'
import type { CubeQuery } from '../../types.js'
import { createRefetchMaxAgeTracker, type MaxAgeOptions } from '../../client/maxAge.js'
import { resultSetComputedAt, resultSetServedAgeMs } from '../../utils/freshness.js'
import { useShownRowsAge } from './useShownRowsAge.js'
import type {
  ServerFlowQuery,
  FlowChartData,
} from '../../types/flow.js'
import { isSankeyData } from '../../types/flow.js'

// Default debounce delay in milliseconds
const DEFAULT_DEBOUNCE_MS = 300

/**
 * Options for useFlowQuery hook
 */
export interface UseFlowQueryOptions {
  /** Skip query execution */
  skip?: boolean
  /** Whether the query may fetch; unlike `skip`, false keeps the key and data (default: true) */
  enabled?: boolean
  /** Debounce delay in milliseconds */
  debounceMs?: number
  /** Callback when query completes successfully */
  onComplete?: (data: FlowChartData) => void
  /** Callback when query fails */
  onError?: (error: Error) => void
}

/**
 * Result from useFlowQuery hook
 */
export interface UseFlowQueryResult {
  /** Transformed flow chart data (nodes and links) */
  data: FlowChartData | null
  /** Raw data from server */
  rawData: unknown[] | null
  /** Cache metadata when served from cache */
  cacheInfo?: { hit: true; cachedAt: string; ttlMs: number; ttlRemainingMs: number } | null
  /** When the rows were computed on the server (cache time on a hit, else response time) */
  computedAt?: string | null
  /** Is initial load in progress */
  isLoading: boolean
  /** Is refetch in progress */
  isFetching: boolean
  /** Is waiting for debounce */
  isDebouncing: boolean
  /** Is executing (loading or fetching) */
  isExecuting: boolean
  /** Error if query failed */
  error: Error | null
  /** Refetch the query. Pass { bustCache: true } to bypass client and server caches. */
  refetch: (options?: MaxAgeOptions) => void
  /** Reset the query cache */
  reset: () => void
  /** The server query being executed */
  serverQuery: ServerFlowQuery | null
  /**
   * Whether the query needs to be refreshed (manual refresh mode only).
   * True when the current flow config differs from the last executed query.
   */
  needsRefresh: boolean
}

/**
 * Check if a ServerFlowQuery is valid for execution
 */
function isValidFlowQuery(query: ServerFlowQuery | null): boolean {
  if (!query?.flow) return false

  const { flow } = query

  // Must have binding key
  if (!flow.bindingKey) return false

  // Must have time dimension
  if (!flow.timeDimension) return false

  // Must have event dimension
  if (!flow.eventDimension) return false

  // Must have starting step with filter
  if (!flow.startingStep?.filter) return false

  // Must have valid depth
  if (flow.stepsBefore < 0 || flow.stepsBefore > 5) return false
  if (flow.stepsAfter < 0 || flow.stepsAfter > 5) return false

  return true
}

/**
 * Transform raw server result to FlowChartData
 */
function transformFlowResult(rawData: unknown[]): FlowChartData | null {
  // Server returns a single row with { nodes: [], links: [] } structure
  if (rawData.length === 1) {
    const row = rawData[0]
    if (row && typeof row === 'object' && 'nodes' in row && 'links' in row) {
      return row as FlowChartData
    }
  }

  // Alternative: Server might return nodes and links as separate items
  // or the entire array might be the flow result
  if (rawData.length > 0) {
    const firstItem = rawData[0]
    // Check if it looks like Sankey data using type guard
    if (firstItem && typeof firstItem === 'object' && isSankeyData(firstItem)) {
      return firstItem as FlowChartData
    }
  }

  return null
}

/**
 * Hook for server-side flow query execution
 *
 * Usage:
 * ```tsx
 * const { data, isLoading, error } = useFlowQuery(serverFlowQuery, {
 *   debounceMs: 300,
 *   skip: !isConfigured
 * })
 *
 * // Results available after single server request
 * <SankeyChart data={data} />
 * ```
 */
export function useFlowQuery(
  query: ServerFlowQuery | null,
  options: UseFlowQueryOptions = {}
): UseFlowQueryResult {
  const {
    skip = false,
    enabled = true,
    debounceMs = DEFAULT_DEBOUNCE_MS,
    onComplete,
    onError,
  } = options

  const { cubeApi } = useCubeApi()
  const queryClient = useQueryClient()

  // Get manual refresh mode from features
  const { features } = useCubeFeatures()
  const manualRefresh = features.manualRefresh ?? false

  // Track the last executed query (for manual refresh mode)
  const [executedQueryKey, setExecutedQueryKey] = useState<string | null>(null)

  // Validate query
  const isValid = isValidFlowQuery(query)

  // Use shared debounce hook
  const { debouncedValue: debouncedQuery, isDebouncing } = useDebounceQuery(
    query,
    {
      isValid,
      skip,
      debounceMs,
    }
  )

  // Create stable query key string for the debounced query (used for TanStack Query cache key)
  const queryKeyString = useMemo(() => {
    if (!debouncedQuery) return null
    return JSON.stringify(debouncedQuery)
  }, [debouncedQuery])

  // Create stable query key string for the RAW input query (used for staleness detection)
  // This detects when the input query has changed but debounce hasn't completed yet
  const rawQueryKeyString = useMemo(() => {
    if (!query) return null
    return JSON.stringify(query)
  }, [query])

  // Create stable query key
  const queryKey = useMemo(() => {
    if (!debouncedQuery) return ['cube', 'flow', null] as const
    return ['cube', 'flow', queryKeyString] as const
  }, [debouncedQuery, queryKeyString])

  // Calculate current query key for manual refresh tracking (uses raw input query)
  const currentQueryKey = query ? stableStringify(query) : null

  // Calculate if the current query differs from the last executed query
  const needsRefresh = useMemo(() => {
    if (!manualRefresh) return false
    if (!currentQueryKey) return false
    // On first load (executedQueryKey is null), don't show "needs refresh" - we'll auto-execute
    if (executedQueryKey === null) return false
    // After initial execution, show "needs refresh" when query has changed
    return currentQueryKey !== executedQueryKey
  }, [manualRefresh, currentQueryKey, executedQueryKey])

  // In manual refresh mode, only execute when explicitly triggered
  // In auto mode, execute whenever query is valid and not skipped
  const shouldExecute = useMemo(() => {
    if (!isValid || !debouncedQuery || skip) return false
    if (!manualRefresh) return true // Auto mode: always execute
    // Manual mode: auto-execute on first load (executedQueryKey is null),
    // then require explicit trigger for subsequent changes
    if (executedQueryKey === null) return true // First load: auto-execute
    return executedQueryKey === currentQueryKey
  }, [isValid, debouncedQuery, skip, manualRefresh, executedQueryKey, currentQueryKey])

  // In auto mode, track executed query for consistency
  // This ensures needsRefresh stays false when query auto-executes
  useEffect(() => {
    if (!manualRefresh && query && !skip && isValid) {
      setExecutedQueryKey(currentQueryKey)
    }
  }, [manualRefresh, query, skip, isValid, currentQueryKey])

  // Max-age recorded by refetch, kept until a fetch with it succeeds
  const [refetchMaxAge] = useState(createRefetchMaxAgeTracker)

  // Execute flow query via TanStack Query
  const queryResult = useQuery({
    queryKey,
    queryFn: async () => {
      if (!debouncedQuery) {
        throw new Error('No flow query available')
      }

      const startTime = performance.now()
      try {
        // Send flow query to server (single request)
        const resultSet = await refetchMaxAge.runFetch((loadOptions) =>
          cubeApi.load(debouncedQuery as unknown as CubeQuery, loadOptions)
        )
      const rawData = resultSet.rawData()
      const executionTime = performance.now() - startTime
      const cacheInfo = resultSet.cacheInfo?.()

      return {
        rawData,
        executionTime,
        cacheInfo,
        computedAt: resultSetComputedAt(resultSet),
        servedAgeMs: resultSetServedAgeMs(resultSet),
        // Include query key in result so we can detect stale data
        // (data from a different query key, e.g., sankey vs sunburst mode)
          // We store the RAW query key so we can compare against the current raw query
          queryKeyString: rawQueryKeyString,
        }
      } catch (error) {
        const err = error instanceof Error ? error : new Error(String(error))
        onError?.(err)
        throw err
      }
    },
    // In manual refresh mode, only execute when explicitly triggered
    enabled: shouldExecute && enabled,
    // 1 minute cache; a max-age recorded while skipped or disabled makes the cached result
    // stale, so the query fetches with it once enabled
    staleTime: () => (refetchMaxAge.hasPendingMaxAge() ? 0 : 60000),
    gcTime: 5 * 60 * 1000, // 5 minute garbage collection
  })

  // Track when query successfully executes in manual refresh mode
  // This ensures executedQueryKey is set after the first auto-execution,
  // preventing subsequent auto-executions until user clicks refresh
  useEffect(() => {
    // Only relevant in manual refresh mode
    if (!manualRefresh) return

    // When query successfully completes (and we were executing)
    // update the executed query key
    if (shouldExecute && queryResult.isSuccess && !queryResult.isFetching && debouncedQuery) {
      setExecutedQueryKey(currentQueryKey)
    }
  }, [manualRefresh, shouldExecute, queryResult.isSuccess, queryResult.isFetching, debouncedQuery, currentQueryKey])

  // Check if data is stale (from a different query key)
  // This happens when switching between sankey/sunburst modes
  // We compare the current RAW query key with the one stored in the data
  // This catches staleness even during debounce (when debouncedQuery hasn't updated yet)
  const isDataStale = rawQueryKeyString !== null &&
    queryResult.data?.queryKeyString !== undefined &&
    queryResult.data.queryKeyString !== rawQueryKeyString

  // Transform server result to chart data
  // Return null if data is stale (from a different query) to show loading instead
  const chartData = useMemo<FlowChartData | null>(() => {
    // If data is stale (from different query), return null to show loading
    if (isDataStale) return null

    if (!queryResult.data?.rawData) return null

    const transformed = transformFlowResult(queryResult.data.rawData)

    // Call completion callback
    if (transformed && queryResult.isSuccess && !queryResult.isFetching) {
      onComplete?.(transformed)
    }

    return transformed
  }, [queryResult.data, queryResult.isSuccess, queryResult.isFetching, onComplete, isDataStale])

  /**
   * Refetch the flow query.
   * `{ maxAgeSeconds }` accepts a cached server result at most that old;
   * `{ bustCache: true }` is max-age 0.
   * While the hook is skipped (an off-screen portlet) the max-age waits until
   * the query is enabled and fetches.
   */
  const refetchQuery = useRefetchCurrentQuery(queryResult.refetch, queryKey)
  const shownRowsAge = useShownRowsAge(
    isDataStale ? undefined : queryResult.data?.servedAgeMs,
    queryResult.dataUpdatedAt
  )
  const refetch = useCallback((options?: MaxAgeOptions) => {
    const cancelRefetch = refetchMaxAge.recordMaxAge(options, shownRowsAge())
    if (!debouncedQuery || !isValid || skip) return

    // Mark this query as executed (for manual refresh mode)
    setExecutedQueryKey(currentQueryKey)

    // A disabled query (scrolled away) fetches with the max-age once enabled
    if (enabled) void refetchQuery({ cancelRefetch })
  }, [refetchMaxAge, shownRowsAge, debouncedQuery, isValid, skip, enabled, currentQueryKey, refetchQuery])

  /**
   * Reset clears the query cache
   */
  const reset = useCallback(() => {
    queryClient.removeQueries({ queryKey })
  }, [queryClient, queryKey])

  return {
    data: chartData,
    rawData: isDataStale ? null : (queryResult.data?.rawData ?? null),
    cacheInfo: queryResult.data?.cacheInfo ?? null,
    computedAt: isDataStale ? null : (queryResult.data?.computedAt ?? null),
    isLoading: queryResult.isLoading || isDataStale,
    isFetching: queryResult.isFetching,
    isDebouncing,
    isExecuting: queryResult.isLoading || queryResult.isFetching || isDataStale,
    error: queryResult.error as Error | null,
    refetch,
    reset,
    serverQuery: debouncedQuery,
    // Manual refresh mode support
    needsRefresh,
  }
}

/**
 * Create a stable query key for flow queries
 */
export function createFlowQueryKey(
  query: ServerFlowQuery | null
): readonly unknown[] {
  if (!query) return ['cube', 'flow', null] as const
  return ['cube', 'flow', JSON.stringify(query)] as const
}
