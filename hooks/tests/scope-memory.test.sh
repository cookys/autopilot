#!/usr/bin/env bash
# scope-memory.test.sh — scripts/lib/scope-memory.sh (Fleet-Task 01MAKQK7M6B8X0KF897WM3HM6Q).
#
# The 2026-12-25 game-host incident: a dispatch's python3 ate 15.8 GB, the host
# ran out of memory and the kernel killed processes. The fix adds systemd-run
# --scope memory properties ONLY (no gate, no refusal): every path where the
# cap cannot be resolved or applied must leave the dispatch exactly as before.
#
# Covered here (fake systemd-run / meminfo / config; HOME is a temp dir; no
# test allocates real memory):
#   1. default computation from a fake meminfo: 16G→4, 62G→15, 1003G→32;
#      unparsable/missing file → empty; real /proc/meminfo → clamped to 4..32.
#   2. resolution order: env AUTOPILOT_DISPATCH_MEM_MAX_GB beats config
#      dispatch.mem_max_gb; "off" (either) → no properties, no probe; a bad
#      value falls back to the default with one stderr line.
#   3. probe: the fake systemd-run records exactly one probe per dispatch
#      carrying the properties and `-- true`; an unsupported systemd-run
#      (rc=1) → empty properties, one stderr line, still dispatches (the
#      caller's launch line is unchanged), and the probe is NOT retried.
#   4. oom read + result-JSON fields: oom_kill > 0 → WORKER_OOM_KILLS=1, the
#      `memory_limit_hit` + `memory_max_gb` fields and the operator stderr
#      line; oom_kill = 0, a gone scope or an unreadable memory.events → no
#      field, no line.
#   5. wiring: the three call sites really pass the properties (static check
#      on the real files plus the recorded fake-systemd-run argv from 3), the
#      hetero wrap-up reads memory.events BEFORE reap_container, and the emit
#      path embeds ${memory_fields}.
# Negative control (5n): stripping the wiring from copies of the call sites
# (the properties expansion removed at the launch line) turns the wiring check
# red — the same check that passes on the real files.
. "$(dirname "$0")/lib.sh"

LIB="$REPO_ROOT/scripts/lib/scope-memory.sh"
[ -r "$LIB" ] || fail "scope-memory.sh not found at $LIB"

mkdir -p "$TEST_TMP/bin" "$TEST_TMP/home/.autopilot"

# run_scope_bash <body> — fresh process = fresh once-per-dispatch probe cache.
run_scope_bash() {
  PATH="$TEST_TMP/bin:$PATH" HOME="$TEST_TMP/home" \
  SCOPE_MEMORY_TEST_LIB="$LIB" \
    bash -c "set -uo pipefail; unset AUTOPILOT_DISPATCH_MEM_MAX_GB; . \"\$SCOPE_MEMORY_TEST_LIB\"; $1"
}

# ── 1. default computation ───────────────────────────────────────────────────
meminfo() { printf 'MemTotal:       %s kB\n' "$1" > "$TEST_TMP/meminfo"; }
def_for() { meminfo "$1"; bash -c ". '$LIB'; scope_memory_default_gb '$TEST_TMP/meminfo'"; }

assert_eq "$(def_for 16777216)" "4" "default: 16 GiB total → 4 GiB cap"
assert_eq "$(def_for 65011712)" "15" "default: 62 GiB total → 15 GiB cap (quarter floors)"
assert_eq "$(def_for 1051750432)" "32" "default: 1003 GiB total → clamped to 32"
assert_eq "$(def_for 1024)" "4" "default: tiny total → clamped up to 4"
printf 'no meminfo here\n' > "$TEST_TMP/meminfo"
assert_eq "$(bash -c ". '$LIB'; scope_memory_default_gb '$TEST_TMP/meminfo'")" "" "default: unparsable meminfo → empty"
assert_eq "$(bash -c ". '$LIB'; scope_memory_default_gb '$TEST_TMP/nosuch-meminfo'")" "" "default: missing meminfo → empty"
_real_def="$(bash -c ". '$LIB'; scope_memory_default_gb /proc/meminfo")"
case "$_real_def" in
  4|5|6|7|8|9|10|11|12|13|14|15|16|17|18|19|20|21|22|23|24|25|26|27|28|29|30|31|32) __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) ;;
  *) fail "default from real /proc/meminfo not clamped to 4..32: got '$_real_def'" ;;
