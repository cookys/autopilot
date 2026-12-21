#!/usr/bin/env bash
# fleet-hook-run.sh hands the binary enforce for decision-gate-guard / class-close-guard; node twin not started.
. "$(dirname "$0")/lib.sh"
fail=0
ok() { printf 'ok - %s\n' "$*"; }
no() { printf 'not ok - %s\n' "$*" >&2; fail=$((fail + 1)); }

export HOME="$TEST_TMP/home"; mkdir -p "$HOME"
unset FLEET_HOOK_OFF FLEET_HOOK_NODE AUTOPILOT_HOOKQ AUTOPILOT_NATIVE_ENFORCE \
  AUTOPILOT_HOOK_MODE_DECISION_GATE_GUARD AUTOPILOT_HOOK_MODE_CLASS_CLOSE_GUARD
export FLEET_HOOKQ_BIN="$TEST_TMP/no-such-hookq" AUTOPILOT_GUARD_STATS=off
export CLAUDE_PLUGIN_ROOT="$TEST_TMP/plugin"
mkdir -p "$CLAUDE_PLUGIN_ROOT/hooks"
WRAP="$REPO_ROOT/hooks/fleet-hook-run.sh"
CNT="$TEST_TMP/node-count"
for h in decision-gate-guard class-close-guard; do
  cat >"$CLAUDE_PLUGIN_ROOT/hooks/$h.js" <<JS
require('fs').appendFileSync(process.env.CNT, '$h:' + (process.env.AUTOPILOT_HOOK_MODE_DECISION_GATE_GUARD||'-') + ',' + (process.env.AUTOPILOT_HOOK_MODE_CLASS_CLOSE_GUARD||'-') + '\n');
JS
done
export CNT
# fake binary: records the modes it sees, answers with a valid allow marker
FAKE="$TEST_TMP/fleet-hook"
cat >"$FAKE" <<'SH'
#!/bin/sh
cat >/dev/null
echo "bin:${AUTOPILOT_HOOK_MODE_DECISION_GATE_GUARD:-unset},${AUTOPILOT_HOOK_MODE_CLASS_CLOSE_GUARD:-unset}" >>"$CNT"
echo "fleet-hook-ok v1 $2 allow" >&2
SH
chmod +x "$FAKE"
run() { : >"$CNT"; printf '{}' | timeout 20 sh "$WRAP" "$1" >/dev/null 2>&1; cat "$CNT"; }

export FLEET_HOOK_BIN="$FAKE"
for h in decision-gate-guard class-close-guard; do
  out=$(run $h)
  [ "$out" = "bin:enforce,enforce" ] && ok "$h default: binary sees enforce, no node" || no "$h default: got [$out]"
  out=$(AUTOPILOT_HOOK_MODE_DECISION_GATE_GUARD=shadow AUTOPILOT_HOOK_MODE_CLASS_CLOSE_GUARD=shadow run $h)
  [ "$out" = "bin:shadow,shadow" ] && ok "$h explicit shadow kept" || no "$h explicit shadow: got [$out]"
  out=$(AUTOPILOT_NATIVE_ENFORCE=0 run $h)
  [ "$out" = "bin:unset,unset" ] && ok "$h NATIVE_ENFORCE=0: no default" || no "$h NATIVE_ENFORCE=0: got [$out]"
done

# shadow: binary yields no marker -> node twin runs (counted), without the defaulted enforce
cat >"$FAKE" <<'SH'
#!/bin/sh
cat >/dev/null
echo "bin" >>"$CNT"
exit 0
SH
out=$(AUTOPILOT_HOOK_MODE_CLASS_CLOSE_GUARD=shadow run class-close-guard)
if printf '%s' "$out" | grep -q '^class-close-guard:' ; then ok "shadow w/o marker: node runs"; else no "shadow: node did not run [$out]"; fi

