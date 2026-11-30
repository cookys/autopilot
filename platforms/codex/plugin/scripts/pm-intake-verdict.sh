#!/bin/sh
# pm-intake-verdict.sh — record one PM intake verdict (called by the PM seat, read by hooks/pm-intake-b.js).
# Usage: pm-intake-verdict.sh <已經有|部分有|沒有|衝突> <task id | path@sha> [<待確認 task id> | <lane 名 | requested.md>]
#   已經有|部分有 need a third arg: the lane's confirm task id (26-char Crockford).
#   沒有 needs a third arg: the owning lane name, or requested.md.
# Appends {ts,verdict,ref,source:"script",session_id} to $PM_INTAKE_LOG
# (default ${XDG_STATE_HOME:-$HOME/.local/state}/autopilot/pm-intake.jsonl) after a host-name scan
# against $PM_HOST_DENY_FILE (default /etc/lab/deny.txt; missing file = no scan).
# Exit: 0 ok, 2 bad arguments, 3 host-name hit (nothing written).
export LC_ALL=C
usage() { echo "usage: pm-intake-verdict.sh <已經有|部分有|沒有|衝突> <task id|path@sha> [<待確認 task id>|<lane>|requested.md]" >&2; exit 2; }

[ $# -ge 2 ] && [ $# -le 3 ] || usage
verdict=$1; ref=$2; third=${3-}

case "$verdict" in
  已經有|部分有|沒有|衝突) ;;
  *) echo "pm-intake-verdict: bad verdict '$verdict'" >&2; exit 2 ;;
esac

TASK_RE='^[0-9A-HJKMNP-TV-Z]{26}$'
if ! printf '%s\n' "$ref" | grep -Eq "$TASK_RE" && \
   ! printf '%s\n' "$ref" | grep -Eq '^[A-Za-z0-9_./-]+@[0-9a-f]{7,40}$'; then
  echo "pm-intake-verdict: ref must be a 26-char task id or path@sha" >&2; exit 2
fi

case "$verdict" in
  已經有|部分有)
    printf '%s\n' "$third" | grep -Eq "$TASK_RE" || { echo "pm-intake-verdict: $verdict needs a 待確認 task id as 3rd arg" >&2; exit 2; } ;;
  沒有)
    printf '%s\n' "$third" | grep -Eq '^([A-Za-z0-9_.-]+|requested\.md)$' || { echo "pm-intake-verdict: 沒有 needs the owning lane name or requested.md as 3rd arg" >&2; exit 2; } ;;
  衝突)
    [ -z "$third" ] || printf '%s\n' "$third" | grep -Eq '^[A-Za-z0-9_.-]+$' || usage ;;
esac

sid=${CLAUDE_SESSION_ID:-${AUTOPILOT_SESSION_ID:-}}
sid=$(printf '%s' "$sid" | tr -cd 'A-Za-z0-9._-')
ts=$(date -u +%Y-%m-%dT%H:%M:%S.%3NZ)
case "$ts" in *N*) ts=$(date -u +%Y-%m-%dT%H:%M:%S.000Z) ;; esac
line=$(printf '{"ts":"%s","verdict":"%s","ref":"%s","source":"script","session_id":"%s"}' "$ts" "$verdict" "$ref" "$sid")

deny=${PM_HOST_DENY_FILE:-/etc/lab/deny.txt}
if [ -f "$deny" ]; then
  scan="$line $third"
  while IFS= read -r name || [ -n "$name" ]; do
    name=$(printf '%s' "$name" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')
    case "$name" in ''|'#'*) continue ;; esac
    [ "${#name}" -ge 2 ] || continue
    if printf '%s\n' "$scan" | grep -qF -e "$name"; then
      echo "pm-intake-verdict: host-name scan hit '$name', nothing written" >&2; exit 3
    fi
  done < "$deny"
fi

log=${PM_INTAKE_LOG:-${XDG_STATE_HOME:-$HOME/.local/state}/autopilot/pm-intake.jsonl}
mkdir -p "$(dirname "$log")"
printf '%s\n' "$line" >> "$log"
echo "pm-intake-verdict: recorded $verdict $ref"
