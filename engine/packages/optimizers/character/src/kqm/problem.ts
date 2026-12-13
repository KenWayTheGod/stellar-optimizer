import { allSubstatKeys } from '@genshin-optimizer/gi/consts'
import type { KqmFormulaDag } from './analyze.js'
import { parseFormulaDag } from './analyze.js'
import type { KqmFormulaIR } from './formulaIR.js'
import { analysisDag, referenceSource } from './formulaIR.js'
import { splitFormulas } from './formulas.js'
import type { KqmStandard } from './standards.js'
import { kqmStandardOf } from './standards.js'
import type { KqmsSearch } from './wasmKqms.js'
import { wasmScore } from './wasmScore.js'
import type {
  MixedSearch,
  NonMonoSearch,
  SpillSearch,
  TierScreen,
  UniformSearch,
} from './wasmScreen.js'

/** A compiled problem as it is sent to a worker */
export interface KqmProblemSpec {
  id: string
  graph?: KqmFormulaIR
  /** Legacy and hand-written problems can still supply precomputeSource. */
  source?: string
  nTerms: number
  mins: number[]
  /** The stats the damage or a requirement reads */
  scales: string[]
  /** The artifact standard (absent: KQMS) */
  standard?: KqmStandard
}

/** The rotation's damage and a member's requirements as a function of its artifacts */
export interface KqmProblem {
  /** Team damage, and each requirement's value */
  run: (values: Record<string, number>) => { total: number; cons: number[] }
  /**
   * Every formula's value (the damage terms, then the requirements) in one array, the same one
   * each time: no garbage in the search's millions of calls
   */
  values: (values: Record<string, number>) => Float64Array
  /**
   * `values` from the stats as an array (`columns` order), the same one each time: what the
   * search's hot loop uses (stats read by name from an object cost several times the arithmetic)
   */
  valuesAt: (stats: Float64Array) => Float64Array
  scoreAt?: (stats: Float64Array) => KqmScore
  screenTier?: TierScreen
  kqms?: KqmsSearch
  uniformTier?: UniformSearch
  mixedTier?: MixedSearch
  nonMonoTier?: NonMonoSearch
  spillTier?: SpillSearch
  /** The stats the formulas read, in the order of `valuesAt`'s array */
  columns: readonly string[]
  /** A stat's place in that array (-1: nothing reads it) */
  columnOf: (key: string) => number
  /** These stats as such an array (absent ones 0, as the formulas read them) */
  statsOf: (values: Record<string, number>) => Float64Array
  nTerms: number
  mins: number[]
  scales: Set<string>
  /** The artifact standard */
  standard: KqmStandard
  /**
   * Lazy formula DAG for exact per-set dependency, monotonicity and dominance proofs.
   */
  dag?: () => KqmFormulaDag | undefined
}

/** `precompute`'s read of a stat (one artifact slot, no initial value), as KQM compiles it */
const STAT_READ = /\(b\[0\]\.values\["([^"]*)"\] \?\? 0\)/g
/**
 * `splitFormulas`' bit of each stat: a search's tries change the substats, one or a few at a
 * time; the other stats (main stats, sets) change all together, between its searches
 */
const SPLIT_BIT: Record<string, number> = Object.fromEntries(
  allSubstatKeys.map((k, i) => [k, 1 << i])
)
const OTHER_BIT = 1 << allSubstatKeys.length

/** The compiled formulas writing their values into one array (`o`), not a new one each call */
const intoOut = (source: string) =>
  source.replace(
    /return \[([^\]]*)\]\s*$/,
    (_, list: string) =>
      `${list
        .split(',')
        .map((name, i) => `o[${i}]=${name};`)
        .join('')}return o`
  )

/** Lazy formula DAG parser in its own closure so raw source is freed once parsed and `spec` is not retained. */
function lazyDag(
  rawSource: string,
  index: Map<string, number>,
  columns: readonly string[],
  nTerms: number
): () => KqmFormulaDag | undefined {
  let source: string | undefined = rawSource
  let parsed: KqmFormulaDag | null | undefined
  return () => {
    if (parsed === undefined) {
      parsed =
        parseFormulaDag(
          source!.replace(
            STAT_READ,
            (_, key: string) => `V[${index.get(key)}]`
          ),
          columns,
          nTerms
        ) ?? null
      source = undefined
    }
    return parsed ?? undefined
  }
}

type Evaluator = Pick<KqmProblem, 'valuesAt' | 'dag' | 'scoreAt'> & {
  values?: KqmProblem['values']
}

