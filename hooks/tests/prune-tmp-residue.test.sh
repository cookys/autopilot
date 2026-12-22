#!/usr/bin/env bash
# Tests for scripts/lib/prune-tmp-residue.sh — startup retention prune of the
# dispatch scripts' own ${TMPDIR} log/scratch residue (BACKLOG 2026-07-13 (a):
# 1910 dispatch-review-log-* / 616 hetero fixture logs / 126 pi-rpc-session-*
# accumulated with no retention and exhausted the /tmp usrquota).
. "$(dirname "$0")/lib.sh"

LIB="$REPO_ROOT/scripts/lib/prune-tmp-residue.sh"

assert_file_exists "$LIB" "prune-tmp-residue.sh exists"
# shellcheck disable=SC1090
. "$LIB" 2>/dev/null || fail "prune-tmp-residue.sh not sourceable"

# Sandbox TMPDIR for the unit tests (lib.sh already exports a sandboxed TMPDIR;
# use a dedicated subdir so assertions can't collide with other scratch).
PRUNE_TMP="$TEST_TMP/prune-tmp"
mkdir -p "$PRUNE_TMP"

mk_aged() { # mk_aged <path> [days]
  local p="$1" d="${2:-10}"
  if [[ "$p" == */ ]]; then mkdir -p "${p%/}"; p="${p%/}"; else : > "$p"; fi
  touch -d "$d days ago" "$p"
}

# Run prune_tmp_residue in a clean env (no residue vars leak from lib.sh/host).
# prune_call_lib <lib> <home> <tmpdir> <days> <pattern> [KEY=VALUE...]
prune_call_lib() {
  local lib="$1" home="$2" tmp="$3" days="$4" pat="$5"
  shift 5
  local -a extra=("$@") has_log=0 e
  for e in "${extra[@]}"; do case "$e" in ORPHAN_LOG=*) has_log=1 ;; esac; done
  [ "$has_log" = 1 ] || extra+=("ORPHAN_LOG=$TEST_TMP/orphan-prune.log")
  env -i PATH="$PATH" HOME="$home" TMPDIR="$tmp" "${extra[@]}" \
    bash -c '. "$1"; shift; prune_tmp_residue "$@"' _ "$lib" "$days" "$pat"
}
prune_call() { prune_call_lib "$LIB" "$@"; }

# --- t0: default off — empty HOME, no env vars: aged residue stays ------------
test_default_off_keeps_aged() {
  local empty_home="$TEST_TMP/empty-home"
  mkdir -p "$empty_home"
  mk_aged "$PRUNE_TMP/dispatch-review-log-default-off"
  prune_call "$empty_home" "$PRUNE_TMP" 3 'dispatch-review-log-*'
  assert_exit_code $? 0 "default off: prune returns 0"
  assert_file_exists "$PRUNE_TMP/dispatch-review-log-default-off" \
    "default off: aged matching residue stays with empty HOME and no env"
}
test_default_off_keeps_aged

# --- t0b: corrupt/unreadable config also stays off ----------------------------
test_corrupt_config_keeps_aged() {
  local corrupt_home="$TEST_TMP/corrupt-home"
  mkdir -p "$corrupt_home/.autopilot"
  printf '{ not json\n' > "$corrupt_home/.autopilot/config.json"
  mk_aged "$PRUNE_TMP/dispatch-review-log-corrupt"
  prune_call "$corrupt_home" "$PRUNE_TMP" 3 'dispatch-review-log-*'
  assert_exit_code $? 0 "corrupt config: prune returns 0"
  assert_file_exists "$PRUNE_TMP/dispatch-review-log-corrupt" \
    "corrupt config: aged residue stays"
  local unreadable_home="$TEST_TMP/unreadable-home"
  mkdir -p "$unreadable_home/.autopilot/config.json"
  mk_aged "$PRUNE_TMP/dispatch-review-log-unreadable"
  prune_call "$unreadable_home" "$PRUNE_TMP" 3 'dispatch-review-log-*'
  assert_exit_code $? 0 "unreadable config: prune returns 0"
  assert_file_exists "$PRUNE_TMP/dispatch-review-log-unreadable" \
    "unreadable config: aged residue stays"
}
test_corrupt_config_keeps_aged

# --- t1: aged file matching pattern deleted when explicitly enabled -----------
test_aged_deleted_fresh_kept() {
  mk_aged "$PRUNE_TMP/dispatch-review-log-old"
  : > "$PRUNE_TMP/dispatch-review-log-new"
  prune_call "$HOME" "$PRUNE_TMP" 3 'dispatch-review-log-*' AUTOPILOT_RESIDUE_TMP_PRUNE=1
  assert_exit_code $? 0 "prune returns 0"
  assert_file_absent "$PRUNE_TMP/dispatch-review-log-old" "aged residue pruned"
  assert_file_exists "$PRUNE_TMP/dispatch-review-log-new" "fresh residue kept"
}
test_aged_deleted_fresh_kept

