import type { CharacterKey } from '@genshin-optimizer/gi/consts'
import type { TeamOptAttack } from '@genshin-optimizer/gi/db'
import type { InputPremodKey } from '@genshin-optimizer/gi/wr-types'
import {
  type BuffRef,
  collectBuffRefs,
  extendHitlagEnd,
  indexedAttackStates,
  refKey,
  windowsValue,
} from './attackStates'
import { GEAR_KEYS } from './gearEffects'
import { ownerSnapshots } from './ownerSnapshots'
import type { SimulationResult } from './simulationTypes'
import type { SimBuffOwner, SimBuffWindow, SimHit } from './types'

export {
  extendHitlagEnd,
  type HitlagEnd,
  refKey,
  windowsValue,
} from './attackStates'

/**
 * States a snapshotted attack takes at its hit, by the stat they give: the enemy's aura (Cryo
 * Resonance's and Blizzard Strayer's CRIT Rate, Lavawalker's and Thundersoother's DMG Bonus) and
 * Furina's Fanfare
 */
const LIVE_SNAPSHOT_STATES: Partial<Record<string, readonly string[]>> = {
  critRate_: ['resonance.ShatteringIce', 'BlizzardStrayer.state'],
  all_dmg_: ['Lavawalker.state', 'Thundersoother.state', 'Furina.burstFanfare'],
}

/**
 * The last of the kept rotations alone (what a timeline shows), from a run that kept several:
 * its hits (the counted buffs' hit indices remapped), actions, waits, swaps and auras; waits per
 * rotation (`stalls`, averaged). Each sample is cut the same way. A run that kept one: itself.
 */
export function lastRotation(sim: SimulationResult): SimulationResult {
  if (sim.samples?.length) {
    const samples = sim.samples.map(({ probability, result }) => ({
      probability,
      result: lastRotation(result),
    }))
    const first = samples[0].result
    return {
      ...sim,
      hits: first.hits,
      start: first.start,
      rotationStarts: first.rotationStarts,
      countedBuffs: first.countedBuffs,
      actions: first.actions,
      waits: first.waits,
      skillUses: first.skillUses,
      optionalSkills: first.optionalSkills,
      skippedOptionalBursts: first.skippedOptionalBursts,
      swaps: first.swaps,
      stallSpans: first.stallSpans,
      ...(first.auras && { auras: first.auras }),
      samples,
      frames: samples.reduce((n, s) => n + s.probability * s.result.frames, 0),
      stalls: samples.reduce<Record<string, number>>((out, s) => {
        for (const [label, frames] of Object.entries(s.result.stalls ?? {}))
          out[label] = (out[label] ?? 0) + s.probability * frames
        return out
      }, {}),
    }
  }
  const starts = sim.rotationStarts
  if (!starts || starts.length < 2) return sim
  let from = starts[starts.length - 1]
  let end = sim.start + sim.frames
  // A rotation that starts by waiting for a cooldown left from the one before (Odette EE alone):
  // shown from its first action, the wait at its end. (The one before it, played the same, from
  // its first action to the last one's.)
  const firstAt = (a: number, b: number) =>
    Math.min(
      ...[...sim.actions, ...(sim.waits ?? [])]
        .filter((x) => x.index === 0 && x.start >= a && x.start < b)
        .map((x) => x.start)
    )
  const prev = starts[starts.length - 2]
  const lastFirst = firstAt(from, end)
  const prevFirst = firstAt(prev, from)
  if (
    Number.isFinite(lastFirst) &&
    Number.isFinite(prevFirst) &&
    sim.stallSpans?.some((w) => w.t >= from && w.t < lastFirst)
  ) {
    from = prevFirst
    end = lastFirst
  }
  const within = (t: number) => t >= from && t < end
  const index = new Map<number, number>()
  const hits: SimHit[] = []
  sim.hits.forEach((h, i) => {
    if (!within(h.t)) return
    index.set(i, hits.length)
    hits.push(h)
  })
  const countedBuffs = sim.countedBuffs
    .map((b) => ({
      ...b,
      hits: new Set(
        [...b.hits].flatMap((i) => (index.has(i) ? [index.get(i)!] : []))
      ),
    }))
    .filter((b) => b.hits.size)
  const auras = sim.auras && [
    { t: from, auras: sim.auras.filter((a) => a.t <= from).pop()?.auras ?? {} },
    ...sim.auras.filter((a) => a.t > from && a.t < end),
  ]
  return {
    ...sim,
    ...(auras && { auras }),
    hits,
    start: from,
    frames: end - from,
    rotationStarts: [from],
    countedBuffs,
    actions: sim.actions.filter((a) => within(a.start)),
    waits: sim.waits?.filter((a) => within(a.start)),
    skillUses: sim.skillUses?.filter((u) => within(u.t)),
    optionalSkills: sim.optionalSkills?.filter(
      (s) => s.rotationStart === from || (from !== starts.at(-1) && within(s.t))
    ),
    skippedOptionalBursts: sim.skippedOptionalBursts?.filter((s) =>
      within(s.t)
    ),
    swaps: sim.swaps?.filter((w) => within(w.start)),
    stallSpans: sim.stallSpans?.filter((w) => within(w.t)),
    stalls: Object.fromEntries(
      Object.entries(sim.stalls ?? {}).map(([label, frames]) => [
        label,
        frames / starts.length,
      ])
    ),
  }
}

