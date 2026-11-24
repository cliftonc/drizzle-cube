import { afterEach, describe, it, expect } from 'vitest'
import {
  enhancedDepartments,
  enhancedEmployees,
  generateComprehensiveProductivityData,
  generateComprehensiveTimeEntriesData
} from '../helpers/enhanced-test-data'

const departments = enhancedDepartments.map((department, index) => ({ ...department, id: index + 1 }))
const employees = enhancedEmployees.map((employee, index) => ({ ...employee, id: index + 1 }))

type Generate = (employeeRows: typeof employees, departmentRows: typeof departments) => unknown[]

const generators: Array<[string, Generate]> = [
  ['productivity', (employeeRows) => generateComprehensiveProductivityData(employeeRows)],
  ['time entry', (employeeRows, departmentRows) => generateComprehensiveTimeEntriesData(employeeRows, departmentRows)]
]

const originalEnv = { TEST_DATA_SEED: process.env.TEST_DATA_SEED, TZ: process.env.TZ }

function generateWith(generate: Generate, env: Partial<typeof originalEnv>) {
  Object.assign(process.env, env)
  return generate(employees, departments)
}

function restoreEnv() {
  for (const [name, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
}

function timezoneOffsetIn(timezone: string) {
  process.env.TZ = timezone
  return new Date('2024-01-01T00:00:00Z').getTimezoneOffset()
}

const timezoneCanChange = timezoneOffsetIn('America/Los_Angeles') !== timezoneOffsetIn('UTC')
restoreEnv()

afterEach(restoreEnv)

describe('Generated test data', () => {
  it.each(generators)('should generate the same %s rows for the same TEST_DATA_SEED', (_name, generate) => {
    expect(generateWith(generate, { TEST_DATA_SEED: '2' })).toEqual(generateWith(generate, { TEST_DATA_SEED: '2' }))
    expect(generateWith(generate, { TEST_DATA_SEED: '2' })).not.toEqual(generateWith(generate, { TEST_DATA_SEED: '3' }))
  })

  it.skipIf(!timezoneCanChange).each(generators)('should generate the same %s rows in every host timezone', (_name, generate) => {
    expect(generateWith(generate, { TZ: 'America/Los_Angeles' })).toEqual(generateWith(generate, { TZ: 'UTC' }))
  })

  it.each(generators)('should generate the same %s rows whatever order the inserted rows come back in', (_name, generate) => {
    expect(generate([...employees].reverse(), [...departments].reverse())).toEqual(generate(employees, departments))
  })
})
