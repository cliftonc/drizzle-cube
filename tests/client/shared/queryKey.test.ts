import { describe, it, expect } from 'vitest'
import { stableStringify } from '../../../src/client/shared/queryKey'
import { createQueryKey } from '../../../src/client/hooks/queries/useCubeLoadQuery'
import { createMultiQueryKey } from '../../../src/client/hooks/queries/useMultiCubeLoadQuery'
import { createDryRunQueryKey } from '../../../src/client/hooks/queries/useDryRunQuery'
import { createExplainQueryKey } from '../../../src/client/hooks/queries/useExplainQuery'
import type { CubeQuery } from '../../../src/client/types'

const nameFirst: CubeQuery = {
  measures: ['Employees.count'],
  dimensions: ['Employees.name'],
  order: { 'Employees.name': 'asc', 'Employees.count': 'desc' },
}
const countFirst: CubeQuery = {
  ...nameFirst,
  order: { 'Employees.count': 'desc', 'Employees.name': 'asc' },
}

describe('stableStringify', () => {
  it('ignores the order of keys, also inside lists', () => {
    expect(stableStringify({ b: 1, a: [{ d: 2, c: 3 }] })).toBe(stableStringify({ a: [{ c: 3, d: 2 }], b: 1 }))
  })

  it('ignores where order stands among the keys of a query', () => {
    const { order, ...rest } = nameFirst
    expect(stableStringify({ order, ...rest })).toBe(stableStringify(nameFirst))
  })

  it('writes the sort fields of a query in priority order', () => {
    expect(stableStringify(nameFirst)).toBe(
      '{"dimensions":["Employees.name"],"measures":["Employees.count"],' +
      '"order":{"Employees.name":"asc","Employees.count":"desc"}}'
    )
  })
})

describe('query keys', () => {
  it.each([
    ['load', createQueryKey],
    ['multi-query load', (query: CubeQuery) => createMultiQueryKey({ queries: [query, query], mergeStrategy: 'concat' })],
    ['dry run', createDryRunQueryKey],
    ['explain', createExplainQueryKey],
  ])('differ when only the sort priority differs: %s', (_name, createKey) => {
    expect(createKey(countFirst)).not.toEqual(createKey(nameFirst))
  })
})
