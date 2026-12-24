# Code Review Loop — Adjudication and Freeze Discipline

This document specifies the judgment rules and freeze discipline for heterogeneous code reviews.

## Core Principle: Claims vs Gates (ADR-0001)

A hetero implementer's green or reviewer green verdict is a claim that depth-0 must independently re-derive, never a gate that stands on its own. Depth-0 re-derives the verdict from the reviewer's structured JSON artifact and the exact `base..head` commit range it reviewed. Each finding in that JSON carries `class` (kebab-case defect class) and `class_sites` (every `path:line` of that class in the diff); a MUST-FIX, Critical, or Major finding must also carry `failure_scenario` (one concrete reachable scenario: the input or state that leads to the wrong result); a plain-text severity emoji or Critical/Major/Minor/Suggestion line with a bracketed id, with or without MUST-FIX, is the same contract, and each severity-emoji header is its own finding; a later generation is collected only when `class_scan` gives every site as `path:line` plus a nonempty covering test.

No trust machinery (no hash chains, event ledgers, witness receipts, attestation, or trust roots) is used. The integrity is established by snapshot shas, reviewer artifacts, and verifiable execution receipts.

## Quality of Disposition Rationales

Depth-0 evaluates all candidate findings emitted by the heterogeneous review panel. Each finding receives a disposition:
- `verified`: finding is confirmed and valid.
- `refuted`: the finding is wrong. For a Critical or Major finding it carries `"refutation_kind": "false_claim"` (the code does not do what the finding says) or `"unreachable"` (no input or state reaches it) and a non-empty `"evidence"` (file:line, a command with its output, or a test). "Not blocking", "low impact" and "follow-up" are not kinds: a true finding is never refuted.
- `downgraded` (Critical or Major findings only): the finding is true but its impact is smaller than reported. Fields: `"to": "Minor" | "Suggestion"`, `"evidence_kind": "unreachable" | "impact_bounded"`, a non-empty `"evidence"`. It is recorded as that lower severity from then on and no longer blocks.
- `deferred`: non-blocker deferred with explicit justification (not allowed for a Critical or Major finding).

Gate rule A as a machine check: a Critical or Major finding leaves the gate only as `verified` (then a later generation's resolution closes it), `refuted` with kind and evidence, or `downgraded` with its fields. `finalize` exits 1, naming the finding id, when a Critical or Major disposition lacks these fields; `check-phase-review-receipt.js` fails the same for every generation whose chain entry carries `disposition_schema: 2` (written by the new `finalize`; `DISPOSITION_SCHEMA` in `scripts/lib/review-chain-derive.js`). Entries without the marker, finalized by the old `finalize`, are not re-judged whatever their `finalized_at`. Rule A is enforced in one place, `scripts/lib/review-chain-derive.js`: for a chain entry carrying `disposition_schema: 2`, a Critical or Major finding whose disposition lacks these fields stays open in every consumer (`finalize`, the receipt check, `--packets`, `--post-head-ledger`), so no path treats it as closed.

A good disposition rationale for code-review findings:
- Ties the refutation to concrete code evidence, tests, runtime semantics, or existing invariants rather than bare assertion.
- Demonstrates why the reported issue cannot occur, is already mitigated by an invariant upstream, or is an intentional design trade-off documented in ADRs.

Closing an earlier finding is explicit. A verified finding from an earlier generation stays open until a later generation's dispositions file lists it under `"resolutions": [{"id": "<finding id>", "rationale": "<what you re-read or re-ran to confirm the fix>"}]`; a later generation that simply stops reporting it closes nothing, and re-raising the same problem under a new id leaves the old id open until it is explicitly resolved. `finalize` and `check-phase-review-receipt.js` refuse a resolution that names no open verified finding. A chain whose `closed_findings` stamps are stale is repaired with `node scripts/hetero-review-loop.js refinalize --ledger <dir> --phase <id> --generation <last>` (re-derives from the on-disk evidence; refuses if any findings/dispositions sha256 changed).

Resolve syntax, exactly as `scripts/hetero-review-loop.js` reads it: in generation N's dispositions file add a top-level `"resolutions"` array (optional; an array, else exit 1). Each entry is an object with a non-empty string `id` (the earlier finding's id) and a non-empty string `rationale`; an id may appear once, and may not name a finding of generation N itself. After finalize, `refinalize --add-resolutions <file>` closes open findings through `review-<phase>/resolutions-addendum.json`; its entries are `{ id, rationale, fix_sha, reviewed_head }`, verified against the chain and git. `finalize` prints `open_findings_count`, which counts every verified finding not yet resolved this way (it does not yet separate a verified finding awaiting its resolution from other open ones; BL-0399 tracks the split).

