# KQM exact search migration

## KQM stat inputs

team/src/data.ts prepares fixed team inputs once per internal KQM candidate. kqmReplayCalculation.ts resolves only accessed conditional sheets per miss. Keep ordered states, avg, exclusions, empty team masks and missing teammate dependencies. Extra conditional layers use the original merge path. Fresh UIData and the bounded stat cache remain. No sim, search or Rust changes.

Node 24, node --expose-gc tools/kqm-lab/tmp/replay-statplan.mjs skirk production. STATPLAN_BASE=1 selects the saved working engine in tmp/statplan-source. One trace-free profile before this change found 263 samples under getTeamDataWith, 193 under UIData.get and 24 self in runUntil. For future work save a new reference and profile current code. Leave completed milestones alone.

Skirk Full, tmp/statplan-{before,after}.log. Team builds 2,969 to 15, character inputs 11,876 to 60, withValues clones 14,785 to 3,662. Same 452,755 node evaluations and 39,367 UIData instances. All prior traces matched plus ordered miss dependencies and outputs 03dedd7130d5a642. Misses 1.303 to 0.617 s, replay 5.45 to 4.75 s, overall 10.91 to 10.74 s, peak RSS 525 to 523 MiB. Single instrumented runs, timing inconclusive. Two writtenPlay cases, team spec/lib typechecks and scoped Biome passed.

## KQM live replay

Built-in KQM replays use gear/replayHits.ts and simHitListeners.ts under compactContexts. Keep eligibility aligned with gear/hitEffects.ts. Weapon hitKinds are optional, unrestricted by default. Dynamic predicates, effect state and frozen set counts stay simulation-local. Candidate windows use opens/holds, play changes require worn gear, and explicit piece counts override candidates for aura checks.

Node 24, node --expose-gc tools/kqm-lab/tmp/replay-dispatch.mjs skirk production. DISPATCH_BASE=1 selects the pre-dispatch working files in tmp/dispatch-source. In dispatch-{before,after}.log all prior hashes matched plus gear trace 4a7a626f5594f2e9 (hits, writes, windows, scheduling, resulting hit states). 82 plans. Including the probe, weapon visits 215,720 to 7,055, hit gear checks 1,213,653 to 560,291, set builds 191,406 to 614, damage filters 101,461 to 161, contexts 908,698 to 855,465. Gear hits excluding context reads ~240 to 179 ms, set lookup 89 to 16 ms, samples 4.59 to 4.23 s, replay 5.93 to 5.56 s, overall 11.59 to 11.04 s, peak RSS 516 to 524 MiB. Single instrumented runs, timing inconclusive. Six replayContexts tests, sim spec typecheck and scoped Biome passed. No Rust or search changes.

Internal KQM now uses frozen ReplayContext instances for built-in callbacks. simCore.ts supplies method factories once per simulation. simContext.ts binds each method on first read to the original time and actor. Keep the four live getters uncached and validate all captures on every request. simPlay.ts requests an enumerable action context for kit and frame-edit spreads. Custom kits and reactions stay eager. Future callbacks that spread contexts need the eager form too.

Skirk Full, Node 24, node --expose-gc tools/kqm-lab/tmp/replay-contexts.mjs skirk production. CTX_BASE=1 uses the saved pre-change working files in tmp/context-source. In context-{before,after}.log, 908,698 requests went from 254,241 eager contexts to 245,084 compact and 10,551 eager. Per-context functions (45 methods and 4 getters per eager context plus 437,186 lazy creations) fell from 12,457,809 to 954,185. Context time including lazy access 1.452 to 0.587 s, samples 7.30 to 5.92 s, replay 9.23 to 7.77 s, overall 16.74 to 15.51 s, peak RSS 523 to 506 MiB. One instrumented run each, timing inconclusive. All prior hashes matched, plus 483,975 kit callbacks interleaved with state writes (46005e13b85f3917) and simulation records (ffa72547526358f8). Four replayContexts tests, sim spec typecheck and scoped Biome passed. No queue, dispatch order, search or Rust changes.

writtenKqmReplay sets skipMeterSampling without external calculate/onPlay. Only built-in kit display polling is skipped. Keep createNightsoulPoll, explicit resource writes, custom kits, the one-time buff probe and public timelines intact.

Skirk Full, Node 24, node --expose-gc tools/kqm-lab/tmp/replay-meters.mjs skirk production (METER_BASE=1 for indexed meter-reference). In meter-{before,after}.log, 82 live simulations kept 246,945 events and 141,001 setState calls each run. Event order and HP trace 6139fb94ada2ae51 and all prior hashes matched. Display polls 259,655 to 0, reads 925,905 to 0, windows 33,374 to 0, sampler 517 to 0 ms. Samples 6.43 to 4.70 s, replay 8.53 to 6.11 s, overall 15.22 to 12.03 s, peak RSS 518 to 503 MiB. Single instrumented runs under varying load. Six kitMeters tests, sim/team spec typechecks and scoped Biome passed.

Production KQMS now uses problem.kqms through wasmKqms.ts and engine/tools/kqm/uniform/kqms.rs. kqms_exact handles ER, root cutoff, warm starts, crit splits, simplex branch-and-bound and unbudgeted exhaustive DFS. kqms_screen handles greedy placement and refinement. JS retains rarity, fixed rolls, caps, proofs, grouping, leftover allocation, final scoring and fallbacks. Clear problem.kqms to compare with JS allocation on the same scorer.

