#!/usr/bin/env bash
# per-turn-gate-subagent.test.sh — the SubagentStop sh pre-filter in front of hooks/per-turn-gate.js
# (單 01MAMBYYHVJHKS97K6BDK39DBR). Cases, in the work order's numbering:
#   1. ptg_subagent_idle_not_started — no gate file anywhere: the REGISTERED hooks.json command
#      exits 0, empty output, zero node starts (counting fake node on PATH).
#   2. ptg_subagent_armed_still_blocks — a gate file armed by scripts/per-turn-gate-arm.js plus a
#      violation: the wrapper's block decision is byte-identical to the direct per-turn-gate.js run.
#   3. ptg_live_dir_unclear_starts — an unnameable candidate list (a space in the override path)
#      starts node and hands it the original stdin byte-exact; stdout and exit code pass through.
#   4. ptg_live_dir_tab_path_starts — a TAB in the override path: the unquoted iteration would
#      split it and miss the armed gate, so tab/glob chars must read as undecidable (review
#      candidate-splitting). Negative control: the shared lib's tab/glob check sed-ed out.
#   5. ptg_unlistable_gate_dir_starts — per-turn-gate dir traversable but not listable: node opens
#      gate files by name, so an unenumerable dir is undecidable, not absence (review
#      unreadable-gate-directory). Negative control: the wrapper's -r guard sed-ed out.
# Negative control (evidence-discipline §58): a broken copy with the idle skip disabled must start
# node on the idle case — shown red-on-broken below.
. "$(dirname "$0")/lib.sh"

WRAPPER="$HOOKS_DIR/per-turn-gate-subagent.sh"
[ -x "$WRAPPER" ] || fail "wrapper hooks/per-turn-gate-subagent.sh missing or not 100755"

# The command exactly as registered in hooks.json (SubagentStop, first member).
REGISTERED="$(node -e 'const h=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(h.hooks.SubagentStop[0].hooks[0].command)' "$REPO_ROOT/hooks/hooks.json")"
assert_contains "$REGISTERED" 'hooks/per-turn-gate-subagent.sh' "hooks.json registers the sh pre-filter on SubagentStop"

export HOME="$TEST_TMP/home"; mkdir -p "$HOME"
export AUTOPILOT_CONFIG_FILE="$TEST_TMP/config.json"; echo '{}' >"$AUTOPILOT_CONFIG_FILE"
export AUTOPILOT_LIVE_DIR="$TEST_TMP/live"; mkdir -p "$AUTOPILOT_LIVE_DIR"; chmod 700 "$AUTOPILOT_LIVE_DIR"
unset AUTOPILOT_HOOK_PER_TURN_GATE

# A git repo to arm against (arm stores repo = realpath, the hook compares it to payload cwd).
REPO="$TEST_TMP/repo"; mkdir -p "$REPO"; git -C "$REPO" init -q -b develop
echo ok >"$REPO/keep.txt"; git -C "$REPO" add -A
git -C "$REPO" -c user.email=t@t -c user.name=t commit -q -m base
RULES="$TEST_TMP/rules.json"; echo '{"v":1,"forbid_paths":[{"id":"fp","glob":"src/legacy/**"}]}' >"$RULES"

payload() { # payload <session> <agent>
  printf '{"session_id":"%s","agent_id":"%s","cwd":"%s","hook_event_name":"SubagentStop","stop_hook_active":false}' "$1" "$2" "$REPO"
}

# run_wrapper <out> <err> <payload> : run the REGISTERED command with the given stdin.
# PATH is whatever the caller has current (test 2 needs the real node on it).
run_wrapper() {
  printf '%s' "$3" | CLAUDE_PLUGIN_ROOT="$REPO_ROOT" HOME="$HOME" AUTOPILOT_CONFIG_FILE="$AUTOPILOT_CONFIG_FILE" \
    AUTOPILOT_LIVE_DIR="$AUTOPILOT_LIVE_DIR" \
    sh -c "$REGISTERED" >"$1" 2>"$2"
  echo "$?"
}

