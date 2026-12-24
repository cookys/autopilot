#!/bin/sh
# per-turn-gate-subagent.sh — pure-sh member pre-filter in front of hooks/per-turn-gate.js on
# SubagentStop (單 01MAMBYYHVJHKS97K6BDK39DBR, the stop-aggregator-prefilter.sh precedent).
#
# hooks.json registers ONE command for the SubagentStop member:
#   sh ${CLAUDE_PLUGIN_ROOT}/hooks/per-turn-gate-subagent.sh
# On every subagent end, per-turn-gate.js would otherwise start node only to find no gate rule
# file for that subagent and return silently (1,200–1,600 spawns per seat per lane). This filter
# drops exactly that case: when every liveDirCandidates() entry is cleanly enumerable and NONE
# of them has a <live>/per-turn-gate/*.gate.json, the hook provably does nothing (its findArmed
# reads only that directory and a SubagentStop without a valid gate file returns before touching
# the disk) — exit 0, no node, no record, no output.
#
# Soundness contract — node starts whenever anything is undecidable:
#   - any *.gate.json in any candidate's per-turn-gate/ directory (over-approximation of the
#     per-subagent file: the payload's session/agent ids are not parsed here), or
#   - a candidate list that cannot be named completely or iterated faithfully (unknown uid,
#     whitespace or glob characters in a path — review per-turn-unknown-path /
#     live-uid-lookup / candidate-splitting), or
#   - a per-turn-gate/ directory that exists but cannot be LISTED: traversal (x) is not
#     listing (r), and node can still open a known <session>.<agent>.gate.json by name, so
#     the shell's glob finding nothing there is not a proven absence (review
#     unreadable-gate-directory), or
#   - the shared candidate lib itself missing.
# stdin is NOT read: exec hands the original fd 0 to node untouched, and the idle path exits
# without consuming it (the isEnabled-false early exit in a guard hook is the same shape).
# exec replaces this shell, so a timeout or kill from the harness can never leave a child.
#
# Rollback: fix-forward only — the fail-open contract above keeps every doubt on the node path.
set -u

ROOT=${CLAUDE_PLUGIN_ROOT:-$(cd -- "$(dirname -- "$0")/.." 2>/dev/null && pwd)}

live_cands=
live_cands_ok=0
if [ -r "$ROOT/hooks/_shared/live-dir-candidates.sh" ]; then
  . "$ROOT/hooks/_shared/live-dir-candidates.sh"
  live_dir_cands
fi

if [ "$live_cands_ok" = 1 ]; then
  found=0
  for d in $live_cands; do
    ptg_dir="$d/per-turn-gate"
    if [ -d "$ptg_dir" ]; then
      # Exists but NOT listable: node opens gate files by NAME (traversal is enough), the
      # glob below needs the directory's read bit — an unenumerable directory proves
      # nothing, so fall through to node (review unreadable-gate-directory).
      [ -r "$ptg_dir" ] || { found=1; break; }
      for f in "$ptg_dir"/*.gate.json; do
        [ -e "$f" ] || continue
        found=1
        break
      done
    fi
    [ "$found" = 1 ] && break
  done
  [ "$found" = 0 ] && exit 0
fi

exec node --require="$ROOT/hooks/_shared/gate-preload.js" "$ROOT/hooks/per-turn-gate.js"