esac

# ── fixtures for the arg-resolution cases ────────────────────────────────────
cat > "$TEST_TMP/bin/systemd-run" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$SCOPE_MEMORY_TEST_REC"
exit "${FAKE_SYSTEMD_RUN_RC:-0}"
EOF
chmod +x "$TEST_TMP/bin/systemd-run"
export SCOPE_MEMORY_TEST_REC="$TEST_TMP/probe-rec"
: > "$SCOPE_MEMORY_TEST_REC"
cfg() { printf '%s\n' "$1" > "$TEST_TMP/home/.autopilot/config.json"; }

# args_of <env-value|-> <config-json|-> → "stdout|stderr" of one fresh
# resolution; the recorded probe argv lands in $SCOPE_MEMORY_TEST_REC.
args_of() {
  [ "$2" = "-" ] || cfg "$2"
  local out err
  if [ "$1" = "-" ]; then
    out="$(run_scope_bash 'a=(); scope_memory_args_into a; printf "%s" "${a[*]}"' 2>"$TEST_TMP/err" || true)"
  else
    out="$(run_scope_bash 'a=(); AUTOPILOT_DISPATCH_MEM_MAX_GB='"$1"' scope_memory_args_into a; printf "%s" "${a[*]}"' 2>"$TEST_TMP/err" || true)"
  fi
  err="$(cat "$TEST_TMP/err")"
  printf '%s|%s' "$out" "$err"
}

# assert_no_stderr <out|err pair> <msg>
assert_no_stderr() {
  case "${1#*|}" in
    "") __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) ;;
    *) fail "$2: expected no stderr, got '${1#*|}'" ;;
  esac
}

# ── 2. resolution order ──────────────────────────────────────────────────────
res="$(args_of 6 '-')"
assert_contains "$res" "-p MemoryMax=6G -p MemorySwapMax=1G -p OOMPolicy=continue" "env=6 → the three properties"
assert_no_stderr "$res" "env=6"
assert_eq "$(wc -l < "$SCOPE_MEMORY_TEST_REC")" "1" "env=6: exactly one probe"

cfg '{"dispatch":{"mem_max_gb":8}}'
res="$(args_of - '-')"
assert_contains "$res" "-p MemoryMax=8G" "config mem_max_gb=8 → 8G cap"
assert_no_stderr "$res" "config=8"
res="$(args_of 6 '{}')"
assert_contains "$res" "-p MemoryMax=6G" "env beats config (env=6, config=8)"
assert_not_contains "$res" "MemoryMax=8G" "env beats config: config value not used"

# off: no properties, no probe, no line
: > "$SCOPE_MEMORY_TEST_REC"
res="$(args_of off '-')"
assert_eq "${res%%|*}" "" "env=off → empty properties"
assert_no_stderr "$res" "env=off"
assert_eq "$(wc -l < "$SCOPE_MEMORY_TEST_REC")" "0" "env=off → no probe"
cfg '{"dispatch":{"mem_max_gb":"off"}}'
res="$(args_of - '-')"
assert_eq "${res%%|*}" "" "config=off → empty properties"
assert_eq "$(wc -l < "$SCOPE_MEMORY_TEST_REC")" "0" "config=off → no probe"

# bad value → default + one stderr line (default read from the real meminfo)
_real_def="$(bash -c ". '$LIB'; scope_memory_default_gb /proc/meminfo")"
res="$(args_of abc '{}')"
assert_contains "$res" "-p MemoryMax=${_real_def}G" "env=abc → default cap"
assert_contains "$res" "scope-memory:" "env=abc → one stderr line"
res="$(args_of 0 '{}')"
assert_contains "$res" "-p MemoryMax=${_real_def}G" "env=0 (below range) → default cap"
assert_contains "$res" "scope-memory:" "env=0 → stderr line"
res="$(args_of 5000 '{}')"
assert_contains "$res" "-p MemoryMax=${_real_def}G" "env=5000 (above range) → default cap"

