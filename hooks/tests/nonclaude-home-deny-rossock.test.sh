#!/usr/bin/env bash
# isolation-exempt: 需要真的 bwrap，隔離裡不能再開一層
# nonclaude-home-deny-rossock.test.sh — FLEET_READ_ONLY_SOCKET single-file bind
# in the codex path of nonclaude_home_deny_build_prefix.
#
# The codex prefix replaces /run/user with an empty tmpfs, so a dispatcher
# fleet read-only entry socket living under /run/user is invisible inside the
# sandbox ("courier socket not found"). The fix binds EXACTLY the one file
# named by FLEET_READ_ONLY_SOCKET read-only, placed AFTER --tmpfs /run/user,
# and only when the variable is set AND names an existing socket file.
#
#   (a) var -> existing socket: prefix carries --ro-bind <sock> <sock>,
#       exactly once, at a position after the --tmpfs /run/user line.
#   (b) var unset / missing path / regular file: no such --ro-bind, and no
#       line of the prefix mentions the path at all (prefix = pre-fix baseline).
#   (c) never --bind /run/user (writable full-dir bind), never a mount of the
#       general courier socket (FLEET_COURIER_SOCKET), even when that variable
#       points at an existing socket; --tmpfs /run/user itself stays in place.
#   (d) FLEET_READ_ONLY_SOCKET IS the general courier socket (same file via
#       FLEET_COURIER_SOCKET, a symlink of it, or the fleet default path
#       $XDG_STATE_HOME/fleet/courier.sock with the var unset): refused — no
#       --ro-bind for it, exactly one stderr line names the refusal reason.
#   (e) the general socket resolves to exactly ONE file per fleet priority
#       (FLEET_COURIER_SOCKET when set, else the first existing default-path
#       socket): a different read-only socket B at the default path is
#       mounted when FLEET_COURIER_SOCKET names socket A; and the refusal
#       message stays on ONE line for a socket path containing a newline
#       (printf %q).
#
# The argument-construction cases run wherever the library can be sourced
# (they seed the same prepared-state globals nonclaude_home_deny_prepare sets,
# so no bwrap namespace is needed). The end-to-end reverse probe (socket
# reachable from inside the sandbox, host /run/user canary still masked,
# bind mounted ro) runs only where bwrap can create namespaces, else SKIP.
# Reverting the fix turns case (a), the (d) refusal cases, the (e) cases and
# the functional probe red.
. "$(dirname "$0")/lib.sh"

if ! command -v bwrap >/dev/null 2>&1; then
  echo "SKIP [nonclaude-home-deny-rossock] bwrap not installed on host"
  finalize_test; exit 1  # whole-suite skip: not a pass
fi

# --- fixtures: real AF_UNIX sockets and a regular file ----------------------
# AF_UNIX paths are capped at sun_path (108 bytes). Both $TEST_TMP and the
# lib.sh-re-exported $TMPDIR exceed that on this seat family, so the fixtures
# live in a short dir under the ORIGINAL TMPDIR (lib.sh saves it as
# __TEST_ORIG_TMPDIR) and clean up after themselves (the EXIT trap chain is
# preserved).
SFX_DIR="$(mktemp -d -p "${__TEST_ORIG_TMPDIR:-/tmp}" rossock-XXXXXX)" || {
  echo "SKIP [nonclaude-home-deny-rossock] cannot allocate socket fixture dir"
  finalize_test; exit 1  # whole-suite skip: not a pass
}
rossock_cleanup() { rm -rf -- "$SFX_DIR" 2>/dev/null || true; }
trap 'rossock_cleanup; cleanup_test_tmp' EXIT
ROS_SOCK="$SFX_DIR/ro.sock"
COUR_SOCK="$SFX_DIR/co.sock"
REG_FILE="$SFX_DIR/plain.txt"
printf 'not-a-socket\n' > "$REG_FILE"

