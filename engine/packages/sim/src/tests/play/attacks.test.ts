import { describe, expect, it } from 'vitest'
import { replayAttacks, rotationAttacks } from '../../rotationAttacks'
import type { SimulationResult } from '../../simulationTypes'

function sampleSim(): SimulationResult {
  return {
    frames: 120,
    start: 0,
    hits: [
      {
        t: 60,
        characterKey: 'Illuga',
        path: ['reaction', 'lunarcrystallize'],
        tag: 'other',
        element: 'geo',
        label: 'Lunar-Crystallize',
        onField: 'Zibai',
        contributors: ['Zibai', 'Illuga'],
        statSnapshots: [
          {
            stat: 'eleMas',
            path: ['total', 'eleMas'],
            t: 10,
            onField: 'Illuga',
          },
        ],
      },
    ],
    buffWindows: [
      {
        owner: 'Zibai',
        path: ['AmenomaKageuchi', 'passive'],
        value: 'on',
        start: 0,
        end: 10,
      },
      {
        owner: 'Illuga',
        path: ['Illuga', 'burstSong'],
        value: 'on',
        start: 0,
        end: 120,
      },
      {
        owner: 'Zibai',
        path: ['NightOfTheSkysUnveiling', '4GleamingMoon'],
        value: 'on',
        start: 30,
        end: 120,
      },
    ],
    countedBuffs: [],
    actions: [],
    notes: [],
    warnings: [],
    unsupported: [],
  }
}

describe('rotationAttacks compact captured states', () => {
  it('indexes finished windows across earlier snapshots, same-frame ties and recipient hitlag', () => {
    const sim = sampleSim()
    const hit = sim.hits[0]
    const buff = sim.buffWindows[1]
    sim.buffWindows = [
      { ...buff, start: 50, end: 60, value: 'first' },
      { ...buff, start: 0, end: 90, value: 'fallback' },
      {
        ...buff,
        start: 50,
        end: 60,
        value: 'last',
        late: true,
        hitlag: 'recipient',
      },
      { ...buff, start: 10, end: 12, value: 'cast' },
      { ...buff, start: 55, recipient: 'Zibai', value: 'other' },
      { ...buff, path: ['Illuga', 'stacks'], value: '1', max: 2 },
      { ...buff, path: ['Illuga', 'stacks'], value: '1', start: 60 },
    ]
    sim.hitlagEvents = [{ characterKey: 'Illuga', t: 58, animationPause: 4 }]
    sim.hits.push({ ...hit, t: 64 })
    const before = structuredClone(sim)
    const current = () => undefined
    const expected = rotationAttacks(sim, current)
    const actual = replayAttacks(sim, current, false)
    expect(actual).toStrictEqual(expected)
    expect(actual.Illuga?.[0].states?.map((s) => s.value)).toEqual([
      'last',
      '2',
    ])
    expect(actual.Illuga?.[1].states?.[0].value).toBe('fallback')
    expect(sim).toStrictEqual(before)
  })

  it('preserves per-hit overrides, counted indices and sample-only defaults', () => {
    const sim = sampleSim()
    const hit = sim.hits[0]
    const path = ['Illuga', 'burstSong']
    const buff = { owner: 'Illuga' as const, path, value: 'counted' }
    sim.countedBuffs = [{ ...buff, hits: new Set([0, 1]) }]
    sim.hits.push(
      { ...hit, states: [{ ...buff, value: '' }, buff] },
      { ...hit }
    )
    const other = sampleSim()
    other.buffWindows.push({
      ...other.buffWindows[1],
      path: ['Illuga', 'extra'],
    })
    const samples = [
      { probability: 0.25, result: other },
      { probability: 0.75, result: sim },
    ]
    const current = () => 'saved'
    const played = { ...sim, samples }
    expect(replayAttacks(played, current, false)).toStrictEqual(
      rotationAttacks(played, current)
    )
    sim.hits[1].states!.unshift({ ...buff, value: 'changed' })
    sim.buffWindows[2].end = hit.t
    expect(replayAttacks(played, current, false)).toStrictEqual(
      rotationAttacks(played, current)
    )
  })

  it('omits baseline-matching entries in reactionContributorStates and statSnapshots when current is given', () => {
    const sim = sampleSim()
    // Baseline: Illuga.burstSong is on; AmenomaKageuchi & NightOfTheSkysUnveiling are off.
    const current = (owner: string, path: string[]) =>
      owner === 'Illuga' && path.join('.') === 'Illuga.burstSong'
        ? 'on'
        : undefined
    const attack = rotationAttacks(sim, current).Illuga![0]

    // At t=60: Amenoma (off === off) and burstSong (on === on) are omitted; only NightOfTheSkysUnveiling (on !== off) stays.
    expect(attack.reactionContributorStates?.Zibai).toEqual([
      {
        owner: 'Zibai',
        path: ['NightOfTheSkysUnveiling', '4GleamingMoon'],
        value: 'on',
      },
    ])
    // At snapshot t=10: Amenoma (off === off), burstSong (on === on), Night (off === off) all match baseline.
    expect(attack.statSnapshots?.[0].states).toEqual([])
  })

  it('keeps explicit off entries when current has a buff enabled that is off at the captured moment', () => {
    const sim = sampleSim()
    const current = (owner: string, path: string[]) =>
      owner === 'Zibai' && path[0] === 'NightOfTheSkysUnveiling'
        ? 'on'
        : undefined
    const attack = rotationAttacks(sim, current).Illuga![0]

    // At t=10 NightOfTheSkysUnveiling is off while baseline is on -> must emit value: '' to turn it off.
    expect(attack.statSnapshots?.[0].states).toContainEqual({
      owner: 'Zibai',
      path: ['NightOfTheSkysUnveiling', '4GleamingMoon'],
      value: '',
    })
  })

  it('keeps all refs when current is omitted (unknown baseline)', () => {
    const sim = sampleSim()
    const attack = rotationAttacks(sim).Illuga![0]
    expect(attack.reactionContributorStates?.Zibai).toHaveLength(3)
    expect(attack.statSnapshots?.[0].states).toHaveLength(3)
  })
})
