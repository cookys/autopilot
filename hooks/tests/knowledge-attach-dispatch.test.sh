#!/usr/bin/env bash
# fast-gate: full-only (end-to-end dispatch runs; runs in post-merge-suite only)
# suite-timeout-secs: 420
# knowledge-attach-dispatch.test.sh — the knowledge-attach prompt temp lives until the whole
# dispatch is done (Fleet-Task 01MAKR8EC7GDBWZSNM3TE6X9GZ).
#
# When the attached lookup IS the brief, PROMPT_FILE == $KNOWLEDGE_PROMPT_FILE when the
# engine starts. If EVIDENCE_NOTES_PATH is set, run_agent first copies PROMPT_FILE into
# another temp (the evidence-notes section appended) and repoints PROMPT_FILE at that
# copy, and the scope check (`write-scope.js scope --brief "$PROMPT_FILE"`, fail closed
# on an unreadable brief) reads the COPY; only when no such copy exists does it read
# this temp directly. Either way the engine-exit path does not track which one the check
# will see, so the temp is uniformly kept until closeout: reaped at the EXIT
# cleanup / by the detached child's tail, never right after the engine. All cases here
# are sandboxed: a throwaway git repo, a fake grok engine, a scratch TMPDIR, no network.
#
#   (1) attached_then_scope_check_commits — DETACHED dispatch with the lookup attached:
#       the child commits, the manifest records knowledge_lookup=attached, the engine
#       saw the attached content, and no dispatch-hetero-knowledge-prompt-* temp is
#       left behind once the dispatch (parent + detached child) has ended.
#   (2) attached_scope_still_enforced — same attach, inline, engine writes OUT of scope:
#       refused for the scope reason itself, never "could not be read from the brief".
#   (3) packed_prompt_scope_check_commits — no attach (repo without the lookup script),
#       --skill-mode prompt packs the brief into $PACKED_PROMPT_TEMP, scaffold off,
#       inline: the packed round commits.
#
# The dispatches are independent (own repo, runs dir, TMPDIR) and run in the background
# together: each one is fork-heavy and takes tens of seconds on a busy host. Assertions
# stay in the main shell, after the wait.
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
install_cli_sentinels
unset AUTOPILOT_SESSION_ID CLAUDE_CODE_SESSION_ID AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID \
  AUTOPILOT_MISSION_ROOT_RUN_ID AUTOPILOT_PARENT_RUN_ID AUTOPILOT_RECONCILE_RECEIPT \
  AUTOPILOT_WORKTREE_ROOT_RUN_ID AUTOPILOT_DISPATCH_DEPTH 2>/dev/null || true
export AUTOPILOT_STRIKE_WRITER=off AUTOPILOT_DISPATCH_END_SWEEP=0 DISPATCH_QUIET=1
export ENGINE_CAPABILITY_DIR="$(mktemp -d "$TEST_TMP/cap.XXXXXX")"
# Ticket-lock namespace pin (the sanctioned test-only override in dispatch-hetero.sh): the
# suite must not create the shipped per-uid default under a shared /tmp.
export AUTOPILOT_TICKET_LOCK_DIR="$TEST_TMP/ticket-locks"; mkdir -p "$AUTOPILOT_TICKET_LOCK_DIR"; chmod 700 "$AUTOPILOT_TICKET_LOCK_DIR"
# Hermetic fleet: the rail's Fleet-Task probe reads $FLEET_BIN; a real host binary would
# answer not_found for the fixture ids and every dispatch would die precondition_failed.
FLEET_STUB="$TEST_TMP/fleet-open"
printf '#!/usr/bin/env bash\nprintf '"'"'{"status":"open"}\\n'"'"'\nexit 0\n' > "$FLEET_STUB"; chmod +x "$FLEET_STUB"
export FLEET_BIN="$FLEET_STUB" AUTOPILOT_FLEET_BIN="$FLEET_STUB"
# The deny sandbox cannot nest inside this suite's own sandbox (same pin as the sibling
# dispatch suites); worker isolation is not the subject of this test.
export AUTOPILOT_NONCLAUDE_HOME_DENY=0

SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
LEDGER_SH="$REPO_ROOT/scripts/run-ledger.sh"

