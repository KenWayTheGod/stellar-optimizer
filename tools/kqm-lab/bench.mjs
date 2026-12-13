import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { Session } from 'node:inspector/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'
import { build } from 'esbuild'

// Transform fixtures and instrument only the in-memory esbuild inputs. Run from the site root.
const [fixture = 'ayaka', mode = 'base', count = '1'] = process.argv.slice(2)
const full = fixture !== 'flins' || !!process.env.FULL
const expectsScreens =
  fixture === 'flins' && ['rust', 'reuse', 'control', 'packed', 'production'].includes(mode) && !process.env.NO_SCREEN
globalThis.mode = mode
if (
  !['base', 'production', 'control', 'js', 'packed', 'wasm', 'rust', 'reuse'].includes(mode)
)
  throw Error(mode)
mkdirSync('tools/kqm-lab/tmp', { recursive: true })
if (mode === 'rust' || mode === 'wasm' || mode === 'reuse') {
  execFileSync('rustc', [
    '--edition=2021',
    '--crate-type',
    'cdylib',
    '--target',
    'wasm32-unknown-unknown',
    '-C',
    'opt-level=3',
    '-C',
    'panic=abort',
    '-C',
    'link-arg=--export-table',
    '-C',
    'link-arg=--growable-table',
    '-C',
    'strip=symbols',
    'engine/tools/kqm/screen.rs',
    '-o',
    'tools/kqm-lab/tmp/screen.wasm',
  ])
  globalThis.binary = readFileSync('tools/kqm-lab/tmp/screen.wasm')
}
const src = 'engine/packages/optimizers/kqm/src'
const tests = {
  ayaka: 'kqmTestTeam',
  flins: 'kqmScreen.slow.test',
  skirk: 'kqmEnergyMoves.slow.test',
}
const file = join(src, 'tests', tests[fixture] + '.ts')
let input = readFileSync(file, 'utf8').replace(/^import .* from 'vitest'$/m, '')
if (fixture === 'ayaka')
  input =
    input.split('export function expectKqms')[0] +
    'export async function execute(){ const { database,teamId,teamOpt }=setup(); teamOpt.kqm.fullSearch=true; return optimizeTeamKqm({database,teamId,teamOpt,gender:"F",maxRounds:2,inline:true}) }'
if (fixture === 'skirk')
  input =
    input.split('function setupAutomatic')[0] +
    'export async function execute() { ' +
    input
      .split('(rotation average):')[1]
      .split('async () => {')[1]
      .split('// Rotation damage')[0] +
    'return result }'
if (fixture === 'flins')
  input =
    input.split("describe('")[0] +
    'export async function execute(){ const database = ' +
    input
      .split('const database = ')[1]
      .split('expect(result)')[0]
      .replace('      replay,', '      replay, inline:true,') +
    'return result }'
if (process.env.FULL)
  input = input.replace('weaponList: 2,', 'weaponList: 2, fullSearch:true,')
