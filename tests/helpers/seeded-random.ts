type RandomSource = () => number

const DEFAULT_TEST_DATA_SEED = 1

function mulberry32(seed: number): RandomSource {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function getTestDataSeed(): number {
  const raw = process.env.TEST_DATA_SEED
  if (raw === undefined || raw === '') return DEFAULT_TEST_DATA_SEED
  const seed = Number(raw)
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) {
    throw new Error(`TEST_DATA_SEED must be an integer from 0 to 4294967295, got "${raw}"`)
  }
  return seed
}

const STREAM_OFFSETS = { productivity: 0, timeEntries: 1 } as const

export function createTestDataRandom(stream: keyof typeof STREAM_OFFSETS): RandomSource {
  return mulberry32(getTestDataSeed() + STREAM_OFFSETS[stream])
}
