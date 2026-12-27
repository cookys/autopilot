#!/usr/bin/env bash
# cost-tracker.js — (1) one API response written as several transcript lines is counted ONCE
# (dedup by message.id + requestId); (2) subagent turns, which live in
# <transcript minus .jsonl>/subagents/agent-<id>.jsonl, reach the ledger as sidechain rows with
# their own cursor (no double-count on the next Stop); (3) rows with no message.id still count.
. "$(dirname "$0")/lib.sh"

TR="$TEST_TMP/transcript.jsonl"
SUBDIR="$TEST_TMP/transcript/subagents"
# Cursors still live under <config dir>/metrics/.cursors (metricsDirOf), but the ledger moved OUT of
# the config dir: hooks/cost-tracker.js:4-6 writes it via config-path.js costsFileOf (scripts/lib/
# config-path.js:52-55) to <XDG_STATE_HOME or $HOME/.local/state>/autopilot/costs/<profile>.jsonl;
# the legacy <config dir>/metrics/costs.jsonl is no longer written. Resolve it through the shared
# ledger_of helper the sibling suites use (cost-tracker-account.test.sh:9), and pin the state root
# + drop any host AUTOPILOT_COSTS_FILE override so the sandbox, never the host, decides the path.
METRICS="$HOOK_HOME/.claude/metrics"
export XDG_STATE_HOME="$TEST_TMP/state"
unset AUTOPILOT_COSTS_FILE
LEDGER="$(ledger_of "")"
payload() { printf '{"session_id":"ct-sub-session","transcript_path":"%s","hook_event_name":"Stop","cwd":"%s"}' "$TR" "$TEST_TMP"; }
# line <message.id> <requestId> <input> <cache_read> <cache_write> [extra top-level json]
line() {
  printf '{"type":"assistant"%s,"requestId":"%s","message":{"id":"%s","model":"claude-sonnet-5","usage":{"input_tokens":%s,"output_tokens":7,"cache_read_input_tokens":%s,"cache_creation_input_tokens":%s}}}\n' "${6:-}" "$2" "$1" "$3" "$4" "$5"
}
sum_field() { # <field> <jq-ish node filter on row> -> sum over ledger rows
  node -e '
    const rows = require("fs").readFileSync(process.argv[1], "utf8").split("\n").filter(Boolean).map(JSON.parse);
    const f = process.argv[2]; const want = process.argv[3];
    const sel = rows.filter((r) => want === "all" ? true : want === "sub" ? r.sidechain === true : r.sidechain !== true);
    process.stdout.write(String(sel.reduce((a, r) => a + (r[f] || 0), 0)));
  ' "$LEDGER" "$1" "$2"
}

# ── 1. dedup: m1 is written as THREE lines (identical usage), m2 as one → 2 turns, usage once ──
{ line m1 r1 10 1000 500; line m1 r1 10 1000 500; line m1 r1 10 1000 500; line m2 r2 20 2000 300; } > "$TR"
run_hook cost-tracker.js "$(payload)"
assert_eq 0 "$__RUN_EXIT" "stop 1 exit 0"
assert_eq 2 "$(sum_field turns main)" "3 lines of one response + 1 other = 2 turns (not 4)"
assert_eq 3000 "$(sum_field cache_read_tokens main)" "cache_read counted once per response (1000 + 2000)"
assert_eq 800 "$(sum_field cache_write_tokens main)" "cache_write counted once per response (500 + 300)"
CUR="$(cat "$METRICS/.cursors/ct-sub-session.json")"
assert_contains "$CUR" '"turns":2' "cursor counts deduped turns"

# ── 2. a later Stop with one more duplicate line of m2 adds nothing ──
line m2 r2 20 2000 300 >> "$TR"
run_hook cost-tracker.js "$(payload)"
assert_eq 3000 "$(sum_field cache_read_tokens main)" "duplicate line appended later does not add usage"

# ── 3. a line with no message.id cannot be keyed → still counts as its own turn (old-shape transcripts) ──
printf '{"type":"assistant","message":{"model":"claude-sonnet-5","usage":{"input_tokens":1,"output_tokens":1,"cache_read_input_tokens":50,"cache_creation_input_tokens":0}}}\n' >> "$TR"
run_hook cost-tracker.js "$(payload)"
assert_eq 3050 "$(sum_field cache_read_tokens main)" "id-less line counts"

