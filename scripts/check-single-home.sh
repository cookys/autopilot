#!/usr/bin/env bash
# check-single-home.sh — successor rows vs SUNSET copies, and no second copy of
# the decision-binding rules. Read-only. Exit 0 pass, 1 findings, 2 usage/input.
# Contract: this header. Findings are one line each on stdout.

set -u

usage() {
  cat <<'EOF'
usage: check-single-home.sh --s-lines <tsv> --ledger <path> [--repo <root>] [--plan <id>]

Exit 0 when successor rows and SUNSET copies agree and no decision-rule copy exists.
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
[ -r "$SLINES" ] && [ -r "$LEDGER" ] && [ -d "$REPO" ] || exit 2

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

# a leading * or /* is a comment only in languages with block comments (a shell case pattern is code)
is_comment() {
  [[ "$1" =~ ^[[:space:]]*(\#|//) ]] && return 0
  case "$2" in
    *.js|*.cjs|*.mjs|*.ts|*.tsx|*.c|*.h|*.go|*.rs|*.java) [[ "$1" =~ ^[[:space:]]*(\*|/\*) ]] ;;
    *) return 1 ;;
  esac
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
scan_sunset() {
  local root="$1"
  [ -d "$root" ] || return 0
  local f line n
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    case "$f" in
      *.md|*.test.*) continue ;;
      */tests/*) continue ;;
      */check-single-home.sh) continue ;;
    esac
    n=0
    while IFS= read -r line || [ -n "$line" ]; do
      n=$((n + 1))
      if [[ "$line" =~ SUNSET:[[:space:]]*P1([^0-9]|$) ]]; then
        COPY_P1+="$f:$n"$'\n'
        break
      fi
    done < "$f"
    n=0
    while IFS= read -r line || [ -n "$line" ]; do
      n=$((n + 1))
      if [[ "$line" =~ SUNSET:[[:space:]]*P2([^0-9]|$) ]]; then
        COPY_P2+="$f:$n"$'\n'
        break
      fi
    done < "$f"
  done < <(find "$root" -type f 2>/dev/null || true)
}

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

rule_hit() {
  local line="$1"
  # a pipe separator may carry blanks on either side (shell case patterns)
  # each alternative may be wrapped in single or double quotes
  local bar='[[:space:]]*\|[[:space:]]*'
  local q="['\"]?"
  local kinds='(info|ack|history|withdrawn|reminder)' src='(card|msg|ledger)'
  [[ "$line" =~ $q$kinds$q($bar$q$kinds$q)+ ]] && return 0
  [[ "$line" =~ [\'\"](info|ack|history|withdrawn|reminder)[\'\"][[:space:]]*,[[:space:]]*[\'\"](info|ack|history|withdrawn|reminder)[\'\"] ]] && return 0
  [[ "$line" =~ no-task:[[:space:]]*(info|ack|history|withdrawn|reminder|done|card:) ]] && return 0
  [[ "$line" =~ NT_NOT_|NT_NO_|NT_CARD_EXEC|KEY_MISSING|KEY_TASK_MISMATCH|KEY_NOT_DECLARED|PD_NO_WAKE|PD_REPEAT ]] && return 0
  [[ "$line" =~ (^|[^a-z])$q$src$q$bar$q$src$q$bar$q$src$q([^a-z]|$) ]] && return 0
  local item="['\"]${src}['\"]" comma='[[:space:]]*,[[:space:]]*'
  [[ "$line" =~ $item$comma$item$comma$item ]] && return 0
  return 1
}

# one simple command that only invokes decision_gate.py (a delegate, not a copy).
# ; | & chaining, a case arm, or command substitution outside quotes stays a copy.
plain_delegate() {
  local line="$1" out="" i c q=""
  local n=${#line}
  for ((i = 0; i < n; i++)); do
    c=${line:i:1}
    if [ -n "$q" ]; then
      [ "$c" = "$q" ] && q=""
      continue
    fi
    case "$c" in
      "'" | '"') q=$c ;;
      *) out+=$c ;;
    esac
  done
  [[ "$out" == *'$('* || "$out" == *'`'* ]] && return 1
  [[ "$out" == *';'* || "$out" == *'|'* || "$out" == *'&'* ]] && return 1
  [[ "$out" =~ (^|[[:space:]])case[[:space:]] || "$out" == *';;'* || "$out" == *')'* ]] && return 1
  [[ "$out" =~ (^|[[:space:]/=])decision_gate\.py([[:space:]]|$) ]] || return 1
  return 0
}

scan_rules() {
  local f="$1" line n=0
  [ -r "$f" ] || return 0
  while IFS= read -r line || [ -n "$line" ]; do
    n=$((n + 1))
    is_comment "$line" "$f" && continue
    if rule_hit "$line" && ! plain_delegate "$line"; then
      add "RULE_COPY $f:$n"
    fi
  done < "$f"
}

scan_rules "$LEDGER"
ledger_real=$(readlink -f "$LEDGER" 2>/dev/null || printf '%s' "$LEDGER")
if [ -d "$REPO/hooks" ]; then
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    case "$f" in
      *.md|*.test.*) continue ;;
      */tests/*) continue ;;
      */check-single-home.sh) continue ;;
    esac
    f_real=$(readlink -f "$f" 2>/dev/null || printf '%s' "$f")
    [ "$f_real" = "$ledger_real" ] && continue
    scan_rules "$f"
  done < <(find "$REPO/hooks" -type f 2>/dev/null || true)
fi

if [ -n "$findings" ]; then
  printf '%s' "$findings"
  exit 1
fi
exit 0
