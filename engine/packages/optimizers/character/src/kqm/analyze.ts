import type { SubstatKey } from '@genshin-optimizer/gi/consts'
import { allSubstatKeys } from '@genshin-optimizer/gi/consts'
import { addLinTerm, createCanonicalizer, finalizeLin } from './analyzeCanon.js'
import type { DagArg, DagStmt, FoldedNode } from './analyzeConvex.js'
import { createDominanceProver, resolveConvexAdd } from './analyzeConvex.js'

const START = 'const x0=0'
const RETURN = /;\nreturn \[([^\]]*)\]\s*$/

const SUBSTAT_BIT: Partial<Record<string, number>> = Object.fromEntries(
  allSubstatKeys.map((k, i) => [k, 1 << i])
)
const CR_IDX = allSubstatKeys.indexOf('critRate_')
const CD_IDX = allSubstatKeys.indexOf('critDMG_')
const CR_BIT = 1 << CR_IDX
const CD_BIT = 1 << CD_IDX

type Arg = DagArg
type Stmt = DagStmt
type Folded = FoldedNode

export interface KqmFormulaDag {
  stmts: Stmt[]
  outputs: Arg[]
  nTerms: number
  columns: readonly string[]
  colSubBit: Int32Array
}

function parseArg(token: string, index: Map<string, number>): Arg | undefined {
  if (token.startsWith('(') && token.endsWith(')')) {
    const n = Number(token.slice(1, -1))
    return Number.isFinite(n) ? { kind: 'const', value: n } : undefined
  }
  const id = index.get(token)
  if (id !== undefined) return { kind: 'ref', id }
  const n = Number(token)
  return Number.isFinite(n) ? { kind: 'const', value: n } : undefined
}

function splitTopLevel(raw: string, sep: string): string[] {
  const parts: string[] = []
  let depth = 0
  let start = 0
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    if (ch === '(') depth++
    else if (ch === ')') depth--
    else if (ch === sep && depth === 0) {
      parts.push(raw.slice(start, i))
      start = i + 1
    }
  }
  parts.push(raw.slice(start))
  return parts
}

function parseArgList(
  raw: string,
  sep: string,
  index: Map<string, number>
): Arg[] | undefined {
  const parts = splitTopLevel(raw, sep)
  const out: Arg[] = []
  for (const p of parts) {
    const a = parseArg(p, index)
    if (!a) return undefined
    out.push(a)
  }
  return out
}

