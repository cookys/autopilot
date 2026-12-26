# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# dispatch-hetero.sh disk guard: a nearly full disk is a precondition failure (exit 2, "nothing was
# created") before any worktree, branch or record; a healthy disk dispatches as before.
# TMPDIR hygiene: lib.sh creates TEST_TMP under $TMPDIR (mktemp -d -t). On a host whose
# /tmp is a read-only mount — or when the caller cleared TMPDIR (`env -u TMPDIR`, as the
# task's verify command does) — that fails before the first assertion. Fall back to a
# writable per-user runtime dir (XDG_RUNTIME_DIR → /run/user/<uid> → /dev/shm) only in
# that case; a normal writable /tmp or explicit TMPDIR is untouched.
if ! { [ -n "${TMPDIR:-}" ] && [ -d "$TMPDIR" ] && [ -w "$TMPDIR" ]; } \
   && ! { [ -z "${TMPDIR:-}" ] && [ -d /tmp ] && [ -w /tmp ]; }; then
  __tt_tmp_base="${XDG_RUNTIME_DIR:-}"
  { [ -n "$__tt_tmp_base" ] && [ -d "$__tt_tmp_base" ] && [ -w "$__tt_tmp_base" ]; } || __tt_tmp_base="/run/user/$(id -u)"
  { [ -d "$__tt_tmp_base" ] && [ -w "$__tt_tmp_base" ]; } || __tt_tmp_base="/dev/shm"
  mkdir -p "$__tt_tmp_base/autopilot-test-tmp" && export TMPDIR="$__tt_tmp_base/autopilot-test-tmp"
  unset __tt_tmp_base
fi
. "$(dirname "$0")/lib.sh"
pin_fake_build_host

install_cli_sentinels
SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
SBX="$TEST_TMP/repo"
mkdir -p "$SBX"
git -C "$SBX" init -q -b develop
git -C "$SBX" -c user.email=t@t -c user.name=t commit -q --allow-empty -m base
PROMPT="$TEST_TMP/prompt.txt"
printf 'S backlog fix: correct the status string typo in the backlog note.\n' > "$PROMPT"
RUNS_DIR="$TEST_TMP/runs"
mkdir -p "$RUNS_DIR"
export AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS_DIR"
# bwrap cannot start on hosts with unprivileged user namespaces denied; the non-Claude home-deny
# sandbox would then die before the disk guard ever runs (same override the canary suite uses).
export AUTOPILOT_NONCLAUDE_HOME_DENY=0
# Read-only /tmp hosts (and `env -u TMPDIR`): the rail's ticket-lock default lives under /tmp;
# pin it to the per-test sandbox like the other dispatch suites (kimi-nobroker-msg et al.).
export AUTOPILOT_TICKET_LOCK_DIR="$TEST_TMP/.t/locks"
mkdir -p "$AUTOPILOT_TICKET_LOCK_DIR"
chmod 700 "$AUTOPILOT_TICKET_LOCK_DIR"
export DISPATCH_QUIET=1
EMPTY_SESSION="$TEST_TMP/session-mode-empty"
mkdir -p "$EMPTY_SESSION"
export AUTOPILOT_SESSION_MODE_DIR="$EMPTY_SESSION"
RAN="$TEST_TMP/runner-ran"
AGY_FIXTURE_HELPER="$TEST_TMP/emit-agy-envelope"
cat > "$AGY_FIXTURE_HELPER" <<'EOF'
#!/usr/bin/env bash
RESPONSE="${1:-self-report: DONE}" node -e '
  process.stdout.write(JSON.stringify({
    conversation_id: "fixture",
    duration_seconds: 1,
    num_turns: 1,
    response: process.env.RESPONSE,
    status: "SUCCESS",
    usage: { cache_read_tokens: 7, input_tokens: 101, output_tokens: 23, thinking_tokens: 11, total_tokens: 142 },
  }));
'
EOF
chmod +x "$AGY_FIXTURE_HELPER"
export AGY_FIXTURE_HELPER

STUB="$TEST_TMP/agy-ok"
cat > "$STUB" <<EOF
#!/usr/bin/env bash
echo ok > ok.txt
git add ok.txt
git -c user.email=t@t -c user.name=t commit -q -m "test: backlog S fix"
touch "$RAN"
"$AGY_FIXTURE_HELPER" "self-report: DONE"
exit 0
EOF
chmod +x "$STUB"
make_agy_stub_versioned "$STUB"

