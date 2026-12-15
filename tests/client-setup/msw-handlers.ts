import { http, HttpResponse } from 'msw'

// Default mock metadata matching the structure from CubeProvider
export const mockMeta = {
  cubes: [
    {
      name: 'Employees',
      title: 'Employees',
      measures: [
        { name: 'Employees.count', type: 'number', title: 'Count', aggType: 'count' },
        { name: 'Employees.totalSalary', type: 'number', title: 'Total Salary', aggType: 'sum' },
        { name: 'Employees.avgSalary', type: 'number', title: 'Average Salary', aggType: 'avg' }
      ],
      dimensions: [
        { name: 'Employees.id', type: 'number', title: 'ID' },
        { name: 'Employees.name', type: 'string', title: 'Name' },
        { name: 'Employees.email', type: 'string', title: 'Email' },
        { name: 'Employees.departmentId', type: 'number', title: 'Department ID' },
        { name: 'Employees.createdAt', type: 'time', title: 'Created At' }
      ]
    },
    {
      name: 'Departments',
      title: 'Departments',
      measures: [
        { name: 'Departments.count', type: 'number', title: 'Count', aggType: 'count' },
        { name: 'Departments.totalBudget', type: 'number', title: 'Total Budget', aggType: 'sum' }
      ],
      dimensions: [
        { name: 'Departments.id', type: 'number', title: 'ID' },
        { name: 'Departments.name', type: 'string', title: 'Name' }
      ]
    }
  ]
}

// Default mock data for query responses
export const mockQueryData = [
  { 'Employees.count': 10, 'Employees.name': 'John Doe' },
  { 'Employees.count': 5, 'Employees.name': 'Jane Smith' }
]

// Helper to create mock annotation from query
function createAnnotation(query: { measures?: string[]; dimensions?: string[]; timeDimensions?: Array<{ dimension: string }> }) {
  const measures: Record<string, { title: string; type: string }> = {}
  const dimensions: Record<string, { title: string; type: string }> = {}
  const timeDimensions: Record<string, { title: string; type: string }> = {}

  query.measures?.forEach(m => {
    const name = m.split('.').pop() || m
    measures[m] = { title: name.charAt(0).toUpperCase() + name.slice(1), type: 'number' }
  })

  query.dimensions?.forEach(d => {
    const name = d.split('.').pop() || d
    dimensions[d] = { title: name.charAt(0).toUpperCase() + name.slice(1), type: 'string' }
  })

  query.timeDimensions?.forEach(td => {
    const name = td.dimension.split('.').pop() || td.dimension
    timeDimensions[td.dimension] = { title: name.charAt(0).toUpperCase() + name.slice(1), type: 'time' }
  })

  return { measures, dimensions, timeDimensions }
}

export const handlers = [
  // GET /meta - Cube metadata
  http.get('*/cubejs-api/v1/meta', () => {
    return HttpResponse.json(mockMeta)
  }),

  // GET /load - Execute query (query in URL params)
  http.get('*/cubejs-api/v1/load', ({ request }) => {
    const url = new URL(request.url)
    const queryParam = url.searchParams.get('query')
    const query = queryParam ? JSON.parse(queryParam) : {}

    return HttpResponse.json({
      data: mockQueryData,
      annotation: createAnnotation(query as { measures?: string[]; dimensions?: string[] }),
      query: query,
      requestId: `test-request-${Date.now()}`
    })
  }),

  // POST /load - Execute query (query in body)
  http.post('*/cubejs-api/v1/load', async ({ request }) => {
    const body = await request.json() as { query?: Record<string, unknown> }
    const query = body.query || body

    return HttpResponse.json({
      data: mockQueryData,
      annotation: createAnnotation(query as { measures?: string[]; dimensions?: string[] }),
      query: query,
      requestId: `test-request-${Date.now()}`
    })
  }),

  // POST /batch - Batch query execution (used by BatchCoordinator)
  http.post('*/cubejs-api/v1/batch', async ({ request }) => {
    const body = await request.json() as { queries: Array<Record<string, unknown>> }
    const queries = body.queries || []

    // Return results for each query in the batch
    const results = queries.map((query) => ({
      data: mockQueryData,
      annotation: createAnnotation(query as { measures?: string[]; dimensions?: string[] }),
      query: query,
      requestId: `test-request-${Date.now()}`
    }))

    return HttpResponse.json({ results })
  }),

  // POST /sql - Dry run (SQL preview)
  http.post('*/cubejs-api/v1/sql', async ({ request }) => {
    const body = await request.json() as { query?: Record<string, unknown> }
    const query = body.query || body

    return HttpResponse.json({
      sql: {
        sql: 'SELECT "employees"."id", COUNT(*) FROM "employees" GROUP BY 1',
        params: []
      },
      query: query
    })
  }),

  // POST /events - Usage events. The default meta reports no usage-event sink,
  // so the default server answers like one without a sink.
  http.post('*/cubejs-api/v1/events', () => {
    return HttpResponse.json({ error: 'Usage events are not enabled on this server' }, { status: 404 })
  })
]

