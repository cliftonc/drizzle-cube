/**
 * QueryResultCache — wraps the optional result-cache provider: key generation,
 * lookup (with hit/miss/bypass events and cache metadata assembly), and store.
 *
 * Extracted from QueryExecutor. A provider that fails doesn't fail the query:
 * its error is reported via onError.
 */

import type { SecurityContext, SemanticQuery, QueryResult, CacheConfig, CacheProvider, ExecutionOptions } from '../types/index.js'
import { generateCacheKey, UnstableSecurityContextError } from '../cache-utils.js'

/** The caches without an onError for which the log says why a query runs uncached */
const warned = new WeakSet<CacheProvider>()

export class QueryResultCache {
  constructor(private readonly cacheConfig?: CacheConfig) {}

  /**
   * Returns the cache key when caching is enabled and a provider is configured,
   * otherwise undefined (which disables lookup and store). A security context
   * that gets no key (see UnstableSecurityContextError) also gives undefined,
   * reported through onError as a skipped read, since a shared key could serve
   * one context another's rows. Any other error, such as one that a custom
   * securityContextSerializer throws, or a bigint in the query, fails the query.
   */
  generateKey(
    query: SemanticQuery,
    securityContext: SecurityContext,
    cubeSetKey?: string
  ): string | undefined {
    if (this.cacheConfig?.enabled !== false && this.cacheConfig?.provider) {
      try {
        return generateCacheKey(query, securityContext, this.cacheConfig, cubeSetKey)
      } catch (error) {
        if (!(error instanceof UnstableSecurityContextError)) throw error
        if (this.cacheConfig.onError) {
          this.report(error, 'get')
        } else if (!warned.has(this.cacheConfig.provider)) {
          warned.add(this.cacheConfig.provider)
          console.warn(`[drizzle-cube] Query runs uncached: ${error.message}`)
        }
        return undefined
      }
    }
    return undefined
  }

  /**
   * Reports a cache error to the app. A query needs no cache to run, so an
   * onError that throws, or rejects because it is async, stops neither the
   * query nor the process, but the log says so.
   */
  private report(error: Error, operation: 'get' | 'set'): void {
    void (async () => this.cacheConfig?.onError?.(error, operation))().catch((hookError: unknown) => {
      console.warn('[drizzle-cube] cache.onError failed:', hookError)
    })
  }

  /**
   * Look up a cached result. Returns the cached value (with cache metadata
   * attached) on a hit, or undefined on miss / bypass / no-cache. Emits
   * hit/miss events; lookup errors are non-fatal.
   *
   * `options.maxAgeMs` is the oldest entry the caller accepts: an older entry
   * (or one whose age is unknown) counts as a miss. `skipCache` is an alias for
   * max-age 0, which skips the read entirely. A `maxAgeMs` that is not a finite
   * non-negative number is ignored. Callers still store the fresh result in
   * every case.
   */
  async lookup(
    cacheKey: string | undefined,
    options?: Pick<ExecutionOptions, 'skipCache' | 'maxAgeMs'>
  ): Promise<QueryResult | undefined> {
    if (!cacheKey || !this.cacheConfig?.provider) {
      return undefined
    }

    // skipCache is max-age 0, which is always the smaller value
    const requestedMaxAgeMs = options?.maxAgeMs
    const maxAgeMs = options?.skipCache
      ? 0
      : requestedMaxAgeMs !== undefined && Number.isFinite(requestedMaxAgeMs) && requestedMaxAgeMs >= 0
        ? requestedMaxAgeMs
        : undefined

    // max-age 0 requested - emit a bypass event (miss) and skip the lookup
    if (maxAgeMs === 0) {
      this.cacheConfig.onCacheEvent?.({
        type: 'miss',
        key: cacheKey,
        durationMs: 0
      })
      return undefined
    }

    try {
      const startTime = Date.now()
      const cacheResult = await this.cacheConfig.provider.get<QueryResult>(cacheKey)
      const fresh = cacheResult && (
        maxAgeMs === undefined ||
        (cacheResult.metadata && Date.now() - cacheResult.metadata.cachedAt <= maxAgeMs)
      )
      if (cacheResult && fresh) {
        this.cacheConfig.onCacheEvent?.({
          type: 'hit',
          key: cacheKey,
          durationMs: Date.now() - startTime
        })

        // Return cached result WITH cache metadata
        return {
          ...cacheResult.value,
          cache: cacheResult.metadata
            ? {
                hit: true,
                cachedAt: new Date(cacheResult.metadata.cachedAt).toISOString(),
                ttlMs: cacheResult.metadata.ttlMs,
                ttlRemainingMs: cacheResult.metadata.ttlRemainingMs
              }
            : {
                hit: true,
                cachedAt: new Date().toISOString(),
                ttlMs: 0,
                ttlRemainingMs: 0
              }
        }
      }
      this.cacheConfig.onCacheEvent?.({
        type: 'miss',
        key: cacheKey,
        durationMs: Date.now() - startTime
      })
    } catch (error) {
      this.report(error as Error, 'get')
      // Continue without cache - failures are non-fatal
    }
    return undefined
  }

  /**
   * Store a fresh result under the given key. No-ops when caching is disabled
   * or the key is undefined. Store errors are non-fatal.
   */
  async store(cacheKey: string | undefined, result: QueryResult): Promise<void> {
    if (!cacheKey || !this.cacheConfig?.provider) {
      return
    }

    try {
      const startTime = Date.now()
      await this.cacheConfig.provider.set(
        cacheKey,
        result,
        this.cacheConfig.defaultTtlMs ?? 300000
      )
      this.cacheConfig.onCacheEvent?.({
        type: 'set',
        key: cacheKey,
        durationMs: Date.now() - startTime
      })
    } catch (error) {
      this.report(error as Error, 'set')
      // Continue without caching - failures are non-fatal
    }
  }
}
