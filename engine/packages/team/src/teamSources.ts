import { objPathValue } from '@genshin-optimizer/common/util'
import type { CharacterKey, GenderKey } from '@genshin-optimizer/gi/consts'
import type {
  ArtCharDatabase,
  TeamOpt,
  TeamOptAttack,
} from '@genshin-optimizer/gi/db'
import { uiDataForTeam } from '@genshin-optimizer/gi/uidata'
import type { Data, NumNode, OptNode } from '@genshin-optimizer/gi/wr'
import {
  assignReads,
  constant,
  constantFolder,
  data,
  dynamicData,
  greaterEq,
  input,
  max,
  mergeData,
  min,
  none,
  optimize,
  optimizeFolded,
  percent,
  prod,
  sum,
} from '@genshin-optimizer/gi/wr'
import type { BuffContext, TeamDataOverrides } from './data'
import { buffContextKey, getTeamDataSelect, getTeamDataWith } from './data'
import { teamRuleConditionals } from './ruleConditionals'

type Team = ReturnType<typeof uiDataForTeam>

/** Artifact variables stay in a folded formula; everything else is folded in */
const shouldFold = ({ path: [p] }: { path: readonly string[] }) => p !== 'dyn'

/** Attack nodes made once per attack and display (so the same node is folded once) */
type AttackNodes = WeakMap<object, Map<string, NumNode | undefined>>

/** A team calculation in one buff context */
interface TeamView {
  team: Team
  /**
   * `nodes`, read in `data` (a member's data in `team`; `{}` for nodes that carry their own),
   * folded for this context: only the artifact variables stay
   */
  fold: (nodes: NumNode[], data: Data) => NumNode[]
  nodes?: AttackNodes
}

/** Where a rotation's team calculations come from */
export interface TeamSource {
  /** A group of hits' team: its buffs off and in their states, `active` on the field */
  group: (context: BuffContext, active: CharacterKey) => TeamView | undefined
  /** A captured context's team: its states, nothing off */
  captured: (
    states: BuffContext['states'],
    active: CharacterKey
  ) => TeamView | undefined
  /** The rotation's formulas, once all are folded (absent: each fold's are final) */
  finish?: (nodes: OptNode[]) => OptNode[]
}

/** The optimized member's artifact stats become variables, also in the buffs it gives */
function withDynamic(team: Team, dyn: CharacterKey | undefined): Team {
  const own = dyn && team[dyn]?.target.data[0]
  if (own) Object.assign(own, mergeData([own, dynamicData]))
  return team
}

/** A team calculated elsewhere, as a view (folded on its own) */
export const viewOf = (team: Team): TeamView => ({
  team,
  fold: (nodes, data) => optimize(nodes, data, shouldFold) as NumNode[],
})

/**
 * The weapon and set effects nobody set, by rule (`teamRuleConditionals`), under `extra`, for the
 * members' own builds (a calculation that ignores them, KQM's, brings its own)
 */
export function withRules(
  database: ArtCharDatabase,
  teamId: string,
  attacks: TeamOpt['attacks'],
  ownBuild: boolean | undefined,
  extra: TeamDataOverrides['extraConditionals']
): TeamDataOverrides['extraConditionals'] {
  if (ownBuild === false) return extra
  const rules = teamRuleConditionals(database, teamId, attacks)
  if (!extra) return rules
  const merged: NonNullable<TeamDataOverrides['extraConditionals']> = {
    ...rules,
  }
  for (const [ck, values] of Object.entries(extra)) {
    const out: Record<string, unknown> = {
      ...(merged[ck as CharacterKey] ?? {}),
    }
    for (const [item, conds] of Object.entries(values ?? {}))
      out[item] = { ...(out[item] as object), ...(conds as object) }
    merged[ck as CharacterKey] = out as never
  }
  return merged
}

