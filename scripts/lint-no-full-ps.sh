#!/usr/bin/env bash
# lint-no-full-ps.sh — repo gate: no whole-table `ps` in scripts/ hooks/ (Fleet-Task 01MA4B4HHM).
#
# WHY: a whole-table `ps` (ps -e / ps -eo / ps aux / ps -A) walks every task on
# the host; on a 250k-task box one call takes seconds, and a watchdog calling it
# every 15 s self-amplifies. Liveness and descendant judgments read per-pid
# instead: /proc/<pid>/stat and /proc/<pid>/task/*/children (see
# scripts/dispatch-hetero.sh _watchdog_proc_stat_rest / _watchdog_group_has_live_member,
# scripts/lib/idle-watch.js readChildren, scripts/run-ledger.sh process_group_has_live_members).
# Single-pid forms (`ps -o pgid= -p N`, `ps -o pid= --ppid N`) are NOT violations.
#
# WHAT: scans scripts/ (incl. lib/) and hooks/ for executable `ps -e`, `ps -eo`,
# `ps aux`, `ps -A` (and long forms --eselect/--all; option clusters like
# `ps -eO ...` count). A pure comment line (`# ...`, `// ...`) never trips the
# gate; a one-off diagnostic that genuinely needs the whole table (test leak
# snapshot, orphan sweep by tag) is exempted with an in-file comment
#   # allow-full-ps: <reason>        (or // allow-full-ps: <reason> in .js)
# on the SAME line as the violation.
#
# USAGE: bash scripts/lint-no-full-ps.sh [root] [subdir ...]
#   root defaults to the repo; subdirs default to "scripts hooks".
# Exit: 0 clean; 1 violations found (printed as file:line:text); 2 usage.
# Negative control: scripts/lint-no-full-ps.test.js plants a deliberately
# violating file in a temp root and asserts red, then green on the repo.

set -uo pipefail

root=""
if [ $# -gt 0 ] && [ -n "${1:-}" ]; then
  root="$1"; shift
fi
if [ -n "$root" ]; then
  [ -d "$root" ] || { echo "lint-no-full-ps: not a directory: $root" >&2; exit 2; }
else
  root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
fi
if [ $# -gt 0 ]; then
  scan_dirs=("$@")
else
  scan_dirs=(scripts hooks)
fi

found=0
for d in "${scan_dirs[@]}"; do
  [ -d "$root/$d" ] || continue
  while IFS= read -r -d '' f; do
    # Whole-table ps forms: `ps -e`, `ps -eo ...`, `ps -A`, `ps -eO ...`
    # (option cluster containing e or A — no trailing boundary, so the cluster
    # itself is the match), `ps --eselect`, `ps --all`, `ps aux`.
    # The leading class keeps `psycopg`, `wpes`, paths out.
    hits="$(grep -nE '(^|[^A-Za-z0-9_./-])ps[[:space:]]+(-[A-Za-z]*[eA]|--(eselect|all))|(^|[^A-Za-z0-9_./-])ps[[:space:]]+aux([^A-Za-z0-9]|$)' "$f" 2>/dev/null)" || continue
    [ -n "$hits" ] || continue
    while IFS= read -r line; do
      [ -n "$line" ] || continue
      ln="${line%%:*}"
      text="${line#*:}"
      case "$text" in
        *allow-full-ps:*) continue ;;   # in-file exemption with a reason
      esac
      # Skip pure comment lines: optional whitespace then `#` or `//`.
      trimmed="${text#"${text%%[![:space:]]*}"}"
      case "$trimmed" in
        '#'*) continue ;;
        '//'*) continue ;;
      esac
      echo "$f:$ln:$text"
      found=$((found + 1))
    done <<< "$hits"
  done < <(find "$root/$d" -type f \( -name '*.sh' -o -name '*.js' -o -name '*.bash' -o -name '*.zsh' \) -print0 2>/dev/null)
done

if [ "$found" -gt 0 ]; then
  echo "lint-no-full-ps: $found whole-table ps call(s) above — read per-pid instead (/proc/<pid>/stat, /proc/<pid>/task/*/children), or exempt a one-off diagnostic with '# allow-full-ps: <reason>' on the violating line." >&2
  exit 1
fi
exit 0