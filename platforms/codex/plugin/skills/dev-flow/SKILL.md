---
name: dev-flow
description: >
  Start before code. Sizes XS–XL, bug, urgent.
  Use when: "I'm starting on X", "quick fix", "continuing from yesterday",
  "我要開始做 X", "快速修一下", "接續昨天的進度".
  Code task.
  Not for: debugging (→ debug), plans (→ plan-template),
  pre-code design (→ brainstorm), review (→ quality-pipeline).
---

<!-- AUTOPILOT_CODEX_LIFECYCLE_ADAPTER_V1 -->

## Codex lifecycle adapter (normative override)

This section overrides any later host-specific lifecycle or dispatch spelling in the canonical skill
body. Resolve `<plugin-root>` as the installed Autopilot plugin directory that contains this skill.

When using the packaged managed CLI, enter through the existing explicit marker command:

```text
node "<plugin-root>/scripts/session-mode.js" set --level <l3|l4|l5|l6> --entry-level <requested-level> --repo-root <git-root>
```

The production Codex package currently registers only its `PostCompact` recovery hook. It does not
ship a Codex-thread-bound `PreToolUse` direct-mutation gate, and this shell command must not be
described as receiving or exporting a `CODEX_THREAD_ID` binding. The marker is an explicit
CLI/Engine admission artifact; it is not a production hook admission proof. A marker from another
explicitly bound session is not reusable when the managed CLI validates it.