# ---- fake node: counts starts, records argv and byte-exact stdin, passes stdout/rc through ----
FAKE_BIN="$TEST_TMP/bin"; mkdir -p "$FAKE_BIN"
FAKE_NODE_DIR="$TEST_TMP/fakenode"; mkdir -p "$FAKE_NODE_DIR"
cat >"$FAKE_BIN/node" <<EOF
#!/bin/sh
printf '1\n' >>"$FAKE_NODE_DIR/count"
printf '%s\n' "\$*" >"$FAKE_NODE_DIR/argv"
cat >"$FAKE_NODE_DIR/stdin"
printf 'PASSTHROUGH-OUT\n'
exit "\${FAKE_NODE_RC:-0}"
EOF
chmod +x "$FAKE_BIN/node"
starts() { if [ -f "$FAKE_NODE_DIR/count" ]; then wc -l <"$FAKE_NODE_DIR/count"; else printf '0'; fi; }
reset_fake() { rm -f "$FAKE_NODE_DIR/count" "$FAKE_NODE_DIR/argv" "$FAKE_NODE_DIR/stdin"; }
HOOKENV="CLAUDE_PLUGIN_ROOT=$REPO_ROOT HOME=$HOME AUTOPILOT_CONFIG_FILE=$AUTOPILOT_CONFIG_FILE AUTOPILOT_LIVE_DIR=$AUTOPILOT_LIVE_DIR"

# ── 1. ptg_subagent_idle_not_started ─────────────────────────────────────────
reset_fake
OUT="$TEST_TMP/1.out"; ERR="$TEST_TMP/1.err"
RC_IDLE="$(PATH="$FAKE_BIN:$PATH" run_wrapper "$OUT" "$ERR" "$(payload psa-s1 agent-a)")"
assert_eq "$RC_IDLE" 0 "idle: exit 0"
assert_eq "$(cat "$OUT")" "" "idle: no output"
assert_eq "$(cat "$ERR")" "" "idle: no stderr"
assert_eq "$(starts)" 0 "idle: node started 0 times"

# Negative control: the same case against a copy with the idle skip disabled — node must start.
sed 's#\[ "$found" = 0 \] && exit 0#true #' "$WRAPPER" >"$TEST_TMP/broken-wrapper.sh" || fail "sed on wrapper matched nothing"
cmp -s "$WRAPPER" "$TEST_TMP/broken-wrapper.sh" && fail "negative control sed matched nothing"
printf '%s' "$(payload psa-s1 agent-a)" | env $HOOKENV PATH="$FAKE_BIN:$PATH" \
  sh "$TEST_TMP/broken-wrapper.sh" >/dev/null 2>&1
assert_eq "$(starts)" 1 "negative control: a wrapper without the idle skip starts node (red on broken)"

# ── 2. ptg_subagent_armed_still_blocks ───────────────────────────────────────
ARM="$REPO_ROOT/scripts/per-turn-gate-arm.js"
node "$ARM" arm --session psa-s1 --agent agent-a --repo "$REPO" --rules "$RULES" --ttl-seconds 3600 >/dev/null 2>&1
assert_eq "$?" 0 "arm agent-a: exit 0"
node "$ARM" arm --session psa-s1 --agent agent-b --repo "$REPO" --rules "$RULES" --ttl-seconds 3600 >/dev/null 2>&1
assert_eq "$?" 0 "arm agent-b: exit 0"
assert_file_exists "$AUTOPILOT_LIVE_DIR/per-turn-gate/psa-s1.agent-a.gate.json"
mkdir -p "$REPO/src/legacy"; echo x >"$REPO/src/legacy/new.js"   # the violation

OUT_A="$TEST_TMP/2a.out"; ERR_A="$TEST_TMP/2a.err"
OUT_B="$TEST_TMP/2b.out"; ERR_B="$TEST_TMP/2b.err"
RC_A="$(run_wrapper "$OUT_A" "$ERR_A" "$(payload psa-s1 agent-a)")"
assert_eq "$RC_A" 0 "armed: wrapper exit 0 (per-turn-gate.js always exits 0)"
assert_contains "$(cat "$OUT_A")" '"decision":"block"' "armed: wrapper blocks"
payload psa-s1 agent-b | env $HOOKENV \
  node --require="$HOOKS_DIR/_shared/gate-preload.js" "$HOOKS_DIR/per-turn-gate.js" >"$OUT_B" 2>"$ERR_B"
assert_eq "$?" 0 "armed: direct hook exit 0"
assert_contains "$(cat "$OUT_B")" '"decision":"block"' "armed: direct hook blocks"
assert_eq "$(cat "$OUT_A")" "$(cat "$OUT_B")" "armed: wrapper and direct node block with the identical reason"

