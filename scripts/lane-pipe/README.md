# Fleet lane pipeline

From an autopilot checkout on Linux, point the installer at two existing
checkouts of the same target repository. Configure a named local gateway
from `scripts/lib/local-sandbox-endpoints.json` in the dispatch environment.
Keep credentials outside the lane config.

```bash
cd scripts/lane-pipe
./install.sh --seat host/seat --session "$FLEET_SESSION" \
  --repo "$HOME/src/target" --hetero-clone "$HOME/src/target-dispatch" \
  --worktree-root "$HOME/worktrees" --state-dir "$HOME/.local/state/lanes" \
  --endpoint qwen4_35b_local --model qwen4-a3b --quota 4
./install.sh --seat host/seat --session "$FLEET_SESSION" \
  --repo "$HOME/src/target" --hetero-clone "$HOME/src/target-dispatch" \
  --worktree-root "$HOME/worktrees" --state-dir "$HOME/.local/state/lanes" \
  --endpoint qwen4_35b_local --model qwen4-a3b --quota 4 --dry-run
./install.sh --seat host/seat --session "$FLEET_SESSION" \
  --repo "$HOME/src/target" --hetero-clone "$HOME/src/target-dispatch" \
  --worktree-root "$HOME/worktrees" --state-dir "$HOME/.local/state/lanes" \
  --endpoint qwen4_35b_local --model qwen4-a3b --quota 4 --apply
../dispatch-refill.sh --seat host/seat --target 4 --dry-run
```

`queue-owner-sup.sh` is retired with the resident owner (lane-pipe-cutover u1/u3).
An implementation engine that dies mid-dispatch is recovered in-pipeline, not by
the timer. "Died" is the dispatcher's `engine_signal` result field: the engine
exited on a signal (129-160), left no commit and was not the dispatcher's own
timeout kill. The swap happens once per pipeline, to the next engine (local →
codex; codex has no successor):
* `launch.sh`: after-run.sh relaunches the same pipeline (`engine-swap` in
  lane.log, `LANE_ENGINE_SWAP_TRIED=1` stops a second swap).
* `lane-launch.sh`: the launcher owns it. An engine with a `fallback` list follows
  that list as written (`[]` means none); with no `fallback` key the launcher
  swaps once to codex.
A run that left a
committed tip is continued by re-running `pipe4.sh <name> <worktree> <task>` —
or `resume-pipe.sh <name> <worktree> <task>`, which checks the worktree and its
tip and execs pipe4.sh — never re-dispatched as implement.
`refill-sweep.timer` is the backstop only (enable it manually if wanted): its
round reconciles committed tips, unsettled completion rows and persisted child
identity, then disposes leases, then `dispatch-refill.sh --target N` refills.

The installer checks dispatch, Fleet, Node, Git and gateway reachability.
Repeat the same flags to check for drift. `--dry-run` prints the systemd
`--user` refill-sweep unit files and writes nothing. `--apply` writes
`refill-sweep.service` and `refill-sweep.timer` under
`${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user`. The timer interval is
`SWEEP_INTERVAL_S` from the seat config (default 60). `ExecStart` is the
absolute path of this checkout's `scripts/refill-sweep.sh`. After the unit
files exist, a later install reports drift and exits non-zero when either
file differs; it does not rewrite them. Enable the timer yourself with
`systemctl --user daemon-reload` and
`systemctl --user enable --now refill-sweep.timer`. `OnActiveSec=30s` starts
the first sweep after enable, including when the user manager comes up more
than 30 seconds after boot. `OnBootSec=` still fires after reboot.
`Persistent=true` is kept on the unit; it only catches missed runs when
`OnCalendar=` is set. Use Bash, Node 20.10+, flock and
GNU coreutils. The review pipeline needs the target's Fleet deploy scripts
for regating. Missing gates block the lane.

## Configuration

The trusted Bash file defaults to
`${XDG_CONFIG_HOME:-$HOME/.config}/autopilot/lane-pipe.env`.
Export `LANE_PIPE_CONFIG` for another path. Installer flags use lowercase
and hyphens, with `--state-dir` for STATE and `--quota` for LANE_TARGET.

* SEAT accepts a qualified address. SESSION is required at launch and can
  come from FLEET_SESSION or AUTOPILOT_SESSION.
* REPO, HETERO_CLONE, WORKTREE_ROOT and STATE are absolute paths.
  BASE defaults to origin/develop. AP defaults to this autopilot checkout.
* ENDPOINT, MODEL and LOCAL_FAMILY select the local implementation route.
  TERRA_MODEL and GROK_MODEL select the Codex and Grok models.
  REVIEWERS lists ordered runner:model pairs separated by commas.
