---
name: l5
description: >
  Terse CEO front-door (Level 5): worktree foreman plus heterogeneous implementer via engine implement-review.
  Use when: "/l5 <goal>", "L5 <goal>".
  Not for: all-Claude (→ /l4), inline (→ /l3).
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

> 不選引擎：派工由呼叫端經 scripts/dispatch.js 或 scripts/resolve-dispatch.sh 依 scripts/lib/routing-table.json 決定，本檔不寫死引擎或順序。

# /l5 — CEO autonomy, foreman + hetero implementer

> Ladder: the foreman runs `scripts/probe-unknown.js` at every round end, inheriting the unknown-escalation ladder — details: `references/level5-detail.md` § Unknown-escalation ladder inheritance; `ceo-agent/references/depth0-control-loop.md` §6.

Terse front-door into `autopilot:ceo-agent` at **Level 5**: identical to `/l4`
except the IMPLEMENTER is a heterogeneous engine driven through the canonical
`engine implement-review --campaign-contract <campaign.json>` path
(`bin/autopilot.js` → campaign controller → `dispatch-hetero.sh`).

Hard rules:
- At every size including XS, never skipped, before any branch, worktree, runner, or model effect (managed campaign:
  [hetero-impl-loop](references/hetero-impl-loop.md) step 6, after step 5b's pre-marker plan review), size per [dev-flow Sizing](../dev-flow/SKILL.md#sizing) (prose `M!` = `--size M --urgent`) and run
  `node <plugin>/scripts/session-mode.js set --level l5 --size <XS|S|M|L|XL> [--urgent] [--bug] --repo-root <repo>`; `--size` is required.
  The `--solo` / precondition-degradation / `--new-task` set variants: `references/level5-detail.md` § session-mode set variants.
  The command admits canonical Mission policy/graph/source
  coverage before writing the marker. Topology may change; its admission digest and later
  Mission prepare/grant may not.
- unit record: first post-admission step — record one implementation unit per admitted graph node on the fleet task before any other effect.
- The roster from [`../../scripts/resolve-review-loop.sh`](../../scripts/resolve-review-loop.sh)
  is the ONLY source of truth — never hardcode model/runner/effort inline; implementer ladder rung 0 first.
- Implementation dispatch uses an **immutable base SHA**; verification is by **git
  artifacts** (commit/diff/cleanliness), never agent self-report.
- **Context-window gate (v2.32.58)**: every rail sizes the payload against the target
  engine's window before spending; over budget ⇒ `precondition_failed` with no runner and
  no worktree. Split the unit or pick a larger-window engine — `--context-window warn|off`
  overrides deliberately. Contract: [`references/hetero-dispatch.md`](../../references/hetero-dispatch.md) § Context-window gate.
- **One mutating entry**: depth-0 freezes the campaign contract, then invokes
  `node "$autopilot_root/bin/autopilot.js" engine implement-review --campaign-contract <campaign.json> ...`.
  Direct `scripts/dispatch-hetero.sh` invocation is controller-internal or diagnostic only, never an
  equivalent L5 workflow. Contract or caller disagreement is rejected pre-spend; a new scope
  requires a new contract hash. (Durable ledger / detached lifecycle: `references/level5-detail.md` § Campaign identity.)
- **Bounded leaf lifecycle**: every managed leaf inherits the campaign's stable `root_run_id` (identity split: `references/level5-detail.md` § Managed leaf run-id identity).
  Never substitute a foreman/stage/leaf run id or an ambient checkout path.
  `max_leaf_worktrees_per_root` is a hard occupancy cap (default `8`); retained-outcome disposition (reap sequence, `LifecycleResidueReceipt`, `zero_residue`): `references/level5-detail.md` § Occupancy and residue disposition.
- **Terminal status gate**: run
  `node "$autopilot_root/bin/autopilot.js" status task --root-run-id <campaign-root> --json`
  before merge, after merge, and before marker clear. Exit 0 alone is insufficient: capture the
  pre-merge JSON receipt and mechanically assert `can_merge === true` before merging.
  Finish-flow may clear an L5 marker only with
  that final fresh, digest-valid receipt and `can_close=true`; lifecycle `zero_residue=true` alone
  is not task completion.
- Review is DECORRELATED: the reviewer is a different engine family than the implementer.
- **Visual work gets a stronger implementer floor** (3D scenes, shaders, sprite or visual design — anything judged by how it looks): `references/level5-detail.md` § Visual work implementer floor.
- `--solo` → the `/l3` inline engine (also the degradation on `precondition_failed`).
- Only admitted graph nodes become implementation tasks. Plan phase headings, modules, tests,
  review seats, and retries stay inside the owning deliverable and gate-attempt budget.
- 工頭等 leaf 的等待方式、工頭一刀一命、接手 read-list 上限：共用正本見 [`../../references/foreman-section.md`](../../references/foreman-section.md)。本檔細節分檔：`references/level5-detail.md` § Foreman wake incident note、§ Foreman quota digest、§ Foreman guard mechanics、§ bg-quiet routing、§ Foreman dispatch topology。

**Capability profile (shadow)**: when the host supplies a **current verified** envelope/grant/profile payload, forward it unchanged; never infer guidance density from the level, runner, or model name, and heterogeneous rails remain guided until their exact adapter is independently witnessed enforcing; a late mismatch requires a fresh-session handoff. Background: `references/level5-detail.md` § Capability profile (shadow).

**MUST-READ**: [`references/hetero-impl-loop.md`](references/hetero-impl-loop.md)
(this level's loop: roster fields, harness/telemetry, wired runners) and
[`../ceo-agent/references/level-front-door.md`](../ceo-agent/references/level-front-door.md)
(§ Heterogeneous engine loop details — diff scopes) and
[`../ceo-agent/references/depth0-control-loop.md`](../ceo-agent/references/depth0-control-loop.md)
(loop governance, qc@depth-0, run-summary ledger).
