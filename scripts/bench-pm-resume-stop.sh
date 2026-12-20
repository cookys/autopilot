#!/bin/sh
# scripts/bench-pm-resume-stop.sh — wall-clock bench of the pm-resume-stop Stop hook, as registered.
#
# Measures the command hooks/hooks.json actually registers for pm-resume-stop (expanded from the
# registration line, so before the sh early-exit wrap it is `node hooks/pm-resume-stop.js` and after
# it is `sh hooks/fleet-hook-run.sh pm-resume-stop`) on the production common path — a Stop whose
# session marker already recorded `reminded:true`, which every turn after the first Stop takes —
# N times in a sandbox HOME, and prints the median in ms. Sandbox only: HOME, XDG_RUNTIME_DIR,
# XDG_STATE_HOME and AUTOPILOT_LIVE_DIR are temp dirs removed on exit; the real ~/.claude and the
# live state are never read or written.
#
# Usage: scripts/bench-pm-resume-stop.sh [runs]   (default 20)
# Exit: 0 on success; 2 on usage, a missing registration, or a missing hook.
set -eu
repo=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
hook="$repo/hooks/pm-resume-stop.js"
[ -f "$hook" ] || { echo "bench-pm-resume-stop: missing $hook" >&2; exit 2; }
runs=${1:-20}
case $runs in ''|*[!0-9]*|0*|[!1-9]*) echo "bench-pm-resume-stop: runs must be a positive integer (got: $runs)" >&2; exit 2 ;; esac
command -v node >/dev/null 2>&1 || { echo "bench-pm-resume-stop: node not on PATH" >&2; exit 2; }
[ -f "$repo/hooks/hooks.json" ] || { echo "bench-pm-resume-stop: missing $repo/hooks/hooks.json" >&2; exit 2; }
# The registered command, expanded like the harness expands ${CLAUDE_PLUGIN_ROOT}. awk (not node) so
# the bench also works when the registration is a node-free sh wrap. Match mirrors unwrapHookCommand:
# the wrapped form `sh .../fleet-hook-run.sh <stem>` resolves to the stem's hook file.
cmd=$(awk '
  function emit(s) { sub(/^.*"command"[ \t]*:[ \t]*"/, "", s); sub(/".*$/, "", s); print s; found = 1; exit }
  /fleet-hook-run\.sh pm-resume-stop"/ { emit($0) }
  /hooks\/pm-resume-stop\.js/ { emit($0) }
  END { exit found ? 0 : 1 }
' "$repo/hooks/hooks.json")
[ -n "$cmd" ] || { echo "bench-pm-resume-stop: no hooks.json registration runs hooks/pm-resume-stop.js" >&2; exit 2; }
cmd=$(printf '%s' "$cmd" | sed "s|\${CLAUDE_PLUGIN_ROOT}|$repo|g")
# The harness always exports CLAUDE_PLUGIN_ROOT; the wrapper reads it, so a bare invocation must carry it too.
case $cmd in
  *"sh $repo/hooks/fleet-hook-run.sh pm-resume-stop"*) cmd="CLAUDE_PLUGIN_ROOT='$repo' $cmd" ;;
  *"$hook"*) : ;;
  *) echo "bench-pm-resume-stop: registration does not run the hook: $cmd" >&2; exit 2 ;;
esac

sb=""
trap 'rm -rf "${sb:-}"' EXIT
sb=$(mktemp -d "${TMPDIR:-/tmp}/bench-pm-resume-stop.XXXXXX") || { echo "bench-pm-resume-stop: mktemp failed" >&2; exit 2; }
mkdir -p "$sb/home" "$sb/xdg"
# Representative Stop payload: session_id, transcript_path pointing at a small sandbox file, cwd the repo.
printf '{}\n' >"$sb/transcript.jsonl"
# The production common path: the session marker already records reminded:true (writeMarker always
# writes it), so the hook decides silence without touching the transcript or the fleet.
mkdir -p "$sb/xdg/autopilot/pm-resume"

i=0
while [ "$i" -lt "$runs" ]; do
  i=$((i + 1))
  sid="bench-$i"
  printf '{"session_id":"%s","ok":true,"ids":[],"reminded":true}' "$sid" >"$sb/xdg/autopilot/pm-resume/$sid.json"
  t0=$(date +%s%N)
  printf '{"session_id":"%s","hook_event_name":"Stop","cwd":"%s","transcript_path":"%s"}' "$sid" "$repo" "$sb/transcript.jsonl" |
    env -i PATH="$PATH" HOME="$sb/home" XDG_RUNTIME_DIR="$sb/xdg" XDG_STATE_HOME="$sb/xdg/state" \
      AUTOPILOT_LIVE_DIR="$sb/live" AUTOPILOT_HOOK_LOG=off \
      FLEET_BIN="$sb/no-fleet-here" \
      sh -c "$cmd" >/dev/null 2>&1
  t1=$(date +%s%N)
  echo $(( (t1 - t0) / 1000000 ))
done |
  LC_ALL=C sort -n |
  awk -v runs="$runs" '
    { a[NR] = $1 }
    END {
      # a failed iteration short-circuits the loop (set -e) and starves the pipeline: without this
      # check the partial sample set would be reported at the REQUESTED run count and exit 0
      if (NR != runs) { print "bench-pm-resume-stop: incomplete samples: " NR " of " runs " runs (an iteration failed)" > "/dev/stderr"; exit 2 }
      mid = int((NR + 1) / 2)
      printf "pm-resume-stop Stop hook: %d runs, median %d ms (min %d, max %d)\n", runs, a[mid], a[1], a[NR]
    }'