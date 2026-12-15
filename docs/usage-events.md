# Usage events

Find out how people use your dashboards: which dashboards they open, which
filters they change and what they export. drizzle-cube's dashboard components
report these events to an endpoint on your server. The server adds the person
and tenant from the request's security context and hands each event to the
sinks you register, such as an analytics client, a queue or a log.

Without a sink, nothing changes. `/meta` has no `usageEvents` field, the
adapters register no event route, so a route of your own at that path keeps
working, and the browser sends no extra requests.

```
browser components ──▶ POST /cubejs-api/v1/events ──▶ authenticate ──▶ validate
                                                                       │
                         available sinks ◀── identify ◀── admit batch ◀─┘
                         (each under a timeout)                 │
                                                                └──▶ 202
```

drizzle-cube puts identifiers, enum values, counts and cube member names in
events, never titles, labels, query text, filter values or result rows.
Dashboard and portlet IDs reach sinks as your configs hold them, and client
context holds what your `getClientContext` returns (see
[What a sink receives](#what-a-sink-receives)).

## Server setup

Pass `usageEvents` to your adapter. It sends each admitted batch to the sinks that have capacity.

```typescript
import { createCubeApp } from 'drizzle-cube/adapters/hono'
import type { UsageEventSink } from 'drizzle-cube/server'

const logSink: UsageEventSink = {
  name: 'log',
  handle: (events) => {
    for (const event of events) {
      console.log(event.name, event.attributes)
    }
  }
}

// A sink that calls a service passes on the signal, so a timed-out call stops
const httpSink: UsageEventSink = {
  name: 'collector',
  handle: async (events, { signal }) => {
    await fetch(collectorUrl, { method: 'POST', body: JSON.stringify(events), signal })
  }
}

const app = createCubeApp({
  cubes: [departmentsCube, employeesCube],
  drizzle: db,
  schema,
  extractSecurityContext,
  usageEvents: {
    sinks: [logSink, httpSink],
    // Leave userId out when there is none: sinks count each user.id as a person
    identify: (ctx) => ({
      userId: ctx.userId == null ? undefined : String(ctx.userId),
      tenantId: ctx.organisationId == null ? undefined : String(ctx.organisationId)
    }),
    // Optional: your own rate limit. drizzle-cube keeps no limiter of its own.
    allowRequest: ({ securityContext }) => securityContext.userId != null && limiter.allow(String(securityContext.userId))
  }
})
```

If you build your own `SemanticLayerCompiler` and pass it to the adapter as
`semanticLayer`, give `usageEvents` to the compiler instead. The adapter's own
option is then ignored, with a warning.

| Option | Required | Description |
| --- | --- | --- |
| `sinks` | yes | Where events go. With an empty list, drizzle-cube behaves as if the option were absent. |
| `identify` | yes | Synchronously maps the security context to `{ userId?, tenantId?, attributes? }`. String and numeric IDs become string event attributes. Omit a missing ID. Sinks receive the scalar `attributes` as `identityAttributes`. |
| `allowRequest` | no | Your rate limit for browser event requests, called once a batch passes validation. Any answer but `true` refuses the request with `429`. |
| `sinkTimeoutMs` | no | Time before a sink call is aborted. Defaults to 5,000 milliseconds. |
| `maxInFlightDispatches` | no | Concurrent dispatches per compiler. Defaults to 100. At capacity, `/events` returns `503`. |
| `maxUnsettledCallsPerSink` | no | Pending calls per sink, including calls that timed out and have yet to settle. Defaults to 100. |
| `onError` | no | Receives failures from `identify`, a sink, capacity or `waitUntil`. It may be async. Without it, failures go to `console.warn`. |
| `waitUntil` | no | Receives each dispatch's promise for serverless runtimes that stop work after a response. Hono uses the request's execution context when it provides `waitUntil`. |

drizzle-cube calls `identify` when it admits a batch. Keep it quick. The endpoint
returns without waiting for sink promises to settle. Keep the synchronous part
of each sink quick too, since it can run before the framework sends the response.

At the timeout, drizzle-cube aborts the sink's `signal`. Each call counts
against that sink's own limit until it settles. A sink at its limit is skipped
and reported to `onError` with stage `capacity` and its `sinkName`. Other sinks
can still receive the batch. The dispatch limit is shared across tenants on
the compiler. Use `allowRequest` for tenant or user rate limits.

Before shutdown, `await semanticLayer.usageEvents.drain()` waits for dispatches
in flight to deliver or time out. This needs a compiler you own.

### What a sink receives

Each `UsageEvent` has a `name`, `schemaVersion`, `id` (a UUID), `timestamp`
(ISO 8601 UTC), and `source` (`'browser'` or `'server'`). Retries keep the
same ID and timestamp. Use the ID to deduplicate events.

The timestamp comes from the viewer's clock, and the endpoint checks only its
format. If you report by day or week, compare it with the time the sink
received the event.

In TypeScript, checking the name and schema version narrows the attributes
to the validated fields for that event. For example, an export always has a
numeric row count. A dashboard-wide date filter has no member.

```typescript
import { USAGE_EVENT_ATTRIBUTE as A, type UsageEventSink } from 'drizzle-cube/server'

const summary: UsageEventSink = {
  name: 'summary',
  handle(events) {
    for (const { name, attributes } of events) {
      if (name === 'portlet.export') {
        console.log(attributes[A.exportFormat], attributes[A.exportRowCount])
      } else if (name === 'dashboard.filter_change') {
        console.log(attributes[A.filterMember] ?? 'date', attributes[A.filterPortletIds].length)
      }
    }
  }
}
```

`attributes` holds the event's catalog attributes plus `user.id` and
`drizzle_cube.tenant.id` from `identify`. A `user.id` or tenant ID the browser
sends is dropped. `untrustedClientContext` comes from the browser unverified:
use it for things like an analytics session ID, and never let it set identity
or person properties.

Only `user.id`, `drizzle_cube.tenant.id`, `source` and `identityAttributes`
come from your server. The other attributes are what the browser sent, checked
only for shape, so a viewer can name a dashboard or portlet they can't see.
Scope any lookup by dashboard or portlet ID to the event's
`drizzle_cube.tenant.id`.

Portlet IDs on dashboards that the AI agent saves are chosen by the model and
can echo the conversation, and a `dashboardId` made from a title carries that
title. Before a sink sends events to a third party, make sure these IDs are
opaque, or leave them out.

## The endpoint

When a sink is registered, `/meta` lists the event names and schema versions
the server accepts:

```json
{ "cubes": [...], "usageEvents": { "events": { "dashboard.view": [1], "dashboard.filter_change": [1], "portlet.export": [1] } } }
```

`POST /cubejs-api/v1/events` takes `{ "events": [...] }` as `application/json`,
at most 50 events and 64 KiB. It checks the content type, then runs your
`extractSecurityContext` before reading or validating the body. The adapters
register it only when a sink is registered.

In Fastify, the events route calls `extractSecurityContext` in `onRequest`.
If the host's extractor reads a request decorator, populate it in an earlier
`onRequest` hook. A decorator populated in `preHandler` is too late.

| Status | When |
| --- | --- |
| `202 { "accepted": n }` | The batch passed validation and was admitted for dispatch. Delivery failures, including a saturated sink or a throwing `identify`, go to `onError`. |
| `400` | The body has no `events` array, or an event is not in the catalog or breaks its schema. The whole batch is dropped. |
| `404` | No sink is registered (Next.js `createEventsHandler`; the other adapters register no route). |
| `413` | The batch is over 64 KiB or 50 events. |
| `415` | The request is not `application/json`. A cross-site form or `sendBeacon` request can't create events with the viewer's cookies. |
| `429` | `allowRequest` refused the request. |
| `500` | An unexpected error, such as `extractSecurityContext` or `allowRequest` throwing. |
| `503` | The compiler is at its concurrent dispatch limit, or every sink is at its pending-call limit. |

drizzle-cube's responses carry `Cache-Control: private, no-store`. Next.js hosts get an
`events` handler from `createCubeHandlers` when a sink is registered, or can use
`createEventsHandler`; see the adapter READMEs for each framework.

## Client setup

Apart from a `dashboardId` on each dashboard (below), there's nothing to wire
per component. `CubeProvider` reads `/meta`, and once it lists `usageEvents`,
the dashboard components send their events. To attach context
of your own, such as your analytics session ID, pass `getClientContext`:

```tsx
<CubeProvider
  apiOptions={{ apiUrl: '/cubejs-api/v1' }}
  usageEvents={{ getClientContext: () => ({ 'session.id': analytics.getSessionId() }) }}
>
```

It is called once per event, when the event happens. At most 8 entries are
kept. Entries with empty values, control characters, keys over 64 characters
or values over 256 characters are left out. If the hook or the context it returns
throws, the event goes without context.

### Dashboard props

Dashboard events need the host's ID for the dashboard. `AnalyticsDashboard`,
`DashboardProvider` and `DashboardGrid` take two optional props:

| Prop | Description |
| --- | --- |
| `dashboardId` | Your ID for this dashboard: at most 128 characters, without whitespace. Without it, the dashboard sends no events, as on a page that creates a new dashboard. A new ID starts a new visit, so change it together with the config it identifies. |
| `entryType` | `'automatic'` when your app chose the dashboard for the viewer, such as a redirect to the last-viewed dashboard, or `'navigated'` (the default). It is read when the dashboard mounts or its `dashboardId` changes, and a visit restarted after 30 minutes hidden reuses it, so clearing a redirect marker after the landing doesn't change the visit. |

When the route changes from A to B, your app may keep showing A while it loads
B. Take the ID, React key, and config from the same loaded dashboard record.
Passing B's route ID with A's config can count a view for B while A is still
on screen.

```tsx
const loadedDashboard = dashboardQuery.data

return loadedDashboard ? (
  <AnalyticsDashboard
    key={loadedDashboard.id}
    config={loadedDashboard.config}
    dashboardId={loadedDashboard.id}
    entryType={cameFromRedirect ? 'automatic' : 'navigated'}
  />
) : null
```

### Delivery

The browser sends each event as soon as `/meta` confirms a sink. Events that
happen before `/meta` loads wait for it, up to one batch, and go out together.

Keep a stable `queryClient` for each workspace. Passing a different client to
`CubeProvider` remounts its children, resetting local state and starting a new
dashboard visit. This clears any `updateApiConfig` override. Pass the current
`apiOptions` and `token` with the new client in the same render. The new
client uses its own `/meta` cache. If you use the
provider's internal client, key `CubeProvider` by workspace to get a fresh
cache on a switch.

The previous workspace's queued events can still go out when its original
metadata request confirms a sink. A failed or cancelled request leaves those
events unsent.

Requests don't use `keepalive`, so an event captured as the page closes can be
lost.

Each event keeps the API URL, headers and token in effect when it happened, so
an event captured before the viewer switches workspace is still sent with the
old workspace's credentials. A filter change keeps those of the viewer's
request, although it goes out once the filter settles, and the card's Download
keeps those of the click. An export a custom chart reports takes those in
effect when it calls `onExported`. **Cookies are the exception:** the browser sends
the cookies present when the request goes out. A host that authenticates with
cookies and switches tenant by changing a cookie can attribute an event
captured just before the switch to the new tenant.

| Response | What the browser does |
| --- | --- |
| `404` | Stops sending events until `CubeProvider` remounts or receives a different `queryClient`. |
| `401`, `403`, `429` | Drops the batch. |
| Network error | Retries once with the same event IDs, then drops the batch if the retry fails. |
| `5xx` | Waits one to two seconds before retrying once with the same event IDs. Drops the batch if the retry fails. |
| Anything else that isn't `2xx` | Drops the batch. |

Event delivery never logs to the console and never throws into your app.

## The events

Every event carries `drizzle_cube.dashboard.id` and `drizzle_cube.visit.id`.
The visit ID groups a visit's events. A visit can have filter changes or
exports and no view, when no card ever had a usable result.

### `dashboard.view`

One per dashboard visit, when a card first has a usable result while the page
is visible.

| Attribute | Value |
| --- | --- |
| `drizzle_cube.entry_type` | `automatic` or `navigated` |

- **A visit** is one dashboard mount for one `dashboardId`. It ends when the dashboard unmounts or its ID changes. Inside one mount, returning to the page after 30 minutes hidden starts a new visit with the mount's entry type, so a tab left open counts again. A restore from the browser's back-forward cache starts a new visit as `navigated`, because the viewer went Back or Forward.
- **Usable** means a rendered chart has a result for the card's current query, an empty one included. Configuration messages, failed queries, placeholders from a previous query, and cards with no query to run never count. A dashboard whose queries all fail sends no view.
- **Not counted:** results while the page is hidden or still prerendering (they count once the page is shown), charts in the Expand modal or the portlet analysis builder, and portlets outside a dashboard, such as the notebook or a standalone `AnalyticsPortlet`.

### `dashboard.filter_change`

One per filter change a viewer requests in view mode, once that filter has gone
one second without another change, so typing a value sends one event, which
describes the filter as it ended up. It never carries the values themselves. A
change to another filter, or the filter bar unmounting, sends a waiting event at
once. Edit mode sends nothing.

| Attribute | Value |
| --- | --- |
| `drizzle_cube.filter.member` | The filtered member, such as `Employees.createdAt`. Absent for the dashboard-wide date filter, which narrows each portlet through its own date field. |
| `drizzle_cube.filter.operator` | The filter operator, such as `inDateRange` or `equals` |
| `drizzle_cube.filter.value_count` | How many values the filter has: `0` when the viewer cleared it, `1` for a relative date range, `2` for a custom one |
| `drizzle_cube.filter.range_days` | For a date range, its length in whole days, rounded up. `last 30 days` gives 30. |
| `drizzle_cube.filter.portlet_ids` | The portlets whose filter mapping includes the filter, in dashboard order, at most 100 |

The event records the viewer's request, so it is sent even if your
`onDashboardFiltersChange` ignores the change. Filter changes your own code
makes, by changing the `dashboardFilters` you pass, send nothing.

### `portlet.export`

One per export of a dashboard card's data.

| Attribute | Value |
| --- | --- |
| `drizzle_cube.portlet.id` | The card's portlet ID. An ID with whitespace or over 128 characters can't be sent, so that card's exports aren't counted. |
| `drizzle_cube.export.format` | A short code such as `xlsx` |
| `drizzle_cube.export.row_count` | The number of data rows in the file |

The card's built-in Download reports itself with format `xlsx`. A chart that
runs its own export reports it through `ChartProps.onExported` (below). A failed
export sends nothing. An export the chart runs inside the built-in Expand modal
counts for its card. If you use `onPortletExpand` to render your own view,
pass the payload's `chartProps` to `AnalyticsPortlet`. It carries the export
callback for the original dashboard card.

## Custom charts

Two optional `ChartProps` callbacks let a custom chart take part.
`onDataStateChange` is set only on a dashboard card whose dashboard has a
`dashboardId`. `onExported` is set on that card, on its chart in the built-in
Expand modal, and in the chart props passed to a custom Expand view. An
`AnalyticsPortlet` also forwards any `onExported` prop it receives to its chart.

- **`onDataStateChange({ state })`**, for a chart whose config sets `fetchesOwnData`. Call it with `'usable'` once the chart shows a result for its current query, an empty result included, and with `'failed'` when loading fails. Call it again after the query changes. A self-loading chart that never calls it doesn't count toward the dashboard's view.
- **`onExported({ format, rowCount })`**, for a chart that runs its own export, from the handler it registered with `onExportReady` or from its own control. Call it once per export, after the file is produced, never for an export that failed. `format` is a short code without whitespace, at most 128 characters, and `rowCount` a whole number of zero or more. A call with other values, and a chart that never calls it, isn't counted.

A standalone `AnalyticsPortlet` can tell the host about chart exports through
its `onExported` prop. To report an export from a custom Expand view against
the source dashboard, pass the Expand payload's `chartProps` to the expanded
chart. If the host sets its own `onExported` after spreading those props, call
the original callback from the host callback to keep dashboard reporting.

## Versioning

Each event has a `schemaVersion`. Changing an event's meaning or attributes adds
a version, and the server keeps accepting every version that has shipped, so a
tab still running an older build keeps working after you upgrade. The `/meta`
field lists the versions the server accepts. The browser sends each event at the
newest version its build knows and drops an event whose version `/meta` doesn't
list, so upgrade the server before or together with the client.
