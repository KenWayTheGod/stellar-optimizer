import {
  kqmRollValue,
  kqmStatValues,
  kqmTier,
  pieceSpecs,
  SUBSTAT_INDEX,
  scoreAt,
  tierStats,
} from 'lab:helpers'
import { allSubstatKeys as keys } from '@genshin-optimizer/gi/consts'
import { javascript, specialize, wasm } from './compiler.js'
import { packedJS } from './packed.js'

let runtime
const byProblem = new WeakMap()
function init() {
  const {
    memory,
    buffer,
    screen,
    __indirect_function_table: table,
  } = new WebAssembly.Instance(new WebAssembly.Module(globalThis.binary))
    .exports
  const ptr = buffer()
  return {
    memory,
    ptr,
    buf: new Float64Array(memory.buffer, ptr, 307),
    table,
    index: table.grow(1),
    screen,
  }
}
function prepare(p, counts, mainValues, runner) {
  const tier = kqmTier(p.standard)
  if (!tier || tier.limits || tier.free || tier.own || keys.length !== 10)
    return
  const { wantedIndices } = tierStats(p, tier)
  const wanted = new Set(wantedIndices.map((j) => keys[j]))
  const buf = runner.buf
  for (let j = 0; j < 10; j++) {
    buf[257 + j] = p.columnOf(keys[j])
    buf[267 + j] = kqmRollValue(keys[j], p.standard)
  }
  return (mains) => {
    const specs = pieceSpecs(counts, mains, mainValues, tier, wanted)
    for (let i = 0; i < 5; i++) {
      const s = specs[i]
      let mask = 0,
        n = 0
      for (const k of s.eligible)
        if (wanted.has(k)) {
          mask |= 1 << SUBSTAT_INDEX[k]
          n++
        }
      // Every wanted line is fillable and no random roll touches a score column.
      if (
        n < s.lines ||
        s.eligible.length - n < 4 - s.lines ||
        (s.lines === 4 && s.randomUps)
      )
        return
      buf.set(
        [mask, s.lines, s.wantedUps, s.scale, s.eligible.length, s.randomUps],
        277 + i * 6
      )
    }
    const v = p.statsOf(
      kqmStatValues(
        { sets: counts, mains, rolls: {}, standard: p.standard },
        mainValues
      )
    )
    buf.set(v)
    const total = runner.screen(runner.index)
    globalThis.lab.screens++
    return { total, deficit: buf[256] }
  }
}

export function attach(p, counts, mainValues) {
  const { mode, lab } = globalThis
  const start = performance.now()
  if (mode === 'control') {
    if (p.columns.length > 256) return p
    const runner = packedJS(() => scoreAt(p, stats))
    const stats = runner.buf.subarray(0, p.columns.length)
    return { ...p, screen: prepare(p, counts, mainValues, runner) }
  }
  const dag = p.dag?.()
  if (!dag || p.columns.length > 256) {
    lab.fallbacks++
    return p
  }
  let fast = byProblem.get(p)
  if (!fast) {
    const ir = specialize(dag, mode === 'reuse' ? undefined : counts)
    lab.before += dag.stmts.length
    lab.after += ir.nodes.length
    fast =
      mode === 'js' || mode === 'packed'
        ? javascript(ir, p.mins)
        : wasm(ir, p.mins, (runtime ??= init()))
    if (mode === 'reuse') byProblem.set(p, fast)
  }
  fast.bindTable?.()
  const screen =
    mode === 'rust' || mode === 'reuse'
      ? prepare(p, counts, mainValues, runtime)
      : mode === 'packed'
        ? prepare(p, counts, mainValues, packedJS(fast))
        : undefined
  lab.compiler += performance.now() - start
  return { ...p, fast, screen }
}
