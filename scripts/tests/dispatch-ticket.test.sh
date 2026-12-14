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
#      line carries job/ticket/branch/brief/role/needs_spec.
#   4. a refused pre-launch precheck (the fake ticket-run exits non-zero on its --dry-run
#      call): NOTHING is dispatched (the fake is called exactly once and that call is dry),
#      stderr carries `blocked:` with the guard's own first STDERR line verbatim plus one
#      `try:` line from the guard table, exit 5. Shapes: an unknown refusal (fallback try
#      line), a pre-created branch (the resolve-dispatch --emit-command try line), a dirty
#      worktree (the ticket-run rerun try line), a space-bearing repo-root path (the try
#      line quotes it), stdout noise before the guard (the blocked text stays stderr),
#      ticket-run exit 126/127 (never converted to success), and empty stderr (fallback).
#   5. --rerun against a FINISHED job: a terminal=impl_failed job (no guard line) bounces a
#      plain rerun (exit 1, hint line, nothing dispatched); --rerun archives the finished
#      job's files (suffix .impl_failed.<epoch>), launches again (fake ticket-run called
#      twice: precheck + launch) and exits 0; terminal=merged is never rerun even with the
#      flag (exit 1, no archive, nothing dispatched); a guard-refused job stays exit 5 even
#      with --rerun (the guard condition must be cleared first — hint line present).
#   5b2. premature-archive: a preview (--dry-run --rerun) and a precheck-REFUSED launch both
#      preserve the finished job's files (nothing archived, nothing dispatched), and the real
#      rerun after a refusal still archives and launches (the deferred archive is not lost).
#   6. nested-items-regression: done_when_items shaped as an object containing an items array
#      (done_when absent) is COMPLETE — needs_spec=false, the items verbatim, no foreman
#      header (the previous direct-array-only fallback routed these tickets to the foreman).
#   7. merged-without-log: a merged job whose dispatch log was removed is still rejected
#      (exit 1, never rerun) — the terminal check reads the job file alone, before any log.
#   8. rerun-unverified-state: --rerun over an UNVERIFIED state refuses — a RUNNING job,
#      an unparseable job file, a missing terminal field, an unknown terminal value, and an
#      unreadable dispatch log all exit 1 with the reason on stderr, dispatch nothing, and
#      preserve the job's files; a FAILED terminal with an EMPTY readable log still reruns
#      (the check succeeded — no guard text is a CLEARED log, not a failed check).
#   9. rerun-stale-terminal: a per-ticket flock on <runs dir>/$TICKET.lock serializes
#      concurrent invocations; the merged-shape rerun over a replaced job refuses and
#      archives nothing (the lock file exists in the runs dir).
#   10. rerun-launch-rollback (wrapper-first): a failed wrapper write (read-only TMPDIR →
#      mktemp fails) exits 4 with the finished job PRESERVED and nothing archived (delta).
#   11. rerun-launch-rollback (detach restore): a failed detach (read-only
#      AUTOPILOT_DISPATCH_LOG_DIR → the log redirection fails synchronously) exits 1 and
#      RESTORES both archived files (job + log back, no new archive left, delta).
#
# Negative control (NOT run by this file — the pipeline runs it):
#   case 2 — delete the foreman routing in dispatch-ticket.sh (the `role="foreman"` branch
#   in the needs_spec block): case 2's Role/branch/resolver-role assertions must go RED.
#   case 4 — delete the precheck block (the `timeout ... --dry-run` call and its
#   non-zero branch): case 4's "nothing dispatched" and blocked/try assertions must go
#   RED (the fake ticket-run would be launched and exit 0).
#   case 2 (done_when shape) — restore the old `o.done_when ?? o.done_when_items` selection:
#   the real-shape ticket (done_when {total,checked} counts + done_when_items texts) yields
#   zero items and the foreman path takes over, so the real-shape item assertions go RED.
#   case 5 — delete the --rerun archive branch: the plain-rerun exit-1 bounce and the
#   rerun-launch assertions must go RED (the finished job keeps bouncing).
#   case 5b2 — archive immediately on the earlier reading instead of deferring it to the
#   post-precheck launch path (the premature-archive shape): the preview and refused-launch
#   preservation assertions (job file still on disk, nothing archived) must go RED.
#   case 6 — restrict the fallback to a direct array only (`fromItems(o.done_when_items)`
#   without the object-with-items extraction): the nested done_when_items shape yields zero
#   items, needs_spec flips to true and the foreman header reappears — case 6 goes RED.
#   case 7 — re-require the dispatch log for the terminal reading (`-e "$out_file"` plus
#   `[ -r "$dispatch_log" ]` gating the whole block): a merged job with no log skips the
#   terminal check entirely, the rerun launches and case 7's exit-1 / dispatches-nothing
#   assertions go RED.
#   case 8 — drop the terminal_class/refusal branches (restore the old fall-through where a
#   non-failed, unparseable or unreadable-state job launches anyway): every case-8 shape
#   launches and the exit-1 / reason / dispatches-nothing assertions go RED.
#   case 9 — remove the flock serialization (`acquire_ticket_lock` call) and the
#   revalidate_failed_job call: a concurrent second rerun over a replaced job archives the
#   replacement and case 9's no-archive assertions go RED.
#   case 10 — restore the old order (archive BEFORE the wrapper's mktemp): a failed wrapper
#   write exits 4 with the finished job already archived, so case 10's job-preserved /
#   archives-nothing assertions go RED.
#   case 11 — drop the restore_archived_job call in the detach-failure branch: the job stays
#   archived after a failed detach and case 11's restored-job / no-new-archive assertions go
#   RED.
#   cases 3/5b/5b2 (detached-launch-race) — replace the bounded wait_for_log_lines poll with
#   a fixed `sleep 1`: on a loaded host the second (launch) record is not there yet, so the
#   assertions read only the precheck's call and go RED (the wait ends on the OBSERVED record,
#   never on a guessed duration).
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
: > "$FAKE_TR_LOG"
: > "$FAKE_TR_ARGS_PRE"
: > "$FAKE_TR_ARGS_LAUNCH"
rm -f "$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-$ID_FULL.json" \
      "$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-$ID_FULL.dispatch.log"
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
mapfile -d '' spaces_records < "$FAKE_TR_ARGS_LAUNCH"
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
  "$(tr '\0' '\n' < "$FAKE_TR_ARGS_LAUNCH" | grep -cxF "$SPACES_REPO")"
