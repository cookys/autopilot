# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
unset AUTOPILOT_TOKEN_SEAT AUTOPILOT_TEST_CN_GATE_OFF
# CN gate endpoint for runner pi: provider (minimax), not the runner name "pi" (unknown endpoint row).
# Real gate stays on; node stub only logs its argv. No live pi.
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
GATE_LOG="$TEST_TMP/gate.log"
mkdir -p "$TEST_TMP/bin"
REAL_NODE="$(command -v node)"
cat > "$TEST_TMP/bin/node" <<EOF
#!/usr/bin/env bash
if [[ " \$* " == *"cn-model-dispatch-gate.js check"* ]]; then printf '%s\n' "\$*" >> "$GATE_LOG"; fi
exec "$REAL_NODE" "\$@"
EOF
chmod +x "$TEST_TMP/bin/node"
printf '#!/usr/bin/env bash\nexit 0\n' > "$TEST_TMP/pi-stub"; chmod +x "$TEST_TMP/pi-stub"
SBX="$TEST_TMP/repo"; mkdir -p "$SBX"
git -C "$SBX" init -q -b develop
git -C "$SBX" -c user.email=t@t -c user.name=t commit -q --allow-empty -m base
PROMPT="$TEST_TMP/prompt.txt"
printf 'Fleet-Task: 01ARZ3NDEKTSV4RRFFQ69G5FAV\nSize: S\nRole: implementer\nedit ok.txt\n' > "$PROMPT"
run() { # tag, then dispatch args
  local tag="$1"; shift
  : > "$GATE_LOG"
  OUT="$(cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs-$tag" DISPATCH_QUIET=1 \
    "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --branch "feat/gate-$tag" --prompt-file "$PROMPT" "$@" </dev/null 2>&1)"; EXIT=$?
  GATE="$(cat "$GATE_LOG")"
}
run pi --runner pi --model MiniMax-M3.1-Flash --pi-bin "$TEST_TMP/pi-stub"
assert_contains "$GATE" '--runner pi --model MiniMax-M3.1-Flash --endpoint minimax ' "pi: gate gets provider minimax as endpoint"
assert_not_contains "$OUT" 'restricted_operator_unknown_endpoint' "pi: no unknown_endpoint refusal"
assert_contains "$OUT" 'not_public_source' "pi: restricted rules still bar a git-tree cwd (negative control)"
assert_neq "0" "$EXIT" "pi: still refused"
PI_RPC_PROVIDER=minimax-cn run pienv --runner pi --model MiniMax-M3.1-Flash --pi-bin "$TEST_TMP/pi-stub"
assert_contains "$GATE" '--endpoint minimax-cn ' "pi: PI_RPC_PROVIDER overrides the default"
run codex --runner codex --model gpt-5
assert_contains "$GATE" '--runner codex --model gpt-5 --endpoint codex ' "non-pi runner: endpoint stays the runner name"
finalize_test
