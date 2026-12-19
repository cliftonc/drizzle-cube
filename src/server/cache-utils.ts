/**
 * Cache utilities for Drizzle Cube semantic layer
 * Provides cache key generation and normalization functions
 */

import type { SemanticQuery, Filter, FilterCondition, TimeDimension, SecurityContext } from './types/index.js'
import { valuesForCacheKey } from './filter-values.js'

/**
 * Configuration for cache key generation
 */
export interface CacheKeyConfig {
  /** Prefix for all cache keys */
  keyPrefix?: string
  /** Whether to include security context in cache key */
  includeSecurityContext?: boolean
  /** Custom serializer for security context */
  securityContextSerializer?: (ctx: SecurityContext) => string
}

/**
 * Generate a deterministic cache key from query and security context
 *
 * Key structure: {prefix}query:{queryHash}:ctx:{securityHash}
 *
 * Uses a 128-bit FNV-1a-based hash (see {@link strongHash}) for both the query
 * and the security context. A 128-bit digest is required here for correctness,
 * not just speed: the security-context hash provides tenant isolation, and a
 * collision serves one tenant's cached result to another. The full input is
 * hashed (no truncation) so large queries cannot collide on a shared prefix.
 *
 * @param query - The semantic query to cache
 * @param securityContext - Security context for tenant isolation
 * @param config - Cache key configuration
 * @param cubeSetKey - Identifies the cube definitions behind the result. Always
 *   included when present: `includeSecurityContext: false` and a custom
 *   `securityContextSerializer` can each hash two tenants identically, so the
 *   security-context hash alone cannot keep differing cube sets apart.
 * @returns Deterministic cache key string
 * @throws {UnstableSecurityContextError} When the security context holds a
 *   value with no stable form (see {@link serializeSecurityContext}) and no
 *   `securityContextSerializer` is set
 */
export function generateCacheKey(
  query: SemanticQuery,
  securityContext: SecurityContext,
  config: CacheKeyConfig = {},
  cubeSetKey?: string
): string {
  const prefix = config.keyPrefix ?? 'drizzle-cube:'

  // Create normalized query representation for consistent hashing
  const normalizedQuery = normalizeQuery(query)
  const queryHash = strongHash(JSON.stringify(normalizedQuery))

  // Include security context in key for tenant isolation
  let key = `${prefix}query:${queryHash}`

  if (config.includeSecurityContext !== false) {
    const ctxString = config.securityContextSerializer
      ? config.securityContextSerializer(securityContext)
      : serializeSecurityContext(securityContext)
    const ctxHash = strongHash(ctxString)
    key += `:ctx:${ctxHash}`
  }

  if (cubeSetKey) {
    key += `:cubes:${cubeSetKey}`
  }

  return key
}

/**
 * Normalize query for consistent hashing
 * Sorts arrays and object keys to ensure same query = same hash
 *
 * @param query - The semantic query to normalize
 * @returns Normalized query with sorted arrays and keys
 */
export function normalizeQuery(query: SemanticQuery): SemanticQuery {
  return {
    measures: query.measures ? [...query.measures].sort() : undefined,
    dimensions: query.dimensions ? [...query.dimensions].sort() : undefined,
    filters: query.filters ? sortFilters(query.filters) : undefined,
    timeDimensions: query.timeDimensions
      ? normalizeTimeDimensions(query.timeDimensions)
      : undefined,
    limit: query.limit,
    offset: query.offset,
    // The key order is the sort priority
    order: query.order,
    fillMissingDatesValue: query.fillMissingDatesValue,
    // Grouped and ungrouped runs of otherwise-identical queries return
    // structurally different data (aggregates vs raw rows), so they must not
    // share a cache entry.
    ungrouped: query.ungrouped,
    // The cached QueryResult carries `total` (or not), so the two shapes are
    // distinct entries rather than one served for both.
    total: query.total,
    // Legacy segment names appear in the warning stored with the result.
    ...('segments' in query && Array.isArray(query.segments) && query.segments.length
      ? { segments: query.segments }
      : {}),
    // Include funnel config in cache key for proper cache invalidation
    funnel: query.funnel ? normalizeFunnelConfig(query.funnel) : undefined,
    // Include flow config in cache key for proper cache invalidation
    flow: query.flow ? normalizeFlowConfig(query.flow) : undefined,
    // Include retention config in cache key for proper cache invalidation
    retention: query.retention ? normalizeRetentionConfig(query.retention) : undefined
  }
}

