import type { CharacterKey } from '@genshin-optimizer/gi/consts'
import { kitModels } from './kits'
import { stratifiedRandoms } from './random'
import { isSacrificialWeapon, sacrificialPassive } from './sacrificial'
import { simulateRotation } from './simulate'
import type { SimulationResult } from './simulationTypes'
import type { KitModel, SimGear } from './types'

/**
 * The samples a team's rotation is played with: the most any member's kit needs
 * (`KitModel.sampled`: true is 64, a number its own), at most `requested`. A sample is a whole
 * play of the rotation, so a kit whose randomness is small (Citlali's 30-frame delay) asks for few.
 */
export function rotationSamples(
  members: readonly CharacterKey[],
  kits: Partial<Record<CharacterKey, KitModel>> = kitModels,
  requested?: number,
  gear?: Partial<Record<CharacterKey, SimGear>>,
  constellations: Partial<Record<CharacterKey, number>> = {}
) {
  const need = Math.max(
    members.some((member) => isSacrificialWeapon(gear?.[member]?.weapon))
      ? 16
      : 1,
    ...members.map((m) => {
      const own = kits[m]?.sampled
      const sampled =
        typeof own === 'function' ? own(constellations[m] ?? 0) : own
      return sampled === true ? 64 : typeof sampled === 'number' ? sampled : 1
    })
  )
  return requested === undefined ? need : Math.max(1, Math.min(requested, need))
}

type RotationSampleOptions = Parameters<typeof simulateRotation>[0] & {
  /** Only for pure calculations and callers that treat sample results as immutable. */
  reuseResetSamples?: boolean
}

type RotationSample = NonNullable<SimulationResult['samples']>[number]

/** Sample whole timelines so random extra hits retain their own aura and buff history. */
export function simulateRotationSamples(
  options: RotationSampleOptions,
  count = rotationSamples(
    options.members,
    options.kits ?? kitModels,
    undefined,
    options.sacrificial === false ? undefined : options.gear,
    options.constellations
  ),
  seed = 0x4b514d
): SimulationResult {
  const samples = [...rotationSampleRuns(options, count, seed)]
  return count === 1 ? samples[0].result : summarizeSamples(samples)
}

/** The editor can paint and take new input between whole samples. */
export async function simulateRotationSamplesAsync(
  options: RotationSampleOptions,
  count: number,
  isCancelled: () => boolean
) {
  const samples: RotationSample[] = []
  let frame = performance.now()
  for (const sample of rotationSampleRuns(options, count, 0x4b514d)) {
    samples.push(sample)
    if (samples.length < count && performance.now() - frame >= 10) {
      await new Promise((resolve) => setTimeout(resolve, 0))
      if (isCancelled()) return undefined
      frame = performance.now()
    }
  }
  return count === 1 ? samples[0].result : summarizeSamples(samples)
}

function* rotationSampleRuns(
  options: RotationSampleOptions,
  count: number,
  seed: number
): Generator<RotationSample> {
  if (!Number.isInteger(count) || count < 1 || count > 1024)
    throw new Error('Rotation samples must be an integer between 1 and 1024')
  if (count === 1) {
    yield { probability: 1, result: simulateRotation(options) }
    return
  }
  if (options.reactions || options.random || options.sacrificialRandom)
    throw new Error(
      'Sampled rotations require independent reaction and random state'
    )
  const randoms = stratifiedRandoms(count, seed)
  // Changing a weapon should not also change the random draws of the member's kit.
  const sacrificialRolls =
    options.sacrificial !== false &&
    options.members.some((m) => isSacrificialWeapon(options.gear?.[m]?.weapon))
      ? stratifiedRandoms(count, seed ^ 0x6a932e71)
      : []
  const reuse =
    options.reuseResetSamples && sacrificialRolls.length
      ? resetSampleCache(options)
      : undefined
  for (const [i, random] of randoms.entries()) {
    const sacrificialRandom = sacrificialRolls[i]
    const result = reuse
      ? reuse(random, sacrificialRandom)
      : simulateRotation({ ...options, random, sacrificialRandom })
    yield { probability: 1 / count, result }
  }
}

interface ResetBranch {
  success?: ResetBranch
  failure?: ResetBranch
  result?: SimulationResult
}

// KQM reads samples immutably. With one reset chance each draw matters only as success or failure.
function resetSampleCache(options: RotationSampleOptions) {
  const chances = new Set(
    options.members.flatMap((key) => {
      const gear = options.gear?.[key]
      return isSacrificialWeapon(gear?.weapon)
        ? [sacrificialPassive(gear?.refinement).chance]
        : []
    })
  )
  if (chances.size !== 1 || options.normalStrings || options.auraTrace)
    return undefined
  const [chance] = chances
  const root: ResetBranch = {}
  return (random: () => number, reset: () => number) => {
    let branch = root
    const draws: number[] = []
    while (!branch.result && (branch.success || branch.failure)) {
      const draw = reset()
      draws.push(draw)
      const next = draw < chance ? branch.success : branch.failure
      if (!next) break
      branch = next
    }
    if (branch.result) return branch.result

    // Replay the inspected prefix on a miss. A kit draw makes this path ineligible for reuse.
    branch = root
    let index = 0
    let deterministic = true
    const result = simulateRotation({
      ...options,
      random: () => {
        deterministic = false
        return random()
      },
      sacrificialRandom: () => {
        const draw = draws[index++] ?? reset()
        const outcome = draw < chance ? 'success' : 'failure'
        branch[outcome] ??= {}
        branch = branch[outcome]
        return draw
      },
    })
    if (deterministic) branch.result = result
    return result
  }
}

/** Samples as one result: the first's play, the samples' average time and waits, all their notes */
export function summarizeSamples(samples: RotationSample[]): SimulationResult {
  const unique = (key: 'notes' | 'warnings') => [
    ...new Set(samples.flatMap(({ result }) => result[key])),
  ]
  // (a whole play's failures index one sample's warnings: `keptRotations` cuts each sample)
  const { failedAt: _, ...first } = samples[0].result
  return {
    ...first,
    samples,
    frames: samples.reduce(
      (sum, s) => sum + s.probability * s.result.frames,
      0
    ),
    notes: [...unique('notes'), `${samples.length} seeded rotation samples.`],
    warnings: unique('warnings'),
    stalls: samples.reduce<Record<string, number>>((out, s) => {
      for (const [label, frames] of Object.entries(s.result.stalls ?? {}))
        out[label] = (out[label] ?? 0) + s.probability * frames
      return out
    }, {}),
    unsupported: [
      ...new Set(samples.flatMap(({ result }) => result.unsupported)),
    ],
  }
}