/** gcsim's Lunar / Stellar Swirl contributor multipliers, by rank */
export const REACTION_NAMES: Record<string, string> = {
  vaporize: 'Vaporize',
  melt: 'Melt',
  aggravate: 'Aggravate',
  spread: 'Spread',
}

export const sameRef = (
  a: { owner: string; path: string[] },
  b: { owner: string; path: string[] }
) => a.owner === b.owner && a.path.join('.') === b.path.join('.')

type Current = (owner: SimBuffOwner, path: string[]) => string | undefined

/** Every buff the simulation decides, and its state at each hit ('' when off) */
function buffStates(
  sim: SimulationResult,
  declared: BuffRef[] = [],
  /** The members' own states (`SimBuffWindow.offOnly` buffs count only where one is saved) */
  current?: Current,
  indexed = false
) {
  const pauses =
    sim.hitlagEvents ??
    sim.hits.filter((h) => h.path.join('.') === '_marker.hitlag')
  const ends = new Map<SimBuffWindow, Map<CharacterKey, number>>()
  const endAt = (window: SimBuffWindow, character: CharacterKey) => {
    if (!window.hitlag) return window.end
    let byCharacter = ends.get(window)
    if (!byCharacter) ends.set(window, (byCharacter = new Map()))
    const cached = byCharacter.get(character)
    if (cached !== undefined) return cached
    const { end } = extendHitlagEnd(window, character, pauses, 0, {
      end: window.end,
      enemyPauseEnd: -1,
    })
    byCharacter.set(character, end)
    return end
  }
  // (every lookup by a buff's key, made once: a rotation has thousands of hits and windows)
  // The indexed reader already has the complete union, including refs unique to other samples.
  const refs = indexed ? declared : [...declared]
  if (!indexed) collectBuffRefs(sim, refs, new Set(declared.map(refKey)))
  const keys = refs.map(refKey)
  /** Each buff's entries, in the simulation's order */
  const byKey = <T extends { owner: string; path: string[] }>(list: T[]) => {
    const map = new Map<string, T[]>()
    for (const item of list) {
      const key = refKey(item)
      const entries = map.get(key)
      if (entries) entries.push(item)
      else map.set(key, [item])
    }
    return map
  }
  const windowsOf = byKey(sim.buffWindows)
  const countedOf = byKey(sim.countedBuffs)
  const offOnly = keys.map((key) => windowsOf.get(key)?.every((w) => w.offOnly))
  const blank = refs.map(
    (ref, r) => offOnly[r] && !current?.(ref.owner, ref.path)
  )
  const lateWindows = sim.buffWindows.filter((w) => w.late && w.end > w.start)
  /** The buffs with a window written after the fact (`SimBuffWindow.late`) on at `t` */
  const lateAt = (t: number, character: CharacterKey) => {
    const late = new Set<string>()
    for (const w of lateWindows)
      if (
        w.start <= t &&
        t < endAt(w, character) &&
        (!w.recipient || w.recipient === character)
      )
        late.add(refKey(w))
    return late
  }
  const scan = (hit: SimHit, index: number) => {
    // (the hit's own states by buff; the first one for a buff, as `find` took it)
    let snapshots: Map<string, string> | undefined
    if (hit.states?.length) {
      snapshots = new Map()
      for (const s of hit.states) {
        const key = refKey(s)
        if (!snapshots.has(key)) snapshots.set(key, s.value)
      }
    }
    return refs.map((ref, r) => {
      if (blank[r]) return ''
      const key = keys[r]
      const snapshot = snapshots?.get(key)
      if (snapshot !== undefined) return snapshot
      // counted buffs (one entry per cast or value): the entry that counts this hit
      const counted = countedOf.get(key)
      if (counted?.length)
        return counted.find((c) => c.hits.has(index))?.value ?? ''
      const on = (windowsOf.get(key) ?? []).filter(
        (w) =>
          w.start <= hit.t &&
          hit.t < endAt(w, hit.characterKey) &&
          (!w.recipient || w.recipient === hit.characterKey)
      )
      return windowsValue(ref.path, on)
    })
  }
  const stateAt = indexed
    ? indexedAttackStates(refs, keys, blank, windowsOf, countedOf, endAt)
    : scan
  const givenSnapshots = ownerSnapshots({
    windows: sim.buffWindows,
    refs,
    stateAt,
    endAt,
    keyOf: refKey,
  })
  const valuesOf = new WeakMap<object, string[]>()
  /** A list of states as each buff's value (the first one for a buff; '' if none) */
  const valuesFrom = (
    states: { owner: string; path: string[]; value: string }[]
  ) => {
    // (an owner's snapshot is one list shared by every hit that takes it: read once)
    const known = valuesOf.get(states)
    if (known) return [...known]
    const by = new Map<string, string>()
    for (const s of states) {
      const key = refKey(s)
      if (!by.has(key)) by.set(key, s.value)
    }
    const values = keys.map((key) => by.get(key) ?? '')
    valuesOf.set(states, values)
    return [...values]
  }
  return { refs, keys, stateAt, valuesFrom, lateAt, offOnly, givenSnapshots }
}