# ── 4. subagent files: sidechain rows, separate from main, flagged with agent_id ──
mkdir -p "$SUBDIR"
{ line s1 q1 5 4000 900 ',"isSidechain":true,"agentId":"aaa111"'; line s1 q1 5 4000 900 ',"isSidechain":true,"agentId":"aaa111"'; line s2 q2 5 6000 100 ',"isSidechain":true,"agentId":"aaa111"'; } > "$SUBDIR/agent-aaa111.jsonl"
printf '%s\n' '{"not":"a meta"}' > "$SUBDIR/agent-aaa111.meta.json"
run_hook cost-tracker.js "$(payload)"
assert_eq 0 "$__RUN_EXIT" "stop with subagent files exit 0"
assert_eq 1000 "$(sum_field cache_write_tokens sub)" "subagent cache_write counted once per response (900 + 100)"
assert_eq 10000 "$(sum_field cache_read_tokens sub)" "subagent cache_read (4000 + 6000)"
assert_eq 2 "$(sum_field turns sub)" "subagent turns deduped"
assert_eq 800 "$(sum_field cache_write_tokens main)" "main rows unchanged by the subagent pass"
assert_contains "$(grep sidechain "$LEDGER" | head -1)" '"agent_id":"aaa111"' "subagent row carries agent_id"
assert_not_contains "$(grep -v sidechain "$LEDGER" | head -1)" 'agent_id' "main row has no agent fields (old shape preserved)"

# ── 5. next Stop with nothing new: no double-count of the subagent file ──
run_hook cost-tracker.js "$(payload)"
assert_eq 1000 "$(sum_field cache_write_tokens sub)" "second Stop does not re-log subagent turns"
# a new subagent turn is picked up, only the new one
line s3 q3 5 100 40 ',"isSidechain":true,"agentId":"aaa111"' >> "$SUBDIR/agent-aaa111.jsonl"
run_hook cost-tracker.js "$(payload)"
assert_eq 1040 "$(sum_field cache_write_tokens sub)" "only the new subagent turn is added"
CUR="$(cat "$METRICS/.cursors/ct-sub-session.json")"
assert_contains "$CUR" '"agents":{"aaa111":3}' "per-agent cursor recorded"

# ── 5b. size/mtime short-circuit: unchanged subagent file is skipped; a grown one still yields its new turns ──
CUR="$(cat "$METRICS/.cursors/ct-sub-session.json")"
assert_contains "$CUR" '"agent_files":{"aaa111":{"size":' "cursor records subagent file size/mtime"
ROWS_BEFORE="$(wc -l < "$LEDGER")"
run_hook cost-tracker.js "$(payload)"
assert_eq "$ROWS_BEFORE" "$(wc -l < "$LEDGER")" "unchanged subagent file: no rows appended"
assert_eq 1040 "$(sum_field cache_write_tokens sub)" "unchanged subagent file: sub totals unchanged"
line s4 q4 5 100 60 ',"isSidechain":true,"agentId":"aaa111"' >> "$SUBDIR/agent-aaa111.jsonl"
run_hook cost-tracker.js "$(payload)"
assert_eq 1100 "$(sum_field cache_write_tokens sub)" "grown subagent file: only the new turn is added"
# an old-shape cursor (no agent_files) still works: file is parsed once, nothing double-counted
node -e 'const f=process.argv[1],c=JSON.parse(require("fs").readFileSync(f,"utf8"));delete c.agent_files;require("fs").writeFileSync(f,JSON.stringify(c))' "$METRICS/.cursors/ct-sub-session.json"
run_hook cost-tracker.js "$(payload)"
assert_eq 1100 "$(sum_field cache_write_tokens sub)" "old cursor without agent_files: no double count"
# same size + same mtime but different content is skipped unparsed (proves the file is not re-read): turn the
# duplicate "s1" line into a fresh "s5" turn of equal byte length, then restore the mtime
SUBF="$SUBDIR/agent-aaa111.jsonl"
touch -r "$SUBF" "$TEST_TMP/mtime.ref"
node -e 'const fs=require("fs"),f=process.argv[1];let t=fs.readFileSync(f,"utf8");t=t.replace(/"id":"s1"([^\n]*\n[^\n]*)"id":"s1"/,"\"id\":\"s1\"$1\"id\":\"s5\"");fs.writeFileSync(f,t)' "$SUBF"
touch -r "$TEST_TMP/mtime.ref" "$SUBF"
run_hook cost-tracker.js "$(payload)"
assert_eq 1100 "$(sum_field cache_write_tokens sub)" "same size+mtime: subagent file is short-circuited, not re-parsed"

