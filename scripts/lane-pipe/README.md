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
./queue-owner.sh --dry-run
./queue-owner-sup.sh
```

The installer checks dispatch, Fleet, Node, Git and gateway reachability.
Repeat the same flags to check for drift. Use Bash, Node 20.10+, flock and
GNU coreutils. The review pipeline needs the target's Fleet deploy scripts
for regating, sandbox Cargo builds and hotpath QC/AB. Missing gates block
the lane. Ready and blocked results go to `queue-{ready,blocked}.txt` in
the state directory. The owner does not merge or deploy.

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
* LIVE_PIN points to a symlink whose target basename is the deployed SHA.
  LIVE_SHA overrides it. Unknown deployment needs separate evidence.
* LANE_TARGET is the quota for readout and owner repairs. Set the hub's
  ticket-run quota accordingly. Only the hub supplies new tickets.

For each hub ticket-run event, invoke
`OWNER_MODE=1 ./launch2b.sh TASK SHORT BRIEF [BASE]` or `launch-terra.sh`
with the same arguments. Use a unique short name per attempt. Without
OWNER_MODE the launcher handles review synchronously. Both return
`lane_busy TASK` if any live dispatcher holds that ticket. Refill is inert.

A no-op closes the child as an error. Codex Terra checks local work and
Grok checks Codex work. See `runs/rbt/*.verdict`. Any NOT-MET item starts
one Terra repair with the gaps in its brief. A repeated no-op is checked
again and unresolved gaps stop the chain. No readback closes the ticket.

## Readout and offline tests

```bash
./readout.sh --hours 6 --sample
./readout.sh --report 24
for test in test/*.sh; do bash "$test" || exit 1; done
```

Readout scans STATE/runs for TASK.SHORT.ENGINE.log or *.txt. A JSON
header records task, dispatch_pid and started_epoch. A live PID with no
status counts as running. The last JSON status wins. File creation and
modification times fill missing start and end times. For each end in
the window (default six hours), the median uses the gap to the next
observed start across lanes, excluding ends without a successor.
Sampling appends to STATE/readout-samples.jsonl. Reports compare each
sample with its own quota and show n/a for an empty window.
