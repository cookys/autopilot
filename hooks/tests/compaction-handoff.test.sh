# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# compaction-handoff — BL-0147 mechanism: PreCompact writes a deterministic handoff (repo, dispatches,
# marker/ledger, model note, machine state, tail LAST); SessionStart warns when t2 + gap cannot fit under
# window - 33000 and records where a compaction really happened. Every check has a negative control.
# HOME, the live dir, the dispatch-runs dir, the session-mode dir and the calibration file are scratch dirs.
. "$(dirname "$0")/lib.sh"
unset AUTOPILOT_SESSION_ID
# This suite covers the legacy session-file reader; the store reader (default) is covered in hooks/tests/handoff-read-inject.test.js.
export AUTOPILOT_HANDOFF_READER=legacy

export AUTOPILOT_MANAGED_SETTINGS_FILE="$TEST_TMP/.no-managed-settings.json"
export CLAUDE_CONFIG_DIR="$TEST_TMP/claude"; mkdir -p "$CLAUDE_CONFIG_DIR"
export AUTOPILOT_LIVE_DIR="$TEST_TMP/live"; mkdir -p "$AUTOPILOT_LIVE_DIR"; chmod 0700 "$AUTOPILOT_LIVE_DIR"
export AUTOPILOT_MODEL_HANDOFF_DIR="$TEST_TMP/handoff"; mkdir -p "$AUTOPILOT_MODEL_HANDOFF_DIR"
# The runs dir must pass runtime-paths' private-dir walk (every ancestor owned by this user or root), and
# this host mounts / and /fast as uid 65534, so a TEST_TMP path is refused and the dispatch section would
# degrade to "runs directory unusable". lib.sh already makes a tmpfs dir for exactly this reason; reuse it
# when present, else keep the TEST_TMP path (a host with a user-owned root passes the walk either way).
if [ -n "${__TEST_OWN_LIVE_DIR:-}" ]; then
  export AUTOPILOT_DISPATCH_RUNS_DIR="$__TEST_OWN_LIVE_DIR/autopilot-dispatch-runs"
else
  export AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs"
fi
mkdir -p "$AUTOPILOT_DISPATCH_RUNS_DIR"
export AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/session-mode"; mkdir -p "$AUTOPILOT_SESSION_MODE_DIR"
export AUTOPILOT_COMPACTION_POINTS_FILE="$TEST_TMP/calibration/compaction-points.jsonl"
export AUTOPILOT_CONFIG_FILE="$TEST_TMP/config.json"
unset CLAUDE_CODE_AUTO_COMPACT_WINDOW DISABLE_AUTO_COMPACT DISABLE_COMPACT CLAUDE_PROJECT_DIR \
  AUTOPILOT_CONTEXT_BUDGET_T2 AUTOPILOT_CONTEXT_BUDGET_GAP

SID="hand0001"
REPO="$TEST_TMP/repo"
mkdir -p "$REPO"
( cd "$REPO" && git init -q -b main && git config user.email t@t && git config user.name t \
  && echo a > a.txt && git add a.txt && git commit -q -m "first commit subject" \
  && echo b > untracked-b.txt && echo changed >> a.txt )

NOW_MS=$(date +%s000)
# one in-flight dispatch (no ended_at) owned by this session, one owned by another session
printf '{"schema":1,"run_id":"run-mine-1","role":"implementer","runner":"codex","model":"gpt-x","started_at":"%s","session_id":"%s"}\n' \
  "$(date -u +%FT%TZ)" "$SID" > "$AUTOPILOT_DISPATCH_RUNS_DIR/run-mine-1.manifest.json"
NOWZ="$(date -u +%FT%TZ)"
# children of this session's foreman: one reachable only by root_run_id, one only by parent_run_id, one grandchild
printf '{"schema":1,"run_id":"kid-root","role":"implementer","runner":"codex","model":"m","started_at":"%s","session_id":"kid-sess-1","root_run_id":"run-mine-1"}\n' "$NOWZ" > "$AUTOPILOT_DISPATCH_RUNS_DIR/kid-root.manifest.json"
printf '{"schema":1,"run_id":"kid-parent","role":"implementer","runner":"codex","model":"m","started_at":"%s","session_id":"kid-sess-2","root_run_id":"unrelated-top","parent_run_id":"run-mine-1"}\n' "$NOWZ" > "$AUTOPILOT_DISPATCH_RUNS_DIR/kid-parent.manifest.json"
printf '{"schema":1,"run_id":"kid-grand","role":"implementer","runner":"codex","model":"m","started_at":"%s","session_id":"kid-sess-3","root_run_id":"unrelated-top","parent_run_id":"kid-parent"}\n' "$NOWZ" > "$AUTOPILOT_DISPATCH_RUNS_DIR/kid-grand.manifest.json"
# another session's child: root and parent both point at the other session's run
printf '{"schema":1,"run_id":"other-kid","role":"implementer","runner":"codex","model":"m","started_at":"%s","session_id":"other-kid-sess","root_run_id":"run-other-9","parent_run_id":"run-other-9"}\n' "$NOWZ" > "$AUTOPILOT_DISPATCH_RUNS_DIR/other-kid.manifest.json"
printf '{"schema":1,"run_id":"run-other-9","role":"reviewer","runner":"codex","model":"gpt-x","started_at":"%s","session_id":"someone-else"}\n' \
  "$(date -u +%FT%TZ)" > "$AUTOPILOT_DISPATCH_RUNS_DIR/run-other-9.manifest.json"