/** One team calculation per buff context (each folded on its own) */
export function contextSource(
  database: ArtCharDatabase,
  teamId: string,
  gender: GenderKey,
  overrides: TeamDataOverrides,
  dyn?: CharacterKey
): TeamSource {
  const view = (team: Team | undefined): TeamView | undefined =>
    team && {
      team: withDynamic(team, dyn),
      fold: (nodes, data) => optimize(nodes, data, shouldFold) as NumNode[],
    }
  const teams = new Map<string, ReturnType<typeof getTeamDataWith>>()
  const groups = new Map<string, TeamView | undefined>()
  const captured = new Map<string, TeamView | undefined>()
  return {
    group(context, active) {
      const key = buffContextKey(context)
      if (!teams.has(key))
        teams.set(
          key,
          getTeamDataWith(database, teamId, { ...overrides, ...context })
        )
      const teamData = teams.get(key)
      const id = `${key}@${active}`
      if (!groups.has(id))
        groups.set(
          id,
          view(
            teamData?.[active]
              ? uiDataForTeam(
                  // the member on the field first, as in the app (its data is the team's
                  // "active" one)
                  { [active]: teamData[active], ...teamData },
                  gender,
                  active
                )
              : undefined
          )
        )
      return groups.get(id)
    },
    captured(states, active) {
      const key = JSON.stringify([states, active])
      if (!captured.has(key)) {
        const team = getTeamDataWith(database, teamId, {
          ...overrides,
          states,
          excluded: [],
        })
        captured.set(
          key,
          view(
            team?.[active]
              ? uiDataForTeam(
                  { [active]: team[active], ...team },
                  gender,
                  active
                )
              : undefined
          )
        )
      }
      return captured.get(key)
    },
  }
}

// (simplified, not put in one canonical order: what takes the formulas does its own sharing; kept
// at module scope so calling `finish` never retains `sharedSource`'s folder caches in a closure)
const finishShared = (all: OptNode[]) => optimizeFolded(all, {}, false)

/**
 * One team calculation for every buff context (`getTeamDataSelect`: a conditional that differs
 * between contexts is a switch), folded with one memory, so what the contexts and the attacks
 * share is computed once; each context's own comes from its switches' values. The same
 * formulas as `contextSource`, for a fraction of the work when a rotation has many contexts.
 */
export function sharedSource(
  database: ArtCharDatabase,
  teamId: string,
  gender: GenderKey,
  overrides: TeamDataOverrides,
  dyn: CharacterKey | undefined,
  contexts: readonly BuffContext[],
  /** `buffContextKey`, as the caller has them already (the same keys) */
  contextKey: (context: BuffContext) => string = buffContextKey
): TeamSource | undefined {
  const select = getTeamDataSelect(database, teamId, overrides, contexts)
  if (!select) return undefined
  const fold = constantFolder(shouldFold)
  const nodes: AttackNodes = new WeakMap()
  const holds = new WeakMap<OptNode, boolean>()
  const teams = new Map<CharacterKey, Team | undefined>()
  const views = new Map<string, TeamView | undefined>()
  const keys = new WeakMap<object, string>()
  const keyOf = (context: BuffContext, by: object) => {
    let key = keys.get(by)
    if (key === undefined) {
      key = contextKey(context)
      keys.set(by, key)
    }
    return key
  }
  const view = (context: BuffContext, active: CharacterKey, by: object) => {
    const key = keyOf(context, by)
    const id = `${key}@${active}`
    if (!views.has(id)) {
      const values = select.values(key)
      if (!values) throw new Error(`Buff context not prepared: ${key}`)
      if (!teams.has(active)) {
        const { teamData } = select
        teams.set(
          active,
          teamData[active]
            ? withDynamic(
                uiDataForTeam(
                  { [active]: teamData[active], ...teamData },
                  gender,
                  active,
                  {},
                  true
                ),
                dyn
              )
            : undefined
        )
      }
      const team = teams.get(active)
      // a switch's read: under `dyn`, its key marked (see `getTeamDataSelect`)
      const value = (read: { path: readonly string[] }) =>
        read.path[0] === 'dyn' && read.path[1].charCodeAt(0) === 0xa7
          ? values[read.path[1]]
          : undefined
      views.set(
        id,
        team && {
          team,
          nodes,
          // (folded with every context's version, then this context's taken; simplified at the
          // end, all the rotation's formulas at once)
          fold: (ns, data) =>
            assignReads(fold(ns, data), value, holds) as NumNode[],
        }
      )
    }
    return views.get(id)
  }
  return {
    group: (context, active) => view(context, active, context),
    captured: (states, active) =>
      view({ states, excluded: [] }, active, states),
    finish: finishShared,
  }
}

