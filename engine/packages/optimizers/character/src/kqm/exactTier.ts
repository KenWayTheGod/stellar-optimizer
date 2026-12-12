import { allSubstatKeys } from '@genshin-optimizer/gi/consts'
import type { KqmFormulaAnalysis } from './analyze.js'
import { analyzeKqmFormula } from './analyze.js'
import type { CritOptim } from './exactShared.js'
import {
  buildGroupSubsetCaps,
  buildMixedErFrontier,
  buildTierGroups,
  canBeat,
  critCanBeat,
  enumNonMonoMixed,
  enumNonMonoUniform,
  finishTierLayout,
  mergeMixedLayout,
  minErRollsForConstraint,
  minErRollsForTarget,
  NEG_INF,
  solveSpillTierExact,
  tightenCoupledBox,
  tightenMixedErFrontier,
} from './exactShared.js'
import type { MixedLeafCtx, UniformLeafCtx } from './exactTierLeaf.js'
import { expandMixedLeaf, expandUniformLeaf } from './exactTierLeaf.js'
import type { KqmMains, KqmMainValues, KqmPiece, KqmSets } from './pieces.js'
import { kqmStatValues } from './pieces.js'
import type { KqmProblem, KqmScore } from './problem.js'
import { betterScore, DEFICIT_TOL, scoreAt } from './problem.js'
import type { KqmTier } from './standards.js'
import { kqmRollValue } from './standards.js'
import type { PieceSpec } from './tierPacking.js'
import {
  createTierPacker,
  isUniformPieces,
  pieceSpecs,
  placedLimits,
  SUBSTAT_INDEX,
  tierStats,
} from './tierPacking.js'

const CR_IDX = SUBSTAT_INDEX.critRate_
const CD_IDX = SUBSTAT_INDEX.critDMG_
const ER_IDX = SUBSTAT_INDEX.enerRech_
const CR_BIT = 1 << CR_IDX
const CD_BIT = 1 << CD_IDX
const ER_BIT = 1 << ER_IDX

type WarmGetter = (
  pairwise?: boolean
) => { layout: KqmPiece[]; score: KqmScore } | undefined

/**
 * Unified 100% exact tier solver for all non-spill builds (all 5★ uniform pieces, or mixed 5★ + 4★
 * pieces such as `Instructor` / `TheExile`). Uses coupled `(R, R5)` simplex B&B so both uniform and
 * mixed-rarity upper bounds have zero phantom rolls at every leaf.
 */
