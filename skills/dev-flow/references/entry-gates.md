# Entry gates, research, proposal and plan (M, L, XL)

> Read when the session enters `intent`, `diagnose` (L/XL), `research`, `proposal` or `plan`. Moved verbatim from `dev-flow/SKILL.md`.
> "Session Start", "Sizing" and "Stage protocol" are sections of that file.

### Branch freshness

| Behind | Ahead | Status | Action |
|--------|-------|--------|--------|
| 0 | any | Up to date with main | Proceed |
| 1-5 | any | Slightly behind | Proceed with note |
| >5 | 0 | Behind, no local work | Merge the latest trunk yourself, note one line on the fleet task, continue |
| >5 | >0 | DIVERGED | Merge the latest trunk yourself, note one line on the fleet task, continue; report only if the merge conflicts |

### intent

`node scripts/stage-advance.js --to intent`, then work the Entry gates; leave `intent` only when gates 1–7 pass.

Gates 1–7 are listed in `SKILL.md` § Nodes; all pass before the first `implement`, and a blocked gate is surfaced to the
decision-maker. Unprocessed session digests count as prior learnings (gate 3). A draft that covers the same feature, module or user story (gate 5): the executor decides whether to adopt it; record the decision on the fleet task. The plan file is on disk
before `plan-review` (§ plan).

Record the goal, scope boundary and completion conditions on the fleet task.

```markdown
## Project Goal

> **Final goal**: [one sentence]
> **Success criteria**: [quantifiable conditions]
> **Scope boundary**: [explicit include/exclude]
```

Each success criterion carries (a) a measurable threshold — number, percentage, boolean state, or named command output — AND (b) how it will be verified. If either is missing, supply the assumption on the fleet task and continue. Pick acceptance
patterns (ids + evidence incl. negative controls) from [acceptance-patterns.md](../../../references/acceptance-patterns.md).

**Task tracking at intent**: follow the table below and record the result as one post on the fleet task; no sub-tasks. First load the required skills for each affected area via the Skill tool. At `finish`, run `autopilot:finish-flow`.

#### Scope Completeness Audit — checklist

Walk the dimensions checklist below. For each "yes" row, either add a unit or document on the fleet task why it is explicitly out-of-scope. Record dimension-by-dimension coverage on the fleet task.

| Dimension | Trigger |
|-----------|---------|
| Source code + tests | Almost always |
| User-facing docs (README, guides, help text) | Any user-visible behavior change |
| API / interface reference | Any public interface change |
| Config file templates / examples | Any new or changed config format |
| CHANGELOG entry | Any release-worthy change to a versioned artifact |
| Version bump (semver) | Any externally-visible change to a versioned artifact |
| Version sync verification (grep) | Any version bump — `grep` the old version string across **all tracked files** (no extension pre-filter); N hits ⇒ the edit list touches all N. Never enumerate the file list from memory |
| Migration guide / notes | Any breaking change or schema change |
| Dependent repos / external consumers | Any interface change with downstream consumers |
| Credit / attribution | Any feature absorbing external OSS, prior art, or third-party design — README's `Inspired By` / credits section lists the source(s) |
| Dogfood target | Any tooling/infra change (does it apply to itself?) |

- **User-stated requirements ledger**: list EVERY requirement stated (verbatim quote each) → map each to a unit. Record it on the fleet task; finish-flow's goal review checks every row. An accepted requirement that maps to nothing = audit FAILS.
- Every "Source code + tests" module found here is cross-referenced against `.claude/skill-routing.md` (or the
  project equivalent) — it is the skill-routing task's input.
- CEO mode: the CEO runs the audit and records coverage on the fleet task.

**Ladder probe** (Entry gate 7, at the end of `intent`; L/XL bugs at the end of `diagnose`): `node scripts/probe-unknown.js
classify --ledger <ledger> --work-unit <task-id> [--terms <terms>]`. Ledger: `<project>/ledger/decisions.jsonl`
(omitted ⇒ `~/.autopilot/ladder/<repo-hash>.jsonl`). Terms → references/card-relocated.md#ladder-probe-terms. Nothing qualifies
⇒ run `classify` without `--terms`; expect `U0` → `proposal` unless another signal fires.

`eligible_max` picks the node; `recommend` only picks the rail inside `research`:

| `eligible_max` | Next |
|----------------|------|
| `U0` | No unknown: read the local hits it lists; propose from your own knowledge → `proposal` |
| `U1`–`U4` | An unknown exists, whatever `recommend` says → `research` (`--research` on `stage-graph.js next`); `recommend: none` there means the rung is skipped, not that nothing is unknown |

Sizes without a `research` node (XS–M bugs) work an unknown cause inside `diagnose` (`autopilot:debug` step 4).

### diagnose

