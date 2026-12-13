import type { OptNode } from '@genshin-optimizer/gi/wr'
import { precomputeSource } from '@genshin-optimizer/gi/wr'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { buildMixedErFrontier } from './exactCrit.js'
import { solveKqmsExact } from './exactKqms.js'
import { solveSpillTierExact } from './exactShared.js'
import { solveTierExact } from './exactTier.js'
import { kqmFormulaIR } from './formulaIR.js'
import { kqmsAllocator, refineScreen, screenRolls } from './kqmsAllocator.js'
import { kqmProblem, scoreAt } from './problem.js'
import { placeRolls } from './rolls.js'
import { searchSet } from './search.js'
import { kqmTier } from './standards.js'

/** problem.js loaded anew with parseFormulaDag spied on (other files may have loaded it already) */
async function withSpiedParse() {
  vi.resetModules()
  vi.doMock('./analyze.js', async (importOriginal) => {
    const actual = await importOriginal<typeof import('./analyze.js')>()
    return { ...actual, parseFormulaDag: vi.fn(actual.parseFormulaDag) }
  })
  const { parseFormulaDag } = await import('./analyze.js')
  const problem = await import('./problem.js')
  vi.doUnmock('./analyze.js')
  return { ...problem, parse: vi.mocked(parseFormulaDag) }
}

const val = (k: string) => `(b[0].values["${k}"] ?? 0)`
const spec = {
  source: `const x0=0\n,x1=${val('atk_')}\n,x2=${val('critRate_')}\n,x3=x1*x2;\nreturn [x3,x1]`,
  nTerms: 1,
  mins: [0.5],
  scales: ['atk_', 'critRate_'],
}

