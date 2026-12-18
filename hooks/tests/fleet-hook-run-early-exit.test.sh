#!/usr/bin/env bash
# fleet-hook-run-early-exit.test.sh — S5a: the pure-sh early-exit layer in fleet-hook-run.sh for the
# post-tool-chain registrations (--pre / --parallel).
#
# The layer may exit 0 (skip node) ONLY when it can prove no chain member would act on this call:
# a PreToolUse payload whose tool_name matches no member matcher. Any doubt (unreadable payload,
# unreadable spec, a matcher the sh side cannot decide with confidence — anything containing `.`)
# falls through to node: one extra node startup beats a missed guard.
#
# Mechanism cases run against a controlled fixture plugin root: the real spec carries `.*` members
# that match every tool, so against the real lib the early exit is inert by design (the drift
# cross-check at the bottom proves that refusal holds). Each mechanism case shows its negative
# control too: with AUTOPILOT_SH_EARLY_EXIT=0 (the rollback switch) the wrapper must keep the
# pre-S5 shape — every call goes to node.
. "$(dirname "$0")/lib.sh"

fail=0
ok() { printf 'ok - %s\n' "$*"; __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)); }
no() { printf 'not ok - %s\n' "$*" >&2; fail=$((fail + 1)); fail "$*"; }

export HOME="$TEST_TMP/home"
mkdir -p "$HOME"
unset FLEET_HOOK_OFF FLEET_HOOK_BIN FLEET_HOOK_NODE AUTOPILOT_HOOKQ
export AUTOPILOT_GUARD_STATS=off TEST_TMP

WRAP="${FLEET_HOOK_RUN_UNDER_TEST:-$REPO_ROOT/hooks/fleet-hook-run.sh}"
PAYLOAD="$TEST_TMP/payload"
ROLLBACK=

# --- fixture plugin root: a tiny spec with NO `.` in any PRE matcher, so the early exit can fire ---
FX="$TEST_TMP/fx-plugin"
mkdir -p "$FX/hooks"
cat >"$FX/hooks/post-tool-chain-lib.js" <<'EOF'
// Fixture spec for the early-exit mechanism tests: PRE matchers are literal / `|` alternations of
// literals (no regex metacharacters), so the sh side can decide membership with plain globbing.
// PARALLEL_SPEC keeps one `.*` member on purpose (case 3: the refusal rule).
const PARALLEL_SPEC = {
  'intent-capture': { matcher: '.*', timeoutMs: 60000, args: [] },
  'audit-log': { matcher: 'Bash|Write', timeoutMs: 60000, args: [] },
  'log-error': { matcher: 'mcp__fleet__task_accept', timeoutMs: 60000, args: [] }
};
const PRE_SPEC = {
  'foreman-guard': { matcher: 'Bash|Monitor', timeoutMs: 5000, args: [] },
  'depth0-delegate-gate': { matcher: 'Read|Grep', timeoutMs: 60000, args: [] }
};
module.exports = { PARALLEL_SPEC, PRE_SPEC };
EOF
# Fixture chain executor: records argv, echoes the stdin bytes it received (for the replay check).
cat >"$FX/hooks/post-tool-chain.js" <<'EOF'
require('fs').appendFileSync(process.env.TEST_TMP + '/chain.argv', JSON.stringify(process.argv.slice(2)) + '\n');
const chunks = [];
process.stdin.on('data', (c) => chunks.push(c));
process.stdin.on('end', () => require('fs').writeFileSync(process.env.TEST_TMP + '/chain.stdin', Buffer.concat(chunks)));
EOF
# Marker node stub on PATH: every `node ...` the wrapper execs appends one line, then runs the real node.
REAL_NODE="$(command -v node)"
mkdir -p "$TEST_TMP/bin"
cat >"$TEST_TMP/bin/node" <<'EOF'
#!/bin/sh
printf '%s\n' "$*" >>"$TEST_TMP/node.calls"
exec "$(cat "$TEST_TMP/real-node")" "$@"
EOF
chmod +x "$TEST_TMP/bin/node"
printf '%s' "$REAL_NODE" >"$TEST_TMP/real-node"

