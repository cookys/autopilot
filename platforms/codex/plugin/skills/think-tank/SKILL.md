---
name: think-tank
description: >
  Multi-role debate for strategic decisions. Use when: "let's debate this", "tradeoff analysis",
  "要辯論一下", "多角度分析". Not for: pure tech selection (→ survey), open brainstorming (→ brainstorm), full delegation (→ ceo-agent).
---

# Think Tank — Multi-Role Decision Brief

> Routing overlap? If this intent better matches a sibling skill, redirect per [references/routing-tiebreaks.md](../../references/routing-tiebreaks.md) (prefer internal priority debate over external research).

## Dispatch Chains (auto-injected)
!`cat .claude/dispatch-config.md 2>/dev/null || true`

6 specialized roles analyze the same topic in parallel, each producing independent perspectives, then cross-collide. Value lies in divergence, not consensus.

## When to Use

| Trigger | Example |
|---------|---------|
| Product/strategy decisions | "Should we build X?" "A or B first?" |
| Scope decisions | "How far do we go?" "What's in Phase 1?" |
| Tradeoff analysis | "Performance vs features vs maintenance cost" |
| Risk assessment | "What's the blast radius of this change?" |
| CEO Agent hits strategic decision | CEO autonomously invokes `autopilot:think-tank` |

**Not for**: pure technical selection (X library vs Y) → use `autopilot:survey`.

**Escalation path**: If R1 reveals **LOW consensus** (roles fundamentally disagree) **AND** the decision is irreversible or high-stakes, the Decision Brief will recommend escalating to `autopilot:think-tank-dialectic` for Hegelian cross-examination. Do not escalate for medium decisions — dialectic is expensive and only justified when genuine tension exists on an irreversible choice.

## Relationship to Other Skills

```
survey                → external research (what does the industry do?)
think-tank            → internal multi-perspective debate (what should WE do?)  ← this skill
    ↓ (if LOW consensus + irreversible)
think-tank-dialectic  → Hegelian resolution (how do we reconcile real tension?)
    ↓
ceo-agent             → autonomous execution after decision
```

Chain: survey output → feed into think-tank → Decision Brief → (optional escalate to dialectic for irreversible LOW-consensus calls) → CEO executes.

## Role Configuration

### 6 Standard Roles

| Role | voltagent subagent_type | Focus |
|------|------------------------|-------|
| **Architect** | `voltagent-qa-sec:architect-reviewer` | Technical feasibility, coupling, performance, tech debt |
| **Product Director** | `voltagent-biz:product-manager` | Feature ROI, priority, scope, success metrics |
| **UX Advocate** | `voltagent-biz:ux-researcher` | User experience, interaction flow, edge cases |
| **QA Devil** | `voltagent-qa-sec:qa-expert` | Test coverage, regression risk, failure modes |
| **Ops/SRE** | `voltagent-infra:sre-engineer` | Deploy complexity, monitoring, rollback, resource usage |
| **Customer Advocate** | `voltagent-biz:customer-success-manager` | User needs, pain points, retention impact |

> **voltagent is optional — degrade gracefully (autopilot is standalone-capable).** The `voltagent-*`
> subagent_type values are preferred, not required. If no `voltagent-*` agents are installed
> (autopilot ships only `reviewer`/`debugger`/`planner`), dispatch each role via `autopilot:implementer`
> (no Skill tool; tell it not to edit files) with the inline role prompt (this panel MUST run with zero voltagent agents present).

### Quick Mode (3 Roles)

Small decisions don't need 6 roles. Pick the 3 most relevant:

| Topic Type | Suggested Roles |
|-----------|----------------|
| Technical approach | Architect + QA + Ops |
| Feature scope | Product + UX + Customer |
| Performance vs features | Architect + Product + Ops |
| New user-facing feature | UX + QA + Customer |

## Execution Flow

### Step 1: Define the Topic

Extract from user input:
- **Topic**: one sentence describing the decision
- **Context**: current state, known constraints
- **Survey results**: if a survey was run previously, summarize conclusions

