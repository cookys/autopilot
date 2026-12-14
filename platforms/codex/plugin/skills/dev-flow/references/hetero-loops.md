# Heterogeneous Review Loops

> Reference for the dev-flow heterogeneous review loops and gating scripts.
> Origin: `project/plans/_archive/2026/09/2026-09-04-dev-flow-hetero-loops-default.md` D2 deliverable.

This reference indexes the three deterministic scripts supporting dev-flow's plan-review scaffolding, heterogeneous code-review loop execution, and phase review receipt gating.

### scripts/plan-rubric-scaffold.js

- **What**: Generates a structured rubric markdown skeleton from an input plan document.
- **When**: Called during the `plan_review` scaffolding stage before freezing review rubrics.
- **Contract**: Canonical options and flags in `node scripts/plan-rubric-scaffold.js --help`; indexed in `docs/scripts-inventory.md`.

### scripts/hetero-review-loop.js

- **What**: Executes multi-seat review collection, disposition aggregation, verdict synthesis, and opt-out receipt generation. Supports `--exclude <pathspec,...>` on `collect` to omit generated or mirrored files via negative pathspecs, records `excluded` and `diff_bytes` in `range.json`, and warns if diff size exceeds 400,000 bytes prior to dispatching.
- **When**: Called by the `hetero_review` generation-adversarial review loop via `collect`, `finalize`, or `opt-out` subcommands.
- **Large range**: A range too large for one packet is split by path with `--packets <packets.json> --packet <id>` (every changed file in exactly one packet) and gated by `check-phase-review-receipt.js --packets`; `--exclude` is never the way to shrink a review.
- **Frozen review set that cannot take new files**: when a fix adds files the first set cannot absorb, review the rest with a second set and gate with `check-phase-review-receipt.js --chain A,B --ledger <dir> --branch <b> --phase-base <sha>`; every set must be SHIP-AS-IS, set k must start at set k-1's last reviewed head, and every changed path must lie in some set's range. Packets members are not supported yet: validate those separately with `--packets`.
- **Contract**: Canonical options and subcommands in `node scripts/hetero-review-loop.js --help`; indexed in `docs/scripts-inventory.md`.

### scripts/check-phase-review-receipt.js