function javascriptFormulas(
  spec: Omit<KqmProblemSpec, 'id'>,
  inParts: boolean | 'auto',
  columns: string[],
  index: Map<string, number>
): Evaluator {
  const { graph, nTerms, mins } = spec
  const source = graph ? referenceSource(graph) : spec.source
  if (source === undefined) throw new Error('Missing KQM formulas')
  const out = new Float64Array(nTerms + mins.length)
  const arrayReads = source.replace(STAT_READ, (_, key: string) => {
    if (!index.has(key)) index.set(key, columns.push(key) - 1)
    return `V[${index.get(key)}]`
  })
  if (/\bb\[/.test(arrayReads)) {
    // Other read forms must still be evaluated by name.
    for (const key of spec.scales)
      if (!index.has(key)) index.set(key, columns.push(key) - 1)
    const compute = new Function('b', 'o', intoOut(source)) as (
      b: { values: Record<string, number> }[],
      o: Float64Array
    ) => Float64Array
    const arg = [{ values: {} as Record<string, number> }]
    const values: KqmProblem['values'] = (v) => {
      arg[0].values = v
      return compute(arg, out)
    }
    return {
      values,
      valuesAt: (stats) =>
        values(Object.fromEntries(columns.map((k, j) => [k, stats[j]]))),
    }
  }
  // Above ~64 KB V8 struggles to optimize a single function in search workers.
  const split =
    (inParts === 'auto' ? source.length > 64_000 : inParts) &&
    splitFormulas(
      arrayReads,
      columns.map((k) => SPLIT_BIT[k] ?? OTHER_BIT),
      out
    )
  const dag = graph ? undefined : lazyDag(source, index, columns, nTerms)
  if (split) return { valuesAt: split, dag }
  const compute = new Function('V', 'o', intoOut(arrayReads)) as (
    V: Float64Array,
    o: Float64Array
  ) => Float64Array
  return { valuesAt: (stats) => compute(stats, out), dag }
}

/** `inParts` controls the JS evaluator. Use 'auto' for repeated worker searches. */
export function kqmProblem(
  spec: Omit<KqmProblemSpec, 'id'>,
  inParts: boolean | 'auto' = false,
  backend: 'auto' | 'javascript' = 'auto'
): KqmProblem {
  const { nTerms, mins, graph } = spec
  const columns = graph?.columns ?? []
  const index = new Map(columns.map((key, i) => [key, i]))
  const standard = kqmStandardOf(spec.standard)
  const scales = new Set(spec.scales)
  const wasm =
    graph && backend === 'auto'
      ? wasmScore(graph, nTerms, mins, standard, scales)
      : undefined
  const evaluator: Evaluator =
    wasm ?? javascriptFormulas(spec, inParts, columns, index)
  const { valuesAt } = evaluator
  const statsOf = (
    v: Record<string, number>,
    into = new Float64Array(columns.length)
  ) => {
    for (let j = 0; j < columns.length; j++) into[j] = v[columns[j]] ?? 0
    return into
  }
  const scratch = new Float64Array(columns.length)
  const values = evaluator.values ?? ((v) => valuesAt(statsOf(v, scratch)))
  let dag = evaluator.dag
  if (graph) {
    let expanded: KqmFormulaDag | null | undefined
    dag = () => {
      if (expanded === undefined) expanded = analysisDag(graph, nTerms) ?? null
      return expanded ?? undefined
    }
  }
  return {
    run: (v) => {
      const o = values(v)
      let total = 0
      for (let i = 0; i < nTerms; i++) total += o[i] || 0
      return { total, cons: Array.from(o.subarray(nTerms)) }
    },
    values,
    valuesAt,
    ...(wasm && {
      scoreAt: wasm.scoreAt,
      screenTier: wasm.screenTier,
      kqms: wasm.kqms,
      uniformTier: wasm.uniformTier,
      mixedTier: wasm.mixedTier,
      nonMonoTier: wasm.nonMonoTier,
      spillTier: wasm.spillTier,
    }),
    columns,
    columnOf: (key) => index.get(key) ?? -1,
    statsOf: (v) => statsOf(v),
    nTerms,
    mins,
    scales,
    standard,
    ...(dag && { dag }),
  }
}

export interface KqmScore {
  total: number
  /** How far the requirements are from being met (0: met), relative */
  deficit: number
}

export const DEFICIT_TOL = 1e-9

/** Whether `a` is better than `b`: closer to the requirements, then more damage */
export const betterScore = (a: KqmScore, b: KqmScore) =>
  a.deficit < b.deficit - DEFICIT_TOL ||
  (a.deficit <= b.deficit + DEFICIT_TOL &&
    a.total > b.total + Math.abs(b.total) * 1e-12)

/** Best first (a stable order for ties) */
export const compareScores = (a: KqmScore, b: KqmScore) =>
  betterScore(a, b) ? -1 : betterScore(b, a) ? 1 : 0

export function scoreOf(
  problem: KqmProblem,
  values: Record<string, number>
): KqmScore {
  return scoreFrom(problem, problem.values(values))
}

/** `scoreOf` from the stats as an array (`problem.columns` order; see `KqmProblem.valuesAt`) */
export function scoreAt(problem: KqmProblem, stats: Float64Array): KqmScore {
  if (problem.scoreAt) return problem.scoreAt(stats)
  return scoreFrom(problem, problem.valuesAt(stats))
}

/** The score of the formulas' values: the damage terms' sum, and how far the requirements are */
function scoreFrom(problem: KqmProblem, o: Float64Array): KqmScore {
  const { nTerms, mins } = problem
  let total = 0
  for (let i = 0; i < nTerms; i++) total += o[i] || 0
  let deficit = 0
  for (let j = 0; j < mins.length; j++) {
    const v = o[nTerms + j]
    const min = mins[j]
    if (!(v >= min)) deficit += (min - (v || 0)) / Math.max(Math.abs(min), 1e-9)
  }
  return { total, deficit }
}
