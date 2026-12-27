# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# qoderclicn is explicit-only. A stub via --qoder-bin records argv and stdin.
# Never invokes the real qoderclicn binary.
#
# Sandbox-layout seam (test-only): some engine sandboxes mount the checkout's
# .git as a gitfile pointing at the MAIN gitdir, not <common>/worktrees/<name>.
# scripts/isolated-run.sh refuses that layout with exit 2 before ever trying
# bwrap, which bypasses isolate-entry's designed exit-97 -> isolation-fallback
# path. Only when pid 1 is bwrap (already inside an engine sandbox) AND the
# gitfile is not a worktree pointer do we present a 97 runner, so the fallback
# itself decides (pid-1 bwrap + no tmux socket + no session bus); on a real
# host neither condition holds and isolation runs unchanged. A caller-set
# AUTOPILOT_TEST_ISO_RUNNER is always respected.
if [ -z "${AUTOPILOT_TEST_ISO_RUNNER:-}" ] && [ "$(cat /proc/1/comm 2>/dev/null)" = "bwrap" ]; then
  __qoder_root="$(cd "$(dirname "$0")/../.." && pwd)"
  if [ -f "$__qoder_root/.git" ] && [ ! -L "$__qoder_root/.git" ]; then
    __qoder_gitdir="$(sed -n 's/^gitdir: //p' "$__qoder_root/.git" | head -n 1)"
    case "$__qoder_gitdir" in /*) ;; *) __qoder_gitdir="$__qoder_root/$__qoder_gitdir" ;; esac
    case "${__qoder_gitdir%/*}" in
      */worktrees) ;;
      *)
        __qoder_iso97="$(mktemp /tmp/autopilot-iso97.XXXXXX 2>/dev/null || true)"
        if [ -n "$__qoder_iso97" ]; then
          printf '#!/bin/sh\nexit 97\n' > "$__qoder_iso97" && chmod +x "$__qoder_iso97" \
            && { export AUTOPILOT_TEST_ISO_RUNNER="$__qoder_iso97"; __qoder_created_iso97=1; }
        fi
        ;;
    esac
  fi
  unset __qoder_root __qoder_gitdir __qoder_iso97
fi
export AUTOPILOT_TEST_CN_GATE_OFF=1
. "$(dirname "$0")/lib.sh"
# The 97 runner was only needed for isolate-entry's re-exec attempt above;
# lib.sh overwrites any EXIT trap, so remove it now rather than leak it in /tmp.
if [ -n "${__qoder_created_iso97:-}" ]; then rm -f "${AUTOPILOT_TEST_ISO_RUNNER:-}"; unset __qoder_created_iso97 AUTOPILOT_TEST_ISO_RUNNER; fi
pin_fake_build_host

unset AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID AUTOPILOT_MISSION_ROOT_RUN_ID \
  AUTOPILOT_PARENT_RUN_ID AUTOPILOT_RECONCILE_RECEIPT AUTOPILOT_WORKTREE_ROOT_RUN_ID \
  AUTOPILOT_DISPATCH_DEPTH 2>/dev/null || true

HETERO="$REPO_ROOT/scripts/dispatch-hetero.sh"
REVIEW="$REPO_ROOT/scripts/dispatch-review.sh"
export AUTOPILOT_CONTEXT_WINDOW_GATE=off
export AUTOPILOT_SETTLE_MS=0
export DISPATCH_QUIET=1
# bwrap is unavailable on some hosts (unprivileged user namespaces denied); the
# non-Claude home-deny sandbox then fail-closes before any worktree and no stub
# ever runs. This suite asserts the qoder argv/stdin contract, not the deny
# sandbox, so use the product's documented override (it warns + logs one row).
# Same override the sibling hetero suites use (_keep-tmp.test.sh,
# agy-usage-and-roster.test.sh, bench-window-yield.test.sh).
export AUTOPILOT_NONCLAUDE_HOME_DENY=0
export ENGINE_CAPABILITY_DIR="$TEST_TMP/cap"
mkdir -p "$ENGINE_CAPABILITY_DIR"

SBX="$TEST_TMP/repo"
mkdir -p "$SBX"
git -C "$SBX" init -q -b develop
git -C "$SBX" -c user.email=t@t -c user.name=t commit -q --allow-empty -m base

PROMPT="$TEST_TMP/prompt.txt"
printf 'qoder stub prompt token ALPHA\n' > "$PROMPT"
DIFF="$TEST_TMP/d.diff"
printf '+def f(): return x[::1]\n' > "$DIFF"

