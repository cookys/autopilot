---
name: l4
description: >
  Terse CEO front-door (Level 4): one background worktree foreman running dev-flow with depth-0 qc.
  Use when: "/l4 <goal>", "L4 <goal>".
  Not for: inline (→ /l3), hetero impl (→ /l5).
---

# /l4 — CEO autonomy, dispatched foreman

> Ladder: the foreman inherits the unknown-escalation ladder (`scripts/probe-unknown.js` at every round end, budgets from `review-loop-config.md`, work unit = this whole run). The probe never recommends U5 (owner) — a spent budget is `none`; the run's own stop (stall fuse §8 / DOA boundary) reaches U5 and attaches `ladder_receipts:` to its `[ESCALATION]` — see `ceo-agent/references/depth0-control-loop.md` §6.

Terse front-door into `autopilot:ceo-agent` at **Level 4**: dispatch **ONE**
background, worktree-isolated sub-orchestrator "foreman" that runs dev-flow
unattended; the CEO holds the **depth-0 control loop** and the **authoritative
qc verdict**.

Hard rules:
- Startup presets identical to `/l3` (hetero implementer → `/l5`).
- First action of the session, sizing from the request alone (no repo reads or edits first), at every size including XS:
  size the task per [dev-flow Sizing](../dev-flow/SKILL.md#sizing) (prose `M!` = `--size M --urgent`) and run
  `node <plugin>/scripts/session-mode.js set --level l4 --size <XS|S|M|L|XL> [--urgent] [--bug] --repo-root <repo>`; `--size` is required.
  `--solo` uses `set --level l3 --entry-level l4 --fallback solo --size <size> [--urgent] [--bug]`; a recorded
  precondition degradation uses `set --level l3 --entry-level l4 --fallback precondition_failed --size <size> [--urgent] [--bug]`.
  The command admits canonical Mission policy/graph/source
  coverage before writing the marker. Topology may change; its admission digest may not.
  A new task after the previous one finished (not a resume) runs `set --new-task --level <the live level> --size <size> [--urgent] [--bug]`
  instead of the entry `set` (level unchanged; urgent and bug do not carry over).
- **qc@depth-0 is THE gate**: reviewer families/panel come from
  `scripts/resolve-review-loop.sh` (`qc_panel` / `required_review_families`);
  engine choice per `scripts/resolve-dispatch.sh` (order only in `scripts/lib/routing-table.json`) — at least one reviewer from
  a non-author engine family, no fixed panel floor. Reviewers read the branch
  diff, synthesized + fix-before-integrate — NEVER a CEO self-read, and
  distinct from the foreman's first-pass qc.
- Merge-back and worktree GC are owned by depth 0; budget cap is fail-closed
  (`TaskStop` + escalate). Record the run-summary ledger in the final CEO Report.
- `--solo` → the `/l3` inline engine (also the automatic degradation when the
  foreman returns `precondition_failed`).
- Only admitted graph nodes become implementation tasks. Plan phase headings, modules, tests,
  review seats, and retries stay inside the owning deliverable.
- 工頭等 leaf 的等待方式、工頭一刀一命、接手 read-list 上限：共用正本見 [`../../references/foreman-section.md`](../../references/foreman-section.md)。

**Capability profile (shadow):** `/l4` fixes foreman topology only. When the host supplies a current
verified envelope/grant/profile payload, forward it unchanged; never infer guidance density from
the level or model name. A late mismatch requires a fresh-session handoff.
The canonical `profile-session.js` lane proves only no-effect context isolation. An adaptive child
also needs an independently witnessed effectful adapter for the exact grant; otherwise retain this
level's existing guided dispatch path and report the adaptive row as unverified.

**MUST-READ**: [`../ceo-agent/references/level-front-door.md`](../ceo-agent/references/level-front-door.md)
(§ The foreman — dispatch mechanics and worktree-base rules) and
[`../ceo-agent/references/depth0-control-loop.md`](../ceo-agent/references/depth0-control-loop.md)
(§ Depth-0 control loop, § Run-summary ledger — outcome→action table). They live there, not here.
