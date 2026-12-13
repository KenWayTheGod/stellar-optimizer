import type { KqmProblem, KqmScore } from './problem.js'
import { betterScore, DEFICIT_TOL, scoreAt } from './problem.js'

export const NEG_INF: KqmScore = {
  total: Number.NEGATIVE_INFINITY,
  deficit: Number.POSITIVE_INFINITY,
}

/** Strict upper-bound test with tighter total margin than `betterScore` so ULP drift never prunes. */
export const canBeat = (ub: KqmScore, inc: KqmScore) =>
  ub.deficit < inc.deficit - DEFICIT_TOL ||
  (ub.deficit <= inc.deficit + DEFICIT_TOL &&
    ub.total > inc.total + Math.abs(inc.total) * 1e-13)

/** Strict score comparison without `betterScore`'s 1e-12 tie tolerance, for discrete concave search. */
const strictlyBetter = (a: KqmScore, b: KqmScore) =>
  a.deficit < b.deficit - DEFICIT_TOL ||
  (a.deficit <= b.deficit + DEFICIT_TOL && a.total > b.total)

export interface CritOptim {
  crCol: number
  cdCol: number
  crStep: number
  cdStep: number
  maxCr: number
  maxCd: number
  concave: boolean
  /** Warm hint: last `rCr` that beat the incumbent, probed first to speed up passing boxes. */
  lastHitCr?: number
}

function evalCritPair(
  problem: KqmProblem,
  baseStats: Float64Array,
  stats: Float64Array,
  crit: CritOptim,
  rCr: number,
  rCd: number
): KqmScore {
  if (crit.crCol >= 0)
    stats[crit.crCol] = baseStats[crit.crCol] + rCr * crit.crStep
  if (crit.cdCol >= 0)
    stats[crit.cdCol] = baseStats[crit.cdCol] + rCd * crit.cdStep
  return scoreAt(problem, stats)
}

/**
 * Finds the exact optimal `(rCr, rCd)` split with `rCr + rCd = total` (within `[loCr, hiCr]`).
 * Uses discrete concave binary search when `crit.concave` is proven, monotone 1D B&B when
 * `crMono` is proven (100% exact without concavity), and linear scan otherwise.
 */
