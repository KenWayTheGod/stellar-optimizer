import type { SubstatKey } from '@genshin-optimizer/gi/consts'
import { allSubstatKeys } from '@genshin-optimizer/gi/consts'
import type { KqmFormulaAnalysis } from './analyze.js'
import { canBeat, NEG_INF } from './exactCrit.js'
import type { KqmMains, KqmPiece, KqmRolls } from './pieces.js'
import type { KqmProblem, KqmScore } from './problem.js'
import { betterScore, DEFICIT_TOL, scoreAt } from './problem.js'
import type { PieceSpec, TierPacker } from './tierPacking.js'
import {
  pieceRolls,
  pieceSplit,
  randomShares,
  SUBSTAT_INDEX,
  withRandomRolls,
} from './tierPacking.js'

export type { CritOptim, MixedErPair } from './exactCrit.js'
export {
  bestCritSplit,
  buildMixedErFrontier,
  canBeat,
  critBoxUpperBound,
  critCanBeat,
  NEG_INF,
  tightenMixedErFrontier,
} from './exactCrit.js'

/** Exact minimum ER rolls in `[0..maxEr]` that minimizes constraint deficit (monotone ER-only). */
export function minErRollsForConstraint(
  problem: KqmProblem,
  baseStats: Float64Array,
  erCol: number,
  erStep: number,
  maxEr: number
): number {
  if (erCol < 0 || !problem.mins.length) return 0
  const stats = new Float64Array(baseStats)
  if (scoreAt(problem, stats).deficit <= DEFICIT_TOL) return 0
  stats[erCol] = baseStats[erCol] + maxEr * erStep
  const targetDeficit = scoreAt(problem, stats).deficit
  let lo = 1
  let hi = maxEr
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    stats[erCol] = baseStats[erCol] + mid * erStep
    if (scoreAt(problem, stats).deficit <= targetDeficit + DEFICIT_TOL) hi = mid
    else lo = mid + 1
  }
  return lo
}

/** Exact minimum integer ER rolls needed to achieve `deficit <= targetDeficit` (mixed-scale safe). */
export function minErRollsForTarget(
  problem: KqmProblem,
  workBase: Float64Array,
  erCol: number,
  erVal: number,
  maxR: number,
  maxR5: number,
  mixed: boolean,
  scaleHi: number,
  scaleLo: number,
  targetDeficit: number
): number {
  if (erCol < 0) return 0
  const probe = new Float64Array(workBase)
  const defAt = (r: number) => {
    const r5 = mixed ? Math.min(r, maxR5) : r
    const eff = mixed ? r5 * scaleHi + (r - r5) * scaleLo : r * scaleHi
    probe[erCol] = workBase[erCol] + eff * erVal
    return scoreAt(problem, probe).deficit
  }
  if (defAt(maxR) > targetDeficit + DEFICIT_TOL) return maxR + 1
  let lo = 0
  let hi = maxR
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (defAt(mid) <= targetDeficit + DEFICIT_TOL) hi = mid
    else lo = mid + 1
  }
  return lo
}

export function mergeMixedLayout(
  totalPieces: number,
  idx5: readonly number[],
  layout5: readonly KqmPiece[],
  idx4: readonly number[],
  layout4: readonly KqmPiece[]
): KqmPiece[] {
  const merged: KqmPiece[] = new Array(totalPieces)
  idx5.forEach((slot, i) => (merged[slot] = layout5[i]))
  idx4.forEach((slot, i) => (merged[slot] = layout4[i]))
  return merged
}