- **What**: Validates phase review receipts (`receipt-<phase>.json`) against git history and review artifacts, or validates plan artifact blocker dispositions.
- **When**: Called when gating the move past a review node on a finalized `SHIP-AS-IS` review receipt, a valid `off` opt-out receipt, or dispositioned candidate blockers.
- **Merge gate runs on the tip**: the merge gate runs `check-phase-review-receipt.js` against the branch tip that gets merged, never against the last reviewed head. Below the generation cap, any product-code delta after the last reviewed head gets one more single-seat delta review, so the receipt passes on the tip (a process rule, no flag). At the generation cap, the PM ruling plus a post-head ledger: `--post-head-ledger <file>` (Mode A only; `--chain`, `--packets` and Mode B refuse it). The ledger is JSON, `{"schema":"post-head-ledger/1","phase":"<id>","reviewed_head":"<full sha>","ruling":"<PM ruling id or text>","commits":[{"sha":"<full sha>","paths":["..."],"verification":"<how depth-0 verified it: red/green or mutation, with an evidence path>"}]}`, and `--post-head-target <ref>` (required with the ledger; what the branch merges into, normally origin/develop) names the merge target. It is a declaration, not a trust root: the checker re-derives the branch's own commits, `git rev-list --no-merges <head>..<tip> ^<target>`, and each commit's paths (`git diff-tree -r --no-renames --name-only`) and fails on any unlisted commit, any path outside a commit's listed paths, any extra or duplicate sha, an empty verification, a phase or reviewed_head mismatch, or a head that is not an ancestor of the tip. Commits that came in by merging the target into the branch are not listed (another phase reviewed them). The target is not trusted: it is resolved to a sha and must descend from `--phase-base` and must not contain the last reviewed head (so not the tip, the branch, or a line that already took the work); it must also lie on the first-parent history of `refs/remotes/origin/develop` (a fixed ref, not a flag: fetch first; a missing or unresolvable ref fails closed, and the removed `--post-head-target-ref` is refused), so a side branch cut from the phase base cannot hide an unreviewed commit; `--post-head-target` without the ledger is refused. A merge commit in that range whose tree differs from git's own re-merge of its two parents (`git diff-tree --remerge-diff`: conflict resolution, evil merge, taking one side whole, `-X`, `-s ours`) must be listed under its own sha with paths covering that difference; a clean merge needs no entry, and a merge with more than two parents fails closed.
- **Repair recheck at the cap**: policy version 1 stays at two generations. Policy version 2 uses `generationCapFor(version, 'plan'|'code')`: the plan loop cap is 4 and the code loop cap is 2 (M1b: from generation 3 on the code loop dispatches no repair round; the cap recheck decides freeze or `generation_cap_requires_depth_0_adjudication`, a depth-0 ruling). After the last generation the plan or code is repaired and ONE cheap seat of a family other than the implementer's answers `fixed | not_fixed` per open blocker only, with no way to raise new findings (plan loop: `dispatch-plan-review.js --repair-recheck`; code loop: `hetero-review-loop.js recheck`; shared rules in `scripts/lib/repair-recheck.js`). All fixed freezes the review (`generation_cap_repair_recheck_passed`); any `not_fixed` keeps `generation_cap_requires_depth_0_adjudication` and lists only those blockers for the PM. Detail: `skills/hetero-review/references/plan-loop.md`, `skills/hetero-review/references/code-loop.md`.
- **Cross-family rule**: the converged generation needs at least one reviewed seat whose model family differs from the implementer's. `hetero-review-loop.js collect` requires `--implementer-engine <id[,id]>` at generation 1 (a later generation reads it back from the chain; an engine whose family is unknown is refused); `finalize` re-derives the check and, with no cross-family reviewed seat, writes `capability_warnings` (`no_cross_family_seat`, listing seat and implementer families) into the generation record and returns FIX-THEN-SHIP instead of SHIP-AS-IS; the checker re-derives it from the ledger and exits non-zero. The only exception is `finalize --same-family-exception "<source>: <reason>"`, where `<source>` is a decision card id (`d-xxxxxxxx`) or a fleet message id (26-char ULID); without a valid source finalize refuses, and the checker accepts only the form finalize recorded. No environment variable and neither `--allow-seat-gap` nor `AUTOPILOT_MIN_REVIEWED_SEATS` skips it. A script written for one approved exception must not be reused for ordinary phases.
- **Contract**: Canonical options and usage in `node scripts/check-phase-review-receipt.js --help`; indexed in `docs/scripts-inventory.md`.

### scripts/check-unmerged-ship.js

- **What**: Lists heads that got a SHIP-AS-IS verdict (hetero ledgers, or a single-seat `dispatch-review.sh` run manifest, which records `verdict`, `head`, `repo_root`, `fleet_task`) and are not in the target branch.
- **When**: Fired by the default-on `unmerged-ship-advisory` Stop hook (once per 15 min per session); run by hand with `--json` to see every item.
- **Contract**: Options, exit codes and the `markBlocked` fleet call in the script header; indexed in `docs/scripts-inventory.md`.

### scripts/land-branch.js

<<<<<<< HEAD
Depth-0 may land a reviewed branch with one command and read only its JSON line: `node scripts/land-branch.js --branch <ref> --review-json <file> --fleet-task <id> --body-file <file> --review-generation <n> [--push]`. `--review-generation` is required. n is the generation that passed; 1 = first-pass (the first review was SHIP-AS-IS). A missing or invalid n is usage, exit 2, before any git command. The merge commit's final paragraph is `QC-Verdict: SHIP-AS-IS (<model>)`, `Review-Generation: <n>`, `Fleet-Task: <id>`, `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. It fetches, refuses anything but `SHIP-AS-IS`, merges `--no-ff`, runs affected suites and the landing checks, and with `--push` updates `develop` only when the base is still an ancestor. Exit 0 only for `landed` or `merged_not_pushed`. The log path is the JSON `log` field. Do not re-drive those steps by hand.

