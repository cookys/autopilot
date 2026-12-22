#!/usr/bin/env bash
# Tests for scripts/lib/prune-tmp-residue.sh — startup retention prune of the
# dispatch scripts' own ${TMPDIR} log/scratch residue (BACKLOG 2026-07-13 (a):
# 1910 dispatch-review-log-* / 616 hetero fixture logs / 126 pi-rpc-session-*
# accumulated with no retention and exhausted the /tmp usrquota).
. "$(dirname "$0")/lib.sh"
pin_fake_build_host

LIB="$REPO_ROOT/scripts/lib/prune-tmp-residue.sh"

assert_file_exists "$LIB" "prune-tmp-residue.sh exists"
# shellcheck disable=SC1090
. "$LIB" 2>/dev/null || fail "prune-tmp-residue.sh not sourceable"

# Sandbox TMPDIR for the unit tests (lib.sh already exports a sandboxed TMPDIR;
# use a dedicated subdir so assertions can't collide with other scratch).
PRUNE_TMP="$TEST_TMP/prune-tmp"
mkdir -p "$PRUNE_TMP"
# Never pass the real HOME to prune_call: the receipt log now lives under HOME.
CALL_HOME="$TEST_TMP/call-home"
mkdir -p "$CALL_HOME"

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
  env -i PATH="$PATH" HOME="$home" TMPDIR="$tmp" "$@" \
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
  assert_file_absent "$empty_home/.local/state/autopilot/tmp-prune.log" \
    "default off: no private log created"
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
  assert_file_absent "$corrupt_home/.local/state/autopilot/tmp-prune.log" \
    "corrupt config: no private log created"
  local unreadable_home="$TEST_TMP/unreadable-home"
  mkdir -p "$unreadable_home/.autopilot/config.json"
  mk_aged "$PRUNE_TMP/dispatch-review-log-unreadable"
  prune_call "$unreadable_home" "$PRUNE_TMP" 3 'dispatch-review-log-*'
  assert_exit_code $? 0 "unreadable config: prune returns 0"
  assert_file_exists "$PRUNE_TMP/dispatch-review-log-unreadable" \
    "unreadable config: aged residue stays"
  assert_file_absent "$unreadable_home/.local/state/autopilot/tmp-prune.log" \
    "unreadable config: no private log created"
}
test_corrupt_config_keeps_aged

# --- t0c: missing config / swapped HOME: no delete, no log created ------------
test_missing_config_and_swapped_home_no_log() {
  local missing_home="$TEST_TMP/missing-config-home"
  mkdir -p "$missing_home"
  mk_aged "$PRUNE_TMP/dispatch-review-log-missing-config"
  prune_call "$missing_home" "$PRUNE_TMP" 3 'dispatch-review-log-*'
  assert_exit_code $? 0 "missing config: prune returns 0"
  assert_file_exists "$PRUNE_TMP/dispatch-review-log-missing-config" \
    "missing config: aged residue stays"
  assert_file_absent "$missing_home/.local/state/autopilot/tmp-prune.log" \
    "missing config: no log created"

  local orig_home="$TEST_TMP/home-swapped-from"
  local swapped_home="$TEST_TMP/home-swapped-to"
  mkdir -p "$orig_home/.autopilot" "$swapped_home"
  printf '{"residue":{"tmp_prune":true}}\n' > "$orig_home/.autopilot/config.json"
  mk_aged "$PRUNE_TMP/dispatch-review-log-swapped-home"
  prune_call "$swapped_home" "$PRUNE_TMP" 3 'dispatch-review-log-*'
  assert_exit_code $? 0 "HOME swapped: prune returns 0"
  assert_file_exists "$PRUNE_TMP/dispatch-review-log-swapped-home" \
    "HOME swapped: aged residue stays (original config not used)"
  assert_file_absent "$swapped_home/.local/state/autopilot/tmp-prune.log" \
    "HOME swapped: no log created under new HOME"
  assert_file_absent "$orig_home/.local/state/autopilot/tmp-prune.log" \
    "HOME swapped: no log created under original HOME"
}
test_missing_config_and_swapped_home_no_log

# --- t1: aged file matching pattern deleted when explicitly enabled -----------
test_aged_deleted_fresh_kept() {
  mk_aged "$PRUNE_TMP/dispatch-review-log-old"
  : > "$PRUNE_TMP/dispatch-review-log-new"
  prune_call "$CALL_HOME" "$PRUNE_TMP" 3 'dispatch-review-log-*' AUTOPILOT_RESIDUE_TMP_PRUNE=1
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
  prune_call "$CALL_HOME" "$PRUNE_TMP" 3 'pi-rpc-session-*' AUTOPILOT_RESIDUE_TMP_PRUNE=1
  assert_file_absent "$PRUNE_TMP/pi-rpc-session-old" "aged session dir pruned"
}
test_aged_dir_removed