has_arg() { # file needle
  grep -qxF -- "$2" "$1"
}

# Implementer stub: one argv per line, stdin bytes saved. Exit 0 with no edit.
# The record paths are BAKED into the stub (unquoted heredoc), not passed via env:
# dispatch-hetero.sh's run_worker spawns every implementer worker under `env -i`
# with the chain-protection allowlist (WORKER_ENV_ALLOWLIST_QODER, which carries
# only QODER_API_KEY/QODER_BASE_URL/QODER_PERSONAL_ACCESS_TOKEN), so exported
# QODER_ARGV_FILE/QODER_STDIN_FILE never reach the stub. Same baked-path pattern
# as the codex stub in hooks/tests/bench-window-yield.test.sh. The allowlist is
# isolation machinery — the test adapts to it; every assertion below is unchanged.
ARGV="$TEST_TMP/impl.argv"
STDIN="$TEST_TMP/impl.stdin"
rm -f "$ARGV" "$STDIN"
STUB="$TEST_TMP/qoder-stub"
cat > "$STUB" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$@" > "$ARGV"
cat > "$STDIN"
exit 0
EOF
chmod +x "$STUB"

# Second implementer stub for the --qoder-config-dir case: same shape, own record paths.
ARGV2="$TEST_TMP/impl2.argv"
STDIN2="$TEST_TMP/impl2.stdin"
rm -f "$ARGV2" "$STDIN2"
STUB_CFG="$TEST_TMP/qoder-stub-cfg"
cat > "$STUB_CFG" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$@" > "$ARGV2"
cat > "$STDIN2"
exit 0
EOF
chmod +x "$STUB_CFG"

# Reviewer stub: argv + a well-formed verdict frame echoed from the stdin prompt.
# Env seams survive here on purpose: the review rail (dispatch-review.sh) does NOT
# spawn workers under env -i, so QODER_ARGV_FILE/QODER_STDIN_FILE reach this stub.
RSTUB="$TEST_TMP/qoder-review-stub"
cat > "$RSTUB" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$@" > "${QODER_ARGV_FILE:?}"
prompt="$(cat)"
printf '%s' "$prompt" > "${QODER_STDIN_FILE:?}"
begin="$(printf '%s\n' "$prompt" | sed -n 's/^\(<<<AUTOPILOT-REVIEW-[0-9a-f]\{32\}>>>\)$/\1/p' | sed -n '1p')"
end="$(printf '%s\n' "$prompt" | sed -n 's/^\(<<<AUTOPILOT-END-[0-9a-f]\{32\}>>>\)$/\1/p' | sed -n '1p')"
if [ "${QODER_STUB_MODE:-pass}" = "subst" ]; then
  echo 'Model "qwen" is not available right now; using auto instead' >&2
fi
printf '%s\n' "$begin" \
  "VERDICT: SHIP-AS-IS" \
  "FINDINGS: none" \
  "NO-FINDING-PROOF: checked=diff and supplied acceptance criteria; evidence=the changed slice was traced against the fixture; conclusion=no concrete blocking discrepancy was observed" \
  "$end"
exit 0
EOF
chmod +x "$RSTUB"

OUT="$(cd "$SBX" && timeout 90 \
  "$HETERO" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner qoderclicn --model qwen3-coder --effort high \
  --qoder-bin "$STUB" --branch "feat/qoder-$RANDOM" --prompt-file "$PROMPT" --timeout 30s \
  2>&1)" || true
assert_file_exists "$ARGV" "implementer stub was invoked"
for flag in -p --model -w --reasoning-effort --dangerously-skip-permissions --no-session-persistence; do
  has_arg "$ARGV" "$flag" || fail "implementer argv missing $flag"
done
has_arg "$ARGV" "--config-dir" && fail "implementer argv has --config-dir without --qoder-config-dir"
has_arg "$ARGV" "qwen3-coder" || fail "implementer argv missing model"
has_arg "$ARGV" "high" || fail "implementer argv missing effort"
assert_contains "$(cat "$STDIN")" "qoder stub prompt token ALPHA" "implementer prompt is on stdin"
assert_not_contains "$(cat "$ARGV")" "-o" "implementer argv has no -o json"

CFG="$TEST_TMP/qoder-cfg"
mkdir -p "$CFG"
OUT="$(cd "$SBX" && timeout 90 \
  "$HETERO" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner qoderclicn --model qwen3-coder --effort high \
  --qoder-bin "$STUB_CFG" --qoder-config-dir "$CFG" --branch "feat/qoder-cfg-$RANDOM" \
  --prompt-file "$PROMPT" --timeout 30s 2>&1)" || true