# negative control: binary absent -> node, with no defaulted enforce leaking in
export FLEET_HOOK_BIN="$TEST_TMP/no-such-bin"
out=$(run class-close-guard)
[ "$out" = "class-close-guard:-,-" ] && ok "binary absent: node runs, mode not defaulted" || no "binary absent: got [$out]"
out=$(run decision-gate-guard)
[ "$out" = "decision-gate-guard:-,-" ] && ok "binary absent dg: node runs" || no "binary absent dg: got [$out]"
export FLEET_HOOK_BIN="$FAKE"
out=$(FLEET_HOOK_OFF=1 run decision-gate-guard)
[ "$out" = "decision-gate-guard:-,-" ] && ok "FLEET_HOOK_OFF=1: node, not defaulted" || no "OFF: got [$out]"

# status script
st=$(FLEET_HOOK_BIN="$FAKE" sh "$REPO_ROOT/scripts/hook-native-status.sh")
printf '%s' "$st" | grep -q '^decision_gate_guard_mode=enforce$' && printf '%s' "$st" | grep -q '^fleet_hook_binary=present$' \
  && ok "status: enforce/present" || no "status: [$st]"
st=$(FLEET_HOOK_BIN="$TEST_TMP/none" AUTOPILOT_HOOK_MODE_CLASS_CLOSE_GUARD=shadow sh "$REPO_ROOT/scripts/hook-native-status.sh")
printf '%s' "$st" | grep -q '^route=node$' && printf '%s' "$st" | grep -q '^class_close_guard_mode=shadow$' \
  && ok "status: absent->node, shadow" || no "status2: [$st]"
# negative control: route=node with mode unset prints shadow (not enforce)
st=$(FLEET_HOOK_OFF=1 FLEET_HOOK_BIN="$FAKE" sh "$REPO_ROOT/scripts/hook-native-status.sh")
printf '%s' "$st" | grep -q '^route=node$' && printf '%s' "$st" | grep -q '^decision_gate_guard_mode=shadow$' \
  && printf '%s' "$st" | grep -q '^class_close_guard_mode=shadow$' \
  && ok "status: FLEET_HOOK_OFF=1 unset -> shadow" || no "status OFF: [$st]"
st=$(FLEET_HOOK_BIN="$TEST_TMP/none" sh "$REPO_ROOT/scripts/hook-native-status.sh")
printf '%s' "$st" | grep -q '^route=node$' && printf '%s' "$st" | grep -q '^decision_gate_guard_mode=shadow$' \
  && printf '%s' "$st" | grep -q '^class_close_guard_mode=shadow$' \
  && ok "status: binary absent unset -> shadow" || no "status absent: [$st]"
# hookcut A3: per-hook daemon routing read back from the real registration.
st=$(sh "$REPO_ROOT/scripts/hook-native-status.sh")
printf '%s' "$st" | grep -q '^hook_daemon_routing=no-op-rerun-guard=PostToolUse,PreToolUse,Stop$' \
  && printf '%s' "$st" | grep -q '^hook_daemon_routing=post-tool-chain=PostToolUse,PreToolUse$' \
  && ok "status: daemon routing per hook" || no "status routing: [$st]"
# negative control: a manifest with no direct fleet-hookq registrations reports none.
ncroot="$TEST_TMP/nc-repo"; mkdir -p "$ncroot/hooks" "$ncroot/scripts"
printf '{"hooks":{"Stop":[{"matcher":"","hooks":[{"type":"command","command":"node ${CLAUDE_PLUGIN_ROOT}/hooks/other.js"}]}]}}' > "$ncroot/hooks/hooks.json"
cp "$REPO_ROOT/scripts/hook-native-status.sh" "$ncroot/scripts/"
st=$(sh "$ncroot/scripts/hook-native-status.sh")
printf '%s' "$st" | grep -q '^hook_daemon_routing=none$' \
  && ok "status: no direct registrations -> routing none" || no "status routing none: [$st]"

[ "$fail" -eq 0 ] || fail "native-enforce: $fail failed"
finalize_test