/**
 * The owners' snapshots (`SimBuffWindow.snapshot`) each member takes at a frame, as a hit of theirs
 * landing then would (with every buff's state captured): what a timeline's moment shows of their
 * stats, as the damage then takes them
 */
export function momentSnapshots(
  sim: SimulationResult,
  t: number,
  onField: CharacterKey,
  members: readonly CharacterKey[]
): Partial<Record<CharacterKey, NonNullable<TeamOptAttack['statSnapshots']>>> {
  const { stateAt, givenSnapshots } = buffStates(sim)
  const out: Partial<
    Record<CharacterKey, NonNullable<TeamOptAttack['statSnapshots']>>
  > = {}
  for (const characterKey of members) {
    const hit: SimHit = {
      t,
      characterKey,
      onField,
      path: ['_moment'],
      tag: 'other',
      element: 'physical',
      label: '',
    }
    const { snapshots } = givenSnapshots(hit, stateAt(hit, -1))
    if (snapshots.length)
      out[characterKey] = snapshots.map(({ t: _, states = [], ...s }) => ({
        ...s,
        states,
      }))
  }
  return out
}

/**
 * The state each buff the simulation decides is in for most of the rotation's damage (by hits),
 * among the hits it covers: the team's own conditional is set to it, so the buff shows on in
 * Team Optimize, and the attacks outside it turn it off.
 */