# ── 6. missing subagents dir → no error, no sidechain rows ──
rm -rf "$TEST_TMP/transcript"
{ line z1 w1 1 10 5; } > "$TR"
payload2() { printf '{"session_id":"ct-sub-session-2","transcript_path":"%s","hook_event_name":"Stop","cwd":"%s"}' "$TR" "$TEST_TMP"; }
run_hook cost-tracker.js "$(payload2)"
assert_eq 0 "$__RUN_EXIT" "no subagents dir: exit 0"
assert_eq "" "$__RUN_STDERR" "no subagents dir: silent"

# ── 7. agent tree fields from sidecars: depth-1 (no parent), depth-2 (parentAgentId), no sidecar, malformed sidecar ──
TREE_TR="$TEST_TMP/tree-transcript.jsonl"
TSUB="$TEST_TMP/tree-transcript/subagents"
mkdir -p "$TSUB"
{ line t0 t0 1 1 1; } > "$TREE_TR"
{ line d1 e1 5 100 10 ',"isSidechain":true,"agentId":"dep1"'; } > "$TSUB/agent-dep1.jsonl"
printf '%s' '{"agentType":"foreman","toolUseId":"tu1","spawnDepth":1,"model":"sonnet"}' > "$TSUB/agent-dep1.meta.json"
{ line d2 e2 5 100 10 ',"isSidechain":true,"agentId":"dep2"'; } > "$TSUB/agent-dep2.jsonl"
printf '%s' '{"agentType":"general-purpose","toolUseId":"tu2","parentAgentId":"dep1","spawnDepth":2}' > "$TSUB/agent-dep2.meta.json"
{ line d3 e3 5 100 10 ',"isSidechain":true,"agentId":"nometa"'; } > "$TSUB/agent-nometa.jsonl"
{ line d4 e4 5 100 10 ',"isSidechain":true,"agentId":"badmeta"'; } > "$TSUB/agent-badmeta.jsonl"
printf '%s' '{not json' > "$TSUB/agent-badmeta.meta.json"
rm -f "$LEDGER"
TP="$(printf '{"session_id":"ct-tree-session","transcript_path":"%s","hook_event_name":"Stop","cwd":"%s"}' "$TREE_TR" "$TEST_TMP")"
run_hook cost-tracker.js "$TP"
assert_eq 0 "$__RUN_EXIT" "tree stop exit 0"
tfield() { node -e 'const r=require("fs").readFileSync(process.argv[1],"utf8").split("\n").filter(Boolean).map(JSON.parse).find(x=>x.agent_id===process.argv[2]);process.stdout.write(r?(process.argv[3] in r?String(r[process.argv[3]]):"<absent>"):"<norow>")' "$LEDGER" "$1" "$2"; }
assert_eq "<absent>" "$(tfield dep1 parent_agent_id)" "depth-1 sidecar: no parent_agent_id"
assert_eq "1" "$(tfield dep1 depth)" "depth-1 sidecar: depth 1"
assert_eq "foreman" "$(tfield dep1 agent_type)" "depth-1 sidecar: agent_type"
assert_eq "dep1" "$(tfield dep2 parent_agent_id)" "depth-2 sidecar: parent_agent_id"
assert_eq "2" "$(tfield dep2 depth)" "depth-2 sidecar: depth 2"
assert_eq "general-purpose" "$(tfield dep2 agent_type)" "depth-2 sidecar: agent_type"
for a in nometa badmeta; do
  assert_eq "<absent><absent><absent>" "$(tfield $a parent_agent_id)$(tfield $a depth)$(tfield $a agent_type)" "$a: no sidecar fields at all"
  assert_eq "<absent>" "$(tfield $a nonexistent_field)" "$a: row still written"
done
MAINROW="$(grep -v sidechain "$LEDGER" | head -1)"
assert_not_contains "$MAINROW" 'depth' "main row has no tree fields"
# a sidecar is not re-read for a skipped (unchanged) file
printf '%s' '{"agentType":"x","parentAgentId":"zzz"}' > "$TSUB/agent-dep1.meta.json"
ROWS_BEFORE="$(wc -l < "$LEDGER")"
run_hook cost-tracker.js "$TP"
assert_eq "$ROWS_BEFORE" "$(wc -l < "$LEDGER")" "unchanged agent files: no new rows"
# BL-0120: the skipped-file check above cannot fail (no rows -> no sidecar fields to compare). Grow dep1 and the
# rewritten sidecar must now be read: the NEW row carries the rewritten parent/type, the old rows keep theirs.
{ line d5 e5 5 100 10 ',"isSidechain":true,"agentId":"dep1"'; } >> "$TSUB/agent-dep1.jsonl"
run_hook cost-tracker.js "$TP"
assert_eq "$((ROWS_BEFORE + 1))" "$(wc -l < "$LEDGER")" "grown agent file: exactly its new turn appended"
newrow() { node -e 'const r=require("fs").readFileSync(process.argv[1],"utf8").split("\n").filter(Boolean).map(JSON.parse).filter(x=>x.agent_id==="dep1").pop();process.stdout.write(String(r[process.argv[2]]))' "$LEDGER" "$1"; }
assert_eq "zzz" "$(newrow parent_agent_id)" "grown agent file: new row gets the rewritten sidecar's parent"
assert_eq "x" "$(newrow agent_type)" "grown agent file: new row gets the rewritten sidecar's type"