# enforcement_mode may be shadow or enforce when the section is present.
# Mode off is the projection with no mission_convergence section.
set_mode() {
  mkdir -p "$SBX/.claude"
  if [ "$1" = "off" ]; then
    node - "$REPO_ROOT/.claude/owner-kernel-governance.json" "$SBX/.claude/owner-kernel-governance.json" <<'NODE'
const fs = require('fs');
const [source, target] = process.argv.slice(2);
const value = JSON.parse(fs.readFileSync(source, 'utf8'));
delete value.mission_convergence;
fs.writeFileSync(target, `${JSON.stringify(value, null, 2)}\n`);
NODE
  else
    write_mission_governance "$SBX/.claude/owner-kernel-governance.json" "$1"
  fi
}

status_line() {
  printf '%s\n' "$1" | grep '^{ "status"' | tail -1
}

run_dispatch() {
  rm -f "$RAN"
  (cd "$SBX" && "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --prompt-file "$PROMPT" --agy-bin "$STUB" --runner agy --pin-reason "test fixture" "$@")
}

# The disk-guard refusal stderr line lands on the caller's stderr, which $( ) does not capture;
# append it to a file (the redirect closes with the subshell, so no race) for the rerun assertion.
DG_ERR="$TEST_TMP/dg-refusal.stderr"
run_dispatch_refusal() {
  rm -f "$RAN" "$DG_ERR"
  # This suite's statfs seam is per-case: an ambient AUTOPILOT_DISK_GUARD_FAKE_STATFS (a reclaim
  # case sets its own right before calling) must not be silently overridden by the default file.
  AUTOPILOT_DISK_GUARD_FAKE_STATFS="${AUTOPILOT_DISK_GUARD_FAKE_STATFS:-$TEST_TMP/dg-statfs.json}" run_dispatch "$@" 2>>"$DG_ERR"
}

set_mode shadow
# lib.sh exports its own default AUTOPILOT_DISK_GUARD_FAKE_STATFS when the variable is unset at
# sourcing time; this suite's cases set their own per call, so drop the ambient default first —
# otherwise run_dispatch_refusal's fallback resolves to lib.sh's 50% file and nothing refuses.
unset AUTOPILOT_DISK_GUARD_FAKE_STATFS
printf '{"free_pct":1}\n' > "$TEST_TMP/dg-statfs.json"
WT_BEFORE="$(git -C "$SBX" worktree list --porcelain | grep -c '^worktree ')"
OUT="$(run_dispatch_refusal --branch feat/dg-low --no-campaign)"; RC=$?
assert_eq "2" "$RC" "low free space exits 2"
assert_contains "$(status_line "$OUT")" '"status": "precondition_failed"' "precondition_failed"
assert_contains "$OUT" "disk-guard: refused" "reason names the guard"
assert_file_absent "$RAN" "runner was not started"
assert_eq "$(git -C "$SBX" worktree list --porcelain | grep -c '^worktree ')" "$WT_BEFORE" "no worktree created"
assert_eq "$(git -C "$SBX" branch --list 'feat/dg-low' | wc -l | tr -d ' ')" "0" "no branch created"

# Disk-refused record (fleet 01M9PJ17S9AGZKT9KGARFA7MSH): the refusal left a row for the inherited
# task id, and stderr carries the verbatim rerun command.
assert_file_exists "$RUNS_DIR/disk-refused.jsonl" "disk-refused.jsonl written on refusal"
DG_ROW="$(grep -F "$AUTOPILOT_FLEET_TASK" "$RUNS_DIR/disk-refused.jsonl" | tail -1)"
assert_neq "" "$DG_ROW" "a disk-refused row carries the task id"
assert_contains "$DG_ROW" "feat/dg-low" "the row names the branch"
assert_contains "$DG_ROW" '"kind":"refused"' "the row is a refusal"
assert_contains "$(cat "$DG_ERR")" "disk-guard: rerun after freeing space" "stderr carries the rerun line"
assert_contains "$(cat "$DG_ERR")" "--branch feat/dg-low" "the rerun line carries the original argv"

# The read-only list command (PM 01M9PJ17S9 done_when) shows the refused dispatch.
DG_LIST="$(AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS_DIR" node "$REPO_ROOT/scripts/lib/disk-refused-dispatches.js" list)"
assert_contains "$DG_LIST" "$AUTOPILOT_FLEET_TASK" "the list command prints the refused dispatch"
# The healthy dispatch below clears the row for its own task: the record must not outlive the fix.
printf '{"free_pct":80}\n' > "$TEST_TMP/dg-statfs.json"
OUT="$(AUTOPILOT_DISK_GUARD_FAKE_STATFS="$TEST_TMP/dg-statfs.json" run_dispatch --branch feat/dg-ok --no-campaign)"; RC=$?
assert_eq "0" "$RC" "healthy disk dispatches: $OUT"
assert_file_exists "$RAN" "runner ran"
# grep -c prints 0 and exits 1 on no match; keep the count, never double it with `|| echo`.
DG_REMAIN="$(grep -cF "$AUTOPILOT_FLEET_TASK" "$RUNS_DIR/disk-refused.jsonl" 2>/dev/null || true)"
DG_REMAIN="${DG_REMAIN:-0}"
assert_eq "0" "$DG_REMAIN" "the successful dispatch cleared the disk-refused row"
assert_contains "$(AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS_DIR" node "$REPO_ROOT/scripts/lib/disk-refused-dispatches.js" list)" "無未產出提交的派工" "after the same task dispatched, the list is empty"