export function rotationBuffDefaults(
  sim: SimulationResult
): { owner: SimBuffOwner; path: string[]; value: string }[] {
  const refs: { owner: SimBuffOwner; path: string[] }[] = []
  const indexOf = new Map<string, number>()
  const weights: Map<string, number>[] = []
  for (const { result, probability } of sim.samples ?? [
    { result: sim, probability: 1 },
  ]) {
    const { refs: sampleRefs, keys, stateAt } = buffStates(result)
    const indices = sampleRefs.map((ref, r) => {
      const found = indexOf.get(keys[r])
      if (found !== undefined) return found
      indexOf.set(keys[r], refs.length)
      refs.push(ref)
      weights.push(new Map())
      return refs.length - 1
    })
    result.hits.forEach((hit, index) => {
      if (hit.path[0].startsWith('_') || hit.damage === false) return
      stateAt(hit, index).forEach((state, i) => {
        const weight = weights[indices[i]]
        if (state)
          weight.set(
            state,
            (weight.get(state) ?? 0) + probability * (hit.weight ?? 1)
          )
      })
    })
  }
  return refs.flatMap((ref, i) => {
    const best = [...weights[i]].sort((a, b) => b[1] - a[1])[0]
    return best ? [{ ...ref, value: best[0] }] : []
  })
}

type HitAttacks = Map<SimHit, { characterKey: CharacterKey; index: number }>
const mergeKey = (member: string, attack: TeamOptAttack) =>
  JSON.stringify([member, { ...attack, hits: undefined }])

/**
 * Samples' attacks as one list: an attack the same in several samples is one, its hits by each
 * sample's probability; with `hitAttacks`, every sample's hits' attack in that list
 */
function mergedSamples(
  samples: NonNullable<SimulationResult['samples']>,
  current: Current | undefined,
  declared: BuffRef[],
  explicitGear: boolean,
  { hitAttacks, indexed }: { hitAttacks?: HitAttacks; indexed?: boolean } = {}
): Partial<Record<CharacterKey, TeamOptAttack[]>> {
  // A buff that exists only in one sample must still be explicitly off in
  // the others, including when the saved loadout/default has it enabled.
  const refs = [...declared]
  const known = new Set(declared.map(refKey))
  for (const { result } of samples) collectBuffRefs(result, refs, known)
  const groups = new Map<
    string,
    { member: CharacterKey; attack: TeamOptAttack; index: number }
  >()
  const hitKeys: [SimHit, string][] = []
  for (const { probability, result } of samples) {
    const own: HitAttacks | undefined = hitAttacks && new Map()
    const attacks =
      indexed && !result.samples
        ? attacksForSample(result, current, refs, explicitGear, {
            indexed,
            hitAttacks: own,
          })
        : rotationAttacks(result, current, refs, own, explicitGear)
    for (const [member, list] of Object.entries(attacks))
      for (const attack of list) {
        const group = groups.get(mergeKey(member, attack))
        if (group) group.attack.hits += attack.hits * probability
        else
          groups.set(mergeKey(member, attack), {
            member: member as CharacterKey,
            attack: { ...attack, hits: attack.hits * probability },
            index: 0,
          })
      }
    for (const [hit, at] of own ?? []) {
      const attack = attacks[at.characterKey]?.[at.index]
      if (attack) hitKeys.push([hit, mergeKey(at.characterKey, attack)])
    }
  }
  const out: Partial<Record<CharacterKey, TeamOptAttack[]>> = {}
  for (const group of groups.values()) {
    group.index = (out[group.member] ??= []).push(group.attack) - 1
  }
  for (const [hit, key] of hitKeys) {
    const group = groups.get(key)
    if (group)
      hitAttacks?.set(hit, { characterKey: group.member, index: group.index })
  }
  return out
}

/**
 * The simulation's attacks as `rotationAttacks` lists them, samples merged, and every hit's
 * attack among them, each sample's hits too: what a figure over all the samples reads a hit's
 * damage from
 */
export function sampledAttacks(
  sim: SimulationResult,
  current?: (owner: SimBuffOwner, path: string[]) => string | undefined,
  explicitGear = false
) {
  const hitAttacks: HitAttacks = new Map()
  const attacks = sim.samples
    ? mergedSamples(sim.samples, current, [], explicitGear, { hitAttacks })
    : rotationAttacks(sim, current, [], hitAttacks, explicitGear)
  return { attacks, hitAttacks }
}

