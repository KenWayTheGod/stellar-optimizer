import type { CharacterKey } from '@genshin-optimizer/gi/consts'
import { getCharEle } from '@genshin-optimizer/gi/stats'
import { describe, expect, it } from 'vitest'
import { kitModels } from '../../kits'
import { parseRotation } from '../../parse'
import { type SimulationRequest, simulateRotation } from '../../simulate'
import type { SimResourceWindow } from '../../types'

const run = (
  members: CharacterKey[],
  text: string,
  options: Pick<SimulationRequest, 'skipMeterSampling' | 'kits'> = {}
) =>
  simulateRotation({
    rotation: parseRotation(
      text,
      members.map((characterKey) => ({ characterKey, name: characterKey }))
    ),
    members,
    elements: Object.fromEntries(
      members.map((m) => [m, getCharEle(m)])
    ) as never,
    constellations: Object.fromEntries(members.map((m) => [m, 0])),
    repeats: 1,
    keep: 'all',
    reactions: { onHit() {} },
    ...options,
  })
const meter = (
  sim: ReturnType<typeof run>,
  owner: CharacterKey,
  name: string
): SimResourceWindow[] =>
  (sim.resources ?? []).filter((w) => w.owner === owner && w.name === name)
/** A meter's value at frame `t` */
const at = (windows: SimResourceWindow[], t: number) =>
  windows.find((w) => w.start <= t && t < w.end)?.value

