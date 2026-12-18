import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { aliasedTable, eq } from 'drizzle-orm'
import { defineCube } from '../src/server/cube-utils'
import { createTestDatabaseExecutor, createTestSemanticLayer, getTestSchema } from './helpers/test-database'
import { testSecurityContexts } from './helpers/enhanced-test-data'
import { getTestCubes } from './helpers/test-cubes'
import { QueryExecutor } from '../src/server/executor'
import { SemanticLayerCompiler } from '../src/server/compiler'
import { validateQueryAgainstCubes } from '../src/server/query-validator'
import type { QueryValidationReason } from '../src/server/query-validator'
import type { Cube, Filter, MeasureType, SemanticQuery } from '../src/server/types'
import { isTranslationKey } from '../src/i18n/runtime'

const SENT_VALUE = 'value-the-query-sent'

const query = (code: string) => `server.validation.query.${code}`
const filtered = (...filters: unknown[]): SemanticQuery => ({
  measures: ['Employees.count'],
  filters: filters as Filter[]
})
const merged = (...filters: Filter[]): SemanticQuery => ({
  measures: ['Productivity.recordCount', 'TimeEntries.totalHours'],
  dimensions: ['Employees.name'],
  filters
})
const flow = (filter: Filter): SemanticQuery => ({
  flow: {
    bindingKey: 'Productivity.employeeId',
    timeDimension: 'Productivity.date',
    eventDimension: 'Productivity.happinessLevel',
    startingStep: { name: 'Start', filter },
    stepsBefore: 0,
    stepsAfter: 1
  }
})

const named: Filter = { member: 'Employees.name', operator: 'equals', values: [SENT_VALUE] }
const counted: Filter = { member: 'Employees.count', operator: 'gt', values: [1] }

type Refused = [label: string, query: SemanticQuery, reasons: QueryValidationReason[]]

