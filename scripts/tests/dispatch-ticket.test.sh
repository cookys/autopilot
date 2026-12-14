#!/usr/bin/env bash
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
  # Optional stdout noise BEFORE any stderr text: dispatch-ticket must read the guard's
  # blocked text from stderr, not from a combined stream where a stdout progress line
  # would replace the guard's first stderr line.
  [ -n "${FAKE_TR_PRECHECK_OUT:-}" ] && printf '%s\n' "$FAKE_TR_PRECHECK_OUT"
  [ -n "${FAKE_TR_PRECHECK_ERR:-}" ] && printf '%s\n' "$FAKE_TR_PRECHECK_ERR" >&2
  exit "${FAKE_TR_PRECHECK_RC:-0}"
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

# ---- case 3: a real start ----------------------------------------------------------------------------------
export FAKE_TICKET_JSON="$TMP_ROOT/ticket-full.json"
: > "$FAKE_TR_LOG"
: > "$FAKE_TR_ARGS_PRE"
: > "$FAKE_TR_ARGS_LAUNCH"
out3="$(timeout 60 bash "$SCRIPT" "$ID_FULL" 2>"$TMP_ROOT/case3.err")"
rc3=$?
assert_eq "case 3 exits 0" "0" "$rc3"
# The fake ticket-run runs detached; give the detach a moment to land before reading its log.
sleep 1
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
sleep 1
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
  --impl-model qwen4-a3b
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
sleep 1
mapfile -d '' nl_records < "$TMP_ROOT/tr-args-launch-nl.nul"
# The detached launch wrote ONE complete argument array (14 NUL records) — exactly twice the
# precheck's would be 28; a stripped repo-root would still be 14 records but with the wrong
# bytes (checked below), and a wrapper that lost the argument entirely would be fewer.
assert_eq "case 3 newline-suffixed launch wrote one argument array (NUL records)" "14" "${#nl_records[@]}"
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

echo "dispatch-ticket.test.sh: PASS=$PASS FAIL=$FAIL"
[ "$FAIL" -eq 0 ]