/** Parses `precomputeSource` (already rewritten with `V[j]`) into a compact DAG for exact analysis. */
export function parseFormulaDag(
  arrayReads: string,
  columns: readonly string[],
  nTerms: number
): KqmFormulaDag | undefined {
  const at = arrayReads.indexOf(START)
  const end = RETURN.exec(arrayReads)
  if (at < 0 || !end || end.index < at) return undefined
  const stmts: Stmt[] = []
  const index = new Map<string, number>()

  for (const line of arrayReads
    .slice(at + START.length, end.index)
    .split('\n')) {
    if (!line) continue
    const m = /^,(x\d+)=(.+)$/.exec(line)
    if (!m || index.has(m[1])) return undefined
    const [, name, expr] = m
    let stmt: Stmt | undefined

    const readMatch = /^V\[(\d+)\]$/.exec(expr)
    if (readMatch) {
      stmt = { op: 'read', col: Number(readMatch[1]) }
    } else if (expr.startsWith('Math.min(') && expr.endsWith(')')) {
      const args = parseArgList(expr.slice(9, -1), ',', index)
      if (!args) return undefined
      stmt = { op: 'min', args }
    } else if (expr.startsWith('Math.max(') && expr.endsWith(')')) {
      const args = parseArgList(expr.slice(9, -1), ',', index)
      if (!args) return undefined
      stmt = { op: 'max', args }
    } else if (expr.startsWith('res(') && expr.endsWith(')')) {
      const arg = parseArg(expr.slice(4, -1), index)
      if (!arg) return undefined
      stmt = { op: 'res', arg }
    } else if (
      expr.startsWith('(') &&
      expr.includes('>=') &&
      expr.includes(')?')
    ) {
      const qIdx = expr.indexOf(')?')
      const cond = expr.slice(1, qIdx)
      const geIdx = cond.indexOf('>=')
      const rest = expr.slice(qIdx + 2)
      const colonIdx = rest.indexOf(':')
      if (geIdx < 0 || colonIdx < 0) return undefined
      const val = parseArg(cond.slice(0, geIdx), index)
      const thr = parseArg(cond.slice(geIdx + 2), index)
      const pass = parseArg(rest.slice(0, colonIdx), index)
      const fail = parseArg(rest.slice(colonIdx + 1), index)
      if (!val || !thr || !pass || !fail) return undefined
      stmt = { op: 'threshold', val, thr, pass, fail }
    } else if (expr.includes('/(') && expr.endsWith(')')) {
      const slash = expr.indexOf('/(')
      const aStr = expr.slice(0, slash)
      const inner = expr.slice(slash + 2, -1)
      if (!inner.startsWith(`${aStr}+`)) return undefined
      const bStr = inner.slice(aStr.length + 1)
      const a = parseArg(aStr, index)
      const b = parseArg(bStr, index)
      if (!a || !b) return undefined
      stmt = { op: 'sum_frac', a, b }
    } else if (expr.includes('*')) {
      const args = parseArgList(expr, '*', index)
      if (!args) return undefined
      stmt = { op: 'mul', args }
    } else if (expr.includes('+')) {
      const args = parseArgList(expr, '+', index)
      if (!args) return undefined
      stmt = { op: 'add', args }
    } else {
      const a = parseArg(expr, index)
      if (!a) return undefined
      stmt = { op: 'add', args: [a] }
    }

    index.set(name, stmts.length)
    stmts.push(stmt)
  }

  const outputs = parseArgList(end[1], ',', index)
  if (!outputs || outputs.length < nTerms) return undefined
  return formulaDag(stmts, outputs, columns, nTerms)
}

export function formulaDag(
  stmts: Stmt[],
  outputs: Arg[],
  columns: readonly string[],
  nTerms: number
): KqmFormulaDag {
  const colSubBit = new Int32Array(columns.length)
  for (let j = 0; j < columns.length; j++)
    colSubBit[j] = SUBSTAT_BIT[columns[j]] ?? 0
  return { stmts, outputs, nTerms, columns, colSubBit }
}

function evalRes(r: number): number {
  if (r < 0) return 1 - r / 2
  if (r >= 0.75) return 1 / (r * 4 + 1)
  return 1 - r
}

export interface KqmFormulaAnalysis {
  /** Bitmask (in `allSubstatKeys` order) of substats affecting any damage term. */
  damageMask: number
  /** Bitmask (in `allSubstatKeys` order) of substats affecting any constraint. */
  constraintMask: number
  /** Bitmask of substats NOT proven monotone non-decreasing across all outputs (`0` = all monotone). */
  nonMonoMask: number
  /** True iff every substat is proven monotone non-decreasing across all outputs. */
  monotone: boolean
  /** Proven strict dominance: flat key -> percent key that strictly dominates it per roll. */
  flatDominatedBy: Partial<Record<SubstatKey, SubstatKey>>
  /** True iff fixing all non-crit stats leaves total damage proven concave in `critRate_`. */
  critConcave: boolean
}

const FLAT_PAIRS: readonly [SubstatKey, SubstatKey][] = [
  ['atk', 'atk_'],
  ['hp', 'hp_'],
  ['def', 'def_'],
]

const rangeOf = (f: Folded): [number, number] =>
  f.kind === 'const' ? [f.value, f.value] : [f.lo, f.hi]

const analysisCache = new WeakMap<
  KqmFormulaDag,
  Map<string, KqmFormulaAnalysis>
>()

