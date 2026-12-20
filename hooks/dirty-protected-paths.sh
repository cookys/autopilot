#!/bin/sh
# dirty-protected-paths.sh — pure-sh prefilter for hooks/dirty-protected-paths.js (Stop / SessionEnd).
# Fleet ticket 01M9V94HT5PSXH5PH9X1P428SF: the hook is advisory-only and exits silently (no
# output, exit 0) on every path the common no-op turn takes. This wrapper reproduces ONLY the
# provably-silent early-exit decisions in sh, so the common turn never starts node:
#
#   1. stdin capture impossible (mktemp/cat failed) → the sh layer cannot prove what the hook
#      would have read → fall through to node (readPayload there fail-opens on unreadable stdin)
#   2. rollback switch AUTOPILOT_SH_EARLY_EXIT=0 → exec node unchanged (old behaviour)
#   3. opt-out env (AUTOPILOT_DIRTY_TREE_REMINDER=false/0/off/no) → silent return (env checked
#      BEFORE the config file, same as main(): `userCfg.dirty_tree_reminder === false` in
#      config.json can only ever ADD silence, never remove it)
#   4. payload is a JSON object whose `"cwd"` is a plain string (parse gate below) AND that cwd
#      is not a git repo → hook's rev-parse throws → silent return
#   5. `git status --porcelain` in the payload cwd empty → the hook's
#      `--untracked-files=all` measure is also empty (normal ⊆ all), files==0 → silent return
#
# Anything the sh layer cannot PROVE silent (garbage/invalid-JSON stdin, missing or malformed
# `"cwd"`, dirty tree, missing git, unreadable status output, any doubt) falls through: node runs
# with the original stdin, so the reminder/warn cases are never filtered out. The .js stays the
# single source of truth for all decisions.
#
# Rollback switch: AUTOPILOT_SH_EARLY_EXIT=0 disables the prefilter (exec node directly).
#
# Index-mtime cache (ticket 01M9V94HT5PSXH5PH9X1P428SF, review MUST-FIX 🟠 [mtime-cache]):
# NOT SHIPPED — abandoned as unsound, per the adjudication's own escape hatch ("若 hook 會把未追蹤檔
# 算 dirty … 或放棄快取並在 commit 寫明"). The adjudicated hit condition (payload-cwd-keyed .git/index
# mtime + HEAD content + worktree-dir mtime) was probed against every dirt channel and FALSE-HITS on
# a TRACKED content edit: such an edit moves none of the three keys yet makes the tree dirty, so a
# cache recorded on a clean turn would suppress the reminder on the next dirty turn — the exact
# regression this hook exists to prevent (proven: 4-turn persistence loop, dirty? YES cache=HIT every
# turn). The hook DOES count untracked files as dirty (hooks/dirty-protected-paths.js measure uses
# --untracked-files=all), which is the adjudication's own abandonment trigger. A sound variant
# (marker-file + `find -newer` worktree walk) is not the adjudicated design and changes the clean-turn
# cost profile, so it is deferred to a PM ruling change. The prefilter above stays as reviewed.
set -u

HOOK_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
NODE_BIN="${DIRTY_PROTECTED_PATHS_NODE:-node}"

# 2. Rollback switch: never filter, just run node with the original stdin.
if [ "${AUTOPILOT_SH_EARLY_EXIT:-1}" = "0" ]; then
  exec "$NODE_BIN" "$HOOK_DIR/dirty-protected-paths.js"
fi

# 1. Capture stdin so a fall-through can replay it byte-identically.
# Capture failure is NOT silent: the sh layer cannot prove what the hook would have read, so it
# falls through to node (readPayload there fail-opens on unreadable stdin, exit 0).
SCRATCH="${TMPDIR:-/tmp}"
[ -d "$SCRATCH" ] || SCRATCH=/tmp
replay=$(mktemp "$SCRATCH/dirty-protected-paths-prefilter.XXXXXX" 2>/dev/null) || replay=""
if [ -n "$replay" ]; then
  trap 'rm -f "$replay"' EXIT INT TERM
  cat >"$replay" 2>/dev/null || true
fi

# 3. Opt-out env → hook returns silently before any git call.
case "${AUTOPILOT_DIRTY_TREE_REMINDER:-}" in
  false|False|FALSE|0|off|Off|OFF|no|No|NO)
    exit 0 ;;
esac

# 4+5. The prefilter may take a provably-silent early exit ONLY for a payload it can prove is a
# parseable JSON object carrying a usable `"cwd"` string. Any doubt — stdin unreadable, payload
# not valid JSON, missing/malformed `"cwd"` — falls through to node: readPayload there throws on
# bad JSON (fail-open, exit 0), and a missing cwd makes the hook use process.cwd(), which this
# sh layer cannot predict. The node hook stays the single source of truth for every decision.
#
# Pure-sh parse gate (no jq/python assumed):
#   a. `"cwd"` must appear exactly once — zero occurrences means the field is missing (hook would
#      use process.cwd(), unpredictable here); two or more means the payload is not the simple
#      single-object shape this layer understands. Either way: doubt → node.
#   b. The captured value must be a plain string (no escaped quotes/backslashes) — anything else
#      is not provably the cwd the hook sees.
#   c. First non-blank line starts `{` and last non-blank line ends `}` — object-shape sanity so
#      arrays, bare scalars and truncated JSON never reach the git checks. Single-line payloads
#      (the production shape) are covered by the same two checks.
# One grep extracts the value; sed/head forks only run when a usable cwd was actually captured.
if [ -n "$replay" ]; then
  cwd_key_count=$(grep -o '"cwd"[[:space:]]*:' "$replay" 2>/dev/null | wc -l || true)
  [ "$cwd_key_count" = "1" ] || cwd_key_count=""
fi
cwd=""
if [ -n "$cwd_key_count" ]; then
  cwd=$(grep -o '"cwd"[[:space:]]*:[[:space:]]*"[^"\\]*"' "$replay" 2>/dev/null | head -n 1 | sed 's/.*:[[:space:]]*"//; s/"$//')
  first=$(sed 's/^[[:space:]]*//' "$replay" 2>/dev/null | grep -v '^$' | head -n 1)
  last=$(sed 's/[[:space:]]*$//' "$replay" 2>/dev/null | grep -v '^$' | tail -n 1)
  case "$first" in
    \{*) : ;;
    *) cwd="" ;;
  esac
  case "$last" in
    *\}) : ;;
    *) cwd="" ;;
  esac
fi

if [ -n "$cwd" ] && [ -d "$cwd" ]; then
  if ! git -C "$cwd" rev-parse --show-toplevel >/dev/null 2>&1; then
    # Not a repo: hook's rev-parse throws → silent return.
    exit 0
  fi
  # `porcelain` with default untracked-files=normal: empty ⇒ the hook's
  # `--untracked-files=all` output is empty too ⇒ files==0 ⇒ silent return.
  if [ -z "$(git -C "$cwd" status --porcelain 2>/dev/null)" ]; then
    exit 0
  fi
fi

# Fall-through: node runs with the original stdin replayed byte-identically (or blind when the
# capture failed — node fail-opens on unreadable stdin, exit 0).
if [ -n "$replay" ]; then
  exec "$NODE_BIN" "$HOOK_DIR/dirty-protected-paths.js" <"$replay"
else
  exec "$NODE_BIN" "$HOOK_DIR/dirty-protected-paths.js"
fi