Read the emitted marker's `mission_routing` exactly as the canonical skills do (dev-flow /
ceo-agent Mission routing sections): `READY` (with `admitted: true`, `would_block: false`) is the
only enforce-mode admission — only then does managed implementation follow the existing Mission
admission, sealed campaign, and `AUTOPILOT_LEVEL=<level> node
"<plugin-root>/bin/autopilot.js" engine implement-review ...`
route. `SHADOW` (the repo's `mission-routing-config.json` has `enforcement_mode: shadow`) is
observation only: record `admitted` / `would_block` honestly in the run summary and continue
through the ordinary non-managed workflow without claiming an enforced receipt or grant, and
without calling the managed engine route (the managed CLI rejects a non-READY marker). `LEGACY`
means the project's Mission policy is off. Switching a repo from shadow to enforce is that repo
owner's policy decision, not a gate to be bypassed. Repairs attach to and resume that same engine/campaign lineage. A Codex implementer launched
inside that route receives a credentials-only isolated `CODEX_HOME`, never the controller plugin or
configuration.

Codex in this package does not provide `TaskCreate`, `TaskUpdate`, `TaskStop`, native `Agent`, or
`subagent_type`. Do not imitate them with Markdown tickets, inline managed implementation, a new
branch/session, or a replacement graph. If an exact mapping is unavailable, stop with the existing
precondition or abort receipt; do not invent another lifecycle authority.

# Development Flow

## Project Config (auto-injected)
!`cat .claude/dev-flow-config.md 2>/dev/null || true`

## Model Routing (for subagent dispatch)
Engine, model and mode come only from `scripts/resolve-dispatch.sh --role <role>` (the resolver reads the project's routing override when one exists); the engine order is configured only in `scripts/lib/routing-table.json` (`foreman_order` / `implementer_order`). Do not read or duplicate a routing table in this file. XS fixes (one file, about 20 lines including tests) are done directly by the lane seat and noted in one fleet task line, without external engine dispatch; after two failures on the same task, change method or engine.

## Dispatch Chains (for orchestrator routing)
!`cat .claude/dispatch-config.md 2>/dev/null || true`

If no project config above, autopilot's own fallback skills are primary for methodology; `native` Task dispatch for parallel; `autopilot:reviewer` for code review. See [project-config-template/dispatch-config.md](../../project-config-template/dispatch-config.md) for the schema. Which hetero rail: the intent table in [`references/hetero-dispatch.md`](../../references/hetero-dispatch.md).

---
## Session Start

Commands below are `scripts/<name>` of the autopilot plugin: outside this repo, run them from `<skill base dir>/../../scripts/`.

```
1. node scripts/session-mode.js set --size <XS|S|M|L|XL> [--urgent] [--bug]     # before research, questions or edits
2. node scripts/stage-graph.js nodes --size <size> [--bug] [--urgent]           # your node sequence; never from prose
3. Start gates (below). L, XL: also Read references/entry-gates.md and references/unit-loop.md now, before step 4 (M: unit-loop.md).
4. node scripts/stage-advance.js --to <entry from step 2>
```

不確定派工／審查／合併／清樹／跑測試／換版用哪支，先跑 `autopilot find '關鍵字'`（九類入口表在 `references/lookup-commands.json`）。

**No human available** (headless `-p`, `/l3`–`/l6`, CEO mode): never stop to ask. Take the recommended option (within DOA), record it
with `node scripts/decision-ledger.js append --kind decision --json '{"decision_id":"<node>-<n>","class":"tactical","rationale":"<question → choice, why>","reversibility":"two-way"}'`,
and continue. A "no" changes the approach; "unsure" → first make the smallest trial cut. Still a stop: a DOA boundary or a Goal change.

### Sizing

| Size | Predicate — decide structure first (XL, then L); otherwise the smallest of XS, S, M that holds |
|------|-----------|
| **XL** | Several deliverables that are independent of each other and each shippable alone |
| **L** | One deliverable in multiple phases that build on each other, OR an open design question, a public API change, incompatible data, a feature flag, or the user asks for planning |
| **M** | One deliverable touching several modules or adding a module, design already clear; fits `stage-graph.js limits --size M` |
| **S** | One module, one commit, no interface change beyond an additive flag; fits `stage-graph.js limits --size S` |
| **XS** | One spot (a value, a message, one condition) plus the test that pins it; fits `stage-graph.js limits --size XS` |

- `--bug`: existing behavior is wrong. Size the fix's footprint: a cause across several modules, or not yet located among several, is at least M; never L by module count alone.
- `--urgent` (`S!` in prose): production is broken, or it must ship today. Urgency and risk never change the size; risk raises review strength.
- Size only moves up (exit 4 below); a resumed session keeps its size ([context-continuation](references/context-continuation.md)). A new task after a finished one: `set --new-task --size <size> [flags]`.
- Ticket with `escalation.level: class_ticket` or `Class: recurring-patch`: at least L ⇒ [session-rules](references/session-rules.md#class-escalation) first.

### Start gates (every size)

1. Say in one sentence what will be done (bug: the symptom and, when known, the root cause).
2. `git branch --show-current`. Bug ⇒ `git checkout -b fix/<description>` before the first edit; production broken ⇒ `hotfix/<description>` from `main`. Otherwise one task = one branch.
3. The first commit on a new branch carries `Fleet-Task: <26-char id>`; no ticket ⇒ open one, or name the branch `explore/<slug>` and leave the trailer out. Never make up an id. Worktree placement: [session-rules](references/session-rules.md#start-gates).
4. Invoke the project skills for the target area (CLAUDE.md, `.claude/skill-routing.md`) with the Skill tool before writing code. Reading the file is not invoking.

## Stage protocol

- `node scripts/stage-advance.js --to <node>` before each node's work, except `plan-review` and `code-review` (their rails write the node).
- One node per Bash call, output visible: no `>/dev/null`, no `| head`/`tail`, no loop over nodes, no work chained after it. Write a node only when you start its work: a written node without its work is a skipped step.
- The walk is done only when `--to finish` exits 0. Every node `nodes` printed runs: a small diff, passing tests or a commit already made never skips one (only the User Override Protocol does).
- Next node: `node scripts/stage-graph.js next --from <stage> --size <size> [flags]`.

| Exit | Do |
|------|----|
| 3 | Illegal move: go to a node in `legal_next`; never retry or force the refused one |
| 4 | The diff outgrew the size: `session-mode.js set --size <bump_to>`, then `next` from the current stage |
| 2 / 5 | No marker / no size: run step 1, retry |

`implement` takes `--unit <unit_kind>:<i>/<N>:<label>` when `nodes` prints a `unit_kind`. Urgent M/L/XL: the move out of the last `verify` is
`--to code-review`, not `next` ([stage-graph](references/stage-graph.md#urgent-placement)). Script exits and units: same file.

## Nodes

| Node | Do | Read first |
|------|----|-----------|
| intent (L, XL) | Entry gates 1–7 (below), all before the first `implement` | [entry-gates](references/entry-gates.md) |
| diagnose (bug) | See it fail (test or reproduction) before editing. `autopilot:debug` unless the cause is known. State the root cause in one sentence before leaving. L/XL also run the entry gates | L/XL: [entry-gates](references/entry-gates.md) |
| research, proposal | Only what the probe's `eligible_max` calls for; choose the recommended option yourself and record it in the plan; open a card only at a boundary or when the Goal changes | [entry-gates](references/entry-gates.md#research-when-classify-reports-eligible_max-above-u0) |
| plan | M: entry gates 1–5, then unit list, verify command, acceptance, written to a file. L, XL: plan file under `<plans_dir>`, no code before it; three-family consult only for hard-to-revert or shared-architecture work, otherwise implement directly | [entry-gates](references/entry-gates.md#plan) |
| plan-review | M: in-session plan (unit list, verify command, acceptance) written to a file, then advance through `plan-review` — no hetero-review, no receipt. L, XL: invoke `autopilot:hetero-review` with the plan file; `scripts/check-phase-review-receipt.js` exits 0 or a valid opt-out. A missing seat follows `on_engine_unavailable` (`scripts/resolve-review-loop.sh`), never a silent skip | [unit-loop](references/unit-loop.md) |
| implement | Before the first edit answer 「這個任務做完，跑什麼命令能客觀證明？」 Do not ask "continue?" between units | M, L, XL: [unit-loop](references/unit-loop.md) |
| verify | Run that command and read its output. Each unit: affected tests pass, commit, and write one line on the ticket | M, L, XL: [unit-loop](references/unit-loop.md#verify) |
| code-review | This step never merges. Repo-first: if the repo's own CLAUDE.md lists high-risk categories, follow that list; otherwise use the default four categories — shared core, credentials, data migration, root tools: pre-merge review by a different family, requiring a `SHIP-AS-IS` receipt matching the branch tip; merged only via `scripts/land-branch.js` in `finish`. All other diffs: review does not block merging; affected tests pass, then proceed to `qc-gate`; after `qc-gate` passes, `finish-flow` merges with `git merge --no-ff`, with review in the background after the merge, and a reachable finding opens a fix or a revert. A reachable failure scenario blocks either way | [unit-loop](references/unit-loop.md) |
| qc-gate | XS, S: project gate (default lint + test), no feature beyond the goal; money, auth/security or production protocol ⇒ `autopilot:quality-pipeline`. M, L, XL: `autopilot:quality-pipeline`, at most 3 fix rounds. Then commit; a bug's message states root cause, what was wrong, how it is fixed | |
| finish | Invoke `autopilot:finish-flow`; it owns merge, archive and branch/worktree cleanup (`scripts/finish-hygiene-check.sh` exits 0). Never inline it | [unit-loop](references/unit-loop.md#finish) |

**Entry gates** (M: 1–5 at `plan`; L, XL: 1–7 at `intent`, bugs at `diagnose`):

1. `mkdir -p .claude && git rev-parse HEAD > .claude/session-start-sha`
2. `git log HEAD..main --oneline | wc -l` (behind; no `main` ⇒ skip): over 5 ⇒ say so before proceeding
3. Prior learnings in `.claude/knowledge/`
4. Active project for this work (`bash scripts/resolve-project-paths.sh --field index`) ⇒ [resume it](references/context-continuation.md) instead of a new walk
5. Draft plan overlap: `d=$(bash scripts/resolve-project-paths.sh --field plans_dir); d=${d%/}; ls "${d:?}"/*.md`
6. (L, XL) Project README with final goal, success criteria (each measurable, each with how it is verified) and scope boundary; the scope audit below; two parent tasks, "Skill routing — invoke required skills for all affected code areas" (unit tasks are `blockedBy` it) and "finish: Invoke autopilot:finish-flow"
7. (L, XL) `node scripts/probe-unknown.js classify --work-unit <task-id> [--terms <what you would have to look up>]`, always: `eligible_max` `U0` ⇒ `proposal`, above ⇒ `research`

Mutating campaigns enter through `engine implement-review --campaign-contract <campaign.json>`.

#### Scope Completeness Audit (MANDATORY before the first unit)

L, XL: walk the dimension checklist in [entry-gates](references/entry-gates.md#scope-completeness-audit--checklist), and map every requirement the user stated to a unit. One that maps to nothing fails the audit.

## Session Rules (persist throughout)

- **Unrelated work runs in parallel by default.** "Queued behind X" needs a real dependency or the same scarce resource, named.
- **Deferring**: affects the final goal, or unsure ⇒ do not defer. Otherwise one backlog row ([backlog-entry](../../references/backlog-entry.md)).
- **Scope expansion** (new subsystem, larger public API, estimate doubled) ⇒ write it back on the original ticket and continue; stop only to change the Goal or go beyond authorization.
- **Waiting**: never end a turn waiting only on a background-task notification. ≤ 2 min: foreground with a timeout. Longer, or over 15 minutes with a fleet task: [session-rules](references/session-rules.md#background-wait-rule).
- **Urgent**: smallest possible diff. A DB migration ⇒ stop, `session-mode.js set --size L`. Production broken: merge back to `main` and a mandatory `autopilot:learn`, both in finish-flow; a rollback counts as done once verified stable.
- **Session ends mid-work** ⇒ `autopilot:handoff`; something surprising or retried more than once ⇒ `autopilot:learn`; undeployed commits or a unit awaiting user review ⇒ [staging gate](references/session-rules.md#staging-gate). Interface or behavior changed ⇒ [doc sync](references/post-feature-doc-sync.md).
- Read the matching config first when it exists: `.claude/debug-config.md`, `.claude/test-strategy-config.md`, `.claude/team-config.md`, `.claude/profiling-config.md`, `.claude/audit-config.md`, `.claude/dispatch-config.md`.
- Mistakes seen before, and the script index: [card-relocated](references/card-relocated.md).

## Skill Routing (project-specific)
!`cat .claude/skill-routing.md 2>/dev/null || true`

## User Override Protocol

User may request skipping process steps. When overridden:
1. State which check is skipped and the associated risk
2. Log `[OVERRIDE: skipped {step}]` in commit message
3. Comply -- user has final authority

**Cannot be overridden** (explain why and suggest alternatives):
- Migration integrity check (data corruption risk)
- SQL injection / security validation
- Code review Critical-severity findings (security/correctness)

## Mission Routing Override

Project governance configures `mission_convergence` ⇒ read [session-rules](references/session-rules.md#mission-routing-override) and run `scripts/mission-routing-admission.js` before any
branch, worktree, runner or model effect; it overrides every unit rule above.

- unit record: first post-admission step — record one implementation unit per admitted graph node on the fleet task before any other effect.
