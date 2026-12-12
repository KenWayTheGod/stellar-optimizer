import type { Snapshot, SnapshotScope } from '@genshin-optimizer/engine/team'
import { databaseSnapshot } from '@genshin-optimizer/engine/team'
import type { GenderKey } from '@genshin-optimizer/gi/consts'
import type { ArtCharDatabase } from '@genshin-optimizer/gi/db'
import {
  KqmSearchCancelled,
  kqmThreadPlan,
  kqmWorkersBusy,
  releaseKqmWorkers,
  saveKqmThreads,
  yieldTask,
} from '@genshin-optimizer/gi/solver'
import {
  type InvestJob,
  type InvestResult,
  runInvestmentJob,
} from './investment'
import type { KqmBuildSettings, KqmBuiltProblem } from './kqmBuild'
import { buildKqmProblem } from './kqmBuild'
import type { KqmBuilders } from './kqmTypes'

/*
 * The KQM problems' builders (and parallel investment evaluators): a problem (`buildKqmProblem`)
 * or investment evaluation (`runInvestmentJob`) runs in a pool of workers, several at once, each
 * with a copy of the page's database (sent once per run, when it changed), so the page stays
 * smooth and runs use multiple CPU cores. Without workers (tests, or a worker that fails to load)
 * the same work runs here, one at a time.
 */

export type KqmBuildCommand =
  | {
      type: 'data'
      /** Which copy of the database it is (`snapshot`) */
      key: string
      dbIndex: 1 | 2 | 3 | 4
      entries: Record<string, string>
    }
  | {
      type: 'build'
      id: number
      key: string
      teamId: string
      gender: GenderKey
      settings: KqmBuildSettings
    }
  | {
      type: 'invest'
      id: number
      key: string
      job: InvestJob
    }
export type KqmBuildReply =
  | { type: 'built'; id: number; built?: KqmBuiltProblem }
  | { type: 'invested'; id: number; result?: InvestResult }
  | { type: 'missing'; id: number }
  | { type: 'error'; id: number; message: string }

interface BuildJob {
  kind: 'build'
  id: number
  database: ArtCharDatabase
  snapshot: Snapshot
  teamId: string
  gender: GenderKey
  settings: KqmBuildSettings
  isCancelled: () => boolean
  retried?: boolean
  resolve: (built: KqmBuiltProblem | undefined) => void
  reject: (e: unknown) => void
}
interface InvestPoolJob {
  kind: 'invest'
  id: number
  database: ArtCharDatabase
  snapshot: Snapshot
  job: InvestJob
  isCancelled: () => boolean
  retried?: boolean
  resolve: (result: InvestResult | undefined) => void
  reject: (e: unknown) => void
}
type PoolJob = BuildJob | InvestPoolJob

interface Slot {
  worker: Worker
  /** The database copy it has */
  key?: string
  job?: PoolJob
}

let slots: Slot[] = []
let failed = false
const queue: PoolJob[] = []
let nextId = 1
let idleTimer: ReturnType<typeof setTimeout> | undefined
let inlineRunning = false
/** Unused builders are dropped after this long */
const IDLE_MS = 30_000

export { kqmThreadPlan }

export function setKqmThreads(choice: Parameters<typeof saveKqmThreads>[0]) {
  saveKqmThreads(choice)
  if (!kqmBuildersBusy()) dropBuilders()
  if (!kqmWorkersBusy()) releaseKqmWorkers()
}
// Dev only: workers run the code they were started with, so drop them on hot replacement
// (this library is typed as CommonJS; the app's bundler and the tests load it as a module)
// @ts-expect-error TS1470
;(import.meta as { hot?: { dispose: (cb: () => void) => void } }).hot?.dispose(
  () => dropBuilders()
)

function poolSize() {
  return kqmThreadPlan().builders
}

// Investment workers each run a full optimization and replay.
function maxInvestWorkers() {
  const memory =
    (globalThis.navigator as { deviceMemory?: number } | undefined)
      ?.deviceMemory ?? 8
  return memory >= 8 ? 4 : memory >= 4 ? 2 : 1
}
function investPoolSize() {
  return Math.max(1, Math.min(poolSize(), maxInvestWorkers()))
}
const workersUsable = () => !failed && typeof Worker !== 'undefined'

/** How many investment evaluations can execute concurrently across the warm worker pool */
export function kqmInvestmentConcurrency() {
  return workersUsable() ? investPoolSize() : 1
}

function dropBuilders() {
  for (const slot of slots) slot.worker.terminate()
  slots = []
}

/**
 * Unused builders dropped, unless a run's searches still go on: the run then asks for problems
 * again, and builders started anew beside its busy search workers crashed the tab (out of memory)
 */