export function finishTierLayout(
  problem: KqmProblem,
  specs: readonly PieceSpec[],
  baseStats: Float64Array,
  col: readonly number[],
  rollVals: readonly number[],
  mains: KqmMains,
  layout: KqmPiece[],
  inexact?: boolean
): {
  rolls: KqmRolls
  score: KqmScore
  mains: KqmMains
  layout: KqmPiece[]
  inexact?: boolean
} {
  const n = allSubstatKeys.length
  const total = new Float64Array(n)
  const one = new Float64Array(n)
  const stats = new Float64Array(baseStats)
  for (let i = 0; i < specs.length; i++) {
    pieceRolls(layout[i], specs[i], one, true)
    for (let j = 0; j < n; j++) {
      total[j] += one[j]
      if (col[j] >= 0 && one[j] !== 0) stats[col[j]] += one[j] * rollVals[j]
    }
  }
  const rolls: KqmRolls = {}
  for (let j = 0; j < n; j++)
    if (total[j] > 1e-12) rolls[allSubstatKeys[j]] = total[j]
  return {
    rolls,
    score: scoreAt(problem, stats),
    mains,
    layout: withRandomRolls(layout, specs),
    ...(inexact && { inexact: true }),
  }
}

/** Tightens integer bounds `[lo, hi]` against `minSum <= sum x_i <= maxSum`. */
export function tightenSimplex(
  lo: Int32Array,
  hi: Int32Array,
  minSum: number,
  maxSum: number
): boolean {
  const g = lo.length
  for (let pass = 0; pass < 2; pass++) {
    let sumLo = 0
    let sumHi = 0
    for (let i = 0; i < g; i++) {
      if (lo[i] > hi[i]) return false
      sumLo += lo[i]
      sumHi += hi[i]
    }
    if (sumLo > maxSum || sumHi < minSum) return false
    let changed = false
    for (let i = 0; i < g; i++) {
      const nLo = minSum - (sumHi - hi[i])
      const nHi = maxSum - (sumLo - lo[i])
      if (nLo > lo[i]) {
        lo[i] = nLo
        changed = true
      }
      if (nHi < hi[i]) {
        hi[i] = nHi
        changed = true
      }
      if (lo[i] > hi[i]) return false
    }
    if (!changed) break
  }
  return true
}

/**
 * The nodes the spill search visits at most: past them it keeps the best layout found (never worse
 * than its warm start, the refined greedy one). A build reading 8 or more substats leaves it
 * 60-80 pieces a slot, ~10^9 combinations with little to prune: a Casual Full run took minutes,
 * every solve stopping even at 2M nodes; 10K costs about as much as the rest of the run.
 */
export const SPILL_NODES = 10_000