# --- t2: aged directory (pi-rpc-session-*) removed recursively ----------------
test_aged_dir_removed() {
  mk_aged "$PRUNE_TMP/pi-rpc-session-old/"
  : > "$PRUNE_TMP/pi-rpc-session-old/events.jsonl"
  touch -d "10 days ago" "$PRUNE_TMP/pi-rpc-session-old"
  prune_call "$HOME" "$PRUNE_TMP" 3 'pi-rpc-session-*' AUTOPILOT_RESIDUE_TMP_PRUNE=1
  assert_file_absent "$PRUNE_TMP/pi-rpc-session-old" "aged session dir pruned"
}
test_aged_dir_removed

# --- t2b: config true deletes and appends the receipt to the orphan log -------
test_config_true_deletes_and_logs() {
  local cfg_home="$TEST_TMP/config-on-home"
  local log="$TEST_TMP/orphan-config-on.log"
  mkdir -p "$cfg_home/.autopilot"
  printf '{"residue":{"tmp_prune":true}}\n' > "$cfg_home/.autopilot/config.json"
  mk_aged "$PRUNE_TMP/dispatch-review-log-config-on"
  prune_call "$cfg_home" "$PRUNE_TMP" 3 'dispatch-review-log-*' ORPHAN_LOG="$log"
  assert_exit_code $? 0 "config true: prune returns 0"
  assert_file_absent "$PRUNE_TMP/dispatch-review-log-config-on" \
    "config true: aged residue pruned"
  assert_file_exists "$log" "config true: deletion appended to orphan log"
  assert_contains "$(cat "$log" 2>/dev/null)" 'dispatch-review-log-config-on' \
    "config true: log receipt names the deleted item"
}
test_config_true_deletes_and_logs

# --- t2d: no ORPHAN_LOG => state dir's autopilot-orphan-worktrees.log --------
test_log_defaults_to_orphan_state_dir() {
  local cfg_home="$TEST_TMP/config-on-statedir-home"
  local state="$TEST_TMP/orphan-state"
  mkdir -p "$cfg_home/.autopilot"
  printf '{"residue":{"tmp_prune":true}}\n' > "$cfg_home/.autopilot/config.json"
  mk_aged "$PRUNE_TMP/dispatch-review-log-statedir"
  prune_call "$cfg_home" "$PRUNE_TMP" 3 'dispatch-review-log-*' \
    ORPHAN_LOG= AUTOPILOT_ORPHAN_STATE_DIR="$state"
  assert_exit_code $? 0 "state dir log: prune returns 0"
  assert_file_exists "$state/autopilot-orphan-worktrees.log" \
    "state dir log: receipt lands in the dispatch orphan log path"
  assert_contains "$(cat "$state/autopilot-orphan-worktrees.log" 2>/dev/null)" \
    'dispatch-review-log-statedir' "state dir log: receipt names the deleted item"
}
test_log_defaults_to_orphan_state_dir

# --- t2c: env 0 beats config true ---------------------------------------------
test_env_zero_overrides_config_true() {
  local cfg_home="$TEST_TMP/config-on-env-zero-home"
  mkdir -p "$cfg_home/.autopilot"
  printf '{"residue":{"tmp_prune":true}}\n' > "$cfg_home/.autopilot/config.json"
  mk_aged "$PRUNE_TMP/dispatch-review-log-env-zero"
  prune_call "$cfg_home" "$PRUNE_TMP" 3 'dispatch-review-log-*' AUTOPILOT_RESIDUE_TMP_PRUNE=0
  assert_exit_code $? 0 "env 0 over config true: prune returns 0"
  assert_file_exists "$PRUNE_TMP/dispatch-review-log-env-zero" \
    "env 0 over config true: aged residue stays"
}
test_env_zero_overrides_config_true

# --- t3: days=0 disables (no-op) ----------------------------------------------
test_zero_days_noop() {
  mk_aged "$PRUNE_TMP/dispatch-author-log-old"
  prune_call "$HOME" "$PRUNE_TMP" 0 'dispatch-author-log-*' AUTOPILOT_RESIDUE_TMP_PRUNE=1
  assert_exit_code $? 0 "days=0 returns 0"
  assert_file_exists "$PRUNE_TMP/dispatch-author-log-old" "days=0 deletes nothing"
}
test_zero_days_noop

# --- t4: garbage days disables (no-op, still exit 0) --------------------------
test_garbage_days_noop() {
  prune_call "$HOME" "$PRUNE_TMP" banana 'dispatch-author-log-*' AUTOPILOT_RESIDUE_TMP_PRUNE=1
  assert_exit_code $? 0 "garbage days returns 0"
  assert_file_exists "$PRUNE_TMP/dispatch-author-log-old" "garbage days deletes nothing"
}
test_garbage_days_noop

