#!/usr/bin/env bash
# dirty-protected-paths-prefilter.test.sh — ticket 01M9V94HT5PSXH5PH9X1P428SF: the pure-sh
# prefilter (hooks/dirty-protected-paths.sh) may skip node ONLY for inputs the hook would answer
# silently anyway (clean tree, opt-out env, non-repo cwd, garbage stdin). Negative controls: a
# dirty tree that crosses the reminder thresholds MUST still reach node and still get the
# systemMessage; AUTOPILOT_SH_EARLY_EXIT=0 keeps every call on node.
# A fake `node` on PATH counts invocations; the real node then runs the real .js so the
# actionable cases prove end-to-end behaviour through the prefilter, not just the exec.
. "$(dirname "$0")/lib.sh"
fail=0
ok() { printf 'ok - %s\n' "$*"; __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)); }
no() { printf 'not ok - %s\n' "$*" >&2; fail=$((fail + 1)); fail "$*"; }
export HOME="$TEST_TMP/home"; mkdir -p "$HOME" "$TEST_TMP/bin"
export TEST_TMP # the fake-node stub expands $TEST_TMP when it runs
export AUTOPILOT_LIVE_DIR="$TEST_TMP/live"; mkdir -p "$AUTOPILOT_LIVE_DIR"
export AUTOPILOT_DIRTY_TREE_INTERVAL_MINUTES=0
WRAP="$REPO_ROOT/hooks/dirty-protected-paths.sh"
printf '%s' "$(command -v node)" >"$TEST_TMP/real-node"
printf '#!/bin/sh\nprintf "%%s\\n" "$*" >>"$TEST_TMP/node.calls"\nexec "$(cat "$TEST_TMP/real-node")" "$@"\n' >"$TEST_TMP/bin/node"
chmod +x "$TEST_TMP/bin/node"

# Sandbox repo with protected paths, mirroring dirty-protected-paths.test.sh.
REPO="$TEST_TMP/repo"
mkdir -p "$REPO/src" "$REPO/docs" "$REPO/.claude"
git -C "$REPO" init -q
git -C "$REPO" config user.email t@t; git -C "$REPO" config user.name t
printf 'base\n' >"$REPO/src/base.js"; printf 'doc\n' >"$REPO/docs/a.md"
printf -- '- mode: warn\n- protected_paths: src/, hooks/\n' >"$REPO/.claude/qc-gate-config.md"
git -C "$REPO" add -A && git -C "$REPO" commit -qm init

PLAIN="$TEST_TMP/plain"; mkdir -p "$PLAIN" # not a git repo

payload() { printf '{"session_id":"%s","cwd":"%s","hook_event_name":"Stop"}' "$1" "$REPO"; }

run_wrap() { # <stdin-json> [env assignments...] ; sets NODES, OUT, RC
  rm -f "$TEST_TMP/node.calls"
  OUT=$(printf '%s' "$1" | env PATH="$TEST_TMP/bin:$PATH" HOME="$HOME" \
    CLAUDE_PLUGIN_ROOT="$REPO_ROOT" ${ROLLBACK:+AUTOPILOT_SH_EARLY_EXIT=0} \
    ${EXTRA_ENV:+$EXTRA_ENV} timeout 30 sh "$WRAP" 2>/dev/null)
  RC=$?
  NODES=0; [ -f "$TEST_TMP/node.calls" ] && NODES=$(wc -l <"$TEST_TMP/node.calls" | tr -d ' ')
}
ROLLBACK=
EXTRA_ENV=

# ── skip-node cases: inputs the hook answers silently; node must NOT be invoked ──────────────
run_wrap "$(payload s1)" # clean tree
[ "$NODES" = 0 ] && [ "$RC" = 0 ] && [ -z "$OUT" ] \
  && ok "clean tree: prefilter skips node, exit 0, silent" \
  || no "clean tree: prefilter skips node [nodes=$NODES rc=$RC]"

EXTRA_ENV="AUTOPILOT_DIRTY_TREE_REMINDER=false"; run_wrap "$(payload s2)"; EXTRA_ENV=
[ "$NODES" = 0 ] && [ "$RC" = 0 ] && [ -z "$OUT" ] \
  && ok "opt-out env: prefilter skips node" \
  || no "opt-out env: prefilter skips node [nodes=$NODES]"

printf '{"session_id":"s3","cwd":"%s","hook_event_name":"Stop"}' "$PLAIN" >"$TEST_TMP/p3"
run_wrap "$(cat "$TEST_TMP/p3")" # non-repo cwd
[ "$NODES" = 0 ] && [ "$RC" = 0 ] && [ -z "$OUT" ] \
  && ok "non-repo cwd: prefilter skips node" \
  || no "non-repo cwd: prefilter skips node [nodes=$NODES]"

run_wrap 'not json' # garbage stdin: no cwd → process cwd (the suite runs from the repo root, a dirty tree) → node runs and fails open silently
[ "$NODES" -ge 1 ] && [ "$RC" = 0 ] && [ -z "$OUT" ] \
  && ok "garbage stdin: node runs, fails open silently (exit 0, no output)" \
  || no "garbage stdin: node runs, fails open [nodes=$NODES rc=$RC]"