`node scripts/stage-advance.js --to diagnose`, then invoke `autopilot:debug` unless the root cause is already known; either way, state the
root cause in one sentence before leaving the node. L/XL bugs also run Entry gates 1–7 (§ intent) here.

### research (when `classify` reports `eligible_max` above `U0`)

`node scripts/stage-advance.js --to research`, then act on `recommend` from the latest `classify`; re-run `classify` after each receipt until it says `U0` / `none`,
then advance to `proposal`. Budgets per work unit: U1 2 · U2 1 · U3 1 · U4 1 — a spent rung is never repeated.

| `recommend` | Rail, then receipt |
|-------------|--------------------|
| `U1` | `bash scripts/dispatch-consult.sh --question-file <q> --artifact <a> --ladder-receipt <ledger> --ladder-terms <terms> --ladder-unknown-type <unknown_type> --ladder-signals <ids> --ladder-work-unit <unit>` (writes its own receipt) |
| `U2` | `autopilot:survey` (`issue-search` mode for a `why` unknown), then `node scripts/probe-unknown.js receipt --ledger <ledger> --rung U2 --unknown-type <unknown_type> --terms <terms> --signals <ids> --work-unit <unit>` |
| `U3` | The `rail` classify names: `dispatch-discuss` (qualified discuss seat), else `autopilot:think-tank` (`whether`) / `autopilot:debugger` PUA (`why`); receipt `--rung U3 --rail <rail> --families <a,b>` (non-heterogeneous rail: add `--heterogeneous false`, no `--reason`) |
| `U4` | A spike in a throwaway worktree; receipt `--rung U4 --question <q> --criterion <c> --result pass\|fail\|inconclusive` |
| `none` (rung skipped, e.g. `not-heterogeneous`, or budget spent) | Research with local means (repo, docs, knowledge); record what stays assumed, then advance to `proposal`, which lists it |

An unknown still open once its rungs are spent or skipped is the research result, not a stop: it goes into
`proposal` as an assumption. U5 (owner) is never recommended: it is reached only by a board-class stop
(Session Start) or the stall fuse, carrying the ladder receipts — never by an unknown research could not close.

### proposal

`node scripts/stage-advance.js --to proposal`, then choose the recommended approach yourself. Record the assumptions (from research, or your own knowledge at U0) and the choice in the plan, then continue to `plan`. Only an authority boundary or a Goal change uses `open-decision.js` in [`skills/ceo-agent/SKILL.md`](../../ceo-agent/SKILL.md).

### plan

`node scripts/stage-advance.js --to plan`, then:

| Size | Plan |
|------|------|
| M | Entry gates 1–5 (§ intent) first. In-session: unit list (one task each), the verify command, acceptance. Write the in-session plan to a file so the rail can review it, then go to `plan-review`: either run the plan review (`check-phase-review-receipt.js --plan-artifact … --dispositions …` exits 0) or, only when `bash scripts/resolve-review-loop.sh --field plan_review` resolves to `off`, record and validate an opt-out receipt (`node scripts/hetero-review-loop.js opt-out --phase <phase> --knob plan_review --ledger <ledger> --repo-root <repo>`, then `node scripts/check-phase-review-receipt.js --ledger <ledger> --phase <phase> --branch <b>`). Skipping the node is not accepted |
| L, XL | User-provided plan ⇒ use it. Needs design ⇒ design it yourself, then write the plan and continue. Consult only for hard-to-reverse or shared-architecture decisions. Write it to `<plans_dir>/YYYY-MM-DD-<feature-name>.md` (`<plans_dir>` is `bash scripts/resolve-project-paths.sh --field plans_dir`, without a trailing `/`) per [references/plan-template.md](../../../references/plan-template.md) and confirm it is on disk (`ls`) before `--to plan-review` — no code before it. Project setup is mandatory even with a user-provided plan: project directory, branch, project index (bootstrap commands per project config) |

**Consult before design (L, XL; the ladder's U1 at this call site)**: `node scripts/probe-unknown.js classify
--ledger <ledger> --work-unit <phase> --terms <dependency terms, as at intent>`; call `bash scripts/dispatch-consult.sh --question-file
<design-question> --artifact <plan-draft> --ladder-receipt <ledger> --ladder-terms <terms> --ladder-unknown-type
<unknown_type> --ladder-signals <ids> --ladder-work-unit <phase>` **only on `recommend: U1`**. Any other
`recommend` follows the research table; a skipped U1 (`not-heterogeneous`, `consult_dispatch: off`) never invokes
`dispatch-consult.sh`. From here on the work unit is the phase id. Rail details:
[references/hetero-loops.md#consult-before-design](hetero-loops.md#consult-before-design).

L/XL units are recorded on the fleet task (Mission routing: one per admitted graph node).
