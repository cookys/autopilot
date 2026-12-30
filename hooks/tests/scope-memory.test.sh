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
  # The probe carries the same bus prefix the real launch will: a seat without
  # the two env variables but with a live /run/user/<uid>/bus must reach the
  # bus here instead of printing SKIP (01MAMZ6M6HPM97Y6FGMZVQ1KW1).
  if ! AUTOPILOT_DISPATCH_MEM_MAX_GB=1 HOME="$TEST_TMP/home" SCOPE_MEMORY_TEST_LIB="$LIB" \
    timeout 30 bash -c 'set -uo pipefail; . "$SCOPE_MEMORY_TEST_LIB"
b=(); scope_memory_bus_prefix_into b
${b[@]+"${b[@]}"} systemd-run --user --scope --quiet -- true' >/dev/null 2>&1; then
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
  declare -p SCOPE_MEMORY_RESOLVED SCOPE_MEMORY_GB SCOPE_MEMORY_ARGS SCOPE_MEMORY_WRAP SCOPE_MEMORY_SHELL_SCRIPT SCOPE_MEMORY_CGROUP_ROOT SCOPE_MEMORY_BUS_PREFIX SCOPE_MEMORY_UNIT 2>/dev/null || true
  declare -f _scope_memory_resolve _scope_memory_probe scope_memory_args_into scope_memory_bus_prefix_into scope_memory_wrap_prepare scope_memory_read_oom_kills scope_memory_stderr scope_memory_gb_is_valid scope_memory_default_gb scope_memory_config_gb scope_memory_json_fields 2>/dev/null || true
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

# ── 9. bus prefix (01MAMZ6M6HPM97Y6FGMZVQ1KW1) ──────────────────────────────
# The agent seat's env carries neither XDG_RUNTIME_DIR nor
# DBUS_SESSION_BUS_ADDRESS, so systemd-run --user could not connect and the cap
# was silently dropped — while /run/user/<uid>/bus was right there. The fix:
# an argv prefix `env XDG_RUNTIME_DIR=… DBUS_SESSION_BUS_ADDRESS=…` for the ONE
# systemd-run call (probe + launch), never exported, never passed into the
# worker (env -i wipes it). Fixture socket via SCOPE_MEMORY_BUS_SOCK (test-only
# override, the way SCOPE_MEMORY_CGROUP_ROOT is one); fake systemd-run records
# its own env so the prefix is observed where it lands.
SM_BIN9="$TEST_TMP/bin9"; mkdir -p "$SM_BIN9" "$TEST_TMP/run-user-dir"
SM_SOCK="$TEST_TMP/run-user-dir/bus"
SM_SOCK_OK=0
if command -v python3 >/dev/null 2>&1; then
  # bind-and-exit leaves the socket file behind: -S and owner both hold.
  if python3 -c "import socket,sys; s=socket.socket(socket.AF_UNIX); s.bind(sys.argv[1])" "$SM_SOCK" 2>/dev/null && [ -S "$SM_SOCK" ]; then
    SM_SOCK_OK=1
  fi
fi
cat > "$SM_BIN9/systemd-run" <<'EOF'
#!/usr/bin/env bash
printf '%s|%s|%s\n' "${XDG_RUNTIME_DIR:-}" "${DBUS_SESSION_BUS_ADDRESS:-}" "$*" >> "${SM_REC:-/dev/null}"
# exec the payload after `--` only when SM_EXEC_PAYLOAD=1 (the launch cases);
# probe calls must fall through to FAKE_SYSTEMD_RUN_RC so an rc=1 fake can
# simulate an unsupported/failed systemd-run.
_sm_payload=0; _sm_args=()
for _sm_a in "$@"; do
  if [ "$_sm_payload" = 1 ]; then _sm_args+=("$_sm_a"); fi
  [ "$_sm_a" = "--" ] && _sm_payload=1
done
if [ "${SM_EXEC_PAYLOAD:-0}" = 1 ] && [ "${_sm_payload:-}" = 1 ] && [ "${#_sm_args[@]}" -gt 0 ]; then exec "${_sm_args[@]}"; fi
exit "${FAKE_SYSTEMD_RUN_RC:-0}"
EOF
chmod +x "$SM_BIN9/systemd-run"

