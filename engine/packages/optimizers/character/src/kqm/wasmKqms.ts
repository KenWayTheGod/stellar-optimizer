import { allSubstatKeys } from '@genshin-optimizer/gi/consts'
import type { CritOptim } from './exactCrit.js'
import type { Allocation, ScreenedRolls } from './kqmsAllocator.js'
import type { KqmScore } from './problem.js'
import { SUBSTAT_INDEX } from './tierPieces.js'

export function bindKqms(
  exports: WebAssembly.Exports,
  buffer: Float64Array,
  index: number
) {
  const ptr = (exports['uniform_buffer'] as () => number)()
  // Ten slots each for caps, steps, group heads, flats and the winner.
  // The header at 50 precedes the active keys, counts, stats and screen score.
  const a = new Float64Array(buffer.buffer, ptr, 97)
  const result = a.subarray(40, 50)
  const exact = exports['kqms_exact'] as (index: number) => number
  const screen = exports['kqms_screen'] as (
    index: number,
    refine: number
  ) => void
  a[51] = SUBSTAT_INDEX.critRate_
  a[52] = SUBSTAT_INDEX.critDMG_
  a[53] = SUBSTAT_INDEX.enerRech_

  function prepare(plan: Allocation, warm?: ScreenedRolls) {
    buffer.set(plan.baseStats)
    for (let j = 0; j < allSubstatKeys.length; j++)
      a[j] = plan.caps[allSubstatKeys[j]]
    a.set(plan.rollVals, 10)
    a[57] = plan.budget
    a[63] = plan.keys.length
    for (let i = 0; i < plan.keys.length; i++) {
      a[64 + i] = SUBSTAT_INDEX[plan.keys[i]]
      if (warm) {
        a[74 + i] = warm.counts[i]
        a[84 + i] = warm.stats[plan.columns[i]]
      }
    }
    a[94] = warm?.score.total ?? 0
    a[95] = warm?.score.deficit ?? 0
    a[96] = warm?.remaining ?? -1
  }

  function copyScreen(
    plan: Allocation,
    counts: Int32Array,
    stats: Float64Array
  ) {
    for (let i = 0; i < counts.length; i++) {
      counts[i] = a[74 + i]
      const col = plan.columns[i]
      if (col >= 0) stats[col] = a[84 + i]
    }
  }

  return {
    screen(
      plan: Allocation,
      counts: Int32Array,
      stats: Float64Array,
      warm?: ScreenedRolls
    ) {
      prepare(plan, warm)
      screen(index, +!!warm)
      copyScreen(plan, counts, stats)
      return { remaining: a[96], score: { total: a[94], deficit: a[95] } }
    },
    exact(
      plan: Allocation,
      groups: readonly { pctIdx: number; flatIdx: number }[],
      crit: CritOptim | undefined,
      crMono: boolean,
      branch: boolean,
      fixEr: boolean,
      cutoff?: KqmScore,
      warm?: ScreenedRolls
    ) {
      prepare(plan, warm)
      for (let i = 0; i < groups.length; i++) {
        a[20 + i] = groups[i].pctIdx
        a[30 + i] = groups[i].flatIdx
      }
      a[50] = groups.length
      a[54] = cutoff?.total ?? Number.NEGATIVE_INFINITY
      a[55] = cutoff?.deficit ?? Number.POSITIVE_INFINITY
      a[56] = +!!crit
      a[58] = +crMono
      a[59] = +!!crit?.concave
      a[60] = +branch
      a[61] = +fixEr
      a[62] = +!!cutoff
      const found = exact(index)
      if (warm) copyScreen(plan, warm.counts, warm.stats)
      // The caller finalizes this view before the next search reuses the record.
      return found ? result : undefined
    },
  }
}

export type KqmsSearch = ReturnType<typeof bindKqms>
