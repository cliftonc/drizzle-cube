import { describe, expect, it } from 'vitest'
import { exportOssieModel } from '../../../src/server/ossie/export'
import type { Cube } from '../../../src/server/types/cube'
import { readOssieDocument } from '../../../src/cli/ossie/generate'
import { namedElements, readFixture, schemaErrors } from './helpers'

async function generatedCubes(name: string): Promise<Cube[]> {
  const module: { allCubes: Cube[] } = await import(`../../fixtures/ossie/${name}/expected/index.ts`)
  return module.allCubes
}

describe('Ossie round trips (import → generated TypeScript → export)', () => {
  it.each([
    ['tpcds', ['cumulative_sales', 'brand_rank_in_store', 'monthly_sales_change']],
    ['flights', []],
    ['renamed-fields', []]
  ])('%s keeps every named element except the window metrics import skips', async (name, skipped) => {
    const original = readOssieDocument(readFixture(`${name}.ossie.yaml`), name)
    const { model } = exportOssieModel(await generatedCubes(name), { name: original.name, engine: 'postgres' })
    expect(schemaErrors(model)).toEqual([])
    const expected = namedElements(original)
    expected.metrics = expected.metrics.filter((metric) => !skipped.includes(metric))
    expect(namedElements(model)).toEqual(expected)
    expect(model.datasets.map((dataset) => dataset.source)).toEqual(original.datasets.map((dataset) => dataset.source))
  })

  it('references computed fields by name instead of inlining their SQL', async () => {
    const { model } = exportOssieModel(await generatedCubes('renamed-fields'), { name: 'renamed_fields', engine: 'postgres' })
    const revenue = model.metrics?.find((metric) => metric.name === 'total_revenue')
    expect(revenue?.expression.sql).toBe('SUM(orders.total_usd)')
    // total_cents is only a source column of total_usd: it must not surface as a field.
    expect(model.datasets.flatMap((dataset) => (dataset.fields ?? []).map((field) => field.name))).not.toContain('total_cents')
  })

  it('reaches a fixed point: exporting the imported fixture cubes reproduces the document', async () => {
    const original = readOssieDocument(readFixture('fixture-cubes.ossie.yaml'), 'fixture-cubes')
    const { model } = exportOssieModel(await generatedCubes('fixture-cubes'), { name: original.name, engine: 'postgres', securityContext: { organisationId: 1 } })
    expect(model).toEqual(original)
  })
})