# prefix_bash <body> — fresh shell, both env variables unset (the seat shape),
# fixture socket override; the lib is sourced fresh so the cache is cold.
prefix_bash() { # <body> → stdout; stderr passes through
  PATH="$SM_BIN9:$PATH" HOME="$TEST_TMP/home" SCOPE_MEMORY_TEST_LIB="$LIB" \
  SCOPE_MEMORY_BUS_SOCK="$SM_SOCK" SM_REC="${SM_REC:-$TEST_TMP/rec9}" \
    bash -c "set -uo pipefail; unset XDG_RUNTIME_DIR DBUS_SESSION_BUS_ADDRESS AUTOPILOT_DISPATCH_MEM_MAX_GB; . \"\$SCOPE_MEMORY_TEST_LIB\"; $1"
}

# the green check shared by the real lib and the stripped mutant: the resolved
# prefix names the fixture socket's dir + address
prefix_green_check() { # → 0 when the prefix is right AND nothing was exported
  local out
  out="$(prefix_bash 'p=(); scope_memory_bus_prefix_into p
printf "%s|%s|%s" "${p[0]}" "${p[1]}" "${p[2]}"
printf "/%s" "${XDG_RUNTIME_DIR:-}"
printf "/%s" "${DBUS_SESSION_BUS_ADDRESS:-}"')" || return 1
  [ "$out" = "env|XDG_RUNTIME_DIR=$TEST_TMP/run-user-dir|DBUS_SESSION_BUS_ADDRESS=unix:path=$SM_SOCK//" ]
}

if [ "$SM_SOCK_OK" -eq 1 ]; then
  : > "${SM_REC:-$TEST_TMP/rec9}"
  if prefix_green_check; then
    __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1))
  else
    fail "bus prefix: expected env XDG_RUNTIME_DIR=<sockdir> DBUS_SESSION_BUS_ADDRESS=unix:path=<sock>, nothing exported"
  fi
  # negative control: strip the implementation (always-empty stub) → red
  if prefix_bash 'scope_memory_bus_prefix_into() { eval "$1=()"; }; p=(); scope_memory_bus_prefix_into p; printf "%s" "${#p[@]}"' | grep -q '^0$'; then
    __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1))
  else
    fail "bus prefix negative control: the always-empty stub must turn the green check red"
  fi
else
  printf '%s\n' 'SKIP bus-prefix cases: no python3 to leave a fixture unix socket'
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1))
fi