/** Exact piece-by-piece B&B fallback when random lines spill onto read stats (`share.read > 0`). */
export function solveSpillTierExact(
  problem: KqmProblem,
  specs: readonly PieceSpec[],
  baseStats: Float64Array,
  rollVals: readonly number[],
  wantedMask: number,
  analysis: KqmFormulaAnalysis | undefined,
  warm: { layout: KqmPiece[]; score: KqmScore } | undefined,
  limits: { lo: Int32Array; hi: Int32Array; limitedMask: number },
  cutoff?: KqmScore,
  nodeBudget = SPILL_NODES
): KqmPiece[] | undefined {
  const n = allSubstatKeys.length
  const P = specs.length
  const col = allSubstatKeys.map((k) => problem.columnOf(k))
  const monotone = analysis?.monotone ?? false
  const warmKept = !!warm && (!cutoff || betterScore(warm.score, cutoff))
  let incumbent = warmKept ? warm!.score : (cutoff ?? NEG_INF)
  let bestLayout: KqmPiece[] | undefined = warmKept ? warm!.layout : undefined
  const result = problem.spillTier?.(
    specs,
    baseStats,
    col,
    rollVals,
    wantedMask,
    monotone,
    limits,
    incumbent,
    nodeBudget
  )
  if (result === 'stopped') return warm?.layout
  if (result === 'unchanged') return bestLayout
  if (result) return result

  const pieceMaxRoll: Float64Array[] = specs.map((spec) => {
    const arr = new Float64Array(n)
    const wantedElig: SubstatKey[] = []
    const keptElig: SubstatKey[] = []
    let unread = 0
    for (const k of spec.eligible) {
      const isWanted = !!(wantedMask & (1 << SUBSTAT_INDEX[k]))
      if (isWanted) wantedElig.push(k)
      if (isWanted || spec.read?.has(k)) keptElig.push(k)
      else unread++
    }
    const { minLines, maxLines, rolls } = pieceSplit(spec, wantedElig.length)
    let lineMax = 0
    let readMax = 0
    for (let L = minLines; L <= maxLines; L++) {
      // (Custom's limited stats share the spill unevenly: as a bound, all of it on one stat)
      const share = randomShares(
        4 - L,
        spec.wantedUps + spec.randomUps - (rolls - L),
        unread,
        limits.limitedMask ? 1 : keptElig.length - L
      )
      if (L > 0) lineMax = Math.max(lineMax, 1 + share.lineUps + rolls - L)
      readMax = Math.max(readMax, share.read)
    }
    for (const k of keptElig)
      arr[SUBSTAT_INDEX[k]] =
        (wantedMask & (1 << SUBSTAT_INDEX[k])
          ? Math.max(lineMax, readMax)
          : readMax) * spec.scale
    return arr
  })
  const sufMaxRoll: Float64Array[] = Array.from(
    { length: P + 1 },
    () => new Float64Array(n)
  )
  for (let i = P - 1; i >= 0; i--)
    for (let j = 0; j < n; j++)
      sufMaxRoll[i][j] = sufMaxRoll[i + 1][j] + pieceMaxRoll[i][j]

  // (each stat's wanted rolls so far: Custom's limits hold them between their least and most)
  const placed = new Int32Array(n)
  const count = (piece: KqmPiece, sign: number) => {
    for (const k of piece.lines)
      placed[SUBSTAT_INDEX[k]] += sign * (1 + (piece.ups[k] ?? 0))
  }
  const over = () => {
    for (let j = 0; j < n; j++) if (placed[j] > limits.hi[j]) return true
    return false
  }
  const under = () => {
    for (let j = 0; j < n; j++) if (placed[j] < limits.lo[j]) return true
    return false
  }

  const stats = new Float64Array(baseStats)
  const curLayout: KqmPiece[] = new Array(P)
  const scratch = specs.map(() => new Float64Array(n))
  const ubStats = new Float64Array(baseStats.length)

  const genPieces = (spec: PieceSpec): KqmPiece[] => {
    const elig = spec.eligible.filter(
      (k) => wantedMask & (1 << SUBSTAT_INDEX[k])
    )
    const { minLines, maxLines, rolls } = pieceSplit(spec, elig.length)
    const out: KqmPiece[] = []
    const lines: SubstatKey[] = []
    const upCounts = new Int32Array(4)
    let L = 0
    let U = 0
    const genUps = (idx: number, rem: number) => {
      if (idx === L - 1) {
        upCounts[idx] = rem
        const ups: KqmRolls = {}
        for (let t = 0; t < L; t++)
          if (upCounts[t] > 0) ups[lines[t]] = upCounts[t]
        out.push({ lines: [...lines], ups })
        return
      }
      for (let u = 0; u <= rem; u++) {
        upCounts[idx] = u
        genUps(idx + 1, rem - u)
      }
    }
    const genLines = (start: number) => {
      if (lines.length === L) {
        if (L === 0) out.push({ lines: [], ups: {} })
        else genUps(0, U)
        return
      }
      for (let i = start; i <= elig.length - (L - lines.length); i++) {
        lines.push(elig[i])
        genLines(i + 1)
        lines.pop()
      }
    }
    for (L = minLines; L <= maxLines; L++) {
      U = rolls - L
      genLines(0)
    }
    return out
  }

  const allPieces = specs.map(genPieces)
  let nodes = 0
  let stopped = false
  const dfs = (i: number) => {
    if (stopped) return
    if (++nodes > nodeBudget) {
      stopped = true
      return
    }
    if (limits.limitedMask && over()) return
    if (i === P) {
      if (limits.limitedMask && under()) return
      const s = scoreAt(problem, stats)
      if (betterScore(s, incumbent)) {
        incumbent = s
        bestLayout = curLayout.map((p) => ({
          lines: [...p.lines],
          ups: { ...p.ups },
        }))
      }
      return
    }
    if (monotone) {
      ubStats.set(stats)
      const suf = sufMaxRoll[i]
      for (let j = 0; j < n; j++)
        if (col[j] >= 0 && suf[j] > 0) ubStats[col[j]] += suf[j] * rollVals[j]
      if (!canBeat(scoreAt(problem, ubStats), incumbent)) return
    }
    const rolls = scratch[i]
    for (const p of allPieces[i]) {
      curLayout[i] = p
      pieceRolls(p, specs[i], rolls, true)
      for (let j = 0; j < n; j++)
        if (col[j] >= 0 && rolls[j] !== 0)
          stats[col[j]] += rolls[j] * rollVals[j]
      count(p, 1)
      dfs(i + 1)
      count(p, -1)
      for (let j = 0; j < n; j++)
        if (col[j] >= 0 && rolls[j] !== 0)
          stats[col[j]] -= rolls[j] * rollVals[j]
    }
  }
  dfs(0)
  return bestLayout ?? (stopped ? warm?.layout : undefined)
}

