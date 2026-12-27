#!/usr/bin/env bash
# gate-block-hint.test.sh — Fleet-Task 01M803Z0SF3MQG07WYWH3TH25T. Every gate block/deny
# message carries one fix sentence and one doc reference (hooks/lib/gate-hint.js), and
# every cited doc resolves in the tree. The audit is hooks/tests/lib/gate-block-hint-audit.js;
# its INVENTORY is the contract (one anchor per block site).
#
# Negative controls (red before green, references/evidence-discipline.md §58):
#   1. a gate file with one gateHint() tail stripped -> audit RED, names the file;
#   2. a gateHint() citing a doc that does not exist -> audit RED, "does not resolve".
#
# ── Rule-4 seam: host lacks the isolation capability this suite's entry needs ──
# Every question below is a read-only scan (the node audit over the real tree,
# plus symlinked mutant copies under the test sandbox), but lib.sh's isolation
# gate runs before any of them: isolate-entry.sh re-executes this file inside
# scripts/isolated-run.sh and propagates any exit that is not 97. A host that
# refuses nested namespaces makes the runner exit 97, and isolate-entry's own
# engine-sandbox fallback (isolation-fallback.sh: pid 1 is bwrap, no tmux
# socket, no session bus) then lets the questions run unisolated. The exam
# sandbox hits a different wall: the worktree .git points at a gitdir that is
# not <common>/worktrees/<single-name>, so the runner refuses the git metadata
# and exits 2 BEFORE its bwrap probe — isolate-entry only falls back on 97, so
# the suite would die at exit 2 with zero questions run. Per the fleet rule for
# host-environment gaps (namespaces refused, for example): ask the real runner
# whether it can start for this worktree, and on an explicit refusal (exit 2 —
# the runner's documented refuse code) while the engine-sandbox conditions
# hold, mark this process as already-re-executed (AUTOPILOT_ISO_SELF_REEXEC)
# so isolate-entry skips its re-exec and takes its own exit-97 fallback path
# below — every question then runs unisolated, exactly as on a 97. This never
# skips the audit: a refusal outside the engine sandbox leaves the flag unset,
# so lib.sh propagates exit 2 and fails closed; every other outcome falls
# through to lib.sh unchanged.
__gbh_dir="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd)"
[ -n "$__gbh_dir" ] || { printf 'gate-block-hint.test.sh: cannot resolve its own directory\n' >&2; exit 1; }
__gbh_root="$(cd "$__gbh_dir/../.." && pwd)"
__gbh_probe_rc=""
if [ "$(timeout 10 bash "$__gbh_dir/lib/iso-verified.sh" 2>/dev/null || true)" != "1" ] \
  && [ -f "$__gbh_root/scripts/isolated-run.sh" ] && [ -f "$__gbh_dir/isolation-fallback.sh" ]; then
  # Not inside verified isolation: ask the real runner (a no-op command) whether
  # it can start for this worktree. Its own refusals and probes decide, never a
  # re-implementation of its rules here.
  timeout 60 bash "$__gbh_root/scripts/isolated-run.sh" --workdir "$__gbh_root" -- true >/dev/null 2>&1
  __gbh_probe_rc=$?
  if [ "$__gbh_probe_rc" -eq 2 ] && bash "$__gbh_dir/isolation-fallback.sh" >/dev/null 2>&1; then
    # Engine sandbox only: let isolate-entry's own fallback run the questions
    # unisolated instead of propagating the runner's exit-2 refusal. The flag
    # must stay exported when lib.sh is sourced below.
    export AUTOPILOT_ISO_SELF_REEXEC=1
  fi
fi
unset __gbh_dir __gbh_root __gbh_probe_rc

. "$(dirname "$0")/lib.sh"

AUDIT="$REPO_ROOT/hooks/tests/lib/gate-block-hint-audit.js"

# --- green control on the real tree ---
OUT="$(node "$AUDIT" "$HOOKS_DIR" "$REPO_ROOT" 2>&1 < /dev/null)"; RC=$?
assert_exit_code "$RC" 0 "real tree: every gate block site carries a gateHint() fix+doc tail and every cited doc resolves"
assert_contains "$OUT" "AUDIT GREEN (gate-block-hint)" "audit prints GREEN with the site count"

