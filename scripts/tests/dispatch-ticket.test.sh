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
#      the stdout JSON line carries job/ticket/branch/brief/role/needs_spec.
#   4. a refused pre-launch precheck (the fake ticket-run exits non-zero on its --dry-run
#      call): NOTHING is dispatched (the fake is called exactly once and that call is dry),
#      stderr carries `blocked:` with the guard's own first STDERR line verbatim plus one
#      `try:` line from the guard table, exit 5. Shapes: an unknown refusal (fallback try
#      line), a pre-created branch (the resolve-dispatch --emit-command try line), a dirty
#      worktree (the ticket-run rerun try line), a space-bearing repo-root path (the try
#      line quotes it), stdout noise before the guard (the blocked text stays stderr),
#      ticket-run exit 126/127 (never converted to success), and empty stderr (fallback).
#
# Negative control (NOT run by this file — the pipeline runs it):
#   case 2 — delete the foreman routing in dispatch-ticket.sh (the `role="foreman"` branch
#   in the needs_spec block): case 2's Role/branch/resolver-role assertions must go RED.
#   case 4 — delete the precheck block (the `timeout ... --dry-run` call and its
#   non-zero branch): case 4's "nothing dispatched" and blocked/try assertions must go
#   RED (the fake ticket-run would be launched and exit 0).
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
cat > "$TMP_ROOT/bin/ticket-run-fake.sh" <<'FAKE_TR'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "$FAKE_TR_LOG"
_dry=0
for _a in "$@"; do [ "$_a" = "--dry-run" ] && _dry=1; done
if [ "$_dry" = 1 ]; then
  # Optional stdout noise BEFORE any stderr text: dispatch-ticket must read the guard's
  # blocked text from stderr, not from a combined stream where a stdout progress line
  # would replace the guard's first stderr line.
  [ -n "${FAKE_TR_PRECHECK_OUT:-}" ] && printf '%s\n' "$FAKE_TR_PRECHECK_OUT"
  [ -n "${FAKE_TR_PRECHECK_ERR:-}" ] && printf '%s\n' "$FAKE_TR_PRECHECK_ERR" >&2
  exit "${FAKE_TR_PRECHECK_RC:-0}"
fi
_out=""
_prev=""
for _a in "$@"; do
  [ "$_prev" = "--out" ] && _out="$_a"
  _prev="$_a"
done
unset _prev _a _dry
# The real launch runs under the wrapper script: its parent process is `bash <wrapper>`.
# Copy the wrapper into the sandbox so the wrapper-content assertions can read it even
# after dispatch-ticket cleans the mktemp file up (the fake's own $0 is the fake, not the
# wrapper; the wrapper is the parent).
if [ -n "${FAKE_TR_WRAP_SNAPSHOT:-}" ]; then
  _ppid="$(ps -o ppid= -p $$ 2>/dev/null | tr -d ' ')"
  if [ -n "$_ppid" ] && [ -r "/proc/$_ppid/cmdline" ]; then
    _w="$(tr '\0' '\n' < "/proc/$_ppid/cmdline" 2>/dev/null | sed -n 2p)"
    [ -n "$_w" ] && [ -f "$_w" ] && cp "$_w" "$FAKE_TR_WRAP_SNAPSHOT" 2>/dev/null || true
  fi
  unset _ppid _w
fi
[ -n "$_out" ] && printf '{"terminal":"dry_run"}\n' > "$_out"
exit "${FAKE_TR_RC:-0}"
FAKE_TR
chmod +x "$TMP_ROOT/bin/ticket-run-fake.sh"
export FAKE_TR_LOG="$TMP_ROOT/tr-log.txt"
: > "$FAKE_TR_LOG"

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
# The wrapper file is an mktemp file the script may clean up before the assertions run;
# the fake ticket-run copies the WRAPPER that launched it (its parent process, read from
# /proc/<ppid>/cmdline) into the sandbox the moment it starts — deterministic, no race.
export FAKE_TR_WRAP_SNAPSHOT="$TMP_ROOT/wrap-snapshot.txt"
: > "$FAKE_TR_WRAP_SNAPSHOT"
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
# The detached wrapper carries the same argument array (one argument array feeds the
# precheck, the wrapper and the printed command). A wrapper that lost its arguments would
# still log a bare call above — this pins the wrapper's own content; the fake ticket-run
# snapshots the wrapper (its parent process) into $FAKE_TR_WRAP_SNAPSHOT at launch time.
wrapper="$(cat "$TMP_ROOT/wrap-snapshot.txt" 2>/dev/null)"
assert_contains "case 3 detached wrapper carries --fleet-task" "$wrapper" "'--fleet-task' '$ID_FULL'"
assert_contains "case 3 detached wrapper carries the brief" "$wrapper" "'--brief' '$AUTOPILOT_HOME/state/dispatch-ticket/$ID_FULL.md'"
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
SPACES_REPO="$TMP_ROOT/space repo"
mkdir -p "$SPACES_REPO"
AUTOPILOT_HOME="$TMP_ROOT/home/.autopilot" AUTOPILOT_DISPATCH_RUNS_DIR="$TMP_ROOT/runs" \
  FAKE_TR_PRECHECK_ERR="dispatch-hetero: retained worktree is dirty" \
  FAKE_TR_PRECHECK_RC=2 \
  timeout 60 bash "$SCRIPT" "$ID_FULL" --repo-root "$SPACES_REPO" \
  >"$TMP_ROOT/case4-spaces.out" 2>"$TMP_ROOT/case4-spaces.err" || CASE4_RC=$?
assert_eq "case 4 spaces-in-path refusal exits 5" "5" "$CASE4_RC"
# %q escapes the space in the path as `\ ` — that is the one-word form the finding asks for.
assert_contains "case 4 spaces-in-path try line quotes the repo-root path" \
  "$(cat "$TMP_ROOT/case4-spaces.err")" "--repo-root ${SPACES_REPO/ /\\ } "
assert_contains "case 4 spaces-in-path try line quotes the brief path" \
  "$(cat "$TMP_ROOT/case4-spaces.err")" "--brief $AUTOPILOT_HOME/state/dispatch-ticket/$ID_FULL.md "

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