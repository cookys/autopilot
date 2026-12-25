#!/usr/bin/env bash
# fleet-hook-run-chain-events.test.sh — the hookq-first chain-events marker
# (單 01MA6CR59EE13MR5XBR6A7CWF4).
#
# When <FLEET_HOOKQ_BIN>.chain-events-v1 exists, hookq writes the post-tool-chain chain's own
# per-member events, so the wrapper must stop pre-empting the chain with node:
#   - the --parallel fold (context-budget / lease-progress-emit) and the observer route fall
#     through to hookq (filter keeps going to node);
#   - a hookq run without a usable verdict (signal, cut, exit 1) falls straight to node — the
#     native `fleet-hook run` stage writes no per-member events and must not run between the two;
#   - without the marker every path keeps its pre-marker shape and hookq is not called at all.
# Also here: the --pre Bash member pre-filter (seat-test-direct-log, session-poll-warn,
# fleet-task-now) — pure-sh argv pruning that must agree with (or be stricter than) the node
# side's PRE_BASH_NEEDS, keeping every member whenever the payload holds a backslash or a quote.
#
# Negative control: a wrapper copy without the `chain_skip_bin=1` assignment turns the
# "hookq crashed" case red (the native stage runs again).
. "$(dirname "$0")/lib.sh"

fail=0
ok() { printf 'ok - %s\n' "$*"; __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)); }
no() { printf 'not ok - %s\n' "$*" >&2; fail=$((fail + 1)); fail "$*"; }

export HOME="$TEST_TMP/home"
mkdir -p "$HOME"
unset FLEET_HOOK_OFF FLEET_HOOK_BIN FLEET_HOOK_NODE AUTOPILOT_HOOKQ
unset AUTOPILOT_PRE_PREFILTER AUTOPILOT_HOOK_FOLD AUTOPILOT_SH_EARLY_EXIT
export AUTOPILOT_GUARD_STATS=off TEST_TMP
# This suite exercises the event-switched routes themselves: events must be ON (lib.sh defaults off).
export AUTOPILOT_GATE_EVENTS=on

WRAP_SRC="${FLEET_HOOK_RUN_UNDER_TEST:-$REPO_ROOT/hooks/fleet-hook-run.sh}"

# --- fixture plugin root: the wrapper beside the real chain matcher lib and the gate registry ---
FX="$TEST_TMP/fx-plugin"
mkdir -p "$FX/hooks/_shared"
cp "$WRAP_SRC" "$FX/hooks/fleet-hook-run.sh"
for f in opt-in-manifest.json gates-nongate.txt post-tool-chain-lib.js; do
  cp "$REPO_ROOT/hooks/$f" "$FX/hooks/$f"
done
for f in gate-registry.js gate-preload.js opt-in.js; do
  cp "$REPO_ROOT/hooks/_shared/$f" "$FX/hooks/_shared/$f"
done

# Chain recorder: every node-side chain run appends its argv and hands on the stdin bytes it saw.
cat >"$FX/hooks/post-tool-chain.js" <<'EOF'
require('fs').appendFileSync(process.env.TEST_TMP + '/chain.argv', JSON.stringify(process.argv.slice(2)) + '\n');
const chunks = [];
process.stdin.on('data', (c) => chunks.push(c));
process.stdin.on('end', () => require('fs').writeFileSync(process.env.TEST_TMP + '/chain.stdin', Buffer.concat(chunks)));
EOF

# Registry fixtures: intent-capture is an observer, depth0-delegate-gate is disabled (filter route).
FX2="$TEST_TMP/fx2-plugin"
cp -R "$FX" "$FX2"
{
  printf 'id\towner_repo\tincident\tadded_at\texpires\tenabled\thard_exempt\trepo\tkind\tsource\n'
  printf 'depth0-delegate-gate\tautopilot\t\t2026-12-19\t2027-01-02\t0\t0\tautopilot\thook\thooks/depth0-delegate-gate.js\n'
} >"$FX2/hooks/gates-registry.tsv"
printf 'intent-capture\n' >"$FX2/hooks/gates-nongate.txt"