function solveNonSpillTierExact(
  problem: KqmProblem,
  specs: readonly PieceSpec[],
  idx5: readonly number[],
  idx4: readonly number[],
  wantedIndices: readonly number[],
  baseStats: Float64Array,
  rollVals: readonly number[],
  analysis: KqmFormulaAnalysis | undefined,
  getWarm: WarmGetter,
  limits: ReturnType<typeof tierStats>,
  cutoff?: KqmScore,
  quickScore?: KqmScore,
  onInexact?: () => void,
  nonMonoBudget?: number
): KqmPiece[] | undefined {
  const m = wantedIndices.length
  const { limitedMask } = limits
  const placed = placedLimits(limits, wantedIndices)
  const allPacker = createTierPacker(specs, wantedIndices, placed.bounds)
  const W = allPacker.totalRolls
  if (W === 0) {
    const s = scoreAt(problem, baseStats)
    if (cutoff && !betterScore(s, cutoff)) return undefined
    return allPacker.buildLayout(new Int32Array(m))
  }

  const mixed = idx4.length > 0 && idx5.length > 0
  const scaleHi = mixed ? specs[idx5[0]].scale : specs[0].scale
  const scaleLo = mixed ? specs[idx4[0]].scale : scaleHi
  const specs5 = mixed ? idx5.map((i) => specs[i]) : specs
  const specs4 = mixed ? idx4.map((i) => specs[i]) : []
  const packer5 = mixed
    ? createTierPacker(specs5, wantedIndices, placed.rarityBounds)
    : allPacker
  const packer4 = mixed
    ? createTierPacker(specs4, wantedIndices, placed.rarityBounds)
    : undefined
  const W5 = packer5.totalRolls
  const W4 = packer4 ? packer4.totalRolls : 0
  const max5 = packer5.maxRolls
  const max4 = packer4 ? packer4.maxRolls : new Int32Array(m)

  const cols = wantedIndices.map((j) => problem.columnOf(allSubstatKeys[j]))
  const rVals = wantedIndices.map((j) => rollVals[j])
  const steps = rVals.map((v) => v * scaleHi)

  const nonMonoMask = analysis
    ? analysis.nonMonoMask
    : (1 << allSubstatKeys.length) - 1
  const crMono = (nonMonoMask & CR_BIT) === 0
  const outerMono = (nonMonoMask & ~CR_BIT) === 0
  const erMono = (nonMonoMask & ER_BIT) === 0
  const wantedMask = wantedIndices.reduce((acc, j) => acc | (1 << j), 0)
  const damageMask = analysis ? analysis.damageMask & wantedMask : wantedMask
  const constraintMask = analysis
    ? analysis.constraintMask & wantedMask
    : wantedMask

  const monoDmgPositions: number[] = []
  for (let k = 0; k < m; k++) {
    const bit = 1 << wantedIndices[k]
    if (damageMask & bit && !(nonMonoMask & bit)) monoDmgPositions.push(k)
  }

  // (with set wanted rolls a stat can fill up: the lines may need any wanted stat)
  let dmgFillsAllLines = outerMono && !limitedMask
  if (dmgFillsAllLines) {
    for (let i = 0; i < specs.length; i++) {
      let avail = 0
      for (const k of monoDmgPositions)
        if ((allPacker.eligMask[k] >> i) & 1) avail++
      if (avail < allPacker.L[i]) {
        dmgFillsAllLines = false
        break
      }
    }
  }

  // Pure-constraint ER: fix to `minErRolls` on uniform tiers (when no single-line piece blocks
  // parity) or to `0` on mixed 4★/5★ tiers whenever ER requirement is already satisfied at 0 rolls.
  const erPos = wantedIndices.indexOf(ER_IDX)
  let erFixed = false
  let fixedEr = 0
  if (
    erMono &&
    dmgFillsAllLines &&
    !(limitedMask & ER_BIT) &&
    erPos >= 0 &&
    !(damageMask & ER_BIT) &&
    (constraintMask === ER_BIT || constraintMask === 0)
  ) {
    if (!mixed) {
      const minEr =
        constraintMask === ER_BIT
          ? minErRollsForConstraint(
              problem,
              baseStats,
              cols[erPos],
              steps[erPos],
              Math.min(W, allPacker.maxRolls[erPos])
            )
          : 0
      if (minEr === 0 || !allPacker.hasSingleLinePiece) {
        erFixed = true
        fixedEr = minEr
      }
    } else if (
      constraintMask === 0 ||
      scoreAt(problem, baseStats).deficit <= DEFICIT_TOL
    ) {
      erFixed = true
      fixedEr = 0
    }
  }

  const activePositions: number[] = []
  for (let k = 0; k < m; k++) {
    if (k === erPos && erFixed) continue
    const bit = 1 << wantedIndices[k]
    if (
      dmgFillsAllLines &&
      !((damageMask | constraintMask | limitedMask) & bit)
    )
      continue
    activePositions.push(k)
  }

  const crIdxPos = wantedIndices.indexOf(CR_IDX)
  const crPos = activePositions.includes(crIdxPos) ? crIdxPos : -1
  const cdPos = activePositions.includes(wantedIndices.indexOf(CD_IDX))
    ? wantedIndices.indexOf(CD_IDX)
    : -1
  const useInnerCrit =
    outerMono &&
    crPos >= 0 &&
    cdPos >= 0 &&
    !(constraintMask & (CR_BIT | CD_BIT)) &&
    !(limitedMask & (CR_BIT | CD_BIT))

  const critOpt: CritOptim | undefined = useInnerCrit
    ? {
        crCol: cols[crPos],
        cdCol: cols[cdPos],
        crStep: steps[crPos],
        cdStep: steps[cdPos],
        maxCr: allPacker.maxRolls[crPos],
        maxCd: allPacker.maxRolls[cdPos],
        concave: analysis?.critConcave ?? false,
      }
    : undefined

  // Mixed-scale crit grid uses exact `0.2`-roll units (`5 * eff = 5 * R5 + 4 * R4`)
  const critOptMixed: CritOptim | undefined =
    useInnerCrit && mixed
      ? {
          crCol: cols[crPos],
          cdCol: cols[cdPos],
          crStep: rVals[crPos] * 0.2,
          cdStep: rVals[cdPos] * 0.2,
          maxCr: 5 * max5[crPos] + 4 * max4[crPos],
          maxCd: 5 * max5[cdPos] + 4 * max4[cdPos],
          concave: analysis?.critConcave ?? false,
        }
      : undefined
  const max5Crit = useInnerCrit ? Math.min(W5, max5[crPos] + max5[cdPos]) : 0
  const max4Crit = useInnerCrit ? Math.min(W4, max4[crPos] + max4[cdPos]) : 0

  const Wrem = W - fixedEr
  const groups = buildTierGroups(
    activePositions,
    wantedIndices,
    placed.freePairs(analysis?.flatDominatedBy ?? {}),
    useInnerCrit ? [crPos, cdPos] : [],
    specs,
    allPacker,
    mixed,
    specs5,
    packer5,
    specs4,
    packer4,
    Wrem
  )

  const g = groups.length
  const maxCrit = critOpt ? Math.min(Wrem, critOpt.maxCr + critOpt.maxCd) : 0
  const minOuterSum = Math.max(0, Wrem - maxCrit)
  const maxOuterSum = Wrem
  const minOuter5 = Math.max(0, W5 - max5Crit)
  const maxOuter5 = W5
  const minOuter4 = Math.max(0, W4 - max4Crit)

  const capsAll = buildGroupSubsetCaps(
    allPacker,
    groups,
    erFixed,
    erPos,
    fixedEr
  )
  const caps5 = mixed
    ? buildGroupSubsetCaps(packer5, groups, false, erPos, 0)
    : []

  const workBase = new Float64Array(baseStats)
  if (erFixed && fixedEr > 0 && cols[erPos] >= 0)
    workBase[cols[erPos]] += fixedEr * steps[erPos]
  const evalStats = new Float64Array(workBase)
  const curCounts = new Int32Array(m)
  const curR5 = new Int32Array(m)
  const curR4 = new Int32Array(m)
  if (erFixed) curCounts[erPos] = fixedEr

  // Exact lower bound on `R[ER]` when ER is the sole constraint stat and monotone↑
  const erGrpIdx =
    !erFixed && erMono && constraintMask === ER_BIT && erPos >= 0
      ? groups.findIndex((grp) => grp.pctPos === erPos && grp.flatPos < 0)
      : -1
  // Minimal `(r5, total)` frontier on mixed tiers when every active non-ER stat is monotone↑
  const mixedErFrontier =
    mixed &&
    erGrpIdx >= 0 &&
    crMono &&
    dmgFillsAllLines &&
    !allPacker.hasSingleLinePiece &&
    !(limitedMask & ER_BIT) &&
    !(damageMask & ER_BIT)
      ? buildMixedErFrontier(
          problem,
          workBase,
          cols[erPos],
          rVals[erPos],
          groups[erGrpIdx].max5Group,
          groups[erGrpIdx].max4Group,
          scaleHi,
          scaleLo
        )
      : undefined

  const tightenBox = (
    loR: Int32Array,
    hiR: Int32Array,
    lo5?: Int32Array,
    hi5?: Int32Array
  ) => {
    if (
      mixedErFrontier &&
      lo5 &&
      hi5 &&
      !tightenMixedErFrontier(mixedErFrontier, erGrpIdx, loR, hiR, lo5, hi5)
    )
      return false
    if (
      !tightenCoupledBox(
        groups,
        capsAll,
        caps5,
        minOuterSum,
        maxOuterSum,
        minOuter5,
        maxOuter5,
        minOuter4,
        W4,
        mixed,
        loR,
        hiR,
        lo5,
        hi5
      )
    )
      return false
    if (
      mixedErFrontier &&
      lo5 &&
      hi5 &&
      !tightenMixedErFrontier(mixedErFrontier, erGrpIdx, loR, hiR, lo5, hi5)
    )
      return false
    return true
  }

  const setGroupUpper = (idx: number, r: number, r5: number) => {
    const grp = groups[idx]
    const cP = cols[grp.pctPos]
    const cF = grp.flatPos >= 0 ? cols[grp.flatPos] : -1
    if (!mixed && grp.flatPos >= 0 && r > grp.maxPct) {
      const rPct = grp.maxPct
      const rFlat = r - rPct
      if (cP >= 0) evalStats[cP] = workBase[cP] + rPct * steps[grp.pctPos]
      if (cF >= 0) evalStats[cF] = workBase[cF] + rFlat * steps[grp.flatPos]
      return
    }
    if (cP >= 0) {
      const eff = mixed ? r5 * scaleHi + (r - r5) * scaleLo : r * scaleHi
      evalStats[cP] = workBase[cP] + eff * rVals[grp.pctPos]
    }
    if (cF >= 0) evalStats[cF] = workBase[cF]
  }

  const boxCanBeat = (
    loR: Int32Array,
    hiR: Int32Array,
    target: KqmScore,
    lo5?: Int32Array,
    hi5?: Int32Array
  ): boolean => {
    let sumLoR = 0
    let sumLo5 = 0
    let sumLo4 = 0
    for (let i = 0; i < g; i++) {
      sumLoR += loR[i]
      if (mixed && lo5 && hi5) {
        sumLo5 += lo5[i]
        const l4 = loR[i] - hi5[i]
        if (l4 > 0) sumLo4 += l4
        setGroupUpper(i, hiR[i], hi5[i])
      } else {
        setGroupUpper(i, hiR[i], hiR[i])
      }
    }
    if (!critOpt) return canBeat(scoreAt(problem, evalStats), target)
    const cBudget = Wrem - sumLoR
    if (mixed && critOptMixed) {
      const maxC5 = Math.min(cBudget, W5 - sumLo5, max5Crit)
      const maxC4 = Math.min(cBudget - maxC5, W4 - sumLo4, max4Crit)
      if (maxC5 < 0 || maxC4 < 0) return false
      return critCanBeat(
        problem,
        workBase,
        evalStats,
        critOptMixed,
        5 * maxC5 + 4 * maxC4,
        crMono,
        target
      )
    }
    return critCanBeat(
      problem,
      workBase,
      evalStats,
      critOpt,
      cBudget,
      crMono,
      target
    )
  }

  const minErFor = (targetDeficit: number) =>
    erGrpIdx < 0
      ? 0
      : minErRollsForTarget(
          problem,
          workBase,
          cols[erPos],
          rVals[erPos],
          groups[erGrpIdx].maxTotal,
          groups[erGrpIdx].max5Group,
          mixed,
          scaleHi,
          scaleLo,
          targetDeficit
        )

  const canBranch = outerMono && (crMono || useInnerCrit)
  const initRootBox = () => {
    const loR = new Int32Array(g)
    const hiR = new Int32Array(g)
    const lo5 = mixed ? new Int32Array(g) : undefined
    const hi5 = mixed ? new Int32Array(g) : undefined
    for (let i = 0; i < g; i++) {
      hiR[i] = groups[i].maxTotal
      if (hi5) hi5[i] = groups[i].max5Group
      if (groups[i].flatPos < 0) loR[i] = placed.lo[groups[i].pctPos]
    }
    return { loR, hiR, lo5, hi5 }
  }

  // Fast root cutoff check BEFORE paying for warm-start refinement on non-competitive main stats
  if (cutoff && canBranch) {
    const { loR: loR0, hiR: hiR0, lo5: lo50, hi5: hi50 } = initRootBox()
    if (erGrpIdx >= 0 && !mixedErFrontier) {
      const minEr = minErFor(cutoff.deficit)
      if (minEr > hiR0[erGrpIdx]) return undefined
      loR0[erGrpIdx] = Math.max(loR0[erGrpIdx], minEr)
    }
    if (g > 0 && !tightenBox(loR0, hiR0, lo50, hi50)) return undefined
    if (!boxCanBeat(loR0, hiR0, cutoff, lo50, hi50)) return undefined
  }

  let incumbent: KqmScore = cutoff ?? NEG_INF
  let bestLayout: KqmPiece[] | undefined
  const needWarm =
    !cutoff ||
    cutoff.deficit > DEFICIT_TOL ||
    !quickScore ||
    (quickScore.deficit <= cutoff.deficit + DEFICIT_TOL &&
      quickScore.total >= cutoff.total - Math.abs(cutoff.total) * 0.015)
  if (needWarm) {
    const warm = getWarm()
    if (warm && (!cutoff || betterScore(warm.score, cutoff))) {
      incumbent = warm.score
      bestLayout = warm.layout
    }
  }
  const bestCounts = new Int32Array(m)
  const bestR5 = new Int32Array(m)
  const bestR4 = new Int32Array(m)
  let foundBetter = false

  const leafR = new Int32Array(g)
  const leaf5 = new Int32Array(g)
  const uniformCtx: UniformLeafCtx | undefined = !mixed
    ? {
        problem,
        workBase,
        evalStats,
        cols,
        steps,
        groups,
        allPacker,
        Wrem,
        maxCrit,
        crPos,
        cdPos,
        crMono,
        critOpt,
        curCounts,
        bestCounts,
        leafR,
        packCr: new Int32Array((critOpt ? critOpt.maxCr : 0) + 1),
        incumbent,
        foundBetter: false,
      }
    : undefined
  const mixedCtx: MixedLeafCtx | undefined =
    mixed && packer4
      ? {
          problem,
          workBase,
          evalStats,
          cols,
          rVals,
          scaleHi,
          scaleLo,
          groups,
          packer5,
          packer4,
          W5,
          W4,
          max5,
          max4,
          max5Crit,
          max4Crit,
          crPos,
          cdPos,
          crMono,
          critOpt,
          critOptMixed,
          limitedMask,
          fitsPlaced: placed.fits,
          curR5,
          curR4,
          bestR5,
          bestR4,
          leafR,
          leaf5,
          packCr5: new Int32Array((crPos >= 0 ? max5[crPos] : 0) + 1),
          packCr4: new Int32Array((crPos >= 0 ? max4[crPos] : 0) + 1),
          incumbent,
          foundBetter: false,
        }
      : undefined

  const runUniformLeaf = (sumOuter: number) => {
    if (!uniformCtx) return
    uniformCtx.incumbent = incumbent
    expandUniformLeaf(uniformCtx, 0, sumOuter)
    incumbent = uniformCtx.incumbent
    if (uniformCtx.foundBetter) foundBetter = true
  }
  const runMixedLeaf = (sumR: number, sum5: number) => {
    if (!mixedCtx) return
    mixedCtx.incumbent = incumbent
    expandMixedLeaf(mixedCtx, 0, sumR, sum5)
    incumbent = mixedCtx.incumbent
    if (mixedCtx.foundBetter) foundBetter = true
  }

  if (g === 0) {
    if (mixed) runMixedLeaf(0, 0)
    else runUniformLeaf(0)
  } else if (canBranch) {
    const { loR: loR0, hiR: hiR0, lo5: lo50, hi5: hi50 } = initRootBox()
    if (
      erGrpIdx >= 0 &&
      !mixedErFrontier &&
      Number.isFinite(incumbent.deficit)
    ) {
      const minEr = minErFor(incumbent.deficit)
      if (minEr <= hiR0[erGrpIdx])
        loR0[erGrpIdx] = Math.max(loR0[erGrpIdx], minEr)
      else return bestLayout
    }

    // The bound Rust kernel handles only the fixed-line, five-star
    // monotone CR/CD traversal. Keep the same layout witness on both paths.
    if (
      uniformCtx &&
      scaleHi === 1 &&
      crMono &&
      critOpt &&
      !critOpt.concave &&
      problem.uniformTier
    ) {
      return problem.uniformTier(uniformCtx, loR0, hiR0, capsAll)
        ? allPacker.buildLayout(bestCounts)
        : bestLayout
    }

    const branch = (
      loR: Int32Array,
      hiR: Int32Array,
      lo5?: Int32Array,
      hi5?: Int32Array
    ) => {
      if (!tightenBox(loR, hiR, lo5, hi5)) return
      let sumLoR = 0
      let sumLo5 = 0
      let splitIdx = -1
      let splitIs5 = false
      let bestWeight = 0
      for (let i = 0; i < g; i++) {
        sumLoR += loR[i]
        const spanR = hiR[i] - loR[i]
        if (spanR > 0) {
          const w = mixed ? spanR * 4 : spanR
          if (w > bestWeight) {
            bestWeight = w
            splitIdx = i
            splitIs5 = false
          }
        }
        if (mixed && lo5 && hi5) {
          sumLo5 += lo5[i]
          const span5 = hi5[i] - lo5[i]
          if (span5 > bestWeight) {
            bestWeight = span5
            splitIdx = i
            splitIs5 = true
          }
        }
      }
      if (splitIdx === -1) {
        const cRem = Wrem - sumLoR
        if (cRem < 0 || cRem > maxCrit) return
        if (mixed && lo5) {
          const c5 = W5 - sumLo5
          const c4 = W4 - (sumLoR - sumLo5)
          if (c5 < 0 || c4 < 0 || c5 > max5Crit || c4 > max4Crit) return
          leafR.set(loR)
          leaf5.set(lo5)
          runMixedLeaf(sumLoR, sumLo5)
        } else {
          leafR.set(loR)
          runUniformLeaf(sumLoR)
        }
        return
      }

      if (!boxCanBeat(loR, hiR, incumbent, lo5, hi5)) return

      if (splitIs5 && lo5 && hi5) {
        const mid = (lo5[splitIdx] + hi5[splitIdx]) >> 1
        const rLo5 = new Int32Array(lo5)
        const rHi5 = new Int32Array(hi5)
        rLo5[splitIdx] = mid + 1
        branch(new Int32Array(loR), new Int32Array(hiR), rLo5, rHi5)

        const lLo5 = new Int32Array(lo5)
        const lHi5 = new Int32Array(hi5)
        lHi5[splitIdx] = mid
        branch(new Int32Array(loR), new Int32Array(hiR), lLo5, lHi5)
      } else {
        const mid = (loR[splitIdx] + hiR[splitIdx]) >> 1
        const lLoR = new Int32Array(loR)
        const lHiR = new Int32Array(hiR)
        lHiR[splitIdx] = mid
        branch(
          lLoR,
          lHiR,
          lo5 ? new Int32Array(lo5) : undefined,
          hi5 ? new Int32Array(hi5) : undefined
        )

        const rLoR = new Int32Array(loR)
        const rHiR = new Int32Array(hiR)
        rLoR[splitIdx] = mid + 1
        branch(
          rLoR,
          rHiR,
          lo5 ? new Int32Array(lo5) : undefined,
          hi5 ? new Int32Array(hi5) : undefined
        )
      }
    }

    branch(loR0, hiR0, lo50, hi50)
  } else {
    const found =
      mixed && packer4
        ? enumNonMonoMixed(
            problem,
            packer5,
            packer4,
            baseStats,
            cols,
            rVals,
            scaleHi,
            scaleLo,
            incumbent,
            placed.bounds,
            nonMonoBudget
          )
        : enumNonMonoUniform(
            problem,
            allPacker,
            baseStats,
            cols,
            steps,
            incumbent,
            placed.bounds,
            nonMonoBudget
          )
    if ('counts' in found && found.counts) {
      bestCounts.set(found.counts)
      foundBetter = true
    } else if ('r5' in found && found.r5 && found.r4) {
      bestR5.set(found.r5)
      bestR4.set(found.r4)
      foundBetter = true
    }
    if (found.stopped) {
      onInexact?.()
      if (mixed || (!foundBetter && !bestLayout && !needWarm)) {
        const quick = getWarm(true)
        if (
          quick &&
          betterScore(quick.score, found.score) &&
          (!cutoff || betterScore(quick.score, cutoff))
        ) {
          bestLayout = quick.layout
          foundBetter = false
        }
      }
    }
  }

  if (foundBetter) {
    return mixed
      ? mergeMixedLayout(
          specs.length,
          idx5,
          packer5.buildLayout(bestR5),
          idx4,
          packer4!.buildLayout(bestR4)
        )
      : allPacker.buildLayout(bestCounts)
  }
  return bestLayout
}