# --- t2b: enabled + writable log: deletes and appends one line to private log --
test_config_true_deletes_and_logs() {
  local cfg_home="$TEST_TMP/config-on-home"
  local log="$cfg_home/.local/state/autopilot/tmp-prune.log"
  mkdir -p "$cfg_home/.autopilot"
  printf '{"residue":{"tmp_prune":true}}\n' > "$cfg_home/.autopilot/config.json"
  mk_aged "$PRUNE_TMP/dispatch-review-log-config-on"
  prune_call "$cfg_home" "$PRUNE_TMP" 3 'dispatch-review-log-*'
  assert_exit_code $? 0 "config true: prune returns 0"
  assert_file_absent "$PRUNE_TMP/dispatch-review-log-config-on" \
    "config true: aged residue pruned"
  assert_file_exists "$log" "config true: receipt written to private state log"
  assert_eq "$(stat -c %a "$cfg_home/.local/state/autopilot")" "700" \
    "config true: log directory created with umask 077"
  assert_eq "$(stat -c %a "$log")" "600" \
    "config true: log file created with umask 077"
  assert_eq "$(wc -l < "$log" | tr -d ' ')" "1" \
    "config true: log has exactly one receipt line"
  assert_contains "$(cat "$log" 2>/dev/null)" 'dispatch-review-log-config-on' \
    "config true: log receipt names the deleted item"
  mk_aged "$PRUNE_TMP/dispatch-review-log-config-on-2"
  prune_call "$cfg_home" "$PRUNE_TMP" 3 'dispatch-review-log-*'
  assert_eq "$(wc -l < "$log" | tr -d ' ')" "2" \
    "config true: another deletion adds exactly one log line"
}
test_config_true_deletes_and_logs

# --- t2d: ORPHAN_LOG is ignored; XDG_STATE_HOME private log is used ----------
test_log_defaults_to_orphan_state_dir() {
  local cfg_home="$TEST_TMP/config-on-statedir-home"
  local state="$TEST_TMP/xdg-state"
  local legacy="$TEST_TMP/legacy-orphan.log"
  local orphan_state="$TEST_TMP/legacy-orphan-state"
  mkdir -p "$cfg_home/.autopilot"
  printf '{"residue":{"tmp_prune":true}}\n' > "$cfg_home/.autopilot/config.json"
  mk_aged "$PRUNE_TMP/dispatch-review-log-statedir"
  prune_call "$cfg_home" "$PRUNE_TMP" 3 'dispatch-review-log-*' \
    ORPHAN_LOG="$legacy" AUTOPILOT_ORPHAN_STATE_DIR="$orphan_state" XDG_STATE_HOME="$state"
  assert_exit_code $? 0 "xdg state log: prune returns 0"
  assert_file_exists "$state/autopilot/tmp-prune.log" \
    "xdg state log: receipt lands in XDG_STATE_HOME/autopilot/tmp-prune.log"
  assert_contains "$(cat "$state/autopilot/tmp-prune.log" 2>/dev/null)" \
    'dispatch-review-log-statedir' "xdg state log: receipt names the deleted item"
  assert_file_absent "$legacy" "xdg state log: ORPHAN_LOG is not written"
  assert_file_absent "$orphan_state/autopilot-orphan-worktrees.log" \
    "xdg state log: legacy orphan state log is not written"
}
test_log_defaults_to_orphan_state_dir

