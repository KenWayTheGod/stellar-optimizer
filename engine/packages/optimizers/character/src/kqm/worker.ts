import type { KqmMains, KqmMainValues } from './pieces.js'
import type { KqmWorkerCommand, KqmWorkerReply } from './pool.js'
import type { KqmProblem, KqmProblemSpec } from './problem.js'
import { kqmProblem } from './problem.js'
import type { KqmSetSearch } from './search.js'
import { searchSet } from './search.js'

declare function postMessage(reply: KqmWorkerReply): void

/**
 * A KQM search worker (see `pool.ts`): searches one member's main stats and rolls for a set, with
 * the problems it was sent compiled once and kept (the most recent `PROBLEMS_KEPT`).
 */
// (a team's problem is large compiled code; workers share the page's process memory)
const PROBLEMS_KEPT = 8
const problems = new Map<string, KqmProblem>()
const mainChoices = new WeakMap<KqmProblem, KqmMains[]>()
let mainValues: KqmMainValues = {}

function problemFor(spec: Partial<KqmProblemSpec> & { id: string }) {
  let problem = problems.get(spec.id)
  if (!problem && (spec.graph || spec.source !== undefined)) {
    problem = kqmProblem(spec as KqmProblemSpec, 'auto')
    problems.set(spec.id, problem)
    if (problems.size > PROBLEMS_KEPT)
      problems.delete(problems.keys().next().value!)
  }
  return problem
}

self.onmessage = ({ data }: MessageEvent<KqmWorkerCommand>) => {
  switch (data.type) {
    case 'init':
      mainValues = data.mainValues
      return
    case 'set': {
      let result: KqmSetSearch | undefined
      try {
        // (a problem that does not compile fails its own search, not the worker)
        const problem = problemFor(data.problem)
        const mains = data.mains ?? (problem && mainChoices.get(problem))
        if (!problem || !mains) {
          postMessage({ type: 'missing', id: data.id })
          return
        }
        mainChoices.set(problem, mains)
        result = searchSet(
          problem,
          data.sets,
          mains,
          mainValues,
          data.mainsSearched,
          data.exact
        )
      } catch (e) {
        postMessage({ type: 'error', id: data.id, message: String(e) })
        return
      }
      postMessage({ type: 'done', id: data.id, result })
    }
  }
}