/** What an attack's stat snapshots change of its attacker's stats: premod ones and totals */
type SnapshotAdjustments = Record<
  'premod' | 'total',
  Partial<Record<string, NumNode>>
>

/** An attack's own formula in its attacker's display (Ocean-Hued Clam's: from the heals it took) */
export function attackFormula(
  display: Data['display'],
  attack: TeamOptAttack
): NumNode | undefined {
  const node = objPathValue(display ?? {}, attack.path) as NumNode | undefined
  if (
    attack.path.join('.') === 'artifact:OceanHuedClam.heal' &&
    attack.healing?.length
  ) {
    const healing = attack.healing.map(({ path, count }) => {
      const heal = objPathValue(display ?? {}, path) as NumNode | undefined
      return heal?.operation ? prod(heal, count) : constant(0)
    })
    return greaterEq(
      input.artSet.OceanHuedClam,
      4,
      prod(0.9, min(30000, sum(...healing)), input.enemy.physical_resMulti_)
    )
  }
  return node?.operation ? node : undefined
}

/**
 * What an attack sets in its attacker's data for its hits: its bonus stats and stat snapshots,
 * its hit mode, talent multiplier and reaction, and the team infusion it is played with. Its
 * damage is its formula in this data, and so are the stats shown for it.
 */
export function attackLayer(
  attack: TeamOptAttack,
  globalHitMode: string,
  { premod, total }: SnapshotAdjustments = { premod: {}, total: {} }
): Data {
  const hitMode = attack.hitMode === 'global' ? globalHitMode : attack.hitMode
  return {
    premod: Object.fromEntries(
      [
        ...new Set([
          ...Object.keys(attack.bonusStats ?? {}),
          ...Object.keys(premod),
        ]),
      ].map((key) => [
        key,
        sum(
          key.endsWith('_')
            ? percent(
                (attack.bonusStats?.[key as keyof typeof attack.bonusStats] ??
                  0) / 100
              )
            : constant(
                attack.bonusStats?.[key as keyof typeof attack.bonusStats] ?? 0
              ),
          premod[key] ?? constant(0)
        ),
      ])
    ),
    ...(Object.keys(total).length && { total }),
    hit: {
      hitMode: constant(hitMode),
      talentMulti: constant(attack.talentMultiplier ?? 1),
      simReaction: attack.reaction ? constant(attack.reaction) : none,
    },
    // undefined, not `none`: team infusions read the smallest string, and 'none' < 'pyro' would
    // wipe a Pyro team infusion (Bennett C6)
    infusion: {
      team: attack.infusionAura ? constant(attack.infusionAura) : undefined,
    },
  }
}

/** An attack's node: its formula in its own data (`attackLayer`) */
function attackNode(
  display: Data['display'],
  attack: TeamOptAttack,
  globalHitMode: string,
  snapshotAdjustments: SnapshotAdjustments = { premod: {}, total: {} },
  cache?: AttackNodes
): NumNode | undefined {
  // (an attack without snapshots is the same node whatever buffs its hits get)
  if (
    cache &&
    display &&
    !Object.keys(snapshotAdjustments.premod).length &&
    !Object.keys(snapshotAdjustments.total).length
  ) {
    let nodes = cache.get(display)
    if (!nodes) {
      nodes = new Map()
      cache.set(display, nodes)
    }
    const key = JSON.stringify([
      attack.path,
      attack.hitMode === 'global' ? globalHitMode : attack.hitMode,
      attack.reaction,
      attack.infusionAura,
      attack.bonusStats,
      attack.talentMultiplier,
      attack.healing,
    ])
    if (!nodes.has(key))
      nodes.set(key, attackNode(display, attack, globalHitMode))
    return nodes.get(key)
  }
  const node = attackFormula(display, attack)
  return (
    node && data(node, attackLayer(attack, globalHitMode, snapshotAdjustments))
  )
}

/** Native special reactions rank the rolled contributions, rather than their averages.
 * Enumerate at most 16 independent crit outcomes. Each contributor is folded in its own
 * context first, retaining artifact variables for whichever member is being optimized.
 */