# Wait for THIS shape's detached fake to finish before the next shape truncates the logs:
# poll until the launch record file holds exactly one complete argument array.
nl_wait=0
while [ "$nl_wait" -lt 50 ]; do
  [ "$(tr '\0' '\n' < "$FAKE_TR_ARGS_LAUNCH" | grep -cxF 'qwen4-a3b')" -ge 1 ] && break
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
# This shape reads its OWN launch records (env override, private files): the SHARED
# $FAKE_TR_ARGS_LAUNCH still carries records from earlier shapes' detached fakes (a detached
# fake may append after the truncation above).
# The call count comes from the NUL records, NOT from `wc -l` on the flat log: this shape's
# repo-root ends in a newline, so the flat `$*` line BREAKS into two physical lines per call
# (4 lines for 2 calls) — the flat log's line count is exactly the lossy reading this whole
# block exists to reject.
: > "$TMP_ROOT/tr-args-launch-nl.nul"
rm -f "$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-$ID_FULL.json" \
      "$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-$ID_FULL.dispatch.log"
FAKE_TR_ARGS_LAUNCH="$TMP_ROOT/tr-args-launch-nl.nul" \
timeout 60 bash "$SCRIPT" "$ID_FULL" --repo-root "$NL_REPO" \
  >"$TMP_ROOT/case3-nl.out" 2>"$TMP_ROOT/case3-nl.err"
rc_nl=$?
assert_eq "case 3 newline-suffixed repo-root launch exits 0" "0" "$rc_nl"
# Bounded wait for the detached launch's NUL records (detached-launch-race): the flat log
# cannot be counted here (this shape's repo-root ends in a newline, so one call breaks into
# two physical lines); wait on the NUL record file instead — 14 records = one complete array.
nl_wait2=0
while [ "$nl_wait2" -lt 100 ]; do
  [ "$(tr '\0' '\n' < "$TMP_ROOT/tr-args-launch-nl.nul" | grep -cxF -- '--out')" -ge 1 ] && break
  nl_wait2=$((nl_wait2 + 1))
  sleep 0.1