# Marker node stub on PATH: every `node ...` logs its arguments, then the real node runs.
REAL_NODE="$(command -v node)"
mkdir -p "$TEST_TMP/bin"
cat >"$TEST_TMP/bin/node" <<'EOF'
#!/bin/sh
printf '%s\n' "$*" >>"$TEST_TMP/node.calls"
exec "$(cat "$TEST_TMP/real-node")" "$@"
EOF
chmod +x "$TEST_TMP/bin/node"
printf '%s' "$REAL_NODE" >"$TEST_TMP/real-node"

# --- stubs: hookq (marker-capable, records FLEET_HOOK_NODE), native fleet-hook (must stay
# silent whenever the chain-events route says so) ---
cat >"$TEST_TMP/hookq-stub" <<'EOF'
#!/bin/sh
printf 'x\n' >>"$TEST_TMP/hookq.calls"
printf '%s\n' "$*" >"$TEST_TMP/hookq.args"
printf '%s\n' "${FLEET_HOOK_NODE-__unset__}" >"$TEST_TMP/hookq.node"
cat >"$TEST_TMP/hookq.stdin"
case "${HQ_MODE-}" in
  crash) kill -SEGV $$ ;;
  hang) sleep 30 ;;
esac
printf 'hq-out\n'
printf 'fleet-hook-ok v1 %s %s\n' "$1" "${HQ_DECISION:-allow}" >&2
exit "${HQ_STATUS:-0}"
EOF
chmod +x "$TEST_TMP/hookq-stub"

cat >"$TEST_TMP/fleet-bin-stub" <<'EOF'
#!/bin/sh
printf 'x\n' >>"$TEST_TMP/fleetbin.calls"
cat >"$TEST_TMP/fleetbin.stdin"
printf 'bin-out\n'
exit 0
EOF
chmod +x "$TEST_TMP/fleet-bin-stub"

PARALLEL_ARGS="post-tool-chain --parallel intent-capture audit-log context-budget lease-progress-emit"
POST_PAYLOAD='{"hook_event_name":"PostToolUse","tool_name":"Bash","session_id":"t","tool_input":{"stdout":"x"}}'
PRE_PAYLOAD_WITH() { # <command-json-escaped>: PreToolUse Bash payload carrying the command
  printf '{"hook_event_name":"PreToolUse","tool_name":"Bash","session_id":"t","tool_input":{"command":"%s"}}' "$1"
}

chain_calls() { # node invocations that ran the chain (gate-registry/event spawns do not count)
  if [ -f "$TEST_TMP/node.calls" ]; then grep -c 'post-tool-chain.js' "$TEST_TMP/node.calls" | tr -d ' '; else echo 0; fi
}

WRAP_TO_RUN="$FX/hooks/fleet-hook-run.sh"
EXTRA_ENV=
HQ_MODE=
HQ_STATUS=
run_wrap() { # [EXTRA_ENV="VAR=val ..."] <plugin-root> <marker:0|1> -- hook args...; payload on stdin
  local plugroot=$1 marker=$2; shift 2
  rm -f "$TEST_TMP/node.calls" "$TEST_TMP/chain.argv" "$TEST_TMP/chain.stdin" \
        "$TEST_TMP/hookq.calls" "$TEST_TMP/hookq.args" "$TEST_TMP/hookq.stdin" "$TEST_TMP/hookq.node" \
        "$TEST_TMP/fleetbin.calls" "$TEST_TMP/fleetbin.stdin" "$TEST_TMP/wrap.out" "$TEST_TMP/wrap.err"
  if [ "$marker" = 1 ]; then : >"$TEST_TMP/hookq-stub.chain-events-v1"; else rm -f "$TEST_TMP/hookq-stub.chain-events-v1"; fi
  env $EXTRA_ENV \
      PATH="$TEST_TMP/bin:$PATH" \
      CLAUDE_PLUGIN_ROOT="$plugroot" \
      FLEET_HOOKQ_BIN="$TEST_TMP/hookq-stub" FLEET_HOOK_BIN="$TEST_TMP/fleet-bin-stub" \
      TEST_TMP="$TEST_TMP" HQ_MODE="$HQ_MODE" HQ_STATUS="$HQ_STATUS" \
      timeout 20 sh "$WRAP_TO_RUN" "$@" \
      >"$TEST_TMP/wrap.out" 2>"$TEST_TMP/wrap.err"
  WRAP_STATUS=$?
}

