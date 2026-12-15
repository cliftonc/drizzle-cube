/**
 * The usage-event catalog and its validator: which (event name, schema version)
 * pairs the server accepts, and which attribute values each one allows.
 */

import { describe, it, expect } from 'vitest'
import {
  USAGE_EVENT_ATTRIBUTE,
  USAGE_EVENT_LIMITS,
  supportedUsageEventVersions
} from '../../src/shared/usage-events/catalog'
import { validateUsageEvent } from '../../src/shared/usage-events/validate'

const A = USAGE_EVENT_ATTRIBUTE

const viewEvent = {
  name: 'dashboard.view',
  id: '0b6f3a52-6a4e-4f0e-9a51-0f0f6c1d2e3a',
  timestamp: '2026-12-07T21:55:00.000Z',
  schemaVersion: 1,
  attributes: {
    'drizzle_cube.dashboard.id': 'dash-42',
    'drizzle_cube.visit.id': '9d1c2b7e-1111-4a2b-8c3d-444455556666',
    'drizzle_cube.entry_type': 'automatic'
  }
}

function withAttributes(attributes: Record<string, unknown>) {
  return { ...viewEvent, attributes: { ...viewEvent.attributes, ...attributes } }
}

function errorOf(value: unknown): string {
  const result = validateUsageEvent(value)
  if (result.ok) throw new Error('expected the event to fail validation')
  return result.error
}