const REFUSED: Refused[] = [
  ['a filter with no values',
    filtered({ member: 'Employees.name', operator: 'in', values: [] }),
    [{ code: query('filterValuesRequired'), members: ['Employees.name'], operator: 'in' }]],
  ['a value the SQL layer does not compare against',
    filtered({ member: 'Employees.name', operator: 'in', values: [SENT_VALUE, ''] }),
    [{ code: query('filterValueNotComparable'), members: ['Employees.name'], operator: 'in' }]],
  ['more values than the operator reads',
    filtered({ member: 'Employees.salary', operator: 'gt', values: [1, 2] }),
    [{ code: query('filterValueCount'), members: ['Employees.salary'], operator: 'gt' }]],
  ['a date operator on a member that is not a time',
    filtered({ member: 'Employees.name', operator: 'beforeDate', values: ['2024-01-01'] }),
    [{ code: query('dateOperatorNeedsTimeDimension'), members: ['Employees.name'], operator: 'beforeDate' }]],
  ['a date that does not parse',
    filtered({ member: 'Employees.createdAt', operator: 'beforeDate', values: [SENT_VALUE] }),
    [{ code: query('invalidDateValue'), members: ['Employees.createdAt'], operator: 'beforeDate' }]],
  ['a dateRange beside an operator other than inDateRange',
    filtered({ member: 'Employees.createdAt', operator: 'beforeDate', values: ['2024-01-01'], dateRange: SENT_VALUE }),
    [{ code: query('dateRangeNeedsInDateRange'), members: ['Employees.createdAt'], operator: 'beforeDate' }]],
  ['an unknown operator',
    filtered({ member: 'Employees.name', operator: 'matches', values: [SENT_VALUE] }),
    [{ code: query('unknownFilterOperator'), members: ['Employees.name'], operator: 'matches' }]],
  ['inDateRange values that do not resolve',
    filtered({ member: 'Employees.createdAt', operator: 'inDateRange', values: [SENT_VALUE] }),
    [{ code: query('invalidInDateRangeValues'), members: ['Employees.createdAt'], operator: 'inDateRange' }]],
  ['a time dimension range that does not resolve',
    { measures: ['Employees.count'], timeDimensions: [{ dimension: 'Employees.createdAt', granularity: 'day', dateRange: SENT_VALUE }] },
    [{ code: query('invalidDateRange'), members: ['Employees.createdAt'] }]],
  ['and beside or in one filter',
    filtered({ and: [named], or: [named] }),
    [{ code: query('filterMixesShapes'), members: [] }]],
  ['a group that is not a list',
    filtered({ and: SENT_VALUE }),
    [{ code: query('filterGroupMustBeList'), members: [] }]],
  ['an or of a measure filter and a dimension filter',
    filtered({ or: [counted, named] }),
    [{ code: query('orMixesMeasuresAndDimensions'), members: ['Employees.count', 'Employees.name'] }]],
  ['a time member named with a granularity',
    { measures: ['Employees.count'], dimensions: ['Employees.createdAt.month'] },
    [{ code: query('memberPathHasGranularity'), members: ['Employees.createdAt.month'] }]],
  ['a time dimension named with a granularity',
    { measures: ['Employees.count'], timeDimensions: [{ dimension: 'Employees.createdAt.month', granularity: 'year' }] },
    [{ code: query('memberPathHasGranularity'), members: ['Employees.createdAt.month'] }]],
  ['a measure named with more than two parts',
    { measures: ['Employees.count.total'] },
    [{ code: query('memberPathTooLong'), members: ['Employees.count.total'] }]],
  ['a filter on a member named with more than two parts',
    filtered({ member: 'Employees.name.first', operator: 'equals', values: [SENT_VALUE] }),
    [{ code: query('memberPathTooLong'), members: ['Employees.name.first'] }]],
  ['a member named through a joined cube',
    { measures: ['Employees.count'], dimensions: ['Employees.Departments.name'] },
    [{ code: query('memberPathTooLong'), members: ['Employees.Departments.name'] }]],
  ['an unknown measure',
    { measures: ['Employees.nope'] },
    [{ code: query('measureNotFound'), members: ['Employees.nope'] }]],
  ['a filter on an unknown member',
    filtered({ member: 'Employees.nope', operator: 'equals', values: [SENT_VALUE] }),
    [{ code: query('filterFieldNotFound'), members: ['Employees.nope'] }]],
  ['a measure in an ungrouped query that needs aggregation',
    { ungrouped: true, measures: ['Employees.count'], dimensions: ['Employees.name'] },
    [{ code: query('ungroupedIncompatibleMeasureType'), members: ['Employees.count'] }]],
  ['a runningTotal measure',
    { measures: ['Employees.runningSalary'] },
    [{ code: query('runningTotalNotSupported'), members: ['Employees.runningSalary'] }]],
  ['a measure with a rollingWindow',
    { measures: ['Employees.rollingSalary'] },
    [{ code: query('rollingWindowNotSupported'), members: ['Employees.rollingSalary'] }]],
  ['a measure of a type drizzle-cube does not compute',
    { measures: ['Employees.mistypedSalary'] },
    [{ code: query('unknownMeasureType'), members: ['Employees.mistypedSalary'] }]],
  ['a flow starting step filter on a measure',
    flow({ member: 'Productivity.recordCount', operator: 'gt', values: [1] }),
    [{ code: query('stepFilterIsMeasure'), members: ['Productivity.recordCount'] }]],
  ['a flow starting step filter on another cube',
    flow(named),
    [{ code: query('stepFilterOnOtherCube'), members: ['Employees.name'] }]],
  ['a top-level filter beside a funnel, which reads only its steps\' filters',
    { funnel: { bindingKey: 'Employees.id', timeDimension: 'Employees.createdAt', steps: [
      { name: 'a', filter: { member: 'Employees.name', operator: 'set', values: [] } },
      { name: 'b', filter: { member: 'Employees.name', operator: 'set', values: [] } }
    ] }, filters: [named] } as unknown as SemanticQuery,
    [{ code: query('topLevelFiltersInAnalysisMode'), members: ['Employees.name'] }]],
  ['top-level measures beside a funnel, which reads only its steps',
    { funnel: { bindingKey: 'Employees.id', timeDimension: 'Employees.createdAt', steps: [
      { name: 'a', filter: { member: 'Employees.name', operator: 'set', values: [] } },
      { name: 'b', filter: { member: 'Employees.name', operator: 'set', values: [] } }
    ] }, measures: ['Employees.count'] },
    [{ code: query('keyIgnoredInAnalysisMode'), members: ['Employees.count'] }]],
  ['a query key the query does not define',
    { measures: ['Employees.count'], filter: [named] } as unknown as SemanticQuery,
    [{ code: query('unknownQueryKey'), members: [] }]],
  ['a time zone other than UTC',
    { measures: ['Employees.count'], timezone: 'America/New_York' } as unknown as SemanticQuery,
    [{ code: query('timeZoneNotSupported'), members: [] }]],
  ['a time zone that does not exist',
    { measures: ['Employees.count'], timezone: 'Not/AZone' } as unknown as SemanticQuery,
    [{ code: query('invalidTimeZone'), members: [] }]],
  ['a limit that is not a whole number of rows',
    { measures: ['Employees.count'], limit: -1 },
    [{ code: query('invalidRowCount'), members: [] }]],
  ['a time dimension without a date range beside a funnel, which reads only its steps',
    { funnel: { bindingKey: 'Employees.id', timeDimension: 'Employees.createdAt', steps: [
      { name: 'a', filter: { member: 'Employees.name', operator: 'set', values: [] } },
      { name: 'b', filter: { member: 'Employees.name', operator: 'set', values: [] } }
    ] }, timeDimensions: [{ dimension: 'Employees.createdAt', granularity: 'month' }] },
    [{ code: query('keyIgnoredInAnalysisMode'), members: ['Employees.createdAt'] }]],
  ['analysis members named with more than two parts',
    { funnel: { bindingKey: [{ cube: 'Employees', dimension: 'Employees.id.extra' }], timeDimension: 'Employees.createdAt.month', steps: [
      { name: 'a', filter: { member: 'Employees.name', operator: 'set', values: [] } },
      { name: 'b', filter: { member: 'Employees.name', operator: 'set', values: [] } }
    ] } } as unknown as SemanticQuery,
    [{ code: query('memberPathTooLong'), members: ['Employees.id.extra'] },
      { code: query('memberPathTooLong'), members: ['Employees.createdAt.month'] }]],
  ['a flow event dimension named with more than two parts',
    { flow: { ...flow({ member: 'Productivity.happinessLevel', operator: 'set', values: [] }).flow!, eventDimension: 'Productivity.happinessLevel.x' } },
    [{ code: query('memberPathTooLong'), members: ['Productivity.happinessLevel.x'] }]],
  ['a flow event dimension named with more than two parts beside an inactive funnel',
    { funnel: { bindingKey: 'Employees.id', timeDimension: 'Employees.createdAt', steps: [] },
      flow: { ...flow({ member: 'Productivity.happinessLevel', operator: 'set', values: [] }).flow!, eventDimension: 'Productivity.happinessLevel.x' } },
    [{ code: query('memberPathTooLong'), members: ['Productivity.happinessLevel.x'] }]],
  ['a retention breakdown named with more than two parts',
    { retention: { timeDimension: 'Employees.createdAt', bindingKey: 'Employees.id', dateRange: { start: '2024-01-01', end: '2024-12-31' },
      granularity: 'week', periods: 2, retentionType: 'classic', breakdownDimensions: ['Employees.name.first'] } } as unknown as SemanticQuery,
    [{ code: query('memberPathTooLong'), members: ['Employees.name.first'] }]],
  ['a filter on a cube outside a multi-fact merge',
    merged({ member: 'Departments.name', operator: 'equals', values: [SENT_VALUE] }),
    [{ code: 'server.errors.multiFactFilterOutsideMerge', members: ['Departments.name'] }]],
  ['an or group across cubes in a multi-fact merge',
    merged({ or: [{ member: 'Productivity.linesOfCode', operator: 'gte', values: [0] }, named] }),
    [{ code: 'server.errors.multiFactOrGroupAcrossCubes', members: ['Productivity.linesOfCode', 'Employees.name'] }]]
]

