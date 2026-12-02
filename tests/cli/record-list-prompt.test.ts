import { describe, expect, it } from 'vitest'
import { buildSystemPrompt } from '../../src/server/prompts/single-step-prompt.js'
import { buildStep2Prompt } from '../../src/server/prompts/step2-complete-prompt.js'

describe('Record lists in AI query generation', () => {
  const request = 'List every employee with their name and title.'
  const prompts = [
    ['without filter values', buildSystemPrompt('{}', request)],
    ['with filter values', buildStep2Prompt('{}', request, { 'Employees.title': ['Analyst'] })]
  ]

  it.each(prompts)('should show how to preserve rows without adding an ID %s', (_path, prompt) => {
    expect(prompt).toContain('{"dimensions":["Employees.name","Employees.title"],"ungrouped":true}')
  })

  it.each(prompts)('should keep date-only constraints out of the selected fields %s', (_path, prompt) => {
    expect(prompt).toContain('Put date constraints that only filter rows in "filters": "inDateRange" for a range, "beforeDate" or "afterDate" for a one-sided limit.')
  })
})
