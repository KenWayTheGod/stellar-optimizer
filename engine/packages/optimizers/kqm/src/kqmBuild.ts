import { teamRotationNodes } from '@genshin-optimizer/engine/team'
import type { CharacterKey, GenderKey } from '@genshin-optimizer/gi/consts'
import type { ArtCharDatabase } from '@genshin-optimizer/gi/db'
import type { KqmProblemSpec } from '@genshin-optimizer/gi/solver'
import { kqmFormulaIR } from '@genshin-optimizer/gi/solver'
import { mergeIdentical, prod } from '@genshin-optimizer/gi/wr'

/** What a KQM problem is built from: a member's artifacts variable, the rest of the team fixed */
export type KqmBuildSettings = Parameters<typeof teamRotationNodes>[3] & {
  /**
   * The damage's factor: a play of another length than the run's counts its damage over the run's
   * length (damage per second alike); absent: 1
   */
  objectiveScale?: number
}

/** A built KQM problem (`KqmProblemSpec` without its id), with its requirements' stat paths */
export interface KqmBuiltProblem extends Omit<KqmProblemSpec, 'id'> {
  paths: string[][]
  /** Each requirement's member (a teammate's too: their ER can hang on this member's weapon) */
  members: CharacterKey[]
}

/** Shared graph of rotation damage followed by the member's requirements. */
export function buildKqmProblem(
  database: ArtCharDatabase,
  teamId: string,
  gender: GenderKey,
  settings: KqmBuildSettings
): KqmBuiltProblem | undefined {
  const { objectiveScale, ...rotation } = settings
  const nodes = teamRotationNodes(database, teamId, gender, rotation)
  if (!nodes) return undefined
  // each buff group is optimized apart: shared parts (the member's stats, the teammates' buffs)
  // would be computed once per group without the merge
  const formulas = mergeIdentical([
    ...nodes.terms.map((t) =>
      objectiveScale === undefined ? t.node : prod(objectiveScale, t.node)
    ),
    ...nodes.constraints.map((c) => c.value),
  ])
  const graph = kqmFormulaIR(formulas)
  return {
    graph,
    nTerms: nodes.terms.length,
    mins: nodes.constraints.map((c) => c.min),
    scales: graph.columns,
    paths: nodes.constraints.map((c) => c.path),
    members: nodes.constraints.map((c) => c.characterKey),
  }
}