/**
 * 100% exact global tier roll allocation for fixed `(sets, mains, tier)`.
 * Accepts a lazy warm-start builder (invoked only if root upper bound passes `cutoff`).
 */
export function solveTierExact(
  problem: KqmProblem,
  sets: KqmSets,
  mains: KqmMains,
  mainValues: KqmMainValues,
  tier: KqmTier,
  getWarm: WarmGetter,
  cutoff?: KqmScore,
  quickScore?: KqmScore,
  onInexact?: () => void,
  nonMonoBudget?: number
): ReturnType<typeof finishTierLayout> | undefined {
  const rollVals = allSubstatKeys.map((k) => kqmRollValue(k, problem.standard))
  const col = allSubstatKeys.map((k) => problem.columnOf(k))
  const limits = tierStats(problem, tier)
  const { wantedIndices, wantedMask } = limits
  const readSet = new Set(wantedIndices.map((j) => allSubstatKeys[j]))
  const specs = pieceSpecs(sets, mains, mainValues, tier, readSet)
  const baseStats = problem.statsOf(
    kqmStatValues(
      { sets, mains, rolls: {}, standard: problem.standard },
      mainValues
    )
  )
  const dag = problem.dag?.()
  const analysis = dag ? analyzeKqmFormula(dag, baseStats, rollVals) : undefined

  const idx5: number[] = []
  const idx4: number[] = []
  specs.forEach((s, i) => (s.scale === 1 ? idx5 : idx4).push(i))
  const specs5 = idx5.map((i) => specs[i])
  const specs4 = idx4.map((i) => specs[i])

  let inexact = false
  const markInexact = () => {
    inexact = true
    onInexact?.()
  }
  const layout =
    isUniformPieces(specs5, wantedMask) && isUniformPieces(specs4, wantedMask)
      ? solveNonSpillTierExact(
          problem,
          specs,
          idx5,
          idx4,
          wantedIndices,
          baseStats,
          rollVals,
          analysis,
          getWarm,
          limits,
          cutoff,
          quickScore,
          markInexact,
          nonMonoBudget
        )
      : solveSpillTierExact(
          problem,
          specs,
          baseStats,
          rollVals,
          wantedMask,
          analysis,
          getWarm(),
          limits,
          cutoff
        )
  return layout
    ? finishTierLayout(
        problem,
        specs,
        baseStats,
        col,
        rollVals,
        mains,
        layout,
        inexact
      )
    : undefined
}
