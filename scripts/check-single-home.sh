#!/usr/bin/env bash
# check-single-home.sh — successor rows vs SUNSET copies, and no second copy of
# the decision-binding rules. RULE_COPY scans only --ledger and
# hooks/decision-gate-guard.js, by literal substring. Read-only.
# Exit 0 pass, 1 findings, 2 usage/input.
# The scan renices this process once (AUTOPILOT_SINGLE_HOME_NICE, default 19; ionice
# class 3 when ionice is on PATH) and walks hooks/ then scripts/ one find at a time.
# Each file is read once. Contract: this header. Findings are one line each on stdout.

set -u

usage() {
  cat <<'EOF'
usage: check-single-home.sh --s-lines <tsv> --ledger <path> [--repo <root>] [--plan <id>]

Exit 0 when successor rows and SUNSET copies agree and neither --ledger nor
hooks/decision-gate-guard.js contains a decision-rule copy.
Exit 1 and print one finding per line. Exit 2 on usage or unreadable input.
EOF
}

die_usage() {
  usage >&2
  exit 2
}

SCRIPT_DIR=$(CDPATH= cd "$(dirname "$0")" && pwd)
REPO=$(CDPATH= cd "$SCRIPT_DIR/.." && pwd)
PLAN=01M8N6G38TY925JJQHW14JSVAD
SLINES=""
LEDGER=""

while [ $# -gt 0 ]; do
  case "$1" in
    --help|-h) usage; exit 0 ;;
    --s-lines)
      [ $# -ge 2 ] || die_usage
      SLINES=$2; shift 2 ;;
    --ledger)
      [ $# -ge 2 ] || die_usage
      LEDGER=$2; shift 2 ;;
    --repo)
      [ $# -ge 2 ] || die_usage
      REPO=$2; shift 2 ;;
    --plan)
      [ $# -ge 2 ] || die_usage
      PLAN=$2; shift 2 ;;
    *) die_usage ;;
  esac
done

[ -n "$SLINES" ] && [ -n "$LEDGER" ] || die_usage
[ -f "$SLINES" ] && [ -r "$SLINES" ] && [ -f "$LEDGER" ] && [ -r "$LEDGER" ] && [ -d "$REPO" ] || exit 2

evidence_ok() {
  local s="$1" chunk
  local ulid='(^|[^0-9A-Za-z])[0-7][0-9A-HJKMNP-TV-Za-hjkmnp-tv-z]{25}([^0-9A-Za-z]|$)'
  [[ "$s" =~ $ulid ]] && return 0
  while IFS= read -r chunk; do
    [ "${#chunk}" -ge 8 ] || continue
    [[ "$chunk" =~ [0-9] ]] && return 0
  done < <(grep -oE '[0-9A-Fa-f]+' <<< "$s" || true)
  return 1
}

# phase index 0 unused; 1 and 2
declare -a ROW_STATUS ROW_COUNT
ROW_COUNT[1]=0
ROW_COUNT[2]=0
ROW_STATUS[1]=""
ROW_STATUS[2]=""