If the topic is too vague, ask one clarifying round first.

### Step 2: Prepare Domain Context

Read codebase context relevant to the topic (architecture docs, domain skills, related source code). Compile into a shared context block for all roles. Each role needs sufficient domain knowledge to produce valuable perspectives.

### Step 3: Parallel Dispatch

**Model routing**: resolve each role's engine via `scripts/resolve-dispatch.sh --role think-tank-role` (the resolver reads the project's routing override when one exists). Think-tank roles are consulted across three families per the engine order in `scripts/lib/routing-table.json` (`foreman_order` / `implementer_order`) — do not hardcode a routing table in this file. The three seats must land in three distinct families: assign the roles to three family slots first (three-agent run: one role per slot; six-agent run: two roles per slot), then resolve each slot's engine via `scripts/resolve-dispatch.sh --role think-tank-role`, looking up the resolved engine's `family` in `scripts/lib/routing-table.json` (`implementer_engines`); if a slot resolves to a family already assigned to another slot, re-resolve that slot with `scripts/resolve-dispatch.sh --role think-tank-role --engine <key>` using the next row in `foreman_order` / `implementer_order` whose `family` is still unassigned. Roles sharing a slot use that slot's engine. Use `mode: "plan"`.

Spawn all roles simultaneously (6 or 3), each agent gets:
- Role prompt (see [references/role-prompts.md](references/role-prompts.md))
- Shared domain context
- Topic + constraints

```
Agent({
  subagent_type: "<voltagent-type>",
  model: "<engine from scripts/resolve-dispatch.sh>",  // think-tank-role, three families per the routing-table.json engine order
  mode: "plan",              // analysis only — no implementation
  prompt: "<role-prompt> + <domain-context> + <topic>",
  run_in_background: true,
  name: "tt-<role>"
})
```

Dispatch ALL roles simultaneously — do not wait for one to complete before dispatching the next.

### Step 3.5: Optional External Discuss Seat

Call `scripts/dispatch-discuss.js` once per round-set, **unconditionally** — the wrapper itself is the decision point: it resolves `discuss_dispatch` from the project's review-loop config and refuses (non-zero exit, no transport spawned) when the seat is off or unqualified. Do not re-implement that gate here; just call it and use whatever it returns.

```bash
node scripts/dispatch-discuss.js --bundle-file <round-bundle.json>
```

Build `<round-bundle.json>` from this round: `{round_id, question, transcript: [each role's {role, position, risk_tags, anchors} so far], artifacts: [shared domain context items], axes: [declared debate axes with their claim_vector], taken_axes: [axes already stated by a role above]}`.

- **Exit 0**: stdout is one positional contribution (`{round_id, axis_id, claim_vector, position, risk_tags, anchors}`). Add it to the round as a labeled **external role** — advisory only, same trust boundary as `autopilot:survey` input. It never counts as sole basis for consensus, never becomes the CEO recommendation by itself, and never carries a verdict.
- **Non-zero exit** (switch off, unqualified seat, rail failure): proceed with the debate unchanged — no fallback substitute, no retry.

**Optional second turn.** After every role (including the external seat) has spoken round one, you may call the same command once more with a fresh bundle so the external seat can answer the others. Build it the same way, with two changes: relabel the seat's own first contribution in `transcript` as `role: "this-seat"` (keep its `axis_id`), and leave that axis out of `taken_axes` (list only the other roles' axes). The seat then stays on its own axis, must respond to at least one other role's claim (agreement needs new evidence, disagreement needs an anchor), and may hold or update. At most two turns per seat, and the second call only after all roles have spoken; non-zero exit means proceed with the first-round contribution unchanged. Cost: a measured second call is about 1.8x the first (about 2.8x for the whole exchange; accepted in d-abc43acd), so use it only when the debate needs it. Other callers of this script (U3 panels etc.) stay single-turn.

