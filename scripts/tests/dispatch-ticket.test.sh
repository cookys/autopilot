#!/usr/bin/env bash
# dispatch-ticket.test.sh — tests for scripts/dispatch-ticket.sh (the one-line dispatch entry).
#
# The external world is fake: a fake `fleet` (PATH-prepended stub printing a fixed ticket JSON
# with warning lines in front, via AUTOPILOT_FLEET_BIN) and a fake ticket-run (records its argv
# via DISPATCH_TICKET_TICKET_RUN). A fake resolve-dispatch (DISPATCH_TICKET_RESOLVE_DISPATCH)
# answers the implementer seat. No real fleet, no real engine, no real repo is touched: HOME,
# AUTOPILOT_HOME and AUTOPILOT_DISPATCH_RUNS_DIR all point inside the test sandbox.
#
# Cases:
#   1. a complete ticket --dry-run: exit 0, the written brief carries the done_when
#      items verbatim, needs_spec=false, and NOTHING is dispatched (the fake ticket-run's argv
#      log stays empty).
#   2. a ticket missing done_when --dry-run: exit 0, needs_spec=true, and the brief carries the
#      「先補齊驗收條件再實作」 section.
#   3. a real start: the fake ticket-run is called exactly once, its argv carries --fleet-task
#      and --branch, and the stdout JSON line carries job/ticket/branch/brief/needs_spec.
#
# Negative control (NOT run by this file — the pipeline runs it): delete the done_when section
# from the brief (the `## 驗收條件（done_when，原文逐條）` block in write_brief); case 1's
# "brief carries the done_when text verbatim" assertion must then go RED. The assertion is a
# literal substring of the ticket JSON's done_when item text, so only the brief section can
# satisfy it.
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

# ---- sandbox ------------------------------------------------------------------------------------------
export HOME="$TMP_ROOT/home"
mkdir -p "$HOME" "$TMPDIR" "$TMP_ROOT/runs" "$TMP_ROOT/bin"
export AUTOPILOT_HOME="$TMP_ROOT/home/.autopilot"
export AUTOPILOT_DISPATCH_RUNS_DIR="$TMP_ROOT/runs"

# Two valid ULIDs (26 chars, Crockford base32).
ID_FULL="01VMF69A86789ABCDEFGHJKMNP"
ID_NODW="01HYCFNP66789ABCDEFGHJKMNP"
# Branch the script derives: feat/<last 8 chars of the id, lowercased>.
BRANCH_FULL="feat/$(printf '%s' "$ID_FULL" | tr 'A-Z' 'a-z' | tail -c 8)"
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
# Records one line of its argv per call; writes a terminal-state JSON to --out so the job file
# exists; exits 0.
cat > "$TMP_ROOT/bin/ticket-run-fake.sh" <<'FAKE_TR'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$FAKE_TR_LOG"
_out=""
_prev=""
for _a in "$@"; do
  [ "$_prev" = "--out" ] && _out="$_a"
  _prev="$_a"
done
unset _prev _a
[ -n "$_out" ] && printf '{"terminal":"dry_run"}\n' > "$_out"
exit 0
FAKE_TR
chmod +x "$TMP_ROOT/bin/ticket-run-fake.sh"
export FAKE_TR_LOG="$TMP_ROOT/tr-log.txt"
: > "$FAKE_TR_LOG"

# ---- fake resolve-dispatch ----------------------------------------------------------------------------
cat > "$TMP_ROOT/bin/resolve-fake.sh" <<'FAKE_RD'
#!/usr/bin/env bash
printf '{"model":"qwen4-a3b","mode":"default","runner":"cc-shim","endpoint":"qwen4_35b_local","source":"default"}\n'
FAKE_RD
chmod +x "$TMP_ROOT/bin/resolve-fake.sh"

export AUTOPILOT_FLEET_BIN="$TMP_ROOT/bin/fleet"
export DISPATCH_TICKET_TICKET_RUN="$TMP_ROOT/bin/ticket-run-fake.sh"
export DISPATCH_TICKET_RESOLVE_DISPATCH="$TMP_ROOT/bin/resolve-fake.sh"
export FAKE_TICKET_JSON

