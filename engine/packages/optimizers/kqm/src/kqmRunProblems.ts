import {
  calculateEnergyRecharge,
  energyMethod,
  isCalcEnergyWeapon,
  isFavonius,
  solverEnergyTargets,
} from '@genshin-optimizer/engine/energy'
import type { IConditionalValues } from '@genshin-optimizer/engine/formulas'
import type { KqmPlayed } from '@genshin-optimizer/engine/team'
import {
  favoniusHolders,
  teamOptBonusStats,
  withEnergyRelief,
  withErTarget,
  withFavoniusCrit,
} from '@genshin-optimizer/engine/team'
import type {
  ArtifactSetKey,
  CharacterKey,
  WeaponKey,
} from '@genshin-optimizer/gi/consts'
import type {
  ICachedWeapon,
  StatFilters,
  TeamEnergyTimeline,
  TeamOptEnergyCalculator,
} from '@genshin-optimizer/gi/db'
import type { KqmSetSearch } from '@genshin-optimizer/gi/solver'
import { kqmStandardOf, sameKqmStandard } from '@genshin-optimizer/gi/solver'
import { getWeaponStat } from '@genshin-optimizer/gi/stats'
import type { Data } from '@genshin-optimizer/gi/wr'
import type { KqmRunRequest } from './kqm'
import { buildId, kqmArtData, kqmSetsId } from './kqmArtifacts'
import type { KqmRunSettings } from './kqmRunSettings'
import {
  ADOPT_PASSES,
  ADOPT_PASSES_FULL,
  teamSet,
  teamWeapon,
} from './kqmSearchSizes'
import {
  kqmEnergyRequirement,
  kqmMemberConstellation,
  kqmTalentLevel,
} from './kqmSettings'
import type { MemberSpace, Problem } from './kqmSpace'
import { memberSpace } from './kqmSpace'
import {
  kqmEnergyRelief,
  kqmOwnSettings,
  kqmRuleConditionals,
  startBuild,
} from './kqmTeam'
import type { KqmBuild, KqmResult, KqmRunArgs, KqmWeapon } from './kqmTypes'
import { KQM_ONE_COPY } from './kqmWeaponSources'
import { kqmLockedWeapons, kqmWeaponData, kqmWeapons } from './kqmWeapons'

/** A run's problems and finished set searches, for one way of playing the rotation */
interface KqmWork {
  problems: Map<string, Promise<Problem | undefined>>
  searches: Map<string, KqmSetSearch | undefined>
}

/**
 * The latest run's work, for its inspector's comparisons (only one run's: problems are large): a
 * pick that plays the rotation as the run did builds none of the run's problems again, and
 * searches no set the run searched. By the members' setup and the way the rotation was played
 * (`workKey`), the two latest at most.
 */
let lastWork: { root: KqmResult; byPlayed: Map<string, KqmWork> } | undefined

/** A comparison's result: the run it compares in */
export const rootOf = new WeakMap<KqmResult, KqmResult>()

/** Keeps a finished run's work (as `lastWork`) for its comparisons */
export function keepRunWork(root: KqmResult, key: string, work: KqmWork) {
  lastWork = { root, byPlayed: new Map([[key, work]]) }
}

const WORK_PLAYS_KEPT = 2

/** The sets whose 2-piece bonus is Energy Recharge (+20%): kept with the ER weapons */
const ER_SETS: ReadonlySet<string> = new Set([
  'CelestialGift',
  'EmblemOfSeveredFate',
  'PreludeOfTheKingfisherCanopy',
  'Scholar',
  'SilkenMoonsSerenade',
  'TheExile',
])

/** Dual 53-bit hash of a string (`length:h1:h2`) so Map keys never retain multi-MB JSON blobs. */
function hash106(text: string): string {
  let h1 = 0xdeadbeef
  let h2 = 0x41c6ce57
  let h3 = 0x9e3779b9
  let h4 = 0x85ebca6b
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i)
    h1 = Math.imul(h1 ^ ch, 2654435761)
    h2 = Math.imul(h2 ^ ch, 1597334677)
    h3 = Math.imul(h3 ^ ch, 2246822519)
    h4 = Math.imul(h4 ^ ch, 3266489917)
  }
  h1 =
    Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^
    Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 =
    Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^
    Math.imul(h1 ^ (h1 >>> 13), 3266489909)
  h3 =
    Math.imul(h3 ^ (h3 >>> 16), 2246822507) ^
    Math.imul(h4 ^ (h4 >>> 13), 3266489909)
  h4 =
    Math.imul(h4 ^ (h4 >>> 16), 2246822507) ^
    Math.imul(h3 ^ (h3 >>> 13), 3266489909)
  const a = 4294967296 * (2097151 & h2) + (h1 >>> 0)
  const b = 4294967296 * (2097151 & h4) + (h3 >>> 0)
  return `${text.length}:${a.toString(36)}:${b.toString(36)}`
}

