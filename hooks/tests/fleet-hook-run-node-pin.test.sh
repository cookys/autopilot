#!/usr/bin/env bash
# fleet-hook-run-node-pin.test.sh — fleet 01M9V94HT5PSXH5PH9X1P428SF: the wrapper merges the three
# pinned guards (decision-recall-guard, depth0-delegate-gate, pm-terminal-call-guard) into
# FLEET_HOOK_NODE before the hookq / fleet-hook stages, so the native binary lets the node twin
# decide them (the native twins are still on the pre-2026-12-21 behaviour and over-block).
#
# A fake fleet-hookq and a fake fleet-hook print the FLEET_HOOK_NODE they received:
#   - unset, empty, or 0 -> exactly the three names;
#   - all or 1 -> untouched;
#   - an existing list (foo-guard) keeps the caller's entry first and gains the three names;
#   - both invocation shapes: the single hook call and the post-tool-chain --pre chain call;
#   - exit code, stdout and stdin still pass through unchanged;
#   - fixed negative control: a sandbox copy of the wrapper without the `export FLEET_HOOK_NODE`
#     line must go red (the stub then does not receive the three names).
# The cases run against a fixture plugin root ($FX): the wrapper under test and the negative-control
# mutant live IN the fixture, next to every file the wrapper references through CLAUDE_PLUGIN_ROOT
# (opt-in manifest and scan, the gate-registry/gate-preload pair, the chain matcher lib, the
# observer list), copied from the repo. With no gates-registry.tsv in the fixture the wrapper's
# gate lookup fails open to "run", so both shapes reach the fake binary deterministically and the
# suite never depends on the live registry's 14-day rows — the registry-isolation case at the
# bottom turns that into an assertion with its own negative control.
. "$(dirname "$0")/lib.sh"

fail=0
ok() { printf 'ok - %s\n' "$*"; __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)); }
no() { printf 'not ok - %s\n' "$*" >&2; fail "$*"; }

export HOME="$TEST_TMP/home"
mkdir -p "$HOME"
unset FLEET_HOOK_OFF FLEET_HOOK_NODE AUTOPILOT_HOOKQ AUTOPILOT_NATIVE_ENFORCE
export FLEET_HOOKQ_BIN="$TEST_TMP/hookq-stub"
export FLEET_HOOK_BIN="$TEST_TMP/fleet-hook-stub"
export AUTOPILOT_GUARD_STATS=off TEST_TMP
export XDG_RUNTIME_DIR="$TEST_TMP/noop-state"
mkdir -p "$XDG_RUNTIME_DIR"
cd "$TEST_TMP" || exit 1

WRAP_SRC="${FLEET_HOOK_RUN_UNDER_TEST:-$REPO_ROOT/hooks/fleet-hook-run.sh}"
PIN=decision-recall-guard,depth0-delegate-gate,pm-terminal-call-guard

# Fixture plugin root: the wrapper under test and the negative-control mutant are copied INTO
# $FX/hooks, with every file the wrapper references through CLAUDE_PLUGIN_ROOT beside them —
# the opt-in manifest and its scan, the gate-registry/gate-preload pair, the chain matcher lib
# and the observer list. Deliberately NO gates-registry.tsv: with none, the wrapper's gate lookup
# fails open to "run" (see file header) and the suite reads nothing from the repo tree at run time.
FX="$TEST_TMP/fx-plugin"
mkdir -p "$FX/hooks/_shared"
cp "$WRAP_SRC" "$FX/hooks/fleet-hook-run.sh"
for f in opt-in-manifest.json gates-nongate.txt post-tool-chain-lib.js; do
  cp "$REPO_ROOT/hooks/$f" "$FX/hooks/$f"
done
for f in gate-registry.js gate-preload.js opt-in.js; do
  cp "$REPO_ROOT/hooks/_shared/$f" "$FX/hooks/_shared/$f"
done
export CLAUDE_PLUGIN_ROOT=$FX
WRAP=$FX/hooks/fleet-hook-run.sh

printf '%s\n' '{"session_id":"t","hook_event_name":"PreToolUse","tool_name":"Bash","tool_input":{"command":"true"},"cwd":"'"$REPO_ROOT"'"}' >"$TEST_TMP/payload.json"

