/**
 * PortletExpandModal
 *
 * The built-in Expand view of a dashboard card. With features.portletExpand on
 * and no onPortletExpand handler, the Expand button opens this modal. It renders
 * the chart from the Expand payload, starting at the view state of the card, and
 * shares the query cache entry of the card. A closed modal renders nothing, so
 * each Expand click mounts a new chart.
 */

import Modal from '../Modal.js'
import AnalyticsPortlet from '../AnalyticsPortlet.js'
import { useDashboardStore } from '../../stores/dashboardStore.js'
import type { PortletExpandPayload } from '../../types.js'
import { DashboardUsageProvider } from '../../usage-events/DashboardUsageContext.js'
import { usePortletExported } from '../../usage-events/usePortletExported.js'

function ExpandedPortletChart({ expandedPortlet }: { expandedPortlet: PortletExpandPayload }) {
  // An export the expanded chart runs itself is an export of the card
  const onExported = usePortletExported(expandedPortlet.portletId)?.onExported

  // eagerLoad: the modal is a fixed overlay, outside the dashboard scroll
  // container that lazy loading observes, and it is visible at once. The
  // expanded copy of a card never counts as a dashboard view.
  return (
    <DashboardUsageProvider value={null}>
      <AnalyticsPortlet
        {...expandedPortlet.chartProps}
        eagerLoad
        initialViewState={expandedPortlet.viewState}
        height="100%"
        onExported={onExported}
      />
    </DashboardUsageProvider>
  )
}

export default function PortletExpandModal() {
  const expandedPortlet = useDashboardStore(state => state.expandedPortlet)
  const closeExpandedPortlet = useDashboardStore(state => state.closeExpandedPortlet)

  if (!expandedPortlet) return null

  return (
    <Modal
      isOpen
      onClose={closeExpandedPortlet}
      title={expandedPortlet.title}
      size="fullscreen-mobile"
      noPadding
    >
      <div className="dc:h-full dc:flex dc:flex-col">
        <div className="dc:flex-1 dc:min-h-0 dc:flex dc:flex-col dc:px-2 dc:py-3 dc:md:px-4 dc:md:py-4">
          <ExpandedPortletChart expandedPortlet={expandedPortlet} />
        </div>
      </div>
    </Modal>
  )
}
