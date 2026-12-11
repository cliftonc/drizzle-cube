import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { pgTable, text } from 'drizzle-orm/pg-core'
import { describe, expect, it } from 'vitest'
import { stringify as stringifyYaml } from 'yaml'
import { loadCubes } from '../../../src/cli/commands/ossie'
import { generateFromOssie, readOssieDocument } from '../../../src/cli/ossie/generate'
import { buildDimensionMetadata } from '../../../src/server/compiler-metadata'
import { defineCube } from '../../../src/server/cube-utils'
import { exportOssieModel } from '../../../src/server/ossie/export'
import { DRIZZLE_CUBE_VENDOR } from '../../../src/server/ossie/types'
import { findExtension } from '../../../src/server/ossie/validate'
import type { Cube } from '../../../src/server/types/cube'
import { namedElements, readFixture, schemaErrors } from './helpers'

async function generatedCubes(name: string): Promise<Cube[]> {
  const module: { allCubes: Cube[] } = await import(`../../fixtures/ossie/${name}/expected/index.ts`)
  return module.allCubes
}

describe('Ossie round trips (import → generated TypeScript → export)', () => {
  it('restores PREvents.eventType categories as cube defaults and preserves custom metadata', async () => {
    const prEvents = pgTable('pr_events', {
      eventType: text('event_type'),
      organisationId: text('organisation_id').notNull()
    })
    const categories = {
      created: { label: 'Created', color: '#2563eb' },
      changes_requested: { label: 'Changes requested', color: { paletteIndex: 3, fallback: '#b45309' } },
      ['__proto__']: { label: 'Special event' }
    }
    const hiddenCategories = { hidden: { label: 'Hidden event' } }
    const meta = { categories: ['application tag'] }
    const cube = defineCube('PREvents', {
      sql: ({ securityContext }) => {
        const { organisationId } = securityContext
        if (typeof organisationId !== 'string') throw new Error('Missing organisationId')
        return { from: prEvents, where: eq(prEvents.organisationId, organisationId) }
      },
      dimensions: {
        eventType: { name: 'eventType', type: 'string', sql: prEvents.eventType, categories, meta },
        hiddenEventType: { name: 'hiddenEventType', type: 'string', sql: prEvents.eventType, shown: false, categories: hiddenCategories }
      },
      measures: {}
    })
    const options = { name: 'pr_events', engine: 'postgres' as const }
    const { model } = exportOssieModel([cube], options)
    expect(schemaErrors(model)).toEqual([])
    const field = model.datasets[0].fields?.find(field => field.name === 'eventType')
    expect(findExtension(field?.nonportable_extensions, DRIZZLE_CUBE_VENDOR)).toMatchObject({ categories, meta })

    const dir = await mkdtemp(join(process.cwd(), '.ossie-roundtrip-'))
    try {
      const inputPath = join(dir, 'pr-events.ossie.yaml')
      const outDir = join(dir, 'generated')
      await writeFile(inputPath, stringifyYaml(model))
      await generateFromOssie({
        inputPath, outDir, dialect: 'postgres', security: { kind: 'none' }, dryRun: false, check: false, force: false
      })
      const [regenerated] = await loadCubes(join(outDir, 'index.ts'), undefined, undefined)
      expect(regenerated.dimensions.eventType.categories).toEqual(categories)
      expect(regenerated.dimensions.eventType.meta?.categories).toEqual(meta.categories)
      expect(regenerated.dimensions.hiddenEventType).toMatchObject({ shown: false, categories: hiddenCategories })
      expect(buildDimensionMetadata(regenerated).find(field => field.name === 'PREvents.eventType')?.meta?.categories).toEqual(categories)

      const { model: reexported } = exportOssieModel([regenerated], options)
      const reexportedField = reexported.datasets[0].fields?.find(field => field.name === 'eventType')
      expect(findExtension(reexportedField?.nonportable_extensions, DRIZZLE_CUBE_VENDOR)).toMatchObject({ categories, meta })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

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