# --- t2e: log dir unwritable / log symlink / non-regular: no delete, rc 0 -----
test_log_preflight_refuses_bad_targets() {
  local err1="$TEST_TMP/log-unwritable.err"
  local home1="$TEST_TMP/log-unwritable-home"
  mkdir -p "$home1/.autopilot" "$home1/.local/state/autopilot"
  printf '{"residue":{"tmp_prune":true}}\n' > "$home1/.autopilot/config.json"
  chmod 500 "$home1/.local/state/autopilot"
  mk_aged "$PRUNE_TMP/dispatch-review-log-unwritable-dir"
  prune_call "$home1" "$PRUNE_TMP" 3 'dispatch-review-log-*' 2>"$err1"
  assert_exit_code $? 0 "unwritable log dir: prune returns 0"
  assert_file_exists "$PRUNE_TMP/dispatch-review-log-unwritable-dir" \
    "unwritable log dir: nothing deleted"
  assert_contains "$(cat "$err1" 2>/dev/null)" 'not writable' \
    "unwritable log dir: one stderr reason line"
  chmod 700 "$home1/.local/state/autopilot"

  local err2="$TEST_TMP/log-symlink.err"
  local home2="$TEST_TMP/log-symlink-home"
  local victim="$TEST_TMP/log-symlink-victim"
  mkdir -p "$home2/.autopilot" "$home2/.local/state/autopilot"
  printf '{"residue":{"tmp_prune":true}}\n' > "$home2/.autopilot/config.json"
  : > "$victim"
  ln -s "$victim" "$home2/.local/state/autopilot/tmp-prune.log"
  mk_aged "$PRUNE_TMP/dispatch-review-log-log-symlink"
  prune_call "$home2" "$PRUNE_TMP" 3 'dispatch-review-log-*' 2>"$err2"
  assert_exit_code $? 0 "symlink log file: prune returns 0"
  assert_file_exists "$PRUNE_TMP/dispatch-review-log-log-symlink" \
    "symlink log file: nothing deleted"
  assert_eq "$(cat "$victim")" "" "symlink log file: target not written"
  assert_contains "$(cat "$err2" 2>/dev/null)" 'refusing log file' \
    "symlink log file: one stderr reason line"

  local err3="$TEST_TMP/log-dir-symlink.err"
  local home3="$TEST_TMP/log-dir-symlink-home"
  local target3="$TEST_TMP/log-dir-symlink-target"
  mkdir -p "$home3/.autopilot" "$home3/.local/state" "$target3"
  printf '{"residue":{"tmp_prune":true}}\n' > "$home3/.autopilot/config.json"
  ln -s "$target3" "$home3/.local/state/autopilot"
  mk_aged "$PRUNE_TMP/dispatch-review-log-dir-symlink"
  prune_call "$home3" "$PRUNE_TMP" 3 'dispatch-review-log-*' 2>"$err3"
  assert_exit_code $? 0 "symlink log dir: prune returns 0"
  assert_file_exists "$PRUNE_TMP/dispatch-review-log-dir-symlink" \
    "symlink log dir: nothing deleted"
  assert_file_absent "$target3/tmp-prune.log" \
    "symlink log dir: target log not created"
  assert_contains "$(cat "$err3" 2>/dev/null)" 'refusing log dir' \
    "symlink log dir: one stderr reason line"

  local err4="$TEST_TMP/log-not-regular.err"
  local home4="$TEST_TMP/log-not-regular-home"
  mkdir -p "$home4/.autopilot" "$home4/.local/state/autopilot/tmp-prune.log"
  printf '{"residue":{"tmp_prune":true}}\n' > "$home4/.autopilot/config.json"
  mk_aged "$PRUNE_TMP/dispatch-review-log-not-regular"
  prune_call "$home4" "$PRUNE_TMP" 3 'dispatch-review-log-*' 2>"$err4"
  assert_exit_code $? 0 "non-regular log: prune returns 0"
  assert_file_exists "$PRUNE_TMP/dispatch-review-log-not-regular" \
    "non-regular log: nothing deleted"
  assert_contains "$(cat "$err4" 2>/dev/null)" 'refusing log file' \
    "non-regular log: one stderr reason line"
}
test_log_preflight_refuses_bad_targets