Otherwise one call per round-set — a single evidence draw, not a negotiation. For narrow one-off inquiries, `scripts/dispatch-consult.sh` is the single-question sibling of the discuss seat family when only one bounded question is needed instead of a full discussion round.

### Step 4: Cross-Collision Synthesis

After all roles report back, synthesize into a Decision Brief:

1. **Find consensus** — conclusions all roles agree on
2. **Find divergence** — conflict points between roles (this is the most valuable part)
3. **Find collision insights** — new perspectives emerging from role interactions (A's view + B's view → insight neither had alone)
4. **Summarize recommendations** — each role's stance (approve/conditional/reject) + one-sentence rationale

### Step 5: Produce Decision Brief

Use the fixed format (see [references/brief-template.md](references/brief-template.md)), including:
- Consensus
- Divergence map (ASCII diagram showing tensions between roles)
- Key divergence table (pro vs con + tension level)
- Role recommendation summary table
- Top 2-3 collision insights
- CEO recommendation (if in CEO mode)

When the brief's consensus is **LOW**, record it and let the ladder decide the next rung (unknown-escalation ladder, plan `project/plans/_archive/2026/09/2026-09-07-unknown-escalation-ladder.md`):

```bash
node scripts/decision-ledger.js append --ledger <ledger> --kind unknown --json '{"type":"whether","rationale":"think-tank consensus LOW on <topic>","work_unit":"<decision>"}'
node scripts/probe-unknown.js classify --ledger <ledger> --work-unit <decision> --consensus LOW --terms <decision nouns>
```

Act only on `recommend`: `U3` (panel) with budget left ⇒ a `dispatch-discuss` panel when classify names that rail (discuss seat qualified), else escalate to `autopilot:think-tank-dialectic` (the existing LOW-consensus + irreversible rule, now receipted), then `node scripts/probe-unknown.js receipt --ledger <ledger> --rung U3 --unknown-type whether --terms <terms> --signals S5 --work-unit <decision> --rail <rail> --families <a,b>` (non-heterogeneous: `--heterogeneous false`, no `--reason`); `U4` ⇒ an experiment (spike in a throwaway worktree, only after a U2 receipt) with `receipt --rung U4 … --question <q> --criterion <c> --result pass|fail|inconclusive`; `U1` ⇒ one bounded question via `bash scripts/dispatch-consult.sh --question-file <q> --artifact <brief> --ladder-receipt <ledger> --ladder-terms <terms> --ladder-unknown-type whether --ladder-signals S5 --ladder-work-unit <decision>`; `none` ⇒ deliver the brief as is — the owner (U5) decides; the probe never emits U5 and its `reason` says why nothing was recommended.

## Output Requirements

- Decision Brief must present complete results in a single response
- Divergence map uses ASCII diagram (not mermaid)
- Each role's output: max 300 words
- Brief should be readable in under 2 minutes

## Error Handling

| Situation | Action |
|-----------|--------|
| Agent timeout | Produce partial brief from available roles, mark missing ones |
| All roles agree | Normal — mark as "strong consensus", but verify no angle was missed |
| All roles oppose | Report to user, suggest not proceeding or redefining the topic |
| Topic too broad (multiple independent decisions) | Split into sub-topics, run one round per sub-topic |

## See Also

| Skill | Relationship |
|-------|-------------|
| `autopilot:survey` | Survey finds external data, think-tank does internal debate. Can chain. |
| `autopilot:think-tank-dialectic` | Escalation target for LOW consensus + irreversible decisions. Think-tank maps perspectives; dialectic resolves genuine stalemates via Hegelian synthesis. Use dialectic only after think-tank shows real tension, not as a default. |
| `autopilot:ceo-agent` | CEO autonomously invokes think-tank for strategic decisions |
| Parallel dispatcher (per `.claude/dispatch-config.md`, default: native `Task` tool) | think-tank fans roles out in parallel via the first available entry — `superpowers:dispatching-parallel-agents` if configured and installed, otherwise multiple `Task` tool calls in a single response |
