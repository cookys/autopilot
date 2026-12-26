#!/bin/sh
# unmerged-ship-advisory.sh — pure-sh throttle pre-filter in front of
# hooks/unmerged-ship-advisory.js (單 01MA6CR59EE13MR5XBR6A7CWF4, the per-turn-gate-subagent.sh
# precedent). The js scans at most once per 15 minutes per session, stamping
# <live>/unmerged-ship/scan-<repo>-<session>.json; when ANY liveDirCandidates() entry holds a
# stamp for this session younger than 15 minutes, the js would read the payload, see the stamp
# and return silently — exit 0 here, no node. Every doubt (no session_id, an unenumerable
# candidate list, no stamp, an old stamp) starts node with the original stdin via printf.
# ONE behaviour change, inside the file's own contract: the stamp is per repo+session, so a
# session that moves to another repo within the window waits out the full 15 minutes
# ("At most once per 15 minutes per session") before its next scan.
set -u

ROOT=${CLAUDE_PLUGIN_ROOT:-$(cd -- "$(dirname -- "$0")/.." 2>/dev/null && pwd)}

# Byte-exact stdin via the stop-aggregator-prefilter.sh builtin read loop.
payload=
line=
while IFS= read -r line; do payload="$payload$line
"; done
[ -n "$line" ] && payload="$payload$line"

node_run() {
  printf '%s' "$payload" | node --require="$ROOT/hooks/_shared/proc-preload.js" \
    "$ROOT/hooks/unmerged-ship-advisory.js"
  exit $?
}

# session_id: strip to the first "session_id" key, skip JSON whitespace, take the quoted
# value; no key, no quoted value, or a character outside [A-Za-z0-9._-]: node.
r=${payload#*\"session_id\"}
[ "$r" = "$payload" ] && node_run
tab='	'
while :; do case $r in :*|' '*|"$tab"*) r=${r#?} ;; *) break ;; esac; done
case $r in
  \"*) sid=${r#\"}; sid=${sid%%\"*} ;;
  *) node_run ;;
esac
case $sid in *[!A-Za-z0-9._-]*|'') node_run ;; esac
# Opt-out the js checks first (optedOut): false|0|off|no, any case.
v=${AUTOPILOT_UNMERGED_SHIP:-}
if [ -n "$v" ]; then
  v=$(printf %s "$v" | tr 'A-Z' 'a-z')
  case $v in false|0|off|no) exit 0 ;; esac
fi

# liveDirCandidates: an incomplete or uniterable list (a space in a path, an unknown uid)
# is no clean absence — node.
live_cands=
live_cands_ok=0
if [ -r "$ROOT/hooks/_shared/live-dir-candidates.sh" ]; then
  . "$ROOT/hooks/_shared/live-dir-candidates.sh"
  live_dir_cands
fi
[ "$live_cands_ok" = 1 ] || node_run

# ONE find over every candidate's stamp files: a stamp younger than 15 minutes means the js
# would return silently. No stamp, or an old one: node.
files=
for c in $live_cands; do
  for f in "$c"/unmerged-ship/scan-*-"$sid".json; do
    [ -f "$f" ] && files="$files $f"
  done
done
if [ -n "$files" ]; then
  recent=$(find $files -mmin -15 2>/dev/null)
  case $recent in ?*) exit 0 ;; esac
fi
node_run
