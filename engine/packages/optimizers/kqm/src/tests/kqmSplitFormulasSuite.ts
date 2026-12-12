/**
 * KQM's problems run in parts (`splitFormulas`) search as the whole source does: each member's
 * problem in teams of every kind, searched for a few sets at KQMS and at a tier, finds the same
 * builds with the same scores, bit for bit.
 */
import type { KqmMains, KqmSets } from '@genshin-optimizer/gi/solver'
import { kqmProblem, searchSet } from '@genshin-optimizer/gi/solver'
import { describe, expect, it } from 'vitest'
import { kqmArtData, kqmMainValues } from '../kqmArtifacts'
import { buildKqmProblem } from '../kqmBuild'
import type { PlayedTeam } from './playedTeams'
import { CANDIDATES, setup } from './playedTeams'

const MAINS: KqmMains[] = [
  { sands: 'atk_', goblet: 'atk_', circlet: 'critRate_' },
  { sands: 'enerRech_', goblet: 'atk_', circlet: 'critDMG_' },
  { sands: 'eleMas', goblet: 'eleMas', circlet: 'critRate_' },
  { sands: 'hp_', goblet: 'hp_', circlet: 'critDMG_' },
]
const SETS: KqmSets[] = [
  {},
  { [CANDIDATES[0]]: 4 },
  { NoblesseOblige: 2, [CANDIDATES[1]]: 2 },
]

export function splitFormulasSuite(list: PlayedTeam[]) {
  describe('KQM problems in parts', () => {
    for (const team of list)
      it(`${team.name}: the same searches as the whole source`, () => {
        const { database, teamId, weapons, builds, played } = setup(team)
        for (const dyn of team.members) {
          const built = buildKqmProblem(database, teamId, 'F', {
            dyn,
            arts: Object.fromEntries(
              team.members
                .filter((k) => k !== dyn)
                .map((k) => [k, kqmArtData(builds[k])])
            ),
            attacks: played(dyn),
            weapons,
            statFilters: {
              [dyn]: {
                [JSON.stringify(['basic', 'enerRech_'])]: [
                  { value: 120, disabled: false },
                ],
              },
            },
          })!
          for (const standard of ['kqms', 'top'] as const) {
            const spec = { ...built, standard }
            const parts = kqmProblem(spec, true, 'javascript')
            const whole = kqmProblem(spec, false, 'javascript')
            for (const sets of SETS)
              expect(searchSet(parts, sets, MAINS, kqmMainValues())).toEqual(
                searchSet(whole, sets, MAINS, kqmMainValues())
              )
          }
        }
      })
  })
}
