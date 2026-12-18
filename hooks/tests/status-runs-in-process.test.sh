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

# 6. A probe that FAILS must never wipe the cached liveness row. Two failure shapes, both driven by
#    hooks/tests/lib/probe-break.cjs (a --require preload that makes runStatus fail for one named run):
#      error — runStatus answers { error, run_id, manifest } (the manifest went unreadable between the
#              --list read and the probe; its documented shape).
#      throw — runStatus THROWS (buildStatus on a manifest it cannot build; runStatus's contract is "a status
#              object, or { error, reason }", so an in-process caller must not assume a throw-free call).
#    The cached-alive case (7) also pins the buildRunRows contract directly: when probeRun answers with a
#    truthy object carrying `.error`, buildRunRows must keep the PREVIOUS cached probe (alive/phase/stall)
#    and not overwrite it with nulls.
#    Negative controls (case 8): the old probeRun expression must go red on BOTH failure modes.
drive_fail() { # <label> <run-id> <error|throw> — tick with the probe broken; cache pre-seeded by the caller
  local label="$1" rid="$2" mode="$3"
  local D2="$D/$label"
  mkdir -p "$D2/runs" "$D2/home" "$D2/live"
  chmod 700 "$D2/live"   # resolveLiveDir refuses a non-private live dir; the seed must land where the tick reads
  printf '{"schema":1,"run_id":"%s","role":"implementer","runner":"codex","model":"m","started_at":"2026-12-18T00:00:00Z","started_epoch":1797033600,"pid":%s,"log_path":"/nonexistent","log_format":"plain"}\n' "$rid" "$$" > "$D2/runs/$rid.manifest.json"
  # Seed the probe cache the way a previous healthy tick would have left it (observed 60 s ago).
  node -e '
    const fs = require("fs");
    const [file, dir, rid] = process.argv.slice(1);
    fs.writeFileSync(file, JSON.stringify({
      schema: 1, dir, cursor: rid, order: [rid],
      probes: { [rid]: { observed_at: new Date(Date.now() - 60000).toISOString(), phase: "running", alive: true, stall: null, last_event_age_s: 30 } },
    }));
  ' "$D2/live/runs-enrich-cursor.json" "$D2/runs" "$rid"
  env -u TMPDIR HOME="$D2/home" TMPDIR="$D2" \
    AUTOPILOT_DISPATCH_RUNS_DIR="$D2/runs" AUTOPILOT_LIVE_DIR="$D2/live" \
    BREAK_RUN_ID="$rid" BREAK_MODE="$mode" \
    NODE_OPTIONS="--require $REPO_ROOT/hooks/tests/lib/probe-break.cjs" \
    node "$CLI" status runs --json > "$D2/out" 2> "$D2/err"
  DRIVE_EXIT=$?
}

# 7. probe answers { error, ... } (manifest not found or unreadable): the row is still listed and the
#    previously cached probe survives — alive/phase keep their last values.
drive_fail err "s4-err" error
assert_eq "0" "$DRIVE_EXIT" "status runs --json exits 0 when the probe answers { error }"
assert_contains "$(cat "$D/err/out")" '"run_id": "s4-err"' "the row is still listed when its probe fails"
assert_contains "$(cat "$D/err/out")" '"alive": true' "the cached alive verdict survives a failed probe"
assert_contains "$(cat "$D/err/out")" '"phase": "running"' "the cached phase survives a failed probe"

# 7b. probe THROWS: `status runs` still prints its JSON — one broken run must not take the whole tick down.
drive_fail thr "s4-thr" throw
assert_eq "0" "$DRIVE_EXIT" "status runs --json exits 0 when a probe throws"
__PARSE_OK=0
node -e 'const j = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); if (!Array.isArray(j) || !j.some((r) => r.run_id === "s4-thr")) process.exit(1);' "$D/thr/out" || __PARSE_OK=1
assert_eq "0" "$__PARSE_OK" "the whole runs JSON is still parseable and lists the throwing run"
assert_contains "$(cat "$D/thr/out")" '"alive": true' "the cached alive verdict survives a throwing probe"

