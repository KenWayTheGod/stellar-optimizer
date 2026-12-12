import { allArtifactSetKeys } from '@genshin-optimizer/gi/consts'

const sets = new Set(allArtifactSetKeys)
const res = (x) => (x < 0 ? 1 - x / 2 : x >= 0.75 ? 1 / (x * 4 + 1) : 1 - x)
const fold = {
  add: (a) => a.reduce((x, y) => x + y),
  mul: (a) => a.reduce((x, y) => x * y),
  min: (a) => Math.min(...a),
  max: (a) => Math.max(...a),
  sum_frac: ([x, y]) => x / (x + y),
  res: ([x]) => res(x),
  threshold: ([x, y, t, f]) => (x >= y ? t : f),
}

// A number is a literal, references are nodes. Preserve operand order, even for sums.
export function specialize(dag, counts) {
  const refs = [],
    intern = new Map()
  const arg = (a) => (a.kind === 'ref' ? refs[a.id] : a.value)
  for (const s of dag.stmts) {
    if (s.op === 'read') {
      const key = dag.columns[s.col]
      refs.push(
        counts && sets.has(key)
          ? (counts[key] ?? 0)
          : { op: 'read', col: s.col, args: [], id: refs.length }
      )
      continue
    }
    const a = (
      s.args ??
      (s.op === 'threshold'
        ? [s.val, s.thr, s.pass, s.fail]
        : s.op === 'res'
          ? [s.arg]
          : [s.a, s.b])
    ).map(arg)
    if (
      s.op === 'threshold' &&
      typeof a[0] === 'number' &&
      typeof a[1] === 'number'
    ) {
      refs.push(a[0] >= a[1] ? a[2] : a[3])
    } else if (a.every((x) => typeof x === 'number')) {
      refs.push(fold[s.op](a))
    } else {
      const key =
        s.op +
        a
          .map((x) =>
            typeof x === 'number'
              ? Object.is(x, -0)
                ? '-0'
                : String(x)
              : 'x' + x.id
          )
          .join(',')
      let n = intern.get(key)
      if (!n) intern.set(key, (n = { op: s.op, args: a, id: refs.length }))
      refs.push(n)
    }
  }
  const nodes = []
  function visit(n) {
    if (typeof n === 'number' || n.slot !== undefined) return
    n.args.forEach(visit)
    n.slot = nodes.length
    nodes.push(n)
  }
  const outputs = dag.outputs.map(arg)
  outputs.forEach(visit)
  return {
    nodes,
    terms: outputs.slice(0, dag.nTerms),
    cons: outputs.slice(dag.nTerms),
  }
}

export function javascript({ nodes, terms, cons }, mins) {
  const ref = (x) =>
    typeof x === 'number'
      ? '(' + (Object.is(x, -0) ? '-0' : x) + ')'
      : 'x' + x.slot
  const expr = (n) => {
    const a = n.args.map(ref)
    switch (n.op) {
      case 'read':
        return 'v[' + n.col + ']'
      case 'add':
        return a.join('+')
      case 'mul':
        return a.join('*')
      case 'min':
      case 'max':
        return 'Math.' + n.op + '(' + a + ')'
      case 'res':
        return 'res(' + a[0] + ')'
      case 'sum_frac':
        return a[0] + '/(' + a[0] + '+' + a[1] + ')'
      case 'threshold':
        return a[0] + '>=' + a[1] + '?' + a[2] + ':' + a[3]
    }
  }
  const body =
    nodes.map((n) => 'const ' + ref(n) + '=' + expr(n) + ';').join('') +
    'let total=0,deficit=0;' +
    terms.map((t) => 'total+=' + ref(t) + '||0;').join('') +
    cons
      .map(
        (c, i) =>
          'if(!(' +
          ref(c) +
          '>=' +
          ref(mins[i]) +
          '))deficit+=(' +
          ref(mins[i]) +
          '-(' +
          ref(c) +
          '||0))/' +
          Math.max(Math.abs(mins[i]), 1e-9) +
          ';'
      )
      .join('') +
    'return {total,deficit}'
  return new Function('res', 'return function score(v){' + body + '}')(res)
}

