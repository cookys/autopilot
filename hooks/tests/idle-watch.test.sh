#!/usr/bin/env bash
# idle-watch.test.sh — 01MAKQK7M6B8X0KF897WM3HM6Q: the bash idle watcher keeps its exact
# behaviour (idle-killed 125 + marker line, steady output survives, piped output unwatched,
# bad seconds unwatched, usage error 2), and hands a VALIDATED invocation over to the native
# ap-watch-idle watcher: AUTOPILOT_AP_WATCH_IDLE, then AUTOPILOT_NATIVE_BIN_DIR/ap-watch-idle,
# then a copy beside the real `fleet` binary (link resolved). AUTOPILOT_AP_WATCH_FORCE_BASH=1
# always keeps the bash loop; a one-shot --help probe that exits 126/127 or prints "not
# supported on this platform" falls back to the loop, and the command still runs exactly once.
# The fakes are small shell scripts under TEST_TMP (no real ap-watch-idle, no cargo); the
# PATH is controlled and the fleet lookup sees only fakes, never the host's real fleet.
# Only when a REAL ap-watch-idle exists on the inherited PATH do the three end-to-end
# questions run against it; otherwise one SKIP line.
#
# Watched-or-not is decided by what the watcher's OWN stdout/stderr are, so every case pins
# both fds explicitly (regular file = watched, pipe or /dev/null = unwatched); a case never
# depends on how the suite's own output is captured.
ORIG_PATH="${PATH:-}"
. "$(dirname "$0")/lib.sh"

W="$REPO_ROOT/scripts/lib/idle-watch.sh"
M="$TEST_TMP/marker"
OUT="$TEST_TMP/out"
RUNS="$TEST_TMP/runs"

# fake ap-watch-idle in <dir>: records its argv (NUL-separated) in <dir>/args.log when it
# gets `run`, touches <dir>/touched on EVERY invocation (so a --help probe is detectable),
# and obeys an optional <dir>/mode file for the failing probes.
make_fake() {
  local d="$1"
  cat > "$d/ap-watch-idle" <<'FAKE'
#!/usr/bin/env bash
d="$(dirname "$0")"
: > "$d/touched"
case "${1:-}" in
  --help)
    if [ -e "$d/mode" ]; then
      case "$(cat "$d/mode")" in
        rc127) exit 127 ;;
        rc126) exit 126 ;;
        unsupported) printf 'ap-watch-idle: not supported on this platform\n' ;;
      esac
    fi
    printf 'usage: ap-watch-idle run --seconds <n> --marker <file> -- cmd...\n'
    exit 0
    ;;
  run)
    printf '%s\0' "$@" >> "$d/args.log"
    exit 0
    ;;
  *) exit 64 ;;
esac
FAKE
  chmod +x "$d/ap-watch-idle"
}

# args_eq <args.log> <expected argv...>: 0 when the recorded argv equals the expectation.
args_eq() {
  local log="$1"; shift
  local -a got=()
  [ -f "$log" ] || return 1
  mapfile -d '' got < "$log"
  local -a exp=("$@")
  local i
  [ "${#got[@]}" -eq "${#exp[@]}" ] || return 1
  for i in "${!got[@]}"; do
    [ "${got[i]}" = "${exp[i]}" ] || return 1
  done
  return 0
}

# ── The bash loop itself (the original behaviour, unchanged) ────────────────────────────

# (1) a quiet seat is idle-killed: exit 125, marker gets the one-line reason, output kept.
# The seat writes once then goes silent; the watched capture file stops growing at 1s.
rm -f "$M" "$OUT"
timeout 30 bash "$W" 1 "$M" -- bash -c 'echo hi; sleep 30' > "$OUT" 2>&1 < /dev/null
assert_eq "125" "$?" "bash: quiet seat is idle-killed with 125"
assert_eq "no output growth for 1s" "$(cat "$M" 2>/dev/null)" "bash: marker carries the one-line reason"
assert_eq "hi" "$(cat "$OUT")" "bash: the output written before the idle verdict is kept"

# (2) steady output (0.3s gaps) under a 1s window: never killed, no marker.
rm -f "$M" "$OUT"
timeout 30 bash "$W" 1 "$M" -- bash -c 'for i in 1 2 3 4; do echo s$i; sleep 0.3; done' > "$OUT" 2>&1 < /dev/null
assert_eq "0" "$?" "bash: steady seat runs to completion"
assert_contains "$(cat "$OUT")" 's4' "bash: steady output reaches its last line"
assert_file_absent "$M" "bash: no marker when the seat was not idle"