# A precondition failure (fleet-readonly without its sandbox) ALSO leaves a listable no-commit row:
# the die_precondition path records kind precondition_failed with the refusal's first line as reason.
FR_OUT="$(AUTOPILOT_DISK_GUARD_FAKE_STATFS="$TEST_TMP/dg-statfs.json" run_dispatch --branch feat/dg-ro --fleet-readonly --no-campaign)"; FR_RC=$?
assert_eq "2" "$FR_RC" "fleet-readonly without bwrap exits 2"
assert_contains "$(status_line "$FR_OUT")" '"status": "precondition_failed"' "fleet-readonly refusal is precondition_failed"
FR_ROW="$(grep -F "$AUTOPILOT_FLEET_TASK" "$RUNS_DIR/disk-refused.jsonl" | tail -1)"
assert_neq "" "$FR_ROW" "the precondition failure left a no-commit row"
assert_contains "$FR_ROW" '"kind":"precondition_failed"' "the row kind is precondition_failed"
assert_contains "$FR_ROW" "requires --sandbox bwrap" "the row reason names the refusal"
FR_LIST="$(AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS_DIR" node "$REPO_ROOT/scripts/lib/disk-refused-dispatches.js" list)"
assert_contains "$FR_LIST" "$AUTOPILOT_FLEET_TASK" "list prints the precondition-failed dispatch"
assert_contains "$FR_LIST" "requires --sandbox bwrap" "list prints the reason"
assert_contains "$FR_LIST" "precondition_failed" "list prints the kind"
# Clear the row so a later healthy run of this suite stays green on the empty-list assertion.
AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS_DIR" node "$REPO_ROOT/scripts/lib/disk-refused-dispatches.js" clear --task "$AUTOPILOT_FLEET_TASK" >/dev/null 2>&1 || true

