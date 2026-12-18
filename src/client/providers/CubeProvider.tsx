/**
 * CubeProvider - Backward Compatibility Wrapper
 *
 * This provider wraps the three specialized context providers (API, Meta, Features)
 * to maintain 100% backward compatibility with existing code using useCubeContext().
 *
 * New code should use the specialized hooks (useCubeApi, useCubeMeta, useCubeFeatures)
 * for better performance and selective re-rendering.
 *
 * Also includes TanStack Query's QueryClientProvider for data fetching in
 * AnalysisBuilder and other components that use TanStack Query hooks.
 */

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { CubeApiProvider, useCubeApi } from './CubeApiProvider.js'
import { CubeMetaProvider } from './CubeMetaProvider.js'
import { useCubeMeta } from './CubeMetaContext.js'
import { CubeFeaturesProvider, useCubeFeatures } from './CubeFeaturesProvider.js'
import { UsageEventsProvider } from './UsageEventsProvider.js'
import type { CubeQueryOptions, CubeApiOptions, FeaturesConfig, DashboardLayoutMode, CubeMeta, FieldLabelMap, UsageEventsClientOptions } from '../types.js'
import type { CubeClient } from '../client/CubeClient.js'
import type { BatchCoordinator } from '../client/BatchCoordinator.js'
import type { ChartDefinition } from '../charts/chartPlugin.js'
import { chartPluginRegistry } from '../charts/chartPlugin.js'
import { I18nProvider } from './I18nProvider.js'
import { setDebugMode } from '../../i18n/runtime.js'

const DEFAULT_API_OPTIONS: CubeApiOptions = { apiUrl: '/cubejs-api/v1' }

/** Retries left to a request that failed for a reason retrying might fix. */
const MAX_RETRIES = 3

/**
 * A 4xx is the server's verdict on the request itself — an invalid query, an
 * unknown member, a missing dashboard. Retrying it cannot change the answer; it
 * only delays the error by the backoff (~7s over three attempts), which is the
 * difference between a widget reporting a bad query at once and appearing to
 * hang. 5xx and network failures are still retried.
 */
function isRequestFault(error: unknown): boolean {
  const status = (error as { status?: number } | null)?.status
  return typeof status === 'number' && status >= 400 && status < 500
}

export const createCubeQueryClient = () => new QueryClient({
  defaultOptions: {
    queries: {
      // Stale time: 5 minutes (matches existing cache duration)
      staleTime: 5 * 60 * 1000,
      // GC time: 15 minutes
      gcTime: 15 * 60 * 1000,
      retry: (failureCount, error) => !isRequestFault(error) && failureCount < MAX_RETRIES,
      // Don't refetch on window focus by default (can be overridden per-query)
      refetchOnWindowFocus: false,
    },
  },
})

// Legacy default client (useful for tests or explicit injection)
export const queryClient = createCubeQueryClient()

// Backward compatible interface - merges all three contexts
interface CubeContextValue {
  cubeApi: CubeClient
  options?: CubeQueryOptions
  meta: CubeMeta | null
  labelMap: FieldLabelMap
  metaLoading: boolean
  metaError: string | null
  getFieldLabel: (fieldName: string) => string
  refetchMeta: () => void
  updateApiConfig: (apiOptions: CubeApiOptions, token?: string) => void
  features: FeaturesConfig
  batchCoordinator: BatchCoordinator | null
  enableBatching: boolean
  dashboardModes: DashboardLayoutMode[]
}

interface CubeProviderProps {
  cubeApi?: CubeClient
  apiOptions?: CubeApiOptions
  token?: string
  options?: CubeQueryOptions
  features?: FeaturesConfig
  dashboardModes?: DashboardLayoutMode[]
  enableBatching?: boolean
  batchDelayMs?: number  // Delay in ms to collect queries before batching (default: 100)
  /**
   * Keep this instance stable within a workspace. Replacing it remounts the
   * children and clears updateApiConfig overrides. Pass the current apiOptions
   * and token with the new client.
   */
  queryClient?: QueryClient
  /** Custom chart definitions to register. Overrides built-in charts when `type` matches. */
  customCharts?: ChartDefinition[]
  /** Locale code for i18n (default: 'en-GB'). Bundled locales are loaded via dynamic import. */
  locale?: string
  /** Optional translation overrides merged on top of the loaded locale. */
  translations?: Record<string, string>
  /** Enable i18n debug mode — logs console warnings for missing translation keys. */
  debugI18n?: boolean
  /**
   * Usage-event options. The dashboard components emit usage events whenever
   * the server's `/meta` reports a usage-event sink; without one they send nothing.
   */
  usageEvents?: UsageEventsClientOptions
  children: ReactNode
}