/** `/meta`'s usage-event field, as a server with a usage-event sink reports it. */
export const mockUsageEventsMeta = {
  events: { 'dashboard.view': [1], 'dashboard.filter_change': [1], 'portlet.export': [1] }
}

/** One `POST /events` request as the server received it. */
export interface RecordedUsageEventRequest {
  authorization: string | null
  events: Array<Record<string, unknown>>
}

/**
 * Records every `POST /events` request. Each request is answered with the next
 * entry of `responses`, and the last entry repeats: a status code, or
 * `'network-error'` for a request that gets no answer.
 */
export function createUsageEventsHandler(responses: Array<number | 'network-error'> = [202]) {
  const requests: RecordedUsageEventRequest[] = []
  const handler = http.post('*/cubejs-api/v1/events', async ({ request }) => {
    const body = await request.json() as { events: Array<Record<string, unknown>> }
    requests.push({ authorization: request.headers.get('authorization'), events: body.events })
    const response = responses[Math.min(requests.length, responses.length) - 1]
    if (response === 'network-error') return HttpResponse.error()
    if (response < 300) return HttpResponse.json({ accepted: body.events.length }, { status: response })
    return HttpResponse.json({ error: `Refused with ${response}` }, { status: response })
  })
  return { handler, requests }
}

// Helper to create custom response handlers for specific test scenarios
export function createLoadHandler(data: unknown[], annotation?: Record<string, unknown>) {
  // Return array of handlers for both GET and POST
  return [
    http.get('*/cubejs-api/v1/load', ({ request }) => {
      const url = new URL(request.url)
      const queryParam = url.searchParams.get('query')
      const query = queryParam ? JSON.parse(queryParam) : {}

      return HttpResponse.json({
        data,
        annotation: annotation || createAnnotation(query as { measures?: string[]; dimensions?: string[] }),
        query: query,
        requestId: `test-request-${Date.now()}`
      })
    }),
    http.post('*/cubejs-api/v1/load', async ({ request }) => {
      const body = await request.json() as { query?: Record<string, unknown> }
      const query = body.query || body

      return HttpResponse.json({
        data,
        annotation: annotation || createAnnotation(query as { measures?: string[]; dimensions?: string[] }),
        query: query,
        requestId: `test-request-${Date.now()}`
      })
    })
  ]
}

export function createErrorHandler(statusCode: number, errorMessage: string) {
  // Return array of handlers for both GET and POST
  return [
    http.get('*/cubejs-api/v1/load', () => {
      return HttpResponse.json(
        { error: errorMessage },
        { status: statusCode }
      )
    }),
    http.post('*/cubejs-api/v1/load', () => {
      return HttpResponse.json(
        { error: errorMessage },
        { status: statusCode }
      )
    })
  ]
}

export function createMetaHandler(meta: typeof mockMeta) {
  return http.get('*/cubejs-api/v1/meta', () => {
    return HttpResponse.json(meta)
  })
}

/**
 * Answers `/meta` with `body` only once `release()` is called, so a test can act
 * while metadata is still loading.
 */
export function createHeldMetaHandler(body: object) {
  let markStarted = () => {}
  const started = new Promise<void>(resolve => { markStarted = resolve })
  let release = () => {}
  const released = new Promise<void>(resolve => { release = resolve })
  const handler = http.get('*/cubejs-api/v1/meta', async () => {
    markStarted()
    await released
    return HttpResponse.json(body)
  })
  return { handler, started, release }
}
