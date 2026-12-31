#!/usr/bin/env bash
# {"kind":"proc"} process rows in guard-stats.jsonl (單 01M9V94HT5PSXH5PH9X1P428SF): one row per hook
# node process at exit — process CPU once, reaped children, exit code, members — plus the sh
# fast-path rows of fleet-hook-run.sh, and the readers that must not mistake a proc row for a guard
# verdict. Each case names its counterexample (反例): the line to break that turns the case red.
set -uo pipefail
. "$(dirname "$0")/lib.sh"
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
T="$(mktemp -d "${TMPDIR:-/tmp}/autopilot-test-procrow.XXXXXX")"
trap 'rm -rf "$T"; cleanup_test_tmp' EXIT
export HOME="$T/home"
mkdir -p "$HOME"
export AUTOPILOT_GUARD_STATS="$T/state/guard-stats.jsonl"
export AUTOPILOT_TEST_RUN_GUARD=
PRELOAD="$ROOT/hooks/_shared/proc-preload.js"
# lib.sh's fail() registers with finalize_test; ok() just labels the pass.
ok() { echo "PASS $1"; }
no() { fail "$*"; }

proc_rows() { # proc_rows <file> -> the kind:proc rows of one stats file, one JSON per line
  node -e 'const fs=require("fs");for(const l of fs.readFileSync(process.argv[1],"utf8").split("\n")){if(!l.trim())continue;const r=JSON.parse(l);if(r.kind==="proc")console.log(JSON.stringify(r))}' "$1"
}
gate_rows() { # gate_rows <file> -> the guard rows (non-proc) of one stats file
  node -e 'const fs=require("fs");for(const l of fs.readFileSync(process.argv[1],"utf8").split("\n")){if(!l.trim())continue;const r=JSON.parse(l);if(r.kind!=="proc")console.log(JSON.stringify(r))}' "$1"
}

cat >"$T/probe.js" <<EOF
const mode = process.argv[2] || 'ok';
if (mode === 'exit2') process.exitCode = 2;
else if (mode === 'exit2hard') process.exit(2);
else if (mode === 'throw') throw new Error('boom');
else if (mode === 'double') require('$ROOT/hooks/_shared/proc-row.js').arm('probe');
else if (mode === 'child') require('child_process').spawnSync(process.execPath, ['-e', 'let x=0; for(let i=0;i<3e7;i++) x+=i']);
if (mode === 'out') process.stdout.write('guard output\n');
EOF

# standalone: exactly one proc row, self-named, with the measured fields
node --require="$PRELOAD" "$T/probe.js" ok
n=$(proc_rows "$AUTOPILOT_GUARD_STATS" | wc -l)
[ "$n" -eq 1 ] && ok standalone-one-row || no "standalone-one-row: $n rows"
proc_rows "$AUTOPILOT_GUARD_STATS" | head -1 | grep -q '"hook":"probe"' && ok standalone-hook || no standalone-hook
proc_rows "$AUTOPILOT_GUARD_STATS" | head -1 | grep -q '"members":\["probe"\]' && ok standalone-members || no standalone-members
proc_rows "$AUTOPILOT_GUARD_STATS" | head -1 | grep -q '"cpu_s":[0-9]' && ok standalone-cpu || no standalone-cpu
proc_rows "$AUTOPILOT_GUARD_STATS" | head -1 | grep -q '"max_rss_kb":[0-9]' && ok standalone-rss || no standalone-rss
# 反例: a row without pid or at would be unusable by every reader
proc_rows "$AUTOPILOT_GUARD_STATS" | head -1 | grep -q '"pid":[0-9]' && ok standalone-pid || no standalone-pid
proc_rows "$AUTOPILOT_GUARD_STATS" | head -1 | grep -q '"at":"2' && ok standalone-at || no standalone-at
# the guard row (守門列) is still written next to it
[ "$(gate_rows "$AUTOPILOT_GUARD_STATS" | wc -l)" -eq 0 ] && ok no-guard-row-without-arm || no no-guard-row-without-arm

# one row per process: a second run adds exactly one more proc row (反例: arm on every require would add two)
node --require="$PRELOAD" "$T/probe.js" ok
[ "$(proc_rows "$AUTOPILOT_GUARD_STATS" | wc -l)" -eq 2 ] && ok one-row-per-run || no one-row-per-run

# process.exit(2), exitCode=2 and a thrown error each leave the exit code in the row
rm -f "$AUTOPILOT_GUARD_STATS"
node --require="$PRELOAD" "$T/probe.js" exit2; [ $? -eq 2 ] || no exit2-rc
node --require="$PRELOAD" "$T/probe.js" exit2hard; [ $? -eq 2 ] || no exit2hard-rc
node --require="$PRELOAD" "$T/probe.js" throw 2>/dev/null; [ $? -eq 1 ] || no throw-rc
got="$(proc_rows "$AUTOPILOT_GUARD_STATS" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>console.log(d.trim().split("\n").map(l=>JSON.parse(l).exit).join(" ")))')"
[ "$got" = "2 2 1" ] && ok exit-codes-recorded || no "exit-codes-recorded: $got"

# double arm (preload + gate-preload + entry) is idempotent: still one row per process
rm -f "$AUTOPILOT_GUARD_STATS"
node --require="$PRELOAD" "$T/probe.js" double
[ "$(proc_rows "$AUTOPILOT_GUARD_STATS" | wc -l)" -eq 1 ] && ok arm-idempotent || no arm-idempotent

