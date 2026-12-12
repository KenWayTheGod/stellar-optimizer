import { allSubstatKeys } from '@genshin-optimizer/gi/consts'
import type { UniformLeafCtx } from './exactTierLeaf.js'
import type { KqmMains, KqmMainValues, KqmSets } from './pieces.js'
import { kqmStatValues } from './pieces.js'
import type { KqmScore } from './problem.js'
import { screenBinary } from './screenBinary.js'
import type { KqmStandard } from './standards.js'
import { kqmRollValue, kqmTier } from './standards.js'
import { pieceSpecs, SUBSTAT_INDEX } from './tierPieces.js'

export type TierScreen = (
  sets: KqmSets,
  mains: KqmMains,
  mainValues: KqmMainValues
) => KqmScore | undefined

export type UniformSearch = (
  ctx: UniformLeafCtx,
  lo: Int32Array,
  hi: Int32Array,
  caps: readonly { groupMask: number; cap: number }[]
) => boolean

// uniform.rs shares the scorer's stat vector. The separate argument area
// holds fixed-size records for at most ten stats and 30 proper piece subsets.
function bindUniform(
  exports: WebAssembly.Exports,
  buffer: Float64Array,
  index: number
): UniformSearch {
  const ptr = (exports['uniform_buffer'] as () => number)()
  const run = exports['uniform'] as (index: number) => number
  const a = new Float64Array(buffer.buffer, ptr, 280)
  const minLines = new Uint8Array(buffer.buffer, ptr + 240 * 8, 310)
  return (ctx, lo, hi, caps) => {
    const { allPacker: packer, groups, incumbent } = ctx
    buffer.set(ctx.workBase)
    a[0] = packer.statCount
    a[1] = groups.length
    a[2] = ctx.crPos
    a[3] = ctx.cdPos
    a[4] = ctx.Wrem
    a[5] = ctx.critOpt?.lastHitCr ?? -1
    a[6] = incumbent.total
    a[7] = incumbent.deficit
    a[8] = caps.length
    a[9] = packer.totalLines
    a.set(packer.L, 10)
    a.set(packer.capU, 15)
    for (let k = 0; k < packer.statCount; k++) {
      const j = 47 + 5 * k
      a[j] = ctx.cols[k]
      a[j + 1] = ctx.steps[k]
      a[j + 2] = packer.eligMask[k]
      a[j + 3] = packer.maxRolls[k]
      a[j + 4] = ctx.curCounts[k]
      minLines.set(packer.minLinesTable[k], 31 * k)
    }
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
    for (let i = 0; i < caps.length; i++) {
      a[157 + 2 * i] = caps[i].groupMask
      a[158 + 2 * i] = caps[i].cap
    }
    a[227] = ctx.maxCrit
    if (!run(index)) return false
    for (let k = 0; k < packer.statCount; k++) ctx.bestCounts[k] = a[217 + k]
    return true
  }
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
  if (
    !tier ||
    tier.free ||
    tier.limits ||
    tier.own ||
    slots > 257 ||
    allSubstatKeys.length !== 10
  )
    return undefined
  const indices = allSubstatKeys.map((key) => columns.indexOf(key))
  // An untracked formula input could receive random rolls, which this kernel omits.
  if (indices.some((c) => c >= 0 && !scales.has(columns[c]))) return undefined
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
    return {
      memory,
      buffer,
      uniformTier: bindUniform(exports, buffer, index),
      bind(score: (stats: number, deficit: number) => number): TierScreen {
        table.set(index, score)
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