# (3) the output is a pipe and stderr a character device: nothing to watch, the command is
# exec'd unwatched (a sleep 3 would die at the 1s window if it were watched; the pipeline
# only ends when the seat finishes). pipefail surfaces a 125 if the seat were watched.
rm -f "$M" "$OUT"
t0=$SECONDS
timeout 30 bash "$W" 1 "$M" -- bash -c 'echo hi; sleep 3' 2> /dev/null | cat > /dev/null
assert_eq "0" "$?" "bash: piped output is unwatched, not idle-killed"
[ $((SECONDS - t0)) -ge 2 ]; assert_eq "0" "$?" "bash: the piped seat ran to the end, not the 1s window (took $((SECONDS - t0))s)"
assert_file_absent "$M" "bash: no marker for an unwatched seat"

# (4) seconds is not a positive integer: exec'd unwatched, fast, no marker.
rm -f "$M" "$OUT"
timeout 30 bash "$W" abc "$M" -- bash -c 'echo hi' > "$OUT" 2>&1 < /dev/null
assert_eq "0" "$?" "bash: non-numeric seconds are exec'd unwatched"
assert_eq "hi" "$(cat "$OUT")" "bash: unwatched seat still runs"
assert_file_absent "$M" "bash: no marker for an unwatched seat"

# (5) the third argument is not `--`: usage error, exit 2.
bash "$W" 1 "$M" x echo hi > /dev/null 2>&1
assert_eq "2" "$?" "bash: missing -- is a usage error (2)"

# ── The native handoff (fake ap-watch-idle, argv recorded) ──────────────────────────────
# `env` here always lists every -u BEFORE every assignment: this host's env (uutils) treats
# a -u after an assignment as the command and would exit 127.

# Lookup 1: AUTOPILOT_AP_WATCH_IDLE is set and executable. The fake must receive exactly
# `run --seconds <s> --marker <file> -- <cmd>...`, with the command args verbatim.
F1="$TEST_TMP/fake-idle"; mkdir -p "$F1"; make_fake "$F1"
rm -f "$F1/args.log" "$M"
env -u AUTOPILOT_NATIVE_BIN_DIR -u AUTOPILOT_AP_WATCH_FORCE_BASH \
  AUTOPILOT_AP_WATCH_IDLE="$F1/ap-watch-idle" \
  timeout 30 bash "$W" 7 "$M" -- /bin/echo "hello world" x > /dev/null 2>&1 < /dev/null
assert_eq "0" "$?" "lookup: AUTOPILOT_AP_WATCH_IDLE is used"
args_eq "$F1/args.log" run --seconds 7 --marker "$M" -- /bin/echo "hello world" x
assert_eq "0" "$?" "lookup: the fake got exactly 'run --seconds 7 --marker <file> -- /bin/echo hello world x'"

# Lookup 2: AUTOPILOT_NATIVE_BIN_DIR holds the binary (IDLE unset).
F2="$TEST_TMP/fake-bindir"; mkdir -p "$F2"; make_fake "$F2"
rm -f "$F2/args.log" "$M"
env -u AUTOPILOT_AP_WATCH_IDLE -u AUTOPILOT_AP_WATCH_FORCE_BASH \
  AUTOPILOT_NATIVE_BIN_DIR="$F2" \
  timeout 30 bash "$W" 2 "$M" -- /bin/echo one > /dev/null 2>&1 < /dev/null
assert_eq "0" "$?" "lookup: AUTOPILOT_NATIVE_BIN_DIR/ap-watch-idle is used"
args_eq "$F2/args.log" run --seconds 2 --marker "$M" -- /bin/echo one
assert_eq "0" "$?" "lookup: the fake in the bin dir got the full handoff argv"

# Lookup 3: a copy beside the real `fleet` binary (PATH entry is a symlink, resolved).
# The command args contain whitespace and must arrive verbatim.
F3="$TEST_TMP/fleet3"; mkdir -p "$F3/bin" "$F3/real"
printf '#!/usr/bin/env bash\nexit 1\n' > "$F3/real/fleet"; chmod +x "$F3/real/fleet"
ln -sf ../real/fleet "$F3/bin/fleet"
make_fake "$F3/real"
rm -f "$F3/real/args.log" "$M"
env -u AUTOPILOT_AP_WATCH_IDLE -u AUTOPILOT_NATIVE_BIN_DIR -u AUTOPILOT_AP_WATCH_FORCE_BASH \
  PATH="$F3/bin:$PATH" \
  timeout 30 bash "$W" 1 "$M" -- /bin/echo "a  b" c > /dev/null 2>&1 < /dev/null