describe('usage-event catalog', () => {
  it('accepts a view event with a dashboard ID, visit ID and entry type', () => {
    expect(validateUsageEvent(viewEvent)).toEqual({ ok: true, event: viewEvent })
  })

  it.each([
    ['a filter change', {
      name: 'dashboard.filter_change',
      attributes: {
        'drizzle_cube.dashboard.id': 'dash-42',
        'drizzle_cube.visit.id': 'visit-1',
        'drizzle_cube.filter.member': 'Employees.createdAt',
        'drizzle_cube.filter.operator': 'inDateRange',
        'drizzle_cube.filter.value_count': 1,
        'drizzle_cube.filter.range_days': 30,
        'drizzle_cube.filter.portlet_ids': ['portlet-1', 'portlet-2']
      }
    }],
    ['an export', {
      name: 'portlet.export',
      attributes: {
        'drizzle_cube.dashboard.id': 'dash-42',
        'drizzle_cube.visit.id': 'visit-1',
        'drizzle_cube.portlet.id': 'portlet-1',
        'drizzle_cube.export.format': 'xlsx',
        'drizzle_cube.export.row_count': 120
      }
    }]
  ])('accepts %s event at its first schema version', (_label, event) => {
    const value = { ...viewEvent, ...event }
    expect(validateUsageEvent(value)).toEqual({ ok: true, event: value })
  })

  it('lists every event name with the schema versions the server accepts', () => {
    expect(supportedUsageEventVersions()).toEqual({
      'dashboard.view': [1],
      'dashboard.filter_change': [1],
      'portlet.export': [1]
    })
  })

  it('rejects an unknown event name and names it in the error', () => {
    expect(errorOf({ ...viewEvent, name: 'dashboard.deleted' })).toContain('dashboard.deleted')
  })

  it('rejects a known event name at a schema version that never shipped', () => {
    expect(errorOf({ ...viewEvent, schemaVersion: 2 })).toContain('dashboard.view')
  })

  it.each([
    ['a dashboard ID that is a number', { [A.dashboardId]: 42 }, A.dashboardId],
    ['an entry type outside its values', { [A.entryType]: 'bookmarked' }, A.entryType],
    ['an attribute the event does not define', { [A.exportRowCount]: 3 }, A.exportRowCount],
    ['a dashboard ID longer than the bound', { [A.dashboardId]: 'd'.repeat(USAGE_EVENT_LIMITS.maxAttributeLength + 1) }, A.dashboardId],
    ['a dashboard ID holding free text', { [A.dashboardId]: 'Q4 revenue for Acme' }, A.dashboardId]
  ])('rejects %s', (_label, attributes, key) => {
    expect(errorOf(withAttributes(attributes))).toContain(key)
  })

  it('drops a user ID and tenant ID the browser sent, since only the server sets identity', () => {
    expect(validateUsageEvent(withAttributes({ [A.userId]: 'user-1', [A.tenantId]: 'org-9' })))
      .toEqual({ ok: true, event: viewEvent })
  })

  it('accepts a filter change event without a member, as the dashboard-wide date filter sends', () => {
    const filterEvent = {
      ...viewEvent,
      name: 'dashboard.filter_change',
      attributes: {
        [A.dashboardId]: 'dash-42',
        [A.visitId]: 'visit-1',
        [A.filterOperator]: 'inDateRange',
        [A.filterValueCount]: 1,
        [A.filterRangeDays]: 30,
        [A.filterPortletIds]: ['p-1']
      }
    }
    expect(validateUsageEvent(filterEvent)).toEqual({ ok: true, event: filterEvent })
  })

  it('rejects a view event without its dashboard ID', () => {
    const { [A.dashboardId]: _omitted, ...attributes } = viewEvent.attributes
    expect(errorOf({ ...viewEvent, attributes })).toContain(A.dashboardId)
  })

  it.each([
    ['a member that is not Cube.member', { [A.filterMember]: 'createdAt' }, A.filterMember],
    ['a negative value count', { [A.filterValueCount]: -1 }, A.filterValueCount],
    ['a fractional value count', { [A.filterValueCount]: 1.5 }, A.filterValueCount],
    ['more reached portlets than the bound', { [A.filterPortletIds]: Array.from({ length: USAGE_EVENT_LIMITS.maxListItems + 1 }, (_, i) => `p-${i}`) }, A.filterPortletIds]
  ])('rejects a filter change event with %s', (_label, attributes, key) => {
    const filterEvent = {
      ...viewEvent,
      name: 'dashboard.filter_change',
      attributes: {
        [A.dashboardId]: 'dash-42',
        [A.visitId]: 'visit-1',
        [A.filterMember]: 'Employees.createdAt',
        [A.filterOperator]: 'inDateRange',
        [A.filterValueCount]: 1,
        [A.filterPortletIds]: [],
        ...attributes
      }
    }
    expect(errorOf(filterEvent)).toContain(key)
  })

  it.each([
    ['an event ID that is not a UUID', { id: 'event-1' }, 'id'],
    ['a timestamp that is not an ISO 8601 instant', { timestamp: 'yesterday' }, 'timestamp'],
    ['a client context with too many entries', {
      clientContext: Object.fromEntries(
        Array.from({ length: USAGE_EVENT_LIMITS.maxClientContextEntries + 1 }, (_, i) => [`key${i}`, 'v'])
      )
    }, 'clientContext'],
    ['a client context value longer than the bound', {
      clientContext: { 'session.id': 's'.repeat(USAGE_EVENT_LIMITS.maxClientContextValueLength + 1) }
    }, 'session.id'],
    ['a client context value that is not a string', { clientContext: { 'session.id': 7 } }, 'session.id'],
    ['a client context key with a control character', { clientContext: { 'session\n.id': 'value' } }, 'control characters'],
    ['a client context value with a control character', { clientContext: { 'session.id': 'line\nline' } }, 'control characters']
  ])('rejects %s', (_label, fields, mentioned) => {
    expect(errorOf({ ...viewEvent, ...fields })).toContain(mentioned)
  })

  it('accepts an empty context value on the wire', () => {
    const event = { ...viewEvent, clientContext: { label: '' } }
    expect(validateUsageEvent(event)).toEqual({ ok: true, event })
  })

  it('carries client context through and drops envelope fields the model does not define', () => {
    const result = validateUsageEvent({
      ...viewEvent,
      clientContext: { 'session.id': 'abc' },
      source: 'server'
    })
    expect(result).toEqual({ ok: true, event: { ...viewEvent, clientContext: { 'session.id': 'abc' } } })
  })
})
