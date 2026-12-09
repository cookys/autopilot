# Rubric — 2026-12-06-loop-convergence.md

R1: The plan adopts the trio synthesis "Recommended rule" points 1-7 as written; it neither drops nor changes a point (open-blocker accounting, mandatory cross-family prior_checks from g2, converged = 0 new blockers and every prior blocker verified, scope rule with neon's regression case, cap 5, divergence at g>=3 when open(g) >= open(g-1), mechanical locus keys, per-generation receipt fields).
R2: A failed repair can never freeze: the plan names a concrete mechanism (state or input -> result) by which an accepted blocker that is not verified fixed keeps the loop open or sends it to the PM.
R3: A reworded re-raise of an accepted blocker cannot become a new finding: identity is keyed on a mechanical locus, not on claim text, and the plan says where the key is computed for plans and for code.
R4: The checker re-derives locus keys, classes, open[] and outcome from snapshots and raw seat outputs; counts in a receipt are never trusted. No new trust machinery (hash chains, ledgers, attestation) is introduced (ADR-0001).
R5: The touch list covers every file that reads or pins the generation cap of 2 or the generation-2-only logic, including the m6 gate, the codex mirrors and the docs; out-of-scope items are named with a reason.
R6: Each of the four required negative controls (reworded re-raise stays not_fixed, failed repair blocks the freeze, divergence triggers early PM handoff, cap is 5) is specified as a test that is red on the current develop before it is green.
R7: Gates are planned for: skills/CLAUDE.md scorecard-first (ON/OFF eval evidence or an explicit report that it cannot be produced), profiles-hash-repin order for hetero-loops.md, and the m6 new-mechanism gate (Plan trailer + receipt with lineage).
R8: No hosted CI, no new npm dependency, Node built-ins only; tests use a sandbox HOME or temp dirs and never touch live config.
R9: Scope of this review (generation 2 and later): a finding is blocking only if its failure_scenario names a concrete input or state that leads to a wrong result in the plan as written; style, wording and re-litigating the settled rule points 1-7 are non-blocking.
