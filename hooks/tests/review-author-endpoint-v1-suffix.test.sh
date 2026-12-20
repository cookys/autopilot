# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# cc-shim --endpoint whose resolved base_url ends in /v1 is precondition_failed
# before any probe or CLI spawn. anthropic-compatible keeps a /v1 base.
. "$(dirname "$0")/lib.sh"
unset AUTOPILOT_SESSION_ID CLAUDE_CODE_SESSION_ID AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID \
  AUTOPILOT_MISSION_ROOT_RUN_ID AUTOPILOT_PARENT_RUN_ID AUTOPILOT_RECONCILE_RECEIPT \
  AUTOPILOT_WORKTREE_ROOT_RUN_ID AUTOPILOT_DISPATCH_DEPTH REVIEW_LOOP_CONFIG_OVERRIDE \
  AUTOPILOT_QUALIFICATION_OVERRIDE ANTHROPIC_BASE_URL ANTHROPIC_AUTH_TOKEN \
  ANTHROPIC_API_KEY 2>/dev/null || true
export HOME="$TEST_TMP/home"
mkdir -p "$HOME"
export AUTOPILOT_STRIKE_WRITER=off DISPATCH_QUIET=1 AUTOPILOT_ENDPOINT_PREPROBE=off
export AUTOPILOT_ACCOUNTS_DIR="$TEST_TMP/no-accounts"
export AUTOPILOT_ENDPOINTS_ENV="$TEST_TMP/endpoints.env"
: > "$AUTOPILOT_ENDPOINTS_ENV"
chmod 600 "$AUTOPILOT_ENDPOINTS_ENV"
export AUTOPILOT_ENDPOINT_GPU1_TOKEN=fake-token-not-real
SBX="$TEST_TMP/repo"
mkdir -p "$SBX" "$TEST_TMP/bin"
git -C "$SBX" init -q -b develop
git -C "$SBX" config user.email t@t
git -C "$SBX" config user.name t
git -C "$SBX" commit -q --allow-empty -m base
SPAWN="$TEST_TMP/spawned"
printf '#!/bin/sh\ntouch "%s"\nexit 97\n' "$SPAWN" > "$TEST_TMP/bin/claude"
chmod +x "$TEST_TMP/bin/claude"
export PATH="$TEST_TMP/bin:$PATH"
printf 'diff\n' > "$TEST_TMP/diff"
printf 'prompt\n' > "$TEST_TMP/prompt"

run_review() {
  rm -f "$SPAWN"
  (cd "$SBX" && timeout 30 "$REPO_ROOT/scripts/dispatch-review.sh" \
    --runner "$1" --model mini --diff-file "$TEST_TMP/diff" --endpoint gpu1 \
    --context-window off < /dev/null > "$TEST_TMP/out" 2> "$TEST_TMP/err")
}

run_author() {
  rm -f "$SPAWN"
  (cd "$SBX" && timeout 30 "$REPO_ROOT/scripts/dispatch-author.sh" \
    --runner "$1" --model mini --prompt-file "$TEST_TMP/prompt" --endpoint gpu1 \
    --context-window off < /dev/null > "$TEST_TMP/out" 2> "$TEST_TMP/err")
}

assert_v1_refused() {
  local label="$1" rc blob
  rc="$2"
  blob="$(cat "$TEST_TMP/out" "$TEST_TMP/err")"
  if [ "$rc" = 2 ] && [[ "$blob" == *precondition_failed* ]] && [[ "$blob" == *'ends with /v1'* ]]; then
    assert_eq yes yes "$label /v1 refused"
  else
    assert_eq yes no "$label /v1 refused (exit $rc)"
  fi
  assert_file_absent "$SPAWN" "$label /v1 spawned nothing"
}

assert_bare_not_this_reason() {
  local label="$1" blob
  blob="$(cat "$TEST_TMP/out" "$TEST_TMP/err")"
  assert_not_contains "$blob" 'ends with /v1' "$label bare URL is not the /v1 refusal"
}

for suffix in /v1 /v1/ ''; do
  export AUTOPILOT_ENDPOINT_GPU1_URL="http://127.0.0.1:9$suffix"
  run_review cc-shim
  rc=$?
  if [ -n "$suffix" ]; then
    assert_v1_refused "review cc-shim" "$rc"
  else
    assert_bare_not_this_reason "review cc-shim"
  fi
  run_author cc-shim
  rc=$?
  if [ -n "$suffix" ]; then
    assert_v1_refused "author cc-shim" "$rc"
  else
    assert_bare_not_this_reason "author cc-shim"
  fi
done

export AUTOPILOT_ENDPOINT_GPU1_URL="http://127.0.0.1:9/v1"
run_review anthropic-compatible
assert_bare_not_this_reason "review anthropic-compatible"
run_author anthropic-compatible
assert_bare_not_this_reason "author anthropic-compatible"

finalize_test