done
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

# ---- case 5: --rerun against a finished job ---------------------------------------------------------------
# A finished job (terminal state in the --out file) used to be a dead end: a plain rerun
# reported it and exited 1 with no way forward but a hand-archived job file. --rerun archives
# the finished job's files (never deletes) and launches again. Shapes: a FAILED terminal
# (impl_failed) bounces without the flag (exit 1, hint), launches with it (exit 0, archived,
# fake ticket-run called twice: precheck + launch); terminal=merged is NEVER rerun even with
# the flag; a guard-refused job stays exit 5 even with --rerun (clear the guard first).
export FAKE_TICKET_JSON="$TMP_ROOT/ticket-full.json"
JOB_FILE="$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-$ID_FULL.json"
DISPATCH_LOG="$AUTOPILOT_DISPATCH_RUNS_DIR/dispatch-ticket-$ID_FULL.dispatch.log"
seed_finished_job() { # <terminal> [guard text]
  printf '{"terminal":"%s"}\n' "$1" > "$JOB_FILE"
  if [ -n "${2:-}" ]; then printf '%s\n' "$2" > "$DISPATCH_LOG"; else : > "$DISPATCH_LOG"; fi
}

# (a) a FAILED terminal without --rerun: bounce, exit 1, nothing dispatched, hint line.
: > "$FAKE_TR_LOG"
seed_finished_job "impl_failed"
rr_out="$(timeout 60 bash "$SCRIPT" "$ID_FULL" 2>"$TMP_ROOT/case5a.err")"; rr_rc=$?
assert_eq "case 5a failed terminal without --rerun exits 1" "1" "$rr_rc"
assert_contains "case 5a failed terminal reports the finished run" "$(cat "$TMP_ROOT/case5a.err")" "terminal=impl_failed"
assert_contains "case 5a failed terminal hints the rerun flag" "$(cat "$TMP_ROOT/case5a.err")" "--rerun"
assert_eq "case 5a failed terminal without --rerun dispatches nothing" "0" "$(wc -l < "$FAKE_TR_LOG" | tr -d ' ')"
# The finished job is untouched without the flag. Routed through assert_eq: a bare
# `[ -f ... ]` under set -uo pipefail cannot increment FAIL, so a broken preservation
# check would be silently discarded and the case would still pass.
if [ -f "$JOB_FILE" ]; then preservation="kept"; else preservation="missing"; fi
assert_eq "case 5a finished job preserved without --rerun" "kept" "$preservation"

# (b) the same FAILED terminal WITH --rerun: archived (not deleted), launched again, exit 0.
: > "$FAKE_TR_LOG"
rr_out="$(timeout 60 bash "$SCRIPT" "$ID_FULL" --rerun 2>"$TMP_ROOT/case5b.err")"; rr_rc=$?
assert_eq "case 5b failed terminal with --rerun exits 0" "0" "$rr_rc"
assert_contains "case 5b rerun prints the archive note" "$(cat "$TMP_ROOT/case5b.err")" "archived finished terminal=impl_failed"
shopt -s nullglob
archived=( "$AUTOPILOT_DISPATCH_RUNS_DIR"/dispatch-ticket-$ID_FULL.json.impl_failed.* )
assert_eq "case 5b rerun archives the finished job file" "1" "${#archived[@]}"
archived_log=( "$AUTOPILOT_DISPATCH_RUNS_DIR"/dispatch-ticket-$ID_FULL.dispatch.log.impl_failed.* )
assert_eq "case 5b rerun archives the finished dispatch log" "1" "${#archived_log[@]}"
shopt -u nullglob
# Bounded wait for the rerun's detached launch record (detached-launch-race): the second call
# must be OBSERVED before the assertions read the log — a fixed sleep reads it whenever.
if ! wait_for_log_lines 100 "$FAKE_TR_LOG" 2; then
  echo "FAIL (case 5b): the rerun launch record never landed within 10s" >&2
  FAIL=$((FAIL + 1))
