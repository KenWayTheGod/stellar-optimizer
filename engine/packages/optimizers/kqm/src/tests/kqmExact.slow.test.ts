import { SandboxStorage } from '@genshin-optimizer/common/database'
import {
  teamOptMembers,
  writtenKqmReplay,
} from '@genshin-optimizer/engine/team'
import type { SubstatKey } from '@genshin-optimizer/gi/consts'
import { allSubstatKeys } from '@genshin-optimizer/gi/consts'
import type { LoadoutDatum, TeamOpt } from '@genshin-optimizer/gi/db'
import { ArtCharDatabase, initTeamOpt } from '@genshin-optimizer/gi/db'
import type {
  KqmMains,
  KqmProblem,
  KqmSets,
  KqmStandard,
} from '@genshin-optimizer/gi/solver'
import {
  betterScore,
  kqmProblem,
  kqmRollCaps,
  kqmRollValue,
  kqmStatValues,
  kqmTier,
  kqmTierRolls,
  scoreAt,
  searchSet,
} from '@genshin-optimizer/gi/solver'
import { describe, expect, it } from 'vitest'
import { kqmArtData, kqmMainValues } from '../kqmArtifacts'
import { buildKqmProblem } from '../kqmBuild'
import { compile } from '../kqmSpace'
import { kqmOwnSettings, kqmRuleConditionals } from '../kqmTeam'
import { kqmWeaponData } from '../kqmWeapons'

const MITYA_ROTATION =
  'Diona hE Val ECA Sucrose E Diona Q Mitya CA hE Val Qn1 Sucrose E Mitya CA Q CA  Diona w15f hE Val ECA Sucrose E Diona Q Mitya CA hE Val Qn1 Sucrose E Mitya CA Q CA Diona w15f hE Val ECA Sucrose E Diona Q Mitya CA hE Val Qn1 Sucrose E Mitya CA Q CA Diona w15f hE Val ECA Sucrose E Diona Q Mitya CA hE Val Qn1 Sucrose E Mitya CA Q CA '
const MITYA_OPENER =
  'Diona hE Mitya hE Diona Q Val ECAQ Sucrose Ed n1 Mitya CA Q CA n2 CA'