# ---- case 1: a complete ticket, --dry-run ---------------------------------------------------------------
export FAKE_TICKET_JSON="$TMP_ROOT/ticket-full.json"
mkdir -p "$AUTOPILOT_HOME/state/dispatch-ticket"
printf "active job sentinel\n" > "$AUTOPILOT_HOME/state/dispatch-ticket/$ID_FULL.md"
out1="$(bash "$SCRIPT" "$ID_FULL" --dry-run 2>"$TMP_ROOT/case1.err")"
rc1=$?
assert_eq "case 1 dry-run exits 0" "0" "$rc1"
brief1="$(cat "$AUTOPILOT_HOME/state/dispatch-ticket/$ID_FULL.md.dry")"
assert_eq "case 1 preserves active brief" "active job sentinel" "$(cat "$AUTOPILOT_HOME/state/dispatch-ticket/$ID_FULL.md")"
assert_contains "case 1 command uses dry brief" "$out1" "--brief $AUTOPILOT_HOME/state/dispatch-ticket/$ID_FULL.md.dry"
assert_contains "case 1 brief carries done_when item 1 verbatim" "$brief1" "$DW1"
assert_contains "case 1 brief carries done_when item 2 verbatim" "$brief1" "$DW2"
assert_contains "case 1 brief starts with the Fleet-Task line" "$brief1" "Fleet-Task: $ID_FULL"
assert_contains "case 1 brief carries the report location" "$brief1" "fleet task comment $ID_FULL"
assert_contains "case 1 brief carries the commit trailer contract" "$brief1" "Fleet-Task: $ID_FULL\`。"
assert_contains "case 1 brief carries the SCOPE line contract" "$brief1" "SCOPE:"
assert_contains "case 1 prints the brief" "$out1" "$brief1"
assert_contains "case 1 prints needs_spec false" "$out1" "needs_spec=false"
assert_contains "case 1 prints the ticket-run command it would run" "$out1" "--fleet-task $ID_FULL"
assert_contains "case 1 command carries the derived branch" "$out1" "--branch $BRANCH_FULL"
assert_eq "case 1 dispatches nothing" "0" "$(wc -l < "$FAKE_TR_LOG" | tr -d ' ')"

# ---- case 2: a ticket missing done_when, --dry-run --------------------------------------------------------
export FAKE_TICKET_JSON="$TMP_ROOT/ticket-nodw.json"
out2="$(bash "$SCRIPT" "$ID_NODW" --dry-run 2>"$TMP_ROOT/case2.err")"
rc2=$?
assert_eq "case 2 dry-run exits 0" "0" "$rc2"
brief2="$(cat "$AUTOPILOT_HOME/state/dispatch-ticket/$ID_NODW.md.dry")"
assert_contains "case 2 brief carries the 補齊 section" "$brief2" "先補齊驗收條件再實作"
assert_contains "case 2 prints the brief" "$out2" "$brief2"
assert_contains "case 2 prints needs_spec true" "$out2" "needs_spec=true"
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
  repo_out="$(bash "$SCRIPT" "$ID_NODW" --dry-run 2>"$TMP_ROOT/repo.err")"
  assert_eq "repo $spec exits 0" "0" "$?"
  expected_repo="$REPO_ROOT"
  [ "$spec" = valid ] && expected_repo="$HOME/projects/good-repo"
  assert_contains "repo $spec resolves safely" "$repo_out" "--repo-root $expected_repo --out "
done

# Goal and body are independent: body still supplies context and repo selection.
printf '%s' '{"title":"ticket title","goal":"specific goal","body":"body context\nrepo: good-repo","done_when":["done"]}' > "$TMP_ROOT/goal-body.json"
export FAKE_TICKET_JSON="$TMP_ROOT/goal-body.json"
goal_body_out="$(bash "$SCRIPT" "$ID_NODW" --dry-run 2>"$TMP_ROOT/goal-body.err")"
assert_eq "goal and body exits 0" "0" "$?"
assert_contains "goal retained" "$goal_body_out" "specific goal"
assert_contains "body retained" "$goal_body_out" "body context"
assert_contains "body repo selected" "$goal_body_out" "--repo-root $HOME/projects/good-repo --out "

