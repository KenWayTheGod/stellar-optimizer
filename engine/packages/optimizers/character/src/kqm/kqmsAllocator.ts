import { allSubstatKeys } from '@genshin-optimizer/gi/consts'
import type { KqmMains, KqmMainValues, KqmRolls, KqmSets } from './pieces.js'
import { fourStarSlots, kqmRarity, kqmRollCaps, slotMains } from './pieces.js'
import type { KqmProblem, KqmScore } from './problem.js'
import { betterScore, scoreAt } from './problem.js'
import { refineRollVector } from './refineRolls.js'
import { KQM_FIXED_ROLLS, KQM_SUBSTAT_ROLLS } from './standards.js'

/** The active columns and roll sizes are shared by every main choice for this set. */
export function kqmsAllocator(
  problem: KqmProblem,
  sets: KqmSets,
  mainValues: KqmMainValues
) {
  const { rolls: budget, subScale, four } = kqmRarity(sets, mainValues)
  const keys = allSubstatKeys.filter((k) => problem.scales.has(k))
  const columns = keys.map((k) => problem.columnOf(k))
  const steps = keys.map((k) => KQM_SUBSTAT_ROLLS[k] * subScale)
  const rollVals = allSubstatKeys.map((k) => KQM_SUBSTAT_ROLLS[k] * subScale)
  const fixed = problem.statsOf(sets)
  for (let i = 0; i < columns.length; i++) {
    if (columns[i] >= 0) fixed[columns[i]] = KQM_FIXED_ROLLS * steps[i]
  }
  return (mains: KqmMains) => {
    const caps = kqmRollCaps(mains)
    const baseStats = new Float64Array(fixed)
    const slots = slotMains(mains)
    const small = fourStarSlots(four, mains)
    for (let i = 0; i < slots.length; i++) {
      const key = slots[i]
      const column = problem.columnOf(key)
      if (column >= 0)
        baseStats[column] +=
          (small[i] ? mainValues.fourStarMains : mainValues)?.[key] ?? 0
    }
    const limits = keys.map((k) => caps[k])
    return {
      problem,
      mains,
      baseStats,
      caps,
      limits,
      budget,
      keys,
      columns,
      steps,
      rollVals,
    }
  }
}

export type Allocation = ReturnType<ReturnType<typeof kqmsAllocator>>

/** Keep the winning counts for refinement without materializing a build for every screen. */
export function screenRolls(plan: Allocation): ScreenedRolls {
  const { problem, baseStats, budget, columns, steps, limits } = plan
  const stats = new Float64Array(baseStats)
  const counts = new Int32Array(columns.length)
  if (problem.kqms) {
    const { remaining, score } = problem.kqms.screen(plan, counts, stats)
    return { plan, counts, stats, remaining, score }
  }
  let score: KqmScore | undefined
  let remaining = budget
  for (; remaining > 0; remaining--) {
    let best = -1
    let bestScore: KqmScore | undefined
    for (let i = 0; i < columns.length; i++) {
      if (counts[i] >= limits[i]) continue
      const col = columns[i]
      const before = stats[col]
      if (col >= 0) stats[col] = baseStats[col] + (counts[i] + 1) * steps[i]
      const candidate = scoreAt(problem, stats)
      if (col >= 0) stats[col] = before
      if (!bestScore || betterScore(candidate, bestScore)) {
        best = i
        bestScore = candidate
      }
    }
    if (best < 0) break
    counts[best]++
    const col = columns[best]
    if (col >= 0) stats[col] = baseStats[col] + counts[best] * steps[best]
    score = bestScore
  }
  return {
    plan,
    counts,
    stats,
    remaining,
    score: score ?? scoreAt(problem, stats),
  }
}

export interface ScreenedRolls {
  plan: Allocation
  counts: Int32Array
  stats: Float64Array
  remaining: number
  score: KqmScore
}

/** Consumes the screen once, after sorting. */
export function refineScreen(screen: ScreenedRolls) {
  const { plan, stats, counts, score } = screen
  if (counts.length < 2) return score
  if (plan.problem.kqms)
    return plan.problem.kqms.screen(plan, counts, stats, screen).score
  return refineRollVector(
    plan.problem,
    plan.baseStats,
    stats,
    counts,
    plan.columns,
    plan.steps,
    plan.limits,
    () => true,
    score
  )
}

export function finishScreen(screen: ScreenedRolls, refine: boolean) {
  const { plan, counts } = screen
  const { keys, caps, mains } = plan
  const score = refine ? refineScreen(screen) : screen.score
  const rolls: KqmRolls = {}
  for (let i = 0; i < keys.length; i++)
    if (counts[i]) rolls[keys[i]] = counts[i]
  // KQMS spends leftover rolls on unread stats when every active stat is capped.
  let remaining = screen.remaining
  for (const key of allSubstatKeys) {
    if (!remaining) break
    const count = Math.min(remaining, caps[key] - (rolls[key] ?? 0))
    if (count > 0) {
      rolls[key] = (rolls[key] ?? 0) + count
      remaining -= count
    }
  }
  return { mains, rolls, score }
}