function dropIdleBuilders() {
  if (kqmWorkersBusy()) idleTimer = setTimeout(dropIdleBuilders, IDLE_MS)
  else if (!kqmBuildersBusy()) dropBuilders()
}

/** Terminate excess idle workers beyond `maxSlots` to immediately reclaim V8 cage memory. */
function trimIdleBuilders(maxSlots: number) {
  for (let i = slots.length - 1; i >= maxSlots; i--) {
    if (slots[i].job) continue
    slots[i].worker.terminate()
    slots.splice(i, 1)
  }
}

/** Problems are queued or being built */
export function kqmBuildersBusy() {
  return queue.length > 0 || slots.some((s) => s.job)
}

/** Ends the builders once a run is over, after `afterMs` unused (what they hold is large) */
export function releaseKqmBuilders(afterMs = 0) {
  clearTimeout(idleTimer)
  if (kqmBuildersBusy()) {
    if (afterMs <= 0) trimIdleBuilders(0)
    idleTimer = setTimeout(() => releaseKqmBuilders(afterMs), 1000)
  } else if (afterMs > 0) idleTimer = setTimeout(dropBuilders, afterMs)
  else dropBuilders()
}

/**
 * A run's problem builder: `build` gives a problem as `buildKqmProblem` would here, built in a
 * worker. The database is copied when the first problem is asked for.
 */
export function kqmProblemBuilder(
  database: ArtCharDatabase,
  isCancelled: () => boolean
) {
  let copy: Snapshot | undefined
  let copyTeamId: string | undefined
  return {
    build(
      teamId: string,
      gender: GenderKey,
      settings: KqmBuildSettings
    ): Promise<KqmBuiltProblem | undefined> {
      clearTimeout(idleTimer)
      if (!workersUsable())
        return inlineBuild(database, teamId, gender, settings, isCancelled)
      if (!copy || copyTeamId !== teamId) {
        copy = databaseSnapshot(database, {
          teamId,
          artifacts: 'team',
          omitTeamAttacks: true,
        })
        copyTeamId = teamId
      }
      const snapshot = copy
      return new Promise((resolve, reject) => {
        queue.push({
          kind: 'build',
          id: nextId++,
          database,
          snapshot,
          teamId,
          gender,
          settings,
          isCancelled,
          resolve,
          reject,
        })
        try {
          const limit = poolSize()
          trimIdleBuilders(limit)
          startBuilders(neededBuilders(limit))
        } catch {
          buildersBroke()
        }
        if (workersUsable()) dispatch()
        else void runInline()
      })
    },
  }
}

/**
 * Runs one KQM or Inventory investment evaluation on the warm worker pool (several in parallel
 * across CPU cores, 0ms main-thread blocking). Falls back inline in test environments.
 */
export function runInvestmentInPool(
  database: ArtCharDatabase,
  job: InvestJob,
  isCancelled: () => boolean = () => false
): Promise<InvestResult | undefined> {
  clearTimeout(idleTimer)
  if (!workersUsable()) return inlineInvest(database, job, isCancelled)
  const scope: SnapshotScope =
    job.mode === 'kqm'
      ? { teamId: job.teamId, artifacts: 'team', omitTeamAttacks: true }
      : {
          teamId: job.teamId,
          artifacts: 'team',
          extraArtifactIds: Object.values(job.result.builds).flatMap((b) =>
            Object.values(b ?? {})
          ),
          extraWeaponIds: Object.values(job.result.weapons ?? {}),
        }
  const snapshot = databaseSnapshot(database, scope)
  return new Promise((resolve, reject) => {
    queue.push({
      kind: 'invest',
      id: nextId++,
      database,
      snapshot,
      job,
      isCancelled,
      resolve,
      reject,
    })
    try {
      const limit = investPoolSize()
      // Reclaim memory from excess idle KQM build workers (e.g. 8-thread KQM -> 4-thread invest)
      trimIdleBuilders(limit)
      startBuilders(neededBuilders(limit))
    } catch {
      buildersBroke()
    }
    if (workersUsable()) dispatch()
    else void runInline()
  })
}

/**
 * Builders for the work waiting, up to `limit`: each new one is a whole JavaScript engine, and one
 * started while a run's other workers fill the renderer's memory can crash the tab
 */
const neededBuilders = (limit: number) =>
  Math.min(limit, slots.filter((s) => s.job).length + queue.length)

function startBuilders(target = poolSize()) {
  while (slots.length < target) {
    const slot: Slot = {
      // @ts-expect-error TS1470 (as above: loaded as a module)
      worker: new Worker(new URL('./kqmBuild.worker.ts', import.meta.url), {
        type: 'module',
      }),
    }
    slot.worker.onmessage = ({ data }: MessageEvent<KqmBuildReply>) =>
      onReply(slot, data)
    slot.worker.onerror = (e) => {
      e.preventDefault?.()
      buildersBroke()
    }
    slots.push(slot)
  }
}