# ── 8. incremental main transcript: byte offset, no ledger rescan, recovery paths ──
INC_TR="$TEST_TMP/inc-transcript.jsonl"
INC_CUR="$METRICS/.cursors/ct-inc.json"
IP="$(printf '{"session_id":"ct-inc","transcript_path":"%s","hook_event_name":"Stop","cwd":"%s"}' "$INC_TR" "$TEST_TMP")"
inc_sum() { node -e 'const r=require("fs").readFileSync(process.argv[1],"utf8").split("\n").filter(Boolean).map(JSON.parse).filter(x=>x.session==="ct-inc");process.stdout.write(String(r.reduce((a,x)=>a+x[process.argv[2]],0)))' "$LEDGER" "$1"; }
cur() { node -e 'const c=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String(eval("c."+process.argv[2])))' "$INC_CUR" "$1"; }
size() { wc -c < "$INC_TR" | tr -d ' '; }
rm -f "$LEDGER"
{ line m1 r1 10 100 1; line m2 r2 10 200 1; } > "$INC_TR"
run_hook cost-tracker.js "$IP"
assert_eq "$(size)" "$(cur main.offset)" "cursor records the consumed byte offset"
assert_eq 300 "$(cur totals.cacheRead)" "cursor carries the session totals"
# half-written last line: not consumed, counted once when completed
FULL="$(line m3 r3 10 400 1)"
printf '%s' "${FULL:0:40}" >> "$INC_TR"
run_hook cost-tracker.js "$IP"
assert_eq 300 "$(inc_sum cache_read_tokens)" "partial line adds nothing"
printf '%s\n' "${FULL:40}" >> "$INC_TR"
run_hook cost-tracker.js "$IP"
assert_eq 700 "$(inc_sum cache_read_tokens)" "completed line counted once"
# a repeat of an already-logged response in a later segment is not a new turn
line m1 r1 10 100 1 >> "$INC_TR"
run_hook cost-tracker.js "$IP"
assert_eq 3 "$(inc_sum turns)" "cross-segment duplicate ignored"
# totals come from the cursor, not from a ledger rescan
: > "$LEDGER"
line m4 r4 10 800 1 >> "$INC_TR"
run_hook cost-tracker.js "$IP"
assert_eq 1500 "$(cur totals.cacheRead)" "totals accumulate without re-reading the ledger"
# legacy cursor: full scan, no double count, totals rebuilt from the ledger
rm -f "$LEDGER" "$INC_CUR"
run_hook cost-tracker.js "$IP"
node -e 'const fs=require("fs"),f=process.argv[1],c=JSON.parse(fs.readFileSync(f,"utf8"));fs.writeFileSync(f,JSON.stringify({turns:c.turns,ts:c.ts}))' "$INC_CUR"
line m5 r5 10 1000 1 >> "$INC_TR"
run_hook cost-tracker.js "$IP"
assert_eq 5 "$(inc_sum turns)" "legacy cursor: only the new turn appended"
assert_eq 2500 "$(cur totals.cacheRead)" "legacy cursor: totals rebuilt from the ledger"
# corrupt cursor: logged amount recovered from the ledger, nothing re-logged
printf '{broken' > "$INC_CUR"
line m6 r6 10 2000 1 >> "$INC_TR"
run_hook cost-tracker.js "$IP"
assert_eq 6 "$(inc_sum turns)" "corrupt cursor: no double count"
assert_eq 4500 "$(inc_sum cache_read_tokens)" "corrupt cursor: usage logged once"
# an older hook version advanced the cursor (turns/ts moved, main stale): full scan, no double count
line m7 r7 10 3000 1 >> "$INC_TR"
node -e 'const fs=require("fs"),f=process.argv[1],c=JSON.parse(fs.readFileSync(f,"utf8"));c.turns=7;c.ts="2000-01-01T00:00:00.000Z";fs.writeFileSync(f,JSON.stringify(c))' "$INC_CUR"
run_hook cost-tracker.js "$IP"
assert_eq 6 "$(inc_sum turns)" "stale main block: already-logged turn not re-logged"
# truncation re-baselines, then appends count once
{ line n1 s1 10 5 1; } > "$INC_TR"
run_hook cost-tracker.js "$IP"
assert_eq 6 "$(inc_sum turns)" "truncated transcript: nothing re-logged"
assert_eq "$(size)" "$(cur main.offset)" "truncated transcript: offset follows the new file"
line n2 s2 10 7 1 >> "$INC_TR"
run_hook cost-tracker.js "$IP"
assert_eq 7 "$(inc_sum turns)" "after truncation the next turn is logged once"
# rewritten in place and longer (anchor mismatch): full scan under the old count rule
{ line p1 t1 10 1 1; line p2 t2 10 1 1; line p3 t3 10 9 1; } > "$INC_TR"
run_hook cost-tracker.js "$IP"
assert_eq 8 "$(inc_sum turns)" "rewritten transcript: only turns past the cursor count"