# 反例: run WITHOUT the preload writes no proc row — the row comes from the wiring, not the hook
rm -f "$AUTOPILOT_GUARD_STATS"
node "$T/probe.js" ok
[ "$(proc_rows "$AUTOPILOT_GUARD_STATS" 2>/dev/null | wc -l)" -eq 0 ] && ok no-preload-no-row || no no-preload-no-row

# AUTOPILOT_GUARD_STATS=off: zero rows
rm -f "$AUTOPILOT_GUARD_STATS"
AUTOPILOT_GUARD_STATS=off node --require="$PRELOAD" "$T/probe.js" ok
[ "$(wc -l <"$AUTOPILOT_GUARD_STATS" 2>/dev/null || echo 0)" -eq 0 ] && ok off-no-rows || no off-no-rows

# a write failure never changes the hook's output or exit code
out="$(AUTOPILOT_GUARD_STATS="$T/probe.js/x" node --require="$PRELOAD" "$T/probe.js" out)"; rc=$?
[ "$rc" -eq 0 ] && [ "$out" = "guard output" ] && ok write-fail-transparent || no "write-fail-transparent: rc=$rc out=$out"

# a child burning CPU shows up in child_cpu_s (spawnSync'd node is reaped: /proc/self/stat cutime+cstime)
# 反例: indices 11,12 after the comm field are the parent's utime+stime, so child_cpu_s equals that
# sum (or is not the cutime+cstime at indices 13,14) and this case is red.
rm -f "$AUTOPILOT_GUARD_STATS"
node --require="$PRELOAD" "$T/probe.js" child
child="$(proc_rows "$AUTOPILOT_GUARD_STATS" | head -1 | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const r=JSON.parse(d);const v=r.child_cpu_s;console.log(typeof v==="number"&&v>0?"gt0":JSON.stringify(v))})')"
[ "$child" = gt0 ] && ok child-cpu || no "child-cpu: $child"
child_fields="$(node -e '
const fs = require("fs");
const { spawnSync } = require("child_process");
const { childCpuS } = require(process.argv[1]);
spawnSync(process.execPath, ["-e", "let x=0; const end=Date.now()+300; while(Date.now()<end) x+=1;"]);
const stat = fs.readFileSync("/proc/self/stat", "utf8");
const f = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
const ticks = (i) => Number(f[i]);
const sec = (a, b) => Math.round(((a + b) / 100) * 100) / 100;
const self = sec(ticks(11), ticks(12));
const kids = sec(ticks(13), ticks(14));
const got = childCpuS();
if (!(kids > 0) || got !== kids || got === self) {
  console.log(JSON.stringify({ got, kids, self }));
  process.exit(1);
}
console.log("ok");
' "$ROOT/hooks/_shared/proc-row.js")"
[ "$child_fields" = ok ] && ok child-cpu-not-self || no "child-cpu-not-self: $child_fields"

# chain: exactly one proc row for the chain process, naming the event, tool and members that ran
rm -f "$AUTOPILOT_GUARD_STATS"
printf '{"hook_event_name":"PreToolUse","tool_name":"Read","tool_input":{"file_path":"%s/x"}}' "$T" | \
  sh "$ROOT/hooks/fleet-hook-run.sh" post-tool-chain --pre opt-in-multiplexer lease-progress-emit bash-workdir-prefix cn-cli-outbound-guard depth0-delegate-gate claude-home-read-guard session-poll-warn >/dev/null 2>&1
n=$(proc_rows "$AUTOPILOT_GUARD_STATS" | wc -l)
[ "$n" -eq 1 ] && ok chain-one-row || no "chain-one-row: $n rows"
row="$(proc_rows "$AUTOPILOT_GUARD_STATS" | head -1)"
echo "$row" | grep -q '"hook":"post-tool-chain"' && ok chain-hook || no chain-hook
echo "$row" | grep -q '"event":"PreToolUse"' && ok chain-event || no chain-event
echo "$row" | grep -q '"tool":"Read"' && ok chain-tool || no chain-tool
echo "$row" | grep -q '"members":\[.\+]' && ok chain-members || no "chain-members: $row"
# the chain's guard rows are still there (守門列照舊)
[ "$(gate_rows "$AUTOPILOT_GUARD_STATS" | wc -l)" -ge 1 ] && ok chain-guard-rows || no chain-guard-rows

# Stop: one row for the aggregator, members named
rm -f "$AUTOPILOT_GUARD_STATS"
printf '{"hook_event_name":"Stop","session_id":"s1","transcript_path":"%s/none.jsonl","cwd":"%s"}' "$T" "$T" | \
  node --require="$PRELOAD" "$ROOT/hooks/stop-aggregator.js" >/dev/null 2>&1
n=$(proc_rows "$AUTOPILOT_GUARD_STATS" 2>/dev/null | wc -l)
[ "$n" -eq 1 ] && ok stop-one-row || no "stop-one-row: $n rows"
proc_rows "$AUTOPILOT_GUARD_STATS" 2>/dev/null | head -1 | grep -q '"event":"Stop"' && ok stop-event || no stop-event

