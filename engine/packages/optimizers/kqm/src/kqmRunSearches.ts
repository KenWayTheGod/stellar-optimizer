import { isFavonius } from '@genshin-optimizer/engine/energy'
import { TeamOptCancelled } from '@genshin-optimizer/engine/optimizers/team'
import { isSacrificialWeapon } from '@genshin-optimizer/engine/sim'
import type { KqmPlayed } from '@genshin-optimizer/engine/team'
import type { CharacterKey } from '@genshin-optimizer/gi/consts'
import type {
  KqmMains,
  KqmSetSearch,
  KqmSets,
  KqmSetTask,
} from '@genshin-optimizer/gi/solver'
import {
  compareScores,
  DEFICIT_TOL,
  distinctMains,
  KqmSearchCancelled,
  kqmFourStarPieces,
  queueKqmSetTasks,
  scoreOf,
  searchSet,
} from '@genshin-optimizer/gi/solver'
import type { KqmRunRequest } from './kqm'
import { kqmMainValues, kqmSetsId, kqmValues, pref } from './kqmArtifacts'
import { buildKqmProblem } from './kqmBuild'
import type { KqmRunProblems } from './kqmRunProblems'
import type { KqmRunSettings } from './kqmRunSettings'
import { createProblemScreener } from './kqmScreen'
import {
  PROBLEMS_KEPT,
  SEARCHES_KEPT,
  SETS_SEARCHED,
  SETTLE_AGAIN,
  TWO_PIECE_CLASSES,
  twoPieceClasses,
} from './kqmSearchSizes'
import type { MemberSpace, Problem, Score } from './kqmSpace'
import { better, compile } from './kqmSpace'
import { kqmOwnSettings, kqmProblemAttacks, kqmSimGear } from './kqmTeam'
import type {
  KqmBuild,
  KqmRanking,
  KqmResult,
  KqmStep,
  KqmWeapon,
} from './kqmTypes'

export interface Counter {
  done: number
  total: number
  onDone?: () => void
}

/**
 * The run's searches and the progress it shows: set and artifact searches (queued on the workers,
 * kept per way of playing), the problem for a member's weapon among the others' builds, the
 * rotation as played with candidate builds, and the teammates' re-searches after a change
 */
