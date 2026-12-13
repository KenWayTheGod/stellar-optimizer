import type { CharacterKey } from '@genshin-optimizer/gi/consts'
import type { SimulationResult } from './simulationTypes'
import type {
  SimBuffOwner,
  SimBuffWindow,
  SimCountedBuff,
  SimHit,
} from './types'

export type BuffRef = { owner: SimBuffOwner; path: string[] }

/** A buff's key: its owner and path (`sameRef` as one string) */
export const refKey = (a: { owner: string; path: string[] }) =>
  `${a.owner}|${a.path.join('.')}`

/** A hitlag window's end so far, and the enemy's pause read last (`extendHitlagEnd`) */
export type HitlagEnd = { end: number; enemyPauseEnd: number }

/**
 * A hitlag window's end for a character: lengthened by the pauses in it, read in order from the
 * `from`th (the character's own, or the enemy's for an enemy window). Updates `at` and returns it
 */
export function extendHitlagEnd(
  window: SimBuffWindow,
  character: CharacterKey,
  pauses: readonly Pick<
    SimHit,
    'characterKey' | 't' | 'animationPause' | 'enemyAnimationPause'
  >[],
  from: number,
  at: HitlagEnd
) {
  for (let i = from; i < pauses.length; i++) {
    const pause = pauses[i]
    if (
      (window.hitlag === 'enemy' || pause.characterKey === character) &&
      pause.t >= window.start &&
      pause.t < at.end
    ) {
      if (window.hitlag === 'enemy') {
        const next =
          pause.t + (pause.enemyAnimationPause ?? pause.animationPause ?? 0)
        at.end += Math.max(0, next - Math.max(pause.t, at.enemyPauseEnd))
        at.enemyPauseEnd = Math.max(at.enemyPauseEnd, next)
      } else at.end += pause.animationPause ?? 0
    }
  }
  return at
}

/** A buff's state from its windows on at a moment ('' when none is) */
export function windowsValue(path: string[], on: SimBuffWindow[]) {
  if (!on.length) return ''
  // stacking windows (e.g. Columbina's A1, one per Gravity Interference): the count
  if (
    on.every((w) => w.value === '1') &&
    (path[1]?.toLowerCase().includes('stack') ||
      on.some((w) => w.max !== undefined))
  )
    return `${Math.min(Math.max(...on.map((w) => w.max ?? 3)), on.length)}`
  return on.reduce((latest, w) => (w.start >= latest.start ? w : latest)).value
}

/** Append every modelled buff ref in `sim` not already in `known` (in simulation order). */
export function collectBuffRefs(
  sim: SimulationResult,
  refs: BuffRef[],
  known: Set<string>
) {
  const add = (b: BuffRef) => {
    if (b.path[1]?.startsWith('_')) return
    const key = refKey(b)
    if (known.has(key)) return
    known.add(key)
    refs.push({ owner: b.owner, path: b.path })
  }
  for (const b of sim.simOnlyBuffs ?? []) add(b)
  for (const b of sim.buffWindows) add(b)
  for (const b of sim.countedBuffs) add(b)
  for (const h of sim.hits) for (const b of h.states ?? []) add(b)
}

// Stable start order preserves the last registered winner on ties. Never sort sim.buffWindows.
function indexWindows(windows: SimBuffWindow[]) {
  windows.sort((a, b) => a.start - b.start)
  const ends = new Float64Array(windows.length)
  let latest = Number.NEGATIVE_INFINITY
  for (let i = 0; i < windows.length; i++) {
    const w = windows[i]
    // Only endAt knows the recipient's pauses. A raw end cannot rule this window out.
    latest = Math.max(latest, w.hitlag ? Number.POSITIVE_INFINITY : w.end)
    ends[i] = latest
  }
  return ends
}

/** Only for a finished sample. Cast snapshots can seek backwards between consecutive hits. */
export function indexedAttackStates(
  refs: BuffRef[],
  keys: string[],
  blank: (boolean | undefined)[],
  windowsOf: Map<string, SimBuffWindow[]>,
  countedOf: Map<string, SimCountedBuff[]>,
  endAt: (window: SimBuffWindow, character: CharacterKey) => number
) {
  const positions = new Map<string, number>()
  const timed: {
    slot: number
    windows: SimBuffWindow[]
    ends: Float64Array
  }[] = []
  const counted: { slot: number; buffs: SimCountedBuff[] }[] = []
  for (let slot = 0; slot < keys.length; slot++) {
    if (blank[slot]) continue
    const key = keys[slot]
    positions.set(key, slot)
    const buffs = countedOf.get(key)
    if (buffs?.length) counted.push({ slot, buffs })
    else {
      const windows = windowsOf.get(key)
      if (windows) timed.push({ slot, windows, ends: indexWindows(windows) })
    }
  }
  const empty = keys.map(() => '')
  const on: SimBuffWindow[] = []
  return (hit: SimHit, index: number) => {
    const values = empty.slice()
    const { t, characterKey } = hit
    for (const { slot, windows, ends } of timed) {
      let lo = 0
      let hi = ends.length
      while (lo < hi) {
        const mid = (lo + hi) >>> 1
        if (ends[mid] <= t) lo = mid + 1
        else hi = mid
      }
      on.length = 0
      for (let i = lo; i < windows.length; i++) {
        const w = windows[i]
        if (w.start > t) break
        if (
          (!w.recipient || w.recipient === characterKey) &&
          t < endAt(w, characterKey)
        )
          on.push(w)
      }
      if (on.length) values[slot] = windowsValue(refs[slot].path, on)
    }
    for (const { slot, buffs } of counted)
      for (const buff of buffs)
        if (buff.hits.has(index)) {
          values[slot] = buff.value
          break
        }
    // Hit-local overrides win, including an explicit off. The first entry for each key wins.
    const states = hit.states
    if (states)
      for (let i = states.length - 1; i >= 0; i--) {
        const slot = positions.get(refKey(states[i]))
        if (slot !== undefined) values[slot] = states[i].value
      }
    return values
  }
}