# Stop with every member idle: no node at all, and still one row, no output, exit 0.
printf '%s\n' '{"type":"user","message":{"role":"user","content":"hello"}}' >"$T/idle.jsonl"
mkdir -p "$T/repo/.git"; echo 'ref: refs/heads/x' >"$T/repo/.git/HEAD" # a repo without a PM console
stop_idle() { # stop_idle <plugin root> <stats file | off> [<command prefix>...]
  local root=$1 stats=$2; shift 2
  printf '{"hook_event_name":"Stop","session_id":"idle-1","transcript_path":"%s","cwd":"%s"}' "$T/idle.jsonl" "$T/repo" | \
    env -u CLAUDE_CODE_SESSION_ID -u CLAUDE_SESSION_ID CLAUDE_PLUGIN_ROOT="$root" AUTOPILOT_GUARD_STATS="$stats" AUTOPILOT_LIVE_DIR="$T/live" \
      FLEET_ADDRESS=ns/host/worker--claude "$@" sh "$root/hooks/stop-aggregator-prefilter.sh" \
      native-msg-record redo-on-reject askpm-remind context-land-gate per-turn-gate
}
rm -f "$AUTOPILOT_GUARD_STATS"; mkdir -p "$T/state" "$T/nonode"
printf '#!/bin/sh\necho node >>"%s"\n' "$T/node-calls" >"$T/nonode/node"; chmod +x "$T/nonode/node"
out="$(PATH="$T/nonode:$PATH" stop_idle "$ROOT" "$AUTOPILOT_GUARD_STATS" 2>&1)"; rc=$?
got="$rc|$out|$(proc_rows "$AUTOPILOT_GUARD_STATS" 2>/dev/null | grep -c '"hook":"stop-aggregator","seat":"worker--claude","event":"Stop","tool":null.*"at":"2.*"ms":[0-9].*"cpu_s":[0-9].*"exit":0,"members":\[\],"path":"fast"')"
[ "$got" = '0||1' ] && [ ! -e "$T/node-calls" ] && ok stop-idle-row || no "stop-idle-row: $got $(cat "$AUTOPILOT_GUARD_STATS" 2>/dev/null)"
[ "$(wc -l <"$AUTOPILOT_GUARD_STATS")" -eq 1 ] && ok stop-idle-one-row || no stop-idle-one-row
# 反例: the prefilter without the call exits the same way and leaves nothing
mkdir -p "$T/norow/hooks/_shared"; cp "$ROOT"/hooks/_shared/*.sh "$T/norow/hooks/_shared/"
sed '/^  proc_row_fast stop-aggregator/d' "$ROOT/hooks/stop-aggregator-prefilter.sh" >"$T/norow/hooks/stop-aggregator-prefilter.sh"
stop_idle "$T/norow" "$T/state/norow.jsonl" >/dev/null 2>&1; rc=$?
[ "$rc" -eq 0 ] && [ ! -e "$T/state/norow.jsonl" ] && ok stop-idle-row-control || no "stop-idle-row-control: rc=$rc"
# a stats file that cannot be written, or a tree without the shared file, changes neither output nor exit code
out="$(stop_idle "$ROOT" "$T/probe.js/x" 2>&1)"; rc=$?
[ "$rc|$out" = '0|' ] && ok stop-idle-write-fail || no "stop-idle-write-fail: $rc|$out"
rm -f "$T/norow/hooks/_shared/proc-row.sh"; cp "$ROOT/hooks/stop-aggregator-prefilter.sh" "$T/norow/hooks/"
out="$(stop_idle "$T/norow" "$T/state/norow.jsonl" 2>&1)"; rc=$?
[ "$rc|$out" = '0|' ] && [ ! -e "$T/state/norow.jsonl" ] && ok stop-idle-no-shared-file || no "stop-idle-no-shared-file: $rc|$out"
# the shared file is sourced: every name it sets is its own (反例: a plain `line=` or `m=` there overwrites the caller's)
bad="$(sed 's/^ *#.*//' "$ROOT/hooks/_shared/proc-row.sh" | grep -oE '(^|[ ;{])[A-Za-z_][A-Za-z0-9_]*=' | tr -d ' ;{' | grep -vE '^(pf_[a-z_]*|TZ|IFS)=' | sort -u)"
[ -z "$bad" ] && ok shared-names-prefixed || no "shared-names-prefixed: $bad"
rm -f "$T/node-calls"

# compact (PreCompact/PostCompact): state-checkpoint is a bare hooks.json command — one row
rm -f "$AUTOPILOT_GUARD_STATS"
printf '{"hook_event_name":"PreCompact","session_id":"s1","trigger":"manual"}' | \
  node --require="$PRELOAD" "$ROOT/hooks/state-checkpoint.js" >/dev/null 2>&1
n=$(proc_rows "$AUTOPILOT_GUARD_STATS" 2>/dev/null | wc -l)
[ "$n" -eq 1 ] && ok compact-one-row || no "compact-one-row: $n rows"

# fast paths of fleet-hook-run.sh: the node-less exits write {"kind":"proc",...,"path":"fast"}.
# The chain's early exit needs a spec no member of which matches the tool; the real one has `.*` members.
FX="$T/narrow"; mkdir -p "$FX/hooks"
printf '%s\n' 'const PRE_SPEC = {' "  'x': bashPre('Bash', 5000)" '};' >"$FX/hooks/post-tool-chain-lib.js"
rm -f "$AUTOPILOT_GUARD_STATS"
printf '{"hook_event_name":"PreToolUse","tool_name":"mcp__fleet__task_comment","tool_input":{"note":"hello world"}}' | \
  CLAUDE_PLUGIN_ROOT="$FX" sh "$ROOT/hooks/fleet-hook-run.sh" post-tool-chain --pre x >/dev/null 2>&1
n=$(proc_rows "$AUTOPILOT_GUARD_STATS" 2>/dev/null | wc -l)
[ "$n" -eq 1 ] && ok fast-one-row || no "fast-one-row: $n rows"
row="$(proc_rows "$AUTOPILOT_GUARD_STATS" 2>/dev/null | head -1)"
echo "$row" | grep -q '"path":"fast"' && ok fast-path-flag || no fast-path-flag
echo "$row" | grep -q '"tool":"mcp__fleet__task_comment"' && ok fast-tool || no fast-tool
echo "$row" | grep -q '"cpu_s":null\|"cpu_s":0' && ok fast-cpu-null-or-zero || no "fast-cpu-null-or-zero: $row"
# a removed guard's name (a seat that has not reloaded) leaves its row too, stdin is drained, exit 0, no output
for gone in no-op-rerun-guard orchestrator-edit-gate fleet-send-work-order-guard; do
  rm -f "$AUTOPILOT_GUARD_STATS"
  out="$(printf '{"hook_event_name":"PreToolUse","tool_name":"mcp__fleet__send","tool_input":{}}' | sh "$ROOT/hooks/fleet-hook-run.sh" "$gone" 2>&1)"; rc=$?
  got="$rc|$out|$(proc_rows "$AUTOPILOT_GUARD_STATS" 2>/dev/null | grep -c '"hook":"'"$gone"'".*"path":"fast"')"
  # 反例: an exit in either case arm without proc_row_fast gives 0||0
  [ "$got" = '0||1' ] && ok "removed-name-row $gone" || no "removed-name-row $gone: $got"
done
# a tool name that is not a plain name never breaks the JSON line
rm -f "$AUTOPILOT_GUARD_STATS"
printf '{"hook_event_name":"PreToolUse","tool_name":"a\\"b","tool_input":{}}' | \
  CLAUDE_PLUGIN_ROOT="$FX" sh "$ROOT/hooks/fleet-hook-run.sh" post-tool-chain --pre x >/dev/null 2>&1
proc_rows "$AUTOPILOT_GUARD_STATS" 2>/dev/null | grep -q '"tool":null' && ok fast-odd-tool || no "fast-odd-tool: $(cat "$AUTOPILOT_GUARD_STATS" 2>/dev/null)"

# a chain whose node is killed, or dies before its first progress line, wrote no row itself: the wrapper writes one
# ("path":"abort") and the call is still blocked with the same output. 反例: drop the chain_row calls and both are red.
# The command carries session-poll-warn's prefilter words (sleep + while): a command the pre-Bash prefilter
# would drop early-exits the whole chain before node ever starts, and there is no death left to record.
mkdir -p "$T/dead"
abort_case() { # abort_case <label> <node body> <expected child_cpu_s test>
  printf '#!/bin/sh\n%s\n' "$2" >"$T/dead/node"; chmod +x "$T/dead/node"
  rm -f "$AUTOPILOT_GUARD_STATS"; mkdir -p "$T/state"
  out="$(printf '{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"while true; do sleep 1; done"}}' | \
    PATH="$T/dead:$PATH" AUTOPILOT_GATE_EVENTS=off sh "$ROOT/hooks/fleet-hook-run.sh" post-tool-chain --pre session-poll-warn 2>/dev/null)"; rc=$?
  rows="$(proc_rows "$AUTOPILOT_GUARD_STATS" 2>/dev/null)"
  [ "$rc" -eq 0 ] && case $out in *'"permissionDecision":"deny"'*) : ;; *) false ;; esac && ok "$1-blocked" || no "$1-blocked: rc=$rc $out"
  [ "$(printf '%s\n' "$rows" | grep -c '"event":"PreToolUse","tool":"Bash".*"child_cpu_s":[0-9].*"exit":0,"members":\[\],"path":"abort"')" = 1 ] && ok "$1-row" || no "$1-row: $rows"
}
abort_case chain-killed 'kill -9 $$'
abort_case chain-startup-death 'exit 1'
# node noted a step and then ended by itself with 1: its own exit handler wrote the row, so the wrapper adds none
printf '#!/bin/sh\necho member >&5\nexit 1\n' >"$T/dead/node"
rm -f "$AUTOPILOT_GUARD_STATS"
printf '{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"while true; do sleep 1; done"}}' | \
  PATH="$T/dead:$PATH" AUTOPILOT_GATE_EVENTS=off sh "$ROOT/hooks/fleet-hook-run.sh" post-tool-chain --pre session-poll-warn >/dev/null 2>&1