# --- t2f: log preflight failure does not break dispatch startup --------------
test_log_preflight_failure_does_not_break_dispatch() {
  local home="$TEST_TMP/log-bad-dispatch-home"
  local wire_tmp="$TEST_TMP/log-bad-dispatch-tmp"
  local err="$TEST_TMP/log-bad-dispatch.err"
  local victim="$TEST_TMP/log-bad-dispatch-victim"
  mkdir -p "$home/.autopilot" "$home/.local/state/autopilot" "$wire_tmp" "$wire_tmp/accounts"
  printf '{"residue":{"tmp_prune":true}}\n' > "$home/.autopilot/config.json"
  : > "$victim"
  ln -s "$victim" "$home/.local/state/autopilot/tmp-prune.log"
  mk_aged "$wire_tmp/dispatch-review-log-badlog"
  env -i PATH="$PATH" HOME="$home" TMPDIR="$wire_tmp" AUTOPILOT_ACCOUNTS_DIR="$wire_tmp/accounts" \
    bash "$REPO_ROOT/scripts/dispatch-review.sh" >/dev/null 2>"$err"
  assert_exit_code $? 2 "dispatch still reaches its normal usage exit despite log failure"
  assert_file_exists "$wire_tmp/dispatch-review-log-badlog" \
    "dispatch continues and leaves residue when the log is unusable"
  assert_contains "$(cat "$err" 2>/dev/null)" 'refusing log file' \
    "dispatch stderr carries the prune reason"

  local home2="$TEST_TMP/log-bad-dispatch-home2"
  local wire_tmp2="$TEST_TMP/log-bad-dispatch-tmp2"
  local err2="$TEST_TMP/log-bad-dispatch2.err"
  mkdir -p "$home2/.autopilot" "$home2/.local/state/autopilot" "$wire_tmp2" "$wire_tmp2/accounts"
  printf '{"residue":{"tmp_prune":true}}\n' > "$home2/.autopilot/config.json"
  chmod 500 "$home2/.local/state/autopilot"
  mk_aged "$wire_tmp2/dispatch-review-log-badlog2"
  env -i PATH="$PATH" HOME="$home2" TMPDIR="$wire_tmp2" AUTOPILOT_ACCOUNTS_DIR="$wire_tmp2/accounts" \
    bash "$REPO_ROOT/scripts/dispatch-review.sh" >/dev/null 2>"$err2"
  assert_exit_code $? 2 "dispatch still reaches its normal usage exit with an unwritable log dir"
  assert_file_exists "$wire_tmp2/dispatch-review-log-badlog2" \
    "dispatch continues and leaves residue when the log dir is unwritable"
  assert_contains "$(cat "$err2" 2>/dev/null)" 'not writable' \
    "dispatch stderr carries the unwritable log dir reason"
  chmod 700 "$home2/.local/state/autopilot"
}
test_log_preflight_failure_does_not_break_dispatch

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
  prune_call "$CALL_HOME" "$PRUNE_TMP" 0 'dispatch-author-log-*' AUTOPILOT_RESIDUE_TMP_PRUNE=1
  assert_exit_code $? 0 "days=0 returns 0"
  assert_file_exists "$PRUNE_TMP/dispatch-author-log-old" "days=0 deletes nothing"
}
test_zero_days_noop

# --- t4: garbage days disables (no-op, still exit 0) --------------------------
test_garbage_days_noop() {
  prune_call "$CALL_HOME" "$PRUNE_TMP" banana 'dispatch-author-log-*' AUTOPILOT_RESIDUE_TMP_PRUNE=1
  assert_exit_code $? 0 "garbage days returns 0"
  assert_file_exists "$PRUNE_TMP/dispatch-author-log-old" "garbage days deletes nothing"
}
test_garbage_days_noop

# --- t5: pattern containing a slash is refused (path-traversal guard) ---------
test_slash_pattern_refused() {
  mkdir -p "$PRUNE_TMP/sub"
  mk_aged "$PRUNE_TMP/sub/victim"
  prune_call "$CALL_HOME" "$PRUNE_TMP" 3 'sub/vic*' AUTOPILOT_RESIDUE_TMP_PRUNE=1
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
  prune_call "$CALL_HOME" "$PRUNE_TMP" 3 'hetero-*-log-*' AUTOPILOT_RESIDUE_TMP_PRUNE=1
  assert_file_exists "$PRUNE_TMP/hetero-feat-log-parser-abc123/.autopilot-worktree" \
    "aged MARKED dir survives a colliding pattern"
}
test_marked_worktree_never_pruned

# --- t6: absent TMPDIR is a silent no-op --------------------------------------
test_absent_tmpdir_noop() {
  prune_call "$CALL_HOME" "$PRUNE_TMP/does-not-exist" 3 'dispatch-review-log-*' AUTOPILOT_RESIDUE_TMP_PRUNE=1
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
    'dispatch-review-log-*'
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
    'dispatch-review-log-*'
  assert_file_absent "$PRUNE_TMP/dispatch-review-log-mut-gate" \
    "negative control: removing the tmp_prune judgment removes aged residue (t0 would be red)"
}
test_negative_control_gate_removed