# --- 1. no marker: both pre-node routes keep the node pre-emption and hookq is never asked ---
printf '%s' "$POST_PAYLOAD" >"$TEST_TMP/payload-parallel"
run_wrap "$FX" 0 $PARALLEL_ARGS <"$TEST_TMP/payload-parallel"
if [ "$WRAP_STATUS" -eq 0 ] && [ "$(chain_calls)" -ge 1 ] && [ ! -e "$TEST_TMP/hookq.calls" ] &&
   grep -q 'context-budget' "$TEST_TMP/chain.argv" 2>/dev/null; then
  ok "no marker: --parallel fold still runs node, hookq not called"
else
  no "no marker: --parallel fold still runs node, hookq not called [status=$WRAP_STATUS chain=$(chain_calls) hookq=$([ -e "$TEST_TMP/hookq.calls" ] && wc -l <"$TEST_TMP/hookq.calls" || echo 0)]"
fi

printf '%s' "$POST_PAYLOAD" >"$TEST_TMP/payload-observer"
run_wrap "$FX2" 0 post-tool-chain --parallel intent-capture <"$TEST_TMP/payload-observer"
if [ "$WRAP_STATUS" -eq 0 ] && [ "$(chain_calls)" -ge 1 ] && [ ! -e "$TEST_TMP/hookq.calls" ]; then
  ok "no marker: observer with events on still runs node, hookq not called"
else
  no "no marker: observer with events on still runs node, hookq not called [status=$WRAP_STATUS chain=$(chain_calls)]"
fi

# --- 2. marker + hookq answers 0 with a marker line: node never runs, output passes through ---
run_wrap "$FX" 1 $PARALLEL_ARGS <"$TEST_TMP/payload-parallel"
if [ "$WRAP_STATUS" -eq 0 ] && [ "$(chain_calls)" -eq 0 ] &&
   [ "$(cat "$TEST_TMP/wrap.out")" = "hq-out" ] && [ ! -s "$TEST_TMP/wrap.err" ] &&
   [ ! -e "$TEST_TMP/fleetbin.calls" ] &&
   grep -q 'context-budget' "$TEST_TMP/hookq.args" 2>/dev/null; then
  ok "marker: hookq answers the --parallel fold, node and fleet-hook not run"
else
  no "marker: hookq answers the --parallel fold, node and fleet-hook not run [status=$WRAP_STATUS chain=$(chain_calls) out=$(cat "$TEST_TMP/wrap.out" 2>/dev/null)]"
fi

run_wrap "$FX2" 1 post-tool-chain --parallel intent-capture <"$TEST_TMP/payload-observer"
if [ "$WRAP_STATUS" -eq 0 ] && [ "$(chain_calls)" -eq 0 ] && [ ! -e "$TEST_TMP/fleetbin.calls" ]; then
  ok "marker: observer falls through to hookq, node not run"
else
  no "marker: observer falls through to hookq, node not run [status=$WRAP_STATUS chain=$(chain_calls)]"
fi

# --- 3. marker + hookq blocks (2): exit code and message pass through ---
HQ_MODE= HQ_STATUS=2 run_wrap "$FX" 1 $PARALLEL_ARGS <"$TEST_TMP/payload-parallel"
if [ "$WRAP_STATUS" -eq 2 ] && [ "$(cat "$TEST_TMP/wrap.out")" = "hq-out" ] &&
   [ "$(chain_calls)" -eq 0 ]; then
  ok "marker: hookq block verdict passes through with exit 2"
else
  no "marker: hookq block verdict passes through with exit 2 [status=$WRAP_STATUS chain=$(chain_calls)]"
fi

# --- 4. marker + filter route: node keeps the member-aware runner even with the marker ---
printf '%s' '{"hook_event_name":"PreToolUse","tool_name":"Read","session_id":"t","tool_input":{}}' >"$TEST_TMP/payload-filter"
HQ_MODE= HQ_STATUS= run_wrap "$FX2" 1 post-tool-chain --pre depth0-delegate-gate <"$TEST_TMP/payload-filter"
if [ "$WRAP_STATUS" -eq 0 ] && [ "$(chain_calls)" -ge 1 ] && [ ! -e "$TEST_TMP/hookq.calls" ]; then
  ok "marker: filter still goes to node"
else
  no "marker: filter still goes to node [status=$WRAP_STATUS chain=$(chain_calls)]"
