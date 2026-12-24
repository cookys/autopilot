#!/usr/bin/env bash
. "$(dirname "$0")/../../hooks/tests/isolate-entry.sh"
# dispatch-ticket.test.sh — tests for scripts/dispatch-ticket.sh (the one-line dispatch entry).
#
# The external world is fake: a fake `fleet` (PATH-prepended stub printing a fixed ticket JSON
# with warning lines in front, via AUTOPILOT_FLEET_BIN) and a fake ticket-run (records its argv
# via DISPATCH_TICKET_TICKET_RUN). A fake resolve-dispatch (DISPATCH_TICKET_RESOLVE_DISPATCH)
# answers the seat for whichever --role it is asked (implementer or foreman). No real fleet, no
# real engine, no real repo is touched: HOME, AUTOPILOT_HOME and AUTOPILOT_DISPATCH_RUNS_DIR
# all point inside the test sandbox.
#
# Cases:
#   1. a complete ticket --dry-run: exit 0, the written brief carries the done_when items
#      verbatim, needs_spec=false, and NOTHING is dispatched (the fake ticket-run's argv log
#      stays empty).
#   2. a ticket missing done_when --dry-run: exit 0, needs_spec=true, role=foreman on the
#      output line, the fake resolver was asked --role foreman, the brief's FIRST content
#      header is 「先補齊驗收條件寫回單上，再交本機實作」 (the foreman hands implementation
#      to the local implementer; the brief never tells it to implement itself), and the
#      branch is `foreman/<id8>`.
#   3. a real start: the fake ticket-run is called exactly twice — the FIRST call is the
#      synchronous precheck's --dry-run, the SECOND the detached launch WITHOUT --dry-run,
#      its arguments exactly the precheck's minus --dry-run (one argument array feeds both);
#      the launch's arguments are compared LOSSLESSLY — one NUL-terminated record per
#      argument (the flattened `$*` line cannot tell a split space-bearing argument apart),
#      exercised both on the plain path and on a space-bearing --repo-root; the stdout JSON
#      line carries job/ticket/branch/brief/role/needs_spec. Each special-path shape (the
#      space-bearing and the newline-suffixed --repo-root) captures its OWN private precheck
#      AND launch NUL records and compares them element by element: launch = precheck minus
#      exactly one final --dry-run (special-path-precheck-parity — a launch-only inspection
#      stays green when the precheck approved a DIFFERENT array).
#   4. a refused pre-launch precheck (the fake ticket-run exits non-zero on its --dry-run
#      call): NOTHING is dispatched (the fake is called exactly once and that call is dry),
#      stderr carries `blocked:` with the guard's own first STDERR line verbatim plus one
#      `try:` line from the guard table, exit 5. Shapes: an unknown refusal (fallback try
#      line), a pre-created branch (the resolve-dispatch --emit-command try line), a dirty
#      worktree (the ticket-run rerun try line), a space-bearing repo-root path (the try
#      line quotes it), a branch refusal under a space-bearing HOME (the try line quotes
#      the resolver AND brief paths — the resolver-quoting negative control), stdout noise
#      before the guard (the blocked text stays stderr), ticket-run exit 126/127 (never
#      converted to success), and empty stderr (fallback).
#   5. the fixed rule (no --rerun): a FAILED-terminal job (impl_failed, no guard line) bounces
#      a real invocation (exit 1, nothing dispatched, nothing moved); stderr carries the old
#      job's terminal state AND one copy-pasteable `mv` command moving the job file and its
#      dispatch log to <name>.prev.<epoch>. Negative control: auto-move the old job inside the
#      script (the removed --rerun archive) — the "job kept as-is" assertion goes RED.
#   5b. dry_run preview fall-through (dry-run-dead-end): a dry_run job file WITHOUT a
#      dispatch log is a stale preview — the normal launch proceeds (exit 0, fake ticket-run
#      called twice: precheck + launch); a dry_run job WITH a log is NOT a stale preview and
#      is refused like the rest (exit 1, nothing moved). Negative control: drop the
#      no-log exception — the logless preview bounces and the launch assertions go RED.
#   6. nested-items-regression: done_when_items shaped as an object containing an items array
#      (done_when absent) is COMPLETE — needs_spec=false, the items verbatim, no foreman
#      header (the previous direct-array-only fallback routed these tickets to the foreman).
#   7. merged-without-log: a merged job whose dispatch log was removed is still rejected
#      (exit 1, nothing dispatched, nothing moved) — the terminal check reads the job file
#      alone, before any log. Negative control: gate the whole terminal reading on a readable
#      dispatch log — the merged job skips the check, launches, and the exit-1 assertion
#      goes RED.
#   8. the fixed rule over every non-preview terminal: a RUNNING job, an unparseable job
#      file, a missing terminal field, an unknown terminal value, and an unreadable
#      dispatch log all exit 1 with the reason on stderr, dispatch nothing, and preserve the
#      job's files. A RUNNING job is STATE-AWARE: the RUNNING line alone (no mv line, no
#      replacement instruction — defer until the live run ends). A guard-refused job (guard
#      line on the log) stays exit 5 — the guard condition must be cleared first — and
#      prints the mv line beside the guard text (the guard text is historical: the fallback
#      invocation repeats the refusal, so the replacement command must be in the same
#      breath). Negative control: restore the old fall-through where an
#      unparseable/unreadable-state job launches anyway — those shapes launch and the
#      exit-1 assertions go RED.
#   9. the per-ticket serialization lock (dispatch-serialization): a real invocation holds
#      a non-blocking flock on <runs dir>/dispatch-ticket-<id>.lock from the existing-job
#      check through the publication of the launch marker. An external holder makes the
#      invocation bounce (exit 1, nothing dispatched, job file untouched); once released,
#      a fresh invocation launches; an in-flight invocation (the fake runner holds and
#      announces it with a ready file — the contention is synchronized on the OBSERVED
#      hold, never on a fixed sleep) makes a competing invocation bounce, the first
#      invocation completes while the runner is still alive, and the lock is reacquirable
#      after it. Negative controls: remove the dispatch_lock call — the competing
#      invocation launches and the exit-1 / dispatches-nothing assertions go RED; let the
#      detached child inherit the lock descriptor (drop {DISPATCH_LOCK_FD}>&- on the launch
#      branches) — the lock stays held past the first invocation and the post-run
#      reacquisition assertion goes RED.
#   10. lock initialization that fails refuses the dispatch (silent-lock-bypass): a
#      directory occupying the lock-file path in an otherwise writable runs dir makes the
#      lock open fail — the script refuses with an explicit diagnostic (exit 4, nothing
#      dispatched), never a silent success that lets concurrent launches bypass
#      serialization. Negative control: restore the silent success (`DISPATCH_LOCK_FD="";
#      return 0` on open failure) — the invocation launches and the exit-4 /
#      nothing-dispatched assertions go RED.
#   11. seat-pass-through (engine-seat-args): the resolver's runner AND endpoint pass
#      through to ticket-run beside the model — the printed command (and the launch's argv
#      records) carry --impl-runner local and --impl-endpoint my_ep beside --impl-model
#      my_model; an empty runner/endpoint in the resolver's row is simply not passed.
#      Negative control: revert build_launch_args to the model-only `LAUNCH_ARGS+=(--impl-
#      model ...)` line (drop the --impl-runner/--impl-endpoint appends) — this case's
#      runner/endpoint assertions go RED.
#   11d. lossy-field-serialization: the seat fields are NUL-delimited records read straight
#      into an array — a model carrying an embedded newline stays ONE record (the launch's
#      NUL argv record carries the newline verbatim), and the resolver's empty endpoint is
#      still not passed. Negative control: restore the newline join + sed -n 1p/2p/3p re-split
#      — the model record splits at the newline and the endpoint shifts into place, so the
#      "no --impl-endpoint" and verbatim-model assertions go RED.
#   11e. nul-in-field: a resolver row whose model carries a decoded \u0000 (JSON escape) is
#      INVALID output — the decoded NUL would collide with the record separator, splitting
#      the model at the NUL and shifting "ep" into the endpoint slot (the launch received
#      model "m" and a spurious --impl-endpoint ep). The decoder rejects any field containing
#      a NUL and emits the three-empty-record fallback, so the launch carries NO seat flag.
#      Negative control: drop the NUL check in the decoder (restore the bare join) — this
#      case's three "no --impl-* record" assertions go RED (this file demonstrates it: the
#      case is RED before the fix, GREEN after).
#   15. gap 1 --base <ref> (continue an existing branch, the lane.sh LANE_BASE case): <ref>
#      rides the printed command, the brief's 分支/base contract line and the launch's NUL
#      argv records as one pair; omitted keeps origin/develop (cases 3/13). Negative control:
#      revert `base="${BASE_REF:-origin/develop}"` to `base="origin/develop"` — this case's
#      --base assertions go RED.
#
# Negative control (NOT run by this file — the pipeline runs it):
#   case 2 — delete the foreman routing in dispatch-ticket.sh (the `role="foreman"` branch
#   in the needs_spec block): case 2's Role/branch/resolver-role assertions must go RED.
#   case 3 special paths — revert the wrapper's argument serialization from %q to %s:
#   the spaces shape's expected-array and repo-root-record assertions AND the newline
#   shape's verbatim-bytes assertions must go RED (the parity checks go RED with them).
#   case 4 — delete the precheck block (the `timeout ... --dry-run` call and its
#   non-zero branch): case 4's "nothing dispatched" and blocked/try assertions must go
#   RED (the fake ticket-run would be launched and exit 0).
#   case 4 branch-exists quoting — revert guard_try_cmd's branch-exists printf from
#   %q to %s: the spaces-in-path branch refusal's resolver-path and brief-path quoting
#   assertions must go RED (the unquoted paths paste into wrong words).
#   case 2 (done_when shape) — restore the old `o.done_when ?? o.done_when_items` selection:
#   the real-shape ticket (done_when {total,checked} counts + done_when_items texts) yields
#   zero items and the foreman path takes over, so the real-shape item assertions go RED.
#   case 5 — auto-move the old job inside the script instead of refusing with the mv line
#   (the removed --rerun archive shape): case 5's "job kept as-is" and "no archive created"
#   assertions go RED.
#   case 5b — drop the dry_run-without-log fall-through (refuse EVERY existing job file):
#   the logless preview bounces and case 5b's launch assertions go RED.
#   case 6 — restrict the fallback to a direct array only (`fromItems(o.done_when_items)`
#   without the object-with-items extraction): the nested done_when_items shape yields zero
#   items, needs_spec flips to true and the foreman header reappears — case 6 goes RED.
#   case 7 — re-require the dispatch log for the terminal reading (`-e "$out_file"` plus
#   `[ -r "$dispatch_log" ]` gating the whole block): a merged job with no log skips the
#   terminal check entirely and launches — case 7's exit-1 / dispatches-nothing assertions
#   go RED.
#   case 8 — drop the terminal_class/refusal branches (restore the old fall-through where a
#   non-merged, unparseable or unreadable-state job launches anyway): every case-8 shape
#   launches and the exit-1 / reason / dispatches-nothing assertions go RED.
#   cases 3/5b (detached-launch-race) — replace the bounded wait_for_log_lines poll with
#   a fixed `sleep 1`: on a loaded host the second (launch) record is not there yet, so the
#   assertions read only the precheck's call and go RED (the wait ends on the OBSERVED record,
#   never on a guessed duration).
#   case 9 — remove the dispatch_lock call before the existing-job check (or make it
#   blocking): the competing invocation in 9a/9c launches instead of bouncing, and the
#   exit-1 / dispatches-nothing / job-file-untouched assertions go RED.
#   case 9c (lock-fd-close) — drop the {DISPATCH_LOCK_FD}>&- redirect on the launch
#   branches (restore ${VAR}>&-, let the detached child inherit the lock descriptor): the
#   wrapper keeps the lock for the whole run, so (1) the fresh post-exit invocation in 9c
#   — attempted while the runner is STILL alive on its announced launch hold — bounces
#   (exit 1) instead of launching, and (2) the runner's own recorded fd table names the
#   lock file: the wrapper-holds-lock and post-run reacquisition assertions go RED.
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
. "$REPO_ROOT/scripts/lib/test-git-env.sh"
SCRIPT="$REPO_ROOT/scripts/dispatch-ticket.sh"
if [ ! -f "$SCRIPT" ]; then
  echo "FAIL [dispatch-ticket] scripts/dispatch-ticket.sh does not exist" >&2
  exit 1
fi

# A writable temp root for the sandbox. Do NOT trust mktemp's default: the verify command runs
# under `env -u TMPDIR` on hosts where /tmp is read-only, so probe and fall back.
mk_sandbox_root() {
  local candidate
  for candidate in "${TMPDIR:-}" "/tmp" "/dev/shm" "${XDG_RUNTIME_DIR:-}"; do
    [ -n "$candidate" ] || continue
    [ -d "$candidate" ] || continue
    mktemp -d "$candidate/dispatch-ticket-test-XXXXXX" 2>/dev/null && return 0
  done
  return 1
}
TMP_ROOT="$(mk_sandbox_root)" || { echo "FAIL [dispatch-ticket] no writable temp root for the test sandbox" >&2; exit 1; }
export TMPDIR="$TMP_ROOT/tmp"
trap 'rm -rf "$TMP_ROOT"' EXIT