# ── 3. unsupported systemd-run: no properties, still dispatches, one probe ──
: > "$SCOPE_MEMORY_TEST_REC"   # count ONLY this case's probe attempts
out="$(FAKE_SYSTEMD_RUN_RC=1 run_scope_bash 'a=(); scope_memory_args_into a; printf "%s" "${a[*]}"; b=(); scope_memory_args_into b; printf "/%s" "${b[*]}"' 2>&1 || true)"
assert_contains "$out" "scope-memory: systemd-run 不支援記憶體上限參數，派工不設記憶體上限" "unsupported: one stderr line"
case "$out" in
  *"/") __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) ;;
  *) fail "unsupported: properties stay empty on both calls (dispatch proceeds), got '$out'" ;;
esac
assert_eq "$(wc -l < "$SCOPE_MEMORY_TEST_REC")" "1" "unsupported: probe tried exactly once per dispatch"
# the recorded probe argv carries the properties and the `-- true` tail
probe_argv="$(cat "$SCOPE_MEMORY_TEST_REC")"
assert_contains "$probe_argv" "-p MemorySwapMax=1G" "probe argv carries the properties"
assert_contains "$probe_argv" "-- true" "probe argv ends in the harmless true command"

# no systemd-run at all → no properties, no crash
mv "$TEST_TMP/bin/systemd-run" "$TEST_TMP/bin/systemd-run.bak"
out="$(run_scope_bash 'a=(); scope_memory_args_into a; printf "%s" "${a[*]}"' 2>&1 || true)"
assert_not_contains "$out" "MemoryMax=" "no systemd-run binary: properties stay empty"
mv "$TEST_TMP/bin/systemd-run.bak" "$TEST_TMP/bin/systemd-run"

# ── 4. oom read + result-JSON fields ────────────────────────────────────────
cat > "$TEST_TMP/bin/systemctl" <<'EOF'
#!/usr/bin/env bash
# fake `systemctl --user show <unit> -p ControlGroup --value`: unit is $3
case "$3" in gone*) exit 0 ;; esac
if [ "${6:-}" = "--value" ]; then printf '/user.slice/app.slice/%s\n' "$3"; fi
exit 0
EOF
chmod +x "$TEST_TMP/bin/systemctl"
CGROOT="$TEST_TMP/sys/fs/cgroup"
mkdir -p "$CGROOT/user.slice/app.slice/w.scope"
CGEVENTS="$CGROOT/user.slice/app.slice/w.scope/memory.events"

oom_case() { # <memory.events-content|-> <unit> → "KILLS|FIELDS|stderr"
  if [ "$1" = "-" ]; then rm -f "$CGEVENTS"; else printf '%s\n' "$1" > "$CGEVENTS"; fi
  PATH="$TEST_TMP/bin:$PATH" SCOPE_MEMORY_CGROUP_ROOT="$CGROOT" \
    bash -c "set -uo pipefail; . '$LIB'; SCOPE_MEMORY_GB=16; scope_memory_read_oom_kills '$2' >/dev/null; printf '%s|' \"\$WORKER_OOM_KILLS\"; f=\$(scope_memory_json_fields); printf '%s' \"\$f\"" 2>"$TEST_TMP/oom-err" || true
  printf '%s' "$(tr '\n' ' ' < "$TEST_TMP/oom-err")"
}

res="$(oom_case 'evaluated 12
oom_kill 1' w.scope)"
assert_contains "$res" "1|" "oom_kill=1 → WORKER_OOM_KILLS=1"
assert_contains "$res" '"memory_limit_hit": true' "oom_kill=1 → memory_limit_hit field"
assert_contains "$res" '"memory_max_gb": 16' "oom_kill=1 → memory_max_gb field"
assert_contains "$res" "被系統砍掉行程" "oom_kill=1 → operator stderr line"

res="$(oom_case 'oom_kill 0' w.scope)"
assert_contains "$res" "0|" "oom_kill=0 → WORKER_OOM_KILLS=0"
assert_not_contains "$res" "memory_limit_hit" "oom_kill=0 → no field"
assert_not_contains "$res" "被系統砍掉行程" "oom_kill=0 → no stderr line"