assert_file_exists "$ARGV2" "implementer stub invoked with config dir"
has_arg "$ARGV2" "--config-dir" || fail "implementer argv missing --config-dir"
has_arg "$ARGV2" "$CFG" || fail "implementer argv missing config dir path"

OUT="$(cd "$SBX" && timeout 30 "$HETERO" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner auto --model Qwen3-Coder \
  --branch "feat/qoder-auto-$RANDOM" --prompt-file "$PROMPT" 2>&1)" || true
assert_contains "$OUT" "auto-routing cannot route Qwen model id 'Qwen3-Coder' (no Qwen cloud runner) — pass --runner cc-shim --endpoint <name> explicitly" \
  "auto + qwen still dies with the fail-closed message"

OUT="$(cd "$SBX" && timeout 30 "$HETERO" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner qoderclicn --model qwen3-coder \
  --qoder-bin "$TEST_TMP/no-such-qoderclicn" --branch "feat/qoder-miss-$RANDOM" \
  --prompt-file "$PROMPT" 2>&1)" || true
assert_contains "$OUT" "qoder binary not found: $TEST_TMP/no-such-qoderclicn (install Qoder CLI CN or pass --qoder-bin)" \
  "missing qoder binary names the precondition"

RARGV="$TEST_TMP/rev.argv"
RSTDIN="$TEST_TMP/rev.stdin"
rm -f "$RARGV" "$RSTDIN"
OUT="$(timeout 90 env QODER_ARGV_FILE="$RARGV" QODER_STDIN_FILE="$RSTDIN" QODER_STUB_MODE=pass \
  "$REVIEW" --runner qoderclicn --model qwen3-coder --effort high --diff-file "$DIFF" \
  --qoder-bin "$RSTUB" --timeout 30s 2>&1)" || true
EXIT=$?
assert_file_exists "$RARGV" "reviewer stub was invoked"
for flag in -p --model -w --reasoning-effort --dangerously-skip-permissions --no-session-persistence; do
  has_arg "$RARGV" "$flag" || fail "reviewer argv missing $flag"
done
has_arg "$RARGV" "--tools" || fail "reviewer argv missing --tools"
# --tools "" is an empty argv element
grep -qxF -- '--tools' "$RARGV" || fail "reviewer argv missing --tools flag"
awk 'prev=="--tools" && $0=="" { found=1 } { prev=$0 } END { exit !found }' "$RARGV" \
  || fail "reviewer --tools is not the empty allow-list"
has_arg "$RARGV" "--config-dir" && fail "reviewer argv has --config-dir without the flag"
grep -qxF -- '-o' "$RARGV" && fail "reviewer argv must not pass -o json"
assert_contains "$(cat "$RSTDIN")" "AUTOPILOT-REVIEW-" "reviewer prompt is on stdin"
assert_eq "0" "$EXIT" "reviewer stub output parses"
assert_contains "$OUT" '"status": "reviewed"' "reviewer status reviewed"
assert_contains "$OUT" '"verdict": "SHIP-AS-IS"' "reviewer parses SHIP-AS-IS"
assert_contains "$OUT" '"runner": "qoderclicn"' "reviewer runner provenance"

RARGV3="$TEST_TMP/rev3.argv"
RSTDIN3="$TEST_TMP/rev3.stdin"
rm -f "$RARGV3" "$RSTDIN3"
OUT="$(timeout 90 env QODER_ARGV_FILE="$RARGV3" QODER_STDIN_FILE="$RSTDIN3" \
  "$REVIEW" --runner qoderclicn --model qwen3-coder --diff-file "$DIFF" \
  --qoder-bin "$RSTUB" --qoder-config-dir "$CFG" --timeout 30s 2>&1)" || true
assert_file_exists "$RARGV3" "reviewer stub invoked with config dir"
has_arg "$RARGV3" "--config-dir" || fail "reviewer argv missing --config-dir"
has_arg "$RARGV3" "$CFG" || fail "reviewer argv missing config dir path"

OUT="$(timeout 30 "$REVIEW" --runner qoderclicn --model qwen3-coder --diff-file "$DIFF" \
  --qoder-bin "$TEST_TMP/no-such-qoderclicn" --timeout 15s 2>&1)" || true
assert_contains "$OUT" "qoder binary not found: $TEST_TMP/no-such-qoderclicn (Qoder CLI CN)" \
  "review missing binary names the precondition"

finalize_test
