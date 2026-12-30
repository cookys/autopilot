---
name: brainstorm
description: >
  Pre-code Socratic design exploration; gates coding until approved.
  Use when: "help me think through X", "還沒想清楚".
  Not for: existing options (→ think-tank), external research (→ survey), chosen approach/quick fix (→ dev-flow).
---

> 不選引擎：派工由呼叫端經 scripts/dispatch.js 或 scripts/resolve-dispatch.sh 依 scripts/lib/routing-table.json 決定，本檔不寫死引擎或順序。

# brainstorm — discover the design before any code exists

The discriminator vs neighbours: **do the options exist yet?**
- **No options yet / fuzzy need** → `brainstorm` (this skill) — explore, then converge on a design.
- **Options on the table, need to decide** → `think-tank` (multi-perspective) / `think-tank-dialectic`.
- **Need to know what others do** → `survey` (external research).
- **Approach already chosen** → author the plan (`references/plan-template.md`) → `dev-flow`.

Only when the operator explicitly says to discuss first: do NOT invoke any implementation skill or write code until the user approves a design. Otherwise proceed.

## Protocol

### 1. Explore the real need — Socratic, ONE question at a time
Don't propose solutions yet. Ask one focused question, wait for the answer, then ask the next. Surface the
*actual* problem, the constraints, the success picture, the no-go zones. Stop asking once you can restate
the need in one sentence the user confirms. (One-at-a-time matters: a wall of questions gets a thin
answer; a single sharp question gets a real one.)

### 2. Surface 2–3 genuinely different approaches
Not strawmen. Each approach: a one-line essence, its honest tradeoffs, what it's best/worst at. They must
differ in *kind* (different architecture / different mechanism), not just in parameter. If you can only
find one real approach, say so — that's a finding, not a failure.

### 3. Converge to a design spec
Once the user leans toward an approach, write a short **design spec**: the chosen approach, why it beat the
others (1 line each), the key decisions made, and the open questions that remain. Keep it tight — it's the
thing the plan will be built from, not the plan itself.

### 4. Approval (discussion-first only)
When discussion-first was requested, present the design spec and ask for explicit approval; nothing downstream runs without it. Otherwise record the chosen approach and proceed. On approval,
hand off:
- to `references/plan-template.md` to **author the plan** (its Step 0: register the plan in
  the INDEX from `bash scripts/resolve-project-paths.sh --field index`, Version `active`, before any review) (then `dev-flow` to execute), or
- directly to `dev-flow` if the work is small enough to skip a formal plan.
On "not yet" → keep exploring (back to step 1/2) — do not force forward.

## Boundaries
- **Discovers, doesn't decide-between-knowns** — the moment the options are already enumerated and the
  question is "which one", that's `think-tank`, not this.
- **Explores internally, doesn't research externally** — if the gap is "what do others do", chain to
  `survey` first, then bring its findings back here.
- **Designs, doesn't author the plan** — the structured plan doc is `references/plan-template.md`'s job;
  this skill produces the *design spec* that feeds it.
- Fits `research-to-ship` as an optional Phase-0 (discover the design before its Phase-1 research/plan),
  for topics that start fuzzy rather than from a clear question.
