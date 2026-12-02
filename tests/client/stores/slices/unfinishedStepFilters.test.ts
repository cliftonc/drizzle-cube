import { describe, it, expect, beforeEach } from 'vitest'
import type { StoreApi } from 'zustand'
import {
  createAnalysisBuilderStore,
  type AnalysisBuilderStore,
} from '../../../../src/client/stores/analysisBuilderStore'
import type { Filter } from '../../../../src/client/types'

const finished: Filter = { member: 'Events.type', operator: 'equals', values: ['signup'] }
const draft: Filter = { member: 'Events.country', operator: 'equals', values: [] }

describe('unfinished step filters in the funnel, flow and retention previews', () => {
  let store: StoreApi<AnalysisBuilderStore>

  beforeEach(() => {
    localStorage.clear()
    store = createAnalysisBuilderStore({ disableLocalStorage: true })
  })

  it('leaves them out of funnel steps, inside groups too', () => {
    const state = store.getState()
    state.setAnalysisType('funnel')
    state.setFunnelCube('Events')
    state.setFunnelBindingKey({ dimension: 'Events.userId' })
    state.setFunnelTimeDimension('Events.timestamp')
    state.addFunnelStep()
    state.updateFunnelStep(0, { name: 'Signup', filters: [draft, { type: 'and', filters: [finished, draft] }] })
    state.addFunnelStep()
    state.updateFunnelStep(1, { name: 'Purchase', filters: [draft] })

    const query = store.getState().buildFunnelQueryFromSteps()

    expect(query?.funnel.steps[0].filter).toEqual([{ type: 'and', filters: [finished] }])
    expect(query?.funnel.steps[1].filter).toBeUndefined()
    expect(store.getState().funnelSteps[1].filters).toEqual([draft])
  })

  it('builds no flow query until a starting step filter is finished', () => {
    const state = store.getState()
    state.setAnalysisType('flow')
    state.setFlowBindingKey({ dimension: 'Events.userId' })
    state.setFlowTimeDimension('Events.timestamp')
    state.setEventDimension('Events.type')
    state.addStartingStepFilter(draft)

    expect(store.getState().buildFlowQuery()).toBeNull()

    store.getState().addStartingStepFilter(finished)

    expect(store.getState().buildFlowQuery()?.flow.startingStep.filter).toEqual(finished)
    expect(store.getState().startingStep.filters).toEqual([draft, finished])
  })

  it('leaves them out of retention cohort and activity filters', () => {
    const state = store.getState()
    state.setAnalysisType('retention')
    state.setRetentionBindingKey({ dimension: 'Events.userId' })
    state.setRetentionTimeDimension('Events.timestamp')
    state.setRetentionCohortFilters([draft, finished, finished])
    state.setRetentionActivityFilters([draft])

    const query = store.getState().buildRetentionQuery()

    expect(query?.retention.cohortFilters).toEqual([finished, finished])
    expect(query?.retention.activityFilters).toBeUndefined()
  })
})
