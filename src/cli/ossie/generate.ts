import { readFile } from 'node:fs/promises'
import { parse as parseYaml } from 'yaml'
import { parseOssieModel } from '../../server/ossie/validate.js'
import type { OssieModel } from '../../server/ossie/types.js'
import { writeGeneratedOutput } from '../dbt/write-output.js'
import type { GenerationResult } from '../dbt/types.js'
import { emitOssieFiles, OSSIE_GENERATED_HEADER } from './emit.js'
import { normalizeOssieModel } from './normalize.js'
import type { OssieImportOptions } from './types.js'

/** Parse Ossie YAML or JSON text (JSON is valid YAML) and validate it. */
export function readOssieDocument(text: string, label: string): OssieModel {
  let parsed: unknown
  try {
    parsed = parseYaml(text)
  } catch (error) {
    throw new Error(`${label} is not valid YAML or JSON: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
  }
  const result = parseOssieModel(parsed)
  if (!result.ok) throw new Error(`${label} is not a valid Ossie semantic model:\n  ${result.errors.join('\n  ')}`)
  return result.model
}

export async function generateFromOssie(options: OssieImportOptions): Promise<GenerationResult> {
  const model = readOssieDocument(await readFile(options.inputPath, 'utf8'), options.inputPath)
  const normalized = normalizeOssieModel(model, { security: options.security })
  const files = emitOssieFiles(normalized.cubes)
  const writeResult = await writeGeneratedOutput(files, {
    outDir: options.outDir,
    dryRun: options.dryRun,
    check: options.check,
    force: options.force,
    header: OSSIE_GENERATED_HEADER,
    label: 'ossie import'
  })
  return { files, writeResult, warnings: normalized.warnings.concat(writeResult.warnings) }
}
