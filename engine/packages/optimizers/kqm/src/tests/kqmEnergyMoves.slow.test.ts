import { SandboxStorage } from '@genshin-optimizer/common/database'
import {
  automaticEnergyCalculator,
  defaultEnergyCalculator,
} from '@genshin-optimizer/engine/energy'
import { rotationTemplates } from '@genshin-optimizer/engine/sim'
import {
  measuredEnergy,
  teamOptMembers,
  writtenKqmReplay,
} from '@genshin-optimizer/engine/team'
import type { CharacterKey } from '@genshin-optimizer/gi/consts'
import type { LoadoutDatum, TeamOpt } from '@genshin-optimizer/gi/db'
import {
  ArtCharDatabase,
  defaultTeamOptKqm,
  initTeamOpt,
} from '@genshin-optimizer/gi/db'
import { describe, expect, it } from 'vitest'
import { optimizeTeamKqm } from '../kqm'
import { kqmConstellation } from '../kqmSettings'
import type { KqmResult } from '../kqmTypes'
import { kqmWeapons } from '../kqmWeapons'
import zibaiFixture from './fixtures/zibai-energy-pair/team.json'

function expectFeasible(result: KqmResult) {
  for (const list of Object.values(result.after.unmet))
    expect(list ?? []).toEqual([])
  for (const er of Object.values(result.energyRecharge))
    expect(er!.value).toBeGreaterThanOrEqual(er!.minimum - 1e-3)
}

function setupZibaiFixture() {
  const database = new ArtCharDatabase(1, new SandboxStorage({}))
  const teamId = database.teams.import(structuredClone(zibaiFixture) as never)
  expect(teamId).toBeTruthy()
  const { teamOpt: saved, rotationDocuments } = database.teams.get(teamId)!
  const kqm = saved!.kqm!
  const teamOpt: TeamOpt = {
    ...saved!,
    attacks: kqm.attacks ?? saved!.attacks,
    rotationTime: kqm.rotationTime ?? saved!.rotationTime,
    onField: kqm.onField ?? saved!.onField,
    kqm,
  }
  const members = teamOptMembers(database, teamId)
  const doc = rotationDocuments!.kqm!
  const replay = writtenKqmReplay({
    database,
    teamId,
    members,
    gender: 'F',
    names: members.map(({ characterKey }) => ({
      characterKey,
      name: characterKey,
    })),
    teamOpt,
    text: doc.Text ?? '',
    opener: doc.Opener ?? '',
    timing: JSON.parse(doc.Timing ?? '{}'),
    frameData: {},
  })
  return { database, teamId, teamOpt, replay }
}

function setupTemplate(
  templateId: string,
  method: 'timed' | 'average' = 'timed'
) {
  const tpl = rotationTemplates.find((t) => t.id === templateId)!
  const database = new ArtCharDatabase(1, new SandboxStorage({}))
  const constellations = Object.fromEntries(
    tpl.members.map((ck) => [
      ck,
      tpl.checked?.constellations?.[ck] ?? kqmConstellation(ck),
    ])
  ) as Partial<Record<CharacterKey, number>>
  for (const ck of tpl.members) {
    database.chars.set(ck, {
      key: ck,
      level: 90,
      ascension: 6,
      talent: { auto: 10, skill: 10, burst: 10 },
      constellation: constellations[ck] ?? 0,
    })
  }
  const ids = tpl.members.map((ck) => database.teamChars.new(ck))
  const teamId = database.teams.new({
    name: tpl.id,
    loadoutData: ids.map((teamCharId) => ({ teamCharId })) as LoadoutDatum[],
    enemyOverride: {
      enemyLevel: 100,
      enemyDefRed_: 0,
      enemyDefIgn_: 0,
      physical_enemyRes_: 10,
      anemo_enemyRes_: 10,
      geo_enemyRes_: 10,
      electro_enemyRes_: 10,
      hydro_enemyRes_: 10,
      pyro_enemyRes_: 10,
      cryo_enemyRes_: 10,
      dendro_enemyRes_: 10,
    },
  })
  const teamOpt: TeamOpt = {
    ...initTeamOpt(),
    rotationTime: tpl.seconds,
    onField: tpl.characterKey,
    kqm: {
      ...defaultTeamOptKqm,
      constellations,
      energySource: 'calculator',
      energyCalculator: {
        ...defaultEnergyCalculator(
          tpl.members,
          tpl.seconds,
          tpl.characterKey,
          constellations
        ),
        method,
      },
    },
  }
  const members = teamOptMembers(database, teamId)
  const replay = writtenKqmReplay({
    database,
    teamId,
    members,
    gender: 'F',
    names: members.map(({ characterKey }) => ({
      characterKey,
      name: characterKey,
    })),
    teamOpt,
    text: tpl.text,
    opener: tpl.opener ?? '',
    timing: {
      edits: {},
      ...(tpl.rotations ? { rotations: tpl.rotations } : {}),
    },
    frameData: {},
  })
  return { database, teamId, teamOpt, replay }
}

