import type { CharacterKey } from '@genshin-optimizer/gi/consts'
import type { InnateAura } from '@genshin-optimizer/gi/db'
import { createEnergyPlan } from './energyWait'
import { Health } from './health'
import { sampleKitMeters } from './kitMeters'
import { kitModels } from './kits'
import type { ParsedRotation } from './parse'
import { parseRotation } from './parse'
import { rotationRandom } from './random'
import type { AuraTrace } from './reactionTables'
import { createSimCore } from './simCore'
import { createSimPlay } from './simPlay'
import { createSimSnapshots } from './simSnapshots'
import { createSimTimeline } from './simTimeline'
import type {
  FrameData,
  RotationReactions,
  SimulationResult,
} from './simulationTypes'
import type {
  HitElement,
  KitModel,
  RotationCalculation,
  SimCountedBuff,
  SimGear,
  SimHit,
} from './types'
import { FPS } from './types'

/**
 * The members' own buffs their kits play (a probe: each member's Skill, held Skill, Burst and
 * Normals), per team. The rotation decides these: one it never turns on is off, as it is outside
 * its windows when it does, whatever the loadouts' conditionals say.
 */
const KIT_BUFFS_KEPT = 256
const kitBuffCache = new Map<
  string,
  { owner: CharacterKey; path: string[] }[]
>()

function kitBuffs(
  members: CharacterKey[],
  constellations: Partial<Record<CharacterKey, number>>,
  elements: Partial<Record<CharacterKey, HitElement>>,
  kits: Partial<Record<CharacterKey, KitModel>>,
  innateAura: SimulationRequest['innateAura']
) {
  // (only the shipped kits: a test's own kit records what it plays)
  if (!members.every((m) => kits[m] === kitModels[m])) return []
  const key = JSON.stringify([
    members,
    members.map((m) => constellations[m] ?? 0),
    members.map((m) => elements[m]),
    innateAura ?? null,
  ])
  const cached = kitBuffCache.get(key)
  if (cached) return cached
  const names = members.map((characterKey) => ({
    characterKey,
    name: characterKey,
  }))
  const text = members
    .filter((m) => kits[m])
    .flatMap((m) => [`${m} E Q N3`, `${m} hE`])
    .join(' -> ')
  const refs: { owner: CharacterKey; path: string[] }[] = []
  if (text) {
    try {
      const probe = simulateWith(
        {
          rotation: parseRotation(text, names),
          members,
          constellations,
          elements,
          kits,
          repeats: 1,
          keep: 'all',
          innateAura,
        },
        true
      )
      const known = new Set<string>()
      for (const b of [
        ...probe.buffWindows,
        ...probe.countedBuffs,
        ...probe.hits.flatMap((h) => h.states ?? []),
      ]) {
        const owner = b.owner as CharacterKey
        if (!members.includes(owner) || b.path[0] !== owner) continue
        if (b.path[1]?.startsWith('_')) continue
        const k = JSON.stringify(b.path)
        if (known.has(k)) continue
        known.add(k)
        refs.push({ owner, path: b.path })
      }
    } catch {
      // (a probe that cannot play: no buffs are declared, as before)
    }
  }
  kitBuffCache.set(key, refs)
  if (kitBuffCache.size > KIT_BUFFS_KEPT)
    kitBuffCache.delete(kitBuffCache.keys().next().value!)
  return refs
}

