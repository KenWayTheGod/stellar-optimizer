export type KqmThreadChoice =
  | { mode: 'auto' | 'performance' }
  | { mode: 'custom'; builders: number; searches: number }

const STORAGE_KEY = 'kqm_build_threads'
const positive = (n: unknown): n is number =>
  typeof n === 'number' && Number.isSafeInteger(n) && n > 0

function readChoice(): KqmThreadChoice {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY)
    if (raw) {
      const saved = JSON.parse(raw)
      // Older versions stored only the builder count.
      if (positive(saved))
        return {
          mode: 'custom',
          builders: saved,
          searches: kqmThreadPlan({ mode: 'auto' }).searches,
        }
      if (saved?.mode === 'performance') return { mode: 'performance' }
      if (
        saved?.mode === 'custom' &&
        positive(saved.builders) &&
        positive(saved.searches)
      )
        return saved
    }
  } catch {
    // Storage may be disabled or contain an invalid preference.
  }
  return { mode: 'auto' }
}

export function saveKqmThreads(choice: KqmThreadChoice) {
  try {
    if (choice.mode === 'auto') globalThis.localStorage?.removeItem(STORAGE_KEY)
    else globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(choice))
  } catch {
    // The UI reads back the effective plan when storage is disabled.
  }
}

export function kqmThreadPlan(choice: KqmThreadChoice = readChoice()): {
  mode: KqmThreadChoice['mode']
  builders: number
  searches: number
  capacity: number
} {
  const cores = globalThis.navigator?.hardwareConcurrency || 4
  // Both independent queues need at least one consumer.
  const capacity = Math.max(2, cores)
  const budget = Math.max(2, cores - 1)
  const mode = choice.mode
  if (choice.mode === 'custom') {
    const builders = Math.min(capacity - 1, choice.builders)
    return {
      mode,
      capacity,
      builders,
      searches: Math.min(capacity - builders, choice.searches),
    }
  }
  const memory =
    (globalThis.navigator as { deviceMemory?: number } | undefined)
      ?.deviceMemory ?? 8
  const limit = memory >= 8 ? 4 : memory >= 4 ? 2 : 1
  const builders = Math.min(
    Math.ceil(budget / 2),
    mode === 'auto' ? limit : budget
  )
  const searches = Math.min(
    budget - builders,
    mode === 'auto' ? Math.min(limit, 3) : budget
  )
  return { mode, capacity, builders, searches }
}
