import type { CharacterKey } from '@genshin-optimizer/gi/consts'
import { initTeamOpt } from '@genshin-optimizer/gi/db'
import { describe, expect, it } from 'vitest'
import { writtenKqmReplay } from '../../kqmReplay'
import { kqmReplayCalculation } from '../../kqmReplayCalculation'
import { rotationCalculation } from '../../rotationCalculation'
import { simulateWritten, simulateWrittenWithPlay } from '../../writtenRotation'
import {
  data,
  expectOnePlayMatchesTwo,
  FAST_PLAY_CASES,
  needsOwnSamples,
  playArgs,
  playedOnce,
} from './writtenPlayCompare'

describe('a written rotation played once for its damage and its energy', () => {
  it('rebinds teammate buffs and distinguishes missing and disabled switches', () => {
    const { database, teamId, gender } = playArgs(
      ['Furina', 'Skirk'],
      'Furina Q -> Skirk E',
      'kqm'
    )
    const overrides = {
      ownBuild: false,
      conditionalOverrides: { Furina: { Furina: { burstFanfare: '100' } } },
    }
    const fast = kqmReplayCalculation(database, teamId, gender, overrides)
    const reference = rotationCalculation(database, teamId, gender, overrides)
    const results = new Set<number | undefined>()
    let probes = 0
    for (const active of ['Furina', 'Skirk', 'Furina'] as const)
      for (const value of [undefined, '', '300', '100', '', undefined]) {
        const states =
          value === undefined
            ? []
            : [
                {
                  owner: 'Furina' as const,
                  path: ['Furina', 'burstFanfare'],
                  value,
                },
              ]
        const path = ['total', 'incHeal_']
        const result = fast.fromSnapshot!(
          'Skirk',
          path,
          active,
          0,
          (_, member, sheets) => {
            expect(member).toBe('Skirk')
            if (!sheets) return states
            probes++
            return states.filter((s) => sheets.has(s.path[0]))
          }
        )
        expect(result).toBe(reference('Skirk', path, states, active))
        expect(fast('Skirk', path, states, active)).toBe(result)
        results.add(result)
      }
    expect(probes).toBeGreaterThan(0)
    expect(results.size).toBe(3)
  })

  it('resolves ordered replay states before exclusions and whole-sheet team masking', () => {
    const { database, teamId, gender } = playArgs(
      ['Furina', 'Skirk'],
      'Furina Q -> Skirk E',
      'kqm'
    )
    const path = ['Furina', 'burstFanfare']
    const own = (value: string) => ({ owner: 'Furina' as const, path, value })
    const team = (value: string) => ({ owner: 'team' as const, path, value })
    const overrides = {
      ownBuild: false,
      conditionalOverrides: { Furina: { Furina: { burstFanfare: '100' } } },
      excluded: [{ owner: 'team' as const, path: ['Furina', 'other'] }],
    }
    const fast = kqmReplayCalculation(database, teamId, gender, overrides)
    const reference = rotationCalculation(database, teamId, gender, overrides)
    const stat = ['total', 'incHeal_']
    const values = [
      [],
      [own('300'), own('avg')],
      [own('300'), own('')],
      [own(''), own('300')],
      [team('300'), team('')],
      [team('')],
      [{ ...team('on'), path: ['Furina', 'other'] }],
      [own(''), team('300')],
      [own('avg')],
    ].map((states) => {
      const actual = fast('Skirk', stat, states, 'Furina')
      expect(actual).toBe(reference('Skirk', stat, states, 'Furina'))
      return actual
    })
    const [base, full, off] = values
    expect(new Set([base, full, off]).size).toBe(3)
    expect(values).toEqual([base, full, off, full, off, base, off, full, base])
  })

  it('is checked here on kits that need their own samples and kits that do not', () => {
    const kinds = new Set(FAST_PLAY_CASES.map(([, , t]) => needsOwnSamples(t)))
    expect([...kinds].sort()).toEqual([false, true])
  })

  it.each(
    FAST_PLAY_CASES
  )('plays and counts as two plays did: %s (%s)', (_, how, template) =>
    expectOnePlayMatchesTwo(how, template))

  it('plays twice when a Sacrificial weapon resets Skills the energy’s play leaves out', () => {
    const members: CharacterKey[] = ['Xingqiu', 'Bennett', 'Xiangling']
    const text = 'Xingqiu E Q -> Bennett E Q -> Xiangling Q E N3'
    const gear = { Xingqiu: { weapon: 'SacrificialSword', refinement: 5 } }
    const args = playArgs(members, text, 'kqm', gear)
    expect(simulateWrittenWithPlay(args).play).toBeUndefined()
    // (played without the resets, as the energy is: once)
    const unreset = { ...args, sacrificial: false, timelineOnly: true }
    const once = playedOnce(unreset)
    expect(once.play).toBeDefined()
    expect(data(once.played)).toEqual(data(simulateWritten(unreset)))
  })

  it('drops stale ex-member attack keys carried in teamOpt.attacks', () => {
    const members: CharacterKey[] = ['Xingqiu', 'Bennett', 'Xiangling']
    const text = 'Xingqiu E Q -> Bennett E Q -> Xiangling Q E N3'
    const args = playArgs(members, text, 'kqm')
    const teamOpt = {
      ...initTeamOpt(),
      attacks: {
        Faruzan: [
          { path: ['normal', '0'], hits: 1, hitMode: 'avgHit' as const },
        ],
      },
    }
    const replay = writtenKqmReplay({
      database: args.database,
      teamId: args.teamId,
      members: args.members,
      gender: args.gender,
      names: args.names,
      teamOpt,
      text: args.text,
      opener: args.opener,
      timing: args.timing,
      frameData: args.frameData,
    })!
    const played = replay({
      constellations: {},
      gear: {},
      overrides: { ownBuild: false },
    })
    expect(played.attacks.Faruzan).toBeUndefined()
    expect(Object.keys(played.attacks).sort()).toEqual([...members].sort())
  })
})
