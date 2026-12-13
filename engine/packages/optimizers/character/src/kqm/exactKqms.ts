import { allSubstatKeys } from '@genshin-optimizer/gi/consts'
import { analyzeKqmFormula } from './analyze.js'
import type { CritOptim } from './exactShared.js'
import {
  bestCritSplit,
  canBeat,
  critCanBeat,
  minErRollsForConstraint,
  NEG_INF,
  tightenSimplex,
} from './exactShared.js'
import type { Allocation, ScreenedRolls } from './kqmsAllocator.js'
import { refineScreen, screenRolls } from './kqmsAllocator.js'
import type { KqmMains, KqmMainValues, KqmRolls, KqmSets } from './pieces.js'
import { kqmStatValues } from './pieces.js'
import type { KqmScore } from './problem.js'
import { betterScore, DEFICIT_TOL, scoreAt } from './problem.js'
import { SUBSTAT_INDEX } from './tierPacking.js'

const CR_IDX = SUBSTAT_INDEX.critRate_
const CD_IDX = SUBSTAT_INDEX.critDMG_
const ER_IDX = SUBSTAT_INDEX.enerRech_
const CR_BIT = 1 << CR_IDX
const CD_BIT = 1 << CD_IDX
const ER_BIT = 1 << ER_IDX

/**
 * 100% exact global KQMS roll allocation for fixed `(sets, mains)`.
 * If `cutoff` is supplied and no feasible allocation can beat `cutoff`, returns `undefined`.
 */