fi

# --- 5. marker + hookq without a usable verdict: straight to node, never the native stage ---
for mode in crash hang exit1; do
  case $mode in
    crash) HQ_MODE=crash HQ_STATUS=0 ;;
    hang) HQ_MODE=hang HQ_STATUS=0 ;;
    exit1) HQ_MODE= HQ_STATUS=1 ;;
  esac
  run_wrap "$FX" 1 $PARALLEL_ARGS <"$TEST_TMP/payload-parallel"
  if [ "$WRAP_STATUS" -eq 0 ] && [ "$(chain_calls)" -eq 1 ] &&
     cmp -s "$TEST_TMP/payload-parallel" "$TEST_TMP/chain.stdin" &&
     [ ! -e "$TEST_TMP/fleetbin.calls" ]; then
    ok "marker: hookq $mode without a verdict falls straight to node with the full input"
  else
    no "marker: hookq $mode without a verdict falls straight to node with the full input [status=$WRAP_STATUS chain=$(chain_calls) bin=$([ -e "$TEST_TMP/fleetbin.calls" ] && echo yes || echo no) stdin=$(cmp -s "$TEST_TMP/payload-parallel" "$TEST_TMP/chain.stdin" 2>/dev/null && echo same || echo diff)]"
  fi
done

# --- 6. --pre Bash pre-filter: members whose words cannot be in the payload are dropped ---
PRE_ARGS="post-tool-chain --pre seat-test-direct-log session-poll-warn fleet-task-now cn-cli-outbound-guard"
pre_case() { # <label> <command-json> <expected argv grep> [extra env]
  local label=$1 cmdjson=$2 want=$3 extra=${4:-}
  PRE_PAYLOAD_WITH "$cmdjson" >"$TEST_TMP/payload-pre"
  # marker=0 + hookq exit 1: the pre-filter is chain-events independent, and the chain reaches
  # node through the classic fallback (hookq no verdict, bin stub answers without a marker line).
  EXTRA_ENV="$extra" HQ_MODE= HQ_STATUS=1 run_wrap "$FX" 0 $PRE_ARGS <"$TEST_TMP/payload-pre"
  if [ "$WRAP_STATUS" -eq 0 ] && [ "$(chain_calls)" -eq 1 ] &&
     grep -q "$want" "$TEST_TMP/chain.argv" 2>/dev/null; then
    ok "pre-filter: $label"
  else
    no "pre-filter: $label [status=$WRAP_STATUS chain=$(chain_calls) argv=$(head -c 220 "$TEST_TMP/chain.argv" 2>/dev/null)]"
  fi
}

pre_case "git status drops all three prefilter members (only cn-cli-outbound-guard runs)" \
  'git status' '"--pre","cn-cli-outbound-guard"'
pre_case "npm test keeps seat-test-direct-log first" \
  'npm test' '"--pre","seat-test-direct-log","cn-cli-outbound-guard"'
pre_case "while/sleep keeps session-poll-warn" \
  'while true; do sleep 1; done' '"session-poll-warn","cn-cli-outbound-guard"'
pre_case "fleet task show keeps fleet-task-now" \
  'fleet task show X' '"fleet-task-now","cn-cli-outbound-guard"'
pre_case 'quote-escaped command (n""pm) keeps every member' \
  'n\"\"pm test' '"seat-test-direct-log","session-poll-warn","fleet-task-now","cn-cli-outbound-guard"'
pre_case 'backslash-escaped command (sl\eep) keeps every member' \
  'sl\\eep' '"seat-test-direct-log","session-poll-warn","fleet-task-now","cn-cli-outbound-guard"'
pre_case "single-quoted command keeps every member" \
  "n''pm test" '"seat-test-direct-log","session-poll-warn","fleet-task-now","cn-cli-outbound-guard"'
pre_case "AUTOPILOT_PRE_PREFILTER=0 keeps every member" \
  'git status' '"seat-test-direct-log","session-poll-warn","fleet-task-now","cn-cli-outbound-guard"' \
  "AUTOPILOT_PRE_PREFILTER=0"

