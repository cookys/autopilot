#!/usr/bin/env bash
# slim-prefix.test.sh — AUTOPILOT_SLIM_PREFIX canary (Fleet-Task 01M95KRS7CPA5ZCNX0QA25M59E).
# Switch on + member seat: SessionStart additionalContext is byte-identical across sessions (ids, times, cwd, plugin root differ);
# the volatile blocks ride once on the first UserPromptSubmit. Switch off or PM seat: unchanged (golden).
# Negative control: the identical-bytes comparison with the switch off is RED (asserted below as "differs").
. "$(dirname "$0")/lib.sh"

export CLAUDE_CONFIG_DIR="$HOOK_HOME/.claude" AUTOPILOT_MANAGED_SETTINGS_FILE="$TEST_TMP/no-managed.json"
unset CLAUDE_CODE_AUTO_COMPACT_WINDOW DISABLE_AUTO_COMPACT DISABLE_COMPACT CLAUDE_PROJECT_DIR AUTOPILOT_SLIM_PREFIX
mkdir -p "$CLAUDE_CONFIG_DIR" "$HOOK_HOME/.autopilot/intent"
rm -f "$AUTOPILOT_CONFIG_FILE"
printf '{"role":"lane"}' > "$HOOK_HOME/.autopilot/team.json"
export AUTOPILOT_FLEET_BIN="$TEST_TMP/no-fleet" AUTOPILOT_ONBOARD_HINT=0 XDG_RUNTIME_DIR="$TEST_TMP/xdg"
mkdir -p "$XDG_RUNTIME_DIR"; chmod 700 "$XDG_RUNTIME_DIR"
HOST="$(node -e 'process.stdout.write(require("os").hostname()||"unknown")')"

mkroot() { mkdir -p "$1/.claude-plugin"; printf '{"name":"autopilot","version":"3.0.1"}' > "$1/.claude-plugin/plugin.json"; printf '## v3.0.1 - x\n' > "$1/CHANGELOG.md"; }
mkroot "$TEST_TMP/rootA"; mkroot "$TEST_TMP/rootB"
printf '3.0.1' > "$HOOK_HOME/.autopilot/last-seen-version"
mkdir -p "$TEST_TMP/cwdA" "$TEST_TMP/cwdB"
intent() { # <cwd> <ts> <branch>
  local h; h="$(node -e 'process.stdout.write(require("crypto").createHash("sha1").update(require("fs").realpathSync(process.argv[1])).digest("hex"))' "$1")"
  printf '{"hostname":"%s","last_updated":"%s","last_tool_input_summary":"edit x","git_branch":"%s"}' "$HOST" "$2" "$3" > "$HOOK_HOME/.autopilot/intent/$h.json"
}
intent "$TEST_TMP/cwdA" 2026-12-06T01:00:00Z feat/aaa
intent "$TEST_TMP/cwdB" 2026-12-06T09:30:00Z feat/bbb

ctx_of() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);process.stdout.write(j?.hookSpecificOutput?.additionalContext||j?.additional_context||"")}catch{}})'; }
# ss <root> <cwd> <sid> <fleet address> [extra env...]
ss() { local root="$1" cwd="$2" sid="$3" addr="$4"; shift 4
  printf '{"source":"startup","cwd":"%s","session_id":"%s"}' "$cwd" "$sid" \
    | env HOME="$HOOK_HOME" TMPDIR="$HOOK_TMPDIR" CLAUDE_PLUGIN_ROOT="$root" FLEET_ADDRESS="$addr" "$@" node "$HOOKS_DIR/session-start.js" 2>/dev/null | ctx_of; }
ups() { local root="$1" cwd="$2" sid="$3" addr="$4"; shift 4
  printf '{"session_id":"%s","cwd":"%s","prompt":"hello"}' "$sid" "$cwd" \
    | env HOME="$HOOK_HOME" TMPDIR="$HOOK_TMPDIR" CLAUDE_PLUGIN_ROOT="$root" FLEET_ADDRESS="$addr" "$@" node "$HOOKS_DIR/advisory-relay.js" 2>/dev/null \
    | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(JSON.parse(s)?.hookSpecificOutput?.additionalContext||"")}catch{}})'; }
sha() { printf '%s' "$1" | sha256sum | cut -c1-16; }
MEMBER=ns/courier/worker--claude

# 1. switch on, member: byte-identical across two sessions (different ids, plugin roots, cwds, intent timestamps/branches)
A="$(ss "$TEST_TMP/rootA" "$TEST_TMP/cwdA" sess-aaaa "$MEMBER" AUTOPILOT_SLIM_PREFIX=1)"
B="$(ss "$TEST_TMP/rootB" "$TEST_TMP/cwdB" sess-bbbb "$MEMBER" AUTOPILOT_SLIM_PREFIX=1)"
assert_neq "$A" "" "1. slim SessionStart text is not empty"
assert_eq "$A" "$B" "1. slim member SessionStart additionalContext byte-identical across sessions"
echo "slim member SessionStart: ${#A} bytes sha256/16 $(sha "$A")"
assert_not_contains "$A" "Resume Hint" "1b. intent hint is not in SessionStart"
assert_not_contains "$A" "$REPO_ROOT" "1c. no absolute plugin path in SessionStart"
assert_contains "$A" '${CLAUDE_PLUGIN_ROOT}/scripts/request-decision.js' "1d. literal plugin-root path"

