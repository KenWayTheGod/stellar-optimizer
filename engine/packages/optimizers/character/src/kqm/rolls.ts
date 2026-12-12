import type { SubstatKey } from '@genshin-optimizer/gi/consts'
import { allSubstatKeys } from '@genshin-optimizer/gi/consts'
import { solveKqmsExact } from './exactKqms.js'
import { solveTierExact } from './exactTier.js'
import { finishScreen, kqmsAllocator, screenRolls } from './kqmsAllocator.js'
import { ownLayout, packOwnRolls } from './ownRolls.js'
import type {
  KqmMains,
  KqmMainValues,
  KqmPiece,
  KqmRolls,
  KqmSets,
} from './pieces.js'
import { kqmRarity, kqmStatValues, OFF_SLOTS, slotMains } from './pieces.js'
import type { KqmProblem, KqmScore } from './problem.js'
import { betterScore, compareScores, DEFICIT_TOL, scoreAt } from './problem.js'
import { refineRollVector, refineTierCrossPiece } from './refineRolls.js'
import type { KqmStandard, KqmTier } from './standards.js'
import { kqmRollValue, kqmStandardId, kqmTier } from './standards.js'
import {
  createTierPacker,
  isUniformPieces,
  packerBounds,
  pieceRolls,
  pieceSpecs,
  pieceSplit,
  SUBSTAT_INDEX,
  tierStats,
  withRandomRolls,
} from './tierPacking.js'

export interface PlacedRolls {
  rolls: KqmRolls
  score: KqmScore
  mains: KqmMains
  layout?: KqmPiece[]
  /** True when an exact search hit a fallback budget and is not proven optimal */
  inexact?: boolean
}

/**
 * The free rolls for these sets and main stats: greedily, the requirements first, then each roll
 * where it adds most; then refined (1-for-1 and 2-for-2 roll-vector / cross-piece exchanges), or
 * solved globally and exactly when `exact` is true.
 */
export function placeRolls(
  problem: KqmProblem,
  sets: KqmSets,
  given: KqmMains,
  mainValues: KqmMainValues,
  refine = true,
  exact = false
): PlacedRolls {
  return (
    placeRollsWithCutoff(problem, sets, given, mainValues, refine, exact) ?? {
      rolls: {},
      score: UNMADE,
      mains: given,
    }
  )
}

/**
 * The score of main stats no layout of Custom's set wanted rolls fits (as `placeRolls` gives
 * them): worse than any build's
 */
export const UNMADE: KqmScore = {
  total: Number.NEGATIVE_INFINITY,
  deficit: Number.POSITIVE_INFINITY,
}

/**
 * Like `placeRolls`, but when `exact` is true and `cutoff` is given, returns `undefined` if no
 * feasible roll allocation on `given` can beat `cutoff`.
 */
export function placeRollsWithCutoff(
  problem: KqmProblem,
  sets: KqmSets,
  given: KqmMains,
  mainValues: KqmMainValues,
  refine = true,
  exact = false,
  cutoff?: KqmScore,
  quickScore?: KqmScore,
  onInexact?: () => void,
  nonMonoBudget?: number
): PlacedRolls | undefined {
  const rarity = kqmRarity(sets, mainValues)
  // four 4★ pieces: each slot tried as the one 5★ off-piece, the best kept
  if (rarity.four >= 4 && !given.off) {
    // In exact mode, order 5★ off-slots best-first only when no tight cutoff eliminates this main
    // (avoids wasting 5 greedy screens on non-competitive main stats whose exact root UB prunes).
    const shouldSortOffs =
      exact &&
      (!cutoff ||
        cutoff.deficit > DEFICIT_TOL ||
        !quickScore ||
        (quickScore.deficit <= cutoff.deficit + DEFICIT_TOL &&
          quickScore.total >= cutoff.total - Math.abs(cutoff.total) * 0.02))
    const slots = shouldSortOffs
      ? OFF_SLOTS.map((off) => ({
          off,
          score:
            placeRollsWithCutoff(
              problem,
              sets,
              { ...given, off },
              mainValues,
              false,
              false
            )?.score ?? UNMADE,
        })).sort((a, b) => compareScores(a.score, b.score))
      : OFF_SLOTS.map((off) => ({ off, score: quickScore }))
    let best: PlacedRolls | undefined
    let runningCutoff = cutoff
    let inexact = false
    const markInexact = () => {
      inexact = true
      onInexact?.()
    }
    for (const { off, score: slotQuick } of slots) {
      const found = placeRollsWithCutoff(
        problem,
        sets,
        { ...given, off },
        mainValues,
        refine,
        exact,
        runningCutoff,
        slotQuick,
        markInexact,
        nonMonoBudget
      )
      if (found?.inexact) markInexact()
      if (found && (!best || betterScore(found.score, best.score))) {
        best = found
        if (exact) runningCutoff = found.score
      }
    }
    return best && inexact && !best.inexact ? { ...best, inexact: true } : best
  }
  const tier = kqmTier(problem.standard)
  if (tier?.own) return placeOwnRolls(problem, sets, given, mainValues, tier)
  if (tier) {
    if (exact) {
      // Only pay for a refined warm start when no cutoff exists (first main stat) or competitive
      return solveTierExact(
        problem,
        sets,
        given,
        mainValues,
        tier,
        (pairwise = false) => {
          const warm = placeTierRolls(
            problem,
            sets,
            given,
            mainValues,
            tier,
            true,
            pairwise
          )
          return warm.feasible ? warm : undefined
        },
        cutoff,
        quickScore,
        onInexact,
        nonMonoBudget
      )
    }
    const placed = placeTierRolls(
      problem,
      sets,
      given,
      mainValues,
      tier,
      refine
    )
    if (placed.feasible) return placed
    // (Custom's set wanted rolls the greedy could not hold: the exact search finds a layout that
    // holds them, or there is none)
    return solveTierExact(
      problem,
      sets,
      given,
      mainValues,
      tier,
      () => undefined
    )
  }
  const plan = kqmsAllocator(problem, sets, mainValues)(given)
  return exact
    ? solveKqmsExact(plan, sets, mainValues, cutoff)
    : finishScreen(screenRolls(plan), refine)
}