# 7c. buildRunRows contract, directly: a probeRun that answers a truthy object carrying `.error` (the old
#     cli.js forwarded { error, run_id, manifest } untouched) must NOT overwrite the cached probe — the
#     previous alive/phase/stall survive. In-process: pre-write the cursor under the resolved live dir
#     (AUTOPILOT_LIVE_DIR), inject the erroring probeRun.
mkdir -p "$D/cache/runs" "$D/cache/home" "$D/cache/live"
chmod 700 "$D/cache/live"
printf '{"schema":1,"run_id":"s4-cache","role":"implementer","runner":"codex","model":"m","started_at":"2026-12-18T00:00:00Z","started_epoch":1797033600,"log_path":"/nonexistent","log_format":"plain"}\n' > "$D/cache/runs/s4-cache.manifest.json"
node -e '
  const fs = require("fs");
  const [file, dir, rid] = process.argv.slice(1);
  fs.writeFileSync(file, JSON.stringify({
    schema: 1, dir, cursor: rid, order: [rid],
    probes: { [rid]: { observed_at: new Date(Date.now() - 60000).toISOString(), phase: "running", alive: true, stall: null, last_event_age_s: 30 } },
  }));
' "$D/cache/live/runs-enrich-cursor.json" "$D/cache/runs" "s4-cache"
CACHE_OUT="$(env -u TMPDIR HOME="$D/cache/home" TMPDIR="$D/cache" AUTOPILOT_LIVE_DIR="$D/cache/live" node -e '
  const { buildRunRows } = require(process.argv[1] + "/src/status/runs-fields.js");
  const rows = buildRunRows({
    list: [{ run_id: "s4-cache", manifest: process.argv[2] + "/s4-cache.manifest.json", started_at: "2026-12-18T00:00:00Z" }],
    probeRun: () => ({ error: "manifest not found or unreadable", run_id: "s4-cache", manifest: "/x" }),
    enrichCap: 4,
    dir: process.argv[2],
    env: process.env,
  });
  process.stdout.write(JSON.stringify(rows));
' "$REPO_ROOT" "$D/cache/runs" 2>/dev/null)"
assert_contains "$CACHE_OUT" '"alive":true' "buildRunRows keeps the cached alive when probeRun answers { error }"
assert_contains "$CACHE_OUT" '"phase":"running"' "buildRunRows keeps the cached phase when probeRun answers { error }"

# 8. NEGATIVE CONTROL: the pre-fix behaviour on a copy of the repo. Two reverts, one per failure mode:
#    error — probeRun forwards the runStatus answer UNCHECKED (`return r;`, the spawn-era shape that fed
#            { error, ... } straight into buildRunRows) AND buildRunRows loses its `.error` guard (plain
#            `if (s)`): the cached alive verdict is overwritten with nulls, so the case-7 assertion goes red.
#    throw — the old one-line probeRun (no catch): a throwing probe kills the tick (non-zero exit, no
#            JSON), so the case-7b assertion goes red.
#    Done on a copy so the real tree is untouched.
NC_REPO2="$TEST_TMP/s4-nc-repo2"
cp -r "$REPO_ROOT" "$NC_REPO2" 2>/dev/null || fail "could not copy the repo for the probe-error negative control"
node -e '
  const fs = require("fs");
  const cli = process.argv[1] + "/src/status/cli.js";
  const rf = process.argv[1] + "/src/status/runs-fields.js";
  // Anchor on the BASE one-liner: the mutation must apply to base (the suite RED run) AND to the fixed
  // tree (the GREEN run control), or the control silently passes for the wrong reason.
  const baseFrom = "    probeRun: (runId) => (runStatus(runId).status || null),";
  const fixedFrom = "    probeRun: (runId) => {\n      try {\n        const r = runStatus(runId);\n        if (r && r.error) return r;\n        return (r && r.status) || null;\n      } catch (_e) {\n        return null;\n      }\n    },";
  let s = fs.readFileSync(cli, "utf8");
  if (s.includes(fixedFrom)) s = s.replace(fixedFrom, "    probeRun: (runId) => runStatus(runId),");
  else if (s.includes(baseFrom)) s = s.replace(baseFrom, "    probeRun: (runId) => runStatus(runId),");
  else { process.stderr.write("negative control: probeRun anchor not found in collectRuns\n"); process.exit(1); }
  fs.writeFileSync(cli, s);
  // buildRunRows: drop the .error guard when present (base has none — nothing to revert there).
  s = fs.readFileSync(rf, "utf8");
  const rfFrom = "    if (s && s.error) {\n      // leave state.probes[id] as it was\n    } else if (s) {";
  if (s.includes(rfFrom)) fs.writeFileSync(rf, s.replace(rfFrom, "    if (s) {"));