# --- t7: wiring — dispatch-review.sh prunes its own aged residue at startup ---
# Even a usage-error invocation (no args, exit 2) must have pruned first: the
# prune call sits before arg parsing, best-effort.
test_review_wiring() {
  local wire_tmp="$TEST_TMP/wire-review"
  local wire_home="$TEST_TMP/wire-review-home"
  mkdir -p "$wire_tmp" "$wire_home" "$wire_tmp/accounts"
  mk_aged "$wire_tmp/dispatch-review-log-aged"
  : > "$wire_tmp/dispatch-review-log-fresh"
  env -i PATH="$PATH" HOME="$wire_home" XDG_STATE_HOME="$wire_home/state" \
    TMPDIR="$wire_tmp" AUTOPILOT_ACCOUNTS_DIR="$wire_tmp/accounts" AUTOPILOT_RESIDUE_TMP_PRUNE=1 \
    bash "$REPO_ROOT/scripts/dispatch-review.sh" >/dev/null 2>&1
  assert_file_absent "$wire_tmp/dispatch-review-log-aged" "review startup pruned aged log"
  assert_file_exists "$wire_tmp/dispatch-review-log-fresh" "review startup kept fresh log"
  assert_file_exists "$wire_home/state/autopilot/tmp-prune.log" \
    "review startup wrote receipt to private state log"
}
test_review_wiring

# --- t8: wiring — dispatch-hetero.sh prunes hetero logs + pi-rpc sessions -----
test_hetero_wiring() {
  local wire_tmp="$TEST_TMP/wire-hetero"
  local wire_home="$TEST_TMP/wire-hetero-home"
  mkdir -p "$wire_tmp" "$wire_home" "$wire_tmp/accounts"
  mk_aged "$wire_tmp/hetero-feat-x-log-aged"
  mk_aged "$wire_tmp/pi-rpc-session-aged/"
  : > "$wire_tmp/hetero-feat-x-log-fresh"
  env -i PATH="$PATH" HOME="$wire_home" XDG_STATE_HOME="$wire_home/state" \
    TMPDIR="$wire_tmp" AUTOPILOT_ACCOUNTS_DIR="$wire_tmp/accounts" AUTOPILOT_RESIDUE_TMP_PRUNE=1 \
    bash "$REPO_ROOT/scripts/dispatch-hetero.sh" >/dev/null 2>&1
  assert_file_absent "$wire_tmp/hetero-feat-x-log-aged" "hetero startup pruned aged log"
  assert_file_absent "$wire_tmp/pi-rpc-session-aged" "hetero startup pruned aged pi session"
  assert_file_exists "$wire_tmp/hetero-feat-x-log-fresh" "hetero startup kept fresh log"
}
test_hetero_wiring

# --- t9: wiring env kill-switch — AUTOPILOT_TMP_LOG_RETENTION_DAYS=0 ----------
test_wiring_env_disable() {
  local wire_tmp="$TEST_TMP/wire-disable"
  local wire_home="$TEST_TMP/wire-disable-home"
  mkdir -p "$wire_tmp" "$wire_home" "$wire_tmp/accounts"
  mk_aged "$wire_tmp/dispatch-author-log-aged"
  env -i PATH="$PATH" HOME="$wire_home" XDG_STATE_HOME="$wire_home/state" \
    TMPDIR="$wire_tmp" AUTOPILOT_ACCOUNTS_DIR="$wire_tmp/accounts" AUTOPILOT_RESIDUE_TMP_PRUNE=1 AUTOPILOT_TMP_LOG_RETENTION_DAYS=0 \
    bash "$REPO_ROOT/scripts/dispatch-author.sh" >/dev/null 2>&1
  assert_file_exists "$wire_tmp/dispatch-author-log-aged" "retention=0 disables startup prune"
}
test_wiring_env_disable

# --- t10: wiring — dispatch-explore.sh prunes its own aged residue ------------
test_explore_wiring() {
  local wire_tmp="$TEST_TMP/wire-explore"
  local wire_home="$TEST_TMP/wire-explore-home"
  mkdir -p "$wire_tmp" "$wire_home"
  mk_aged "$wire_tmp/dispatch-explore-log-aged"
  env -i PATH="$PATH" HOME="$wire_home" XDG_STATE_HOME="$wire_home/state" \
    TMPDIR="$wire_tmp" AUTOPILOT_RESIDUE_TMP_PRUNE=1 \
    bash "$REPO_ROOT/scripts/dispatch-explore.sh" >/dev/null 2>&1
  assert_file_absent "$wire_tmp/dispatch-explore-log-aged" "explore startup pruned aged log"
}
test_explore_wiring

# --- t11: wiring default off — dispatch startup keeps aged residue ------------
test_wiring_default_off_keeps() {
  local wire_tmp="$TEST_TMP/wire-default-off"
  local empty_home="$TEST_TMP/empty-home"
  mkdir -p "$wire_tmp" "$empty_home" "$wire_tmp/accounts"
  mk_aged "$wire_tmp/dispatch-review-log-aged"
  env -i PATH="$PATH" HOME="$empty_home" TMPDIR="$wire_tmp" AUTOPILOT_ACCOUNTS_DIR="$wire_tmp/accounts" \
    bash "$REPO_ROOT/scripts/dispatch-review.sh" >/dev/null 2>&1
  assert_file_exists "$wire_tmp/dispatch-review-log-aged" \
    "dispatch startup keeps aged residue by default"
  assert_file_absent "$empty_home/.local/state/autopilot/tmp-prune.log" \
    "dispatch startup creates no log by default"
}
test_wiring_default_off_keeps