/** Custom's own rolls laid on pieces, per standard, main stats and 4★ pieces (none: no room) */
const ownPacks = new Map<string, KqmPiece[] | null>()

/**
 * Custom's own rolls with these sets and main stats, nothing placed: laid on pieces the game can
 * make (none when these main stats leave no room for them), each roll at the set's average rarity
 * (a 4★ piece's 0.8, as KQMS counts them)
 */
function placeOwnRolls(
  problem: KqmProblem,
  sets: KqmSets,
  mains: KqmMains,
  mainValues: KqmMainValues,
  tier: KqmTier
): PlacedRolls | undefined {
  const own = tier.own!
  const specs = pieceSpecs(sets, mains, mainValues, tier)
  const key = `${kqmStandardId(problem.standard)}|${slotMains(mains)}|${specs.map((s) => s.scale)}`
  let layout = ownPacks.get(key)
  if (layout === undefined) {
    const packed = packOwnRolls(
      specs.map((s) => ({
        eligible: s.eligible,
        ups: s.wantedUps + s.randomUps,
      })),
      own
    )
    layout = packed ? ownLayout(packed) : null
    if (ownPacks.size > 4096) ownPacks.clear()
    ownPacks.set(key, layout)
  }
  if (!layout) return undefined
  const { subScale } = kqmRarity(sets, mainValues)
  const rolls: KqmRolls = {}
  for (const k of allSubstatKeys) if (own[k]) rolls[k] = own[k]! * subScale
  const stats = problem.statsOf(
    kqmStatValues(
      { sets, mains, rolls, standard: problem.standard },
      mainValues
    )
  )
  return { rolls, score: scoreAt(problem, stats), mains, layout }
}

/** A tier's rolls per substat, from its pieces (see `KqmRolls`) */
export function kqmTierRolls(
  layout: readonly KqmPiece[],
  sets: KqmSets,
  mains: KqmMains,
  mainValues: KqmMainValues,
  standard: KqmStandard,
  /** The stats the build reads (its random rolls go on the others) */
  read?: ReadonlySet<SubstatKey>
): KqmRolls {
  const tier = kqmTier(standard)
  if (!tier) return {}
  const specs = pieceSpecs(sets, mains, mainValues, tier, read)
  const sum = new Float64Array(allSubstatKeys.length)
  const one = new Float64Array(allSubstatKeys.length)
  layout.forEach((piece, i) => {
    pieceRolls(piece, specs[i], one, true)
    for (let j = 0; j < sum.length; j++) sum[j] += one[j]
  })
  const rolls: KqmRolls = {}
  allSubstatKeys.forEach((k, j) => {
    if (sum[j] > 1e-12) rolls[k] = sum[j]
  })
  return rolls
}

/**
 * Of a tier's rolls, those it chose: each wanted line's roll and the upgrades placed on it (a 4★
 * piece's at 0.8). The rest are its random lines' and random upgrades'.
 */
export function kqmWantedRolls(
  layout: readonly KqmPiece[],
  sets: KqmSets,
  mains: KqmMains,
  mainValues: KqmMainValues,
  standard: KqmStandard
): KqmRolls {
  const tier = kqmTier(standard)
  if (!tier) return {}
  const specs = pieceSpecs(sets, mains, mainValues, tier)
  const rolls: KqmRolls = {}
  layout.forEach((piece, i) => {
    for (const k of piece.lines)
      rolls[k] = (rolls[k] ?? 0) + (1 + (piece.ups[k] ?? 0)) * specs[i].scale
  })
  return rolls
}

