import { afterAll, describe, expect, it, vi } from 'vitest'
import type { KqmWorkerCommand, KqmWorkerReply } from './pool.js'

const replies: KqmWorkerReply[] = []
const scope = globalThis as unknown as {
  self: { onmessage?: (e: { data: KqmWorkerCommand }) => void }
  postMessage: (reply: KqmWorkerReply) => void
}
scope.self = globalThis as never
scope.postMessage = (reply) => replies.push(reply)
afterAll(() => vi.unstubAllGlobals())

describe('a KQM search worker', () => {
  it('answers a problem that does not compile with an error, and goes on working', async () => {
    await import('./worker.js')
    const send = (data: KqmWorkerCommand) => scope.self.onmessage!({ data })
    send({ type: 'init', mainValues: {} as never })
    expect(() =>
      send({
        type: 'set',
        id: 1,
        problem: { id: 'broken', source: 'return )(' } as never,
        sets: {} as never,
        mains: [],
      } as never)
    ).not.toThrow()
    expect(replies).toEqual([expect.objectContaining({ type: 'error', id: 1 })])
    send({ type: 'set', id: 2, problem: { id: 'unknown' } } as never)
    expect(replies.at(-1)).toEqual({ type: 'missing', id: 2 })
  })

  it('reuses main choices only for the compiled problem that received them', async () => {
    await import('./worker.js')
    const send = (data: KqmWorkerCommand) => scope.self.onmessage!({ data })
    const problem = {
      id: 'cached',
      source: 'return [123]',
      nTerms: 1,
      mins: [],
      scales: [],
    }
    const mains = [
      { sands: 'atk_', goblet: 'atk_', circlet: 'critRate_' },
    ] as const
    send({ type: 'set', id: 3, problem, sets: {}, mains: [...mains] })
    send({ type: 'set', id: 4, problem: { id: problem.id }, sets: {} })
    expect(replies.at(-1)).toMatchObject({
      type: 'done',
      id: 4,
      result: { mains: mains[0], score: { total: 123 } },
    })
    send({ type: 'set', id: 5, problem: { ...problem, id: 'other' }, sets: {} })
    expect(replies.at(-1)).toEqual({ type: 'missing', id: 5 })
  })
})