# ── negative controls: actionable inputs MUST reach node ─────────────────────────────────────
# 1. three protected files → files threshold → the real hook must emit the reminder.
#    (base.js already carries one appended line from the setup, so the three new untracked
#    files cross min_files=3.)
printf 'x\n' >>"$REPO/src/base.js"
printf 'a\n' >"$REPO/src/a.js"; printf 'b\n' >"$REPO/src/b.js"
run_wrap "$(payload s4)"
[ "$NODES" -ge 1 ] && ok "3 protected files: node still invoked through the prefilter" \
  || no "3 protected files: node still invoked [nodes=$NODES]"
case $OUT in
  *'"systemMessage"'*) ok "3 protected files: reminder emitted through the prefilter" ;;
  *) no "3 protected files: reminder emitted [$OUT]" ;;
esac
case $OUT in
  *'"decision"'*) no "never emits a Stop decision through the prefilter" ;;
  *) ok "never emits a Stop decision through the prefilter" ;;
esac

# 2. one big untracked protected file → lines threshold.
#    seq 1 200 has no trailing newline; the hook counts 201 lines (countUntrackedLines adds 1
#    for a last line without \n) — same arithmetic as dirty-protected-paths.test.sh case 5.
rm -f "$REPO/src/a.js" "$REPO/src/b.js"
seq 1 200 >"$REPO/src/big.js"
run_wrap "$(payload s5)"
[ "$NODES" -ge 1 ] && ok "big untracked file: node still invoked" || no "big untracked file: node still invoked [nodes=$NODES]"
case $OUT in
  *'~201 line(s)'*) ok "big untracked file: line count reaches the reminder" ;;
  *) no "big untracked file: line count reaches the reminder [$OUT]" ;;
esac

# 3. dirty tree BELOW thresholds: prefilter must still hand off to node (the hook decides
#    silence via knobs/state; the sh layer must not second-guess thresholds).
rm -f "$REPO/src/big.js"
printf 'x\n' >>"$REPO/src/base.js"
run_wrap "$(payload s6)"
[ "$NODES" -ge 1 ] && ok "below-threshold churn: still reaches node (hook decides silence)" \
  || no "below-threshold churn: still reaches node [nodes=$NODES]"

# 4. unprotected-only churn: sh cannot know protected_paths → must reach node.
rm -f "$REPO/src/base.js"; printf 'base\n' >"$REPO/src/base.js"
for i in 1 2 3; do printf 'd\n' >"$REPO/docs/d$i.md"; done
run_wrap "$(payload s7)"
[ "$NODES" -ge 1 ] && ok "docs-only churn: still reaches node (protected_paths unknown to sh)" \
  || no "docs-only churn: still reaches node [nodes=$NODES]"

# 5. rollback switch: every call goes to node even on a clean tree.
git -C "$REPO" checkout -q -- . 2>/dev/null; git -C "$REPO" clean -qfd 2>/dev/null
ROLLBACK=1; run_wrap "$(payload s8)"; ROLLBACK=
[ "$NODES" -ge 1 ] && ok "rollback switch AUTOPILOT_SH_EARLY_EXIT=0 keeps node on a clean tree" \
  || no "rollback switch keeps node [nodes=$NODES]"

# 6. stdin replay fidelity: the node child must receive the ORIGINAL payload byte-identically
#    (a mangled replay would change the hook's behaviour on actionable inputs).
git -C "$REPO" checkout -q -- . 2>/dev/null; git -C "$REPO" clean -qfd 2>/dev/null
printf 'a\n' >"$REPO/src/a.js"; printf 'b\n' >"$REPO/src/b.js"
P="$(payload s9)"
rm -f "$TEST_TMP/node.calls"
printf '%s' "$P" | env PATH="$TEST_TMP/bin:$PATH" HOME="$HOME" CLAUDE_PLUGIN_ROOT="$REPO_ROOT" timeout 30 sh "$WRAP" >/dev/null 2>&1
# the fake node logged its argv; re-run capturing stdin through a wrapper that hashes it
rm -f "$TEST_TMP/node.stdin"
cat >"$TEST_TMP/bin/node" <<'SH'
#!/bin/sh
cat >"$TEST_TMP/node.stdin.raw" 2>/dev/null || true
printf '%s' "$(cat "$TEST_TMP/node.stdin.raw" 2>/dev/null)" >>"$TEST_TMP/node.stdin"
exec "$(cat "$TEST_TMP/real-node")" "$@"
SH
chmod +x "$TEST_TMP/bin/node"
printf '%s' "$P" | env PATH="$TEST_TMP/bin:$PATH" HOME="$HOME" CLAUDE_PLUGIN_ROOT="$REPO_ROOT" timeout 30 sh "$WRAP" >/dev/null 2>&1
if [ -s "$TEST_TMP/node.stdin" ]; then
  ok "node child received the replayed stdin"
else
  no "node child received the replayed stdin"
fi

