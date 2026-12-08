# Drizzle Cube Client Components

React components for building analytics dashboards with minimal dependencies.

## Features

- 🎯 **Minimal Dependencies**: Only Tailwind CSS + Recharts
- 🔒 **No Auth/Navigation**: Embeds in existing apps  
- 📊 **9 Chart Types**: Bar, Line, Area, Pie, Table, Scatter, Radar, RadialBar, TreeMap
- 📱 **Responsive**: Built-in grid layout system
- 🎨 **Tailwind Styled**: Clean, customizable design
- ⚡ **TypeScript**: Full type safety

## Quick Start

```tsx
import { AnalyticsDashboard, CubeProvider, createCubeClient } from 'drizzle-cube/client'
import 'drizzle-cube/client/styles.css' // Required CSS (includes grid layout styles)

const config = {
  portlets: [
    {
      id: 'chart-1',
      title: 'Sales by Category',
      query: JSON.stringify({
        measures: ['Sales.total'],
        dimensions: ['Products.category']
      }),
      chartType: 'bar',
      chartConfig: {
        x: 'Products.category',
        y: ['Sales.total']
      },
      displayConfig: { showLegend: true },
      w: 6, h: 4, x: 0, y: 0
    }
  ],
  layouts: {}
}

function MyDashboard() {
  return (
    <AnalyticsDashboard
      config={config}
      apiUrl="/api/cube"
      editable={true}
      onConfigChange={(newConfig) => {
        // Save config changes
        console.log('Config updated:', newConfig)
      }}
    />
  )
}
```

## Individual Components

### AnalyticsPortlet

Single chart component:

```tsx
import { AnalyticsPortlet, CubeProvider, createCubeClient } from 'drizzle-cube/client'

const cubeApi = createCubeClient(undefined, { apiUrl: '/api/cube' })

function MyChart() {
  return (
    <CubeProvider cubeApi={cubeApi}>
      <AnalyticsPortlet
        query={JSON.stringify({
          measures: ['Orders.count'],
          dimensions: ['Orders.status']
        })}
        chartType="pie"
        chartConfig={{ x: 'Orders.status', y: ['Orders.count'] }}
        displayConfig={{ showLegend: true }}
        height={400}
      />
    </CubeProvider>
  )
}
```

### Chart Components

Use individual chart components directly:

```tsx
import { BarChart, LineChart, PieChart, DataTable } from 'drizzle-cube/client'

const data = [
  { category: 'A', value: 100 },
  { category: 'B', value: 200 }
]

function MyCharts() {
  return (
    <div>
      <BarChart 
        data={data} 
        chartConfig={{ x: 'category', y: ['value'] }}
        displayConfig={{ showLegend: false }}
        height={300}
      />
      
      <PieChart 
        data={data}
        chartConfig={{ x: 'category', y: ['value'] }}
        height={300}
      />
      
      <DataTable 
        data={data}
        height={300}
      />
    </div>
  )
}
```

## Chart Types

- `bar` - Bar Chart
- `line` - Line Chart  
- `area` - Area Chart
- `pie` - Pie Chart
- `table` - Data Table
- `scatter` - Scatter Plot
- `radar` - Radar Chart
- `radialBar` - Radial Bar Chart
- `treemap` - Tree Map

## Configuration

### ChartConfig

```tsx
interface ChartAxisConfig {
  x?: string        // X-axis field
  y?: string[]      // Y-axis fields
  series?: string   // Series grouping field
}
```

### DisplayConfig

```tsx
interface ChartDisplayConfig {
  showLegend?: boolean    // Show/hide legend
  showGrid?: boolean      // Show/hide grid lines
  showTooltip?: boolean   // Show/hide tooltips
  colors?: string[]       // Custom color palette
  stacked?: boolean       // Stack bars/areas
}
```

### PortletConfig

```tsx
interface PortletConfig {
  id: string
  title: string
  query: string           // JSON cube query
  chartType: ChartType
  chartConfig: ChartAxisConfig
  displayConfig?: ChartDisplayConfig
  w: number              // Grid width (1-12)
  h: number              // Grid height
  x: number              // Grid X position
  y: number              // Grid Y position
}
```

## Embedding a Dashboard

A host that owns the time range in its own top bar can compose the dashboard pieces and tune them with `features`:

```tsx
import {
  CubeProvider, DashboardProvider, DashboardFilterBar, DashboardGridSurface, DashboardModals
} from 'drizzle-cube/client'

<CubeProvider
  apiOptions={{ apiUrl: '/api/cube' }}
  features={{
    showDebug: false,        // no "Debug chart configuration" button in edit mode (default: true)
    dateRangeFilter: false,  // no "+ Date Range", date presets or date chips (default: true)
    desktopMinWidth: 1024,   // container width from which the grid is unscaled and editable (default: 1200)
    autoGranularity: true    // granularity follows the date range at query time (default: false)
  }}
>
  <DashboardProvider
    config={config}
    editable
    onSave={save}
    // The window the server applies; auto granularity uses it when a query has no dateRange
    dateRangeHint={{ from: range.from.toISOString(), to: range.to.toISOString() }}
  >
    <DashboardFilterBar />
    <DashboardGridSurface />
    <DashboardModals />
  </DashboardProvider>
</CubeProvider>
```

With `autoGranularity`, each time dimension that has a granularity gets one from the span of its range: up to 2 hours minute, 2 days hour, 60 days day, a year week, then month. The range is the query's own (including dashboard date filters), else `dateRangeHint`. The saved config is not changed, and `dateRangeHint` does not filter.

## Styling

Components use Tailwind CSS classes. To customize:

```css
/* Override default colors */
.analytics-portlet {
  @apply border-blue-200 bg-blue-50;
}

/* Custom chart colors */
.recharts-wrapper .recharts-cartesian-grid line {
  @apply stroke-gray-200;
}
```

## API Integration

The client expects a Cube.js compatible API with these endpoints:

- `POST /cubejs-api/v1/load` - Execute queries
- `GET /cubejs-api/v1/meta` - Get cube metadata
- `POST /cubejs-api/v1/events` - Receive usage events, when the server registers a sink

See `drizzle-cube/adapters/hono` for server implementation.

### Keeping a query current (`subscribe`)

As in Cube.js, a query can subscribe to updates. Both forms refetch every 10 seconds with
`x-cache-max-age: 10`, so the server answers from a cached result no older than that and viewers in one
security context share one execution. Subscriptions do not need `features.refresh`.

```tsx
import { useCubeQuery, createCubeClient } from 'drizzle-cube/client'

// In a component: refetches while mounted and not skipped
const { resultSet } = useCubeQuery(query, { subscribe: true })

// Outside React: the callback gets the initial load, then each refetch (or the error of a failed one)
const cubeApi = createCubeClient(token, { apiUrl: '/cubejs-api/v1' })
const { unsubscribe } = cubeApi.subscribe(query, null, (error, resultSet) => {
  if (error) console.error(error)
  else render(resultSet)
})
unsubscribe() // stops refetching; a result still in flight is dropped
```

The 10-second interval is raised by `features.refresh.minIntervalSeconds` for the hook and by the client
option `minSubscribeIntervalSeconds` for `cubeApi.subscribe`, when either is larger. `manualRefresh` stops
hook subscriptions.

## Usage events

When the server registers a usage-event sink, `/meta` lists a `usageEvents` field and dashboards send their events without further wiring. Give each dashboard your ID for it, and say how the viewer arrived:

```tsx
<CubeProvider
  apiOptions={{ apiUrl: '/cubejs-api/v1' }}
  // Optional: context for your sinks, such as your analytics session ID. The server marks it untrusted.
  usageEvents={{ getClientContext: () => ({ 'session.id': analytics.getSessionId() }) }}
>
  <AnalyticsDashboard
    key={dashboard.id}
    config={dashboard.config}
    dashboardId={dashboard.id}                 // without it, the dashboard sends no events
    entryType={redirected ? 'automatic' : 'navigated'}
  />
</CubeProvider>
```

Each visit sends one `dashboard.view` at the first usable result while the page is visible. View-mode filter changes send `dashboard.filter_change` once the filter settles, and exports send `portlet.export`. A custom chart that loads its own data or runs its own export reports through `ChartProps.onDataStateChange` and `ChartProps.onExported`. See [docs/usage-events.md](../../docs/usage-events.md) for the events, the server setup and the delivery rules.

## Requirements

- React 18+
- Tailwind CSS configured in your app
- Import `drizzle-cube/client/styles.css` in your app

## Dependencies

- `recharts` - Charts
- `react-grid-layout` - Grid layout
- Tailwind CSS - Styling

## TypeScript

Full TypeScript support included. All components and utilities are typed.