export function bestCritSplit(
  problem: KqmProblem,
  baseStats: Float64Array,
  stats: Float64Array,
  crit: CritOptim,
  total: number,
  isCrOk?: (rCr: number) => boolean,
  crMono = false,
  minThreshold?: KqmScore,
  minCr = 0,
  maxCr = crit.maxCr
): { rCr: number; score: KqmScore } | undefined {
  const loCr = Math.max(minCr, total - crit.maxCd)
  const hiCr = Math.min(total, maxCr)
  if (loCr > hiCr) return undefined

  const evalAt = (rCr: number): KqmScore =>
    evalCritPair(problem, baseStats, stats, crit, rCr, total - rCr)

  if (crit.concave) {
    if (minThreshold) {
      const corner = evalCritPair(
        problem,
        baseStats,
        stats,
        crit,
        hiCr,
        total - loCr
      )
      if (!canBeat(corner, minThreshold)) return undefined
    }
    let lo = loCr
    let hi = hiCr
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      const s1 = evalAt(mid)
      const s2 = evalAt(mid + 1)
      if (strictlyBetter(s2, s1)) lo = mid + 1
      else hi = mid
    }
    const peak = lo
    if (!isCrOk || isCrOk(peak)) {
      crit.lastHitCr = peak
      return { rCr: peak, score: evalAt(peak) }
    }
    let best: { rCr: number; score: KqmScore } | undefined
    for (let r = peak - 1; r >= loCr; r--) {
      if (isCrOk(r)) {
        best = { rCr: r, score: evalAt(r) }
        break
      }
    }
    for (let r = peak + 1; r <= hiCr; r++) {
      if (isCrOk(r)) {
        const s = evalAt(r)
        if (!best || betterScore(s, best.score)) best = { rCr: r, score: s }
        break
      }
    }
    if (best) crit.lastHitCr = best.rCr
    return best
  }

  if (crMono) {
    let best: { rCr: number; score: KqmScore } | undefined
    let thresh: KqmScore = minThreshold ?? NEG_INF
    const corner0 = evalCritPair(
      problem,
      baseStats,
      stats,
      crit,
      hiCr,
      total - loCr
    )
    if (minThreshold && !canBeat(corner0, thresh)) return undefined

    let skipHint = -1
    const probe = (r: number) => {
      if (r === skipHint) return
      if (isCrOk && !isCrOk(r)) return
      const s = evalAt(r)
      if (!best) {
        if (!minThreshold || betterScore(s, minThreshold)) {
          best = { rCr: r, score: s }
          thresh = s
        }
      } else if (betterScore(s, best.score)) {
        best = { rCr: r, score: s }
        thresh = s
      }
    }

    if (crit.lastHitCr !== undefined) {
      const hint = Math.max(loCr, Math.min(hiCr, crit.lastHitCr))
      probe(hint)
      skipHint = hint
    }

    const search = (a: number, b: number, ub: KqmScore) => {
      if ((best || minThreshold) && !canBeat(ub, thresh)) return
      if (a === b) {
        probe(a)
        return
      }
      if (b === a + 1) {
        probe(a)
        probe(b)
        return
      }
      if (b === a + 2) {
        probe(a + 1)
        probe(a)
        probe(b)
        return
      }
      const mid = (a + b) >> 1
      probe(mid)
      const ubL =
        mid - 1 > a
          ? evalCritPair(problem, baseStats, stats, crit, mid - 1, total - a)
          : undefined
      if (mid - 1 === a) probe(a)
      const ubR =
        mid + 1 < b
          ? evalCritPair(problem, baseStats, stats, crit, b, total - (mid + 1))
          : undefined
      if (mid + 1 === b) probe(b)
      const goL = !!ubL && (!(best || minThreshold) || canBeat(ubL, thresh))
      const goR = !!ubR && (!(best || minThreshold) || canBeat(ubR, thresh))
      if (goL && goR) {
        if (betterScore(ubR, ubL)) {
          search(mid + 1, b, ubR)
          if (!(best || minThreshold) || canBeat(ubL, thresh))
            search(a, mid - 1, ubL)
        } else {
          search(a, mid - 1, ubL)
          if (!(best || minThreshold) || canBeat(ubR, thresh))
            search(mid + 1, b, ubR)
        }
      } else if (goL) {
        search(a, mid - 1, ubL)
      } else if (goR) {
        search(mid + 1, b, ubR)
      }
    }

    search(loCr, hiCr, corner0)
    if (best) crit.lastHitCr = best.rCr
    return best
  }

  let best: { rCr: number; score: KqmScore } | undefined
  for (let r = loCr; r <= hiCr; r++) {
    if (isCrOk && !isCrOk(r)) continue
    const s = evalAt(r)
    if (!best || betterScore(s, best.score)) best = { rCr: r, score: s }
  }
  return best
}

/**
 * Exact decision test: returns `true` iff `max_{rCr + rCd <= cBudget} score(rCr, rCd)` can beat
 * `incumbent`. When both `CR` and `CD` are monotone non-decreasing (`crMono`), uses warm-hint
 * probing, 1-eval corner pruning, and zero-duplicate 1D B&B with immediate early exit.
 */