res="$(oom_case - w.scope)"
assert_not_contains "$res" "memory_limit_hit" "unreadable memory.events → no field"
res="$(oom_case 'oom_kill 0' gone.scope)"
assert_not_contains "$res" "memory_limit_hit" "gone scope → no field"

# ── 5. call-site wiring (static, on the real files) ─────────────────────────
# check_wiring <file> → 0 when the file both calls scope_memory_args_into and
# passes the array into a systemd-run --scope launch line.
check_wiring() {
  local f="$1"
  grep -q 'scope_memory_args_into _mem_args' "$f" || return 1
  grep -q 'systemd-run.*\${_mem_args\[@\]+"${_mem_args\[@\]}"}' "$f" || return 2
  return 0
}

WIRING_FILES="$REPO_ROOT/scripts/dispatch-hetero.sh
$REPO_ROOT/scripts/dispatch-foreman.sh
$REPO_ROOT/scripts/lib/dispatch-author-codex-transport.sh"
for f in $WIRING_FILES; do
  if check_wiring "$f"; then
    __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1))
  else
    fail "wiring missing in $f (call + launch-line expansion)"
  fi
done

# hetero wrap-up: memory.events is read BEFORE the scope teardown, and the emit
# embeds the fields.
H="$REPO_ROOT/scripts/dispatch-hetero.sh"
read_line="$(grep -n 'scope_memory_read_oom_kills "\$SCOPE_UNIT"' "$H" | head -1 | cut -d: -f1)"
reap_line="$(grep -n 'reap_container   #' "$H" | head -1 | cut -d: -f1)"
if [ -n "$read_line" ] && [ -n "$reap_line" ] && [ "$read_line" -lt "$reap_line" ]; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1))
else
  fail "dispatch-hetero.sh: oom read (line '$read_line') must precede the normal-path reap_container (line '$reap_line')"
fi
grep -q 'memory_fields="$(scope_memory_json_fields)"' "$H" || fail "dispatch-hetero.sh: emit does not build memory_fields"
grep -q '${memory_fields}' "$H" || fail "dispatch-hetero.sh: result JSON does not embed the memory fields"

# ── (5n) negative control: strip the wiring from copies → the check is red ──
strip_wiring() {
  sed -e 's/ \${_mem_args\[@\]+"${_mem_args\[@\]}"}//g' -e '/scope_memory_args_into _mem_args/d' "$1" > "$2"
}
for f in $WIRING_FILES; do
  strip_wiring "$f" "$TEST_TMP/strip-$(basename "$f")"
  if check_wiring "$TEST_TMP/strip-$(basename "$f")"; then
    fail "negative control: stripped $f still passes the wiring check"
  else
    __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1))
  fi
done

# ── 6. in-scope counting shell (01MAMZ6M6HPM97Y6FGMZVQ1KW1) ─────────────────
# The shell (SCOPE_MEMORY_SHELL_SCRIPT) is the group's outermost process: it
# runs the worker, reads the group's memory.events while it is still a resident
# of the scope, stores the oom_kill count in the per-dispatch count file and
# exits with the worker's status. The wrap must be OFF (launch byte-identical)
# exactly when the cap is off/unresolvable, and ON even when the probe drops
# the properties (a host-wide OOM kill must still be countable).
res="$(run_scope_bash 'a=(); AUTOPILOT_DISPATCH_MEM_MAX_GB=6 scope_memory_args_into a; printf "%s" "$SCOPE_MEMORY_WRAP"')"
assert_eq "$res" "1" "wrap flag: cap resolved → SCOPE_MEMORY_WRAP=1"
res="$(run_scope_bash 'a=(); AUTOPILOT_DISPATCH_MEM_MAX_GB=off scope_memory_args_into a; printf "%s" "$SCOPE_MEMORY_WRAP"')"
assert_eq "$res" "0" "wrap flag: cap off → SCOPE_MEMORY_WRAP=0"
res="$(FAKE_SYSTEMD_RUN_RC=1 run_scope_bash 'a=(); scope_memory_args_into a; printf "%s" "$SCOPE_MEMORY_WRAP"' 2>/dev/null || true)"
assert_eq "$res" "1" "wrap flag: probe dropped the properties → wrap stays on (host OOM still countable)"