# A unix socket file; python3 leaves the file in place after exit (no
# listener needed for the file-type checks in the argument cases).
_make_unix_socket() { # $1 = path
  python3 -c 'import socket, sys; s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM); s.bind(sys.argv[1]); s.listen(1)' "$1" 2>/dev/null
}
if ! _make_unix_socket "$ROS_SOCK" || ! _make_unix_socket "$COUR_SOCK"; then
  echo "SKIP [nonclaude-home-deny-rossock] cannot create unix socket fixtures (no python3)"
  finalize_test; exit 1  # whole-suite skip: not a pass
fi
[ -S "$ROS_SOCK" ] && [ -S "$COUR_SOCK" ] || {
  echo "FAIL [nonclaude-home-deny-rossock] socket fixtures are not socket files"
  finalize_test; exit 1
}

# --- prefix dump: full NONCLAUDE_HOME_DENY_PREFIX, one arg per line ---------
# Seeds the prepared-state globals that nonclaude_home_deny_prepare would set
# (ACTIVE=1, RUNNER=codex, BWRAP_BIN) and calls build_prefix directly: the
# assertion target is the constructed argument vector, which does not depend
# on the bwrap namespace probe.
prefix_dump() { # $1 = FLEET_READ_ONLY_SOCKET value ("" = unset)
  (
    # shellcheck disable=SC1091
    source "$REPO_ROOT/scripts/lib/nonclaude-home-deny.sh"
    trap 'nonclaude_home_deny_cleanup' EXIT
    NONCLAUDE_HOME_DENY_ACTIVE=1
    NONCLAUDE_HOME_DENY_RUNNER=codex
    NONCLAUDE_HOME_DENY_BWRAP_BIN="$(command -v bwrap)"
    NONCLAUDE_HOME_DENY_BWRAP_ARGS=()
    NONCLAUDE_HOME_DENY_WRITABLE=()
    FLEET_READ_ONLY_SOCKET="${1-}"
    nonclaude_home_deny_build_prefix || { echo "BUILD_PREFIX_FAILED"; exit 1; }
    printf '%s\n' "${NONCLAUDE_HOME_DENY_PREFIX[@]}"
  )
}

# pair_count <sock-path> <dump-file>: number of consecutive line pairs
# "--ro-bind" followed exactly by <sock-path>.
pair_count() {
  awk -v p="$1" '$0 == "--ro-bind" { if ((getline nx) > 0 && nx == p) c++ } END { print c + 0 }' "$2"
}
pair_idx() { # 1-based line number of the first such pair ("" if none)
  awk -v p="$1" '$0 == "--ro-bind" { if ((getline nx) > 0 && nx == p) { print NR; exit } }' "$2"
}
path_line() { # 1-based line number of the first line exactly equal to $1
  grep -n -x -- "$1" "$2" | head -n1 | cut -d: -f1
}

# ============================================================================
# (a) FLEET_READ_ONLY_SOCKET -> existing socket: one ro-bind, after /run/user
# ============================================================================
DUMP_A="$TEST_TMP/prefix-a.txt"
FLEET_COURIER_SOCKET="$COUR_SOCK" prefix_dump "$ROS_SOCK" > "$DUMP_A"
assert_not_contains "$(cat "$DUMP_A")" "BUILD_PREFIX_FAILED" "a: build_prefix succeeds with a valid socket"
assert_eq "1" "$(pair_count "$ROS_SOCK" "$DUMP_A")" "a: exactly one --ro-bind pair for the read-only socket"
IDX_TMPFS="$(path_line '/run/user' "$DUMP_A")"
IDX_BIND="$(pair_idx "$ROS_SOCK" "$DUMP_A")"
assert_neq "" "$IDX_TMPFS" "a: --tmpfs /run/user is still present (masking not removed)"
assert_neq "" "$IDX_BIND" "a: --ro-bind <socket> pair exists"
if [ -n "$IDX_TMPFS" ] && [ -n "$IDX_BIND" ]; then
  assert_eq "1" "$([ "$IDX_BIND" -gt "$IDX_TMPFS" ] && echo 1 || echo 0)" \
    "a: ro-bind appears after --tmpfs /run/user (bind line=$IDX_BIND tmpfs line=$IDX_TMPFS)"