[ ! -e "$AUTOPILOT_GUARD_STATS" ] && ok chain-crash-no-second-row || no "chain-crash-no-second-row: $(cat "$AUTOPILOT_GUARD_STATS")"
# a member that throws makes the chain end with 1; the internal code (160) must not reach the row
mkdir -p "$T/members"; printf '%s\n' "throw new Error('stub crash');" >"$T/members/session-poll-warn.js"
rm -f "$AUTOPILOT_GUARD_STATS"
printf '{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"while true; do sleep 1; done"}}' | \
  AUTOPILOT_PTC_DIR="$T/members" AUTOPILOT_GATE_EVENTS=off sh "$ROOT/hooks/fleet-hook-run.sh" post-tool-chain --pre session-poll-warn >/dev/null 2>&1; rc=$?
got="$rc $(proc_rows "$AUTOPILOT_GUARD_STATS" 2>/dev/null | grep -o '"exit":[0-9]*')"
[ "$got" = '1 "exit":1' ] && ok chain-exit-code-outward || no "chain-exit-code-outward: $got"
# the same when the preload armed the row before the entry did (反例: an arm() that returns null the second
# time makes the entry crash with 1)
rm -f "$AUTOPILOT_GUARD_STATS"
printf '{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"while true; do sleep 1; done"}}' | \
  AUTOPILOT_PTC_DIR="$T/members" AUTOPILOT_GATE_EVENTS=off node --require="$PRELOAD" "$ROOT/hooks/post-tool-chain.js" --pre session-poll-warn >/dev/null 2>&1; rc=$?
