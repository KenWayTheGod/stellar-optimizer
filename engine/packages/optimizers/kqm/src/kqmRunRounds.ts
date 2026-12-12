import {
  isCalcEnergyWeapon,
  isFavonius,
} from '@genshin-optimizer/engine/energy'
import { TeamOptCancelled } from '@genshin-optimizer/engine/optimizers/team'
import { isSacrificialWeapon } from '@genshin-optimizer/engine/sim'
import type { ArtifactSetKey, CharacterKey } from '@genshin-optimizer/gi/consts'
import type { KqmSets } from '@genshin-optimizer/gi/solver'
import {
  compareScores,
  DEFICIT_TOL,
  kqmThreadPlan,
  scoreOf,
  yieldTask,
} from '@genshin-optimizer/gi/solver'
import type { KqmRunRequest } from './kqm'
import {
  buildId,
  estimateKqmCatchUp,
  kqmSetsId,
  kqmValues,
  optionOrder,
  pref,
} from './kqmArtifacts'
import type { KqmRunProblems } from './kqmRunProblems'
import type { Counter, KqmRunSearches } from './kqmRunSearches'
import type { KqmRunSettings } from './kqmRunSettings'
import { createProblemScreener } from './kqmScreen'
import {
  CRIT_ROUNDS,
  contendersOf,
  QUICK_FOUR,
  QUICK_TWO_CLASSES,
  QUICK_WEAPONS,
  teamSet,
  teamWeapon,
  twoPieceClasses,
  WEAPON_OPTION,
  WEAPONS_SEARCHED,
  weaponScreen,
} from './kqmSearchSizes'
import type { Problem, Score } from './kqmSpace'
import { better } from './kqmSpace'
import type { KqmBuild, KqmOption, KqmRanking, KqmWeapon } from './kqmTypes'
import { kqmCompareRefinements } from './kqmWeapons'

/**
 * The run's rounds: a member's step (its best weapon and sets among the others' builds),
 * narrowing to the contenders a quick search tries in full, the descent over rounds until nothing
 * changes, and the rankings of every option
 */
