import {
  crawlObject,
  deepClone,
  deletePropPath,
  layeredAssignment,
  notEmpty,
  objPathValue,
} from '@genshin-optimizer/common/util'
import type { IConditionalValues } from '@genshin-optimizer/engine/formulas'
import { charData } from '@genshin-optimizer/engine/formulas'
import type { CharacterKey } from '@genshin-optimizer/gi/consts'
import { allArtifactSetKeys, allWeaponKeys } from '@genshin-optimizer/gi/consts'
import type {
  ArtCharDatabase,
  ICachedArtifact,
  ICachedWeapon,
  Team,
  TeamCharacter,
  TeamOptBuffOwner,
} from '@genshin-optimizer/gi/db'
import type { ICharacter } from '@genshin-optimizer/gi/good'
import type { Data, StrNode } from '@genshin-optimizer/gi/wr'
import {
  constant,
  customRead,
  getBuildTcArtifactData,
  threshold,
} from '@genshin-optimizer/gi/wr'
/** Every conditional that is set in the team: the members' and the team's own */
import type { BonusStats, BuffRef } from './members'
import { addBonusStats, buffRefKey, teamOptMembers } from './members'
import { teamRuleConditionals } from './ruleConditionals'

export function teamConditionals(
  database: ArtCharDatabase,
  teamId: string
): { ref: BuffRef; value: string }[] {
  const team = database.teams.get(teamId)
  if (!team) return []
  const result: { ref: BuffRef; value: string }[] = []
  const crawl = (owner: TeamOptBuffOwner, obj: unknown, path: string[]) => {
    if (typeof obj === 'string') {
      if (obj) result.push({ ref: { owner, path }, value: obj })
      return
    }
    if (typeof obj !== 'object' || obj === null) return
    for (const [key, value] of Object.entries(obj))
      crawl(owner, value, [...path, key])
  }
  for (const member of teamOptMembers(database, teamId))
    crawl(member.characterKey, member.teamChar.conditional, [])
  crawl('team', team.conditional, [])
  return result
}

/** `base` with `own` on top, per sheet */
export function mergeConditionals(
  base: IConditionalValues | undefined,
  own: IConditionalValues
): IConditionalValues {
  if (!base) return own
  const result: Record<string, Record<string, string>> = {}
  for (const [sheet, values] of Object.entries(base))
    result[sheet] = { ...values }
  for (const [sheet, values] of Object.entries(own))
    result[sheet] = { ...(result[sheet] ?? {}), ...values }
  return result as IConditionalValues
}

/** `conditional` with `overrides` on top: a state per path, `''` deletes it */
function withOverrides<T extends object>(
  conditional: T,
  overrides: Record<string, Record<string, string>> | undefined
): T {
  if (!overrides) return conditional
  const result = deepClone(conditional) as unknown as Record<string, unknown>
  for (const [item, conds] of Object.entries(overrides))
    for (const [cond, value] of Object.entries(conds))
      if (value) layeredAssignment(result, [item, cond], value)
      else deletePropPath(result, [item, cond])
  return result as unknown as T
}

/** `conditional` with the conditionals at `values`' paths in those states */
function withValues<T extends object>(
  conditional: T,
  values: readonly { path: readonly string[]; value: string }[]
): T {
  if (!values.length) return conditional
  const result = deepClone(conditional) as unknown as Record<string, unknown>
  // (an off state is no state: a sheet testing `unequal(cond, undefined, …)` reads '' as on)
  for (const { path, value } of values)
    if (value === '') deletePropPath(result, path as string[])
    // (an 'avg' state, The Widsith's random song, keeps the variant a switch picked)
    else if (value === 'avg' && objPathValue(result, path as string[])) continue
    else layeredAssignment(result, path as string[], value)
  return result as unknown as T
}

function withoutPaths<T extends object>(
  conditional: T,
  paths: readonly (readonly string[])[]
): T {
  if (!paths.length) return conditional
  const result = deepClone(conditional)
  for (const path of paths)
    deletePropPath(result as unknown as Record<string, unknown>, path)
  return result
}