got="$rc $(proc_rows "$AUTOPILOT_GUARD_STATS" 2>/dev/null | grep -o '"exit":[0-9]*')" # 160 = the internal code: the entry itself did not crash
[ "$got" = '160 "exit":1' ] && ok chain-exit-code-preloaded || no "chain-exit-code-preloaded: $got"
# a member that threw is not named (反例: recording before the member runs names session-poll-warn here)
grep -q '"members":\["post-tool-chain"\]' "$AUTOPILOT_GUARD_STATS" && ok thrown-member-not-named || no "thrown-member-not-named: $(cat "$AUTOPILOT_GUARD_STATS")"
# a seat name with a quote and a backslash still gives one parsable row from the sh writer, under sh and bash
# (反例: the unescaped name breaks the JSON line)
for shell in sh bash; do
  rm -f "$AUTOPILOT_GUARD_STATS"
  env -u AUTOPILOT_FLEET_ADDRESS -u FLEET_ADDRESS FLEET_SEAT='a"b\c d*' "$shell" -c '. "$1"; proc_row_fast probe "" ""' _ "$ROOT/hooks/_shared/proc-row.sh"
  got="$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).seat)' "$AUTOPILOT_GUARD_STATS" 2>&1)"
  [ "$got" = 'a"b\c d*' ] && ok "seat-escaped-$shell" || no "seat-escaped-$shell: $got"
done
# a stats file that cannot be written changes neither output nor exit code of the abort path
out="$(printf '{"hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"while true; do sleep 1; done"}}' | \
  { printf '#!/bin/sh\nkill -9 $$\n' >"$T/dead/node"; PATH="$T/dead:$PATH" AUTOPILOT_GATE_EVENTS=off AUTOPILOT_GUARD_STATS="$T/probe.js/x" sh "$ROOT/hooks/fleet-hook-run.sh" post-tool-chain --pre session-poll-warn 2>"$T/abort.err"; })"; rc=$?
[ "$rc" -eq 0 ] && [ "$(printf '%s' "$out" | grep -c deny)" = 1 ] && [ ! -s "$T/abort.err" ] && ok abort-write-fail || no "abort-write-fail: rc=$rc $out $(cat "$T/abort.err")"
# a skipped gate (gates-registry enabled=0) exits without node and still leaves its row
rm -f "$AUTOPILOT_GUARD_STATS"
F="$T/fakeplug"; mkdir -p "$F/hooks/_shared"
printf 'id\towner_repo\tincident\tadded_at\texpires\tenabled\thard_exempt\nfake-gate\trepo\t\t2026-12-01\t2027-01-01\t0\t0\n' > "$F/hooks/gates-registry.tsv"
CLAUDE_PLUGIN_ROOT="$F" sh "$ROOT/hooks/fleet-hook-run.sh" fake-gate </dev/null >/dev/null 2>&1
row="$(proc_rows "$AUTOPILOT_GUARD_STATS" 2>/dev/null | head -1)"
echo "$row" | grep -q '"hook":"fake-gate"' && ok fast-skipped-hook || no "fast-skipped-hook: $row"

# fast path must not exec date(1). A logger named date at the front of PATH stays empty.
# 反例: restoring pf_at=$(date ...) or gate_today=$(date +%F) writes this log and turns the case red.
rm -f "$AUTOPILOT_GUARD_STATS"
mkdir -p "$T/bin"
DATELOG="$T/date-calls"
: > "$DATELOG"
cat > "$T/bin/date" <<'EOF'
#!/bin/sh
echo "$*" >> "$DATELOG"
exit 0
EOF
chmod +x "$T/bin/date"
printf '{"hook_event_name":"PreToolUse","tool_name":"mcp__fleet__task_comment","tool_input":{"note":"hello world"}}' | \
  PATH="$T/bin:$PATH" DATELOG="$DATELOG" CLAUDE_PLUGIN_ROOT="$FX" sh "$ROOT/hooks/fleet-hook-run.sh" post-tool-chain --pre x >/dev/null 2>&1