PASS=0
FAIL=0
assert_eq() {
  local name="$1" expected="$2" actual="$3"
  if [ "$expected" = "$actual" ]; then
    PASS=$((PASS + 1))
  else
    echo "FAIL ($name): expected '$expected', got '$actual'" >&2
    FAIL=$((FAIL + 1))
  fi
}
assert_contains() {
  local name="$1" haystack="$2" needle="$3"
  case "$haystack" in
    *"$needle"*) PASS=$((PASS + 1)) ;;
    *) echo "FAIL ($name): '$needle' not found in output" >&2; FAIL=$((FAIL + 1)) ;;
  esac
}
assert_not_contains() {
  local name="$1" haystack="$2" needle="$3"
  case "$haystack" in
    *"$needle"*) echo "FAIL ($name): unexpected '$needle' in output" >&2; FAIL=$((FAIL + 1)) ;;
    *) PASS=$((PASS + 1)) ;;
  esac
}
# Bounded wait for the detached fake's SECOND recorded call (detached-launch-race): the fake
# ticket-run runs detached, so its launch record lands asynchronously. A fixed `sleep 1` reads
# the log whenever the machine feels like it — on a loaded host the launch record is not there
# yet (the assertion sees only the precheck) or a LATER case's log reset races a delayed call.
# Poll the log until it holds at least $2 lines (bounded by $1 attempts of 0.1s — at most 10s
# by default), then the caller reads it. Never a fixed sleep: the wait ends on the OBSERVED
# record, not on a guessed duration.
wait_for_log_lines() { # <max attempts> <file> <min lines> — returns 0 when the file has >= min lines
  local attempts="$1" file="$2" min="$3" i lines
  for ((i = 0; i < attempts; i++)); do
    lines=0
    [ -f "$file" ] && lines="$(wc -l < "$file" | tr -d ' ')"
    [ "${lines:-0}" -ge "$min" ] && return 0
    sleep 0.1
  done
  return 1
}
# Bounded wait for ONE observable artifact (lock-window synchronization): a contention test
# must never infer lock ownership from a fixed sleep — on a loaded host the holder may not
# have taken the lock yet (the contention assertion passes vacuously) or may already be gone
# (a healthy script fails). Poll until $2 exists (a directory when $3 = d), bounded by $1
# attempts of 0.1s. Never a fixed sleep: the wait ends on the OBSERVED artifact.
wait_for_path() { # <max attempts> <path> [""|d] — returns 0 once the path exists
  local attempts="$1" path="$2" kind="${3:-}" i
  for ((i = 0; i < attempts; i++)); do
    if [ -n "$kind" ]; then
      [ "$kind" = "d" ] && [ -d "$path" ] && return 0
    else
      [ -e "$path" ] && return 0
    fi
    sleep 0.1
  done
  return 1
}
# Precheck/launch parity: the launch's NUL-delimited argv records must be EXACTLY the
# precheck's records with exactly one trailing --dry-run removed. A launch-only inspection
# cannot catch a precheck that approved a DIFFERENT argument array; comparing the two
# element by element catches it. Both files are read with mapfile -d '' (command
# substitution would strip the NUL records). Writes PARITY_RC (0 = parity holds).
parity_check() { # <name> <pre-file> <launch-file>
  local name="$1" pre_file="$2" launch_file="$3"
  local pre launch n i=0 drift=0
  mapfile -d '' pre < "$pre_file"
  mapfile -d '' launch < "$launch_file"
  n=${#launch[@]}
  [ "${#pre[@]}" -eq $(( n + 1 )) ] || drift=1
  while [ "$drift" -eq 0 ] && [ "$i" -lt "$n" ]; do
    [ "${pre[$i]}" = "${launch[$i]}" ] || drift=1
    i=$((i + 1))
  done
  [ "$drift" -eq 0 ] && [ "${pre[$i]}" = "--dry-run" ] || drift=1
  PARITY_RC=$drift
  assert_eq "$name" "0" "$drift"
}

# ---- sandbox ------------------------------------------------------------------------------------------
export HOME="$TMP_ROOT/home"
mkdir -p "$HOME" "$TMPDIR" "$TMP_ROOT/runs" "$TMP_ROOT/bin"
export AUTOPILOT_HOME="$TMP_ROOT/home/.autopilot"
export AUTOPILOT_DISPATCH_RUNS_DIR="$TMP_ROOT/runs"

# Two valid ULIDs (26 chars, Crockford base32).
ID_FULL="01VMF69A86789ABCDEFGHJKMNP"
ID_NODW="01HYCFNP66789ABCDEFGHJKMNP"
# Branch the script derives: <role>/<last 8 chars of the id, lowercased>.
BRANCH_FULL="feat/$(printf '%s' "$ID_FULL" | tr 'A-Z' 'a-z' | tail -c 8)"
BRANCH_NODW="foreman/$(printf '%s' "$ID_NODW" | tr 'A-Z' 'a-z' | tail -c 8)"
# The done_when item texts case 1 asserts verbatim.
DW1="dry-run exit 0 且 brief 含 done_when 原文"
DW2="真派出印 job 編號，並附看門計數讀數"

# ---- fake fleet ---------------------------------------------------------------------------------------
# Prints warning lines on stderr (the real fleet does this before JSON), then the ticket JSON
# from $FAKE_TICKET_JSON. Every call appends one line to $FLEET_LOG.
cat > "$TMP_ROOT/bin/fleet" <<'FAKE_FLEET'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$FLEET_LOG"
echo "ts=fake fleet-courierd: warning: unknown config key \`broker_cmd\` ignored" >&2
cat "$FAKE_TICKET_JSON"
FAKE_FLEET
chmod +x "$TMP_ROOT/bin/fleet"
export FLEET_LOG="$TMP_ROOT/fleet-log.txt"
: > "$FLEET_LOG"

cat > "$TMP_ROOT/ticket-full.json" <<EOF
{
  "task_id": "$ID_FULL",
  "title": "做一行派出入口",
  "body": "目標：本單。主線只下指令，工具自動帶入目標、done_when、repo。",
  "done_when_items": [
    {"text": "$DW1", "checked": false},
    {"text": "$DW2", "checked": false}
  ]
}
EOF

cat > "$TMP_ROOT/ticket-nodw.json" <<EOF
{
  "task_id": "$ID_NODW",
  "title": "缺 done_when 的單",
  "body": "目標：補齊驗收條件再實作。",
  "done_when_items": []
}
EOF

# ---- fake ticket-run -----------------------------------------------------------------------------------
# Records one line of its argv per call; on a --dry-run call exits with $FAKE_TR_PRECHECK_RC
# (default 0) after printing $FAKE_TR_PRECHECK_ERR to stderr, so a test can make the
# synchronous pre-launch precheck refuse. On a real call it writes a terminal-state JSON to
# --out so the job file exists; exits $FAKE_TR_RC (default 0).
#
# Lossless argv records: EVERY call appends one NUL-terminated entry per argument to a
# SEPARATE file — the --dry-run (precheck) call to $FAKE_TR_ARGS_PRE, the real launch to
# $FAKE_TR_ARGS_LAUNCH. A flattened `$*` log reads identically when one space-bearing
# argument is split into several; NUL records do not. The records are the detached runner's
# OWN arguments — never the wrapper script read back through /proc (unavailable on hosts
# without readable procfs, which made the old snapshot silently skip).
cat > "$TMP_ROOT/bin/ticket-run-fake.sh" <<'FAKE_TR'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$FAKE_TR_LOG"
_dry=0
for _a in "$@"; do [ "$_a" = "--dry-run" ] && _dry=1; done
if [ "$_dry" = 1 ]; then
  [ -n "${FAKE_TR_ARGS_PRE:-}" ] && printf '%s\0' "$@" >> "$FAKE_TR_ARGS_PRE"
  # Optional hold on the PRECHECK call (case 9c): the precheck runs synchronously inside
  # the FIRST dispatch invocation, BEFORE any detach — so a hold here widens the
  # serialization-lock window by the hold length while the invocation still holds the
  # lock. The fake writes the ready file ($FAKE_TR_READY — the OBSERVED signal the
  # competing invocation waits on before it takes the lock), then sleeps
  # $FAKE_TR_PRECHECK_HOLD seconds. Never a fixed sleep guessing when the first
  # invocation arrived: both sides synchronize on the OBSERVED ready file.
  if [ -n "${FAKE_TR_PRECHECK_HOLD:-}" ]; then
    [ -n "${FAKE_TR_READY:-}" ] && : > "$FAKE_TR_READY"
    sleep "${FAKE_TR_PRECHECK_HOLD}"
  fi
  # Optional stdout noise BEFORE any stderr text: dispatch-ticket must read the guard's
  # blocked text from stderr, not from a combined stream where a stdout progress line
  # would replace the guard's first stderr line.
  [ -n "${FAKE_TR_PRECHECK_OUT:-}" ] && printf '%s\n' "$FAKE_TR_PRECHECK_OUT"
  [ -n "${FAKE_TR_PRECHECK_ERR:-}" ] && printf '%s\n' "$FAKE_TR_PRECHECK_ERR" >&2
  exit "${FAKE_TR_PRECHECK_RC:-0}"
fi
# Optional hold on the LAUNCH call (case 9c): the launch runs in the DETACHED wrapper,
# so the hold keeps the wrapper alive PAST the first invocation's exit — the observable
# window for the fd-leak check below. The fake announces the running hold with a ready
# file ($FAKE_TR_LAUNCH_READY — the OBSERVED liveness signal) and writes its own fd table
# ($FAKE_TR_LAUNCH_FD_SCAN) into the wrapper's process: the wrapper's fds are the fds of
# this bash process, so a wrapper that inherited the lock descriptor (${VAR}>&- shape)
# shows a descriptor pointing at $FAKE_TR_LOCK_FILE here; the fixed {VAR}>&- shape closes
# it in the child, so none does.
if [ -n "${FAKE_TR_LAUNCH_HOLD:-}" ]; then
  [ -n "${FAKE_TR_LAUNCH_READY:-}" ] && : > "$FAKE_TR_LAUNCH_READY"
  if [ -n "${FAKE_TR_LAUNCH_FD_SCAN:-}" ]; then
    {
      for fd_link in /proc/$$/fd/*; do
        [ -e "$fd_link" ] || continue
        printf '%s\n' "$(readlink "$fd_link" 2>/dev/null)"
      done
    } > "$FAKE_TR_LAUNCH_FD_SCAN"
  fi
  sleep "${FAKE_TR_LAUNCH_HOLD}"
fi
[ -n "${FAKE_TR_ARGS_LAUNCH:-}" ] && printf '%s\0' "$@" >> "$FAKE_TR_ARGS_LAUNCH"
_out=""
_prev=""
for _a in "$@"; do
  [ "$_prev" = "--out" ] && _out="$_a"
  _prev="$_a"
done
unset _prev _a _dry
[ -n "$_out" ] && printf '{"terminal":"dry_run"}\n' > "$_out"
exit "${FAKE_TR_RC:-0}"
FAKE_TR
chmod +x "$TMP_ROOT/bin/ticket-run-fake.sh"
export FAKE_TR_LOG="$TMP_ROOT/tr-log.txt"
: > "$FAKE_TR_LOG"
export FAKE_TR_ARGS_PRE="$TMP_ROOT/tr-args-pre.nul"
export FAKE_TR_ARGS_LAUNCH="$TMP_ROOT/tr-args-launch.nul"
: > "$FAKE_TR_ARGS_PRE"
: > "$FAKE_TR_ARGS_LAUNCH"

# ---- fake resolve-dispatch ----------------------------------------------------------------------------
# Answers whichever --role it is asked with a distinct model, and records the role so case 2
# can assert the foreman routing went through the resolver (never a hardcoded model name).
cat > "$TMP_ROOT/bin/resolve-fake.sh" <<'FAKE_RD'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$FAKE_RD_LOG"
if [ "$1" = "--role" ] && [ "$2" = "foreman" ]; then
  printf '{"model":"foreman-seat","mode":"default","runner":"codex","source":"default"}\n'
else
  printf '{"model":"qwen4-a3b","mode":"default","runner":"cc-shim","endpoint":"qwen4_35b_local","source":"default"}\n'
fi
FAKE_RD
chmod +x "$TMP_ROOT/bin/resolve-fake.sh"
export FAKE_RD_LOG="$TMP_ROOT/rd-log.txt"
: > "$FAKE_RD_LOG"

export AUTOPILOT_FLEET_BIN="$TMP_ROOT/bin/fleet"
export DISPATCH_TICKET_TICKET_RUN="$TMP_ROOT/bin/ticket-run-fake.sh"
export DISPATCH_TICKET_RESOLVE_DISPATCH="$TMP_ROOT/bin/resolve-fake.sh"
export FAKE_TICKET_JSON

# ---- case 1: a complete ticket, --dry-run ---------------------------------------------------------------
export FAKE_TICKET_JSON="$TMP_ROOT/ticket-full.json"
mkdir -p "$AUTOPILOT_HOME/state/dispatch-ticket"
printf "active job sentinel\n" > "$AUTOPILOT_HOME/state/dispatch-ticket/$ID_FULL.md"
out1="$(timeout 60 bash "$SCRIPT" "$ID_FULL" --dry-run 2>"$TMP_ROOT/case1.err")"
rc1=$?
assert_eq "case 1 dry-run exits 0" "0" "$rc1"
brief1="$(cat "$AUTOPILOT_HOME/state/dispatch-ticket/$ID_FULL.md.dry")"
assert_eq "case 1 preserves active brief" "active job sentinel" "$(cat "$AUTOPILOT_HOME/state/dispatch-ticket/$ID_FULL.md")"
assert_contains "case 1 command uses dry brief" "$out1" "--brief $AUTOPILOT_HOME/state/dispatch-ticket/$ID_FULL.md.dry"
assert_contains "case 1 brief carries done_when item 1 verbatim" "$brief1" "$DW1"
assert_contains "case 1 brief carries done_when item 2 verbatim" "$brief1" "$DW2"
assert_contains "case 1 brief starts with the Fleet-Task line" "$brief1" "Fleet-Task: $ID_FULL"
assert_contains "case 1 brief carries the implementer role" "$brief1" "Role: implementer"
assert_contains "case 1 brief carries the report location" "$brief1" "fleet task comment $ID_FULL"
assert_contains "case 1 brief carries the commit trailer contract" "$brief1" "Fleet-Task: $ID_FULL\`。"
assert_contains "case 1 brief carries the SCOPE line contract" "$brief1" "SCOPE:"
assert_contains "case 1 prints the brief" "$out1" "$brief1"
assert_contains "case 1 prints needs_spec false" "$out1" "needs_spec=false"
assert_contains "case 1 prints the ticket-run command it would run" "$out1" "--fleet-task $ID_FULL"
assert_contains "case 1 command carries the derived branch" "$out1" "--branch $BRANCH_FULL"
assert_eq "case 1 dispatches nothing" "0" "$(wc -l < "$FAKE_TR_LOG" | tr -d ' ')"

# ---- case 2: a ticket missing done_when goes to the foreman ------------------------------------------------
export FAKE_TICKET_JSON="$TMP_ROOT/ticket-nodw.json"
: > "$FAKE_RD_LOG"
out2="$(timeout 60 bash "$SCRIPT" "$ID_NODW" --dry-run 2>"$TMP_ROOT/case2.err")"
rc2=$?
assert_eq "case 2 dry-run exits 0" "0" "$rc2"
brief2="$(cat "$AUTOPILOT_HOME/state/dispatch-ticket/$ID_NODW.md.dry")"
assert_contains "case 2 prints the brief" "$out2" "$brief2"
assert_contains "case 2 prints needs_spec true" "$out2" "needs_spec=true"
assert_contains "case 2 prints role foreman" "$out2" "role=foreman"
assert_contains "case 2 brief carries the foreman header" "$brief2" "先補齊驗收條件寫回單上，再交本機實作"
# The header is the FIRST content header of the brief (after the four header lines).
assert_contains "case 2 brief leads with the foreman header" "$brief2" "$(printf 'Lane: autopilot\n\n## 先補齊驗收條件寫回單上，再交本機實作')"
# The header hands implementation to the local implementer: the brief must never tell the
# foreman to start implementing itself (the contradictory old instruction).
assert_not_contains "case 2 brief does not tell the foreman to implement itself" "$brief2" "再開始實作"
assert_contains "case 2 brief hands off to the local implementer" "$brief2" "交本機實作者繼續"
assert_contains "case 2 brief carries the foreman role" "$brief2" "Role: foreman"
assert_contains "case 2 resolver was asked for the foreman role" "$(cat "$FAKE_RD_LOG")" "--role foreman"
assert_contains "case 2 brief engine is the resolver's foreman seat" "$brief2" "Engine: foreman-seat"
assert_contains "case 2 branch is the foreman branch" "$out2" "--branch $BRANCH_NODW"
assert_not_contains "case 2 brief does not claim a done_when list" "$brief2" "- $DW1"

# Negative control: restore the unanchored repo regex or remove name validation;
# traversal and prose cases below must fail. A valid explicit repo line must resolve.
mkdir -p "$HOME/projects/good-repo" "$HOME/projects/is" "$HOME/outside"
for spec in traversal dot slash prose valid; do
  case "$spec" in
    traversal) printf '%s' '{"title":"goal","project":"../outside"}' > "$TMP_ROOT/repo.json" ;;
    dot) printf '%s' '{"title":"goal","repo":".."}' > "$TMP_ROOT/repo.json" ;;
    slash) printf '%s' '{"title":"goal","project":"good-repo/.."}' > "$TMP_ROOT/repo.json" ;;
    prose) printf '%s' '{"title":"goal","body":"repo is mentioned in prose"}' > "$TMP_ROOT/repo.json" ;;
    valid) printf '%s' '{"title":"goal","body":"repo: good-repo"}' > "$TMP_ROOT/repo.json" ;;
  esac
  export FAKE_TICKET_JSON="$TMP_ROOT/repo.json"
  repo_out="$(timeout 60 bash "$SCRIPT" "$ID_NODW" --dry-run 2>"$TMP_ROOT/repo.err")"
  assert_eq "repo $spec exits 0" "0" "$?"
  expected_repo="$REPO_ROOT"
  [ "$spec" = valid ] && expected_repo="$HOME/projects/good-repo"
  assert_contains "repo $spec resolves safely" "$repo_out" "--repo-root $expected_repo --out "
done

# Goal and body are independent: body still supplies context and repo selection.
printf '%s' '{"title":"ticket title","goal":"specific goal","body":"body context\nrepo: good-repo","done_when":["done"]}' > "$TMP_ROOT/goal-body.json"
export FAKE_TICKET_JSON="$TMP_ROOT/goal-body.json"
goal_body_out="$(timeout 60 bash "$SCRIPT" "$ID_NODW" --dry-run 2>"$TMP_ROOT/goal-body.err")"
assert_eq "goal and body exits 0" "0" "$?"
assert_contains "goal retained" "$goal_body_out" "specific goal"
assert_contains "body retained" "$goal_body_out" "body context"
assert_contains "body repo selected" "$goal_body_out" "--repo-root $HOME/projects/good-repo --out "

# Identical title and body must appear only once in the goal section.
printf '%s' '{"title":"same goal","body":"same goal"}' > "$TMP_ROOT/same-goal.json"
export FAKE_TICKET_JSON="$TMP_ROOT/same-goal.json"
same_goal_out="$(timeout 60 bash "$SCRIPT" "$ID_NODW" --dry-run 2>"$TMP_ROOT/same-goal.err")"
assert_eq "identical title and body exits 0" "0" "$?"
assert_contains "identical title and body appears once in goal" "$(cat "$AUTOPILOT_HOME/state/dispatch-ticket/$ID_NODW.md.dry")" "$(printf '## 目標\n\nsame goal\n\n## 驗收條件')"

# Negative control: restore the empty title/body exit-3 guard; both blank-ticket
# invocations must fail instead of reaching the specification/goal handling.
printf '%s' '{"title":"","body":"","done_when_items":[]}' > "$TMP_ROOT/blank.json"
export FAKE_TICKET_JSON="$TMP_ROOT/blank.json"
blank_out="$(timeout 60 bash "$SCRIPT" "$ID_NODW" --dry-run 2>"$TMP_ROOT/blank.err")"
assert_eq "blank ticket exits 0" "0" "$?"
assert_contains "blank ticket needs spec" "$blank_out" "needs_spec=true"
assert_contains "blank ticket requests specification" "$(cat "$AUTOPILOT_HOME/state/dispatch-ticket/$ID_NODW.md.dry")" "先補齊驗收條件寫回單上，再交本機實作"
blank_goal_out="$(timeout 60 bash "$SCRIPT" "$ID_NODW" --goal "補充目標" --dry-run 2>"$TMP_ROOT/blank-goal.err")"
assert_eq "blank ticket with goal exits 0" "0" "$?"
assert_contains "blank ticket carries supplied goal" "$(cat "$AUTOPILOT_HOME/state/dispatch-ticket/$ID_NODW.md.dry")" "補充目標（派出時給定）：補充目標"

# The REAL fleet task show shape (fleet task 01M9SQ9NDECAWG0BFW51MDVKEK, 2026-12-14): the
# done_when field is the COUNTS object {total, checked} — never item text — and the item
# texts live in the done_when_items array (each item's .text; seeded-default items included).
# The old `o.done_when ?? o.done_when_items` selection let the counts object win and yielded
# zero items: a ticket that HAD done_when items was bounced to the foreman (needs_spec=true).
cat > "$TMP_ROOT/ticket-real-dw.json" <<EOF
{
  "task_id": "$ID_NODW",
  "title": "真實 fleet 形狀的單",
  "body": "目標：done_when 為計數物件、文字在 done_when_items。",
  "done_when": {"total": 2, "checked": 0},
  "done_when_items": [
    {"text": "交付與使用證據", "seeded_default": true},
    {"text": "兩套 dispatch-ticket 測試全綠", "seeded_default": false}
  ]
}
EOF
export FAKE_TICKET_JSON="$TMP_ROOT/ticket-real-dw.json"
real_dw_out="$(timeout 60 bash "$SCRIPT" "$ID_NODW" --dry-run 2>"$TMP_ROOT/real-dw.err")"
assert_eq "real done_when shape dry-run exits 0" "0" "$?"
real_dw_brief="$(cat "$AUTOPILOT_HOME/state/dispatch-ticket/$ID_NODW.md.dry")"
assert_contains "real done_when shape is complete (needs_spec=false)" "$real_dw_out" "needs_spec=false"
assert_contains "real done_when shape prints role implementer" "$real_dw_out" "role=implementer"
assert_contains "real done_when shape keeps the feat branch" "$real_dw_out" "--branch feat/"
assert_contains "real done_when shape carries seeded item verbatim" "$real_dw_brief" "交付與使用證據"
assert_contains "real done_when shape carries the real item verbatim" "$real_dw_brief" "兩套 dispatch-ticket 測試全綠"
assert_not_contains "real done_when shape has no foreman header" "$real_dw_brief" "先補齊驗收條件寫回單上，再交本機實作"
# The counts object alone (no done_when_items, no texts): the safe default is STILL the
# foreman path — a {total,checked} count is not an acceptance criterion.
printf '%s' '{"title":"counts only","done_when":{"total":2,"checked":0}}' > "$TMP_ROOT/counts-only.json"
export FAKE_TICKET_JSON="$TMP_ROOT/counts-only.json"
counts_out="$(timeout 60 bash "$SCRIPT" "$ID_NODW" --dry-run 2>"$TMP_ROOT/counts.err")"
assert_eq "counts-only done_when dry-run exits 0" "0" "$?"
assert_contains "counts-only done_when is needs_spec (foreman)" "$counts_out" "needs_spec=true"
assert_contains "counts-only done_when prints role foreman" "$counts_out" "role=foreman"

# ---- case 3: a real start ----------------------------------------------------------------------------------
export FAKE_TICKET_JSON="$TMP_ROOT/ticket-full.json"
: > "$FAKE_TR_LOG"
: > "$FAKE_TR_ARGS_PRE"
: > "$FAKE_TR_ARGS_LAUNCH"
out3="$(timeout 60 bash "$SCRIPT" "$ID_FULL" 2>"$TMP_ROOT/case3.err")"
rc3=$?
assert_eq "case 3 exits 0" "0" "$rc3"
# The fake ticket-run runs detached: wait (bounded, 10s max) for its SECOND recorded call —
# the launch — instead of a fixed sleep, so a loaded host cannot read the log before the
# launch record lands (detached-launch-race).
if wait_for_log_lines 100 "$FAKE_TR_LOG" 2; then :; else
  echo "FAIL (case 3): the detached launch record never landed in $FAKE_TR_LOG within 10s" >&2
  FAIL=$((FAIL + 1))
fi
# Two calls: the synchronous pre-launch precheck (--dry-run) and the detached launch.
assert_eq "case 3 fake ticket-run called exactly twice" "2" "$(wc -l < "$FAKE_TR_LOG" | tr -d ' ')"
# The FIRST call is the precheck: it must carry --dry-run. The SECOND call is the real
# launch: no --dry-run, and its arguments are exactly the precheck's minus --dry-run
# (one argument array feeds both — no drift between what the precheck approved and what
# was dispatched). A search over both calls together would let two dry runs or a launch
# missing required arguments pass.
call1="$(sed -n 1p "$FAKE_TR_LOG")"
call2="$(sed -n 2p "$FAKE_TR_LOG")"
assert_contains "case 3 first call is the dry precheck" "$call1" "--dry-run"
assert_not_contains "case 3 second call is the real launch (no --dry-run)" "$call2" "--dry-run"
assert_eq "case 3 second call equals first call minus --dry-run" \
  "$(printf '%s' "$call1" | sed 's/ --dry-run$//')" "$call2"
# Lossless argv comparison: the launch's NUL-delimited records must equal the PRECHECK's
# records minus --dry-run, element by element. The flattened `$*` lines above read
# identically when one space-bearing argument is split into several; per-argument NUL
# records do not. Compared with mapfile -d '' so the NUL records reach the comparison
# intact (command substitution would strip them). The records are the detached runner's
# OWN arguments (no /proc, no wrapper snapshot — hosts without readable procfs keep the
# same assertions).
mapfile -d '' pre_records < "$FAKE_TR_ARGS_PRE"
mapfile -d '' launch_records < "$FAKE_TR_ARGS_LAUNCH"
drift=0
# The precheck records are the launch records plus exactly one --dry-run entry.
[ "${#pre_records[@]}" -eq $(( ${#launch_records[@]} + 1 )) ] || drift=1
i=0
while [ "$drift" -eq 0 ] && [ "$i" -lt "${#launch_records[@]}" ]; do
  [ "${pre_records[$i]}" = "${launch_records[$i]}" ] || drift=1
  i=$((i + 1))
done
[ "$drift" -eq 0 ] && [ "${pre_records[$i]}" = "--dry-run" ] || drift=1
assert_eq "case 3 launch records equal the precheck records minus --dry-run (NUL-delimited)" "0" "$drift"
assert_not_contains "case 3 launch argv records carry no --dry-run entry" \
  "$(tr '\0' '\n' < "$FAKE_TR_ARGS_LAUNCH")" "--dry-run"
tr_args="$(cat "$FAKE_TR_LOG")"
assert_contains "case 3 ticket-run called with --fleet-task" "$tr_args" "--fleet-task $ID_FULL"
assert_contains "case 3 ticket-run called with --branch" "$tr_args" "--branch $BRANCH_FULL"
assert_contains "case 3 ticket-run called with --base origin/develop" "$tr_args" "--base origin/develop"
assert_contains "case 3 ticket-run called with the brief file" "$tr_args" "--brief $AUTOPILOT_HOME/state/dispatch-ticket/$ID_FULL.md"
# The stdout JSON line: job/ticket/branch/brief/role/needs_spec.
json_line="$(printf '%s\n' "$out3" | tail -1)"
assert_contains "case 3 stdout JSON has job" "$json_line" '"job":'
assert_contains "case 3 stdout JSON has ticket" "$json_line" "\"ticket\":\"$ID_FULL\""
assert_contains "case 3 stdout JSON has branch" "$json_line" '"branch":"feat/'
assert_contains "case 3 stdout JSON has brief" "$json_line" '"brief":'
assert_contains "case 3 stdout JSON has role implementer" "$json_line" '"role":"implementer"'
assert_contains "case 3 stdout JSON has needs_spec false" "$json_line" '"needs_spec":false'
# The brief file exists on disk with the same contract as the printed one.
assert_contains "case 3 brief file carries done_when verbatim" "$(cat "$AUTOPILOT_HOME/state/dispatch-ticket/$ID_FULL.md" 2>/dev/null)" "$DW1"

# ---- case 4: the synchronous pre-launch precheck refuses ----------------------------------------------------
# A fake ticket-run whose --dry-run call exits non-zero with a guard message: dispatch-ticket
# must NOT detach (the fake is called exactly once — the precheck, and that call must be a
# dry run), must print `blocked:` with the guard's own first STDERR line verbatim and one
# `try:` line, and must exit 5. Shapes: an unknown refusal (fallback try line), a
# pre-created branch (the resolve-dispatch --emit-command try line), a dirty worktree (the
# ticket-run rerun try line), paths carrying spaces (the try line quotes them), stdout
# noise before the guard (the blocked text still comes from stderr), ticket-run exit 126 and
# 127 (never converted to success), and a refusal with empty stderr (a documented fallback).
export FAKE_TICKET_JSON="$TMP_ROOT/ticket-full.json"
CASE4_RC=0
run_case4() { # <guard text> — runs one refusal shape; sets CASE4_RC and CASE4_OUT
  local guard_text="$1"
  : > "$FAKE_TR_LOG"
  # A previous case's detached run left the terminal-state job file for this id; the
  # step-8/9 earlier reading would report THAT finished run instead of prechecking this
  # one. Remove it (and the stale dispatch log) so case 4 starts from a clean slate.
  rm -f "$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-$ID_FULL.json" \
        "$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-$ID_FULL.dispatch.log"
  CASE4_RC=0
  FAKE_TR_PRECHECK_ERR="$guard_text" FAKE_TR_PRECHECK_RC="${CASE4_PRECHECK_RC:-2}" \
    timeout 60 timeout 60 bash "$SCRIPT" "$ID_FULL" >"$TMP_ROOT/case4.out" 2>"$TMP_ROOT/case4.err" || CASE4_RC=$?
  CASE4_OUT="$(cat "$TMP_ROOT/case4.out" "$TMP_ROOT/case4.err" 2>/dev/null)"
}

run_case4 "precheck: some guard nobody knows"
assert_eq "case 4 unknown refusal exits 5" "5" "$CASE4_RC"
assert_eq "case 4 unknown refusal dispatches nothing" "1" "$(wc -l < "$FAKE_TR_LOG" | tr -d ' ')"
assert_contains "case 4 unknown refusal's sole call is the dry precheck" "$(sed -n 1p "$FAKE_TR_LOG")" "--dry-run"
assert_contains "case 4 unknown refusal prints blocked with the guard's first line" "$CASE4_OUT" "blocked: precheck: some guard nobody knows"
assert_contains "case 4 unknown refusal prints the fallback try line" "$CASE4_OUT" "try: （無已知可過命令，依上面原文處理）"

run_case4 "dispatch-hetero: branch already exists: feat/xyz (do not pre-create it)"
assert_eq "case 4 branch refusal exits 5" "5" "$CASE4_RC"
assert_eq "case 4 branch refusal dispatches nothing" "1" "$(wc -l < "$FAKE_TR_LOG" | tr -d ' ')"
assert_contains "case 4 branch refusal's sole call is the dry precheck" "$(sed -n 1p "$FAKE_TR_LOG")" "--dry-run"
assert_contains "case 4 branch refusal prints blocked verbatim" "$CASE4_OUT" "blocked: dispatch-hetero: branch already exists: feat/xyz (do not pre-create it)"
assert_contains "case 4 branch refusal try line names a free-branch resolver" "$CASE4_OUT" "try: bash $TMP_ROOT/bin/resolve-fake.sh --role implementer --emit-command --prompt-file $AUTOPILOT_HOME/state/dispatch-ticket/$ID_FULL.md"

run_case4 "dispatch-hetero: retained worktree is dirty"
assert_eq "case 4 dirty refusal exits 5" "5" "$CASE4_RC"
assert_eq "case 4 dirty refusal dispatches nothing" "1" "$(wc -l < "$FAKE_TR_LOG" | tr -d ' ')"
assert_contains "case 4 dirty refusal's sole call is the dry precheck" "$(sed -n 1p "$FAKE_TR_LOG")" "--dry-run"
assert_contains "case 4 dirty refusal prints blocked verbatim" "$CASE4_OUT" "blocked: dispatch-hetero: retained worktree is dirty"
assert_contains "case 4 dirty refusal try line reruns ticket-run" "$CASE4_OUT" "try: bash $TMP_ROOT/bin/ticket-run-fake.sh --brief $AUTOPILOT_HOME/state/dispatch-ticket/$ID_FULL.md --fleet-task $ID_FULL --branch $BRANCH_FULL"

# Negative control (revert the %q rendering): a try line with unquoted paths. A repo-root
# The dirty-worktree shape's try line is the FULL ticket-run command, which carries
# --repo-root — that is the dynamic argument this shape exercises. With unquoted %s a
# space-bearing path breaks the pasted command into wrong words; with %q it stays one.
# CASE4_RC is reset immediately before this invocation: it is only ever SET on failure, so a
# stale 5 from the preceding dirty-worktree refusal would let an unexpected successful exit
# pass the exit-code assertion below.
SPACES_REPO="$TMP_ROOT/space repo"
mkdir -p "$SPACES_REPO"
CASE4_RC=0
AUTOPILOT_HOME="$TMP_ROOT/home/.autopilot" AUTOPILOT_DISPATCH_RUNS_DIR="$TMP_ROOT/runs" \
  FAKE_TR_PRECHECK_ERR="dispatch-hetero: retained worktree is dirty" \
  FAKE_TR_PRECHECK_RC=2 \
  timeout 60 bash "$SCRIPT" "$ID_FULL" --repo-root "$SPACES_REPO" \
  >"$TMP_ROOT/case4-spaces.out" 2>"$TMP_ROOT/case4-spaces.err" || CASE4_RC=$?
assert_eq "case 4 spaces-in-path refusal exits 5" "5" "$CASE4_RC"

# The same space-bearing repo-root on a SUCCESSFUL launch: the precheck approves one array
# and the detached runner receives the SAME array. A repo-root whose name carries a space
# must arrive as ONE argument record — the wrapper-argv-drift finding's class — and the
# flattened `$*` log cannot tell that apart from a split. (The fake records each argument
# NUL-terminated on the launch; the records are the runner's own, procfs-independent.)
# This shape also captures its OWN private precheck and launch records (env overrides) and
# compares them element by element — a launch-only check would stay green when the precheck
# approved a DIFFERENT array (special-path-precheck-parity, astra ONE7).
: > "$FAKE_TR_LOG"
: > "$TMP_ROOT/tr-args-pre-spaces.nul"
: > "$TMP_ROOT/tr-args-launch-spaces.nul"
rm -f "$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-$ID_FULL.json" \
      "$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-$ID_FULL.dispatch.log"
FAKE_TR_ARGS_PRE="$TMP_ROOT/tr-args-pre-spaces.nul" \
FAKE_TR_ARGS_LAUNCH="$TMP_ROOT/tr-args-launch-spaces.nul" \
timeout 60 bash "$SCRIPT" "$ID_FULL" --repo-root "$SPACES_REPO" \
  >"$TMP_ROOT/case3-spaces.out" 2>"$TMP_ROOT/case3-spaces.err"
rc_spaces=$?
assert_eq "case 3 spaces-in-path launch exits 0" "0" "$rc_spaces"
# Bounded wait for the detached launch record (detached-launch-race): no fixed sleep.
if ! wait_for_log_lines 100 "$FAKE_TR_LOG" 2; then
  echo "FAIL (case 3 spaces): the detached launch record never landed within 10s" >&2
  FAIL=$((FAIL + 1))
fi
assert_eq "case 3 spaces-in-path fake ticket-run called exactly twice" "2" "$(wc -l < "$FAKE_TR_LOG" | tr -d ' ')"
# The space-bearing --repo-root arrived as ONE argv record: element-by-element NUL compare
# against the expected array (same lossless method as case 3's main run; the repo-root is
# the dynamic argument this shape exercises).
mapfile -d '' spaces_records < "$TMP_ROOT/tr-args-launch-spaces.nul"
spaces_expected=(
  --brief "$AUTOPILOT_HOME/state/dispatch-ticket/$ID_FULL.md"
  --fleet-task "$ID_FULL"
  --branch "$BRANCH_FULL"
  --base origin/develop
  --repo-root "$SPACES_REPO"
  --out "$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-$ID_FULL.json"
  --impl-runner cc-shim
  --impl-model qwen4-a3b
  --impl-endpoint qwen4_35b_local
)
spaces_drift=0
[ "${#spaces_records[@]}" -eq "${#spaces_expected[@]}" ] || spaces_drift=1
i=0
while [ "$spaces_drift" -eq 0 ] && [ "$i" -lt "${#spaces_expected[@]}" ]; do
  [ "${spaces_records[$i]}" = "${spaces_expected[$i]}" ] || spaces_drift=1
  i=$((i + 1))
done
assert_eq "case 3 spaces-in-path launch records match the expected array, repo-root one record" "0" "$spaces_drift"
assert_eq "case 3 spaces-in-path repo-root arrived as one argv record" "1" \
  "$(tr '\0' '\n' < "$TMP_ROOT/tr-args-launch-spaces.nul" | grep -cxF "$SPACES_REPO")"
# Precheck/launch parity for THIS shape: the private precheck records minus one trailing
# --dry-run must equal the private launch records, element by element.
parity_check "case 3 spaces-in-path precheck records equal the launch records plus one final --dry-run" \
  "$TMP_ROOT/tr-args-pre-spaces.nul" "$TMP_ROOT/tr-args-launch-spaces.nul"
assert_eq "case 3 spaces-in-path precheck approved the space-bearing repo-root as one record" "1" \
  "$(tr '\0' '\n' < "$TMP_ROOT/tr-args-pre-spaces.nul" | grep -cxF "$SPACES_REPO")"
# Wait for THIS shape's detached fake to finish before the next shape truncates the logs:
# poll until the launch record file holds exactly one complete argument array.
nl_wait=0
while [ "$nl_wait" -lt 50 ]; do
  [ "$(tr '\0' '\n' < "$TMP_ROOT/tr-args-launch-spaces.nul" | grep -cxF 'qwen4-a3b')" -ge 1 ] && break
  nl_wait=$((nl_wait + 1))
  sleep 0.1
done

# The wrapper-argv-drift negative control: a repo-root whose name ends in a NEWLINE. The
# precheck passes the exact bytes to ticket-run, but the detached wrapper must SERIALIZE them
# without loss — the old hand-rolled sq() went through command substitution, which strips
# trailing newlines, so the launched argument resolved to a DIFFERENT (shorter) directory.
# With printf '%q' the record round-trips intact. This is the case a flattened `$*` log and
# a spaces-only path both miss. Built with printf -v (NOT $( )): command substitution would
# strip the very trailing newline this control exists to carry.
printf -v NL_REPO '%s/newline repo\n' "$TMP_ROOT"
mkdir -p "$NL_REPO"
# This shape reads its OWN launch AND precheck records (env overrides, private files): the
# SHARED $FAKE_TR_ARGS_LAUNCH still carries records from earlier shapes' detached fakes (a
# detached fake may append after the truncation above), and the private PAIR is what lets
# this shape check precheck/launch parity too (special-path-precheck-parity, astra ONE7) —
# a launch-only reading would stay green when the precheck approved different arguments.
# The call count comes from the NUL records, NOT from `wc -l` on the flat log: this shape's
# repo-root ends in a newline, so the flat `$*` line BREAKS into two physical lines per call
# (4 lines for 2 calls) — the flat log's line count is exactly the lossy reading this whole
# block exists to reject.
: > "$TMP_ROOT/tr-args-pre-nl.nul"
: > "$TMP_ROOT/tr-args-launch-nl.nul"
rm -f "$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-$ID_FULL.json" \
      "$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-$ID_FULL.dispatch.log"
FAKE_TR_ARGS_PRE="$TMP_ROOT/tr-args-pre-nl.nul" \
FAKE_TR_ARGS_LAUNCH="$TMP_ROOT/tr-args-launch-nl.nul" \
timeout 60 bash "$SCRIPT" "$ID_FULL" --repo-root "$NL_REPO" \
  >"$TMP_ROOT/case3-nl.out" 2>"$TMP_ROOT/case3-nl.err"
rc_nl=$?
assert_eq "case 3 newline-suffixed repo-root launch exits 0" "0" "$rc_nl"
# Bounded wait for the detached launch's NUL records (detached-launch-race): the flat log
# cannot be counted here (this shape's repo-root ends in a newline, so one call breaks into
# two physical lines); wait on the NUL record file instead — 18 records = one complete array
# (the array carries the seat pass-through flags: --impl-runner/--impl-model/--impl-endpoint
# add six records over the nine base arguments).
nl_wait2=0
while [ "$nl_wait2" -lt 100 ]; do
  [ "$(tr '\0' '\n' < "$TMP_ROOT/tr-args-launch-nl.nul" | grep -cxF -- '--out')" -ge 1 ] && break
  nl_wait2=$((nl_wait2 + 1))
  sleep 0.1
done
mapfile -d '' nl_records < "$TMP_ROOT/tr-args-launch-nl.nul"
# The detached launch wrote ONE complete argument array (18 NUL records) — exactly twice the
# precheck's would be 36; a stripped repo-root would still be 18 records but with the wrong
# bytes (checked below), and a wrapper that lost the argument entirely would be fewer.
assert_eq "case 3 newline-suffixed launch wrote one argument array (NUL records)" "18" "${#nl_records[@]}"
assert_eq "case 3 newline-suffixed launch carries no --dry-run record" "0" \
  "$(printf '%s\n' "${nl_records[@]}" | grep -cxF -- '--dry-run')"
nl_drift=0
# The --repo-root VALUE is record 9 (record 8 is the flag itself): it must be the EXACT
# bytes, newline and all — not the stripped form.
[ "${nl_records[9]}" = "$NL_REPO" ] || nl_drift=1
assert_eq "case 3 newline-suffixed repo-root survives the wrapper verbatim (one record, trailing newline kept)" "0" "$nl_drift"
# Precheck/launch parity for THIS shape: the private precheck records (which carried the
# EXACT newline bytes to the precheck) minus one trailing --dry-run must equal the private
# launch records, element by element — the wrapper must not drop or alter any argument.
parity_check "case 3 newline-suffixed precheck records equal the launch records plus one final --dry-run" \
  "$TMP_ROOT/tr-args-pre-nl.nul" "$TMP_ROOT/tr-args-launch-nl.nul"
# %q escapes the space in the path as `\ ` — that is the one-word form the finding asks for.
assert_contains "case 4 spaces-in-path try line quotes the repo-root path" \
  "$(cat "$TMP_ROOT/case4-spaces.err")" "--repo-root ${SPACES_REPO/ /\\ } "
assert_contains "case 4 spaces-in-path try line quotes the brief path" \
  "$(cat "$TMP_ROOT/case4-spaces.err")" "--brief $AUTOPILOT_HOME/state/dispatch-ticket/$ID_FULL.md "

# Negative control (resolver-quoting-negative-control, astra ONE7): the branch-exists try
# line is built by guard_try_cmd's `printf 'bash %q --role %q --emit-command --prompt-file %q'`.
# The dirty-worktree shape above exercises ticket_run_cmd (--repo-root), NOT this line; the
# dirty assertion would stay green when this printf's %q reverts to %s, pasting a
# space-bearing resolver or brief path into wrong words. Run a branch refusal under a
# HOME whose .autopilot path carries a space: the brief path (derived from HOME) carries a
# space, and the resolver is COPIED under that same spaced directory for this invocation
# (DISPATCH_TICKET_RESOLVE_DISPATCH override): the try line must quote BOTH as one word
# each. mk_sandbox_root's mktemp -d does NOT guarantee a space in $TMP_ROOT itself, so a
# resolver left at $TMP_ROOT/bin would survive the printf's %q -> %s revert silently
# (resolver-quoting-negative-control).
# CASE4_RC is reset immediately before the invocation: it is only ever SET on failure, so a
# stale 5 from the preceding shape cannot pass the exit-code assertion on an unexpected
# successful exit.
SPACES_HOME="$TMP_ROOT/space home"
mkdir -p "$SPACES_HOME/.autopilot/state/dispatch-ticket"
printf "active job sentinel\n" > "$SPACES_HOME/.autopilot/state/dispatch-ticket/$ID_FULL.md"
# The fake resolver, relocated under the spaced directory: THIS shape's invocation overrides
# DISPATCH_TICKET_RESOLVE_DISPATCH to this copy, so the resolver path the try line renders
# carries a guaranteed space — reverting the printf's %q to %s turns the resolver assertion
# below red on its own, independent of the brief-path assertion.
RESOLVE_SPACED="$SPACES_HOME/resolve-fake.sh"
cp "$TMP_ROOT/bin/resolve-fake.sh" "$RESOLVE_SPACED"
chmod +x "$RESOLVE_SPACED"
# Same clean slate as run_case4: the shared flat log is truncated, and the terminal-state job
# file + dispatch log left by the EARLIER (default-HOME) run of this id are removed — under
# the spaced HOME the step-8/9 earlier reading would otherwise report THAT finished run.
: > "$FAKE_TR_LOG"
rm -f "$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-$ID_FULL.json" \
      "$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-$ID_FULL.dispatch.log"
CASE4_RC=0
AUTOPILOT_HOME="$SPACES_HOME/.autopilot" AUTOPILOT_DISPATCH_RUNS_DIR="$TMP_ROOT/runs" \
  DISPATCH_TICKET_RESOLVE_DISPATCH="$RESOLVE_SPACED" \
  FAKE_TR_PRECHECK_ERR="dispatch-hetero: branch already exists: $BRANCH_FULL (do not pre-create it)" \
  FAKE_TR_PRECHECK_RC=2 \
  timeout 60 bash "$SCRIPT" "$ID_FULL" \
  >"$TMP_ROOT/case4-spaces-branch.out" 2>"$TMP_ROOT/case4-spaces-branch.err" || CASE4_RC=$?
assert_eq "case 4 spaces-in-path branch refusal exits 5" "5" "$CASE4_RC"
assert_eq "case 4 spaces-in-path branch refusal dispatches nothing" "1" "$(wc -l < "$FAKE_TR_LOG" | tr -d ' ')"
assert_contains "case 4 spaces-in-path branch refusal's sole call is the dry precheck" "$(sed -n 1p "$FAKE_TR_LOG")" "--dry-run"
assert_contains "case 4 spaces-in-path branch refusal prints blocked verbatim" \
  "$(cat "$TMP_ROOT/case4-spaces-branch.err")" "blocked: dispatch-hetero: branch already exists: $BRANCH_FULL"
# The try line quotes the space-bearing resolver path AND brief path as %q-escaped one-word
# forms. With unquoted %s the pasted command splits at the spaces into wrong words; with %q
# each stays one word (bash %q renders the space as `\ `). The resolver here is the copy
# under $SPACES_HOME (overridden above), NOT $TMP_ROOT/bin's copy — $TMP_ROOT need not
# carry a space, so only this path fails the assertion when the printf's %q reverts to %s.
assert_contains "case 4 spaces-in-path branch try line quotes the resolver path" \
  "$(cat "$TMP_ROOT/case4-spaces-branch.err")" "try: bash ${RESOLVE_SPACED/ /\\ } "
assert_contains "case 4 spaces-in-path branch try line quotes the brief path" \
  "$(cat "$TMP_ROOT/case4-spaces-branch.err")" "--prompt-file ${SPACES_HOME/ /\\ }/.autopilot/state/dispatch-ticket/$ID_FULL.md"

# The guard's blocked text comes from stderr even when stdout carries progress lines first:
# a combined stream would replace the guard's first stderr line with the stdout noise.
FAKE_TR_PRECHECK_OUT="precheck: validating arguments (progress line on stdout)" \
  run_case4 "dispatch-hetero: retained worktree is dirty"
assert_eq "case 4 stdout-then-stderr refusal exits 5" "5" "$CASE4_RC"
assert_contains "case 4 blocked text is the stderr line, not the stdout line" "$CASE4_OUT" "blocked: dispatch-hetero: retained worktree is dirty"
assert_not_contains "case 4 stdout progress line is not the blocked text" "$CASE4_OUT" "blocked: precheck: validating arguments"

# Every nonzero ticket-run exit is a refusal — 126/127 are ticket-run's own codes here,
# never a host gap to be converted to success (the fail-open path is probed separately).
CASE4_PRECHECK_RC=126 run_case4 "ticket-run: not executable"
assert_eq "case 4 ticket-run rc=126 is a refusal, exit 5" "5" "$CASE4_RC"
assert_eq "case 4 ticket-run rc=126 dispatches nothing" "1" "$(wc -l < "$FAKE_TR_LOG" | tr -d ' ')"
assert_contains "case 4 ticket-run rc=126 prints blocked verbatim" "$CASE4_OUT" "blocked: ticket-run: not executable"
CASE4_PRECHECK_RC=127 run_case4 "ticket-run: command not found"
assert_eq "case 4 ticket-run rc=127 is a refusal, exit 5" "5" "$CASE4_RC"
assert_eq "case 4 ticket-run rc=127 dispatches nothing" "1" "$(wc -l < "$FAKE_TR_LOG" | tr -d ' ')"
assert_contains "case 4 ticket-run rc=127 prints blocked verbatim" "$CASE4_OUT" "blocked: ticket-run: command not found"

# A refusal with empty stderr still blocks (exit 5, nothing dispatched) with a documented
# fallback line — the blocked text must never come back empty.
FAKE_TR_PRECHECK_ERR="" run_case4 ""
assert_eq "case 4 empty-stderr refusal exits 5" "5" "$CASE4_RC"
assert_eq "case 4 empty-stderr refusal dispatches nothing" "1" "$(wc -l < "$FAKE_TR_LOG" | tr -d ' ')"
assert_contains "case 4 empty-stderr refusal prints a fallback blocked line" "$CASE4_OUT" "blocked: (預檢無 stderr 輸出，rc=2)"

# ---- case 5: the fixed rule — an existing FAILED job is refused with a hand-mv line --------------------
# The script NEVER archives or reruns a finished job (the --rerun flag is gone): a real
# invocation over an existing job file is refused (exit 1), nothing is dispatched, nothing is
# moved, and stderr carries TWO actionable lines — the old job's terminal state, and one
# copy-pasteable `mv` command moving the job file and its dispatch log to <name>.prev.<epoch>.
# The operator runs the mv by hand and re-invokes.
export FAKE_TICKET_JSON="$TMP_ROOT/ticket-full.json"
JOB_FILE="$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-$ID_FULL.json"
DISPATCH_LOG="$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-$ID_FULL.dispatch.log"
seed_finished_job() { # <terminal> [guard text]
  printf '{"terminal":"%s"}\n' "$1" > "$JOB_FILE"
  if [ -n "${2:-}" ]; then printf '%s\n' "$2" > "$DISPATCH_LOG"; else : > "$DISPATCH_LOG"; fi
}

# (a) a FAILED terminal (impl_failed, no guard line): refuse with the terminal line and the mv line.
: > "$FAKE_TR_LOG"
seed_finished_job "impl_failed"
shopt -s nullglob
before_archived=( "$AUTOPILOT_DISPATCH_RUNS_DIR"/dispatch-ticket-$ID_FULL.json.* )
before_archived_n=${#before_archived[@]}
shopt -u nullglob
rr_out="$(timeout 60 bash "$SCRIPT" "$ID_FULL" 2>"$TMP_ROOT/case5a.err")"; rr_rc=$?
assert_eq "case 5a failed terminal exits 1" "1" "$rr_rc"
assert_contains "case 5a prints the old job's terminal state" "$(cat "$TMP_ROOT/case5a.err")" "terminal=impl_failed"
assert_contains "case 5a prints the copy-pasteable mv line" "$(cat "$TMP_ROOT/case5a.err")" "mv -- '$JOB_FILE' '$JOB_FILE.prev."
assert_contains "case 5a mv line moves the dispatch log too" "$(cat "$TMP_ROOT/case5a.err")" "&& mv -- $DISPATCH_LOG $DISPATCH_LOG.prev."
assert_not_contains "case 5a never suggests the removed --rerun flag" "$(cat "$TMP_ROOT/case5a.err")" "--rerun"
assert_eq "case 5a dispatches nothing" "0" "$(wc -l < "$FAKE_TR_LOG" | tr -d ' ')"
# The finished job is kept exactly as-is: nothing moved, nothing archived.
if [ -f "$JOB_FILE" ]; then preservation="kept"; else preservation="missing"; fi
assert_eq "case 5a finished job preserved (not moved)" "kept" "$preservation"
shopt -s nullglob
after_archived=( "$AUTOPILOT_DISPATCH_RUNS_DIR"/dispatch-ticket-$ID_FULL.json.* )
assert_eq "case 5a archives nothing (delta)" "$before_archived_n" "${#after_archived[@]}"
shopt -u nullglob
assert_contains "case 5a names the job file on the terminal line" "$(cat "$TMP_ROOT/case5a.err")" "job=$JOB_FILE"

# ---- case 5b: the printed mv line WORKS when run by hand ------------------------------------------------
# The refusal's mv line is copy-pasteable: extracting it from stderr and executing it moves
# BOTH the job file and its dispatch log to .prev.<epoch>; after the hand mv the slot is
# free and a fresh real invocation launches.
: > "$FAKE_TR_LOG"
seed_finished_job "impl_failed"
timeout 60 bash "$SCRIPT" "$ID_FULL" 2>"$TMP_ROOT/case5b.err" || true
mv_cmd_line="$(sed -n 's/^dispatch-ticket: the old job is kept as-is; to replace it, run: //p' "$TMP_ROOT/case5b.err" | tail -1)"
if [ -n "$mv_cmd_line" ]; then eval "$mv_cmd_line"; fi
shopt -s nullglob
prev_archived=( "$AUTOPILOT_DISPATCH_RUNS_DIR"/dispatch-ticket-$ID_FULL.json.prev.* )
assert_eq "case 5b the printed mv moved the job file" "1" "${#prev_archived[@]}"
prev_log_archived=( "$AUTOPILOT_DISPATCH_RUNS_DIR"/dispatch-ticket-$ID_FULL.dispatch.log.prev.* )
assert_eq "case 5b the printed mv moved the dispatch log" "1" "${#prev_log_archived[@]}"
shopt -u nullglob
assert_eq "case 5b the job file is gone after the hand mv" "0" "$([ -f "$JOB_FILE" ] && echo 1 || echo 0)"
# After the hand mv the slot is free: a fresh real invocation launches (precheck + launch).
timeout 60 bash "$SCRIPT" "$ID_FULL" >"$TMP_ROOT/case5b2.out" 2>"$TMP_ROOT/case5b2.err"
rc5b2=$?
assert_eq "case 5b fresh invocation after the hand mv exits 0" "0" "$rc5b2"
# Bounded wait for the launch record (detached-launch-race): the second call must be
# OBSERVED before the assertions read the log — a fixed sleep reads it whenever.
if ! wait_for_log_lines 100 "$FAKE_TR_LOG" 2; then
  echo "FAIL (case 5b): the launch record never landed within 10s" >&2
  FAIL=$((FAIL + 1))
fi
assert_eq "case 5b fresh invocation fake ticket-run called twice" "2" "$(wc -l < "$FAKE_TR_LOG" | tr -d ' ')"
assert_not_contains "case 5b fresh invocation launch carries no --dry-run" "$(sed -n 2p "$FAKE_TR_LOG")" "--dry-run"
# Wait for THIS shape's detached fake to finish before the next shape truncates the logs:
# poll until the launch record file holds exactly one complete argument array.
nl_wait=0
while [ "$nl_wait" -lt 50 ]; do
  [ "$(tr '\0' '\n' < "$FAKE_TR_ARGS_LAUNCH" | grep -cxF 'qwen4-a3b')" -ge 1 ] && break
  nl_wait=$((nl_wait + 1))
  sleep 0.1
done
# Clean the launch's own job file so the next shape starts from a clean slate.
rm -f "$JOB_FILE" "$DISPATCH_LOG"

# ---- case 5b2: the dry_run preview fall-through (dry-run-dead-end) --------------------------------------
# A dry_run job file WITHOUT a dispatch log is a stale preview artifact (the --dry-run
# invocation started nothing): the normal launch proceeds. With a log behind it the preview
# DID run: refuse like every other existing job.
# (a) logless dry_run: launch.
: > "$FAKE_TR_LOG"
printf '{"terminal":"dry_run"}\n' > "$JOB_FILE"
rm -f "$DISPATCH_LOG"
dr_out="$(timeout 60 bash "$SCRIPT" "$ID_FULL" 2>"$TMP_ROOT/case5b3a.err")"; dr_rc=$?
assert_eq "case 5b3a logless dry_run preview launches (exit 0)" "0" "$dr_rc"
assert_not_contains "case 5b3a logless dry_run prints no refusal" "$(cat "$TMP_ROOT/case5b3a.err")" "already finished"
if ! wait_for_log_lines 100 "$FAKE_TR_LOG" 2; then
  echo "FAIL (case 5b3a): the launch record never landed within 10s" >&2
  FAIL=$((FAIL + 1))
fi
assert_eq "case 5b3a logless dry_run fake ticket-run called twice" "2" "$(wc -l < "$FAKE_TR_LOG" | tr -d ' ')"
assert_not_contains "case 5b3a logless dry_run launch carries no --dry-run" "$(sed -n 2p "$FAKE_TR_LOG")" "--dry-run"
# Wait for THIS shape's detached fake to finish before the next shape resets the fixtures.
if ! wait_for_log_lines 100 "$FAKE_TR_LOG" 2; then :; fi
# (b) dry_run WITH a dispatch log: NOT a stale preview — refuse with the mv line.
: > "$FAKE_TR_LOG"
printf '{"terminal":"dry_run"}\n' > "$JOB_FILE"
printf 'preview log line\n' > "$DISPATCH_LOG"
dr_out="$(timeout 60 bash "$SCRIPT" "$ID_FULL" 2>"$TMP_ROOT/case5b3b.err")"; dr_rc=$?
assert_eq "case 5b3b dry_run with log exits 1" "1" "$dr_rc"
assert_contains "case 5b3b dry_run with log prints the terminal state" "$(cat "$TMP_ROOT/case5b3b.err")" "terminal=dry_run"
assert_contains "case 5b3b dry_run with log prints the mv line" "$(cat "$TMP_ROOT/case5b3b.err")" "mv -- '$JOB_FILE' '$JOB_FILE.prev."
assert_eq "case 5b3b dry_run with log dispatches nothing" "0" "$(wc -l < "$FAKE_TR_LOG" | tr -d ' ')"
assert_eq "case 5b3b dry_run with log job preserved" "1" "$([ -f "$JOB_FILE" ] && echo 1 || echo 0)"
# Negative control (the pipeline runs it): drop the no-log exception — refuse EVERY existing
# job file — the logless preview bounces (exit 1) and the launch assertions above go RED.

# ---- case 5c: merged is refused the same way (the old never-rerun shape) ---------------------------------
: > "$FAKE_TR_LOG"
seed_finished_job "merged"
rr_out="$(timeout 60 bash "$SCRIPT" "$ID_FULL" 2>"$TMP_ROOT/case5c.err")"; rr_rc=$?
assert_eq "case 5c merged terminal exits 1" "1" "$rr_rc"
assert_contains "case 5c merged terminal prints the terminal state" "$(cat "$TMP_ROOT/case5c.err")" "terminal=merged"
assert_contains "case 5c merged terminal prints the mv line" "$(cat "$TMP_ROOT/case5c.err")" "mv -- '$JOB_FILE' '$JOB_FILE.prev."
assert_eq "case 5c merged terminal dispatches nothing" "0" "$(wc -l < "$FAKE_TR_LOG" | tr -d ' ')"
shopt -s nullglob
archived_merged=( "$AUTOPILOT_DISPATCH_RUNS_DIR"/dispatch-ticket-$ID_FULL.json.merged.* )
assert_eq "case 5c merged terminal archives nothing" "0" "${#archived_merged[@]}"
shopt -u nullglob

# ---- case 5d: a guard-refused job stays exit 5 — clear the guard condition first --------------------------
# The guard text must carry a word the guard-line grep matches (refus/guard/...), like the
# real dispatch-hetero guard messages do.
: > "$FAKE_TR_LOG"
seed_finished_job "impl_failed" "dispatch-hetero: precheck refused: branch already exists: feat/xyz (do not pre-create it)"
rr_out="$(timeout 60 bash "$SCRIPT" "$ID_FULL" 2>"$TMP_ROOT/case5d.err")"; rr_rc=$?
assert_eq "case 5d guard-refused stays exit 5" "5" "$rr_rc"
assert_contains "case 5d guard-refused prints the guard text" "$(cat "$TMP_ROOT/case5d.err")" "branch already exists"
assert_contains "case 5d guard-refused says clear the guard first" "$(cat "$TMP_ROOT/case5d.err")" "clear the guard condition"
# guard-missing-move: the guard text is HISTORICAL — clearing the condition leaves it in
# place, so the fallback invocation repeats the refusal. The refusal must PRINT the mv line
# itself (the old text pointed at an absent line), not just mention it.
assert_contains "case 5d guard-refused prints the mv line" "$(cat "$TMP_ROOT/case5d.err")" "mv -- '$JOB_FILE' '$JOB_FILE.prev."
assert_eq "case 5d guard-refused dispatches nothing" "0" "$(wc -l < "$FAKE_TR_LOG" | tr -d ' ')"
rm -f "$JOB_FILE" "$DISPATCH_LOG"

# ---- case 6: nested-items-regression — done_when_items shaped {items:[...]} -------------------------
# The PREVIOUS parser accepted done_when_items as an object containing an items array when
# done_when was absent; the direct-array-only fallback silently routed those previously
# complete tickets to the foreman. Both candidate fields must go through the same
# array-or-items extraction.
export FAKE_TICKET_JSON="$TMP_ROOT/ticket-nested.json"
cat > "$TMP_ROOT/ticket-nested.json" <<EOF
{
  "task_id": "$ID_FULL",
  "title": "嵌套 items 的單",
  "body": "目標：done_when_items 是含 items 陣列的物件。",
  "done_when_items": { "items": ["nested first", "nested second"] }
}
EOF
: > "$FAKE_TR_LOG"
rm -f "$JOB_FILE" "$DISPATCH_LOG"
out6="$(timeout 60 bash "$SCRIPT" "$ID_FULL" --dry-run 2>"$TMP_ROOT/case6.err")"; rc6=$?
assert_eq "case 6 nested-items dry-run exits 0" "0" "$rc6"
assert_contains "case 6 nested done_when_items is complete (needs_spec=false)" "$out6" "needs_spec=false"
assert_contains "case 6 nested done_when_items keeps the feat branch" "$out6" "--branch feat/"
brief6="$(cat "$AUTOPILOT_HOME/state/dispatch-ticket/$ID_FULL.md.dry")"
assert_contains "case 6 nested item 1 verbatim" "$brief6" "- nested first"
assert_contains "case 6 nested item 2 verbatim" "$brief6" "- nested second"
assert_not_contains "case 6 nested ticket has no foreman header" "$brief6" "先補齊驗收條件寫回單上，再交本機實作"

# ---- case 7: merged-without-log — the terminal check reads the job file alone ------------------------
# A merged job whose dispatch log was REMOVED must still be rejected before any log is
# consulted: the old `out_file && dispatch_log` gate skipped the entire terminal check, so
# the job could be dispatched again. Negative control (the pipeline runs it): gate the whole
# terminal reading on a readable dispatch log — the merged job skips the check, launches, and
# the exit-1 / dispatches-nothing assertions go RED.
: > "$FAKE_TR_LOG"
printf '{"terminal":"merged"}\n' > "$JOB_FILE"
rm -f "$DISPATCH_LOG"
out7="$(timeout 60 bash "$SCRIPT" "$ID_FULL" 2>"$TMP_ROOT/case7.err")"; rc7=$?
assert_eq "case 7 merged terminal without log exits 1" "1" "$rc7"
assert_contains "case 7 merged terminal without log prints the terminal state" "$(cat "$TMP_ROOT/case7.err")" "terminal=merged"
assert_contains "case 7 merged terminal without log prints the mv line" "$(cat "$TMP_ROOT/case7.err")" "mv -- '$JOB_FILE' '$JOB_FILE.prev."
assert_eq "case 7 merged terminal without log dispatches nothing" "0" "$(wc -l < "$FAKE_TR_LOG" | tr -d ' ')"
assert_eq "case 7 merged terminal without log job preserved" "1" "$([ -f "$JOB_FILE" ] && echo 1 || echo 0)"

# ---- case 8: the fixed rule over every non-preview terminal ------------------------------------------
# The old reading fell through to launch whenever the terminal was not readable/merged: a
# RUNNING job, an UNREADABLE/unparseable job file, an unknown terminal value, or an UNREADABLE
# dispatch log all launched. Each shape must now refuse (exit 1, reason on stderr, nothing
# dispatched, the job's files untouched, the mv line printed). A guard-refused job stays
# exit 5 — the guard condition must be cleared first.
# Negative control (the pipeline runs it): restore the old fall-through (drop the
# terminal_class/refusal branches) — every shape below launches and the assertions go RED.
# (a) a running job: refuse — STATE-AWARE (live-job-replacement): the RUNNING line alone.
# NO mv line, NO replacement instruction: the run is still live, so an mv line would tell
# the operator to move a LIVE job marker and invite a second launch over a running job.
# The refusal defers the replacement until the run has ended.
: > "$FAKE_TR_LOG"
printf '{"terminal":"running"}\n' > "$JOB_FILE"
: > "$DISPATCH_LOG"
run8_out="$(timeout 60 bash "$SCRIPT" "$ID_FULL" 2>"$TMP_ROOT/case8a.err")"; run8_rc=$?
assert_eq "case 8a running terminal exits 1" "1" "$run8_rc"
assert_contains "case 8a running terminal reason printed" "$(cat "$TMP_ROOT/case8a.err")" "is RUNNING"
assert_contains "case 8a running terminal defers the replacement" "$(cat "$TMP_ROOT/case8a.err")" "defer the replacement until the live run has ended"
assert_not_contains "case 8a running terminal prints no mv line" "$(cat "$TMP_ROOT/case8a.err")" "mv -- "
assert_not_contains "case 8a running terminal prints no already-finished line" "$(cat "$TMP_ROOT/case8a.err")" "already finished"
assert_not_contains "case 8a running terminal prints no replacement instruction" "$(cat "$TMP_ROOT/case8a.err")" "to replace it"
assert_eq "case 8a running terminal dispatches nothing" "0" "$(wc -l < "$FAKE_TR_LOG" | tr -d ' ')"
assert_eq "case 8a running job preserved" "1" "$([ -f "$JOB_FILE" ] && echo 1 || echo 0)"
# (b) an unparseable job file (truncated JSON): refuse.
: > "$FAKE_TR_LOG"
printf '{"terminal":"impl_failed"' > "$JOB_FILE"
rm -f "$DISPATCH_LOG"
run8_out="$(timeout 60 bash "$SCRIPT" "$ID_FULL" 2>"$TMP_ROOT/case8b.err")"; run8_rc=$?
assert_eq "case 8b unparseable job exits 1" "1" "$run8_rc"
assert_contains "case 8b unparseable job reason printed" "$(cat "$TMP_ROOT/case8b.err")" "no readable terminal state"
assert_contains "case 8b unparseable job prints the mv line" "$(cat "$TMP_ROOT/case8b.err")" "mv -- '$JOB_FILE' '$JOB_FILE.prev."
assert_eq "case 8b unparseable job dispatches nothing" "0" "$(wc -l < "$FAKE_TR_LOG" | tr -d ' ')"
# (c) a job file with NO terminal field: refuse.
: > "$FAKE_TR_LOG"
printf '{"task":"x"}\n' > "$JOB_FILE"
rm -f "$DISPATCH_LOG"
run8_out="$(timeout 60 bash "$SCRIPT" "$ID_FULL" 2>"$TMP_ROOT/case8c.err")"; run8_rc=$?
assert_eq "case 8c missing-terminal job exits 1" "1" "$run8_rc"
assert_contains "case 8c missing-terminal reason printed" "$(cat "$TMP_ROOT/case8c.err")" "no readable terminal state"
assert_eq "case 8c missing-terminal job dispatches nothing" "0" "$(wc -l < "$FAKE_TR_LOG" | tr -d ' ')"
# (d) an unknown terminal value (outside ticket-run's vocabulary): refuse.
: > "$FAKE_TR_LOG"
printf '{"terminal":"exploded"}\n' > "$JOB_FILE"
rm -f "$DISPATCH_LOG"
run8_out="$(timeout 60 bash "$SCRIPT" "$ID_FULL" 2>"$TMP_ROOT/case8d.err")"; run8_rc=$?
assert_eq "case 8d unknown terminal exits 1" "1" "$run8_rc"
assert_contains "case 8d unknown terminal prints the terminal state" "$(cat "$TMP_ROOT/case8d.err")" "terminal=exploded"
assert_contains "case 8d unknown terminal prints the mv line" "$(cat "$TMP_ROOT/case8d.err")" "mv -- '$JOB_FILE' '$JOB_FILE.prev."
assert_eq "case 8d unknown terminal dispatches nothing" "0" "$(wc -l < "$FAKE_TR_LOG" | tr -d ' ')"
# (e) a FAILED terminal whose dispatch log EXISTS but cannot be read: refuse
#     (an unreadable log is not a cleared log). chmod 000 — the test runs as a non-root user
#     (the pipeline's seat), so the mode is enforced; a root run would skip this shape.
if [ "$(id -u)" != "0" ]; then
  : > "$FAKE_TR_LOG"
  printf '{"terminal":"impl_failed"}\n' > "$JOB_FILE"
  printf 'guard: refused earlier\n' > "$DISPATCH_LOG"
  chmod 000 "$DISPATCH_LOG"
  run8_out="$(timeout 60 bash "$SCRIPT" "$ID_FULL" 2>"$TMP_ROOT/case8e.err")"; run8_rc=$?
  chmod 644 "$DISPATCH_LOG"
  assert_eq "case 8e unreadable log exits 1" "1" "$run8_rc"
  assert_contains "case 8e unreadable log reason printed" "$(cat "$TMP_ROOT/case8e.err")" "cannot be checked for guard text"
  assert_eq "case 8e unreadable log dispatches nothing" "0" "$(wc -l < "$FAKE_TR_LOG" | tr -d ' ')"
fi
# (f) a guard-refused job (FAILED terminal + guard line on the log) stays exit 5: the guard
#     condition must be cleared first; nothing dispatched, the job kept as-is.
: > "$FAKE_TR_LOG"
printf '{"terminal":"impl_failed"}\n' > "$JOB_FILE"
printf 'dispatch-hetero: precheck refused: branch already exists\n' > "$DISPATCH_LOG"
run8_out="$(timeout 60 bash "$SCRIPT" "$ID_FULL" 2>"$TMP_ROOT/case8f.err")"; run8_rc=$?
assert_eq "case 8f guard-refused stays exit 5" "5" "$run8_rc"
assert_contains "case 8f guard-refused prints the guard text" "$(cat "$TMP_ROOT/case8f.err")" "branch already exists"
assert_contains "case 8f guard-refused says clear the guard first" "$(cat "$TMP_ROOT/case8f.err")" "clear the guard condition"
assert_contains "case 8f guard-refused prints the mv line" "$(cat "$TMP_ROOT/case8f.err")" "mv -- '$JOB_FILE' '$JOB_FILE.prev."
assert_eq "case 8f guard-refused dispatches nothing" "0" "$(wc -l < "$FAKE_TR_LOG" | tr -d ' ')"
assert_eq "case 8f guard-refused job preserved" "1" "$([ -f "$JOB_FILE" ] && echo 1 || echo 0)"
rm -f "$JOB_FILE" "$DISPATCH_LOG"

# ---- case 9: the per-ticket serialization lock (dispatch-serialization) ----------------------------------
# A real invocation holds a non-blocking flock on <runs dir>/dispatch-ticket-<id>.lock from
# the existing-job check through the publication of the launch marker. A second invocation
# that finds the lock held exits 1 and dispatches nothing — two invocations racing on the
# same id can no longer both observe an absent job (or a logless preview) and launch against
# the same job file and dispatch log. Negative control (the pipeline runs it): remove the
# dispatch_lock call before the existing-job check (or make it blocking): the competing
# invocation below launches instead of bouncing, and the exit-1 / dispatches-nothing /
# job-file assertions go RED.
LOCK_FILE="$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-$ID_FULL.lock"
: > "$FAKE_TR_LOG"
rm -f "$JOB_FILE" "$DISPATCH_LOG"
# (a) an external holder occupies the lock: the invocation bounces (exit 1, nothing
#     dispatched, the job file untouched, the lock named on the refusal line).
#     Synchronization on the OBSERVED hold, never a fixed sleep: the holder is a subshell
#     that takes the lock itself and announces it with a ready file; the invocation below
#     launches only once that file exists. Without the ready wait the invocation could
#     reach the script before the holder takes the lock (a vacuous green) or after it
#     released it (a healthy script fails).
if command -v flock >/dev/null 2>&1; then
  READY_9A="$TMP_ROOT/case9a.ready"
  rm -f "$READY_9A"
  (
    flock -n 9 || exit 1
    : > "$READY_9A"
    sleep 5
  ) 9>"$LOCK_FILE" &
  holder_pid=$!
  if ! wait_for_path 100 "$READY_9A"; then
    echo "FAIL (case 9a): the lock holder never announced its hold within 10s" >&2
    FAIL=$((FAIL + 1))
  fi
  lock_out="$(timeout 60 bash "$SCRIPT" "$ID_FULL" 2>"$TMP_ROOT/case9a.err")"; lock_rc=$?
  assert_eq "case 9a held lock exits 1" "1" "$lock_rc"
  assert_contains "case 9a held lock names the lock file" "$(cat "$TMP_ROOT/case9a.err")" "$LOCK_FILE"
  assert_not_contains "case 9a held lock prints no mv line" "$(cat "$TMP_ROOT/case9a.err")" "mv -- "
  assert_eq "case 9a held lock dispatches nothing" "0" "$(wc -l < "$FAKE_TR_LOG" | tr -d ' ')"
  assert_eq "case 9a held lock job file untouched" "0" "$([ -f "$JOB_FILE" ] && echo 1 || echo 0)"
  kill "$holder_pid" 2>/dev/null || true
  wait "$holder_pid" 2>/dev/null || true
  rm -f "$READY_9A"
  # (b) the lock is released with the invocation: after the holder exits, a fresh
  #     invocation launches (exit 0) — the lock does not leak past the run.
  : > "$FAKE_TR_LOG"
  lock_out2="$(timeout 60 bash "$SCRIPT" "$ID_FULL" 2>"$TMP_ROOT/case9b.err")"; lock2_rc=$?
  assert_eq "case 9b released lock launches (exit 0)" "0" "$lock2_rc"
  if ! wait_for_log_lines 100 "$FAKE_TR_LOG" 2; then
    echo "FAIL (case 9b): the launch record never landed within 10s" >&2
    FAIL=$((FAIL + 1))
  fi
  assert_eq "case 9b released lock fake ticket-run called twice" "2" "$(wc -l < "$FAKE_TR_LOG" | tr -d ' ')"
  # (c) an in-flight invocation holds the lock through the detached launch: while the
  #     first run's PRECHECK still goes (the fake runner holds in its SYNCHRONOUS
  #     precheck, BEFORE any detach), a second invocation bounces; after the first
  #     invocation exits the detached runner is STILL alive, and the lock must already be
  #     reacquirable — it is released when the invocation exits, never held open for the
  #     whole run by an inherited descriptor in the detached child.
  #     Synchronization on the OBSERVED holds, never a fixed sleep: the fake's precheck
  #     writes a ready file ($FAKE_TR_READY) when the contention hold starts and holds
  #     $FAKE_TR_PRECHECK_HOLD seconds; the COMPETING invocation waits for that same ready
  #     file before it takes the lock (test seam: DISPATCH_TICKET_LOCK_WAIT_FILE), so the
  #     contention assertion is guaranteed to observe a live holder. The fake's LAUNCH
  #     call holds $FAKE_TR_LAUNCH_HOLD seconds inside the detached wrapper, announcing
  #     it with $FAKE_TR_LAUNCH_READY — so the wrapper is provably still alive when the
  #     post-exit reacquisition is attempted, and the reacquisition assertion cannot pass
  #     vacuously after the runner is gone. The fake's holds are set by FAKE_TR_*_HOLD
  #     so this case does not disturb the others.
  : > "$FAKE_TR_LOG"
  rm -f "$JOB_FILE" "$DISPATCH_LOG" "$TMP_ROOT/case9c.ready" "$TMP_ROOT/case9c.launch.ready" "$TMP_ROOT/case9c.fdscan"
  READY_9C="$TMP_ROOT/case9c.ready"
  LAUNCH_READY_9C="$TMP_ROOT/case9c.launch.ready"
  FD_SCAN_9C="$TMP_ROOT/case9c.fdscan"
  FAKE_TR_PRECHECK_HOLD=15 FAKE_TR_READY="$READY_9C" \
    FAKE_TR_LAUNCH_HOLD=15 FAKE_TR_LAUNCH_READY="$LAUNCH_READY_9C" \
    FAKE_TR_LAUNCH_FD_SCAN="$FD_SCAN_9C" FAKE_TR_LOCK_FILE="$LOCK_FILE" \
    timeout 60 bash "$SCRIPT" "$ID_FULL" >"$TMP_ROOT/case9c.out" 2>"$TMP_ROOT/case9c.err" &
  first_pid=$!
  # The COMPETING invocation: it waits for the ready file BEFORE it takes the lock
  # (bounded 10s), so the first invocation is provably mid-flight at the contention read.
  DISPATCH_TICKET_LOCK_WAIT_FILE="$READY_9C" timeout 60 bash "$SCRIPT" "$ID_FULL" 2>"$TMP_ROOT/case9c2.err"; lock3_rc=$?
  assert_eq "case 9c in-flight competing invocation exits 1" "1" "$lock3_rc"
  assert_contains "case 9c in-flight competing names the lock file" "$(cat "$TMP_ROOT/case9c2.err")" "$LOCK_FILE"
  # The first invocation completes successfully (exit 0) while its detached runner is
  # still alive (the launch hold has not elapsed).
  if ! wait "$first_pid"; then
    echo "FAIL (case 9c): the first invocation did not exit 0 while the runner held the lock" >&2
    FAIL=$((FAIL + 1))
  fi
  # The detached runner is STILL alive (bounded wait for its announced hold) — and the
  # lock is ALREADY reacquirable: the lock is released when the invocation exits, NOT
  # held open by the runner. THE fd-close fix's observable: with the ${VAR}>&- shape
  # (bash parses `$DISPATCH_LOCK_FD` as an extra word and `>&-` as closing stdout) the
  # wrapper inherits the lock descriptor and keeps the lock for the whole run, so this
  # fresh invocation bounces (exit 1) — RED. With {VAR}>&- the wrapper's descriptors
  # carry no lock, so it launches (exit 0) — GREEN. The direct descriptor reading backs
  # it up: the fake runner writes the wrapper process's OWN fd table ($FAKE_TR_LAUNCH_FD_
  # SCAN) into $FD_SCAN_9C while the hold runs; a leaked lock descriptor shows a line
  # naming the lock file, the fixed shape shows none. procfs-gated: hosts without a
  # readable procfs skip the reading (the same gate the argv snapshots use).
  if ! wait_for_path 100 "$LAUNCH_READY_9C"; then
    echo "FAIL (case 9c): the detached runner never announced its hold within 10s" >&2
    FAIL=$((FAIL + 1))
  fi
  wrapper_fd_holds_lock=skipped
  if [ -e "$FD_SCAN_9C" ]; then
    wrapper_fd_holds_lock=no
    if grep -Fxq "$LOCK_FILE" "$FD_SCAN_9C"; then
      wrapper_fd_holds_lock=yes
    fi
  fi
  assert_eq "case 9c wrapper does not hold the lock descriptor" "no" "$wrapper_fd_holds_lock"
  : > "$FAKE_TR_LOG"
  rm -f "$JOB_FILE" "$DISPATCH_LOG"
  lock_out4="$(timeout 60 bash "$SCRIPT" "$ID_FULL" 2>"$TMP_ROOT/case9c3.err")"; lock4_rc=$?
  assert_eq "case 9c post-run lock reacquisition launches (exit 0)" "0" "$lock4_rc"
  if ! wait_for_log_lines 100 "$FAKE_TR_LOG" 2; then
    echo "FAIL (case 9c): the post-run launch record never landed within 10s" >&2
    FAIL=$((FAIL + 1))
  fi
  assert_eq "case 9c post-run fake ticket-run called twice" "2" "$(wc -l < "$FAKE_TR_LOG" | tr -d ' ')"
  rm -f "$JOB_FILE" "$DISPATCH_LOG" "$READY_9C" "$LAUNCH_READY_9C" "$FD_SCAN_9C"
else
  echo "case 9 skipped: no flock on this host (the script runs unlocked with one warning line)" >&2
fi

# ---- case 10: lock initialization that fails refuses the dispatch (silent-lock-bypass) --------------------
# A directory occupying the lock-file path in an otherwise writable runs dir makes the lock
# open fail. The old shape silently succeeded (DISPATCH_LOCK_FD="" and return 0), so two
# concurrent launches bypassed serialization. The script now refuses with an explicit
# diagnostic (exit 4, nothing dispatched). Negative control: restore the silent success
# (`|| { DISPATCH_LOCK_FD=""; return 0; }`) — the invocation launches and the exit-4 /
# nothing-dispatched assertions go RED.
if command -v flock >/dev/null 2>&1; then
  ID_BLOCKED="01HYCFNP66789ABCDEFGHJKMNP"   # second ULID: its own job/log/lock names
  BLOCKED_JOB="$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-$ID_BLOCKED.json"
  BLOCKED_LOG="$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-$ID_BLOCKED.dispatch.log"
  BLOCKED_LOCK="$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-$ID_BLOCKED.lock"
  rm -f "$BLOCKED_JOB" "$BLOCKED_LOG" "$BLOCKED_LOCK"
  mkdir -p "$BLOCKED_LOCK"   # a directory at the lock path: the lock open MUST fail
  : > "$FAKE_TR_LOG"
  blocked_out="$(timeout 60 bash "$SCRIPT" "$ID_BLOCKED" 2>"$TMP_ROOT/case10.err")"; blocked_rc=$?
  assert_eq "case 10 lock open failure refuses (exit 4)" "4" "$blocked_rc"
  assert_contains "case 10 lock open failure names the lock file" "$(cat "$TMP_ROOT/case10.err")" "$BLOCKED_LOCK"
  assert_eq "case 10 lock open failure dispatches nothing" "0" "$(wc -l < "$FAKE_TR_LOG" | tr -d ' ')"
  assert_eq "case 10 lock open failure job file untouched" "0" "$([ -f "$BLOCKED_JOB" ] && echo 1 || echo 0)"
  rmdir "$BLOCKED_LOCK"
  rm -f "$BLOCKED_JOB" "$BLOCKED_LOG"
else
  echo "case 10 skipped: no flock on this host" >&2
fi

# ---- case 11: seat-pass-through — the resolver's runner and endpoint ride along with the model --------
# The launch array carried ONLY --impl-model: the resolver's runner and endpoint were dropped,
# so ticket-run resolved the runner itself ("unresolved") and the CN guard barred the endpoint
# (cn_model_dispatch_barred). The fake resolver's row below carries runner/model/endpoint; the
# printed ticket-run command AND the launch's argv records must carry all three. An empty
# runner/endpoint in the resolver's row is simply not passed (the second shape).
ID_SEAT="01JQQSPT45SDZMXAA0STQQ20CC"
cat > "$TMP_ROOT/bin/resolve-seat-fake.sh" <<'FAKE_RD_SEAT'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$FAKE_RD_LOG"
printf '{"runner":"local","model":"my_model","mode":"default","endpoint":"my_ep","source":"default"}\n'
FAKE_RD_SEAT
cat > "$TMP_ROOT/bin/resolve-seat-partial-fake.sh" <<'FAKE_RD_SEAT_PARTIAL'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$FAKE_RD_LOG"
printf '{"runner":"","model":"my_model","mode":"default","endpoint":"","source":"default"}\n'
FAKE_RD_SEAT_PARTIAL
chmod +x "$TMP_ROOT/bin/resolve-seat-fake.sh" "$TMP_ROOT/bin/resolve-seat-partial-fake.sh"
export FAKE_TICKET_JSON="$TMP_ROOT/ticket-full.json"
# (a) the printed ticket-run command: only a --dry-run invocation prints it ("would run:").
: > "$FAKE_TR_LOG"
: > "$FAKE_RD_LOG"
out11="$(DISPATCH_TICKET_RESOLVE_DISPATCH="$TMP_ROOT/bin/resolve-seat-fake.sh" \
  timeout 60 bash "$SCRIPT" "$ID_SEAT" --dry-run 2>"$TMP_ROOT/case11.err")"; rc11=$?
assert_eq "case 11 dry-run exits 0" "0" "$rc11"
assert_contains "case 11 printed command carries --impl-runner local" "$out11" "--impl-runner local"
assert_contains "case 11 printed command carries --impl-endpoint my_ep" "$out11" "--impl-endpoint my_ep"
assert_contains "case 11 printed command still carries --impl-model my_model" "$out11" "--impl-model my_model"
# (b) the real launch: the fake ticket-run's recorded argv carries the three seat flags.
: > "$FAKE_TR_LOG"
: > "$FAKE_RD_LOG"
rm -f "$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-$ID_SEAT.json" \
      "$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-$ID_SEAT.dispatch.log" \
      "$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-$ID_SEAT.lock"
DISPATCH_TICKET_RESOLVE_DISPATCH="$TMP_ROOT/bin/resolve-seat-fake.sh" \
  timeout 60 bash "$SCRIPT" "$ID_SEAT" >"$TMP_ROOT/case11-real.out" 2>"$TMP_ROOT/case11-real.err"; rc11r=$?
assert_eq "case 11 seat pass-through launch exits 0" "0" "$rc11r"
if ! wait_for_log_lines 100 "$FAKE_TR_LOG" 2; then
  echo "FAIL (case 11): the detached launch record never landed within 10s" >&2
  FAIL=$((FAIL + 1))
fi
assert_eq "case 11 fake ticket-run called exactly twice" "2" "$(wc -l < "$FAKE_TR_LOG" | tr -d ' ')"
launch11="$(sed -n 2p "$FAKE_TR_LOG")"
assert_not_contains "case 11 launch call carries no --dry-run" "$launch11" "--dry-run"
assert_contains "case 11 launch carries --impl-runner local" "$launch11" "--impl-runner local"
assert_contains "case 11 launch carries --impl-endpoint my_ep" "$launch11" "--impl-endpoint my_ep"
assert_contains "case 11 launch carries --impl-model my_model" "$launch11" "--impl-model my_model"
# Wait for THIS shape's detached fake to finish before the next shape truncates the logs:
# poll until the launch record file holds at least one complete argument array (a leftover
# record from THIS shape's earlier launch may still be in the file when it is truncated).
nl_wait=0
while [ "$nl_wait" -lt 50 ]; do
  [ "$(tr '\0' '\n' < "$FAKE_TR_ARGS_LAUNCH" | grep -cxF 'my_ep')" -ge 2 ] && break
  nl_wait=$((nl_wait + 1))
  sleep 0.1
done
# (c) The empty runner/endpoint shape: neither flag is passed (the resolver's row omits
# them). Its OWN id: the id above left a terminal-state job file, and a real invocation over
# a finished job refuses (the step-8/9 reading) before the launch array is ever built.
ID_SEAT_PARTIAL="01JQQSPM45SDZMXAA0STQQ20CC"
: > "$FAKE_TR_LOG"
: > "$FAKE_RD_LOG"
rm -f "$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-$ID_SEAT_PARTIAL.json" \
      "$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-$ID_SEAT_PARTIAL.dispatch.log" \
      "$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-$ID_SEAT_PARTIAL.lock"
partial_out="$(DISPATCH_TICKET_RESOLVE_DISPATCH="$TMP_ROOT/bin/resolve-seat-partial-fake.sh" \
  timeout 60 bash "$SCRIPT" "$ID_SEAT_PARTIAL" --dry-run 2>"$TMP_ROOT/case11b.err")"; rc11b=$?
assert_eq "case 11b empty runner/endpoint dry-run exits 0" "0" "$rc11b"
assert_contains "case 11b empty runner/endpoint still passes the model" "$partial_out" "--impl-model my_model"
assert_not_contains "case 11b empty runner is not passed" "$partial_out" "--impl-runner"
assert_not_contains "case 11b empty endpoint is not passed" "$partial_out" "--impl-endpoint"
# (d) The embedded-newline shape (lossy-field-serialization): a model carrying an embedded
# newline followed by a word that looks like the resolver's endpoint. The OLD shape
# newline-joined the seat fields and re-split them with sed -n 1p/2p/3p: the model was cut
# at its newline and the endpoint shifted into place — this launch carried --impl-endpoint
# my_ep even though the resolver left it empty. The fixed shape NUL-delimits the records and
# reads them straight into an array (mapfile -d ''), so the boundary survives verbatim: the
# endpoint stays empty (not passed) and the model rides as ONE NUL record carrying the
# newline inside it. Negative control: restore the newline join + sed re-split — the
# "--impl-endpoint my_ep not passed" and model-record assertions go RED.
cat > "$TMP_ROOT/bin/resolve-seat-newline-fake.sh" <<'FAKE_RD_SEAT_NL'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$FAKE_RD_LOG"
printf '{"runner":"local","model":"my_model\\nmy_ep","mode":"default","endpoint":"","source":"default"}\n'
FAKE_RD_SEAT_NL
chmod +x "$TMP_ROOT/bin/resolve-seat-newline-fake.sh"
ID_SEAT_NL="01JQQSPV45SDZMXAA0STQQ20CC"
: > "$FAKE_TR_LOG"
: > "$FAKE_RD_LOG"
: > "$FAKE_TR_ARGS_LAUNCH"
rm -f "$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-$ID_SEAT_NL.json" \
      "$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-$ID_SEAT_NL.dispatch.log" \
      "$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-$ID_SEAT_NL.lock"
DISPATCH_TICKET_RESOLVE_DISPATCH="$TMP_ROOT/bin/resolve-seat-newline-fake.sh" \
  timeout 60 bash "$SCRIPT" "$ID_SEAT_NL" >"$TMP_ROOT/case11c.out" 2>"$TMP_ROOT/case11c.err"; rc11c=$?
assert_eq "case 11c embedded-newline model launch exits 0" "0" "$rc11c"
if ! wait_for_log_lines 100 "$FAKE_TR_LOG" 2; then
  echo "FAIL (case 11c): the detached launch record never landed within 10s" >&2
  FAIL=$((FAIL + 1))
fi
# Wait for THIS shape's detached launch record before reading the NUL records.
nl_c_wait=0
while [ "$nl_c_wait" -lt 100 ]; do
  [ "$(tr '\0' '\n' < "$FAKE_TR_ARGS_LAUNCH" | grep -cxF -- '--impl-model')" -ge 1 ] && break
  nl_c_wait=$((nl_c_wait + 1))
  sleep 0.1
done
assert_not_contains "case 11c empty endpoint is not passed even with a newline-bearing model" "$FAKE_TR_LOG" "--impl-endpoint"
mapfile -d '' -t nl_c_records < "$FAKE_TR_ARGS_LAUNCH"
nl_c_model_record=""
for ((i = 0; i < ${#nl_c_records[@]} - 1; i++)); do
  if [ "${nl_c_records[i]}" = "--impl-model" ]; then nl_c_model_record="${nl_c_records[i+1]}"; break; fi
done
assert_eq "case 11c model record keeps the newline verbatim" "my_model
my_ep" "$nl_c_model_record"
assert_not_contains "case 11c launch carries no --impl-endpoint record" "$(tr '\0' '\n' < "$FAKE_TR_ARGS_LAUNCH")" "--impl-endpoint"
rm -f "$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-$ID_SEAT_NL.json" \
      "$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-$ID_SEAT_NL.dispatch.log"
# (e) The decoded-NUL shape (nul-in-field): the resolver row carries a model whose JSON text
# holds the \u0000 escape (the fake's single-quoted printf emits the literal backslash-u text;
# the JSON decode turns it into a raw NUL). The NUL collides with the seat record separator:
# WITHOUT the fix, mapfile -d '' splits the joined records at the decoded NUL — the launch
# receives model "m" and a spurious --impl-endpoint ep (the endpoint shifts into place). The
# fixed decoder rejects ANY field carrying a NUL and emits the three-empty-record fallback,
# so the launch carries no --impl-runner/--impl-model/--impl-endpoint record at all.
# Negative control: drop the NUL check in the decoder (restore the bare join) — the three
# "no --impl-* record" assertions go RED. THIS FILE demonstrates it: the case is RED before
# the fix, GREEN after.
cat > "$TMP_ROOT/bin/resolve-seat-nul-fake.sh" <<'FAKE_RD_SEAT_NUL'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$FAKE_RD_LOG"
printf '{"runner":"local","model":"m\\u0000ep","mode":"default","endpoint":"","source":"default"}\n'
FAKE_RD_SEAT_NUL
chmod +x "$TMP_ROOT/bin/resolve-seat-nul-fake.sh"
ID_SEAT_NUL="01JQQSWN45SDZMXAA0STQQ20CC"
: > "$FAKE_TR_LOG"
: > "$FAKE_RD_LOG"
: > "$FAKE_TR_ARGS_LAUNCH"
rm -f "$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-$ID_SEAT_NUL.json" \
      "$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-$ID_SEAT_NUL.dispatch.log" \
      "$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-$ID_SEAT_NUL.lock"
DISPATCH_TICKET_RESOLVE_DISPATCH="$TMP_ROOT/bin/resolve-seat-nul-fake.sh" \
  timeout 60 bash "$SCRIPT" "$ID_SEAT_NUL" >"$TMP_ROOT/case11e.out" 2>"$TMP_ROOT/case11e.err"; rc11e=$?
assert_eq "case 11e nul-bearing model launch exits 0" "0" "$rc11e"
if ! wait_for_log_lines 100 "$FAKE_TR_LOG" 2; then
  echo "FAIL (case 11e): the detached launch record never landed within 10s" >&2
  FAIL=$((FAIL + 1))
fi
# Wait for THIS shape's detached launch record before reading the NUL records: poll until
# the launch record file holds at least one complete argument array (a leftover record from
# earlier shapes' detached launches may still be in the file — the same wait case 11's
# newline shape uses). The three assertions below then read the whole file; they never go
# falsely green and the negative control still reads RED on the missing seat flags.
nul_e_wait=0
while [ "$nul_e_wait" -lt 100 ]; do
  [ "$(tr '\0' '\n' < "$FAKE_TR_ARGS_LAUNCH" | wc -l)" -ge 7 ] && break
  nul_e_wait=$((nul_e_wait + 1))
  sleep 0.1
done
nul_e_records="$(tr '\0' '\n' < "$FAKE_TR_ARGS_LAUNCH")"
assert_not_contains "case 11e nul-bearing model: no --impl-runner record (empty-record fallback)" "$nul_e_records" "--impl-runner"
assert_not_contains "case 11e nul-bearing model: no --impl-model record (empty-record fallback)" "$nul_e_records" "--impl-model"
assert_not_contains "case 11e nul-bearing model: no --impl-endpoint record (the ep never shifts into the endpoint slot)" "$nul_e_records" "--impl-endpoint"
rm -f "$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-$ID_SEAT_NUL.json" \
      "$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-$ID_SEAT_NUL.dispatch.log"

# ---- case 12: gap 2 engine override — an explicit --impl-* replaces the resolver's field ----
# The resolver's row (runner local / model my_model / endpoint my_ep) is overridden field by
# field: --impl-runner codex replaces the runner, --impl-model gpt-6.1-terra replaces the
# model, --impl-endpoint terra_ep replaces the endpoint. A field NOT named on the command
# line still comes from the table (the second shape overrides model only). Negative control:
# drop the override appends in the script — the printed command keeps the resolver's values
# and these assertions go RED.
ID_OVR="01JQQSPR45SDZMXAA0STQQ20CC"
: > "$FAKE_TR_LOG"
: > "$FAKE_RD_LOG"
rm -f "$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-$ID_OVR.json" \
      "$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-$ID_OVR.dispatch.log" \
      "$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-$ID_OVR.lock"
out12="$(DISPATCH_TICKET_RESOLVE_DISPATCH="$TMP_ROOT/bin/resolve-seat-fake.sh" \
  timeout 60 bash "$SCRIPT" "$ID_OVR" \
  --impl-runner codex --impl-model gpt-6.1-terra --impl-endpoint terra_ep --dry-run 2>"$TMP_ROOT/case12.err")"; rc12=$?
assert_eq "case 12 dry-run exits 0" "0" "$rc12"
assert_contains "case 12 printed command carries the overridden runner" "$out12" "--impl-runner codex"
assert_contains "case 12 printed command carries the overridden model" "$out12" "--impl-model gpt-6.1-terra"
assert_contains "case 12 printed command carries the overridden endpoint" "$out12" "--impl-endpoint terra_ep"
assert_not_contains "case 12 printed command drops the resolver's runner" "$out12" "--impl-runner local"
assert_not_contains "case 12 printed command drops the resolver's model" "$out12" "--impl-model my_model"
assert_not_contains "case 12 printed command drops the resolver's endpoint" "$out12" "--impl-endpoint my_ep"
# The real launch carries the same overrides (the precheck and the launch share ONE array).
: > "$FAKE_TR_LOG"
: > "$FAKE_RD_LOG"
DISPATCH_TICKET_RESOLVE_DISPATCH="$TMP_ROOT/bin/resolve-seat-fake.sh" \
  timeout 60 bash "$SCRIPT" "$ID_OVR" \
  --impl-runner codex --impl-model gpt-6.1-terra --impl-endpoint terra_ep >"$TMP_ROOT/case12-real.out" 2>"$TMP_ROOT/case12-real.err"; rc12r=$?
assert_eq "case 12 override launch exits 0" "0" "$rc12r"
if ! wait_for_log_lines 100 "$FAKE_TR_LOG" 2; then
  echo "FAIL (case 12): the detached launch record never landed within 10s" >&2
  FAIL=$((FAIL + 1))
fi
launch12="$(sed -n 2p "$FAKE_TR_LOG")"
assert_contains "case 12 launch carries the overridden runner" "$launch12" "--impl-runner codex"
assert_contains "case 12 launch carries the overridden model" "$launch12" "--impl-model gpt-6.1-terra"
assert_contains "case 12 launch carries the overridden endpoint" "$launch12" "--impl-endpoint terra_ep"
# Negative control shape: override ONE field (model only) — the other two still come from
# the resolver's table row. Own id: the id above left a terminal-state job file.
ID_OVR1="01JQQSPS45SDZMXAA0STQQ20CC"
: > "$FAKE_TR_LOG"
: > "$FAKE_RD_LOG"
rm -f "$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-$ID_OVR1.json" \
      "$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-$ID_OVR1.dispatch.log" \
      "$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-$ID_OVR1.lock"
out12b="$(DISPATCH_TICKET_RESOLVE_DISPATCH="$TMP_ROOT/bin/resolve-seat-fake.sh" \
  timeout 60 bash "$SCRIPT" "$ID_OVR1" --impl-model other-model --dry-run 2>"$TMP_ROOT/case12b.err")"; rc12b=$?
assert_eq "case 12b single-field override exits 0" "0" "$rc12b"
assert_contains "case 12b named field is overridden" "$out12b" "--impl-model other-model"
assert_contains "case 12b unnamed runner still from the table" "$out12b" "--impl-runner local"
assert_contains "case 12b unnamed endpoint still from the table" "$out12b" "--impl-endpoint my_ep"
rm -f "$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-$ID_OVR.json" \
      "$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-$ID_OVR.dispatch.log" \
      "$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-$ID_OVR1.json" \
      "$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-$ID_OVR1.dispatch.log"

# ---- case 11r: review-seat pass-through — --review-runner/--review-model/--review-endpoint ride verbatim ----
# dispatch-ticket resolves NO reviewer seat of its own: the three --review-* flags are the
# operator's pin and must ride the launch array VERBATIM — the precheck dry-run PRINTS and
# the detached launch DISPATCHES the same array, so both records carry the identical seat.
# Negative control: drop the three review appends in build_launch_args — the printed-command
# and launch-record assertions below all go RED (the flags vanish from the launch).
ID_SEAT_R="01JQQSPT45SDZMXAA0STQQ22CC"
: > "$FAKE_TR_LOG"
: > "$FAKE_TR_ARGS_PRE"
: > "$FAKE_TR_ARGS_LAUNCH"
rm -f "$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-$ID_SEAT_R.json" \
      "$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-$ID_SEAT_R.dispatch.log" \
      "$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-$ID_SEAT_R.lock"
out11r="$(DISPATCH_TICKET_RESOLVE_DISPATCH="$TMP_ROOT/bin/resolve-seat-fake.sh" \
  timeout 60 bash "$SCRIPT" "$ID_SEAT_R" --dry-run \
  --review-runner cc-shim --review-model rev-model-9 --review-endpoint rev-endpoint-9 \
  2>"$TMP_ROOT/case11r.err")"; rc11r=$?
assert_eq "case 11r dry-run exits 0" "0" "$rc11r"
assert_contains "case 11r printed command carries --review-runner cc-shim" "$out11r" "--review-runner cc-shim"
assert_contains "case 11r printed command carries --review-model rev-model-9" "$out11r" "--review-model rev-model-9"
assert_contains "case 11r printed command carries --review-endpoint rev-endpoint-9" "$out11r" "--review-endpoint rev-endpoint-9"
# The real launch: the fake ticket-run's recorded argv carries the three review flags.
rm -f "$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-$ID_SEAT_R.json" \
      "$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-$ID_SEAT_R.dispatch.log" \
      "$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-$ID_SEAT_R.lock"
: > "$FAKE_TR_LOG"
: > "$FAKE_TR_ARGS_LAUNCH"
DISPATCH_TICKET_RESOLVE_DISPATCH="$TMP_ROOT/bin/resolve-seat-fake.sh" \
  timeout 60 bash "$SCRIPT" "$ID_SEAT_R" \
  --review-runner cc-shim --review-model rev-model-9 --review-endpoint rev-endpoint-9 \
  >"$TMP_ROOT/case11r-real.out" 2>"$TMP_ROOT/case11r-real.err"; rc11rr=$?
assert_eq "case 11r launch exits 0" "0" "$rc11rr"
if ! wait_for_log_lines 100 "$FAKE_TR_LOG" 2; then
  echo "FAIL (case 11r): the detached launch record never landed within 10s" >&2
  FAIL=$((FAIL + 1))
fi
launch11r="$(sed -n 2p "$FAKE_TR_LOG")"
assert_not_contains "case 11r launch call carries no --dry-run" "$launch11r" "--dry-run"
assert_contains "case 11r launch carries --review-runner cc-shim" "$launch11r" "--review-runner cc-shim"
assert_contains "case 11r launch carries --review-model rev-model-9" "$launch11r" "--review-model rev-model-9"
assert_contains "case 11r launch carries --review-endpoint rev-endpoint-9" "$launch11r" "--review-endpoint rev-endpoint-9"
rm -f "$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-$ID_SEAT_R.json" \
      "$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-$ID_SEAT_R.dispatch.log"

# ---- case 13: gap 3 --worktree-parent passthrough — only when the operator names it ----
ID_WTP="01JQQSPT45SDZMXAA0STQQ21CC"
WT_PARENT="$TMP_ROOT/wt-parent"
mkdir -p "$WT_PARENT"
: > "$FAKE_TR_LOG"
: > "$FAKE_TR_ARGS_PRE"
: > "$FAKE_TR_ARGS_LAUNCH"
rm -f "$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-$ID_WTP.json" \
      "$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-$ID_WTP.dispatch.log" \
      "$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-$ID_WTP.lock"
out13="$(timeout 60 bash "$SCRIPT" "$ID_WTP" --worktree-parent "$WT_PARENT" --dry-run 2>"$TMP_ROOT/case13.err")"; rc13=$?
assert_eq "case 13 dry-run exits 0" "0" "$rc13"
assert_contains "case 13 printed command carries --worktree-parent" "$out13" "--worktree-parent $WT_PARENT"
# The real launch: the NUL-delimited argv records carry the flag and its value as ONE pair.
: > "$FAKE_TR_LOG"
: > "$FAKE_TR_ARGS_PRE"
: > "$FAKE_TR_ARGS_LAUNCH"
timeout 60 bash "$SCRIPT" "$ID_WTP" --worktree-parent "$WT_PARENT" >"$TMP_ROOT/case13-real.out" 2>"$TMP_ROOT/case13-real.err"; rc13r=$?
assert_eq "case 13 worktree-parent launch exits 0" "0" "$rc13r"
if ! wait_for_log_lines 100 "$FAKE_TR_LOG" 2; then
  echo "FAIL (case 13): the detached launch record never landed within 10s" >&2
  FAIL=$((FAIL + 1))
fi
mapfile -d '' wtp_records < "$FAKE_TR_ARGS_LAUNCH"
wtp_pair=0
i=0
while [ "$i" -lt "${#wtp_records[@]}" ]; do
  if [ "${wtp_records[$i]}" = "--worktree-parent" ]; then
    [ "${wtp_records[$((i + 1))]}" = "$WT_PARENT" ] || wtp_pair=1
    break
  fi
  i=$((i + 1))
done
[ "$i" -lt "${#wtp_records[@]}" ] || wtp_pair=1
assert_eq "case 13 launch NUL records carry --worktree-parent <dir> as one pair" "0" "$wtp_pair"
# Negative control: WITHOUT the flag the launch records carry no --worktree-parent at all.
ID_WTP_NEG="01JQQSPV45SDZMXAA0STQQ21CC"
: > "$FAKE_TR_LOG"
: > "$FAKE_TR_ARGS_LAUNCH"
rm -f "$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-$ID_WTP_NEG.json" \
      "$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-$ID_WTP_NEG.dispatch.log" \
      "$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-$ID_WTP_NEG.lock"
timeout 60 bash "$SCRIPT" "$ID_WTP_NEG" >"$TMP_ROOT/case13neg.out" 2>"$TMP_ROOT/case13neg.err"; rc13n=$?
assert_eq "case 13 negative-control launch exits 0" "0" "$rc13n"
if ! wait_for_log_lines 100 "$FAKE_TR_LOG" 2; then
  echo "FAIL (case 13 neg): the detached launch record never landed within 10s" >&2
  FAIL=$((FAIL + 1))
fi
assert_not_contains "case 13 negative control: no flag => no --worktree-parent record" \
  "$(tr '\0' '\n' < "$FAKE_TR_ARGS_LAUNCH")" "--worktree-parent"
rm -f "$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-$ID_WTP.json" \
      "$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-$ID_WTP.dispatch.log" \
      "$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-$ID_WTP_NEG.json" \
      "$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-$ID_WTP_NEG.dispatch.log"

out14="$(timeout 60 bash "$SCRIPT" "01JQQSPW45SDZMXAA0STQQ21CC" --allow-merged --dry-run 2>"$TMP_ROOT/case14.err")"; rc14=$?
assert_eq "case 14 allow-merged exits 0" "0" "$rc14"
assert_contains "case 14 passes allow-merged" "$out14" "--allow-merged"

# ---- case 15: gap 1 --base <ref> — continue an EXISTING branch instead of origin/develop --------
# The lane.sh LANE_BASE case: the operator names the branch's existing base. <ref> must ride
# three places — the printed ticket-run command, the launch's NUL argv records as ONE pair
# (case 13's pattern), and the brief's contract line (分支 …，base …). Omitted keeps the
# origin/develop default (case 3/13 above already pin it). Negative control: revert
# `base="${BASE_REF:-origin/develop}"` to `base="origin/develop"` — this case's --base
# assertions go RED (the printed command, the pair and the brief line all keep origin/develop).
ID_BASE="01JQQSPX45SDZMXAA0STQQ22CC"
BASE_REF_VAL="$TMP_ROOT/lane-base-ref"
: > "$FAKE_TR_LOG"
: > "$FAKE_TR_ARGS_PRE"
: > "$FAKE_TR_ARGS_LAUNCH"
rm -f "$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-$ID_BASE.json" \
      "$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-$ID_BASE.dispatch.log" \
      "$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-$ID_BASE.lock"
out15="$(timeout 60 bash "$SCRIPT" "$ID_BASE" --base "$BASE_REF_VAL" --dry-run 2>"$TMP_ROOT/case15.err")"; rc15=$?
assert_eq "case 15 dry-run exits 0" "0" "$rc15"
assert_contains "case 15 printed command carries --base <ref>" "$out15" "--base $BASE_REF_VAL"
brief15="$(cat "$AUTOPILOT_HOME/state/dispatch-ticket/$ID_BASE.md.dry" 2>/dev/null)"
assert_contains "case 15 brief contract line names the base" "$brief15" "base \`$BASE_REF_VAL\`"
# The real launch: the NUL-delimited argv records carry --base and <ref> as ONE pair.
: > "$FAKE_TR_LOG"
: > "$FAKE_TR_ARGS_LAUNCH"
timeout 60 bash "$SCRIPT" "$ID_BASE" --base "$BASE_REF_VAL" >"$TMP_ROOT/case15-real.out" 2>"$TMP_ROOT/case15-real.err"; rc15r=$?
assert_eq "case 15 base launch exits 0" "0" "$rc15r"
if ! wait_for_log_lines 100 "$FAKE_TR_LOG" 2; then
  echo "FAIL (case 15): the detached launch record never landed within 10s" >&2
  FAIL=$((FAIL + 1))
fi
mapfile -d '' base_records < "$FAKE_TR_ARGS_LAUNCH"
base_pair=0
i=0
while [ "$i" -lt "${#base_records[@]}" ]; do
  if [ "${base_records[$i]}" = "--base" ]; then
    [ "${base_records[$((i + 1))]}" = "$BASE_REF_VAL" ] || base_pair=1
    break
  fi
  i=$((i + 1))
done
[ "$i" -lt "${#base_records[@]}" ] || base_pair=1
assert_eq "case 15 launch NUL records carry --base <ref> as one pair" "0" "$base_pair"
assert_not_contains "case 15 launch does not fall back to origin/develop" \
  "$(tr '\0' '\n' < "$FAKE_TR_ARGS_LAUNCH")" "--base
origin/develop"
rm -f "$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-$ID_BASE.json" \
      "$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-$ID_BASE.dispatch.log"

echo "dispatch-ticket.test.sh: PASS=$PASS FAIL=$FAIL"
[ "$FAIL" -eq 0 ]