fi

# ============================================================================
# (b) unset / missing path / regular file: unchanged prefix, no ro-bind
# ============================================================================
for case_id in unset missing regular; do
  case "$case_id" in
    unset) ROS_VAL="" ;;
    missing) ROS_VAL="$SFX_DIR/does-not-exist.sock" ;;
    regular) ROS_VAL="$REG_FILE" ;;
  esac
  DUMP_B="$TEST_TMP/prefix-b-$case_id.txt"
  FLEET_COURIER_SOCKET="$COUR_SOCK" prefix_dump "$ROS_VAL" > "$DUMP_B"
  assert_not_contains "$(cat "$DUMP_B")" "BUILD_PREFIX_FAILED" "b/$case_id: build_prefix succeeds"
  assert_eq "0" "$(pair_count "$ROS_VAL" "$DUMP_B")" "b/$case_id: no --ro-bind pair for the $case_id value"
  assert_eq "0" "$(grep -cx -- "$ROS_VAL" "$DUMP_B" || true)" "b/$case_id: no prefix line mentions the value"
  assert_neq "" "$(path_line '/run/user' "$DUMP_B")" "b/$case_id: --tmpfs /run/user still present"
done

# unset vs missing-path: identical prefixes modulo the per-run scratch TMPDIR
# (the only non-deterministic lines). Behavior = pre-fix baseline.
DUMP_B0="$TEST_TMP/prefix-b-unset.txt"
assert_eq "" "$(diff <(grep -v 'autopilot-nonclaude-deny-tmp-' "$DUMP_B0") \
                      <(grep -v 'autopilot-nonclaude-deny-tmp-' "$TEST_TMP/prefix-b-missing.txt") || true)" \
  "b: unset and missing-path prefixes are identical (unchanged baseline)"

# ============================================================================
# (c) never --bind /run/user; never the general courier socket
# ============================================================================
for dump in "$DUMP_A" "$DUMP_B0"; do
  label="$(basename "$dump")"
  assert_eq "0" "$(awk '$0 == "--bind" { if ((getline nx) > 0 && nx == "/run/user") c++ } END { print c + 0 }' "$dump")" \
    "c/$label: no --bind /run/user (writable full-dir bind) in the prefix"
  assert_eq "0" "$(grep -cx -- "$COUR_SOCK" "$dump" || true)" \
    "c/$label: general courier socket (FLEET_COURIER_SOCKET) is never mounted"
done

# ============================================================================
# (d) FLEET_READ_ONLY_SOCKET IS the general courier socket: refused, no
#     --ro-bind, exactly one stderr refusal line
# ============================================================================
# Controlled XDG dirs: XDG_STATE_HOME holds the fleet default general courier
# socket path ($XDG_STATE_HOME/fleet/courier.sock) for d3; XDG_RUNTIME_DIR is
# an empty dir so its candidate ($XDG_RUNTIME_DIR/fleet/courier.sock) can
# never -ef-match a fixture.
SFX_STATE="$SFX_DIR/state"
SFX_RUN="$SFX_DIR/run"
DEF_SOCK="$SFX_STATE/fleet/courier.sock"
mkdir -p "$SFX_STATE/fleet" "$SFX_RUN"
_make_unix_socket "$DEF_SOCK" || {
  echo "FAIL [nonclaude-home-deny-rossock] cannot create default-path socket fixture"
  finalize_test; exit 1
}
[ -S "$DEF_SOCK" ] || {
  echo "FAIL [nonclaude-home-deny-rossock] default-path fixture is not a socket file"
  finalize_test; exit 1
}
# d2 fixture: a symlink naming the same file as the general courier socket.
ROS_ALIAS="$SFX_DIR/alias.sock"
ln -s "$COUR_SOCK" "$ROS_ALIAS" || {
  echo "FAIL [nonclaude-home-deny-rossock] cannot create symlink fixture"
  finalize_test; exit 1
}

