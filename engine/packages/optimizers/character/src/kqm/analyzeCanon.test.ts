import type { SubstatKey } from '@genshin-optimizer/gi/consts'
import { allSubstatKeys } from '@genshin-optimizer/gi/consts'
import { describe, expect, it } from 'vitest'
import sucroseFixture from '../tests/fixtures/sucrose-good-search98.json' with {
  type: 'json',
}
import { analyzeKqmFormula } from './analyze.js'
import type { KqmMains, KqmMainValues, KqmSets } from './pieces.js'
import { kqmStatValues } from './pieces.js'
import type { KqmProblem, KqmProblemSpec, KqmScore } from './problem.js'
import { betterScore, kqmProblem, scoreAt, scoreOf } from './problem.js'
import { kqmTierRolls, placeRolls, placeRollsWithCutoff } from './rolls.js'
import { searchSet } from './search.js'
import type { KqmStandard } from './standards.js'
import { KQM_SUBSTAT_ROLLS, kqmRollValue, kqmTier } from './standards.js'
import { createTierPacker, pieceSpecs, SUBSTAT_INDEX } from './tierPacking.js'

const MAIN_VALUES: KqmMainValues = {
  hp: 4780,
  atk: 311,
  hp_: 0.466,
  atk_: 0.466,
  def_: 0.583,
  eleMas: 186.5,
  enerRech_: 0.518,
  critRate_: 0.311,
  critDMG_: 0.622,
  electro_dmg_: 0.466,
  pyro_dmg_: 0.466,
  fourStarSets: ['Instructor', 'TheExile'],
  fourStarMains: {
    hp: 3571,
    atk: 232,
    hp_: 0.348,
    atk_: 0.348,
    def_: 0.435,
    eleMas: 139.3,
    enerRech_: 0.387,
    critRate_: 0.232,
    critDMG_: 0.464,
    electro_dmg_: 0.348,
    pyro_dmg_: 0.348,
  },
}

const val = (k: string) => `(b[0].values["${k}"] ?? 0)`
const makeSource = (stmts: string[], ret: string[]) =>
  `const x0=0\n${stmts.map((s) => `,${s}`).join('\n')};\nreturn [${ret.join(',')}]`

const ROLL_VALS = allSubstatKeys.map((k) => KQM_SUBSTAT_ROLLS[k])
const HP_BIT = 1 << SUBSTAT_INDEX.hp
const HP_PCT_BIT = 1 << SUBSTAT_INDEX.hp_
const ATK_BIT = 1 << SUBSTAT_INDEX.atk
const CR_BIT = 1 << SUBSTAT_INDEX.critRate_

function bruteForceUniformSubs(
  problem: KqmProblem,
  sets: KqmSets,
  mains: KqmMains,
  mainValues: KqmMainValues,
  wantedSubs: readonly SubstatKey[],
  activeSubs: readonly SubstatKey[]
): KqmScore {
  const tier = kqmTier(problem.standard)!
  const specs = pieceSpecs(sets, mains, mainValues, tier, new Set(wantedSubs))
  const activeIdx = activeSubs.map((k) => SUBSTAT_INDEX[k])
  const packer = createTierPacker(specs, activeIdx)
  const baseStats = problem.statsOf(
    kqmStatValues(
      { sets, mains, rolls: {}, standard: problem.standard },
      mainValues
    )
  )
  const cols = activeSubs.map((k) => problem.columnOf(k))
  const steps = activeSubs.map(
    (k) => kqmRollValue(k, problem.standard) * specs[0].scale
  )
  const stats = new Float64Array(baseStats)
  const m = activeSubs.length
  const cur = new Int32Array(m)
  const sufMax = new Int32Array(m + 1)
  for (let i = m - 1; i >= 0; i--)
    sufMax[i] = sufMax[i + 1] + packer.maxRolls[i]
  let best: KqmScore = {
    total: Number.NEGATIVE_INFINITY,
    deficit: Number.POSITIVE_INFINITY,
  }
  const dfs = (k: number, rem: number) => {
    if (k === m) {
      if (rem !== 0 || !packer.isPackable(cur)) return
      const s = scoreAt(problem, stats)
      if (betterScore(s, best)) best = s
      return
    }
    const lo = Math.max(0, rem - sufMax[k + 1])
    const hi = Math.min(rem, packer.maxRolls[k])
    const c = cols[k]
    for (let v = lo; v <= hi; v++) {
      cur[k] = v
      if (c >= 0) stats[c] = baseStats[c] + v * steps[k]
      dfs(k + 1, rem - v)
    }
  }
  dfs(0, packer.totalRolls)
  return best
}