if [ ! -s "$DATELOG" ]; then ok fast-no-date; else no "fast-no-date: $(cat "$DATELOG")"; fi
row="$(proc_rows "$AUTOPILOT_GUARD_STATS" 2>/dev/null | head -1)"
# 反例: "at":null (the old fast path) leaves this red. The stamp is a shell builtin or /proc reads,
# never date(1) — fast-no-date above stays empty.
echo "$row" | grep -Eq '"at":"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z"' && ok fast-at-stamp || no "fast-at-stamp: $row"

# missing stats directory: no stderr, hook still exits 0, and this path does not create the directory
rm -f "$AUTOPILOT_GUARD_STATS"
miss="$T/no-such-dir/guard-stats.jsonl"
err="$(AUTOPILOT_GUARD_STATS="$miss" AUTOPILOT_GATE_EVENTS=off CLAUDE_PLUGIN_ROOT="$FX" \
  sh "$ROOT/hooks/fleet-hook-run.sh" post-tool-chain --pre x \
  >/dev/null 2>"$T/fast-miss.err" <<'EOF'
{"hook_event_name":"PreToolUse","tool_name":"mcp__fleet__task_comment","tool_input":{"note":"hello world"}}
EOF
)"; rc=$?
[ "$rc" -eq 0 ] && [ ! -s "$T/fast-miss.err" ] && [ ! -e "$T/no-such-dir" ] && ok fast-missing-dir || no "fast-missing-dir: rc=$rc err=$(cat "$T/fast-miss.err" 2>/dev/null)"

# a fast row that carries its own stamp is attributed by THAT time, not the previous row
# (反例: a reader that still forces the previous row's hour puts 0.4s into hour 1)
rm -f "$AUTOPILOT_GUARD_STATS"
printf '%s\n' \
  '{"hook":"probe","result":"allow","seconds":0.05,"at":"2026-12-25T01:00:00.000Z","cpu_user_s":0.01,"cpu_sys_s":0.01}' \
  '{"kind":"proc","hook":"fleet-send-work-order-guard","at":"2026-12-25T03:10:00Z","cpu_s":0.4,"child_cpu_s":0,"path":"fast"}' \
  > "$AUTOPILOT_GUARD_STATS"
got="$(sh "$ROOT/scripts/hook-cpu-window.sh" "$AUTOPILOT_GUARD_STATS" 30 --now 2026-12-25T03:20:00Z | tail -1)"
case "$got" in
  TOTAL*$'\t'0$'\t'*0.000*$'\t'1$'\t'0.400) ok window-fast-own-at || no "window-fast-own-at: $got" ;;
  *) no "window-fast-own-at: $got" ;;
esac
got="$(AUTOPILOT_GUARD_STATS="$AUTOPILOT_GUARD_STATS" AUTOPILOT_GATE_EVENTS=off AUTOPILOT_STATE_DIR="$T/state/autopilot" HOME="$T/home" \
  node "$ROOT/scripts/hook-usage-rollup.js" roll 2>&1)"
hour="$(node -e 'const fs=require("fs");const p=process.argv[1];let hit="";for (const n of fs.readdirSync(p)){if(!n.endsWith(".jsonl"))continue;for(const l of fs.readFileSync(p+"/"+n,"utf8").split("\n")){if(l.includes("fleet-send-work-order-guard")){const r=JSON.parse(l);hit=r.hour}}} process.stdout.write(hit)' "$T/state/autopilot/hook-usage")"
[ "$hour" = "2026-12-25T03:00:00Z" ] && ok rollup-fast-own-at || no "rollup-fast-own-at: $hour ($got)"

# null-at proc row joins the previous row's hour in hook-cpu-window.sh
rm -f "$AUTOPILOT_GUARD_STATS"
nowz="$(date -u +%Y-%m-%dT%H:%M:%S.000Z)"
printf '%s\n' \
  "{\"hook\":\"probe\",\"result\":\"allow\",\"seconds\":0.05,\"at\":\"$nowz\",\"cpu_user_s\":0.01,\"cpu_sys_s\":0.01}" \
  '{"kind":"proc","hook":"fleet-send-work-order-guard","at":null,"cpu_s":0.4,"child_cpu_s":0,"path":"fast"}' \
  > "$AUTOPILOT_GUARD_STATS"
got="$(sh "$ROOT/scripts/hook-cpu-window.sh" "$AUTOPILOT_GUARD_STATS" 10 | tail -1)"
case "$got" in
  TOTAL*$'\t'1$'\t'*0.020*$'\t'1$'\t'0.400) ok window-null-at-inherits || no "window-null-at-inherits: $got" ;;
  *) no "window-null-at-inherits: $got" ;;
esac

