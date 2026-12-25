# Session rules — details

> Read the section named by the pointer in `dev-flow/SKILL.md`. Moved verbatim from that file; "Walk notes" holds the full wording of rules that file states in short form.

## Walk notes

**No human available** (headless `-p`, a just-results level `/l3`–`/l6`, CEO mode): never stop to ask. Wherever this
skill says ask, confirm, pick or "unsure ⇒ ask", take the recommended option (within DOA when one is set), record it
as a decision taken on the owner's behalf, and continue: `node scripts/decision-ledger.js append --kind decision
--json '{"decision_id":"<node>-<n>","class":"tactical","rationale":"<question → choice, why>","reversibility":"two-way"}'`
(the default ledger the status band counts as ◆; the owner vetoes with `decision-ledger.js veto --id`; ceo-agent
`references/depth0-control-loop.md` §6). Board-class stops stay stops: scope expansion, a DOA boundary, and the
User Override Protocol's cannot-be-overridden list.

- New task after the previous one finished (the marker still has its `stage`): step 1 is
  `set --new-task --size <size> [--urgent] [--bug]`, not `set --size` (which keeps the old stage). Size moves only up
  within a task, so the new size may be lower. Urgent and bug do not carry over; pass them again. Then steps 2–4 from
  the entry node. Resuming the same task never uses `--new-task`.

| Situation | Do |
|-----------|----|
| Entering any node | `node scripts/stage-advance.js --to <node>` before its work, except `plan-review` and `code-review` (those rails write the node) and `implement` at /l5–/l6. merge and `[stage:finish]` are written by `land-branch.js` and `--to finish` |

`/l3`–`/l6` decide who implements and who authors verification; they never change which nodes run.

**Unrelated work runs in parallel by default.** A new item that does not depend on the one in hand gets its own worker (subagent, hetero seat or member) at once; mechanical and read-only items go to a light seat. "Queued behind X" is valid only for a real dependency or the same scarce resource, named.

Work finished ⇒ the `finish` node. Session ends mid-work ⇒ `autopilot:handoff`; record knowledge if something was
surprising or took more than one retry (`autopilot:learn`). Long or degraded session ⇒
[Context Health Check](hetero-loops.md#context-health-check-reference). After code changes, the
doc-sync mapping in [references/post-feature-doc-sync.md](post-feature-doc-sync.md) applies (skip for bug
fixes, value tweaks, log messages).

## Class escalation

- Class escalation: a hub ticket carrying `escalation.level: class_ticket` (or a `Class: recurring-patch` body line) is sized
  at least L whatever its SizeTag says; `session-mode.js set --fleet-task` stores `wo_size` and `wo_escalation` for it. It takes the L
  path: a `Measured:` baseline (hub `measured` or body line) before implement (`stage-advance.js` refuses `BASELINE_REQUIRED`),
  trio plan, frozen plan loop, trio code loop with at least one non-Google seat, at most two rounds per stage (the lead/PM rules at the cap).
  Small class (one lane, no architecture change, fix <= S): one hetero engine writes the root cause and the lead signs; no trio.
  `node scripts/class-escalation.js classify --task <id>` prints the route. Fields: `scripts/lib/class-escalation.js` `INTERFACE`.

## Start gates

| Gate | Sizes | How | Enforcer |
|------|-------|-----|----------|
| First commit | all | The first commit on a new branch carries the trailer `Fleet-Task: <26-char id>`. No ticket ⇒ open one before that commit, or name the branch `explore/<slug>` and archive it within 1 day (`git tag archive/<branch>` before delete when the work is unmerged). One task, one branch, one worktree. Hand worktrees live at `<repo>/.worktrees/<branch>`; subagent and dispatch worktrees live under `.claude/worktrees/` or `.worktrees/`. Both directories are gitignored. The main checkout integrates only | documented-only |
| TaskCreate tools | all | TaskCreate missing from the tool list (Claude 5-era models are gated off by default since CC 2.1.233) ⇒ warn the user once to set `CLAUDE_CODE_ENABLE_TODO_TOOLS=1` via `.claude/settings.json` `env` and continue — advisory, never a blocker (`references/multi-agent-portability.md`, task-persistence row) | documented-only |

## Background Wait Rule

A turn must NEVER end waiting only on a background-task notification.

→ references/card-relocated.md#background-wait-rule-rationale

| Expected wait | Do this |
|---------------|---------|
| ≤ 2 min | foreground `Bash` with an explicit `timeout`. |
| > 2 min | use the `Monitor` tool with an end condition; or `run_in_background`, but only if the output path is written down in the same turn AND a second background dead-man timer (`sleep <deadline>; echo WAKE`) is started. Work whose result the next step depends on keeps `run_in_background`; non-urgent work (post-merge suites, post-pin checks) uses `scripts/bg-quiet.sh`, which wakes only on failure or timeout. |

An orchestrator handing off a long unit starts its dead-man timer before ending the turn. A wait ends only on a landed `<run_id>.<stage>.exit` file or a receipt that passes its validator; the mere existence of a draft RECEIPT file is never completion. Foremen under
`/l4`–`/l6` keep their stricter no-polling clause: the dead-man timer is itself a background task — never
foreground `sleep`, never `Monitor`.

## 長時間工作（超過 15 分鐘）

預期超過 15 分鐘的工作在背景起跑,並綁定到對應的 fleet 任務:開跑後用
`fleet watch --pid <pid> --log <abs log> --task <fleet task id>`(session 內用 fleet MCP 的
`watch` tool,傳 pid、log 路徑與 task id),讓 courier 在程序結束、檔案出現、指令 exit 0 或
timeout 時喚醒席位;絕不 sleep、不輪詢。完整參數與用法以 fleet plugin 的 `fleet-usage` skill 為準。

## Staging Gate

Trigger: a unit awaits user review, or the session ends with undeployed committed changes. Deploy per project
config (default: build + restart).

## Mission Routing Override

When project governance configures `mission_convergence`, this section overrides every unit-enumeration rule above.

Before any TaskCreate, branch, worktree, runner, or model effect:

```bash
node <autopilot-source>/scripts/mission-routing-admission.js \
  --repo-root "$(git rev-parse --show-toplevel)" --level <l3|l4|l5|l6>
```

- `READY` is the only enforce-mode admission. Create one implementation TaskCreate per admitted
  graph node, plus the parent forcing-function tasks.
- `SHADOW` is observation only. Record `admitted`/`would_block` honestly and continue through the
  unit workflow without claiming an enforced receipt or grant.
- `LEGACY` means project Mission policy is off.
- Source `Phase`/`P0..PN` headings, modules, reviewer seats, tests, retries, repairs, and fallbacks
  remain coverage or gates inside a caller-authored bounded deliverable. They never become tasks
  one-for-one.
- In `READY`, every unit above means an admitted graph node, and instructions to extract units from
  source headings are disabled. Admitted implementation tasks remain blocked by the skill-routing task.
- Topology fallback reuses the same admission and owning gate-attempt budget; it does not create a
  second graph or reset authority.
- The project README keeps historical completed phases in a non-executable ledger and reports only
  current admitted deliverables as executable work.
- **Resume projection**: on resume, Mission nodes are remaining deliverables only — see
  [references/context-continuation.md](context-continuation.md#resume-projection-mission).