# --- t5: pattern containing a slash is refused (path-traversal guard) ---------
test_slash_pattern_refused() {
  mkdir -p "$PRUNE_TMP/sub"
  mk_aged "$PRUNE_TMP/sub/victim"
  prune_call "$HOME" "$PRUNE_TMP" 3 'sub/vic*' AUTOPILOT_RESIDUE_TMP_PRUNE=1
  assert_exit_code $? 0 "slash pattern returns 0"
  assert_file_exists "$PRUNE_TMP/sub/victim" "slash pattern deletes nothing"
}
test_slash_pattern_refused

# --- t5b: marked worktree dir is NEVER pruned even when the pattern matches ----
# (gpt-5.5 R3 Major: branch "feat/log-parser" → worktree hetero-feat-log-parser-X
# collides with the hetero-*-log-* log pattern; the marker is the shield.)
test_marked_worktree_never_pruned() {
  mk_aged "$PRUNE_TMP/hetero-feat-log-parser-abc123/" 10
  : > "$PRUNE_TMP/hetero-feat-log-parser-abc123/.autopilot-worktree"
  touch -d "10 days ago" "$PRUNE_TMP/hetero-feat-log-parser-abc123"
  prune_call "$HOME" "$PRUNE_TMP" 3 'hetero-*-log-*' AUTOPILOT_RESIDUE_TMP_PRUNE=1
  assert_file_exists "$PRUNE_TMP/hetero-feat-log-parser-abc123/.autopilot-worktree" \
    "aged MARKED dir survives a colliding pattern"
}
test_marked_worktree_never_pruned

# --- t6: absent TMPDIR is a silent no-op --------------------------------------
test_absent_tmpdir_noop() {
  prune_call "$HOME" "$PRUNE_TMP/does-not-exist" 3 'dispatch-review-log-*' AUTOPILOT_RESIDUE_TMP_PRUNE=1
  assert_exit_code $? 0 "absent TMPDIR returns 0"
}
test_absent_tmpdir_noop