# Stub node wrapper for receipt-descriptor / parse-failure tests; delegates to real node.
STUB_NODE_DIR="$TEST_TMP/node-stub"
REAL_NODE="$(command -v node)"
mkdir -p "$STUB_NODE_DIR"
cat > "$STUB_NODE_DIR/node" <<'SH'
#!/usr/bin/env bash
if [ "${STUB_NODE_FAIL_PARSER:-0}" = 1 ] && [ "${1:-}" = "-e" ]; then
  exit 7
fi
if [ "${STUB_NODE_BAD_RECEIPT:-0}" = 1 ] && [ "${2:-}" = "prune" ]; then
  "$REAL_NODE" "$@" >/dev/null
  rc=$?
  if [ -n "${STUB_NODE_SWAP_LOG:-}" ]; then
    rm -f -- "$STUB_NODE_SWAP_LOG"
    ln -s /dev/null "$STUB_NODE_SWAP_LOG"
  fi
  printf 'not-a-json-receipt\n'
  exit $rc
fi
"$REAL_NODE" "$@"
rc=$?
if [ -n "${STUB_NODE_SWAP_LOG:-}" ] && [ "${2:-}" = "prune" ]; then
  rm -f -- "$STUB_NODE_SWAP_LOG"
  ln -s /dev/null "$STUB_NODE_SWAP_LOG"
fi
exit $rc
SH
chmod +x "$STUB_NODE_DIR/node"

# --- t12: log path swapped to /dev/null symlink mid-prune: receipt -> stderr ---
test_log_swapped_mid_prune_prints_receipt_stderr() {
  local home="$TEST_TMP/swap-home" tmp="$TEST_TMP/swap-tmp"
  local log="$home/.local/state/autopilot/tmp-prune.log"
  local err="$TEST_TMP/swap.err" out="$TEST_TMP/swap.out"
  mkdir -p "$home/.autopilot" "$tmp"
  printf '{"residue":{"tmp_prune":true}}\n' > "$home/.autopilot/config.json"
  mk_aged "$tmp/dispatch-review-log-swap"
  prune_call "$home" "$tmp" 3 'dispatch-review-log-*' \
    PATH="$STUB_NODE_DIR:$PATH" REAL_NODE="$REAL_NODE" \
    STUB_NODE_SWAP_LOG="$log" AUTOPILOT_RESIDUE_TMP_PRUNE=1 >"$out" 2>"$err"
  assert_exit_code $? 0 "swapped log: prune returns 0"
  assert_file_absent "$tmp/dispatch-review-log-swap" "swapped log: residue still pruned"
  assert_contains "$(cat "$err" 2>/dev/null)" 'prune-tmp-residue:' \
    "swapped log: stderr carries the receipt line"
  assert_contains "$(cat "$err" 2>/dev/null)" 'dispatch-review-log-swap' \
    "swapped log: stderr receipt names the deleted item"
  assert_eq "$(cat "$out" 2>/dev/null)" "" "swapped log: stdout stays empty"

  local home2="$TEST_TMP/swap-control-home" tmp2="$TEST_TMP/swap-control-tmp"
  local log2="$home2/.local/state/autopilot/tmp-prune.log"
  local err2="$TEST_TMP/swap-control.err"
  mkdir -p "$home2/.autopilot" "$tmp2"
  printf '{"residue":{"tmp_prune":true}}\n' > "$home2/.autopilot/config.json"
  mk_aged "$tmp2/dispatch-review-log-swap-control"
  prune_call "$home2" "$tmp2" 3 'dispatch-review-log-*' \
    PATH="$STUB_NODE_DIR:$PATH" REAL_NODE="$REAL_NODE" \
    AUTOPILOT_RESIDUE_TMP_PRUNE=1 >/dev/null 2>"$err2"
  assert_eq "$(cat "$err2" 2>/dev/null)" "" \
    "negative control (no swap): no stderr receipt"
  assert_contains "$(cat "$log2" 2>/dev/null)" 'dispatch-review-log-swap-control' \
    "negative control (no swap): receipt lands in the log"
}
test_log_swapped_mid_prune_prints_receipt_stderr