// One function (stats pointer, deficit pointer) -> total. All arithmetic is scalar f64.
const leb = (x) => (x < 128 ? [x] : [128 | (x & 127), ...leb(x >>> 7)])
const blob = (a) => [...leb(a.length), ...a]
const section = (id, a) => [id, ...blob(a)]
export function wasm({ nodes, terms, cons }, mins, runtime) {
  const b = [],
    bytes = new Uint8Array(8),
    view = new DataView(bytes.buffer)
  const literal = (x) => {
    view.setFloat64(0, x, true)
    b.push(0x44, ...bytes)
  }
  const get = (i) => b.push(0x20, ...leb(i))
  const set = (i) => b.push(0x21, ...leb(i))
  const ref = (x) => (typeof x === 'number' ? literal(x) : get(x.slot + 2))
  const opcodes = { add: 0xa0, mul: 0xa2, min: 0xa4, max: 0xa5 }
  for (const n of nodes) {
    const [x, y, t, f] = n.args
    switch (n.op) {
      case 'read':
        get(0)
        b.push(0x2b, 3, ...leb(n.col * 8))
        break
      case 'threshold':
        ref(t)
        ref(f)
        ref(x)
        ref(y)
        b.push(0x66, 0x1b)
        break
      case 'sum_frac':
        ref(x)
        ref(x)
        ref(y)
        b.push(0xa0, 0xa3)
        break
      case 'res':
        literal(1)
        ref(x)
        literal(2)
        b.push(0xa3, 0xa1)
        literal(1)
        ref(x)
        literal(4)
        b.push(0xa2)
        literal(1)
        b.push(0xa0, 0xa3)
        literal(1)
        ref(x)
        b.push(0xa1)
        ref(x)
        literal(0.75)
        b.push(0x66, 0x1b)
        ref(x)
        literal(0)
        b.push(0x63, 0x1b)
        break
      default:
        if (!opcodes[n.op]) throw Error(n.op)
        ref(x)
        for (let j = 1; j < n.args.length; j++) {
          ref(n.args[j])
          b.push(opcodes[n.op])
        }
    }
    set(2 + n.slot)
  }
  const zeroFalsy = (x) => {
    if (typeof x === 'number') return literal(x || 0)
    ref(x)
    literal(0)
    ref(x)
    ref(x)
    b.push(0x61)
    ref(x)
    literal(0)
    b.push(0x62, 0x71, 0x1b)
  }
  get(1)
  literal(0)
  cons.forEach((c, i) => {
    ref(c)
    literal(mins[i])
    b.push(0x66, 0x45, 0x04, 0x7c)
    literal(mins[i])
    zeroFalsy(c)
    b.push(0xa1)
    literal(Math.max(Math.abs(mins[i]), 1e-9))
    b.push(0xa3, 0x05)
    literal(0)
    b.push(0x0b, 0xa0)
  })
  b.push(0x39, 3, 0)
  literal(0)
  for (const t of terms) {
    zeroFalsy(t)
    b.push(0xa0)
  }
  b.push(0x0b)
  const binary = new Uint8Array([
    0,
    97,
    115,
    109,
    1,
    0,
    0,
    0,
    ...section(1, [1, 0x60, 2, 0x7f, 0x7f, 1, 0x7c]),
    ...section(2, [1, 1, 101, 1, 109, 2, 0, 1]),
    ...section(3, [1, 0]),
    ...section(7, [1, 1, 115, 0, 0]),
    ...section(10, [1, ...blob([1, ...leb(nodes.length), 0x7c, ...b])]),
  ])
  const { memory, ptr, buf, table, index } = runtime
  const { s } = new WebAssembly.Instance(new WebAssembly.Module(binary), {
    e: { m: memory },
  }).exports
  const score = (v) => {
    buf.set(v)
    const total = s(ptr, ptr + 256 * 8)
    return { total, deficit: buf[256] }
  }
  score.bindTable = () => table.set(index, s)
  return score
}