fi
# The launch went through: the fake ticket-run was called exactly twice (precheck + launch)
# and the second call is NOT a dry run.
assert_eq "case 5b rerun fake ticket-run called exactly twice" "2" "$(wc -l < "$FAKE_TR_LOG" | tr -d ' ')"
assert_not_contains "case 5b rerun launch carries no --dry-run" "$(sed -n 2p "$FAKE_TR_LOG")" "--dry-run"
assert_contains "case 5b rerun stdout is the job JSON line" "$rr_out" '"job":'

# (b2) premature-archive: a PREVIEW (--dry-run) and a REFUSED launch must both preserve the
# finished job's files. The rerun archive is deferred until a real launch passes its precheck,
# so neither path may move the job file or the dispatch log. Case (b) archived its own job;
# re-seed a fresh failed terminal for the shapes below.
: > "$FAKE_TR_LOG"
seed_finished_job "impl_failed"
shopt -s nullglob
archived_before=( "$AUTOPILOT_DISPATCH_RUNS_DIR"/dispatch-ticket-$ID_FULL.json.impl_failed.* )
archived_before_n=${#archived_before[@]}
shopt -u nullglob
pv_out="$(timeout 60 bash "$SCRIPT" "$ID_FULL" --dry-run --rerun 2>"$TMP_ROOT/case5b2-pv.err")"; pv_rc=$?
assert_eq "case 5b2 preview with --rerun exits 0" "0" "$pv_rc"
shopt -s nullglob
pv_archived=( "$AUTOPILOT_DISPATCH_RUNS_DIR"/dispatch-ticket-$ID_FULL.json.impl_failed.* )
assert_eq "case 5b2 preview archives nothing" "$archived_before_n" "${#pv_archived[@]}"
shopt -u nullglob
assert_eq "case 5b2 preview preserves the finished job" "1" "$([ -f "$JOB_FILE" ] && echo 1 || echo 0)"
assert_eq "case 5b2 preview dispatches nothing" "0" "$(wc -l < "$FAKE_TR_LOG" | tr -d ' ')"
# The same failed terminal, but the precheck REFUSES: exit 5, nothing launched, and the
# finished job's files still untouched (the archive waited for a launch that never came).
: > "$FAKE_TR_LOG"
FAKE_TR_PRECHECK_RC=2 FAKE_TR_PRECHECK_ERR="precheck: some guard refuses" \
  timeout 60 bash "$SCRIPT" "$ID_FULL" --rerun >"$TMP_ROOT/case5b2-rf.out" 2>"$TMP_ROOT/case5b2-rf.err"
rf_rc=$?
assert_eq "case 5b2 refused rerun exits 5" "5" "$rf_rc"
assert_eq "case 5b2 refused rerun preserves the finished job" "1" "$([ -f "$JOB_FILE" ] && echo 1 || echo 0)"
shopt -s nullglob
rf_archived=( "$AUTOPILOT_DISPATCH_RUNS_DIR"/dispatch-ticket-$ID_FULL.json.impl_failed.* )
assert_eq "case 5b2 refused rerun archives nothing" "$archived_before_n" "${#rf_archived[@]}"
shopt -u nullglob
# ...and the real rerun AFTER the refusal still archives and launches: the deferred archive
# is not lost by the refusal.
: > "$FAKE_TR_LOG"
rr_out="$(timeout 60 bash "$SCRIPT" "$ID_FULL" --rerun 2>"$TMP_ROOT/case5b2-rr.err")"; rr_rc=$?
assert_eq "case 5b2 rerun after refusal exits 0" "0" "$rr_rc"
# Bounded wait for THIS launch's records before case 5c resets the shared fixtures
# (detached-launch-race): a delayed call from this rerun must not contaminate case 5c's
# "dispatches nothing" reading. Wait for the second call AND confirm it carries no --dry-run.
if ! wait_for_log_lines 100 "$FAKE_TR_LOG" 2; then
  echo "FAIL (case 5b2): the rerun-after-refusal launch record never landed within 10s" >&2
  FAIL=$((FAIL + 1))
else
  launch5b2="$(sed -n 2p "$FAKE_TR_LOG")"
  case "$launch5b2" in
    *--dry-run*) echo "FAIL (case 5b2): the second call still carries --dry-run" >&2; FAIL=$((FAIL + 1)) ;;
    *) PASS=$((PASS + 1)) ;;
  esac