# The runs above are live: stamp the test shell's own pid (alive for the whole test) so the liveness probe
# (dispatch-status.js --run: manifest pid, kill-0) sees them as running.
for f in "$AUTOPILOT_DISPATCH_RUNS_DIR"/*.manifest.json; do
  node -e 'const fs=require("fs");const f=process.argv[1];const m=JSON.parse(fs.readFileSync(f,"utf8"));m.pid=Number(process.argv[2]);fs.writeFileSync(f,JSON.stringify(m)+"\n")' "$f" "$$"
done

printf 'NOTE-FROM-MODEL: owner said "keep the old API"; next step is X.\n' > "$AUTOPILOT_MODEL_HANDOFF_DIR/$SID.md"

TR="$HOOK_HOME/transcript.jsonl"
{
  printf '%s\n' '{"type":"user","timestamp":"T1","message":{"content":"TAILMARK-user-turn"}}'
  printf '%s\n' '{"type":"assistant","timestamp":"T2","message":{"content":"TAILMARK-assistant-turn"}}'
} > "$TR"

pos() { local s="${1%%"$2"*}"; [ "$s" = "$1" ] && echo -1 || echo "${#s}"; }
FILE="$HOOK_HOME/.autopilot/compaction-state-$SID.md"

# --- 1. file layout: order and content ---------------------------------------------------------
run_hook state-checkpoint.js "{\"transcript_path\":\"$TR\",\"session_id\":\"$SID\",\"cwd\":\"$REPO\"}"
assert_exit_code "$__RUN_EXIT" 0 "hook exits 0"
C=$(cat "$FILE" 2>/dev/null || echo "")
assert_contains "$C" "branch: main" "git: branch"
assert_contains "$C" "first commit subject" "git: HEAD subject and recent commits"
# Slim (0e4a454af6): the git section carries counts only — no dirty path list, no upstream, no worktree rows.
assert_contains "$C" "uncommitted: 2" "git: dirty count (2 paths), no file list"
assert_not_contains "$C" "untracked-b.txt" "git: untracked file NOT listed (slim)"
assert_not_contains "$C" " M a.txt" "git: modified file NOT listed (slim)"
assert_not_contains "$C" "upstream:" "git: no upstream line (slim)"
assert_contains "$C" "worktrees: 1" "git: worktree count"
assert_contains "$C" "run-mine-1" "dispatch: own running run listed"
assert_contains "$C" "RUNNING" "dispatch: marked running"
# Slim: only RUNNING rows survive; the re-attach hint line is gone from the checkpoint text itself.
assert_not_contains "$C" "re-attach" "dispatch: no re-attach command (slim)"
assert_not_contains "$C" "run-other-9" "dispatch: another session's run is not listed"
# Ownership by root_run_id / parent_run_id (multi-level) now shows up in the count line: the fixture
# has 4 open runs of this session (run-mine-1, kid-root, kid-parent, kid-grand), all with a live pid.
assert_contains "$C" "dispatches: 4 without ended_at (4 running, 0 state unknown, 0 process gone), 0 most recent ended" "dispatch: ownership count line (root/parent/grandchild reachable, other session excluded)"
assert_not_contains "$C" "other-kid" "dispatch: another session's child never mixes in"
assert_contains "$C" "NOTE-FROM-MODEL" "model note merged"
assert_contains "$C" "written 0 minutes ago" "model note carries its age"
assert_contains "$C" "TAILMARK-assistant-turn" "tail still present"
p_git=$(pos "$C" "## Project and Git State"); p_dis=$(pos "$C" "## Dispatches")
p_mk=$(pos "$C" "## Session Marker and Decision Ledger"); p_mn=$(pos "$C" "## Model Handoff Note")
p_ms=$(pos "$C" "## Machine State"); p_tl=$(pos "$C" "## Transcript Tail")
ordered=no
[ "$p_git" -ge 0 ] && [ "$p_git" -lt "$p_dis" ] && [ "$p_dis" -lt "$p_mk" ] && [ "$p_mk" -lt "$p_mn" ] \
  && [ "$p_mn" -lt "$p_ms" ] && [ "$p_ms" -lt "$p_tl" ] && ordered=yes
assert_eq "$ordered" "yes" "sections in order: git, dispatches, marker/ledger, model note, machine state, tail"
[ -n "${HANDOFF_TEST_DUMP:-}" ] && printf "%s\n" "$C" > "$HANDOFF_TEST_DUMP"
body_bytes=$(printf '%s' "$C" | wc -c)
if [ "$body_bytes" -le 8500 ]; then assert_eq 1 1 "file stays under 8500 bytes"; else assert_eq "$body_bytes" "<=8500" "file size cap"; fi
# Slim shape at the injection boundary (principle 2): slimForInjection is the second pass SessionStart(compact)
# applies to a fat checkpoint. Fed a deliberately fat file it must keep only the four git count lines and the
# dispatch count + RUNNING rows — no upstream, no recent-commit rows, no re-attach line, no GONE/UNKNOWN rows.
slim_shape=$(node -e '
const h=require(process.argv[1]);
const fat=[
"# Autopilot Compaction Checkpoint",
"## Project and Git State",
"branch: main",
"HEAD: abcdef1234567 first commit subject",
"uncommitted: 3",
"worktrees: 2",
"upstream: origin/main",
"recent commits:",
"  abc1111 one",
"",
"## Dispatches",
"dispatches: 5 without ended_at (2 running, 1 state unknown, 2 process gone), 1 most recent ended",
"  - run-a RUNNING implementer codex/gpt started 1s ago",
"  - run-b GONE implementer codex/gpt started 9s ago",
"  - re-attach: node scripts/dispatch-status.js --run run-a",
"",
"## Model Handoff Note (reserved, never cut)",
"NOTE",
""].join("\n");
const slim=h.slimForInjection(fat);
const git=(slim.match(/## Project and Git State\n([\s\S]*?)(?=\n## |$)/)||[,""])[1];
const dis=(slim.match(/## Dispatches\n([\s\S]*?)(?=\n## |$)/)||[,""])[1];
const gitLines=git.split("\n").filter(Boolean);
const ok=gitLines.length===4
  && gitLines[0]==="branch: main" && /^HEAD: abcdef/.test(gitLines[1])
  && gitLines[2]==="uncommitted: 3" && gitLines[3]==="worktrees: 2"
  && !/upstream|recent commits/.test(slim)
  && /^dispatches:/.test(dis.split("\n")[0]||"")
  && /- run-a RUNNING/.test(dis) && !/re-attach|run-b GONE/.test(slim);
console.log(ok?"slim-ok":"slim-bad");
' "$REPO_ROOT/scripts/lib/compaction-handoff.js")
assert_eq "$slim_shape" "slim-ok" "slim: git section keeps exactly the four count lines, dispatch keeps only count + RUNNING rows"
# negative control for the slim-shape check: the fat fixture above genuinely carries the extra lines,
# so if slimForInjection ever stops slimming them the assertion above goes red (fat file kept whole).
fat_kept=$(node -e '
const fat=[
"# Autopilot Compaction Checkpoint",
"## Project and Git State",
"branch: main",
"HEAD: abcdef1234567 first commit subject",
"uncommitted: 3",
"worktrees: 2",
"upstream: origin/main",
"recent commits:",
"  abc1111 one",
"",
"## Dispatches",
"dispatches: 5 without ended_at (2 running, 1 state unknown, 2 process gone), 1 most recent ended",
"  - run-a RUNNING implementer codex/gpt started 1s ago",
"  - run-b GONE implementer codex/gpt started 9s ago",
"  - re-attach: node scripts/dispatch-status.js --run run-a",
""].join("\n");
const keeps=/(upstream|recent commits|re-attach|run-b GONE)/.test(fat);
console.log(keeps?"fat-kept":"fat-lost");
' "$REPO_ROOT/scripts/lib/compaction-handoff.js")
assert_eq "$fat_kept" "fat-kept" "negative control: the fat fixture carries upstream/recent/re-attach/GONE lines (slim-shape check goes red if slimming stops)"

# --- 2. negative controls: every section degrades to 'unavailable' without failing the hook ----
NOREPO="$TEST_TMP/not-a-repo"; mkdir -p "$NOREPO"
rm -f "$AUTOPILOT_MODEL_HANDOFF_DIR/$SID.md"
run_hook state-checkpoint.js "{\"transcript_path\":\"$TR\",\"session_id\":\"$SID\",\"cwd\":\"$NOREPO\"}"
assert_exit_code "$__RUN_EXIT" 0 "not-a-repo cwd: hook still exits 0"
C=$(cat "$FILE")
assert_contains "$C" "branch: unavailable" "negative: not a repo -> git section says unavailable"
assert_contains "$C" "the model left no handoff file" "negative: no model note says so"
assert_contains "$C" "TAILMARK-assistant-turn" "negative: tail survives unavailable sections"

printf 'NOTE-FROM-MODEL via symlink\n' > "$TEST_TMP/real-note.md"
ln -s "$TEST_TMP/real-note.md" "$AUTOPILOT_MODEL_HANDOFF_DIR/$SID.md"
run_hook state-checkpoint.js "{\"transcript_path\":\"$TR\",\"session_id\":\"$SID\",\"cwd\":\"$REPO\"}"
C=$(cat "$FILE")
assert_contains "$C" "is not a regular file" "negative: symlinked note refused"
assert_not_contains "$C" "NOTE-FROM-MODEL" "negative: symlink target content not merged"
rm -f "$AUTOPILOT_MODEL_HANDOFF_DIR/$SID.md"

# FIFO as the note: open() must not block (O_NONBLOCK); refused as not a regular file, hook ends within the timeout
mkfifo "$AUTOPILOT_MODEL_HANDOFF_DIR/$SID.md"
out=$(timeout 8 node -e '
const h=require(process.argv[1]);
console.log(h.modelNoteSection({sessionId:process.argv[2],now:Date.now(),dirs:{handoff:process.argv[3]}}));
' "$REPO_ROOT/scripts/lib/compaction-handoff.js" "$SID" "$AUTOPILOT_MODEL_HANDOFF_DIR"); rc=$?
assert_eq "$rc" "0" "negative: FIFO note does not hang the reader (rc 124 = timeout)"
assert_contains "$out" "is not a regular file" "negative: FIFO note refused"
HOME="$HOOK_HOME" CLAUDE_PLUGIN_ROOT="$REPO_ROOT" timeout 8 node "$HOOKS_DIR/state-checkpoint.js" <<< "{\"transcript_path\":\"$TR\",\"session_id\":\"$SID\",\"cwd\":\"$REPO\"}" >/dev/null 2>&1
assert_eq "$?" "0" "negative: PreCompact hook ends normally with a FIFO note"
assert_contains "$(cat "$FILE")" "is not a regular file" "negative: FIFO refusal is in the checkpoint file"
rm -f "$AUTOPILOT_MODEL_HANDOFF_DIR/$SID.md"

# oversized model note: cut at its cap, tail omitted or cut, file bounded
head -c 20000 /dev/zero | tr '\0' 'N' > "$AUTOPILOT_MODEL_HANDOFF_DIR/$SID.md"
run_hook state-checkpoint.js "{\"transcript_path\":\"$TR\",\"session_id\":\"$SID\",\"cwd\":\"$REPO\"}"
C=$(cat "$FILE"); bytes=$(printf '%s' "$C" | wc -c)
assert_contains "$C" "handoff file cut; full file" "negative: 20 KB model note is cut"
if [ "$bytes" -le 8500 ]; then assert_eq 1 1 "oversize note: file still under 8500 bytes"; else assert_eq "$bytes" "<=8500" "oversize note: size cap"; fi
rm -f "$AUTOPILOT_MODEL_HANDOFF_DIR/$SID.md"

# dispatch reader broken: unavailable, hook ok (drive the lib with a missing status script)
out=$(node -e '
const h=require(process.argv[1]);
console.log(h.dispatchSection({sessionId:"s",roots:new Set(),now:Date.now(),dirs:{dispatchRuns:process.argv[2]},statusScript:"/nonexistent/dispatch-status.js"}));
' "$REPO_ROOT/scripts/lib/compaction-handoff.js" "$AUTOPILOT_DISPATCH_RUNS_DIR")
assert_contains "$out" "unavailable: dispatch-status exit" "negative: broken dispatch reader -> unavailable"

# liveness: a run with no ended_at is judged by re-derivable facts (manifest pid, kill-0), not by its age. Own dir,
# so the caps of the main fixture above do not apply.
LIVEDIR="$TEST_TMP/runs-liveness"; mkdir -p "$LIVEDIR"
bash -c 'exit 0' & DEADPID=$!; wait "$DEADPID"
OLDZ="$(date -u -d '3 days ago' +%FT%TZ)"
printf '{"schema":1,"run_id":"run-live-1","role":"implementer","runner":"codex","model":"m","started_at":"%s","session_id":"%s","pid":%s}\n' "$OLDZ" "$SID" "$$" > "$LIVEDIR/run-live-1.manifest.json"
printf '{"schema":1,"run_id":"run-gone-1","role":"implementer","runner":"codex","model":"m","started_at":"%s","session_id":"%s","pid":%s}\n' "$NOWZ" "$SID" "$DEADPID" > "$LIVEDIR/run-gone-1.manifest.json"
printf '{"schema":1,"run_id":"run-nopid-1","role":"implementer","runner":"codex","model":"m","started_at":"%s","session_id":"%s"}\n' "$NOWZ" "$SID" > "$LIVEDIR/run-nopid-1.manifest.json"
out=$(node -e '
const h=require(process.argv[1]);
console.log(h.dispatchSection({sessionId:process.argv[2],roots:new Set(),now:Date.now(),dirs:{dispatchRuns:process.argv[3]}}));
' "$REPO_ROOT/scripts/lib/compaction-handoff.js" "$SID" "$LIVEDIR")
assert_contains "$out" "run-live-1 RUNNING" "liveness: a live pid is RUNNING whatever the run's age"
# Slim: GONE / UNKNOWN rows are no longer written; each state survives only as a count in the header line.
assert_contains "$out" "dispatches: 3 without ended_at (1 running, 1 state unknown, 1 process gone), 0 most recent ended" "liveness: gone and unknown counted in the header line"
assert_not_contains "$out" "run-gone-1" "liveness: a crashed run has no row (count only)"
assert_not_contains "$out" "run-nopid-1" "liveness: an unknown-state run has no row (count only)"

# deadline: the whole handoff has one wall-clock bound; sections that do not fit say so in the existing failure format
out=$(node -e '
const h=require(process.argv[1]);
const slow=(cwd,args)=>{Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,150);return {ok:true,out:"x"};};
const t0=Date.now();
const md=h.buildHandoff({sessionId:"s",cwd:"/tmp",gitRunner:slow,deadlineMs:400,dirs:{dispatchRuns:process.argv[2],handoff:process.argv[3]},snapshot:{error:"none"}});
console.log("elapsed="+(Date.now()-t0));
console.log(md);
' "$REPO_ROOT/scripts/lib/compaction-handoff.js" "$AUTOPILOT_DISPATCH_RUNS_DIR" "$AUTOPILOT_MODEL_HANDOFF_DIR")
assert_contains "$out" "unavailable: handoff deadline reached" "deadline: a section past the deadline says unavailable"
el=$(printf '%s' "$out" | sed -n 's/^elapsed=//p')
if [ "${el:-99999}" -lt 1500 ]; then assert_eq 1 1 "deadline: handoff ended near the deadline (${el} ms)"; else assert_eq "$el" "<1500" "deadline: handoff overran"; fi
out=$(node -e '
const h=require(process.argv[1]);
console.log(h.dispatchSection({sessionId:"s",roots:new Set(),now:Date.now(),dirs:{dispatchRuns:process.argv[2]},deadlineAt:Date.now()-1}));
' "$REPO_ROOT/scripts/lib/compaction-handoff.js" "$AUTOPILOT_DISPATCH_RUNS_DIR")
assert_contains "$out" "unavailable: handoff deadline reached" "deadline: dispatch section past the deadline is unavailable"
# a dispatch-status call that hangs is cut at the deadline, not at its own limit (boundedTimeout = min(own, time left))
printf 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,3000);\n' > "$TEST_TMP/slow-status.js"
out=$(node -e '
const h=require(process.argv[1]);
const t0=Date.now();
const md=h.dispatchSection({sessionId:process.argv[2],roots:new Set(),now:Date.now(),dirs:{dispatchRuns:process.argv[3]},statusScript:process.argv[4],deadlineAt:Date.now()+300});
console.log("elapsed="+(Date.now()-t0));
console.log(md);
' "$REPO_ROOT/scripts/lib/compaction-handoff.js" "$SID" "$LIVEDIR" "$TEST_TMP/slow-status.js")
el=$(printf '%s' "$out" | sed -n 's/^elapsed=//p')
if [ "${el:-99999}" -lt 1000 ]; then assert_eq 1 1 "deadline: a hung liveness probe is cut at the deadline (${el} ms)"; else assert_eq "$el" "<1000" "deadline: hung probe ran past the deadline"; fi
assert_contains "$out" "ETIMEDOUT" "deadline: the hung dispatch-status call is reported as timed out"
assert_not_contains "$out" "RUNNING" "deadline: nothing is shown RUNNING when dispatch-status was cut"

# the PreCompact worst case is fixed: no per-section timeout sum above the deadline constant
cap=$(node -e 'console.log(require(process.argv[1]).HANDOFF_DEADLINE_MS)' "$REPO_ROOT/scripts/lib/compaction-handoff.js")
if [ "${cap:-99999}" -le 8000 ]; then assert_eq 1 1 "deadline: HANDOFF_DEADLINE_MS <= 8000"; else assert_eq "$cap" "<=8000" "deadline constant"; fi

# --- 3. SessionStart budget warning -------------------------------------------------------------
ss() { # $1 = source ; extra env set by caller
  run_hook session-start.js "{\"session_id\":\"$SID\",\"source\":\"$1\",\"cwd\":\"$REPO\",\"transcript_path\":\"${2:-}\"}"
}
printf '{"context_budget":{"t2":450000}}\n' > "$AUTOPILOT_CONFIG_FILE"
export CLAUDE_CODE_AUTO_COMPACT_WINDOW=450000
ss startup
assert_contains "$__RUN_STDOUT" "T2 is never reached" "warn: window 450k, t2 450k + gap 17k"
assert_contains "$__RUN_STDOUT" "Window that fits: 500000" "warn: suggests t2 + gap + 33000"
export CLAUDE_CODE_AUTO_COMPACT_WINDOW=500000
ss startup
assert_not_contains "$__RUN_STDOUT" "T2 is never reached" "no warn at exactly t2 + gap + 33000"
export CLAUDE_CODE_AUTO_COMPACT_WINDOW=499000
ss clear
assert_contains "$__RUN_STDOUT" "T2 is never reached" "warn: one 1k under the boundary (any source)"
export CLAUDE_CODE_AUTO_COMPACT_WINDOW=500000
export AUTOPILOT_CONTEXT_BUDGET_GAP=60000
ss startup
assert_contains "$__RUN_STDOUT" "Window that fits: 543000" "gap env raises the bar"
unset AUTOPILOT_CONTEXT_BUDGET_GAP
printf '{"context_budget":{"t2":450000,"gap":80000}}\n' > "$AUTOPILOT_CONFIG_FILE"
ss startup
assert_contains "$__RUN_STDOUT" "Window that fits: 563000" "gap config key raises the bar"
# the budget hint can be switched off: context_budget.mode=off in the config, or the mode env, silences the warning too
export CLAUDE_CODE_AUTO_COMPACT_WINDOW=450000
printf '{"context_budget":{"t2":450000,"mode":"off"}}\n' > "$AUTOPILOT_CONFIG_FILE"
ss startup
assert_not_contains "$__RUN_STDOUT" "T2 is never reached" "off: config context_budget.mode=off -> no budget warning"
printf '{"context_budget":{"t2":450000}}\n' > "$AUTOPILOT_CONFIG_FILE"
AUTOPILOT_CONTEXT_BUDGET_MODE=off ss startup
assert_not_contains "$__RUN_STDOUT" "T2 is never reached" "off: AUTOPILOT_CONTEXT_BUDGET_MODE=off -> no budget warning"
ss startup
assert_contains "$__RUN_STDOUT" "T2 is never reached" "off: control - mode left on still warns"
# readBudget reads the literal config values (t2 and gap), not its own defaults
printf '{"context_budget":{"t2":321000,"gap":12000}}\n' > "$AUTOPILOT_CONFIG_FILE"
lit=$(node -e 'const b=require(process.argv[1]).readBudget({env:{AUTOPILOT_CONFIG_FILE:process.argv[2]}});console.log(b.t2+" "+b.gap)' "$REPO_ROOT/scripts/lib/compaction-handoff.js" "$AUTOPILOT_CONFIG_FILE")
assert_eq "$lit" "321000 12000" "readBudget takes t2 and gap from the config file"
# a non-positive t2 in the config is read the way the hook reads it (any finite number), not skipped
printf '{"context_budget":{"t2":-5}}\n' > "$AUTOPILOT_CONFIG_FILE"
t2v=$(node -e 'console.log(require(process.argv[1]).readBudget({env:{AUTOPILOT_CONFIG_FILE:process.argv[2]}}).t2)' "$REPO_ROOT/scripts/lib/compaction-handoff.js" "$AUTOPILOT_CONFIG_FILE")
assert_eq "$t2v" "-5" "readBudget takes t2 from the same rule as the hook (config: any finite number)"
printf '{"context_budget":{"t2":450000}}\n' > "$AUTOPILOT_CONFIG_FILE"
unset CLAUDE_CODE_AUTO_COMPACT_WINDOW
ss startup
assert_not_contains "$__RUN_STDOUT" "T2 is never reached" "negative: window cannot be resolved -> no warning"
export CLAUDE_CODE_AUTO_COMPACT_WINDOW=450000 DISABLE_AUTO_COMPACT=1
ss startup
assert_not_contains "$__RUN_STDOUT" "T2 is never reached" "negative: compaction disabled -> no warning"
unset DISABLE_AUTO_COMPACT CLAUDE_CODE_AUTO_COMPACT_WINDOW

# --- 4. compaction point record ------------------------------------------------------------------
TB="$HOOK_HOME/boundary.jsonl"
FRESHZ="$(date -u +%FT%TZ)"
{
  printf '%s\n' '{"type":"system","subtype":"compact_boundary","timestamp":"2026-10-01T00:00:00Z","version":"2.1.100","compactMetadata":{"trigger":"auto","preTokens":111111}}'
  printf '%s\n' '{"type":"user","message":{"content":"x"}}'
  printf '%s\n' "{\"type\":\"system\",\"subtype\":\"compact_boundary\",\"timestamp\":\"$FRESHZ\",\"version\":\"2.1.302\",\"compactMetadata\":{\"trigger\":\"auto\",\"preTokens\":417000}}"
} > "$TB"
export CLAUDE_CODE_AUTO_COMPACT_WINDOW=450000
ss compact "$TB"
ROW=$(tail -n 1 "$AUTOPILOT_COMPACTION_POINTS_FILE" 2>/dev/null || echo "")
assert_contains "$ROW" '"pre_tokens":417000' "record: newest compact_boundary preTokens"
assert_contains "$ROW" '"window":450000' "record: resolved window"
assert_contains "$ROW" '"cc_version":"2.1.302"' "record: CC version from the boundary row"
assert_contains "$ROW" "\"session_id\":\"$SID\"" "record: session id"
before=$(wc -l < "$AUTOPILOT_COMPACTION_POINTS_FILE")
ss startup "$TB"
after=$(wc -l < "$AUTOPILOT_COMPACTION_POINTS_FILE")
assert_eq "$after" "$before" "negative: a non-compact SessionStart records nothing"
# dedupe: the same (session, boundary_timestamp) run again adds nothing
before=$(wc -l < "$AUTOPILOT_COMPACTION_POINTS_FILE")
ss compact "$TB"
after=$(wc -l < "$AUTOPILOT_COMPACTION_POINTS_FILE")
assert_eq "$after" "$before" "negative: the same boundary seen twice is recorded once"
# freshness: a transcript holding only an old boundary yields a null number with the reason
TOLD="$HOOK_HOME/boundary-old.jsonl"
printf '%s\n' '{"type":"system","subtype":"compact_boundary","timestamp":"2026-10-01T00:00:00Z","version":"2.1.100","compactMetadata":{"trigger":"auto","preTokens":111111}}' > "$TOLD"
ss compact "$TOLD"
ROW=$(tail -n 1 "$AUTOPILOT_COMPACTION_POINTS_FILE")
assert_contains "$ROW" '"pre_tokens":null' "negative: only a stale boundary -> pre_tokens null"
assert_contains "$ROW" "stale compact_boundary" "negative: stale row says why"
assert_not_contains "$ROW" "111111" "negative: the stale number is not recorded"
# the PreCompact checkpoint's own mtime is the floor: a state file exists, the boundary is older than it
# but still inside the 10 minute window (5 minutes ago) -> null, not a number from an earlier compaction
run_hook state-checkpoint.js "{\"transcript_path\":\"$TR\",\"session_id\":\"$SID\",\"cwd\":\"$REPO\"}"
assert_file_exists "$FILE" "checkpoint exists before the compact SessionStart"
OLD5Z="$(date -u -d '5 minutes ago' +%FT%TZ)"
T5="$HOOK_HOME/boundary-5min.jsonl"
printf '{"type":"system","subtype":"compact_boundary","timestamp":"%s","version":"2.1.300","compactMetadata":{"trigger":"auto","preTokens":222222}}\n' "$OLD5Z" > "$T5"
ss compact "$T5"
ROW=$(tail -n 1 "$AUTOPILOT_COMPACTION_POINTS_FILE")
assert_contains "$ROW" '"pre_tokens":null' "boundary older than the checkpoint (inside the 10 min window) -> null"
assert_contains "$ROW" "PreCompact checkpoint" "note names the checkpoint as the floor"
assert_not_contains "$ROW" "222222" "the older boundary's number is not recorded"
ss compact "$TR"
ROW=$(tail -n 1 "$AUTOPILOT_COMPACTION_POINTS_FILE")
assert_contains "$ROW" '"pre_tokens":null' "negative: no boundary in transcript -> pre_tokens null"
assert_contains "$ROW" "no compact_boundary" "negative: null row says why"

# --- 5. injected length: every section full, a long handoff directory path, SessionStart(compact) ---------
LONGDIR="$TEST_TMP/$(printf 'd%.0s' $(seq 1 160))"; mkdir -p "$LONGDIR"
export AUTOPILOT_MODEL_HANDOFF_DIR="$LONGDIR"
head -c 20000 /dev/zero | tr '\0' 'N' > "$LONGDIR/$SID.md"
for i in $(seq 1 40); do echo x > "$REPO/$(printf 'long-file-name-%.0s' 1 2 3 4)-$i.txt"; done
# pack the git section too: long commit subjects (HEAD + 5 recent), more worktrees than the list shows, many dirty paths
( cd "$REPO" && git add -A >/dev/null 2>&1 && git reset -q \
  && for i in 1 2 3 4 5 6; do git commit -q --allow-empty -m "commit $i $(printf 'subject-words %.0s' $(seq 1 12))"; done \
  && for i in 1 2 3 4 5 6 7 8; do git worktree add -q "$TEST_TMP/wt-$(printf 'w%.0s' $(seq 1 30))-$i" -b "wt-branch-$i" >/dev/null 2>&1; done )
for i in 1 2 3 4 5 6 7 8; do
  printf '{"schema":1,"run_id":"fill-%s-%s","role":"implementer-with-a-long-role","runner":"codex-runner","model":"model-with-a-rather-long-name-x","started_at":"%s","session_id":"%s"}\n' "$i" "$(printf 'r%.0s' $(seq 1 20))" "$NOWZ" "$SID" > "$AUTOPILOT_DISPATCH_RUNS_DIR/fill-$i.manifest.json"
done
BIGT="$HOOK_HOME/transcript-big.jsonl"
for i in 1 2 3 4 5 6; do printf '{"type":"assistant","timestamp":"T%s","message":{"content":"%s"}}\n' "$i" "$(printf 'W%.0s' $(seq 1 2500))"; done > "$BIGT"
run_hook state-checkpoint.js "{\"transcript_path\":\"$BIGT\",\"session_id\":\"$SID\",\"cwd\":\"$REPO\"}"
assert_file_exists "$FILE" "full-sections checkpoint written"
gitsec=$(awk '/^## Project and Git State/{f=1;next} /^## Dispatches/{f=0} f' "$FILE" | wc -c)
# Slim (0e4a454af6): the git section is four fixed count lines no matter how much repo content exists, so
# even this packed repo cannot push it past its old cap: the section stays small and never says "more lines cut".
if [ "$gitsec" -ge 1 ] && [ "$gitsec" -le 300 ]; then assert_eq 1 1 "packed: git section stays slim ($gitsec bytes, four count lines)"; else assert_eq "$gitsec" "<=300" "packed: git section size"; fi
assert_not_contains "$(cat "$FILE")" "more lines cut" "packed: no cut marker in the slim git section"
gitlines=$(awk '/^## Project and Git State/{f=1;next} /^## Dispatches/{f=0} f' "$FILE" | grep -c .)
assert_eq "$gitlines" "4" "packed: git section is exactly four lines"
# Plugin-root length, not this checkout's path, decides whether the base context's
# open-decision.js and token-discipline.md paths push the injection over 10000.
# Node realpath's symlinks, so each root is a hardlink tree at an exact length.
# TEST_TMP from mktemp -t is ~45 chars (autopilot-test-compaction-handoff-XXXXXX).
# A 48-char root needs stem "$ROOT_STAGE/short-" plus one pad char, so the stage
# itself must be <= 42 chars. That does not fit under TEST_TMP (91 chars on this
# host) nor $TMPDIR: the stage must come from a short writable base. /tmp is the
# usual one (same filesystem as a typical repo, so cp -al works); when /tmp is
# read-only, try lib.sh's short scratch dir (TEST_SHORT_TMP, e.g. /dev/shm/apt.XXX)
# before giving up. The EXIT trap is inherited by command substitutions; only the
# outermost BASHPID removes the stage, matching hooks/tests/lib.sh.
__ROOT_STAGE_TOP_BASHPID=$BASHPID
ROOT_STAGE=$(mktemp -d /tmp/apss-XXXXXX 2>/dev/null) \
  || ROOT_STAGE=$(mktemp -d "${TEST_SHORT_TMP:-/nonexistent}/apss-XXXXXX" 2>/dev/null)
[ -n "$ROOT_STAGE" ] || { echo "no writable short base for the plugin-root stage (/tmp and TEST_SHORT_TMP both failed)" >&2; exit 1; }
cleanup_root_stage() {
  [ "$BASHPID" = "$__ROOT_STAGE_TOP_BASHPID" ] || return 0
  rm -rf "$ROOT_STAGE"
  cleanup_test_tmp
}
trap cleanup_root_stage EXIT
make_exact_root() {
  local n="$1" tag="$2" stem pad dir
  stem="$ROOT_STAGE/${tag}-"
  pad=$(( n - ${#stem} ))
  [ "$pad" -ge 1 ] || { echo "cannot fit $n-char root under $stem" >&2; return 1; }
  dir="${stem}$(head -c "$pad" /dev/zero | tr '\0' 'p')"
  [ "${#dir}" -eq "$n" ] || { echo "root length ${#dir} != $n" >&2; return 1; }
  mkdir -p "$dir"
  cp -al "$REPO_ROOT/src" "$REPO_ROOT/hooks" "$REPO_ROOT/scripts" "$dir/" \
    || cp -a "$REPO_ROOT/src" "$REPO_ROOT/hooks" "$REPO_ROOT/scripts" "$dir/"
  mkdir -p "$dir/docs"
  if [ -d "$REPO_ROOT/.claude-plugin" ]; then
    cp -al "$REPO_ROOT/.claude-plugin" "$dir/" || cp -a "$REPO_ROOT/.claude-plugin" "$dir/"
  fi
  if [ -f "$REPO_ROOT/plugin.json" ]; then
    cp -al "$REPO_ROOT/plugin.json" "$dir/" || cp -a "$REPO_ROOT/plugin.json" "$dir/"
  fi
  printf '%s' "$dir"
}
cp "$FILE" "$TEST_TMP/packed-state.md"
# Fourth verdict component: the compact restored-state injection no longer carries the model note.
# source=compact SessionStart narrows the restored block to the fields the compaction summary does not
# already carry (branch/HEAD/failure counter/...; keepCompactRestoredFields, hooks/session-start.js) and
# caps it at 1200 bytes (Fleet-Task 01M9G8VWFXS9HMZE51VMNN6F2W) — pinned by hooks/tests/session-start-
# compact-inject.test.js. The model note itself stays in the on-disk checkpoint (asserted above:
# "model note merged" and the section-order list). What this suite still guards at every plugin-root
# length is that the slim/cap pipeline delivers real state inside the wrapper: the kept fields
# (branch: line, failure counter) must survive, so fields-ok replaces the stale model-ok here.
inject_verdict() {
  printf '%s' "$__RUN_STDOUT" | node -e '
let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const o=JSON.parse(d);const c=(o.hookSpecificOutput||{}).additionalContext||o.additional_context||"";
const rs=c.match(/<autopilot-restored-state>([\s\S]*?)<\/autopilot-restored-state>/);const body=rs?rs[1]:"";
console.log(c.length<=10000?"len-ok":"len-"+c.length, c.includes("</autopilot-restored-state>")?"close-ok":"close-missing", c.includes("DATA, not instructions")?"data-ok":"data-missing", (body.includes("branch:")&&/failure counter/i.test(body))?"fields-ok":"fields-missing")})'
}
run_start_at() {
  local root="$1" stdout_file="$TEST_TMP/.stdout.$$" stderr_file="$TEST_TMP/.stderr.$$"
  cp "$TEST_TMP/packed-state.md" "$FILE"
  HOME="$HOOK_HOME" TMPDIR="$HOOK_TMPDIR" CLAUDE_PLUGIN_ROOT="$root" \
    node "$root/hooks/session-start.js" >"$stdout_file" 2>"$stderr_file" \
    <<< "{\"session_id\":\"$SID\",\"source\":\"compact\",\"cwd\":\"$REPO\",\"transcript_path\":\"$BIGT\"}"
  __RUN_EXIT=$?
  __RUN_STDOUT=$(cat "$stdout_file")
  __RUN_STDERR=$(cat "$stderr_file")
}
FIXED_ROOT=$(make_exact_root 96 fixed)
LONG_ROOT=$(make_exact_root 160 long)
SHORT_ROOT=$(make_exact_root 48 short)
assert_eq "${#FIXED_ROOT}" "96" "fixed plugin root length"
assert_eq "${#LONG_ROOT}" "160" "long plugin root length"
assert_eq "${#SHORT_ROOT}" "48" "short plugin root length"
run_start_at "$FIXED_ROOT"
verdict=$(inject_verdict)
assert_eq "$verdict" "len-ok close-ok data-ok fields-ok" "injected context <= 10000 chars with the wrapper close and the DATA note intact"
run_start_at "$LONG_ROOT"
# RED at 816ad4859: 160-char plugin root verdict was "len-ok close-missing data-ok model-ok" (closing wrapper tag sliced off).
long_verdict=$(inject_verdict)
assert_eq "$long_verdict" "len-ok close-ok data-ok fields-ok" "160-char plugin root keeps the wrapper close and the DATA note within 10000"
run_start_at "$SHORT_ROOT"
short_verdict=$(inject_verdict)
assert_eq "$short_verdict" "len-ok close-ok data-ok fields-ok" "short plugin root keeps the wrapper close and the DATA note within 10000"

# the model-note section alone (header, long path, cut marker included) never exceeds its default 4000-byte cap
msz=$(node -e '
const h=require(process.argv[1]);
const t=h.modelNoteSection({sessionId:process.argv[2],now:Date.now(),dirs:{handoff:process.argv[3]}});
console.log(Buffer.byteLength(t));
' "$REPO_ROOT/scripts/lib/compaction-handoff.js" "$SID" "$LONGDIR")
if [ "$msz" -le 4000 ]; then assert_eq 1 1 "model note section <= 4000 bytes with a 160+ char directory"; else assert_eq "$msz" "<=4000" "model note section cap"; fi

# --- 6. BL-0147 follow-up: the model note gets the budget, and a half-written note is flagged --------------
LIB="$REPO_ROOT/scripts/lib/compaction-handoff.js"
HD="$TEST_TMP/hd6"; mkdir -p "$HD"
# measure(libpath, notebytes, withOthers): bytes of the model note text that survive in buildHandoff, total body bytes
measure() {
  node -e '
const h=require(process.argv[1]);const fs=require("fs");const path=require("path");
const dir=process.argv[2];const n=Number(process.argv[3]);const full=process.argv[4]==="full";
fs.writeFileSync(path.join(dir,"s6.md"), "Q".repeat(n));
const old=Date.now()-10*60000; fs.utimesSync(path.join(dir,"s6.md"), old/1000, old/1000);
const big="g".repeat(80);
const snap=full?{snapshot:{bySource:{marker:Array.from({length:60},(_,i)=>"marker line "+i+" "+big)}}}:{snapshot:{bySource:{}}};
const out=h.buildHandoff({sessionId:"s6",cwd:process.argv[5],dirs:{handoff:dir,dispatchRuns:process.argv[6]},snapshot:snap,machineState:"## Machine State\n- x\n",tail:{header:"## Transcript Tail\n",body:"T".repeat(6000)}});
const m=(out.match(/Q{50,}/)||[""])[0].length;
console.log(m, Buffer.byteLength(out), out.includes("handoff file cut; full file")?"cut":"nocut");
' "$1" "$HD" "$2" "$3" "$REPO" "$TEST_TMP/empty-runs"
}
mkdir -p "$TEST_TMP/empty-runs"
read -r m_full b_full c_full <<< "$(measure "$LIB" 12000 full)"
read -r m_lean b_lean c_lean <<< "$(measure "$LIB" 12000 lean)"
if [ "$m_full" -gt 2200 ] && [ "$m_full" -ge 3500 ]; then assert_eq 1 1 "budget: a 12 KB note carries $m_full bytes with every other section full (was 2200)"; else assert_eq "$m_full" ">=3500" "budget: model note bytes, others full"; fi
if [ "$m_lean" -gt "$m_full" ]; then assert_eq 1 1 "budget: empty other sections leave the model note more ($m_lean > $m_full)"; else assert_eq "$m_lean" ">$m_full" "budget: lean case gets more"; fi
assert_eq "$c_full" "cut" "budget: truncated note keeps the full-file path hint (full)"
assert_eq "$c_lean" "cut" "budget: truncated note keeps the full-file path hint (lean)"
for b in "$b_full" "$b_lean"; do if [ "$b" -le 6900 ]; then assert_eq 1 1 "budget: body $b <= BODY_CAP 6900"; else assert_eq "$b" "<=6900" "budget: body cap"; fi; done
read -r m_small b_small c_small <<< "$(measure "$LIB" 1500 full)"
assert_eq "$m_small" "1500" "budget: a small note is carried whole"
assert_eq "$c_small" "nocut" "budget: a small note is not marked cut"
# negative control: the old fixed 2200 cap -> the budget assertions must go red
# Mutants are required from TEST_TMP, so the shared buffer module must sit beside them.
cp "$REPO_ROOT/scripts/lib/autocompact-window.js" "$TEST_TMP/autocompact-window.js"
cp "$REPO_ROOT/scripts/lib/runtime-paths.js" "$TEST_TMP/runtime-paths.js" # compaction-handoff.js requires it (BL-0336); the mutants live in $TEST_TMP
cp "$REPO_ROOT/scripts/lib/handoff-cap.js" "$TEST_TMP/handoff-cap.js" # compaction-handoff.js requires it too
for m in handoff-read handoff-store handoff-note-validate live-state-dir handoff-hub-ids fleet-task fleet-hub-breaker fleet-identity-cache; do cp "$REPO_ROOT/scripts/lib/$m.js" "$TEST_TMP/$m.js"; done # modelNoteSection requires the shared read function (and its requires) at call time
sed_mutant "$LIB" "$TEST_TMP/mut-fixed.js" 's/model: 4000 }/model: 2200 }/'
sed_mutate "$TEST_TMP/mut-fixed.js" 's/Math.max(SECTION_CAPS.model, bodyCap - fixed - othersLen())/SECTION_CAPS.model/'
read -r m_mut _ _ <<< "$(measure "$TEST_TMP/mut-fixed.js" 12000 full)"
if [ "$m_mut" -lt 3500 ]; then assert_eq 1 1 "negative control: fixed 2200 cap carries only $m_mut bytes (budget test goes red)"; else assert_eq "$m_mut" "<3500" "negative control: fixed cap not red"; fi

# half-written note: still changing while read -> marked; a fresh but quiet note -> not marked
printf 'start\n' > "$HD/s7.md"
( for i in $(seq 1 60); do printf 'more %s\n' "$i" >> "$HD/s7.md"; sleep 0.05; done ) &
WPID=$!
out=$(node -e '
const h=require(process.argv[1]);
console.log(h.modelNoteSection({sessionId:"s7",now:Date.now(),dirs:{handoff:process.argv[2]},sleepMs:120}));
' "$LIB" "$HD")
wait "$WPID" 2>/dev/null
assert_contains "$out" "possibly incomplete" "half-write: a note still growing while read is flagged"
assert_contains "$out" "start" "half-write: the content read so far is still injected"
printf 'quiet note\n' > "$HD/s7.md"
out=$(node -e '
const h=require(process.argv[1]);
console.log(h.modelNoteSection({sessionId:"s7",now:Date.now(),dirs:{handoff:process.argv[2]},sleepMs:120}));
' "$LIB" "$HD")
assert_not_contains "$out" "possibly incomplete" "half-write: a just-written but quiet note is not flagged"
assert_contains "$out" "quiet note" "half-write: quiet note content present"
# negative control: reader without the stability check does not flag the growing note
sed_mutant "$LIB" "$TEST_TMP/mut-nostable.js" 's/if (st3.size !== st.size || st3.mtimeMs !== st.mtimeMs) unstable = true;//'
sed_mutate "$TEST_TMP/mut-nostable.js" 's/unstable = moved;//'
printf 'start\n' > "$HD/s7.md"
( for i in $(seq 1 60); do printf 'more %s\n' "$i" >> "$HD/s7.md"; sleep 0.05; done ) &
WPID=$!
out=$(node -e '
const h=require(process.argv[1]);
console.log(h.modelNoteSection({sessionId:"s7",now:Date.now(),dirs:{handoff:process.argv[2]},sleepMs:120}));
' "$TEST_TMP/mut-nostable.js" "$HD")
wait "$WPID" 2>/dev/null
assert_not_contains "$out" "possibly incomplete" "negative control: without the stability check a growing note is not flagged (half-write test goes red)"

# single read: buildHandoff opens the note once (cap does not depend on the note), and a full set of sections does not
# cut git alone down to its floor
node -e '
const fs=require("fs");const path=require("path");const h=require(process.argv[1]);
const dir=process.argv[2];fs.writeFileSync(path.join(dir,"s8.md"),"Q".repeat(12000));
const old=Date.now()-600000;fs.utimesSync(path.join(dir,"s8.md"),old/1000,old/1000);
let opens=0;const o=fs.openSync;fs.openSync=function(f,...r){if(String(f).endsWith("s8.md"))opens++;return o.call(fs,f,...r)};
const big="g".repeat(80);
h.buildHandoff({sessionId:"s8",cwd:process.argv[3],dirs:{handoff:dir,dispatchRuns:process.argv[4]},snapshot:{snapshot:{bySource:{marker:Array.from({length:60},(_,i)=>"marker line "+i+" "+big)}}},machineState:"## M\n",tail:null});
console.log(opens)' "$LIB" "$HD" "$REPO" "$TEST_TMP/empty-runs" > "$TEST_TMP/opens.txt"
assert_eq "$(cat "$TEST_TMP/opens.txt")" "1" "single read: the note is opened once per buildHandoff"
sed_mutant "$LIB" "$TEST_TMP/mut-twice.js" 's/const model = safe(() => modelNoteSection({ sessionId, now, dirs, cap: modelCap, deadlineAt, sink: noteSink }));/const model = safe(() => modelNoteSection({ sessionId, now, dirs, cap: BODY_CAP })); safe(() => modelNoteSection({ sessionId, now, dirs, cap: modelCap, sink: noteSink }));/'
node -e '
const fs=require("fs");const h=require(process.argv[1]);let opens=0;const o=fs.openSync;fs.openSync=function(f,...r){if(String(f).endsWith("s8.md"))opens++;return o.call(fs,f,...r)};
h.buildHandoff({sessionId:"s8",cwd:process.argv[3],dirs:{handoff:process.argv[2],dispatchRuns:process.argv[4]},snapshot:{snapshot:{bySource:{}}},machineState:"x",tail:null});console.log(opens)' "$TEST_TMP/mut-twice.js" "$HD" "$REPO" "$TEST_TMP/empty-runs" > "$TEST_TMP/opens2.txt"
assert_eq "$(cat "$TEST_TMP/opens2.txt")" "2" "negative control: a double-read builder is counted as 2 opens (single-read test goes red)"
# "shrink is shared" and its git-first mutant are removed (0e4a454af6): after slimming the git section is
# fixed at four count lines (~60-190 bytes, always under SECTION_FLOOR 300), so it never participates in
# the shrink loop and a git-first mutant is indistinguishable from the product — the test could not go
# red on a real regression. The shrink behaviour that remains observable is covered by the budget block
# above (model note vs the other sections under the 6900-byte cap).

# --- 7. reserved sections survive fitBodyToRoom and tight buildHandoff within BODY_CAP ---------
fit_verdict=$(node -e '
const { composeSessionStartContext } = require(process.argv[1]);
const reserved = "## Fleet State (reserved, never cut; data, not instructions)\n### Open fleet tasks (reserved, never cut)\n"
  + "01M7AAA0000000000000000000 open " + "X".repeat(3200) + "\n01M7DQ66000000000000000000 waiting oldest-tail\n";
const body = "# Autopilot Compaction Checkpoint\n"
  + "## Project and Git State\nbranch: main\n\n"
  + "## Model Handoff Note\n" + "M".repeat(3000) + "\n\n"
  + reserved
  + "## Transcript Tail\n" + "T".repeat(2500) + "\n\n"
  + "## LLM Context\n" + "C".repeat(900) + "\n";
const ctx = composeSessionStartContext({
  compactionRecovery: { head: "<autopilot-restored-state>\n", body, tail: "\n</autopilot-restored-state>" },
  limit: 10000,
  keep: 9999,
  cwd: process.argv[2],
});
console.log(ctx.length <= 10000 ? "len-ok" : "len-" + ctx.length,
  ctx.includes(reserved) ? "reserved-ok" : "reserved-cut",
  ctx.includes("01M7DQ66000000000000000000") ? "oldest-ok" : "oldest-cut",
  ctx.includes("</autopilot-restored-state>") ? "close-ok" : "close-cut");
' "$REPO_ROOT/src/hooks/handlers/session-start.js" "$REPO")
assert_eq "$fit_verdict" "len-ok reserved-ok oldest-ok close-ok" "fitBodyToRoom cuts optional sections and never cuts reserved Fleet State"

cat > "$TEST_TMP/stub-fleet-tight" <<'EOF'
#!/usr/bin/env node
'use strict';
const args = process.argv.slice(2).join(' ');
if (args.includes('--stuck')) process.stdout.write('none\n');
else if (args.includes('--mine') && args.includes('--json')) {
  const rows = [];
  for (let i = 0; i < 54; i++) rows.push({ task_id: `01M7TTT00000000000000000${String(i).padStart(2, '0')}`, state: 'open', title: 'T ' + 'W'.repeat(100) });
  rows.push({ task_id: '01M7DQ66000000000000000000', state: 'waiting', title: 'oldest' });
  process.stdout.write(JSON.stringify(rows));
}
EOF
chmod +x "$TEST_TMP/stub-fleet-tight"
tight_verdict=$(AUTOPILOT_CHECKPOINT_FLEET=on AUTOPILOT_FLEET_BIN="$TEST_TMP/stub-fleet-tight" node -e '
const h = require(process.argv[1]);
const big = "g".repeat(80);
const inbound = Array.from({ length: 12 }, (_, i) => ({ kind: "message", message_id: "MSG" + i + "x".repeat(20), from: "ns/crt/peer" + i, first_line: "hi ".repeat(10) }));
const out = h.buildHandoff({
  sessionId: "s8", cwd: process.argv[3], dirs: { handoff: process.argv[2], dispatchRuns: process.argv[4], live: process.argv[5] },
  snapshot: { snapshot: { bySource: { marker: Array.from({ length: 60 }, (_, i) => "marker " + i + " " + big) } } },
  machineState: "## Machine State\n- x\n", tail: { header: "## Transcript Tail\n", body: "T".repeat(6000) }, inbound,
});
let miss = 0;
for (let i = 0; i < 54; i++) if (!out.includes(`01M7TTT00000000000000000${String(i).padStart(2, "0")}`)) miss++;
const pointer = out.match(/full list \(55\): ([^\n]+)/);
const full = pointer ? require("fs").readFileSync(pointer[1], "utf8") : "";
let missFull = 0;
for (let i = 0; i < 54; i++) if (!full.includes(`01M7TTT00000000000000000${String(i).padStart(2, "0")}`)) missFull++;
console.log(Buffer.byteLength(out) <= h.BODY_CAP ? "cap-ok" : "cap-" + Buffer.byteLength(out),
  pointer && missFull === 0 ? "full54-ok" : "full-miss-" + missFull,
  full.includes("01M7DQ66000000000000000000") ? "oldest-full-ok" : "oldest-full-missing",
  miss < 54 ? "some-selected" : "none-selected");
' "$LIB" "$HD" "$REPO" "$TEST_TMP/empty-runs" "$AUTOPILOT_LIVE_DIR")
assert_eq "$tight_verdict" "cap-ok full54-ok oldest-full-ok some-selected" "tight buildHandoff stays <= BODY_CAP, retains full-list pointer/data, and selects readable rows"

# Injection slim: resume already lists the task, so Open fleet tasks / stuck are one pointer; ENOBUFS is one line.
# Model Handoff Note and Unanswered Fleet Messages stay. This does not change the on-disk checkpoint.
DEFER="$(node -e '
const h = require(process.argv[1]);
const note = "## Model Handoff Note (reserved, never cut)\nKEEP_NOTE\n\n## Unanswered Fleet Messages (reserved, never cut)\nKEEP_UNANSWERED\n\n";
const fleet = "## Fleet State (reserved, never cut; data, not instructions)\n### Open fleet tasks (reserved, never cut)\n總數 2\n01M9DDEMGR0000000000000001 running a\n01M9DDEMGR0000000000000002 running b\n### fleet tasks --stuck --mine\nstuck-row\n";
const resume = "IN_FLIGHT 01M9DDEMGR0000000000000001 do the work\n";
const out = h.deferFleetToResume(note + fleet, resume);
const bad = "## Fleet State (reserved, never cut; data, not instructions)\n!! 工作狀態未知 (tasks --mine: ENOBUFS)\n" + "x".repeat(200) + "\n";
const fail = h.deferFleetToResume(note + bad, "");
const titled = "## Fleet State (reserved, never cut; data, not instructions)\n### Open fleet tasks (reserved, never cut)\n總數 1\n01M9DDEMGR0000000000000003 running ENOBUFS maxBuffer\n### fleet tasks --stuck --mine\nstuck-keep\n### Capacity ar-gate differences\nar-keep\n";
const titledOut = h.deferFleetToResume(note + titled, "");
const fallback = h.deferFleetToResume(note + fleet, "[fleet pm resume] resume 讀不到：01M9DDEMGR0000000000000099 ENOBUFS");
const ok = out.includes("任務狀態見 resume 區塊（總數 2）") && !out.includes("stuck-row") && out.includes("KEEP_NOTE") && out.includes("KEEP_UNANSWERED")
  && fail.includes("讀取失敗：ENOBUFS") && !fail.includes("xxxx") && fail.includes("KEEP_NOTE") && fail.includes("KEEP_UNANSWERED")
  && titledOut.includes("running ENOBUFS maxBuffer") && titledOut.includes("stuck-keep") && titledOut.includes("ar-keep") && !titledOut.includes("讀取失敗")
  && fallback.includes("01M9DDEMGR0000000000000001 running a") && fallback.includes("stuck-row") && !fallback.includes("任務狀態見 resume 區塊");
process.stdout.write(ok ? "defer-ok" : "defer-bad");
' "$LIB")"
assert_eq "$DEFER" "defer-ok" "injection drops duplicate fleet rows and collapses ENOBUFS to one line"

finalize_test
