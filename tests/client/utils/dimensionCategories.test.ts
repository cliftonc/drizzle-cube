import { describe, expect, it } from 'vitest'
import * as client from '../../../src/client/index.js'
import * as clientUtils from '../../../src/client/utils.js'

const member = 'PREvents.eventType'
const meta = {
  cubes: [{
    name: 'PREvents',
    dimensions: [{
      name: member,
      type: 'string',
      title: 'Event type',
      shortTitle: 'Event type',
      meta: {
        categories: {
          approved: { label: 'Approved', color: { paletteIndex: 1, fallback: '#15803d' } },
          merged: { label: 'Other' }
        },
        unmappedValueDisplay: { label: 'Other', color: '#946200' }
      }
    }]
  }]
}

describe.each([
  ['drizzle-cube/client', client],
  ['drizzle-cube/client/utils', clientUtils]
])('category helpers from %s', (_entry, { getDimensionCategories, getCategory, createCategoryLabeler }) => {
  it('resolves the label and colour of a mapped value from the cube metadata', () => {
    const presentation = getDimensionCategories(meta, member)

    expect(getCategory(presentation, 'approved', ['#3b82f6', '#ef4444'])).toEqual({ label: 'Approved', color: '#ef4444' })
    expect(getCategory(presentation, 'approved', ['#3b82f6'])).toEqual({ label: 'Approved', color: '#15803d' })
  })

  it('labels an unmapped value with its stored ID when a mapped value has the same label', () => {
    const presentation = getDimensionCategories(meta, member)
    const label = createCategoryLabeler(presentation, ['approved', 'merged', 'reopened'])

    expect(getCategory(presentation, 'reopened', [], label)).toEqual({ label: 'Other (reopened)', color: '#946200' })
    expect(label('merged')).toBe('Other')
  })

  it('returns no settings for a member without categories', () => {
    expect(getDimensionCategories(meta, 'PREvents.author')).toBeUndefined()
  })
})