describe('formula DAG canonicalization', () => {
  it('proves x*min(a*HP, c) - x*min(a*HP, c) and x*(min(a*HP, c) - min(a*HP, c)) monotone', () => {
    // Two distinct statements computing the same linear HP (one via 2*H - H) fed into identical mins
    const baseStmts = [
      `x1=${val('hp_')}`,
      `x2=${val('hp')}`,
      `x3=${val('atk')}`,
      'x4=x1+1',
      'x5=x4*(9243.67751666)',
      'x6=x5+x2',
      'x7=x6*(-1)',
      'x8=x5+x2+x5+x2+x7',
      'x9=x8*(0.0000096)',
      'x10=Math.min(x9,0.24)',
      'x11=x6*(0.0000096)',
      'x12=Math.min(x11,0.24)',
      'x13=x3+1000',
    ]

    // Form 1: x + x*m1 - x*m2
    const prodDiff = kqmProblem({
      source: makeSource(
        [
          ...baseStmts,
          'x14=x13*x10',
          'x15=x13*x12',
          'x16=x15*(-1)',
          'x17=x13+x14+x16',
        ],
        ['x17']
      ),
      nTerms: 1,
      mins: [],
      scales: ['hp_', 'hp', 'atk'],
    })
    const an1 = analyzeKqmFormula(
      prodDiff.dag!()!,
      prodDiff.statsOf({}),
      ROLL_VALS
    )
    expect(an1.monotone).toBe(true)
    expect(an1.nonMonoMask).toBe(0)
    expect(an1.damageMask).toBe(ATK_BIT)

    // Form 2: x * (1.8 + m1 - m2)
    const innerDiff = kqmProblem({
      source: makeSource(
        [...baseStmts, 'x14=x12*(-1)', 'x15=x10+x14+1.8', 'x16=x13*x15'],
        ['x16']
      ),
      nTerms: 1,
      mins: [],
      scales: ['hp_', 'hp', 'atk'],
    })
    const an2 = analyzeKqmFormula(
      innerDiff.dag!()!,
      innerDiff.statsOf({}),
      ROLL_VALS
    )
    expect(an2.monotone).toBe(true)
    expect(an2.nonMonoMask).toBe(0)
    expect(an2.damageMask).toBe(ATK_BIT)

    // Other ops: commutative mul, sum_frac, threshold, and constant-folded threshold alias
    const otherOps = kqmProblem({
      source: makeSource(
        [
          ...baseStmts,
          'x14=x13*x10',
          'x15=x12*x13',
          'x16=x15*(-1)',
          'x17=x6/(x6+2000)',
          'x18=x8/(x8+2000)',
          'x19=x18*(-1)',
          'x20=(x6>=(15000))?(1):(0)',
          'x21=(x8>=(15000))?(1):(0)',
          'x22=x21*(-1)',
          'x23=(1>=(1))?x10:(0)',
          'x24=x23*(-1)',
          'x25=x13+x14+x16+x17+x19+x20+x22+x12+x24',
        ],
        ['x25']
      ),
      nTerms: 1,
      mins: [],
      scales: ['hp_', 'hp', 'atk'],
    })
    const an3 = analyzeKqmFormula(
      otherOps.dag!()!,
      otherOps.statsOf({}),
      ROLL_VALS
    )
    expect(an3.monotone).toBe(true)
    expect(an3.nonMonoMask).toBe(0)
    expect(an3.damageMask).toBe(ATK_BIT)
  })

  it('keeps genuinely non-monotone subtracted ops flagged (soundness)', () => {
    const analyzeCase = (extraStmts: string[], out: string) => {
      const prob = kqmProblem({
        source: makeSource(
          [
            `x1=${val('hp_')}`,
            `x2=${val('hp')}`,
            `x3=${val('atk')}`,
            'x4=x1+1',
            'x5=x4*(9243.67751666)',
            'x6=x5+x2',
            'x7=x3+1000',
            ...extraStmts,
          ],
          [out]
        ),
        nTerms: 1,
        mins: [],
        scales: ['hp_', 'hp', 'atk'],
      })
      return analyzeKqmFormula(prob.dag!()!, prob.statsOf({}), ROLL_VALS)
    }

    // Different clamp ceiling: min(a*HP, 0.24) - min(a*HP, 0.25) drops above cap
    const diffCap = analyzeCase(
      [
        'x8=x6*(0.00001)',
        'x9=Math.min(x8,0.24)',
        'x10=Math.min(x8,0.25)',
        'x11=x10*(-1)',
        'x12=x9+x11+1',
        'x13=x7*x12',
      ],
      'x13'
    )
    expect(diffCap.monotone).toBe(false)
    expect(diffCap.nonMonoMask & (HP_BIT | HP_PCT_BIT)).toBe(
      HP_BIT | HP_PCT_BIT
    )

    // Different linear slope inside min: min(0.00001*HP, 0.24) - min(0.00002*HP, 0.24)
    const diffSlope = analyzeCase(
      [
        'x8=x6*(0.00001)',
        'x9=Math.min(x8,0.24)',
        'x10=x6*(0.00002)',
        'x11=Math.min(x10,0.24)',
        'x12=x11*(-1)',
        'x13=x9+x12+1',
        'x14=x7*x13',
      ],
      'x14'
    )
    expect(diffSlope.monotone).toBe(false)
    expect(diffSlope.nonMonoMask & (HP_BIT | HP_PCT_BIT)).toBe(
      HP_BIT | HP_PCT_BIT
    )

    // Different op (min vs max) over identical args
    const diffOp = analyzeCase(
      [
        'x8=x6*(0.00001)',
        'x9=Math.min(x8,0.24)',
        'x10=Math.max(x8,0.24)',
        'x11=x10*(-1)',
        'x12=x9+x11+1',
        'x13=x7*x12',
      ],
      'x13'
    )
    expect(diffOp.monotone).toBe(false)
    expect(diffOp.nonMonoMask & (HP_BIT | HP_PCT_BIT)).toBe(HP_BIT | HP_PCT_BIT)

    // Different sum_frac denominator
    const diffFrac = analyzeCase(
      [
        'x8=x6/(x6+2000)',
        'x9=x6/(x6+1000)',
        'x10=x9*(-1)',
        'x11=x8+x10+1',
        'x12=x7*x11',
      ],
      'x12'
    )
    expect(diffFrac.monotone).toBe(false)
    expect(diffFrac.nonMonoMask & (HP_BIT | HP_PCT_BIT)).toBe(
      HP_BIT | HP_PCT_BIT
    )
  })

  it('keeps CRIT Rate monotone when hash-consing merges reordered add operands or duplicate convex terms', () => {
    // Earlier `p * (a + t)` has `add` operands reversed relative to `p * (t + a)` and `(1 - p) * (t + b)`.
    // Hash-consing merges `p * (t + a)` to `p * (a + t)`; because `b = s*1000` flattens its constant
    // into `lin.c` while `a = s*cd*1000` stays an `op`, dominance relies on order-independent `add` matching.
    const buildReordered = (cdBase: number) =>
      kqmProblem({
        source: makeSource(
          [
            `x1=${val('eleMas')}`,
            `x2=${val('atk')}`,
            `x3=${val('critRate_')}`,
            `x4=${val('critDMG_')}`,
            'x5=x1/(x1+2000)',
            'x6=x5*(6)',
            'x7=x6+2.5',
            `x8=x4+${cdBase}`,
            'x9=x7*(1000)',
            'x10=x7*x8*(1000)',
            'x11=x2*(10)',
            'x12=x11+5000',
            'x13=x3+0.05',
            'x14=Math.min(x13,1)',
            'x15=Math.max(x14,0)',
            'x16=x15*(-1)',
            'x17=x16+1',
            // Earlier equivalent `p * (a + t)` with reversed operand order `[a, t]`
            'x18=x10+x12',
            'x19=x15*x18',
            // Convex pair in `[t, b]` vs `[t, a]` order (`x21` -> `x18`, `x23` -> `x19`)
            'x20=x12+x9',
            'x21=x12+x10',
            'x22=x17*x20',
            'x23=x15*x21',
            'x24=x22+x23',
          ],
          ['x24']
        ),
        nTerms: 1,
        mins: [],
        scales: ['eleMas', 'atk', 'critRate_', 'critDMG_'],
      })

    const mono = buildReordered(1.5)
    const anMono = analyzeKqmFormula(mono.dag!()!, mono.statsOf({}), ROLL_VALS)
    expect(anMono.monotone).toBe(true)
    expect(anMono.nonMonoMask).toBe(0)

    // Soundness: with `cdBase = 0.5`, `a < b` at low CD, so CRIT Rate stays non-monotone
    const nonMono = buildReordered(0.5)
    const anNonMono = analyzeKqmFormula(
      nonMono.dag!()!,
      nonMono.statsOf({}),
      ROLL_VALS
    )
    expect(anNonMono.monotone).toBe(false)
    expect(anNonMono.nonMonoMask & CR_BIT).toBe(CR_BIT)

    // Duplicate `(1 - p) * B` terms merged into one weight (`0.3 + 0.7`) paired with distinct `p * A1`, `p * A2`
    const mergedWeights = kqmProblem({
      source: makeSource(
        [
          `x1=${val('atk')}`,
          `x2=${val('critRate_')}`,
          `x3=${val('critDMG_')}`,
          'x4=x1+1000',
          'x5=x3+1.5',
          'x6=x3+2',
          'x7=x4*x5',
          'x8=x4*x6',
          'x9=x2+0.05',
          'x10=Math.min(x9,1)',
          'x11=Math.max(x10,0)',
          'x12=x11*(-1)',
          'x13=x12+1',
          // Two separate copies of `(1 - p) * x4` scaled by 0.3 and 0.7
          'x14=x13*x4',
          'x15=x14*(0.3)',
          'x16=x13*x4',
          'x17=x16*(0.7)',
          'x18=x11*x7*(0.3)',
          'x19=x11*x8*(0.7)',
          'x20=x15+x17+x18+x19',
        ],
        ['x20']
      ),
      nTerms: 1,
      mins: [],
      scales: ['atk', 'critRate_', 'critDMG_'],
    })
    const anMerged = analyzeKqmFormula(
      mergedWeights.dag!()!,
      mergedWeights.statsOf({}),
      ROLL_VALS
    )
    expect(anMerged.monotone).toBe(true)
    expect(anMerged.nonMonoMask).toBe(0)
  })

  it('a bonus written twice is not read as non-monotone', () => {
    const fixture = sucroseFixture as unknown as {
      spec: KqmProblemSpec
      sets: KqmSets
      mains: KqmMains[]
      mainValues: KqmMainValues
      mainsSearched?: number
      exact: boolean
    }
    const problem = kqmProblem(fixture.spec, 'auto')
    const dag = problem.dag!()!
    const rollVals = allSubstatKeys.map((k) =>
      kqmRollValue(k, problem.standard)
    )
    const base = problem.statsOf(
      kqmStatValues(
        {
          sets: fixture.sets,
          mains: fixture.mains[0],
          rolls: {},
          standard: problem.standard,
        },
        fixture.mainValues
      )
    )
    const analysis = analyzeKqmFormula(dag, base, rollVals)
    expect(analysis.monotone).toBe(true)
    expect(analysis.nonMonoMask).toBe(0)
    expect(analysis.damageMask & (HP_BIT | HP_PCT_BIT)).toBe(0)

    const t0 = performance.now()
    const exact = searchSet(
      problem,
      fixture.sets,
      fixture.mains,
      fixture.mainValues,
      fixture.mainsSearched,
      fixture.exact
    )
    const elapsedMs = performance.now() - t0
    expect(exact).toBeDefined()
    expect(exact!.inexact).toBeUndefined()
    expect(elapsedMs).toBeLessThan(5_000)

    // Independent check 1: layout recomputes to the exact reported score
    const readSet = new Set(allSubstatKeys.filter((k) => problem.scales.has(k)))
    const fromLayout = kqmTierRolls(
      exact!.layout!,
      fixture.sets,
      exact!.mains,
      fixture.mainValues,
      problem.standard,
      readSet
    )
    const recomputed = scoreOf(
      problem,
      kqmStatValues(
        {
          sets: fixture.sets,
          mains: exact!.mains,
          rolls: fromLayout,
          standard: problem.standard,
        },
        fixture.mainValues
      )
    )
    expect(recomputed.deficit).toBeCloseTo(exact!.score.deficit, 9)
    expect(recomputed.total).toBeCloseTo(exact!.score.total, 6)

    // Independent check 2: brute force over the winning main stat's active non-dominated stats
    const bf = bruteForceUniformSubs(
      problem,
      fixture.sets,
      exact!.mains,
      fixture.mainValues,
      allSubstatKeys.filter((k) => problem.scales.has(k)),
      ['atk_', 'eleMas', 'critRate_', 'critDMG_']
    )
    expect(exact!.score.deficit).toBe(0)
    expect(exact!.score.total).toBeCloseTo(bf.total, 6)

    const quick = searchSet(
      problem,
      fixture.sets,
      fixture.mains,
      fixture.mainValues,
      fixture.mainsSearched,
      false
    )!
    expect(exact!.score.total).toBeGreaterThanOrEqual(quick.score.total - 1e-6)
  })
})