# ---- reclaim lane (fleet 01MA23GEBJB80Y5WMR4PRWKKKK): a disk-cleanup dispatch must not be
# dead-locked out by the guard itself. The bar drops to 1 GiB free; below that it still refuses.
DG_GIB=$((1024 ** 3))
DG_TOTAL=$((400 * DG_GIB))   # 3% free of 400 GiB: below the 20% default AND below the 100 GiB big-disk rule
DG_RECLAIM_PROMPT="$TEST_TMP/prompt-reclaim.txt"
printf 'S P0: free disk space on /data.\nReclaim: disk\n' > "$DG_RECLAIM_PROMPT"
DG_RECLAIM_ERR="$TEST_TMP/dg-reclaim.stderr"
# run_dispatch hardcodes --prompt-file "$PROMPT"; the reclaim cases need their own brief.
run_dispatch_reclaim() {
  rm -f "$RAN"
  (cd "$SBX" && "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --prompt-file "$DG_RECLAIM_PROMPT" --agy-bin "$STUB" --runner agy --pin-reason "test fixture" "$@")
}

# (a) brief marker alone: free 3% / 5 GiB + "Reclaim: disk" line dispatches (the default guard would refuse).
printf '{"total_bytes":%s,"free_bytes":%s,"free_pct":3}\n' "$DG_TOTAL" "$((5 * DG_GIB))" > "$TEST_TMP/dg-reclaim-statfs.json"
rm -f "$DG_RECLAIM_ERR"
AUTOPILOT_DISK_GUARD_FAKE_STATFS="$TEST_TMP/dg-reclaim-statfs.json" run_dispatch_reclaim --branch feat/dg-reclaim-brief --no-campaign 2>>"$DG_RECLAIM_ERR"; RC=$?
assert_eq "0" "$RC" "reclaim brief marker dispatches at 3% free with 5 GiB"
assert_file_exists "$RAN" "runner ran for the reclaim brief"

# (b) negative control: the same 3%/5 GiB disk WITHOUT the reclaim marker still refuses (exit 2).
RC=0; AUTOPILOT_DISK_GUARD_FAKE_STATFS="$TEST_TMP/dg-reclaim-statfs.json" run_dispatch_refusal --branch feat/dg-reclaim-neg --no-campaign || RC=$?
assert_eq "2" "$RC" "low free space without reclaim still refuses"
assert_file_absent "$RAN" "runner was not started for the negative control"
assert_contains "$(cat "$DG_ERR")" "Reclaim: disk" "the refusal names the Reclaim: disk way out"
assert_contains "$(cat "$DG_ERR")" "--reclaim" "the refusal names the --reclaim way out"

# (c) reclaim with less than 1 GiB free still refuses: the marker does not open an empty disk.
# The guard's own refusal line travels inside the die_precondition JSON on stdout, so capture both.
printf '{"total_bytes":%s,"free_bytes":%s,"free_pct":3}\n' "$DG_TOTAL" "$((DG_GIB / 2))" > "$TEST_TMP/dg-reclaim-tiny-statfs.json"
rm -f "$DG_RECLAIM_ERR"
RC=0; AUTOPILOT_DISK_GUARD_FAKE_STATFS="$TEST_TMP/dg-reclaim-tiny-statfs.json" run_dispatch_reclaim --branch feat/dg-reclaim-tiny --no-campaign >>"$DG_RECLAIM_ERR" 2>&1 || RC=$?
assert_eq "2" "$RC" "reclaim dispatch refuses below 1 GiB free"
assert_file_absent "$RAN" "runner was not started for the sub-1GiB reclaim"
assert_contains "$(cat "$DG_RECLAIM_ERR")" "min 1G" "the sub-1GiB refusal names the 1 GiB floor"

# ---- small-disk per-lane estimate + fallback disk (fleet 01MAQ031YN7KN6CV80WHQQY7DN).
# The reservation is the checkout size plus the measured build scratch (512 MiB floor when nothing
# is measurable), no longer a flat 5G/lane: the incident readings (42.4-42.7 GiB free, 3 lanes,
# ~4.3 KB checkout) dispatch where the old rule needed 45G. A primary disk below the threshold
# moves the worktree to a fallback root instead of dying; the refusal names the real gap.
dg_live_manifests() {
  local i
  for i in 0 1 2; do
    mkdir -p "$TEST_TMP/lane$i"
    printf '{"pid":%s,"worktree":"%s"}\n' "$$" "$TEST_TMP/lane$i" > "$RUNS_DIR/dg-lane$i.manifest.json"
  done
}
dg_clean_worktrees() {
  git -C "$SBX" worktree list --porcelain | sed -n 's/^worktree //p' | tail -n +2 | while IFS= read -r _w; do
    git -C "$SBX" worktree remove --force "$_w" >/dev/null 2>&1 || rm -rf "$_w"
  done
  git -C "$SBX" for-each-ref --format='%(refname:short)' refs/heads/ | grep -v '^develop$' | while IFS= read -r _b; do
    git -C "$SBX" branch -D "$_b" >/dev/null 2>&1 || true
  done
  true
}
dg_live_manifests
# (1) Incident replay, one full dispatch at 42.4 GiB free with 3 live lanes: passes, worktree created.
printf '{"total_bytes":%s,"free_bytes":%s}\n' "$((400 * DG_GIB))" "$(awk 'BEGIN{printf "%d", 42.4*1024*1024*1024}')" > "$TEST_TMP/dg-statfs.json"
OUT="$(run_dispatch_refusal --branch feat/dg-est-ok --no-campaign)"; RC=$?
assert_eq "0" "$RC" "42.4 GiB free with 3 lanes dispatches at the measured estimate: $OUT"
assert_file_exists "$RAN" "runner ran for the small-disk estimate case"
dg_clean_worktrees

# (2) 25.1 GiB free, second disk big enough: the worktree is placed on the fallback disk and the
# result files carry that path (marker, pending record and manifest all follow $WT).
DG_DISK2="$TEST_TMP/disk2"
mkdir -p "$DG_DISK2/worktrees"
dg_seam() {
  printf '{"total_bytes":%s,"free_bytes":%s,"mounts":[{"root":"%s","total_bytes":%s,"free_bytes":%s}]}\n' \
    "$((400 * DG_GIB))" "$(awk -v g="$1" 'BEGIN{printf "%d", g*1024*1024*1024}')" \
    "$DG_DISK2" "$((300 * DG_GIB))" "$(awk -v g="$2" 'BEGIN{printf "%d", g*1024*1024*1024}')"
}
dg_seam 25.1 200 > "$TEST_TMP/dg-statfs.json"
OUT="$(run_dispatch_refusal --branch feat/dg-fb-move --no-campaign)"; RC=$?
assert_eq "0" "$RC" "25.1 GiB primary with a fitting second disk dispatches onto it: $OUT"
assert_file_exists "$RAN" "runner ran for the fallback case"
assert_contains "$(cat "$DG_ERR")" "fallback-root: $DG_DISK2/worktrees" "the guard announced the fallback root"
assert_contains "$(git -C "$SBX" worktree list --porcelain)" "$DG_DISK2/worktrees" "the worktree lives on the fallback disk"
dg_clean_worktrees

# (3) Second disk too small as well: refuse, state the gap, print no command that fails again.
# The guard's refusal text travels inside the die_precondition JSON on stdout (OUT), so the gap
# lines are asserted there; the caller's own stderr lines stay in DG_ERR.
dg_seam 25.1 5 > "$TEST_TMP/dg-statfs.json"
OUT="$(run_dispatch_refusal --branch feat/dg-fb-small --no-campaign)"; RC=$?
assert_eq "2" "$RC" "refused when neither disk fits"
assert_contains "$(status_line "$OUT")" '"status": "precondition_failed"' "precondition_failed"
assert_file_absent "$RAN" "runner was not started for the double-full case"
assert_contains "$OUT" "還差" "the refusal states the gap"
assert_contains "$OUT" "沒有可自動清的東西" "no command is printed when nothing can pass"
assert_not_contains "$OUT" "reap-build-artifacts.js" "no cleanup command when it would not cover the gap"
assert_not_contains "$(cat "$DG_ERR")" "reap-build-artifacts.js" "no cleanup command on the caller's stderr either"

# (4) 24 GiB free and no second disk: unchanged refusal shape, gap stated, no failing command.
printf '{"total_bytes":%s,"free_bytes":%s}\n' "$((400 * DG_GIB))" "$(awk 'BEGIN{printf "%d", 24*1024*1024*1024}')" > "$TEST_TMP/dg-statfs.json"
OUT="$(run_dispatch_refusal --branch feat/dg-refuse24 --no-campaign)"; RC=$?
assert_eq "2" "$RC" "24 GiB with no second disk refuses"
assert_contains "$(status_line "$OUT")" '"status": "precondition_failed"' "precondition_failed"
assert_file_absent "$RAN" "runner was not started for the 24G refusal"
assert_contains "$OUT" "還差" "the 24G refusal states the gap"
assert_contains "$OUT" "沒有可自動清的東西" "the 24G refusal prints no command"
assert_not_contains "$OUT" "reap-build-artifacts.js" "the 24G refusal offers no failing command"
assert_not_contains "$OUT" " && " "no composed command when nothing can pass"

finalize_test