function buildMityaTeam() {
  const db = new ArtCharDatabase(1, new SandboxStorage({}))
  const members = ['Mitya', 'Valeriy', 'Diona', 'Sucrose'] as const
  const cons = {
    Mitya: 2,
    Valeriy: 6,
    Diona: 6,
    Sucrose: 6,
  }
  for (const key of members) {
    db.chars.set(key, {
      key,
      level: 90,
      ascension: 6,
      talent: { auto: 10, skill: 10, burst: 10 },
      constellation: cons[key],
    })
  }
  const ids = members.map((k) => db.teamChars.new(k))
  const teamId = db.teams.new({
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
    kqm: {
      refinement5: 1,
      refinement4: 5,
      talents: 10,
      constellations: cons,
      fullSearch: true,
    },
  }
  const replay = writtenKqmReplay({
    database: db,
    teamId,
    members: teamOptMembers(db, teamId),
    gender: 'F',
    names: members.map((characterKey) => ({
      characterKey,
      name: characterKey,
    })),
    teamOpt,
    text: MITYA_ROTATION,
    opener: MITYA_OPENER,
    timing: { edits: {}, swapFrames: 8, rotations: 1 },
    frameData: {},
  })!
  const fixedBuilds = {
    Mitya: {
      weapon: { key: 'StarsealedEdict' as const, refinement: 1 },
      sets: { DisenchantmentInDeepShadow: 4 },
      mains: {
        sands: 'eleMas' as const,
        goblet: 'eleMas' as const,
        circlet: 'critRate_' as const,
      },
      rolls: {},
    },
    Valeriy: {
      weapon: { key: 'FinaleOfTheDeep' as const, refinement: 5 },
      sets: { Instructor: 4 },
      mains: {
        sands: 'atk_' as const,
        goblet: 'atk_' as const,
        circlet: 'atk_' as const,
        off: 'sands' as const,
      },
      rolls: { atk: 8, atk_: 4 },
    },
    Diona: {
      weapon: { key: 'BreezeborneRefrain' as const, refinement: 1 },
      sets: { HeartOfTheFurnace: 4 },
      mains: {
        sands: 'enerRech_' as const,
        goblet: 'hp_' as const,
        circlet: 'hp_' as const,
      },
      rolls: { enerRech_: 10, hp_: 8, hp: 2 },
    },
    Sucrose: {
      weapon: { key: 'SacrificialFragments' as const, refinement: 5 },
      sets: { ViridescentVenerer: 4 },
      mains: {
        sands: 'eleMas' as const,
        goblet: 'eleMas' as const,
        circlet: 'eleMas' as const,
      },
      rolls: { eleMas: 4, enerRech_: 10, critRate_: 6 },
    },
  }
  const arts = Object.fromEntries(
    members.map((k) => [k, kqmArtData(fixedBuilds[k])])
  )
  const weapons = Object.fromEntries(
    members.map((k) => [k, kqmWeaponData(fixedBuilds[k].weapon, k)])
  )
  const characters = Object.fromEntries(
    members.map((k) => [
      k,
      {
        level: 90,
        ascension: 6,
        constellation: cons[k],
        talent: { auto: 10, skill: 10, burst: 10 },
      },
    ])
  )
  const played = replay({
    constellations: cons,
    gear: {
      Mitya: {
        weapon: 'StarsealedEdict',
        sets: { DisenchantmentInDeepShadow: 4 },
        candidates: {
          sets: ['DisenchantmentInDeepShadow', 'Instructor'],
        },
      },
      Valeriy: { weapon: 'FinaleOfTheDeep', sets: { Instructor: 4 } },
      Diona: { weapon: 'BreezeborneRefrain', sets: { HeartOfTheFurnace: 4 } },
      Sucrose: {
        weapon: 'SacrificialFragments',
        sets: { ViridescentVenerer: 4 },
      },
    },
    overrides: { arts, weapons, characters, ...kqmOwnSettings(teamOpt.kqm) },
  })!
  const ruleCond = kqmRuleConditionals(db, teamId, { attacks: played.attacks })
  const extraConditionals = Object.fromEntries(
    Object.entries(ruleCond).map(([k, v]) => [k, v!.conditional])
  )
  const dynArts = { ...arts }
  delete dynArts['Mitya']

  return {
    db,
    teamId,
    teamOpt,
    dynArts,
    weapons,
    characters,
    extraConditionals,
    attacks: played.attacks,
  }
}

/** Exhaustive brute-force optimum on KQMS (all integer roll allocations within caps summing to 20). */
function bruteForceKqms5(prob: KqmProblem, sets: KqmSets, mains: KqmMains) {
  const mv = kqmMainValues()
  const caps = kqmRollCaps(mains)
  const subs = allSubstatKeys.filter(
    (k) => caps[k] > 0 && prob.columnOf(k) >= 0 && prob.scales.has(k)
  )
  const baseStats = prob.statsOf(kqmStatValues({ sets, mains, rolls: {} }, mv))
  const stats = new Float64Array(baseStats)
  const cols = subs.map((k) => prob.columnOf(k))
  const steps = subs.map((k) => kqmRollValue(k, 'kqms'))
  const capArr = subs.map((k) => caps[k])
  const m = subs.length
  const suf = new Int32Array(m + 1)
  for (let i = m - 1; i >= 0; i--) suf[i] = suf[i + 1] + capArr[i]
  const target = Math.min(20, suf[0])
  let best = {
    total: Number.NEGATIVE_INFINITY,
    deficit: Number.POSITIVE_INFINITY,
  }
  const dfs = (i: number, rem: number) => {
    if (i === m) {
      const s = scoreAt(prob, stats)
      if (betterScore(s, best)) best = s
      return
    }
    const lo = Math.max(0, rem - suf[i + 1])
    const hi = Math.min(rem, capArr[i])
    const c = cols[i]
    for (let v = lo; v <= hi; v++) {
      if (c >= 0) stats[c] = baseStats[c] + v * steps[i]
      dfs(i + 1, rem - v)
    }
  }
  dfs(0, target)
  return best
}

/** Exhaustive brute-force over all 5-piece Custom 10 layouts (1 wanted line + 1 upgrade per piece). */
function bruteForceCustom10(prob: KqmProblem, sets: KqmSets, mains: KqmMains) {
  const mv = kqmMainValues()
  const readSubs = allSubstatKeys.filter(
    (k) => prob.columnOf(k) >= 0 && prob.scales.has(k)
  )
  const slotMain = ['hp', 'atk', mains.sands, mains.goblet, mains.circlet]
  const eligPerPiece = slotMain.map((m) => readSubs.filter((k) => k !== m))
  // (each piece's 2 wanted rolls as the game makes them: a line and its upgrade, or two lines while
  // its 3 random lines would have stats the build does not read)
  const unreadPerPiece = slotMain.map(
    (m) => allSubstatKeys.filter((k) => k !== m && !readSubs.includes(k)).length
  )
  const baseStats = prob.statsOf(
    kqmStatValues({ sets, mains, rolls: {}, standard: 10 }, mv)
  )
  const stats = new Float64Array(baseStats)
  const stepOf = Object.fromEntries(
    readSubs.map((k) => [k, 2 * kqmRollValue(k, 10)])
  ) as Record<SubstatKey, number>
  const colOf = Object.fromEntries(
    readSubs.map((k) => [k, prob.columnOf(k)])
  ) as Record<SubstatKey, number>
  let best = {
    total: Number.NEGATIVE_INFINITY,
    deficit: Number.POSITIVE_INFINITY,
  }
  const dfs = (p: number) => {
    if (p === 5) {
      const s = scoreAt(prob, stats)
      if (betterScore(s, best)) best = s
      return
    }
    const elig = eligPerPiece[p]
    if (unreadPerPiece[p] >= 3)
      for (const k of elig) {
        const c = colOf[k]
        stats[c] += stepOf[k]
        dfs(p + 1)
        stats[c] -= stepOf[k]
      }
    for (let a = 0; a < elig.length; a++)
      for (let b = a + 1; b < elig.length; b++) {
        stats[colOf[elig[a]]] += stepOf[elig[a]] / 2
        stats[colOf[elig[b]]] += stepOf[elig[b]] / 2
        dfs(p + 1)
        stats[colOf[elig[a]]] -= stepOf[elig[a]] / 2
        stats[colOf[elig[b]]] -= stepOf[elig[b]] / 2
      }
  }
  dfs(0)
  return best
}

describe('KQM exact substat allocation (Mitya regression)', () => {
  it('finds 100% globally optimal substats on Mitya across KQMS, 5★ tiers, and 4★ Instructor', () => {
    const ctx = buildMityaTeam()
    const mv = kqmMainValues()
    const allMains: KqmMains[] = []
    for (const sands of ['atk_', 'eleMas', 'enerRech_'] as const)
      for (const goblet of ['atk_', 'eleMas', 'electro_dmg_'] as const)
        for (const circlet of [
          'atk_',
          'eleMas',
          'critRate_',
          'critDMG_',
        ] as const)
          allMains.push({ sands, goblet, circlet })

    const makeBuilt = (erReq: number) =>
      buildKqmProblem(ctx.db, ctx.teamId, 'F', {
        dyn: 'Mitya',
        arts: ctx.dynArts,
        attacks: ctx.attacks,
        statFilters: {
          Mitya: {
            [JSON.stringify(['basic', 'enerRech_'])]: [
              { value: erReq, disabled: false },
            ],
          },
        },
        weapons: ctx.weapons,
        extraConditionals: ctx.extraConditionals,
        characters: ctx.characters,
        ...kqmOwnSettings(ctx.teamOpt.kqm),
      })!

    // Verify 5★ DisenchantmentInDeepShadow across ER=100 & ER=120 and all standards
    for (const erReq of [100, 120]) {
      const built = makeBuilt(erReq)
      for (const standard of [
        'kqms',
        'casual',
        'good',
        'great',
        'top',
        10,
      ] as KqmStandard[]) {
        const prob = compile(built, standard)
        const sets: KqmSets = { DisenchantmentInDeepShadow: 4 }
        const quick = searchSet(prob, sets, allMains, mv, undefined, false)!
        const exact = searchSet(prob, sets, allMains, mv, undefined, true)!

        expect(betterScore(quick.score, exact.score)).toBe(false)
        if (kqmTier(standard)) {
          const readSet = new Set<SubstatKey>(
            allSubstatKeys.filter(
              (k) => prob.columnOf(k) >= 0 && prob.scales.has(k)
            )
          )
          const fromLayout = kqmTierRolls(
            exact.layout!,
            sets,
            exact.mains,
            mv,
            standard,
            readSet
          )
          for (const k of allSubstatKeys)
            expect(fromLayout[k] ?? 0).toBeCloseTo(exact.rolls[k] ?? 0, 9)
        } else {
          const caps = kqmRollCaps(exact.mains)
          let sum = 0
          for (const [k, n] of Object.entries(exact.rolls) as [
            SubstatKey,
            number,
          ][]) {
            expect(n).toBeLessThanOrEqual(caps[k])
            sum += n
          }
          expect(sum).toBe(20)
        }
      }

      // Exhaustive brute-force check on Mitya KQMS and Custom 10 for the winning main stat
      for (const standard of ['kqms', 10] as KqmStandard[]) {
        const prob = compile(built, standard)
        const sets: KqmSets = { DisenchantmentInDeepShadow: 4 }
        const exact = searchSet(prob, sets, allMains, mv, undefined, true)!
        const bf =
          standard === 'kqms'
            ? bruteForceKqms5(prob, sets, exact.mains)
            : bruteForceCustom10(prob, sets, exact.mains)
        expect(exact.score.deficit).toBeCloseTo(bf.deficit, 6)
        expect(exact.score.total).toBeCloseTo(bf.total, 2)
      }
    }

    // Verify 4★ Instructor with ER=120: exact strictly improves over quick cross-piece refinement
    const built120 = makeBuilt(120)
    for (const standard of ['casual', 'great', 'top'] as KqmStandard[]) {
      const prob = compile(built120, standard)
      const sets: KqmSets = { Instructor: 4 }
      const quick = searchSet(prob, sets, allMains, mv, undefined, false)!
      const exact = searchSet(prob, sets, allMains, mv, undefined, true)!
      expect(betterScore(quick.score, exact.score)).toBe(false)
      expect(exact.score.total).toBeGreaterThan(quick.score.total)
    }

    // Verify exact mode bit-for-bit parity between inParts=true and inParts=false
    const spec = { ...built120, standard: 'good' as const }
    const parts = kqmProblem(spec, true, 'javascript')
    const whole = kqmProblem(spec, false, 'javascript')
    const sets: KqmSets = { DisenchantmentInDeepShadow: 4 }
    expect(searchSet(parts, sets, allMains, mv, undefined, true)).toEqual(
      searchSet(whole, sets, allMains, mv, undefined, true)
    )
  }, 30_000)
})
