import { allSubstatKeys } from '@genshin-optimizer/gi/consts'
import type { MixedErPair } from './exactCrit.js'
import type { TierPacker } from './tierPacking.js'
import type { MixedLeafCtx, UniformLeafCtx } from './exactTierLeaf.js'
import type { KqmMains, KqmMainValues, KqmPiece, KqmSets } from './pieces.js'
import { kqmStatValues } from './pieces.js'
import type { KqmScore } from './problem.js'
import { screenBinary } from './screenBinary.js'
import type { KqmStandard } from './standards.js'
import { kqmRollValue, kqmTier } from './standards.js'
import type { PieceSpec } from './tierPieces.js'
import { pieceSpecs, pieceSplit, SUBSTAT_INDEX } from './tierPieces.js'
import { bindKqms } from './wasmKqms.js'

export type TierScreen = (
  sets: KqmSets,
  mains: KqmMains,
  mainValues: KqmMainValues
) => KqmScore | undefined

type Caps = readonly { groupMask: number; cap: number }[]

export type NonMonoSearch = (
  packer: TierPacker,
  base: Float64Array,
  cols: readonly number[],
  steps: readonly number[],
  incumbent: KqmScore,
  bounds: { lo: ArrayLike<number>; hi: ArrayLike<number> } | undefined,
  budget: number,
  packer4?: TierPacker,
  scaleHi?: number,
  scaleLo?: number
) => {
  counts?: Int32Array
  r4?: Int32Array
  score: KqmScore
  stopped: boolean
} | undefined

export type SpillSearch = (
  specs: readonly PieceSpec[],
  base: Float64Array,
  cols: readonly number[],
  steps: readonly number[],
  wanted: number,
  monotone: boolean,
  limits: { lo: Int32Array; hi: Int32Array; limitedMask: number },
  incumbent: KqmScore,
  budget: number
) => KqmPiece[] | 'unchanged' | 'stopped' | undefined

export type UniformSearch = (
  ctx: UniformLeafCtx,
  lo: Int32Array,
  hi: Int32Array,
  caps: Caps
) => boolean

export interface MixedSearch {
  frontier: (
    base: Float64Array,
    col: number,
    roll: number,
    max5: number,
    max4: number,
    hi: number,
    lo: number
  ) => MixedErPair[] | undefined
  search: (
    ctx: MixedLeafCtx,
    lo: Int32Array,
    hi: Int32Array,
    caps: Caps,
    caps5: Caps,
    maxCrit: number,
    er: number,
    frontier?: readonly MixedErPair[]
  ) => boolean
}

// Each uniform.rs record fits ten stats, 30 proper piece subsets and 31 line minima per stat.
const RECORD = 280
const NO_CAPS: Caps = []

function fitsRecord(packer: TierPacker) {
  return (
    packer.pieceCount <= 5 &&
    packer.statCount <= 10 &&
    packer.minLinesTable.every((lines) => lines.length <= 31)
  )
}

function bindRecord(memory: ArrayBufferLike, ptr: number) {
  const a = new Float64Array(memory, ptr, RECORD)
  const minLines = new Uint8Array(memory, ptr + 240 * 8, 310)
  return {
    a,
    writeRolls(
      packer: TierPacker,
      cols: readonly number[],
      steps: readonly number[]
    ) {
      this.write(packer, cols, steps, NO_CAPS, packer.totalRolls, 0)
      a[3] = +(packer.totalLines + packer.totalUps !== packer.totalRolls)
      if (a[3]) {
        // U assumes the fewest lines, so L + U - rolls counts optional lines.
        a.fill(0, 117, 122)
        for (let p = 0; p < packer.pieceCount; p++)
          a[117 + p] = packer.L[p] + packer.U[p] - packer.capTotal[1 << p]
      }
    },
    write(
      packer: TierPacker,
      cols: readonly number[],
      steps: readonly number[],
      caps: Caps,
      rolls: number,
      maxCrit: number,
      counts?: Int32Array
    ) {
      a[0] = packer.statCount
      a[4] = rolls
      a[8] = caps.length
      a[9] = packer.totalLines
      // Empty slots add no lines or capacity to any superset in the five-piece packer.
      a.fill(0, 10, 15)
      a.set(packer.L, 10)
      for (let i = 0; i < 32; i += packer.capU.length)
        a.set(packer.capU, 15 + i)
      for (let k = 0; k < packer.statCount; k++) {
        const j = 47 + 5 * k
        a[j] = cols[k]
        a[j + 1] = steps[k]
        a[j + 2] = packer.eligMask[k]
        a[j + 3] = packer.maxRolls[k]
        a[j + 4] = counts?.[k] ?? 0
        minLines.set(packer.minLinesTable[k], 31 * k)
      }
      for (let i = 0; i < caps.length; i++) {
        a[157 + 2 * i] = caps[i].groupMask
        a[158 + 2 * i] = caps[i].cap
      }
      a[227] = maxCrit
    },
  }
}