/** A builder failed (did not load): the work runs here */
function buildersBroke() {
  if (failed) return
  failed = true
  const running = slots.flatMap((s) => (s.job ? [s.job] : []))
  dropBuilders()
  queue.unshift(...running)
  void runInline()
}

function nextJob(allowInvest = true): PoolJob | undefined {
  for (let i = 0; i < queue.length; ) {
    const job = queue[i]
    if (job.isCancelled()) {
      queue.splice(i, 1)
      job.reject(new KqmSearchCancelled())
      continue
    }
    if (!allowInvest && job.kind === 'invest') {
      i++
      continue
    }
    queue.splice(i, 1)
    return job
  }
  return undefined
}

function send(slot: Slot, job: PoolJob) {
  slot.job = job
  if (slot.key !== job.snapshot.key) {
    const { key, dbIndex, entries } = job.snapshot
    slot.worker.postMessage({
      type: 'data',
      key,
      dbIndex,
      entries,
    } satisfies KqmBuildCommand)
    slot.key = key
  }
  if (job.kind === 'build') {
    slot.worker.postMessage({
      type: 'build',
      id: job.id,
      key: job.snapshot.key,
      teamId: job.teamId,
      gender: job.gender,
      settings: job.settings,
    } satisfies KqmBuildCommand)
  } else {
    slot.worker.postMessage({
      type: 'invest',
      id: job.id,
      key: job.snapshot.key,
      job: job.job,
    } satisfies KqmBuildCommand)
  }
}

/** Another tab or window in front: nothing is drawn, and a task queued to draw waits long */
const pageHidden = () => globalThis.document?.visibilityState === 'hidden'

function runJobInline(job: PoolJob) {
  if (job.kind === 'build') {
    return inlineBuild(
      job.database,
      job.teamId,
      job.gender,
      job.settings,
      job.isCancelled
    ).then(job.resolve, job.reject)
  }
  return inlineInvest(job.database, job.job, job.isCancelled).then(
    job.resolve,
    job.reject
  )
}

function dispatch() {
  const investCap = investPoolSize()
  let activeInvest = slots.filter((s) => s.job?.kind === 'invest').length
  for (const slot of slots) {
    if (slot.job) continue
    const job = nextJob(activeInvest < investCap)
    if (!job) break
    if (job.kind === 'invest') activeInvest++
    try {
      send(slot, job)
    } catch {
      // (settings a worker cannot be sent: that job runs here)
      slot.job = undefined
      if (job.kind === 'invest') activeInvest--
      void runJobInline(job)
    }
  }
  if (!queue.length && slots.every((s) => !s.job)) {
    clearTimeout(idleTimer)
    idleTimer = setTimeout(dropIdleBuilders, IDLE_MS)
  }
}

function onReply(slot: Slot, reply: KqmBuildReply) {
  const job = slot.job
  slot.job = undefined
  if (!job || job.id !== reply.id) return dispatch()
  switch (reply.type) {
    case 'built':
      if (job.kind === 'build') job.resolve(reply.built)
      break
    case 'invested':
      if (job.kind === 'invest') job.resolve(reply.result)
      break
    case 'missing':
      // (it lost its copy: retry once, otherwise fall back inline to avoid an infinite IPC loop)
      slot.key = undefined
      if (!job.retried) {
        job.retried = true
        queue.unshift(job)
      } else {
        void runJobInline(job)
      }
      break
    case 'error':
      // (as run here: the same error, or the result when only the worker failed; a cancelled job
      // is not run)
      void runJobInline(job)
      break
  }
  dispatch()
}

async function inlineBuild(
  database: ArtCharDatabase,
  teamId: string,
  gender: GenderKey,
  settings: KqmBuildSettings,
  isCancelled: () => boolean
) {
  if (!pageHidden()) await yieldTask()
  if (isCancelled()) throw new KqmSearchCancelled()
  return buildKqmProblem(database, teamId, gender, settings)
}

async function inlineInvest(
  database: ArtCharDatabase,
  job: InvestJob,
  isCancelled: () => boolean
) {
  if (!pageHidden()) await yieldTask()
  if (isCancelled()) throw new KqmSearchCancelled()
  return runInvestmentJob(database, job, isCancelled)
}

/** The queue run here, one at a time (the workers failed) */
async function runInline() {
  if (inlineRunning) return
  inlineRunning = true
  try {
    for (let job = nextJob(); job; job = nextJob()) {
      await runJobInline(job)
    }
  } finally {
    inlineRunning = false
  }
}

export const kqmBuildWorkers: KqmBuilders = {
  builder: kqmProblemBuilder,
  release: releaseKqmBuilders,
}