# 6b. every member dropped -> the wrapper exits 0 without node; the rollback switch restores node.
printf '%s' "$(PRE_PAYLOAD_WITH 'git status')" >"$TEST_TMP/payload-pre"
EXTRA_ENV= HQ_MODE= HQ_STATUS=1 run_wrap "$FX" 0 post-tool-chain --pre seat-test-direct-log session-poll-warn fleet-task-now <"$TEST_TMP/payload-pre"
if [ "$WRAP_STATUS" -eq 0 ] && [ "$(chain_calls)" -eq 0 ] && [ ! -e "$TEST_TMP/hookq.calls" ]; then
  ok "pre-filter: empty member list exits 0 without node"
else
  no "pre-filter: empty member list exits 0 without node [status=$WRAP_STATUS chain=$(chain_calls) hookq=$([ -e "$TEST_TMP/hookq.calls" ] && echo yes || echo no)]"
fi
EXTRA_ENV="AUTOPILOT_PRE_PREFILTER=0" HQ_MODE= HQ_STATUS=1 run_wrap "$FX" 0 post-tool-chain --pre seat-test-direct-log session-poll-warn fleet-task-now <"$TEST_TMP/payload-pre"
if [ "$WRAP_STATUS" -eq 0 ] && [ "$(chain_calls)" -eq 1 ]; then
  ok "pre-filter: AUTOPILOT_PRE_PREFILTER=0 keeps the chain running"
else
  no "pre-filter: AUTOPILOT_PRE_PREFILTER=0 keeps the chain running [status=$WRAP_STATUS chain=$(chain_calls)]"
fi

# --- 7. FLEET_HOOK_NODE: the pin list reaches hookq; caller presets stay in front ---
EXTRA_ENV= HQ_MODE= HQ_STATUS= run_wrap "$FX" 1 $PARALLEL_ARGS <"$TEST_TMP/payload-parallel"
if [ "$(cat "$TEST_TMP/hookq.node")" = 'depth0-delegate-gate,claude-home-read-guard' ]; then
  ok "FLEET_HOOK_NODE: hookq receives the two-entry pin list"
else
  no "FLEET_HOOK_NODE: hookq receives the two-entry pin list (got $(cat "$TEST_TMP/hookq.node"))"
fi
EXTRA_ENV="FLEET_HOOK_NODE=foo" HQ_MODE= HQ_STATUS= run_wrap "$FX" 1 $PARALLEL_ARGS <"$TEST_TMP/payload-parallel"
pin_got="$(cat "$TEST_TMP/hookq.node")"
if [ "$pin_got" = 'foo,depth0-delegate-gate,claude-home-read-guard' ]; then
  ok "FLEET_HOOK_NODE: a caller preset stays in front of the pin list"
else
  no "FLEET_HOOK_NODE: a caller preset stays in front of the pin list (got $pin_got)"
fi
EXTRA_ENV="FLEET_HOOK_NODE=all" HQ_MODE= HQ_STATUS= run_wrap "$FX" 1 $PARALLEL_ARGS <"$TEST_TMP/payload-parallel"
if [ "$(cat "$TEST_TMP/hookq.node")" = 'all' ]; then
  ok "FLEET_HOOK_NODE: all stays untouched"
else
  no "FLEET_HOOK_NODE: all stays untouched (got $(cat "$TEST_TMP/hookq.node"))"
fi

# --- 8. negative control: without `chain_skip_bin=1` the hookq-crash case goes red ---
sed_mutant "$FX/hooks/fleet-hook-run.sh" "$FX/hooks/fleet-hook-run-mutant" 's/^  chain_skip_bin=1$/  :/'
WRAP_TO_RUN="$FX/hooks/fleet-hook-run-mutant"
HQ_MODE=crash HQ_STATUS= run_wrap "$FX" 1 $PARALLEL_ARGS <"$TEST_TMP/payload-parallel"
if [ "$WRAP_STATUS" -eq 0 ] && [ "$(chain_calls)" -eq 1 ] && [ -e "$TEST_TMP/fleetbin.calls" ]; then
  ok "negative control: the mutant without chain_skip_bin runs the native stage (case turns red)"
else
  no "negative control: the mutant without chain_skip_bin runs the native stage (case turns red) [status=$WRAP_STATUS chain=$(chain_calls) bin=$([ -e "$TEST_TMP/fleetbin.calls" ] && echo yes || echo no)]"
fi

finalize_test
</arg_value> sea_mark_unused