/** `setupTemplate` with Automatic ER as the KQM tab works it out: from the rotation played */
function setupAutomatic(templateId: string) {
  const setup = setupTemplate(templateId)
  const tpl = rotationTemplates.find((t) => t.id === templateId)!
  const kqm = setup.teamOpt.kqm!
  const input = {
    constellations: kqm.constellations!,
    gear: Object.fromEntries(
      tpl.members.map((ck) => [
        ck,
        { candidates: { weapons: kqmWeapons(ck, kqm).map((w) => w.key) } },
      ])
    ),
    overrides: {},
  }
  const played = measuredEnergy(tpl.members, (burstEvery) =>
    setup.replay!({ ...input, burstEvery: burstEvery ?? {} })
  )
  const rotationTime = (played?.energy && played.rotationTime) || tpl.seconds
  setup.teamOpt.rotationTime = rotationTime
  kqm.energyCalculator = automaticEnergyCalculator(
    tpl.members,
    undefined,
    rotationTime,
    tpl.characterKey,
    kqm.constellations,
    played?.energy
  )
  return setup
}

describe('KQM two-member Energy and hand-over moves', () => {
  it('Zibai / Columbina (zibai-energy-pair): swaps Zibai off Favonius to Harbinger of Dawn with Columbina on Prototype Amber', async () => {
    const { database, teamId, teamOpt, replay } = setupZibaiFixture()
    const result = (await optimizeTeamKqm({
      database,
      teamId,
      gender: 'F',
      teamOpt: {
        ...teamOpt,
        kqm: {
          ...teamOpt.kqm!,
          fullSearch: true,
          lockedWeapons: {
            Zibai: [
              { key: 'FavoniusSword', refinement: 5 },
              { key: 'HarbingerOfDawn', refinement: 5 },
            ],
            Linnea: [{ key: 'JadeVista', refinement: 1 }],
            Columbina: [
              { key: 'BlackmarrowLantern', refinement: 5 },
              { key: 'SacrificialJade', refinement: 1 },
              { key: 'PrototypeAmber', refinement: 5 },
            ],
            Illuga: [{ key: 'DragonsBane', refinement: 5 }],
          },
          lockedSets: {
            Zibai: ['NightOfTheSkysUnveiling'],
            Linnea: ['HuskOfOpulentDreams'],
            Columbina: ['AubadeOfMorningstarAndMoon'],
            Illuga: ['SilkenMoonsSerenade'],
          },
        },
      },
      replay,
      inline: true,
    }))!
    expect(result.builds.Zibai!.weapon.key).toBe('HarbingerOfDawn')
    expect(result.builds.Columbina!.weapon.key).toBe('PrototypeAmber')
    expectFeasible(result)
  }, 60_000)

  it('Zibai / Columbina (zibai-energy-pair): hands Favonius to Columbina while meeting ER (passes before the fix too: pins the behaviour)', async () => {
    const { database, teamId, teamOpt, replay } = setupZibaiFixture()
    const result = (await optimizeTeamKqm({
      database,
      teamId,
      gender: 'F',
      teamOpt: {
        ...teamOpt,
        kqm: {
          ...teamOpt.kqm!,
          fullSearch: true,
          lockedWeapons: {
            Zibai: [
              { key: 'FavoniusSword', refinement: 5 },
              { key: 'HarbingerOfDawn', refinement: 5 },
            ],
            Linnea: [{ key: 'JadeVista', refinement: 1 }],
            Columbina: [
              { key: 'BlackmarrowLantern', refinement: 5 },
              { key: 'SacrificialJade', refinement: 1 },
              { key: 'FavoniusCodex', refinement: 5 },
            ],
            Illuga: [{ key: 'DragonsBane', refinement: 5 }],
          },
          lockedSets: {
            Zibai: ['NightOfTheSkysUnveiling'],
            Linnea: ['HuskOfOpulentDreams'],
            Columbina: ['AubadeOfMorningstarAndMoon'],
            Illuga: ['SilkenMoonsSerenade'],
          },
        },
      },
      replay,
      inline: true,
    }))!
    expect(result.builds.Zibai!.weapon.key).toBe('HarbingerOfDawn')
    expect(result.builds.Columbina!.weapon.key).toBe('FavoniusCodex')
    expectFeasible(result)
  }, 60_000)

  it('Nefer / Nahida (timed rotation): hands Sacrificial Fragments from Nefer to Nahida so Nefer takes Clash of Kings', async () => {
    const { database, teamId, teamOpt, replay } = setupTemplate(
      'Nefer-Columbina-Nahida-Lauma-optimized'
    )
    const result = (await optimizeTeamKqm({
      database,
      teamId,
      gender: 'F',
      teamOpt: {
        ...teamOpt,
        kqm: {
          ...teamOpt.kqm!,
          fullSearch: true,
          lockedWeapons: {
            Nefer: [
              { key: 'SacrificialFragments', refinement: 5 },
              { key: 'ClashOfKings', refinement: 1 },
            ],
            Columbina: [{ key: 'PrototypeAmber', refinement: 5 }],
            Nahida: [
              { key: 'EtherlightSpindlelute', refinement: 5 },
              { key: 'SacrificialFragments', refinement: 5 },
            ],
            Lauma: [{ key: 'EtherlightSpindlelute', refinement: 5 }],
          },
          lockedSets: {
            Nefer: ['NightOfTheSkysUnveiling'],
            Columbina: ['SilkenMoonsSerenade'],
            Nahida: ['DeepwoodMemories'],
            Lauma: ['WanderersTroupe', 'GildedDreams'],
          },
        },
      },
      replay,
      inline: true,
    }))!
    expect(result.builds.Nefer!.weapon.key).toBe('ClashOfKings')
    expect(result.builds.Nahida!.weapon.key).toBe('SacrificialFragments')
    expectFeasible(result)
  }, 60_000)

  it('Skirk / Furina / Shenhe / Escoffier (rotation average): escapes Skirk Sacrificial Sword when multiple teammates fall short on ER', async () => {
    const { database, teamId, teamOpt, replay } = setupTemplate(
      'Skirk-Furina-Shenhe-Escoffier',
      'average'
    )
    const result = (await optimizeTeamKqm({
      database,
      teamId,
      gender: 'F',
      teamOpt: {
        ...teamOpt,
        kqm: {
          ...teamOpt.kqm!,
          fullSearch: true,
          lockedWeapons: {
            Skirk: [
              { key: 'SacrificialSword', refinement: 5 },
              { key: 'FinaleOfTheDeep', refinement: 5 },
            ],
            Furina: [
              { key: 'FavoniusSword', refinement: 5 },
              { key: 'SacrificialSword', refinement: 5 },
            ],
            Shenhe: [
              { key: 'FavoniusLance', refinement: 5 },
              { key: 'RightfulReward', refinement: 5 },
            ],
            Escoffier: [
              { key: 'Deathmatch', refinement: 1 },
              { key: 'FavoniusLance', refinement: 5 },
            ],
          },
          lockedSets: {
            Skirk: ['MarechausseeHunter'],
            Furina: [
              'TenacityOfTheMillelith',
              'EmblemOfSeveredFate',
              'CelestialGift',
            ],
            Shenhe: ['NoblesseOblige'],
            Escoffier: ['GoldenTroupe', 'TenacityOfTheMillelith'],
          },
        },
      },
      replay,
      inline: true,
    }))!
    // Rotation damage of the original Full search on this team.
    expect(result.after.total).toBeGreaterThanOrEqual(2904746.736883873 - 1e-6)
    expect(result.builds.Skirk!.weapon.key).toBe('FinaleOfTheDeep')
    expect(result.builds.Furina!.weapon.key).toBe('SacrificialSword')
    expectFeasible(result)
  }, 60_000)
  it("Mavuika / Citlali / Xilonen / Bennett (Automatic ER): trims Bennett's extra ER roll for CRIT, the Favonius balance a search at today's need lands one roll off", async () => {
    const { database, teamId, teamOpt, replay } = setupAutomatic(
      'Mavuika-Citlali-Xilonen-Bennett'
    )
    const result = (await optimizeTeamKqm({
      database,
      teamId,
      gender: 'F',
      teamOpt,
      replay,
      inline: true,
    }))!
    expectFeasible(result)
    // (v1.78.1: 2,550,364.77; the Energy-pair path ended at 2,549,535.30 without the trim)
    expect(result.after.total).toBeGreaterThanOrEqual(2_550_364)
  }, 600_000)
})

describe('KQM keeps the best team a pass reached', () => {
  it('Wriothesley / Furina / Bennett / Xiangling (Automatic ER): returns the Favonius Sword team its rounds drifted away from', async () => {
    const { database, teamId, teamOpt, replay } = setupAutomatic(
      'Wriothesley-Furina-Bennett-Xiangling-optimized'
    )
    const result = (await optimizeTeamKqm({
      database,
      teamId,
      gender: 'F',
      teamOpt,
      replay,
      inline: true,
    }))!
    expectFeasible(result)
    // (v1.78.1: 2,911,588.94; v1.78.2 ended at 2,857,608.03 after passing 2.94M)
    expect(result.after.total).toBeGreaterThanOrEqual(2_911_588)
  }, 1_500_000)
})