export interface TierOuterGroup {
  pctPos: number
  flatPos: number
  maxPct: number
  maxFlat: number
  maxTotal: number
  max5Pct: number
  max5Flat: number
  max5Group: number
  max4Pct: number
  max4Flat: number
  max4Group: number
  pctCoversFlat: boolean
  pctCoversFlat5: boolean
  pctCoversFlat4: boolean
}

export function flatRollCap(
  specs: readonly PieceSpec[],
  packer: TierPacker,
  pctPos: number,
  flatPos: number
): number {
  const fMask = packer.eligMask[flatPos]
  const pMask = packer.eligMask[pctPos]
  let cap = 0
  for (let i = 0; i < specs.length; i++) {
    if (!((fMask >> i) & 1)) continue
    cap += (pMask >> i) & 1 ? 1 : 1 + packer.U[i]
  }
  return cap
}

export function buildGroupSubsetCaps(
  packer: TierPacker,
  groups: readonly TierOuterGroup[],
  erFixed: boolean,
  erPos: number,
  fixedEr: number
): { groupMask: number; cap: number }[] {
  const out: { groupMask: number; cap: number }[] = []
  for (const { subset, cap } of packer.restrictedSubsets) {
    let gm = 0
    for (let i = 0; i < groups.length; i++) {
      const grp = groups[i]
      const pIn = (packer.eligMask[grp.pctPos] & ~subset) === 0
      const fIn =
        grp.flatPos < 0 || (packer.eligMask[grp.flatPos] & ~subset) === 0
      if (pIn && fIn) gm |= 1 << i
    }
    if (gm !== 0) {
      const remCap =
        erFixed && (packer.eligMask[erPos] & ~subset) === 0
          ? cap - fixedEr
          : cap
      out.push({ groupMask: gm, cap: remCap })
    }
  }
  return out
}

export function applySubsetCaps(
  lo: Int32Array,
  hi: Int32Array,
  caps: readonly { groupMask: number; cap: number }[]
): boolean {
  const g = lo.length
  for (let t = 0; t < caps.length; t++) {
    const { groupMask, cap } = caps[t]
    let sLo = 0
    for (let i = 0; i < g; i++) if ((groupMask >> i) & 1) sLo += lo[i]
    if (sLo > cap) return false
    for (let i = 0; i < g; i++)
      if ((groupMask >> i) & 1) {
        const bound = cap - (sLo - lo[i])
        if (bound < hi[i]) hi[i] = bound
        if (hi[i] < lo[i]) return false
      }
  }
  return true
}

