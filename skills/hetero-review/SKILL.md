---
name: hetero-review
description: >
  Router for dual heterogeneous review on frozen plan rubrics or code diffs.
  Use when: "plan loop review hetero", "過 hetero loop review".
  Not for: implementation (→ /l4–/l6), opinions (→ consult), messaging peers (→ agent-call).
---

# Hetero Review — Multi-Family Verification Loops

Thin router for heterogeneous multi-model review. Under ADR-0001, a review verdict is a claim until depth-0 re-derives it from the reviewer's JSON artifact and the exact base..head range it reviewed; a hetero implementer's green is a claim, never a gate. Which rail: the intent table in [`references/hetero-dispatch.md`](../../references/hetero-dispatch.md). Claude 家族席由 chair 用 Agent 派，工頭只等檔。

The three knobs `plan_review`, `hetero_review`, and `consult_dispatch` each take off/on/auto:
- `off`: stage is skipped, an opt-out receipt is written, and a `capability_warnings` line is emitted.
- `on`: an explicit tuple is required; incomplete or invalid tuple exits 3 with existing message shape.
- `auto`: with ≥1 qualified seat expands tuple from topology and stamps `resolved_from: topology`; with absent file, malformed JSON, or zero seats falls back to native claude-native seat, stamps `resolved_from: native-fallback`, emits a `capability_warnings` line, and the stage still runs (never `on` with an empty tuple, never silently skipped).

Receipt verdict tokens are strictly `SHIP-AS-IS` and `FIX-THEN-SHIP`. Severities use existing vocabulary (Critical/Major/Minor/Suggestion).

## Routing Decision

| Input Shape | Target Loop | Reference |
|---|---|---|
| Plan file path (e.g. `docs/plans/*.md`) | Plan Loop | [`references/plan-loop.md`](references/plan-loop.md) |
| Branch, diff, or current phase (e.g. `phase-1`, git diff) | Code Loop | [`references/code-loop.md`](references/code-loop.md) |
| Ambiguous / neither clear | Clarify Target | Ask user whether input is a plan file or phase/branch code diff |

## Plan Loop Protocol

Prose execution sequence for plan files (see [`references/plan-loop.md`](references/plan-loop.md) for judgment rules):

1. Scaffold the rubric: run `node scripts/plan-rubric-scaffold.js --plan <file>` unless a rubric already exists.
2. Build the reviewer manifest by reading `bash scripts/resolve-review-loop.sh --field plan_reviewer_engine` and the matching `plan_reviewer_runner` / `plan_reviewer_effort` fields for the chair seat, and the `plan_deep_reviewer_*` fields for the deep seat, adding a third seat only when `bash scripts/resolve-review-loop.sh --field plan_review_resolved_from` prints topology and the topology's plan review panel has three seats.
3. Run `node scripts/dispatch-plan-review.js` with a 20 minute timeout. For a directional plan (L/XL, or `review_risk` high; XS–S stay on the existing opt-out / `plan_review: off` path and do not pick up this loop), keep going while a blocking finding is open or a blocker candidate has no disposition, and stop when none is (plan findings are only blocking or non-blocking; an undisposed non-blocking finding does not hold the loop). Generation 1 is a full panel. Generation 2 is a full-panel delta review. From generation 3 one cross-family seat reviews, preferring the seat that raised the previous Critical. The plan cap is 4 (`generationCapFor(2, 'plan')`); the code loop stays at its own cap. At plan generation 4 with anything still open, the receipt records `cap_action: split_or_rewrite` and the PM rules `split_plan` or `rewrite_plan`. Same cross-family rule as the code loop: with no reviewed seat outside Claude's family (a chair that fell back to opus@claude-native, `same_family_as_depth0`) the verdict is CONDITIONAL (`no_cross_family_seat`), never READY, and step 5's receipt check fails; only `--same-family-exception "<d-xxxxxxxx|fleet message id>: <reason>"` lifts it. A consult answer from a Claude-family seat is labelled `same_family_opinion` and is never a review seat.
4. Depth-0 (the calling session, not this skill) writes a disposition per finding, either accept-and-fold or refute-with-rationale, and never defers a blocker.
5. The loop freezes once `node scripts/check-phase-review-receipt.js --plan-artifact <file> --dispositions <file>` exits 0.
6. Record the artifact paths in the project ledger.
7. When the `plan_review` knob resolves to `off`, write the opt-out receipt via `node scripts/hetero-review-loop.js opt-out --knob plan_review` instead of running the loop.

## Code Loop Protocol

Prose execution sequence for code phases and diffs (see [`references/code-loop.md`](references/code-loop.md) for judgment rules):

1. Run `node scripts/hetero-review-loop.js collect --phase <p> --generation <n> ...` to snapshot the range and collect reviewer outputs.
2. Depth-0 writes dispositions for all candidate findings.
3. Run `node scripts/hetero-review-loop.js finalize --phase <p> --generation <n> --dispositions <file>` to aggregate verdicts. When `review_ledger_archive.dir` is set, finalize copies the ledger; see the `scripts/review-ledger-archive.js` row in [`skills/quality-pipeline/SKILL.md`](../quality-pipeline/SKILL.md).
4. On a `FIX-THEN-SHIP` verdict, dispatch the emitted hands brief through the topology using `bash scripts/dispatch-hetero.sh` at rung 0, then collect the next generation over the delta and finalize again, repeating until `SHIP-AS-IS`.
5. Run `node scripts/check-phase-review-receipt.js` in receipt mode (`--packets` for a packet set).
6. The eventual merge commit carries the existing `QC-Verdict` trailer unchanged.
7. When the `hetero_review` knob resolves to `off`, write the opt-out receipt via `node scripts/hetero-review-loop.js opt-out --knob hetero_review` instead of running the loop.

**MUST-READ**: [`references/plan-loop.md`](references/plan-loop.md) and
[`references/code-loop.md`](references/code-loop.md) — read both before routing, even when the
input shape only calls for one loop: the code loop's freeze predicate and the plan loop's
receipt rules cross-reference each other.
