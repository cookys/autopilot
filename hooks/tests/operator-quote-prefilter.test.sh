#!/usr/bin/env bash
# operator-quote-prefilter.test.sh — the pure-sh pre-filter in front of
# hooks/operator-quote-source-guard.js (單 01MA6CR59EE13MR5XBR6A7CWF4).
#
# Two halves, per the stop-aggregator-prefilter precedent:
#   - with a stub `node` on PATH that records its call and its stdin: a payload with NONE of
#     操作員 / operator (any case) / \u starts no node at all (exit 0, no output); each marker
#     case starts it and the stub receives the payload BYTE-EXACT (trailing newline or the lack
#     of one included, multi-line payloads included);
#   - the negative control with the real node: the same 12-message batch through the shell and
#     through the bare node command produces identical stdout and exit codes — the filter may
#     skip node only on payloads where node would have answered nothing on stdout either.
. "$(dirname "$0")/lib.sh"

FILTER="$REPO_ROOT/hooks/operator-quote-source-guard.sh"
PRELOAD="$REPO_ROOT/hooks/_shared/gate-preload.js"
HOOKJS="$REPO_ROOT/hooks/operator-quote-source-guard.js"

# Hermetic state: lib.sh turns the decision logs off; the guard's own stats follow too.
export AUTOPILOT_TEST_RUN_GUARD=1
export AUTOPILOT_GUARD_STATS=off
export HOME="$TEST_TMP/home"
export TMPDIR="$TEST_TMP"
mkdir -p "$HOME"

# A stub node that records its argv and its stdin byte-exact: every "did the filter start node /
# with which payload" question is answered by the stub, without paying a real node per case.
STUBBIN="$TEST_TMP/bin"
mkdir -p "$STUBBIN"
NODE_CALLS="$TEST_TMP/node-calls"
STDIN_SAVED="$TEST_TMP/node-stdin"
export NODE_CALLS STDIN_SAVED
cat >"$STUBBIN/node" <<'EOF'
#!/bin/sh
printf '%s\n' "$*" >>"$NODE_CALLS"
cat >"$STDIN_SAVED"
EOF
chmod +x "$STUBBIN/node"

# run_stub <payload-file>: filter with the stub node; stdout in $out, exit in $exit_code,
# the recorded node argv lines in $NODE_CALLS, the forwarded stdin in $STDIN_SAVED.
run_stub() {
  : >"$NODE_CALLS"
  PATH="$STUBBIN:$PATH" CLAUDE_PLUGIN_ROOT="$REPO_ROOT" \
    sh "$FILTER" <"$1" >"$TEST_TMP/out" 2>"$TEST_TMP/err"
  exit_code=$?
}

P="$TEST_TMP/payloads"
mkdir -p "$P"
printf '%s\n' '{"session_id":"s1","tool_name":"mcp__fleet__send","tool_input":{"content":"幫我看一下這個 diff"}}' >"$P/01-plain-zh"
printf '%s\n' '{"session_id":"s1","tool_name":"mcp__fleet__send","tool_input":{"content":"操作員說「好」"}}' >"$P/02-zh-quote"
printf '%s\n' '{"session_id":"s1","tool_name":"mcp__fleet__send","tool_input":{"content":"Operator said it is fine"}}' >"$P/03-en-quote"
printf '%s\n' '{"session_id":"s1","tool_name":"mcp__fleet__send","tool_input":{"content":"\u64cd\u4f5c\u5458\u8bf4\u597d"}}' >"$P/04-escaped"
printf '%s\n' '{"session_id":"s1","tool_name":"mcp__fleet__send","tool_input":{"content":"operator 值班中"}}' >"$P/05-operator-plain"
printf '%s\n' '{"session_id":"s1","tool_name":"mcp__fleet__send","tool_input":{"content":"OPERATOR told me to wait"}}' >"$P/06-operator-upper"
printf '%s\n' '{"session_id":"s1","tool_name":"mcp__fleet__send","tool_input":{"content":"操作員說「好」 01MA6CR59EE13MR5XBR6A7CWF4"}}' >"$P/07-zh-with-source"
printf '%s' '{"session_id":"s1","tool_name":"mcp__fleet__send","tool_input":{"task":"操作員表示要等 canary"}}' >"$P/08-task-nonewline"
: >"$P/09-empty"
printf 'not-json-payload\n' >"$P/10-not-json"
printf '{\n  "tool_name": "mcp__fleet__send",\n  "tool_input": { "content": "操作員說「好」，下一則補來源" }\n}\n' >"$P/11-pretty"
printf '%s\n' '{"session_id":"s1","tool_name":"mcp__fleet__send","tool_input":{"content":"操作員說下次附 d-0123abcd"}}' >"$P/12-with-d-source"

# --- no marker anywhere: no node, exit 0, no output ---
run_stub "$P/01-plain-zh"
assert_eq "$(cat "$NODE_CALLS")" '' 'no marker: node never starts'
assert_eq "$exit_code" '0' 'no marker: exit 0'
assert_eq "$(cat "$TEST_TMP/out")" '' 'no marker: no stdout'
assert_eq "$(cat "$TEST_TMP/err")" '' 'no marker: no stderr'

# --- each marker case reaches node with a byte-exact copy of the payload ---
for t in 02-zh-quote 03-en-quote 04-escaped 08-task-nonewline 11-pretty; do
  run_stub "$P/$t"
  assert_eq "$(cat "$NODE_CALLS")" "--require=$PRELOAD $HOOKJS" "$t: node starts with the original argv"
  assert_eq "$exit_code" '0' "$t: stub exit 0"
  if cmp -s "$P/$t" "$STDIN_SAVED"; then
    __TEST_PASS_COUNT=$(( __TEST_PASS_COUNT + 1 ))
  else
    fail "$t: payload not forwarded byte-exact"
  fi
done

# --- negative control for the stub harness itself: the real node answers the same stdin too ---
run_stub "$P/05-operator-plain"
assert_contains "$(cat "$NODE_CALLS")" 'operator-quote-source-guard.js' 'marker case does reach node'

# --- negative control with the real node: shell vs bare node agree on stdout and exit code ---
i=0
for t in 01-plain-zh 02-zh-quote 03-en-quote 04-escaped 05-operator-plain 06-operator-upper \
         07-zh-with-source 08-task-nonewline 09-empty 10-not-json 11-pretty 12-with-d-source; do
  i=$((i + 1))
  CLAUDE_PLUGIN_ROOT="$REPO_ROOT" sh "$FILTER" <"$P/$t" >"$TEST_TMP/out-shell" 2>"$TEST_TMP/err-shell"
  rc_shell=$?
  CLAUDE_PLUGIN_ROOT="$REPO_ROOT" node --require="$PRELOAD" "$HOOKJS" <"$P/$t" >"$TEST_TMP/out-node" 2>"$TEST_TMP/err-node"
  rc_node=$?
  assert_eq "$rc_shell" "$rc_node" "$t: same exit code through shell and node"
  if cmp -s "$TEST_TMP/out-shell" "$TEST_TMP/out-node"; then
    __TEST_PASS_COUNT=$(( __TEST_PASS_COUNT + 1 ))
  else
    fail "$t: stdout differs (shell vs node)"
  fi
done
assert_eq "$i" '12' 'the whole batch ran'

finalize_test
