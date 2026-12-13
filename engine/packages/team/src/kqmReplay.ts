import type { RotationEnergy } from '@genshin-optimizer/engine/energy'
import { fieldFrames } from '@genshin-optimizer/engine/energy'
import type {
  FrameData,
  RotationMember,
  RotationTimingSettings,
  SimBuffOwner,
} from '@genshin-optimizer/engine/sim'
import {
  GEAR_KEYS,
  isSacrificialWeapon,
  needsRotationCalculation,
} from '@genshin-optimizer/engine/sim'
import type { GenderKey } from '@genshin-optimizer/gi/consts'
import type { ArtCharDatabase, TeamOpt } from '@genshin-optimizer/gi/db'
import { kqmReplayCalculation } from './kqmReplayCalculation'
import type { TeamOptMember } from './members'
import {
  tabEnemyFreezeImmune,
  tabEnemyInnateAura,
  tabStartsWithoutEnergy,
} from './teamEnemy'
import { writtenEnergy } from './writtenEnergy'
import type { KqmPlayed, KqmReplayInput } from './writtenRotation'
import {
  kqmBurstEvery,
  ownConditional,
  simTeamOf,
  simulateWrittenWithPlay,
} from './writtenRotation'

/** Rotations played for KQM builds, and the last ones counted (the steady pace, past the start) */
export const KQM_REPEATS = 4
export const KQM_COUNTED = 2

/**
 * KQM theorycrafting's own play of the written rotation (`KqmRunArgs.replay`), apart from Team
 * optimize's (which plays it with the members' own constellations and gear): at the KQM
 * constellations, with the KQM builds' weapons and sets and their stats, 4 rotations in a row with
 * the last 2 averaged. Past the start, an action that is not ready again in time makes every
 * rotation wait (the second rotation alone can still have it from the start), and two in a row
 * even out a cooldown about a rotation long (one rotation can be a lucky one). Its time is the
 * rotation's time. Nothing written: undefined (the attacks entered are used as they are). The
 * rotation's saved settings (opener, timing, frame data) are given: a worker plays it too.
 */
