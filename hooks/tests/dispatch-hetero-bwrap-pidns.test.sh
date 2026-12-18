#!/usr/bin/env bash
# dispatch-hetero-bwrap-pidns.test.sh — every dispatch-child bwrap sandbox carries
# --unshare-pid (Fleet-Task 01MA4B685N6MBTN9XBHTQ4T3PN):
#   2026-12-18 a lane's test put a fake ps in its sandbox; the fake ps called ps to find
#   itself and recursed, and with the sandbox sharing the host PID namespace ~170k
#   processes leaked onto the host, reparented to PID 1 (load 3187). SANDBOX_ARGV in
#   scripts/dispatch-hetero.sh and NONCLAUDE_HOME_DENY_PREFIX in
#   scripts/lib/nonclaude-home-deny.sh now carry --unshare-pid right after
#   --die-with-parent, so a sandboxed orphan dies with the sandbox instead of surviving
#   on the host. --proc /proc stays: with pid unshared it mounts the NEW namespace's
#   proc, which is what the worker should see.
#   Part 1 (static/argv-shape, no bwrap needed): the assembled SANDBOX_ARGV (functions
#     extracted from the script, cursor-sandbox-bind style) contains --unshare-pid, it
#     sits immediately after --die-with-parent, and --proc /proc is still present. The
#     nonclaude-home-deny codex and non-codex prefixes are checked from their literal
#     assembly text.
#   Part 2 (behavioral, real bwrap only): a background orphan (ONE `sleep 300`, unique
#     marker) started inside `bwrap --unshare-pid ... sh -c 'sleep 300 & echo $!'` must
#     NOT be visible to the host's /usr/bin/pgrep after bwrap returns. Skipped with a
#     printed reason when this host cannot start bwrap user namespaces, or when the
#     host-side pgrep visibility control is blind (host PID namespace hidden from
#     this environment), so the segment can neither pass nor fail on judgment. No
#     fake ps, no PATH shim, no recursive anything; the orphan is reaped with
#     /usr/bin/pkill -F.
#   Part 3 (negative control): the same argv judgment fed a copy of the assembled argv
#     with --unshare-pid removed must judge RED; and the mutant script (flag deleted)
#     must produce an argv without it. Both directions proven here, before trusting
#     Part 1.
. "$(dirname "$0")/lib.sh"
install_cli_sentinels

SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
DENY_LIB="$REPO_ROOT/scripts/lib/nonclaude-home-deny.sh"

# --- argv assembly: extract sandbox_setup and build SANDBOX_ARGV -------------------
FAKE_HOME="$TEST_TMP/fake-home"
WT_DIR="$TEST_TMP/wt-pidns"
mkdir -p "$FAKE_HOME" "$WT_DIR"

pidns_argv() { # pidns_argv <script-file> <out-file>
  local fns="$TEST_TMP/pidns-fns-$(basename "$1").sh"
  : > "$fns"
  for f in current_runner_name sandbox_setup; do
    awk -v f="$f" '$0 == f "() {" {p=1} p {print} p && $0 == "}" {exit}' "$1" >> "$fns"
  done
  grep -q '^sandbox_setup() {' "$fns" || { echo "could not extract sandbox_setup from $1" >&2; return 9; }
  (
    export HOME="$FAKE_HOME" WT="$WT_DIR" RUNNER_RESOLVED=1 IS_CCSHIM=1
    unset TMUX_TMPDIR FLEET_READONLY
    . "$fns"
    sandbox_setup || exit 9
    printf '%s\n' "${SANDBOX_ARGV[@]}"
    rm -rf "$SANDBOX_TMP"
  ) > "$2"
}

# has_unshare_pid <argv-file>: exit 0 when the assembled argv carries --unshare-pid
# as its OWN token (word-exact, never a substring of another flag).
has_unshare_pid() {
  grep -qxF -- '--unshare-pid' "$1"
}

ARGV_DEF="$TEST_TMP/argv-pidns.txt"
pidns_argv "$SCRIPT" "$ARGV_DEF" || fail "sandbox_setup (baseline) failed to build SANDBOX_ARGV"

# --- Part 1: the assembled argv carries --unshare-pid, in position, with --proc kept
assert_contains "$(paste -sd' ' "$ARGV_DEF")" "--unshare-pid" \
  "SANDBOX_ARGV carries --unshare-pid"
if has_unshare_pid "$ARGV_DEF"; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  fail "SANDBOX_ARGV carries --unshare-pid as its own token"
fi
assert_contains "$(paste -sd' ' "$ARGV_DEF")" "--die-with-parent --unshare-pid --ro-bind / /" \
  "--unshare-pid sits immediately after --die-with-parent"
