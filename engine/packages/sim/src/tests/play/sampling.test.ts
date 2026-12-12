import { describe, expect, it } from 'vitest'
import { parseRotation } from '../../parse'
import { rotationRandom } from '../../random'
import {
  rotationAttacks,
  rotationBuffDefaults,
  sampledAttacks,
} from '../../rotationAttacks'
import { simulateRotationSamples } from '../../rotationSamples'
import type { SimulationResult } from '../../simulationTypes'
import type { SimHit } from '../../types'
import { defineKit } from '../../types'

describe('sampled plays (random hits and procs)', () => {
  it('repeats the same random stream for a seed while separating independent sample streams', () => {
    const first = rotationRandom(100)
    const second = rotationRandom(100)
    const other = rotationRandom(101)
    const sequence = Array.from({ length: 20 }, () => first())
    expect(sequence).toEqual(Array.from({ length: 20 }, () => second()))
    expect(sequence).not.toEqual(Array.from({ length: 20 }, () => other()))
    expect(sequence.every((n) => n >= 0 && n < 1)).toBe(true)
  })

  const probe = defineKit({
    characterKey: 'Mona',
    element: 'hydro',
    source: 'test',
    init: () => ({ pyro: false }),
    onStart(c, s) {
      s.pyro = c.random() < 0.5
      if (s.pyro) {
        c.buff('Mona', ['Mona', 'Omen'], 'on', 0, 100)
        c.hit(0, {
          path: ['skill', 'dmg'],
          tag: 'skill',
          element: 'pyro',
          applies: true,
          icd: 'none',
          label: 'Optional Pyro',
        })
      }
      c.hit(10, {
        path: ['charged', 'dmg'],
        tag: 'charged',
        element: 'hydro',
        applies: true,
        icd: 'none',
        label: 'Hydro after optional Pyro',
      })
    },
    act: (_c, s) => ({ frames: s.pyro ? 20 : 40 }),
  })
  const options = {
    rotation: parseRotation('Mona E W1', [
      { characterKey: 'Mona', name: 'Mona' },
    ]),
    members: ['Mona'] as const,
    elements: { Mona: 'hydro' as const },
    constellations: {},
    kits: { Mona: probe },
    repeats: 1,
    keep: 'all' as const,
  }

  it('reuses identical reset histories without changing any seeded play', () => {
    const input = {
      rotation: parseRotation('Xingqiu E E', [
        { characterKey: 'Xingqiu', name: 'Xingqiu' },
      ]),
      members: ['Xingqiu' as const],
      elements: { Xingqiu: 'hydro' as const },
      constellations: {},
      gear: { Xingqiu: { weapon: 'SacrificialSword' as const, refinement: 5 } },
      repeats: 1,
      keep: 'all' as const,
    }
    const ordinary = simulateRotationSamples(input, 16, 55)
    const reused = simulateRotationSamples(
      { ...input, reuseResetSamples: true },
      16,
      55
    )
    expect(reused).toEqual(ordinary)
    const results = reused.samples!.map((s) => s.result)
    expect(new Set(results).size).toBeLessThan(16)
    expect(new Set(results.map((r) => r.frames)).size).toBeGreaterThan(1)
  })

  it('runs every sample independently when a kit draws random values', () => {
    const input = {
      ...options,
      members: [...options.members],
      gear: { Mona: { weapon: 'SacrificialFragments' as const } },
    }
    const reused = simulateRotationSamples(
      { ...input, reuseResetSamples: true },
      16,
      55
    )
    expect(reused).toEqual(simulateRotationSamples(input, 16, 55))
    expect(new Set(reused.samples!.map((s) => s.result)).size).toBe(16)
  })

  it('keeps optional attacks and their reaction history inside independent complete samples', () => {
    const sim = simulateRotationSamples(
      { ...options, members: [...options.members] },
      32
    )
    const samples = sim.samples!
    expect(samples).toHaveLength(32)
    let pyroProbability = 0
    for (const { probability, result } of samples) {
      const pyro = result.hits.some((h) => h.label === 'Optional Pyro')
      const hydro = result.hits.find((h) => h.tag === 'charged')!
      expect(hydro.reaction).toBe(pyro ? 'vaporize' : undefined)
      expect(result.hits.every((h) => (h.weight ?? 1) === 1)).toBe(true)
      if (pyro) pyroProbability += probability
    }
    expect(pyroProbability).toBeGreaterThan(0)
    expect(pyroProbability).toBeLessThan(1)
    const attacks = rotationAttacks(sim, () => 'saved')!.Mona!
    const vape = attacks.filter((a) => a.reaction === 'vaporize')
    expect(vape.reduce((sum, a) => sum + a.hits, 0)).toBe(pyroProbability)
    expect(
      attacks
        .filter((a) => a.path[0] === 'charged')
        .reduce((sum, a) => sum + a.hits, 0)
    ).toBe(1)
    expect(
      vape.every((a) =>
        a.states?.some((s) => s.path[1] === 'Omen' && s.value === 'on')
      )
    ).toBe(true)
    expect(
      attacks
        .filter((a) => a.path[0] === 'charged' && !a.reaction)
        .every((a) =>
          a.limits?.some((s) => s.path[1] === 'Omen' && s.hits === 0)
        )
    ).toBe(true)
    expect(sim.frames).toBe(
      samples.reduce((sum, s) => sum + s.probability * s.result.frames, 0)
    )
    expect(rotationBuffDefaults(sim)).toContainEqual({
      owner: 'Mona',
      path: ['Mona', 'Omen'],
      value: 'on',
    })
  })

  it('reproduces the ensemble and declines shared mutable reaction state', () => {
    const input = { ...options, members: [...options.members] }
    expect(rotationAttacks(simulateRotationSamples(input, 8, 55))).toEqual(
      rotationAttacks(simulateRotationSamples(input, 8, 55))
    )
    expect(() =>
      simulateRotationSamples({ ...input, reactions: { onHit() {} } }, 8)
    ).toThrow('independent reaction')
    expect(() => simulateRotationSamples(input, 0)).toThrow(
      'between 1 and 1024'
    )
  })
})

