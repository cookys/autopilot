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
# WHAT: scans scripts/ (incl. lib/) and hooks/ for executable whole-table `ps`
# calls — `ps -e`, `ps -eo`, `ps aux`, `ps -A` (long forms --eselect/--all;
# option clusters like `ps -eO ...` count), WITH or WITHOUT an absolute path
# (`/usr/bin/ps -e`, `/bin/ps -eo`, `./ps aux` — must-fix psfix2: the old
# leading class excluded `/`, so path-prefixed forms never hit). A pure comment
# line (`# ...`, `// ...`) never trips the gate.
#
# EXEMPTION (must-fix psfix2: the old gate honored any same-line substring
# `allow-full-ps:`, so the marker inside an argv string exempted the line):
# the exemption is valid ONLY when a same-line `#` (shell) or `//` (js) comment
# contains `allow-full-ps:` followed by a non-empty reason. The marker must be
# in a real comment, never in quoted argv/data. A previous line that is itself
# a pure comment carrying `allow-full-ps: <reason>` also exempts the next line.
#   # allow-full-ps: <reason>        (or // allow-full-ps: <reason> in .js)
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
# Whole-table ps forms, path-prefixed or bare. The leading class keeps
# `psycopg`, `wpes` and bare words out; it ALLOWS `/`, `.` and `-` before
# `ps` so `/usr/bin/ps -e`, `/bin/ps -eo`, `./ps aux` are caught, while
# `ps -o pgid= -p N` / `ps -o pid= --ppid N` (single-pid forms) still never
# match. Option clusters like `-eO` count (no trailing boundary).
# The regexes live in VARIABLES: an inline `[[ =~ \b... ]]` pattern has its
# backslash consumed by word processing (\b becomes a literal b), so the
# word-boundary class silently matched nothing.
re_ps='(^|[^A-Za-z0-9_])\b(/[^[:space:]]*/)?ps[[:space:]]+(-[A-Za-z]*[eA]|--(eselect|all))'
re_aux='(^|[^A-Za-z0-9_])\b(/[^[:space:]]*/)?ps[[:space:]]+aux([^A-Za-z0-9]|$)'
for d in "${scan_dirs[@]}"; do
  [ -d "$root/$d" ] || continue
  while IFS= read -r -d '' f; do
    # Scan EVERY line so a pure-comment exemption line is seen even when the
    # violation is on the NEXT line (must-fix psfix2: the old loop iterated only
    # grep hits, so the previous-line exemption could never fire).
    prev_comment_exempt=0
    ln=0
    while IFS= read -r text || [ -n "$text" ]; do
      ln=$((ln + 1))
      # Pure comment line: optional whitespace then `#` or `//`. It never trips
      # the gate; a pure comment carrying `allow-full-ps: <reason>` exempts the
      # NEXT line too.
      trimmed="${text#"${text%%[![:space:]]*}"}"
      case "$trimmed" in
        '#'*)
          case "$trimmed" in
            *allow-full-ps:*) prev_comment_exempt=1 ;;
            *) prev_comment_exempt=0 ;;
          esac
          continue ;;
        '//'*)
          case "$trimmed" in
            *allow-full-ps:*) prev_comment_exempt=1 ;;
            *) prev_comment_exempt=0 ;;
          esac
          continue ;;
      esac
      if ! [[ "$text" =~ $re_ps ]] && ! [[ "$text" =~ $re_aux ]]; then
        prev_comment_exempt=0
        continue
      fi
      # Exemption: a same-line `#` or `//` comment (shell or js) carrying
      # `allow-full-ps:` plus a non-empty reason. Marker inside argv/quotes
      # (no comment opener before it) does NOT exempt. Must-fix psfix2.
      if [[ "$text" =~ (^|[^A-Za-z0-9_])(#|//)[[:space:]]*allow-full-ps:[[:space:]]*[^[:space:]] ]]; then
        prev_comment_exempt=0
        continue
      fi
      if [ "$prev_comment_exempt" -eq 1 ]; then
        prev_comment_exempt=0
        continue
      fi
      prev_comment_exempt=0
      echo "$f:$ln:$text"
      found=$((found + 1))
    done < "$f"
  done < <(find "$root/$d" -type f \( -name '*.sh' -o -name '*.js' -o -name '*.bash' -o -name '*.zsh' \) -print0 2>/dev/null)
done

if [ "$found" -gt 0 ]; then
  echo "lint-no-full-ps: $found whole-table ps call(s) above — read per-pid instead (/proc/<pid>/stat, /proc/<pid>/task/*/children), or exempt a one-off diagnostic with '# allow-full-ps: <reason>' in a same-line comment." >&2
  exit 1
fi
exit 0