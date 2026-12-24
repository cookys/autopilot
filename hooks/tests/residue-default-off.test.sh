#!/usr/bin/env bash
# residue-default-off.test.sh — auto_reap defaults OFF: absent/corrupt/mistyped config and non-0/1
# env values keep reap --auto disabled (auto_reap_disabled) and delete neither a removable worktree
# nor an aged scratch dir; explicit true (config.json or env) cleans the worktree; the sweep no
# longer prunes temp roots at all (tmp_prune.skipped is "removed", scratch dirs stay, whatever
# residue.tmp_prune says: that key now only governs dispatch-author log retention); negative
# control: mutated default-true config removes.
. "$(dirname "$0")/lib.sh"

SWEEP="$REPO_ROOT/scripts/repo-residue-sweep.js"
export HOME="$TEST_TMP/home"; mkdir -p "$HOME/.autopilot"
unset AUTOPILOT_CONFIG_FILE AUTOPILOT_RESIDUE_AUTO_REAP AUTOPILOT_RESIDUE_TMP_PRUNE AUTOPILOT_TMP_LOG_RETENTION_DAYS
unset AUTOPILOT_RESIDUE_DELETE_BRANCHES AUTOPILOT_RESIDUE_TICKET_RECLAIM AUTOPILOT_RESIDUE_RECENT_HOURS

FAKE_FLEET="$TEST_TMP/fake-fleet"
cat > "$FAKE_FLEET" <<'SH'
#!/bin/sh
printf '{"members":[],"hosts":[]}\n'
SH
chmod +x "$FAKE_FLEET"

jget() { printf '%s' "$1" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);const v=eval(process.argv[1]);process.stdout.write(v===undefined?"undefined":typeof v==="string"?v:JSON.stringify(v));})' "$2"; }

# setup_case <prefix> — fresh repo + one clean integrated marked worktree with an expired lease +
# its dead registered run family + one aged scratch dir under a private TMPDIR-like root.
setup_case() {
  local p="$TEST_TMP/$1"
  CASE="$p"; REPO="$p/repo"; WT="$p/wt"; TMPROOT="$p/tmp"; XDG="$p/xdg"; CFG="$p/home/.autopilot/config.json"
  mkdir -p "$REPO" "$TMPROOT" "$XDG" "$p/home/.autopilot"
  git -C "$REPO" init -q -b develop
  git -C "$REPO" config user.email t@t
  git -C "$REPO" config user.name t
  git -C "$REPO" config core.logAllRefUpdates true
  printf 'a\n' > "$REPO/a.txt"
  git -C "$REPO" add a.txt
  git -C "$REPO" commit -q -m base
  BASE="$(git -C "$REPO" rev-parse HEAD)"
  git -C "$REPO" remote add origin "$REPO"
  git -C "$REPO" config autopilot.identityRemote origin
  git -C "$REPO" config autopilot.identityRemoteUrl "$REPO"
  printf '.autopilot-worktree\n.autopilot-worktree.lock\n' >> "$REPO/.git/info/exclude"
  git -C "$REPO" worktree add -q "$WT" -b hands/test "$BASE"
  local now; now="$(date +%s)"
  {
    printf 'created_at=%s\n' "$((now - 3600))"
    printf 'branch=hands/test\n'
    printf 'base_sha=%s\n' "$BASE"
    printf 'run_id=run-1\n'
    printf 'root_run_id=run-1\n'
    printf 'loop_id=run-1\n'
    printf 'retention_reason=failure\n'
    printf 'retention_expires_at=%s\n' "$((now - 100))"
    printf 'schema=2\n'
  } > "$WT/.autopilot-worktree"
  : > "$WT/.autopilot-worktree.lock"
  mkdir -p "$REPO/.git/autopilot/residue"
  printf '{"run_id":"run-1","branch":"hands/test","worktree":"%s","state":"open","run_pgid":2147483647,"run_sid":2147483646}\n' "$WT" > "$REPO/.git/autopilot/residue/run-1.json"
  SCRATCH="$TMPROOT/dispatch-review-log-OLD"
  mkdir -p "$SCRATCH"
  printf 'log\n' > "$SCRATCH/log"
  touch -d '10 days ago' "$SCRATCH"
}