fi
shopt -s nullglob
rr_archived=( "$AUTOPILOT_DISPATCH_RUNS_DIR"/dispatch-ticket-$ID_FULL.json.impl_failed.* )
assert_eq "case 5b2 rerun after refusal archives exactly one more" "$((archived_before_n + 1))" "${#rr_archived[@]}"
shopt -u nullglob

# (c) terminal=merged is never rerun, even with the flag.
: > "$FAKE_TR_LOG"
seed_finished_job "merged"
rr_out="$(timeout 60 bash "$SCRIPT" "$ID_FULL" --rerun 2>"$TMP_ROOT/case5c.err")"; rr_rc=$?
assert_eq "case 5c merged terminal with --rerun exits 1" "1" "$rr_rc"
assert_contains "case 5c merged terminal says never rerun" "$(cat "$TMP_ROOT/case5c.err")" "never reruns"
assert_eq "case 5c merged terminal dispatches nothing" "0" "$(wc -l < "$FAKE_TR_LOG" | tr -d ' ')"
shopt -s nullglob
archived_merged=( "$AUTOPILOT_DISPATCH_RUNS_DIR"/dispatch-ticket-$ID_FULL.json.merged.* )
assert_eq "case 5c merged terminal archives nothing" "0" "${#archived_merged[@]}"
shopt -u nullglob

# (d) a guard-refused job stays exit 5 even with --rerun: the guard condition must be
# cleared first; the hint line says so. The guard text must carry a word the guard-line
# grep matches (refus/guard/...), like the real dispatch-hetero guard messages do.
: > "$FAKE_TR_LOG"
seed_finished_job "impl_failed" "dispatch-hetero: precheck refused: branch already exists: feat/xyz (do not pre-create it)"
rr_out="$(timeout 60 bash "$SCRIPT" "$ID_FULL" --rerun 2>"$TMP_ROOT/case5d.err")"; rr_rc=$?
assert_eq "case 5d guard-refused with --rerun stays exit 5" "5" "$rr_rc"
assert_contains "case 5d guard-refused prints the guard text" "$(cat "$TMP_ROOT/case5d.err")" "branch already exists"
assert_contains "case 5d guard-refused hint says clear the guard first" "$(cat "$TMP_ROOT/case5d.err")" "--rerun"
assert_eq "case 5d guard-refused dispatches nothing" "0" "$(wc -l < "$FAKE_TR_LOG" | tr -d ' ')"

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
# the job could be dispatched again with --rerun.
: > "$FAKE_TR_LOG"
printf '{"terminal":"merged"}\n' > "$JOB_FILE"
rm -f "$DISPATCH_LOG"
out7="$(timeout 60 bash "$SCRIPT" "$ID_FULL" --rerun 2>"$TMP_ROOT/case7.err")"; rc7=$?
assert_eq "case 7 merged terminal without log exits 1" "1" "$rc7"
assert_contains "case 7 merged terminal without log says never rerun" "$(cat "$TMP_ROOT/case7.err")" "never reruns"
assert_eq "case 7 merged terminal without log dispatches nothing" "0" "$(wc -l < "$FAKE_TR_LOG" | tr -d ' ')"

