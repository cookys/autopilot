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
#      config.json can only ever ADD silence, never remove it). An EXIT trap unlinks any captured
#      replay file on every early exit; the exec-free fall-through unlinks it explicitly (below).
#   4. payload is a JSON object whose `"cwd"` is a plain string (parse gate below) AND that cwd
#      is not a git repo → hook's rev-parse throws → silent return
#   5. `git status --porcelain --untracked-files=all` in the payload cwd SUCCEEDS with empty
#      output → the hook's measure is also empty → files==0 → silent return. (The explicit
#      --untracked-files=all is required: under a host `status.showUntrackedFiles=no` the default
#      hides newly created files from porcelain, so empty output would no longer prove clean.
#      A FAILED status is NOT proof — it falls through to node.)
#   6. scan throttle (ticket 01MASS4PA7WS9JVMVZZHWRRP2Q): the node hook records every scan it
#      runs in a marker under the live dir (dirty-tree-reminder/<cwd-key>-<session>.json,
#      carrying the resolved interval_minutes). When that marker is fresh, the hook would run
#      NO git either, so the wrapper exits before its own git calls — the expensive
#      `git status --untracked-files=all` (~1.5 s on a large repo) runs at most once per
#      interval per (cwd, session). The key is reproduced with tr for ASCII paths; a path the
#      two layers sanitise differently makes the probe miss and falls through to node (never
#      the reverse). interval 0 writes no marker, so the throttle is off without config reads.
#
# Anything the sh layer cannot PROVE silent (garbage/invalid-JSON stdin, missing or malformed
# `"cwd"`, dirty tree, missing git, a failed status command, any doubt) falls through: node runs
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
# Per-process {"kind":"proc"} row (單 01M9V94HT5PSXH5PH9X1P428SF); missing file = no row, never a failure.
PP="$HOOK_DIR/_shared/proc-preload.js"
[ -r "$PP" ] || PP=

# 2. Rollback switch: never filter, just run node with the original stdin.
if [ "${AUTOPILOT_SH_EARLY_EXIT:-1}" = "0" ]; then
  exec "$NODE_BIN" "$HOOK_DIR/dirty-protected-paths.js"
fi

# 1. Capture stdin so a fall-through can replay it byte-identically.
# Capture failure is NOT silent: the sh layer cannot prove what the hook would have read, so it
# falls through to node (readPayload there fail-opens on unreadable stdin, exit 0).
# Cleanup is installed BEFORE the capture file exists (the tmp-residue gate reads exactly this
# ordering: trap ... EXIT guarding the variable before the mktemp): every exit path — a failed
# mktemp, the exec-free fall-through, a signal — then leaves no residue in the temp root. The
# handler tolerates an empty $replay (trap installed pre-allocation; rm never runs on an empty
# value). The EXIT/INT/TERM trap covers every `exit 0` early-exit path (opt-out, non-repo, clean
# tree). It does NOT cover the fall-through below, because `exec` replaces this shell without
# running traps — that was the original leak (ticket 01M9V94HT5PSXH5PH9X1P428SF review 🟠
# [replay-leak]). The fall-through therefore runs node WITHOUT exec, propagates its exit
# status, and unlinks the capture itself before exiting (the trap's second rm is a no-op).
cleanup() { [ -n "${replay:-}" ] && rm -f "$replay" 2>/dev/null; return 0; }
replay=
trap 'cleanup' EXIT INT TERM
replay=$(mktemp "${TMPDIR:-/tmp}/dirty-protected-paths-prefilter.XXXXXX" 2>/dev/null) || replay=""
if [ -n "$replay" ]; then
  cat >"$replay" 2>/dev/null || true
fi

# 3. Opt-out env → hook returns silently before any git call. The EXIT trap unlinks any capture.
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
cwd_key_count=""
if [ -n "$replay" ]; then
  cwd_key_count=$(grep -o '"cwd"[[:space:]]*:' "$replay" 2>/dev/null | wc -l || true)
  [ "$cwd_key_count" = "1" ] || cwd_key_count=""
fi
cwd=""
pp_sid=""
if [ -n "$cwd_key_count" ]; then
  cwd=$(grep -o '"cwd"[[:space:]]*:[[:space:]]*"[^"\\]*"' "$replay" 2>/dev/null | head -n 1 | sed 's/.*:[[:space:]]*"//; s/"$//')
  # Payload session id (the hook's first precedence) for the scan-throttle marker key; an
  # escaped/absent value leaves pp_sid empty → env fallback below (a divergence only costs
  # a marker miss, i.e. one extra scan through node).
  pp_sid=$(grep -o '"session_id"[[:space:]]*:[[:space:]]*"[^"\\]*"' "$replay" 2>/dev/null | head -n 1 | sed 's/.*:[[:space:]]*"//; s/"$//')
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