/**
 * Normalize funnel config for consistent hashing
 * Ensures step order and filter content create unique cache keys
 *
 * @param funnel - The funnel config to normalize
 * @returns Normalized funnel config
 */
function normalizeFunnelConfig(funnel: NonNullable<SemanticQuery['funnel']>): NonNullable<SemanticQuery['funnel']> {
  return {
    bindingKey: funnel.bindingKey,
    timeDimension: funnel.timeDimension,
    // Normalize steps - preserve order but sort filters within each step
    steps: funnel.steps.map(step => {
      const normalizedStep: typeof step = {
        name: step.name,
        filter: step.filter
          ? (Array.isArray(step.filter) ? sortFilters(step.filter) : sortFilters([step.filter])[0])
          : undefined,
        timeToConvert: step.timeToConvert
      }
      // Include cube property for multi-cube steps
      if ('cube' in step && step.cube) {
        (normalizedStep as { cube?: string }).cube = step.cube
      }
      return normalizedStep
    }),
    includeTimeMetrics: funnel.includeTimeMetrics,
    globalTimeWindow: funnel.globalTimeWindow
  }
}

/**
 * Normalize flow config for consistent hashing
 * Ensures all flow parameters are included in cache key
 *
 * @param flow - The flow config to normalize
 * @returns Normalized flow config
 */
function normalizeFlowConfig(flow: NonNullable<SemanticQuery['flow']>): NonNullable<SemanticQuery['flow']> {
  return {
    bindingKey: flow.bindingKey,
    timeDimension: flow.timeDimension,
    eventDimension: flow.eventDimension,
    // Normalize starting step - sort filters for consistent hashing
    startingStep: {
      name: flow.startingStep.name,
      filter: flow.startingStep.filter
        ? (Array.isArray(flow.startingStep.filter)
            ? sortFilters(flow.startingStep.filter)
            : sortFilters([flow.startingStep.filter])[0])
        : undefined
    },
    // CRITICAL: Include step counts in cache key
    stepsBefore: flow.stepsBefore,
    stepsAfter: flow.stepsAfter,
    // Include optional entity limit if present
    entityLimit: flow.entityLimit,
    // CRITICAL: Include outputMode - affects aggregation strategy (sankey vs sunburst)
    outputMode: flow.outputMode,
    // Include join strategy to keep cache keys aligned with join selection
    joinStrategy: flow.joinStrategy
  }
}

/**
 * Normalize retention config for consistent hashing
 * Ensures all retention parameters are included in cache key
 *
 * @param retention - The retention config to normalize
 * @returns Normalized retention config
 */
function normalizeRetentionConfig(retention: NonNullable<SemanticQuery['retention']>): NonNullable<SemanticQuery['retention']> {
  return {
    timeDimension: retention.timeDimension,
    bindingKey: retention.bindingKey,
    dateRange: retention.dateRange,
    granularity: retention.granularity,
    periods: retention.periods,
    retentionType: retention.retentionType,
    // Normalize filters for consistent hashing
    cohortFilters: retention.cohortFilters
      ? (Array.isArray(retention.cohortFilters)
          ? sortFilters(retention.cohortFilters)
          : sortFilters([retention.cohortFilters])[0])
      : undefined,
    activityFilters: retention.activityFilters
      ? (Array.isArray(retention.activityFilters)
          ? sortFilters(retention.activityFilters)
          : sortFilters([retention.activityFilters])[0])
      : undefined,
    // Include breakdown dimensions for cache key
    breakdownDimensions: retention.breakdownDimensions
  }
}

/**
 * Sort filters recursively for consistent hashing
 * Handles both simple filters and logical (and/or) groups
 *
 * @param filters - Array of filters to sort
 * @returns Sorted array of filters
 */
function sortFilters(filters: Filter[]): Filter[] {
  return [...filters]
    .map((f) => {
      if ('and' in f && f.and) {
        return { and: sortFilters(f.and) }
      }
      if ('or' in f && f.or) {
        return { or: sortFilters(f.or) }
      }
      // FilterCondition - sort the values if their order has no meaning
      const fc = f as FilterCondition
      return {
        ...fc,
        values: fc.values ? [...valuesForCacheKey(fc.operator, fc.values)] : fc.values
      }
    })
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
}

/** The first grouped time dimension gives windows their default order. */
function normalizeTimeDimensions(timeDimensions: TimeDimension[]): TimeDimension[] {
  return timeDimensions.map(td => ({
    dimension: td.dimension,
    granularity: td.granularity,
    dateRange: td.dateRange,
    fillMissingDates: td.fillMissingDates,
    compareDateRange: td.compareDateRange
  }))
}