/** What `simulateRotation` plays: the rotation, the team and the simulation's settings */
export interface SimulationRequest {
  rotation: ParsedRotation
  members: CharacterKey[]
  constellations: Partial<Record<CharacterKey, number>>
  elements: Partial<Record<CharacterKey, HitElement>>
  reactions?: RotationReactions
  repeats?: number
  /**
   * Benchmarks retain the same complete fixed-loop interval as the native reference. 'play': every
   * rotation and the opener played before them, from the fight's start (what a timeline shows)
   */
  keep?: 'middle' | 'all' | 'last2' | 'play'
  /** With `keep: 'last2'`, the rotations kept: 2 unless a whole Burst cycle needs more */
  keepLast?: number
  /**
   * Each of the rotation's copies (`everyNthBursts`) a rotation of its own: kept, counted and
   * marked one by one, as repeats are (a steady play of 4 written rotations, Bursts every Nth)
   */
  countCopies?: boolean
  kits?: Partial<Record<CharacterKey, KitModel>>
  /**
   * Frames spent swapping, with the previous member still on field (KQM's standard: 12). A swap
   * waits on the server, so this is where ping goes (gcsim: frames = ping ms × 2 × 60 / 1000);
   * other actions are not delayed by it.
   */
  swapFrames?: number
  target?: { radius: number; distance: number; maxHp?: number }
  /** The members' artifact sets (pieces), for set effects the simulation plays (Thundering Fury) */
  gear?: Partial<Record<CharacterKey, SimGear>>
  calculate?: RotationCalculation
  /** Built-in callbacks may share immutable contexts with identical captured values. */
  reuseContexts?: boolean
  /** Internal replays can skip per-frame display gauges. Gameplay polls Nightsoul separately. */
  skipMeterSampling?: boolean
  random?: () => number
  sacrificialRandom?: () => number
  /** Disable Composed for the ER calculation that assumes no resets. */
  sacrificial?: boolean
  /** Debugging: the reaction engine's aura trace (see `AuraTrace`) */
  auraTrace?: (entry: AuraTrace) => void
  /** Record the enemy's auras over time (`SimulationResult.auras`), for a timeline */
  auraTimeline?: boolean
  /**
   * Player-edited timing: frames until the next action, by the action's position in the written
   * rotation (its actions in order). Hits keep their own timing; everything after shifts.
   */
  frameOverrides?: Partial<Record<number, number>>
  /** Player-edited character frame data, by member and `actionFrameKey` */
  frameData?: FrameData
  /**
   * The opener is the first rotation (played in place of the rotation's first copy) and counted
   * with the rest, as rotations counted from the start are. Otherwise it is played before the
   * rotations and not counted (a setup for the loop)
   */
  openerCounted?: boolean
  /**
   * Opening ER estimates take the fallback for optional Bursts: everywhere, or in the opener only
   * ('opener': from no Energy, the rotations after it play them as the counted play does)
   */
  skipOptionalBursts?: boolean | 'opener'
  /** The enemy can't be frozen (see `ReactionOptions.freezeImmune`) */
  freezeImmune?: boolean
  /** The enemy's own element (see `ReactionOptions.innateAura`) */
  innateAura?: InnateAura
  /** Each Normal Attack string a kit plays: its member and how many hits the whole string has */
  normalStrings?: (characterKey: CharacterKey, length: number) => void
  /**
   * Frames each of a member's Bursts waits for its Energy once it is otherwise ready, by its
   * Burst attempts in the order they come (the opener's first; one `energySkips` leaves out is
   * one): the energy timeline's replay
   */
  energyWaits?: Partial<Record<CharacterKey, number[]>>
  /**
   * How many times each of a member's Bursts has its member use its Skill again first, a Burst
   * short of Energy with none on its way (`energyWaits`' order): the energy timeline's replay
   */
  energySkills?: Partial<Record<CharacterKey, number[]>>
  /**
   * The Burst attempts (`energyWaits`' order) whose optional Burst ("Q?") is left out as not
   * ready, short of Energy: the energy timeline's replay
   */
  energySkips?: Partial<Record<CharacterKey, number[]>>
}

/**
 * Plays a parsed rotation frame by frame with the members' kits: each action starts when the
 * previous one can be cancelled into it, periodic and triggered damage is scheduled, buffs are
 * windows in time. The rotation is played three times back to back and the middle one is kept,
 * so what carries over from the previous rotation (a summon still ticking, a buff still up) is
 * counted as it is in practice.
 */
export function simulateRotation(request: SimulationRequest): SimulationResult {
  return simulateWith(request, false)
}

