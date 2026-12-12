import type { OptNode } from '@genshin-optimizer/gi/wr'
import { precomputeSource } from '@genshin-optimizer/gi/wr'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { kqmFormulaIR } from './formulaIR.js'
import { kqmProblem, scoreAt } from './problem.js'
import { placeRolls } from './rolls.js'
import { searchSet } from './search.js'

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