export function createKqmRunSearches(
  runSettings: KqmRunSettings,
  runProblems: KqmRunProblems,
  {
    comparison,
    database,
    from,
    gender,
    inline,
    isCancelled,
    mainsSearched,
    maxRounds,
    onStep,
    skipRankings,
    teamId,
    teamOpt,
  }: {
    comparison: KqmRunRequest['comparison']
    database: KqmRunRequest['database']
    from: KqmRunRequest['from']
    gender: KqmRunRequest['gender']
    inline: KqmRunRequest['inline']
    isCancelled: NonNullable<KqmRunRequest['isCancelled']>
    mainsSearched: KqmRunRequest['mainsSearched']
    maxRounds: NonNullable<KqmRunRequest['maxRounds']>
    onStep: KqmRunRequest['onStep']
    skipRankings: KqmRunRequest['skipRankings']
    teamId: KqmRunRequest['teamId']
    teamOpt: KqmRunRequest['teamOpt']
  }
) {
  const {
    attacksNow,
    calculator,
    calculatorFor,
    kqm,
    optimized,
    replay,
    rotationTimeNow,
    standardOf,
  } = runSettings
  const {
    RANK_UNITS,
    bonusStats,
    builder,
    candidatesOf,
    ceilingOf,
    characters,
    conditionalOverrides,
    conditionals,
    constellations,
    filtersFor,
    gearOf,
    problemKey,
    rankedMembers,
    setsOf,
    spaces,
    steps,
    work,
  } = runProblems

  const progressState = {
    ceiling: ceilingOf(0),
    improving: false,
    plannedRounds: Math.min(maxRounds, 2),
    tried: 0,
  }
  let shown = 0
  // when more work is planned (another round), the rest of the line is shared out from where
  // it is, so that it keeps moving instead of waiting for the estimate to catch up
  let rebase = { shown: 0, units: 0, total: 0, ceiling: progressState.ceiling }
  const emit = (
    step: Omit<KqmStep, 'maxRounds' | 'progress' | 'tried'>,
    units: number
  ) => {
    const total =
      progressState.plannedRounds * steps + RANK_UNITS * rankedMembers.length
    if (total !== rebase.total || progressState.ceiling !== rebase.ceiling)
      rebase = { shown, units, total, ceiling: progressState.ceiling }
    const left = total - rebase.units
    const progress =
      left > 0
        ? rebase.shown +
          ((progressState.ceiling - rebase.shown) * (units - rebase.units)) /
            left
        : progressState.ceiling
    shown = Math.max(shown, Math.min(progressState.ceiling, progress))
    return onStep?.({
      ...step,
      ...(progressState.improving &&
        step.phase === 'search' && { improving: true }),
      maxRounds,
      progress: shown,
      tried: progressState.tried,
    })
  }
  const cancelled = (e: unknown) =>
    e instanceof KqmSearchCancelled ? new TeamOptCancelled() : e

  /** A set's search (main stats and rolls), in a worker; each one once per run */
  const setSearches = new Map<string, Promise<KqmSetSearch | undefined>>()
  const exactRolls = !!kqm.fullSearch
  const choices = new WeakMap<Problem, KqmMains[]>()
  function mainsFor(ck: CharacterKey, problem: Problem) {
    let mains = choices.get(problem)
    if (!mains) {
      mains = distinctMains(problem, spaces.get(ck)!.mains)
      choices.set(problem, mains)
    }
    return mains
  }
  const setSearch = (
    ck: CharacterKey,
    problem: Problem,
    sets: KqmSets,
    counter?: Counter
  ) => {
    // Only set counts read by the formula and the rarity mix affect the roll search.
    const relevant = Object.fromEntries(
      Object.entries(sets).filter(([key]) => problem.scales.has(key))
    )
    const four = kqmFourStarPieces(sets, kqmMainValues())
    const key = `${problem.spec.id}|${four}|${kqmSetsId(relevant)}|${mainsSearched ?? 'default'}|${exactRolls}`
    let search = setSearches.get(key)
    // (searched before, in the run or an earlier comparison)
    if (!search && work.value.searches.has(key)) {
      search = Promise.resolve(work.value.searches.get(key))
      setSearches.set(key, search)
    }
    if (!search) {
      const task: KqmSetTask = {
        problem: problem.spec,
        local: problem,
        sets,
        mains: mainsFor(ck, problem),
        ...(mainsSearched !== undefined && { mainsSearched }),
        ...(exactRolls && { exact: true }),
      }
      const { searches } = work.value
      const rawSearch = inline
        ? Promise.resolve(
            searchSet(
              problem,
              sets,
              task.mains,
              kqmMainValues(),
              mainsSearched,
              exactRolls
            )
          )
        : queueKqmSetTasks([task], kqmMainValues(), isCancelled)[0]
      search = rawSearch.then((r) => {
        progressState.tried += r?.tried ?? 0
        // (kept for the comparisons after; the oldest go first)
        searches.set(key, r)
        if (searches.size > SEARCHES_KEPT)
          searches.delete(searches.keys().next().value!)
        return r
      })
      // (a search nobody waits for any more, after a cancel, is no error)
      search.catch(() => undefined)
      setSearches.set(key, search)
    }
    if (counter) {
      counter.total++
      search.then(
        () => {
          counter.done++
          counter.onDone?.()
        },
        () => undefined
      )
    }
    return search
  }

  /**
   * 4-piece sets, and 2+2 of the best 2-piece bonuses: sets with the same bonus are one class
   * (named by the best-known set), paired with another class or with a second set of its own (two
   * 2-piece ATK sets stack: Gladiator's Finale + Shimenawa's Reminiscence)
   */
  const setCombos = (
    problem: Problem,
    space: MemberSpace,
    current: KqmBuild,
    screen?: (sets: KqmSets) => Score
  ): KqmSets[] => {
    const value = screen ?? createProblemScreener(problem, current, space.mains)
    const kept = twoPieceClasses(
      space.two,
      (k) => value({ [k]: 2 }),
      value({}),
      pref
    ).slice(0, TWO_PIECE_CLASSES)
    return [
      ...space.four.map((k) => ({ [k]: 4 }) as KqmSets),
      ...kept.flatMap((a, i) => [
        // (a bonus worth nothing to the member is not doubled)
        ...(a.sets.length > 1 && a.gains
          ? [{ [a.sets[0]]: 2, [a.sets[1]]: 2 } as KqmSets]
          : []),
        ...kept
          .slice(i + 1)
          .map((b) => ({ [a.sets[0]]: 2, [b.sets[0]]: 2 }) as KqmSets),
      ]),
    ]
  }
  /** `searchArtifacts` with the problem at hand (its searches queued now) */
  const searchWith = (
    ck: CharacterKey,
    weapon: KqmWeapon,
    state: Partial<Record<CharacterKey, KqmBuild>>,
    problem: Problem,
    {
      setsList,
      setsKept = SETS_SEARCHED,
      counter,
    }: { setsList?: KqmSets[]; setsKept?: number; counter?: Counter } = {}
  ): Promise<{ build: KqmBuild; score: Score }[]> => {
    const space = spaces.get(ck)!
    const current = state[ck]!
    const screen =
      !setsList || setsList.length > setsKept
        ? createProblemScreener(problem, current, space.mains)
        : undefined
    const combos = setsList ?? setCombos(problem, space, current, screen)
    const screened =
      combos.length <= setsKept
        ? combos.map((sets) => ({ sets }))
        : combos
            .map((sets) => ({ sets, score: screen!(sets) }))
            .sort((a, b) => compareScores(a.score, b.score))
            .slice(0, setsKept)
    return Promise.all(
      screened.map(({ sets }) => setSearch(ck, problem, sets, counter))
    ).then((found) =>
      found
        .flatMap((r, i) =>
          r
            ? [
                {
                  build: {
                    weapon,
                    sets: screened[i].sets,
                    mains: r.mains,
                    rolls: r.rolls,
                    ...(problem.standard !== 'kqms' && {
                      standard: problem.standard,
                    }),
                    ...(r.layout && { layout: r.layout }),
                  },
                  score: r.score,
                },
              ]
            : []
        )
        .sort((a, b) => compareScores(a.score, b.score))
    )
  }

  const rankings: Partial<Record<CharacterKey, KqmRanking>> = {}

  // A quick search (not `TeamOptKqm.fullSearch`): after the first round each member keeps its contenders,
  // the weapons and sets near its best besides its build's and the ones that give the team
  // something; the later rounds, the replays' candidates and the rankings use only them (a
  // comparison or a refit searches what its run allows)
  const quick = !kqm.fullSearch && !comparison && (!from || !!skipRankings)
  const narrowed = { value: false }
  const weaponScreens = new Map<
    CharacterKey,
    { weapon: KqmWeapon; score: Score }[]
  >()
  const screenedOut: NonNullable<KqmResult['screenedOut']> = {}

  // Rounds of member steps (each member's search with the others' builds fixed), until no
  // build changes. A step is skipped when its result is known: its last one changed nothing and
  // no other build changed since.
  const descent = {
    rounds: 0,
    changes: 0,
    lastDescendScore: undefined as Score | undefined,
  }
  const descendUnmet: Partial<Record<CharacterKey, boolean>> = {}
  const lastChange: Partial<Record<CharacterKey, number>> = {}
  const settled: Partial<Record<CharacterKey, number>> = {}
  const lastReplayed: { value: Partial<Record<CharacterKey, KqmBuild>> } = {
    value: {},
  }
  const sacrificialPlays = new Map<string, Promise<KqmPlayed | undefined>>()
  const sacKey = (state: Partial<Record<CharacterKey, KqmBuild>>) =>
    optimized
      .map(({ characterKey: ck }) => {
        const weapon = state[ck]?.weapon
        return weapon && isSacrificialWeapon(weapon.key)
          ? `${weapon.key}@${weapon.refinement}`
          : ''
      })
      .join('|')
  function candidateCalculator(simulation?: KqmPlayed) {
    return simulation
      ? calculatorFor(
          simulation.energyRotationTime ?? simulation.rotationTime,
          simulation
        )
      : calculator.value
  }

  function playBuilds(
    state: Partial<Record<CharacterKey, KqmBuild>>,
    withGear: boolean
  ) {
    const { arts, weapons } = gearOf(state)
    return replay?.({
      constellations,
      // (every member's allowed sets and weapons as candidates: the effects that only open their
      // own buff windows are played for each of them, so the search judges every option with
      // its effects in the rotation, not only the ones already worn)
      gear: Object.fromEntries(
        optimized.map(({ characterKey: ck }) => [
          ck,
          {
            ...(withGear && state[ck] ? kqmSimGear(state[ck]!) : {}),
            candidates: candidatesOf(ck),
          },
        ])
      ),
      overrides: {
        arts,
        weapons,
        characters,
        extraConditionals: conditionals.value.extra,
        conditionalOverrides,
        bonusStats,
        ...kqmOwnSettings(kqm),
      },
    })
  }
  // Candidates with different reset weapons can add or remove whole actions. Keep the
  // base play for all the other weapon/set effects, and reuse simulations across stat rolls.
  function sacrificialPlay(state: Partial<Record<CharacterKey, KqmBuild>>) {
    if (!replay) return undefined
    const signature = sacKey(state)
    if (signature === sacKey(lastReplayed.value)) return undefined
    if (sacrificialPlays.has(signature)) return sacrificialPlays.get(signature)
    const candidate = { ...lastReplayed.value }
    for (const { characterKey: ck } of optimized) {
      const build = state[ck]
      if (!build) continue
      const base = lastReplayed.value[ck]
      if (
        !base ||
        isSacrificialWeapon(base.weapon.key) ||
        isSacrificialWeapon(build.weapon.key)
      )
        candidate[ck] = { ...(base ?? build), weapon: build.weapon }
    }
    const simulation = Promise.resolve(playBuilds(candidate, true))
    sacrificialPlays.set(signature, simulation)
    if (sacrificialPlays.size > 6)
      sacrificialPlays.delete(sacrificialPlays.keys().next().value!)
    return simulation
  }

  /**
   * The teammates whose requirements change when `ck` holds `weapon` instead of its weapon in
   * `state` (an energy weapon: Favonius particles, a weapon's energy in the ER calculator or in
   * KQM's weapon window)
   */
  const affectedBy = async (
    ck: CharacterKey,
    weapon: KqmWeapon,
    state: Partial<Record<CharacterKey, KqmBuild>>
  ) => {
    const own = state[ck]
    // (another refinement of the same weapon is another weapon: Favonius R1 and R5 proc unlike)
    if (
      !own ||
      (own.weapon.key === weapon.key &&
        own.weapon.refinement === weapon.refinement)
    )
      return []
    const candidate = { ...state, [ck]: { ...own, weapon } }
    const before = filtersFor(
      state,
      candidateCalculator(await sacrificialPlay(state))
    )
    const after = filtersFor(
      candidate,
      candidateCalculator(await sacrificialPlay(candidate))
    )
    return optimized
      .map((m) => m.characterKey)
      .filter(
        (j) =>
          j !== ck && JSON.stringify(before[j]) !== JSON.stringify(after[j])
      )
  }
  const problemFor = (
    ck: CharacterKey,
    weapon: KqmWeapon,
    state: Partial<Record<CharacterKey, KqmBuild>>
  ): Promise<Problem | undefined> => {
    const cacheKey = problemKey(ck, weapon, state)
    const problemCache = work.value.problems
    const kept = problemCache.get(cacheKey)
    if (kept) {
      // (the latest used are the last dropped)
      problemCache.delete(cacheKey)
      problemCache.set(cacheKey, kept)
      return kept
    }
    const withWeapon = { ...state, [ck]: { ...state[ck]!, weapon } }
    const baseAttacks = attacksNow()
    const baseCalculator = calculator.value
    const candidatePlay = sacrificialPlay(withWeapon)
    const problem = (async () => {
      const candidate = await candidatePlay
      if (isCancelled()) throw new TeamOptCancelled()
      const settings = candidate
        ? candidateCalculator(candidate)
        : baseCalculator
      const filters = filtersFor(withWeapon, settings)
      const { arts, weapons } = gearOf(withWeapon)
      delete arts[ck]
      // (a candidate played longer or shorter than the play now: its damage counted over the play
      // now's length, so that problems of both compare as damage per second)
      const now = rotationTimeNow()
      const objectiveScale =
        candidate?.rotationTime && now && candidate.rotationTime !== now
          ? now / candidate.rotationTime
          : undefined
      const problemSettings = {
        ...(objectiveScale !== undefined && { objectiveScale }),
        dyn: ck,
        arts,
        attacks: kqmProblemAttacks(
          candidate?.attacks ?? baseAttacks,
          ck,
          withWeapon,
          setsOf(ck)?.sets
        ),
        statFilters: settings ? filters : { [ck]: filters[ck] ?? {} },
        weapons,
        extraConditionals: conditionals.value.extra,
        conditionalOverrides,
        ...kqmOwnSettings(kqm),
        characters,
        onField: teamOpt.onField,
        bonusStats,
      }
      const built = !builder
        ? Promise.resolve(
            buildKqmProblem(database, teamId, gender, problemSettings)
          )
        : builder.build(teamId, gender, problemSettings)
      const b = await built
      return b && compile(b, standardOf(ck))
    })()
    // (one that failed is built again when asked for again; a wait that was cancelled is no error)
    problem.catch(() => {
      if (problemCache.get(cacheKey) === problem) problemCache.delete(cacheKey)
    })
    // (the oldest go first: a problem is large compiled code)
    while (problemCache.size >= PROBLEMS_KEPT)
      problemCache.delete(problemCache.keys().next().value!)
    problemCache.set(cacheKey, problem)
    return problem
  }

  /**
   * The best sets, main stats and rolls for `ck` with `weapon` (sets limited to `setsList` if
   * given): the sets screened here, each one's main stats and rolls searched in the workers
   */
  const searchArtifacts = async (
    ck: CharacterKey,
    weapon: KqmWeapon,
    state: Partial<Record<CharacterKey, KqmBuild>>,
    {
      setsList,
      setsKept = SETS_SEARCHED,
      counter,
    }: { setsList?: KqmSets[]; setsKept?: number; counter?: Counter } = {}
  ): Promise<{ build: KqmBuild; score: Score }[]> => {
    const problem = await problemFor(ck, weapon, state)
    return problem
      ? searchWith(ck, weapon, state, problem, { setsList, setsKept, counter })
      : []
  }

  /**
   * `build` for `ck` in `state`, with the teammates whose requirements its weapon changes searched
   * again (their weapons and sets kept): their artifacts then use the ER it frees, or make up
   * what it no longer gives. Their new builds, and the team's score with them; undefined when its
   * weapon changes nobody's requirement.
   */
  const settleTeammates = async (
    ck: CharacterKey,
    build: KqmBuild,
    state: Partial<Record<CharacterKey, KqmBuild>>,
    counter?: Counter
  ): Promise<
    { team: Partial<Record<CharacterKey, KqmBuild>>; score: Score } | undefined
  > => {
    const affected = await affectedBy(ck, build.weapon, state)
    if (!affected.length) return undefined
    const next = { ...state, [ck]: build }
    const team: Partial<Record<CharacterKey, KqmBuild>> = {}
    let score: Score | undefined
    for (const j of affected) {
      const own = next[j]!
      const problem = await problemFor(j, own.weapon, next)
      if (!problem) continue
      const current = scoreOf(problem, kqmValues(own))
      const search = (from: Partial<Record<CharacterKey, KqmBuild>>) =>
        searchArtifacts(j, own.weapon, from, {
          setsList: [own.sets],
          setsKept: 1,
          counter,
        })
      let [top] = await search(next)
      // (a Favonius holder's requirement follows its own CRIT: a build found under its old one is
      // scored under its own, and searched again from there while it misses it)
      let asked = problem
      for (let again = 0; top && isFavonius(own.weapon.key); again++) {
        const mine = { ...next, [j]: top.build }
        const itself = await problemFor(j, own.weapon, mine)
        if (!itself) break
        top = { build: top.build, score: scoreOf(itself, kqmValues(top.build)) }
        if (top.score.deficit <= DEFICIT_TOL || itself === asked) break
        if (again >= SETTLE_AGAIN) break
        asked = itself
        const [found] = await search(mine)
        if (!found || !better(found.score, top.score)) break
        top = found
      }
      if (top && better(top.score, current)) {
        next[j] = top.build
        team[j] = top.build
        score = top.score
      } else score = current
    }
    return score ? { team, score } : undefined
  }

  return {
    cancelled,
    descendUnmet,
    descent,
    emit,
    lastChange,
    lastReplayed,
    narrowed,
    playBuilds,
    problemFor,
    progressState,
    quick,
    rankings,
    sacrificialPlays,
    screenedOut,
    searchArtifacts,
    searchWith,
    setCombos,
    setSearches,
    settleTeammates,
    settled,
    weaponScreens,
  }
}

export type KqmRunSearches = ReturnType<typeof createKqmRunSearches>