# 6. Scan throttle: a fresh scan marker means the node hook would return before ANY git call,
#    so the wrapper exits before its own. The marker lives under the same live-dir base the
#    node resolver picks; the candidates are tried in the resolver's order and the first that
#    EXISTS is read — a miss (no marker, unparsable numbers, no base yet) falls through to node,
#    which stays the single source of truth. No marker is ever written here.
if [ -n "$cwd" ]; then
  pp_uid=$(id -u 2>/dev/null || echo 0)
  pp_base=
  if [ -n "${XDG_RUNTIME_DIR:-}" ] && [ -d "$XDG_RUNTIME_DIR/autopilot" ]; then
    pp_base="$XDG_RUNTIME_DIR/autopilot"
  elif [ -z "${XDG_RUNTIME_DIR:-}" ] && [ -d "/run/user/$pp_uid/autopilot" ]; then
    pp_base="/run/user/$pp_uid/autopilot"
  elif [ -d "/dev/shm/autopilot-$pp_uid" ]; then
    pp_base="/dev/shm/autopilot-$pp_uid"
  elif [ -d "/tmp/autopilot-$pp_uid" ]; then
    pp_base="/tmp/autopilot-$pp_uid"
  elif [ -n "${HOME:-}" ] && [ -d "$HOME/.autopilot" ]; then
    pp_base="$HOME/.autopilot"
  fi
  if [ -n "$pp_base" ]; then
    pp_sid=$(printf '%s' "${pp_sid:-${CLAUDE_CODE_SESSION_ID:-}${CODEX_THREAD_ID:-}}" | tr -c 'A-Za-z0-9_-' '_' | cut -c1-64)
    pp_sid="${pp_sid:-unknown}"
    pp_key=$(printf '%s' "$cwd" | tr -c 'A-Za-z0-9_-' '_' | tail -c 100)
    pp_marker="$pp_base/dirty-tree-reminder/${pp_key}-${pp_sid}.json"
    pp_scan=$(sed -n 's/.*"last_scanned_at":\([0-9][0-9]*\).*/\1/p' "$pp_marker" 2>/dev/null | head -n 1)
    pp_iv=$(sed -n 's/.*"interval_minutes":\([0-9][0-9]*\).*/\1/p' "$pp_marker" 2>/dev/null | head -n 1)
    if [ -n "$pp_scan" ] && [ -n "$pp_iv" ] && [ "$pp_iv" -gt 0 ] 2>/dev/null; then
      pp_now=$(date +%s)
      if [ $(( pp_now * 1000 - pp_scan )) -lt $(( pp_iv * 60000 )) ] 2>/dev/null; then
        exit 0
      fi
    fi
  fi
fi

if [ -n "$cwd" ] && [ -d "$cwd" ]; then
  if ! git -C "$cwd" rev-parse --show-toplevel >/dev/null 2>&1; then
    # Not a repo: hook's rev-parse throws → silent return.
    exit 0
  fi
  # Explicit --untracked-files=all: a host `status.showUntrackedFiles=no` hides newly created
  # files from porcelain, so default-mode empty output would no longer prove a clean tree and
  # the prefilter would suppress reminders node would emit (ticket 01M9V94HT5PSXH5PH9X1P428SF
  # review 🟠 [untracked-suppression]). With --untracked-files=all the prefilter's measure is a
  # superset of the hook's; empty output therefore still proves files==0 → silent return.
  # A FAILED status (missing git, unreadable repo, ...) with empty stdout is NOT proof of
  # clean — require success AND empty before exiting early (review 🟠 [status-failure-clean]).
  status_out=$(git -C "$cwd" status --porcelain --untracked-files=all 2>/dev/null)
  status_rc=$?
  if [ "$status_rc" -eq 0 ] && [ -z "$status_out" ]; then
    exit 0
  fi
fi

# Fall-through: node runs with the original stdin replayed byte-identically (or blind when the
# capture failed — node fail-opens on unreadable stdin, exit 0).
if [ -n "$replay" ]; then
  # No exec here: exec would replace this shell before the EXIT trap could unlink the capture
  # (review 🟠 [replay-leak]). Run node, keep its exit status, unlink, exit.
  if [ -n "$PP" ]; then
    "$NODE_BIN" --require="$PP" "$HOOK_DIR/dirty-protected-paths.js" <"$replay"
  else
    "$NODE_BIN" "$HOOK_DIR/dirty-protected-paths.js" <"$replay"
  fi
  rc=$?
  rm -f "$replay"
  exit "$rc"
else
  if [ -n "$PP" ]; then
    exec "$NODE_BIN" --require="$PP" "$HOOK_DIR/dirty-protected-paths.js"
  fi
  exec "$NODE_BIN" "$HOOK_DIR/dirty-protected-paths.js"
fi