/**
 * Thrown when the default serializer refuses a security context: it has no
 * stable form, so it gets no cache key and its queries run uncached.
 */
export class UnstableSecurityContextError extends Error {
  override name = 'UnstableSecurityContextError'
}

/**
 * The security context as JSON that differs whenever a value in it differs, so
 * two contexts share a cache key only when a cube rule cannot tell them apart.
 *
 * Keys are sorted. An object with `toJSON` (a Date, an id class) is written as
 * what `toJSON` returns together with its own enumerable fields, since
 * `toJSON` can leave out a field that a cube rule reads. Sets and Maps are
 * listed in a stable order, and bigints and non-finite numbers keep their
 * value.
 *
 * Without `toJSON`, an object must hold all its state where this form reads
 * it: a plain or prototype-less object in its own enumerable string keys, an
 * array in its items, a Set or Map in its entries. A class instance or an
 * object with any other prototype can keep state in private fields, getters or
 * the prototype, which cannot be listed, so it is refused rather than read in
 * part. A Proxy cannot be told apart from the object it wraps, so the key reads
 * what its traps return.
 *
 * @throws {UnstableSecurityContextError} When a value has no such form: a
 *   function, a symbol, a cycle, a `toJSON` that returns its own object, an
 *   object used as a Map key (a Map finds those by identity), an object without
 *   `toJSON` whose prototype is not `Object.prototype` or null (other than an
 *   array, Set or Map), or an object with own keys the form does not read
 *   (non-enumerable or symbol keys)
 */
function serializeSecurityContext(securityContext: SecurityContext): string {
  return JSON.stringify(stableValue(securityContext, [], new Set()))
}

function stableValue(value: unknown, path: string[], open: Set<object>): unknown {
  if (typeof value !== 'object' || value === null) return stablePrimitive(value, path)
  if (open.has(value)) throw unstable(path, 'a cycle')
  open.add(value)
  try {
    return stableObject(value, path, open)
  } finally {
    open.delete(value)
  }
}

function stablePrimitive(value: unknown, path: string[]): unknown {
  switch (typeof value) {
    case 'number': return Number.isFinite(value) ? value : { $number: String(value) }
    case 'bigint': return { $bigint: value.toString() }
    case 'function':
    case 'symbol': throw unstable(path, `a ${typeof value}`)
    default: return value
  }
}

function stableObject(value: object, path: string[], open: Set<object>): unknown {
  const item = (each: unknown, key: string) => stableValue(each, [...path, key], open)
  const toJSON: unknown = Reflect.get(value, 'toJSON')
  if (typeof toJSON === 'function') {
    const json: unknown = toJSON.call(value)
    if (json === value) throw unstable(path, 'an object whose toJSON returns the object itself')
    // toJSON can leave out a field that a cube rule reads, such as the tenant id
    const fields = Object.keys(value).filter(key => key !== 'toJSON')
    return Object.fromEntries([['$toJSON', stableValue(json, path, open)], ...stableFields(value, fields, item)])
  }
  const unread = unreadState(value)
  if (unread) throw unstable(path, unread)
  if (Array.isArray(value)) return value.map((each, index) => item(each, String(index)) ?? null)
  if (value instanceof Set) return { $set: sortedByJson([...value].map(each => item(each, '*'))) }
  if (value instanceof Map) return { $map: sortedByJson([...value].map(([key, each]) => [stableMapKey(key, [...path, '*']), item(each, String(key))])) }
  return Object.fromEntries(stableFields(value, Object.keys(value), item))
}

/** A key starting with $ gets one more, so no plain key writes the form of a Set, Map, bigint, number or toJSON. */
function stableFields(value: object, keys: string[], item: (each: unknown, key: string) => unknown): Array<[string, unknown]> {
  return keys.sort().map(key => [key.startsWith('$') ? `$${key}` : key, item(Reflect.get(value, key), key)])
}

/** Why reading an object without toJSON would miss some of its state, if it would. */
function unreadState(value: object): string | undefined {
  const readsAll = readsAllOwnKeys(value, Object.getPrototypeOf(value))
  if (readsAll === undefined) return 'an object with no toJSON whose prototype is not Object.prototype or null'
  return readsAll ? undefined : 'an object with own keys that its cache key would not read'
}