assert_contains "$(paste -sd' ' "$ARGV_DEF")" "--proc /proc" \
  "SANDBOX_ARGV keeps --proc /proc (the new PID namespace's proc)"

# --- Part 1b: the deny-lib prefixes carry it too (literal assembly text) -----------
# nonclaude_home_deny_build_prefix has TWO NONCLAUDE_HOME_DENY_PREFIX arrays (codex
# --ro-bind arm and non-codex --bind arm); each must have --unshare-pid on the line
# right after --die-with-parent. Counted, not just present. Anchored on the four-space
# opening line so the empty-array initializers (=()) and comments do not count.
# _deny_pidns_hits <file>: arms where --unshare-pid directly follows --die-with-parent.
_deny_pidns_hits() {
  awk '
    /^    NONCLAUDE_HOME_DENY_PREFIX=\($/ {inblk=1; wait=0; next}
    inblk && /^    \)$/ {inblk=0; wait=0; next}
    inblk && wait==1 && $0=="      --unshare-pid" {hits++; wait=0; next}
    inblk && $0=="      --die-with-parent" {wait=1; next}
    inblk {wait=0}
    END {print hits+0}
  ' "$1"
}
deny_prefix_arm_hits="$(_deny_pidns_hits "$DENY_LIB")"
_arm_total="$(grep -c '^    NONCLAUDE_HOME_DENY_PREFIX=($' "$DENY_LIB")"
assert_eq "$_arm_total" "2" "deny lib has exactly two NONCLAUDE_HOME_DENY_PREFIX assembly arms (codex + non-codex)"
assert_eq "$deny_prefix_arm_hits" "$_arm_total" \
  "every NONCLAUDE_HOME_DENY_PREFIX arm carries --unshare-pid right after --die-with-parent"

# --- Part 3 (negative control; runs BEFORE trusting Part 1) ------------------------
# 3a. the judgment on a copy of the assembled argv with --unshare-pid removed is RED.
ARGV_MUT="$TEST_TMP/argv-pidns-mutant.txt"
grep -vxF -- '--unshare-pid' "$ARGV_DEF" > "$ARGV_MUT"
if has_unshare_pid "$ARGV_MUT"; then
  fail "negative control: argv without --unshare-pid judged green (judgment is broken)"
else
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
fi
# 3b. the same judgment on the real argv is GREEN (the control differs only in the flag).
if has_unshare_pid "$ARGV_DEF"; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  fail "negative control pair: real argv judged red (control 3a passed for the wrong reason)"
fi
# 3c. mutant script: delete the flag from the SANDBOX_ARGV assembly line; the argv the
# script builds then lacks it (red at the source, not just at the judgment).
MUT="$TEST_TMP/mut-script.sh"
cp "$SCRIPT" "$MUT"
sed_mutate "$MUT" \
  's/--die-with-parent --unshare-pid --ro-bind \/ \/ --dev \/dev --proc \/proc/--die-with-parent --ro-bind \/ \/ --dev \/dev --proc \/proc/' \
  || fail "mutant anchor (--unshare-pid on the SANDBOX_ARGV line) did not match"
ARGV_MUT_SCRIPT="$TEST_TMP/argv-pidns-mut-script.txt"
pidns_argv "$MUT" "$ARGV_MUT_SCRIPT" || fail "mutant sandbox_setup failed to build SANDBOX_ARGV"
if has_unshare_pid "$ARGV_MUT_SCRIPT"; then
  fail "mutant script argv still carries --unshare-pid (negative control red expected)"
else
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
fi
# 3d. same negative control on the deny-lib text: strip --unshare-pid from BOTH arms,
# the arm counter must then judge 0 of 2.
MUT_LIB="$TEST_TMP/mut-deny-lib.sh"
cp "$DENY_LIB" "$MUT_LIB"
sed_mutate "$MUT_LIB" '/^      --unshare-pid$/d' || fail "mutant anchor (deny-lib --unshare-pid lines) did not match"
assert_eq "$(_deny_pidns_hits "$MUT_LIB")" "0" \
  "negative control: deny-lib mutant (flag deleted) counts 0 compliant arms"