export function reactionAttackNode(
  view: TeamView,
  characterKey: CharacterKey,
  attack: TeamOptAttack,
  hitMode: string,
  snapshotFor: ReturnType<typeof snapshotReader>,
  source: TeamSource,
  collectRoll?: (damage: NumNode, probability: NumNode) => void,
  /** Who is on the field for an attack that does not say (its group's) */
  active?: CharacterKey
): NumNode | undefined {
  const current = view.team[characterKey]?.target.data[0]
  if (!current) return undefined
  if (!attack.reactionContributors?.length)
    return attackNode(
      current.display,
      attack,
      hitMode,
      snapshotFor(characterKey, attack, current, view),
      view.nodes
    )
  return rankedReactionNode(
    reactionContributions(view, attack, hitMode, snapshotFor, source, active),
    attack,
    hitMode,
    collectRoll
  )
}

/** A shared reaction's contributor: its own damage of it, non-crit and crit, and its CRIT Rate */
export interface ReactionContribution {
  characterKey: CharacterKey
  base: NumNode
  crit: NumNode
  chance: NumNode
}

/**
 * Each contributor to a shared reaction (`attack.reactionContributors`: Lunar-Crystallize,
 * Lunar-Charged, Stellar Swirl), from its own data (the states it had when the hit landed, when
 * captured)
 */
export function reactionContributions(
  view: TeamView,
  attack: TeamOptAttack,
  hitMode: string,
  snapshotFor: ReturnType<typeof snapshotReader>,
  source: TeamSource,
  /** Who is on the field for an attack that does not say (its group's) */
  active?: CharacterKey
): ReactionContribution[] {
  const nodeName = attack.path[1] ?? ''
  const variant = nodeName.startsWith('stellarswirl')
    ? 'stellarswirl'
    : nodeName === 'lunarcrystallize'
      ? 'lunarcrystallize'
      : 'lunarcharged'
  const element =
    variant === 'stellarswirl'
      ? nodeName.includes('vortex')
        ? 'cryo'
        : 'anemo'
      : variant === 'lunarcrystallize'
        ? 'geo'
        : 'electro'
  return (attack.reactionContributors ?? []).flatMap((key) => {
    const capturedStates = attack.reactionContributorStates?.[key]
    const onField = attack.onField ?? active
    const from =
      capturedStates && onField
        ? source.captured(capturedStates, onField)
        : view
    const own = from?.team[key]?.target.data[0]
    if (!own || !from) return []
    const adjustment = snapshotFor(key, attack, own, from)
    const normal = attackNode(
      own.display,
      { ...attack, hitMode: 'hit' },
      hitMode,
      adjustment,
      from.nodes
    )
    const critical = attackNode(
      own.display,
      { ...attack, hitMode: 'critHit' },
      hitMode,
      adjustment,
      from.nodes
    )
    if (!normal || !critical) return []
    const cr = max(
      0,
      min(
        1,
        sum(
          input.total.critRate_,
          input.total[`${variant}_critRate_`],
          input.total[`${element}_critRate_`]
        )
      )
    )
    const [base, crit, chance] = from.fold([normal, critical, cr], own)
    return [{ characterKey: key, base, crit, chance }]
  })
}

/**
 * A shared reaction's damage from its contributors: 5% of all of theirs, then 55% more of the
 * highest and 25% more of the second; on average, over each one's crit or not
 */
export function rankedReactionNode(
  contributions: readonly ReactionContribution[],
  attack: TeamOptAttack,
  hitMode: string,
  collectRoll?: (damage: NumNode, probability: NumNode) => void
): NumNode {
  if (!contributions.length) return constant(0)
  const ranked = (values: NumNode[]) => {
    const highest = max(...values)
    const pairs = values.flatMap((a, i) =>
      values.slice(i + 1).map((b) => min(a, b))
    )
    const second = pairs.length ? max(...pairs) : constant(0)
    return sum(
      prod(0.05, sum(...values)),
      prod(0.55, highest),
      prod(0.25, second)
    )
  }
  const mode = attack.hitMode === 'global' ? hitMode : attack.hitMode
  if (mode === 'hit') return ranked(contributions.map((c) => c.base))
  if (mode === 'critHit') return ranked(contributions.map((c) => c.crit))
  return sum(
    ...Array.from({ length: 1 << contributions.length }, (_, mask) => {
      const values = contributions.map((c, i) =>
        mask & (1 << i) ? c.crit : c.base
      )
      const probability = prod(
        ...contributions.map((c, i) =>
          mask & (1 << i) ? c.chance : sum(1, prod(-1, c.chance))
        )
      )
      const damage = ranked(values)
      collectRoll?.(damage, probability)
      return prod(probability, damage)
    })
  )
}

