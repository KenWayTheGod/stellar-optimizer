import type { RotationCalculation } from '@genshin-optimizer/engine/sim'
import type { CharacterKey, GenderKey } from '@genshin-optimizer/gi/consts'
import type { ArtCharDatabase } from '@genshin-optimizer/gi/db'
import { UIData, uiDataForTeam } from '@genshin-optimizer/gi/uidata'
import { mergeData, read } from '@genshin-optimizer/gi/wr'
import { getTeamDataWith, replayTeamData, type TeamDataOverrides } from './data'
import { rotationCalculation } from './rotationCalculation'

type States = Parameters<RotationCalculation>[2]
type ReadStates = Parameters<
  NonNullable<RotationCalculation['fromSnapshot']>
>[4]
const MAX_STATS = 128
const MAX_VALUES_PER_STAT = 256
const MAX_KEY_CHARS = 2_000_000

type Stat = {
  sheets: Set<string>
  values: Map<string, number | undefined>
}

// Keep the ordered overrides of every owner on each observed sheet. This
// includes team overrides, explicit off states and the distinction between
// absent and off. A sheet can mask a member's whole sheet, not just one key.
function stateKey(states: States, sheets: Set<string>) {
  if (!sheets.size) return ''
  return JSON.stringify(states.filter((s) => sheets.has(s.path[0])))
}

/**
 * A single written KQM play has fixed builds, rules and enemy. Only the
 * active slot and the conditional inputs to charData vary between stat reads.
 * Keep the bound team formulas per active slot, never their evaluated nodes.
 * Damage thresholds still use the full attack calculation.
 */
export function kqmReplayCalculation(
  database: ArtCharDatabase,
  teamId: string,
  gender: GenderKey,
  overrides: TeamDataOverrides
): RotationCalculation {
  const reference = rotationCalculation(database, teamId, gender, overrides)
  let prepared: ReturnType<typeof replayTeamData> | null = null
  const plans = new Map<CharacterKey, ReturnType<typeof uiDataForTeam>>()
  const stats = new Map<string, Stat>()
  let keyChars = 0
  function evaluate(
    member: CharacterKey,
    path: string[],
    onField: CharacterKey,
    input: States | ReadStates,
    t: number
  ) {
    const id = JSON.stringify([onField, member, path])
    let stat = stats.get(id)
    if (!stat) {
      if (stats.size >= MAX_STATS)
        return reference(
          member,
          path,
          typeof input === 'function' ? input(t, member) : input,
          onField
        )
      stat = { sheets: new Set(), values: new Map() }
      stats.set(id, stat)
    }
    const { sheets, values } = stat
    // A cold read always needs every sheet. A warm probe needs only observed ones.
    let key = ''
    if (values.size && sheets.size)
      key =
        typeof input === 'function'
          ? JSON.stringify(input(t, member, sheets))
          : stateKey(input, sheets)
    if (values.has(key)) return values.get(key)

    // A miss can take a new branch, including reads of previously absent sheets.
    const states = typeof input === 'function' ? input(t, member) : input
    if (!values.size && sheets.size) key = stateKey(states, sheets)
    if (prepared === null)
      prepared = replayTeamData(database, teamId, overrides)
    const team =
      prepared?.team ??
      getTeamDataWith(database, teamId, { ...overrides, states })
    if (!team?.[onField]) return undefined
    let plan = plans.get(onField)
    if (!plan) {
      plan = uiDataForTeam(
        { [onField]: team[onField], ...team },
        gender,
        onField,
        {},
        true
      )
      plans.set(onField, plan)
    }
    const target = plan[member]?.target
    if (!target) return undefined
    const before = sheets.size
    const resolve = prepared?.conditionalSheet
    for (const [ck, data] of Object.entries(team)) {
      const own = plan[ck as CharacterKey]!.target.data[0]
      const conditional = resolve
        ? {}
        : mergeData(
            data.flatMap((d) =>
              d.conditional ? [{ conditional: d.conditional }] : []
            )
          ).conditional
      // Never carry a resolved sheet (including absence) across stat misses.
      own.conditional = new Proxy(conditional ?? {}, {
        get(obj, sheet) {
          if (typeof sheet === 'string') {
            sheets.add(sheet)
            if (resolve && !(sheet in obj))
              Reflect.set(
                obj,
                sheet,
                resolve(ck as CharacterKey, sheet, states)
              )
          }
          return Reflect.get(obj, sheet)
        },
      })
    }
    // Reset nodes (including nested resetData contexts) for this evaluation.
    // The team wiring, lazy targets and operand order stay unchanged.
    const fresh = target.data.reduceRight(
      (parent, data) => parent.child(data),
      new UIData(undefined, undefined)
    )
    const value = fresh.get({ ...read(), path }).value
    const out =
      typeof value === 'number' && Number.isFinite(value) ? value : undefined
    if (sheets.size !== before) {
      // A newly taken branch can discover additional dependencies.
      for (const old of values.keys()) keyChars -= old.length
      values.clear()
      key = stateKey(states, sheets)
    }
    if (keyChars + key.length > MAX_KEY_CHARS) {
      for (const entry of stats.values()) entry.values.clear()
      keyChars = 0
    }
    if (key.length <= MAX_KEY_CHARS) {
      if (values.size >= MAX_VALUES_PER_STAT) {
        const oldest = values.keys().next().value!
        keyChars -= oldest.length
        values.delete(oldest)
      }
      values.set(key, out)
      keyChars += key.length
    }
    return out
  }
  const calculate: RotationCalculation = (member, path, states, onField) =>
    evaluate(member, path, onField, states, 0)
  calculate.fromSnapshot = (member, path, onField, t, readStates) =>
    evaluate(member, path, onField, readStates, t)
  calculate.damage = reference.damage
  return calculate
}
