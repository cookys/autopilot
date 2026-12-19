#!/usr/bin/env bash
# fleet-send-guard-early-exit.test.sh — hookcpu3: pure-sh early exit for fleet-send-work-order-guard in
# fleet-hook-run.sh. It may skip node ONLY for a mcp__fleet__send / task_comment payload that cannot be denied.
# Negative controls: a work-order send, a ~/.claude path, a reply, a dispatch and a \u escape must still reach node
# (and the real guard must deny the first two); AUTOPILOT_SH_EARLY_EXIT=0 keeps every call on node.
. "$(dirname "$0")/lib.sh"
fail=0
ok() { printf 'ok - %s\n' "$*"; __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)); }
no() { printf 'not ok - %s\n' "$*" >&2; fail=$((fail + 1)); fail "$*"; }
export HOME="$TEST_TMP/home"; mkdir -p "$HOME" "$TEST_TMP/bin"
unset FLEET_HOOK_OFF FLEET_HOOK_BIN FLEET_HOOK_NODE AUTOPILOT_HOOKQ
export AUTOPILOT_GUARD_STATS=off TEST_TMP
WRAP="$REPO_ROOT/hooks/fleet-hook-run.sh"
printf '%s' "$(command -v node)" >"$TEST_TMP/real-node"
printf '#!/bin/sh\nprintf "%%s\\n" "$*" >>"$TEST_TMP/node.calls"\nexec "$(cat "$TEST_TMP/real-node")" "$@"\n' >"$TEST_TMP/bin/node"
chmod +x "$TEST_TMP/bin/node"
run_wrap() { # <json> ; sets NODES, OUT
  rm -f "$TEST_TMP/node.calls"
  OUT=$(printf '%s' "$1" | env PATH="$TEST_TMP/bin:$PATH" FLEET_HOOK_BIN=/nonexistent FLEET_HOOKQ_BIN=/nonexistent \
    CLAUDE_PLUGIN_ROOT="$REPO_ROOT" ${ROLLBACK:+AUTOPILOT_SH_EARLY_EXIT=0} timeout 20 sh "$WRAP" fleet-send-work-order-guard 2>/dev/null)
  NODES=0; [ -f "$TEST_TMP/node.calls" ] && NODES=$(wc -l <"$TEST_TMP/node.calls" | tr -d ' ')
}
mk() { printf '{"hook_event_name":"PreToolUse","tool_name":"%s","tool_input":%s}' "$1" "$2"; }
ROLLBACK=

# pass cases: skip node, no output
run_wrap "$(mk mcp__fleet__send '{"to":"a/b","content":"fyi: merged abc, nothing to do","fyi":true}')"
[ "$NODES" = 0 ] && [ -z "$OUT" ] && ok "plain send skips node" || no "plain send skips node [nodes=$NODES]"
run_wrap "$(mk mcp__fleet__task_comment '{"task_id":"X","text":"merged ok"}')"
[ "$NODES" = 0 ] && [ -z "$OUT" ] && ok "plain task_comment skips node" || no "plain task_comment skips node [nodes=$NODES]"
# negative control: rollback switch
ROLLBACK=1 run_wrap "$(mk mcp__fleet__send '{"to":"a/b","content":"fyi: merged abc","fyi":true}')"; ROLLBACK=
[ "$NODES" -ge 1 ] && ok "rollback switch keeps node path" || no "rollback switch keeps node path"

# must reach node
for c in \
  "$(mk mcp__fleet__send '{"to":"a/b","content":"請跑 tests"}')" \
  "$(mk mcp__fleet__send '{"to":"a/b","content":"Please RUN it"}')" \
  "$(mk mcp__fleet__send '{"to":"a/b","content":"read ~/.claude/x"}')" \
  "$(mk mcp__fleet__task_comment '{"task_id":"X","text":"see ~/.claude/x"}')" \
  "$(mk mcp__fleet__reply '{"message_id":"m","content":"ok"}')" \
  "$(mk mcp__fleet__dispatch '{"to":"a/b","task":"x"}')" \
  "$(mk mcp__fleet__send '{"to":"a/b","content":"\u8acb\u505a"}')" \
  "$(mk mcp__fleet__send '{"to":"a/b","content":"read ~/.Claude/x"}')" \
  "$(mk mcp__fleet__task_comment '{"task_id":"X","text":"see ~/.CLAUDE/x"}')" \
  "$(mk mcp__fleet__task_comment '{"task_id":"X","text":"Courier lane"}')" \
  "$(mk mcp__fleet__send '{"to":"a/b","content":"COURIER ok"}')" ; do
  run_wrap "$c"
  [ "$NODES" -ge 1 ] && ok "reaches node: ${c:0:90}" || no "reaches node: ${c:0:90}"
done
# real guard still denies through the wrapper
run_wrap "$(mk mcp__fleet__send '{"to":"a/b","content":"請做這件事，回報結果"}')"
case $OUT in *'"deny"'*) ok "work-order send denied through wrapper";; *) no "work-order send denied through wrapper [$OUT]";; esac
run_wrap "$(mk mcp__fleet__send '{"to":"a/b","content":"read ~/.claude/settings.json"}')"
case $OUT in *'"deny"'*) ok "claude-path send denied through wrapper";; *) no "claude-path send denied through wrapper [$OUT]";; esac

# drift: every WORK_ORDER_PHRASE must reach node (stems cover the guard's list)
node -e 'for (const p of require(process.argv[1]).WORK_ORDER_PHRASES) console.log(p)' "$REPO_ROOT/hooks/fleet-send-work-order-guard.js" >"$TEST_TMP/phrases"
[ -s "$TEST_TMP/phrases" ] && ok "phrase list generated" || no "phrase list empty or node failed"
while IFS= read -r p; do
  run_wrap "$(mk mcp__fleet__send "{\"to\":\"a/b\",\"content\":\"x $p y\"}")"
  [ "$NODES" -ge 1 ] && ok "phrase '$p' reaches node" || no "phrase '$p' is not covered by the sh stems"
done <"$TEST_TMP/phrases"
[ "$fail" = 0 ]