/** `simulateRotation`, or the kit buff probe's run (`probing`: its kits' buffs are not probed) */
function simulateWith(
  {
    rotation,
    members,
    constellations,
    elements,
    reactions: reactionsOption,
    repeats: repeatsAsked = 3,
    keep = 'middle',
    kits = kitModels,
    gear = {},
    calculate,
    reuseContexts,
    skipMeterSampling,
    swapFrames = 12,
    target = { radius: 2, distance: 2.4 },
    random = rotationRandom(0),
    sacrificialRandom = random,
    sacrificial = true,
    auraTrace,
    auraTimeline,
    frameOverrides = {},
    frameData = {},
    openerCounted = false,
    countCopies = false,
    keepLast = 2,
    skipOptionalBursts = false,
    freezeImmune = false,
    innateAura,
    normalStrings,
    energyWaits,
    energySkills,
    energySkips,
  }: SimulationRequest,
  probing: boolean
): SimulationResult {
  // (at least one rotation: none would divide by zero)
  const repeats = Math.max(1, Math.floor(repeatsAsked) || 1)
  // (each of `everyNthBursts`' copies a rotation: where each after the first starts)
  const copies =
    countCopies && (rotation.copies?.length ?? 0) > 1
      ? rotation.copies
      : undefined
  const copyAt = new Map(copies?.slice(1).map((c, n) => [c.start, n + 1]))
  const openerPlays =
    openerCounted && !!rotation.opener?.some((s) => s.actions.length)
  /** The rotations played: each repeat's copies, the counted opener one of them */
  const rotations =
    (copies?.length ?? 1) * repeats -
    (openerPlays ? (copies?.length ?? 1) - 1 : 0)
  const lastN = Math.max(1, Math.floor(keepLast) || 2)
  const timeline = createSimTimeline({
    auraTimeline,
    auraTrace,
    constellations,
    elements,
    freezeImmune,
    innateAura,
    kits,
    members,
    reactions: reactionsOption,
    rotation,
  })
  const {
    applicationLog,
    auraLog,
    failedAt,
    hits,
    live,
    notes,
    reactions,
    resources,
    runUntil,
    states,
    unsupported,
    warnings,
    windows,
  } = timeline
  const snapshots = createSimSnapshots(timeline, { calculate })
  const { calculateAt } = snapshots
  const core = createSimCore(timeline, snapshots, {
    calculate,
    reuseContexts,
    compactContexts: reuseContexts && kits === kitModels && !reactionsOption,
    constellations,
    elements,
    gear,
    kits,
    members,
    normalStrings,
    random,
    sacrificial,
    sacrificialRandom,
    swapFrames,
    target,
  })
  const { ctxAt, gearFx } = core

  for (const member of members) {
    const ctx = ctxAt(0, member)
    if (member.startsWith('Traveler')) {
      // Native TravelerStoryBuffs defaults to all completed quests/resonances.
      for (const name of [
        'bonusCanned',
        'bonusSkirk1',
        'bonusSkirk2',
        'bonusSkirk3',
        'lockedPassive',
        ...['anemo', 'geo', 'electro', 'dendro', 'hydro', 'pyro', 'cryo'].map(
          (e) => `traveler${e}`
        ),
      ])
        ctx.state(member, ['Traveler', name], 'on')
      ctx.note(
        'Traveler: story quest bonuses and all elemental resonances are assumed unlocked.'
      )
    }
    kits[member]?.onStart?.(ctx, states.get(member))
  }
  if (calculate) {
    live.health = new Health(
      (member) =>
        calculateAt(live.healthFrame, member, ['total', 'hp']) ?? Number.NaN
    )
    for (const member of members) live.health.ratio(member)
  }
  if (!skipMeterSampling || kits !== kitModels)
    sampleKitMeters(timeline, core, members, kits)
  const player = createSimPlay(timeline, core, {
    energy: createEnergyPlan({ energyWaits, energySkills, energySkips }),
    frameData,
    frameOverrides,
    keep,
    keepLast: lastN,
    kits,
    members,
    repeats: rotations,
    rotation,
    skipOptionalBursts: (opener) =>
      skipOptionalBursts === true ||
      (skipOptionalBursts === 'opener' && opener),
    swapFrames,
  })
  const {
    actionData,
    actions,
    bounds,
    flat,
    nightsoulSpans,
    openerFlat,
    optionalSkills,
    play,
    recordOmittedBursts,
    skillUses,
    skippedOptionalBursts,
    stalled,
    swaps,
    waits,
  } = player

  /** The rotation's repeats from the `first`th (their copies each a rotation, when counted so) */
  const playRepeats = (first: number) => {
    let r = bounds.length
    for (let n = first; n < repeats; n++) {
      bounds.push(live.now)
      recordOmittedBursts(
        copies ? (copies[0].omittedOptionalBursts ?? {}) : undefined
      )
      for (const i of flat.keys()) {
        const copy = copyAt.get(i)
        if (copy !== undefined) {
          bounds.push(live.now)
          recordOmittedBursts(copies?.[copy]?.omittedOptionalBursts ?? {})
          r++
        }
        play(flat, i, r, false)
      }
      r++
    }
  }
  if (openerCounted && openerFlat.length) {
    // the opener as the first rotation, counted: the rotation's copies after it
    bounds.push(live.now)
    for (const i of openerFlat.keys()) play(openerFlat, i, 0, true)
    playRepeats(1)
  } else {
    // the opener: once, before the first loop (its effects carry into the loops)
    for (const i of openerFlat.keys()) play(openerFlat, i, -1, true)
    playRepeats(0)
  }
  bounds.push(live.now)
  // what is still scheduled lands (a summon's last ticks), up to 30 s after the last action
  runUntil(live.now + 30 * FPS)
  live.resourcePolling = false
  gearFx.end(live.now + 30 * FPS)

  // hits counted per buff (Illuga's Songs, Zibai's C1): their extra hits first, then the cover
  let all = [...hits].sort((a, b) => a.t - b.t)
  for (const m of members) {
    const kit = kits[m]
    if (!kit?.countedBuffs) continue
    const { extraHits } = kit.countedBuffs(all, constellations[m] ?? 0)
    if (extraHits.length) all = [...all, ...extraHits].sort((a, b) => a.t - b.t)
  }
  // the rotations counted: all, the last two (past the start, the steady pace), or the second
  const keptLoop = Math.min(1, rotations - 1)
  const whole = keep === 'all' || keep === 'play'
  const start =
    keep === 'play'
      ? 0
      : bounds[
          keep === 'all'
            ? 0
            : keep === 'last2'
              ? Math.max(0, rotations - lastN)
              : keptLoop
        ]
  const end = bounds[whole || keep === 'last2' ? rotations : keptLoop + 1]
  const kept: SimHit[] = []
  const keptIndex = new Map<number, number>()
  all.forEach((hit, index) => {
    if (hit.t < start || hit.t >= end) return
    keptIndex.set(index, kept.length)
    kept.push(hit)
  })
  const countedBuffs: SimCountedBuff[] = []
  for (const m of members) {
    const kit = kits[m]
    if (!kit?.countedBuffs) continue
    for (const buff of kit.countedBuffs(all, constellations[m] ?? 0).buffs) {
      const hits = new Set<number>()
      for (const i of buff.hits) {
        const mapped = keptIndex.get(i)
        if (mapped !== undefined) hits.add(mapped)
      }
      if (hits.size) countedBuffs.push({ ...buff, hits })
    }
  }
  for (const m of unsupported)
    warnings.push(`${m}: no kit model yet (their actions were skipped)`)
  let auras: SimulationResult['auras']
  let applications: SimulationResult['applications']
  if (auraTimeline) {
    // (the engine follows the hits: played on to the end, so the last auras run out)
    reactions.burningAt?.(end)
    applications = applicationLog.filter((a) => a.t >= start && a.t <= end)
    const before = auraLog.filter((a) => a.t <= start).pop()
    auras = [
      { t: start, auras: before?.auras ?? {} },
      ...auraLog.filter((a) => a.t > start && a.t < end),
    ]
  }
  const keptFrom = whole
    ? 0
    : keep === 'last2'
      ? Math.max(0, rotations - lastN)
      : keptLoop
  const keptTo = whole || keep === 'last2' ? rotations : keptLoop + 1
  const keptResources = resources.filter((w) => w.end > start && w.start < end)
  return {
    ...(auras && { auras, applications }),
    hits: kept,
    frames: end - start,
    start,
    rotationStarts: bounds.slice(keptFrom, keptTo),
    rotationFrames: bounds.slice(1, rotations + 1).map((b, i) => b - bounds[i]),
    buffWindows: windows,
    countedBuffs,
    simOnlyBuffs: [
      ...members.flatMap((m) =>
        (kits[m]?.simOnlyBuffs?.(constellations[m] ?? 0) ?? []).map((path) => ({
          owner: m,
          path,
        }))
      ),
      ...(probing
        ? []
        : kitBuffs(members, constellations, elements, kits, innateAura)),
    ],
    nightsoulSpans,
    ...(keptResources.length > 0 && { resources: keptResources }),
    hitlagEvents: all.filter((h) => h.path.join('.') === '_marker.hitlag'),
    notes: [...notes],
    warnings,
    ...(keep === 'play' && failedAt.length && { failedAt }),
    unsupported,
    actions: actions.filter((a) => a.start >= start && a.start < end),
    waits: waits.filter((a) => a.start >= start && a.start < end),
    skillUses: skillUses.filter((u) => u.t >= start && u.t < end),
    optionalSkills: optionalSkills.filter(
      (s) =>
        (keep === 'play' || s.rotationStart >= start) && s.rotationStart < end
    ),
    skippedOptionalBursts: skippedOptionalBursts.filter(
      (s) => s.t >= start && s.t < end
    ),
    swaps: swaps.filter((w) => w.start >= start && w.start < end),
    stalls: stalled
      .filter((w) => w.t >= start && w.t < end)
      .reduce<Record<string, number>>((out, w) => {
        out[w.label] = (out[w.label] ?? 0) + w.frames
        return out
      }, {}),
    stallSpans: stalled.filter((w) => w.t >= start && w.t < end),
    actionData,
  }
}