const playedKeyCache = new WeakMap<KqmPlayed, [string?, string?]>()

/**
 * What tells two plays apart: their attacks, their length and the energy the ER calculator reads
 * from them (a refit's reads all of it). A replay that changes none of it changes nothing; one
 * that does needs problems of its own, built with the calculator it gives.
 */
export const playedKey = (p: KqmPlayed | undefined, isRefit: boolean) => {
  if (!p) return ''
  let cached = playedKeyCache.get(p)
  const slot = isRefit ? 1 : 0
  const hit = cached?.[slot]
  if (hit !== undefined) return hit
  const key = hash106(
    JSON.stringify(
      isRefit
        ? [p.attacks, p.rotationTime, p.energyRotationTime, p.energy]
        : [
            p.attacks,
            p.rotationTime,
            p.energyRotationTime,
            p.energy?.opening,
            p.energy?.timeline,
          ]
    )
  )
  if (!cached) {
    cached = []
    playedKeyCache.set(p, cached)
  }
  cached[slot] = key
  return key
}

/**
 * The run's search spaces and problems: each member's sets, weapons and filters (refits keep what
 * they are not refitting), the gear and rule conditionals the team plays with, and the compiled
 * problems per played rotation
 */
export function createKqmRunProblems(
  runSettings: KqmRunSettings,
  {
    builders,
    comparison,
    database,
    from,
    gender,
    inline,
    isCancelled,
    maxRounds,
    only,
    seedScreenedOut,
    skipRankings,
    spaceLimits,
    teamId,
    teamOpt,
  }: {
    builders: KqmRunRequest['builders']
    comparison: KqmRunRequest['comparison']
    database: KqmRunRequest['database']
    from: KqmRunRequest['from']
    gender: KqmRunRequest['gender']
    inline: KqmRunRequest['inline']
    isCancelled: NonNullable<KqmRunRequest['isCancelled']>
    maxRounds: NonNullable<KqmRunRequest['maxRounds']>
    only: KqmRunRequest['only']
    seedScreenedOut: KqmRunRequest['seedScreenedOut']
    skipRankings: KqmRunRequest['skipRankings']
    spaceLimits: KqmRunRequest['spaceLimits']
    teamId: KqmRunRequest['teamId']
    teamOpt: KqmRunRequest['teamOpt']
  }
) {
  const {
    attacksNow,
    calculator,
    keys,
    kqm,
    members,
    optimized,
    played,
    standardOf,
  } = runSettings

  for (const m of optimized)
    if (!kqmWeapons(m.characterKey, kqm).length)
      throw new Error(
        `Select at least one weapon for ${m.characterKey} in KQM settings.`
      )
  // (a one-copy weapon that is all a member is locked to is no one else's)
  const lockedOnce = new Map<WeaponKey, CharacterKey>()
  for (const { characterKey: ck } of optimized) {
    const locked = kqmLockedWeapons(ck, kqm)
    const key = locked?.length === 1 ? locked[0].key : undefined
    if (!key || !KQM_ONE_COPY.includes(key)) continue
    const other = lockedOnce.get(key)
    if (other)
      throw new Error(
        `${key} is locked for both ${other} and ${ck}, but there is only one.`
      )
    lockedOnce.set(key, ck)
  }
  const characters = Object.fromEntries(
    optimized.map(({ characterKey }) => [
      characterKey,
      {
        level: 90,
        ascension: 6,
        constellation: kqmMemberConstellation(characterKey, kqm),
        talent: {
          auto: kqmTalentLevel(kqm),
          skill: kqmTalentLevel(kqm),
          burst: kqmTalentLevel(kqm),
        },
      },
    ])
  )
  const constellations = Object.fromEntries(
    optimized.map(({ characterKey }) => [
      characterKey,
      characters[characterKey]!.constellation,
    ])
  )
  // a member's requirement is KQM's ER target only (its Optimize tab's stat filters are not KQM's)
  const baseFilters = Object.fromEntries(
    members.map(({ characterKey }) => [
      characterKey,
      {
        [JSON.stringify(['basic', 'enerRech_'])]: [
          { value: kqmEnergyRequirement(kqm, characterKey), disabled: false },
        ],
      },
    ])
  ) as Partial<Record<CharacterKey, StatFilters>>
  const bonusStats = teamOptBonusStats(teamOpt, keys)
  const spaces = new Map(
    optimized.map((m) => {
      const space = memberSpace(m, kqm)
      const weapons = space.weapons.filter(
        (w) => (lockedOnce.get(w.key) ?? m.characterKey) === m.characterKey
      )
      return [m.characterKey, { ...space, weapons }]
    })
  )
  for (const [ck, { weapons }] of spaces)
    if (!weapons.length)
      throw new Error(
        (kqmLockedWeapons(ck, kqm)?.length ?? 0) > 1
          ? `Select another weapon for ${ck} in KQM settings: each one it is locked to is another member’s only one.`
          : `Select another weapon for ${ck} in KQM settings: its only one is locked for another member.`
      )
  // (members refitted: their weapons and sets as they were, their main stats free; the others
  // keep their builds)
  const refitted =
    from && only !== undefined
      ? new Set<CharacterKey>(typeof only === 'string' ? [only] : only)
      : undefined
  const lockRefitSpace = (k: CharacterKey, build: KqmBuild) => {
    const space = spaces.get(k)
    if (!space) return
    const sets = Object.entries(build.sets) as [ArtifactSetKey, number][]
    const matched = space.weapons.filter(
      (w) =>
        w.key === build.weapon.key && w.refinement === build.weapon.refinement
    )
    spaces.set(k, {
      ...space,
      weapons: matched.length ? matched : [build.weapon],
      four: sets.filter(([, n]) => n >= 4).map(([s]) => s),
      two: sets.filter(([, n]) => n === 2).map(([s]) => s),
    })
  }
  for (const k of refitted ?? []) {
    const build = from?.[k]
    if (build) lockRefitSpace(k, build)
  }
  const keptMembers = new Set<CharacterKey>()
  if (from && spaceLimits) {
    for (const [k, limit] of Object.entries(spaceLimits) as [
      CharacterKey,
      NonNullable<KqmRunArgs['spaceLimits']>[CharacterKey],
    ][]) {
      if (!limit || !from[k]) continue
      if (limit === 'keep') {
        keptMembers.add(k)
        continue
      }
      const space = spaces.get(k)
      if (!space) continue
      const build = from[k]!
      const buildSets = Object.entries(build.sets) as [ArtifactSetKey, number][]
      let nextWeapons = space.weapons
      if (limit.weapons?.length) {
        const allow = new Set(
          [build.weapon, ...limit.weapons].map(
            (w) => `${w.key}@${w.refinement}`
          )
        )
        const filtered = space.weapons.filter(
          (w) =>
            allow.has(`${w.key}@${w.refinement}`) ||
            (limit.keepTeamEnergyWeapons &&
              (isFavonius(w.key) ||
                isCalcEnergyWeapon(w.key) ||
                teamWeapon(w.key))) ||
            (limit.keepErWeapons &&
              getWeaponStat(w.key)?.subStat?.type === 'enerRech_')
        )
        if (filtered.length) nextWeapons = filtered
      }
      let nextFour = space.four
      if (limit.four) {
        const allow = new Set([
          ...limit.four,
          ...buildSets.filter(([, n]) => n >= 4).map(([s]) => s),
        ])
        nextFour = space.four.filter(
          (s) =>
            allow.has(s) ||
            (limit.keepTeamSets && teamSet(s)) ||
            (limit.keepErWeapons && ER_SETS.has(s))
        )
      }
      let nextTwo = space.two
      if (limit.two) {
        const allow = new Set([
          ...limit.two,
          ...buildSets.filter(([, n]) => n === 2).map(([s]) => s),
        ])
        nextTwo = space.two.filter(
          (s) =>
            allow.has(s) ||
            (limit.keepTeamSets && teamSet(s)) ||
            (limit.keepErWeapons && ER_SETS.has(s))
        )
      }
      spaces.set(k, {
        ...space,
        weapons: nextWeapons,
        four: nextFour,
        two: nextTwo,
      })
    }
  }
  // (a pick after a quick run searches that run's contenders, and the picked weapon and sets)
  const rootOut = kqm.fullSearch
    ? undefined
    : (comparison?.result.screenedOut ?? seedScreenedOut)
  for (const [k, out] of Object.entries(rootOut ?? {}) as [
    CharacterKey,
    { weapons: KqmWeapon[]; sets: ArtifactSetKey[] },
  ][]) {
    const space = spaces.get(k)
    if (!space) continue
    const pick = k === comparison?.characterKey ? comparison : undefined
    const out1 = new Set(
      out.weapons
        .filter(
          (w) =>
            w.key !== pick?.weapon.key ||
            w.refinement !== pick?.weapon.refinement
        )
        .map((w) => `${w.key}@${w.refinement}`)
    )
    const outSets = new Set(out.sets.filter((set) => !pick?.sets[set]))
    spaces.set(k, {
      ...space,
      weapons: space.weapons.filter(
        (w) => !out1.has(`${w.key}@${w.refinement}`)
      ),
      four: space.four.filter((set) => !outSets.has(set)),
      two: space.two.filter((set) => !outSets.has(set)),
    })
  }
  /**
   * The weapons a member may take with the others' builds in `state`: not a one-copy weapon
   * (`KQM_ONE_COPY`: a quest reward like Exaiphanes' Blade) another member already has
   */
  const weaponsFor = (
    ck: CharacterKey,
    state: Partial<Record<CharacterKey, KqmBuild>>
  ) => {
    const all = spaces.get(ck)?.weapons ?? []
    const taken = new Set(
      Object.entries(state)
        .filter(
          ([k, b]) => k !== ck && b && KQM_ONE_COPY.includes(b.weapon.key)
        )
        .map(([, b]) => b!.weapon.key)
    )
    return taken.size ? all.filter((w) => !taken.has(w.key)) : all
  }
  /** The sets and weapons a member's search may give it (see `SimGear.candidates`) */
  const candidatesOf = (ck: CharacterKey) => {
    const space = spaces.get(ck)
    return {
      sets: [...new Set([...(space?.four ?? []), ...(space?.two ?? [])])],
      weapons: [...new Set((space?.weapons ?? []).map((w) => w.key))],
    }
  }
  // the weapon and set effects nobody set up, by rule; KQM mode's own (`conditionalOverrides`)
  // over them (the members' own switches for their gear play no part: `ownBuild`)
  // (from what the members do in the rotation: again when it is played differently)
  const ruleConditionals = () => {
    const ctx = kqmRuleConditionals(database, teamId, {
      attacks: attacksNow(),
      rotationTime: played.value ? undefined : teamOpt.rotationTime,
    })
    return {
      ctx,
      extra: Object.fromEntries(
        Object.entries(ctx).map(([k, v]) => [k, v!.conditional])
      ) as Partial<Record<CharacterKey, IConditionalValues>>,
    }
  }
  const conditionals = { value: ruleConditionals() }
  const conditionalOverrides = kqm.passives

  const builds: Partial<Record<CharacterKey, KqmBuild>> = comparison
    ? structuredClone(comparison.result.builds)
    : {}
  // (a one-copy weapon one member starts with: not the next one's start)
  const claimed = new Set<string>()
  if (!comparison)
    for (const m of optimized) {
      const space = spaces.get(m.characterKey)!
      const start = from?.[m.characterKey]
      const standard = standardOf(m.characterKey)
      // (another run's build, while its weapon is allowed here and its standard the same)
      builds[m.characterKey] =
        start &&
        sameKqmStandard(kqmStandardOf(start.standard), standard) &&
        space.weapons.some(
          (w) =>
            w.key === start.weapon.key &&
            w.refinement === start.weapon.refinement
        )
          ? structuredClone(start)
          : startBuild(space, standard, claimed)
      const held = builds[m.characterKey]!.weapon.key
      if (KQM_ONE_COPY.includes(held)) claimed.add(held)
    }

  const gearOf = (state: Partial<Record<CharacterKey, KqmBuild>>) => {
    const arts: Partial<Record<CharacterKey, Data>> = {}
    const weapons: Partial<Record<CharacterKey, ICachedWeapon>> = {}
    for (const [ck, b] of Object.entries(state) as [CharacterKey, KqmBuild][]) {
      arts[ck] = kqmArtData(b)
      weapons[ck] = kqmWeaponData(b.weapon, ck)
    }
    return { arts, weapons }
  }
  // (a state's Favonius CRIT chances, by its play's timeline: the same builds, the same chances)
  const critKept = new WeakMap<
    TeamEnergyTimeline,
    Map<string, TeamOptEnergyCalculator['favoniusCrit']>
  >()
  /** The calculator with the Favonius holders' CRIT chances for `state`'s builds */
  const withStateCrit = (
    state: Partial<Record<CharacterKey, KqmBuild>>,
    settings: TeamOptEnergyCalculator
  ) => {
    // Only timed traces consume per-hit CRIT chances.
    if (energyMethod(settings) !== 'timed' || !settings.timeline)
      return settings
    const holders = favoniusHolders(
      Object.fromEntries(
        Object.entries(state).map(([ck, b]) => [ck, b?.weapon.key])
      )
    )
    const timeline = settings.timeline
    if (!holders.length) return settings
    let kept = critKept.get(timeline)
    if (!kept) critKept.set(timeline, (kept = new Map()))
    const key = Object.entries(state)
      .map(([ck, b]) => `${ck}=${buildId(b!)}`)
      .sort()
      .join(';')
    if (!kept.has(key)) {
      const { arts, weapons } = gearOf(state)
      if (kept.size >= 64) kept.delete(kept.keys().next().value!)
      kept.set(
        key,
        withFavoniusCrit(database, teamId, gender, settings, holders, {
          arts,
          weapons,
          extraConditionals: conditionals.value.extra,
          conditionalOverrides,
          ...kqmOwnSettings(kqm),
          characters,
          bonusStats,
        }).favoniusCrit
      )
    }
    const favoniusCrit = kept.get(key)
    return favoniusCrit ? { ...settings, favoniusCrit } : settings
  }
  // (every member has a KQM build in `state`: its weapon is the one counted)
  const filtersFor = (
    state: Partial<Record<CharacterKey, KqmBuild>>,
    settings = calculator.value
  ) => {
    const relief = kqmEnergyRelief(
      Object.values(state).map((b) => b!.weapon.key),
      teamOpt
    )
    const calculated = settings
      ? calculateEnergyRecharge(
          keys,
          withStateCrit(state, settings),
          Object.fromEntries(
            Object.entries(state).map(([ck, b]) => [ck, b!.weapon.key])
          ),
          Object.fromEntries(
            Object.entries(state).map(([ck, b]) => [ck, b!.weapon.refinement])
          ),
          Object.fromEntries(
            Object.entries(state).map(([ck, b]) => [ck, b!.sets])
          )
        )
      : undefined
    if (calculated?.errors.length) throw new Error(calculated.errors.join(' '))
    const targets = calculated && solverEnergyTargets(calculated)
    return Object.fromEntries(
      Object.entries(baseFilters).map(([ck, f]) => [
        ck,
        // (a member the calculator has no target for: no requirement, as in Team optimize)
        targets
          ? withErTarget(f ?? {}, targets[ck as CharacterKey])
          : withEnergyRelief(f ?? {}, relief[ck as CharacterKey] ?? 0),
      ])
    ) as Partial<Record<CharacterKey, StatFilters>>
  }

  // a comparison takes its run's work (see `lastWork`), as the rotation plays now
  const root = comparison
    ? (rootOf.get(comparison.result) ?? comparison.result)
    : undefined
  // (a run's own too: a play switched back to finds its problems)
  const runPlays = new Map<string, KqmWork>()
  const workFor = (key: string): KqmWork => {
    const fresh = () => ({ problems: new Map(), searches: new Map() })
    if (root && lastWork?.root !== root)
      lastWork = { root, byPlayed: new Map() }
    const byPlayed = root ? lastWork!.byPlayed : runPlays
    const found = byPlayed.get(key)
    if (found) {
      // (the latest used last)
      byPlayed.delete(key)
      byPlayed.set(key, found)
      return found
    }
    const work = fresh()
    byPlayed.set(key, work)
    while (byPlayed.size > WORK_PLAYS_KEPT)
      byPlayed.delete(byPlayed.keys().next().value!)
    return work
  }
  // (a new run drops the last one's: problems are large; concurrent refits keep it intact)
  if (!comparison && !refitted) lastWork = undefined
  // the work is for the members as they are set up (a member's settings changed since the run:
  // none of it), and for the rotation as played
  const teamStamp = JSON.stringify(
    members.map((m) => [m.teamChar, m.loadoutDatum])
  )
  const workKey = (p: KqmPlayed | undefined) =>
    `${teamStamp}\n${playedKey(p, runSettings.isRefit)}`
  const work = { value: workFor(workKey(played.value)) }

  // (the sets a member's problem holds the effects of: its space's, fewer once narrowed)
  const spaceSets = new WeakMap<
    MemberSpace,
    { sets: Set<string>; id: string }
  >()
  const setsOf = (ck: CharacterKey) => {
    const space = spaces.get(ck)
    if (!space) return undefined
    let found = spaceSets.get(space)
    if (!found) {
      const sets = new Set<string>([...space.four, ...space.two])
      found = { sets, id: [...sets].sort().join(',') }
      spaceSets.set(space, found)
    }
    return found
  }
  /** The team's damage as a function of `ck`'s artifacts, with `weapon` on it, the others as in `state` */
  const problemKey = (
    ck: CharacterKey,
    weapon: KqmWeapon,
    state: Partial<Record<CharacterKey, KqmBuild>>
  ) => {
    const settings = calculator.value
    const build = state[ck]
    const usesCrit =
      settings &&
      energyMethod(settings) === 'timed' &&
      (isFavonius(weapon.key) ||
        Object.entries(state).some(
          ([k, b]) => k !== ck && isFavonius(b?.weapon.key)
        ))
    // The calculator reads held sets for energy, and artifact stats only for timed Favonius hits.
    const own =
      settings && build
        ? `|own=${usesCrit ? buildId(build) : kqmSetsId(build.sets)}`
        : ''
    return `${ck}|${weapon.key}@${weapon.refinement}|${Object.entries(state)
      .filter(([k]) => k !== ck)
      .map(([k, b]) => `${k}=${buildId(b!)}`)
      .sort()
      .join(';')}|${setsOf(ck)?.id ?? ''}${own}`
  }
  const builder = inline ? undefined : builders?.builder(database, isCancelled)

  // Progress: a member's search is a unit, a member's rankings 2.5 (every weapon and every set
  // tried, the teammates searched again for the energy weapons); two rounds are expected (one to
  // find the builds, one to confirm them), a third is added when the second changes one
  const steps = optimized.length
  const rankedMembers = comparison
    ? optimized.filter((m) => m.characterKey === comparison.characterKey)
    : from || skipRankings
      ? []
      : optimized
  const RANK_UNITS = 2.5
  // The rankings may find a better build, then more rounds and rankings follow (`ADOPT_PASSES`):
  // the line stops short of the end until they are known (`CEILINGS`, by pass), and the room left
  // is what they fill. With none, the run ends there.
  const CEILINGS = [0.7, 0.88]
  const adoptPasses = kqm.fullSearch ? ADOPT_PASSES_FULL : ADOPT_PASSES
  const ceilingOf = (pass: number) =>
    comparison || from || skipRankings || maxRounds === 0 || pass >= adoptPasses
      ? 1
      : (CEILINGS[pass] ?? 1)

  return {
    RANK_UNITS,
    bonusStats,
    builder,
    builds,
    candidatesOf,
    ceilingOf,
    characters,
    conditionalOverrides,
    conditionals,
    constellations,
    filtersFor,
    gearOf,
    keptMembers,
    lockRefitSpace,
    problemKey,
    rankedMembers,
    refitted,
    root,
    rootOut,
    ruleConditionals,
    setsOf,
    spaces,
    steps,
    weaponsFor,
    work,
    workFor,
    workKey,
  }
}

export type KqmRunProblems = ReturnType<typeof createKqmRunProblems>
