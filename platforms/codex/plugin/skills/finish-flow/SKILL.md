---
name: finish-flow
description: >
  Size-keyed closing checklist for dev-flow's finish node.
  Use when: "time to merge", "跑完收尾".
  Not for: mid-phase work, new work (→ dev-flow), authoring plans (→ references/plan-template.md).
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

# finish-flow — the `finish` node checklist

**Purpose**: closing is multi-step. Work the checklist rows that apply to the session's size, in order, then
write one result on the fleet ticket.

## Project Config (auto-injected)
!`cat .claude/finish-flow-config.md 2>/dev/null || true`
!`cat .claude/dispatch-config.md 2>/dev/null || true`

## Entry Protocol (MANDATORY)

```
1. Read size, urgent, bug, high_risk, base_ref and level from the marker:
     node scripts/session-mode.js status
   No marker or no size ⇒ treat as S, then
     node scripts/session-mode.js set --size <XS|S|M|L|XL> [--urgent] [--bug]

2. Enter the node:  node scripts/stage-advance.js --to finish
   Exit 3 ⇒ an earlier node is still open: go to a node in legal_next and come back. Never force.

3. Work the checklist rows whose "Runs for" matches this session, in table order.

4. Write one result on the fleet ticket when done.

6. Urgent: run the post-finish code-review row last.
```


## Checklist

"After a merge" = the work was merged from a separate branch (`fix/*`, `hotfix/*`, a feature branch); otherwise the
work was committed directly and the confirm-commit row applies instead of the merge row (merge includes branch and worktree removal).
"Incident" = production was broken (`hotfix/*` branch).