# run_wrap <plugin-root> <argv...> — runs the wrapper under $WRAP with $PAYLOAD on stdin.
# Sets WRAP_STATUS; node spawns land in $TEST_TMP/node.calls (counted by node_calls).
# ROLLBACK=1 exports AUTOPILOT_SH_EARLY_EXIT=0 for this run only (the negative-control switch).
run_wrap() {
  local plugroot=$1; shift
  rm -f "$TEST_TMP/node.calls" "$TEST_TMP/chain.argv" "$TEST_TMP/chain.stdin"
  env PATH="$TEST_TMP/bin:$PATH" \
      FLEET_HOOK_BIN="$TEST_TMP/no-such-bin" FLEET_HOOKQ_BIN="$TEST_TMP/no-such-hookq" \
      CLAUDE_PLUGIN_ROOT="$plugroot" \
      ${ROLLBACK:+AUTOPILOT_SH_EARLY_EXIT=0} \
      timeout 10 sh "$WRAP" "$@" <"$PAYLOAD" \
      >"$TEST_TMP/wrap.out" 2>"$TEST_TMP/wrap.err"
  WRAP_STATUS=$?
}
node_calls() { if [ -f "$TEST_TMP/node.calls" ]; then wc -l <"$TEST_TMP/node.calls" | tr -d ' '; else echo 0; fi; }
payload_json() { printf '{"hook_event_name":"%s","tool_name":"%s","session_id":"t","cwd":"%s","tool_input":{}}' "$1" "$2" "$TEST_TMP" >"$PAYLOAD"; }

# 1. Read tool, --pre, fixture spec (Read matches depth0-delegate-gate) -> node runs, chain executes.
payload_json PreToolUse Read
run_wrap "$FX" post-tool-chain --pre foreman-guard depth0-delegate-gate
if [ "$WRAP_STATUS" -eq 0 ] && [ "$(node_calls)" -ge 1 ] && [ -f "$TEST_TMP/chain.argv" ]; then
  ok "case1: matching tool (Read) reaches node through the wrapper"
else
  no "case1: matching tool (Read) reaches node through the wrapper [status=$WRAP_STATUS node=$(node_calls)]"
fi
# negative control: the rollback switch keeps the same call on the node path
ROLLBACK=1 run_wrap "$FX" post-tool-chain --pre foreman-guard depth0-delegate-gate
ROLLBACK=
if [ "$WRAP_STATUS" -eq 0 ] && [ "$(node_calls)" -ge 1 ]; then
  ok "case1-nc: AUTOPILOT_SH_EARLY_EXIT=0 keeps the node path (pre-S5 shape)"
else
  no "case1-nc: AUTOPILOT_SH_EARLY_EXIT=0 keeps the node path [status=$WRAP_STATUS node=$(node_calls)]"
fi

# 2. Bash tool, --pre, fixture spec (Bash matches foreman-guard) -> node runs.
payload_json PreToolUse Bash
run_wrap "$FX" post-tool-chain --pre foreman-guard depth0-delegate-gate
if [ "$WRAP_STATUS" -eq 0 ] && [ "$(node_calls)" -ge 1 ] && [ -f "$TEST_TMP/chain.argv" ]; then
  ok "case2: matching tool (Bash) reaches node through the wrapper"
else
  no "case2: matching tool (Bash) reaches node through the wrapper [status=$WRAP_STATUS node=$(node_calls)]"
fi

# 3. --parallel whose fixture spec carries a `.*` member: the early exit must REFUSE for every tool
#    (sh globbing cannot decide a regex `.`), so node always runs.
payload_json PreToolUse Read
run_wrap "$FX" post-tool-chain --parallel intent-capture audit-log log-error
if [ "$WRAP_STATUS" -eq 0 ] && [ "$(node_calls)" -ge 1 ]; then
  ok "case3: a .* member in the spec refuses the early exit (Read/--parallel)"
else
  no "case3: a .* member in the spec refuses the early exit (Read/--parallel) [status=$WRAP_STATUS node=$(node_calls)]"
fi
# and the same refusal for a tool that matches nothing in the fixture PARALLEL_SPEC (Edit)
payload_json PreToolUse Edit
run_wrap "$FX" post-tool-chain --parallel intent-capture audit-log log-error
if [ "$WRAP_STATUS" -eq 0 ] && [ "$(node_calls)" -ge 1 ]; then
  ok "case3b: .* refusal holds for a non-matching tool too (Edit/--parallel)"
else
  no "case3b: .* refusal holds for a non-matching tool too (Edit/--parallel) [status=$WRAP_STATUS node=$(node_calls)]"
fi