function bindSearches(
  exports: WebAssembly.Exports,
  buffer: Float64Array,
  index: number
) {
  const ptr = (exports['uniform_buffer'] as () => number)()
  const run = exports['uniform'] as (index: number) => number
  const mixed = exports['mixed'] as (index: number) => number
  const enumerate = exports['non_mono'] as (index: number) => number
  const spill = exports['spill'] as (index: number) => number
  const build = exports['mixed_frontier'] as (...args: number[]) => number
  const first = bindRecord(buffer.buffer, ptr)
  const second = bindRecord(buffer.buffer, ptr + RECORD * 8)
  const pairs = new Float64Array(buffer.buffer, ptr + 2 * RECORD * 8, 62)
  const a = first.a
  const d = second.a
  const nonMonoTier: NonMonoSearch = (
    packer,
    base,
    cols,
    steps,
    incumbent,
    bounds,
    budget,
    packer4,
    scaleHi = 1,
    scaleLo = 1
  ) => {
    if (!fitsRecord(packer) || (packer4 && !fitsRecord(packer4))) return
    buffer.set(base)
    first.writeRolls(packer, cols, steps)
    a[2] = +!!packer4
    if (packer4) {
      second.writeRolls(packer4, cols, steps)
      a[230] = scaleHi
      a[231] = scaleLo
    }
    a[5] = budget
    a[6] = incumbent.total
    a[7] = incumbent.deficit
    for (let k = 0; k < packer.statCount; k++) {
      a[97 + k] = bounds?.lo[k] ?? 0
      a[107 + k] =
        bounds?.hi[k] ?? packer.totalRolls + (packer4?.totalRolls ?? 0)
    }
    const improved = enumerate(index)
    const stopped = !!a[1]
    if (!improved) return { score: incumbent, stopped }
    const counts = new Int32Array(packer.statCount)
    const r4 = packer4 ? new Int32Array(packer.statCount) : undefined
    for (let k = 0; k < counts.length; k++) {
      counts[k] = a[217 + k]
      if (r4) r4[k] = d[217 + k]
    }
    return { counts, r4, score: { total: a[6], deficit: a[7] }, stopped }
  }
  const uniformTier: UniformSearch = (ctx, lo, hi, caps) => {
    const { allPacker: packer, groups, incumbent } = ctx
    buffer.set(ctx.workBase)
    first.write(
      packer,
      ctx.cols,
      ctx.steps,
      caps,
      ctx.Wrem,
      ctx.maxCrit,
      ctx.curCounts
    )
    a[1] = groups.length
    a[2] = ctx.crPos
    a[3] = ctx.cdPos
    a[5] = ctx.critOpt?.lastHitCr ?? -1
    a[6] = incumbent.total
    a[7] = incumbent.deficit
    for (let i = 0; i < groups.length; i++) {
      const j = 97 + 6 * i
      const group = groups[i]
      a[j] = group.pctPos
      a[j + 1] = group.flatPos
      a[j + 2] = group.maxFlat
      a[j + 3] = +group.pctCoversFlat
      a[j + 4] = lo[i]
      a[j + 5] = hi[i]
    }
    if (!run(index)) return false
    for (let k = 0; k < packer.statCount; k++) ctx.bestCounts[k] = a[217 + k]
    return true
  }
  const mixedTier: MixedSearch = {
    frontier(base, col, roll, max5, max4, hi, lo) {
      buffer.set(base)
      const n = build(index, col, roll, max5, max4, hi, lo)
      if (!n) return undefined
      const result: MixedErPair[] = []
      for (let i = 0; i < n; i++)
        result.push({ r5: pairs[2 * i], total: pairs[2 * i + 1] })
      return result
    },
    search(ctx, lo, hi, caps, caps5, maxCrit, er, frontier) {
      const { groups, incumbent, cols, rVals, critOptMixed: crit } = ctx
      buffer.set(ctx.workBase)
      first.write(ctx.packer5, cols, rVals, caps, ctx.W5 + ctx.W4, maxCrit)
      second.write(ctx.packer4, cols, rVals, caps5, ctx.W5, ctx.max5Crit)
      a[1] = groups.length
      a[2] = ctx.crPos
      a[3] = ctx.cdPos
      a[5] = crit?.lastHitCr ?? -1
      a[6] = incumbent.total
      a[7] = incumbent.deficit
      a[228] = ctx.W4
      a[229] = ctx.max4Crit
      a[230] = ctx.scaleHi
      a[231] = ctx.scaleLo
      a[232] = er
      a[233] = frontier?.length ?? 0
      a[234] = +!!crit
      a[235] = +ctx.crMono
      if (crit) {
        // Only the bound probes use fifth-roll steps. Leaves use the second record's raw rolls.
        a[48 + 5 * ctx.crPos] = crit.crStep
        a[48 + 5 * ctx.cdPos] = crit.cdStep
        a[236] = +crit.concave
        a[237] = crit.maxCr
        a[238] = crit.maxCd
      }
      for (let i = 0; i < groups.length; i++) {
        const j = 97 + 6 * i
        const group = groups[i]
        a[j] = group.pctPos
        a[j + 1] = group.flatPos
        a[j + 2] = group.max5Flat
        a[j + 3] = +group.pctCoversFlat5
        a[j + 4] = lo[i]
        a[j + 5] = hi[i]
        d[j + 2] = group.max4Flat
        d[j + 3] = +group.pctCoversFlat4
        d[j + 4] = group.max4Group
        d[j + 5] = group.max5Group
      }
      if (frontier)
        for (let i = 0; i < frontier.length; i++) {
          pairs[2 * i] = frontier[i].r5
          pairs[2 * i + 1] = frontier[i].total
        }
      if (!mixed(index)) return false
      for (let k = 0; k < cols.length; k++) {
        ctx.bestR5[k] = a[217 + k]
        ctx.bestR4[k] = d[217 + k]
      }
      return true
    },
  }
  // spill.rs shares the first record. Only materialize pieces for a winner.
  const spillTier: SpillSearch = (
    specs,
    base,
    cols,
    steps,
    wanted,
    monotone,
    limits,
    incumbent,
    budget
  ) => {
    if (specs.length !== 5) return undefined
    a[0] = wanted
    a[1] = +monotone
    a[2] = limits.limitedMask
    a[3] = budget
    a[4] = incumbent.total
    a[5] = incumbent.deficit
    a.set(cols, 10)
    a.set(steps, 20)
    a.set(limits.lo, 30)
    a.set(limits.hi, 40)
    for (let i = 0; i < specs.length; i++) {
      const spec = specs[i]
      let eligible = 0
      let read = 0
      let held = 0
      let count = 0
      for (const key of spec.eligible) {
        const bit = 1 << SUBSTAT_INDEX[key]
        // The mask iterator must reproduce the exact JS combination order.
        if (bit <= eligible) return undefined
        eligible |= bit
        if (spec.read?.has(key)) read |= bit
        if (spec.limited?.has(key)) held |= bit
        if (wanted & bit) count++
      }
      const { minLines, maxLines, rolls } = pieceSplit(spec, count)
      const k = 50 + 10 * i
      a[k] = eligible
      a[k + 1] = read
      a[k + 2] = held
      a[k + 3] = minLines
      a[k + 4] = maxLines
      a[k + 5] = rolls
      a[k + 6] = spec.wantedUps + spec.randomUps
      a[k + 7] = spec.scale
      a[k + 8] = spec.slot ?? 0
    }
    buffer.set(base)
    const status = spill(index)
    if (!status) return 'unchanged'
    if (status === 2) return 'stopped'
    return specs.map((_, i) => {
      const piece: KqmPiece = { lines: [], ups: {} }
      for (let j = 0; j < 10; j++) {
        const count = a[100 + 10 * i + j]
        if (!count) continue
        const key = allSubstatKeys[j]
        piece.lines.push(key)
        if (count > 1) piece.ups[key] = count - 1
      }
      return piece
    })
  }
  return { uniformTier, mixedTier, nonMonoTier, spillTier }
}

