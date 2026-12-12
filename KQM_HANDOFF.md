# KQM exact search migration

Uniform 5★ fixed-line branch-and-bound now runs in engine/tools/kqm/uniform.rs for monotone CR/CD without a concavity proof. One call per eligible root, same compiled scorer and 64 KiB page as screening. JS retains analysis, cutoff, warm start, layout reconstruction and all other paths (including budgets). Team Optimize and replay unchanged. Only Rust edits require node engine/tools/kqm/buildScreen.mjs.

Node 24 inline Flins Full, one run each, production JS traversal → Rust. Identical 695-set trace 3148054b462087d0 and final hash 105224b611230829. 26,112 uniform calls 4.005 → 3.353 s, overall 24.743 → 30.226 s, peak process RSS 568 → 536 MiB. Timing inconclusive. Reproduce with FULL=1 and UNIFORM=js or rust, node --expose-gc tools/kqm-lab/bench.mjs flins production. Prior screening timing also inconclusive.

Character lib/spec typechecks and 5 problemDag tests passed. Frontend Vite transformed worker, exactTier, wasmScreen and embedded bytes. Next candidate is mixed-rarity exact traversal, preserving coupled bounds and ER frontier.
Bundled yarn frontend reached Vite ready with NX_ISOLATE_PLUGINS=false and NX_DAEMON=false. Local HTTP connection failed, browser execution unverified.
