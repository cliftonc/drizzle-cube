/**
 * The default cache key reads a security context only when it is plain JSON
 * data. Anything else would be left out of the key or changed by JSON, so two
 * tenants could share a cached result.
 */

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest'
import { runInNewContext } from 'node:vm'
import { inArray } from 'drizzle-orm'
import { SemanticLayerCompiler, MemoryCacheProvider, UnstableSecurityContextError, defineCube, generateCacheKey } from '../src/server'
import type { CacheConfig, CacheProvider, DatabaseExecutor, SecurityContext, SemanticQuery } from '../src/server/types'
import { createTestDatabaseExecutor, getTestSchema } from './helpers/test-database'

/** Keeps its tenant private, as a session from an auth library can: JSON writes it as {"role":"admin"} */
class Session {
  readonly #org: number
  readonly role = 'admin'
  constructor(org: number) { this.#org = org }
  get org() { return this.#org }
}

/** A context over a shared template, which holds a placeholder tenant. A security filter reads the real one, through the get trap. */
const overTemplate = (org: number): SecurityContext =>
  new Proxy({ org: 0 }, { get: (target, key) => (key === 'org' ? org : Reflect.get(target, key)) })

/** Answers with the tenant once, and with a Set after that */
const changing = (org: number): SecurityContext => {
  let reads = 0
  return new Proxy({ org: 0 }, { get: () => (reads++ ? new Set([org]) : org) })
}

/** An array with a 1 at the bottom of `depth` levels of arrays */
const nested = (depth: number): unknown => Array.from({ length: depth }).reduce<unknown>(inner => [inner], 1)

const cycle: SecurityContext = { org: 1 }
cycle.self = cycle

describe('The default cache key of a security context', () => {
  const query: SemanticQuery = { measures: ['Sales.count'], dimensions: ['Sales.region'] }
  const keyOf = (context: SecurityContext) => generateCacheKey(query, context)

  it.each<[string, SecurityContext, SecurityContext]>([
    ['in the order of nested keys', { scope: { org: 1, user: 'u' } }, { scope: { user: 'u', org: 1 } }],
    ['in a property set to undefined', { org: 1, team: undefined }, { org: 1 }],
    ['in whether an object is used twice', { teams: Array(2).fill({ id: 1 }) }, { teams: [{ id: 1 }, { id: 1 }] }],
    ['in an object without a prototype', { scope: Object.assign(Object.create(null), { org: 1 }) }, { scope: { org: 1 } }]
  ])('is shared by contexts that differ only %s', (_, first, second) => {
    expect(keyOf(first)).toBe(keyOf(second))
  })

  it.each<[string, SecurityContext, SecurityContext]>([
    ['in a text', { org: 'a' }, { org: 'b' }],
    ['in a number', { org: 1.25 }, { org: 1.375 }],
    ['in a boolean', { org: 1, admin: true }, { org: 1, admin: false }],
    ['in a null', { org: 1, team: null }, { org: 1 }],
    ['in the order of a list', { scope: { teams: [1, 2] } }, { scope: { teams: [2, 1] } }],
    ['in a value a Proxy supplies', overTemplate(1), overTemplate(2)],
    ['in the first value of a Proxy that answers differently later', changing(1), changing(2)],
    ['under an own __proto__ key', JSON.parse('{"__proto__":{"org":1}}'), JSON.parse('{"__proto__":{"org":2}}')],
    ['100 levels deep', { stores: nested(100) }, { stores: nested(99) }]
  ])('separates contexts that differ only %s', (_, first, second) => {
    expect(keyOf(first)).not.toBe(keyOf(second))
  })

  it.each<[string, SecurityContext, string]>([
    ['a Set', { org: 1, stores: new Set([1]) }, 'securityContext.stores is not a plain object or array'],
    ['a Date inside an object', { scope: { until: new Date(0) } }, 'securityContext.scope.until is not a plain object or array'],
    ['a large file, without listing its bytes', { file: Buffer.alloc(2 ** 25) }, 'securityContext.file is not a plain object or array'],
    ['a class', new Session(1) as never, 'securityContext is not a plain object or array'],
    ['an array of a class', { teams: new (class extends Array<number> { org = 1 })() }, 'securityContext.teams is not a plain object or array'],
    ['state inherited from a plain prototype', { scope: Object.create({ org: 1 }) }, 'securityContext.scope is not a plain object or array'],
    ['state inherited through an empty prototype', { scope: Object.create(Object.create({ org: 1 })) }, 'securityContext.scope is not a plain object or array'],
    ['an object from another realm', { scope: runInNewContext('({ org: 1 })') }, 'securityContext.scope is not a plain object or array'],
    ['a toJSON', { org: 1, toJSON: () => ({}) }, 'securityContext.toJSON is of type function'],
    ['a bigint', { org: 1n }, 'securityContext.org is of type bigint'],
    ['a symbol', { org: Symbol('org') }, 'securityContext.org is of type symbol'],
    ['NaN', { org: 1, ratio: Number.NaN }, 'securityContext.ratio is the number NaN'],
    ['undefined in an array', { org: 1, teams: [undefined] }, 'securityContext.teams.0 is of type undefined'],
    ['a getter, which is not run', { scope: { get org(): number { throw new Error('ran') } } }, 'securityContext.scope.org is a getter or setter'],
    ['a non-enumerable property', { scope: Object.defineProperty({}, 'org', { value: 1 }) }, 'securityContext.scope.org is a non-enumerable property'],
    ['a symbol key', { [Symbol('org')]: 1 }, 'securityContext is an object with a symbol key'],
    ['an empty array slot', { stores: new Array<number>(1) }, 'securityContext.stores.0 is an empty array slot, or a key without a value'],
    ['a named property on an array', { stores: Object.assign([1], { org: 1 }) }, 'securityContext.stores is an array with a key that is not an index'],
    ['an array that brings its own keys function', { stores: Object.assign(new Array<unknown>(1), { keys: () => [][Symbol.iterator]() }) }, 'securityContext.stores.0 is an empty array slot'],
    ...[undefined, Number.NaN, '1'].map((length): [string, SecurityContext, string] => [
      `an array that says its length is ${length}`,
      { stores: new Proxy([1, 2], { get: (target, key) => (key === 'length' ? length : Reflect.get(target, key)) }) },
      'securityContext.stores is an array with a key that is not an index'
    ]),
    ['a cycle', cycle, 'securityContext.self is a cycle'],
    ['nesting that would overflow the stack', { stores: nested(5000) }, 'is nested more than 100 levels deep'],
    ['a Set that a Proxy supplies over a plain placeholder', new Proxy({ org: 0 }, { get: () => new Set([1]) }), 'securityContext.org is not a plain object or array'],
    // Writing such a value into a message would throw again
    ['a Proxy that throws', { scope: new Proxy({}, { ownKeys: () => { throw Object.create(null) } }) }, 'securityContext is not readable']
  ])('is refused for %s, unless a serializer is set', (_, context, reason) => {
    expect(() => keyOf(context)).toThrow(UnstableSecurityContextError)
    expect(() => keyOf(context)).toThrow(reason)
    expect(generateCacheKey(query, context, { securityContextSerializer: () => 'org:1' })).toContain(':ctx:')
  })

  it.each<[string, (context: SecurityContext) => unknown]>([
    ['a number', context => context.org],
    ['an object', context => ({ org: context.org })],
    ['a promise', async context => String(context.org)]
  ])('is refused when a serializer returns %s, which would give every tenant the same key', (_, serializer) => {
    expect(() => generateCacheKey(query, { org: 1 }, { securityContextSerializer: serializer as () => string }))
      .toThrow(new UnstableSecurityContextError('cache.securityContextSerializer must return a string'))
  })
})

describe('Queries whose security context has no cache key', () => {
  const query: SemanticQuery = { measures: ['Staff.count'] }
  let databaseExecutor: DatabaseExecutor
  let close: () => void
  let layerWith: (cache?: CacheConfig) => SemanticLayerCompiler

  beforeAll(async () => {
    ;({ executor: databaseExecutor, close } = await createTestDatabaseExecutor())
    const { employees } = await getTestSchema()
    layerWith = cache => {
      const layer = new SemanticLayerCompiler({ databaseExecutor, cache })
      layer.registerCube(defineCube('Staff', {
        sql: ({ securityContext: { orgs, session, org } }) => ({
          from: employees,
          where: inArray(employees.organisationId, orgs instanceof Set ? [...orgs] : [session instanceof Session ? session.org : org])
        }),
        dimensions: { id: { name: 'id', type: 'number', sql: employees.id, primaryKey: true } },
        measures: { count: { name: 'count', type: 'count', sql: employees.id } }
      }))
      return layer
    }
  })
  afterAll(() => close?.())

  const rows = async (layer: SemanticLayerCompiler, context: SecurityContext) => (await layer.execute(query, context)).data

  it.each<[string, (org: number) => SecurityContext, boolean]>([
    ['a Set', org => ({ orgs: new Set([org]) }), false],
    ['a session class', org => ({ session: new Session(org) }), false],
    ['a Proxy over a template', overTemplate, true],
    ["an object with an empty prototype, as Fastify's request.params is", org => ({ org, params: Object.create(Object.create(null)) }), true]
  ])('get each tenant its own rows with %s', async (_, contextOf, cached) => {
    const errors: string[] = []
    const layer = layerWith({ provider: new MemoryCacheProvider(), onError: (error, operation) => errors.push(`${operation} ${error.name}`) })
    const [first, second] = [await rows(layerWith(), contextOf(1)), await rows(layerWith(), contextOf(2))]
    expect(first).not.toEqual(second)

    expect([await rows(layer, contextOf(1)), await rows(layer, contextOf(2))]).toEqual([first, second])
    expect((await layer.execute(query, contextOf(1))).cache?.hit).toBe(cached ? true : undefined)
    expect(errors).toEqual(cached ? [] : Array(3).fill('get UnstableSecurityContextError'))
  })

  it('warn once for each cache that has no onError', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const context = { orgs: new Set([1]) }
      const provider = new MemoryCacheProvider()
      await rows(layerWith({ provider }), context)
      await rows(layerWith({ provider }), context)
      await rows(layerWith({ provider: new MemoryCacheProvider(), onError: () => {} }), context)
      expect(warn.mock.calls).toEqual([[expect.stringContaining('securityContext.orgs is not a plain object or array')]])
    } finally {
      warn.mockRestore()
    }
  })

  it('fail when a custom serializer throws, as they did before', async () => {
    const layer = layerWith({ provider: new MemoryCacheProvider(), securityContextSerializer: () => { throw new Error('no session') } })
    await expect(rows(layer, { org: 1 })).rejects.toThrow('no session')
  })

  const down = () => Promise.reject(new Error('the cache is down'))
  it.each<[string, 'get' | 'set', Partial<CacheProvider>, SecurityContext]>([
    ['reading the cache fails', 'get', { get: down }, { org: 1 }],
    ['writing the cache fails', 'set', { set: down }, { org: 1 }],
    ['the context has no key', 'get', {}, { orgs: new Set([1]) }]
  ])('are answered when %s and onError itself throws or rejects', async (_, failed, failing, context) => {
    const unhandled: unknown[] = []
    const note = (reason: unknown) => unhandled.push(reason)
    process.on('unhandledRejection', note)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const provider: CacheProvider = Object.assign(new MemoryCacheProvider(), failing)
      const reports: string[] = []
      const fail = (operation: string) => { reports.push(operation); throw new Error('the log service is down') }
      const expected = await rows(layerWith(), context)
      expect(await rows(layerWith({ provider, onError: (_error, operation) => fail(operation) }), context)).toEqual(expected)
      expect(await rows(layerWith({ provider, onError: async (_error, operation) => fail(operation) }), context)).toEqual(expected)
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(reports).toEqual([failed, failed])
      expect(unhandled).toEqual([])
      expect(warn.mock.calls).toEqual(Array(2).fill(['[drizzle-cube] cache.onError failed:', new Error('the log service is down')]))
    } finally {
      warn.mockRestore()
      process.off('unhandledRejection', note)
    }
  })
})
