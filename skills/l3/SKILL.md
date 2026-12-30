---
name: l3
description: >
  Level 3 CEO front-door: inline autonomy. Use when: "/l3 <goal>", "L3 <goal>", "內聯全權".
  Not for: background foreman (→ /l4), hetero impl (→ /l5), planning (→ dev-flow), research (→ survey).
---

# /l3 — CEO autonomy, inline

> Routing overlap? If this intent better matches a sibling skill, redirect per [references/routing-tiebreaks.md](../../references/routing-tiebreaks.md) (prefer explicit commands over conversational autonomy).

Terse front-door into `autopilot:ceo-agent` at **Level 3**: depth-0 writes the
brief and dispatches a `hands` agent (implementer role, local engine first,
`Engine:` header) inline.

Hard rules:
- Startup pre-filled, never re-asked on a clean goal: OKR from `<goal>`;
  involvement=3 just-results; scope=Hold (`--expand` → Expand); governance mode from the project
  default (`--mode` changes only this run); project red lines plus `-x <csv>` additions.
- Before any branch, worktree, runner, model, or inline implementation effect, run
  `node <plugin>/scripts/session-mode.js set --level l3 --repo-root <repo>`. The command performs
  canonical Mission policy/graph/source admission before writing its marker. Enforce requires
  `READY`; shadow is disclosed without authority; off remains `LEGACY`.
- unit record: first post-admission step — record one implementation unit per admitted graph node on the fleet task before any other effect.
- Posture: **inline** — depth-0 writes the brief and dispatches a `hands` agent (implementer role, local engine first, `Engine:` header) inline on this thread; depth-0 itself does not hand-author product files. The engine is not hardcoded: it resolves from the implementer role (`scripts/resolve-dispatch.sh --role implementer`; engine order: `implementer_order` in `scripts/lib/routing-table.json`), local engine first; launch through `scripts/dispatch-hetero.sh --runner <runner>` using the resolve output's `runner` and `model` fields, per `scripts/resolve-launch.sh`. `/l3` is also the `--solo` degradation target for `/l4`/`/l5`/`/l6`; `--solo` is the only true inline-implements-itself escape and the cost fuse still applies to it.
- The front-door changes startup ONLY — every `ceo-agent` gate (size → project setup
  → admitted deliverables → finish-flow) still applies. Plan headings, modules, tests,
  reviewers, and retries remain coverage/gates inside those deliverables.

**MUST-READ**: [`../ceo-agent/references/level-front-door.md`](../ceo-agent/references/level-front-door.md)
(§ Default dispatch topology, front-door semantics), [`../ceo-agent/references/depth0-control-loop.md`](../ceo-agent/references/depth0-control-loop.md)
(§ Depth-0 control loop, § Run-summary ledger) and [`../ceo-agent/SKILL.md`](../ceo-agent/SKILL.md)
(DOA, Prime Directives, quality gates).


