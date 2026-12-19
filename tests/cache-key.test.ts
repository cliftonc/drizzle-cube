/**
 * Cache key isolation tests (issue #849, item 2)
 *
 * Tenant cache isolation previously rested on a truncated 32-bit FNV-1a hash
 * that also capped its input at 64 KB. That allowed two failure modes:
 *   1. cross-tenant cache leaks when two security contexts collided on the
 *      32-bit context hash; and
 *   2. same-tenant wrong results when two large query JSONs shared their first
 *      64 KB.
 * The fix uses a 128-bit hash over the full input.
 */

import { describe, it, expect } from 'vitest'
import { strongHash, generateCacheKey, fnv1aHash } from '../src/server/cache-utils'
import { MemoryCacheProvider } from '../src/server/cache-providers/memory'
import type { SemanticQuery, SecurityContext } from '../src/server/types'

describe('strongHash', () => {
  it('produces a 128-bit (32 hex char) digest', () => {
    expect(strongHash('hello')).toHaveLength(32)
    expect(strongHash('')).toHaveLength(32)
    expect(strongHash('a'.repeat(100000))).toHaveLength(32)
  })

  it('is deterministic', () => {
    expect(strongHash('drizzle-cube')).toBe(strongHash('drizzle-cube'))
  })

  it('does NOT truncate input at 64 KB (distinguishes strings differing only past 64 KB)', () => {
    const prefix = 'x'.repeat(65536)
    const a = prefix + 'A'
    const b = prefix + 'B'
    expect(strongHash(a)).not.toBe(strongHash(b))
  })

  it('distinguishes strings that share a long prefix', () => {
    expect(strongHash('tenant-1:dashboard')).not.toBe(strongHash('tenant-2:dashboard'))
  })

  it('is sensitive to character transposition (length mixing + per-position lanes)', () => {
    expect(strongHash('ab')).not.toBe(strongHash('ba'))
  })
})

describe('fnv1aHash (legacy)', () => {
  it('no longer truncates input at 64 KB', () => {
    // Regression guard for the removed 64 KB cap on the legacy helper too.
    const prefix = 'y'.repeat(70000)
    expect(fnv1aHash(prefix + '1')).not.toBe(fnv1aHash(prefix + '2'))
  })
})