| Item | Runs for | Description + verification output |
|------|----------|-----------------------------------|
| Goal review | L, XL | Success criteria come from the fleet task's completion conditions; only when there is no fleet task, open the project README or the plan file instead. For each success criterion, show (a) the criterion text and (b) the concrete evidence (command output, file contents, or diff) proving it's met. Verify EACH row of the dev-flow requirements ledger is DONE or explicitly deferred (named to the user in the report) — a silently dropped accepted requirement is a FAIL. Output: pass/fail list, zero unverified. |
| Incident fix check | urgent with an incident | State the root cause in one sentence and point to the specific code change that addresses it. Output: root cause + file:line of the fix. |
| qc verdict | all | The `qc-gate` node's result covers the current HEAD: zero test failures and (M–XL, or XS/S with risk flags) zero blocking `autopilot:quality-pipeline` findings. Blocking findings block the qc-gate merge (not the lane), within at most 3 fix-review rounds; depth 0 repairs them in pooled rounds. The `/l5` / `/l6` engine implement-review loop is governed separately by resolver `loop_max_rounds`. A commit after the gate ran ⇒ run the gate again now. _(CI-backed tests on Claude Code may be awaited with the `Monitor` tool — see quality-pipeline Tests step / [portability §7](../../references/multi-agent-portability.md).)_ Output: the gate's final result for the HEAD sha. |
| Bug commit message | bug | The commit states root cause + what was wrong + how it's fixed. Output: `git log -1 --format=%B` showing all three. |
| Merge | after a merge | This row is the only merge step, and runs only after the qc verdict row. Target: `develop` (or `main` per project convention); `hotfix/*` merges to `main`. Driver by category: shared core, credentials, data migration, root tools ⇒ `scripts/land-branch.js` only, with a pre-merge different-family review and a `SHIP-AS-IS` receipt matching the branch tip; all other diffs ⇒ manual `git merge --no-ff` here, then background review, and a reachable finding opens a fix or a revert. The manual path replaces `land-branch.js`, so it owns the two actions the script normally performs: push the merge when publication was requested, and write the merge SHA and status back to the fleet task (`task_comment` / `task_progress`). For L5/L6, resolve `autopilot_root` with the package-root resolver below, set `task_status_receipt` to a new caller-owned path, then run `node "$autopilot_root/bin/autopilot.js" status task --root-run-id "$root_run_id" --json >"$task_status_receipt"` and assert the parsed JSON has `can_merge === true` (for example, `node -e 'const v=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));if(v.can_merge!==true)process.exit(1)' "$task_status_receipt"`). Only after that assertion passes, use the category driver above (`land-branch.js` with the reviewed branch, review JSON, fleet task ID, body file, and review generation for the four categories). The `land-branch.js` script merges, runs checks, pushes if `--push`, reaps the landed branch, and writes the merge result back to the fleet ticket (strength policy stays `.claude/qc-gate-config.md`). Read the one-line JSON output from land-branch.js for status (`landed`, `merged_not_pushed`, or failure status), merge SHA, checks, and `writeback` field. The merge commit carries the qc-evidence trailer `QC-Verdict: PASS (reviewer <runner> <model>, <YYYY-MM-DD>)`. Output: (L5/L6) the pre-merge receipt with `can_merge=true`, plus the `land-branch.js` JSON line showing `status` and `sha` (four categories) or the merge SHA for a manual `git merge --no-ff` (all other diffs). |
| Confirm commit | no merge | `git log -1 --format="%H %s"` on the expected branch. Output: commit hash + branch name. |
| Usage evidence | all | After a merge, read back the live result for the merged change; with no merge, read back the result of the current commit, or write `Used: n/a <reason>`. Either way write one `Used:` line (e.g. `Used: user`, `Used: e2e`). Green tests and review PASS do not count. Output: the live read-back plus the `Used:` line. |
| Release hygiene | any size that bumped the version | Run `scripts/preflight-release.sh` — verifies CHANGELOG entry + INDEX row + version mirrors are consistent with canonical `.claude-plugin/plugin.json`, runs the temp-prefix registry gate (`scripts/check-tmp-residue-registry.js`, whole repo), and runs the settings registry gate (`scripts/check-config-docs.js`: a new `AUTOPILOT_*` env var or config.json key needs a `scripts/lib/config-keys.json` entry and, if user-facing, a row in `docs/guide/settings-reference.md`); must exit 0. At the actual release (the version bump that ships) add `--with-slash-probe`: it runs the 6 paid slash-entry probes, which are NOT RUN by default (BL-0316) and are reported as such in the pass line; routine acceptance runs omit it. Output: the preflight-release pass line. |
| Post-incident learn | urgent with an incident | MANDATORY. Invoke `autopilot:learn`. Record: incident, root cause, detection method, fix, prevention. Output: knowledge entry path. |
| Dispatch-branch close-out | all | Runs when the round is finished (its work merged or abandoned). Get `integration_target` by calling the library (the library owns that derivation: `node "$autopilot_root/scripts/lib/merged-status.js" target "$(git rev-parse --show-toplevel)" \| node -e 'const o=JSON.parse(require("fs").readFileSync(0,"utf8"));if(!o.target)process.exit(1);process.stdout.write(o.target)'` — do that now, at any size) and `autopilot_root` from the package-root resolver below, then run `node "$autopilot_root/scripts/repo-residue-sweep.js" close-session --session "$CLAUDE_CODE_SESSION_ID" --repo "$(git rev-parse --show-toplevel)" --integration-ref "$integration_target" --yes` whether or not this session dispatched anything (no dispatch branches ⇒ empty result); skip it only when handing unfinished work to a later session (report `skipped: handoff`) or when `CLAUDE_CODE_SESSION_ID` is unset. Without `--yes` it only prints the plan. By default it deletes this session's ledger-owned local branches whose tip is already an ancestor of the remote mainline for `$integration_target` (a tip merged only into the local integration branch is kept as `not_merged` until it is pushed), with `git branch -d` (never `-D`). It does not read `residue.delete_branches` (that switch stays on reap and sweep). It does not delete remote branches, unmerged branches, or protected names (`develop`, `main`, `master`, `release/*`, the current HEAD, the branch `origin/HEAD` names, and the integration ref). Each kept item is printed with its why (dirty, lease, unintegrated, tip_changed, live pid, protected name, upstream_other, checked_out) and stderr ends with `kept=<N>`. N>0 exits non-zero; a kept item never exits 0 quietly. Resolve that before the next row. To check that a test run left no temp residue, stamp a file before it and run `node "$autopilot_root/scripts/lib/tmp-residue.js" new-since --stamp <file> --exclude-kind live,lock --exclude-path <file> --fail-on-entries` after (exit 1 lists each leftover with its registry kind or `unregistered`). Output: the `deleted` / `kept` lists and the `kept=<N>` line (or `skipped: handoff`). |
| Scratch close-out | level l4, l5, l6, after a merge is pushed and after a full-suite run ends | List what the session scratchpad still holds: `node "$autopilot_root/scripts/repo-residue-sweep.js" scan --root "<scratchpad dir>"` — one JSON line, list only, it never deletes. Clean, merged lane worktrees go through `bash "$autopilot_root/scripts/reap-dispatch-worktrees.sh" check` then `reap` (preserve-first; depth-0 builds the in-flight set from its open lanes — a lane whose branch is not merged yet, a pending-merge tree, anything a hand still uses is never removed, and the branch refs stay). Orphan dirs (a `.git` file whose parent repo is gone) go through `repo-residue-sweep.js preserve --root <dir> --out <dir>` and then `scripts/lib/safe-delete.js delete --list <out>/orphan-dirs.jsonl --yes`, which re-verifies the backup sha256, the owner and the in-use state before removing anything. Run these by hand from the closeout, never from a hook. Output: the scan's one-line summary and the reaper's `deleted` / `kept` lists. |
| Session-mode marker | level l4, l5, l6 (any size) | Resolve `autopilot_root` with the package-root resolver below if it is not already set. **LSM status gates (L5/L6 only)**: after merge and again immediately before marker clear, run `node "$autopilot_root/bin/autopilot.js" status task --root-run-id "$root_run_id" --json >"$task_status_receipt"`; preserve the final JSON receipt. Report `product_merged`, `consumer_updated`, `pushed`, and `zero_residue` independently. Never say “merged and clean” unless `can_close=true`. **Session-mode marker**: L5/L6 must run `node "$autopilot_root/scripts/session-mode.js" clear --task-status-receipt "$task_status_receipt" --root-run-id "$root_run_id"`; the command fails closed unless the fresh digest-valid receipt has the same root and `can_close=true`. L4 keeps `node "$autopilot_root/scripts/session-mode.js" clear`. Output: (L5/L6) the final status receipt with `can_close=true`, then the clear command's exit 0; (L4) the clear command's exit 0. |
| Delete merged branch | after a merge | Only clean up worktrees that are merged, clean, and not in use. The merge step already ran the marked hygiene commands. This row confirms them: `bash scripts/finish-hygiene-check.sh "$(git rev-parse --show-toplevel)"` exits 0, and `git ls-remote --heads origin <branch>` is empty. Dispatch branches stay on the Dispatch-branch close-out row. Enforcer: `scripts/finish-hygiene-check.sh`. |
| Post-finish code-review | urgent, when `node scripts/stage-graph.js next --from finish --size <size> --urgent [--high-risk when the marker's high_risk is true]` lists `code-review` | Invoke `autopilot:hetero-review` (code loop) on the full diff, `--phase full --phase-base <base_ref>`; its rail records the stage. Nothing loops back to implement: each finding opens a new `S` task — one backlog row per [`references/backlog-entry.md`](../../references/backlog-entry.md) with `**Effort**: S`. Output: the review receipt path + the new backlog rows (or "no findings"). |
| Deferred items | all | Write deferred items to the fleet task. With no fleet task, write them to the repo backlog only when one exists: first run `bash scripts/resolve-project-paths.sh --field backlog_exists`; if the result is `backlog: none`, or `backlog_exists` false, list the deferred items in the report only and create no file. |