cat >"$TEST_TMP/hookq-stub" <<EOF
#!/bin/sh
# invoked as: <hookq> <name> [args...] — record env, stdin, argv; answer with a valid marker.
cat >"\$PIN_TEST_STDIN"
printf '%s\n' "\${FLEET_HOOK_NODE-__unset__}" >"\$PIN_TEST_NODE"
printf '%s\n' "\$*" >"\$PIN_TEST_ARGS"
printf 'pin-hookq-out\n'
printf 'pin-hookq-err\n' >&2
printf 'fleet-hook-ok v1 %s %s\n' "\$1" "\${PIN_TEST_DECISION:-allow}" >&2
exit "\${PIN_TEST_STATUS:-0}"
EOF
chmod +x "$TEST_TMP/hookq-stub"

cat >"$TEST_TMP/fleet-hook-stub" <<EOF
#!/bin/sh
# invoked as: <fleet-hook> run <name> [args...] — same contract, marker names \$2.
cat >"\$PIN_TEST_STDIN"
printf '%s\n' "\${FLEET_HOOK_NODE-__unset__}" >"\$PIN_TEST_NODE"
printf '%s\n' "\$*" >"\$PIN_TEST_ARGS"
printf 'pin-binary-out\n'
printf 'pin-binary-err\n' >&2
printf 'fleet-hook-ok v1 %s %s\n' "\$2" "\${PIN_TEST_DECISION:-allow}" >&2
exit "\${PIN_TEST_STATUS:-0}"
EOF
chmod +x "$TEST_TMP/fleet-hook-stub"

export PIN_TEST_STDIN="$TEST_TMP/stub.stdin" PIN_TEST_NODE="$TEST_TMP/stub.node" PIN_TEST_ARGS="$TEST_TMP/stub.args"

run_wrapper() { # <mode:hookq|bin> <shape:single|chain> — runs $WRAP, payload on stdin
  if [ "$1" = bin ]; then
    AUTOPILOT_HOOKQ=0
    export AUTOPILOT_HOOKQ
  else
    unset AUTOPILOT_HOOKQ
  fi
  if [ "$2" = chain ]; then
    timeout 30 sh "$WRAP" post-tool-chain --pre opt-in-multiplexer lease-progress-emit pm-intake-c \
      bash-workdir-prefix pm-terminal-call-guard class-close-guard patrol-retire-guard decision-gate-guard \
      decision-recall-guard cn-cli-outbound-guard depth0-delegate-gate claude-home-read-guard lease-reclaim-guard \
      <"$TEST_TMP/payload.json" >"$TEST_TMP/wrap.out" 2>"$TEST_TMP/wrap.err"
  else
    timeout 30 sh "$WRAP" decision-recall-guard \
      <"$TEST_TMP/payload.json" >"$TEST_TMP/wrap.out" 2>"$TEST_TMP/wrap.err"
  fi
  WRAP_STATUS=$?
}

# case_node <label> <mode> <shape> <preset|__unset__> <expected-node-value>
case_node() {
  local label=$1 mode=$2 shape=$3 preset=$4 expected=$5 got
  if [ "$preset" = __unset__ ]; then
    unset FLEET_HOOK_NODE
  else
    FLEET_HOOK_NODE=$preset
    export FLEET_HOOK_NODE
  fi
  run_wrapper "$mode" "$shape"
  got="$(cat "$PIN_TEST_NODE")"
  if [ "$got" = "$expected" ] && [ "$WRAP_STATUS" -eq 0 ]; then
    ok "$label"
  else
    no "$label (got [$got], status $WRAP_STATUS)"
  fi
}

for mode in hookq bin; do
  for shape in single chain; do
    case_node "$mode/$shape: unset -> the three names" "$mode" "$shape" __unset__ "$PIN"
    case_node "$mode/$shape: empty -> the three names" "$mode" "$shape" '' "$PIN"
    case_node "$mode/$shape: 0 -> the three names" "$mode" "$shape" 0 "$PIN"
    case_node "$mode/$shape: all -> untouched" "$mode" "$shape" all all
    case_node "$mode/$shape: 1 -> untouched" "$mode" "$shape" 1 1
    case_node "$mode/$shape: list keeps caller entry, gains the three names" "$mode" "$shape" foo-guard "foo-guard,$PIN"
  done
done

# The chain call must reach the binary AS the chain (argv passthrough), and the stub must have
# received the original stdin bytes (the early-exit scan consumed them; the replay hands them back).
unset FLEET_HOOK_NODE
run_wrapper hookq chain
if grep -q 'post-tool-chain --pre opt-in-multiplexer' "$PIN_TEST_ARGS" && grep -q 'decision-recall-guard' "$PIN_TEST_ARGS"; then
  ok "chain argv reaches the binary"
else
  no "chain argv reaches the binary ($(cat "$PIN_TEST_ARGS"))"
