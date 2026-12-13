# KQM Theorycrafting Engine — Architectural Analysis & Redesign Proposal

**Status:** Architectural Proposal / Design Review Document  
**Optimization Priority:** Speed first (target: sub-second to ~2s end-to-end, <250 MiB RSS), while maintaining or strictly improving global team optimality and exactness.  
**Context:** Grounded in the current Stellar Optimizer repository architecture (`engine/packages/optimizers/kqm`, `engine/packages/optimizers/character/src/kqm`, `engine/packages/team`, `engine/tools/kqm`, and `engine/packages/optimizers/character/src/GOSolver/gpu*.ts`), plus existing benchmark baselines documented in `KQM_HANDOFF.md` and `tools/kqm-lab/README.md`.

---

## 1. Executive Summary

The current KQM Theorycrafting (KQM TC) feature takes **10.7–27.5 seconds** on representative Full runs and peaks at **520–1,504 MiB RSS**, causing browser tab OOM crashes (`tools/kqm-lab/README.md`, `KQM_HANDOFF.md`, `kqmBuildPool.ts`). Recent engineering work has extracted incremental gains by micro-optimizing JS replay allocations and moving isolated inner loops (`screen.rs`, `uniform/*.rs`) to Rust/Wasm, yet fundamental architectural ceilings remain untouched:

1. **Formula Building Wall:** The engine rebuilds full 4-character `wr` AST formula graphs **once per weapon** and invalidates all 40–60 compiled problems for a member whenever *any* teammate changes a single substat roll. It then compiles and retains up to 120 separate `WebAssembly.Module` + `WebAssembly.Instance` linear memories on the main thread.
2. **Unfolded Inner Evaluation Wall:** Dynamic per-problem Wasm scorers evaluate raw 1,000–5,000 op full-team formulas (including ~40 inactive artifact set branches and all 3 teammates' full rotations) across millions of inner substat evaluations via `call_indirect`.
3. **Weak Mathematical Bounds:** Branch-and-bound uses loose box-corner upper bounds (ignoring the roll-budget hyperplane $\sum r_i = B$, creating massive "phantom roll" looseness), $O(d^4)$ 2-for-2 greedy refinement, per-leaf crit binary search, and outer retry loops for Favonius CRIT↔ER coupling.
4. **Patchwork Team Search:** Single-member coordinate descent gets trapped in coupled discrete equilibria (team buffs, Energy weapons, 1-copy exclusivity, weapon×set synergies), forcing the orchestrator to execute the full `rankAll()` reporting sweep up to **6 times inside the optimization loop** alongside 7 ad-hoc escape passes (`missedEnergyPair`, `missedFavonius`, `missedOneCopy`, `missedBest`, `missedPair`, `missedHandoff`, `missedFavoniusTrim`).
5. **Replay Wall:** Even after six JS optimization passes, replay still takes **4.75–6+ seconds** on replay-heavy teams (e.g., Skirk Full) because ~90 candidate weapons/sets are tracked live inside the hot simulation loop across 32 serial Monte Carlo samples on 1 worker thread, and stat callbacks still construct ~39,000 `UIData` + `Proxy` objects.
6. **Fragmented Worker Topology:** Three independent worker pools (`kqmBuildPool`, `pool`, `kqmReplayClient`) duplicate V8 isolates and `ArtCharDatabase` snapshots while leaving cores idle between phases.

**Proposed Redesign:** Replace the piecemeal pipeline with a **six-pillar unified architecture**:
1. **Level-0 Parameterized Team Symbolic IR** (compile `wr` ASTs once per rotation play, not per weapon or teammate roll).
2. **Persistent Rust/Wasm Engine with Algebraic Multilinear Graph Compression & SIMD128** (shrink 2,000-op team IRs to ~15–60 ops per `(weapon, set)`, eliminating per-problem Wasm modules/instances and cutting RAM by >70%).
3. **Differentiable Warm-Start + Zero-Phantom-Roll Affine/Polymatroid B&B + O(1) Analytical Crit + Embedded Favonius CR↔ER Coupling**.
4. **Damage-vs-ER Pareto Frontiers + Global 4-Member Joint Discrete Team Solver** (eliminates coordinate-descent traps, forward/reverse warm-up bias, all 7 ad-hoc escape passes, and repeated `rankAll()` sweeps).
5. **Worn-Gear Event-Tape Replay + Compiled Wasm Stat Queries + Parallel/Adaptive Sampling** (with a staged path to Rust `simCore`).
6. **Unified Zero-Copy Worker Pool + Optional WebGPU Mega-Batch Accelerator** (1 compact team shader sweeping all `weapon × set × mains` and exact non-monotone/spill spaces in 2–5 ms, verified in f64 on CPU/Wasm).

**Expected End-State Impact:**
- **Formula-heavy Full runs (e.g., Flins: 18.8–27.5s, 1.36–1.50 GiB RSS):** **~0.3–1.2s CPU-only** (**~0.15–0.5s with WebGPU**), **<250 MiB RSS**, with strictly better global multi-member optimality.
- **Replay-heavy Full runs (e.g., Skirk: 10.7–17.4s, ~525 MiB RSS):** **~1–2s** after Phases 1–3, **<0.4s** after Rust `simCore` in Phase 4.

---

## 2. Domain Alignment & Mathematical Problem Formulation

### 2.1 User-Facing Goals of KQM Theorycrafting
Given a 4-character Genshin Impact team, a written rotation (or static attack list), KQM investment rules (constellations, talents, artifact standard, allowed weapon sources/refinements, allowed artifact sets, enemy settings), and ER requirements (manual targets or automatic timed/static ER calculator), KQM Theorycrafting must deliver:

1. **Optimal Team Loadout:** For each optimized member $i \in \{1..4\}$, choose weapon $w_i$, artifact set combination $s_i$ (4pc or 2pc+2pc, including 4★ sets like Instructor/Exile), main stats $m_i = (\text{sands}, \text{goblet}, \text{circlet}, \text{off-piece})$, and substat allocation $r_i$ (or 5-piece layout for Tier standards) maximizing Team Rotation DPS:
   $$\max_{\{(w_i, s_i, m_i, r_i)\}_{i=1}^4} \frac{\sum_{i=1}^4 \text{Dmg}_i(\mathbf{w}, \mathbf{s}, \mathbf{m}, \mathbf{r}; \mathcal{R}(\mathbf{w}, \mathbf{s}, \mathbf{m}, \mathbf{r}))}{T_{\text{rot}}(\mathbf{w}, \mathbf{s}, \mathbf{m}, \mathbf{r})}$$
   subject to:
   - **Substat & Piece Constraints:**
     - *KQMS:* 20 free rolls, per-substat cap $u_k(m_i) \le 10$ (at most 2 per piece not carrying that main stat), 4★ rarity adjustments.
     - *Piece-Packed Tiers (Good, Great, Top, Perfect, Custom):* 5 pieces with per-piece line count $L_p$, upgrade count $U_p$, 4★ roll scale ($0.8\times$) and upgrade penalty ($-2$), Hall/polymatroid packing constraints, optional `limits` (`min`/`max`), optional fixed `own` rolls, and random-roll spill onto scored stats.
   - **Coupled Team ER Constraints:** $\text{ER}_i(w_i, s_i, m_i, r_i, \text{teamBuffs}) \ge E_i^{\min}(\mathbf{w}, \mathbf{s}, p_{\text{CR}}(\text{Fav}), \mathcal{R})$.
   - **One-Copy Weapon Exclusivity:** At most one member may hold any weapon in `KQM_ONE_COPY`.
   - **Lexicographic Feasibility Objective:** Minimize total normalized constraint `deficit` first (tolerance `1e-9`), then maximize `total` damage.
2. **Per-Member Comparative Rankings:** For each member, rank every allowed set (with chosen weapon) and every allowed weapon + comparison refinements (with chosen sets, settling affected teammates' ER), including 1-copy weapon handovers and catch-up substat roll counts (`behind`).
3. **Interactive Single-Pick Comparisons (`compareTeamKqm`), Constellation/Investment Refits (`from`/`only`/`spaceLimits`), and Sensitivity Analysis:** Must reuse compiled work and feel near-instant.

### 2.2 The Four Exact Team-Coupling Mechanisms
Crucially, the 4 characters in a Genshin team are **weakly coupled** through exactly four structured channels:
1. **Team Energy Coupling:** Only energy-affecting gear (~15% of weapons: Favonius, Sacrificial, Xiphos, Prototype Amber, Kitain, etc.; ~2% of sets: 4pc Exile) alters teammates' ER targets $E_j^{\min}$. All other weapons and sets are **energy-neutral**.
2. **Non-Stacking Team-Buff Gear:** A small set of 4pc sets (Noblesse, Instructor, Tenacity, Deepwood, Scroll, VV, Petra, Song of Days Past, etc.) and team-buff weapons (TTDS, Elegy, Freedom-Sworn, Peak Patrol Song, Key, Hakushin, etc.) act as shared binary or low-dimensional scalar buffs.
3. **Stat-Sharing Character Kits:** A small set of kits convert one scalar stat of member $i$ into a team buff (e.g., Kazuha/Sucrose/Nahida EM, Shenhe/Xianyun/Sara/Iansan ATK, Furina/Chevreuse/Nilou HP, Albedo/Gorou/Xilonen DEF, Rosaria CR).
4. **One-Copy Weapon Exclusivity & Rotation Control-Flow Gear:** `KQM_ONE_COPY` weapons plus rare gear that changes rotation timing/actions (Sacrificial resets, Thundering Fury CD reduction, AtkSpd buffs, heal/HP-drain/stat-threshold procs).

The current engine ignores this low-rank coupling structure and treats every `(weapon, teammate-substats)` change as an opaque black-box problem requiring full AST reconstruction.

---

## 3. Forensic Analysis of the Current Architecture

### 3.1 Observed Baselines (from Repo Logs)
| Workload | Runtime (Current / Prototype) | Peak Process RSS | Primary Bottleneck |
|---|---|---|---|
| **Flins Quick** (2 builders, 3 searchers, Node 24, Ryzen 9 8945HS) | 18.02s → 10.92s | 1,017 → 1,160 MiB | Problem building + set search |
| **Flins Full** (same hardware) | 27.49s → 18.85s | 1,361 → 1,504 MiB | ~80% set search + problem builds; memory grew |
| **Skirk Full** (Node 24, after 6 replay opt passes) | 39.25s → 10.74–12.03s | 667 → 523 MiB | ~45–55% replay (4.75–6.27s); 452k node evals, 39k `UIData` |
| **Browser Tabs** | Unverified / slower | Tab OOM crashes | Duplicate V8 worker heaps + 120 Wasm instances |

### 3.2 Structural Flaws Identified in Code

#### Flaw 1: Per-Weapon `wr` AST Rebuilding & Wasm Memory Leak
- **`kqmRunProblems.ts` (`problemKey`):** Includes `weapon.key@refinement` and `buildId(teammate)` (every teammate's exact substat rolls) in the problem cache key. Any 1-roll change on teammate B invalidates all 40–60 weapon problems for member A.
- **`kqmBuild.ts` (`buildKqmProblem`):** Runs full `teamRotationNodes` → `sharedSource` → `constantFolder` → `optimizeFolded` → `mergeIdentical` → `kqmFormulaIR` per weapon, despite 95%+ of the graph (all teammate attacks, enemy formulas, reactions, talent multipliers, buff contexts, artifact sets) being identical across weapons.
- **`kqmSpace.ts` (`compile`) + `wasmScreen.ts` (`screenRuntime`):** Every built problem (up to `PROBLEMS_KEPT = 120`) is compiled on the main thread into a new `WebAssembly.Module` (`wasmScore.ts`) **and** instantiates a brand-new `new WebAssembly.Instance(moduleCache)` of `screen.rs` with its own linear `WebAssembly.Memory` and indirect function table—even though the main thread rarely executes inner searches! Search workers (`worker.ts`) then re-compile up to 8 more each.

#### Flaw 2: Unfolded Full-Team Formulas Executed Inside the Hot Loop
- `wasmScore.ts` emits raw postorder `KqmFormulaIR` with **all ~40 candidate artifact sets live** (`threshold(setCount, 4, ...)`) and **all `nTerms` outputs summed separately**, assigning 1 f64 local per IR instruction (1,000–5,000 locals).
- Because team-buff artifact sets (Noblesse, Instructor, Scroll, Deepwood, etc.) are dynamic inputs in `dyn`'s problem, **teammates' 50–100 rotation attacks depend on `dyn`'s set-count columns and cannot constant-fold at build time**. Every inner substat evaluation in `kqms.rs` / `uniform.rs` / `screen.rs` crosses a `call_indirect` boundary to recompute all 3 teammates' entire rotations and ~40 inactive set branches.
- `analyze.ts` already constant-folds non-substat columns for fixed `(sets, mains)` to prove monotonicity—and then discards the folded DAG.

#### Flaw 3: Loose Simplex Bounds, $O(d^4)$ Refinement, & Split JS/Rust Logic
- **`kqms.rs` / `exactTier.ts` B&B:** Upper-bounds a box $[\text{lo}, \text{hi}]$ by setting every group to `hi[i]` simultaneously, violating $\sum r_i = B$ ("phantom rolls"). In 4+ active stat groups, the box corner has 2×–3× the legal roll budget, preventing early pruning.
- **Warm start & Crit:** Greedy placement is $O(B \cdot d)$ followed by $O(d^4)$ pairwise 2-for-2 swap loops; crit splitting binary-searches the full evaluator at every leaf; non-monotone and spill tiers fall back to budgeted enumeration that silently marks results `inexact: true`.
- **Favonius Coupling:** Treated as frozen ER targets during inner search, requiring outer retry loops (`CRIT_ROUNDS`, `SETTLE_AGAIN`, `missedFavoniusTrim`) that only perturb 1 roll at a time and rebuild entire problems on every retry.
- **Duplicated Maintenance:** Exact solver logic is duplicated across JS (`exactKqms.ts`, `exactTier.ts`, `exactTierLeaf.ts`, `exactShared.ts`, `kqmsAllocator.ts`, `refineRolls.ts`, `rolls.ts`) and Rust (`screen.rs`, `uniform/*.rs`), bridged by fragile hardcoded float-offset `Record` layouts (`RECORD = 280` f64 slots in `wasmScreen.ts`).

#### Flaw 4: Coordinate Descent + 6× `rankAll()` + 7 Ad-Hoc Escape Passes
- **`kqm.ts` & `kqmRunRounds.ts`:** Runs forward and reverse `warmUp` (to mask starting-order bias), then `descend` (in Round 1 `memberStep` runs `searchWith` on *every* allowed weapon with `current.sets`, plus full set search on top 4).
- **Replay Invalidation:** Initial `descend` optimizes against a gearless replay (`!from && replayFor(builds, false)`), then `replayFor(builds, true)` invalidates `work`, `settled`, and `setSearches`, forcing a second full `descend`.
- **Adoption Loop:** Runs up to `ADOPT_PASSES_FULL = 6` iterations of `replayFor → descend → settlePlay → rankAll → rankOneCopy → 7 missed* checks`. Running `rankAll()` (including comparison refinements and `estimateKqmCatchUp`) inside the optimization loop multiplies work massively, while still failing on simultaneous 2+ team-set rotations or coupled weapon+set reassignments across 3+ members.

#### Flaw 5: Replay Architecture Bottlenecks
- **Candidate Explosion Inside Sim:** Passing all ~90 candidate weapons/sets into `writtenKqmReplay` triggers hundreds of thousands of hit checks (`560,291` in Skirk Full) across 32 samples and splits `TeamOptAttack[]` into multi-MB JSON payloads, which `kqmProblemAttacks` repeatedly `JSON.stringify`-prunes per weapon.
- **Interpreted Stat Callbacks:** `kqmReplayCalculation.ts` uses `uiDataForTeam`, `new UIData`, `new Proxy`, and `JSON.stringify(states)` for ~39,367 misses (452,755 `wr` node evaluations) just to read a handful of scalar stats.
- **Serial Single-Worker Sampling:** 32 samples × 4 repeats (plus `writtenEnergy` and `sacrificialPlay` runs) execute serially on 1 JS worker thread (`kqmReplayClient.ts`), even when a rotation has zero stochastic variance.

#### Flaw 6: Three Competing Worker Pools
- `kqmBuildPool.ts`, `pool.ts`, and `kqmReplayClient.ts` allocate separate V8 isolates and static thread splits (`threads.ts`), causing severe memory multiplication and phase-by-phase core starvation.

---

## 4. Proposed Architecture: Six Core Innovations

```
Written Rotation + DB
  │
  ▼
[1. Worn-Gear Event-Tape Replay]  (Compiled Wasm stat queries; parallel/adaptive samples)
  │  └─► Post-hoc vectorized candidate-window attribution (compact hit bitmasks)
  ▼
[2. Level-0 Parameterized Team Symbolic IR]  (Compiled ONCE per play via wr/sharedSource)
  │
  ▼
[3. Persistent Rust/Wasm Engine]  (1 module/worker; zero dynamic Wasm modules on main thread)
  ├─► Fast per-(weapon, set) constant folding + unaffected teammate collapse
  ├─► Algebraic multilinear term compression (2,000 ops ──► 15–60 ops)
  ├─► SIMD128 (f64x2/f32x4) register-VM evaluator + Reverse-Mode AD
  ├─► Projected Frank-Wolfe warm-start + Affine/Polymatroid zero-phantom-roll B&B
  ├─► O(1) analytical Crit split + embedded piecewise-linear Favonius CR↔ER curve
  └─► [Optional WebGPU Mega-Batch Kernel: 1 team shader for all weapon×set×mains + non-mono]
  │
  ▼
[4. Member Gear Frontier + Damage-vs-ER Pareto Curves]
  │
  ▼
[5. Global 4-Member Joint Discrete Solver]  (<10 ms in Rust; simultaneous buffs/ER/1-copy/pairs)
  │
  ▼
[6. Exact f64 Certification & Replay Equivalence Check on Top-K Teams] ──► Single Final rankAll()
```

### Innovation 1: Level-0 Parameterized Team Symbolic IR
Eliminate per-weapon and per-teammate-roll `wr` AST rebuilds.

- **Single Compilation per Played Rotation:** Run `wr` / `sharedSource` **once** (or once per distinct simulation play) to produce a compact **4-Member Parameterized Team IR** containing:
  - Symbolic artifact stat columns for all 4 members ($4 \times 14$ floats),
  - Symbolic weapon parameter columns per member (`baseATK`, secondary stat, additive passive stats),
  - Active set-count switches per member,
  - Explicit subgraphs only for the ~5–15 weapons per weapon class that have genuinely **stat-converting or team-buffing passives** (e.g., Staff of Homa `HP→ATK`, Engulfing Lightning `ER→ATK`, Staff of the Scarlet Sands `EM→ATK`, Key, Freedom-Sworn, Elegy, Xiphos, Peak Patrol Song). The ~35–40 pure stat-stick weapons share **one identical structural template**, differing only by a 15-float parameter vector loaded at specialization time.
- **Zero-Rebuild Teammate Updates:** Changing teammate $j$'s substats, main stats, or stat-stick weapon simply updates floats in the shared team state buffer inside Rust/Wasm—**zero `wr` AST rebuilds** during rounds, refinement, `settleTeammates`, `rankAll`, `compareTeamKqm`, or sensitivity analysis.
- **Expected Reduction:** Cuts `wr` AST compilations from ~100–250 per run down to **1–4**.

### Innovation 2: Rust-Side Algebraic Compression & Persistent SIMD128 Engine
Move formula specialization, structural analysis (`analyze.ts`), and evaluation into **one persistent Rust/Wasm module per worker** (eliminating `wasmScore.ts`, per-problem `WebAssembly.Module`, per-problem `WebAssembly.Instance`, and `call_indirect`).

When specializing the Team IR for a fixed `(member k, weapon w, sets s)`:
1. **Fixed-Input Folding & Dead-Branch Elimination (<50 µs in Rust):**
   - Substitute fixed teammate stats, fixed weapon parameters, and exact set counts (`0`, `2`, or `4`). All ~40 inactive artifact set `threshold` branches fold away immediately.
   - All teammate attacks that do not read `k`'s substats collapse into a single scalar constant `const_team_offset` (eliminating 50–75% of the graph immediately).
2. **Algebraic Multilinear Term Collapsing:**
   - Sum all damage terms into a single objective expression *before* optimization rather than evaluating 80+ separate `outputs[]` on every roll.
   - Normalize affine combinations (folding `flat` + `%` stats directly into effective linear forms $c_0 + \sum a_i x_i$) and merge multiplicative terms sharing identical nonlinear signatures (Crit factor, Reaction multiplier, DMG% bucket, `sum_frac` / `res` factors).
   - Example: 25 Normal Attack segments across 12 buff contexts with different MVs/flat buffs/DMG% but shared Crit/Reaction structure collapse algebraically:
     $$\sum_{t=1}^{25} (a_t \cdot \text{ATK} + b_t) \cdot M_{\text{crit}}(\text{CR}, \text{CD}) \;\longrightarrow\; \left((\textstyle\sum a_t)\cdot \text{ATK} + \textstyle\sum b_t\right) \cdot M_{\text{crit}}(\text{CR}, \text{CD})$$
   - Typical 1,500–4,000 op full-team IRs compress to **15–60 ops** of pure substat math (a **20x–100x reduction** in ALU work per evaluation).
3. **SIMD128 Register-VM Execution (Zero Dynamic Wasm Modules):**
   - Evaluate the 15–60 op flat bytecode directly inside the persistent Rust/Wasm module using WebAssembly SIMD128 (`f64x2` for exact certification, `f32x4` for screening/upper bounds), evaluating 2–4 candidate builds per loop pass with zero `call_indirect` overhead and zero V8 Wasm compilation latency.
   - **Memory impact:** Eliminating 120 dynamic `WebAssembly.Module` + `WebAssembly.Instance` allocations cuts compiled-problem RAM from hundreds of MiB to **<2 MiB**.
   - *(Optional Escape Hatch)* Only if a compressed IR exceeds ~250 ops *and* requires >50k evaluations, dispatch to WebGPU or a tiny worker-pooled micro-JIT.

### Innovation 3: Differentiable Warm-Start, Zero-Phantom-Roll B&B, O(1) Crit, & Native Favonius Coupling
On a 15–60 op compressed IR in Rust, exact optimization becomes microseconds-fast:

1. **Reverse-Mode Automatic Differentiation (AD) + Continuous Frank-Wolfe / Projected Gradient:**
   - Every IR opcode (`add, mul, min, max, threshold, res, sum_frac`) has an exact trivial subgradient. One reverse-mode pass computes $\nabla f(r) \in \mathbb{R}^d$ in ~2× one forward eval (~40 ns).
   - Projected Frank-Wolfe / active-set ascent on the capped simplex (KQMS) or polymatroid relaxation (Tiers) converges to the continuous optimum $r^*$ in ~10–15 iterations (<2 µs), handling ER feasibility via exact Lagrangian/dual step. Rounding $r^*$ to feasible integer neighbors produces an almost-always exact incumbent in **<5 µs**, replacing $O(B \cdot d)$ greedy + $O(d^4)$ 2-for-2 swaps.
2. **Budget-Consistent Affine/McCormick Upper Bounds (Zero Phantom Rolls):**
   - Replace naive box-corner evaluation (`r[i] = hi[i]` for all $i$) with forward **Affine/McCormick relaxation** across the ~30-op compressed IR (extending the sound relaxation theory already used in `GOSolver/bounds/linearUB.ts` and `polyUB.ts`).
   - At any B&B node $[\text{lo}, \text{hi}]$, the relaxation yields a mathematically sound linear upper bound $f(r) \le U + w^\top (r - \text{lo})$ valid for every $r \in [\text{lo}, \text{hi}]$.
   - Maximize $w^\top r$ subject to the **exact roll budget**:
     - *KQMS (capped simplex $\sum r_i = B, \text{lo} \le r \le \text{hi}$):* Exact in $O(d \log d)$ (~50 ns) via fractional greedy fill.
     - *Uniform Tiers (Hall piece-packing capacities $\sum_{i \in S} r_i \le C(S)$):* Because bipartite slot-to-substat capacities $C(S)$ are submodular, the feasible capacity region is a **polymatroid**—maximizing any linear functional $w^\top r$ over it is **also exact in $O(d \log d)$ via Edmonds' polymatroid greedy theorem**!
   - **Impact:** Eliminates phantom rolls at depth 0, pruning 80–95% of suboptimal `(sands, goblet, circlet)` main-stat triples at the root check (<1 µs each) and collapsing surviving B&B trees by 10x–100x. Quick mode no longer even needs lossy `MAINS_SEARCHED` truncation.
3. **O(1) Analytical Crit Split:**
   - When the compressed IR has a single dominant Crit multiplier $1 + \min(1, c_0 + \Delta_c r_c)(d_0 + \Delta_d r_d)$ (true for the vast majority of builds), the unconstrained continuous optimum for total crit rolls $C$ is closed-form:
     $$r_c^* = \operatorname{clamp}\!\left(\operatorname{round}\!\left(\frac{d_0/\Delta_d - c_0/\Delta_c + C}{2}\right),\; \text{lo},\; \min\!\left(\text{hi},\; \lceil (1 - c_0)/\Delta_c \rceil\right)\right)$$
     Testing at most $\{r_c^*, r_c^* \pm 1\}$ reduces inner crit optimization from $O(\log C)$ full formula calls to **O(1)** (retaining concave binary search / exact branch fallback only when multiple distinct crit-rate buff states exist).
4. **Embedded Favonius CRIT↔ER Curve:**
   - In timed ER mode, pre-evaluate the 1D monotone curve $m_{\text{ER}}(p_{\text{CR}})$ across a small grid (e.g., 8–12 CR breakpoints in $[0.05, 1.0]$) from the energy calculator and embed it as a piecewise-linear constraint directly inside the Favonius holder's compressed IR.
   - The inner solver optimizes the joint `(CR, ER)` tradeoff globally in **one pass**—eliminating `CRIT_ROUNDS`, `SETTLE_AGAIN`, and `missedFavoniusTrim`, while finding strictly better optima when optimal rebalancing moves >1 roll.

### Innovation 4: Damage-vs-ER Pareto Frontiers & Global 4-Member Joint Discrete Solver
Replace coordinate descent + forward/reverse warm-up + 6× `rankAll()` + 7 `missed*` escape passes with a **global 3-stage team optimizer**:

1. **Stage 1 — Member Gear Frontier & Damage-vs-ER Pareto Curves:**
   - For each member $i$, evaluate candidate `(weapon, set)` pairs against the current team state across a compact ER-target grid (e.g., 4–6 ER levels spanning `[100%, min-with-Fav, baseline, max-without-Fav]`, each point warm-started from the prior in ~2 µs).
   - Store each `(weapon, set)`'s **Damage-vs-ER curve** $D_i(w_i, s_i; \text{ER}_i)$ plus its team-buff vector and energy-weapon metadata.
   - *(Note: Because the compressed IR is microseconds per pair—or 1 GPU dispatch for all pairs—this evaluates true `(weapon, set)` synergy directly rather than screening weapons only on `current.sets`.)*
2. **Stage 2 — Global 4-Member Joint Discrete Search (<10 ms in Rust):**
   - Prune each member to their **Pareto-undominated elite macro-set** (~10–25 candidates per member):
     - Top personal-DPS `(weapon, set)` pairs at each ER tier,
     - Best carrier for every allowed team-buff 4pc set (Noblesse, Scroll, Instructor, Tenacity, Deepwood, VV, etc.) and team-buff weapon (TTDS, Elegy, Freedom-Sworn, etc.),
     - Best energy-contributing loadouts (Favonius, Sacrificial, Xiphos, Prototype Amber, Exile, calc-energy weapons),
     - Contending `KQM_ONE_COPY` weapons.
   - Run exact **Branch-and-Bound / Beam Search jointly over all 4 members** ($M_1 \times M_2 \times M_3 \times M_4$, using team-buff deduplication, 1-copy masks, fast `calculateEnergyRecharge`, and O(1) Damage-vs-ER interpolation).
   - **Optimality Breakthrough:** Simultaneously solves arbitrary 2-, 3-, and 4-member swaps (e.g., rotating Noblesse + Scroll + Instructor across 3 supports while moving Favonius and upgrading the carry's weapon/set), completely eliminating coordinate-descent local traps and starting-order dependence.
3. **Stage 3 — Top-K Exact Certification & Single Final Ranking Pass:**
   - Take the top 3–5 distinct global team candidates from Stage 2. For each, run exact coupled f64 refinement (capturing exact stat-sharing kit interactions like Kazuha EM / Shenhe ATK / Furina HP) and gear-dynamics replay verification (so gear-dependent rotation length/action changes are judged accurately on their own plays).
   - Select the certified winner, then run `rankAll()` **exactly once** at the end, reusing the already-built Team IR, Damage-vs-ER curves, and cached frontier results (with catch-up rolls `behind` computed directly in Rust/Wasm).

### Innovation 5: Event-Tape Replay, Compiled Wasm Stat Queries, & Parallel/Rust Simulation
Eliminate the 4.75–6+ second replay wall:

1. **Worn-Gear-Only Live Simulation + Post-Hoc Candidate Event Tape:**
   - Remove all ~90 non-worn `candidates` from the live simulation loop; simulate **only the 4 worn weapons and 4 worn sets** (~20× fewer live hit listeners and buff windows).
   - Record a flat typed-array **Event Tape** during the counted rotations (frame, actor, action/hit kind, element, reaction, aura, heal/HP delta, energy—a few KB per sample).
   - Compute candidate weapon/set buff windows in one fast vectorized post-hoc pass over the Event Tape into compact per-item hit bitmasks/weights, rather than mutating/splitting `TeamOptAttack[]` into multi-MB JSON arrays and running `JSON.stringify` pruning in `kqmProblemAttacks`.
2. **Compiled Wasm Stat Queries (Replacing `kqmReplayCalculation.ts`):**
   - `needsRotationCalculation` identifies the tiny subset of stats the simulation actually reads (typically 1–5 stats such as HP/ATK/EM/Heal/CR).
   - Compile only those stat paths once into the Rust/Wasm IR (with active buff flags as numeric inputs). Every simulation stat query becomes a ~10 ns zero-allocation Wasm call instead of 39,367 `UIData` + `Proxy` + `JSON.stringify` evaluations.
3. **Parallel + Deterministic/Adaptive Monte Carlo Sampling & Equivalence-Class Reuse:**
   - **Deterministic Fast-Path:** When worn gear and kits invoke zero RNG draws (no stochastic procs or random variance affecting transitions), run **1 sample instead of 32** (instant 32× speedup with bit-identical results).
   - **Parallel Dispatch:** When RNG is active, distribute the 32 samples across the unified worker pool (4×–8× speedup) with optional stratified/low-discrepancy seeds.
   - **Structural Dependency Replay Cache:** Record the exact set of gear dynamics and stat thresholds actually read by simulation branches during a replay. If a new build does not alter any sim-influencing gear effect or cross any queried stat threshold, reuse the play safely with zero re-simulation (solving `KQM_HANDOFF.md`'s safety warning against naive gear-only caching).
4. **Staged Rust `simCore` Migration (Phase 4):**
   - Port the 60 fps discrete-event priority queue, aura/gauge/ICD engine, interval-window index, and declarative kit/gear runners to Rust/Wasm (retaining JS callbacks only for rare custom hooks). This drops a full 32×4 replay from seconds to **~20–80 ms**.

### Innovation 6: WebGPU Mega-Batch Accelerator & Unified Zero-Copy Worker Pool

#### Honest WebGPU Roofline Analysis
- **Anti-Pattern (Do NOT Build):** Compiling a WGSL shader per weapon (40 × 15 ms = 600 ms overhead) or dispatching individual tiny B&B subproblems (0.5–2 ms GPU IPC round-trip vs 20 µs in Rust/Wasm).
- **High-Leverage Pattern (DO Build, Reusing `GOSolver/gpuDevice.ts`):**
  1. **Single-Shader Mega-Batch Frontier Sweep:** Compile **one** compact WGSL compute shader per member/team (~150–400 lines after algebraic compression, <10 ms compile once, cached by structure). Dispatch **1 thread per `(weapon, set, mains, ER-tier)`** (30,000–120,000 threads) running register-resident f32 projected ascent/coordinate polish in **one 2–5 ms dispatch**, returning top contenders + scores to CPU/Wasm for exact `f64` certification (matching the proven f32→f64 soundness model in `GOSolver/gpu.ts`).
  2. **Exhaustive Exact Non-Monotone & Spill-Tier Sweeps:** Replace budgeted CPU `enumNonMono*` / `spill.rs` (currently hitting iteration caps and returning `inexact: true`) with an exhaustive GPU sweep evaluating millions of roll vectors in <5 ms, upgrading budgeted heuristics to **100% exact global optima**.
  3. **Graceful Degradation:** Because CPU Rust/Wasm + SIMD128 is already sub-second/1–2s on its own, WebGPU is purely an opportunistic accelerator—zero correctness or availability regression in headless Node tests, Safari/Firefox, or low-end mobile devices.

#### Unified Memory-Bounded Worker Pool
- Merge `kqmBuildPool.ts`, `pool.ts`, and `kqmReplayClient.ts` into **one work-stealing pool** of `N = min(hardwareConcurrency - 1, memoryCap)` workers.
- Each worker holds **one persistent Rust/Wasm instance** and receives the compact binary Team IR once per play (via `SharedArrayBuffer` when cross-origin isolated, or a single small `ArrayBuffer` broadcast otherwise).
- All phases—parallel replay samples, Level-0 IR build, member frontiers, exact certification, rankings, investment refits, sensitivity—schedule onto the same pool with 64-byte task messages and **zero main-thread Wasm compilation**.

---

## 5. Retain vs. Replace Matrix

| Existing Module(s) | Decision | Technical Justification |
|---|---|---|
| `character/src/kqm/standards.ts`, `pieces.ts`, `tierPieces.ts`, `tierPacking.ts` | **Retain (port hot math to Rust)** | High-value Genshin domain rules; Hall capacity tables map directly onto Edmonds' polymatroid greedy bound. |
| `engine/packages/energy/*`, `kqm/src/kqmWeapons.ts`, `kqmWeaponSources.ts`, `kqmSettings.ts` | **Retain** | Authoritative ER physics and KQM weapon/refinement/1-copy rules. |
| `engine/packages/team/src/teamSources.ts` (`sharedSource`), `engine/packages/calc/wr` | **Retain as Level-0 compiler frontend** | Already folds multi-context rotations well; simply invoke **once per play** on parameterized inputs instead of 120× per run. |
| `GOSolver/gpuDevice.ts`, `GOSolver/gpu.ts` (f32→f64 pattern), `GOSolver/bounds/{linearUB,polyUB}.ts` | **Retain & adapt** | Proven shared WebGPU lifecycle, pipeline caching, and sound convex/linear bound theory. |
| `wasmScore.ts`, `wasmScreen.ts`, `engine/tools/kqm/screen.rs` | **Replace** | Per-problem dynamic Wasm modules + per-problem `WebAssembly.Instance` linear memories + `call_indirect` cause memory blowup and run unfolded graphs. |
| `exactKqms.ts`, `exactTier.ts`, `exactTierLeaf.ts`, `exactShared.ts`, `kqmsAllocator.ts`, `refineRolls.ts`, `rolls.ts`, `analyze.ts`, `uniform/*.rs` | **Replace / Consolidate in Rust** | Eliminate JS/Rust duplication and weak box-corner bounds; replace with unified Rust compressed-IR engine + AD/FW + affine/polymatroid B&B + O(1) crit. |
| `kqm.ts` (orchestration loop), `kqmRunRounds.ts`, `kqmRunAdoption.ts`, `kqmRunEnergyMoves.ts`, `kqmScreen.ts` | **Replace** | Replace coordinate descent + 6× `rankAll()` + 7 ad-hoc escape passes with Frontier + Damage-vs-ER Curves + Global 4-Member Joint Solver + single final `rankAll()`. |
| `kqmReplayCalculation.ts`, `kqmTeam.ts` (`kqmProblemAttacks`), live candidate tracking in `kqmReplay.ts` | **Replace** | Replace `UIData`/`Proxy` stat callbacks with compiled Wasm IR; move candidate attribution to post-hoc Event-Tape pass; parallelize samples. |
| `kqmBuildPool.ts`, `character/src/kqm/pool.ts`, `kqmReplayClient.ts` | **Replace** | Consolidate into one work-stealing worker pool with flat binary transfers and zero main-thread Wasm compilation. |

---

## 6. Critical Risks, Edge Cases, & Mitigations (For Adversarial Review)

An external reviewer should stress-test the following edge cases; the architecture explicitly handles each:

1. **Strong Stat-Sharing Couplings Between Teammates (e.g., Kazuha EM, Shenhe ATK, Furina HP, Xiphos EM→ER):**
   - *Risk:* Stage 1 builds member $i$'s Damage-vs-ER curve holding teammates' stat-sharing scalars fixed; if teammate $j$ shifts from a damage build to an ER/EM build, $i$'s optimal substats or weapon ordering can shift.
   - *Mitigation:*
     - For Xiphos/EM-scaling ER weapons, include the holder's EM in the Stage 2 ER calculation (parameterized over 2–3 EM levels).
     - Stage 2 evaluates team buffs using the actual coupled Team IR (fast scalar eval of each candidate's exported buff scalars), and Stage 3 runs 1–2 coupled Gauss-Seidel/joint polish passes across the Top-K certified teams. Because Stage 3 only evaluates ~3–5 teams on already-compiled compressed IR, it costs <5 ms while capturing full nonlinear cross-member feedback.

2. **Non-Monotone & Discontinuous Formulas (`threshold`, `res`, HP-capped passives, negative-crit kits, Kokomi):**
   - *Risk:* Pure concavity or monotonicity assumptions would prune true global optima.
   - *Mitigation:* Affine/McCormick interval relaxation is **100% sound for non-monotone and discontinuous ops** (`threshold` takes the union envelope of `pass` and `fail` whenever the condition interval straddles `0`; `res` and `sum_frac` use exact secant/tangent envelopes on intervals). Analytical O(1) crit split is gated strictly on structural proof of a single concave crit factor, falling back automatically to general exact branching or WebGPU exhaustive sweep otherwise.

3. **Custom Tier Rules (`own` fixed rolls, per-stat `limits`, `free` lines, 4★ mixed-rarity pieces, random-roll spill):**
   - *Risk:* Edmonds' polymatroid greedy bound applies cleanly to uniform-rarity Hall capacities, not directly to mixed 4★/5★ scaling (`0.8×`) or random-roll spill onto scored stats.
   - *Mitigation:*
     - For **mixed 4★/5★ tiers**, retain the coupled `(R5, R4)` separation (two coupled polymatroids with `1.0` and `0.8` weights—linear optimization over the sum of two polymatroids with coupled total budget is still a tiny min-cost flow / greedy relaxation with zero phantom rolls!).
     - For **spill tiers** (where random lines can land on scored stats), run exact piece-level B&B in Rust with affine bounds, or exhaustive WebGPU sweep when non-monotone.

4. **Floating-Point Exactness, Tie-Breaking, & f32 GPU Precision Drift:**
   - *Risk:* Algebraic term merging (reordering additions) or WebGPU `f32` evaluation can alter floating-point ULP rounding and flip near-ties (especially around `DEFICIT_TOL = 1e-9` and `betterScore`'s `1e-12` relative tolerance).
   - *Mitigation:*
     - WebGPU is **strictly a candidate generator / bounder** with conservative relative safety slack (e.g., `1e-4`), identical to `GOSolver/gpu.ts`; every winning candidate and every ranking row is certified in **exact `f64`** on CPU/Wasm.
     - During migration, keep a differential oracle test mode comparing compressed-IR `f64` scores against reference `teamRotationNodes` evaluation within `1e-11` relative tolerance and verifying zero feasible-optimality regressions across the full `priority-*` fixture suite (`engine/packages/optimizers/kqm/src/tests/fixtures/`).

5. **Gear-Driven Rotation Control-Flow Changes (Sacrificial Resets, AtkSpd, Heal/Stat Thresholds):**
   - *Risk:* Skipping `replayFor` via an unsound cache key could miss a gear-induced rotation change (`KQM_HANDOFF.md` explicitly warns "Never reuse whole plays by gear").
   - *Mitigation:* Never cache by gear identity alone. Track the simulation's **dynamic read-set** (which sim-affecting weapons/sets are active + every `(stat, threshold/branch)` queried via `calculate`). Any build whose active sim-gear or queried stat values diverge triggers a real replay, and Stage 3 always certifies the Top-K candidates on their own true replays (`DPS = total / exactTime`).

6. **Browser Deployment Constraints (`SharedArrayBuffer` / COOP-COEP, WebGPU Availability, Bundle Size):**
   - *Risk:* Many static hosts lack COOP/COEP headers for `SharedArrayBuffer`; Safari/Firefox/headless Node may lack WebGPU; large Rust/Wasm binaries hurt initial load.
   - *Mitigation:*
     - Use `SharedArrayBuffer` opportunistically; fall back seamlessly to one-time `postMessage` transfer of the compact (~100–500 KB) binary Team IR per worker.
     - Keep the unified Rust/Wasm engine `#![no_std]` (or lean `alloc` with `opt-level = "z"` / `lto = true`), targeting **<80–150 KiB gzipped**, lazy-loaded only when entering KQM/Team Optimize.
     - Make WebGPU strictly opt-in/auto-detected; CPU-Wasm+SIMD128 is the first-class fast path.

---

## 7. Phased Implementation & Verification Plan

| Phase | Scope | Key Deliverables | Exit Criteria / Verification |
|---|---|---|---|
| **Phase 1: Unified Rust/Wasm Engine + Single Pool** | `character/src/kqm/*`, `engine/tools/kqm/*`, worker pools | Persistent `#![no_std]`/lean Rust/Wasm engine (IR folder, algebraic compressor, SIMD128 VM, AD + Frank-Wolfe, affine/polymatroid B&B, O(1) crit, Favonius curve). Unified worker pool; zero main-thread Wasm modules. | Bit-compatible or strictly better scores on all existing KQM unit/exact/tier tests; ≥5× inner search speedup; peak RSS <400 MiB on Flins Full. |
| **Phase 2: Parameterized Team IR + Global Joint Solver** | `kqm/src/*`, `team/src/teamSources.ts` | Level-0 Parameterized Team IR (stat-vector weapons + gated special passives). Damage-vs-ER frontier + Global 4-Member Joint Discrete Solver. Move `rankAll()` outside optimization loop. Delete `missed*` patch cascade. | Equal or strictly higher team DPS across all `priority-*` and `favonius-settle` fixtures (verify simultaneous 2–4 member swap cases); Flins Full <1.5s CPU-only. |
| **Phase 3: Fast Event-Tape Replay + Compiled Wasm Stats** | `team/src/kqmReplay*.ts`, `engine/packages/sim/*` | Compiled Wasm stat evaluator replacing `kqmReplayCalculation.ts`. Worn-gear-only Event Tape + post-hoc candidate bitmasks. Deterministic 1-sample fast-path + parallel pool sampling + read-set replay caching. | Exact attack/energy/DPS parity on Skirk Full & rotation archetype suites; replay time drops ≥5× (Skirk Full <2s). |
| **Phase 4: WebGPU Mega-Batch + Rust `simCore`** | `GOSolver/gpuDevice.ts` integration, `engine/packages/sim` | Single-shader WGSL Mega-Batch frontier & exact non-monotone/spill sweeps with f64 CPU certification. Progressive port of `simCore` frame loop + aura/ICD/window engine to Rust/Wasm. | Zero `inexact` fallbacks on WebGPU-capable devices; Flins Full <0.5s (GPU), Skirk Full <0.5s; peak RSS <250 MiB across all workloads. |