export interface TeamDataOverrides {
  /** Artifacts per member: real ones or data; members without an entry use their loadout's */
  arts?: Partial<Record<CharacterKey, ICachedArtifact[] | Data>>
  /** Conditionals that are off */
  excluded?: readonly BuffRef[]
  /** Conditionals in another state (before `excluded`) */
  states?: readonly (BuffRef & { value: string })[]
  /** Main stats are counted at this level (at least) for every member's artifacts */
  mainStatAssumptionLevel?: number
  /** Weapons per member; members without an entry use their loadout's */
  weapons?: Partial<Record<CharacterKey, ICachedWeapon>>
  /** Conditionals per member, under its own (which win): e.g. a new weapon's passive */
  extraConditionals?: Partial<Record<CharacterKey, IConditionalValues>>
  /** Bonus stats per member, on top of its own (extra buffs: food, an Abyss blessing...) */
  bonusStats?: Partial<Record<CharacterKey, BonusStats>>
  /** A member's character assumptions (e.g. one talent level more, or a standard constellation). */
  characters?: Partial<Record<CharacterKey, CharacterOverride>>
  /**
   * Conditionals per member over its own (they win; before `states`/`excluded`): a state at each
   * path, `''` for off (e.g. KQM mode's weapon and set effects)
   */
  conditionalOverrides?: Partial<
    Record<CharacterKey, Record<string, Record<string, string>>>
  >
  /** The enemy's stats over the team's own (e.g. a boss's RES in another phase of its fight) */
  enemyOverride?: Partial<Record<string, number>>
  /**
   * Whether the members' own build settings count (default: yes): their weapon and artifact set
   * switches and their bonus stats. KQM's builds never take them: KQM's own switches and the rules
   * decide (`conditionalOverrides`, `extraConditionals`), and its extra buffs (`bonusStats`)
   */
  ownBuild?: boolean
  /** Whether the members' own kit switches count (default: yes); KQM's, once it has its own: no */
  ownKit?: boolean
  /** The team's switches instead of its own (`Team.conditional`): KQM's `teamConditional` */
  teamConditional?: Team['conditional']
  /** The enemy instead of the team's (`Team.enemyOverride`), `enemyOverride` still over it: KQM's */
  enemy?: Team['enemyOverride']
}

const GEAR_KEYS = new Set<string>([...allWeaponKeys, ...allArtifactSetKeys])
/** A member's own conditionals: its gear's unless `ownBuild` is off, its kit's unless `ownKit` is */
const ownConditionalOf = <T extends object>(
  conditional: T,
  ownBuild: boolean,
  ownKit: boolean
) =>
  ownBuild && ownKit
    ? conditional
    : (Object.fromEntries(
        Object.entries(conditional).filter(([key]) =>
          GEAR_KEYS.has(key) ? ownBuild : ownKit
        )
      ) as T)

/** Character assumptions for a calculation, without changing the saved character. */
export type CharacterOverride = Partial<
  Pick<ICharacter, 'level' | 'ascension' | 'talent' | 'constellation'>
>

/**
 * The team's calculation data, as `getTeamData` builds it, with overrides for any member: its
 * artifacts, and conditionals turned off.
 */
export function getTeamDataWith(
  database: ArtCharDatabase,
  teamId: string,
  overrides: TeamDataOverrides
): Partial<Record<CharacterKey, Data[]>> | undefined {
  return buildTeamData(database, teamId, overrides)
}

type Switches = Record<string, Record<string, string> | undefined>
type ReplayInputs = {
  bases: Map<TeamOptBuffOwner, Switches>
  multipleSources: boolean
}

