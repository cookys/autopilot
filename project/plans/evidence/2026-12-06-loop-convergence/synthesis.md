# Loop convergence: trio synthesis (Fleet-Task 01M95TNX1M88HH8M3H73C9XEFB)

Base: develop b866a81f5a. All three seats read the same five blobs: plan-loop.md@34a25d53c3a9, code-loop.md@9f2ea8aa1f6b, hetero-loops.md@cc42667d0ded, repair-recheck.js@0323ce713293, plan-review-findings.js@d5e5a82c2f65.
Raw answers: panel3/0-claude-fable-5-2.out, 1-gpt-6.2-astra.out, 2-gemini-4-neon-high.out (in this directory).

## Points all three agree on
- P1 and P2 are wrong as written. Counting only NEW blockers lets a failed repair freeze. The rule must count OPEN blockers: new ones, plus earlier accepted blockers that have not been verified fixed. Converged means: on the exact reviewed bytes or head, 0 new blockers AND every earlier blocker is verified.
- Folding the repair recheck into every generation from 2 on, as mandatory `prior_checks` (the closed `{id,status,reason}` schema of repair-recheck.js), is what fixes 01M95P1SAV. Today the fixes go unverified because the recheck is optional and sits past the cap.
- Delta-only review starts at generation 2 (as now), not 3. When an accepted blocker is raised again, it becomes `not_fixed`, never a note. An empty `failure_scenario` is demoted at every generation from 2 on.
- Identity must not hash the claim text. Today's plan fingerprint hashes it, so rewording the claim makes a "new" finding. Key on a locus instead: plan = rubric_id + section anchor; code = class + path. Keep today's fingerprint/id only as the instance id. A reviewer's `re_raises` tag is an advisory link only; leaving it out never makes a finding new.
- The checker re-derives everything from snapshots and raw seat outputs. The counts in the receipt are compared, never trusted.

## Where they differ
| Point | fable | astra | neon |
|---|---|---|---|
| Cap | 5 | 5 | 4 |
| P5 divergence | open(N) >= open(N-1) at N>=3 | reject (the cap bounds cost) | open not dropping 2x in a row, g>=3 |
| Finding on an untouched surface | out-of-scope note, listed for the PM | may stay blocking if the repair caused it | must stay blocking (case: a repair in cap.js relies on an invariant in scheduler.js:12) |
| Re-raise of a REFUTED item | a cross-family seat answers refutation_holds/fails | the refutation stands only while its evidence covers the witness | demote if the locus is unchanged |
| Matching | locus + surface-hash (mechanical) | structured witness match (needs judgment) | locus + exact fingerprint + re_raises |

## Recommended rule (chair decides)
1. **Open-blocker accounting.** open(g) = new admitted blockers + prior blockers that are not verified. Generation 1 is full review. Every generation g>=2 has two parts: mandatory `prior_checks` (fixed / not_fixed for accepted blockers; refutation_holds / refutation_fails for refuted blockers, answered by a seat outside the implementer's family), plus a delta review of the repaired sections or hunks.
2. **Converged** = 0 new blockers, every prior blocker is `fixed` or `refutation_holds`, and the cross-family rule is met, all on the exact snapshot. That freezes as READY / SHIP-AS-IS with no PM.
3. **Scope.** A finding on an unchanged locus is blocking only when its `failure_scenario` cites a changed section or hunk as the cause; that is a regression caused by the repair, which was neon's case. Any other finding on an unchanged locus becomes an out-of-scope note, listed for the PM. A re-raise on an unchanged locus that matches a disposition is a note when the disposition is a confirmed refutation, and `not_fixed` when it is an accepted blocker.
4. **Cap 5** generations. `plan_growth_hard_stop` is kept. At the cap, or on divergence, the PM gets only the open items with their disposition table. `refutation_fails` goes to the PM as one item and does not loop again.
5. **Divergence** at g>=3: when open(g) >= open(g-1), the loop goes to the PM early. This is fable's form. Neon's "two in a row" fires almost at the cap anyway. Using open counts answers astra's objection, which applied to counting new blockers only.
6. **Identity is mechanical.** locus_key = sha256(rubric_id, section_anchor) for plans and sha256(class, sorted paths) for code. An unresolvable anchor makes the finding invalid, and the seat retries once. A section-bytes hash, compared across snapshots, decides whether the locus is "changed". Astra's witness matching is rejected because it needs judgment. An ambiguous match stays open for depth-0.
7. **Receipt per generation**: policy version, generation, rubric digest, this snapshot and the previous one (plan_sha256, or base/head shas), implementer families and per-seat {id, family, raw path + sha256}, and per finding {instance id, locus_key, severity, failure_scenario, re_raises, class = new|re_raised|out_of_scope|demoted, reason}. It also records prior_checks, the dispositions path + sha256, open[1..g], and outcome = converged|continue|diverging|cap. The checker recomputes locus keys, classes, open[] and the outcome, and fails on any mismatch.

## Touch list
- Scripts:
  - `scripts/lib/repair-recheck.js`: GENERATION_CAP 2->5, refutation statuses, per-generation prior_checks.
  - `scripts/lib/plan-review-findings.js`: locus_key, section anchors.
  - `scripts/dispatch-plan-review.js`: lines 88/261-262 hard cap 2, generation-2-only demotion, the --repair-recheck path becomes per-generation.
  - `scripts/hetero-review-loop.js`: collect/finalize/recheck, locus key, open counts.
  - `scripts/check-phase-review-receipt.js`: re-derive open[] and the outcome; `--pm-freeze` is tied to `generation === 2` at lines 788-789; the policy_reason set at lines 665-666.
  - `scripts/m6-receipt.sh`, `scripts/lib/new-mechanism-gate.js`: both read GENERATION_CAP; check the at-cap logic.
- Docs:
  - `skills/hetero-review/references/plan-loop.md`, `code-loop.md`
  - `skills/dev-flow/references/hetero-loops.md`
  - `skills/ceo-agent/references/level-front-door.md:223`
  - repo `CLAUDE.md:78`
  - `docs/scripts-inventory.md`
  - `CHANGELOG.md`
- Tests:
  - `hooks/tests/dispatch-plan-review.test.sh`, `repair-recheck.test.sh`, `fixtures/repair-recheck/g2-artifact.json`
  - `check-phase-review-receipt-cross-seat.test.sh`, `check-phase-review-receipt-post-head.test.sh`
  - `m6-receipt.test.sh`, `qc-gate.test.sh`, `resolve-review-loop-a.test.sh`
  - `scripts/lib/new-mechanism-gate.test.js`
  - Negative controls: a reworded re-raise stays not_fixed; a failed repair blocks the freeze.
- Codex mirrors: `platforms/codex/plugin/scripts/{check-phase-review-receipt.js,dispatch-plan-review.js,hetero-review-loop.js,m6-receipt.sh,lib/repair-recheck.js,lib/new-mechanism-gate.js}` and `platforms/codex/plugin/skills/{dev-flow/references/hetero-loops.md,hetero-review/references/plan-loop.md,code-loop.md,ceo-agent/references/level-front-door.md}`.
- Out of scope:
  - `evals/skill-onoff/packs/*` (frozen eval snapshots).
  - `scripts/check-loop-convergence.js`, a separate ceo-agent mission gate.
- Gates to plan for:
  - Changing what the skill docs demand is a guidance change, so skills/CLAUDE.md scorecard-first needs ON/OFF eval evidence.
  - Editing the hetero-loops.md text may trigger profiles-hash-repin.
