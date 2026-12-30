---
name: hetero-review
description: >
  Router for dual heterogeneous review on frozen plan rubrics or code diffs.
  Use when: "plan loop review hetero", "過 hetero loop review".
  Not for: implementation (→ /l4–/l6), opinions (→ consult), messaging peers (→ agent-call).
---

> 不選引擎：派工由呼叫端經 scripts/dispatch.js 或 scripts/resolve-dispatch.sh 依 scripts/lib/routing-table.json 決定，本檔不寫死引擎或順序。

# Hetero Review — Multi-Family Verification Loops

Thin router for heterogeneous multi-model review. Which rail: the intent table in [`references/hetero-dispatch.md`](../../references/hetero-dispatch.md). Claude 家族席由 chair 用 Agent 派，工頭只等檔。Verdicts are claims until depth-0 re-derives them (both loop references § Core Principle); receipt verdict tokens and severity vocabulary: `references/code-loop.md` § Freeze Predicate.

The three knobs `plan_review`, `hetero_review`, and `consult_dispatch` each take `off`/`on`/`auto` — never `on` with an empty tuple, never silently skipped; full semantics (opt-out receipt, `resolved_from`, `capability_warnings`, exit 3): [`references/knobs.md`](references/knobs.md).

## Routing Decision

| Input Shape | Target Loop | Reference |
|---|---|---|
| Plan file path (e.g. `docs/plans/*.md`) | Plan Loop | [`references/plan-loop.md`](references/plan-loop.md) |
| Branch, diff, or current phase (e.g. `phase-1`, git diff) | Code Loop | [`references/code-loop.md`](references/code-loop.md) |
| Ambiguous / neither clear | Decide from Parameters | Judge from the parameters (path, phase, diff); do not ask the user |

## Plan Loop Protocol

Prose execution sequence for plan files (see [`references/plan-loop.md`](references/plan-loop.md) for judgment rules):

1. Scaffold the rubric: run `node scripts/plan-rubric-scaffold.js --plan <file>` unless a rubric already exists.
2. Build the reviewer manifest by reading `bash scripts/resolve-review-loop.sh --field plan_reviewer_engine` and the matching `plan_reviewer_runner` / `plan_reviewer_effort` fields for the chair seat, and the `plan_deep_reviewer_*` fields for the deep seat, adding a third seat only when `bash scripts/resolve-review-loop.sh --field plan_review_resolved_from` prints topology and the topology's plan review panel has three seats.
3. Run `node scripts/dispatch-plan-review.js` with a 20 minute timeout. Applicability (directional plans only), freeze predicate, and generation composition / plan cap / `cap_action`: `references/plan-loop.md` § The Growth Rail and § Freeze Predicate. Cross-family seat requirement (verdict `CONDITIONAL`/`no_cross_family_seat`, `--same-family-exception` lift): `references/code-loop.md` § Cross-family seat requirement.
4. Depth-0 (the calling session, not this skill) writes a disposition per finding, either accept-and-fold or refute-with-rationale, and never defers a blocker.
5. The loop freezes once `node scripts/check-phase-review-receipt.js --plan-artifact <file> --dispositions <file>` exits 0.
6. Record the artifact paths in the project ledger.
7. When the `plan_review` knob resolves to `off`, write the opt-out receipt via `node scripts/hetero-review-loop.js opt-out --knob plan_review` instead of running the loop.

## Code Loop Protocol

Prose execution sequence for code phases and diffs (see [`references/code-loop.md`](references/code-loop.md) for judgment rules):

1. Run `node scripts/hetero-review-loop.js collect --phase <p> --generation <n> ...` to snapshot the range and collect reviewer outputs.
2. Depth-0 writes dispositions for all candidate findings.
3. Run `node scripts/hetero-review-loop.js finalize --phase <p> --generation <n> --dispositions <file>` to aggregate verdicts (ledger archive: `references/code-loop.md` § Ledger archive).
4. On a `FIX-THEN-SHIP` verdict, dispatch the emitted hands brief through the topology using `bash scripts/dispatch-hetero.sh` at rung 0, then collect the next generation over the delta and finalize again, repeating until `SHIP-AS-IS`.
5. Run `node scripts/check-phase-review-receipt.js` in receipt mode (`--packets` for a packet set).
6. The eventual merge commit carries the existing `QC-Verdict` trailer unchanged.
7. When the `hetero_review` knob resolves to `off`, write the opt-out receipt via `node scripts/hetero-review-loop.js opt-out --knob hetero_review` instead of running the loop.

**MUST-READ**: [`references/plan-loop.md`](references/plan-loop.md) and
[`references/code-loop.md`](references/code-loop.md) — read both before routing, even when the
input shape only calls for one loop: the code loop's freeze predicate and the plan loop's
receipt rules cross-reference each other.