let moduleCache: WebAssembly.Module | undefined

// One compiled kernel per worker, one scratch page and scorer table per cached problem.
export function screenRuntime(
  columns: readonly string[],
  slots: number,
  standard: KqmStandard,
  scales: ReadonlySet<string>
) {
  const tier = kqmTier(standard)
  if (tier?.own || slots > 257 || allSubstatKeys.length !== 10)
    return undefined
  const indices = allSubstatKeys.map((key) => columns.indexOf(key))
  // Screening and monotone branch-and-bound require fixed lines and no limits.
  const fixed =
    !!tier &&
    !tier.free &&
    !tier.limits &&
    !indices.some((c) => c >= 0 && !scales.has(columns[c]))
  try {
    moduleCache ??= new WebAssembly.Module(
      Uint8Array.from(atob(screenBinary), (c) => c.charCodeAt(0))
    )
    const exports = new WebAssembly.Instance(moduleCache).exports
    const memory = exports['memory'] as WebAssembly.Memory
    const ptr = (exports['buffer'] as () => number)()
    const table = exports['__indirect_function_table'] as WebAssembly.Table
    const index = table.grow(1)
    const screen = exports['screen'] as (index: number) => number
    // screen.rs reserves 256 stats, deficit, ten columns, ten steps and five piece records.
    const buffer = new Float64Array(memory.buffer, ptr, 307)
    buffer.set(indices, 257)
    buffer.set(
      allSubstatKeys.map((key) => kqmRollValue(key, standard)),
      267
    )
    const searches = tier ? bindSearches(exports, buffer, index) : undefined
    return {
      memory,
      buffer,
      kqms: tier ? undefined : bindKqms(exports, buffer, index),
      spillTier: searches?.spillTier,
      nonMonoTier: searches?.nonMonoTier,
      uniformTier: fixed ? searches?.uniformTier : undefined,
      mixedTier: fixed ? searches?.mixedTier : undefined,
      bind(
        score: (stats: number, deficit: number) => number
      ): TierScreen | undefined {
        table.set(index, score)
        if (!fixed || !tier) return undefined
        return (sets, mains, mainValues) => {
          const specs = pieceSpecs(sets, mains, mainValues, tier)
          for (let i = 0; i < specs.length; i++) {
            const { eligible, lines, wantedUps, scale, randomUps } = specs[i]
            let mask = 0
            let count = 0
            for (const key of eligible) {
              const j = SUBSTAT_INDEX[key]
              if (indices[j] < 0) continue
              mask |= 1 << j
              count++
            }
            // Unfilled lines or random rolls on scored stats require full placement.
            if (
              count < lines ||
              eligible.length - count < 4 - lines ||
              (lines === 4 && randomUps)
            )
              return undefined
            const offset = 277 + i * 6
            buffer[offset] = mask
            buffer[offset + 1] = lines
            buffer[offset + 2] = wantedUps
            buffer[offset + 3] = scale
            buffer[offset + 4] = eligible.length
            buffer[offset + 5] = randomUps
          }
          const values = kqmStatValues(
            { sets, mains, rolls: {}, standard },
            mainValues
          )
          for (let i = 0; i < columns.length; i++)
            buffer[i] = values[columns[i]] ?? 0
          const total = screen(index)
          return { total, deficit: buffer[256] }
        }
      },
    }
  } catch {
    // A browser can still run the scorer alone if the Rust module cannot load.
    return undefined
  }
}