assert_eq "0" "$?" "lookup: the copy beside the real fleet binary is used"
args_eq "$F3/real/args.log" run --seconds 1 --marker "$M" -- /bin/echo "a  b" c
assert_eq "0" "$?" "lookup: whitespace command args arrive verbatim"

# Precedence: all three reachable at once -> AUTOPILOT_AP_WATCH_IDLE wins, the others
# are not even probed.
rm -f "$F1/args.log" "$F1/touched" "$F2/touched" "$F3/real/touched" "$M"
env AUTOPILOT_AP_WATCH_IDLE="$F1/ap-watch-idle" AUTOPILOT_NATIVE_BIN_DIR="$F2" \
  PATH="$F3/bin:$PATH" \
  timeout 30 bash "$W" 1 "$M" -- /bin/true > /dev/null 2>&1 < /dev/null
assert_eq "0" "$?" "precedence: all three present still runs"
args_eq "$F1/args.log" run --seconds 1 --marker "$M" -- /bin/true
assert_eq "0" "$?" "precedence: AUTOPILOT_AP_WATCH_IDLE wins"
assert_file_absent "$F2/touched" "precedence: the bin-dir fake was never probed"
assert_file_absent "$F3/real/touched" "precedence: the fleet-dir fake was never probed"

# Forced bash: AUTOPILOT_AP_WATCH_FORCE_BASH=1 keeps the loop even with a reachable fake;
# the fake is not even probed, and the quiet seat is still idle-killed by the bash path.
rm -f "$F1/touched" "$F1/args.log" "$M" "$OUT"; : > "$RUNS"
env AUTOPILOT_AP_WATCH_FORCE_BASH=1 AUTOPILOT_AP_WATCH_IDLE="$F1/ap-watch-idle" \
  timeout 30 bash "$W" 1 "$M" -- bash -c 'printf x >> '"$RUNS"'; sleep 30' > "$OUT" 2>&1 < /dev/null
assert_eq "125" "$?" "force-bash: the quiet seat is still idle-killed"
assert_eq "no output growth for 1s" "$(cat "$M")" "force-bash: the marker is the bash one"
assert_file_absent "$F1/touched" "force-bash: the fake was never called (not even probed)"

# Nothing reachable: no env vars, no ap-watch-idle beside any fleet on PATH (only the
# lib.sh sentinel fleet, which has none) -> the bash path, quiet seat killed, marker line,
# the command ran exactly once.
rm -f "$M" "$OUT"; : > "$RUNS"
env -u AUTOPILOT_AP_WATCH_IDLE -u AUTOPILOT_NATIVE_BIN_DIR -u AUTOPILOT_AP_WATCH_FORCE_BASH \
  timeout 30 bash "$W" 1 "$M" -- bash -c 'printf x >> '"$RUNS"'; sleep 30' > "$OUT" 2>&1 < /dev/null
assert_eq "125" "$?" "no binary: falls back to the bash loop"
assert_eq "no output growth for 1s" "$(cat "$M")" "no binary: the marker is written"
assert_eq "x" "$(cat "$RUNS")" "no binary: the command ran exactly once"

# The probe proves the binary can start before the handoff: --help exits 127 -> bash
# fallback, and the command runs exactly once (the probe never execs the seat's command).
F4="$TEST_TMP/fake-127"; mkdir -p "$F4"; make_fake "$F4"; printf 'rc127\n' > "$F4/mode"
rm -f "$M" "$OUT"; : > "$RUNS"
env -u AUTOPILOT_NATIVE_BIN_DIR -u AUTOPILOT_AP_WATCH_FORCE_BASH \
  AUTOPILOT_AP_WATCH_IDLE="$F4/ap-watch-idle" \
  timeout 30 bash "$W" 1 "$M" -- bash -c 'printf x >> '"$RUNS"'; sleep 30' > "$OUT" 2>&1 < /dev/null
assert_eq "125" "$?" "probe-127: falls back to the bash loop"
assert_eq "x" "$(cat "$RUNS")" "probe-127: the command ran exactly once"
assert_file_exists "$F4/touched" "probe-127: the probe did run"
assert_file_absent "$F4/args.log" "probe-127: the fake never received the seat's command"