describe('sampledAttacks', () => {
  const hit = (t: number, node: string, buffed = false): SimHit => ({
    t,
    characterKey: 'Illuga',
    path: ['skill', node],
    tag: 'skill',
    element: 'geo',
    label: node,
    ...(buffed && {
      states: [{ owner: 'Illuga', path: ['Illuga', 'burstSong'], value: 'on' }],
    }),
  })
  const play = (hits: SimHit[]): SimulationResult => ({
    frames: 120,
    start: 0,
    hits,
    buffWindows: [],
    countedBuffs: [],
    actions: [],
    notes: [],
    warnings: [],
    unsupported: [],
  })

  const first = play([hit(10, 'pressDmg'), hit(40, 'pressDmg')])
  const second = play([hit(12, 'pressDmg'), hit(50, 'holdDmg', true)])
  const sim: SimulationResult = {
    ...first,
    samples: [
      { probability: 0.75, result: first },
      { probability: 0.25, result: second },
    ],
  }

  it('lists the samples merged, as rotationAttacks does', () => {
    expect(sampledAttacks(sim).attacks).toEqual(rotationAttacks(sim))
  })

  it("points every sample's hits at its attack in the merged list", () => {
    const { attacks, hitAttacks } = sampledAttacks(sim)
    const attackOf = (h: SimHit) => {
      const at = hitAttacks.get(h)
      return at && attacks[at.characterKey]?.[at.index]
    }
    for (const h of [...first.hits, ...second.hits])
      expect(attackOf(h)?.path).toEqual(h.path)
    // the press hits of both samples are one attack: 2 × 0.75 + 1 × 0.25
    expect(attackOf(first.hits[0])).toBe(attackOf(second.hits[0]))
    expect(attackOf(first.hits[0])?.hits).toBeCloseTo(1.75)
    // the hold hit only the second sample has: its own attack, 1 × 0.25
    expect(attackOf(second.hits[1])?.hits).toBeCloseTo(0.25)
  })

  it('maps a play without samples hit by hit', () => {
    const { attacks, hitAttacks } = sampledAttacks(first)
    expect(attacks).toEqual(rotationAttacks(first))
    expect(hitAttacks.size).toBe(2)
  })
})