Node 24 single samples via tools/kqm-lab/tmp/kqms-build.mjs and node --expose-gc tools/kqm-lab/tmp/kqms-{js,rust}.mjs. Baseline uses pre-migration HEAD allocator files and the Wasm scorer. Five formula cases, Quick and exact searchSet with 0/2/4 Instructor pieces. All 265 exact returns matched (146e71c1b63b951d), including 250 cutoff rejections and 60 exhaustive calls. All 30 results matched (850b5e3a677a0679), 24 meeting constraints. Rust calls confirmed. JS to Rust after formula analysis through exact return 19.20 to 5.35 ms, overall 44.67 to 32.08 ms, peak process RSS 84.23 to 83.22 MiB. Timing inconclusive. Two focused problemDag tests include a winning cutoff beyond refinement. Character spec typecheck passed.

The embedded binary is current. Run node engine/tools/kqm/buildScreen.mjs only after Rust edits. Bundled Yarn frontend served the app and both exports in one 64 KiB page with temporary Nx socket/workspace paths and plugin isolation disabled. Browser UI untested.

Prior tier screening, uniform, mixed, spill and budgeted non-monotone kernels remain in place. Custom tiers skip Rust tier screening and monotone branch-and-bound. Preserve inexact propagation for budgeted searches. Team Optimize unchanged. Do not rebenchmark completed work.

## KQM replay

writtenKqmReplay now uses team/src/kqmReplayCalculation.ts for synchronous plays without a supplied calculator or onPlay. Per candidate and active slot it reuses uiDataForTeam wiring. Fresh UIData evaluates each miss. Only charData conditionals may vary within that plan. Proxy reads include missing sheets and teammates. Key by active slot, member, path and ordered states for all observed sheets. Clear on new dependencies. Caps are 128 stat paths, 256 values each and 2M key characters. Keep rotationCalculation for reference and damage thresholds. No sim, search or Rust changes.

Skirk Full, Node 24, PROFILE=1 node --expose-gc tools/kqm-lab/tmp/replay.mjs skirk production (local bench.mjs instrumentation). One sample each, load varied. Baseline to new replay 28.73 to 11.16 s, overall 39.25 to 17.44 s, peak process RSS 667 to 557 MiB. Uncached stats 16,576 to 2,969 (11.24 to 1.37 s), 60 plans and 145,396 hits. All 15 replay input/output pairs matched (fa3d937a94fe0c13), including 5 differing from earlier same-gear plays. Same four replay change decisions, search trace 9033f6f4e71c5808 and result 446bd7e7180eb7c7 including rankings, feasible builds and damage 2904746.736883873.

Team lib/spec typechecks and focused writtenPlay teammate test passed. Yarn frontend startup unverified (local Nx issue). No Rust required. Never reuse whole plays by gear.

## KQM simulation

writtenKqmReplay opts into reuseContexts without external calculate/onPlay. simContext.ts keeps one frozen context per actor per simulation. Compare every captured field on each dispatch. Methods and getters stay live. simSnapshots.ts indexes new windows and rereads the last hit even on stat hits. KQM fromSnapshot projects ordered states for observed sheets only during lookup. Misses and explicit snapshots still read everything. Window ends can change in place. No frame cache.

Node 24, node --expose-gc tools/kqm-lab/tmp/replay-sim.mjs skirk production. Local replay-sim-{before,after}.log, one instrumented sample each. Context constructions 908,698 to 254,241 (2.33 to 1.02 s), materialized states 4,340,496 to 169,032, window visits 111,503,968 to 9,492,006. All 148,365 numerical calls matched (babebb3af7a7c7e2, 4.05 to 1.84 s), same 15 plays, hashes above, builds, rankings, feasibility and adoption. Replay 11.21 to 7.37 s, overall 17.22 to 13.25 s, peak RSS 571 to 506 MiB. Timing inconclusive. Sim/team spec typechecks, replayContexts tests and writtenPlay teammate test passed. No Rust, search or Team Optimize changes.

## KQM attack construction

One Skirk Full CPU profile found 1.95 s building counted attacks in 8.00 s replay, with stateAt in 455 of 880 rotationAttacks samples. writtenKqmReplay opts into replayAttacks without external calculate/onPlay. attackStates.ts indexes completed per-sample windows by stable start order and maximum end so far. Hitlag ends stay live to the recipient lookup. Only the ordered buff references span samples. Live simulation, energy, Team Optimize and ordinary rotationAttacks retain the scan.

Node 24, node --expose-gc tools/kqm-lab/tmp/replay-focus.mjs skirk production (REF=1 for local reference). attack-{before,after}.log, one run each. 180 samples, 42,840 reads. Window visits 62,415,022 to 5,639,595 plus 3,468,872 index probes, 853,200 filters eliminated. Attacks 1.72 to 0.87 s, replay 6.69 to 6.27 s, overall 12.08 to 12.03 s, peak RSS 528 to 534 MiB. Timing inconclusive. Counted attacks 4afffbd969b169e2, sample summary 1285e43293e32c99 and all prior traces matched. Five focused attack tests, sim/team spec typechecks and scoped Biome passed.