# --- t6b: negative control — mutant default true removes aged residue ---------
test_negative_control_default_true() {
  local mut="$TEST_TMP/mut-default-true"
  mkdir -p "$mut/lib"
  local f b
  for f in "$REPO_ROOT"/scripts/lib/*; do
    b="$(basename "$f")"
    case "$b" in residue-config.js|prune-tmp-residue.sh) continue ;; esac
    ln -s "$f" "$mut/lib/$b"
  done
  cp "$LIB" "$mut/lib/prune-tmp-residue.sh"
  sed -e 's/auto_reap: false, tmp_prune: false,/auto_reap: true, tmp_prune: true,/' \
    "$REPO_ROOT/scripts/lib/residue-config.js" > "$mut/lib/residue-config.js"
  cmp -s "$REPO_ROOT/scripts/lib/residue-config.js" "$mut/lib/residue-config.js" \
    && fail "negative control: default-true mutation did not apply"
  local empty_home="$TEST_TMP/mut-default-home"
  mkdir -p "$empty_home"
  mk_aged "$PRUNE_TMP/dispatch-review-log-mut-default"
  prune_call_lib "$mut/lib/prune-tmp-residue.sh" "$empty_home" "$PRUNE_TMP" 3 \
    'dispatch-review-log-*' ORPHAN_LOG="$TEST_TMP/orphan-mut-default.log"
  assert_file_absent "$PRUNE_TMP/dispatch-review-log-mut-default" \
    "negative control: mutant default true removes aged residue (t0 would be red)"
}
test_negative_control_default_true

# --- t6c: negative control — removing the tmp_prune judgment removes residue --
test_negative_control_gate_removed() {
  local mut="$TEST_TMP/mut-gate-removed"
  mkdir -p "$mut/lib"
  local f b
  for f in "$REPO_ROOT"/scripts/lib/*; do
    b="$(basename "$f")"
    case "$b" in prune-tmp-residue.sh) continue ;; esac
    ln -s "$f" "$mut/lib/$b"
  done
  node -e 'const fs=require("fs"); const s=fs.readFileSync(process.argv[1],"utf8"); const t=s.replace(/  \[ "\$enabled" = "true" \] \|\| return 0\n/, ""); if (s===t) process.exit(1); fs.writeFileSync(process.argv[2], t);' \
    "$LIB" "$mut/lib/prune-tmp-residue.sh" \
    || fail "negative control: gate-removal mutation did not apply"
  cmp -s "$LIB" "$mut/lib/prune-tmp-residue.sh" \
    && fail "negative control: gate-removal mutant matches original"
  local empty_home="$TEST_TMP/mut-gate-home"
  mkdir -p "$empty_home"
  mk_aged "$PRUNE_TMP/dispatch-review-log-mut-gate"
  prune_call_lib "$mut/lib/prune-tmp-residue.sh" "$empty_home" "$PRUNE_TMP" 3 \
    'dispatch-review-log-*' ORPHAN_LOG="$TEST_TMP/orphan-mut-gate.log"
  assert_file_absent "$PRUNE_TMP/dispatch-review-log-mut-gate" \
    "negative control: removing the tmp_prune judgment removes aged residue (t0 would be red)"
}
test_negative_control_gate_removed

# --- t7: wiring — dispatch-review.sh prunes its own aged residue at startup ---
# Even a usage-error invocation (no args, exit 2) must have pruned first: the
# prune call sits before arg parsing, best-effort.
test_review_wiring() {
  local wire_tmp="$TEST_TMP/wire-review"
  mkdir -p "$wire_tmp"
  mk_aged "$wire_tmp/dispatch-review-log-aged"
  : > "$wire_tmp/dispatch-review-log-fresh"
  TMPDIR="$wire_tmp" AUTOPILOT_RESIDUE_TMP_PRUNE=1 bash "$REPO_ROOT/scripts/dispatch-review.sh" >/dev/null 2>&1
  assert_file_absent "$wire_tmp/dispatch-review-log-aged" "review startup pruned aged log"
  assert_file_exists "$wire_tmp/dispatch-review-log-fresh" "review startup kept fresh log"
}
test_review_wiring

# --- t8: wiring — dispatch-hetero.sh prunes hetero logs + pi-rpc sessions -----
test_hetero_wiring() {
  local wire_tmp="$TEST_TMP/wire-hetero"
  mkdir -p "$wire_tmp"
  mk_aged "$wire_tmp/hetero-feat-x-log-aged"
  mk_aged "$wire_tmp/pi-rpc-session-aged/"
  : > "$wire_tmp/hetero-feat-x-log-fresh"
  TMPDIR="$wire_tmp" AUTOPILOT_RESIDUE_TMP_PRUNE=1 bash "$REPO_ROOT/scripts/dispatch-hetero.sh" >/dev/null 2>&1
  assert_file_absent "$wire_tmp/hetero-feat-x-log-aged" "hetero startup pruned aged log"
  assert_file_absent "$wire_tmp/pi-rpc-session-aged" "hetero startup pruned aged pi session"
  assert_file_exists "$wire_tmp/hetero-feat-x-log-fresh" "hetero startup kept fresh log"
}
test_hetero_wiring

# --- t9: wiring env kill-switch — AUTOPILOT_TMP_LOG_RETENTION_DAYS=0 ----------
test_wiring_env_disable() {
  local wire_tmp="$TEST_TMP/wire-disable"
  mkdir -p "$wire_tmp"
  mk_aged "$wire_tmp/dispatch-author-log-aged"
  TMPDIR="$wire_tmp" AUTOPILOT_RESIDUE_TMP_PRUNE=1 AUTOPILOT_TMP_LOG_RETENTION_DAYS=0 \
    bash "$REPO_ROOT/scripts/dispatch-author.sh" >/dev/null 2>&1
  assert_file_exists "$wire_tmp/dispatch-author-log-aged" "retention=0 disables startup prune"
}
test_wiring_env_disable

# --- t10: wiring — dispatch-explore.sh prunes its own aged residue ------------
test_explore_wiring() {
  local wire_tmp="$TEST_TMP/wire-explore"
  mkdir -p "$wire_tmp"
  mk_aged "$wire_tmp/dispatch-explore-log-aged"
  TMPDIR="$wire_tmp" AUTOPILOT_RESIDUE_TMP_PRUNE=1 bash "$REPO_ROOT/scripts/dispatch-explore.sh" >/dev/null 2>&1
  assert_file_absent "$wire_tmp/dispatch-explore-log-aged" "explore startup pruned aged log"
}
test_explore_wiring

# --- t11: wiring default off — dispatch startup keeps aged residue ------------
test_wiring_default_off_keeps() {
  local wire_tmp="$TEST_TMP/wire-default-off"
  mkdir -p "$wire_tmp"
  mk_aged "$wire_tmp/dispatch-review-log-aged"
  env -i PATH="$PATH" HOME="$TEST_TMP/empty-home" TMPDIR="$wire_tmp" \
    bash "$REPO_ROOT/scripts/dispatch-review.sh" >/dev/null 2>&1
  assert_file_exists "$wire_tmp/dispatch-review-log-aged" \
    "dispatch startup keeps aged residue by default"
}
test_wiring_default_off_keeps

finalize_test