export function buildTierGroups(
  activePositions: readonly number[],
  wantedIndices: readonly number[],
  flatDom: Partial<Record<SubstatKey, SubstatKey>>,
  skipPositions: readonly number[],
  specs: readonly PieceSpec[],
  allPacker: TierPacker,
  mixed: boolean,
  specs5: readonly PieceSpec[],
  packer5: TierPacker,
  specs4: readonly PieceSpec[],
  packer4: TierPacker | undefined,
  Wrem: number
): TierOuterGroup[] {
  const consumed = new Set<number>(skipPositions)
  const groups: TierOuterGroup[] = []
  const W5 = packer5.totalRolls
  const W4 = packer4 ? packer4.totalRolls : 0
  for (const pos of activePositions) {
    if (consumed.has(pos)) continue
    const key = allSubstatKeys[wantedIndices[pos]]
    const domPct = flatDom[key]
    if (domPct) {
      const pctPos = wantedIndices.indexOf(SUBSTAT_INDEX[domPct])
      if (pctPos >= 0 && activePositions.includes(pctPos)) continue
    }
    let flatPos = -1
    for (const fPos of activePositions) {
      if (flatDom[allSubstatKeys[wantedIndices[fPos]]] === key) {
        flatPos = fPos
        consumed.add(fPos)
        break
      }
    }
    consumed.add(pos)
    const maxPct = allPacker.maxRolls[pos]
    const maxFlat =
      flatPos >= 0 ? flatRollCap(specs, allPacker, pos, flatPos) : 0
    const max5Pct = packer5.maxRolls[pos]
    const max5Flat =
      mixed && flatPos >= 0 ? flatRollCap(specs5, packer5, pos, flatPos) : 0
    const max4Pct = packer4 ? packer4.maxRolls[pos] : 0
    const max4Flat =
      mixed && packer4 && flatPos >= 0
        ? flatRollCap(specs4, packer4, pos, flatPos)
        : 0
    groups.push({
      pctPos: pos,
      flatPos,
      maxPct,
      maxFlat,
      maxTotal: Math.min(Wrem, maxPct + maxFlat),
      max5Pct,
      max5Flat,
      max5Group: mixed ? Math.min(W5, max5Pct + max5Flat) : maxPct + maxFlat,
      max4Pct,
      max4Flat,
      max4Group: mixed ? Math.min(W4, max4Pct + max4Flat) : 0,
      pctCoversFlat:
        flatPos >= 0 &&
        (allPacker.eligMask[flatPos] & ~allPacker.eligMask[pos]) === 0,
      pctCoversFlat5:
        mixed &&
        flatPos >= 0 &&
        (packer5.eligMask[flatPos] & ~packer5.eligMask[pos]) === 0,
      pctCoversFlat4:
        mixed &&
        !!packer4 &&
        flatPos >= 0 &&
        (packer4.eligMask[flatPos] & ~packer4.eligMask[pos]) === 0,
    })
  }
  return groups
}