# A readable fake proc table (one own-uid process standing at /), so whether the shared deletion rule
# can verify "unused" does not depend on which processes this host happens to run.
make_fake_proc() {
  FAKE_PROC="$TEST_TMP/fake-proc"
  [ -d "$FAKE_PROC/1" ] && return 0
  mkdir -p "$FAKE_PROC/self/ns" "$FAKE_PROC/1"
  cp /proc/self/mountinfo "$FAKE_PROC/self/mountinfo"
  cp /proc/self/mountinfo "$FAKE_PROC/1/mountinfo"
  local uid; uid="$(id -u)"
  printf 'Name:\tfake\nState:\tS (sleeping)\nUid:\t%s\t%s\t%s\t%s\n' "$uid" "$uid" "$uid" "$uid" > "$FAKE_PROC/1/status"
  printf '123 (fake) S 1 0 0 -1 0 0 100 0 0 0 0 0 0 0 0 20 0 1 0\n' > "$FAKE_PROC/1/stat"
  printf 'node\0fake\0' > "$FAKE_PROC/1/cmdline"
  : > "$FAKE_PROC/1/maps"
  mkdir -p "$FAKE_PROC/1/fd"
  ln -s / "$FAKE_PROC/1/cwd"
  ln -s /bin/true "$FAKE_PROC/1/exe"
  ln -s "$FAKE_PROC/self/ns" "$FAKE_PROC/1/ns"
}

# run_sweep <script> [NAME=VALUE...] — auto reap against this case's repo and temp root; no residue
# env leaks from lib.sh or the host (explicit args opt in/out).
run_sweep() {
  local script="$1"; shift
  make_fake_proc
  env -u AUTOPILOT_CONFIG_FILE -u AUTOPILOT_RESIDUE_AUTO_REAP -u AUTOPILOT_RESIDUE_TMP_PRUNE -u AUTOPILOT_TMP_LOG_RETENTION_DAYS \
    HOME="$CASE/home" XDG_RUNTIME_DIR="$XDG" AUTOPILOT_FLEET_BIN="$FAKE_FLEET" \
    AUTOPILOT_RESIDUE_PROC_ROOT="$FAKE_PROC" AUTOPILOT_RESIDUE_RECENT_HOURS=0 AUTOPILOT_RESIDUE_DELETE_BRANCHES=0 AUTOPILOT_RESIDUE_TICKET_RECLAIM=0 \
    "$@" node "$script" reap --auto --yes --repo "$REPO" --tmpdir "$TMPROOT" --json
}

assert_disabled_intact() { # <label>
  local label="$1"
  assert_eq "$(jget "$OUT" 'j.skipped')" "auto_reap_disabled" "$label: reap --auto reports auto_reap_disabled"
  assert_file_exists "$WT/.git" "$label: qualifying worktree stays"
  assert_contains "$(git -C "$REPO" worktree list --porcelain)" "worktree $WT" "$label: worktree admin entry stays"
  assert_file_exists "$SCRATCH/log" "$label: aged scratch dir stays"
  assert_file_absent "$REPO/.git/autopilot-residue-auto.json" "$label: no auto result file"
}

# ── First group: default-off fallbacks stay disabled and delete nothing ──
setup_case no-config
OUT="$(run_sweep "$SWEEP")" || fail "no-config: sweep exited nonzero"
assert_disabled_intact "no config file"

setup_case no-residue
printf '{}\n' > "$CFG"
OUT="$(run_sweep "$SWEEP" AUTOPILOT_CONFIG_FILE="$CFG")" || fail "no-residue: sweep exited nonzero"
assert_disabled_intact "config without residue"

setup_case corrupt
printf '{ not json' > "$CFG"
OUT="$(run_sweep "$SWEEP" AUTOPILOT_CONFIG_FILE="$CFG")" || fail "corrupt: sweep exited nonzero"
assert_disabled_intact "corrupt config JSON"

setup_case string-true
printf '{"residue":{"auto_reap":"true","tmp_prune":"true"}}\n' > "$CFG"
OUT="$(run_sweep "$SWEEP" AUTOPILOT_CONFIG_FILE="$CFG")" || fail "string-true: sweep exited nonzero"
assert_disabled_intact 'config string "true"'