export function critCanBeat(
  problem: KqmProblem,
  baseStats: Float64Array,
  stats: Float64Array,
  crit: CritOptim,
  cBudget: number,
  crMono: boolean,
  incumbent: KqmScore,
  minCr = 0,
  maxCr = crit.maxCr
): boolean {
  if (cBudget < 0) return false
  if (crMono) {
    const cMax = Math.min(maxCr + crit.maxCd, cBudget)
    const loCr = Math.max(minCr, cMax - crit.maxCd)
    const hiCr = Math.min(cMax, maxCr)
    if (loCr > hiCr) return false

    let skipHint = -1
    if (crit.lastHitCr !== undefined) {
      const hint = Math.max(loCr, Math.min(hiCr, crit.lastHitCr))
      if (
        canBeat(
          evalCritPair(problem, baseStats, stats, crit, hint, cMax - hint),
          incumbent
        )
      ) {
        crit.lastHitCr = hint
        return true
      }
      if (loCr === hiCr) return false
      skipHint = hint
    }

    const corner0 = evalCritPair(
      problem,
      baseStats,
      stats,
      crit,
      hiCr,
      cMax - loCr
    )
    if (!canBeat(corner0, incumbent)) return false
    if (loCr === hiCr) {
      crit.lastHitCr = loCr
      return true
    }

    if (crit.concave) {
      let lo = loCr
      let hi = hiCr
      while (lo < hi) {
        const mid = (lo + hi) >> 1
        const s1 = evalCritPair(
          problem,
          baseStats,
          stats,
          crit,
          mid,
          cMax - mid
        )
        if (canBeat(s1, incumbent)) {
          crit.lastHitCr = mid
          return true
        }
        const s2 = evalCritPair(
          problem,
          baseStats,
          stats,
          crit,
          mid + 1,
          cMax - (mid + 1)
        )
        if (canBeat(s2, incumbent)) {
          crit.lastHitCr = mid + 1
          return true
        }
        if (strictlyBetter(s2, s1)) lo = mid + 1
        else hi = mid
      }
      if (
        canBeat(
          evalCritPair(problem, baseStats, stats, crit, lo, cMax - lo),
          incumbent
        )
      ) {
        crit.lastHitCr = lo
        return true
      }
      return false
    }

    const checkPt = (r: number): boolean => {
      if (r === skipHint) return false
      if (
        canBeat(
          evalCritPair(problem, baseStats, stats, crit, r, cMax - r),
          incumbent
        )
      ) {
        crit.lastHitCr = r
        return true
      }
      return false
    }

    const search = (a: number, b: number): boolean => {
      if (a === b) return checkPt(a)
      if (b === a + 1) return checkPt(a) || checkPt(b)
      if (b === a + 2) return checkPt(a + 1) || checkPt(a) || checkPt(b)
      const mid = (a + b) >> 1
      if (checkPt(mid)) return true
      let ubL: KqmScore | undefined
      if (mid - 1 === a) {
        if (checkPt(a)) return true
      } else if (mid > a) {
        ubL = evalCritPair(problem, baseStats, stats, crit, mid - 1, cMax - a)
      }
      let ubR: KqmScore | undefined
      if (mid + 1 === b) {
        if (checkPt(b)) return true
      } else if (mid < b) {
        ubR = evalCritPair(problem, baseStats, stats, crit, b, cMax - (mid + 1))
      }
      const goL = !!ubL && canBeat(ubL, incumbent)
      const goR = !!ubR && canBeat(ubR, incumbent)
      if (!goL && !goR) return false
      if (ubL && ubR && goL && goR) {
        if (betterScore(ubR, ubL))
          return search(mid + 1, b) || search(a, mid - 1)
        return search(a, mid - 1) || search(mid + 1, b)
      }
      return goL ? search(a, mid - 1) : search(mid + 1, b)
    }
    return search(loCr, hiCr)
  }

  const hiCr = Math.min(maxCr, cBudget)
  for (let rCr = minCr; rCr <= hiCr; rCr++) {
    const rCd = Math.min(crit.maxCd, cBudget - rCr)
    const s = evalCritPair(problem, baseStats, stats, crit, rCr, rCd)
    if (canBeat(s, incumbent)) return true
  }
  return false
}

/**
 * Exact upper bound over `(rCr, rCd)` with `rCr + rCd <= cBudget` when `CD` is proven monotone
 * non-decreasing.
 */