The merge step runs this block from the trunk checkout only for all-other diffs merged by hand with `git merge --no-ff` (the four categories use `land-branch.js` as the merge driver instead). land-branch.js reaps the landed branch itself (worktrees, local branch, optionally remote) and writes the result back to the fleet ticket; after it, run only `scripts/finish-hygiene-check.sh`. `<branch>` is the merged feature branch. `<worktree>` is its linked worktree. Detach first so `git branch -d` can run while that worktree still exists. `scripts/finish-hygiene-check.sh` is the check.

<!-- finish-hygiene-commands -->
```bash
git -C <worktree> checkout --detach
git branch -d <branch>
git push origin --delete <branch>
git worktree remove <worktree>
git worktree prune
```
<!-- /finish-hygiene-commands -->

The package-root resolver is executable shell so its fail-closed behavior stays fixture-tested:

<!-- finish-flow-root-resolver:start -->
```bash
resolve_finish_flow_package_root() {
  local catalog_skill="${1:-}" root="" canonical_skill=""
  if [ -n "${CLAUDE_PLUGIN_ROOT:-}" ] && [ -n "${PLUGIN_ROOT:-}" ] \
     && [ "$CLAUDE_PLUGIN_ROOT" != "$PLUGIN_ROOT" ]; then
    printf '%s\n' 'error: ambiguous plugin roots' >&2; return 2
  fi
  root="${CLAUDE_PLUGIN_ROOT:-${PLUGIN_ROOT:-}}"
  if [ -z "$root" ]; then
    [ "$#" -eq 1 ] && [[ "$catalog_skill" = /*/skills/finish-flow/SKILL.md ]] \
      && [ -f "$catalog_skill" ] \
      || { printf '%s\n' 'error: require one exact absolute active finish-flow/SKILL.md catalog path' >&2; return 2; }
    canonical_skill="$(cd "$(dirname "$catalog_skill")" 2>/dev/null && pwd -P)/SKILL.md" \
      || { printf '%s\n' 'error: cannot canonicalize active finish-flow skill path' >&2; return 2; }
    root="$(cd "$(dirname "$canonical_skill")/../.." 2>/dev/null && pwd -P)" \
      || { printf '%s\n' 'error: cannot derive package root from active finish-flow skill' >&2; return 2; }
  else
    root="$(cd "$root" 2>/dev/null && pwd -P)" \
      || { printf '%s\n' 'error: plugin root is not a readable directory' >&2; return 2; }
  fi
  [ -f "$root/skills/finish-flow/SKILL.md" ] \
    && [ -f "$root/scripts/reap-dispatch-branches.sh" ] \
    && [ -x "$root/scripts/reap-dispatch-branches.sh" ] \
    || { printf '%s\n' 'error: package root is incomplete or reaper is not executable' >&2; return 2; }
  printf '%s\n' "$root"
}
```
<!-- finish-flow-root-resolver:end -->

