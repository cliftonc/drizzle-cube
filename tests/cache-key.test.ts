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
import type { Filter, SemanticQuery, SecurityContext } from '../src/server/types'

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
      'filters, the first of which can decide the filled dates and the join path',
      { filters: [{ member: 'Sales.date', operator: 'inDateRange', values: ['this month'] }, { member: 'Sales.region', operator: 'set', values: [] }] },
      { filters: [{ member: 'Sales.region', operator: 'set', values: [] }, { member: 'Sales.date', operator: 'inDateRange', values: ['this month'] }] }
    ],
    ...(['and', 'or'] as const).map((group): [string, SemanticQuery, SemanticQuery] => {
      const filters: Filter[] = [{ member: 'Sales.id', operator: 'set', values: [] }, { member: 'Sales.region', operator: 'set', values: [] }]
      const grouped = (members: Filter[]): Filter => group === 'and' ? { and: members } : { or: members }
      return [`filters in an ${group} group`, { filters: [grouped(filters)] }, { filters: [grouped([...filters].reverse())] }]
    }),
    [
      'grouped dates, the first of which orders windows',
      { timeDimensions: [{ dimension: 'Sales.created', granularity: 'day' }, { dimension: 'Sales.shipped', granularity: 'day' }] },
      { timeDimensions: [{ dimension: 'Sales.shipped', granularity: 'day' }, { dimension: 'Sales.created', granularity: 'day' }] }
    ],
    [
      'comparisons, the first of which names the periods',
      { timeDimensions: [{ dimension: 'Sales.shipped', compareDateRange: ['this month', 'last month'] }, { dimension: 'Sales.created', compareDateRange: ['this year', 'last year'] }] },
      { timeDimensions: [{ dimension: 'Sales.created', compareDateRange: ['this year', 'last year'] }, { dimension: 'Sales.shipped', compareDateRange: ['this month', 'last month'] }] }
    ],
    [
      'entries for one date in an ungrouped query, the last of which decides its column',
      { ungrouped: true, timeDimensions: [{ dimension: 'Sales.date', granularity: 'month' }, { dimension: 'Sales.date', dateRange: 'this year' }] },
      { ungrouped: true, timeDimensions: [{ dimension: 'Sales.date', dateRange: 'this year' }, { dimension: 'Sales.date', granularity: 'month' }] }
    ],
    [
      'comparison periods',
      { timeDimensions: [{ dimension: 'Sales.date', compareDateRange: ['this month', 'last month'] }] },
      { timeDimensions: [{ dimension: 'Sales.date', compareDateRange: ['last month', 'this month'] }] }
    ]
  ]
  it.each(inBothOrders)('separates queries that differ in the order of their %s', (_name, first, second) => {
    expect(generateCacheKey(first, { org: 1 })).not.toBe(generateCacheKey(second, { org: 1 }))
  })

  const month = { dimension: 'Sales.date', granularity: 'day', dateRange: 'this month' } as const
  const regions: Filter[] = [{ member: 'Sales.region', operator: 'equals', values: ['a'] }, { member: 'Sales.id', operator: 'gt', values: [5] }]
  const retention = { timeDimension: 'Sales.date', bindingKey: 'Sales.id', dateRange: { start: '2026-01-01', end: '2026-06-30' }, granularity: 'month', periods: 3, retentionType: 'classic' } as const
  const flow = { bindingKey: 'Sales.id', timeDimension: 'Sales.date', eventDimension: 'Sales.region', stepsBefore: 1, stepsAfter: 1 }
  const filteredPlaces: Array<[string, (filter: Filter | Filter[]) => SemanticQuery]> = [
    ['of a funnel step', filter => ({ funnel: { bindingKey: 'Sales.id', timeDimension: 'Sales.date', steps: [{ name: 'Seen', filter }, { name: 'Bought' }] } })],
    ['where a flow starts', filter => ({ flow: { ...flow, startingStep: { name: 'Seen', filter } } })],
    ['for the people of a cohort', cohortFilters => ({ retention: { ...retention, cohortFilters } })],
    ['for the activity of a cohort', activityFilters => ({ retention: { ...retention, activityFilters } })]
  ]
  it.each<[string, SemanticQuery, SemanticQuery]>([
    ['and/or over the same filters', { filters: [{ and: regions }] }, { filters: [{ or: regions }] }],
    ['which field must be set, in filters without values', { filters: [{ member: 'Sales.id', operator: 'set' } as Filter] }, { filters: [{ member: 'Sales.region', operator: 'set' } as Filter] }],
    ['the size of a time bucket', { timeDimensions: [month] }, { timeDimensions: [{ ...month, granularity: 'month' }] }],
    ['the range of a date', { timeDimensions: [month] }, { timeDimensions: [{ ...month, dateRange: 'last month' }] }],
    ['whether gaps are filled', { timeDimensions: [{ ...month, fillMissingDates: true }] }, { timeDimensions: [{ ...month, fillMissingDates: false }] }],
    ['the moment of a Date', { filters: [{ member: 'Sales.date', operator: 'afterDate', values: [new Date(0)] }] }, { filters: [{ member: 'Sales.date', operator: 'afterDate', values: [new Date(1)] }] }],
    ...filteredPlaces.flatMap(([place, filteredBy]): Array<[string, SemanticQuery, SemanticQuery]> => [
      [`the only filter ${place}`, filteredBy(regions[0]), filteredBy(regions[1])],
      [`the order of the filters ${place}`, filteredBy(regions), filteredBy([...regions].reverse())]
    ])
  ])('separates queries that differ in %s', (_name, first, second) => {
    expect(generateCacheKey(first, { org: 1 })).not.toBe(generateCacheKey(second, { org: 1 }))
  })

  it.each<[string, (filter: Filter) => Filter]>([
    ['', filter => filter],
    [' in an and group', filter => ({ and: [filter] })],
    [' in an or group', filter => ({ or: [filter] })]
  ])('shares a key between lists of the same values in any order%s', (_place, placed) => {
    const among = (...values: unknown[]): SemanticQuery => ({ filters: [placed({ member: 'Sales.id', operator: 'in', values })] })
    expect(generateCacheKey(among(1, 2), { org: 1 })).toBe(generateCacheKey(among(2, 1), { org: 1 }))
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