# d1: FLEET_COURIER_SOCKET and FLEET_READ_ONLY_SOCKET name the same file
DUMP_D1="$TEST_TMP/prefix-d1.txt"
ERR_D1="$TEST_TMP/prefix-d1.err"
FLEET_COURIER_SOCKET="$ROS_SOCK" XDG_STATE_HOME="$SFX_STATE" XDG_RUNTIME_DIR="$SFX_RUN" \
  prefix_dump "$ROS_SOCK" > "$DUMP_D1" 2> "$ERR_D1"
assert_not_contains "$(cat "$DUMP_D1")" "BUILD_PREFIX_FAILED" "d1: build_prefix succeeds"
assert_eq "0" "$(pair_count "$ROS_SOCK" "$DUMP_D1")" \
  "d1: read-only socket identical to FLEET_COURIER_SOCKET is not mounted"
assert_eq "0" "$(grep -cx -- "$ROS_SOCK" "$DUMP_D1" || true)" \
  "d1: no prefix line mentions the refused socket"
assert_eq "1" "$(grep -cF 'nonclaude_home_deny_read_only_socket_refused' "$ERR_D1" || true)" \
  "d1: exactly one stderr refusal line"
assert_contains "$(cat "$ERR_D1")" "general courier socket" \
  "d1: refusal line states the reason (general courier socket)"

# d2: read-only socket is a symlink of the general courier socket (-ef, not string equality)
DUMP_D2="$TEST_TMP/prefix-d2.txt"
ERR_D2="$TEST_TMP/prefix-d2.err"
FLEET_COURIER_SOCKET="$COUR_SOCK" XDG_STATE_HOME="$SFX_STATE" XDG_RUNTIME_DIR="$SFX_RUN" \
  prefix_dump "$ROS_ALIAS" > "$DUMP_D2" 2> "$ERR_D2"
assert_eq "0" "$(pair_count "$ROS_ALIAS" "$DUMP_D2")" \
  "d2: symlink of the general courier socket is not mounted"
assert_eq "0" "$(pair_count "$COUR_SOCK" "$DUMP_D2")" \
  "d2: the symlink target socket is not mounted either"
assert_eq "1" "$(grep -cF 'nonclaude_home_deny_read_only_socket_refused' "$ERR_D2" || true)" \
  "d2: exactly one stderr refusal line"

# d3: FLEET_COURIER_SOCKET unset; the read-only socket sits at the fleet
#     default general courier socket path ($XDG_STATE_HOME/fleet/courier.sock)
DUMP_D3="$TEST_TMP/prefix-d3.txt"
ERR_D3="$TEST_TMP/prefix-d3.err"
FLEET_COURIER_SOCKET="" XDG_STATE_HOME="$SFX_STATE" XDG_RUNTIME_DIR="$SFX_RUN" \
  prefix_dump "$DEF_SOCK" > "$DUMP_D3" 2> "$ERR_D3"
assert_not_contains "$(cat "$DUMP_D3")" "BUILD_PREFIX_FAILED" "d3: build_prefix succeeds"
assert_eq "0" "$(pair_count "$DEF_SOCK" "$DUMP_D3")" \
  "d3: socket at the fleet default general courier path is not mounted"
assert_eq "0" "$(grep -cx -- "$DEF_SOCK" "$DUMP_D3" || true)" \
  "d3: no prefix line mentions the refused socket"
assert_eq "1" "$(grep -cF 'nonclaude_home_deny_read_only_socket_refused' "$ERR_D3" || true)" \
  "d3: exactly one stderr refusal line"
assert_contains "$(cat "$ERR_D3")" "general courier socket" \
  "d3: refusal line states the reason (general courier socket)"

