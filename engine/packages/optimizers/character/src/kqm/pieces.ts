import type {
  ArtifactSetKey,
  MainStatKey,
  SubstatKey,
} from '@genshin-optimizer/gi/consts'
import { allSubstatKeys } from '@genshin-optimizer/gi/consts'
import type { KqmStandard } from './standards.js'
import {
  KQM_FIXED_ROLLS,
  KQM_PIECE_CAP,
  KQM_ROLLS,
  kqmRollValue,
  kqmTier,
  subRoll,
} from './standards.js'

export interface KqmMains {
  sands: MainStatKey
  goblet: MainStatKey
  circlet: MainStatKey
  /**
   * With four 4★ pieces (a 4★ set's 4-piece bonus, or two 4★ 2-piece bonuses): the slot of the
   * one 5★ piece (default: the circlet). The flower and plume are 4★ first.
   */
  off?: 'sands' | 'goblet' | 'circlet'
}

/** Set piece counts: one set at 4, two at 2 (2+2), or none */
export type KqmSets = Partial<Record<ArtifactSetKey, number>>

/**
 * The rolls placed freely, per substat: in KQMS on top of the fixed 2 of each; in a tier every
 * roll the set has, its random lines' and upgrades' expected share included, a 4★ piece's counted
 * at 0.8 (so fractional)
 */
export type KqmRolls = Partial<Record<SubstatKey, number>>

/** A tier's piece (flower, plume, sands, goblet, circlet): its wanted lines and their upgrades */
export interface KqmPiece {
  lines: SubstatKey[]
  ups: KqmRolls
  /**
   * A finished piece's random rolls per substat, counted as the piece has them (a 4★ piece's at 1,
   * not 0.8): its random lines with their upgrades, whole but where too few stats take them
   */
  random?: KqmRolls
}

/**
 * A 5★ +20 main stat's value, per main stat (`getMainStatValue(key, 5, 20)`); and for builds with
 * 4★ sets, which sets those are and a 4★ +16 main stat's values
 */
export type KqmMainValues = Partial<Record<MainStatKey, number>> & {
  fourStarSets?: readonly string[]
  fourStarMains?: Partial<Record<MainStatKey, number>>
}

/** KQMS: a 4★ artifact's stats count 0.8 of a 5★ one's */
export const KQM_FOUR_STAR_SCALE = 0.8

/** KQMS: each 4★ artifact has 2 fewer distributed rolls */
export const KQM_FOUR_STAR_ROLLS_LESS = 2

export const OFF_SLOTS = ['sands', 'goblet', 'circlet'] as const

/** How many of a build's five artifacts are 4★: the pieces of its 4★ sets */
export function kqmFourStarPieces(
  sets: KqmSets,
  mainValues: KqmMainValues
): number {
  const four = mainValues.fourStarSets
  if (!four?.length) return 0
  let n = 0
  for (const [k, count] of Object.entries(sets))
    if (count && four.includes(k)) n += count
  return Math.min(4, n)
}

/**
 * KQMS for a build's artifact rarities: its substats' scale (the average of 1 a 5★ piece and 0.8
 * a 4★ one) and its distributed rolls (2 fewer a 4★ piece)
 */
export function kqmRarity(sets: KqmSets, mainValues: KqmMainValues) {
  const four = kqmFourStarPieces(sets, mainValues)
  return {
    four,
    subScale: (5 - four + KQM_FOUR_STAR_SCALE * four) / 5,
    rolls: Math.max(0, KQM_ROLLS - KQM_FOUR_STAR_ROLLS_LESS * four),
  }
}

/** Which of the five pieces are 4★: the flower and plume first, then all but the 5★ off-piece */
export const fourStarSlots = (four: number, mains: KqmMains) => {
  const off = mains.off ?? 'circlet'
  return [
    four >= 1,
    four >= 2,
    four >= 4 && off !== 'sands',
    four >= 4 && off !== 'goblet',
    four >= 4 && off !== 'circlet',
  ]
}

export const slotMains = (m: KqmMains): MainStatKey[] => [
  'hp',
  'atk',
  m.sands,
  m.goblet,
  m.circlet,
]

/**
 * How many free rolls a substat may get with these main stats: KQMS's 2 a piece; in a tier what a
 * piece can hold of one stat (its line and every upgrade)
 */
export function kqmRollCaps(
  mains: KqmMains,
  standard?: KqmStandard
): Record<SubstatKey, number> {
  const tier = kqmTier(standard)
  const perPiece = tier ? tier.pieceRolls - 3 : KQM_PIECE_CAP
  const caps = {} as Record<SubstatKey, number>
  for (const key of allSubstatKeys) caps[key] = 5 * perPiece
  for (const key of slotMains(mains)) {
    if (key in caps) caps[key as SubstatKey] -= perPiece
  }
  return caps
}

export function cappedRolls(
  rolls: KqmRolls,
  mains: KqmMains,
  standard?: KqmStandard
): KqmRolls {
  const caps = kqmRollCaps(mains, standard)
  const out: KqmRolls = {}
  for (const [k, n] of Object.entries(rolls) as [SubstatKey, number][])
    if (n > 0) out[k] = Math.min(n, caps[k])
  return out
}

/** A build's artifact stats, as the solver reads them (`dyn`: fractions for % stats) */
export function kqmStatValues(
  build: {
    sets: KqmSets
    mains: KqmMains
    rolls: KqmRolls
    standard?: KqmStandard
  },
  mainValues: KqmMainValues
): Record<string, number> {
  const values: Record<string, number> = {}
  const { four, subScale } = kqmRarity(build.sets, mainValues)
  if (kqmTier(build.standard))
    for (const k of allSubstatKeys)
      values[k] = (build.rolls[k] ?? 0) * kqmRollValue(k, build.standard)
  else
    for (const k of allSubstatKeys)
      values[k] =
        (KQM_FIXED_ROLLS + (build.rolls[k] ?? 0)) * subRoll(k) * subScale
  const slots = slotMains(build.mains)
  const slotIsFour = fourStarSlots(four, build.mains)
  slots.forEach((k, i) => {
    const main = slotIsFour[i]
      ? (mainValues.fourStarMains?.[k] ?? 0)
      : (mainValues[k] ?? 0)
    values[k] = (values[k] ?? 0) + main
  })
  for (const [k, n] of Object.entries(build.sets)) if (n) values[k] = n
  return values
}