/**
 * Constant-folds all non-substat columns (`baseStats` for fixed sets/main-stats, with substats
 * kept symbolic over `[baseStats[col], +inf)`) and proves exact structural properties.
 *
 * When every substat base value is non-negative, caches the analysis proven over `[0, +inf)` per
 * `(dag, non-substat base values, rollValue)`: any monotonicity / dominance property proven over
 * `[0, +inf)` holds identically over every tighter `[baseStats[col], +inf)`.
 */
export function analyzeKqmFormula(
  dag: KqmFormulaDag,
  baseStats: Float64Array,
  rollValue: readonly number[]
): KqmFormulaAnalysis {
  const { colSubBit } = dag
  let allSubNonNeg = true
  for (let j = 0; j < colSubBit.length; j++) {
    if (colSubBit[j] && baseStats[j] < 0) {
      allSubNonNeg = false
      break
    }
  }
  if (allSubNonNeg) {
    let byNonSub = analysisCache.get(dag)
    if (!byNonSub) {
      byNonSub = new Map()
      analysisCache.set(dag, byNonSub)
    }
    const parts: number[] = []
    for (let j = 0; j < colSubBit.length; j++)
      if (!colSubBit[j]) parts.push(baseStats[j])
    for (let i = 0; i < rollValue.length; i++) parts.push(rollValue[i])
    const key = parts.join(',')
    let cached = byNonSub.get(key)
    if (!cached) {
      const zeroSubBase = new Float64Array(baseStats.length)
      for (let j = 0; j < colSubBit.length; j++)
        if (!colSubBit[j]) zeroSubBase[j] = baseStats[j]
      cached = analyzeKqmFormulaCore(dag, zeroSubBase, rollValue)
      if (byNonSub.size >= 64) byNonSub.clear()
      byNonSub.set(key, cached)
    }
    if (cached.monotone) return cached
  }
  return analyzeKqmFormulaCore(dag, baseStats, rollValue)
}