describe('a KQM problem', () => {
  afterAll(() => vi.resetModules())

  const read = (key: string): OptNode => ({
    operation: 'read',
    type: 'number',
    path: ['artifact', key],
    operands: [],
  })

  const num = (value: number): OptNode => ({
    operation: 'const',
    type: 'number',
    value,
    operands: [],
  })

  it('matches KQMS screens, exact allocations and cutoffs with the same scorer', () => {
    const mains = {
      sands: 'atk_',
      goblet: 'pyro_dmg_',
      circlet: 'critRate_',
    } as const
    const values = {
      atk_: 0.466,
      critRate_: 0.311,
      fourStarSets: ['Instructor'],
    }
    for (const monotone of [true, false]) {
      const graph = kqmFormulaIR([
        { operation: 'mul', operands: [read('critRate_'), read('critDMG_')] },
        monotone
          ? read('atk_')
          : {
              operation: 'threshold',
              operands: [read('hp_'), num(0.15), num(0.5), num(1)],
            },
        read('enerRech_'),
      ])
      const problem = kqmProblem({
        graph,
        scales: graph.columns,
        nTerms: 2,
        mins: [0.31],
        standard: 'kqms',
      })
      const js = { ...problem, kqms: undefined }
      const exact = vi.spyOn(problem.kqms!, 'exact')
      expect(problem.uniformTier).toBeUndefined()
      for (const sets of [{}, { Instructor: 2 }, { Instructor: 4 }]) {
        const plan = kqmsAllocator(problem, sets, values)(mains)
        const ref = kqmsAllocator(js, sets, values)(mains)
        const warm = screenRolls(plan)
        const expected = screenRolls(ref)
        expect(warm.counts).toEqual(expected.counts)
        expect(warm.stats).toEqual(expected.stats)
        expect(warm.score).toEqual(expected.score)
        const best = solveKqmsExact(ref, sets, values, undefined, expected)!
        expect(solveKqmsExact(plan, sets, values, undefined, warm)).toEqual(
          best
        )
        expect(exact.mock.calls.at(-1)?.[4]).toBe(monotone)
        expect(warm.counts).toEqual(expected.counts)
        expect(warm.stats).toEqual(expected.stats)
        expect(refineScreen(screenRolls(plan))).toEqual(
          refineScreen(screenRolls(ref))
        )
        const weak = { total: 0, deficit: 1 }
        expect(solveKqmsExact(plan, sets, values, weak)).toEqual(best)
        for (const cutoff of [best.score, { total: 1e20, deficit: 0 }])
          expect(solveKqmsExact(plan, sets, values, cutoff)).toEqual(
            solveKqmsExact(ref, sets, values, cutoff)
          )
      }
    }
  })

  it('beats a screened KQMS cutoff beyond the two-roll refinement neighborhood', () => {
    const graph = kqmFormulaIR([
      {
        operation: 'max',
        operands: [
          num(0.12),
          { operation: 'mul', operands: [read('critRate_'), read('critDMG_')] },
        ],
      },
      { operation: 'mul', operands: [num(0.05), read('atk_')] },
      { operation: 'mul', operands: [num(0.05), read('hp_')] },
    ])
    const problem = kqmProblem({
      graph,
      scales: graph.columns,
      nTerms: 3,
      mins: [],
      standard: 'kqms',
    })
    const mains = {
      sands: 'enerRech_',
      goblet: 'pyro_dmg_',
      circlet: 'heal_',
    } as const
    const plan = kqmsAllocator(problem, {}, {})(mains)
    const warm = screenRolls(plan)
    expect(refineScreen(screenRolls(plan))).toEqual(warm.score)
    const expected = solveKqmsExact(
      { ...plan, problem: { ...problem, kqms: undefined } },
      {},
      {},
      warm.score
    )!
    expect(expected.score.total).toBeGreaterThan(warm.score.total)
    expect(solveKqmsExact(plan, {}, {}, warm.score, warm)).toEqual(expected)
  })

  it('screens sets on one scorer with the same greedy score as JS placement', () => {
    const graph = kqmFormulaIR([
      { operation: 'mul', operands: [read('critRate_'), read('critDMG_')] },
      read('atk_'),
      read('Instructor'),
      read('enerRech_'),
    ])
    const input = {
      graph,
      scales: graph.columns,
      nTerms: 3,
      mins: [0.31],
      standard: 'good' as const,
    }
    const wasm = kqmProblem(input)
    const js = kqmProblem(input, false, 'javascript')
    const mains = {
      sands: 'atk_',
      goblet: 'pyro_dmg_',
      circlet: 'critRate_',
    } as const
    const values = {
      fourStarSets: ['Instructor'],
      atk_: 0.466,
      critRate_: 0.311,
    }
    expect(js.screenTier).toBeUndefined()
    for (const sets of [{}, { Instructor: 2 }, {}]) {
      expect(wasm.screenTier?.(sets, mains, values)).toEqual(
        placeRolls(js, sets, mains, values, false).score
      )
      expect(wasm.run({ atk_: 1 })).toEqual(js.run({ atk_: 1 }))
    }
    const top = kqmProblem({ ...input, standard: 'top' })
    expect(top.screenTier?.({}, mains, values)).toBeUndefined()
  })

  it('matches the exact JS tier layout on the shared Wasm scorer', () => {
    const graph = kqmFormulaIR([
      { operation: 'mul', operands: [read('critRate_'), read('critDMG_')] },
      read('critRate_'),
      read('atk_'),
      read('eleMas'),
      read('enerRech_'),
    ])
    const problem = kqmProblem({
      graph,
      scales: graph.columns,
      nTerms: 4,
      mins: [0.31],
      standard: 'great',
    })
    const mains = [
      { sands: 'atk_', goblet: 'pyro_dmg_', circlet: 'critRate_' },
    ] as const
    const values = { atk_: 0.466, critRate_: 0.311 }
    const reference = searchSet(
      { ...problem, uniformTier: undefined },
      {},
      mains,
      values,
      1,
      true
    )
    const kernel = vi.spyOn(problem, 'uniformTier')
    expect(searchSet(problem, {}, mains, values, 1, true)).toEqual(reference)
    expect(reference?.layout).toBeDefined()
    expect(kernel).toHaveBeenCalledOnce()

    const referenceProblem = { ...problem, mixedTier: undefined }
    const mixed = problem.mixedTier!
    const traversal = vi.spyOn(mixed, 'search')
    const frontier = vi.spyOn(mixed, 'frontier')
    const mixedValues = { ...values, fourStarSets: ['Instructor'] }
    for (const Instructor of [2, 4]) {
      const sets = { Instructor }
      const expected = searchSet(
        referenceProblem,
        sets,
        mains,
        mixedValues,
        1,
        true
      )
      expect(expected?.layout).toBeDefined()
      traversal.mockClear()
      frontier.mockClear()
      expect(searchSet(problem, sets, mains, mixedValues, 1, true)).toEqual(
        expected
      )
      expect(traversal).toHaveBeenCalled()
      expect(frontier).toHaveBeenCalled()
      expect(frontier.mock.results[0].value?.length).toBeGreaterThan(1)
      for (const [i, args] of frontier.mock.calls.entries())
        expect(frontier.mock.results[i].value).toEqual(
          buildMixedErFrontier(referenceProblem, ...args)
        )
    }
  })

  it('matches non-monotone JS traversal and propagates budget exhaustion', () => {
    const graph = kqmFormulaIR([
      {
        operation: 'threshold',
        operands: [read('hp_'), num(0.15), num(0.5), num(1)],
      },
      { operation: 'mul', operands: [read('critRate_'), read('critDMG_')] },
      read('enerRech_'),
    ])
    const mains = {
      sands: 'atk_',
      goblet: 'pyro_dmg_',
      circlet: 'critRate_',
    } as const
    const values = { critRate_: 0.311, fourStarSets: ['Instructor'] }
    for (const standard of [
      'casual',
      { rolls: 12, limits: { atk: { min: 1, max: 2 }, critDMG_: { max: 4 } } },
    ] as const) {
      const problem = kqmProblem({
        graph,
        scales: graph.columns,
        nTerms: 2,
        mins: [0.26],
        standard,
      })
      const js = { ...problem, nonMonoTier: undefined }
      const kernel = vi.fn(problem.nonMonoTier!)
      problem.nonMonoTier = kernel
      for (const sets of [{}, { Instructor: 2 }]) {
        for (const budget of [0, 251, 1_000_000]) {
          const run = (p: typeof problem) => {
            const stopped = vi.fn()
            const result = solveTierExact(
              p,
              sets,
              mains,
              values,
              kqmTier(standard)!,
              () => undefined,
              undefined,
              undefined,
              stopped,
              budget
            )
            return { result, stops: stopped.mock.calls.length }
          }
          const expected = run(js)
          expect(run(problem)).toEqual(expected)
          expect(kernel).toHaveBeenCalledOnce()
          expect(kernel.mock.results[0].value).toBeDefined()
          kernel.mockClear()
          expect(expected.stops).toBe(+(budget < 1_000_000))
          if (budget === 1_000_000)
            expect(expected.result?.layout).toBeDefined()
        }
      }
    }
  })

  it('matches JS spill layouts, including mixed pieces, limits and budget cutoffs', () => {
    const graph = kqmFormulaIR([
      { operation: 'mul', operands: [read('critRate_'), read('critDMG_')] },
      ...['atk', 'atk_', 'hp', 'hp_', 'def_', 'eleMas', 'enerRech_'].map(read),
    ])
    const mains = {
      sands: 'atk_',
      goblet: 'pyro_dmg_',
      circlet: 'critRate_',
    } as const
    const values = {
      atk_: 0.466,
      critRate_: 0.311,
      fourStarSets: ['Instructor'],
    }
    for (const standard of [
      'casual',
      { rolls: 10, limits: { hp: { max: 0 }, atk_: { max: 2 } } },
    ] as const) {
      const problem = kqmProblem({
        graph,
        scales: graph.columns,
        nTerms: 7,
        mins: [0.31],
        standard,
      })
      const js = { ...problem, spillTier: undefined }
      const kernel = vi.fn(problem.spillTier!)
      problem.spillTier = kernel
      const args = [
        { Instructor: 2 },
        mains,
        values,
        kqmTier(standard)!,
        () => undefined,
      ] as const
      const expected = solveTierExact(js, ...args)
      expect(expected?.layout).toBeDefined()
      expect(solveTierExact(problem, ...args)).toEqual(expected)
      expect(kernel).toHaveBeenCalledOnce()
      expect(Array.isArray(kernel.mock.results[0].value)).toBe(true)
      const [specs, base, , steps, wanted, , limits] = kernel.mock.calls[0]
      // Count the root and each piece, including nodes rejected by limits.
      for (const budget of [5, 6, 123]) {
        const run = (p: typeof problem) =>
          solveSpillTierExact(
            p,
            specs,
            base,
            steps,
            wanted,
            undefined,
            undefined,
            limits,
            undefined,
            budget
          )
        expect(run(problem)).toEqual(run(js))
      }
    }
  })

  it('matches the original JS outputs, score and analysis across Wasm branches', () => {
    const x = read('atk_')
    const set = read('set')
    const two: OptNode = {
      operation: 'const',
      type: 'number',
      value: 2,
      operands: [],
    }
    const fraction: OptNode = { operation: 'sum_frac', operands: [x, set] }
    const res: OptNode = { operation: 'res', operands: [x] }
    const formulas: OptNode[] = [
      { operation: 'threshold', operands: [set, two, res, fraction] },
      { operation: 'mul', operands: [two, res, fraction] },
      { operation: 'add', operands: [two, res, x, res] },
      { operation: 'min', operands: [x, set] },
      { operation: 'max', operands: [x, set] },
      two,
      fraction,
      x,
    ]
    const graph = structuredClone(kqmFormulaIR(formulas))
    const common = { nTerms: 6, mins: [0.5, 0], scales: graph.columns }
    const source = precomputeSource(formulas, {}, (r) => r.path[1], 1)
    const original = kqmProblem({ ...common, source })
    const wasm = kqmProblem({ ...common, graph })
    const js = kqmProblem({ ...common, graph }, true, 'javascript')
    expect(wasm.scoreAt).toBeDefined()
    expect(js.scoreAt).toBeUndefined()
    expect(wasm.dag?.()).toEqual(original.dag?.())
    for (const [atk_, set] of [
      [-0.5, 2],
      [-0, 0],
      [0.749, 1],
      [0.75, 2],
      [Number.NaN, 4],
      [Number.POSITIVE_INFINITY, 1],
    ]) {
      const stats = original.statsOf({ atk_, set })
      for (const problem of [wasm, js]) {
        expect(problem.valuesAt(stats)).toEqual(original.valuesAt(stats))
        expect(scoreAt(problem, stats)).toEqual(scoreAt(original, stats))
      }
    }
  })

  it('parses its formula DAG only when an exact search asks for it, once', async () => {
    const { kqmProblem, scoreOf, parse } = await withSpiedParse()
    for (const inParts of [false, true]) {
      // (the page spreads each compiled problem into its own, and scores it)
      const problem = { ...kqmProblem(spec, inParts), spec }
      expect(scoreOf(problem, { atk_: 1, critRate_: 0.5 }).total).toBe(0.5)
      expect(parse).not.toHaveBeenCalled()
      const dag = problem.dag?.()
      expect(dag?.nTerms).toBe(1)
      expect(dag?.columns).toEqual(['atk_', 'critRate_'])
      expect(problem.dag?.()).toBe(dag)
      expect(parse).toHaveBeenCalledTimes(1)
      parse.mockClear()
    }
  })

  it('has no DAG for formulas that read stats by name', () => {
    const problem = kqmProblem({
      ...spec,
      source: `const x0=0\n,x1=b[0].values["atk_"];\nreturn [x1,x1]`,
    })
    expect(problem.dag?.()).toBeUndefined()
  })
})