# ---- case 8: rerun-unverified-state — a rerun needs a VERIFIABLY FAILED job ---------------------------
# The old reading fell through to launch whenever the terminal was not readable/merged: a
# RUNNING job, an UNREADABLE/unparseable job file, an unknown terminal value, or an UNREADABLE
# dispatch log all launched with --rerun. Each shape must now refuse (non-zero exit, reason on
# stderr, nothing dispatched, the finished job's files untouched).
# Negative control (the pipeline runs it): restore the old fall-through (drop the
# terminal_class/refusal branches) — every shape below launches and the assertions go RED.
# (a) a running job: --rerun refuses.
: > "$FAKE_TR_LOG"
printf '{"terminal":"running"}\n' > "$JOB_FILE"
: > "$DISPATCH_LOG"
run8_out="$(timeout 60 bash "$SCRIPT" "$ID_FULL" --rerun 2>"$TMP_ROOT/case8a.err")"; run8_rc=$?
assert_eq "case 8a running terminal with --rerun exits 1" "1" "$run8_rc"
assert_contains "case 8a running terminal reason printed" "$(cat "$TMP_ROOT/case8a.err")" "is RUNNING"
assert_eq "case 8a running terminal dispatches nothing" "0" "$(wc -l < "$FAKE_TR_LOG" | tr -d ' ')"
assert_eq "case 8a running job preserved" "1" "$([ -f "$JOB_FILE" ] && echo 1 || echo 0)"
# (b) an unparseable job file (truncated JSON): --rerun refuses.
: > "$FAKE_TR_LOG"
printf '{"terminal":"impl_failed"' > "$JOB_FILE"
rm -f "$DISPATCH_LOG"
run8_out="$(timeout 60 bash "$SCRIPT" "$ID_FULL" --rerun 2>"$TMP_ROOT/case8b.err")"; run8_rc=$?
assert_eq "case 8b unparseable job with --rerun exits 1" "1" "$run8_rc"
assert_contains "case 8b unparseable job reason printed" "$(cat "$TMP_ROOT/case8b.err")" "no readable terminal state"
assert_eq "case 8b unparseable job dispatches nothing" "0" "$(wc -l < "$FAKE_TR_LOG" | tr -d ' ')"
# (c) a job file with NO terminal field: --rerun refuses.
: > "$FAKE_TR_LOG"
printf '{"task":"x"}\n' > "$JOB_FILE"
rm -f "$DISPATCH_LOG"
run8_out="$(timeout 60 bash "$SCRIPT" "$ID_FULL" --rerun 2>"$TMP_ROOT/case8c.err")"; run8_rc=$?
assert_eq "case 8c missing-terminal job with --rerun exits 1" "1" "$run8_rc"
assert_contains "case 8c missing-terminal reason printed" "$(cat "$TMP_ROOT/case8c.err")" "no readable terminal state"
assert_eq "case 8c missing-terminal job dispatches nothing" "0" "$(wc -l < "$FAKE_TR_LOG" | tr -d ' ')"
# (d) an unknown terminal value (outside ticket-run's vocabulary): --rerun refuses.
: > "$FAKE_TR_LOG"
printf '{"terminal":"exploded"}\n' > "$JOB_FILE"
rm -f "$DISPATCH_LOG"
run8_out="$(timeout 60 bash "$SCRIPT" "$ID_FULL" --rerun 2>"$TMP_ROOT/case8d.err")"; run8_rc=$?
assert_eq "case 8d unknown terminal with --rerun exits 1" "1" "$run8_rc"
assert_contains "case 8d unknown terminal reason printed" "$(cat "$TMP_ROOT/case8d.err")" "not a verifiably FAILED terminal"
assert_eq "case 8d unknown terminal dispatches nothing" "0" "$(wc -l < "$FAKE_TR_LOG" | tr -d ' ')"
# (e) a FAILED terminal whose dispatch log EXISTS but cannot be read: --rerun refuses
#     (an unreadable log is not a cleared log). chmod 000 — the test runs as a non-root user
#     (the pipeline's seat), so the mode is enforced; a root run would skip this shape.
if [ "$(id -u)" != "0" ]; then
  : > "$FAKE_TR_LOG"
  printf '{"terminal":"impl_failed"}\n' > "$JOB_FILE"
  printf 'guard: refused earlier\n' > "$DISPATCH_LOG"
  chmod 000 "$DISPATCH_LOG"
  run8_out="$(timeout 60 bash "$SCRIPT" "$ID_FULL" --rerun 2>"$TMP_ROOT/case8e.err")"; run8_rc=$?
  chmod 644 "$DISPATCH_LOG"
  assert_eq "case 8e unreadable log with --rerun exits 1" "1" "$run8_rc"
  assert_contains "case 8e unreadable log reason printed" "$(cat "$TMP_ROOT/case8e.err")" "cannot be checked for guard text"
  assert_eq "case 8e unreadable log dispatches nothing" "0" "$(wc -l < "$FAKE_TR_LOG" | tr -d ' ')"
