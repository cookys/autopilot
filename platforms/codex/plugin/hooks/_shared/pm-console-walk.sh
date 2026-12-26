# pm-console-walk.sh — ONE copy of the console half of the "isPmConsole member" judgment
# from hooks/stop-aggregator-prefilter.sh, extracted so the second sh Stop prefilter
# (hooks/opt-in-multiplexer-stop.sh, 單 01MA6CR59EE13MR5XBR6A7CWF4) runs the same walk
# instead of a second copy. The seat half (env_defined / is_pm) lives in pm-seat.sh.
#
# pm_console_walk <cwd> — the sh twin of the console half of isPmConsole()
# (hooks/_shared/pm-console.js): walk <cwd> up to its git root and read
# .claude/console.json there. Sets console_program=1 when a program-mode
# autopilot.console/1 console.json is visible above <cwd>, or when the walk cannot
# decide (a non-absolute cwd, or no git root reached). 0 only when a git root was
# reached and its console.json is absent or not program-mode — the one state in which
# an isPmConsole member is provably idle for a defined non-PM seat.
pm_console_walk() {
  console_program=1
  case $1 in
    /*) ;;
    *) return 0 ;;
  esac
  dir=$1
  while :; do
    marker=0
    if [ -f "$dir/.git" ]; then
      marker=1
    elif [ -d "$dir/.git" ] && [ -f "$dir/.git/HEAD" ]; then
      marker=1
    fi
    if [ "$marker" = 1 ]; then
      console_program=0
      f=$dir/.claude/console.json
      if [ -f "$f" ] \
        && grep -q 'autopilot\.console/1' "$f" 2>/dev/null \
        && grep -q '"mode"[[:space:]]*:[[:space:]]*"program"' "$f" 2>/dev/null; then
        console_program=1
      fi
      break
    fi
    parent=${dir%/*}
    [ -n "$parent" ] || parent=/
    [ "$parent" != "$dir" ] || break
    dir=$parent
  done
}