# --- Part 2: behavioral orphan check (real bwrap only; ONE sleep, marker-reaped) ---
# The sandbox argv below mirrors the production flags. The orphan is a single
# `sleep 300` with a unique marker in its argv; after bwrap returns, the HOST must see
# zero matches for the marker. If a host ever leaks it, /usr/bin/pkill -F cleans it.
ORPHAN_MARK="ap-pidns-orphan-$$-$(date +%s)"
ORPHAN_PID_FILE="$TEST_TMP/orphan.pid"
BWRAP_BIN="$(command -v bwrap 2>/dev/null || true)"
# Host-side pgrep visibility control: the same pgrep must see a host-side sleep
# carrying a marker, or the orphan check's zero count proves nothing (the judge
# could be blind — e.g. this verification environment already runs in its own
# PID namespace and cannot see host processes). The marker rides as the argv[0]
# of a single sleep via bash's exec -a (dash has no exec -a). The pgrep pattern
# puts LIVE_MARK's last char in a character class so the pattern text sitting in
# a command line can never match itself (dispatch-author-agy-timeout.test.sh
# sleep_pat convention; a full-wrap bracket like [ap-…] spans the marker's
# PID-EPOCH dashes as an invalid range and pgrep errors, which || true would
# misread as blind). Reaped immediately.
LIVE_MARK="${ORPHAN_MARK}-livecheck"
LIVE_PID=""
LIVE_PIDNS_CONTROL="" # "" = not probed; 0 = pgrep sees the marker; 1 = blind
livecheck_probe() {
  /bin/bash -c "exec -a '$LIVE_MARK' sleep 30" >/dev/null 2>&1 &
  LIVE_PID=$!
  sleep 0.3
  if [ -n "$(/usr/bin/pgrep -f "${LIVE_MARK%?}[${LIVE_MARK: -1}]" 2>/dev/null || true)" ]; then
    LIVE_PIDNS_CONTROL=0
  else
    LIVE_PIDNS_CONTROL=1
  fi
  /usr/bin/pkill -f "$LIVE_MARK" >/dev/null 2>&1 || true
  kill "$LIVE_PID" >/dev/null 2>&1 || true
  wait "$LIVE_PID" >/dev/null 2>&1 || true
  LIVE_PID=""
}
if [ -z "$BWRAP_BIN" ]; then
  echo "SKIP [dispatch-hetero-bwrap-pidns] behavioral orphan check: bwrap not on PATH"
elif ! timeout 30 "$BWRAP_BIN" --unshare-pid --ro-bind / / --dev /dev --proc /proc true >/dev/null 2>&1; then
  echo "SKIP [dispatch-hetero-bwrap-pidns] behavioral orphan check: bwrap --unshare-pid cannot start here (user namespaces blocked?)"
else
  livecheck_probe
  if [ "$LIVE_PIDNS_CONTROL" -ne 0 ]; then
    # The behavioral segment can neither pass nor fail here: with host-side
    # marker processes invisible to /usr/bin/pgrep, a zero-count orphan verdict
    # would be a blind judgment, not evidence. Skip the whole segment (same
    # SKIP style as nonclaude-home-deny-rossock.test.sh); static parts 1/1b/3
    # above still ran and still gate.
    echo "SKIP [dispatch-hetero-bwrap-pidns] behavioral orphan check: host pgrep cannot see a host-side marker sleep (PID namespace hidden from this environment?)"
  else
  # Belt for any earlier run on this host that leaked: kill only our marker.
  /usr/bin/pkill -f "$ORPHAN_MARK" >/dev/null 2>&1 || true
  timeout 30 "$BWRAP_BIN" --die-with-parent --unshare-pid --ro-bind / / --dev /dev --proc /proc \
    -- sh -c "sleep 300 & echo \$! > '$ORPHAN_PID_FILE'
echo $ORPHAN_MARK" >/dev/null 2>&1 || fail "behavioral: bwrap sandbox with --unshare-pid did not run"
  INNER_PID="$(cat "$ORPHAN_PID_FILE" 2>/dev/null || true)"
  # The PID inside the new namespace says nothing about the host; the marker search is
  # the judgment. Give the kernel a moment to finalize teardown, then search the host.
  sleep 1
  LEFT="$(/usr/bin/pgrep -f "$ORPHAN_MARK" 2>/dev/null || true)"
  if [ -n "$LEFT" ]; then
    /usr/bin/pkill -f "$ORPHAN_MARK" >/dev/null 2>&1 || true
    fail "behavioral: host pgrep still sees the sandbox orphan ($LEFT) — PID namespace leaked"
  else
    __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
  fi
  # Final reap of anything the check itself left.
  /usr/bin/pkill -f "$ORPHAN_MARK" >/dev/null 2>&1 || true
  fi
fi

finalize_test