fi
if cmp -s "$TEST_TMP/payload.json" "$PIN_TEST_STDIN"; then
  ok "stdin reaches the binary byte-exact"
else
  no "stdin reaches the binary byte-exact"
fi

# Passthrough: exit code, stdout and stderr (marker stripped) behave as before the pin.
check_passthrough() { # <mode> <stub-stdout> <stub-stderr>
  local mode=$1 out=$2 err=$3
  PIN_TEST_STATUS=2
  PIN_TEST_DECISION=block
  export PIN_TEST_STATUS PIN_TEST_DECISION
  run_wrapper "$mode" single
  if [ "$WRAP_STATUS" -eq 2 ] &&
     [ "$(cat "$TEST_TMP/wrap.out")" = "$out" ] &&
     [ "$(cat "$TEST_TMP/wrap.err")" = "$err" ] &&
     cmp -s "$TEST_TMP/payload.json" "$PIN_TEST_STDIN"; then
    ok "$mode: exit 2/stdout/stdin pass through, marker stripped"
  else
    no "$mode: passthrough broken (status $WRAP_STATUS, out $(cat "$TEST_TMP/wrap.out"), err $(cat "$TEST_TMP/wrap.err"))"
  fi
}
check_passthrough hookq 'pin-hookq-out' 'pin-hookq-err'
check_passthrough bin 'pin-binary-out' 'pin-binary-err'

# Fixed negative control: a sandbox copy without the export line must go red — the stub then does
# not receive the three names. sed_mutant fails loudly when the anchor drifts, so a renamed export
# line cannot silently turn this control into a no-op.
sed_mutant "$WRAP" "$FX/hooks/fleet-hook-run-mutant-noexport" '/^export FLEET_HOOK_NODE$/d'
SAVED_WRAP=$WRAP
WRAP=$FX/hooks/fleet-hook-run-mutant-noexport
unset FLEET_HOOK_NODE
run_wrapper hookq single
WRAP=$SAVED_WRAP
mutant_got="$(cat "$PIN_TEST_NODE")"
if [ "$mutant_got" != "$PIN" ]; then
  ok "negative control: without the export line the pin does not reach the binary (stub saw [$mutant_got])"
else
  no "negative control: removing the export line did not turn the case red"
fi

# Registry isolation: a valid gates-registry row that makes decision-recall-guard exit early
# (enabled=0 -> skipped_disabled -> the wrapper leaves before the pin) must not reach these cases:
# they run against the fixture, which carries no registry. repo-copy is the fixture tree plus a
# registry holding exactly that entry. Negative control: pointing CLAUDE_PLUGIN_ROOT at the repo
# copy must go red — the wrapper then exits before the stub runs.
REPOCOPY="$TEST_TMP/repo-copy-plugin"
cp -R "$FX" "$REPOCOPY"
{
  printf 'id\towner_repo\tincident\tadded_at\texpires\tenabled\thard_exempt\trepo\tkind\tsource\n'
  printf 'decision-recall-guard\tautopilot\t\t2026-12-19\t2027-01-02\t0\t0\tautopilot\thook\thooks/decision-recall-guard.js\n'
} >"$REPOCOPY/hooks/gates-registry.tsv"

unset FLEET_HOOK_NODE PIN_TEST_STATUS PIN_TEST_DECISION
printf 'not-called\n' >"$PIN_TEST_NODE"
run_wrapper hookq single
fixture_got="$(cat "$PIN_TEST_NODE")"
if [ "$fixture_got" = "$PIN" ] && [ "$WRAP_STATUS" -eq 0 ]; then
  ok "registry isolation: the repo copy's skip row does not affect the fixture run"
else
  no "registry isolation: fixture run broken (got [$fixture_got], status $WRAP_STATUS)"
fi

# Negative control: the same wrapper with the plugin root flipped to the repo copy must go red —
# the registry's skip row exits the wrapper before the stub (sentinel untouched).
CLAUDE_PLUGIN_ROOT=$REPOCOPY
export CLAUDE_PLUGIN_ROOT
unset PIN_TEST_STATUS PIN_TEST_DECISION
printf 'not-called\n' >"$PIN_TEST_NODE"
run_wrapper hookq single
CLAUDE_PLUGIN_ROOT=$FX
export CLAUDE_PLUGIN_ROOT
skip_got="$(cat "$PIN_TEST_NODE")"
if [ "$skip_got" = "not-called" ]; then
  ok "negative control: the registry skip row exits before the binary (stub saw [$skip_got])"
else
  no "negative control: the registry skip row did not stop the binary call (stub saw [$skip_got])"
fi

finalize_test