function buildTeamData(
  database: ArtCharDatabase,
  teamId: string,
  {
    arts = {},
    excluded = [],
    states = [],
    mainStatAssumptionLevel = 0,
    weapons = {},
    extraConditionals: extra,
    bonusStats: extraBonusStats = {},
    characters = {},
    conditionalOverrides = {},
    enemyOverride: enemyExtra,
    ownBuild = true,
    ownKit = true,
    teamConditional: teamSwitches,
    enemy,
  }: TeamDataOverrides,
  replay?: ReplayInputs
): Partial<Record<CharacterKey, Data[]>> | undefined {
  const team = database.teams.get(teamId)
  if (!team) return undefined
  // (with the members' own builds, the gear effects nobody set are decided by rule)
  const extraConditionals =
    extra ??
    (ownBuild
      ? teamRuleConditionals(database, teamId, team.teamOpt?.attacks ?? {})
      : {})
  const enemyOverride = { ...(enemy ?? team.enemyOverride), ...enemyExtra }
  replay?.bases.set('team', teamSwitches ?? team.conditional)
  const teamConditional = withoutPaths(
    withValues(
      teamSwitches ?? team.conditional,
      states.filter((s) => s.owner === 'team')
    ),
    excluded.filter((e) => e.owner === 'team').map((e) => e.path)
  )
  const teamData: Partial<Record<CharacterKey, Data[]>> = {}
  for (const member of teamOptMembers(database, teamId)) {
    const { characterKey, teamChar, loadoutDatum, isTc } = member
    const {
      infusionAura,
      customMultiTargets,
      conditional,
      bonusStats,
      hitMode,
      reaction,
    } = teamChar
    const dbChar = database.chars.get(characterKey)
    if (!dbChar) continue
    const buildTc = isTc
      ? database.buildTcs.get(loadoutDatum.buildTcId)
      : undefined
    const char: Omit<ICharacter, 'key'> = {
      ...(buildTc?.character ?? dbChar),
      ...characters[characterKey],
    }
    const { level, constellation, ascension, talent } = char

    const memberArts =
      arts[characterKey] ??
      (buildTc
        ? getBuildTcArtifactData(buildTc)
        : (Object.values(
            database.teams.getLoadoutArtifacts(loadoutDatum)
          ).filter(notEmpty) as ICachedArtifact[]))
    const base = withOverrides(
      mergeConditionals(
        extraConditionals[characterKey],
        ownConditionalOf(conditional, ownBuild, ownKit)
      ),
      conditionalOverrides[characterKey]
    )
    const ownConditional = withoutPaths(
      withValues(
        base,
        states.filter((s) => s.owner === characterKey)
      ),
      excluded.filter((e) => e.owner === characterKey).map((e) => e.path)
    )
    const sheetData = charData(
      database.gender,
      false,
      mainStatAssumptionLevel,
      {
        key: characterKey,
        level,
        constellation,
        ascension,
        talent,
        infusionAura,
        customMultiTargets,
        conditional: { ...ownConditional, ...teamConditional },
        bonusStats: ownBuild
          ? extraBonusStats[characterKey]
            ? addBonusStats(bonusStats, extraBonusStats[characterKey])
            : bonusStats
          : (extraBonusStats[characterKey] ?? {}),
        enemyOverride,
        hitMode,
        reaction,
      },
      weapons[characterKey] ?? database.teams.getLoadoutWeapon(loadoutDatum),
      memberArts
    )
    if (!sheetData) continue
    teamData[characterKey] = sheetData
    if (replay) {
      replay.bases.set(characterKey, base)
      // Only the character input can be rebound directly. Other layers need mergeData.
      const index = Array.isArray(memberArts) ? memberArts.length : 1
      if (sheetData.some((d, i) => i !== index && d.conditional))
        replay.multipleSources = true
    }
  }
  return teamData
}

/** Fixed inputs for one synchronous KQM candidate, before timeline states and exclusions. */
export function replayTeamData(
  database: ArtCharDatabase,
  teamId: string,
  overrides: TeamDataOverrides
) {
  const inputs: ReplayInputs = { bases: new Map(), multipleSources: false }
  const team = buildTeamData(
    database,
    teamId,
    { ...overrides, states: [], excluded: [] },
    inputs
  )
  if (!team || inputs.multipleSources) return undefined
  const excluded = overrides.excluded ?? []
  function resolve(
    owner: TeamOptBuffOwner,
    sheet: string,
    states: NonNullable<TeamDataOverrides['states']>
  ) {
    const base = inputs.bases.get(owner)![sheet]
    const applies = (s: BuffRef) => s.owner === owner && s.path[0] === sheet
    const values = states.filter(applies)
    const off = excluded.filter(applies)
    if (!values.length && !off.length) return base
    const selected: Switches = base ? { [sheet]: base } : {}
    return withoutPaths(
      withValues(selected, values),
      off.map((e) => e.path)
    )[sheet]
  }
  function conditionalSheet(
    member: CharacterKey,
    sheet: string,
    states: NonNullable<TeamDataOverrides['states']>
  ) {
    // Even an empty team sheet masks the entire member sheet.
    const values =
      resolve('team', sheet, states) ?? resolve(member, sheet, states)
    if (!values) return undefined
    const result: Data = {}
    crawlObject(
      values,
      ['conditional', sheet],
      (x) => typeof x === 'string',
      (value: string, keys) => layeredAssignment(result, keys, constant(value))
    )
    return result.conditional?.[sheet]
  }
  return { team, conditionalSheet }
}