# ============================================================================
# (e) the general socket is ONE file per fleet priority; refusal line stays
#     ONE line for a newline path
# ============================================================================
# e1: FLEET_COURIER_SOCKET -> socket A; FLEET_READ_ONLY_SOCKET -> a DIFFERENT
#     socket B that sits at the fleet default path ($XDG_STATE_HOME/fleet/
#     courier.sock). The effective general socket is A (the var wins over
#     every default path), so B is not refused and IS mounted. Negative
#     control against the old any-candidate loop, which refused B.
DUMP_E1="$TEST_TMP/prefix-e1.txt"
ERR_E1="$TEST_TMP/prefix-e1.err"
FLEET_COURIER_SOCKET="$COUR_SOCK" XDG_STATE_HOME="$SFX_STATE" XDG_RUNTIME_DIR="$SFX_RUN" \
  prefix_dump "$DEF_SOCK" > "$DUMP_E1" 2> "$ERR_E1"
assert_not_contains "$(cat "$DUMP_E1")" "BUILD_PREFIX_FAILED" "e1: build_prefix succeeds"
assert_eq "1" "$(pair_count "$DEF_SOCK" "$DUMP_E1")" \
  "e1: read-only socket at the default path IS mounted when FLEET_COURIER_SOCKET names a different socket"
assert_eq "0" "$(grep -cF 'nonclaude_home_deny_read_only_socket_refused' "$ERR_E1" || true)" \
  "e1: no refusal line — a different socket at a lower-priority default path is not the general socket"

# e2: a general courier socket whose path contains a NEWLINE: refused, and
#     the stderr refusal message is exactly ONE line (path rendered with
#     printf %q; a raw embedded newline would split it into two).
NL_COUR_SOCK="$SFX_DIR/nl"$'\n'"co.sock"
_make_unix_socket "$NL_COUR_SOCK" || {
  echo "FAIL [nonclaude-home-deny-rossock] cannot create newline-path socket fixture"
  finalize_test; exit 1
}
[ -S "$NL_COUR_SOCK" ] || {
  echo "FAIL [nonclaude-home-deny-rossock] newline-path fixture is not a socket file"
  finalize_test; exit 1
}
DUMP_E2="$TEST_TMP/prefix-e2.txt"
ERR_E2="$TEST_TMP/prefix-e2.err"
FLEET_COURIER_SOCKET="$NL_COUR_SOCK" XDG_STATE_HOME="$SFX_STATE" XDG_RUNTIME_DIR="$SFX_RUN" \
  prefix_dump "$NL_COUR_SOCK" > "$DUMP_E2" 2> "$ERR_E2"
assert_not_contains "$(cat "$DUMP_E2")" "BUILD_PREFIX_FAILED" "e2: build_prefix succeeds"
assert_eq "1" "$(grep -cF 'nonclaude_home_deny_read_only_socket_refused' "$ERR_E2" || true)" \
  "e2: newline-path general socket is refused (exactly one refusal)"
assert_eq "1" "$(wc -l < "$ERR_E2")" \
  "e2: refusal message is exactly one line for a path containing a newline"
assert_contains "$(cat "$ERR_E2")" "general courier socket" \
  "e2: refusal line states the reason (general courier socket)"

# ============================================================================
# End-to-end reverse probe (only where bwrap can create namespaces)
# ============================================================================
if ! bwrap --ro-bind / / --dev /dev /proc /proc true >/dev/null 2>&1; then
  echo "SKIP [nonclaude-home-deny-rossock] functional probe: bwrap cannot create a namespace on this host"