# --- t13: parser node failure prints raw receipt to stderr --------------------
test_parser_failure_prints_raw_receipt_stderr() {
  local home="$TEST_TMP/parsefail-home" tmp="$TEST_TMP/parsefail-tmp"
  local log="$home/.local/state/autopilot/tmp-prune.log"
  local err="$TEST_TMP/parsefail.err"
  mkdir -p "$home/.autopilot" "$tmp"
  printf '{"residue":{"tmp_prune":true}}\n' > "$home/.autopilot/config.json"
  mk_aged "$tmp/dispatch-review-log-parsefail"
  prune_call "$home" "$tmp" 3 'dispatch-review-log-*' \
    PATH="$STUB_NODE_DIR:$PATH" REAL_NODE="$REAL_NODE" \
    STUB_NODE_FAIL_PARSER=1 AUTOPILOT_RESIDUE_TMP_PRUNE=1 >/dev/null 2>"$err"
  assert_exit_code $? 0 "parser failure: prune returns 0"
  assert_file_absent "$tmp/dispatch-review-log-parsefail" \
    "parser failure: deletion still happened"
  assert_contains "$(cat "$err" 2>/dev/null)" '"deleted"' \
    "parser failure: raw receipt printed to stderr"
  assert_contains "$(cat "$err" 2>/dev/null)" 'dispatch-review-log-parsefail' \
    "parser failure: stderr receipt names the deleted item"
  assert_not_contains "$(cat "$log" 2>/dev/null)" 'dispatch-review-log-parsefail' \
    "parser failure: no receipt line written to the log"

  local home2="$TEST_TMP/parsec-control-home" tmp2="$TEST_TMP/parsec-control-tmp"
  local log2="$home2/.local/state/autopilot/tmp-prune.log"
  local err2="$TEST_TMP/parsec-control.err"
  mkdir -p "$home2/.autopilot" "$tmp2"
  printf '{"residue":{"tmp_prune":true}}\n' > "$home2/.autopilot/config.json"
  mk_aged "$tmp2/dispatch-review-log-parse-control"
  prune_call "$home2" "$tmp2" 3 'dispatch-review-log-*' \
    PATH="$STUB_NODE_DIR:$PATH" REAL_NODE="$REAL_NODE" \
    AUTOPILOT_RESIDUE_TMP_PRUNE=1 >/dev/null 2>"$err2"
  assert_eq "$(cat "$err2" 2>/dev/null)" "" \
    "negative control (parser ok): no stderr receipt"
  assert_contains "$(cat "$log2" 2>/dev/null)" 'dispatch-review-log-parse-control' \
    "negative control (parser ok): receipt written to the log"
}
test_parser_failure_prints_raw_receipt_stderr

# --- t13a: parser failure does not stop a caller using errexit ----------------
test_parser_failure_under_errexit() {
  local home="$TEST_TMP/parse-errexit-home" tmp="$TEST_TMP/parse-errexit-tmp"
  local err="$TEST_TMP/parse-errexit.err" out="$TEST_TMP/parse-errexit.out"
  mkdir -p "$home" "$tmp"
  mk_aged "$tmp/dispatch-review-log-parse-errexit"
  env -i PATH="$STUB_NODE_DIR:$PATH" REAL_NODE="$REAL_NODE" HOME="$home" TMPDIR="$tmp" \
    STUB_NODE_FAIL_PARSER=1 AUTOPILOT_RESIDUE_TMP_PRUNE=1 \
    bash -e -c '. "$1"; prune_tmp_residue 3 "dispatch-review-log-*"; printf "continued\n"' _ "$LIB" >"$out" 2>"$err"
  assert_exit_code $? 0 "errexit parser failure: caller returns 0"
  assert_contains "$(cat "$err")" '"deleted"' "errexit parser failure: raw receipt on stderr"
  assert_contains "$(cat "$err")" 'dispatch-review-log-parse-errexit' "errexit parser failure: receipt names deleted item"
  assert_eq "$(cat "$out")" "continued" "errexit parser failure: caller continues"
}
test_parser_failure_under_errexit