export function tightenCoupledBox(
  groups: readonly TierOuterGroup[],
  capsAll: readonly { groupMask: number; cap: number }[],
  caps5: readonly { groupMask: number; cap: number }[],
  minOuterSum: number,
  maxOuterSum: number,
  minOuter5: number,
  maxOuter5: number,
  minOuter4: number,
  W4: number,
  mixed: boolean,
  loR: Int32Array,
  hiR: Int32Array,
  lo5?: Int32Array,
  hi5?: Int32Array
): boolean {
  const g = groups.length
  for (let pass = 0; pass < 2; pass++) {
    if (!tightenSimplex(loR, hiR, minOuterSum, maxOuterSum)) return false
    if (!applySubsetCaps(loR, hiR, capsAll)) return false
    if (!tightenSimplex(loR, hiR, minOuterSum, maxOuterSum)) return false
    if (!mixed || !lo5 || !hi5) return true
    let changed = false
    for (let i = 0; i < g; i++) {
      const nLo5 = loR[i] - groups[i].max4Group
      if (nLo5 > lo5[i]) (lo5[i] = nLo5), (changed = true)
      if (hiR[i] < hi5[i]) (hi5[i] = hiR[i]), (changed = true)
      if (lo5[i] > hi5[i]) return false
    }
    if (!tightenSimplex(lo5, hi5, minOuter5, maxOuter5)) return false
    if (!applySubsetCaps(lo5, hi5, caps5)) return false
    if (!tightenSimplex(lo5, hi5, minOuter5, maxOuter5)) return false
    let sumLo4 = 0
    let sumHi4 = 0
    for (let i = 0; i < g; i++) {
      if (lo5[i] > loR[i]) (loR[i] = lo5[i]), (changed = true)
      const nHiR = hi5[i] + groups[i].max4Group
      if (nHiR < hiR[i]) (hiR[i] = nHiR), (changed = true)
      if (loR[i] > hiR[i]) return false
      const l4 = Math.max(0, loR[i] - hi5[i])
      const h4 = Math.min(groups[i].max4Group, hiR[i] - lo5[i])
      if (l4 > h4) return false
      sumLo4 += l4
      sumHi4 += h4
    }
    if (sumLo4 > W4 || sumHi4 < minOuter4) return false
    if (!changed) break
  }
  return true
}

/** Nodes visited at most by the non-monotone fallback before stopping with the best/Quick layout. */
export const NON_MONO_NODES = 100_000

/** Exhaustive enumeration over packable uniform roll vectors (non-monotone fallback, budgeted). */
export function enumNonMonoUniform(
  problem: KqmProblem,
  packer: TierPacker,
  baseStats: Float64Array,
  cols: readonly number[],
  steps: readonly number[],
  startIncumbent: KqmScore,
  /** Each stat's least and most rolls (Custom's set wanted rolls; absent: none) */
  bounds?: { lo: ArrayLike<number>; hi: ArrayLike<number> },
  nodeBudget = NON_MONO_NODES
): { counts?: Int32Array; score: KqmScore; stopped: boolean } {
  const result = problem.nonMonoTier?.(
    packer,
    baseStats,
    cols,
    steps,
    startIncumbent,
    bounds,
    nodeBudget
  )
  if (result) return result
  const m = packer.statCount
  const stats = new Float64Array(baseStats)
  const cur = new Int32Array(m)
  const best = new Int32Array(m)
  let incumbent = startIncumbent
  let found = false
  let nodes = 0
  let stopped = false
  const sufMax = new Int32Array(m + 1)
  for (let k = m - 1; k >= 0; k--)
    sufMax[k] = sufMax[k + 1] + packer.maxRolls[k]
  const dfs = (k: number, rem: number) => {
    if (stopped) return
    if (++nodes > nodeBudget) {
      stopped = true
      return
    }
    if (k === m) {
      if (rem !== 0 || !packer.isPackable(cur)) return
      const s = scoreAt(problem, stats)
      if (betterScore(s, incumbent)) {
        incumbent = s
        best.set(cur)
        found = true
      }
      return
    }
    const loV = Math.max(0, rem - sufMax[k + 1], bounds ? bounds.lo[k] : 0)
    const hiV = Math.min(rem, packer.maxRolls[k])
    const c = cols[k]
    for (let v = loV; v <= hiV; v++) {
      cur[k] = v
      if (c >= 0) stats[c] = baseStats[c] + v * steps[k]
      dfs(k + 1, rem - v)
      if (stopped) return
    }
  }
  dfs(0, packer.totalRolls)
  return { counts: found ? best : undefined, score: incumbent, stopped }
}