export function writtenKqmReplay({
  database,
  teamId,
  members,
  gender,
  names,
  teamOpt,
  text,
  opener,
  timing,
  frameData,
  warnings,
}: {
  database: ArtCharDatabase
  teamId: string
  members: TeamOptMember[]
  gender: GenderKey
  names: RotationMember[]
  teamOpt: TeamOpt
  text: string
  opener: string
  timing: RotationTimingSettings
  frameData: FrameData
  /** Where each play adds its parser's and simulation's warnings */
  warnings?: string[]
}):
  | ((input: KqmReplayInput) => KqmPlayed & { energy?: RotationEnergy })
  | undefined {
  if (!text.trim()) return undefined
  const common = {
    text,
    opener,
    timing,
    frameData,
    names,
    members,
    database,
    teamId,
    gender,
    openerWarning: (w: string) => w,
  }
  const keys = members.map((m) => m.characterKey)
  const elements = simTeamOf(members, database).elements
  const savedBurstEvery = kqmBurstEvery(teamOpt.kqm)
  // (the run's own enemy, as its settings have it)
  const freezeImmune = tabEnemyFreezeImmune(database, teamId, true, teamOpt)
  const innateAura = tabEnemyInnateAura(database, teamId, true, teamOpt) ?? null
  const zeroEnergy = tabStartsWithoutEnergy(database, teamId, true, teamOpt)
  return ({
    constellations,
    gear,
    overrides,
    calculate,
    onPlay,
    burstEvery = savedBurstEvery,
  }) => {
    // the state where no attack sets one, as KQM counts it: KQM's own switches ('' off), else
    // the rule's (never the members' or the team's own, once KQM has its own: `kqmOwnSettings`)
    const current = (owner: SimBuffOwner, path: string[]) => {
      if (owner === 'team') {
        const switches = overrides.teamConditional as
          | Record<string, Record<string, string>>
          | undefined
        return switches
          ? switches[path[0]]?.[path[1]] || undefined
          : ownConditional(database, teamId, members, owner, path)
      }
      const kqm = overrides.conditionalOverrides?.[owner]?.[path[0]]?.[path[1]]
      if (kqm !== undefined) return kqm || undefined
      if (
        overrides.ownKit !== false &&
        !(overrides.ownBuild === false && GEAR_KEYS.has(path[0]))
      ) {
        const own = ownConditional(database, teamId, members, owner, path)
        if (own !== undefined) return own
      }
      const rule = (
        overrides.extraConditionals?.[owner] as
          | Record<string, Record<string, string>>
          | undefined
      )?.[path[0]]?.[path[1]]
      return rule
    }
    const playArgs = {
      ...common,
      team: { members: keys, constellations, elements, gear },
      calculation: overrides,
      // One fixed build during the synchronous play, including the separate
      // energy runs. An external onPlay can change inputs between those runs.
      calculate:
        !calculate && !onPlay && needsRotationCalculation(keys, gear)
          ? kqmReplayCalculation(database, teamId, gender, overrides)
          : calculate,
      current,
      repeats: KQM_REPEATS,
      keep: 'last2' as const,
      burstEvery,
      freezeImmune,
      innateAura,
      // (two rotations kept: fewer samples, as much as the writer's one rotation of 64)
      samples: 32,
      indexAttackBuffs: !calculate && !onPlay,
      reuseContexts: !calculate && !onPlay,
      skipMeterSampling: !calculate && !onPlay,
      reuseResetSamples: !calculate && !onPlay,
    }
    const { played, play } = simulateWrittenWithPlay(playArgs)
    // (written but nothing to play: an error, not the attacks Team optimize played)
    if (!played?.sim || !played.attacks)
      throw new Error(
        'The written rotation has no actions to play. Check the rotation text.'
      )
    warnings?.push(...played.rotation.warnings, ...played.sim.warnings)
    // (per rotation: the hits and time of the 2 counted, averaged, each of them `loops` written
    // rotations, or of those counted from the start; members the simulation has no kit for keep
    // the attacks entered for them)
    const counted = played.fromStart ?? played.countedRotations ?? KQM_COUNTED
    onPlay?.(played.sim, counted)
    // Keep only current team members' attacks (drops stale ex-members carried from imported teams).
    const attacks: TeamOpt['attacks'] = {}
    for (const k of keys)
      attacks[k] = played.sim.unsupported.includes(k)
        ? (teamOpt.attacks[k] ?? [])
        : (played.attacks[k] ?? []).map((a) => ({
            ...a,
            hits: a.hits / counted,
          }))
    const stalls = Object.entries(played.sim.stalls ?? {})
      .map(([label, frames]) => ({ label, seconds: frames / 60 / counted }))
      .filter((s) => s.seconds >= 0.3)
      .sort((a, b) => b.seconds - a.seconds)
    const energyPlay = keys.some((key) =>
      isSacrificialWeapon(gear[key]?.weapon)
    )
      ? simulateWrittenWithPlay({
          ...playArgs,
          sacrificial: false,
          timelineOnly: true,
        })
      : { played, play }
    const energySim = energyPlay.played?.sim ?? played.sim
    const exactTime = played.sim.frames / 60 / counted
    const field = fieldFrames(played.sim, keys)
    return {
      attacks,
      rotationTime: Math.round(exactTime * 10) / 10,
      exactTime,
      stalls,
      fieldTime: Object.fromEntries(
        keys.map((k) => [k, (field.get(k) ?? 0) / 60 / counted])
      ),
      // (the ER calculator's inputs as this rotation plays them)
      energy: writtenEnergy(
        energySim,
        counted,
        playArgs,
        played.fromStart === undefined,
        zeroEnergy,
        energyPlay.play
      ),
      ...(energySim !== played.sim && {
        energyRotationTime:
          Math.round((energySim.frames / 60 / counted) * 10) / 10,
      }),
    }
  }
}