/**
 * A tier's rolls for these sets and main stats, piece by piece so that every piece is one the
 * game can make: greedily the wanted line or upgrade (on a piece's wanted line) that helps most,
 * the requirements first; then refined across pieces via roll-vector 1-for-1 and 2-for-2 exchanges
 * (uniform 5★ tiers) or cross-piece swaps (4★ / spill tiers).
 */
function placeTierRolls(
  problem: KqmProblem,
  sets: KqmSets,
  mains: KqmMains,
  mainValues: KqmMainValues,
  tier: KqmTier,
  refine: boolean,
  pairwise = true
): {
  rolls: KqmRolls
  score: KqmScore
  mains: KqmMains
  layout: KqmPiece[]
  /** Whether it holds Custom's set wanted rolls (always without them) */
  feasible: boolean
} {
  const n = allSubstatKeys.length
  const value = allSubstatKeys.map((k) => kqmRollValue(k, problem.standard))
  const column = allSubstatKeys.map((k) => problem.columnOf(k))
  const tierWanted = tierStats(problem, tier)
  const { wanted, wantedIndices, wantedMask, lo, hi } = tierWanted
  const specs = pieceSpecs(
    sets,
    mains,
    mainValues,
    tier,
    new Set(wantedIndices.map((j) => allSubstatKeys[j]))
  )
  const layout: KqmPiece[] = specs.map(() => ({ lines: [], ups: {} }))
  const current = specs.map((spec, i) =>
    pieceRolls(layout[i], spec, new Float64Array(n))
  )
  const baseStats = problem.statsOf(
    kqmStatValues(
      { sets, mains, rolls: {}, standard: problem.standard },
      mainValues
    )
  )
  const stats = new Float64Array(baseStats)
  const shift = (from: Float64Array, to: Float64Array) => {
    for (let j = 0; j < n; j++) {
      const c = column[j]
      if (c >= 0 && to[j] !== from[j]) stats[c] += (to[j] - from[j]) * value[j]
    }
  }
  for (const piece of current) shift(new Float64Array(n), piece)
  let score = scoreAt(problem, stats)
  const trial = new Float64Array(n)
  const setPiece = (i: number, piece: KqmPiece, settled = false) => {
    pieceRolls(piece, specs[i], trial, settled)
    shift(current[i], trial)
    current[i].set(trial)
    layout[i] = piece
  }
  const upsUsed = layout.map(() => 0)
  const randomLines = specs.map((spec) => 4 - spec.lines)
  const eligibleIdx = specs.map((spec) =>
    spec.eligible.map((k) => SUBSTAT_INDEX[k])
  )
  const split = specs.map((spec, i) =>
    pieceSplit(spec, eligibleIdx[i].filter((e) => wanted[e]).length)
  )
  // (the stats random rolls keep off: those the build reads, and Custom's limited ones)
  const kept = specs.map((spec) =>
    allSubstatKeys.map((k) => !!spec.read?.has(k))
  )
  const hasLine = layout.map(() => new Uint8Array(n))
  const lineTrial = new Float64Array(n)
  /** Adds (`sign` 1) or takes back (-1) a wanted line of stat `j` on piece `i`, as `pieceRolls` has it */
  const moveLine = (i: number, j: number, sign: number) => {
    const piece = layout[i]
    pieceRolls(
      { lines: [...piece.lines, allSubstatKeys[j]], ups: piece.ups },
      specs[i],
      lineTrial
    )
    for (let e = 0; e < n; e++) {
      const c = column[e]
      if (c >= 0 && lineTrial[e] !== current[i][e])
        stats[c] += sign * (lineTrial[e] - current[i][e]) * value[e]
    }
  }
  const lineKey = (i: number, j: number) => {
    let mask = 0
    if (randomLines[i] > 0)
      for (const e of eligibleIdx[i])
        if (kept[i][e] && !hasLine[i][e] && e !== j) mask |= 1 << e
    const m = specs[i].eligible.length - layout[i].lines.length
    return (
      (((((mask * 16 + j) * 16 + m) * 8 + specs[i].randomUps) * 8 +
        randomLines[i]) *
        2 +
        (specs[i].scale === 1 ? 0 : 1)) *
      2
    )
  }
  const upKey = (i: number, j: number) =>
    (j * 2 + (specs[i].scale === 1 ? 0 : 1)) * 2 + 1
  // (each stat's wanted rolls so far: Custom's limits hold them between its least and most)
  const placed = new Int32Array(n)
  for (;;) {
    let best: { i: number; j: number; up: boolean; score: KqmScore } | undefined
    const scored = new Map<number, KqmScore>()
    let short = false
    const consider = (i: number, j: number, up: boolean) => {
      if (placed[j] >= hi[j]) return
      // (while a stat is short of its least, only such stats)
      if (placed[j] < lo[j]) {
        if (!short) best = undefined
        short = true
      } else if (short) return
      const key = up ? upKey(i, j) : lineKey(i, j)
      let s = scored.get(key)
      if (!s) {
        const c = column[j]
        if (up) {
          if (c >= 0) stats[c] += specs[i].scale * value[j]
        } else moveLine(i, j, 1)
        s = scoreAt(problem, stats)
        if (up) {
          if (c >= 0) stats[c] -= specs[i].scale * value[j]
        } else moveLine(i, j, -1)
        scored.set(key, s)
      }
      if (!best || betterScore(s, best.score)) best = { i, j, up, score: s }
    }
    // (the fewest wanted lines first, then upgrades on them, or with Custom's split more lines)
    for (let i = 0; i < layout.length; i++)
      if (layout[i].lines.length < split[i].minLines)
        for (const j of eligibleIdx[i])
          if (wanted[j] && !hasLine[i][j]) consider(i, j, false)
    if (!best)
      for (let i = 0; i < layout.length; i++) {
        const { minLines, maxLines, rolls } = split[i]
        const lines = layout[i].lines.length
        if (lines + upsUsed[i] >= rolls) continue
        if (lines < maxLines)
          for (const j of eligibleIdx[i])
            if (wanted[j] && !hasLine[i][j]) consider(i, j, false)
        if (upsUsed[i] < rolls - minLines)
          for (const k of layout[i].lines) consider(i, SUBSTAT_INDEX[k], true)
      }
    if (!best) break
    const { i, j, up } = best
    const k = allSubstatKeys[j]
    const piece = layout[i]
    if (up)
      setPiece(i, {
        lines: piece.lines,
        ups: { ...piece.ups, [k]: (piece.ups[k] ?? 0) + 1 },
      })
    else setPiece(i, { lines: [...piece.lines, k], ups: piece.ups })
    if (up) upsUsed[i]++
    else hasLine[i][j] = 1
    placed[j]++
    score = best.score
  }
  // (with limits, a layout that missed a stat's least or left wanted rolls unplaced is none)
  const feasible =
    !tierWanted.limitedMask ||
    (wantedIndices.every((j) => placed[j] >= lo[j]) &&
      split.every(({ minLines, maxLines, rolls }, i) => {
        const lines = layout[i].lines.length
        return (
          lines >= minLines && lines <= maxLines && lines + upsUsed[i] === rolls
        )
      }))
  // Settle unplaced lines/upgrades before refinement so every piece matches `kqmTierRolls`
  for (let i = 0; i < layout.length; i++) setPiece(i, layout[i], true)
  score = scoreAt(problem, stats)

  if (refine && feasible) {
    if (isUniformPieces(specs, wantedMask)) {
      const packer = createTierPacker(
        specs,
        wantedIndices,
        packerBounds(tierWanted, wantedIndices)
      )
      const scale = specs[0].scale
      const counts = new Int32Array(wantedIndices.length)
      for (let i = 0; i < layout.length; i++)
        for (let k = 0; k < wantedIndices.length; k++)
          counts[k] += Math.round(current[i][wantedIndices[k]] / scale)
      const wCols = wantedIndices.map((j) => column[j])
      const wSteps = wantedIndices.map((j) => value[j] * scale)
      const rStats = new Float64Array(baseStats)
      for (let k = 0; k < wantedIndices.length; k++)
        if (wCols[k] >= 0) rStats[wCols[k]] += counts[k] * wSteps[k]
      score = refineRollVector(
        problem,
        baseStats,
        rStats,
        counts,
        wCols,
        wSteps,
        packer.maxRolls,
        packer.isPackable,
        scoreAt(problem, rStats)
      )
      const packed = packer.buildLayout(counts)
      for (let i = 0; i < layout.length; i++) setPiece(i, packed[i], true)
      score = scoreAt(problem, stats)
    } else {
      score = refineTierCrossPiece(
        problem,
        specs,
        layout,
        current,
        stats,
        column,
        value,
        wanted,
        score,
        tierWanted.limitedMask ? { lo, hi } : undefined,
        pairwise
      )
    }
  }
  const rolls: KqmRolls = {}
  allSubstatKeys.forEach((k, j) => {
    const total = current.reduce((a, piece) => a + piece[j], 0)
    if (total > 1e-12) rolls[k] = total
  })
  return {
    rolls,
    score,
    mains,
    layout: withRandomRolls(layout, specs),
    feasible,
  }
}