# ── 3. ptg_live_dir_unclear_starts ───────────────────────────────────────────
reset_fake
export FAKE_NODE_RC=3
OUT="$TEST_TMP/3.out"; ERR="$TEST_TMP/3.err"
# A space in the override path: the candidate list cannot be iterated safely -> undecidable -> node.
# The override points at a FRESH EMPTY dir and the case-2 gate files are removed first, so the
# only possible reason node starts is the unclear list — a broken fallback cannot pass on a
# leftover gate (review unclear-path-test). Quoted env assignments on purpose: `env $HOOKENV`
# word-splits, and a space-carrying path would never reach the hook.
rm -rf "$AUTOPILOT_LIVE_DIR/per-turn-gate"
UNCLEAR_LIVE="$TEST_TMP/live dir"
mkdir -p "$UNCLEAR_LIVE"
printf '%s' '{"digestme":1}' | \
  env CLAUDE_PLUGIN_ROOT="$REPO_ROOT" HOME="$HOME" AUTOPILOT_CONFIG_FILE="$AUTOPILOT_CONFIG_FILE" \
  AUTOPILOT_LIVE_DIR="$UNCLEAR_LIVE" PATH="$FAKE_BIN:$PATH" \
  sh -c "$REGISTERED" >"$OUT" 2>"$ERR"
RC_UNCLEAR=$?
unset FAKE_NODE_RC
assert_eq "$RC_UNCLEAR" 3 "unclear: the member's exit code passes through (fake node rc 3)"
assert_eq "$(starts)" 1 "unclear: node started exactly once"
assert_contains "$(cat "$OUT")" "PASSTHROUGH-OUT" "unclear: node stdout passes through"
assert_contains "$(cat "$FAKE_NODE_DIR/argv")" "gate-preload.js" "unclear: node gets --require gate-preload.js"
assert_contains "$(cat "$FAKE_NODE_DIR/argv")" "per-turn-gate.js" "unclear: node gets per-turn-gate.js"
printf '%s' '{"digestme":1}' >"$TEST_TMP/3.ref"
cmp -s "$TEST_TMP/3.ref" "$FAKE_NODE_DIR/stdin" || fail "unclear: stdin is not the original payload byte-exact"
assert_eq 0 0 "unclear: original stdin handed over untouched"

# ── 4. ptg_live_dir_tab_path_starts (review candidate-splitting) ─────────────
# A TAB in the override path used to pass the space-only list check; the unquoted
# `for d in $live_cands` then split on the tab, the armed gate went unseen, and the wrapper
# exited without running node. Tab and glob metachars must read as undecidable, like a space.
reset_fake
TAB_LIVE="$TEST_TMP/live$(printf '\t')dir"
mkdir -p "$TAB_LIVE/per-turn-gate"
printf '{}' >"$TAB_LIVE/per-turn-gate/s.a.gate.json"
OUT="$TEST_TMP/4.out"; ERR="$TEST_TMP/4.err"
printf '%s' '{"digestme":1}' | \
  env CLAUDE_PLUGIN_ROOT="$REPO_ROOT" HOME="$HOME" AUTOPILOT_CONFIG_FILE="$AUTOPILOT_CONFIG_FILE" \
  AUTOPILOT_LIVE_DIR="$TAB_LIVE" PATH="$FAKE_BIN:$PATH" \
  sh -c "$REGISTERED" >"$OUT" 2>"$ERR"
assert_eq "$?" 0 "tab: exit 0 (fake node rc 0)"
assert_eq "$(starts)" 1 "tab: a tab in the path is undecidable -> node starts (a split would miss the gate)"
assert_contains "$(cat "$OUT")" "PASSTHROUGH-OUT" "tab: node stdout passes through"

