import type { OptNode } from '@genshin-optimizer/gi/wr'
import { forEachNodes, precomputeSource } from '@genshin-optimizer/gi/wr'
import type { KqmFormulaDag } from './analyze.js'
import { formulaDag } from './analyze.js'
import type { DagArg, DagStmt } from './analyzeConvex.js'

export const operations = [
  'read',
  'add',
  'mul',
  'min',
  'max',
  'threshold',
  'res',
  'sum_frac',
] as const

/** Postorder instructions. A read takes a column, other operands and outputs are
 * instruction indices or ~constantIndex. The first nTerms outputs are damage. */
export interface KqmFormulaIR {
  ops: Uint8Array
  starts: Uint32Array
  args: Int32Array
  constants: Float64Array
  outputs: Int32Array
  columns: string[]
}

export function kqmFormulaIR(formulas: OptNode[]): KqmFormulaIR {
  const ids = new Map<OptNode, number>()
  const ref = (node: OptNode) => ids.get(node)!
  const ops: number[] = []
  const starts = [0]
  const args: number[] = []
  const constants: number[] = []
  const columns = new Map<string, number>()
  forEachNodes(
    formulas,
    () => {},
    (node) => {
      if (node.operation === 'const') {
        // precomputeSource stringifies literal -0 as 0.
        ids.set(node, ~constants.length)
        constants.push(node.value === 0 ? 0 : node.value)
        return
      }
      ids.set(node, ops.length)
      ops.push(operations.indexOf(node.operation))
      if (node.operation === 'read') {
        const key = node.path[1]
        if (!columns.has(key)) columns.set(key, columns.size)
        args.push(columns.get(key)!)
      } else {
        for (const operand of node.operands) args.push(ref(operand))
      }
      starts.push(args.length)
    }
  )
  return {
    ops: Uint8Array.from(ops),
    starts: Uint32Array.from(starts),
    args: Int32Array.from(args),
    constants: Float64Array.from(constants),
    outputs: Int32Array.from(formulas, ref),
    columns: [...columns.keys()],
  }
}

function operands<T>(ir: KqmFormulaIR, i: number, ref: (id: number) => T): T[] {
  const result: T[] = []
  for (let j = ir.starts[i]; j < ir.starts[i + 1]; j++)
    result.push(ref(ir.args[j]))
  return result
}

// Expand only for exact searches. Preserve the parser's conservative failure on nonfinite literals.
export function analysisDag(
  ir: KqmFormulaIR,
  nTerms: number
): KqmFormulaDag | undefined {
  if (!ir.constants.every(Number.isFinite)) return
  const ref = (id: number): DagArg =>
    id < 0 ? { kind: 'const', value: ir.constants[~id] } : { kind: 'ref', id }
  const stmts = Array.from(ir.ops, (code, i): DagStmt => {
    const op = operations[code]
    if (op === 'read') return { op, col: ir.args[ir.starts[i]] }
    const args = operands(ir, i, ref)
    switch (op) {
      case 'threshold': {
        const [val, thr, pass, fail] = args
        return { op, val, thr, pass, fail }
      }
      case 'sum_frac':
        return { op, a: args[0], b: args[1] }
      case 'res':
        return { op, arg: args[0] }
      default:
        return { op, args }
    }
  })
  return formulaDag(stmts, Array.from(ir.outputs, ref), ir.columns, nTerms)
}

// Reuse the original JS compiler only when requested or when Wasm is unavailable.
export function referenceSource(ir: KqmFormulaIR): string {
  const nodes: OptNode[] = []
  const ref = (id: number): OptNode =>
    id < 0
      ? {
          operation: 'const',
          type: 'number',
          operands: [],
          value: ir.constants[~id],
        }
      : nodes[id]
  ir.ops.forEach((code, i) => {
    const operation = operations[code]
    if (operation === 'read') {
      const key = ir.columns[ir.args[ir.starts[i]]]
      nodes.push({ operation, type: 'number', operands: [], path: ['', key] })
    } else {
      const args = operands(ir, i, ref)
      if (operation === 'threshold') {
        const [x, y, pass, fail] = args
        nodes.push({ operation, operands: [x, y, pass, fail] })
      } else nodes.push({ operation, operands: args })
    }
  })
  return precomputeSource(Array.from(ir.outputs, ref), {}, (r) => r.path[1], 1)
}