# env already carries a setting → empty prefix (never override), socket ignored
res="$(prefix_bash 'XDG_RUNTIME_DIR=/custom p=(); scope_memory_bus_prefix_into p; printf "%s" "${#p[@]}"' 2>/dev/null || true)"
assert_eq "$res" "0" "bus prefix: XDG_RUNTIME_DIR already set → empty prefix (no override)"
res="$(prefix_bash 'DBUS_SESSION_BUS_ADDRESS=unix:path=/custom p=(); scope_memory_bus_prefix_into p; printf "%s" "${#p[@]}"' 2>/dev/null || true)"
assert_eq "$res" "0" "bus prefix: DBUS_SESSION_BUS_ADDRESS already set → empty prefix (no override)"
# no socket → empty prefix, and the probe then fails into the existing
# one-line no-cap explanation (照舊)
SM_SOCK="$TEST_TMP/nosuch-sock"
res="$(prefix_bash 'p=(); scope_memory_bus_prefix_into p; printf "%s" "${#p[@]}"' 2>/dev/null || true)"
assert_eq "$res" "0" "bus prefix: no socket → empty prefix"
SM_SOCK="$TEST_TMP/run-user-dir/bus"
out="$(SCOPE_MEMORY_BUS_SOCK="$TEST_TMP/nosuch-sock" FAKE_SYSTEMD_RUN_RC=1 SM_REC="$TEST_TMP/rec-nosock" \
  PATH="$SM_BIN9:$PATH" HOME="$TEST_TMP/home" SCOPE_MEMORY_TEST_LIB="$LIB" \
  bash -c "set -uo pipefail; unset XDG_RUNTIME_DIR DBUS_SESSION_BUS_ADDRESS; . \"\$SCOPE_MEMORY_TEST_LIB\"; a=(); AUTOPILOT_DISPATCH_MEM_MAX_GB=6 scope_memory_args_into a; printf \"%s\" \"\${a[*]}\"" 2>&1 || true)"
assert_contains "$out" "systemd-run 不支援記憶體上限參數，派工不設記憶體上限" "no socket: probe fails → the existing no-cap line, dispatch unchanged"
assert_not_contains "$out" "MemoryMax=" "no socket: properties stay empty (no cap, as before)"

# the probe carries the same prefix (fixture socket, env vars unset)
if [ "$SM_SOCK_OK" -eq 1 ]; then
  SM_REC="$TEST_TMP/probe9"; : > "$SM_REC"
  prefix_bash 'a=(); AUTOPILOT_DISPATCH_MEM_MAX_GB=6 scope_memory_args_into a' >/dev/null 2>&1 || true
  probe_line="$(grep -- '-- true' "$SM_REC" | head -1)"
  assert_contains "$probe_line" "$TEST_TMP/run-user-dir" "probe: systemd-run reached through the bus prefix (its env carries XDG_RUNTIME_DIR)"
  rm -f "$SM_REC"
fi

# ── 9b. background path over the detach boundary: state file alone must ─────
#    assemble the wrapped launch (MemoryMax), the worker env must be clean of
#    the two bus variables, and the counting shell must stay in the shape.
SM_STATE2="$TEST_TMP/detach-state2.sh"
{
  declare -p SCOPE_MEMORY_RESOLVED SCOPE_MEMORY_GB SCOPE_MEMORY_ARGS SCOPE_MEMORY_WRAP SCOPE_MEMORY_SHELL_SCRIPT SCOPE_MEMORY_CGROUP_ROOT SCOPE_MEMORY_BUS_PREFIX SCOPE_MEMORY_UNIT 2>/dev/null || true
  declare -f _scope_memory_resolve _scope_memory_probe scope_memory_args_into scope_memory_bus_prefix_into scope_memory_wrap_prepare scope_memory_read_oom_kills scope_memory_stderr scope_memory_gb_is_valid scope_memory_default_gb scope_memory_config_gb scope_memory_json_fields 2>/dev/null || true
} > "$SM_STATE2"
SM_REC2="$TEST_TMP/rec-launch9"; : > "$SM_REC2"
SM_INNER2="$TEST_TMP/detach-inner2.sh"
cat > "$SM_INNER2" <<EOF
set -uo pipefail
export SM_REC='$SM_REC2' SM_EXEC_PAYLOAD=1 SCOPE_MEMORY_BUS_SOCK='$SM_SOCK'
. '$SM_STATE2'
a=(); AUTOPILOT_DISPATCH_MEM_MAX_GB=6 scope_memory_args_into a          # resolve+probe (probe lands in \$SM_REC2)
p=(); scope_memory_bus_prefix_into p
cf=''; s=(); scope_memory_wrap_prepare cf s || exit 9
[ "\${#a[@]}" -gt 0 ] || { echo 'no cap args'; exit 9; }
[ "\${#s[@]}" -gt 0 ] || { echo 'no counting shell'; exit 9; }
[ "\${#p[@]}" -gt 0 ] || { echo 'no bus prefix'; exit 9; }
setsid --wait "\${p[@]}" systemd-run --user --scope --quiet --expand-environment=no \${a[@]+"\${a[@]}"} --unit="hetero-test-bg-$$.scope" -- \${s[@]+"\${s[@]}"} env -i PATH="$SM_BIN9:/usr/bin:/bin" HOME="$TEST_TMP/home" bash -c 'printenv > '"$TEST_TMP"'/worker-env9; exit 7' >/dev/null 2>&1
rc=\$?
printf 'rc=%s unit=%s' "\$rc" "hetero-test-bg-$$.scope"
EOF
if [ "$SM_SOCK_OK" -eq 1 ]; then
  out="$(env -i TMPDIR="$TEST_TMP" PATH="$SM_BIN9:$PATH" \
    setsid bash "$SM_INNER2" 2>&1 || true)"
  assert_contains "$out" "rc=7" "bg state: wrapped launch runs the worker and preserves its exit status"
  launch_rec="$(cat "$SM_REC2" 2>/dev/null || true)"
  assert_contains "$launch_rec" "MemoryMax=6G" "bg state: the launch command carries MemoryMax"
  assert_contains "$launch_rec" "$TEST_TMP/run-user-dir" "bg state: systemd-run itself reached the bus through the prefix"
  worker_env="$(cat "$TEST_TMP/worker-env9" 2>/dev/null || true)"
  assert_not_contains "$worker_env" "XDG_RUNTIME_DIR=" "bg state: worker env has no XDG_RUNTIME_DIR (env -i wiped the prefix vars)"
  assert_not_contains "$worker_env" "DBUS_SESSION_BUS_ADDRESS=" "bg state: worker env has no DBUS_SESSION_BUS_ADDRESS"
  rm -f "$SM_REC2" "$TEST_TMP/worker-env9"
else
  printf '%s\n' 'SKIP 9b bg-state wrap case: no python3 fixture socket on this host'
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1))
fi
rm -f "$SM_STATE2" "$SM_INNER2"