# ── 9. the file is swapped right after the hook closes its first handle on it: the resume check and the read
#      must share one open fd, or the old offset/keys get applied to the new file ──
SW_TR="$TEST_TMP/swap.jsonl"; SW_NEW="$TEST_TMP/swap.next"; SW_PRE="$TEST_TMP/swap-preload.js"
SP="$(printf '{"session_id":"ct-swap","transcript_path":"%s","hook_event_name":"Stop","cwd":"%s"}' "$SW_TR" "$TEST_TMP")"
sw_ids() { node -e 'const r=require("fs").readFileSync(process.argv[1],"utf8").split("\n").filter(Boolean).map(JSON.parse).filter(x=>x.session==="ct-swap");process.stdout.write(r.reduce((a,x)=>a+x.turns,0)+" "+r.reduce((a,x)=>a+x.cache_read_tokens,0))' "$LEDGER"; }
{ line w1 x1 10 1 1; line w2 x2 10 2 1; } > "$SW_TR"
run_hook cost-tracker.js "$SP"
line w3 x3 10 4 1 >> "$SW_TR"
{ line v1 y1 10 100 1; line v2 y2 10 200 1; line v3 y3 10 400 1; line v4 y4 10 800 1; } > "$SW_NEW"
cat > "$SW_PRE" <<'JS'
const fs = require('fs');
const { openSync, closeSync, renameSync } = fs;
let target = null;
fs.openSync = (p, ...a) => { const fd = openSync(p, ...a); if (p === process.env.SW_TR && target === null) target = fd; return fd; };
fs.closeSync = (fd) => { closeSync(fd); if (fd === target) { target = -1; renameSync(process.env.SW_NEW, process.env.SW_TR); } };
JS
SW_TR="$SW_TR" SW_NEW="$SW_NEW" NODE_OPTIONS="--require $SW_PRE" run_hook cost-tracker.js "$SP"
assert_eq "3 7" "$(sw_ids)" "swap mid-Stop: the validated file is the file that is read"
assert_file_absent "$SW_NEW" "control: the swap really happened"
run_hook cost-tracker.js "$SP"
assert_eq "4 807" "$(sw_ids)" "next Stop sees the new file: full scan under the count rule"

# ── 10. one bad ledger row during recovery is skipped, not fatal ──
for kind in legacy corrupt; do
  BR_TR="$TEST_TMP/badrow-$kind.jsonl"; BR_CUR="$METRICS/.cursors/ct-bad-$kind.json"
  BP="$(printf '{"session_id":"ct-bad-%s","transcript_path":"%s","hook_event_name":"Stop","cwd":"%s"}' "$kind" "$BR_TR" "$TEST_TMP")"
  { line b1 c1 10 100 1; } > "$BR_TR"
  run_hook cost-tracker.js "$BP"
  printf '{"session":"ct-bad-%s","turns":1,"cache_read_tokens":{"toString":null}}\n{"session":"ct-bad-%s","turns":1,"model":{"toString":null}}\n{"session":"ct-bad-%s","turns":1,"agent_id":{"toString":null}}\n' "$kind" "$kind" "$kind" >> "$LEDGER"
  if [ "$kind" = legacy ]; then printf '{"turns":1}' > "$BR_CUR"; else printf '{broken' > "$BR_CUR"; fi
  line b2 c2 10 200 1 >> "$BR_TR"
  run_hook cost-tracker.js "$BP"
  assert_not_contains "$__RUN_STDERR" "cost-tracker error" "$kind cursor + bad ledger row: no abort"
  assert_eq 300 "$(node -e 'process.stdout.write(String(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).totals?.cacheRead))' "$BR_CUR" 2>/dev/null)" "$kind cursor: bad rows skipped whole, new turn logged"
done

finalize_test