/**
 * Whether the stable form reads every own key of a plain object, array, Set or
 * Map, or undefined for any other object: a class instance can keep state in
 * private fields and getters, which no own key lists.
 */
function readsAllOwnKeys(value: object, prototype: unknown): boolean | undefined {
  const own = Reflect.ownKeys(value)
  if (prototype === Object.prototype || prototype === null) return own.length === Object.keys(value).length
  if (prototype === Array.prototype && Array.isArray(value)) return own.every(key => key === 'length' || isArrayIndex(key, value.length))
  if (prototype === Set.prototype || prototype === Map.prototype) return own.length === 0
  return undefined
}

function isArrayIndex(key: string | symbol, length: number): boolean {
  return typeof key === 'string' && String(Number(key) >>> 0) === key && Number(key) < length
}

/** A Map finds an object key by identity, which a cache key cannot hold. */
function stableMapKey(key: unknown, path: string[]): unknown {
  if (typeof key === 'object' && key !== null) throw unstable(path, 'an object used as a Map key')
  return stablePrimitive(key, path)
}

function sortedByJson(values: unknown[]): unknown[] {
  return values
    .map(value => [JSON.stringify(value), value] as const)
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([, value]) => value)
}

function unstable(path: string[], what: string): UnstableSecurityContextError {
  const at = path.length ? `securityContext.${path.join('.')}` : 'securityContext'
  return new UnstableSecurityContextError(`${at} is ${what}, which has no stable form for a cache key; set cache.securityContextSerializer to cache these queries`)
}

/**
 * FNV-1a hash - fast, non-cryptographic 32-bit hash function
 * Returns hex string for cache key readability
 *
 * Properties:
 * - O(n) time complexity
 * - Low collision rate for similar strings
 * - Deterministic across runs
 *
 * Note: a 32-bit digest is too narrow to isolate tenants by itself — use
 * {@link strongHash} for cache keys. Retained for backwards compatibility.
 *
 * @param str - String to hash
 * @returns 8-character hex string
 */
export function fnv1aHash(str: string): string {
  let hash = 2166136261 // FNV offset basis

  for (let i = 0; i < str.length; i++) {
    hash = Math.imul(hash ^ str.charCodeAt(i), 16777619) >>> 0 // FNV prime, unsigned 32-bit
  }

  return hash.toString(16).padStart(8, '0')
}

/**
 * 128-bit FNV-1a-based hash for cache keys.
 *
 * Computes four independent 32-bit FNV-1a lanes (distinct offset bases, each
 * mixed with the byte position) and concatenates them into a 32-character hex
 * digest. This widens the key space from 2^32 to 2^128 so security-context and
 * query collisions are vanishingly unlikely — collisions here are not merely a
 * cache miss, they are a cross-tenant data-disclosure risk.
 *
 * The entire input is hashed (no truncation), and the input length is mixed in
 * to disambiguate shared prefixes. `Math.imul` performs a true 32-bit multiply.
 *
 * @param str - String to hash
 * @returns 32-character hex string (128 bits)
 */
export function strongHash(str: string): string {
  let h1 = 2166136261 // standard FNV offset basis
  let h2 = 2246822519 // distinct seeds for independent lanes
  let h3 = 3266489917
  let h4 = 668265263
  const prime = 16777619

  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i)
    h1 = Math.imul(h1 ^ c, prime) >>> 0
    h2 = Math.imul(h2 ^ ((c + i) & 0xffff), prime) >>> 0
    h3 = Math.imul(h3 ^ (c ^ (i & 0xff)), prime) >>> 0
    h4 = Math.imul(h4 ^ ((c + Math.imul(i, 131)) & 0xffff), prime) >>> 0
  }

  // Mix the length in so strings that share a prefix diverge
  h1 = (h1 ^ str.length) >>> 0

  return (
    h1.toString(16).padStart(8, '0') +
    h2.toString(16).padStart(8, '0') +
    h3.toString(16).padStart(8, '0') +
    h4.toString(16).padStart(8, '0')
  )
}

/**
 * Generate invalidation pattern for a cube
 * Used when cube data changes and all related cache entries need clearing
 *
 * @param cubeName - Name of the cube to invalidate
 * @param keyPrefix - Cache key prefix
 * @returns Glob pattern for cache invalidation
 */
export function getCubeInvalidationPattern(
  cubeName: string,
  keyPrefix?: string
): string {
  return `${keyPrefix ?? 'drizzle-cube:'}*${cubeName}*`
}