/**
 * Exhaustive enumeration over packable `(R5, R4)` pairs (non-monotone mixed fallback, budgeted),
 * each stat's 5★ and 4★ rolls together within Custom's set wanted rolls (`bounds`) as it goes
 */
export function enumNonMonoMixed(
  problem: KqmProblem,
  packer5: TierPacker,
  packer4: TierPacker,
  baseStats: Float64Array,
  cols: readonly number[],
  rVals: readonly number[],
  scaleHi: number,
  scaleLo: number,
  startIncumbent: KqmScore,
  /** Each stat's least and most rolls on both rarities together (Custom's set ones; absent: none) */
  bounds?: { lo: ArrayLike<number>; hi: ArrayLike<number> },
  nodeBudget = NON_MONO_NODES
): { r5?: Int32Array; r4?: Int32Array; score: KqmScore; stopped: boolean } {
  const result = problem.nonMonoTier?.(
    packer5,
    baseStats,
    cols,
    rVals,
    startIncumbent,
    bounds,
    nodeBudget,
    packer4,
    scaleHi,
    scaleLo
  )
  if (result) {
    const { counts: r5, r4, score, stopped } = result
    return { r5, r4, score, stopped }
  }
  const m = packer5.statCount
  const stats = new Float64Array(baseStats)
  const curR5 = new Int32Array(m)
  const curR4 = new Int32Array(m)
  const bestR5 = new Int32Array(m)
  const bestR4 = new Int32Array(m)
  let incumbent = startIncumbent
  let found = false
  let nodes = 0
  let stopped = false
  const suf5 = new Int32Array(m + 1)
  const suf4 = new Int32Array(m + 1)
  for (let k = m - 1; k >= 0; k--) {
    suf5[k] = suf5[k + 1] + packer5.maxRolls[k]
    suf4[k] = suf4[k + 1] + packer4.maxRolls[k]
  }
  const dfs4 = (k: number, rem4: number) => {
    if (stopped) return
    if (++nodes > nodeBudget) {
      stopped = true
      return
    }
    if (k === m) {
      if (rem4 !== 0 || !packer4.isPackable(curR4)) return
      const s = scoreAt(problem, stats)
      if (betterScore(s, incumbent)) {
        incumbent = s
        bestR5.set(curR5)
        bestR4.set(curR4)
        found = true
      }
      return
    }
    const loV = Math.max(
      0,
      rem4 - suf4[k + 1],
      bounds ? bounds.lo[k] - curR5[k] : 0
    )
    const hiV = Math.min(
      rem4,
      packer4.maxRolls[k],
      bounds ? bounds.hi[k] - curR5[k] : rem4
    )
    const c = cols[k]
    for (let v = loV; v <= hiV; v++) {
      curR4[k] = v
      if (c >= 0)
        stats[c] = baseStats[c] + (curR5[k] * scaleHi + v * scaleLo) * rVals[k]
      dfs4(k + 1, rem4 - v)
      if (stopped) return
    }
  }
  const dfs5 = (k: number, rem5: number) => {
    if (stopped) return
    if (++nodes > nodeBudget) {
      stopped = true
      return
    }
    if (k === m) {
      if (rem5 !== 0 || !packer5.isPackable(curR5)) return
      dfs4(0, packer4.totalRolls)
      return
    }
    const loV = Math.max(
      0,
      rem5 - suf5[k + 1],
      bounds ? bounds.lo[k] - packer4.maxRolls[k] : 0
    )
    const hiV = Math.min(rem5, packer5.maxRolls[k])
    for (let v = loV; v <= hiV; v++) {
      curR5[k] = v
      dfs5(k + 1, rem5 - v)
      if (stopped) return
    }
  }
  dfs5(0, packer5.totalRolls)
  return {
    r5: found ? bestR5 : undefined,
    r4: found ? bestR4 : undefined,
    score: incumbent,
    stopped,
  }
}