# --- fake grok engine stubs (the same response shape the live grok runner parses). The
# capture path is BAKED into the stub: run_worker spawns the worker through `env -i`, so
# only the prompt-file argument and the baked path survive to the stub. ---
mk_stub_kt() { # <path> <capture-file> <body-lines...> → executable stub that appends the
  local path="$1" capture="$2"          # handed prompt file to <capture-file>, then edits
  shift 2                               # the worktree per the body lines
  {
    printf '#!/usr/bin/env bash\n'
    printf 'if [ "${1:-}" = "--version" ]; then echo "grok 0.0.0-test"; exit 0; fi\n'
    printf 'prompt=""; cwd="."\n'
    printf 'while [ $# -gt 0 ]; do case "$1" in --prompt-file) prompt="$2"; shift 2 ;; --cwd) cwd="$2"; shift 2 ;; *) shift ;; esac; done\n'
    printf '[ -n "%s" ] && cat "$prompt" >> "%s"\n' "$capture" "$capture"
    printf 'cd "$cwd" || exit 1\n'
    printf '%s\n' "$@"
    printf "node -e 'process.stdout.write(JSON.stringify({text:\"done\",stopReason:\"EndTurn\"})+\"\\\\n\")'\n"
    printf 'exit 0\n'
  } > "$path"
  chmod +x "$path"
  printf '%s' "$path"
}
CAP1="$TEST_TMP/captured-c1.txt"; : > "$CAP1"
STUB_OK="$(mk_stub_kt "$TEST_TMP/grok-ok" "$CAP1" 'echo feature > feature.txt')"
STUB_OUTSIDE="$(mk_stub_kt "$TEST_TMP/grok-outside" "" 'echo outside > outside.txt')"

last_json() { printf '%s\n' "$1" | grep '^{' | tail -n 1; }
jget() { node -e 'const o=JSON.parse(process.argv[1]);let v=o;for(const k of process.argv[2].split("."))v=v?.[k];process.stdout.write(v===undefined||v===null?"":String(v))' "$1" "$2"; }
manifest_get() { # <runs-dir> <dotted-key>
  local mf; mf="$(ls "$1"/*.manifest.json 2>/dev/null | head -n 1)"
  [ -n "$mf" ] || { echo "manifest_get: no manifest in $1" >&2; return 1; }
  node -e 'const o=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));let v=o;for(const k of process.argv[2].split("."))v=v?.[k];process.stdout.write(v===undefined||v===null?"":String(v))' "$mf" "$2"
}

# setup_repo <dir> <lookup:py|-> — fresh sandbox repo on develop. With "py", commit a
# minimal scripts/knowledge-lookup.py (regular file, HEAD-identical: the attach contract).
setup_repo() {
  local dir="$1" lookup="$2"
  mkdir -p "$dir"
  git -C "$dir" init -q -b develop
  git -C "$dir" config user.email t@t; git -C "$dir" config user.name t
  if [ "$lookup" = "py" ]; then
    mkdir -p "$dir/scripts"
    cat > "$dir/scripts/knowledge-lookup.py" <<'PYEOF'
import sys
# Prior-art probe: the brief path is argv[1]; the lookup output is plain prose on stdout.
print("Prior-art sweep: no earlier implementation of this task exists in this repo.")
PYEOF
  fi
  echo base > "$dir/base.txt"
  git -C "$dir" add -A
  git -C "$dir" commit -q -m base
}

# run_inline <repo> <wtp> <stub> <runs> <ktmp> <branch> [extra-flags...]
# One inline (DISPATCH_DETACH=0) dispatch whose TMPDIR (and so the mktemp -t
# dispatch-hetero-knowledge-prompt-* location) is the case's own <ktmp> dir.
run_inline() {
  local repo="$1" wtp="$2" stub="$3" runs="$4" ktmp="$5" branch="$6"
  shift 6
  mkdir -p "$runs" "$wtp" "$ktmp"
  (cd "$repo" && \
    TMPDIR="$ktmp" DISPATCH_DETACH=0 AUTOPILOT_DISPATCH_RUNS_DIR="$runs" \
    env -u AUTOPILOT_FLEET_TASK -u HETERO_FLEET_TASK_ID \
    "$SCRIPT" --no-verify-tip --runner grok --pin-reason "test fixture" --model grok-4.7 --effort low \
    --grok-bin "$stub" --worktree-parent "$wtp" --context-window off \
    --repo-root "$repo" --scaffold-tier off \
    --branch "$branch" --prompt-file "$BRIEF" "$@" 2>"$runs/dispatch.stderr")
}

# start <case> <cmd...> — run one dispatch in the background; stdout and rc land in files.
# collect <case> — wait for it, then set OUT / RUN_RC / J.
declare -A CASE_PID=()
start() {
  local c="$1"; shift
  ( "$@" >"$TEST_TMP/$c.out"; echo "$?" >"$TEST_TMP/$c.rc" ) &
  CASE_PID[$c]=$!
}
collect() {
  wait "${CASE_PID[$1]}" 2>/dev/null || true
  OUT="$(cat "$TEST_TMP/$1.out" 2>/dev/null)"
  RUN_RC="$(cat "$TEST_TMP/$1.rc" 2>/dev/null)"
  J="$(last_json "$OUT")"
}

mk_brief() { # <file> — brief body carrying the canonical SCOPE line
  {
    printf 'add a file\n'
    printf 'SCOPE: You may create or modify ONLY these paths: feature.txt.\n'
  } > "$1"
}
BRIEF="$TEST_TMP/brief.txt"; mk_brief "$BRIEF"