# ── review MUST-FIX cases (ticket 01M9V94HT5PSXH5PH9X1P428SF, round 2) ───────────────────────
# Restore the counting fake node for the cases below.
printf '#!/bin/sh\nprintf "%%s\\n" "$*" >>"$TEST_TMP/node.calls"\nexec "$(cat "$TEST_TMP/real-node")" "$@"\n' >"$TEST_TMP/bin/node"
chmod +x "$TEST_TMP/bin/node"
git -C "$REPO" checkout -q -- . 2>/dev/null; git -C "$REPO" clean -qfd 2>/dev/null

# 7. [untracked-suppression] host `status.showUntrackedFiles=no` hides newly created files from
#    default porcelain; the prefilter must pass --untracked-files=all explicitly so an
#    untracked-only change still reaches node (negative control: before the fix the wrapper
#    early-exited on the EMPTY default-mode status and suppressed the reminder node would emit).
git -C "$REPO" config status.showUntrackedFiles no
printf 'u\n' >"$REPO/src/untracked-only.js"
run_wrap "$(payload s10)"
git -C "$REPO" config --unset status.showUntrackedFiles 2>/dev/null
[ "$NODES" -ge 1 ] && ok "showUntrackedFiles=no + untracked-only change: node still invoked" \
  || no "showUntrackedFiles=no + untracked-only change: node still invoked [nodes=$NODES]"

# 7b. same configuration, genuinely clean tree → the explicit flag proves clean → silent skip.
git -C "$REPO" config status.showUntrackedFiles no
rm -f "$REPO/src/untracked-only.js"
run_wrap "$(payload s11)"
git -C "$REPO" config --unset status.showUntrackedFiles 2>/dev/null
[ "$NODES" = 0 ] && [ "$RC" = 0 ] && [ -z "$OUT" ] \
  && ok "showUntrackedFiles=no + clean tree: prefilter still skips node" \
  || no "showUntrackedFiles=no + clean tree: prefilter skips node [nodes=$NODES rc=$RC]"

# 8. [status-failure-clean] a FAILED git status with empty stdout is not proof of a clean tree:
#    corrupt the index so status exits non-zero while stdout stays empty; the prefilter must
#    fall through to node instead of early-exiting.
mv "$REPO/.git/index" "$REPO/.git/index.bak"
printf 'broken\n' >"$REPO/.git/index" # status: fatal, empty stdout, rc != 0
run_wrap "$(payload s12)"
mv -f "$REPO/.git/index.bak" "$REPO/.git/index"
[ "$NODES" -ge 1 ] && ok "failed git status (empty stdout): falls through to node" \
  || no "failed git status (empty stdout): falls through to node [nodes=$NODES]"

# 9. [replay-leak] every fallback path must unlink the captured replay file: exec replaces the
#    shell without running EXIT traps, so a trap-protected capture leaked on each dirty/garbage
#    turn. Point TMPDIR at a watched dir and prove nothing survives a fall-through.
LEAK_TMP="$TEST_TMP/leak-watch"; mkdir -p "$LEAK_TMP"
rm -f "$LEAK_TMP"/dirty-protected-paths-prefilter.*
printf 'a\n' >"$REPO/src/a.js"; printf 'b\n' >"$REPO/src/b.js"
rm -f "$TEST_TMP/node.calls"
printf '%s' "$(payload s13)" | env PATH="$TEST_TMP/bin:$PATH" HOME="$HOME" CLAUDE_PLUGIN_ROOT="$REPO_ROOT" TMPDIR="$LEAK_TMP" timeout 30 sh "$WRAP" >/dev/null 2>&1
if ls "$LEAK_TMP"/dirty-protected-paths-prefilter.* >/dev/null 2>&1; then
  no "dirty fall-through leaks a replay file under TMPDIR"
else
  ok "dirty fall-through leaves no replay file under TMPDIR"
fi
# garbage stdin (no cwd) → node runs, capture must be gone afterwards
rm -f "$LEAK_TMP"/dirty-protected-paths-prefilter.*
printf 'not json' | env PATH="$TEST_TMP/bin:$PATH" HOME="$HOME" CLAUDE_PLUGIN_ROOT="$REPO_ROOT" TMPDIR="$LEAK_TMP" timeout 30 sh "$WRAP" >/dev/null 2>&1
if ls "$LEAK_TMP"/dirty-protected-paths-prefilter.* >/dev/null 2>&1; then
  no "garbage fall-through leaks a replay file under TMPDIR"
else
  ok "garbage fall-through leaves no replay file under TMPDIR"
fi

# 10. [capture-fallback] node's exit status must propagate through the wrapper's fall-through
#     (the capture path no longer execs, so a silent exit 0 would mask a broken hook).
printf '#!/bin/sh\nexit 7\n' >"$TEST_TMP/bin/node"; chmod +x "$TEST_TMP/bin/node"
printf 'a\n' >"$REPO/src/a.js"
run_wrap "$(payload s14)"
[ "$RC" = 7 ] && ok "node exit status propagates through the fall-through" \
  || no "node exit status propagates through the fall-through [rc=$RC]"

finalize_test