# --- t13b: unreadable receipt prints raw receipt to stderr --------------------
test_unreadable_receipt_prints_raw_stderr() {
  local home="$TEST_TMP/badreceipt-home" tmp="$TEST_TMP/badreceipt-tmp"
  local log="$home/.local/state/autopilot/tmp-prune.log"
  local err="$TEST_TMP/badreceipt.err"
  mkdir -p "$home/.autopilot" "$tmp"
  printf '{"residue":{"tmp_prune":true}}\n' > "$home/.autopilot/config.json"
  mk_aged "$tmp/dispatch-review-log-badreceipt"
  prune_call "$home" "$tmp" 3 'dispatch-review-log-*' \
    PATH="$STUB_NODE_DIR:$PATH" REAL_NODE="$REAL_NODE" \
    STUB_NODE_BAD_RECEIPT=1 AUTOPILOT_RESIDUE_TMP_PRUNE=1 >/dev/null 2>"$err"
  assert_exit_code $? 0 "unreadable receipt: prune returns 0"
  assert_file_absent "$tmp/dispatch-review-log-badreceipt" \
    "unreadable receipt: deletion still happened"
  assert_contains "$(cat "$err" 2>/dev/null)" 'not-a-json-receipt' \
    "unreadable receipt: raw receipt printed to stderr"
  assert_not_contains "$(cat "$log" 2>/dev/null)" 'not-a-json-receipt' \
    "unreadable receipt: raw receipt not written to the log"

  local home2="$TEST_TMP/badreceipt-control-home" tmp2="$TEST_TMP/badreceipt-control-tmp"
  local log2="$home2/.local/state/autopilot/tmp-prune.log"
  local err2="$TEST_TMP/badreceipt-control.err"
  mkdir -p "$home2/.autopilot" "$tmp2"
  printf '{"residue":{"tmp_prune":true}}\n' > "$home2/.autopilot/config.json"
  mk_aged "$tmp2/dispatch-review-log-badreceipt-control"
  prune_call "$home2" "$tmp2" 3 'dispatch-review-log-*' \
    PATH="$STUB_NODE_DIR:$PATH" REAL_NODE="$REAL_NODE" \
    AUTOPILOT_RESIDUE_TMP_PRUNE=1 >/dev/null 2>"$err2"
  assert_eq "$(cat "$err2" 2>/dev/null)" "" \
    "negative control (valid receipt): no stderr receipt"
  assert_contains "$(cat "$log2" 2>/dev/null)" 'dispatch-review-log-badreceipt-control' \
    "negative control (valid receipt): receipt written to the log"
}
test_unreadable_receipt_prints_raw_stderr

# --- t14: nothing deleted is silent in stdout/stderr/log ----------------------
test_nothing_deleted_is_silent() {
  local home="$TEST_TMP/silent-home" tmp="$TEST_TMP/silent-tmp"
  local log="$home/.local/state/autopilot/tmp-prune.log"
  local out="$TEST_TMP/silent.out" err="$TEST_TMP/silent.err"
  mkdir -p "$home/.autopilot" "$tmp"
  printf '{"residue":{"tmp_prune":true}}\n' > "$home/.autopilot/config.json"
  : > "$tmp/dispatch-review-log-fresh-only"
  prune_call "$home" "$tmp" 3 'dispatch-review-log-*' \
    AUTOPILOT_RESIDUE_TMP_PRUNE=1 >"$out" 2>"$err"
  assert_exit_code $? 0 "nothing deleted: prune returns 0"
  assert_file_exists "$tmp/dispatch-review-log-fresh-only" "nothing deleted: fresh residue kept"
  assert_eq "$(cat "$out" 2>/dev/null)" "" "nothing deleted: stdout empty"
  assert_eq "$(cat "$err" 2>/dev/null)" "" "nothing deleted: stderr empty"
  assert_eq "$(cat "$log" 2>/dev/null)" "" "nothing deleted: log empty"

  local home2="$TEST_TMP/silent-control-home" tmp2="$TEST_TMP/silent-control-tmp"
  local log2="$home2/.local/state/autopilot/tmp-prune.log"
  local out2="$TEST_TMP/silent-control.out" err2="$TEST_TMP/silent-control.err"
  mkdir -p "$home2/.autopilot" "$tmp2"
  printf '{"residue":{"tmp_prune":true}}\n' > "$home2/.autopilot/config.json"
  mk_aged "$tmp2/dispatch-review-log-silent-control"
  prune_call "$home2" "$tmp2" 3 'dispatch-review-log-*' \
    AUTOPILOT_RESIDUE_TMP_PRUNE=1 >"$out2" 2>"$err2"
  assert_eq "$(cat "$out2" 2>/dev/null)" "" "negative control (deleted): stdout empty"
  assert_eq "$(cat "$err2" 2>/dev/null)" "" "negative control (deleted): stderr empty"
  assert_contains "$(cat "$log2" 2>/dev/null)" 'dispatch-review-log-silent-control' \
    "negative control (deleted): receipt written to the log"
}
test_nothing_deleted_is_silent

finalize_test