* REGATE_CMD selects the regate command (default: `deploy/wt-regate.sh`).
  Set `REGATE_TIMEOUT_S` to override the 900-second timeout.
  For autopilot: `REGATE_CMD='bash "$AP/scripts/lane-pipe/regate-affected.sh"'`.
* TICKET_RUN_TEST_GATE_CMD (handed to ticket-run.sh by pipe4) replaces the
  affected-suites tests gate with the repo's own: a trusted space-split Bash
  template run inside the run worktree under the tests timeout, with
  GATE_WORKTREE and GATE_BASE in env; nothing is appended to the command. The
  template is expanded after both are set, so keep the whole value single-quoted
  in the seat config to leave `$GATE_BASE` until then. For a fleet target repo:

      TICKET_RUN_TEST_GATE_CMD='bash deploy/gate-select.sh --base "$GATE_BASE"'

  hangar sets its own equivalent. The gate's rc is authoritative (the --known-red
  deduction never runs under it), and an unresolvable first word is red with
  reason test_gate_cmd_not_found. The gate may run for
  TICKET_RUN_TEST_GATE_TIMEOUT seconds (seat config, default 900); the default
  affected-suites gate keeps its 300 seconds. When no gate is configured and the
  affected-suites selection is empty, the run is red (exit 1) and prints one
  explicit line: "no test gate configured: set TICKET_RUN_TEST_GATE_CMD
  (e.g. bash deploy/gate-select.sh) for this repo; empty selection is not a pass".
* LIVE_PIN points to a symlink whose target basename is the deployed SHA.
  LIVE_SHA overrides it. Unknown deployment needs separate evidence.
* LANE_TARGET is the water-level target for `dispatch-refill.sh --target N`
  refill rounds. Only the hub supplies new tickets.
* SWEEP_INTERVAL_S is the refill-sweep timer period in seconds. The installer
  writes the default from `common.sh` and later reads the value back from the
  seat config.

For each hub ticket-run event, invoke
`./launch.sh local TASK SHORT BRIEF [BASE]` or
`./launch-terra.sh TASK SHORT BRIEF [BASE]` (launch-terra.sh
supplies the `codex` runner; launch.sh always takes the runner as its first
argument). Use a unique short name per attempt. launch.sh runs the review
synchronously: after-run.sh closes the child and hands committed work to
pipe4.sh, which runs the review/gate/merge path. launch.sh admits one live dispatch per
ticket: an overlapping launch for the same ticket exits with `lane_busy`
and exit 75 (nothing dispatched, retryable later) while a dispatcher for
that ticket is still running. The liveness check
verifies the dispatcher PID and its recorded process start time together, so
a recycled PID worn by an unrelated process never blocks a fresh launch.
When no start identity is recorded — a dispatcher published by an older
version, or one whose start time could not be read — the PID alone decides
and a live PID stays busy: an unknown start identity is never treated as a
mismatch, so only a verified mismatch frees the ticket.
after-run.sh closes
the child and hands only committed work to the pipe; a boundary_rejected
receipt rides the retry chain and never reaches the pipe, whether or not it
carried a commit.

## 24h cutover and rollback

Switch a seat onto the shared pipe only after the private schedulers are
stopped. Order, from `project/plans/2026-12-19-lane-pipe-cutover.md` §5:

1. Merge the shared path (u1–u4) before the window opens.
2. Stop the private schedulers before enabling the shared sweep: `sched.sh`,
   `refill.sh`, private `queue-owner*`, `pipe.sh`, `pipe2.sh`, `pipe3.sh`,
   `pipe4.sh`, `pipe-queue.sh`, `repipe.sh`, and their timers. Confirm the
   process count is 0 and `sched.log` is not growing. Archive the private
   directory. Only then enable `refill-sweep.timer` and `--target`. The repo
   `queue-owner*.sh` stubs are not started.
3. Run 24 hours on the shared path, including one restart that does not drain
   first: kill one in-flight pipe after its candidate commit exists and before
   merge, then restart the seat. Record task, SHA, and child identity.
4. Judge the window with the read-only table, not by memory:

```bash
node scripts/lane-pipe/readback.js --state "$STATE"
```

The script reads the state directory and prints nine rows (`cost`, `overage`,
`refill_converge`, `redispatch`, `orphan`, `dual_run`, `repair`, `restart`,
`readback`), each `pass` or `fail` with an evidence path, then `sample`, then
`GO` or `NO-GO`. Exit 0 is `GO`. Exit 1 is `NO-GO`. It does not write the
state directory. Fewer than five terminal tickets in `outs/` is `NO-GO`.

Rollback, only after `NO-GO`, and only in this order:

1. Freeze the shared timer and the hook's new admissions. Census must show
   no reserved slot waiting to start.
2. Reconcile in-flight work (committed tip, completion row, child identity)
   before disposing leases.
3. Confirm the shared scheduler process and timer are 0.
4. Only then restore the archived private directory and start the private
   scheduler.

Starting the private scheduler while the shared pipe is still up is `NO-GO`
(`dual_run`). After the private scheduler is up, the shared pipe must stay
stopped. Evidence is `rollback-order.jsonl` (`shared_start`, `shared_stop`,
`private_start`, `private_stop`) plus `process-audit.json`.

## Offline tests

```bash
for test in test/*.sh; do bash "$test" || exit 1; done
```

The tests are self-contained: offline owner replay, the pipe end-to-end
fixture, the installer regression and the portability scan. Set TMPDIR
outside the worktree (it defaults to /tmp); HOME is a scratch `.t` dir the
test creates itself.

## Deferred tooling (follow-up ticket)

The minimal core drops the qc/A-B and readout tooling. Their files are
removed and the core paths that referenced them degrade instead of calling:

* readout.sh / runs.js / refill.sh — utilization reporting and lane refill.
  launch.sh keeps its own per-ticket admission (lock + live-dispatcher
  check) inline; the runs.js-based reporting and refill stay deferred.
* rb-terra.sh — the no_op readback chain. A `no_op` receipt parks the row
  in an inert `readback` stage; the owner never schedules it.
* hp-run.sh — hotpath QC/AB measurement. pipe4.sh stops after a
  SHIP-AS-IS review receipt; the owner treats that receipt as the tip.
* conflict-fix.sh / launch2b.sh — superseded by rewt.sh and launch.sh.
* rewt.sh — compatibility only: a committed tip's worktree is kept until merge/lane end,
  so the pipe uses it directly; rewt.sh serves runs dispatched before that contract.
* queue-owner-sup.sh — retired restart path. After a seat restart the sweep timer
  is the reconnect: completion recovery, then lease reclaim, then `--target` refill.
* The opened child lease (id + engine) is persisted at start (`runs/<task>.<short>.child.json`, or
  `child.json` in a lane-launch run dir) and closed from that record, never re-derived.

Restoring any of them is follow-up work, not a core fix.

## lane-launch.sh on the autopilot--claude seat

`docs/examples/lane-launch.autopilot--claude.config.json` is a schema-1
config for this seat (engines `grok` with fallback `terra`). Copy it, change
the `paths.*`, `after_run` and `env.LANE_PIPE_CONFIG` values to your world, then:

```bash
bash scripts/lane-launch.sh --config /abs/config.json --engine grok \
  --task <26-char id> --short <name> --brief /abs/brief.md
```

`env.LANE_PIPE_CONFIG` must point at an EXISTING lane-pipe config file (the example's
`.../lane-pipe.env` is a placeholder, not shipped): create it with
`scripts/lane-pipe/install.sh`; a missing file now fails with `lane-pipe: config file not found: <path>`.
lane-launch runs the dispatcher from `paths.hetero_clone` and passes the configured
intake repo as `--intake-repo-root "$CFG_PATHS_REPO"` — it does NOT pass `--repo-root`.
Execution therefore stays entirely in the clone: the candidate branch and worktree are
created there, never in `paths.repo`. The two roots must stay DISTINCT and the rail
enforces it (fail-closed precondition, `dispatch-hetero.sh` item 11): the intake root is
handed to the closeout hook as `LANE_REPO_ROOT` (ticket-run's review/merge close the
candidate in the intake repo) while `LANE_HETERO_CLONE` names the clone the work ran in.
A configuration that collapses them — `paths.repo` equal to `paths.hetero_clone`, or a
non-absolute / nonexistent intake root — is refused at flag validation, not silently
resolved. `after-run.sh` fetches the branch from the clone when it is missing in the
closing repo, so the closeout still verifies the candidate commit.

`timeouts.closeout` bounds the WHOLE closeout hook (review, test gate, any fix
round, merge), so it must be longer than the sum of those; the default is 3h.
A config that still says `10m` cuts a slow gate or a fix round off as
`closeout_timeout`. A closeout that ends on a hot path (ticket-run rc=5) is
recorded `deferred` (reason `hot_path`) in `after-run.json.adapter.json` and does
not block the next dispatch of the task.

A run appends `start`, `attempt` and `end` lines to `paths.lane_log`. For a
dry run, point `paths.dispatch` at a stub that prints a result JSON; the
`end` line then reads `terminal=terminal_unknown` because no closeout
receipt was written. `scripts/test-lane-config-example.sh` keeps the example valid.
