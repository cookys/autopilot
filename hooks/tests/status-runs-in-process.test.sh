#!/usr/bin/env bash
# CPU4 S4 (Fleet-Task 01MA2NT7CXBBXXWECXJG2EMNA3): the runs watcher's `collect` must not pay a node process per
# tick. It used to spawn `node dispatch-status.js --list` (plus one `--run` per probed live run) from
# src/status/cli.js collectRuns — one node boot every 10 s for a resident watcher, to read files the watcher's
# own process can read. collectRuns now calls the requireable cores (scripts/dispatch-status.js listRuns /
# runStatus), so the argv contract is unchanged and the process boundary is gone.
#
# Method: a preload patches child_process.spawnSync/spawn and records every child; the CLI is then driven twice
# (an empty runs dir and a live manifest that forces a liveness probe). Zero recorded children is the claim.
# Negative control: put the `--list` spawn back into collectRuns (case 3) — the count goes non-zero, so this
# test really depends on the in-process path and cannot pass on a collectRuns that reads nothing.
. "$(dirname "$0")/lib.sh"

CLI="$REPO_ROOT/bin/autopilot.js"
D="$TEST_TMP/s4"
mkdir -p "$D/runs" "$D/home" "$D/live"

# The preload: every child this process starts is appended to $SPAWN_LOG. The stub returns a spawnSync-shaped
# result rather than null, so a consumer that reads `.stdout` after the call sees the same shape it would in
# production instead of throwing (a throw would also turn the count red, for the wrong reason).
cat > "$D/spawn-count.cjs" <<'NODE'
const cp = require('child_process');
const fs = require('fs');
const log = [];
const record = (kind) => (cmd, args) => {
  log.push(`${kind} ${cmd} ${Array.isArray(args) ? args.join(' ') : String(args)}`);
  return { status: 0, stdout: '', stderr: '', pid: 0, output: [], signal: null, error: null };
};
cp.spawnSync = record('spawnSync');
cp.spawn = record('spawn');
process.on('exit', () => {
  try { fs.writeFileSync(process.env.SPAWN_LOG, log.join('\n') + '\n'); } catch (_e) { /* the suite reads a missing file as zero */ }
});
NODE

# Isolate the enrich cursor (src/status/runs-fields.js) from the real live dir, like the other runs suites.
export AUTOPILOT_LIVE_DIR="$D/live"
trap 'cleanup_test_tmp' EXIT

# drive <label> -- runs `autopilot status runs --json` and reports the child count.
# The count is read with `wc -l`, not `grep -c`: grep -c prints "0" AND exits 1 on no match, so under `set -uo
# pipefail` a `|| true` would discard the printed count and every case would compare against an empty string.
drive() {
  local label="$1"; shift
  : > "$D/$label.spawns"
  env -u TMPDIR HOME="$D/home" TMPDIR="$D" \
    AUTOPILOT_DISPATCH_RUNS_DIR="$D/runs" \
    SPAWN_LOG="$D/$label.spawns" \
    NODE_OPTIONS="--require $D/spawn-count.cjs" \
    node "$@" "$CLI" status runs --json > "$D/$label.out" 2> "$D/$label.err"
  DRIVE_EXIT=$?
  DRIVE_SPAWNS="$(grep . "$D/$label.spawns" 2>/dev/null | wc -l | tr -d ' ')"
}

# 1. empty runs dir: the watcher's cheapest tick — one `--list`, historically.
drive empty
assert_eq "0" "$DRIVE_EXIT" "status runs --json exits 0 on an empty runs dir"
assert_eq "0" "$DRIVE_SPAWNS" "an empty-runs-dir tick starts no child process (was: node dispatch-status.js --list)"

# 2. a live manifest: enrichment probes it. The probe is the second spawn site, so it must be in-process too.
printf '{"schema":1,"run_id":"s4-live","role":"implementer","runner":"codex","model":"m","started_at":"2026-12-18T00:00:00Z","started_epoch":1797033600,"log_path":"/nonexistent","log_format":"plain"}\n' > "$D/runs/s4-live.manifest.json"
drive live
assert_eq "0" "$DRIVE_EXIT" "status runs --json exits 0 with a live manifest"
assert_eq "0" "$DRIVE_SPAWNS" "a live-run liveness probe starts no child process (was: node dispatch-status.js --run ...)"
assert_contains "$(cat "$D/live.out")" '"status_probe"' "the live row still names its probe source — the probe RAN, in-process, not skipped"
assert_contains "$(cat "$D/live.out")" '"run_id": "s4-live"' "the live row is still listed"

