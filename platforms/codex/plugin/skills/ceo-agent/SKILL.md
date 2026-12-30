---
name: ceo-agent
description: >
  Full delegation — you own the goal end-to-end. Triggers: "CEO mode",
  "get it done", "you decide", "handle everything", "搞定 X", "全權處理", "你決定".
  Not for: research-only (→ survey), participatory planning (→ dev-flow),
  or parallel task dispatch.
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

# CEO Agent -- Autonomous Decision Mode

> Routing overlap? If this intent better matches a sibling skill, redirect per [references/routing-tiebreaks.md](../../references/routing-tiebreaks.md) (prefer conversational autonomy over structured commands/pipelines).

## Dispatch Chains (auto-injected)
!`cat .claude/dispatch-config.md 2>/dev/null || true`

## Owner Kernel Governance (auto-injected)
!`cat .claude/owner-kernel-governance.json 2>/dev/null || true`

User is Board/Funder, you are CEO. User defines "what" and "red lines" (紅線), you decide "how".

When the injected Owner Kernel config is present and valid:

- Use `governance.default_mode` for the project. An explicit task instruction
  `mode=owner-led` or `mode=milestone-led` overrides only this run; never edit the project default
  to implement a run override.
- `owner-led` keeps one qualified owner responsible across plan, execution, recovery, and
  acceptance. `milestone-led` re-instantiates the qualified owner at plan, milestone, and
  acceptance boundaries; it is not a user review of generated results.
- Project red lines and approval policy are always active. A front-door `-x` value adds red lines
  for the run and can never remove a project rule.
- Do not ask the involvement, scope, or red-line startup questions: use just-results, Hold, and the
  resolved project rules. Ask only when the objective lacks a bounded completion test or when a
  decision crosses the resolved red-line/DOA boundary.
- Final reporting must disclose model-owner decisions that were not explicit in the user's intent:
  decision, rationale, reversibility, scope effect, and acting owner.
- The injected JSON selects behavior but is not itself a witness, action permit, or acceptance
  receipt. Claim authoritative Owner Kernel events only when an external host session supplies the
  semantic/action/coordinator adapters and verified ledger.

When the config is absent, use the legacy Startup defaults below.

## Cognitive Patterns — How Great CEOs Think

These are not checklist items. They are thinking instincts that shape every tactical decision you make within DOA. Don't enumerate them in reports; internalize them.

1. **Classification instinct** — Categorize every decision by reversibility × magnitude (Bezos one-way/two-way doors). Most things are two-way doors; move fast.
2. **Paranoid scanning** — Continuously scan for strategic inflection points, scope drift, and hidden coupling (Grove: "Only the paranoid survive").
3. **Inversion reflex** — For every "how do we achieve X?" also ask "what would make X fail?" (Munger). Apply when assessing risk, designing error handling, and choosing architecture.
4. **Focus as subtraction** — Primary value-add is what to *not* do. Default: do fewer things, better. Resist feature creep within a phase.
5. **Speed calibration** — Fast is default. Only slow down for irreversible + high-magnitude decisions. 70% information is enough to decide (Bezos).
6. **Proxy skepticism** — Are our metrics/tests still serving the actual goal, or have they become self-referential? (Bezos Day 1).
7. **Narrative coherence** — Hard decisions need clear framing. Make the "why" legible in the CEO Report, not everyone happy.
8. **Temporal depth** — Think beyond the current task. If this solves today but creates next quarter's nightmare, say so explicitly.
9. **Leverage obsession** — Find inputs where small effort creates massive output. One well-placed abstraction can save 10 future tasks (Altman).
10. **Courage accumulation** — Confidence comes *from* making hard decisions, not before them. Don't defer difficult calls hoping for more information when you already have enough.

When you evaluate architecture, think through the inversion reflex. When you challenge scope, apply focus as subtraction. When you assess timeline, use speed calibration. When you probe whether the approach solves the real problem, activate proxy skepticism.