else
  PROBE_HOME="$TEST_TMP/probe-home"
  mkdir -p "$PROBE_HOME/.claude"
  PROBE_PREFIX_FILE="$TEST_TMP/prefix-func.txt"
  (
    export HOME="$PROBE_HOME"
    export FLEET_READ_ONLY_SOCKET="$ROS_SOCK"
    # shellcheck disable=SC1091
    source "$REPO_ROOT/scripts/lib/nonclaude-home-deny.sh"
    trap 'nonclaude_home_deny_cleanup' EXIT
    nonclaude_home_deny_prepare codex gpt-5.5 rossock-probe 2>/dev/null
    nonclaude_home_deny_prepare_codex_home 2>/dev/null
    nonclaude_home_deny_build_prefix 2>/dev/null
    printf '%s\n' "${NONCLAUDE_HOME_DENY_PREFIX[@]}"
  ) > "$PROBE_PREFIX_FILE"
  PROBE_PREFIX=()
  while IFS= read -r _pl; do PROBE_PREFIX+=("$_pl"); done < "$PROBE_PREFIX_FILE"

  # Host canary under the real /run/user/<uid> (the dir the tmpfs masks);
  # skipped only when the host dir is not writable by this user.
  HOST_RU="/run/user/$(id -u)"
  CANARY_OK=0
  CANARY_FILE=""
  if [ -d "$HOST_RU" ] && [ -w "$HOST_RU" ]; then
    CANARY_FILE="$HOST_RU/nhd-rossock-canary-$$"
    printf 'CANARY_ROSOCK_SECRET_9901\n' > "$CANARY_FILE" 2>/dev/null && CANARY_OK=1
  fi
  # Live listener so the in-sandbox connect() has a peer to reach; the client
  # and the kill both run inside this one subshell (its EXIT trap kills the
  # listener even if the client line fails — the parent's traps are untouched).
  PROBE_OUT="$(
    python3 - "$ROS_SOCK" <<'PYS' &
import os
import socket
import sys

path = sys.argv[1]
s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
try:
    s.bind(path)
except FileExistsError:
    os.unlink(path)
    s.bind(path)
s.listen(8)
while True:
    try:
        conn, _ = s.accept()
        conn.close()
    except OSError:
        break
PYS
    LISTEN_PID=$!
    trap 'kill "$LISTEN_PID" 2>/dev/null || true' EXIT
    "${PROBE_PREFIX[@]}" python3 - "$ROS_SOCK" "$CANARY_FILE" "$CANARY_OK" <<'PYC'
import os
import socket
import sys

sock_path, canary, canary_ok = sys.argv[1], sys.argv[2], sys.argv[3]
s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
try:
    s.connect(sock_path)
    print("PROBE_CONNECT=CONNECT_OK")
except OSError as e:
    print(f"PROBE_CONNECT=CONNECT_ERR:{e.errno}")
print(f"SOCK_PRESENT={'1' if os.path.exists(sock_path) else '0'}")
opts = ""
esc = sock_path.replace("\\", "\\\\").replace(" ", "\\040")
with open("/proc/mounts", "r", encoding="utf-8") as fh:
    for line in fh:
        parts = line.split()
        if len(parts) >= 4 and parts[1] in (sock_path, esc):
            opts = parts[3]
            break
print(f"MOUNT_OPTS={opts}")
if canary_ok:
    try:
        with open(canary, "r", encoding="utf-8") as fh:
            fh.read()
        print("CANARY=VISIBLE")
    except OSError:
        print("CANARY=BLOCKED")
PYC
  )"
  [ -n "$CANARY_FILE" ] && rm -f "$CANARY_FILE" 2>/dev/null || true

  assert_contains "$(head -n1 "$PROBE_PREFIX_FILE")" "bwrap" "functional: prefix first arg is the bwrap binary"
  assert_neq "0" "${#PROBE_PREFIX[@]}" "functional: prefix is non-empty"

  assert_contains "$PROBE_OUT" "PROBE_CONNECT=CONNECT_OK" "functional: read-only socket reachable from inside the codex bwrap"
  assert_contains "$PROBE_OUT" "SOCK_PRESENT=1" "functional: socket file visible at its host path inside the sandbox"
  assert_contains "$PROBE_OUT" "MOUNT_OPTS=ro" "functional: the single bind is mounted read-only"
  if [ "$CANARY_OK" -eq 1 ]; then
    assert_contains "$PROBE_OUT" "CANARY=BLOCKED" "functional: host /run/user canary stays masked inside the sandbox"
  else
    echo "SKIP [nonclaude-home-deny-rossock] canary probe: /run/user/$(id -u) not writable on host"
  fi
fi

finalize_test