/** KQM reads completed samples with fixed defaults and no live hit callbacks. */
export function replayAttacks(
  sim: SimulationResult,
  current: Current,
  explicitGear: boolean
) {
  if (sim.samples)
    return mergedSamples(sim.samples, current, [], explicitGear, {
      indexed: true,
    })
  const refs: BuffRef[] = []
  collectBuffRefs(sim, refs, new Set())
  return attacksForSample(sim, current, refs, explicitGear, { indexed: true })
}

/**
 * The simulation as Team Optimize attacks: hits of the same node, member on the field and buff
 * states are one attack; each modelled buff is set on (`states`) or off (a 0-hit `limits` entry)
 * for it, whatever the member's own conditional says.
 */
export function rotationAttacks(
  sim: SimulationResult,
  /**
   * The member's own state of a conditional (its loadout's): an attack only carries the buffs
   * whose state differs from it (on when it is off, off when it is on)
   */
  current?: Current,
  declared: BuffRef[] = [],
  /**
   * Filled with each hit's attack (its member's attack at `index`), for a simulation without
   * samples: what a timeline reads a hit's damage from
   */
  hitAttacks?: HitAttacks,
  /** Keep simulated gear states independent of defaults derived from the attack list. */
  explicitGear = false,
  /** Zero-damage hits (`damage: false`) get attacks too (their CRIT: Favonius), unless sampled */
  noDamage = false
): Partial<Record<CharacterKey, TeamOptAttack[]>> {
  if (sim.samples)
    return mergedSamples(sim.samples, current, declared, explicitGear)
  return attacksForSample(sim, current, declared, explicitGear, {
    hitAttacks,
    noDamage,
  })
}

