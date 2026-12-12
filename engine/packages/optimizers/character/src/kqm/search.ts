import type { SubstatKey } from '@genshin-optimizer/gi/consts'
import { solveKqmsExact } from './exactKqms.js'
import { finishScreen, kqmsAllocator, screenRolls } from './kqmsAllocator.js'
import type {
  KqmMains,
  KqmMainValues,
  KqmPiece,
  KqmRolls,
  KqmSets,
} from './pieces.js'
import { kqmRarity } from './pieces.js'
import type { KqmProblem, KqmScore } from './problem.js'
import { betterScore, compareScores, DEFICIT_TOL } from './problem.js'
import type { PlacedRolls } from './rolls.js'
import { placeRolls, placeRollsWithCutoff } from './rolls.js'
import { kqmTier, MAINS_SEARCHED } from './standards.js'

/*
 * The KQM search kernel (this file, `standards`, `pieces`, `problem` and `rolls`): a member's
 * free rolls, main stats and sets for one compiled problem (the team's damage as a function of
 * that member's artifact stats). It has no database or sheet code, so that it also runs in the
 * KQM workers (`worker.ts`).
 */

/**
 * Main stat choices that score the same for this problem count once: a main stat nothing reads
 * (an HP% sands for an ATK scaler) is as good as any other unread one, and the three slots' main
 * stats in another order are the same build, unless the tier gives the slots different rolls (a
 * Custom one whose rolls do not split evenly over five pieces). The first of each kind is kept (the
 * one the full search would pick on a tie). A main stat Custom's own rolls are on counts as read:
 * it leaves them less room.
 */
export function distinctMains(
  problem: KqmProblem,
  mains: readonly KqmMains[]
): KqmMains[] {
  const tier = kqmTier(problem.standard)
  const pieces = tier?.pieces
  const alike =
    !pieces ||
    pieces
      .slice(2)
      .every((p) => p.lines === pieces[2].lines && p.ups === pieces[2].ups)
  const seen = new Set<string>()
  return mains.filter((m) => {
    const keys = [m.sands, m.goblet, m.circlet].map((k) =>
      problem.scales.has(k) || tier?.own?.[k as SubstatKey] ? k : '-'
    )
    const id = (alike ? keys.sort() : keys).join('+')
    if (seen.has(id)) return false
    seen.add(id)
    return true
  })
}

export interface KqmSetSearch {
  mains: KqmMains
  rolls: KqmRolls
  /** A tier's pieces */
  layout?: KqmPiece[]
  score: KqmScore
  /** Builds tried (main stats screened and refined) */
  tried: number
  /** True when an exact search hit a fallback budget and is not proven optimal */
  inexact?: boolean
}

/**
 * The best main stats and rolls with these sets: in quick mode every main stat choice is screened
 * with greedy rolls and the best few refined; in `exact` mode every distinct main stat choice is
 * solved globally and exactly (sorted by quick screen so the best main stat sets a tight cutoff).
 */
export function searchSet(
  problem: KqmProblem,
  sets: KqmSets,
  mains: readonly KqmMains[],
  mainValues: KqmMainValues,
  mainsSearched?: number,
  exact = false
): KqmSetSearch | undefined {
  const choices = distinctMains(problem, mains)
  const limit = mainsSearched ?? (exact ? choices.length : MAINS_SEARCHED)
  const four = kqmRarity(sets, mainValues).four
  const fourStar = exact && limit >= choices.length && four >= 4
  // Four-star sets can choose a different off-piece during refinement.
  const allocate =
    four < 4 && !kqmTier(problem.standard)
      ? kqmsAllocator(problem, sets, mainValues)
      : undefined
  const screenScore = (m: KqmMains): KqmScore => {
    if (four < 4) {
      const score = problem.screenTier?.(sets, m, mainValues)
      if (score) return score
    }
    if (fourStar && !m.off) {
      const repOff = m.sands === 'enerRech_' ? 'sands' : 'circlet'
      const s = placeRolls(
        problem,
        sets,
        { ...m, off: repOff },
        mainValues,
        false
      ).score
      if (s.deficit <= DEFICIT_TOL || repOff === 'sands') return s
      return placeRolls(
        problem,
        sets,
        { ...m, off: 'sands' },
        mainValues,
        false
      ).score
    }
    return placeRolls(problem, sets, m, mainValues, false).score
  }
  const kept = choices
    // Allocate the roll budget before screening: an ATK sands can satisfy ER via substats.
    .map((mains) => {
      const screen = allocate && screenRolls(allocate(mains))
      return { mains, screen, score: screen?.score ?? screenScore(mains) }
    })
    .sort((a, b) => compareScores(a.score, b.score))
    .slice(0, limit)
  let best: KqmSetSearch | undefined
  let inexact = false
  const markInexact = () => {
    inexact = true
  }
  for (const { mains: m, score: quickScore, screen } of kept) {
    // (with four 4★ pieces, its main stats come back with the 5★ off-piece's slot)
    // (none: main stats no layout of Custom's set wanted rolls fits, or none better in `exact`)
    const found: PlacedRolls | undefined = screen
      ? exact
        ? solveKqmsExact(screen.plan, sets, mainValues, best?.score, screen)
        : finishScreen(screen, true)
      : placeRollsWithCutoff(
          problem,
          sets,
          m,
          mainValues,
          true,
          exact,
          exact ? best?.score : undefined,
          exact ? quickScore : undefined,
          exact ? markInexact : undefined
        )
    if (!found) continue
    if (found.inexact) inexact = true
    const { rolls, score, mains: placed, layout } = found
    if (!best || betterScore(score, best.score))
      best = {
        mains: placed,
        rolls,
        ...(layout && { layout }),
        score,
        tried: 0,
      }
  }
  if (best) {
    best.tried = choices.length + kept.length
    if (inexact) best.inexact = true
  }
  return best
}