# The binary prints "not supported on this platform" (rc 0) -> bash fallback, once.
F5="$TEST_TMP/fake-unsup"; mkdir -p "$F5"; make_fake "$F5"; printf 'unsupported\n' > "$F5/mode"
rm -f "$M" "$OUT"; : > "$RUNS"
env -u AUTOPILOT_NATIVE_BIN_DIR -u AUTOPILOT_AP_WATCH_FORCE_BASH \
  AUTOPILOT_AP_WATCH_IDLE="$F5/ap-watch-idle" \
  timeout 30 bash "$W" 1 "$M" -- bash -c 'printf x >> '"$RUNS"'; sleep 30' > "$OUT" 2>&1 < /dev/null
assert_eq "125" "$?" "probe-unsupported: falls back to the bash loop"
assert_eq "x" "$(cat "$RUNS")" "probe-unsupported: the command ran exactly once"

# NEGATIVE CONTROL: with the handoff call removed, the lookup fake never receives a `run`,
# so the argv assertions above are what make the handoff real.
sed '/^_ap_idle_watch_handoff /d' "$W" > "$TEST_TMP/no-handoff.sh"
cmp -s "$W" "$TEST_TMP/no-handoff.sh"
assert_neq "0" "$?" "negative control: the handoff line exists to be removed"
rm -f "$F1/args.log"
env AUTOPILOT_AP_WATCH_IDLE="$F1/ap-watch-idle" \
  timeout 30 bash "$TEST_TMP/no-handoff.sh" 1 "$M" -- /bin/echo hi > /dev/null 2>&1 < /dev/null
assert_file_absent "$F1/args.log" "negative control: without the handoff the fake is never called"

# ── End-to-end against a REAL ap-watch-idle, only when the host ships one ───────────────
# Found only on the PATH inherited BEFORE lib.sh rewrote it; never through the host fleet.
REAL_AP=""
IFS=':' read -r -a _pd <<< "$ORIG_PATH"
for _p in "${_pd[@]}"; do
  if [ -n "$_p" ] && [ -x "$_p/ap-watch-idle" ]; then REAL_AP="$_p/ap-watch-idle"; break; fi
done
unset _pd

if [ -n "$REAL_AP" ]; then
  # R1 quiet: 125 + the marker reason.
  rm -f "$M" "$OUT"
  timeout 30 env -u AUTOPILOT_NATIVE_BIN_DIR -u AUTOPILOT_AP_WATCH_FORCE_BASH \
    AUTOPILOT_AP_WATCH_IDLE="$REAL_AP" \
    bash "$W" 1 "$M" -- bash -c 'echo hi; sleep 30' > "$OUT" 2>&1 < /dev/null
  assert_eq "125" "$?" "real: the quiet seat is idle-killed with 125"
  assert_contains "$(cat "$M" 2>/dev/null)" 'no output growth for 1s' "real: the marker carries the idle reason"
  # R2 steady: never killed.
  rm -f "$M" "$OUT"
  timeout 30 env -u AUTOPILOT_NATIVE_BIN_DIR -u AUTOPILOT_AP_WATCH_FORCE_BASH \
    AUTOPILOT_AP_WATCH_IDLE="$REAL_AP" \
    bash "$W" 1 "$M" -- bash -c 'for i in 1 2 3 4; do echo s$i; sleep 0.3; done' > "$OUT" 2>&1 < /dev/null
  assert_eq "0" "$?" "real: the steady seat runs to completion"
  assert_contains "$(cat "$OUT")" 's4' "real: steady output reaches its last line"
  assert_file_absent "$M" "real: no marker when the seat was not idle"
  # R3 piped output: unwatched (a watched seat would die at the 1s window; pipefail would
  # surface the 125 through the pipeline).
  rm -f "$M"
  timeout 30 env -u AUTOPILOT_NATIVE_BIN_DIR -u AUTOPILOT_AP_WATCH_FORCE_BASH \
    AUTOPILOT_AP_WATCH_IDLE="$REAL_AP" \
    bash "$W" 1 "$M" -- bash -c 'echo hi; sleep 3' 2> /dev/null | cat > /dev/null
  assert_eq "0" "$?" "real: piped output is unwatched, not idle-killed"
else
  echo "SKIP real ap-watch-idle questions: no ap-watch-idle on the inherited PATH (fleet release not installed on this host)"
fi

finalize_test
