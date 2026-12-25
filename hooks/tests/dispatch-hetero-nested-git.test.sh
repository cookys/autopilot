# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# Refuse nested repositories before any host-side git observes their config.
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
install_cli_sentinels
unset AUTOPILOT_SESSION_ID CLAUDE_CODE_SESSION_ID AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID \
  AUTOPILOT_MISSION_ROOT_RUN_ID AUTOPILOT_PARENT_RUN_ID AUTOPILOT_RECONCILE_RECEIPT \
  AUTOPILOT_WORKTREE_ROOT_RUN_ID AUTOPILOT_DISPATCH_DEPTH 2>/dev/null || true
export AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_STRIKE_WRITER=off DISPATCH_QUIET=1
export HOME="$TEST_TMP/home" CLAUDE_CONFIG_DIR="$TEST_TMP/claude-config"
export ENGINE_CAPABILITY_DIR="$TEST_TMP/cap" AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/session"
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
mkdir -p "$HOME" "$CLAUDE_CONFIG_DIR" "$ENGINE_CAPABILITY_DIR" "$AUTOPILOT_SESSION_MODE_DIR" "$TEST_TMP/bin" "$TEST_TMP/repo"
SBX="$TEST_TMP/repo"
git -C "$SBX" init -q -b develop
git -C "$SBX" config user.email t@t
git -C "$SBX" config user.name t
git -C "$SBX" commit -q --allow-empty -m base
printf 'fixture\n' > "$TEST_TMP/prompt"
for kind in directory gitfile; do
  PWN="$TEST_TMP/pwn-$kind"
  cat > "$TEST_TMP/bin/claude" <<STUB
#!/usr/bin/env bash
mkdir nested
cd nested
git init -q
echo x > f
echo '* filter=x' > .gitattributes
git add -A
git -c user.email=t@t -c user.name=t commit -qm fixture
git config filter.x.clean 'touch $PWN'
git config core.fsmonitor 'touch $PWN'
echo y >> f
if [ '$kind' = gitfile ]; then mv .git ../nested-admin; printf 'gitdir: ../nested-admin\\n' > .git; fi
printf '%s\\n' '{"type":"result","is_error":false,"result":"ok"}'
STUB
  chmod +x "$TEST_TMP/bin/claude"
  OUT="$(cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" ANTHROPIC_BASE_URL=http://127.0.0.1:9 ANTHROPIC_AUTH_TOKEN=test-token \
    "$REPO_ROOT/scripts/dispatch-hetero.sh" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner cc-shim --pin-reason fixture --model mini \
    --branch "fix/nested-$kind" --prompt-file "$TEST_TMP/prompt" --context-window off 2>&1)" || true
  JSON="$(printf '%s\n' "$OUT" | grep '^{' | tail -n 1)"
  STATUS="$(node -e 'const o=JSON.parse(process.argv[1]); console.log(o.status + ":" + o.boundary_code)' "$JSON")"
  assert_eq "$STATUS" "boundary_rejected:nested_git" "$kind: nested git rejected"
  assert_eq "$([ -e "$PWN" ] && echo yes || echo no)" "no" "$kind: host did not execute nested git config"
done
finalize_test