while IFS= read -r raw || [ -n "$raw" ]; do
  raw=${raw%$'\r'}
  [[ "$raw" =~ ^[[:space:]]*$ ]] && continue
  [[ "$raw" =~ ^[[:space:]]*# ]] && continue
  # tab is IFS whitespace and would merge empty columns; split on a non-blank byte
  IFS=$'\037' read -r _col_line item _task _due status _rest <<< "${raw//$'\t'/$'\037'}"
  for phase in 1 2; do
    case " $item " in
      *" ${PLAN}:P${phase} "*)
        ROW_COUNT[$phase]=$((ROW_COUNT[$phase] + 1))
        ROW_STATUS[$phase]=$status ;;
    esac
  done
done < "$SLINES"

COPY_P1=""
COPY_P2=""
# One process, one tree at a time. A second find must not run beside the first.
calm_scan() {
  local n=${AUTOPILOT_SINGLE_HOME_NICE:-19}
  [[ "$n" =~ ^[0-9]+$ ]] || n=19
  if [ "$n" -gt 19 ]; then n=19; fi
  if command -v renice >/dev/null 2>&1; then
    renice -n "$n" -p $$ >/dev/null 2>&1 || true
  fi
  if command -v ionice >/dev/null 2>&1; then
    ionice -c 3 -p $$ >/dev/null 2>&1 || true
  fi
  if command -v taskset >/dev/null 2>&1; then
    local c=${AUTOPILOT_SUITE_CPUS:-4} list part lo hi i out="" cnt=0
    [[ "$c" =~ ^[1-9][0-9]*$ ]] || c=4
    list=$(sed -n 's/^Cpus_allowed_list:[[:space:]]*//p' "${AUTOPILOT_CPUS_ALLOWED_FILE:-/proc/self/status}" 2>/dev/null | head -n 1)
    [ -n "$list" ] || return 0
    local IFS=,
    for part in $list; do
      if [[ "$part" =~ ^([0-9]+)-([0-9]+)$ ]]; then lo=${BASH_REMATCH[1]}; hi=${BASH_REMATCH[2]}
      elif [[ "$part" =~ ^[0-9]+$ ]]; then lo=$part; hi=$part
      else return 0; fi
      [ "$hi" -ge "$lo" ] || return 0
      for ((i = lo; i <= hi && cnt < c; i++)); do out+="${out:+,}$i"; cnt=$((cnt + 1)); done
    done
    if [ -n "$out" ]; then taskset -cp "$out" $$ >/dev/null 2>&1 || true; fi
  fi
}

scan_sunset() {
  local root="$1"
  [ -d "$root" ] || return 0
  local f line n files hit1 hit2
  files=$(find -L "$root" -type f) || { echo "check-single-home: unreadable $root" >&2; exit 2; }
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    case "$f" in
      *.md|*.test.*) continue ;;
      */tests/*) continue ;;
      */check-single-home.sh) continue ;;
    esac
    [ -r "$f" ] || { echo "check-single-home: unreadable $f" >&2; exit 2; }
    n=0
    hit1=0
    hit2=0
    while IFS= read -r line || [ -n "$line" ]; do
      n=$((n + 1))
      if [ "$hit1" -eq 0 ] && [[ "$line" =~ SUNSET:[[:space:]]*P1([^0-9]|$) ]]; then
        COPY_P1+="$f:$n"$'\n'
        hit1=1
      fi
      if [ "$hit2" -eq 0 ] && [[ "$line" =~ SUNSET:[[:space:]]*P2([^0-9]|$) ]]; then
        COPY_P2+="$f:$n"$'\n'
        hit2=1
      fi
      [ "$hit1" -eq 1 ] && [ "$hit2" -eq 1 ] && break
    done < "$f"
  done <<< "$files"
}

calm_scan

scan_sunset "$REPO/hooks"
scan_sunset "$REPO/scripts"

findings=""
add() { findings+="$1"$'\n'; }

classify_phase() {
  local phase="$1"
  local copies="$2"
  local n=${ROW_COUNT[$phase]}
  local status=${ROW_STATUS[$phase]}
  if [ "$n" -eq 0 ]; then
    add "MISSING_ROW P${phase}"
    return
  fi
  if [ "$n" -gt 1 ]; then
    add "DUP_ROW P${phase}"
    return
  fi
  local kind="" ev=""
  case "$status" in
    open|open:*) kind=open ;;
    done:*)
      ev=${status#done:}
      if [ -n "$ev" ] && evidence_ok "$ev"; then
        kind=replaced
      else
        kind=bad
      fi
      ;;
    *) kind=bad ;;
  esac
  if [ "$kind" = bad ]; then
    add "BAD_EVIDENCE P${phase}"
    return
  fi
  if [ "$kind" = replaced ]; then
    local c
    while IFS= read -r c; do
      [ -n "$c" ] || continue
      add "STALE_COPY P${phase} $c"
    done <<< "$copies"
    return
  fi
  if [ -z "$copies" ]; then
    add "COPY_GONE P${phase}"
  fi
}

classify_phase 1 "$COPY_P1"
classify_phase 2 "$COPY_P2"

# one fixed list of literal substrings; no pattern heuristics
RULE_KEYS=(
  'no-task:info'
  'no-task:ack'
  'no-task:history'
  'no-task:withdrawn'
  'no-task:reminder'
  'no-task:done'
  'no-task:card:'
  'NT_NOT_'
  'NT_NO_'
  'NT_CARD_EXEC'
  'KEY_MISSING'
  'KEY_TASK_MISMATCH'
  'KEY_NOT_DECLARED'
  'PD_NO_WAKE'
  'PD_REPEAT'
  'info|ack|history'
  'card|msg|ledger'
)

rule_hit() {
  local line="$1" k
  for k in "${RULE_KEYS[@]}"; do
    [[ "$line" == *"$k"* ]] && return 0
  done
  return 1
}

scan_rules() {
  local f="$1" line n=0
  [ -f "$f" ] && [ -r "$f" ] || { echo "check-single-home: unreadable $f" >&2; exit 2; }
  while IFS= read -r line || [ -n "$line" ]; do
    n=$((n + 1))
    # whole line is scanned, comments included: over-report is accepted, a miss is not
    if rule_hit "$line"; then
      add "RULE_COPY $f:$n"
    fi
  done < "$f"
}

scan_rules "$LEDGER"
scan_rules "$REPO/hooks/decision-gate-guard.js"

if [ -n "$findings" ]; then
  printf '%s' "$findings"
  exit 1
fi
exit 0