# 4. bad JSON stdin -> no parseable tool_name -> fall through to node, and the payload must be
#    replayed byte-for-byte to the chain (the early-exit read consumed stdin).
printf 'not json at all' >"$PAYLOAD"
run_wrap "$FX" post-tool-chain --pre foreman-guard depth0-delegate-gate
if [ "$WRAP_STATUS" -eq 0 ] && [ "$(node_calls)" -ge 1 ] && cmp -s "$PAYLOAD" "$TEST_TMP/chain.stdin"; then
  ok "case4: unparseable payload falls through and stdin replays byte-for-byte"
else
  no "case4: unparseable payload falls through and stdin replays byte-for-byte [status=$WRAP_STATUS node=$(node_calls) replay=$(cmp -s "$PAYLOAD" "$TEST_TMP/chain.stdin" 2>/dev/null && echo same || echo diff)]"
fi

# 5. A tool no fixture PRE member matches (Edit vs Bash|Monitor, Read|Grep): the early exit fires —
#    node must NOT run and the wrapper exits 0.
payload_json PreToolUse Edit
run_wrap "$FX" post-tool-chain --pre foreman-guard depth0-delegate-gate
if [ "$WRAP_STATUS" -eq 0 ] && [ "$(node_calls)" -eq 0 ]; then
  ok "case5: unmatched tool (Edit) early-exits without spawning node"
else
  no "case5: unmatched tool (Edit) early-exits without spawning node [status=$WRAP_STATUS node=$(node_calls)]"
fi
# negative control: with the rollback switch the same payload goes to node again
ROLLBACK=1 run_wrap "$FX" post-tool-chain --pre foreman-guard depth0-delegate-gate
ROLLBACK=
if [ "$WRAP_STATUS" -eq 0 ] && [ "$(node_calls)" -ge 1 ]; then
  ok "case5-nc: AUTOPILOT_SH_EARLY_EXIT=0 restores the node path for the same payload"
else
  no "case5-nc: AUTOPILOT_SH_EARLY_EXIT=0 restores the node path for the same payload [status=$WRAP_STATUS node=$(node_calls)]"
fi

# 6. A non-PreToolUse event never early-exits (the --pre members also act on other events).
printf '{"hook_event_name":"PostToolUse","tool_name":"Edit","session_id":"t","cwd":"%s","tool_input":{}}' "$TEST_TMP" >"$PAYLOAD"
run_wrap "$FX" post-tool-chain --parallel intent-capture audit-log log-error
if [ "$WRAP_STATUS" -eq 0 ] && [ "$(node_calls)" -ge 1 ]; then
  ok "case6: PostToolUse payload never early-exits"
else
  no "case6: PostToolUse payload never early-exits [status=$WRAP_STATUS node=$(node_calls)]"
fi

# --- drift cross-check against the REAL lib: the sh refusal must hold for the shipped spec ---
# The real PRE_SPEC and PARALLEL_SPEC both carry `.*` members, so the sh side must refuse every
# early exit today: for every probe tool (matched or not, even an empty tool_name) node must run.
# If a future spec drops every `.` matcher the refusal rule stops applying and the sh side starts
# deciding; this case then turns red exactly when the sh decision disagrees with node's selection.
real_lib="$REPO_ROOT/hooks/post-tool-chain-lib.js"
if [ -r "$real_lib" ]; then
  dots=$(node -e '
const { PRE_SPEC, PARALLEL_SPEC } = require(process.argv[1]);
const has = (spec) => Object.values(spec).some((m) => m.matcher.includes("."));
process.stdout.write(has(PRE_SPEC) && has(PARALLEL_SPEC) ? "both" : "no");
' "$real_lib" 2>/dev/null)
  if [ "$dots" = both ]; then
    for tool in Read Bash Edit mcp__fleet__send ''; do
      payload_json PreToolUse "$tool"
      run_wrap "$REPO_ROOT" post-tool-chain --pre foreman-guard depth0-delegate-gate
      if [ "$WRAP_STATUS" -eq 0 ] && [ "$(node_calls)" -ge 1 ]; then
        ok "drift: real spec refuses the early exit (tool=${tool:-<empty>})"
      else
        no "drift: real spec refuses the early exit (tool=${tool:-<empty>}) [status=$WRAP_STATUS node=$(node_calls)]"
      fi
    done
  else
    no "drift: real spec expected to carry a .* member in both specs (found: $dots) — if the spec legitimately dropped every dot matcher, update this cross-check to compare sh vs node selection instead"
  fi
else
  no "drift: real lib unreadable at $real_lib"
fi

finalize_test