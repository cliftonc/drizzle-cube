import { USAGE_EVENT_ATTRIBUTE as A, type UsageEventSink } from 'drizzle-cube/server'
import { expectTypeOf } from 'vitest'

// Checked by tsconfig.tests.json, including the negative cases.
export const sink: UsageEventSink = {
  name: 'typed',
  handle(events) {
    for (const { name, schemaVersion, attributes } of events) {
      expectTypeOf(schemaVersion).toEqualTypeOf<1>()
      expectTypeOf(attributes[A.dashboardId]).toEqualTypeOf<string>()
      expectTypeOf(attributes[A.visitId]).toEqualTypeOf<string>()
      expectTypeOf(attributes[A.userId]).toEqualTypeOf<string | undefined>()
      expectTypeOf(attributes[A.tenantId]).toEqualTypeOf<string | undefined>()

      switch (name) {
        case 'dashboard.view':
          expectTypeOf(attributes[A.entryType]).toEqualTypeOf<'automatic' | 'navigated'>()
          // @ts-expect-error Export attributes do not exist on a view.
          void attributes[A.exportRowCount]
          break
        case 'dashboard.filter_change':
          expectTypeOf(attributes[A.filterMember]).toEqualTypeOf<string | undefined>()
          expectTypeOf(attributes[A.filterRangeDays]).toEqualTypeOf<number | undefined>()
          expectTypeOf(attributes[A.filterValueCount]).toEqualTypeOf<number>()
          expectTypeOf(attributes[A.filterPortletIds]).toEqualTypeOf<readonly string[]>()
          break
        case 'portlet.export':
          expectTypeOf(attributes[A.exportFormat]).toEqualTypeOf<string>()
          expectTypeOf(attributes[A.exportRowCount]).toEqualTypeOf<number>()
          break
      }
    }
  }
}