# ── 9c. static wiring on the real files, each with a stripped-copy control ──
H="$REPO_ROOT/scripts/dispatch-hetero.sh"
RW_BODY="$TEST_TMP/run-worker-body.txt"
sed -n '/^run_worker() {/,/^}/p' "$H" > "$RW_BODY"
[ -s "$RW_BODY" ] || fail "static: run_worker body not extracted from dispatch-hetero.sh"

# (1) no cap → the launch lines are byte-identical to the pre-change ones
check_nocap_verbatim() { grep -F -e 'setsid env -i ${WORKER_ENV_ARGS[@]+"${WORKER_ENV_ARGS[@]}"} "$@" >>"$LOG" 2>&1 &' "$1" >/dev/null && grep -F -e 'setsid --wait env -i ${WORKER_ENV_ARGS[@]+"${WORKER_ENV_ARGS[@]}"} "$@" >>"$LOG" 2>&1 &' "$1" >/dev/null; }
if check_nocap_verbatim "$RW_BODY"; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1))
else
  fail "static: the no-cap setsid launch lines changed (they must stay verbatim)"
fi
# (2) the wrapped launch exists in both setsid paths, behind the cap gate
check_wrap() {
  grep -F -e 'if [ "${#_mem_args[@]}" -gt 0 ]; then' "$1" | wc -l | grep -q '^2$' || return 1
  grep -F -e 'setsid ${_bus_pfx[@]+"${_bus_pfx[@]}"} systemd-run --user --scope --quiet --expand-environment=no' "$1" >/dev/null || return 1
  grep -F -e 'setsid --wait ${_bus_pfx[@]+"${_bus_pfx[@]}"} systemd-run --user --scope --quiet --expand-environment=no' "$1" >/dev/null || return 1
  return 0
}
if check_wrap "$RW_BODY"; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1))
else
  fail "static: the capped setsid wraps (background + foreground) are missing or not gated on the cap"
fi
# (3) unit names unique per path and per dispatch ($$)
check_unit_names() { grep -F -e 'SCOPE_MEMORY_UNIT="hetero-${BRANCH//[\/@]/-}-bg-$$.scope"' "$1" >/dev/null && grep -F -e 'SCOPE_MEMORY_UNIT="hetero-${BRANCH//[\/@]/-}-fg-$$.scope"' "$1" >/dev/null; }
if check_unit_names "$RW_BODY"; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1))
else
  fail "static: wrapped scope unit names must be bg/fg-qualified and end with \$\$ (unique per dispatch)"
fi
# (4) the setsid wrap's oom read runs after the wait, before reap_container
check_setsid_read() { grep -F -e 'scope_memory_read_oom_kills "$SCOPE_MEMORY_UNIT"' "$1" >/dev/null; }
if check_setsid_read "$H"; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1))
else
  fail "static: the setsid wrap's oom read (SCOPE_MEMORY_UNIT) is missing"
fi
# (5) detach boundary carries the new function and variables
check_detach_boundary() {
  grep -q 'declare -p SCOPE_MEMORY_RESOLVED SCOPE_MEMORY_GB SCOPE_MEMORY_ARGS SCOPE_MEMORY_WRAP SCOPE_MEMORY_SHELL_SCRIPT SCOPE_MEMORY_CGROUP_ROOT SCOPE_MEMORY_BUS_PREFIX SCOPE_MEMORY_UNIT ' "$1" || return 1
  grep -q 'declare -f _scope_memory_resolve _scope_memory_probe scope_memory_args_into scope_memory_bus_prefix_into ' "$1" || return 1
  return 0
}
if check_detach_boundary "$H"; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1))
else
  fail "static: the detach state file must carry SCOPE_MEMORY_BUS_PREFIX/SCOPE_MEMORY_UNIT and scope_memory_bus_prefix_into"
fi

# (6) negative controls: strip each piece from copies → the same checks go red
sed -e '/setsid env -i ${WORKER_ENV_ARGS\[@\]+"${WORKER_ENV_ARGS\[@\]}"} "$@" >>"$LOG" 2>&1 &/d' "$RW_BODY" > "$TEST_TMP/nocap-strip.txt"
if check_nocap_verbatim "$TEST_TMP/nocap-strip.txt"; then
  fail "negative control: stripping the no-cap launch lines must turn check (1) red"
else
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1))
fi
sed -e 's/setsid ${_bus_pfx\[@\]+"${_bus_pfx\[@\]}"} systemd-run --user --scope --quiet --expand-environment=no/no-cap-launch-line/' "$RW_BODY" > "$TEST_TMP/wrap-strip.txt"
if check_wrap "$TEST_TMP/wrap-strip.txt"; then
  fail "negative control: stripping the wrapped launch must turn check (2) red"