/** Whether an attack has a buff off for all its hits (a limit of 0, or a state of '') */
function buffOff(
  attack: TeamOptAttack,
  buff: { owner: string; path: string[] }
) {
  const same = (b: { owner: string; path: string[] }) =>
    b.owner === buff.owner && b.path.join('.') === buff.path.join('.')
  return (
    !!attack.limits?.some((l) => l.hits === 0 && same(l)) ||
    !!attack.states?.some((s) => !s.value && same(s))
  )
}

/**
 * Fold the snapshot's context, while retaining artifact variables for the optimized member. A
 * snapshot of a buff the attack has off adds nothing (a "without this buff" comparison).
 */
export function snapshotReader(teams: TeamSource) {
  const dataOf = (view: TeamView | undefined, member: CharacterKey) => {
    const data = view?.team[member]?.target.data[0]
    return view && data ? { view, data } : undefined
  }
  const foldedCache = new WeakMap<
    TeamView,
    WeakMap<Data, Map<NumNode, NumNode>>
  >()
  const foldOne = (view: TeamView, data: Data, node: NumNode): NumNode => {
    let byData = foldedCache.get(view)
    if (!byData) foldedCache.set(view, (byData = new WeakMap()))
    let byNode = byData.get(data)
    if (!byNode) byData.set(data, (byNode = new Map()))
    let hit = byNode.get(node)
    if (!hit) {
      hit = view.fold([node], data)[0]
      byNode.set(node, hit)
    }
    return hit
  }
  return (
    characterKey: CharacterKey,
    attack: TeamOptAttack,
    /** The member's data in the hit's own team, and that team */
    current: Data,
    currentView: TeamView
  ): SnapshotAdjustments => {
    const adjustments: SnapshotAdjustments = { premod: {}, total: {} }
    for (const snapshot of attack.statSnapshots ?? []) {
      if (snapshot.recipient && snapshot.recipient !== characterKey) continue
      if (snapshot.buff && buffOff(attack, snapshot.buff)) continue
      const source = snapshot.characterKey ?? characterKey
      // A captured total already contains the buff as it was at that earlier time.
      // Replace a captured component relative to that total's context, not the hit's
      // current context, or later source buffs can be counted twice.
      const totalSnapshot = attack.statSnapshots?.find(
        (s) =>
          s !== snapshot &&
          (!s.recipient || s.recipient === characterKey) &&
          s.stat === snapshot.stat &&
          (s.characterKey ?? characterKey) === characterKey &&
          s.path.join('.') === `total.${snapshot.stat}`
      )
      const captured = dataOf(
        teams.captured(snapshot.states, snapshot.onField),
        source
      )
      // (otherwise the source as the hit itself has it: its buffs on and off as at the hit)
      const currentSource = totalSnapshot
        ? dataOf(
            teams.captured(totalSnapshot.states, totalSnapshot.onField),
            source
          )
        : source === characterKey
          ? { view: currentView, data: current }
          : dataOf(currentView, source)
      const original =
        currentSource &&
        (objPathValue(currentSource.data, snapshot.path) as NumNode | undefined)
      const replacement =
        captured &&
        (objPathValue(captured.data, snapshot.path) as NumNode | undefined)
      if (
        !original?.operation ||
        !replacement?.operation ||
        !captured ||
        !currentSource
      )
        continue
      const before = foldOne(currentSource.view, currentSource.data, original)
      const after = foldOne(captured.view, captured.data, replacement)
      const level = adjustments[snapshot.level ?? 'premod']
      level[snapshot.stat] = sum(
        level[snapshot.stat] ?? constant(0),
        after,
        prod(-1, before)
      )
    }
    return adjustments
  }
}