' "$NC_REPO2" || fail "negative control: could not restore the pre-fix error path"
D3="$D/nc-error"; mkdir -p "$D3/runs" "$D3/home" "$D3/live"
chmod 700 "$D3/live"
rid="s4-nc-error"
printf '{"schema":1,"run_id":"%s","role":"implementer","runner":"codex","model":"m","started_at":"2026-12-18T00:00:00Z","started_epoch":1797033600,"pid":%s,"log_path":"/nonexistent","log_format":"plain"}\n' "$rid" "$$" > "$D3/runs/$rid.manifest.json"
node -e '
  const fs = require("fs");
  const [file, dir, rid] = process.argv.slice(1);
  fs.writeFileSync(file, JSON.stringify({
    schema: 1, dir, cursor: rid, order: [rid],
    probes: { [rid]: { observed_at: new Date(Date.now() - 60000).toISOString(), phase: "running", alive: true, stall: null, last_event_age_s: 30 } },
  }));
' "$D3/live/runs-enrich-cursor.json" "$D3/runs" "$rid"
env -u TMPDIR HOME="$D3/home" TMPDIR="$D3" \
  AUTOPILOT_DISPATCH_RUNS_DIR="$D3/runs" AUTOPILOT_LIVE_DIR="$D3/live" \
  BREAK_RUN_ID="$rid" BREAK_MODE="error" \
  NODE_OPTIONS="--require $REPO_ROOT/hooks/tests/lib/probe-break.cjs" \
  node "$NC_REPO2/bin/autopilot.js" status runs --json > "$D3/out" 2> "$D3/err"
# Wiped means: the row lost its cached alive verdict (0 occurrences of '"alive": true').
assert_eq "0" "$(grep -c '"alive": true' "$D3/out" || true)" "negative control (error): with the fix removed the cached alive verdict is wiped — the case-7 assertion would go red"

# throw mode: the old one-line probeRun (no catch) on a fresh copy. The mutation anchors on whichever
# probeRun form the tree carries (base one-liner, or the fixed try/catch block) so the control works in
# both the RED run and the GREEN run.
NC_REPO3="$TEST_TMP/s4-nc-repo3"
cp -r "$REPO_ROOT" "$NC_REPO3" 2>/dev/null || fail "could not copy the repo for the throw negative control"
node -e '
  const fs = require("fs");
  const p = process.argv[1] + "/src/status/cli.js";
  const baseFrom = "    probeRun: (runId) => (runStatus(runId).status || null),";
  const fixedFrom = "    probeRun: (runId) => {\n      try {\n        const r = runStatus(runId);\n        if (r && r.error) return r;\n        return (r && r.status) || null;\n      } catch (_e) {\n        return null;\n      }\n    },";
  const s = fs.readFileSync(p, "utf8");
  if (s.includes(fixedFrom)) fs.writeFileSync(p, s.replace(fixedFrom, baseFrom));
  else if (s.includes(baseFrom)) { /* already the base form: nothing to mutate */ }
  else { process.stderr.write("negative control: probeRun anchor not found in collectRuns\n"); process.exit(1); }
' "$NC_REPO3" || fail "negative control: could not restore the old probeRun"
D4="$D/nc-throw"; mkdir -p "$D4/runs" "$D4/home" "$D4/live"
chmod 700 "$D4/live"
rid="s4-nc-throw"
printf '{"schema":1,"run_id":"%s","role":"implementer","runner":"codex","model":"m","started_at":"2026-12-18T00:00:00Z","started_epoch":1797033600,"pid":%s,"log_path":"/nonexistent","log_format":"plain"}\n' "$rid" "$$" > "$D4/runs/$rid.manifest.json"
node -e '
  const fs = require("fs");
  const [file, dir, rid] = process.argv.slice(1);
  fs.writeFileSync(file, JSON.stringify({
    schema: 1, dir, cursor: rid, order: [rid],
    probes: { [rid]: { observed_at: new Date(Date.now() - 60000).toISOString(), phase: "running", alive: true, stall: null, last_event_age_s: 30 } },
  }));
' "$D4/live/runs-enrich-cursor.json" "$D4/runs" "$rid"
env -u TMPDIR HOME="$D4/home" TMPDIR="$D4" \
  AUTOPILOT_DISPATCH_RUNS_DIR="$D4/runs" AUTOPILOT_LIVE_DIR="$D4/live" \
  BREAK_RUN_ID="$rid" BREAK_MODE="throw" \
  NODE_OPTIONS="--require $REPO_ROOT/hooks/tests/lib/probe-break.cjs" \
  node "$NC_REPO3/bin/autopilot.js" status runs --json > "$D4/out" 2> "$D4/err"
NC_EXIT=$?
assert_neq "0" "$NC_EXIT" "negative control (throw): with the old probeRun a throwing probe kills the tick — the case-7b assertion would go red"
rm -rf "$NC_REPO2" "$NC_REPO3"

finalize_test