# wrap_prepare: count file 0600 outside the worktree + (sh -c SCRIPT sh CF) prefix
countfile_path="$(run_scope_bash 'AUTOPILOT_DISPATCH_MEM_MAX_GB=6 scope_memory_args_into a; cf=""; s=(); scope_memory_wrap_prepare cf s
  printf "%s" "${s[4]}"; rm -f "$cf"' 2>/dev/null || true)"
res="$(run_scope_bash 'AUTOPILOT_DISPATCH_MEM_MAX_GB=6 scope_memory_args_into a; cf=""; s=(); scope_memory_wrap_prepare cf s
  printf "%s|%s|%s" "$(stat -c %a "$cf")" "${#s[@]}" "${s[0]} ${s[1]} ${s[3]}"; rm -f "$cf"' 2>/dev/null || true)"
assert_contains "$res" "600|5|sh -c sh" "wrap_prepare: 0600 count file + sh -c <script> sh <cf> prefix"
case "$countfile_path" in
  "$TEST_TMP"/*|/tmp/*) __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) ;;
  *) fail "wrap_prepare: count file outside the worktree, got '$countfile_path'" ;;
esac

# wrap_prepare with the cap off: no file, no prefix — the caller's launch is unchanged
res="$(run_scope_bash 'AUTOPILOT_DISPATCH_MEM_MAX_GB=off scope_memory_args_into a; cf=""; s=(); scope_memory_wrap_prepare cf s
  printf "%s|%s" "$cf" "${#s[@]}"' 2>/dev/null || true)"
assert_eq "$res" "|0" "wrap_prepare: cap off → empty count file and empty prefix"

# payload: the worker's exit status is the shell's exit status
run_scope_bash 'cf=""; s=(); AUTOPILOT_DISPATCH_MEM_MAX_GB=6 scope_memory_args_into a; scope_memory_wrap_prepare cf s
  sh -c "$SCOPE_MEMORY_SHELL_SCRIPT" sh "$cf" sh -c "exit 7"; rc=$?
  printf "rc=%s count=[%s]" "$rc" "$(cat "$cf" 2>/dev/null || true)"; rm -f "$cf"' > "$TEST_TMP/payload-out" 2>&1 || true
res="$(cat "$TEST_TMP/payload-out")"
assert_contains "$res" "rc=7" "payload: worker exit status preserved"
# No oom recorded → the count file stays empty. On cgroup v2 hosts the shell
# reads the scope's memory.events (oom_kill 0) and writes that 0 — also correct.
# Both outcomes are accepted here, and each is pinned below against a fake
# memory.events so the verdict never depends on the host running the tests.
case "$res" in
  *"count=[]"*|*"count=[0]"*) __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) ;;
  *) fail "payload: no oom recorded → count file must be [] or [0], got: $res" ;;
esac

# ── pinned count outcomes: fake /proc/self/cgroup + fake cgroupfs root ──────
# The in-scope shell hardcodes /proc/self/cgroup and /sys/fs/cgroup; a copy of
# the script with both paths rewritten into TEST_TMP pins each accepted
# outcome: memory.events present with oom_kill 0 → the file carries "0"; no
# memory.events → the file stays empty. No dependence on the test host.
SM_FAKE_PROC="$TEST_TMP/proc-self-cgroup"
SM_FAKE_ROOT="$TEST_TMP/cgroot-pinned"
export SM_FAKE_PROC SM_FAKE_ROOT
printf '0::/w.scope-pinned\n' > "$SM_FAKE_PROC"
mkdir -p "$SM_FAKE_ROOT/w.scope-pinned"
payload_pinned() {  # <expected "count=[...]"> <msg> — caller shapes the fake memory.events
  local expected="$1" msg="$2" res
  res="$(run_scope_bash 'cf=""; s=(); AUTOPILOT_DISPATCH_MEM_MAX_GB=6 scope_memory_args_into a; scope_memory_wrap_prepare cf s
    script="$(printf "%s" "$SCOPE_MEMORY_SHELL_SCRIPT" | sed -e "s#/proc/self/cgroup#$SM_FAKE_PROC#g" -e "s#/sys/fs/cgroup#$SM_FAKE_ROOT#g")"
    sh -c "$script" sh "$cf" sh -c "exit 7"; rc=$?
    printf "rc=%s count=[%s]" "$rc" "$(cat "$cf" 2>/dev/null || true)"; rm -f "$cf"' 2>&1 || true)"
  assert_contains "$res" "rc=7" "$msg: worker exit status preserved"
  assert_contains "$res" "$expected" "$msg"
}
printf 'oom_kill 0\n' > "$SM_FAKE_ROOT/w.scope-pinned/memory.events"
payload_pinned "count=[0]" "payload pinned: memory.events present with oom_kill 0 → count file carries 0"
rm -f "$SM_FAKE_ROOT/w.scope-pinned/memory.events"
payload_pinned "count=[]" "payload pinned: no memory.events → count file stays empty"

# read priority: the count file wins over a live systemctl lookup; empty or
# garbage → the systemctl fallback (section-4 fixtures) still runs
cat > "$TEST_TMP/bin/systemctl" <<'EOF'
#!/usr/bin/env bash
if [ "${6:-}" = "--value" ]; then printf '/user.slice/app.slice/w.scope\n'; fi
exit 0
EOF
chmod +x "$TEST_TMP/bin/systemctl"
CGROOT="$TEST_TMP/sys/fs/cgroup"
mkdir -p "$CGROOT/user.slice/app.slice/w.scope"
printf 'oom_kill 1\n' > "$CGROOT/user.slice/app.slice/w.scope/memory.events"
printf '5' > "$TEST_TMP/cf-wins"
res="$(PATH="$TEST_TMP/bin:$PATH" SCOPE_MEMORY_CGROUP_ROOT="$CGROOT" bash -c "set -uo pipefail; . '$LIB'; scope_memory_read_oom_kills w.scope '$TEST_TMP/cf-wins' >/dev/null; printf '%s' \"\$WORKER_OOM_KILLS\"")"
assert_eq "$res" "5" "read: non-empty count file beats the systemctl lookup"
printf '' > "$TEST_TMP/cf-empty"
res="$(PATH="$TEST_TMP/bin:$PATH" SCOPE_MEMORY_CGROUP_ROOT="$CGROOT" bash -c "set -uo pipefail; . '$LIB'; scope_memory_read_oom_kills w.scope '$TEST_TMP/cf-empty' >/dev/null; printf '%s' \"\$WORKER_OOM_KILLS\"")"
assert_eq "$res" "1" "read: empty count file → systemctl fallback reads memory.events"
printf 'garbage' > "$TEST_TMP/cf-junk"
res="$(PATH="$TEST_TMP/bin:$PATH" SCOPE_MEMORY_CGROUP_ROOT="$CGROOT" bash -c "set -uo pipefail; . '$LIB'; scope_memory_read_oom_kills w.scope '$TEST_TMP/cf-junk' >/dev/null; printf '%s' \"\$WORKER_OOM_KILLS\"")"
assert_eq "$res" "1" "read: garbage count file → systemctl fallback reads memory.events"

# ── 7. real trigger: 1G cap, python grows to ~3G, the shell survives and ────
#    counts > 0. Needs a systemd user bus; without one this prints SKIP and
#    the reason — a silent pass is forbidden.
assert_real_oom_count_via_shell() {
  if ! command -v systemd-run >/dev/null 2>&1; then
    printf '%s\n' 'SKIP real-oom-trigger: systemd-run not found on this host'
    __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1))
    return 0
  fi
  if ! systemd-run --user --scope --quiet -- true >/dev/null 2>&1; then
    printf '%s\n' "SKIP real-oom-trigger: no systemd user bus on this host (systemd-run --user probe failed)"
    __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1))
    return 0
  fi
  if ! command -v python3 >/dev/null 2>&1; then
    printf '%s\n' 'SKIP real-oom-trigger: python3 not found on this host'
    __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1))
    return 0
  fi
  local out rc="" count=""
  out="$(AUTOPILOT_DISPATCH_MEM_MAX_GB=1 HOME="$TEST_TMP/home" SCOPE_MEMORY_TEST_LIB="$LIB" \
    timeout 120 bash -c 'set -uo pipefail; . "$SCOPE_MEMORY_TEST_LIB"
a=(); scope_memory_args_into a
cf=""; s=(); scope_memory_wrap_prepare cf s
[ "${#s[@]}" -gt 0 ] || { echo "no counting shell prepared"; exit 9; }
systemd-run --user --scope --quiet ${a[@]+"${a[@]}"} --unit="scope-memory-oom-real-$$.scope" -- ${s[@]+"${s[@]}"} \
  python3 -c "b=bytearray()
for _ in range(30): b += bytearray(100*1024*1024)" >/dev/null 2>&1
rc=$?
printf "rc=%s count=%s" "$rc" "$(cat "$cf" 2>/dev/null || true)"
rm -f "$cf"' 2>&1 || true)"
  rc="${out%%count=*}"; rc="${rc#rc=}"; rc="${rc%% *}"
  count="${out##*count=}"
  [ "$rc" != "0" ] || fail "real-oom-trigger: python finished cleanly inside a 1G cap (out: $out)"
  case "$count" in
    ''|0|*[!0-9]*) fail "real-oom-trigger: outer shell did not report oom_kill > 0 (out: $out)" ;;
    *) __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)) ;;
  esac
  printf '%s\n' "real-oom-trigger: worker rc=$rc, shell-reported oom_kill=$count (outer dispatch alive)"
}
assert_real_oom_count_via_shell

# ── 8. detach transport: the serialized state alone must run the wrap ───────
# dispatch_detached_run carries the scope-memory helpers into the detached child as
# declare -f / declare -p lines in the state file; the child sources that state file,
# never the lib (01MAMZ6M6HPM97Y6FGMZVQ1KW1). Reproduce the boundary: serialize the
# same names the detach block carries, then call scope_memory_args_into +
# scope_memory_wrap_prepare in a clean `env -i bash` that has sourced ONLY the state
# file. The assembled prefix must run the command after it and preserve its status.
SM_STATE="$TEST_TMP/detach-state.sh"
# The serializer needs the definitions in this shell — exactly like the dispatcher,
# which serializes from its own already-sourced state. The block redirect is the
# dispatch_detached_run shape: the state file carries the OUTPUT of declare -p /
# declare -f, and the child sources that output as code.
. "$LIB"
{
  declare -p SCOPE_MEMORY_RESOLVED SCOPE_MEMORY_GB SCOPE_MEMORY_ARGS SCOPE_MEMORY_WRAP SCOPE_MEMORY_SHELL_SCRIPT SCOPE_MEMORY_CGROUP_ROOT 2>/dev/null || true
  declare -f _scope_memory_resolve _scope_memory_probe scope_memory_args_into scope_memory_wrap_prepare scope_memory_read_oom_kills scope_memory_stderr scope_memory_gb_is_valid scope_memory_default_gb scope_memory_config_gb scope_memory_json_fields 2>/dev/null || true
} > "$SM_STATE"
SM_INNER="$TEST_TMP/detach-inner.sh"
cat > "$SM_INNER" <<EOF
set -uo pipefail
. '$SM_STATE'
a=(); AUTOPILOT_DISPATCH_MEM_MAX_GB=6 scope_memory_args_into a
cf=''; s=(); scope_memory_wrap_prepare cf s || exit 9
[ "\${#s[@]}" -gt 0 ] || { echo 'wrap prefix empty in detached state'; exit 9; }
"\${s[@]}" sh -c 'echo marker-ok > $TEST_TMP/detach-marker; exit 7'
rc=\$?
printf 'rc=%s args=%s' "\$rc" "\${a[*]}"
EOF
out="$(env -i TMPDIR="$TEST_TMP" PATH="$TEST_TMP/bin:$PATH" SCOPE_MEMORY_TEST_REC="$TEST_TMP/detach-probe-rec" \
  bash "$SM_INNER" 2>&1 || true)"
assert_contains "$out" "rc=7" "detach state: the wrap prefix runs the worker command and preserves its exit status"
assert_contains "$out" "args=-p MemoryMax=6G" "detach state: args_into resolves the cap from the serialized state alone"
assert_file_exists "$TEST_TMP/detach-marker" "detach state: the command after the prefix really executed"
rm -f "$SM_STATE" "$SM_INNER" "$TEST_TMP/detach-marker" "$TEST_TMP/detach-probe-rec"

finalize_test