# =====================================================================
# (1) attached_then_scope_check_commits: DETACHED dispatch, lookup
# attached, engine edits an in-scope file. The attached temp is the
# detached child's to reap: nothing may survive the dispatch.
# =====================================================================
R1="$TEST_TMP/c1"; setup_repo "$R1/repo" py
RUNS1="$R1/runs"; W1="$R1/wts"; KTMP1="$R1/tmp"; mkdir -p "$R1" "$RUNS1" "$W1"
LEDGER1="$R1/ledger.jsonl"; bash "$LEDGER_SH" init --ledger "$LEDGER1" >/dev/null
run_detached1() {
  cd "$R1/repo" || return 1
  TMPDIR="$KTMP1" DISPATCH_HEARTBEAT_SECS=1 AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS1" \
  env -u AUTOPILOT_FLEET_TASK -u HETERO_FLEET_TASK_ID \
  "$SCRIPT" --no-verify-tip --runner grok --pin-reason "test fixture" --model grok-4.7 --effort low \
    --grok-bin "$STUB_OK" --worktree-parent "$W1" --context-window off \
    --repo-root "$R1/repo" --scaffold-tier off \
    --branch feat-attach --prompt-file "$BRIEF" --ledger "$LEDGER1" --run-id kt1 --stage implement \
    >"$RUNS1/wrapper.out" 2>"$RUNS1/wrapper.err"
}
start c1 run_detached1

# =====================================================================
# (2) attached_scope_still_enforced: same attach, inline, the engine
# edits an OUT-of-scope file. The refusal must name the scope breach,
# not a brief the rail itself deleted.
# =====================================================================
R2="$TEST_TMP/c2"; setup_repo "$R2/repo" py
RUNS2="$R2/runs"; W2="$R2/wts"; KTMP2="$R2/tmp"; mkdir -p "$R2"
start c2 run_inline "$R2/repo" "$W2" "$STUB_OUTSIDE" "$RUNS2" "$KTMP2" feat-scope

# =====================================================================
# (3) packed_prompt_scope_check_commits: no attach (no lookup script),
# the brief is packed into $PACKED_PROMPT_TEMP (--skill-mode prompt) —
# the packed round must commit with the scope line still in the brief.
# =====================================================================
R3="$TEST_TMP/c3"; setup_repo "$R3/repo" -
RUNS3="$R3/runs"; W3="$R3/wts"; KTMP3="$R3/tmp"; mkdir -p "$R3"
start c3 run_inline "$R3/repo" "$W3" "$STUB_OK" "$RUNS3" "$KTMP3" feat-packed \
  --skill-mode prompt --skill project-lifecycle

# =====================================================================
# Collect and assert.
# =====================================================================
collect c1
RESULT1="${LEDGER1}.results/kt1.implement.result.json"
poll_until 60 test -f "$RESULT1" || fail "(1) detached child never landed its result (wrapper stderr: $(tail -n 5 "$RUNS1/wrapper.err" 2>/dev/null | tr '\n' ' '))"
J1="$(last_json "$(cat "$RESULT1" 2>/dev/null)")"
assert_eq "$(jget "$J1" status)" "committed" "(1) detached child status committed (scope check read a surviving brief)"
assert_eq "$(manifest_get "$RUNS1" knowledge_lookup.result)" "attached" "(1) manifest knowledge_lookup.result attached"
assert_contains "$(cat "$CAP1" 2>/dev/null)" "knowledge-lookup" "(1) engine received the attached marker"
assert_contains "$(cat "$CAP1" 2>/dev/null)" "Prior-art sweep" "(1) engine received the lookup output"
# The dispatch is over: parent cleanup and the detached child's tail must have reaped
# the knowledge temp between them (child owns it in detach; the parent clears its own
# reference at the ownership transfer, never deleting the file first).
no_knowledge_temp() { # re-runs ls on EVERY poll: a $( ) here would freeze one result
  [ -z "$(ls "$KTMP1"/dispatch-hetero-knowledge-prompt-* 2>/dev/null)" ]
}
poll_until 30 no_knowledge_temp \
  || fail "(1) knowledge-prompt temp left after the dispatch: $(ls "$KTMP1"/dispatch-hetero-knowledge-prompt-* 2>/dev/null)"

collect c2
assert_eq "$RUN_RC" "1" "(2) out-of-scope exit code"
assert_eq "$(jget "$J" status)" "scope_violation" "(2) status scope_violation"
assert_contains "$(jget "$J" error)" "changes outside write scope" "(2) refusal names the scope breach"
assert_not_contains "$(jget "$J" error)" "could not be read from the brief" "(2) refusal is not the unreadable-brief fail-closed path"

collect c3
assert_eq "$RUN_RC" "0" "(3) packed-prompt exit code"
assert_eq "$(jget "$J" status)" "committed" "(3) status committed (scope check read the brief with the SCOPE line)"
assert_eq "$(jget "$J" skill_mode_effective)" "prompt" "(3) skill pack was active"

if [ "${#__TEST_FAIL_MSGS[@]}" -gt 0 ]; then
  exit 1
fi
exit 0
