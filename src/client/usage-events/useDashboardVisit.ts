/**
 * Dashboard visits and the `dashboard.view` usage event.
 *
 * A visit is one dashboard mount for one host dashboard ID. It sends one view,
 * the first time a card shows a usable result while the page is visible and
 * not prerendering. It ends when the dashboard unmounts or its ID changes.
 * Inside one mount, a return to the page after 30 minutes hidden starts a new
 * visit with the mount's entry type, so a pinned tab counts again; a restore
 * from the back-forward cache starts one as `navigated`, because the person
 * went Back or Forward.
 */

import { useEffect, useState } from 'react'
import { useUsageEvents, type UsageEventAttributes, type UsageEventEmitter } from '../providers/UsageEventsProvider.js'
import { USAGE_EVENT_ATTRIBUTE } from '../../shared/usage-events/catalog.js'
import type { DashboardEntryType } from '../types.js'
import type { DashboardUsage, DashboardVisitEventName, DashboardVisitEventSend } from './DashboardUsageContext.js'
import { randomUuid } from './randomUuid.js'

/** A return after this long hidden starts a new visit, like a common analytics session timeout. */
const NEW_VISIT_AFTER_HIDDEN_MS = 30 * 60 * 1000

function isPageVisible(): boolean {
  return document.visibilityState === 'visible'
}

function isPrerendering(): boolean {
  return 'prerendering' in document && document.prerendering === true
}

class DashboardVisit implements DashboardUsage {
  private visitId = randomUuid()
  private entryType: DashboardEntryType
  private counted = false
  private usableResults = 0
  /** Whether the dashboard is mounted and following the page. */
  private active = false
  /** A persisted pagehide leaves the next visit to the matching pageshow. */
  private awaitingRestore = false
  /** When the page was hidden, while it stays hidden. */
  private hiddenAt: number | null = null
  /** Whether the page was hidden since the visit started or sent its view. */
  private hiddenSinceVisitActivity = false
  /** The wait that holds a new visit's view for a `pageshow` that may follow. */
  private heldView: ReturnType<typeof setTimeout> | null = null

  constructor(
    readonly dashboardId: string,
    private readonly mountEntryType: DashboardEntryType,
    private readonly events: UsageEventEmitter
  ) {
    this.entryType = mountEntryType
  }

  addUsableResult(): () => void {
    this.usableResults += 1
    this.sendViewIfDue()
    let withdrawn = false
    return () => {
      if (withdrawn) return
      withdrawn = true
      this.usableResults -= 1
    }
  }

  emit(name: DashboardVisitEventName, attributes: UsageEventAttributes): void {
    this.bind()(name, attributes)
  }

  bind(): DashboardVisitEventSend {
    const send = this.events.bind()
    const visit = this.visitAttributes()
    return (name, attributes) => send(name, { ...attributes, ...visit })
  }

  /**
   * Follows the page lifecycle while the dashboard is mounted, and returns the
   * function that stops. The counted flag survives a stop, so StrictMode's
   * second mount does not send the view again.
   */
  start(): () => void {
    const onPageHide = (event: PageTransitionEvent) => {
      if (!event.persisted) return
      this.awaitingRestore = true
      this.releaseHeldView()
    }
    const onVisibilityChange = () => {
      if (!isPageVisible()) {
        this.hiddenAt ??= Date.now()
        this.hiddenSinceVisitActivity = true
        return
      }
      if (this.awaitingRestore) return
      const hiddenFor = this.hiddenAt === null ? 0 : Date.now() - this.hiddenAt
      this.hiddenAt = null
      if (hiddenFor >= NEW_VISIT_AFTER_HIDDEN_MS) {
        this.startVisit(this.mountEntryType)
        // If we missed pagehide, allow an immediately following pageshow to
        // mark this visit as navigated.
        this.heldView = setTimeout(() => {
          this.releaseHeldView()
          this.sendViewIfDue()
        }, 0)
        return
      }
      this.sendViewIfDue()
    }
    const onPageShow = (event: PageTransitionEvent) => {
      // Browsers differ on whether the restore or the return to visible comes
      // first, so neither order may count the restore twice.
      if (event.persisted && this.heldView !== null) {
        // The return to visible has just started this visit
        this.entryType = 'navigated'
        this.releaseHeldView()
      } else if (event.persisted && (this.awaitingRestore || this.hiddenSinceVisitActivity)) {
        this.awaitingRestore = false
        this.hiddenAt = null
        this.startVisit('navigated')
      }
      this.sendViewIfDue()
    }
    const onPrerenderingChange = () => this.sendViewIfDue()

    document.addEventListener('visibilitychange', onVisibilityChange)
    document.addEventListener('prerenderingchange', onPrerenderingChange)
    window.addEventListener('pagehide', onPageHide)
    window.addEventListener('pageshow', onPageShow)
    this.active = true
    this.sendViewIfDue()

    return () => {
      this.active = false
      // The visit can miss pageshow while its listeners are stopped.
      this.awaitingRestore = false
      this.releaseHeldView()
      document.removeEventListener('visibilitychange', onVisibilityChange)
      document.removeEventListener('prerenderingchange', onPrerenderingChange)
      window.removeEventListener('pagehide', onPageHide)
      window.removeEventListener('pageshow', onPageShow)
    }
  }

  private startVisit(entryType: DashboardEntryType): void {
    this.visitId = randomUuid()
    this.entryType = entryType
    this.counted = false
    this.hiddenSinceVisitActivity = false
  }

  private visitAttributes(): UsageEventAttributes {
    return {
      [USAGE_EVENT_ATTRIBUTE.dashboardId]: this.dashboardId,
      [USAGE_EVENT_ATTRIBUTE.visitId]: this.visitId
    }
  }

  private releaseHeldView(): void {
    if (this.heldView !== null) clearTimeout(this.heldView)
    this.heldView = null
  }

  private sendViewIfDue(): void {
    if (!this.active || this.awaitingRestore || this.counted || this.heldView !== null || this.usableResults === 0) return
    if (!isPageVisible() || isPrerendering()) return
    this.counted = true
    this.hiddenSinceVisitActivity = false
    this.events.emit('dashboard.view', {
      ...this.visitAttributes(),
      [USAGE_EVENT_ATTRIBUTE.entryType]: this.entryType
    })
  }
}

function createVisit(dashboardId: string | undefined, entryType: DashboardEntryType, events: UsageEventEmitter): DashboardVisit | null {
  return dashboardId === undefined ? null : new DashboardVisit(dashboardId, entryType, events)
}

/**
 * The visit of a dashboard with the host's `dashboardId`, for its cards to
 * report usable results to, or null without one. `entryType` is read when a
 * visit starts.
 */
export function useDashboardVisit(dashboardId: string | undefined, entryType: DashboardEntryType = 'navigated'): DashboardUsage | null {
  const events = useUsageEvents()
  const [visit, setVisit] = useState(() => createVisit(dashboardId, entryType, events))

  // A new dashboard ID starts a new visit. The switch happens after the cards
  // have rendered the change, so a result a card still shows from the previous
  // dashboard's query never counts for the new one: by the time the cards
  // report to the new visit, their query state has caught up.
  useEffect(() => {
    if (visit?.dashboardId === dashboardId) return
    setVisit(createVisit(dashboardId, entryType, events))
  }, [visit, dashboardId, entryType, events])

  useEffect(() => visit?.start(), [visit])

  // Until the switch, the cards report to no visit. The new dashboard's cards
  // run their effects before the switch, so a result they show must not count
  // as a view of the previous dashboard.
  return visit?.dashboardId === dashboardId ? visit : null
}