# 3. NEGATIVE CONTROL: restore the spawn. The count must go up, which proves cases 1 and 2 test the path and
#    not a collectRuns that quietly returns nothing. Done on a copy of the repo so the real tree is untouched.
NC_REPO="$TEST_TMP/s4-nc-repo"
cp -r "$REPO_ROOT" "$NC_REPO" 2>/dev/null || { fail "could not copy the repo for the negative control"; }
node -e '
  const fs = require("fs");
  const p = process.argv[1] + "/src/status/cli.js";
  const from = "  const { listRuns, runStatus } = require(\x27../../scripts/dispatch-status\x27);";
  const s = fs.readFileSync(p, "utf8");
  if (!s.includes(from)) { process.stderr.write("negative control: anchor line not found in collectRuns\n"); process.exit(1); }
  const to = from + "\n"
    + "  const __nc = require(\x27child_process\x27).spawnSync(\x27node\x27, [require(\x27path\x27).join(ROOT, \x27scripts\x27, \x27dispatch-status.js\x27), \x27--list\x27], { encoding: \x27utf8\x27 });\n"
    + "  void __nc;";
  fs.writeFileSync(p, s.replace(from, to));
' "$NC_REPO" || fail "negative control: could not re-introduce the spawn"
: > "$D/nc.spawns"
env -u TMPDIR HOME="$D/home" TMPDIR="$D" \
  AUTOPILOT_DISPATCH_RUNS_DIR="$D/runs" \
  SPAWN_LOG="$D/nc.spawns" \
  NODE_OPTIONS="--require $D/spawn-count.cjs" \
  node "$NC_REPO/bin/autopilot.js" status runs --json > "$D/nc.out" 2> "$D/nc.err"
NC_SPAWNS="$(grep . "$D/nc.spawns" 2>/dev/null | wc -l | tr -d ' ')"
assert_neq "0" "$NC_SPAWNS" "negative control: with the --list spawn restored, the child count is non-zero (the test can see a spawn)"
assert_contains "$(cat "$D/nc.spawns")" "dispatch-status.js --list" "negative control: the recorded child is the --list spawn that S4 removed"
rm -rf "$NC_REPO"

# 4. contract: the in-process cores agree with the CLI on the same manifests, so dropping the process changed
#    the call path and not the answer.
LIST_CLI="$(AUTOPILOT_DISPATCH_RUNS_DIR="$D/runs" node "$REPO_ROOT/scripts/dispatch-status.js" --list)"
LIST_LIB="$(AUTOPILOT_DISPATCH_RUNS_DIR="$D/runs" node -e '
  const { listRuns } = require(process.argv[1] + "/scripts/dispatch-status.js");
  process.stdout.write(JSON.stringify(listRuns().rows));
' "$REPO_ROOT")"
assert_eq "$LIST_CLI" "$LIST_LIB" "listRuns() returns exactly what --list prints on the same manifests"

RUN_CLI="$(AUTOPILOT_DISPATCH_RUNS_DIR="$D/runs" node "$REPO_ROOT/scripts/dispatch-status.js" --run s4-live --stall-secs 180)"
RUN_LIB="$(AUTOPILOT_DISPATCH_RUNS_DIR="$D/runs" node -e '
  const { runStatus } = require(process.argv[1] + "/scripts/dispatch-status.js");
  process.stdout.write(JSON.stringify(runStatus("s4-live", { stallSecs: 180 }).status));
' "$REPO_ROOT")"
assert_eq "$RUN_CLI" "$RUN_LIB" "runStatus() returns exactly what --run prints for the same manifest"

# 5. contract: an unusable runs dir is still reported, never read as "no dispatches".
chmod 0777 "$D/runs"
UNUSABLE_OUT="$(AUTOPILOT_DISPATCH_RUNS_DIR="$D/runs" node "$REPO_ROOT/scripts/dispatch-status.js" --list 2>&1)"
# Captured on the line after the command substitution: assigning then reading $? would report the assignment's.
UNUSABLE_RC=$?
chmod 0700 "$D/runs"
assert_neq "0" "$UNUSABLE_RC" "a runs directory other users can write to is still refused by --list"
assert_contains "$UNUSABLE_OUT" "unusable" "the refusal still says why"

finalize_test