# Plan: review-loop convergence by open-blocker accounting

Fleet task 01M95TNX1M88HH8M3H73C9XEFB (chair decision: adopt trio synthesis rule points 1-7 as written). Trio artifact: `project/plans/evidence/2026-12-06-loop-convergence/synthesis.md` (three seats, fable / astra / neon, same five blobs; raw answers in `raw/` beside it).

## 問題

Both loops stop at generation 2 and count only NEW blockers, so a failed repair can freeze (fleet 01M95P1SAV: the recheck is optional and past the cap) and a reworded re-raise counts as new (the fingerprint hashes claim text).

## 規則（synthesis "Recommended rule" 1-7，照抄不改）

1. **Open-blocker accounting.** open(g) = new admitted blockers + prior accepted blockers not verified. Generation 1 is a full review. Every generation g>=2 has two parts: mandatory `prior_checks` (`fixed` / `not_fixed` for accepted blockers; `refutation_holds` / `refutation_fails` for refuted blockers, answered by a seat outside the implementer's family) and a delta review of the repaired sections or hunks.
2. **Converged** = 0 new blockers, every prior blocker `fixed` or `refutation_holds`, cross-family rule met, all on the exact snapshot. That freezes READY / SHIP-AS-IS with no PM.
3. **Scope.** A finding on an unchanged locus is blocking only when its `failure_scenario` cites a changed section or hunk as the cause (a regression caused by the repair; neon's case: a repair in cap.js relies on an invariant in scheduler.js:12). Any other finding on an unchanged locus is an out-of-scope note listed for the PM. A re-raise on an unchanged locus matching a disposition is a note when the disposition is a confirmed refutation and `not_fixed` when it is an accepted blocker. An empty `failure_scenario` is demoted at every generation from 2 on.
4. **Cap 5** generations (was 2). `plan_growth_hard_stop` stays. At the cap or on divergence the PM gets only the open items with their disposition table. `refutation_fails` goes to the PM as one item and does not loop again.
5. **Divergence** at g>=3: open(g) >= open(g-1) sends the loop to the PM early.
6. **Identity is mechanical.** locus_key = hash(rubric_id, section_anchor) for plans, sha256(class, sorted paths) for code. An unresolvable anchor makes the finding invalid and the seat retries once. A section-bytes hash compared across snapshots decides "changed". An ambiguous match stays open for depth-0. `re_raises` is an advisory link only. Today's fingerprint/id stays as the instance id.
7. **Receipt per generation**: policy version, generation, rubric digest, this and the previous snapshot (plan_sha256, or base/head shas), implementer families, per-seat {id, family, raw path + sha256}, per finding {instance id, locus_key, severity, failure_scenario, re_raises, class = new|re_raised|out_of_scope|demoted, reason}, prior_checks, dispositions path + sha256, open[1..g], outcome = converged|continue|diverging|cap. The checker recomputes locus keys, classes, open[] and outcome from snapshots and raw seat outputs and fails on any mismatch.

## 範圍

```yaml
scope:
  - { id: loop-convergence, repo: autopilot, paths: [scripts/lib/loop-convergence.js, scripts/lib/repair-recheck.js, scripts/lib/plan-review-findings.js, scripts/dispatch-plan-review.js, scripts/hetero-review-loop.js, scripts/check-phase-review-receipt.js, scripts/m6-receipt.sh, scripts/lib/new-mechanism-gate.js, scripts/lib/plan-convergence.js, scripts/CLAUDE.md] }
```

## Touch list

- New `scripts/lib/loop-convergence.js`: one home for locus_key, section anchors, class assignment, open(g), outcome, divergence. Both loops and the checker call it, so the checker re-derives with the same code the loops use.
- `scripts/lib/repair-recheck.js`: GENERATION_CAP 2 -> 5, statuses `refutation_holds|refutation_fails`, per-generation prior_checks (closed `{id,status,reason}`); per-kind status pair (D1).
- `scripts/lib/plan-review-findings.js`: locus_key and section anchors; fingerprint kept as instance id; demotion guard `< 2` (D7).
- `scripts/dispatch-plan-review.js`: hard cap 2 (lines ~88, 261-262) -> 5; demotion from g2 on; `--repair-recheck` becomes the per-generation prior_checks step; growth rail kept.
- `scripts/hetero-review-loop.js`: collect / finalize / recheck use locus key and open counts.
- `scripts/check-phase-review-receipt.js`: re-derive open[] and outcome; `--pm-freeze` no longer tied to `generation === 2` (lines ~788-789); policy_reason set (lines ~665-666) gains diverging.
- `scripts/m6-receipt.sh`, `scripts/lib/new-mechanism-gate.js`: read GENERATION_CAP (5) and accept early handoff outcomes (D8).
- Docs: `skills/hetero-review/references/plan-loop.md`, `code-loop.md`, `skills/dev-flow/references/hetero-loops.md`, `skills/ceo-agent/references/level-front-door.md` (line ~223), repo `CLAUDE.md` (line ~78), `docs/scripts-inventory.md`, `CHANGELOG.md`. Codex mirrors of every touched script and skill reference under `platforms/codex/plugin/`.
- Out of scope: `evals/skill-onoff/packs/*` (frozen), `scripts/check-loop-convergence.js` (separate mission gate).

## Design details (g1 folds; refine rules 1-7, change none)

- D1 `validateAnswer` allows per id only its kind's pair: accepted -> fixed|not_fixed; refuted (blocker candidate, disposition `rejected`, at any generation) -> refutation_holds|refutation_fails; a cross-kind status invalidates the answer. A no_seat / invalid / unavailable run is retried once on the next cross-family seat; still unanswered, the blockers stay open and the receipt records handoff_reason `prior_checks_unanswered`. Every `rejected` candidate stays open, at any generation including a zero-accepts generation 1, until a cross-family seat answers refutation_holds on the current snapshot; a same-generation rejection is verified in the next generation, so a loop never converges or ends on an unverified rejection. A `fixed` answer is counted `not_fixed` when the snapshot digest equals the previous one.
- D2 Outcome stays exactly converged|continue|diverging|cap (rule 7 unchanged). `cap` means the loop stops for the PM: generation == 5 with open(5) > 0, or a non-null `handoff_reason` in {refutation_fails, prior_checks_unanswered, plan_growth_hard_stop (growth measured against generation 1)}. Convergence is evaluated first, so generation 5 with open(5)=0 is `converged`. A refutation_fails item is listed in open(g). The checker's policy_reason set gains these reasons. The receipt also records the evaluated seat roster and `excluded_seats`, so `no_seat` is re-derivable. Evaluation order: converged first, then cap, diverging, continue.
- D3 Plan seats return `section_anchor`: NFKC-normalized heading text, lowercased, runs outside `\p{L}\p{N}` replaced by `-`, ends stripped, duplicates `-2`, `-3`; an empty slug becomes `h<ordinal>`. A heading's section is its own text up to the next heading of ANY level (the title H1 does not span the file). A prior anchor missing from the new snapshot is an ambiguous match that stays open for depth-0. Code: `class` is the existing kebab-case finding class, paths come from `class_sites`. Every g>=1 prompt carries the computed heading-to-anchor table. Prompt and validator change with it.
- D4 Each artifact stores locus_key per finding. A finding at the locus_key of a prior accepted blocker is `re_raised` and joins it: the blocker stays open (contested) even if the prior_check says fixed; it is verified only in a generation with no re_raise at its locus. NC1 covers a re-raise at a repaired locus with a `fixed` prior_check.
- D5 On an unchanged locus a finding blocks only if the seat sets `introduced_by_change: true` and its failure_scenario cites a changed locus in fixed form (`#<anchor>` for plans, backticked `path:line` inside a changed hunk for code, never a bare basename or prose word; the token ends at whitespace, `)` or `,`) and says how that edit causes the failure; otherwise it is an out-of-scope note listed for the PM. depth-0 may refute a false claim. g>=2 prompts say so.
- D6 Every generation directory 1..g stays under the review state directory with plan bytes (code: a local ref `refs/autopilot-review/<session>/g<N>` pins that head), its dispositions file and every raw seat output, prior_checks included, with path + sha256. The checker re-hashes and recomputes open[1..g] in plan and code modes; a missing input fails closed `rederive_input_missing`.
- D7 No-scenario demotion at every generation from 2 on (test at g3).
- D8 pm_adjudicated is accepted at integer generation >= 2 when the re-derived outcome is `cap` through a handoff_reason or `diverging`, and at >= the policy's cap as before; pm_msg and follows_task unchanged.
- D9 `policy_version` is stamped on every receipt and impl_review (absent = 1). The checker and m6 gate pick their rules from it: 1 keeps cap-2 semantics, 2 uses cap 5 plus D8. This branch is judged by develop's loops, so its receipts are version 1; after merge new loops mint version 2 and a new freeze on version 1 is refused. The gate copies that judge are those of the merge base (develop) and the receipt's own tree; a version-1 pm_adjudicated at generation 2 passes before this change and after it (test in `m6-receipt.test.sh` and `new-mechanism-gate.test.js`).
- D10 Node built-ins only; tests use sandbox HOME, temp dirs, stub seats. ON/OFF evidence only if a small new pack is cheap; otherwise reported as not producible. Scope paths gate managed scripts only (tests, mirrors, docs are in the touch list).

## Tests and negative controls

Existing loop, receipt, m6 and gate tests (`dispatch-plan-review`, `repair-recheck` + fixture, `check-phase-review-receipt-*`, `m6-receipt`, `qc-gate`, `resolve-review-loop-a`, `new-mechanism-gate.test.js`) stay green; cap-2 pins move to 5 under version 2.
New `hooks/tests/loop-convergence.test.sh`, each RED on develop by an assertion (not a missing file), then GREEN. NC1/NC2 drive both loops, NC3 the checker, NC4 loops and m6-receipt.sh:
- NC1 a reworded re-raise of an accepted blocker (claim text changed, same locus) stays `not_fixed`, never a new finding.
- NC2 g2 with 0 new blockers and an accepted blocker `not_fixed` (or no prior_checks at all) never freezes.
- NC3 both loops (stub seats through g3) and the checker: open(3) >= open(2) halts at g3 with `diverging` and a handoff listing only open items.
- NC4 cap is 5: generation 5 with open=0 -> `converged`; with open>0 -> `cap`; generation 6 refused; m6 at-cap pm_adjudicated needs generation >= 5 under version 2. Also: g2 with no eligible cross-family seat -> `cap` with handoff_reason, not `continue`.
- NC5 neon's regression case: an unchanged-locus finding with `introduced_by_change` and a fixed-form citation stays blocking; the same finding citing the path but describing a failure present on the previous snapshot, or naming a heading word only in prose, is an out-of-scope note.
- NC6 a receipt whose open[] or outcome was hand-edited fails the checker.

## Gates

- skills/CLAUDE.md scorecard-first: ON/OFF eval evidence, or an explicit report that it cannot be produced (D10).
- hetero-loops.md edit: `profiles-hash-repin` order.
- m6 gate: `Plan: autopilot:project/plans/2026-12-06-loop-convergence.md@<sha>#loop-convergence` plus a `scripts/m6-receipt.sh` receipt.

## 驗收

Code loop of this branch reaches SHIP-AS-IS; NC1-NC4 red on develop, green on the branch.