export function solveKqmsExact(
  plan: Allocation,
  sets: KqmSets,
  mainValues: KqmMainValues,
  cutoff?: KqmScore,
  screened?: ScreenedRolls
): { rolls: KqmRolls; score: KqmScore; mains: KqmMains } | undefined {
  const {
    problem,
    budget,
    rollVals,
    caps,
    baseStats,
    keys: allActive,
  } = plan
  const dag = problem.dag?.()
  const analysis = dag ? analyzeKqmFormula(dag, baseStats, rollVals) : undefined

  const nonMonoMask = analysis
    ? analysis.nonMonoMask
    : (1 << allSubstatKeys.length) - 1
  const crMono = (nonMonoMask & CR_BIT) === 0
  const outerMono = (nonMonoMask & ~CR_BIT) === 0
  const erMono = (nonMonoMask & ER_BIT) === 0
  const damageMask = analysis
    ? analysis.damageMask
    : allActive.reduce((m, k) => m | (1 << SUBSTAT_INDEX[k]), 0)
  const constraintMask = analysis ? analysis.constraintMask : damageMask
  const activeMask = damageMask | constraintMask

  const erFixed =
    erMono &&
    !(damageMask & ER_BIT) &&
    (constraintMask === ER_BIT || constraintMask === 0)
  const fixEr = erFixed && constraintMask === ER_BIT && caps.enerRech_ > 0

  const activeSubs: number[] = []
  for (let j = 0; j < allSubstatKeys.length; j++) {
    if (j === ER_IDX && erFixed) continue
    if (!(activeMask & (1 << j))) continue
    if (caps[allSubstatKeys[j]] <= 0) continue
    activeSubs.push(j)
  }

  const flatDom = analysis?.flatDominatedBy ?? {}
  const useInnerCrit =
    outerMono &&
    activeSubs.includes(CR_IDX) &&
    activeSubs.includes(CD_IDX) &&
    !(constraintMask & (CR_BIT | CD_BIT))

  const critOpt: CritOptim | undefined = useInnerCrit
    ? {
        crCol: problem.columnOf('critRate_'),
        cdCol: problem.columnOf('critDMG_'),
        crStep: rollVals[CR_IDX],
        cdStep: rollVals[CD_IDX],
        maxCr: caps.critRate_,
        maxCd: caps.critDMG_,
        concave: analysis?.critConcave ?? false,
      }
    : undefined

  const consumed = new Set<number>()
  if (useInnerCrit) {
    consumed.add(CR_IDX)
    consumed.add(CD_IDX)
  }
  const groups: {
    pctIdx: number
    flatIdx: number
    capPct: number
    capTotal: number
  }[] = []
  for (const j of activeSubs) {
    if (consumed.has(j)) continue
    const key = allSubstatKeys[j]
    const domPct = flatDom[key]
    if (domPct && activeSubs.includes(SUBSTAT_INDEX[domPct])) continue
    let flatIdx = -1
    for (const f of activeSubs) {
      if (flatDom[allSubstatKeys[f]] === key) {
        flatIdx = f
        consumed.add(f)
        break
      }
    }
    consumed.add(j)
    const capPct = caps[key]
    const capFlat = flatIdx >= 0 ? caps[allSubstatKeys[flatIdx]] : 0
    groups.push({ pctIdx: j, flatIdx, capPct, capTotal: capPct + capFlat })
  }

  const canBranchKqms = outerMono && (crMono || useInnerCrit)
  if (problem.kqms) {
    const best = problem.kqms.exact(
      plan,
      groups,
      critOpt,
      crMono,
      canBranchKqms,
      fixEr && problem.mins.length > 0,
      cutoff,
      screened
    )
    return best ? finishExact(plan, sets, mainValues, best) : undefined
  }

  const fixedEr = fixEr
    ? minErRollsForConstraint(
        problem,
        baseStats,
        problem.columnOf('enerRech_'),
        rollVals[ER_IDX],
        Math.min(budget, caps.enerRech_)
      )
    : 0
  const workBase = new Float64Array(baseStats)
  if (fixedEr > 0) {
    const c = problem.columnOf('enerRech_')
    if (c >= 0) workBase[c] += fixedEr * rollVals[ER_IDX]
  }
  const remBudget = budget - fixedEr

  const g = groups.length
  const maxCrit = critOpt ? critOpt.maxCr + critOpt.maxCd : 0
  let totalCapAll = maxCrit
  for (const grp of groups) totalCapAll += grp.capTotal
  const targetSum = Math.min(remBudget, totalCapAll)

  const gCols = groups.map((grp) => [
    problem.columnOf(allSubstatKeys[grp.pctIdx]),
    grp.flatIdx >= 0 ? problem.columnOf(allSubstatKeys[grp.flatIdx]) : -1,
  ])
  const gSteps = groups.map((grp) => [
    rollVals[grp.pctIdx],
    grp.flatIdx >= 0 ? rollVals[grp.flatIdx] : 0,
  ])

  const evalStats = new Float64Array(workBase)
  const setGroup = (idx: number, t: number) => {
    const grp = groups[idx]
    const rPct = t < grp.capPct ? t : grp.capPct
    const rFlat = t - rPct
    const [cP, cF] = gCols[idx]
    if (cP >= 0) evalStats[cP] = workBase[cP] + rPct * gSteps[idx][0]
    if (cF >= 0) evalStats[cF] = workBase[cF] + rFlat * gSteps[idx][1]
  }

  if (cutoff && canBranchKqms) {
    for (let i = 0; i < g; i++)
      setGroup(i, Math.min(groups[i].capTotal, targetSum))
    const rootOk = critOpt
      ? critCanBeat(
          problem,
          workBase,
          evalStats,
          critOpt,
          targetSum,
          crMono,
          cutoff
        )
      : canBeat(scoreAt(problem, evalStats), cutoff)
    if (!rootOk) return undefined
  }

  let incumbent: KqmScore = cutoff ?? NEG_INF
  let hasOwnBest = false
  const bestRolls = new Int32Array(allSubstatKeys.length)
  if (!cutoff || cutoff.deficit > DEFICIT_TOL || canBranchKqms) {
    const warm = screened ?? screenRolls(plan)
    const warmScore = warm.remaining ? warm.score : refineScreen(warm)
    if (!cutoff || betterScore(warmScore, cutoff)) {
      incumbent = warmScore
      hasOwnBest = true
      for (let k = 0; k < allActive.length; k++)
        bestRolls[SUBSTAT_INDEX[allActive[k]]] = warm.counts[k]
    }
  }
  const recordSolution = (outerVals: Int32Array, rCr: number, rCd: number) => {
    bestRolls.fill(0)
    if (erFixed) bestRolls[ER_IDX] = fixedEr
    for (let i = 0; i < g; i++) {
      const grp = groups[i]
      const t = outerVals[i]
      const rPct = t < grp.capPct ? t : grp.capPct
      bestRolls[grp.pctIdx] = rPct
      if (grp.flatIdx >= 0) bestRolls[grp.flatIdx] = t - rPct
    }
    if (useInnerCrit) {
      bestRolls[CR_IDX] = rCr
      bestRolls[CD_IDX] = rCd
    }
    hasOwnBest = true
  }

  const cur = new Int32Array(g)
  const evalLeaf = (sumOuter: number) => {
    const cRem = targetSum - sumOuter
    if (cRem < 0 || cRem > maxCrit) return
    if (critOpt) {
      const res = bestCritSplit(
        problem,
        workBase,
        evalStats,
        critOpt,
        cRem,
        undefined,
        crMono,
        incumbent
      )
      if (res && betterScore(res.score, incumbent)) {
        incumbent = res.score
        recordSolution(cur, res.rCr, cRem - res.rCr)
      }
    } else if (cRem === 0) {
      const s = scoreAt(problem, evalStats)
      if (betterScore(s, incumbent)) {
        incumbent = s
        recordSolution(cur, 0, 0)
      }
    }
  }

  const minOuterSum = Math.max(0, targetSum - maxCrit)
  const maxOuterSum = targetSum

  if (g === 0) {
    evalLeaf(0)
  } else if (canBranchKqms) {
    const lo0 = new Int32Array(g)
    const hi0 = new Int32Array(g)
    for (let i = 0; i < g; i++) hi0[i] = Math.min(groups[i].capTotal, targetSum)

    const branch = (lo: Int32Array, hi: Int32Array) => {
      if (!tightenSimplex(lo, hi, minOuterSum, maxOuterSum)) return
      let sumLo = 0
      let widest = -1
      let maxSpan = 0
      for (let i = 0; i < g; i++) {
        sumLo += lo[i]
        const span = hi[i] - lo[i]
        if (span > maxSpan) {
          maxSpan = span
          widest = i
        }
      }
      if (widest === -1) {
        for (let i = 0; i < g; i++) {
          cur[i] = lo[i]
          setGroup(i, lo[i])
        }
        evalLeaf(sumLo)
        return
      }
      for (let i = 0; i < g; i++) setGroup(i, hi[i])
      const ok = critOpt
        ? critCanBeat(
            problem,
            workBase,
            evalStats,
            critOpt,
            targetSum - sumLo,
            crMono,
            incumbent
          )
        : canBeat(scoreAt(problem, evalStats), incumbent)
      if (!ok) return

      const mid = (lo[widest] + hi[widest]) >> 1
      const lLo = new Int32Array(lo)
      const lHi = new Int32Array(hi)
      lHi[widest] = mid
      branch(lLo, lHi)

      const rLo = new Int32Array(lo)
      const rHi = new Int32Array(hi)
      rLo[widest] = mid + 1
      branch(rLo, rHi)
    }

    branch(lo0, hi0)
  } else {
    const sufCap = new Int32Array(g + 1)
    for (let i = g - 1; i >= 0; i--)
      sufCap[i] = sufCap[i + 1] + groups[i].capTotal
    const dfs = (idx: number, rem: number) => {
      if (idx === g) {
        evalLeaf(targetSum - rem)
        return
      }
      const loV = Math.max(0, rem - sufCap[idx + 1] - maxCrit)
      const hiV = Math.min(rem, groups[idx].capTotal)
      for (let v = loV; v <= hiV; v++) {
        cur[idx] = v
        setGroup(idx, v)
        dfs(idx + 1, rem - v)
      }
    }
    dfs(0, targetSum)
  }

  return hasOwnBest ? finishExact(plan, sets, mainValues, bestRolls) : undefined
}

function finishExact(
  plan: Allocation,
  sets: KqmSets,
  mainValues: KqmMainValues,
  bestRolls: Int32Array | Float64Array
) {
  const { problem, budget, caps, mains } = plan
  let placed = 0
  for (let j = 0; j < bestRolls.length; j++) placed += bestRolls[j]
  let leftover = budget - placed
  for (let j = 0; j < allSubstatKeys.length && leftover > 0; j++) {
    const cap = caps[allSubstatKeys[j]]
    const addN = Math.min(leftover, cap - bestRolls[j])
    if (addN > 0) {
      bestRolls[j] += addN
      leftover -= addN
    }
  }
  const rolls: KqmRolls = {}
  for (let j = 0; j < allSubstatKeys.length; j++)
    if (bestRolls[j] > 0) rolls[allSubstatKeys[j]] = bestRolls[j]
  const finalStats = problem.statsOf(
    kqmStatValues({ sets, mains, rolls }, mainValues)
  )
  return { rolls, score: scoreAt(problem, finalStats), mains }
}