export function critBoxUpperBound(
  problem: KqmProblem,
  baseStats: Float64Array,
  stats: Float64Array,
  crit: CritOptim,
  cBudget: number,
  crMono: boolean
): KqmScore {
  if (cBudget < 0) return NEG_INF
  if (crMono) {
    const cMax = Math.min(crit.maxCr + crit.maxCd, cBudget)
    const res = bestCritSplit(
      problem,
      baseStats,
      stats,
      crit,
      cMax,
      undefined,
      true
    )
    return res ? res.score : NEG_INF
  }
  const hiCr = Math.min(crit.maxCr, cBudget)
  let best = NEG_INF
  for (let rCr = 0; rCr <= hiCr; rCr++) {
    const rCd = Math.min(crit.maxCd, cBudget - rCr)
    const s = evalCritPair(problem, baseStats, stats, crit, rCr, rCd)
    if (betterScore(s, best)) best = s
  }
  return best
}

export interface MixedErPair {
  r5: number
  total: number
}

/**
 * Minimal `(r5, total)` frontier for pure-constraint ER on mixed 4★/5★ sets when zero deficit is
 * achievable and every active non-ER stat is monotone↑ (so any excess ER roll can always be shifted
 * to a damage stat on the same piece).
 */
export function buildMixedErFrontier(
  problem: KqmProblem,
  workBase: Float64Array,
  erCol: number,
  erVal: number,
  max5: number,
  max4: number,
  scaleHi: number,
  scaleLo: number
): MixedErPair[] | undefined {
  if (erCol < 0) return undefined
  if (problem.mixedTier)
    return problem.mixedTier.frontier(
      workBase,
      erCol,
      erVal,
      max5,
      max4,
      scaleHi,
      scaleLo
    )
  const probe = new Float64Array(workBase)
  const okAt = (r5: number, r4: number): boolean => {
    probe[erCol] = workBase[erCol] + (r5 * scaleHi + r4 * scaleLo) * erVal
    return scoreAt(problem, probe).deficit <= DEFICIT_TOL
  }
  if (!okAt(max5, max4)) return undefined

  const pairs: MixedErPair[] = []
  let prevR4 = Number.POSITIVE_INFINITY
  for (let r5 = 0; r5 <= max5; r5++) {
    if (!okAt(r5, max4)) continue
    let lo = 0
    let hi = Math.min(max4, prevR4)
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (okAt(r5, mid)) hi = mid
      else lo = mid + 1
    }
    if (lo < prevR4) {
      pairs.push({ r5, total: r5 + lo })
      prevR4 = lo
      if (lo === 0) break
    }
  }
  return pairs.length > 0 ? pairs : undefined
}

/** Tightens `(loR, hiR, lo5, hi5)` for `erGrpIdx` to surviving pairs on its minimal ER frontier. */
export function tightenMixedErFrontier(
  frontier: readonly MixedErPair[],
  erGrpIdx: number,
  loR: Int32Array,
  hiR: Int32Array,
  lo5: Int32Array,
  hi5: Int32Array
): boolean {
  let minR = Number.POSITIVE_INFINITY
  let maxR = Number.NEGATIVE_INFINITY
  let min5 = Number.POSITIVE_INFINITY
  let max5 = Number.NEGATIVE_INFINITY
  const lR = loR[erGrpIdx]
  const hR = hiR[erGrpIdx]
  const l5 = lo5[erGrpIdx]
  const h5 = hi5[erGrpIdx]
  for (let i = 0; i < frontier.length; i++) {
    const { r5, total } = frontier[i]
    if (r5 >= l5 && r5 <= h5 && total >= lR && total <= hR) {
      if (total < minR) minR = total
      if (total > maxR) maxR = total
      if (r5 < min5) min5 = r5
      if (r5 > max5) max5 = r5
    }
  }
  if (minR > maxR) return false
  loR[erGrpIdx] = minR
  hiR[erGrpIdx] = maxR
  lo5[erGrpIdx] = min5
  hi5[erGrpIdx] = max5
  return true
}