/**
 * CubeProvider - Three-layer context wrapper
 *
 * Wraps children in three isolated context providers for optimal performance:
 * 1. CubeApiProvider - Stable API layer (changes only on auth)
 * 2. CubeMetaProvider - Metadata layer (changes on metadata load)
 * 3. CubeFeaturesProvider - Feature flags layer (changes on feature updates)
 */
export function CubeProvider({
  cubeApi: _initialCubeApi, // Intentionally unused - for backward compatibility
  apiOptions,
  token,
  options,
  features,
  dashboardModes,
  enableBatching,
  batchDelayMs,
  queryClient: providedQueryClient,
  customCharts,
  locale,
  translations,
  debugI18n,
  usageEvents,
  children
}: CubeProviderProps) {
  // Enable/disable i18n debug mode (warns on missing keys)
  useEffect(() => {
    setDebugMode(!!debugI18n)
  }, [debugI18n])

  const [internalQueryClient] = useState(() => createCubeQueryClient())
  const queryClient = providedQueryClient ?? internalQueryClient

  // TanStack Query observers keep the client they mounted with. Reset them
  // and the usage-event queue together before children see the next client.
  const [scope, setScope] = useState({ client: queryClient, key: 0 })
  if (scope.client !== queryClient) {
    setScope({ client: queryClient, key: scope.key + 1 })
  }

  // Register only the chart definitions that changed. A new registration gives
  // the chart a new lazy component, so React mounts it again and the chart
  // loses its state, such as the page of a table.
  const registeredChartsRef = useRef(new Map<string, ChartDefinition>())
  useEffect(() => {
    const registered = registeredChartsRef.current
    const next = new Map((customCharts ?? []).map(chart => [chart.type, chart]))

    for (const type of [...registered.keys()]) {
      if (!next.has(type)) {
        chartPluginRegistry.unregister(type)
        registered.delete(type)
      }
    }

    for (const [type, chart] of next) {
      if (registered.get(type) !== chart) {
        chartPluginRegistry.register(chart)
        registered.set(type, chart)
      }
    }
  }, [customCharts])

  // Unregister the custom charts when the provider unmounts
  useEffect(() => () => {
    for (const type of registeredChartsRef.current.keys()) {
      chartPluginRegistry.unregister(type)
    }
    registeredChartsRef.current.clear()
  }, [])

  return (
    <I18nProvider locale={locale} translations={translations}>
      <QueryClientProvider key={scope.key} client={queryClient}>
        <CubeApiProvider
          apiOptions={apiOptions || DEFAULT_API_OPTIONS}
          token={token}
          options={options}
          locale={locale}
          enableBatching={enableBatching}
          batchDelayMs={batchDelayMs}
        >
          <CubeMetaProvider>
            <UsageEventsProvider getClientContext={usageEvents?.getClientContext}>
              <CubeFeaturesProvider features={features} dashboardModes={dashboardModes}>
                {children}
              </CubeFeaturesProvider>
            </UsageEventsProvider>
          </CubeMetaProvider>
        </CubeApiProvider>
      </QueryClientProvider>
    </I18nProvider>
  )
}

/**
 * useCubeContext - Backward compatible hook
 *
 * Merges all three contexts into a single object for backward compatibility.
 * Components using this hook will re-render when ANY context changes.
 *
 * For better performance, use specialized hooks:
 * - useCubeApi() - Only re-renders on API changes
 * - useCubeMeta() - Only re-renders on metadata changes
 * - useCubeFeatures() - Only re-renders on feature changes
 */
export function useCubeContext(): CubeContextValue {
  const api = useCubeApi()
  const meta = useCubeMeta()
  const featuresCtx = useCubeFeatures()

  return useMemo(() => ({
    ...api,
    ...meta,
    features: featuresCtx.features,
    dashboardModes: featuresCtx.dashboardModes
  }), [api, meta, featuresCtx])
}

// Re-export specialized hooks for better tree-shaking and performance
export { useCubeApi, useCubeMeta, useCubeFeatures }

// Export factory for testing and advanced use cases
export { createCubeQueryClient as createQueryClient }