else
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1))
fi
sed -e 's/-bg-$$.scope/-bg.scope/' -e 's/-fg-$$.scope/-fg.scope/' "$RW_BODY" > "$TEST_TMP/unit-strip.txt"
if check_unit_names "$TEST_TMP/unit-strip.txt"; then
  fail "negative control: dropping \$\$ from the unit names must turn check (3) red"
else
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1))
fi
sed -e '/scope_memory_read_oom_kills "$SCOPE_MEMORY_UNIT"/d' "$H" > "$TEST_TMP/read-strip.txt"
if check_setsid_read "$TEST_TMP/read-strip.txt"; then
  fail "negative control: stripping the setsid oom read must turn check (4) red"
else
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1))
fi
sed -e 's/ SCOPE_MEMORY_BUS_PREFIX SCOPE_MEMORY_UNIT / /' -e 's/ scope_memory_bus_prefix_into / /' "$H" > "$TEST_TMP/boundary-strip.txt"
if check_detach_boundary "$TEST_TMP/boundary-strip.txt"; then
  fail "negative control: stripping the detach-boundary names must turn check (5) red"
else
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1))
fi
rm -f "$RW_BODY" "$TEST_TMP/nocap-strip.txt" "$TEST_TMP/wrap-strip.txt" "$TEST_TMP/unit-strip.txt" "$TEST_TMP/read-strip.txt" "$TEST_TMP/boundary-strip.txt"

# ── 10. memcap follow-up (01MAMZ6M6HPM97Y6FGMZVQ1KW1): leading-zero cap,
#    systemd unit-name sanitization, OOM-count propagation ───────────────────
res="$(args_of 01 '-')"
assert_contains "$res" "-p MemoryMax=1G" "env=01 → normalized to MemoryMax=1G"
assert_not_contains "$res" "MemoryMax=01G" "env=01 → no MemoryMax=01G (invalid JSON number)"

# all four unit names sanitize both / and @
assert_eq "$(grep -c -F 'hetero-${BRANCH//[\/@]/-}' "$H")" "4" "unit names: all four use hetero-\${BRANCH//[\\/@]/-}"
assert_eq "$(grep -c -F 'hetero-${BRANCH//\//-}' "$H" || true)" "0" "unit names: no hetero-\${BRANCH//\\//-} remains"

# OOM read + JSON-field propagation in foreman / codex-transport / author
check_oom_read() { grep -q 'scope_memory_read_oom_kills' "$1"; }
check_json_fields() { grep -q 'scope_memory_json_fields' "$1"; }
for f in "$REPO_ROOT/scripts/dispatch-foreman.sh" "$REPO_ROOT/scripts/lib/dispatch-author-codex-transport.sh"; do
  if check_oom_read "$f"; then __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)); else fail "OOM read missing in $f"; fi
done
for f in "$REPO_ROOT/scripts/dispatch-author.sh" "$REPO_ROOT/scripts/dispatch-foreman.sh"; do
  if check_json_fields "$f"; then __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)); else fail "scope_memory_json_fields missing in $f"; fi
done
# negative controls: stripping the call line from a copy turns the check red
sed -e '/scope_memory_read_oom_kills/d' "$REPO_ROOT/scripts/dispatch-foreman.sh" > "$TEST_TMP/oom-strip-foreman.sh"
if check_oom_read "$TEST_TMP/oom-strip-foreman.sh"; then fail "negative control: stripped foreman OOM read still passes"; else __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)); fi
sed -e '/scope_memory_read_oom_kills/d' "$REPO_ROOT/scripts/lib/dispatch-author-codex-transport.sh" > "$TEST_TMP/oom-strip-transport.sh"
if check_oom_read "$TEST_TMP/oom-strip-transport.sh"; then fail "negative control: stripped transport OOM read still passes"; else __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)); fi
sed -e '/scope_memory_json_fields/d' "$REPO_ROOT/scripts/dispatch-author.sh" > "$TEST_TMP/json-strip-author.sh"
if check_json_fields "$TEST_TMP/json-strip-author.sh"; then fail "negative control: stripped author json_fields still passes"; else __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)); fi
sed -e '/scope_memory_json_fields/d' "$REPO_ROOT/scripts/dispatch-foreman.sh" > "$TEST_TMP/json-strip-foreman.sh"
if check_json_fields "$TEST_TMP/json-strip-foreman.sh"; then fail "negative control: stripped foreman json_fields still passes"; else __TEST_PASS_COUNT=$((__TEST_PASS_COUNT+1)); fi

finalize_test