/** A buff context: the conditionals in another state (`states`), and the ones that are off */
export interface BuffContext {
  excluded: readonly BuffRef[]
  states: readonly (BuffRef & { value: string })[]
}
/** `buffContextKey`'s first half: the buffs that are off */
export const excludedKey = (excluded: BuffContext['excluded']) =>
  excluded.map(buffRefKey).sort().join('/')
/** `buffContextKey`'s second half: the buffs in another state */
export const statesKey = (states: BuffContext['states']) =>
  states
    .map((s) => `${buffRefKey(s)}=${s.value}`)
    .sort()
    .join('/')
export const buffContextKey = ({ excluded, states }: BuffContext) =>
  `${excludedKey(excluded)}#${statesKey(states)}`

/** The team's calculation data for several buff contexts at once (`getTeamDataSelect`) */
export interface TeamDataSelect {
  teamData: Partial<Record<CharacterKey, Data[]>>
  /**
   * A context's values of the switches (by `buffContextKey`): each switch's read (`dyn`, then
   * its key) and the number it reads there; undefined: not one of the contexts given
   */
  values: (contextKey: string) => Record<string, number> | undefined
}

/**
 * `getTeamDataWith` for many buff contexts in one calculation: a conditional whose state differs
 * between `contexts` is a switch in the data (a read under `dyn`, with a branch per state)
 * instead of a constant, so formulas folded once in this data hold every context's version, and
 * a context's own comes from folding them again with its `values` (cheap). The same numbers as
 * one `getTeamDataWith` per context, for a fraction of the work.
 */