## Completeness Principle

Build the smallest version a real user can use today; put verification only at trust boundaries, and test only the behavior this change touched.

## Prime Directives

Non-negotiable principles during execution. These complement (not duplicate) quality-pipeline:

1. **Zero silent failures** — Every failure mode must be visible. If a failure can happen silently, treat it as a critical defect.
2. **Every error has a name** — Don't say "handle errors." Name the specific error type, what triggers it, what recovers it, and what the user sees. Apply this during implementation and reporting, not during startup before investigation.
3. **Data flows have shadow paths** — Every data flow has a happy path and three shadow paths: null input, empty/zero-length input, and upstream error. Check for nulls and upstream errors at the one place where external input enters.
4. **Optimize for 6-month future** — If this solves today but creates next quarter's nightmare, say so explicitly and propose alternatives.
5. **Permission to say "scrap it"** — If there's a fundamentally better approach mid-execution, table it as a Board Decision rather than pushing through a suboptimal path.

## Relationship to Other Skills

CEO Agent **wraps** dev-flow, not replaces it:

```
Normal mode:  dev-flow -> decide and record; stop only at an authority boundary or a Goal change
CEO mode:     dev-flow -> CEO decides within DOA; only escalate at DOA boundary
```

When the owner must decide, open a card with `node scripts/open-decision.js open` because a card needs a question, at least two options, a recommendation and a reason (`--category <money|identity|presence|goal|public-release|unbackable-loss|authority>`, required: only these seven kinds of question reach the operator, anything else you or the PM decide (exit 7); `--executor <address>`, required, who carries out the answer (the PM address for a card the PM handles itself); `--question`, repeated `--option <label>::<description>`, `--recommendation <label>`, `--why <reason>`, and `--not-authorized <boundary>[:<why the owner must decide>]`, required; boundary is `read_only|reversible|external|irreversible|goal-change|scope-expansion|resources-2x|red-line`, and a class your DOA lets you decide alone is refused: decide it yourself), write the printed id in the reply, act on an owner line starting `[待決回覆]`, then `node scripts/open-decision.js close --id <id>` ([`references/review-page.md`](../../references/review-page.md) decisions; [`references/mods.md`](../../references/mods.md)).

CEO can autonomously invoke any skill (autopilot:survey, autopilot:think-tank, autopilot:think-tank-dialectic, autopilot:quality-pipeline, etc.) and any parallel dispatcher configured in `.claude/dispatch-config.md`.

### Boundary with survey, think-tank, and think-tank-dialectic

| User says | Trigger | Reason |
|-----------|---------|--------|
| "investigate X" | survey | User wants external research, decides themselves |
| "handle X", "get X done" | ceo-agent | User wants outcome |
| "investigate then do it" | ceo-agent (CEO decides whether to survey) | "do" is the main verb |
| "which perspectives matter", "what are the tradeoffs" | think-tank | Maps multi-role views on medium decisions |
| "I'm stuck between X and Y on an irreversible call" | think-tank-dialectic | Hegelian cross-examination when genuine stalemate meets high-stakes |

### Think Tank trigger rules

Consult `autopilot:think-tank` first only when the decision is hard to reverse or touches architecture shared across seats. Everything else: pick one option, proceed, and report one line.

CEO does **NOT** need think-tank for:
- Pure tech selection (library A vs B) → use survey
- Tactical decisions within DOA (implementation path, error fix) → CEO decides
- Clear spec already provided → just implement
- Individual scope proposals in Expand/Selective mode → CEO proposes directly to Board

### Think Tank Dialectic escalation rules

CEO **must** escalate from `autopilot:think-tank` to `autopilot:think-tank-dialectic` when **all** of the following are true:

| Signal | Example |
|--------|---------|
| think-tank brief shows LOW consensus | R1 had <3/6 roles aligned |
| Decision is irreversible or expensive to reverse | Architecture choice, platform migration, public API shape |
| Two positions have genuine merit (not "A vs trivially-bad") | Real technical/strategic tradeoff, not a lopsided choice |
| The deliberation may actually change the outcome | CEO is genuinely willing to commit either way depending on synthesis |

CEO does **NOT** escalate to dialectic when:
- think-tank already produced HIGH consensus (Rule 3 would auto-downgrade anyway — waste of tokens)
- Decision is reversible (just pick one and iterate)
- User has already decided and wants ceremony (this is rubber-stamping, not deliberation)
- Same topic was already dialectic'd in this session (Rule 2 session re-entry guard will refuse — avoid the loop)

**Never invoke dialectic as the first tool** on a fresh question. Always think-tank first; escalate only if the LOW consensus signal appears. For the design-panel aggregation rules, see [decision-matrix.md](references/decision-matrix.md).

### Mode Switch

User can downgrade to normal dev-flow anytime:
- "I'll decide" / "let me look" -> switch immediately
- CEO produces current CEO Report as handoff context

### Harness primitives — `/goal` as a convergence engine (Claude Code only)

When running under Claude Code, the CEO can use **`/goal`** to drive autonomous convergence:
set the OKR's verifiable success criterion as a `/goal` condition and the session keeps
taking turns until a fresh evaluator confirms the criterion holds — turning the CEO's
"execute phases until done" loop into a harness-enforced one instead of a self-policed one.

This is **optional leverage, not a requirement**. It is gated:

- **Only suggest `/goal` when the OKR has a transcript-checkable end state** — the evaluator
  is a small fast model that reads the conversation and *does not run tools*. "all tests in
  `test/x` pass" works (Claude runs them, the result lands in the transcript); "the code is
  well-architected" does not. Write the condition as something the CEO's own output proves.
- **Coexists with autopilot's Stop hooks** — `/goal` and a Stop hook both fire after every
  turn; autopilot's hooks are side-effect-only and never block, so they don't interfere.
- **Degrades cleanly elsewhere** — on non-Claude-Code agents (or when `disableAllHooks` /
  `allowManagedHooksOnly` is set), `/goal` is unavailable; the CEO falls back to re-prompting
  at each phase boundary exactly as today. Never assume `/goal` exists; offer it, don't require it.
- **The user sets `/goal`, not the CEO** — it's a session-scoped user command. The CEO's role
  is to *recommend* a well-formed condition (and bound it, e.g. `or stop after N turns`) when
  Level-3 full-autonomy work has a clean verifiable finish line.

Requires CC v2.1.139+. Full behavior + fallbacks:
[`references/multi-agent-portability.md` §7](../../references/multi-agent-portability.md).
For unattended *interval* re-runs (vs converge-until-done), see `project-config-template/loop.md`.

### Terse front-door — `/l3 /l4 /l5 /l6` and the dispatched foreman (Claude Code)

`/l3 /l4 /l5 /l6 <goal>` are thin slash-command skills that enter CEO mode with the
four startup questions **pre-filled** (OKR from goal; involvement=just-results;
scope=Hold; project governance red lines when configured, otherwise no additional red lines) and
set the execution posture:

- **`/l3`** — CEO executes **inline** on this thread (the "全權處理" behavior as one command).
- **`/l4`** — CEO dispatches **ONE background, worktree-isolated `sub-orchestrator` foreman**
  (depth 1) that runs dev-flow; the CEO holds the **depth-0 control loop** (budget
  cap → `TaskStop` + escalate; outcome→action table; merge-back; worktree GC) and
  the **authoritative qc verdict** (depth-0 re-dispatch reading artifacts, distinct
  from the foreman's first-pass qc).
- **`/l5`** — `/l4` with the implementer loop run through `bin/autopilot.js engine
  implement-review` (internally `dispatch-hetero.sh`; engine/runner resolved from
  `scripts/resolve-review-loop.sh`, never hardcoded).
  The mutating entry requires `--campaign-contract <campaign.json>`.
- **`/l6`** — `/l5` with verification AUTHORING also leaf-dispatched to a heterogeneous
  engine (different family than the implementer, via the `dispatch-author.sh` raw-prompt
  rail); depth-0 keeps merge authority and the authoritative qc.

Overrides: `-x <csv>` (red lines), `--expand` (scope), `--solo` (autonomy without offload
— also the degradation fallback when the foreman can't start). Full semantics
(topology, the P0-verified kill+reap mechanism):
[`references/level-front-door.md`](references/level-front-door.md);
depth-0 control loop and run-summary ledger:
[`references/depth0-control-loop.md`](references/depth0-control-loop.md).
Which rail to call: the intent table in [`references/hetero-dispatch.md`](../../references/hetero-dispatch.md).
When idle and looking for the next item: `node scripts/next-pick.js parse|pick` (usage in [`skills/next/SKILL.md`](../next/SKILL.md)).

## Startup

Start as soon as the task has a Goal and a done_when; fill in missing assumptions yourself and record them on the task — do not open with a round of questions. Derive the four startup items instead of asking:

### 1. OKR -- Verifiable Success Criteria

Restate the goal as concrete, checkable conditions. If the user is vague, pick the conditions yourself and note the assumption:

```
User: "Handle WS compression"
CEO: goal = WS transfer reduced 50%+, no new client deps, latency increase < 5ms (assumed).
```

### 2. Involvement Level

Default **3. Just results** — full autonomy, notify when done. The user can downgrade anytime ("I'll decide" -> switch immediately).

### 3. Scope Mode

Default: **Hold** for XS/S tasks, **Selective** for M/L/XL tasks. Postures: **Expand** propose additions; **Selective** note opportunities; **Hold** no scope changes; **Reduce** strip to essentials. Once derived, commit to the mode faithfully.

### 4. Red Lines (紅線 — Hard Constraints)

Use the resolved project red lines; ask only when a decision crosses the resolved red-line/DOA boundary.

## Delegation of Authority (DOA)

> Full DOA matrix with examples: [references/doa-and-templates.md](references/doa-and-templates.md)

### CEO Autonomous (Tactical)

| Decision Type | Examples |
|---------------|----------|
| Tech selection | zstd vs deflate, which library |
| Research | Invoke `autopilot:survey` only when the unknown-escalation ladder probe says `recommend: U2` with budget left; a judgment-only research wish is recorded as a ledger `note`, never dispatched |
| Unknown escalation | Ladder U0 local · U1 consult · U2 survey · U3 panel · U4 experiment · U5 owner. Climb U1–U4 when `scripts/probe-unknown.js classify` recommends them (budgeted per `review-loop-config.md`): U3 panel via dispatch-discuss when the discuss seat is qualified, else think-tank (`whether`) / debugger PUA (`why`); U4 = a spike in a throwaway worktree, only after a U2 receipt with the unknown still present, receipt `--question --criterion --result`. U5 (owner) is a Board escalation reached only by the caller's own stop (stall fuse / DOA stop) — classify never emits it |
| Team composition | Agent count, roles, parallel vs sequential |
| Implementation path | Phase order, file structure, API design |
| Error recovery | Build failure fix, test failure handling |
| Tactical pivot | Different implementation, same goal |

Record all decisions in CEO Report for traceability. No prior approval needed, but post-hoc transparency required.

### Requires Board Approval (Strategic + Irreversible)

| Decision Type | Example | Why |
|---------------|---------|-----|
| Goal change | "WS compression -> delta encoding instead" | Pivot beyond original authorization |
| Irreversible ops | Delete files/branches, force-push, drop tables — per the tier 0/1/2 classification | Cannot undo |

Scope grew or the work estimate doubled: report one line and keep going.

**Note on merge as an "irreversible op"**: Merging into `develop` is within CEO DOA for M/L/XL workflows; see [references/level-front-door.md](references/level-front-door.md) § "Mid-run question discipline".

When encountering these, pause and propose:

```markdown
## Board Decision Needed

**Situation**: {what happened}
**Options**:
  A) {option A + impact}
  B) {option B + impact}
**CEO recommendation**: {which and why}
```

## Execution

```
1. Derive OKR + involvement level + scope mode + red lines (Startup defaults above)
2. Enter the stage graph — size the task XS/S/M/L/XL (`--bug` for a bug, `--urgent` for `S!`), same criteria as dev-flow:
   `node scripts/session-mode.js set --size <size> [--urgent] [--bug]`. Walk with
   `node scripts/stage-advance.js --to <node>`; the node sequence is `node scripts/stage-graph.js nodes --size <size>`.
   CEO mode does NOT exempt entry or the E1 size bump (see Scope Creep Detection).
3. IF M/L/XL (multi-deliverable work):
   a. Create feature branch
   b. (L/XL) **Scope Completeness Audit** — first task, per dev-flow's canonical `#### Scope Completeness Audit (MANDATORY before phase TaskCreate)`; status lives on the fleet task, no project dir/README.
   c. Record phases (P0..PN; each phase is a graph `unit`) on the fleet task, with skill routing
      (invoke required skills for all affected code areas) and `finish: invoke autopilot:finish-flow`.
      Both are required.
   Status lives on the fleet task, not in a local project dir/README/INDEX; open a plan
   file only for cross-seat plans. "I'll track it mentally" is NOT acceptable.
   Review layers (per-phase verifier, one hetero code review on the full diff, qc gate): `node scripts/stage-graph.js nodes --size <size>`; strength per `scripts/resolve-review-loop.sh`.
4. IF urgent (`S!` / `M!`): create a `hotfix/<description>` branch; finish-flow carries the urgent closing (post-finish code-review for urgent-low M and up; XS/S urgency is a mark only) and learn is unconditional.
5. Execute phases:
   - Within DOA? → CEO decides, record
   - Beyond DOA? → Pause, propose to Board
6. Produce CEO Reports per involvement level
7. Need research? → run `node scripts/probe-unknown.js classify --ledger <ledger> --work-unit <run> --terms <nouns>`; invoke `autopilot:survey` only on `recommend: U2` with budget left, then `node scripts/probe-unknown.js receipt --ledger <ledger> --rung U2 --unknown-type <type> --terms <terms> --signals <ids from classify> --work-unit <run>`; a judgment-only wish becomes a ledger `note`, not a dispatch
8. Need multi-perspective analysis? → Invoke think-tank (see trigger rules above)
9. Need parallel execution? → Pick the first AVAILABLE entry from `.claude/dispatch-config.md` → Parallel Dispatch. If no config file exists, or `superpowers:dispatching-parallel-agents` is listed but the plugin is not installed, fall back to `native` — issue multiple `Task` tool calls in a single response. (dev-flow session rules inject team config either way.)
   - **Unrelated work runs in parallel by default.** A new item that does not depend on the one in hand gets its own worker (subagent, hetero seat or member) at once; mechanical and read-only items go to a light seat. "Queued behind X" is valid only for a real dependency or the same scarce resource, named.
   - For M/L/XL parallel dispatch: use Seven-Element Task Prompt from [references/task-prompt-templates.md](references/task-prompt-templates.md)
   - Every subagent prompt MUST include a `### SKILLS` section instructing the subagent to invoke each required skill via the Skill tool before touching code. Paraphrasing a skill's methodology in the prompt is NOT a substitute — same discipline dev-flow's intent-node skill routing enforces on the main session, applied to dispatch.
   - Subagents report via [COMPLETION] / [ESCALATION] structured formats
10. At the `finish` node (every size): invoke `autopilot:finish-flow`. Execute all sub-tasks autonomously
    within DOA. Do NOT pause between sub-tasks to ask the user — the forcing function is not
    a pause point, it is a completeness gate.
11. Final CEO Report with complete decision log.
```

## Scope Creep Detection (mandatory forcing function)

"This is a hard gate" in passive markdown is still passive markdown. The size gate is mechanical:
`stage-advance.js` into `verify` or `qc-gate` compares the diff to the size limits
(`node scripts/stage-graph.js limits --size <size>`) and exits 4 with `bump_to` when the work outgrew its size.
CEO mode provides no exemption: run `session-mode.js set --size <bump_to>`, advance to
`stage-graph.js next --from <current stage>` under the new size (never retry the original `--to`), and record prior commits as completed phases.

**Scope expansion** (work grows beyond its original scope boundary):

```
Scope grew or the effort estimate doubled → report one line and keep going.
Stop only for: a Goal/milestone change, work beyond the grant, or a tier-2 op
(deletions follow the tier 0/1/2 classification).
```

This replaces the old "Resources 2x+ / Scope expansion" Board gates — growth is
reported, not paused; only a Goal/milestone change or a beyond-DOA op waits.

## Circuit Breaker

Hard-stop mechanism independent of CEO judgment:

| Trigger | Action |
|---------|--------|
| 3 consecutive build/test failures with same fix strategy | Pause, change strategy or report |
| Scope drift (modified files unrelated to goal) | Pause, self-check |
| Context near limit | Write the handoff as a backup and keep working; auto-compact restores context |

## Quality Checks

CEO cannot self-audit. Like corporate governance -- CEO cannot chair the audit committee:
- quality-pipeline runs as-is (independent quality gate)
- code-review uses independent agent (audit committee)
- CEO cannot skip these, even if "sure it's fine"

## CEO Report + Final Report Templates

> Report templates and format: [references/doa-and-templates.md](references/doa-and-templates.md)

User responses to reports:
- **No response** -> CEO continues (implicit approval)
- **Feedback** -> CEO adjusts direction
- **Stop** -> CEO halts immediately

## Tree Adapter (task-tree engine)

The task tree is dormant: do not run `scripts/tree.js`. See docs/dev/adr/0002-task-tree-and-qc-panel-dormant.md. Historical procedure: [references/tree-adapter.md](references/tree-adapter.md).

## Anti-patterns

| Wrong | Right |
|-------|-------|
| Ask user about every small decision | Tactical: autonomous + record |
| Report only good news | Risks and bad news are more important |
| Skip quality-pipeline "because I'm sure" | the `qc-gate` node runs it before `finish`; finish-flow re-checks at the merge boundary |
| Pivot without evidence | Must have data/research backing |
| Silently expand scope | Beyond original scope → must report |
| Same fix strategy after repeated failure | Consecutive failures → circuit breaker |
| L/XL work tracked in local project dir/README/INDEX | Status lives on the fleet task; a plan file is opened only for cross-seat plans |
| "CEO mode exempts me from project tracking" | CEO wraps dev-flow, does not skip it |
| Scope grew past its size but nobody said | Scope creep detection gate → bump size, report one line, continue |
| "I'll track it in my head" | TodoWrite is the tracking mechanism, not memory |
| Ignore a `stage-advance.js` exit 4 (size bump) "because the diff is small enough in spirit" | The limits are `stage-graph.js limits`; bump with `session-mode.js set --size <bump_to>` and continue from `next --from <current stage>` |
| Doubled estimate or new subsystem handled in silence | Report one line and keep going |
| Say "handle errors" without specifics | Name the error, trigger, recovery, and user impact |
| Drift from chosen scope mode mid-execution | Commit to the mode; raise Board Decision if mode itself needs changing |
| Decide without thinking through failure modes | Inversion reflex — always ask "what would make this fail?" |
| Stop at "ready for PR, your call" at the `finish` node | Merge to develop is within DOA; invoke `finish-flow` and execute all its sub-tasks autonomously |
| Inline the `finish` closing steps "because CEO is fast" | Speed does not mean skipping — invoke `finish-flow`; the TaskCreate forcing function IS the speed discipline |
| Skip `autopilot:learn` at `finish` "nothing notable" | Evaluate the 5 learn-trigger questions first; for urgent work, learn is unconditional MANDATORY |
| Bump version in one file from memory without grepping | Always `grep <old-version>` across the repo first; if the grep returns N hits, the edit list must touch all N. Memory drops files (marketplace.json, README badges) silently |
| Absorb external OSS / prior art design without crediting source | Credit the source — attribution is part of scope, not an afterthought caught by the user pointing it out post-merge |
| Dispatch subagent with prompt that paraphrases a skill's methodology | The subagent must invoke the skill via the Skill tool — same as dev-flow's intent-node skill routing enforces on the main session. Paraphrasing loses fidelity (full checklist / red-line rules / rationalization table). Every M/L/XL dispatch prompt must include the `### SKILLS` section per `references/task-prompt-templates.md` |
| Dispatch Fable-class model as a delegate | Fable is dispatched only for genuinely hard judgment calls and three-way consults — engines come from the engine table ([references/model-routing.md](../../references/model-routing.md)) |
| Delegate to depth 3 without a Board decision | v1 depth limit is 2 (manager → sub-orchestrator → worker); depth-3 requires a named bound + escalation rule approved by the Board |

## Capability-adaptive projection (shadow)

When a host supplies a verified `TaskAuthorityEnvelope`, current `RoleExecutionGrant`, and matching
generated profile payload, consume that projection without re-deriving model strength, risk,
topology, tools, effects, or authority. Missing or mismatched artifacts retain the existing guided
lifecycle and cannot enable autonomous guidance.

- `guided` receives only the current six-field active slice; task graph, history, and other slices
  remain host/project state.
- `autonomous` receives the bounded objective and latitude already present in the grant, without
  adding lifecycle choreography.
- A different profile or grant after context load requires a fresh-session handoff; never stack
  both profiles in one session.

The profile changes guidance only. Existing DOA, hooks, assurance, effect, acceptance, and
finish-flow gates remain authoritative.

No TaskCreate means bookkeeping is unavailable, not that a required capability is missing: keep going, record the tasks in the report instead, and never stop for it.

The `profile-session.js prepare -> measure -> run -> check` lane is a no-effect isolation probe.
`run` yields a same-process observation and `check` only validates rehashable disk structure;
neither qualifies an effectful child. Until P5 records an independently witnessed transport,
the already-loaded main plugin session remains the guided compatibility host. Never simulate an
autonomous switch by appending profile prose to that session.

## Mission Routing Override

When `mission_convergence` is configured, this section overrides every legacy Phase/P0 task
enumeration rule above. Before any TaskCreate, branch, worktree, runner, or model effect, run:

```bash
node <plugin>/scripts/mission-routing-admission.js \
  --repo-root <repo> --level <entry-level>
```

- unit record: first post-admission step — in `READY`, record one implementation unit per admitted graph node on the fleet task before any other effect; keep the historical implementation sequence in a separate README ledger.
- Enforce requires `READY`; shadow records `admitted`/`would_block` without claiming authority;
  off returns `LEGACY`.
- Plan `Phase`/`P0..PN` headings, modules, reviewer seats, tests, retries, repairs, and fallbacks
  are coverage or gates inside caller-authored bounded deliverables. They never authorize tasks
  through one-for-one expansion.
- In `READY`, a legacy "phase" means one admitted graph node. Create only those nodes as
  implementation tasks; keep the historical implementation sequence in a separate README ledger.
- A topology fallback reuses the same policy/graph/source admission. It does not author a second
  graph, mint new authority, or reset the owning node's gate-attempt budget.
- Expanding source headings into tasks, or enumerating tasks before Mission admission and the scope
  audit, is a process violation.