Two integrity items (BL-0384 and BL-0389; the BL-0389 warning adds no receipt, chain or range field, while the BL-0384 refusal adds `unresolved_allowed` only when `--allow-unresolved` is used, and the opt-in items below add `resolutions_addendum` / `range_mode` only when their flags are used; each of these three fields needs a checker from this version):
- `finalize` refuses by default when the verdict is `SHIP-AS-IS` but verified findings of earlier generations remain open with no resolution: exit 1 and nothing written (no snapshot, chain or receipt change). The message lists their ids (first 8 characters) and says to add a `resolutions` entry to this generation's dispositions file (still editable at that point) or to opt out. Leaving a known Minor open on purpose stays legal through `finalize --allow-unresolved --reason "<text>"`; the reason must be non-empty (without it, or with `--reason` alone, finalize refuses before any write). The receipt then carries `unresolved_allowed: { reason, ids: [full finding ids] }`, and `check-phase-review-receipt.js` re-derives the id set (earlier-generation open findings, in order) and the non-empty reason; a mismatch is red. Without the opt-out no field is written. `refinalize` keeps the field in step with a resolutions addendum and drops it when nothing is left open. Rollout: a receipt carrying `unresolved_allowed` is only re-derived by this checker version (an older checker accepts it silently), so upgrade consumer repos before relying on it.
- `collect` can compare the range it is about to review with the range the caller declared. Declare it in the first paragraph of the `--spec-file` as `Range: full` (base is the phase's generation 1 base), `Range: delta` (base is the previous generation's head) or `Range: <base>..<head>` (compared after both sides are resolved to full shas), or pass `--expect-range <same syntax>`, which wins over the header and says so. A mismatch prints a `WARNING:` line; `--strict-range` makes it an error raised before `g<N>/` exists, so the generation number is not consumed. Nothing declared means nothing is checked.
- `refinalize --add-resolutions <file> --repo-root <path>` closes an open verified finding of an already finalized chain without editing any dispositions file (their sha256 pins stay valid). The file is `[{"id", "rationale", "fix_sha", "reviewed_head"}]`; it is written to `review-<phase>/resolutions-addendum.json` and the receipt gains a top-level `resolutions_addendum: {path, sha256}`. Before writing, refinalize re-derives each claim from the chain and git and refuses (exit 1, nothing written) unless the id is an open verified finding, `reviewed_head` is the head of a finalized generation, and `fix_sha` is an ancestor of `reviewed_head` and a strict descendant of the head of the generation that raised the finding (the code the reviewers flagged, so a commit inside that generation's own range is no fix). `check-phase-review-receipt.js` repeats all three checks and the sha pin itself. The fields exist only on receipts that used the flag; a checker from before this change reports an `open_findings` length mismatch on them, so upgrade the checker before gating such a receipt.
- `collect --generation <n> --full-range` (n > 1) reviews `<generation 1 base>..<head>` instead of the delta from the previous head, so files unchanged since generation 1 are in the diff again (the case a `--exclude` or a late fix otherwise hides). The chain entry and `range.json` gain `range_mode: "full"`; the checker accepts such an entry only when its base is the phase base, and still requires every other generation to chain from the previous head. Older checkers report `Chain broken` on it. `--phase-base` is read at generation 1 only: given a different value at generation > 1, `collect` prints `WARNING: --phase-base ignored at generation > 1; use --full-range`.

## Freeze Predicate

The code review loop freezes when either:
1. A `SHIP-AS-IS` verdict is finalized with a contiguous, head-matching generation chain verified by `node scripts/check-phase-review-receipt.js` in receipt mode; OR
2. A valid opt-out receipt is written via `node scripts/hetero-review-loop.js opt-out --knob hetero_review` when the `hetero_review` knob resolves to `off`.

Receipt verdict tokens are strictly `SHIP-AS-IS` and `FIX-THEN-SHIP`. Severities use only existing vocabulary (`Critical`, `Major`, `Minor`, `Suggestion`).

Verdict rule (PM ruling 01M6Q49K0K, 2026-11-06): a verified finding at `Major` or above that no later generation has resolved makes the verdict `FIX-THEN-SHIP` and the receipt fails. A verified `Minor` is listed in `open_findings` and does not block.

A range too large for one packet is split by path with `--packets <packets.json> --packet <id>` (every changed file in exactly one packet) and gated by `check-phase-review-receipt.js --packets`; `--exclude` is never the way to shrink a review.

Default ledger and usage: with `--ledger` omitted the loop uses `${AUTOPILOT_STATE_DIR:-$HOME/.autopilot}/review-ledgers/<repo-basename>/<branch-slug>/` (the git-common-dir pointer file is still written). Each chain entry and seat record carries `usage` (null when the runner reported none, never zero) and `duration_ms`; seats also list `attempts` (format retries included).

Repair recheck at the cap: `hetero-review-loop.js recheck --phase <id> --generation <n> [--repaired-head <rev>] [--seats <specs>]` takes the generation's unresolved Critical/Major findings, builds for each the hunks of reviewed head..repaired head near the file:line it names, and asks ONE seat of a family other than the implementer's (cheapest effort first; seats from the resolver or `--seats`; the Chinese-model gate stays in the dispatch path) for `fixed | not_fixed` with a one-line reason. It writes `review-<phase>/recheck-g<n>.json` and changes neither the chain nor the receipt. All fixed: `SHIP-AS-IS` with `generation_cap_repair_recheck_passed`. The passing seat's output is bound as `recheck.seat.artifact {path, sha256}` (path relative to the ledger dir); the receipt gate recomputes the sha256 and, if the artifact is JSON, requires every id in its `results`/`findings` to have a result entry. Any `not_fixed`: `FIX-THEN-SHIP` with `generation_cap_requires_depth_0_adjudication`, listing only those. Extra keys or ids outside the blocker set: `recheck_invalid`, exit 5, nothing frozen; no seat of another family: `recheck_no_seat`, exit 5.

Packet set rule on heads: every packet pins the same range h1 (the earliest first reviewed head), and the exact cover is checked at h1. One exception: a packet may be first reviewed at a later head h2 when none of that packet's own paths changed between h1 and h2. A packet whose own paths changed in h1..h2 is refused ("first reviewed at a different head"); a change to another packet's file does not matter to it, but that other packet must be re-reviewed at the new tip (generation 2).

## The Growth Rail

Code reviews enforce incremental delta verification to prevent unbounded loops and scope creep:
- Each new generation reviews only the delta since the previous generation's head.
- A new generation never re-reviews the entire phase range from scratch.
- Verified findings from prior generations are tracked until closed by subsequent reviewer artifacts over the delta.
- A reviewer withdraws its own earlier finding only by repeating the id on a line whose claim starts exactly `REVOKED:` (the `scripts/dispatch-review.sh` prompt teaches this); free-text "withdrawn" is not a withdrawal.
- The generation chain must remain strictly contiguous from phase base to head.

## Cross-family seat requirement

Applies to both the plan loop and the code loop: with no reviewed seat outside Claude's family (a chair that fell back to opus@claude-native, `same_family_as_depth0`) the verdict is CONDITIONAL (`no_cross_family_seat`), never READY, and the receipt check (`check-phase-review-receipt.js`) fails; only `--same-family-exception "<d-xxxxxxxx|fleet message id>: <reason>"` lifts it. A consult answer from a Claude-family seat is labelled `same_family_opinion` and is never a review seat.

## Ledger archive

When `review_ledger_archive.dir` is set, finalize copies the ledger; see the `scripts/review-ledger-archive.js` row in [`skills/quality-pipeline/SKILL.md`](../../quality-pipeline/SKILL.md).