export function createKqmRunRounds(
  runSettings: KqmRunSettings,
  runProblems: KqmRunProblems,
  runSearches: KqmRunSearches,
  { isCancelled }: { isCancelled: NonNullable<KqmRunRequest['isCancelled']> }
) {
  const { calculator, kqm, optimized, tick } = runSettings
  const {
    RANK_UNITS,
    builds,
    keptMembers,
    rankedMembers,
    refitted,
    spaces,
    steps,
    weaponsFor,
  } = runProblems
  const {
    descendUnmet,
    descent,
    emit,
    lastChange,
    narrowed,
    problemFor,
    progressState,
    quick,
    rankings,
    screenedOut,
    searchArtifacts,
    searchWith,
    setCombos,
    settleTeammates,
    settled,
    weaponScreens,
  } = runSearches

  /** Score every weapon with the current sets, then search sets for the finalists. */
  const memberStep = async (
    ck: CharacterKey,
    state: Partial<Record<CharacterKey, KqmBuild>>,
    report: (
      stage: 'weapons' | 'artifacts',
      done: number,
      total: number
    ) => void,
    /** Work for this thread while the workers search (it stops once they are done) */
    whileSearching?: (done: () => boolean) => Promise<void>
  ) => {
    const current = state[ck]!
    const counter: Counter = { done: 0, total: 0 }
    // Tentative leaders can fall out of the top four. Their full searches would block the finalists.
    const withCurrentSets: ReturnType<typeof searchArtifacts>[] = []
    const screened: { weapon: KqmWeapon; score: Score; problem: Problem }[] = []
    const rawScreened: { weapon: KqmWeapon; score: Score }[] = []
    const spaceMains = spaces.get(ck)!.mains
    const allowed = weaponsFor(ck, state)
    // Keep a bounded prefetch window ahead of the loop so builder workers stay saturated
    // without queueing dozens of cloned `problemSettings.attacks` payloads in memory at once.
    const prefetch = Math.max(8, kqmThreadPlan().builders)
    const problems: Promise<Problem | undefined>[] = []
    const enqueueProblem = (index: number) => {
      if (index >= allowed.length) return
      const p = problemFor(ck, allowed[index], state)
      p.catch(() => undefined)
      problems[index] = p
    }
    for (let k = 0; k < Math.min(prefetch, allowed.length); k++)
      enqueueProblem(k)
    for (const [i, weapon] of allowed.entries()) {
      await tick()
      report('weapons', i, allowed.length)
      const problem = await problems[i]
      enqueueProblem(i + prefetch)
      if (!problem) continue
      rawScreened.push({ weapon, score: scoreOf(problem, kqmValues(current)) })
      const score = createProblemScreener(
        problem,
        current,
        spaceMains
      )(current.sets)
      screened.push({ weapon, score, problem })
      const found = searchWith(ck, weapon, state, problem, {
        setsList: [current.sets],
        setsKept: 1,
        counter,
      })
      found.catch(() => undefined)
      withCurrentSets.push(found)
    }
    progressState.tried += allowed.length
    screened.sort((a, b) => compareScores(a.score, b.score))
    weaponScreens.set(ck, rawScreened)
    const finalists = screened.slice(0, WEAPONS_SEARCHED)
    const found = finalists.map(({ weapon, problem }) =>
      searchWith(ck, weapon, state, problem, { counter })
    )
    if (
      allowed.some((w) => w.key === current.weapon.key) &&
      !finalists.some(({ weapon }) => weapon.key === current.weapon.key)
    )
      found.push(searchArtifacts(ck, current.weapon, state, { counter }))
    counter.onDone = () => report('artifacts', counter.done, counter.total)
    report('artifacts', counter.done, counter.total)
    const all = Promise.all([...found, ...withCurrentSets])
    let finished = false
    all.then(
      () => {
        finished = true
      },
      () => {
        finished = true
      }
    )
    await whileSearching?.(() => finished)
    const results = await all
    let best: { build: KqmBuild; score: Score } | undefined
    for (const [top] of results)
      if (top && (!best || better(top.score, best.score))) best = top
    weaponScreens.set(
      ck,
      weaponScreen(
        rawScreened,
        results.map(([top]) => top)
      )
    )
    return best
  }

  /**
   * While a member's artifacts are searched (in the workers), this thread builds the next
   * member's problems as if this member's build stays: it usually does once the builds have
   * settled, and then the next step finds them built
   */
  const prebuild =
    (ck: CharacterKey, state: Partial<Record<CharacterKey, KqmBuild>>) =>
    async (done: () => boolean) => {
      const space = spaces.get(ck)
      if (!space) return
      for (const weapon of space.weapons) {
        await yieldTask()
        if (done() || isCancelled()) return
        await problemFor(ck, weapon, state).catch(() => undefined)
      }
    }
  const narrowToContenders = async () => {
    narrowed.value = true
    const weaponId = (w: KqmWeapon) => `${w.key}@${w.refinement}`
    for (const { characterKey: ck } of optimized) {
      const space = spaces.get(ck)
      const build = builds[ck]
      if (!space || !build) continue
      const problem = await problemFor(ck, build.weapon, builds)
      if (!problem) continue
      const value = createProblemScreener(problem, build, space.mains)
      // (a weapon or set that gives the team Energy stays: what it frees teammates is found when
      // they are searched again)
      const screen = weaponScreens.get(ck) ?? []
      const keptWeapons = new Set(
        screen.length
          ? [
              ...contendersOf(
                screen.map((s) => ({
                  item: weaponId(s.weapon),
                  score: s.score,
                })),
                QUICK_WEAPONS
              ),
              weaponId(build.weapon),
              ...space.weapons
                .filter(
                  (w) =>
                    isFavonius(w.key) ||
                    isCalcEnergyWeapon(w.key) ||
                    isSacrificialWeapon(w.key) ||
                    teamWeapon(w.key)
                )
                .map(weaponId),
            ]
          : space.weapons.map(weaponId)
      )
      const four = space.four
        .map((k) => ({ item: k, score: value({ [k]: 4 }) }))
        .sort(
          (a, b) =>
            compareScores(a.score, b.score) || pref(a.item) - pref(b.item)
        )
      // (2-piece bonuses alike count once, as in `setCombos`: two sets of each kept, for its 2+2)
      const classes = twoPieceClasses(
        space.two,
        (k) => value({ [k]: 2 }),
        value({}),
        pref
      )
      // (the team's sets too: one may be handed over to this member later)
      const held = optimized.flatMap(
        ({ characterKey: k }) =>
          Object.keys(builds[k]?.sets ?? {}) as ArtifactSetKey[]
      )
      const shared = [...space.four, ...space.two].filter(teamSet)
      const keptFour = new Set<ArtifactSetKey>([
        ...contendersOf(four, QUICK_FOUR),
        ...held,
        ...shared,
        ...space.four.filter((k) => k === 'TheExile'),
      ])
      const keptTwo = new Set([
        ...classes
          .slice(0, QUICK_TWO_CLASSES)
          .flatMap((c) => c.sets.slice(0, 2)),
        ...held,
        ...shared,
      ])
      spaces.set(ck, {
        ...space,
        weapons: space.weapons.filter((w) => keptWeapons.has(weaponId(w))),
        four: space.four.filter((k) => keptFour.has(k)),
        two: space.two.filter((k) => keptTwo.has(k)),
      })
      screenedOut[ck] = {
        weapons: space.weapons.filter((w) => !keptWeapons.has(weaponId(w))),
        sets: [...new Set([...space.four, ...space.two])].filter(
          (k) => !keptFour.has(k) && !keptTwo.has(k)
        ),
      }
    }
  }
  /**
   * Whether the builds as they are leave an ER target short, with a Favonius held: its holder's
   * CRIT moves the targets (`filtersFor`), so a build a round took on can leave itself or a
   * teammate short. With the ER calculator a member's problem checks every member's target.
   */
  const shortOfEr = async () => {
    if (
      !calculator.value ||
      !Object.values(builds).some((b) => isFavonius(b?.weapon.key))
    )
      return false
    const ck = optimized.find(
      ({ characterKey: k }) =>
        builds[k] && (!refitted || refitted.has(k)) && !keptMembers.has(k)
    )?.characterKey
    if (!ck) return false
    const problem = await problemFor(ck, builds[ck]!.weapon, builds)
    return (
      !!problem &&
      scoreOf(problem, kqmValues(builds[ck]!)).deficit > DEFICIT_TOL
    )
  }
  /**
   * Rounds `first` to `last` at most, until one changes no build; past `last`, while the builds a
   * round changed are short of an ER target (`shortOfEr`), `CRIT_ROUNDS` more at most
   */
  const descend = async (first: number, last: number) => {
    let end = last
    for (let round = first; round <= end; round++) {
      descent.rounds = round
      let changed = false
      for (const [i, m] of optimized.entries()) {
        const ck = m.characterKey
        // (members refitted or kept: the others keep their builds)
        if ((refitted && !refitted.has(ck)) || keptMembers.has(ck)) continue
        const base = (round - 1) * steps + i
        await emit(
          { phase: 'search', round, step: i + 1, steps, characterKey: ck },
          base
        )
        if (isCancelled()) throw new TeamOptCancelled()
        const known =
          settled[ck] !== undefined &&
          optimized.every(
            ({ characterKey: other }) =>
              other === ck || (lastChange[other] ?? 0) <= settled[ck]!
          )
        if (
          known &&
          weaponsFor(ck, builds).some((w) => w.key === builds[ck]!.weapon.key)
        )
          continue
        const before = builds[ck]!
        const problem = await problemFor(ck, before.weapon, builds)
        // (a one-copy weapon another member has: any allowed build replaces it)
        const conflict = !weaponsFor(ck, builds).some(
          (w) => w.key === before.weapon.key
        )
        const beforeScore =
          problem && !conflict ? scoreOf(problem, kqmValues(before)) : undefined
        // (from the second round, when builds mostly stay: see `prebuild`)
        const next = optimized[(i + 1) % steps].characterKey
        const best = await memberStep(
          ck,
          builds,
          (stage, done, total) =>
            emit(
              {
                phase: 'search',
                round,
                step: i + 1,
                steps,
                characterKey: ck,
                stage,
                done,
                total,
              },
              base +
                // (trying the weapons builds a problem for each: most of a step's time)
                (stage === 'weapons'
                  ? 0.75 * (total ? done / total : 0)
                  : 0.75 + 0.25 * (total ? done / total : 0))
            ),
          round > 1 && next !== ck ? prebuild(next, builds) : undefined
        )
        if (
          best &&
          (!beforeScore || better(best.score, beforeScore)) &&
          buildId(best.build) !== buildId(before)
        ) {
          changed = true
          builds[ck] = best.build
          descent.lastDescendScore = best.score
          descendUnmet[ck] = best.score.deficit > DEFICIT_TOL
          lastChange[ck] = ++descent.changes
          delete settled[ck]
        } else {
          if (best && (!beforeScore || better(best.score, beforeScore))) {
            builds[ck] = best.build
            descent.lastDescendScore = best.score
            descendUnmet[ck] = best.score.deficit > DEFICIT_TOL
          } else if (beforeScore) {
            descent.lastDescendScore = beforeScore
            descendUnmet[ck] = beforeScore.deficit > DEFICIT_TOL
          }
          settled[ck] = descent.changes
        }
      }
      if (quick && !narrowed.value) await narrowToContenders()
      if (!changed) break
      if (round === end && end < last + CRIT_ROUNDS && (await shortOfEr()))
        end++
      if (round === progressState.plannedRounds && round < end)
        progressState.plannedRounds++
    }
    progressState.plannedRounds = descent.rounds
  }

  /** Each ranked member's rankings: each list varies one item, the rest of the team fixed */
  const rankAll = async () => {
    // Each list varies one item; the selected weapon/set and every teammate stay fixed. The
    // members are ranked together, their searches in the workers.
    const rankBase = descent.rounds * steps
    // The options ranked (every set with the member's weapon, every weapon with its sets), all
    // known before any is searched: the count's total stays. A weapon's weighs more in the
    // progress (`WEAPON_OPTION`).
    const count = { done: 0, total: 0, weighed: 0, weight: 0 }
    const rankedDone = new Set<CharacterKey>()
    const reportRanking = () =>
      emit(
        {
          phase: 'ranking',
          round: descent.rounds,
          step: rankedDone.size,
          steps: rankedMembers.length,
          characterKey: (
            rankedMembers.find((m) => !rankedDone.has(m.characterKey)) ??
            rankedMembers[rankedMembers.length - 1]
          ).characterKey,
          done: count.done,
          total: count.total,
        },
        rankBase +
          RANK_UNITS *
            rankedMembers.length *
            (count.weight ? count.weighed / count.weight : 0)
      )
    const optionDone = (weight: number) => {
      count.done++
      count.weighed += weight
      return reportRanking()
    }
    const plans = new Map<
      CharacterKey,
      {
        problem: Problem
        allSets: KqmSets[]
        weapons: KqmWeapon[]
        /** where `weapons`' comparison-only ones start */
        compareFrom: number
      }
    >()
    const chosen = await Promise.all(
      rankedMembers.map(({ characterKey: ck }) =>
        problemFor(ck, builds[ck]!.weapon, builds)
      )
    )
    for (const [i, { characterKey: ck }] of rankedMembers.entries()) {
      await tick()
      const best = builds[ck]!
      const problem = chosen[i]
      if (!problem) continue
      const allSets = setCombos(problem, spaces.get(ck)!, best)
      if (!allSets.some((sets) => kqmSetsId(sets) === kqmSetsId(best.sets)))
        allSets.push(best.sets)
      const own = weaponsFor(ck, builds)
      // (then each weapon at the other refinements ticked for its group: compared, never built)
      const compared = own.flatMap((w) =>
        kqmCompareRefinements(w.key, kqm).map((refinement) => ({
          key: w.key,
          refinement,
        }))
      )
      const weapons = [...own, ...compared]
      plans.set(ck, { problem, allSets, weapons, compareFrom: own.length })
      count.total += allSets.length + weapons.length
      count.weight += allSets.length + WEAPON_OPTION * weapons.length
    }
    await reportRanking()
    const rankMember = async (
      ck: CharacterKey
    ): Promise<KqmRanking | undefined> => {
      const best = builds[ck]!
      const plan = plans.get(ck)
      if (!plan) return undefined
      const { problem, allSets, weapons, compareFrom } = plan
      // An option misses its requirements when it misses one the chosen build meets, or is further
      // from them in all; its shortfalls are the ones it misses by more than the chosen build
      const chosen = scoreOf(problem, kqmValues(best))
      const chosenCons = problem.run(kqmValues(best)).cons
      const missedBy = (value: number, min: number) =>
        value >= min ? 0 : (min - (value || 0)) / Math.max(Math.abs(min), 1e-9)
      const chosenMissed = problem.mins.map((min, j) =>
        missedBy(chosenCons[j], min)
      )
      const meetsAsChosen = (score: Score) =>
        score.deficit <= chosen.deficit + DEFICIT_TOL
      // (the rounds keep a build that a search from scratch may not find again: the row with the
      // member's own weapon and sets is that build then, never a worse one)
      const keptIfBetter = <T extends { build: KqmBuild; score: Score }>(
        top: T | undefined
      ) =>
        top &&
        top.build.weapon.key === best.weapon.key &&
        top.build.weapon.refinement === best.weapon.refinement &&
        kqmSetsId(top.build.sets) === kqmSetsId(best.sets) &&
        better(chosen, top.score)
          ? { build: best, score: chosen }
          : top
      const option = (
        r: {
          build: KqmBuild
          score: Score
          team?: Partial<Record<CharacterKey, KqmBuild>>
        },
        /** Its problem (with the teammates searched again for it, when it has some) */
        own: Problem | undefined
      ): KqmOption => {
        const cons = own?.run(kqmValues(r.build)).cons ?? []
        const worse = (own?.mins ?? []).flatMap((min, j) =>
          missedBy(cons[j], min) <= (chosenMissed[j] ?? 0) + DEFICIT_TOL
            ? []
            : [{ j, path: own!.paths[j], value: cons[j], min }]
        )
        const shortfalls = worse.map(({ j, path, value, min }) => ({
          characterKey: own!.members[j],
          path,
          value,
          min,
        }))
        const unmet =
          !meetsAsChosen(r.score) ||
          worse.some(({ j }) => chosenMissed[j] === 0)
        const team = r.team && Object.keys(r.team).length ? r.team : undefined
        return {
          ...r.build,
          total: r.score.total,
          unmet,
          ...(unmet && { shortfalls }),
          ...(team && { team }),
        }
      }
      // (a set's option is done when its search is)
      const setsSearched: Counter = {
        done: 0,
        total: 0,
        onDone: () => void optionDone(1),
      }
      const bySetsFound = searchArtifacts(ck, best.weapon, builds, {
        setsList: allSets,
        setsKept: allSets.length,
        counter: setsSearched,
      })
      bySetsFound.catch(() => undefined)
      type WeaponFound = {
        build: KqmBuild
        score: Score
        team?: Partial<Record<CharacterKey, KqmBuild>>
      }
      // Rank weapons with bounded concurrency per member (all 4 members run in parallel) so
      // builders stay busy without queueing dozens of cloned attack payloads at once.
      const RANK_WEAPON_CONCURRENCY = 2
      const byWeaponResults: (WeaponFound | undefined)[] = new Array(
        weapons.length
      )
      let nextWeapon = 0
      const rankWeaponWorker = async () => {
        while (nextWeapon < weapons.length) {
          const idx = nextWeapon++
          await tick()
          const [top] = await searchArtifacts(ck, weapons[idx], builds, {
            setsList: [best.sets],
            setsKept: 1,
          })
          if (!top) {
            byWeaponResults[idx] = undefined
            continue
          }
          // (a weapon that changes a teammate's ER requirement: with that teammate's artifacts
          // searched again)
          const withTeam = await settleTeammates(ck, top.build, builds)
          byWeaponResults[idx] = withTeam ? { ...top, ...withTeam } : top
        }
      }
      const byWeaponAll = Promise.all(
        Array.from(
          { length: Math.min(RANK_WEAPON_CONCURRENCY, weapons.length) },
          rankWeaponWorker
        )
      )
      byWeaponAll.catch(() => undefined)
      // (an option with teammates searched again builds its own problem: one at a time, the
      // page drawn between them; a weapon's option is done once built)
      const optionsOf = async (
        found: readonly (Parameters<typeof option>[0] | undefined)[],
        weapons = false
      ) => {
        // Bounded prefetch window ahead of the loop: keeps builders busy without queueing all at once.
        const prefetch = Math.max(8, kqmThreadPlan().builders)
        const problems: (Promise<Problem | undefined> | undefined)[] = []
        const enqueueOption = (index: number) => {
          if (index >= found.length) return
          const top = found[index]
          if (!top) return
          const p = problemFor(ck, top.build.weapon, { ...builds, ...top.team })
          p.catch(() => undefined)
          problems[index] = p
        }
        for (let k = 0; k < Math.min(prefetch, found.length); k++)
          enqueueOption(k)
        const options: KqmOption[] = []
        for (const [i, top] of found.entries()) {
          if (top) {
            const own = await problems[i]
            enqueueOption(i + prefetch)
            await tick()
            const made = option(top, own)
            if (weapons && i >= compareFrom) made.compare = true
            options.push(made)
          } else {
            enqueueOption(i + prefetch)
          }
          if (weapons) await optionDone(WEAPON_OPTION)
        }
        return options
      }
      const bySets = await optionsOf((await bySetsFound).map(keptIfBetter))
      // (sets with no search to wait for: done too)
      for (let n = setsSearched.done; n < allSets.length; n++) optionDone(1)
      await byWeaponAll
      const byWeapon = await optionsOf(byWeaponResults.map(keptIfBetter), true)
      const withCatchUp = async (options: KqmOption[]) => {
        options.sort(optionOrder)
        // (every option against the ranking's best: one measure that reads the same on every row)
        const best = options[0]
        for (let i = 1; i < options.length; i++) {
          await tick()
          const current = options[i]
          if (!best || current.unmet || best.unmet) continue
          const own = await problemFor(ck, current.weapon, {
            ...builds,
            ...current.team,
          })
          if (!own) continue
          current.behind = estimateKqmCatchUp(current, best.total, (values) => {
            const score = scoreOf(own, values)
            return { total: score.total, valid: meetsAsChosen(score) }
          })
        }
        return options
      }
      const ranking = {
        sets: await withCatchUp(bySets),
        weapons: await withCatchUp(byWeapon),
      }
      rankedDone.add(ck)
      await reportRanking()
      return ranking
    }
    const ranked = await Promise.all(
      rankedMembers.map((m) => rankMember(m.characterKey))
    )
    for (const [i, m] of rankedMembers.entries())
      if (ranked[i]) rankings[m.characterKey] = ranked[i]
  }

  return {
    descend,
    rankAll,
  }
}

export type KqmRunRounds = ReturnType<typeof createKqmRunRounds>