function analyzeKqmFormulaCore(
  dag: KqmFormulaDag,
  baseStats: Float64Array,
  rollValue: readonly number[]
): KqmFormulaAnalysis {
  const { stmts, outputs, nTerms, colSubBit } = dag
  const n = stmts.length
  const folded: Folded[] = new Array(n)
  const subIdxOfCol = new Int32Array(colSubBit.length).fill(-1)
  for (let j = 0; j < colSubBit.length; j++) {
    const bit = colSubBit[j]
    if (bit) subIdxOfCol[j] = Math.clz32(bit) ^ 31
  }
  const subMin = new Float64Array(allSubstatKeys.length)
  for (let j = 0; j < colSubBit.length; j++) {
    const s = subIdxOfCol[j]
    if (s >= 0) subMin[s] = baseStats[j]
  }

  const getArg = (arg: Arg): Folded =>
    arg.kind === 'const' ? { kind: 'const', value: arg.value } : folded[arg.id]

  const isConst = (f: Folded): f is { kind: 'const'; value: number } =>
    f.kind === 'const'

  const liveDeps: number[][] = new Array(n)
  const boundaryLinByStmt: number[][] = new Array(n)
  const directNonLinMaskByStmt = new Int32Array(n)
  const canon = createCanonicalizer(n, folded)
  const dominanceProver = createDominanceProver(stmts, folded, subMin, canon.id)

  const recordConsumed = (owner: number, arg: Arg, deps: number[]) => {
    if (arg.kind !== 'ref') return
    deps.push(arg.id)
    const f = folded[arg.id]
    if (f.kind === 'lin') {
      if (f.terms.size === 1) {
        const [[k, w]] = f.terms
        if (k < 0 && w === 1 && f.c === 0) {
          directNonLinMaskByStmt[owner] |= 1 << (-k - 1)
          return
        }
      }
      ;(boundaryLinByStmt[owner] ??= []).push(arg.id)
    }
  }

  const critKindOf = (
    f: Folded
  ): 'none' | 'crLin' | 'cdLin' | 'crClamp' | 'critFactor' | 'bad' => {
    if (f.kind === 'const') return 'none'
    const cm = f.mask & (CR_BIT | CD_BIT)
    if (!cm) return 'none'
    if (f.kind === 'op') return f.critKind
    if (f.nonMonoMask & (CR_BIT | CD_BIT)) return 'bad'
    if (cm === CR_BIT) {
      let ok = f.lo >= -1e-12
      for (const [k, w] of f.terms) {
        if (k < 0) {
          if (-k - 1 === CR_IDX && w > 0) continue
          if ((1 << (-k - 1)) & CR_BIT) ok = false
        } else {
          const child = folded[k]
          if (child.kind !== 'const' && child.mask & CR_BIT) ok = false
        }
      }
      return ok ? 'crLin' : 'bad'
    }
    if (cm === CD_BIT) {
      let ok = f.lo >= -1e-12
      for (const [k, w] of f.terms) {
        if (k < 0) {
          if (-k - 1 === CD_IDX && w > 0) continue
          if ((1 << (-k - 1)) & CD_BIT) ok = false
        } else {
          const child = folded[k]
          if (child.kind !== 'const' && child.mask & CD_BIT) ok = false
        }
      }
      return ok ? 'cdLin' : 'bad'
    }
    for (const [k, w] of f.terms) {
      if (k < 0) return 'bad'
      const child = folded[k]
      if (child.kind === 'const') continue
      if (child.mask & (CR_BIT | CD_BIT)) {
        if (w < 0 || child.kind !== 'op' || child.critKind !== 'critFactor')
          return 'bad'
      }
    }
    return 'critFactor'
  }

  for (let i = 0; i < n; i++) {
    const s = stmts[i]
    switch (s.op) {
      case 'read': {
        const subIdx = subIdxOfCol[s.col]
        if (subIdx >= 0) {
          const terms = new Map<number, number>([[-(subIdx + 1), 1]])
          folded[i] = {
            kind: 'lin',
            c: 0,
            terms,
            mask: 1 << subIdx,
            nonMonoMask: 0,
            lo: subMin[subIdx],
            hi: Number.POSITIVE_INFINITY,
          }
          canon.internLin(i, 0, terms)
        } else {
          folded[i] = { kind: 'const', value: baseStats[s.col] }
        }
        break
      }
      case 'add': {
        let c = 0
        const terms = new Map<number, number>()
        for (const a of s.args) {
          const f = getArg(a)
          if (f.kind === 'const') c += f.value
          else if (f.kind === 'lin') {
            c += f.c
            for (const [k, w] of f.terms) addLinTerm(terms, k, w)
          } else if (a.kind === 'ref') {
            addLinTerm(terms, canon.id[a.id], 1)
          }
        }
        const convex = resolveConvexAdd(
          c,
          terms,
          stmts,
          folded,
          subMin,
          dominanceProver,
          canon.id
        )
        if (convex) {
          folded[i] = convex.node
          liveDeps[i] = convex.deps
          directNonLinMaskByStmt[i] |= convex.directNonLinMask
          canon.internConvexAdd(i, c, terms)
          break
        }
        const lin = finalizeLin(c, terms, folded, subMin)
        folded[i] = lin
        if (lin.kind === 'lin') {
          const deps: number[] = []
          for (const k of lin.terms.keys()) if (k >= 0) deps.push(k)
          liveDeps[i] = deps
          canon.internLin(i, lin.c, lin.terms)
        }
        break
      }
      case 'mul': {
        let constFactor = 1
        const dynArgs: Arg[] = []
        for (const a of s.args) {
          const f = getArg(a)
          if (f.kind === 'const') constFactor *= f.value
          else dynArgs.push(a)
        }
        if (constFactor === 0 || dynArgs.length === 0) {
          folded[i] = {
            kind: 'const',
            value: dynArgs.length === 0 ? constFactor : 0,
          }
          break
        }
        if (dynArgs.length === 1) {
          const a = dynArgs[0]
          const f = getArg(a)
          if (f.kind === 'lin') {
            const terms = new Map<number, number>()
            for (const [k, w] of f.terms) addLinTerm(terms, k, w * constFactor)
            const lin = finalizeLin(f.c * constFactor, terms, folded, subMin)
            folded[i] = lin
            if (lin.kind === 'lin') {
              const deps: number[] = []
              for (const k of lin.terms.keys()) if (k >= 0) deps.push(k)
              liveDeps[i] = deps
              canon.internLin(i, lin.c, lin.terms)
            }
            break
          }
          if (a.kind === 'ref') {
            const cid = canon.id[a.id]
            const terms = new Map<number, number>([[cid, constFactor]])
            const lin = finalizeLin(0, terms, folded, subMin)
            folded[i] = lin
            liveDeps[i] = [cid]
            if (lin.kind === 'lin') canon.internLin(i, lin.c, lin.terms)
            break
          }
        }
        let mask = 0
        let nonMonoMask = 0
        let allNonNeg = constFactor >= 0
        let lo = constFactor
        let hi = constFactor
        let crCount = 0
        let cdCount = 0
        let cfCount = 0
        let critBad = constFactor < 0
        const deps: number[] = []
        for (const a of dynArgs) {
          recordConsumed(i, a, deps)
          const f = getArg(a)
          if (f.kind === 'const') continue
          mask |= f.mask
          nonMonoMask |= f.nonMonoMask
          if (f.lo < -1e-12) {
            allNonNeg = false
          } else if (allNonNeg) {
            lo *= Math.max(0, f.lo)
            hi =
              hi === 0 || f.hi === 0
                ? 0
                : hi === Number.POSITIVE_INFINITY ||
                    f.hi === Number.POSITIVE_INFINITY
                  ? Number.POSITIVE_INFINITY
                  : hi * f.hi
          }
          const ck = critKindOf(f)
          if (ck === 'crClamp' || ck === 'crLin') crCount++
          else if (ck === 'cdLin') cdCount++
          else if (ck === 'critFactor') cfCount++
          else if (ck === 'bad') critBad = true
        }
        if (!allNonNeg) {
          nonMonoMask = mask
          lo = Number.NEGATIVE_INFINITY
          hi = Number.POSITIVE_INFINITY
          critBad = true
        }
        let critKind: 'none' | 'crClamp' | 'critFactor' | 'bad' = 'none'
        if (mask & (CR_BIT | CD_BIT)) {
          if (critBad) critKind = 'bad'
          else if (crCount === 1 && cdCount === 1 && cfCount === 0)
            critKind = 'critFactor'
          else if (cfCount === 1 && crCount === 0 && cdCount === 0)
            critKind = 'critFactor'
          else critKind = 'bad'
        }
        liveDeps[i] = deps
        folded[i] = { kind: 'op', mask, nonMonoMask, lo, hi, critKind }
        canon.internMul(i, constFactor, dynArgs)
        break
      }
      case 'min':
      case 'max': {
        const isMin = s.op === 'min'
        let constAcc = isMin
          ? Number.POSITIVE_INFINITY
          : Number.NEGATIVE_INFINITY
        let hasConst = false
        const dynArgs: Arg[] = []
        for (const a of s.args) {
          const f = getArg(a)
          if (f.kind === 'const') {
            hasConst = true
            constAcc = isMin
              ? Math.min(constAcc, f.value)
              : Math.max(constAcc, f.value)
          } else dynArgs.push(a)
        }
        if (dynArgs.length === 0) {
          folded[i] = { kind: 'const', value: constAcc }
          break
        }
        let mask = 0
        let nonMonoMask = 0
        let lo = hasConst
          ? constAcc
          : isMin
            ? Number.POSITIVE_INFINITY
            : Number.NEGATIVE_INFINITY
        let hi = hasConst
          ? constAcc
          : isMin
            ? Number.POSITIVE_INFINITY
            : Number.NEGATIVE_INFINITY
        const deps: number[] = []
        for (const a of dynArgs) {
          recordConsumed(i, a, deps)
          const f = getArg(a)
          if (f.kind === 'const') continue
          mask |= f.mask
          nonMonoMask |= f.nonMonoMask
          lo = isMin ? Math.min(lo, f.lo) : Math.max(lo, f.lo)
          hi = isMin ? Math.min(hi, f.hi) : Math.max(hi, f.hi)
        }
        let critKind: 'none' | 'crClamp' | 'critFactor' | 'bad' = 'none'
        if (mask & (CR_BIT | CD_BIT)) {
          if (
            dynArgs.length === 1 &&
            hasConst &&
            ((isMin &&
              constAcc >= 0 &&
              critKindOf(getArg(dynArgs[0])) === 'crLin') ||
              (!isMin &&
                constAcc === 0 &&
                (critKindOf(getArg(dynArgs[0])) === 'crClamp' ||
                  critKindOf(getArg(dynArgs[0])) === 'crLin')))
          )
            critKind = 'crClamp'
          else critKind = 'bad'
        }
        liveDeps[i] = deps
        folded[i] = { kind: 'op', mask, nonMonoMask, lo, hi, critKind }
        canon.internMinMax(i, s.op, hasConst, constAcc, dynArgs)
        break
      }
      case 'threshold': {
        const val = getArg(s.val)
        const thr = getArg(s.thr)
        if (isConst(val) && isConst(thr)) {
          const chosen = val.value >= thr.value ? s.pass : s.fail
          folded[i] = getArg(chosen)
          if (chosen.kind === 'ref') {
            liveDeps[i] = [chosen.id]
            canon.alias(i, chosen.id)
          }
          break
        }
        const pass = getArg(s.pass)
        const fail = getArg(s.fail)
        const deps: number[] = []
        recordConsumed(i, s.val, deps)
        recordConsumed(i, s.thr, deps)
        recordConsumed(i, s.pass, deps)
        recordConsumed(i, s.fail, deps)
        const mask =
          (val.kind === 'const' ? 0 : val.mask) |
          (thr.kind === 'const' ? 0 : thr.mask) |
          (pass.kind === 'const' ? 0 : pass.mask) |
          (fail.kind === 'const' ? 0 : fail.mask)
        const [passLo, passHi] = rangeOf(pass)
        const [failLo, failHi] = rangeOf(fail)
        const nonMonoMask =
          isConst(thr) && passLo >= failHi
            ? (val.kind === 'const' ? 0 : val.nonMonoMask) |
              (pass.kind === 'const' ? 0 : pass.nonMonoMask) |
              (fail.kind === 'const' ? 0 : fail.nonMonoMask)
            : mask
        liveDeps[i] = deps
        folded[i] = {
          kind: 'op',
          mask,
          nonMonoMask,
          lo: Math.min(passLo, failLo),
          hi: Math.max(passHi, failHi),
          critKind: mask & (CR_BIT | CD_BIT) ? 'bad' : 'none',
        }
        canon.internOp(i, s)
        break
      }
      case 'res': {
        const a = getArg(s.arg)
        if (isConst(a)) {
          folded[i] = { kind: 'const', value: evalRes(a.value) }
          break
        }
        const deps: number[] = []
        recordConsumed(i, s.arg, deps)
        liveDeps[i] = deps
        folded[i] = {
          kind: 'op',
          mask: a.mask,
          nonMonoMask: a.mask,
          lo: 0,
          hi: Number.POSITIVE_INFINITY,
          critKind: a.mask & (CR_BIT | CD_BIT) ? 'bad' : 'none',
        }
        canon.internOp(i, s)
        break
      }
      case 'sum_frac': {
        const a = getArg(s.a)
        const b = getArg(s.b)
        if (isConst(a) && isConst(b)) {
          folded[i] = { kind: 'const', value: a.value / (a.value + b.value) }
          break
        }
        const deps: number[] = []
        recordConsumed(i, s.a, deps)
        recordConsumed(i, s.b, deps)
        const mask =
          (a.kind === 'const' ? 0 : a.mask) | (b.kind === 'const' ? 0 : b.mask)
        const [aLo, aHi] = rangeOf(a)
        const valid = isConst(b) && b.value > 0 && aLo >= -1e-12
        const nonMonoMask = valid
          ? a.kind === 'const'
            ? 0
            : a.nonMonoMask
          : mask
        const lo = valid
          ? Math.max(0, aLo) / (Math.max(0, aLo) + b.value)
          : Number.NEGATIVE_INFINITY
        const hi = valid
          ? aHi === Number.POSITIVE_INFINITY
            ? 1
            : aHi / (aHi + b.value)
          : Number.POSITIVE_INFINITY
        liveDeps[i] = deps
        folded[i] = {
          kind: 'op',
          mask,
          nonMonoMask,
          lo,
          hi,
          critKind: mask & (CR_BIT | CD_BIT) ? 'bad' : 'none',
        }
        canon.internOp(i, s)
        break
      }
    }
  }

  let damageMask = 0
  let constraintMask = 0
  let nonMonoMask = 0
  let critConcave = true
  const reachable = new Uint8Array(n)
  const queue: number[] = []
  const boundaryLin = new Set<number>()
  let directNonLinSubMask = 0

  outputs.forEach((arg, idx) => {
    const f = getArg(arg)
    if (f.kind === 'const') return
    if (arg.kind === 'ref') {
      if (!reachable[arg.id]) {
        reachable[arg.id] = 1
        queue.push(arg.id)
      }
      if (f.kind === 'lin') {
        if (f.terms.size === 1) {
          const [[k, w]] = f.terms
          if (k < 0 && w === 1 && f.c === 0)
            directNonLinSubMask |= 1 << (-k - 1)
          else boundaryLin.add(arg.id)
        } else {
          boundaryLin.add(arg.id)
        }
      }
    }
    nonMonoMask |= f.nonMonoMask
    if (idx < nTerms) {
      damageMask |= f.mask
      const ck = critKindOf(f)
      if (ck !== 'none' && ck !== 'critFactor') critConcave = false
    } else {
      constraintMask |= f.mask
      if (f.mask & (CR_BIT | CD_BIT)) critConcave = false
    }
  })
  if (nonMonoMask & (CR_BIT | CD_BIT)) critConcave = false

  while (queue.length) {
    const id = queue.pop()!
    directNonLinSubMask |= directNonLinMaskByStmt[id]
    const bList = boundaryLinByStmt[id]
    if (bList) for (const b of bList) boundaryLin.add(b)
    const deps = liveDeps[id]
    if (deps)
      for (const d of deps)
        if (!reachable[d]) {
          reachable[d] = 1
          queue.push(d)
        }
  }

  // Prove flat-vs-percent strict dominance on every reachable boundary linear node
  // (requires monotonicity only in `flat` and `pct`, not in unrelated stats like `critRate_`)
  const flatDominatedBy: Partial<Record<SubstatKey, SubstatKey>> = {}
  for (const [flatKey, pctKey] of FLAT_PAIRS) {
    const fIdx = allSubstatKeys.indexOf(flatKey)
    const pIdx = allSubstatKeys.indexOf(pctKey)
    const fBit = 1 << fIdx
    const pBit = 1 << pIdx
    if (!(damageMask & fBit) || !(damageMask & pBit)) continue
    if (nonMonoMask & (fBit | pBit)) continue
    if (constraintMask & fBit) continue
    if (directNonLinSubMask & fBit) continue
    const fTerm = -(fIdx + 1)
    const pTerm = -(pIdx + 1)
    const fRoll = rollValue[fIdx]
    const pRoll = rollValue[pIdx]
    let ok = true
    let sawFlat = false
    for (const id of boundaryLin) {
      const node = folded[id]
      if (node.kind !== 'lin') continue
      const wF = node.terms.get(fTerm) ?? 0
      if (wF === 0) continue
      sawFlat = true
      const wP = node.terms.get(pTerm) ?? 0
      if (wF < 0 || wP <= 0 || wP * pRoll <= wF * fRoll * (1 + 1e-9)) {
        ok = false
        break
      }
    }
    if (ok && sawFlat) flatDominatedBy[flatKey] = pctKey
  }

  return {
    damageMask,
    constraintMask,
    nonMonoMask,
    monotone: nonMonoMask === 0,
    flatDominatedBy,
    critConcave,
  }
}