fi
# (f) the same failed terminal WITH a readable empty log still reruns (the check succeeded —
#     no guard text is a CLEARED log, not a failed check): exit 0, archived, launched.
: > "$FAKE_TR_LOG"
printf '{"terminal":"impl_failed"}\n' > "$JOB_FILE"
: > "$DISPATCH_LOG"
run8_out="$(timeout 60 bash "$SCRIPT" "$ID_FULL" --rerun 2>"$TMP_ROOT/case8f.err")"; run8_rc=$?
assert_eq "case 8f failed terminal with empty readable log exits 0" "0" "$run8_rc"
if ! wait_for_log_lines 100 "$FAKE_TR_LOG" 2; then
  echo "FAIL (case 8f): the rerun launch record never landed within 10s" >&2
  FAIL=$((FAIL + 1))
fi
assert_eq "case 8f rerun with empty log fake ticket-run called twice" "2" "$(wc -l < "$FAKE_TR_LOG" | tr -d ' ')"

# ---- case 9: rerun-stale-terminal — a second rerun over a replaced job refuses ------------------------
# Two reruns for the same ticket: the first archives the failed job and launches; the second
# must NOT archive the first launch's replacement (running / merged / a new job). The lock
# serializes the two; the revalidation under the lock refuses the archive over a replaced job.
# Negative control (the pipeline runs it): remove the flock + revalidate_failed_job call —
# the second rerun archives the replacement and the assertions go RED.
# Shape: a merged job (the state a completed first rerun leaves) plus --rerun refuses with
# the merged reason and archives nothing — the replacement is never moved.
: > "$FAKE_TR_LOG"
printf '{"terminal":"merged"}\n' > "$JOB_FILE"
rm -f "$DISPATCH_LOG"
run9_out="$(timeout 60 bash "$SCRIPT" "$ID_FULL" --rerun 2>"$TMP_ROOT/case9a.err")"; run9_rc=$?
assert_eq "case 9a merged job with --rerun exits 1" "1" "$run9_rc"
assert_contains "case 9a merged job says never rerun" "$(cat "$TMP_ROOT/case9a.err")" "never reruns"
shopt -s nullglob
run9_archived=( "$AUTOPILOT_DISPATCH_RUNS_DIR"/dispatch-ticket-$ID_FULL.json.merged.* )
assert_eq "case 9a merged replacement archives nothing" "0" "${#run9_archived[@]}"
shopt -u nullglob
# The lock file itself is created next to the job files (the per-ticket serialization marker).
assert_eq "case 9a ticket lock file created in the runs dir" "1" "$([ -f "$AUTOPILOT_DISPATCH_RUNS_DIR/$ID_FULL.lock" ] && echo 1 || echo 0)"
rm -f "$AUTOPILOT_DISPATCH_RUNS_DIR/$ID_FULL.lock"

