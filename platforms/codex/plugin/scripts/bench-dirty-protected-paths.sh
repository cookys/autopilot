#!/bin/sh
# bench-dirty-protected-paths.sh — wall-clock bench for hooks/dirty-protected-paths.js
# (and, when a prefilter is registered, the same registration path via hooks/hooks.json).
# Fleet ticket 01M9V94HT5PSXH5PH9X1P428SF: measure the Stop hook hot path before/after a change.
#
# Usage:
#   scripts/bench-dirty-protected-paths.sh [--runs N] [--dir DIR] [--json] [--no-hook]
#
# What it does:
#   - Creates a sandbox HOME and a small scratch git repo (clean by default; --dirty adds one
#     untracked file) so the common no-op path is exercised the same way the bench has been.
#   - Builds the representative Stop payload the hook consumes: session_id, cwd (scratch repo),
#     transcript_path (small sandbox file), hook_event_name=Stop.
#   - Runs the command N times (default 20), timing each with `date +%s%N`, and prints the
#     median wall-clock ms plus min/max.
#   - Default command = the exact registration line from hooks/hooks.json for this hook
#     (CLAUDE_PLUGIN_ROOT substituted). `--no-hook` benches `node hooks/dirty-protected-paths.js`
#     directly, bypassing any prefilter wrapper.
#   - trap cleanup removes the sandbox; nothing is left behind. Never touches ~/.claude.
#
# Contract: prints a human summary line; --json prints one JSON object. Exit 0 on success,
# non-zero on setup failure.
set -u

RUNS=20
DIR=""
JSON=0
NO_HOOK=0
while [ $# -gt 0 ]; do
  case "$1" in
    --runs) RUNS="${2:?--runs needs a value}"; shift 2 ;;
    --dir) DIR="${2:?--dir needs a value}"; shift 2 ;;
    --json) JSON=1; shift ;;
    --no-hook) NO_HOOK=1; shift ;;
    -h|--help) sed -n '2,20p' "$0"; exit 0 ;;
    *) echo "unknown arg: $1" >&2; exit 2 ;;
  esac
done

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
HOOK_JS="$REPO_ROOT/hooks/dirty-protected-paths.js"
[ -f "$HOOK_JS" ] || { echo "missing $HOOK_JS" >&2; exit 2; }

# Scratch: prefer $TMPDIR, fall back to the worktree-local .t/ scratch (read-only /tmp sandboxes).
scratch_base="${TMPDIR:-}"
[ -n "$scratch_base" ] && [ -d "$scratch_base" ] || scratch_base="$REPO_ROOT/.t/scratch"
mkdir -p "$scratch_base" 2>/dev/null || scratch_base="$REPO_ROOT"
SANDBOX="$(mktemp -d "$scratch_base/bench-dirty-protected-paths.XXXXXX" 2>/dev/null)" || {
  echo "mktemp failed under $scratch_base" >&2; exit 2; }
cleanup() { rm -rf "$SANDBOX" 2>/dev/null || true; }
trap cleanup EXIT

# Sandbox HOME + scratch repo + transcript file.
export HOME="$SANDBOX/home"
mkdir -p "$HOME"
REPO="${DIR:-$SANDBOX/repo}"
mkdir -p "$REPO"
git -C "$REPO" init -q . 2>/dev/null || { echo "git init failed" >&2; exit 2; }
git -C "$REPO" config user.email bench@example.invalid 2>/dev/null || true
git -C "$REPO" config user.name bench 2>/dev/null || true
git -C "$REPO" commit -q --allow-empty -m bench 2>/dev/null || true
TRANSCRIPT="$SANDBOX/transcript.txt"
printf 'bench transcript\n' >"$TRANSCRIPT"

PAYLOAD="{\"session_id\":\"bench-session\",\"cwd\":\"$REPO\",\"transcript_path\":\"$TRANSCRIPT\",\"hook_event_name\":\"Stop\"}"

# Command under test.
if [ "$NO_HOOK" -eq 1 ]; then
  CMD="node $HOOK_JS"
else
  # Registration line from hooks/hooks.json (CLAUDE_PLUGIN_ROOT -> this checkout).
  LINE="$(node -e '
    const j=require(process.argv[1]);
    const find=(a)=>{for(const e of a||[])for(const h of e.hooks||[])if(typeof h.command==="string"&&h.command.includes("dirty-protected-paths"))return h.command;return null};
    for(const ev of Object.values(j.hooks||{})){const c=find(ev);if(c){console.log(c);process.exit(0)}}
    process.exit(1);
  ' "$REPO_ROOT/hooks/hooks.json" 2>/dev/null)"
  if [ -z "$LINE" ]; then
    echo "no dirty-protected-paths registration found in hooks/hooks.json; falling back to node" >&2
    CMD="node $HOOK_JS"
  else
    CMD="$(printf '%s' "$LINE" | sed "s|\${CLAUDE_PLUGIN_ROOT}|$REPO_ROOT|g")"
  fi
fi

now_ns() { date +%s%N; }
TIMES_FILE="$SANDBOX/times.txt"
: >"$TIMES_FILE"
i=0
while [ "$i" -lt "$RUNS" ]; do
  t0="$(now_ns)"
  printf '%s' "$PAYLOAD" | sh -c "$CMD" >/dev/null 2>&1
  rc=$?
  t1="$(now_ns)"
  if [ "$rc" -ne 0 ]; then echo "run $i exited $rc" >&2; fi
  echo "$(( (t1 - t0) / 1000000 ))" >>"$TIMES_FILE"
  i=$((i + 1))
done

# Median + min/max via sort + awk.
MEDIAN="$(sort -n "$TIMES_FILE" | awk '{a[NR]=$1} END{print (NR%2)?a[(NR+1)/2]:(a[NR/2]+a[NR/2+1])/2}')"
MIN="$(sort -n "$TIMES_FILE" | head -1)"
MAX="$(sort -n "$TIMES_FILE" | tail -1)"

if [ "$JSON" -eq 1 ]; then
  printf '{"median_ms":%s,"min_ms":%s,"max_ms":%s,"runs":%s,"no_hook":%s,"times_ms":[%s]}\n' \
    "$MEDIAN" "$MIN" "$MAX" "$RUNS" "$NO_HOOK" "$(sed 's/$/,/' "$TIMES_FILE" | sed 's/,$//')"
else
  echo "cmd:     $CMD"
  echo "runs:    $RUNS"
  echo "median:  ${MEDIAN} ms   (min ${MIN} / max ${MAX})"
fi