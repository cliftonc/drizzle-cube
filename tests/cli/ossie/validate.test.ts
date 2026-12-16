import { describe, expect, it } from 'vitest'
import { parseOssieModel } from '../../../src/server/ossie/validate'
import { parseFixtureYaml } from './helpers'

describe('parseOssieModel', () => {
  it.each(['tpcds.ossie.yaml', 'flights.ossie.yaml', 'fixture-cubes.ossie.yaml'])('accepts %s', (name) => {
    const result = parseOssieModel(parseFixtureYaml(name))
    expect(result.ok ? [] : result.errors).toEqual([])
  })

  it('refuses the legacy semantic_model wrapper', () => {
    const result = parseOssieModel({ semantic_model: [{ name: 'x' }] })
    expect(result.ok).toBe(false)
    expect(result.ok ? '' : result.errors.join()).toContain('legacy')
  })

  it('reports every problem with its path', () => {
    const result = parseOssieModel({
      version: '0.3.0.dev0',
      name: 'm',
      datasets: [{ name: 'd', source: 't', fields: [{ name: 'f', expression: {}, datatype: 'Money' }] }],
      relationships: [{ name: 'r', from: 'd', to: 'd', from_columns: ['a'], to_columns: [] }]
    })
    expect(result.ok).toBe(false)
    const errors = result.ok ? [] : result.errors
    expect(errors).toEqual(expect.arrayContaining([
      expect.stringContaining('datasets[0].fields[0].expression'),
      expect.stringContaining('datasets[0].fields[0].datatype'),
      expect.stringContaining('relationships[0]')
    ]))
  })

  it('requires a non-empty datasets array', () => {
    const result = parseOssieModel({ version: '0.3.0.dev0', name: 'm', datasets: [] })
    expect(result.ok ? [] : result.errors).toEqual(['datasets: must be a non-empty array'])
  })

  it('accepts a primary key written as a single string', () => {
    const result = parseOssieModel({ version: '0.3.0.dev0', name: 'm', datasets: [{ name: 'd', source: 't', primary_key: 'id' }] })
    expect(result.ok && result.model.datasets[0]?.primary_key).toEqual(['id'])
  })
})