describe('generateCacheKey', () => {
  const query: SemanticQuery = {
    measures: ['Sales.count'],
    dimensions: ['Sales.region']
  }

  it('isolates different security contexts into different keys', () => {
    const ctxA: SecurityContext = { organisationId: 'org-a' }
    const ctxB: SecurityContext = { organisationId: 'org-b' }
    const keyA = generateCacheKey(query, ctxA)
    const keyB = generateCacheKey(query, ctxB)
    expect(keyA).not.toBe(keyB)
  })

  /** A tenant id held in a class, as an ObjectId or branded id is: its value is private and comes out through toJSON. */
  class TenantId {
    readonly #value: number
    constructor(value: number) { this.#value = value }
    toJSON() { return this.#value }
  }

  it.each<[string, SecurityContext, SecurityContext]>([
    ['a Set', { org: 1, stores: new Set([1]) }, { org: 1, stores: new Set([2]) }],
    ['a Map', { org: 1, roles: new Map([['store', 1]]) }, { org: 1, roles: new Map([['store', 2]]) }],
    ['a Date', { org: 1, until: new Date('2024-01-31T00:00:00Z') }, { org: 1, until: new Date('2024-12-31T00:00:00Z') }],
    ['an id class with toJSON', { tenant: new TenantId(1) }, { tenant: new TenantId(2) }],
    ['a bigint', { org: 1n }, { org: 2n }],
    ['a Set inside an object', { scope: { stores: new Set([1]) } }, { scope: { stores: new Set([2]) } }],
    ['a Set and an array of the same values', { stores: new Set([1]) }, { stores: [1] }]
  ])('isolates contexts that differ only in %s', (_, first, second) => {
    expect(generateCacheKey(query, first)).not.toBe(generateCacheKey(query, second))
  })

  it.each<[string, SecurityContext, SecurityContext]>([
    ['a Set', { org: new Set([1]) }, { org: { $set: [1] } }],
    ['a Map', { org: new Map([['store', 1]]) }, { org: { $map: [['store', 1]] } }],
    ['a bigint', { org: 5n }, { org: { $bigint: '5' } }],
    ['NaN', { org: Number.NaN }, { org: { $number: 'NaN' } }],
    ['a Set spelled through toJSON', { org: new Set([1]) }, { org: { toJSON: () => ({ $set: [1] }) } }]
  ])('isolates %s from a plain object that spells how the key writes it', (_, first, second) => {
    expect(generateCacheKey(query, first)).not.toBe(generateCacheKey(query, second))
  })

  it('keeps apart plain keys that differ only in a leading $', () => {
    expect(generateCacheKey(query, { $set: [1] })).not.toBe(generateCacheKey(query, { $$set: [1] }))
    expect(generateCacheKey(query, { $org: 1 })).toBe(generateCacheKey(query, { $org: 1 }))
  })

  it.each<[string, SecurityContext, SecurityContext]>([
    ['the order of keys', { org: 1, user: 'u' }, { user: 'u', org: 1 }],
    ['the order of a Set', { stores: new Set([1, 2]) }, { stores: new Set([2, 1]) }],
    ['the order of a Map', { roles: new Map([['a', 1], ['b', 2]]) }, { roles: new Map([['b', 2], ['a', 1]]) }],
    ['two equal Dates', { until: new Date('2024-01-31T00:00:00Z') }, { until: new Date('2024-01-31T00:00:00Z') }]
  ])('shares a key between contexts that differ only in %s', (_, first, second) => {
    expect(generateCacheKey(query, first)).toBe(generateCacheKey(query, second))
  })

  it('keeps the key that earlier releases gave a plain JSON context', () => {
    // From the v0.18.0 source and the parent c673ab2f, so cached entries survive an upgrade
    const context: SecurityContext = { organisationId: 'org-a', userId: 42, roles: ['admin', 'viewer'], scope: { region: 'EU', active: true, limit: null } }
    expect(generateCacheKey(query, context)).toBe('drizzle-cube:query:09bb47e65a7126b5bd423adb97b8ce93:ctx:ba0b14b885f5c780bc8f071c41df5e6c')
  })

  it('keeps the key it gave a context with a Set, Map, bigint, NaN, $ key or prototype-less object', () => {
    // From 0e3fc6ed, before an object with toJSON was keyed by its own fields too
    const bare: SecurityContext = Object.assign(Object.create(null), { org: 'o' })
    const context: SecurityContext = { org: 1n, stores: new Set([2, 1]), roles: new Map([['b', 2], ['a', 1]]), ratio: Number.NaN, cap: Number.POSITIVE_INFINITY, $set: [1], scope: { region: 'EU', none: null, tags: ['x', 'y'], bare } }
    expect(generateCacheKey(query, context)).toBe('drizzle-cube:query:09bb47e65a7126b5bd423adb97b8ce93:ctx:6a24f321c0fc8f3a019dc824b923879e')
  })

  /** A context class whose JSON holds the user but not the tenant that a cube rule reads. */
  class UserJson {
    [key: string]: unknown
    constructor(public organisationId: string, public userId: string) {}
    toJSON() { return { userId: this.userId } }
  }
  /** A context class whose JSON names its kind only. */
  class ConstantJson {
    [key: string]: unknown
    constructor(public organisationId: string) {}
    toJSON() { return 'session' }
  }
  /** A context class whose JSON adds a private tenant id to its public field. */
  class PrivateOrgJson {
    [key: string]: unknown
    readonly #org: string
    constructor(org: string, public userId: string) { this.#org = org }
    toJSON() { return { org: this.#org, userId: this.userId } }
  }
  const ownToJSON = (org: string): SecurityContext => ({ org, toJSON: () => ({ kind: 'session' }) })

  it.each<[string, SecurityContext, SecurityContext]>([
    ['a toJSON that leaves the tenant out', new UserJson('org-a', 'u1'), new UserJson('org-b', 'u1')],
    ['a toJSON that returns a constant', new ConstantJson('org-a'), new ConstantJson('org-b')],
    ['a toJSON that returns a constant, in a field', { session: new ConstantJson('org-a') }, { session: new ConstantJson('org-b') }],
    ['an own toJSON on a plain object', ownToJSON('org-a'), ownToJSON('org-b')]
  ])('isolates contexts whose own fields differ behind %s', (_, first, second) => {
    expect(generateCacheKey(query, first)).not.toBe(generateCacheKey(query, second))
  })

  it('keys a toJSON that returns more than its own fields by both', () => {
    const key = (context: SecurityContext) => generateCacheKey(query, context)
    expect(key(new PrivateOrgJson('org-a', 'u1'))).not.toBe(key(new PrivateOrgJson('org-b', 'u1')))
    expect(key(new PrivateOrgJson('org-a', 'u1'))).not.toBe(key({ userId: 'u1' }))
    expect(key(new PrivateOrgJson('org-a', 'u1'))).not.toBe(key({ org: 'org-a', userId: 'u1' }))
    expect(key(new PrivateOrgJson('org-a', 'u1'))).toBe(key(new PrivateOrgJson('org-a', 'u1')))
  })

  it.each<[string, SecurityContext, SecurityContext]>([
    ['a toJSON that leaves the tenant out', new UserJson('org-a', 'u1'), { userId: 'u1' }],
    ['an id class', { tenant: new TenantId(1) }, { tenant: 1 }],
    ['an id class, as the key writes it', { tenant: new TenantId(1) }, { tenant: { $toJSON: 1 } }]
  ])('isolates %s from the plain value it writes', (_, first, second) => {
    expect(generateCacheKey(query, first)).not.toBe(generateCacheKey(query, second))
  })

  it.each<[string, SecurityContext, string]>([
    ['a function', { session: new (class { canSee = () => true; toJSON() { return 'session' } })() }, 'securityContext.session.canSee is a function'],
    ['a class without toJSON', { session: new (class { auth = new (class { readonly #org = 1; get org() { return this.#org } })(); toJSON() { return 'session' } })() }, 'securityContext.session.auth is an object with no toJSON whose prototype is not Object.prototype or null']
  ])('gives no key for a toJSON class whose own fields hold %s, unless a serializer is set', (_, context, reason) => {
    expect(() => generateCacheKey(query, context)).toThrow(`${reason}, which has no stable form`)
    expect(generateCacheKey(query, context, { securityContextSerializer: () => 'org:1' })).toContain(':ctx:')
  })

  /** A session as an auth library builds it: a public field, and the tenant id private behind a getter. */
  class Session {
    readonly #org: number
    readonly role = 'admin'
    constructor(org: number) { this.#org = org }
    get org() { return this.#org }
  }
  class OrgSet extends Set<number> {
    readonly #org: number
    constructor(org: number) { super([1]); this.#org = org }
    get org() { return this.#org }
  }

  const cycle: SecurityContext = { org: 1 }
  cycle.self = cycle
  const prototyped = 'an object with no toJSON whose prototype is not Object.prototype or null'
  const hiddenKeys = 'an object with own keys that its cache key would not read'
  it.each<[string, SecurityContext, string]>([
    ['a function', { org: 1, canSee: () => true }, 'securityContext.canSee is a function'],
    ['a class whose only state is private', { tenant: new (class { readonly #id = 1; get id() { return this.#id } })() }, `securityContext.tenant is ${prototyped}`],
    ['a class with a public field and a private tenant id', { session: new Session(1) }, `securityContext.session is ${prototyped}`],
    ['a Set subclass with a private tenant id', { stores: new OrgSet(1) }, `securityContext.stores is ${prototyped}`],
    ['state inherited from a plain prototype', { scope: Object.assign(Object.create({ org: 1 }), { role: 'admin' }) }, `securityContext.scope is ${prototyped}`],
    ['a non-enumerable property', { scope: Object.defineProperty({ role: 'admin' }, 'org', { value: 1 }) }, `securityContext.scope is ${hiddenKeys}`],
    ['a symbol key', { scope: { role: 'admin', [Symbol('org')]: 1 } }, `securityContext.scope is ${hiddenKeys}`],
    ['a named property on an array', { stores: Object.assign([1], { org: 1 }) }, `securityContext.stores is ${hiddenKeys}`],
    ['a property on a Map', { roles: Object.assign(new Map([['store', 1]]), { org: 1 }) }, `securityContext.roles is ${hiddenKeys}`],
    ['a toJSON that returns the object itself', { session: { org: 1, toJSON() { return this } } }, 'securityContext.session is an object whose toJSON returns the object itself'],
    ['an object as a Map key', { roles: new Map([[Object.create(null), 1]]) }, 'securityContext.roles.* is an object used as a Map key'],
    ['a cycle', cycle, 'securityContext.self is a cycle']
  ])('gives no key for a context with %s, unless a serializer is set', (_, context, reason) => {
    expect(() => generateCacheKey(query, context)).toThrow(`${reason}, which has no stable form`)
    expect(generateCacheKey(query, context, { securityContextSerializer: () => 'org:1' })).toContain(':ctx:')
  })

  it('lets the errors of a custom serializer and of the query itself through', () => {
    expect(() => generateCacheKey(query, { org: 1 }, { securityContextSerializer: () => { throw new Error('no session') } })).toThrow('no session')
    expect(() => generateCacheKey({ ...query, filters: [{ member: 'Sales.id', operator: 'equals', values: [1n] }] }, { org: 1 })).toThrow(/BigInt/)
  })

  it('produces the same key for the same query + context', () => {
    const ctx: SecurityContext = { organisationId: 'org-a' }
    expect(generateCacheKey(query, ctx)).toBe(generateCacheKey(query, ctx))
  })

  it('uses a 128-bit hash for both query and context segments', () => {
    const ctx: SecurityContext = { organisationId: 'org-a' }
    const key = generateCacheKey(query, ctx)
    const match = key.match(/query:([0-9a-f]+):ctx:([0-9a-f]+)$/)
    expect(match).not.toBeNull()
    expect(match![1]).toHaveLength(32)
    expect(match![2]).toHaveLength(32)
  })

  it('does not collide for large queries that differ only in a late filter value', () => {
    // Two 5k-UUID IN lists identical except for the final element. Their JSON
    // exceeds 64 KB and shares the same first 64 KB — the old hash collided.
    const base = Array.from({ length: 5000 }, (_, i) =>
      `00000000-0000-0000-0000-${String(i).padStart(12, '0')}`
    )
    const listA = [...base]
    const listB = [...base]
    listB[listB.length - 1] = 'ffffffff-ffff-ffff-ffff-ffffffffffff'

    const ctx: SecurityContext = { organisationId: 'org-a' }
    const queryA: SemanticQuery = { measures: ['Sales.count'], filters: [{ member: 'Sales.id', operator: 'equals', values: listA }] }
    const queryB: SemanticQuery = { measures: ['Sales.count'], filters: [{ member: 'Sales.id', operator: 'equals', values: listB }] }

    expect(generateCacheKey(queryA, ctx)).not.toBe(generateCacheKey(queryB, ctx))
  })

  const inBothOrders: Array<[string, SemanticQuery, SemanticQuery]> = [
    ['sort priority', { order: { 'Sales.id': 'asc', 'Sales.region': 'asc' } }, { order: { 'Sales.region': 'asc', 'Sales.id': 'asc' } }],
    ...(['between', 'notBetween', 'inDateRange'] as const).map((operator): [string, SemanticQuery, SemanticQuery] => [
      `${operator} bounds`,
      { filters: [{ member: 'Sales.date', operator, values: ['2026-01-01', '2026-02-01'] }] },
      { filters: [{ member: 'Sales.date', operator, values: ['2026-02-01', '2026-01-01'] }] }
    ]),
    [
      'default window dates',
      { timeDimensions: [{ dimension: 'Sales.created', granularity: 'day' }, { dimension: 'Sales.shipped', granularity: 'day' }] },
      { timeDimensions: [{ dimension: 'Sales.shipped', granularity: 'day' }, { dimension: 'Sales.created', granularity: 'day' }] }
    ],
    [
      'comparison periods',
      { timeDimensions: [{ dimension: 'Sales.date', compareDateRange: ['this month', 'last month'] }] },
      { timeDimensions: [{ dimension: 'Sales.date', compareDateRange: ['last month', 'this month'] }] }
    ]
  ]
  it.each(inBothOrders)('separates queries that differ in the order of their %s', (_name, first, second) => {
    const dimensions = ['Sales.id', 'Sales.region']
    expect(generateCacheKey({ dimensions, ...first }, { org: 1 })).not.toBe(generateCacheKey({ dimensions, ...second }, { org: 1 }))
  })

  it('keeps warnings for ignored segments with the request that named them', () => {
    const key = (segments?: string[]) => generateCacheKey({ ...query, ...{ segments } }, { org: 1 })
    expect(key()).toBe(key([]))
    expect(key()).not.toBe(key(['Sales.active']))
    expect(key(['Sales.active'])).not.toBe(key(['Sales.closed']))
  })

  it('separates grouped from ungrouped runs of the same query', () => {
    // `ungrouped` was omitted from normalizeQuery, so an aggregated result
    // could be served for a raw row-level query and vice versa.
    const ctx: SecurityContext = { organisationId: 'org-a' }
    const grouped: SemanticQuery = { measures: ['Sales.amount'], dimensions: ['Sales.region'] }
    const ungrouped: SemanticQuery = { ...grouped, ungrouped: true }

    expect(generateCacheKey(grouped, ctx)).not.toBe(generateCacheKey(ungrouped, ctx))
  })
})

describe('MemoryCacheProvider isolation (issue #849)', () => {
  it('does not let a consumer mutating a returned result corrupt the cache', async () => {
    const cache = new MemoryCacheProvider({ cleanupIntervalMs: 0 })
    await cache.set('k', { data: [{ count: 1 }] })

    const first = await cache.get<{ data: { count: number }[] }>('k')
    expect(first!.value.data[0].count).toBe(1)

    // Consumer mutates the returned object
    first!.value.data[0].count = 999
    first!.value.data.push({ count: 2 })

    const second = await cache.get<{ data: { count: number }[] }>('k')
    expect(second!.value.data).toHaveLength(1)
    expect(second!.value.data[0].count).toBe(1)

    await cache.close()
  })

  it('does not let the caller mutating the original after set corrupt the cache', async () => {
    const cache = new MemoryCacheProvider({ cleanupIntervalMs: 0 })
    const original = { data: [{ count: 1 }] }
    await cache.set('k', original)

    // Caller mutates the object it passed in
    original.data[0].count = 999

    const got = await cache.get<{ data: { count: number }[] }>('k')
    expect(got!.value.data[0].count).toBe(1)

    await cache.close()
  })
})