## Enforcement Rules

1. **Verification output is concrete**: every row names the output that proves it. "I did it" is not acceptable —
   paste the actual output or file path.
3. **Sequential completion**: rows complete in table order — merge never precedes the qc verdict, branch and worktree removal run inside the merge step, the post-finish code-review is last.
4. **CEO mode**: every row is within CEO DOA (tactical, reversible, local). The CEO does not pause between rows —
   execute all, then report in the CEO Final Report.

## Anti-patterns

| Wrong | Right |
|-------|-------|
| Skipping rows to save calls | Work the rows, then write one result on the fleet ticket |
| Merge before the qc verdict row | Order matters — the qc verdict comes first |
| Cleaning a worktree that is unmerged, dirty, or in use | Clean only merged, clean, unused worktrees |
| Skip `autopilot:learn` because "nothing to learn" | After an incident, learn is MANDATORY; for L/XL, walk the knowledge questions and skip only if all are "no" |
| Urgent-low findings fixed in place after finish | Each finding opens a new `S` task; the finished work does not loop back |
| Writing the fleet-ticket result while rows are still pending | Write one result only after every row is done |
| Writing a fleet-ticket result before the rows are done | Do the rows first, then write one result |

## Relationship to Other Skills

- **dev-flow**: runs the nodes up to `finish`.
- **quality-pipeline**: the `qc-gate` node; this checklist re-runs it only when HEAD moved after the gate.
- **hetero-review**: the post-finish code-review on the urgent-low path.
- **learn**: mandatory after an incident and on a `learn_required` climb; optional otherwise.
- **project-lifecycle**: the archive procedure.
- **ceo-agent**: CEO mode invokes finish-flow at the `finish` node; all rows are within DOA, no Board escalation
  unless a row reveals a goal miss or an irreversible surprise.

## Exit Condition

Done when every selected row is done and one result listing which rows ran and what evidence each produced
is written on the fleet ticket. Only then may the session move on or end.