describe('Query validation reasons', () => {
  let executor: QueryExecutor
  let compiler: SemanticLayerCompiler
  let close: () => void
  let cubes: Map<string, Cube>

  beforeAll(async () => {
    const db = await createTestDatabaseExecutor()
    close = db.close
    executor = new QueryExecutor(db.executor)
    const { employees } = await getTestSchema()
    cubes = await getTestCubes()
    compiler = new SemanticLayerCompiler({ databaseExecutor: db.executor })
    for (const cube of cubes.values()) compiler.registerCube(cube)
    const base = cubes.get('Employees')!
    cubes.set('Employees', {
      ...base,
      measures: {
        ...base.measures,
        runningSalary: { name: 'runningSalary', type: 'runningTotal', sql: employees.salary },
        rollingSalary: { name: 'rollingSalary', type: 'sum', sql: employees.salary, rollingWindow: { trailing: '7 day' } },
        mistypedSalary: { name: 'mistypedSalary', type: 'summ' as unknown as MeasureType, sql: employees.salary }
      }
    })
  })

  afterAll(() => close())

  it.each(REFUSED)('should give %s its code, members and operator', (_label, refused, reasons) => {
    expect(validateQueryAgainstCubes(cubes, refused).reasons).toEqual(reasons)
  })

  it.each(REFUSED.filter(([, refused]) => !refused.flow && !refused.retention))('should build no SQL for %s', async (_label, refused, reasons) => {
    await expect(executor.generateMultiCubeSQL(cubes, refused, testSecurityContexts.org1)).rejects.toMatchObject({
      name: 'QueryValidationError',
      reasons
    })
  })

  const measureGroup = { and: [{ member: 'Productivity.recordCount', operator: 'gt' as const, values: [1] }] }
  it.each<[string, SemanticQuery]>([
    ['funnel', { funnel: { bindingKey: 'Productivity.employeeId', timeDimension: 'Productivity.date',
      steps: [{ name: 'First', filter: measureGroup }, { name: 'Second', filter: measureGroup }] } }],
    ['flow', flow(measureGroup)],
    ['retention', { retention: { bindingKey: 'Productivity.employeeId', timeDimension: 'Productivity.date',
      dateRange: { start: '2024-01-01', end: '2024-12-31' }, granularity: 'week', periods: 2,
      retentionType: 'classic', cohortFilters: measureGroup } }]
  ])('gives the same reason for a grouped measure filter in a %s step on every entry point', async (_mode, checked) => {
    const reasons = compiler.validateQuery(checked, testSecurityContexts.org1).reasons
    expect(reasons.length).toBeGreaterThan(0)
    for (const reason of reasons) {
      expect(reason).toEqual({ code: query('stepFilterIsMeasure'), members: ['Productivity.recordCount'] })
    }
    const context = testSecurityContexts.org1
    for (const run of [
      () => executor.generateSQL(cubes.get('Productivity')!, checked, context),
      () => executor.generateMultiCubeSQL(cubes, checked, context),
      () => executor.dryRunSQL(cubes, checked, context),
      () => executor.execute(cubes, checked, context)
    ]) {
      await expect(run()).rejects.toMatchObject({ reasons })
    }
  })

  it('should name the engine an array operator is refused on', () => {
    const refused = filtered({ member: 'Employees.tags', operator: 'arrayContains', values: [SENT_VALUE] })

    expect(validateQueryAgainstCubes(cubes, refused, 'sqlite').reasons).toEqual([
      { code: 'server.errors.arrayFilterOperatorUnsupported', members: ['Employees.tags'], operator: 'arrayContains' }
    ])
  })

  it('should give every error one reason whose code is a message key', () => {
    for (const [label, refused] of REFUSED) {
      const { errors, reasons } = validateQueryAgainstCubes(cubes, refused)

      expect(errors.length, label).toBeGreaterThan(0)
      expect(reasons, label).toHaveLength(errors.length)
      expect(reasons.filter(reason => !isTranslationKey(reason.code)), label).toEqual([])
    }
  })

  it('should keep the values a filter sent out of every reason', () => {
    const sent = REFUSED.filter(([, refused]) => JSON.stringify(refused).includes(SENT_VALUE))
    expect(sent.length).toBeGreaterThan(5)

    for (const [label, refused] of sent) {
      const { reasons } = validateQueryAgainstCubes(cubes, refused)

      expect(JSON.stringify(reasons), label).not.toContain(SENT_VALUE)
      expect(reasons.flatMap(reason => Object.keys(reason)).filter(key => !['code', 'members', 'operator'].includes(key)), label).toEqual([])
    }
  })

  it('should report several errors in the order of their messages', () => {
    const { errors, reasons } = validateQueryAgainstCubes(cubes, filtered(
      { member: 'Employees.name', operator: 'in', values: [] },
      { member: 'Employees.salary', operator: 'gt', values: [1, 2] }
    ))

    expect(errors).toHaveLength(2)
    expect(reasons.map(reason => reason.code)).toEqual([query('filterValuesRequired'), query('filterValueCount')])
  })

  it('should point a time member named with a granularity to timeDimensions', () => {
    const { errors } = validateQueryAgainstCubes(cubes, { measures: ['Employees.count'], dimensions: ['Employees.createdAt.month'] })

    expect(errors).toEqual([expect.stringContaining("timeDimensions: [{ dimension: 'Employees.createdAt', granularity: 'month' }]")])
  })

  it('should have no reasons for a query it accepts', () => {
    expect(validateQueryAgainstCubes(cubes, filtered(named))).toMatchObject({ isValid: true, errors: [], reasons: [] })
  })

  it('should check only the step filters of the analysis the query runs', () => {
    const funnel = {
      funnel: { bindingKey: 'Employees.id', timeDimension: 'Employees.createdAt', steps: [
        { name: 'a', filter: named },
        { name: 'b', filter: named }
      ] },
      // Without an event dimension, this flow is not the analysis the query runs.
      flow: { bindingKey: 'Productivity.employeeId', timeDimension: 'Productivity.date',
        startingStep: { name: 'Start', filter: counted }, stepsBefore: 0, stepsAfter: 1 }
    } as unknown as SemanticQuery

    expect(validateQueryAgainstCubes(cubes, funnel)).toMatchObject({ isValid: true, reasons: [] })
  })

  it('should leave issues to unknown members', () => {
    const { issues } = validateQueryAgainstCubes(cubes, {
      measures: ['Employees.nope'],
      filters: [{ member: 'Employees.name', operator: 'in', values: [] }]
    })

    expect(issues.map(issue => [issue.source, issue.member])).toEqual([['measure', 'Employees.nope']])
  })

  it.each<[string, SemanticQuery, string, (cubes: Map<string, Cube>) => Map<string, Cube>]>([
    ['two cubes with no join path between them', { measures: ['Employees.count'], dimensions: ['Departments.name'] },
      'server.errors.noJoinPath', all => new Map([...all].map(([name, cube]) => [name, { ...cube, joins: {} }]))],
    ['a funnel on a time dimension its cube lacks',
      { funnel: { bindingKey: 'Employees.id', timeDimension: 'Employees.nope', steps: [
        { name: 'a', filter: { member: 'Employees.name', operator: 'set', values: [] } },
        { name: 'b', filter: { member: 'Employees.name', operator: 'set', values: [] } }
      ] } } as unknown as SemanticQuery, 'server.errors.funnelValidationFailed', all => all],
    ['a flow on a time dimension its cube lacks',
      { flow: { ...flow({ member: 'Productivity.happinessLevel', operator: 'set', values: [] }).flow!, timeDimension: 'Productivity.nope' } },
      'server.errors.flowValidationFailed', all => all],
    ['a retention on a time dimension its cube lacks',
      { retention: { timeDimension: 'Employees.nope', bindingKey: 'Employees.id', dateRange: { start: '2024-01-01', end: '2024-12-31' },
        granularity: 'week', periods: 2, retentionType: 'classic' } } as unknown as SemanticQuery,
      'server.errors.retentionValidationFailed', all => all]
  ])('should give %s, which only execution sees, the reason of a refused query', async (_label, refused, code, adjust) => {
    await expect(executor.execute(adjust(cubes), refused, testSecurityContexts.org1)).rejects.toMatchObject({
      name: 'QueryValidationError',
      reasons: [{ code, members: [] }]
    })
  })

  it.each<[string, (refused: SemanticQuery) => Promise<unknown>]>([
    ['execute', refused => executor.execute(cubes, refused, testSecurityContexts.org1)],
    ['dryRunSQL', refused => executor.dryRunSQL(cubes, refused, testSecurityContexts.org1)],
    ['generateSQL', refused => executor.generateSQL(cubes.get('Employees')!, refused, testSecurityContexts.org1)],
    ['generateMultiCubeSQL', refused => executor.generateMultiCubeSQL(cubes, refused, testSecurityContexts.org1)]
  ])('should carry the reasons on the error %s throws', async (_label, run) => {
    const refused = filtered({ member: 'Employees.name', operator: 'in', values: [] })

    await expect(run(refused)).rejects.toMatchObject({
      name: 'QueryValidationError',
      reasons: [{ code: query('filterValuesRequired'), members: ['Employees.name'], operator: 'in' }]
    })
  })
})