# 1e. config key works like the env var
printf '{"slim_prefix":true}' > "$AUTOPILOT_CONFIG_FILE"
C="$(ss "$TEST_TMP/rootB" "$TEST_TMP/cwdB" sess-cccc "$MEMBER")"
assert_eq "$C" "$A" "1e. slim_prefix:true in config.json == env switch"
rm -f "$AUTOPILOT_CONFIG_FILE"

# 2. pinned order of the remaining text
pos() { node -e 'const s=process.argv[1];const ks=process.argv.slice(2).map(k=>s.indexOf(k));process.stdout.write(ks.every(k=>k>=0)&&ks.every((k,i)=>!i||k>ks[i-1])?"ordered":"bad:"+ks)' "$@"; }
assert_eq "$(pos "$A" 'You have **Autopilot**' 'request-decision.js' '[待決回覆]' 'use the show tool' 'token-discipline.md' 'Agent brief first lines')" ordered "2. fixed order of the slim SessionStart text"

# 3. negative control: switch off, same two sessions differ
A0="$(ss "$TEST_TMP/rootA" "$TEST_TMP/cwdA" sess-aaaa "$MEMBER")"
B0="$(ss "$TEST_TMP/rootB" "$TEST_TMP/cwdB" sess-bbbb "$MEMBER")"
assert_neq "$A0" "$B0" "3. negative control: with the switch off the two sessions differ (byte-identical test is red)"
assert_contains "$A0" "Resume Hint" "3b. switch off keeps the intent hint in SessionStart"
echo "member SessionStart switch off: ${#A0} bytes sha256/16 $(sha "$A0")"

# 4. switch off == develop golden (paths normalised)
norm() { printf '%s' "$1" | sed "s#$REPO_ROOT#<R>#g; s#$TEST_TMP#<T>#g"; }
GOLD="$(dirname "$0")/fixtures/slim-prefix-off.golden"
if [ -n "${SLIM_PREFIX_WRITE_GOLDEN:-}" ]; then mkdir -p "$(dirname "$GOLD")"; norm "$A0" > "$GOLD"; fi
assert_eq "$(norm "$A0")" "$(cat "$GOLD")" "4. switch off: SessionStart output equals the develop golden"

# 5. PM seat unchanged with the switch on
PM=ns/courier/pm--claude
P1="$(ss "$TEST_TMP/rootA" "$TEST_TMP/cwdA" sess-pm "$PM" AUTOPILOT_SLIM_PREFIX=1)"
P0="$(ss "$TEST_TMP/rootA" "$TEST_TMP/cwdA" sess-pm "$PM")"
assert_eq "$P1" "$P0" "5. PM seat: switch on changes nothing"
assert_contains "$P1" "Resume Hint" "5b. PM keeps the intent hint in SessionStart"
L1="$(ss "$TEST_TMP/rootA" "$TEST_TMP/cwdA" sess-lead ns/courier/game-lead--claude AUTOPILOT_SLIM_PREFIX=1)"
assert_contains "$L1" "Resume Hint" "5c. lead seat: switch on changes nothing"

# 6. the moved blocks arrive exactly once, in the first UPS
U1="$(ups "$TEST_TMP/rootA" "$TEST_TMP/cwdA" sess-aaaa "$MEMBER" AUTOPILOT_SLIM_PREFIX=1)"
U2="$(ups "$TEST_TMP/rootA" "$TEST_TMP/cwdA" sess-aaaa "$MEMBER" AUTOPILOT_SLIM_PREFIX=1)"
assert_eq "$(printf '%s\n' "$U1" | grep -c 'Autopilot Resume Hint' || true)" 1 "6. intent hint appears once in the first UPS"
assert_contains "$U1" "feat/aaa" "6b. the moved block carries this session's intent"
assert_eq "$U2" "" "6c. second UPS carries nothing"
U3="$(ups "$TEST_TMP/rootB" "$TEST_TMP/cwdB" sess-other "$MEMBER" AUTOPILOT_SLIM_PREFIX=1)"
assert_eq "$U3" "" "6d. a session that parked nothing gets nothing"
# 7. compact with the switch on keeps the full base (open-card / console-answer lines are not parked on compact)
cs() { local root="$1" cwd="$2" sid="$3" addr="$4"; shift 4
  printf '{"source":"compact","cwd":"%s","session_id":"%s"}' "$cwd" "$sid" \
    | env HOME="$HOOK_HOME" TMPDIR="$HOOK_TMPDIR" CLAUDE_PLUGIN_ROOT="$root" FLEET_ADDRESS="$addr" "$@" node "$HOOKS_DIR/session-start.js" 2>/dev/null | ctx_of; }
K1="$(cs "$REPO_ROOT" "$TEST_TMP/cwdA" sess-cmp "$MEMBER" AUTOPILOT_SLIM_PREFIX=1)"
K0="$(cs "$REPO_ROOT" "$TEST_TMP/cwdA" sess-cmp "$MEMBER")"
assert_eq "$K1" "$K0" "7. compact + switch on: SessionStart equals the switch-off compact output (nothing dropped)"
# 8. (r8 loop g1 F6) a failed park must not drop the blocks: the full output stays in SessionStart
XDG_BAD="$TEST_TMP/xdg-bad"; mkdir -p "$XDG_BAD/autopilot"; chmod 700 "$XDG_BAD"; : > "$XDG_BAD/autopilot/slim-prefix"
F1="$(ss "$TEST_TMP/rootA" "$TEST_TMP/cwdA" sess-fail "$MEMBER" AUTOPILOT_SLIM_PREFIX=1 XDG_RUNTIME_DIR="$XDG_BAD")"
assert_contains "$F1" "Resume Hint" "8. park failed: the intent hint stays in SessionStart"
finalize_test