describe('non-monotone fallback budget', () => {
  const buildNonMonoProblem = (
    subs: readonly SubstatKey[],
    standard: KqmStandard
  ) => {
    // Non-monotone step down on hp_ >= 0.15 forces enumNonMonoUniform / enumNonMonoMixed
    const stmts = subs.map((k, idx) => `x${idx + 1}=${val(k)}`)
    const hpIdx = subs.indexOf('hp_') + 1
    const crIdx = subs.indexOf('critRate_') + 1
    const cdIdx = subs.indexOf('critDMG_') + 1
    let next = subs.length + 1
    const bonusTerms: string[] = []
    for (let i = 0; i < subs.length; i++) {
      const k = subs[i]
      if (k === 'critRate_' || k === 'critDMG_') continue
      const scale = k === 'hp' || k === 'atk' || k === 'eleMas' ? 0.002 : 1
      stmts.push(`x${next}=x${i + 1}*(${scale})`)
      bonusTerms.push(`x${next}`)
      next++
    }
    const baseSum = `x${next++}`
    stmts.push(`${baseSum}=${bonusTerms.join('+')}+1`)
    const pen = `x${next++}`
    stmts.push(`${pen}=(x${hpIdx}>=(0.15))?(0.5):(1)`)
    const cr1 = `x${next++}`
    const cr2 = `x${next++}`
    const cr3 = `x${next++}`
    const cd1 = `x${next++}`
    const prod = `x${next++}`
    const mult = `x${next++}`
    const out = `x${next++}`
    stmts.push(
      `${cr1}=x${crIdx}+0.1`,
      `${cr2}=Math.min(${cr1},1)`,
      `${cr3}=Math.max(${cr2},0)`,
      `${cd1}=x${cdIdx}+0.5`,
      `${prod}=${cr3}*${cd1}`,
      `${mult}=${prod}+1`,
      `${out}=${baseSum}*${mult}*${pen}`
    )
    return kqmProblem({
      source: makeSource(stmts, [out]),
      nTerms: 1,
      mins: [],
      scales: [...subs],
      standard,
    })
  }

  it('returns a valid layout and inexact=true on tiny budget for uniform and mixed non-monotone fallbacks', () => {
    const subs: SubstatKey[] = [
      'hp_',
      'atk_',
      'eleMas',
      'critRate_',
      'critDMG_',
    ]
    const mains: KqmMains = {
      sands: 'atk_',
      goblet: 'pyro_dmg_',
      circlet: 'critRate_',
    }
    for (const sets of [{}, { Instructor: 4 }] as KqmSets[]) {
      const prob = buildNonMonoProblem(subs, 'good')
      const an = analyzeKqmFormula(
        prob.dag!()!,
        prob.statsOf({}),
        allSubstatKeys.map((k) => kqmRollValue(k, 'good'))
      )
      expect(an.monotone).toBe(false)

      const quick = placeRolls(prob, sets, mains, MAIN_VALUES, true, false)
      const budgeted = placeRollsWithCutoff(
        prob,
        sets,
        mains,
        MAIN_VALUES,
        true,
        true,
        undefined,
        undefined,
        undefined,
        5
      )
      expect(budgeted).toBeDefined()
      expect(budgeted!.inexact).toBe(true)
      expect(budgeted!.layout).toBeDefined()
      expect(budgeted!.score.total).toBeGreaterThanOrEqual(
        quick.score.total - 1e-9
      )
      const fromLayout = kqmTierRolls(
        budgeted!.layout!,
        sets,
        budgeted!.mains,
        MAIN_VALUES,
        'good',
        new Set(subs)
      )
      const recomputed = scoreOf(
        prob,
        kqmStatValues(
          { sets, mains: budgeted!.mains, rolls: fromLayout, standard: 'good' },
          MAIN_VALUES
        )
      )
      expect(recomputed.total).toBeCloseTo(budgeted!.score.total, 6)
    }
  })

  it('keeps the best layout found before hitting the budget when it beats Quick', () => {
    // Non-monotone hp_ step forces fallback; delayed eleMas threshold (needs >= 8 rolls) is missed
    // by greedy Quick but reached early by DFS before a small budget expires
    const subs: SubstatKey[] = [
      'hp_',
      'atk_',
      'eleMas',
      'critRate_',
      'critDMG_',
    ]
    const source = makeSource(
      [
        `x1=${val('hp_')}`,
        `x2=${val('atk_')}`,
        `x3=${val('eleMas')}`,
        `x4=${val('critRate_')}`,
        `x5=${val('critDMG_')}`,
        'x6=(x1>=(0.15))?(0.5):(1)',
        'x7=(x3>=(150))?(4):(1)',
        'x8=x2+1',
        'x9=x4+0.1',
        'x10=Math.min(x9,1)',
        'x11=Math.max(x10,0)',
        'x12=x5+0.5',
        'x13=x11*x12',
        'x14=x13+1',
        'x15=x8*x14*x6*x7',
      ],
      ['x15']
    )
    const prob = kqmProblem({
      source,
      nTerms: 1,
      mins: [],
      scales: subs,
      standard: 'good',
    })
    const mains: KqmMains = {
      sands: 'atk_',
      goblet: 'pyro_dmg_',
      circlet: 'critRate_',
    }
    const quick = placeRolls(prob, {}, mains, MAIN_VALUES, true, false)
    const budgeted = placeRollsWithCutoff(
      prob,
      {},
      mains,
      MAIN_VALUES,
      true,
      true,
      undefined,
      undefined,
      undefined,
      1_000
    )
    expect(budgeted).toBeDefined()
    expect(budgeted!.inexact).toBe(true)
    expect(budgeted!.layout).toBeDefined()
    expect(budgeted!.score.total).toBeGreaterThan(quick.score.total * 2)
  })

  it('bounds a large genuinely non-monotone searchSet and marks it inexact', () => {
    const subs: SubstatKey[] = [
      'hp',
      'hp_',
      'atk',
      'atk_',
      'eleMas',
      'critRate_',
      'critDMG_',
    ]
    const prob = buildNonMonoProblem(subs, 'good')
    const mains: KqmMains[] = [
      { sands: 'atk_', goblet: 'pyro_dmg_', circlet: 'critRate_' },
      { sands: 'eleMas', goblet: 'pyro_dmg_', circlet: 'critDMG_' },
    ]
    const quick = searchSet(prob, {}, mains, MAIN_VALUES, undefined, false)!
    const t0 = performance.now()
    const exact = searchSet(prob, {}, mains, MAIN_VALUES, undefined, true)
    const elapsedMs = performance.now() - t0
    expect(exact).toBeDefined()
    expect(exact!.inexact).toBe(true)
    expect(exact!.layout).toBeDefined()
    expect(exact!.score.total).toBeGreaterThanOrEqual(quick.score.total - 1e-9)
    expect(elapsedMs).toBeLessThan(2_000)
  })
})