# Identical title and body must appear only once in the goal section.
printf '%s' '{"title":"same goal","body":"same goal"}' > "$TMP_ROOT/same-goal.json"
export FAKE_TICKET_JSON="$TMP_ROOT/same-goal.json"
same_goal_out="$(bash "$SCRIPT" "$ID_NODW" --dry-run 2>"$TMP_ROOT/same-goal.err")"
assert_eq "identical title and body exits 0" "0" "$?"
assert_contains "identical title and body appears once in goal" "$(cat "$AUTOPILOT_HOME/state/dispatch-ticket/$ID_NODW.md.dry")" "$(printf '## 目標\n\nsame goal\n\n## 驗收條件')"

# Negative control: restore the empty title/body exit-3 guard; both blank-ticket
# invocations must fail instead of reaching the specification/goal handling.
printf '%s' '{"title":"","body":"","done_when_items":[]}' > "$TMP_ROOT/blank.json"
export FAKE_TICKET_JSON="$TMP_ROOT/blank.json"
blank_out="$(bash "$SCRIPT" "$ID_NODW" --dry-run 2>"$TMP_ROOT/blank.err")"
assert_eq "blank ticket exits 0" "0" "$?"
assert_contains "blank ticket needs spec" "$blank_out" "needs_spec=true"
assert_contains "blank ticket requests specification" "$(cat "$AUTOPILOT_HOME/state/dispatch-ticket/$ID_NODW.md.dry")" "先補齊驗收條件再實作"
blank_goal_out="$(bash "$SCRIPT" "$ID_NODW" --goal "補充目標" --dry-run 2>"$TMP_ROOT/blank-goal.err")"
assert_eq "blank ticket with goal exits 0" "0" "$?"
assert_contains "blank ticket carries supplied goal" "$(cat "$AUTOPILOT_HOME/state/dispatch-ticket/$ID_NODW.md.dry")" "補充目標（派出時給定）：補充目標"

# ---- case 3: a real start ----------------------------------------------------------------------------------
export FAKE_TICKET_JSON="$TMP_ROOT/ticket-full.json"
: > "$FAKE_TR_LOG"
out3="$(bash "$SCRIPT" "$ID_FULL" 2>"$TMP_ROOT/case3.err")"
rc3=$?
assert_eq "case 3 exits 0" "0" "$rc3"
# The fake ticket-run runs detached; give the detach a moment to land before reading its log.
sleep 1
assert_eq "case 3 fake ticket-run called exactly once" "1" "$(wc -l < "$FAKE_TR_LOG" | tr -d ' ')"
tr_args="$(cat "$FAKE_TR_LOG")"
assert_contains "case 3 ticket-run called with --fleet-task" "$tr_args" "--fleet-task $ID_FULL"
assert_contains "case 3 ticket-run called with --branch" "$tr_args" "--branch $BRANCH_FULL"
assert_contains "case 3 ticket-run called with --base origin/develop" "$tr_args" "--base origin/develop"
assert_contains "case 3 ticket-run called with the brief file" "$tr_args" "--brief $AUTOPILOT_HOME/state/dispatch-ticket/$ID_FULL.md"
# The stdout JSON line: job/ticket/branch/brief/needs_spec.
json_line="$(printf '%s\n' "$out3" | tail -1)"
assert_contains "case 3 stdout JSON has job" "$json_line" '"job":'
assert_contains "case 3 stdout JSON has ticket" "$json_line" "\"ticket\":\"$ID_FULL\""
assert_contains "case 3 stdout JSON has branch" "$json_line" '"branch":"feat/'
assert_contains "case 3 stdout JSON has brief" "$json_line" '"brief":'
assert_contains "case 3 stdout JSON has needs_spec false" "$json_line" '"needs_spec":false'
# The brief file exists on disk with the same contract as the printed one.
assert_contains "case 3 brief file carries done_when verbatim" "$(cat "$AUTOPILOT_HOME/state/dispatch-ticket/$ID_FULL.md" 2>/dev/null)" "$DW1"

echo "dispatch-ticket.test.sh: PASS=$PASS FAIL=$FAIL"
[ "$FAIL" -eq 0 ]