# Negative control (evidence-discipline §58): a lib copy with the tab/glob check removed reverts
# to the pre-fix space-only contract — the split loses the gate, node never starts (red on broken).
sed '/_lvc_tab/d' "$HOOKS_DIR/_shared/live-dir-candidates.sh" >"$TEST_TMP/broken-lib.sh" || fail "sed on lib matched nothing"
cmp -s "$HOOKS_DIR/_shared/live-dir-candidates.sh" "$TEST_TMP/broken-lib.sh" && fail "negative control sed matched nothing"
BROKEN_ROOT="$TEST_TMP/brokenroot"; mkdir -p "$BROKEN_ROOT/hooks/_shared"
cp "$TEST_TMP/broken-lib.sh" "$BROKEN_ROOT/hooks/_shared/live-dir-candidates.sh"
sh -n "$BROKEN_ROOT/hooks/_shared/live-dir-candidates.sh" || fail "negative control lib is not valid sh"
reset_fake
printf '%s' '{"digestme":1}' | \
  env CLAUDE_PLUGIN_ROOT="$BROKEN_ROOT" HOME="$HOME" AUTOPILOT_CONFIG_FILE="$AUTOPILOT_CONFIG_FILE" \
  AUTOPILOT_LIVE_DIR="$TAB_LIVE" PATH="$FAKE_BIN:$PATH" \
  sh "$WRAPPER" >"$TEST_TMP/4b.out" 2>"$TEST_TMP/4b.err"
assert_eq "$(starts)" 0 "negative control: a space-only lib splits the tab path, never starts node (red on broken)"

# ── 5. ptg_unlistable_gate_dir_starts (review unreadable-gate-directory) ─────
# Traversal (x) is not listing (r): node opens gate files by NAME, so a per-turn-gate dir that
# can be traversed but not listed can still hold a gate the glob cannot see — that is
# undecidable, not absence, and node must run.
reset_fake
NLIVE="$TEST_TMP/live2"
mkdir -p "$NLIVE/per-turn-gate"
printf '{}' >"$NLIVE/per-turn-gate/s.a.gate.json"
chmod 100 "$NLIVE/per-turn-gate"   # x (traverse) kept, r (list) removed
if [ -r "$NLIVE/per-turn-gate" ]; then
  # Root (or a DAC-bypassing capability) can still list the dir: chmod 100
  # proves nothing about the guard for this identity, so the case and its
  # negative control are skipped, not passed. Restore the mode so the cleanup
  # trap can remove the sandbox.
  echo "SKIP [per-turn-gate-subagent] unlistable case: per-turn-gate dir still listable after chmod 100 (root or capability bypass); case 5 body and negative control skipped, not passed"
  chmod 700 "$NLIVE/per-turn-gate"   # restorable for the sandbox cleanup trap
else
  OUT="$TEST_TMP/5.out"; ERR="$TEST_TMP/5.err"
  printf '%s' '{"digestme":1}' | \
    env CLAUDE_PLUGIN_ROOT="$REPO_ROOT" HOME="$HOME" AUTOPILOT_CONFIG_FILE="$AUTOPILOT_CONFIG_FILE" \
    AUTOPILOT_LIVE_DIR="$NLIVE" PATH="$FAKE_BIN:$PATH" \
    sh -c "$REGISTERED" >"$OUT" 2>"$ERR"
  assert_eq "$?" 0 "unlistable: exit 0 (fake node rc 0)"
  assert_eq "$(starts)" 1 "unlistable: an unenumerable gate dir is undecidable -> node starts"

  # Negative control: a wrapper copy without the unreadable-dir guard globs the unlistable dir,
  # sees nothing, and exits without node (red on broken).
  sed 's#\[ -r "$ptg_dir" \] || { found=1; break; }#true #' "$WRAPPER" >"$TEST_TMP/broken-wrapper2.sh" || fail "sed on wrapper matched nothing"
  cmp -s "$WRAPPER" "$TEST_TMP/broken-wrapper2.sh" && fail "negative control sed matched nothing"
  reset_fake
  printf '%s' '{"digestme":1}' | \
    env CLAUDE_PLUGIN_ROOT="$REPO_ROOT" HOME="$HOME" AUTOPILOT_CONFIG_FILE="$AUTOPILOT_CONFIG_FILE" \
    AUTOPILOT_LIVE_DIR="$NLIVE" PATH="$FAKE_BIN:$PATH" \
    sh "$TEST_TMP/broken-wrapper2.sh" >"$TEST_TMP/5b.out" 2>"$TEST_TMP/5b.err"
  assert_eq "$(starts)" 0 "negative control: a wrapper without the -r guard skips node on an unlistable dir (red on broken)"
  chmod 700 "$NLIVE/per-turn-gate"   # restorable for the sandbox cleanup trap
fi

finalize_test
