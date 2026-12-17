# Plan Review Loop — Adjudication and Freeze Discipline

This document specifies the judgment rules and freeze discipline for heterogeneous plan reviews.

## Core Principle: Claims vs Gates (ADR-0001)

The plan review loop's dispatch mechanism is `scripts/dispatch-plan-review.js` (which research-to-ship's Phase 3 invokes via the `autopilot:hetero-review` skill).

A hetero engine's green verdict is a claim that depth-0 must independently re-derive, never a gate that stands on its own. The review verdict is not self-authenticating: depth-0 (the calling session) re-derives the verdict from the reviewer's structured JSON artifact and the exact base..head range or frozen plan artifact it reviewed. Each finding in that JSON carries `class` (kebab-case defect class) and `class_sites` (every `path:line` of that class in the diff); a plain-text severity emoji or Critical/Major/Minor/Suggestion line with a bracketed id, with or without MUST-FIX, is the same contract, and each severity-emoji header is its own finding; a later generation is collected only when `class_scan` gives every site as `path:line` plus a nonempty covering test.

No trust machinery (no hash chains, event ledgers, witness receipts, attestation, or trust roots) is introduced. The authoritative state is derived strictly from the artifact and rubric evidence.

## Quality of Disposition Rationales

Depth-0 writes an explicit disposition per finding: either `accept-and-fold` or `refute-with-rationale`. Blocker findings must never be deferred.

A good disposition rationale:
- Must tie directly to concrete evidence in the diff, plan text, architecture requirements, or project constraints.
- Avoids bare assertions (e.g. "disagree", "not needed", or "will fix later").
- Clearly demonstrates why the finding is invalid or how the plan text already addresses the risk, citing specific sections, line numbers, or invariant contracts.

## Freeze Predicate

The plan review loop freezes when either:
1. The rubric is frozen and `node scripts/check-phase-review-receipt.js --plan-artifact <file> --dispositions <file>` exits 0 with zero unrepaired and zero deferred blockers; OR
2. A valid opt-out receipt is written via `node scripts/hetero-review-loop.js opt-out --knob plan_review` when the `plan_review` knob resolves to `off`.

Receipt verdict tokens are strictly `SHIP-AS-IS` and `FIX-THEN-SHIP`. Severities use only existing vocabulary (`Critical`, `Major`, `Minor`, `Suggestion`).

## The Growth Rail

Plan review enforces strict scope control across generations:
- Generation 1 reviews the initial plan and rubric with the full seat panel.
- This multi-generation rule applies to directional plans whose reversal cost is high (dev-flow L/XL, or `review_risk` high). XS–S and `plan_review: off` keep the opt-out path; a generation-1 READY does not gain a new required artifact field.
- From generation 2 the review is a delta: whether the previous dispositions folded correctly, and whether the fold created a new contradiction. Settled items stay settled.
- The loop freezes when a generation has no open blocking finding and no blocker candidate still without a disposition, at any generation. It does not stop just because a generation number was reached.
- Generation 3 and later send one cross-family seat (manifest order, deterministic). Prefer the seat that raised the previous generation's Critical when that seat is outside the implementer family.
- The plan cap is 4. The code loop cap is 2 (M1b). At plan generation 4 with open findings the artifact records `cap_action: split_or_rewrite`; the PM ruling is `split_plan` or `rewrite_plan` with a reason. A plan receipt past that cap is rejected. A code receipt at code generation 2 with `pm_adjudicated` still passes; generation 3 and beyond dispatch no repair round.
- **Repair recheck** (PM ruling, the cap stays at two generations): after the plan is repaired, `dispatch-plan-review.js --repair-recheck <g2-artifact.json> --plan-file <repaired plan> --manifest-file <manifest> --implementer-family <family[,family]>` asks ONE cheap seat of another family, per open blocker only, whether the repaired section fixed the original claim (`fixed | not_fixed` plus a one-line reason). The answer schema has no field for new findings and any extra key or foreign id makes it `recheck_invalid` (nothing frozen). All fixed: the new artifact `<plan>.g2-recheck.json` is READY with `policy_reason: generation_cap_repair_recheck_passed`. Any `not_fixed`: CONDITIONAL with `generation_cap_requires_depth_0_adjudication`, listing only those blockers. No seat outside the implementer's family, or an unchanged plan, fails closed to depth-0 adjudication. The generation-2 artifact is never rewritten. The Chinese-model gate applies to the recheck seat as to any review seat.
- **Generation-2 notes**: at generation 2 only, a blocking finding whose `failure_scenario` (the input or state that leads to a wrong result) is empty is demoted after admission to non-blocking (`disposition_reason: no_reachable_scenario`, recorded in provenance); the rubric digest is untouched and generation 1 is unchanged.
- Every artifact carries `usage` (`{input_tokens, output_tokens, total_tokens}` summed over attempts; `null` when no runner reported any, never zero) and `duration_ms`; each attempt carries the same two fields.

## Refusals that dispatch zero seats (why was my g1/g2 refused)

`scripts/dispatch-plan-review.js` refuses several things before any seat runs. In one 2026-10-21 session they cost three resubmits because the facts lived only in the script header. In the order they were hit:

1. `plan_unregistered`: the plan needs a row in the INDEX (`bash scripts/resolve-project-paths.sh --field index`) with Version `active` (or pass `--allow-unregistered` for a scratch/consumer repo; a repo with no INDEX is auto-allowed).
2. Context file denied: a `--context-file` under the resolved plans dir's `**/evidence` (`resolve-project-paths.sh --field plans_dir`), the resolved backlog file or its `backlog/` directory (`--field backlog`), or any review artifact (`*-out.json`, dispositions, findings, `*.as-reviewed-*`) is refused as blind context (`scripts/lib/plan-review-context.js` `DENIED_DIRS` / `DENIED_NAMES`). Put the excerpt in a neutral path such as `<plans_dir>/context/`. The context path set is frozen at generation 1 (a different set at generation 2 is exit 3); edited content of the same paths is resealed as a new version (state `context_versions`, artifact `context_sha256`), so a fold may edit a context file before generation 2.
3. Plan path: a relative `--plan-file` resolves against `--repo-root` (never the cwd) and must stay inside it (an absolute path elsewhere is allowed but carries no git provenance); a same-named differing file under the cwd prints a warning. Artifacts record `plan_path`, `plan_git_blob_sha`, `repo_head_sha`, `plan_dirty_vs_head` beside `plan_sha256`. Pass `--expect-revision <git-rev>` to refuse (exit 2, no seat dispatched) when the plan differs from `<git-rev>:<plan path>`.
4. `plan_growth_hard_stop` (plan grew past 1.5x versus g1; warning at 1.25x): shrink the plan, never raise the ratio. The refusal dispatches zero seats and writes NO terminal lock — the session stays resumable. Depth-0 confirms the growth by re-running the same round with `--confirm-growth "<reason>"`; the reason and the growth ratio are then recorded in the generation artifact (`growth_confirmation`). A session that already reached a real semantic verdict stays terminal and cannot be reopened with this flag.
5. Timeout: the default `--timeout 5m` starves a `max`/`xhigh` seat; pass `--timeout 20m` for any non-default effort. A timed-out seat with empty stdout is misclassified as a binding mismatch, so check the scratch stderr first.
5. Freeze check after g2 must run against the as-reviewed snapshot, not the edited working copy: the receipt binds to the plan bytes that were submitted (observed with `plan.as-reviewed-g2.md` versus the edited r3).