const config = {
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  write: false,
  tsconfig: 'tsconfig.base.json',
  plugins: [
    {
      name: 'lab',
      setup(b) {
        if (mode === 'production') {
          // Compare just the exact traversal, keeping the scorer and screening identical.
          if (process.env.MIXED === 'js')
            b.onLoad({ filter: /wasmScore\.ts$/ }, ({ path }) => ({
              loader: 'ts',
              contents: readFileSync(path, 'utf8').replace('runtime?.mixedTier', 'undefined'),
            }))
          if (!process.env.POOL && (process.env.UNIFORM || process.env.MIXED))
            b.onLoad({ filter: /exactTier\.ts$/ }, ({ path }) => ({
              loader: 'ts',
              contents: readFileSync(path, 'utf8')
                .replace(
                  'problem.uniformTier(uniformCtx,',
                  "globalThis.measure('rustUniform', problem.uniformTier, uniformCtx,"
                )
                .replace(
                  /problem\.uniformTier(?=\s*\))/,
                  process.env.UNIFORM === 'js' ? 'false' : '$&'
                )
                .replace(
                  'problem.mixedTier.search(',
                  "globalThis.measure('rustMixed', problem.mixedTier.search,"
                )
                .replace(
                  'branch(loR0, hiR0, lo50, hi50)',
                  "globalThis.measure(mixed ? 'jsMixed' : 'jsUniform', branch, loR0, hiR0, lo50, hi50)"
                ),
            }))
          b.onLoad({ filter: /wasmScreen\.ts$/ }, ({ path }) => ({
            loader: 'ts',
            contents: process.env.NO_SCREEN
              ? 'export function screenRuntime() { return undefined }'
              : readFileSync(path, 'utf8').replace('const total = screen(index)', 'globalThis.lab.screens++; const total = screen(index)'),
          }))
        }
        // Expose only the test bundle's internal helpers, without changing the solver API.
        b.onResolve({ filter: /^lab:helpers$/ }, () => ({
          path: 'helpers',
          namespace: 'lab',
        }))
        b.onLoad({ filter: /^helpers$/, namespace: 'lab' }, () => ({
          resolveDir: join(
            process.cwd(),
            'engine/packages/optimizers/character/src/kqm'
          ),
          contents: `
            export {kqmStatValues} from './pieces.ts'
            export {scoreAt} from './problem.ts'
            export {pieceSpecs,SUBSTAT_INDEX,tierStats} from './tierPieces.ts'
            export {kqmTier,kqmRollValue} from './standards.ts'
          `,
        }))
        // Keep the original source builder for the baseline and parser-based prototypes.
        if (mode !== 'production') {
          b.onLoad({ filter: /kqmBuild\.ts$/ }, ({ path }) => ({
            loader: 'ts',
            contents: readFileSync(path, 'utf8')
              .replace('mergeIdentical, prod', 'mergeIdentical, precomputeSource, prod')
              .replace('const graph = kqmFormulaIR(formulas)', `
                const scales = new Set<string>()
                const source = precomputeSource(formulas, {}, (r) => {
                  scales.add(r.path[1])
                  return r.path[1]
                }, 1)`)
              .replace('    graph,', '    source,')
              .replace('scales: graph.columns', 'scales: [...scales]'),
          }))
        }
        if (mode !== 'base' && mode !== 'production') {
          b.onLoad(
            { filter: /[\\/]kqm[\\/](search|problem)\.ts$/ },
            ({ path }) => {
              let code = readFileSync(path, 'utf8')
              if (path.endsWith('search.ts')) {
                code =
                  'import {attach} from "' +
                  join(process.cwd(), 'tools/kqm-lab/attach.js').replaceAll(
                    '\\',
                    '/'
                  ) +
                  '"\n' +
                  code
                code = code.replace(
                  'const choices = distinctMains',
                  'problem=attach(problem,sets,mainValues);const choices = distinctMains'
                )
                code = code
                  .replace('const screenScore =', 'const originalScreen =')
                  .replace(
                    'const kept = choices',
                    `
          const screenScore=m=>{
            const fast=(four<4||m.off) && problem.screen?.(m)
            if(!fast)return originalScreen(m)
            ${process.env.CHECK ? 'globalThis.check(fast,originalScreen(m),"screen")' : ''}
            return fast
          }
          const kept = choices`
                  )
              } else
                code = code.replace(
                  'return scoreFrom(problem, problem.valuesAt(stats))',
                  `
        if(problem.fast){
          const score=problem.fast(stats)
          ${process.env.CHECK ? 'globalThis.check(score,scoreFrom(problem,problem.valuesAt(stats)),"score")' : ''}
          return score
        }
        return scoreFrom(problem,problem.valuesAt(stats))`
                )
              return { contents: code, loader: 'ts' }
            }
          )
        }
        b.onLoad(
          { filter: /(kqmRunSettings|kqmRunProblems|kqmRunSearches)\.ts$/ },
          ({ path }) => {
            let code = readFileSync(path, 'utf8')
            for (const fn of [
              'buildKqmProblem',
              'searchSet',
              'compile',
              'replayRaw',
              'calculateEnergyRecharge',
              'withFavoniusCrit',
            ])
              code = code.replace(
                fn + '(',
                'globalThis.measure("' + fn + '",' + fn + ','
              )
            return { contents: code, loader: 'ts' }
          }
        )
      },
    },
  ],
}
const pool = process.env.POOL
const workers = []
const setHashes = []
if (pool) {
  const [builders, searches] = pool.split(',').map(Number)
  if (
    !builders ||
    !searches ||
    process.env.CHECK ||
    count !== '1' ||
    fixture !== 'flins'
  )
    throw Error('Use POOL=builders,searches for a single unchecked Flins run')
  Object.defineProperty(globalThis, 'localStorage', {
    value: {
      getItem: (k) =>
        k === 'kqm_build_threads'
          ? JSON.stringify({ mode: 'custom', builders, searches })
          : null,
    },
  })
  input =
    "import {kqmBuildWorkers} from '../kqmBuildPool';import {backgroundKqmReplay} from '../kqmReplayClient';\n" +
    input
  input = input
    .replace(
      'const replay = writtenKqmReplay(',
      'const player = backgroundKqmReplay('
    )
    .replace(
      'replay, inline:true,',
      'replay:player.replay, builders:kqmBuildWorkers,'
    )
    .replace('return result }', 'player.close();return result }')
  const urls = new Map()
  for (const entry of ['kqmBuild.worker', 'kqmReplay.worker', 'worker']) {
    const path =
      entry === 'worker' ? 'engine/packages/optimizers/character/src/kqm' : src
    const { outputFiles } = await build({
      ...config,
      entryPoints: [path + '/' + entry + '.ts'],
    })
    const filename = 'tools/kqm-lab/tmp/' + mode + '-' + entry + '.mjs'
    writeFileSync(
      filename,
      `
     import {parentPort,workerData} from "node:worker_threads"
     Object.assign(globalThis,workerData)
     globalThis.self=globalThis
     globalThis.postMessage=data=>parentPort.postMessage({data,used:process.memoryUsage().heapUsed,screens:lab.screens})
     parentPort.on("message",data=>self.onmessage({data}))
   ` + outputFiles[0].text
    )
    urls.set(entry + '.ts', pathToFileURL(filename))
  }
  globalThis.Worker = class {
    constructor(url) {
      const entry = url.pathname.split('/').pop()
      const stats = { entry, jobs: 0, heapMiB: 0, screens: 0 }
      workers.push(stats)
      this.thread = new Worker(urls.get(entry), {
        workerData: {
          mode,
          binary: globalThis.binary,
          lab: { ...globalThis.lab },
        },
      })
      this.thread.on('message', ({ data, used, screens }) => {
        if (entry === 'worker.ts' && data.type === 'done')
          setHashes.push(createHash('sha256').update(JSON.stringify(data.result ?? null)).digest('hex'))
        stats.jobs++
        stats.heapMiB = Math.max(stats.heapMiB, Math.round(used / 2 ** 20))
        stats.screens = screens
        this.onmessage({ data })
      })
    }
    postMessage(data) {
      this.thread.postMessage(data)
    }
    terminate() {
      this.thread.terminate()
    }
  }
}
const bundle = await build({
  ...config,
  stdin: {
    contents: input,
    resolveDir: join(process.cwd(), src, 'tests'),
    loader: 'ts',
  },
})
const filename = 'tools/kqm-lab/tmp/' + fixture + '-' + mode + '.mjs'
writeFileSync(filename, bundle.outputFiles[0].contents)
const { execute } = await import(pathToFileURL(filename))
for (let i = 0; i < Number(count); i++) {
  const stats = {},
    sizes = []
  const lab = (globalThis.lab = {
    before: 0,
    after: 0,
    compiler: 0,
    screens: 0,
    fallbacks: 0,
    checked: 0,
  })
  globalThis.check = (a, b, name) => {
    if (!Object.is(a.total, b.total) || !Object.is(a.deficit, b.deficit))
      throw Error(name + ' ' + JSON.stringify({ a, b }))
    lab.checked++
  }
  const trace = createHash('sha256')
  const digest = (x) =>
    createHash('sha256').update(JSON.stringify(x)).digest('hex').slice(0, 16)
  globalThis.measure = (name, fn, ...args) => {
    const s = (stats[name] ??= { n: 0, ms: 0 })
    const start = performance.now()
    const value = fn(...args)
    s.n++
    s.ms += performance.now() - start
    if (name === 'buildKqmProblem')
      sizes.push(value.graph?.ops.length ?? value.source.length)
    if (name === 'searchSet') trace.update(JSON.stringify(value ?? null))
    if (process.env.REPLAYS && name === 'replayRaw' && !pool)
      console.log({
        input: digest(args),
        gear: digest(args[0].gear),
        output: digest(value),
        time: Math.round(performance.now() - start),
      })
    return value
  }
  const session = new Session()
  if (process.env.PROFILE) {
    session.connect()
    await session.post('Profiler.enable')
    await session.post('Profiler.setSamplingInterval', { interval: 2000 })
    await session.post('Profiler.start')
  }
  global.gc?.()
  const start = performance.now()
  const r = await execute().catch((e) => {
    console.error(e.message, e.stack?.slice(0, 300))
    process.exit(1)
  })
  const ms = performance.now() - start
  if (process.env.PROFILE) {
    const { profile } = await session.post('Profiler.stop')
    session.disconnect()
    const hits = {}
    for (const n of profile.nodes) {
      const f = n.callFrame
      const id =
        f.functionName || (f.url ? 'line ' + f.lineNumber : 'generated')
      hits[id] = (hits[id] ?? 0) + n.hitCount
    }
    console.log(
      Object.entries(hits)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 25)
    )
  }
  const peakMiB = Math.round(process.resourceUsage().maxRSS / 1024)
  const hash = createHash('sha256')
    .update(JSON.stringify(r))
    .digest('hex')
    .slice(0, 16)
  const traceHash = trace.digest('hex').slice(0, 16)
  const screens = pool
    ? workers.reduce((n, w) => n + w.screens, 0)
    : lab.screens
  if (expectsScreens && !screens)
    throw Error('Missing tier screen instrumentation')
  if (!pool && (!stats.searchSet || !stats.buildKqmProblem))
    throw Error('Missing stage instrumentation')
  if (process.env.MIXED && !stats[process.env.MIXED === 'js' ? 'jsMixed' : 'rustMixed'])
    throw Error('No mixed traversal measured')
  if (process.env.CHECK && !lab.checked) throw Error('No comparisons performed')
  if (process.env.EXPECT && process.env.EXPECT !== hash)
    throw Error('Result changed to ' + hash)
  if (process.env.TRACE && process.env.TRACE !== traceHash)
    throw Error('Search trace changed to ' + traceHash)
  if (pool) {
    if (
      !workers.some((w) => w.entry === 'worker.ts' && w.jobs > 0) ||
      !workers.some((w) => w.entry === 'kqmBuild.worker.ts' && w.jobs > 0)
    )
      throw Error('Inline fallback')
    console.log({
      pool,
      fixture,
      full,
      mode,
      ms,
      peakMiB,
      hash,
      trace: createHash('sha256').update(setHashes.sort().join('')).digest('hex').slice(0, 16),
      sets: setHashes.length,
      total: r.after.total,
      workers,
    })
    break
  }
  global.gc?.()
  console.log({
    fixture,
    full,
    mode,
    i,
    ms,
    peakMiB,
    liveMiB: Math.round(process.memoryUsage().heapUsed / 2 ** 20),
    stats,
    [mode === 'production' ? 'maxOps' : 'maxChars']: Math.max(...sizes),
    [mode === 'production' ? 'sumOps' : 'sumChars']: sizes.reduce((a, b) => a + b, 0),
    total: r.after.total,
    hash,
    trace: traceHash,
    lab,
  })
}