# --- negative control 1: one fix+doc tail stripped from a block message ---
# (the depth0-delegate-gate rm-var-target deny loses its gateHint(); the audit must go red
# and name the file — a stripped gate message is exactly the defect this gate blocks.)
NEG1="$TEST_TMP/neg-stripped"
mkdir -p "$NEG1"
for f in "$HOOKS_DIR"/*; do ln -s "$f" "$NEG1/$(basename "$f")"; done
rm "$NEG1/depth0-delegate-gate.js"
cp "$HOOKS_DIR/depth0-delegate-gate.js" "$NEG1/depth0-delegate-gate.js"
sed_mutate "$NEG1/depth0-delegate-gate.js" \
  "s| + gateHint('先展開變數確認範圍，再對顯式路徑執行 rm -r', 'hooks/README.md')||" \
  || { echo "FATAL [$TEST_NAME] negative control 1 not applied (mutation missed its anchor)" >&2; exit 1; }
grep -vq "先展開變數確認範圍" "$NEG1/depth0-delegate-gate.js" \
  || { echo "FATAL [$TEST_NAME] negative control 1 strip did not take effect" >&2; exit 1; }
OUT="$(node "$AUDIT" "$NEG1" "$REPO_ROOT" 2>&1 < /dev/null)"; RC=$?
assert_neq "$RC" 0 "negative control 1: audit is RED when a block message loses its fix+doc tail"
assert_contains "$OUT" "depth0-delegate-gate.js" "negative control 1: audit names the stripped gate file"
assert_contains "$OUT" "recursive rm on \$VAR target" "negative control 1: audit names the stripped block site"

# --- negative control 2: a gateHint() citing a doc that does not exist ---
NEG2="$TEST_TMP/neg-doc"
mkdir -p "$NEG2"
for f in "$HOOKS_DIR"/*; do ln -s "$f" "$NEG2/$(basename "$f")"; done
rm "$NEG2/per-turn-gate.js"
cp "$HOOKS_DIR/per-turn-gate.js" "$NEG2/per-turn-gate.js"
sed_mutate "$NEG2/per-turn-gate.js" "s|'hooks/README.md'|'docs/guide/does-not-exist.md'|" \
  || { echo "FATAL [$TEST_NAME] negative control 2 not applied (mutation missed its anchor)" >&2; exit 1; }
OUT="$(node "$AUDIT" "$NEG2" "$REPO_ROOT" 2>&1 < /dev/null)"; RC=$?
assert_neq "$RC" 0 "negative control 2: audit is RED when a cited doc does not exist"
assert_contains "$OUT" "does not resolve" "negative control 2: audit reports the missing doc"
assert_contains "$OUT" "docs/guide/does-not-exist.md" "negative control 2: audit prints the bad doc path"

# --- negative control 3: earlier block site in a multi-site file loses its gateHint() ---
NEG3="$TEST_TMP/neg-earlier-site"
mkdir -p "$NEG3"
for f in "$HOOKS_DIR"/*; do ln -s "$f" "$NEG3/$(basename "$f")"; done
cp --remove-destination "$HOOKS_DIR/exec-boundary.js" "$NEG3/exec-boundary.js"
sed_mutate "$NEG3/exec-boundary.js" \
  "s|gateHint('改在 feature 分支上改完再推；保護 ref 不接受 force-push', 'CLAUDE.md')|''|" \
  || { echo "FATAL [$TEST_NAME] negative control 3 not applied (mutation missed its anchor)" >&2; exit 1; }
OUT="$(node "$AUDIT" "$NEG3" "$REPO_ROOT" 2>&1 < /dev/null)"; RC=$?
assert_neq "$RC" 0 "negative control 3: audit is RED when an earlier site in a multi-site file loses its gateHint()"
assert_contains "$OUT" "exec-boundary.js" "negative control 3: audit names exec-boundary.js"
assert_contains "$OUT" "E1 protected-ref force-push" "negative control 3: audit names the stripped earlier site"

# --- negative control 4: a gateHint() in hooks/lib/ citing a doc that does not exist ---
NEG4="$TEST_TMP/neg-lib-doc"
mkdir -p "$NEG4/lib"
for f in "$HOOKS_DIR"/*; do
  base="$(basename "$f")"
  [ "$base" = "lib" ] && continue
  ln -s "$f" "$NEG4/$base"
done
for f in "$HOOKS_DIR/lib"/*; do ln -s "$f" "$NEG4/lib/$(basename "$f")"; done
rm "$NEG4/lib/ask-guard.js"
cp "$HOOKS_DIR/lib/ask-guard.js" "$NEG4/lib/ask-guard.js"
sed_mutate "$NEG4/lib/ask-guard.js" "s|'docs/dev/decision-cli.md'|'docs/guide/missing-lib-doc.md'|" \
  || { echo "FATAL [$TEST_NAME] negative control 4 not applied (mutation missed its anchor)" >&2; exit 1; }
OUT="$(node "$AUDIT" "$NEG4" "$REPO_ROOT" 2>&1 < /dev/null)"; RC=$?
assert_neq "$RC" 0 "negative control 4: audit is RED when a hooks/lib/ gateHint() cites a missing doc"
assert_contains "$OUT" "does not resolve" "negative control 4: audit reports the missing doc"
assert_contains "$OUT" "docs/guide/missing-lib-doc.md" "negative control 4: audit prints the bad doc path"

# --- negative control 5: unrelated later hint cannot cover the last site ---
NEG5="$TEST_TMP/neg-last-site"
mkdir -p "$NEG5"
for f in "$HOOKS_DIR"/*; do ln -s "$f" "$NEG5/$(basename "$f")"; done
cp --remove-destination "$HOOKS_DIR/per-turn-gate.js" "$NEG5/per-turn-gate.js"
sed_mutate "$NEG5/per-turn-gate.js" "s|gateHint('先修好 verifier 指出的問題（或恢復它的執行環境）再結束 turn', 'hooks/README.md')|''|" \
  || { echo "FATAL [$TEST_NAME] negative control 5 mutation missed" >&2; exit 1; }
printf "\n gateHint('unrelated', 'hooks/README.md');\n" >> "$NEG5/per-turn-gate.js"
OUT="$(node "$AUDIT" "$NEG5" "$REPO_ROOT" 2>&1 < /dev/null)"; RC=$?
assert_neq "$RC" 0 "negative control 5: a later unrelated hint cannot cover the last block site"
assert_contains "$OUT" "per-turn verifier block" "negative control 5: audit names the last site"

finalize_test