# 反例 (preload 拿掉要紅): the wiring itself is asserted — every hooks.json node command loads the
# preload (proc-preload, or gate-preload which arms too), the wrapper's node stages wire it, and the
# sh prefilters that exec node hand it on. Remove any of these and this case is red.
node -e '
const j = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
const bad = [];
for (const evs of Object.values(j.hooks)) for (const e of evs) for (const h of e.hooks || []) {
  const c = h.command || "";
  if (c.startsWith("node ") && !c.includes("--require=")) bad.push(c);
}
if (bad.length) { console.error(bad.join("\n")); process.exit(1); }
' "$ROOT/hooks/hooks.json" && ok wiring-hooks-json || no wiring-hooks-json
grep -q 'proc-preload' "$ROOT/hooks/fleet-hook-run.sh" && ok wiring-wrapper || no wiring-wrapper
grep -q "require('./proc-row.js').arm" "$ROOT/hooks/_shared/gate-preload.js" && ok wiring-gate-preload || no wiring-gate-preload
grep -q "proc-preload" "$ROOT/hooks/dirty-protected-paths.sh" && ok wiring-dirty-paths || no wiring-dirty-paths
# it finds the preload next to itself, with or without CLAUDE_PLUGIN_ROOT (反例: a default of <hooks>/hooks/_shared: no row)
for root in "$ROOT" ''; do
  rm -f "$AUTOPILOT_GUARD_STATS"
  printf '{"hook_event_name":"Stop"}' | env -u CLAUDE_PLUGIN_ROOT ${root:+CLAUDE_PLUGIN_ROOT="$root"} sh "$ROOT/hooks/dirty-protected-paths.sh" >/dev/null 2>&1
  n="$(proc_rows "$AUTOPILOT_GUARD_STATS" 2>/dev/null | grep -c '"hook":"dirty-protected-paths"')"
  [ "$n" = 1 ] && ok "dirty-paths-row root=${root:+set}" || no "dirty-paths-row root=${root:+set}: $n"
done
[ -r "$PRELOAD" ] && [ -r "$ROOT/hooks/_shared/proc-row.js" ] && ok preload-files-exist || no preload-files-exist

# a proc row is not a guard verdict: hook-log's report counts runs from guard rows only
rm -f "$AUTOPILOT_GUARD_STATS"
node --require="$PRELOAD" "$T/probe.js" ok
printf '{"hook":"probe","result":"allow","seconds":0.05,"at":"%s","cpu_user_s":0.01,"cpu_sys_s":0.01,"max_rss_kb":1}\n' "$(date -u +%FT%T.000Z)" >> "$AUTOPILOT_GUARD_STATS"
got="$(node "$ROOT/hooks/_shared/hook-log.js" report | awk '/\| probe \|/ {print $4}')"
[ "$got" = "1" ] && ok report-skips-proc-rows || no "report-skips-proc-rows: $got"

# hook-member-stats skips process rows: a null-at one is not an invalid line (反例: without the skip invalid is 1)
SB="$T/ms/autopilot"; mkdir -p "$SB"
printf '%s\n' '{"kind":"proc","hook":"cost-tracker","at":null,"cpu_s":0.1,"path":"fast"}' >"$SB/guard-stats.jsonl"
got="$(AUTOPILOT_GUARD_STATS="$SB/guard-stats.jsonl" XDG_STATE_HOME="$T/ms" AUTOPILOT_LIVE_DIR="$T/ms/live" \
  node "$ROOT/scripts/hook-member-stats.js" --json | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>console.log(JSON.parse(d).sources.find(s=>s.kind==="runs").invalid))')"
[ "$got" = 0 ] && ok member-stats-skips-proc || no "member-stats-skips-proc: $got"

# TOTAL's guard column is the deduped value. Two cumulative rows (1s then 2s within 2s) count
# as 2, not the raw sum 3. 反例: printing the raw sum makes this 3.000.
dedupf="$T/dedup.jsonl"
printf '%s\n' \
  '{"hook":"cum","result":"allow","at":"2026-12-25T04:00:00.000Z","cpu_user_s":1,"cpu_sys_s":0}' \
  '{"hook":"cum","result":"allow","at":"2026-12-25T04:00:01.000Z","cpu_user_s":2,"cpu_sys_s":0}' \
  > "$dedupf"
got="$(sh "$ROOT/scripts/hook-cpu-window.sh" "$dedupf" 10 --now 2026-12-25T04:00:30Z | tail -1)"
case "$got" in
  TOTAL*$'\t'2$'\t'2.000$'\t'*) ok window-total-dedup || no "window-total-dedup: $got" ;;
  *) no "window-total-dedup: $got" ;;
esac

# With a pid the pid decides, not the time: two processes with 1 s and 2 s are 3 s, one process that reports 1 then 2 is 2 s,
# also when its rows are further apart than 2 s. 反例: the time rule alone gives 2.000 and 3.000.
win_pid() { # win_pid <pid1> <pid2> <second of the 2nd row>
  printf '%s\n' "{\"hook\":\"a\",\"result\":\"allow\",\"at\":\"2026-12-25T04:00:00.000Z\",\"pid\":$1,\"cpu_user_s\":1,\"cpu_sys_s\":0}" \
    "{\"hook\":\"b\",\"result\":\"allow\",\"at\":\"2026-12-25T04:00:$3.000Z\",\"pid\":$2,\"cpu_user_s\":2,\"cpu_sys_s\":0}" >"$dedupf"
  sh "${WINDOW:-$ROOT/scripts/hook-cpu-window.sh}" "$dedupf" 10 --now 2026-12-25T04:00:30Z | tail -n 1 | cut -f3
}
got="$(win_pid 11 12 01) $(win_pid 11 11 09)"
[ "$got" = '3.000 2.000' ] && ok window-pid-dedup || no "window-pid-dedup: $got"
sed 's/^  if (g.pid) {/  if (false) {/' "$ROOT/scripts/hook-cpu-window.sh" >"$T/window-mutant.sh"
got="$(WINDOW="$T/window-mutant.sh" win_pid 11 12 01) $(WINDOW="$T/window-mutant.sh" win_pid 11 11 09)"
[ "$got" = '2.000 3.000' ] && ok window-pid-control || no "window-pid-control: $got"

