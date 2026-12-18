#!/usr/bin/env bash
# lint-no-full-ps.sh — repo gate: no whole-table `ps` in scripts/ hooks/ (Fleet-Task 01MA4B4HHM).
#
# WHY: a whole-table `ps` (ps -e / ps -eo / ps aux / ps ax / ps -A) walks every task on
# the host; on a 250k-task box one call takes seconds, and a watchdog calling it
# every 15 s self-amplifies. Liveness and descendant judgments read per-pid
# instead: /proc/<pid>/stat and /proc/<pid>/task/*/children (see
# scripts/dispatch-hetero.sh _watchdog_proc_stat_rest / _worker_has_busy_descendant,
# scripts/lib/idle-watch.js readChildren). Single-pid forms (`ps -o pgid= -p N`,
# `ps -o pid= --ppid N`) are NOT violations. psfix round 3 (01MA4B4HHMDXSX763M3ZHN8RHD):
# lane liveness and kills target ONLY the single (pid, starttime)-recorded leader —
# no BFS walk from pid 1 or any arbitrary pgid, so no whole-table ps is needed.
#
# WHAT: scans scripts/ (incl. lib/) and hooks/ for executable whole-table `ps`
# calls — `ps -e`, `ps -eo`, `ps aux`, `ps ax`, `ps -A` (long forms --eselect/--all;
# option clusters like `ps -eO ...` count), WITH or WITHOUT an absolute path
# (`/usr/bin/ps -e`, `/bin/ps -eo`, `./ps aux` — must-fix psfix2: the old
# leading class excluded `/`, so path-prefixed forms never hit). A pure comment
# line (`# ...`, `// ...`) never trips the gate.
#
# EXEMPTION (psfix round 3): ONLY a standalone line — whitespace, then `#` (or
# `//` in .js files), then optional whitespace, then `allow-full-ps:` followed by
# a NON-EMPTY reason — placed immediately above the violating line exempts it:
#   # allow-full-ps: <reason>
# Same-line trailing markers never exempt (psfix2), and a marker inside quotes /
# argv strings never exempts (the exemption line is a pure comment, checked as
# a whole line). `//` is honored only in .js files; in shell files a `//` line
# is code (a URL), not a comment.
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
# match. Option clusters like `-eO` count (no trailing boundary). `ax` is the
# BSD-style all-processes form (psfix round 3: -e/-A/ax/-eo coverage).
# The regexes live in VARIABLES: an inline `[[ =~ \b... ]]` pattern has its
# backslash consumed by word processing (\b becomes a literal b), so the
# word-boundary class silently matched nothing.
re_ps='(^|[^A-Za-z0-9_])\b(/[^[:space:]]*/)?ps[[:space:]]+(-[A-Za-z]*[eA]|--(eselect|all))'
re_aux='(^|[^A-Za-z0-9_])\b(/[^[:space:]]*/)?ps[[:space:]]+aux([^A-Za-z0-9]|$)'
re_ax='(^|[^A-Za-z0-9_])\b(/[^[:space:]]*/)?ps[[:space:]]+ax([^A-Za-z0-9]|$)'
# Standalone exemption line: optional whitespace, `#` or `//`, optional
# whitespace, `allow-full-ps:`, optional whitespace, then a non-space reason.
re_exempt='^[[:space:]]*#[[:space:]]*allow-full-ps:[[:space:]]*[^[:space:]]'
re_js_exempt='^[[:space:]]*//[[:space:]]*allow-full-ps:[[:space:]]*[^[:space:]]'
for d in "${scan_dirs[@]}"; do
  [ -d "$root/$d" ] || continue
  while IFS= read -r -d '' f; do
    # `//` is a comment only in JS files; in .sh/.bash/.zsh a `//` line is code.
    case "$f" in *.js) slash_is_comment=1 ;; *) slash_is_comment=0 ;; esac
    # Scan EVERY line so a standalone exemption line is seen even when the
    # violation is on the NEXT line.
    prev_comment_exempt=0
    ln=0
    while IFS= read -r text || [ -n "$text" ]; do
      ln=$((ln + 1))
      # Pure comment line: optional whitespace then `#` (or `//` in .js). It
      # never trips the gate; a STANDALONE exemption line (exact format above,
      # immediately followed by the violating line) exempts the next line too.
      trimmed="${text#"${text%%[![:space:]]*}"}"
      case "$trimmed" in
        '#'*)
          if [[ "$text" =~ $re_exempt ]]; then prev_comment_exempt=1; else prev_comment_exempt=0; fi
          continue ;;
      esac
      if [ "$slash_is_comment" -eq 1 ]; then
        case "$trimmed" in
          '//'*)
            if [[ "$text" =~ $re_js_exempt ]]; then prev_comment_exempt=1; else prev_comment_exempt=0; fi
            continue ;;
        esac
      fi
      if ! [[ "$text" =~ $re_ps ]] && ! [[ "$text" =~ $re_aux ]] && ! [[ "$text" =~ $re_ax ]]; then
        prev_comment_exempt=0
        continue
      fi
      # Same-line trailing markers and markers inside quotes/argv NEVER exempt
      # (psfix round 3): only the standalone line above counts.
      if [ "$prev_comment_exempt" -eq 1 ]; then
        prev_comment_exempt=0
        continue
      fi
      echo "$f:$ln:$text"
      found=$((found + 1))
    done < "$f"
  done < <(find "$root/$d" -type f \( -name '*.sh' -o -name '*.js' -o -name '*.bash' -o -name '*.zsh' \) -print0 2>/dev/null)
done

if [ "$found" -gt 0 ]; then
  echo "lint-no-full-ps: $found whole-table ps call(s) above — read per-pid instead (/proc/<pid>/stat, /proc/<pid>/task/*/children), or exempt a one-off diagnostic with a standalone '# allow-full-ps: <reason>' line immediately above it." >&2
  exit 1
fi
exit 0