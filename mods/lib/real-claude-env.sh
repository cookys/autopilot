#!/usr/bin/env bash
# mods/lib/real-claude-env.sh - sourced by mods/{core,live,viewer,roundtable}/run-tests.sh; defines mods_run_plugin_test <tmp> [args].
#
# The suite env puts a sentinel `claude` first on PATH (it exits 97) so no suite can reach a model. These three runners only need the
# engine's plugin test runner, which makes no model call (the one model-shaped test, viewer/assist.test.ts, mocks model.complete).
# AUTOPILOT_MODS_REAL_CLAUDE=<path to the real claude binary> lets them use it, and ONLY it: no PATH search, no default.
#   unset or empty   behaves exactly as before: `timeout 600 claude plugin test <tmp> args` from the PATH (the sentinel -> rc 97)
#   set              runs that binary with HOME, XDG_*, CLAUDE_CONFIG_DIR inside one fresh empty mktemp -d, auth env vars removed, then goes
#                    RED (rc 98, message on stderr) if that dir holds a .credentials.json or any *.jsonl (a transcript = a session/model call);
#                    the dir is removed afterwards either way.
# Returns the test run's rc (98 when the guard fires and the run itself was green).
#
# BL-0396 helpers: /proc/<pid>/stat fields are read after the last ')' in case the comm field contains spaces or parens.
mods_pg_starttime() { # <pid>: starttime (field 22); empty when the process is gone or unreadable
  sed -n 's/^[0-9]* (.*) //p' "/proc/$1/stat" 2>/dev/null | awk '{ print $20; exit }'
}
mods_pg_alive() { # <pgid>: 0 when any non-zombie process of that process group is alive
  awk -v pg="$1" '
    { i = 0; for (k = 1; k <= NF; k++) if ($k ~ /\)$/) i = k
      if (i == 0) next
      if ($(i + 3) == pg && $(i + 1) != "Z") found = 1
    }
    END { exit (found ? 0 : 1) }' <(cat /proc/[0-9]*/stat 2>/dev/null)   # cat: a process that exits mid-scan must not abort awk
}
mods_run_plugin_test() {
  local tmp="$1"; shift
  # BL-0576: the direct caller's source file (BASH_SOURCE[1]; [0] is this lib) decides. viewer's and roundtable's run-tests.sh stage a copy of
  # mods/live only as an import source, and their own top-level rm leaves nested tests (pages/, wide/) behind, which the engine then runs too;
  # strip the staged copy recursively before the engine starts. live's own runner stages live because live IS the thing under test — it keeps
  # the whole suite. Unknown callers (e.g. the guard test) get the unchanged behaviour.
  local caller="${BASH_SOURCE[1]:-}" caller_dir=""
  if [ -n "$caller" ]; then
    caller_dir="$(CDPATH='' cd -- "$(dirname -- "$caller")" >/dev/null 2>&1 && pwd)" || caller_dir=""
    if [ -n "$caller_dir" ]; then
      caller="$caller_dir/$(basename -- "$caller")"
    fi
  fi
  case "$caller" in
    */mods/viewer/run-tests.sh|*/mods/roundtable/run-tests.sh|mods/viewer/run-tests.sh|mods/roundtable/run-tests.sh)
      if [ -d "$tmp/mods/live" ]; then
        find "$tmp/mods/live" -type f \( -name '*.test.ts' -o -name '*.test.js' \) -delete || return $?
      fi
      ;;
  esac
  if [ -z "${AUTOPILOT_MODS_REAL_CLAUDE:-}" ]; then
    # BL-0458: without this, `timeout` exits 127 silently after the node tests have already printed their pass counts.
    if ! command -v claude >/dev/null 2>&1; then
      echo "mods: claude is not on PATH; the engine tests did NOT run (set AUTOPILOT_MODS_REAL_CLAUDE or fix PATH)" >&2
      return 127
    fi
    (cd "$tmp" && timeout 600 claude plugin test "$tmp" "$@")
    return $?
  fi
  local bin="$AUTOPILOT_MODS_REAL_CLAUDE" root rc=0 found="" frc=0 scan_bad="" pid="" st0="" st1="" t_int="" t_term=""
  if [ ! -f "$bin" ] || [ ! -x "$bin" ]; then
    echo "AUTOPILOT_MODS_REAL_CLAUDE=$bin is not an executable file" >&2
    return 99
  fi
  case "$bin" in /*) ;; *) bin="$PWD/$bin" ;; esac
  root="$(mktemp -d)"
  local id0; id0="$(stat -c %d:%i "$root")"
  mkdir -p "$root/home" "$root/config" "$root/xdg-config" "$root/xdg-data" "$root/xdg-state" "$root/xdg-cache"
  if command -v setsid >/dev/null 2>&1; then
    # BL-0396: the run gets its own process group so its background children (including the ones an expired `timeout` leaves behind)
    # can be KILLed as a group before the identity check below. A descendant that calls setsid itself escapes the group kill and can
    # still race; covering that needs a cgroup, which is deliberately not done.
    ( cd "$tmp" && exec env -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN -u CLAUDE_CODE_OAUTH_TOKEN -u CLAUDE_CODE_OAUTH_REFRESH_TOKEN \
      -u CLAUDE_CODE_USE_BEDROCK -u CLAUDE_CODE_USE_VERTEX -u CLAUDE_CODE_USE_FOUNDRY -u ANTHROPIC_BASE_URL -u ANTHROPIC_BEDROCK_BASE_URL \
      -u ANTHROPIC_VERTEX_PROJECT_ID -u AWS_ACCESS_KEY_ID -u AWS_SECRET_ACCESS_KEY -u AWS_SESSION_TOKEN -u AWS_PROFILE \
      -u GOOGLE_APPLICATION_CREDENTIALS \
      HOME="$root/home" CLAUDE_CONFIG_DIR="$root/config" XDG_CONFIG_HOME="$root/xdg-config" XDG_DATA_HOME="$root/xdg-data" \
      XDG_STATE_HOME="$root/xdg-state" XDG_CACHE_HOME="$root/xdg-cache" \
      setsid timeout -k 10 600 "$bin" plugin test "$tmp" "$@" ) &
    pid=$!
    st0="$(mods_pg_starttime "$pid")" || st0=""
    # BL-0396: do not install the group-kill trap until the child has actually created its group;
    # a signal in between would kill -- "-$pid" against a group that does not exist yet and the
    # helper would exit while the test keeps running without its identity scan.
    local _g
    # Cover the startup window: a signal before the group exists must still kill the child.
    trap 'if [ -n "${pid:-}" ] && [ "$pid" -gt 1 ] 2>/dev/null; then kill -KILL -- "-$pid" 2>/dev/null || true; kill -KILL "$pid" 2>/dev/null || true; fi; exit 130' INT TERM
    for _g in 1 2 3 4 5 6 7 8 9 10; do kill -0 "$pid" 2>/dev/null || break; [ "$(ps -o pgid= -p "$pid" 2>/dev/null | tr -d ' ')" = "$pid" ] && break; sleep 0.5; done
    if kill -0 "$pid" 2>/dev/null && [ "$(ps -o pgid= -p "$pid" 2>/dev/null | tr -d ' ')" != "$pid" ]; then
      kill -KILL "$pid" 2>/dev/null || true
      wait "$pid" 2>/dev/null || rc=$?
      scan_bad="the run never created its own process group, so its background children could not be group-killed before the identity check"
      pid=""
    fi
    t_int="$(trap -p INT)"; t_term="$(trap -p TERM)"
    if [ -n "${pid:-}" ]; then
      trap 'if [ -n "${pid:-}" ] && [ "$pid" -gt 1 ] 2>/dev/null; then kill -KILL -- "-$pid" 2>/dev/null || true; fi; exit 130' INT TERM
      wait "$pid" || rc=$?
      if [ -n "$t_int" ]; then eval "$t_int"; else trap - INT; fi   # restore the caller's INT/TERM traps (trap -p prints nothing for a default)
      if [ -n "$t_term" ]; then eval "$t_term"; else trap - TERM; fi
    fi
  else
    # BL-0396: without setsid there is no process-group isolation, so background children could
    # re-root the sandbox between the run and the identity check. Fail closed instead of running.
    echo "setsid is unavailable; refusing to run the real claude test without process-group isolation" >&2
    return 98
  fi
  # BL-0396: kill the whole run group before the identity check — the leader being dead does not stop a background child from
  # re-rooting the sandbox between the run and the scan. Never signal an empty, 0 or 1 pid; if /proc/$pid/stat exists with a
  # different starttime the pid was reused: do not signal.
  if [ -n "$pid" ] && [ "$pid" -gt 1 ] 2>/dev/null; then
    st1="$(mods_pg_starttime "$pid")" || st1=""
    if [ ! -e "/proc/$pid/stat" ] || [ "$st1" = "$st0" ]; then
      kill -KILL -- "-$pid" 2>/dev/null || true
    fi
    local _i
    for _i in 1 2 3 4 5 6 7 8 9 10; do   # bounded drain (~5 s): until no non-zombie member of the group is left
      mods_pg_alive "$pid" || break
      sleep 0.5
    done
    if mods_pg_alive "$pid"; then
      scan_bad="background children of the claude run were still alive 5 s after the group was killed, so the sandbox could still be changed"
    fi
  fi
  if [ -L "$root" ]; then
    # the child replaced the root with a symlink: nothing behind it is ours to scan, chmod or remove
    scan_bad="the sandbox dir $root was replaced by a symlink, so nothing could be checked"
    rm -f "$root" || true
  elif [ ! -d "$root" ]; then
    scan_bad="the sandbox dir $root is gone, so nothing could be checked"
  elif [ "$(stat -c %d:%i "$root" 2>/dev/null)" != "$id0" ]; then
    scan_bad="the sandbox dir $root is no longer the directory that was created, so nothing could be checked"
    rm -rf "$root" || true
  else
    found="$(find "$root" \( -name '.credentials.json' -o -name '*.jsonl' \) -print 2>/dev/null)" || frc=$?
    [ "$frc" -eq 0 ] || scan_bad="the scan of $root was incomplete (find exit $frc, e.g. an unreadable subdir)"
    # make unreadable dirs removable; find -P (the default) never follows a symlink, and only real directories are touched
    find "$root" -type d ! -perm -u+rwx -exec chmod u+rwx {} + 2>/dev/null || true
    rm -rf "$root" || true
  fi
  if [ -n "$scan_bad" ]; then
    echo "mods real-claude guard RED: $scan_bad" >&2
    [ "$rc" -ne 0 ] || rc=98
  fi
  if [ -n "$found" ]; then
    echo "mods real-claude guard RED: the empty config dir gained a credentials file or a transcript (a session or model call happened):" >&2
    printf '%s\n' "$found" | sed "s#^$root/##; s#^#  #" >&2
    [ "$rc" -ne 0 ] || rc=98
  fi
  return "$rc"
}