# The row costs no process. (a) its functions hold no command substitution or backtick; (b) where strace works, the
# fast path starts as many processes with the row as without it. Both have a control with the old $(printf ...).
row_forks() { # row_forks <proc-row.sh> -> the offending lines of the row's functions
  sed 's/^ *#.*//; s/\$((/((/g' "$1" | grep -E '\$\(|`'
}
sed 's/^      pf_cpu=\$pf_s$/      pf_cpu=$(printf %s "$pf_s")/' "$ROOT/hooks/_shared/proc-row.sh" >"$T/proc-row-mutant.sh"
mkdir -p "$T/mut/hooks/_shared"
cp "$ROOT/hooks/fleet-hook-run.sh" "$ROOT/hooks/stop-aggregator-prefilter.sh" "$T/mut/hooks/"
cp "$ROOT/hooks/_shared/pm-seat.sh" "$T/mut/hooks/_shared/"
cp "$T/proc-row-mutant.sh" "$T/mut/hooks/_shared/proc-row.sh"
[ "$(grep -c 'pf_cpu=\$(printf' "$T/proc-row-mutant.sh")" = 1 ] || no fork-mutant-anchor
[ -z "$(row_forks "$ROOT/hooks/_shared/proc-row.sh")" ] && ok fast-row-no-substitution || no "fast-row-no-substitution: $(row_forks "$ROOT/hooks/_shared/proc-row.sh")"
[ -n "$(row_forks "$T/proc-row-mutant.sh")" ] && ok fast-row-no-substitution-control || no fast-row-no-substitution-control
if command -v strace >/dev/null 2>&1 && strace -f -qq -o /dev/null true 2>/dev/null; then
  procs() { # procs <wrapper> <stats file | off> -> processes started on the chain's early exit
    printf '{"hook_event_name":"PreToolUse","tool_name":"mcp__fleet__task_comment","tool_input":{}}' | \
      CLAUDE_PLUGIN_ROOT="$FX" AUTOPILOT_GUARD_STATS="$2" strace -f -qq -e trace=clone,clone3,fork,vfork -o "$T/strace.log" \
      sh "$1" post-tool-chain --pre x >/dev/null 2>&1
    grep -cE '(clone3?|v?fork)\(' "$T/strace.log"
  }
  mkdir -p "$T/state"
  off="$(procs "$ROOT/hooks/fleet-hook-run.sh" off)"; on="$(procs "$ROOT/hooks/fleet-hook-run.sh" "$AUTOPILOT_GUARD_STATS")"; bad="$(procs "$T/mut/hooks/fleet-hook-run.sh" "$AUTOPILOT_GUARD_STATS")"
  [ "$off" -gt 0 ] && [ "$on" = "$off" ] && ok fast-row-no-process || no "fast-row-no-process: off=$off on=$on"
  [ "$bad" -gt "$off" ] && ok fast-row-no-process-control || no "fast-row-no-process-control: off=$off mutant=$bad"
  stop_procs() { # stop_procs <plugin root> <stats file | off> -> processes started on the all-idle Stop
    stop_idle "$1" "$2" strace -f -qq -e trace=clone,clone3,fork,vfork -o "$T/strace.log" >/dev/null 2>&1
    grep -cE '(clone3?|v?fork)\(' "$T/strace.log"
  }
  off="$(stop_procs "$ROOT" off)"; on="$(stop_procs "$ROOT" "$AUTOPILOT_GUARD_STATS")"; bad="$(stop_procs "$T/mut" "$AUTOPILOT_GUARD_STATS")"
  [ "$off" -gt 0 ] && [ "$on" = "$off" ] && [ "$bad" -gt "$off" ] && ok stop-row-no-process || no "stop-row-no-process: off=$off on=$on mutant=$bad"
else
  echo "SKIP fast-row-no-process: strace does not work here"
fi

# hook-cpu-window.sh prints the proc total and the deduped guard total side by side
rm -f "$AUTOPILOT_GUARD_STATS"; mkdir -p "$T/state"
at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
printf '%s\n' '{"hook":"probe","at":"'"$at"'","cpu_user_s":0.015,"cpu_sys_s":0.005}' \
  '{"kind":"proc","hook":"probe","at":"'"$at"'","pid":7,"cpu_s":0.03,"child_cpu_s":0.01}' >"$AUTOPILOT_GUARD_STATS"
got="$(sh "$ROOT/scripts/hook-cpu-window.sh" "$AUTOPILOT_GUARD_STATS" 10 | tail -1)"
# one guard row (0.02s summed from cpu_user_s+cpu_sys_s) + one proc row: TOTAL cols 3 and 5
case "$got" in
  TOTAL*$'\t'1$'\t'0.02*$'\t'1*) ok window-two-totals || no "window-two-totals: $got" ;;
  *) no "window-two-totals: $got" ;;
esac
# a proc row is not a gate pass in the window output either
got="$(sh "$ROOT/scripts/hook-cpu-window.sh" "$AUTOPILOT_GUARD_STATS" 10 | head -1)"
case "$got" in
  probe$'\t'1$'\t'*) ok window-gate-rows-only || no "window-gate-rows-only: $got" ;;
  *) no "window-gate-rows-only: $got" ;;
esac

finalize_test