# ---- case 10: rerun-launch-rollback — a failed wrapper write leaves the finished job alone ------------
# The old order archived the finished job BEFORE building the wrapper: a failed mktemp/write
# exited 4 with the marker already moved, so the next PLAIN invocation dispatched without
# --rerun. The wrapper is now built FIRST; a wrapper failure exits 4 with the job untouched.
# Negative control (the pipeline runs it): restore the old order (archive before mktemp) —
# the preservation assertions go RED. Shape: make the wrapper's mktemp fail by pointing TMPDIR
# at a read-only directory (mktemp fails there — the same failure class the fix covers:
# nothing archived, exit 4, the finished job still on disk). Archive counts are DELTAS:
# earlier cases left archives behind, so the count before this shape is subtracted.
: > "$FAKE_TR_LOG"
printf '{"terminal":"impl_failed"}\n' > "$JOB_FILE"
printf 'plain log\n' > "$DISPATCH_LOG"
shopt -s nullglob
run10_before=( "$AUTOPILOT_DISPATCH_RUNS_DIR"/dispatch-ticket-$ID_FULL.json.impl_failed.* )
run10_before_n=${#run10_before[@]}
shopt -u nullglob
RO_TMP="$TMP_ROOT/ro-tmp"
mkdir -p "$RO_TMP"
chmod 555 "$RO_TMP"
TMPDIR="$RO_TMP" timeout 60 bash "$SCRIPT" "$ID_FULL" --rerun >"$TMP_ROOT/case10.out" 2>"$TMP_ROOT/case10.err"
run10_rc=$?
chmod 755 "$RO_TMP"
assert_eq "case 10 wrapper failure exits 4" "4" "$run10_rc"
assert_eq "case 10 wrapper failure preserves the finished job" "1" "$([ -f "$JOB_FILE" ] && echo 1 || echo 0)"
shopt -s nullglob
run10_archived=( "$AUTOPILOT_DISPATCH_RUNS_DIR"/dispatch-ticket-$ID_FULL.json.impl_failed.* )
assert_eq "case 10 wrapper failure archives nothing (delta)" "$run10_before_n" "${#run10_archived[@]}"
shopt -u nullglob
assert_eq "case 10 wrapper failure dispatches nothing" "0" "$(wc -l < "$FAKE_TR_LOG" | tr -d ' ')"

# ---- case 11: rerun-launch-rollback — a failed detach restores BOTH archived files ---------------------
# A synchronous launch failure (the detached wrapper could not start because its log
# redirection failed) after a successful archival must put BOTH archived files back: the
# finished-run marker is not lost, and the next plain invocation still reports the finished
# run instead of dispatching without --rerun.
# Negative control (the pipeline runs it): drop the restore_archived_job call — the job file
# stays archived and the plain invocation dispatches; the assertions go RED.
# Shape: AUTOPILOT_DISPATCH_LOG_DIR points at a read-only directory, so the wrapper's
# `>"$dispatch_log"` redirection fails SYNCHRONOUSLY (the setsid/nohup line dies before the
# runner starts). The settle-poll sees the early exit, `wait` fails, and the rollback restores
# both archived files. Archive counts are DELTAS (earlier cases left archives behind).
: > "$FAKE_TR_LOG"
printf '{"terminal":"impl_failed"}\n' > "$JOB_FILE"
printf 'plain log\n' > "$DISPATCH_LOG"
shopt -s nullglob
run11_before=( "$AUTOPILOT_DISPATCH_RUNS_DIR"/dispatch-ticket-$ID_FULL.json.impl_failed.* )
run11_before_n=${#run11_before[@]}
shopt -u nullglob
RO_LOG="$TMP_ROOT/ro-log"
mkdir -p "$RO_LOG"
chmod 555 "$RO_LOG"
AUTOPILOT_DISPATCH_LOG_DIR="$RO_LOG" timeout 60 bash "$SCRIPT" "$ID_FULL" --rerun \
  >"$TMP_ROOT/case11.out" 2>"$TMP_ROOT/case11.err"
run11_rc=$?
chmod 755 "$RO_LOG"
assert_eq "case 11 failed detach exits 1" "1" "$run11_rc"
assert_eq "case 11 failed detach restored the finished job" "1" "$([ -f "$JOB_FILE" ] && echo 1 || echo 0)"
assert_eq "case 11 failed detach restored the dispatch log" "1" "$([ -f "$DISPATCH_LOG" ] && echo 1 || echo 0)"
shopt -s nullglob
run11_archived=( "$AUTOPILOT_DISPATCH_RUNS_DIR"/dispatch-ticket-$ID_FULL.json.impl_failed.* )
assert_eq "case 11 failed detach left no new archive behind (delta)" "$run11_before_n" "${#run11_archived[@]}"
shopt -u nullglob
assert_contains "case 11 failed detach prints the restore note" "$(cat "$TMP_ROOT/case11.err")" "restored the archived job"

echo "dispatch-ticket.test.sh: PASS=$PASS FAIL=$FAIL"
[ "$FAIL" -eq 0 ]