# KQM Theorycrafting engine

Production KQM uses numeric IR, Wasm scoring and Rust tier screening with JavaScript fallback. See [the handoff](../../KQM_HANDOFF.md) for the production comparison. The earlier prototype measurements below are historical.

## Production design

1. **Build the formula graph once.** In KQM's problem builder, convert the output of `mergeIdentical` directly into numeric arrays for operations, operands, constants, stat columns and ordered damage and constraint outputs. This removes the round trip through generated JavaScript source and a parser.
2. **Use the same graph for analysis and scoring.** Preserve operand order, f64 arithmetic, deficit comparisons and tie behavior. Start with one Wasm scorer per problem per worker, passing set counts as inputs. Specialize individual sets only when the savings justify recompilation.
3. **Keep the candidate loop inside Wasm.** Rust can call the generated scorer directly using worker-local scratch memory. Move more search logic into Rust after integrating the scorer. Retain the existing feasibility checks, pruning proofs and search coverage.
4. **Budget memory across the run.** Bound queued inputs, live graphs and compiled code by bytes. Share immutable modules where practical. Limit memory-heavy builders separately from search workers.

Full mode still screens gear, optimizes one team member at a time and limits some searches. It cannot guarantee a global team optimum. Carry any exhausted search budgets through to the rankings.

## Prototype map

- [compiler.js](compiler.js) converts the existing parsed graph into an ordered scorer. It can fold fixed set effects, discard unused branches and merge identical expressions.
- [screen.rs](../../engine/tools/kqm/screen.rs) now serves production and the prototype. Run `node engine/tools/kqm/buildScreen.mjs` after Rust edits to regenerate the embedded module.
- [attach.js](attach.js) connects the two. KQMS, custom limits, fixed rolls, four-piece four-star sets and random rolls that spill onto scored stats use existing placement logic.
- [packed.js](packed.js) implements the packed screening loop in JavaScript for comparison.

## What the measurements changed

Flins spent about 80% of Full runtime in set search. Compiling once per problem cut inline Quick compilation from 1.12 s to 0.23 s with similar overall runtime. Skirk spent 21.4 of 29.5 s in replay, so it needs separate work. Identical gear produced different replays across states. Gear alone is an unsafe cache key.

| Flins with two builders and three search workers | Existing | Rust with per-set Wasm | Peak process RSS, existing → prototype |
|---|---:|---:|---:|
| Quick | 18.02 s | 10.92 s | 1,017 → 1,160 MiB |
| Full | 27.49 s | 18.85 s | 1,361 → 1,504 MiB |

The search results and final rankings matched. Measurements used Node 24 workers on a Ryzen 9 8945HS at `c05ebc39`. Quick shows medians of three runs. Full shows one run. **Memory increased.** Browser performance and the cause of tab crashes remain unresolved.

## One focused comparison

At a milestone, compare the result hash, search trace, elapsed time and peak RSS. Run from the repository root with Node 24, site dependencies and Rust's `wasm32-unknown-unknown` target. The second command uses the recommended per-problem variant.

```powershell
node --expose-gc tools/kqm-lab/bench.mjs flins base
node --expose-gc tools/kqm-lab/bench.mjs flins reuse
```