describe('kit meters on the timeline', () => {
  it('keeps Nightsoul consumption and burst behavior when replay skips gauges', () => {
    const members: CharacterKey[] = ['Mavuika', 'Xilonen']
    const text = 'Mavuika Q E -> Xilonen E N2 -> Mavuika N3 W2'
    const { resources, ...play } = run(members, text)
    expect(
      resources?.some(
        (w) => w.name === 'Fighting Spirit' && w.value > 0 && w.value < 100
      )
    ).toBe(true)
    expect(play.nightsoulSpans?.length).toBeGreaterThan(0)
    expect(run(members, text, { skipMeterSampling: true })).toStrictEqual(play)
  })

  it('keeps custom kit meter callbacks even when replay skips built-in gauges', () => {
    const sim = run(['Skirk'], 'Skirk E N2', {
      skipMeterSampling: true,
      kits: {
        Skirk: {
          ...kitModels.Skirk!,
          meters: (ctx) => [{ name: 'Frame', value: ctx.now, max: 1000 }],
        },
      },
    })
    expect(at(meter(sim, 'Skirk', 'Frame'), 10)).toBe(10)
  })

  it("Zibai's Phase Shift Radiance: 1 at the mode's entry, +1 every 6 frames, +5 a Normal Attack hit; the mode as a band", () => {
    const sim = run(['Zibai', 'Columbina'], 'Zibai E N3 N3 N3 N3 E N3 W1')
    const radiance = meter(sim, 'Zibai', 'Phase Shift Radiance')
    expect(at(radiance, 17)).toBe(0)
    expect(at(radiance, 18)).toBe(1)
    expect(at(radiance, 30)).toBe(3)
    const firstHit = sim.hits.find(
      (h) => h.characterKey === 'Zibai' && h.path[1] === 'shift1Dmg'
    )!
    expect(at(radiance, firstHit.t)).toBe(at(radiance, firstHit.t - 1)! + 5)
    expect(radiance.every((w) => w.max === 100 && w.value <= 100)).toBe(true)
    const mode = meter(sim, 'Zibai', 'Lunar Phase Shift').filter(
      (w) => w.value === 1
    )
    expect(mode).toHaveLength(1)
    expect(mode[0].start).toBe(18)
    // (900 frames, longer by her own hitlag)
    expect(mode[0].end - mode[0].start).toBeGreaterThanOrEqual(900)
  })

  it("Anastasya's two Sealings: her own off the field after To the New World, the others' from The Evernight Yields to Dawn", () => {
    const love = run(['Anastasya', 'Mitya'], 'Anastasya E Q -> Mitya W22')
    const own = meter(love, 'Anastasya', 'Love Sealing')
    expect(own.every((w) => w.max === 100)).toBe(true)
    // Sealed as she leaves the field: +1 every 12 frames (+2 a Stellar hit), at most 100
    const first = own.find((w) => w.value > 0)!
    expect(first.value).toBe(1)
    expect(at(own, first.start - 1)).toBe(0)
    expect(at(own, first.start + 12)).toBeGreaterThanOrEqual(2)
    expect(Math.max(...own.map((w) => w.value))).toBeLessThanOrEqual(100)
    expect(Math.max(...own.map((w) => w.value))).toBeGreaterThan(90)
    // unsealed within 20 s: the meter back to 0
    expect(at(own, love.frames - 1)).toBe(0)

    const honor = run(['Anastasya', 'Mitya'], 'Anastasya hE Q N5 E E E W2')
    const others = meter(honor, 'Anastasya', 'Honor Sealing')
    expect(others.every((w) => w.max === 120)).toBe(true)
    const burst = honor.actions.find(
      (a) => a.characterKey === 'Anastasya' && a.text === 'Q'
    )!
    // Sealed 100 frames into the Burst: the first Blessed Spear attack adds 10, the time +1
    // every 12 frames
    expect(at(others, burst.start + 100)).toBe(0)
    const sealedAt = others.find((w) => w.value > 0)!
    expect(sealedAt.value).toBe(10)
    expect(at(others, sealedAt.start + 1)).toBe(11)
    // one N5 string fills it (its last attack's 30 past 120): the others unseal, and it stays
    // full while Doom is ready, until Doom's 3rd hit
    const dooms = honor.actions.filter(
      (a) => a.characterKey === 'Anastasya' && a.text === 'E'
    )
    expect(dooms.map((a) => a.variant?.label)).toEqual([
      'Palestar Edict: Doom 1-Hit',
      'Palestar Edict: Doom 2-Hit',
      'Palestar Edict: Doom 3-Hit',
    ])
    const full = others.find((w) => w.value === 120)!
    expect(full.start).toBeLessThanOrEqual(dooms[0].start)
    expect(at(others, dooms[2].start - 1)).toBe(120)
    expect(at(others, dooms[2].start)).toBe(0)
    expect(at(others, honor.frames - 1)).toBe(0)
  })

  it("a Natlan member's Nightsoul points: the gauge's most, in whole points, as the kit has them", () => {
    const sim = run(
      ['Mavuika', 'Citlali', 'Xilonen', 'Bennett'],
      'Mavuika E -> Bennett E -> Xilonen E N2 -> Bennett Q -> Citlali E Q N1 -> Mavuika E C Q CD C3F D CF D CF D CD C2 D -> Mavuika'
    )
    const points = meter(sim, 'Mavuika', 'Nightsoul points')
    expect(points.every((w) => w.max === 80)).toBe(true)
    expect(Math.max(...points.map((w) => w.value))).toBe(80)
    expect(points.every((w) => Number.isInteger(w.value))).toBe(true)
    expect(meter(sim, 'Citlali', 'Nightsoul points')[0].max).toBe(100)
    expect(meter(sim, 'Xilonen', 'Nightsoul points')[0].max).toBe(90)
    // her Burst spends all her Fighting Spirit
    const spirit = meter(sim, 'Mavuika', 'Fighting Spirit')
    const burst = sim.actions.find(
      (a) => a.characterKey === 'Mavuika' && a.text === 'Q'
    )!
    expect(at(spirit, burst.start - 1)).toBeGreaterThanOrEqual(100)
    expect(at(spirit, burst.start + 1)).toBe(0)
  })

  it("Alhaitham's mirrors fade one every 4 s; Wanderer's Kuugoryoku Points drop one every 0.1 s", () => {
    const mirrors = meter(
      run(['Alhaitham'], 'Alhaitham E N3 CA N3 CA N3 CA N3 CA E W1'),
      'Alhaitham',
      'Chisel-Light Mirrors'
    )
    expect(Math.max(...mirrors.map((w) => w.value))).toBe(3)
    const fades = mirrors.filter(
      (w, i) => i > 0 && w.value === mirrors[i - 1].value - 1
    )
    for (const [i, w] of fades.entries())
      if (i > 0 && w.value === fades[i - 1].value - 1)
        expect(w.start - fades[i - 1].start).toBe(240)
    const kuugo = meter(
      run(['Wanderer'], 'Wanderer E N3 N3 N3 W1'),
      'Wanderer',
      'Kuugoryoku Points'
    ).filter((w) => w.value > 0)
    expect(kuugo[0].value).toBe(100)
    expect(kuugo[1].start - kuugo[0].start).toBe(6)
    expect(kuugo[1].value).toBe(99)
  })
})