setup_case env-other
printf '{}\n' > "$CFG"
OUT="$(run_sweep "$SWEEP" AUTOPILOT_CONFIG_FILE="$CFG" AUTOPILOT_RESIDUE_AUTO_REAP=true AUTOPILOT_RESIDUE_TMP_PRUNE=true)" || fail "env-other: sweep exited nonzero"
assert_disabled_intact "env other value true"

# ── Explicit true (config.json): cleanup is unchanged ──
setup_case config-on
printf '{"residue":{"auto_reap":true,"tmp_prune":true}}\n' > "$CFG"
OUT="$(run_sweep "$SWEEP" AUTOPILOT_CONFIG_FILE="$CFG")" || fail "config-on: sweep exited nonzero"
assert_eq "$(jget "$OUT" 'j.skipped')" "undefined" "config true: not disabled"
assert_file_absent "$WT" "config true: qualifying worktree removed"
assert_eq "$(jget "$OUT" 'j.tmp_prune.skipped')" "removed" "config true: the sweep no longer prunes temp roots"
assert_contains "$(jget "$OUT" 'j.tmp_prune.note')" "no longer prunes temp roots" "config true: the report says the setting has no action here"
assert_file_exists "$SCRATCH/log" "config true: aged scratch dir stays (no temp prune in the sweep)"

# ── Explicit true (environment): cleanup is unchanged ──
setup_case env-on
OUT="$(run_sweep "$SWEEP" AUTOPILOT_RESIDUE_AUTO_REAP=1 AUTOPILOT_RESIDUE_TMP_PRUNE=1)" || fail "env-on: sweep exited nonzero"
assert_eq "$(jget "$OUT" 'j.skipped')" "undefined" "env true: not disabled"
assert_file_absent "$WT" "env true: qualifying worktree removed"
assert_eq "$(jget "$OUT" 'j.tmp_prune.skipped')" "removed" "env true: the sweep no longer prunes temp roots"
assert_file_exists "$SCRATCH/log" "env true: aged scratch dir stays (no temp prune in the sweep)"

# ── auto_reap alone: the worktree goes, temp roots are not touched ──
setup_case reap-only
printf '{"residue":{"auto_reap":true}}\n' > "$CFG"
OUT="$(run_sweep "$SWEEP" AUTOPILOT_CONFIG_FILE="$CFG")" || fail "reap-only: sweep exited nonzero"
assert_file_absent "$WT" "auto_reap only: qualifying worktree removed"
assert_eq "$(jget "$OUT" 'j.tmp_prune.skipped')" "removed" "auto_reap only: the sweep does not prune temp roots"
assert_file_exists "$SCRATCH/log" "auto_reap only: aged scratch dir stays"

# ── Negative control: with DEFAULTS flipped back to true the first group must go red ──
setup_case mutant-default
MUT="$TEST_TMP/mut"
mkdir -p "$MUT/scripts/lib"
ln -s "$REPO_ROOT/src" "$MUT/src"
for f in "$REPO_ROOT"/scripts/*; do
  [ "$(basename "$f")" = lib ] && continue
  [ "$(basename "$f")" = repo-residue-sweep.js ] && continue
  ln -s "$f" "$MUT/scripts/$(basename "$f")"
done
cp "$REPO_ROOT/scripts/repo-residue-sweep.js" "$MUT/scripts/repo-residue-sweep.js"
for f in "$REPO_ROOT"/scripts/lib/*; do
  b="$(basename "$f")"
  [ "$b" = residue-config.js ] && continue
  ln -s "$f" "$MUT/scripts/lib/$b"
done
sed -e 's/auto_reap: false, tmp_prune: false,/auto_reap: true, tmp_prune: true,/' \
  "$REPO_ROOT/scripts/lib/residue-config.js" > "$MUT/scripts/lib/residue-config.js"
cmp -s "$REPO_ROOT/scripts/lib/residue-config.js" "$MUT/scripts/lib/residue-config.js" \
  && fail "negative control: DEFAULTS mutation did not apply"
OUT="$(run_sweep "$MUT/scripts/repo-residue-sweep.js")" || fail "mutant-default: sweep exited nonzero"
assert_file_absent "$WT" "negative control: mutant default true removes the worktree (first group would be red)"

finalize_test "residue-default-off"
