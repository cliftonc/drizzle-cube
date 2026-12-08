/**
 * DashboardUsageContext
 *
 * How the cards of one dashboard tell the dashboard's visit that they show a
 * usable result, so the visit can send its view. The dashboard provides it
 * around its pieces when the host gives it a dashboard ID.
 *
 * It is null everywhere else, such as a standalone portlet or the notebook, and
 * the dashboard's modals reset it to null, so a chart shown in the Expand modal
 * or the analysis builder never counts as a view of the dashboard.
 */

import { createContext, useContext } from 'react'
import type { UsageEventName } from '../../shared/usage-events/catalog.js'
import type { ChartDataState } from '../types.js'
import type { UsageEventAttributes } from '../providers/UsageEventsProvider.js'

/** What a card's data means for a view: a usable result, an empty one included; a failure; or nothing current yet (`null`). */
export type DashboardDataState = ChartDataState | null

/** The events that happen during a visit, other than the view the visit sends itself. */
export type DashboardVisitEventName = Exclude<UsageEventName, 'dashboard.view'>

/** The visit of the dashboard a card is on. */
export interface DashboardUsage {
  /**
   * Records that one card shows a usable result. Returns the function that
   * withdraws it, which the card calls when the result fails, gives way to a
   * new query or unmounts.
   */
  addUsableResult(): () => void
  /**
   * Sends an event that happened during this visit, such as a filter change
   * or an export. The visit adds its dashboard and visit IDs.
   */
  emit(name: DashboardVisitEventName, attributes: UsageEventAttributes): void
  /**
   * Returns a sender for an event of this visit that goes out after the viewer
   * acted, such as a filter change that waits to settle. It keeps the visit and
   * the credentials in effect now.
   */
  bind(): DashboardVisitEventSend
}

/** Sends one event of the visit its sender was bound to. */
export type DashboardVisitEventSend = (name: DashboardVisitEventName, attributes: UsageEventAttributes) => void

const DashboardUsageContext = createContext<DashboardUsage | null>(null)

export const DashboardUsageProvider = DashboardUsageContext.Provider

/** The visit of the dashboard this card is on, or null when the card is not on a dashboard's grid or mobile layout. */
export function useDashboardUsage(): DashboardUsage | null {
  return useContext(DashboardUsageContext)
}