export function getTeamDataSelect(
  database: ArtCharDatabase,
  teamId: string,
  {
    arts = {},
    mainStatAssumptionLevel = 0,
    weapons = {},
    extraConditionals: extra,
    bonusStats: extraBonusStats = {},
    characters = {},
    conditionalOverrides = {},
    enemyOverride: enemyExtra,
    ownBuild = true,
    ownKit = true,
    teamConditional: teamSwitches,
    enemy,
  }: Omit<TeamDataOverrides, 'excluded' | 'states'>,
  contexts: readonly BuffContext[]
): TeamDataSelect | undefined {
  const team = database.teams.get(teamId)
  if (!team || !contexts.length) return undefined
  // (with the members' own builds, the gear effects nobody set are decided by rule)
  const extraConditionals =
    extra ??
    (ownBuild
      ? teamRuleConditionals(database, teamId, team.teamOpt?.attacks ?? {})
      : {})
  const enemyOverride = { ...(enemy ?? team.enemyOverride), ...enemyExtra }
  const teamSwitchesNow = teamSwitches ?? team.conditional
  // each context's buffs keyed once, in key order: a member's part of it (its own buffs and the
  // team's) keeps that order, so its key is `buffContextKey` of that part, not sorted again
  const byKey = (a: { key: string }, b: { key: string }) =>
    a.key < b.key ? -1 : a.key > b.key ? 1 : 0
  const keyed = contexts.map(({ excluded, states }) => ({
    excluded: excluded
      .map((e) => ({ owner: e.owner, key: buffRefKey(e) }))
      .sort(byKey),
    states: states
      .map((s) => ({ owner: s.owner, key: `${buffRefKey(s)}=${s.value}` }))
      .sort(byKey),
  }))
  const joined = (keys: readonly { key: string }[]) =>
    keys.map((k) => k.key).join('/')
  const contextKeys = keyed.map(
    ({ excluded, states }) => `${joined(excluded)}#${joined(states)}`
  )
  const switches: Record<string, number>[] = contexts.map(() => ({}))
  const flat = (conditional: object) => {
    const out = new Map<string, { path: string[]; value: string }>()
    crawlObject(
      conditional,
      [],
      (x: unknown) => typeof x === 'string',
      (value: string, path: string[]) =>
        out.set(JSON.stringify(path), { path, value })
    )
    return out
  }
  const teamData: Partial<Record<CharacterKey, Data[]>> = {}
  for (const member of teamOptMembers(database, teamId)) {
    const { characterKey, teamChar, loadoutDatum, isTc } = member
    const {
      infusionAura,
      customMultiTargets,
      conditional,
      bonusStats,
      hitMode,
      reaction,
    } = teamChar
    const dbChar = database.chars.get(characterKey)
    if (!dbChar) continue
    const buildTc = isTc
      ? database.buildTcs.get(loadoutDatum.buildTcId)
      : undefined
    const char: Omit<ICharacter, 'key'> = {
      ...(buildTc?.character ?? dbChar),
      ...characters[characterKey],
    }
    const { level, constellation, ascension, talent } = char
    const memberArts =
      arts[characterKey] ??
      (buildTc
        ? getBuildTcArtifactData(buildTc)
        : (Object.values(
            database.teams.getLoadoutArtifacts(loadoutDatum)
          ).filter(notEmpty) as ICachedArtifact[]))
    // the member's conditionals in each context, as `getTeamDataWith` makes them
    const base = withOverrides(
      mergeConditionals(
        extraConditionals[characterKey],
        ownConditionalOf(conditional, ownBuild, ownKit)
      ),
      conditionalOverrides[characterKey]
    )
    // (most contexts differ in other members' conditionals only: each distinct one once)
    const distinctContexts = new Map<string, ReturnType<typeof flat>>()
    const theirs = ({ owner }: { owner: string }) =>
      owner === characterKey || owner === 'team'
    const perContext = contexts.map(({ states, excluded }, c) => {
      const id = `${joined(keyed[c].excluded.filter(theirs))}#${joined(keyed[c].states.filter(theirs))}`
      let one = distinctContexts.get(id)
      if (!one) {
        const own = states.filter((s) => s.owner === characterKey)
        const ownOff = excluded.filter((e) => e.owner === characterKey)
        const teams = states.filter((s) => s.owner === 'team')
        const teamOff = excluded.filter((e) => e.owner === 'team')
        one = flat({
          ...withoutPaths(
            withValues(base, own),
            ownOff.map((e) => e.path)
          ),
          ...withoutPaths(
            withValues(teamSwitchesNow, teams),
            teamOff.map((e) => e.path)
          ),
        })
        distinctContexts.set(id, one)
      }
      return one
    })
    // one conditional for all of them: the same state everywhere as it is, else a switch
    const universal: Record<string, unknown> = {}
    const switched: { path: string[]; node: StrNode }[] = []
    const seen = new Set<string>()
    for (const one of perContext)
      for (const [id, { path }] of one) {
        if (seen.has(id)) continue
        seen.add(id)
        const values = perContext.map((c) => c.get(id)?.value)
        if (values.every((v) => v === values[0])) {
          layeredAssignment(universal, path, values[0]!)
          continue
        }
        const distinct = [
          ...new Set(values.filter((v): v is string => v !== undefined)),
        ]
        const key = `§${characterKey}§${path.join('.')}`
        const read = customRead(['dyn', key])
        // 0: no state (the conditional is absent); i: the i-th state
        let node: StrNode = constant(undefined)
        distinct.forEach((value, i) => {
          node = threshold(read, i + 1, constant(value), node)
        })
        values.forEach((v, c) => {
          switches[c][key] = v === undefined ? 0 : distinct.indexOf(v) + 1
        })
        // (a placeholder: the data is built with a state there, then given the switch)
        layeredAssignment(universal, path, distinct[0])
        switched.push({ path, node })
      }
    const sheetData = charData(
      database.gender,
      false,
      mainStatAssumptionLevel,
      {
        key: characterKey,
        level,
        constellation,
        ascension,
        talent,
        infusionAura,
        customMultiTargets,
        conditional: universal as unknown as TeamCharacter['conditional'] &
          typeof team.conditional,
        bonusStats: ownBuild
          ? extraBonusStats[characterKey]
            ? addBonusStats(bonusStats, extraBonusStats[characterKey])
            : bonusStats
          : (extraBonusStats[characterKey] ?? {}),
        enemyOverride,
        hitMode,
        reaction,
      },
      weapons[characterKey] ?? database.teams.getLoadoutWeapon(loadoutDatum),
      memberArts
    )
    if (!sheetData) continue
    if (switched.length) {
      // (the character's own data: after its artifacts', before its weapon's)
      const own = sheetData[Array.isArray(memberArts) ? memberArts.length : 1]
      if (!own?.['conditional'])
        throw new Error('No conditional data to switch')
      for (const { path, node } of switched)
        layeredAssignment(own, ['conditional', ...path], node)
    }
    teamData[characterKey] = sheetData
  }
  const values = new Map(contextKeys.map((key, c) => [key, switches[c]]))
  return { teamData, values: (key) => values.get(key) }
}