function attacksForSample(
  sim: SimulationResult,
  current: Current | undefined,
  declared: BuffRef[],
  explicitGear: boolean,
  {
    hitAttacks,
    noDamage,
    indexed,
  }: { hitAttacks?: HitAttacks; noDamage?: boolean; indexed?: boolean }
) {
  const { refs, keys, stateAt, valuesFrom, lateAt, offOnly, givenSnapshots } =
    buffStates(sim, declared, current, indexed)
  const groups = new Map<
    string,
    {
      hit: SimHit
      states: string[]
      count: number
      contributorStates?: TeamOptAttack['reactionContributorStates']
      /** The simulation's hits it stands for */
      sources: SimHit[]
    }
  >()
  const hasCurrent = current !== undefined
  const explicit = refs.map(
    (ref, i) => explicitGear && !offOnly[i] && GEAR_KEYS.has(ref.path[0])
  )
  // The saved baseline is fixed for this conversion. Resolve it once per buff,
  // since a lookup can read the team database and evaluate gear rules.
  const defaults = refs.map((ref, i) =>
    explicit[i] ? undefined : current?.(ref.owner, ref.path)
  )
  // Intern `{ owner, path, value }` objects across hits/contributors/snapshots so
  // multi-contributor reactions & candidate gear replays don't allocate thousands of duplicates.
  const statePool = refs.map(
    () =>
      new Map<string, { owner: SimBuffOwner; path: string[]; value: string }>()
  )
  const offPool = refs.map((ref) => ({
    owner: ref.owner,
    path: ref.path,
    hits: 0,
  }))
  const stateEntry = (i: number, value: string) => {
    let entry = statePool[i].get(value)
    if (!entry) {
      const ref = refs[i]
      entry = { owner: ref.owner, path: ref.path, value }
      statePool[i].set(value, entry)
    }
    return entry
  }
  // When `current` gives the caller's baseline conditionals, captured contexts (reaction
  // contributors and stat snapshots) only need entries that differ from that baseline (or
  // explicit gear entries), matching `on`/`off` below. Without `current`, keep every ref so
  // callers evaluating against unknown defaults still turn off simulated buffs.
  const capturedStates = (values: string[]) => {
    if (!hasCurrent) return refs.map((_, i) => stateEntry(i, values[i]))
    const list: { owner: SimBuffOwner; path: string[]; value: string }[] = []
    for (let i = 0; i < refs.length; i++) {
      const v = values[i]
      if (explicit[i] || (v || undefined) !== (defaults[i] || undefined))
        list.push(stateEntry(i, v))
    }
    return list
  }
  const add = (hit: SimHit, states: string[], w: number, source: SimHit) => {
    const contributorStates = hit.contributors?.length
      ? Object.fromEntries(
          [...new Set(hit.contributors)].slice(0, 4).map((characterKey) => {
            const values = stateAt({ ...hit, characterKey }, -1)
            return [characterKey, capturedStates(values)]
          })
        )
      : undefined
    const key = [
      JSON.stringify(contributorStates ?? {}),
      hit.characterKey,
      hit.path.join('.'),
      hit.label,
      hit.element,
      JSON.stringify(hit.contributors ?? []),
      hit.onField,
      hit.reaction ?? '',
      JSON.stringify(hit.healing ?? []),
      snapshotKeys.get(hit) ?? JSON.stringify(hit.statSnapshots ?? []),
      hit.talentMultiplier ?? 1,
      JSON.stringify(hit.bonusStats ?? {}),
      ...states,
    ].join('|')
    const g = groups.get(key)
    if (g) {
      g.count += w
      g.sources.push(source)
    } else
      groups.set(key, {
        hit,
        states,
        count: w,
        contributorStates,
        sources: [source],
      })
  }
  /**
   * gcsim's snapshotDelay: a hit whose attacker's buffs changed between its snapshot and its
   * impact takes its offensive stats as they were at the snapshot (enemy debuffs at impact).
   */
  const snapshotKeys = new WeakMap<SimHit, string>()
  const withCastSnapshot = (
    hit: SimHit,
    states: string[],
    index: number
  ): SimHit => {
    if (hit.snapshotT === undefined) return hit
    const onField = hit.snapshotOnField ?? hit.onField ?? hit.characterKey
    const atSnapshot = () =>
      stateAt({ ...hit, t: hit.snapshotT!, onField, states: undefined }, index)
    // (a set's or weapon's window written after the snapshot, for frames before it: as it was)
    let snapshotStates = hit.snapshotStates
    if (snapshotStates) {
      const late = lateAt(hit.snapshotT, hit.characterKey)
      if (late.size) {
        const settled = atSnapshot()
        snapshotStates = [
          ...refs.flatMap((ref, i) =>
            late.has(keys[i]) ? [{ ...ref, value: settled[i] }] : []
          ),
          ...snapshotStates.filter((x) => !late.has(refKey(x))),
        ]
      }
    }
    const then = snapshotStates ? valuesFrom(snapshotStates) : atSnapshot()
    // (the hit's own snapshotted states stand at both times)
    const own = new Set(hit.states?.map(refKey))
    if (then.every((v, i) => v === states[i] || own.has(keys[i]))) return hit
    const move =
      hit.tag === 'plunge'
        ? 'plunging'
        : (['normal', 'charged', 'skill', 'burst'] as const).find(
            (m) => m === hit.tag
          )
    const stats = [
      'atk',
      'hp',
      'def',
      'eleMas',
      'critRate_',
      'critDMG_',
      'all_dmg_',
      `${hit.element}_dmg_`,
      ...(move ? [`${move}_dmg_`] : []),
    ] as InputPremodKey[]
    const out: SimHit = {
      ...hit,
      statSnapshots: [
        ...(hit.statSnapshots ?? []),
        ...stats
          .filter(
            (stat) =>
              !hit.statSnapshots?.some(
                (s) =>
                  (!s.characterKey || s.characterKey === hit.characterKey) &&
                  s.stat === stat &&
                  s.path.join('.') === `total.${stat}`
              )
          )
          .map((stat) => ({
            stat,
            path: ['total', stat],
            t: hit.snapshotT!,
            onField,
            // (the hit's own states hold at the snapshot too, unless it snapshotted another value)
            ...(snapshotStates
              ? {
                  states: [
                    ...snapshotStates,
                    ...(hit.states ?? []).filter(
                      (x) => !snapshotStates!.some((y) => sameRef(x, y))
                    ),
                  ],
                }
              : {}),
          })),
      ],
    }
    // (grouped by the buffs it snapshotted, not by its frame)
    snapshotKeys.set(
      out,
      `${onField}|${stats.join(',')}|${then.join('|')}|${JSON.stringify(hit.statSnapshots ?? [])}`
    )
    return out
  }
  sim.hits.forEach((h, index) => {
    if (h.path[0].startsWith('_') || (h.damage === false && !noDamage)) return
    const states = stateAt(h, index)
    const cast = withCastSnapshot(h, states, index)
    const given = givenSnapshots(h, states)
    const hit = given.snapshots.length
      ? {
          ...cast,
          statSnapshots: [...(cast.statSnapshots ?? []), ...given.snapshots],
        }
      : cast
    // (grouped by what the owners' snapshots take, not by when their buffs were applied)
    if (given.snapshots.length)
      snapshotKeys.set(
        hit,
        `${snapshotKeys.get(cast) ?? JSON.stringify(cast.statSnapshots ?? [])}|${given.key}`
      )
    const w = hit.weight ?? 1
    // (a reaction with contributors stays on its trigger: they roll crit independently before
    // ranking, so a static split of average damage cannot represent the native expectation)
    add(hit, states, w, h)
  })
  const out: Partial<Record<CharacterKey, TeamOptAttack[]>> = {}
  for (const {
    hit,
    states,
    count,
    contributorStates,
    sources,
  } of groups.values()) {
    const attack: TeamOptAttack = {
      path: hit.path,
      hits: Math.round(count * 100) / 100,
      hitMode: 'avgHit',
      element: hit.element,
      ...(hit.talentMultiplier !== undefined
        ? { talentMultiplier: hit.talentMultiplier }
        : {}),
      ...(hit.bonusStats ? { bonusStats: hit.bonusStats } : {}),
      ...(hit.contributors?.length
        ? {
            reactionContributors: [...new Set(hit.contributors)].slice(0, 4),
            reactionContributorStates: contributorStates,
          }
        : {}),
      ...(hit.onField ? { onField: hit.onField } : {}),
      ...(hit.reaction ? { reaction: hit.reaction } : {}),
      ...(hit.healing ? { healing: hit.healing } : {}),
      ...(hit.statSnapshots
        ? {
            statSnapshots: hit.statSnapshots.map((snapshot) => {
              const values = snapshot.states
                ? valuesFrom(snapshot.states)
                : stateAt(
                    {
                      ...hit,
                      characterKey: snapshot.characterKey ?? hit.characterKey,
                      t: snapshot.t,
                      onField: snapshot.onField,
                      states: undefined,
                    },
                    -1
                  )
              // Native attack modifiers stay live even when the attack's base stats snapshot.
              if (
                ['total', 'premod'].includes(snapshot.path[0]) &&
                (!snapshot.characterKey ||
                  snapshot.characterKey === hit.characterKey)
              )
                refs.forEach((ref, i) => {
                  if (
                    LIVE_SNAPSHOT_STATES[snapshot.stat]?.includes(
                      ref.path.join('.')
                    )
                  )
                    values[i] = states[i]
                })
              return {
                ...(snapshot.characterKey
                  ? { characterKey: snapshot.characterKey }
                  : {}),
                ...(snapshot.recipient
                  ? { recipient: snapshot.recipient }
                  : {}),
                ...(snapshot.level ? { level: snapshot.level } : {}),
                ...(snapshot.buff ? { buff: snapshot.buff } : {}),
                stat: snapshot.stat,
                path: snapshot.path,
                onField: snapshot.onField,
                states: capturedStates(values),
              }
            }),
          }
        : {}),
      description: hit.reaction
        ? `${hit.label} (${REACTION_NAMES[hit.reaction]})`
        : hit.label,
    }
    const on = refs.flatMap((_, i) =>
      states[i] && (explicit[i] || defaults[i] !== states[i])
        ? [stateEntry(i, states[i])]
        : []
    )
    const off = refs.flatMap((_, i) =>
      !states[i] && (explicit[i] || defaults[i]) ? [offPool[i]] : []
    )
    if (on.length) attack.states = on
    if (off.length) attack.limits = off
    const list = (out[hit.characterKey] ??= [])
    if (hitAttacks)
      for (const source of sources)
        hitAttacks.set(source, {
          characterKey: hit.characterKey,
          index: list.length,
        })
    list.push(attack)
  }
  return out
}