describe('validateQuery of the semantic layer', () => {
  let semanticLayer: SemanticLayerCompiler
  let close: () => void

  beforeAll(async () => {
    const created = await createTestSemanticLayer()
    semanticLayer = created.semanticLayer
    close = created.close
    for (const cube of (await getTestCubes()).values()) {
      semanticLayer.registerCube(cube)
    }
  })

  afterAll(() => close())

  const validate = (checked: SemanticQuery) => semanticLayer.validateQuery(checked, testSecurityContexts.org1)

  it('checks a shared date dimension after splitting the comparison into periods', async () => {
    const { employees } = await getTestSchema()
    const joins: NonNullable<Cube['joins']> = {}
    const people = defineCube('People', {
      sql: ctx => ({ from: employees, where: eq(employees.organisationId, Number(ctx.securityContext.organisationId)) }),
      joins,
      dimensions: {
        id: { name: 'id', type: 'number', sql: employees.id, primaryKey: true },
        createdAt: { name: 'createdAt', type: 'time', sql: employees.createdAt }
      },
      measures: {}
    })
    // Each role has one row per person, so filtering by name selects the same person in both facts.
    for (const name of ['Contacts', 'Accounts', 'Assignments']) {
      const role = aliasedTable(employees, name.toLowerCase())
      const cube = defineCube(name, {
        sql: ctx => ({ from: role, where: eq(role.organisationId, Number(ctx.securityContext.organisationId)) }),
        joins: { People: { relationship: 'hasOne', targetCube: people, on: [{ source: role.id, target: employees.id }] } },
        dimensions: {
          id: { name: 'id', type: 'number', sql: role.id, primaryKey: true },
          name: { name: 'name', type: 'string', sql: role.name }
        },
        measures: { count: { name: 'count', type: 'countDistinct', sql: role.id } }
      })
      joins[name] = { relationship: 'hasOne', targetCube: cube, on: [{ source: employees.id, target: role.id }] }
      semanticLayer.registerCube(cube)
    }
    semanticLayer.registerCube(people)
    const measures = ['Contacts.count', 'Accounts.count']
    const filters: Filter[] = [{ member: 'Assignments.name', operator: 'equals', values: ['Sarah Johnson'] }]
    const dimension = 'People.createdAt'
    const ranges: [string, string][] = [['2022-01-01', '2022-12-31'], ['2023-01-01', '2023-12-31']]
    const compared = { measures, filters, timeDimensions: [{ dimension, compareDateRange: ranges }] }
    expect(validate(compared)).toMatchObject({ isValid: true, reasons: [] })
    const context = testSecurityContexts.org1
    const actual = await semanticLayer.execute(compared, context)
    expect(actual.data.map(row => [row.__periodIndex, row['Contacts.count'], row['Accounts.count']]))
      .toEqual([[0, 1, 1], [1, 0, 0]])
    expect(validate({ measures, filters, dimensions: [dimension] }).reasons)
      .toEqual([{ code: 'server.errors.multiFactFilterOutsideMerge', members: ['Assignments.name'] }])
  })

  it('returns a validation result for a negative limit', () => {
    // Refused before building SQL, which used to fail with only the dry-run reason
    expect(validate({ measures: ['Employees.count'], limit: -1 })).toMatchObject({ isValid: false,
      reasons: [{ code: 'server.validation.query.invalidRowCount' }] })
  })

  it('validates a filter-only time dimension on the same fact join as execution', async () => {
    const { employees } = await getTestSchema()
    const people = (await getTestCubes(['Employees'])).get('Employees')!
    for (const name of ['Profiles', 'Salaries']) {
      const source = aliasedTable(employees, name.toLowerCase())
      semanticLayer.registerCube(defineCube(name, {
        sql: ctx => ({ from: source, where: eq(source.organisationId, Number(ctx.securityContext.organisationId)) }),
        joins: { Employees: { relationship: 'belongsTo', targetCube: people,
          on: [{ source: source.id, target: employees.id }] } },
        dimensions: { id: { name: 'id', type: 'number', sql: source.id, primaryKey: true } },
        measures: { count: { name: 'count', type: 'countDistinct', sql: source.id } }
      }))
    }
    const q: SemanticQuery = { measures: ['Profiles.count', 'Salaries.count'],
      timeDimensions: [{ dimension: 'Employees.createdAt', dateRange: ['2020-01-01', '2025-12-31'] }],
      filters: [{ or: [{ member: 'Employees.name', operator: 'set', values: [] },
        { member: 'Profiles.id', operator: 'gt', values: [0] }] }] }
    expect(validate(q).isValid).toBe(true)
    expect((await semanticLayer.execute(q, testSecurityContexts.org1)).data).toHaveLength(1)
  })

  it.each<[string, SemanticQuery, QueryValidationReason]>([
    ['a funnel on a time dimension its cube lacks',
      { funnel: { bindingKey: 'Employees.id', timeDimension: 'Employees.nope', steps: [
        { name: 'a', filter: { member: 'Employees.name', operator: 'set', values: [] } },
        { name: 'b', filter: { member: 'Employees.name', operator: 'set', values: [] } }
      ] } } as unknown as SemanticQuery,
      { code: 'server.errors.funnelValidationFailed', members: [] }]
  ])('should refuse %s, as execute does', async (_label, refused, reason) => {
    const validation = validate(refused)
    let executed: unknown
    try {
      await semanticLayer.execute(refused, testSecurityContexts.org1)
    } catch (error) {
      executed = error
    }

    expect(validation).toMatchObject({ isValid: false, reasons: [reason] })
    expect(validation.errors).toHaveLength(1)
    expect(executed).toMatchObject({ name: 'QueryValidationError', reasons: [reason] })
  })

  it('should accept a query whose measure filter the plan applies', () => {
    expect(validate({
      measures: ['Employees.count'],
      dimensions: ['Employees.departmentId'],
      filters: [{ member: 'Employees.count', operator: 'gt', values: [1] }]
    })).toMatchObject({ isValid: true, errors: [], reasons: [] })
  })
})