Depth-0-B adoption (the sub-executor's result file is trusted, the green is not re-run in the mainline): `--result-file <file>` adopts the dispatch result JSON's `tip_verify` as the tip green (accepted: `pass` with a `commit` equal to the branch tip the merge takes, or the strings `no_source` / `skipped_by_flag`; anything else is `verify_not_green`, exit 1, before any git write) and skips the affected-suites run unless `--suites-result <file>` (the affected-suites contract output for the reviewed diff) is given, in which case its `rc=<n> <path>` lines decide `new_red` with `--known-red` still applying. `--merge-base-move` absorbs a base that moved after the review instead of stopping at `base_moved`: with `--push`, a non-ancestor base is merged into the local merge (`git merge --no-ff <base-ref>`; a conflict there is `conflict`, nothing pushed) and the new tip is pushed. Contract: script header; indexed in `docs/scripts-inventory.md`.
=======
Depth-0 may land a reviewed branch with one command and read only its JSON line: `node scripts/land-branch.js --branch <ref> --review-json <file> --fleet-task <id> --body-file <file> --review-generation <n> [--push]`. `--review-generation` is required. n is the generation that passed; 1 = first-pass (the first review was SHIP-AS-IS). A missing or invalid n is usage, exit 2, before any git command. The merge commit's final paragraph is `QC-Verdict: SHIP-AS-IS (<model>)`, `Review-Generation: <n>`, `Fleet-Task: <id>`, `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. It fetches, refuses anything but `SHIP-AS-IS`, merges `--no-ff`, runs affected suites and the landing checks, and with `--push` updates `develop` only when the base is still an ancestor. Exit 0 only for `landed` or `merged_not_pushed`. A landed or merged_not_pushed line adds `writeback` (ok | failed | skipped): after the merge the script writes one `[land] merge=<sha12> target=<branch> cleanup=<ok|partial:…> train=<…|none>` comment to the fleet ticket and one JSON line to `${AUTOPILOT_STATE_DIR:-~/.autopilot}/land-records.jsonl`; a writeback problem never fails the land. The log path is the JSON `log` field. Do not re-drive those steps by hand. Contract: script header; indexed in `docs/scripts-inventory.md`.
>>>>>>> origin/develop

## Consult before design

Canonical call site is the dev-flow `plan` node (the receipted consult step); this section documents the rail, it is not a second statement of the rule. For an L or XL task, before the design decision, write the design question and relevant artifacts to files and call `bash scripts/dispatch-consult.sh --question-file <path> --artifact <path>` to get one bounded outside opinion before committing to the design.

## Plan-review Gate & Frozen Rubrics

The `plan-review` node ensures architectural, design, and boundary assumptions are rigorously challenged before code implementation starts. Invoked via `autopilot:hetero-review` with the target plan file path, the loop scaffolds a structured evaluation matrix using `scripts/plan-rubric-scaffold.js`.

### Why the Gate Requires a Frozen Rubric (ADR-0001 & Depth-0 Re-derivation)
Under ADR-0001, any review verdict remains merely an unverified claim until depth-0 tooling independently re-derives it from the reviewer's structured JSON artifact and the exact base..head range or plan revision it reviewed. A passing review verdict in isolation cannot serve as a deterministic gate because review evaluations are vulnerable to post-hoc rubric drift or subjective goalpost movement. Therefore, the gate requires:
1. A **frozen rubric** generated prior to review evaluation, locking the criteria against retrospective watering-down.
2. Verification via `node scripts/check-phase-review-receipt.js --plan-artifact <file> --dispositions <file>` exiting 0, confirming every candidate blocker has an explicit accepted or rejected disposition.
3. In case the `plan_review` configuration knob resolves to `off`, an explicit opt-out receipt generated by `scripts/hetero-review-loop.js opt-out --knob plan_review` along with a `capability_warnings` record.

### Three-State Configuration Knobs
The review knobs (`plan_review`, `hetero_review`, `consult_dispatch`) follow uniform tri-state semantics:
- `off`: The stage is skipped; an explicit opt-out receipt is stamped and a `capability_warnings` entry is emitted.
- `on`: An explicit seat tuple is strictly required; any missing, incomplete, or malformed tuple immediately exits 3.
- `auto`: If at least one qualified seat exists in the execution topology, the seat tuple expands automatically from topology and stamps `resolved_from: topology`. If the configuration file is absent, JSON is malformed, or zero qualified seats are discovered, it falls back to a claude-native seat, stamps `resolved_from: native-fallback`, emits a `capability_warnings` line, and the review stage still executes.

Receipt verdicts strictly permit only two tokens: `SHIP-AS-IS` and `FIX-THEN-SHIP`. Furthermore, reviews employ the unified severity vocabulary without inventing novel severity terms. Implementer claims of passing status remain claims until mechanically verified.

---

## Code-review Gate & Receipt Chain Validation

The `code-review` node runs once, after all units, on the full diff from the marker's `base_ref`, and gates `qc-gate` on:
`node scripts/check-phase-review-receipt.js --ledger <ledger> --phase full --branch <b> --phase-base "$(cat <ledger>/phase-full.base)"`

### What Receipt Validation Checks
1. **Contiguous Generation Chain**: Verifies that generations start at generation 1, increase contiguously without gaps, and link each iteration's base and head commits.
2. **Matching Head & Base**: Validates that the receipt's reviewed range matches the exact current branch HEAD and the recorded immutable base. A review of stale commits cannot gate current code.
3. **SHIP-AS-IS Verdict or Explicit Opt-Out**: Confirms that the final aggregated verdict across seats is `SHIP-AS-IS` with all identified blockers dispositioned, or that a valid opt-out receipt was produced when `hetero_review` was configured to `off`.

A heterogeneous implementer reporting all-green tests is treated as a claim, never a gate. Only depth-0 re-derivation by `scripts/check-phase-review-receipt.js` over reviewer JSON artifacts and commit ranges unlocks the next node. Per-unit checking is the `verify` node's qualified verifier, not this loop.

---

## Review Nodes & Strength

Which review nodes run is the graph's decision (`node scripts/stage-graph.js nodes --size <size> …`); how strongly each is checked is a separate axis:

| Node | Why it exists | Strength |
|------|---------------|----------|
| `plan-review` | Front-loads a frozen rubric where a plan carries design decisions, catching conceptual flaws before code exists | The plan loop's seat panel (`plan_review` knob) |
| `verify` | Stops errors compounding across units: each unit is checked by a qualified verifier before the next starts | One qualified verifier (`engine-scorecard.js current --role verifier`) |
| `code-review` | One cross-model pass over the whole change, where blind spots of a single family show | The distinct model families `scripts/resolve-review-loop.sh --field required_review_families` resolves from risk and roster; low risk defaults to one family with a fresh-context reviewer; a shortfall goes through `on_engine_unavailable`, never silently lowered; the marker records the families actually used |
| `qc-gate` | Deterministic regression floor (tests, lint, completeness) | Project gate or `autopilot:quality-pipeline` |

Enforcement is `scripts/hetero-review-loop.js` receipts plus `scripts/check-phase-review-receipt.js` re-derivation.

---

## Context Health Check Reference

When sessions are extended or context feels degraded, measure the token budget against the 200K baseline (1 token ≈ 3.5 bytes for mixed-language codebases):
- **Fixed layer** (loaded every session): CLAUDE.md, MEMORY.md, auto-injected context.
- **Loaded this session**: Skills invoked in current conversation.
- **On-demand** (not yet loaded): Remaining skills, knowledge files.

If usage exceeds 70%, flag for attention and consider compression or file splitting.

