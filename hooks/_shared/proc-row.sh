# proc-row.sh — sourced by the sh entry points (fleet-hook-run.sh, stop-aggregator-prefilter.sh): one {"kind":"proc"} row
# for a hook that ends without node (單 01M9V94HT5PSXH5PH9X1P428SF).
#
# Same row as hooks/_shared/proc-row.js writes, plus "path":"fast". "at" is a UTC ISO timestamp: bash prints it with a
# builtin; other shells read the small /proc/driver/rtc file, and only if that is missing btime plus /proc/uptime. Readers
# (scripts/hook-usage-rollup.js, scripts/hook-cpu-window.sh) attribute the row by it; a row with "at":null goes to the
# hour of the previous row in the same file. CPU comes from /proc/self/stat (own and reaped children, USER_HZ 100);
# anything unreadable stays null and the row is still written.
#
# The row starts no process: no command substitution, no date(1). It never writes to stdout or stderr and never changes the
# exit code. The stats directory is created by the node writer, not here: a missing one means no row. Rotation stays with
# the node writer (hooks/_shared/hook-log.js) as well.
#
# Sourced files share their names with the caller: every variable and function here starts with pf_ (and proc_row_fast), and
# the functions are safe under `set -u`. Sourcing starts the wall clock.

# pf_clock: pf_now = milliseconds since boot, empty without /proc/uptime.
pf_clock() {
  pf_now=
  if { read -r pf_up pf_rest; } 2>/dev/null </proc/uptime; then
    case $pf_up in *[!0-9.]*|'') : ;; *.??) pf_now=${pf_up%.*}${pf_up#*.}0 ;; esac
  fi
}
pf_clock
pf_began=$pf_now

# pf_utc_at <epoch-seconds> → pf_at = YYYY-MM-DDTHH:MM:SSZ. Pure arithmetic, no process.
pf_pad2() { if [ "$1" -lt 10 ]; then pf_pad=0$1; else pf_pad=$1; fi; }
# pf_sec <ticks> -> pf_s = seconds with three decimals. USER_HZ is 100 on Linux: 1 tick = 10 ms.
pf_sec() { pf_pad2 $(( $1 % 100 )); pf_s=$(( $1 / 100 )).${pf_pad}0; }
pf_utc_at() {
  pf_u_sod=$(( $1 % 86400 ))
  pf_u_z=$(( $1 / 86400 + 719468 ))
  pf_u_era=$(( pf_u_z / 146097 ))
  pf_u_doe=$(( pf_u_z - pf_u_era * 146097 ))
  pf_u_yoe=$(( (pf_u_doe - pf_u_doe / 1460 + pf_u_doe / 36524 - pf_u_doe / 146096) / 365 ))
  pf_u_y=$(( pf_u_yoe + pf_u_era * 400 ))
  pf_u_doy=$(( pf_u_doe - (365 * pf_u_yoe + pf_u_yoe / 4 - pf_u_yoe / 100) ))
  pf_u_mp=$(( (5 * pf_u_doy + 2) / 153 ))
  pf_u_d=$(( pf_u_doy - (153 * pf_u_mp + 2) / 5 + 1 ))
  if [ "$pf_u_mp" -lt 10 ]; then pf_u_mth=$(( pf_u_mp + 3 )); else pf_u_mth=$(( pf_u_mp - 9 )); fi
  if [ "$pf_u_mth" -le 2 ]; then pf_u_y=$(( pf_u_y + 1 )); fi
  pf_pad2 "$pf_u_mth"; pf_u_mth=$pf_pad
  pf_pad2 "$pf_u_d"; pf_u_d=$pf_pad
  pf_pad2 $(( pf_u_sod / 3600 )); pf_u_hh=$pf_pad
  pf_pad2 $(( (pf_u_sod % 3600) / 60 )); pf_u_mi=$pf_pad
  pf_pad2 $(( pf_u_sod % 60 )); pf_u_ss=$pf_pad
  pf_at="${pf_u_y}-${pf_u_mth}-${pf_u_d}T${pf_u_hh}:${pf_u_mi}:${pf_u_ss}Z"
}

# proc_row_fast <hook> <tool> <event> [<exit code> <path> <children: 1 or empty>]   (tool and event empty when unknown)
proc_row_fast() {
  pf_hook=$1
  pf_tool=$2
  pf_event=$3
  pf_exit=${4:-0}
  pf_path=${5:-fast}
  pf_kids=${6-1}
  pf_file=${AUTOPILOT_GUARD_STATS:-${XDG_STATE_HOME:-${HOME:-}/.local/state}/autopilot/guard-stats.jsonl}
  [ "$pf_file" = off ] && return 0
  if [ -z "${AUTOPILOT_GUARD_STATS:-}" ] && [ "${AUTOPILOT_TEST_RUN_GUARD:-}" = 1 ]; then return 0; fi
  # Open is guarded up front. A missing directory is not created here (that would be another
  # process, and the node writer creates it on the normal path). A failed open never reaches
  # the redirection, so the shell does not diagnose it and the hook does not fail.
  pf_dir=${pf_file%/*}
  [ "$pf_dir" = "$pf_file" ] && pf_dir=.
  [ -d "$pf_dir" ] && [ ! -d "$pf_file" ] || return 0
  if [ -e "$pf_file" ]; then [ -w "$pf_file" ] || return 0; else [ -w "$pf_dir" ] || return 0; fi
  pf_cpu=null pf_child=null pf_rss=null
  if IFS= read -r pf_line </proc/self/stat 2>/dev/null; then
    pf_line=${pf_line##*\)}
    set -- $pf_line
    # fields 3.. of /proc/self/stat: state=$1 ... utime=$12 stime=$13 cutime=$14 cstime=$15
    case ${12:-}${13:-}${14:-}${15:-} in *[!0-9]*|'') set -- ;; esac
    if [ "$#" -ge 15 ]; then
      pf_sec $(( ${12} + ${13} ))
      pf_cpu=$pf_s
      if [ -n "$pf_kids" ]; then
        pf_sec $(( ${14} + ${15} ))
        pf_child=$pf_s
      fi
    fi
  fi
  while IFS= read -r pf_line; do
    case $pf_line in
      VmHWM:*)
        set -- $pf_line # "VmHWM:  <n> kB" (the separator is a tab in /proc/self/status)
        pf_rss=${2:-}
        case ${pf_rss:-} in *[!0-9]*|'') pf_rss=null ;; *) pf_rss=$((pf_rss)) ;; esac
        break
        ;;
    esac
  done 2>/dev/null </proc/self/status
  pf_seat=${AUTOPILOT_FLEET_ADDRESS:-${FLEET_ADDRESS:-}}
  pf_seat=${pf_seat%%@*}
  pf_seat=${pf_seat##*/}
  [ -n "$pf_seat" ] || pf_seat=${FLEET_SEAT:-}
  # The seat name is free text from the environment: quote and backslash are escaped, control characters dropped.
  case $pf_seat in
    *[\"\\]*|*[[:cntrl:]]*)
      pf_left=$pf_seat
      pf_seat=
      while [ -n "$pf_left" ]; do
        pf_tail=${pf_left#?}
        pf_c=${pf_left%"$pf_tail"}
        pf_left=$pf_tail
        case $pf_c in
          [\"\\]) pf_seat=$pf_seat\\$pf_c ;;
          [[:cntrl:]]) ;;
          *) pf_seat=$pf_seat$pf_c ;;
        esac
      done
      ;;
  esac
  case $pf_event in '') pf_event=null ;; *) pf_event="\"$pf_event\"" ;; esac
  # The tool name is cut out of the payload, not parsed: anything but a plain name would break the JSON line.
  case $pf_tool in ''|*[!A-Za-z0-9_.:-]*) pf_tool=null ;; *) pf_tool="\"$pf_tool\"" ;; esac
  # Wall clock without a process. Bash has EPOCHREALTIME and printf %(fmt)T; other sh reads
  # btime and /proc/uptime and formats them in the shell. "at" stays JSON null only when both fail.
  pf_at=null
  if [ -n "${BASH_VERSION:-}" ] && [ -n "${EPOCHREALTIME:-}" ]; then
    pf_tz=${TZ-}
    TZ=UTC
    printf -v pf_at '%(%Y-%m-%dT%H:%M:%SZ)T' -1
    if [ -n "$pf_tz" ]; then TZ=$pf_tz; else unset TZ; fi
    pf_at="\"$pf_at\""
  else
    pf_rt= pf_rd=
    while IFS= read -r pf_line; do
      case $pf_line in
        rtc_time*) pf_rt=${pf_line#*: } ;;
        rtc_date*) pf_rd=${pf_line#*: } ;;
      esac
      [ -n "$pf_rt" ] && [ -n "$pf_rd" ] && break
    done 2>/dev/null </proc/driver/rtc
    case $pf_rd in
      [0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]) ;;
      *) pf_rd= ;;
    esac
    case $pf_rt in
      [0-9][0-9]:[0-9][0-9]:[0-9][0-9]) ;;
      *) pf_rt= ;;
    esac
    if [ -n "$pf_rd" ] && [ -n "$pf_rt" ]; then
      pf_at="\"${pf_rd}T${pf_rt}Z\""
    else
      pf_btime=
      while IFS= read -r pf_line; do
        case $pf_line in
          btime\ *) pf_btime=${pf_line#btime }; break ;;
        esac
      done 2>/dev/null </proc/stat
      pf_up=
      IFS= read -r pf_up pf_rest </proc/uptime 2>/dev/null || pf_up=
      pf_up=${pf_up%%.*}
      case ${pf_btime:-} in *[!0-9]*|'') pf_btime= ;; esac
      case ${pf_up:-} in *[!0-9]*|'') pf_up= ;; esac
      if [ -n "$pf_btime" ] && [ -n "$pf_up" ]; then
        pf_utc_at $(( pf_btime + pf_up ))
        pf_at="\"$pf_at\""
      fi
    fi
  fi
  pf_clock
  pf_ms=null
  if [ -n "$pf_began" ] && [ -n "$pf_now" ]; then pf_ms=$((pf_now - pf_began)); fi
  printf '{"kind":"proc","hook":"%s"%s,"event":%s,"tool":%s,"pid":%s,"at":%s,"ms":%s,"cpu_s":%s,"child_cpu_s":%s,"max_rss_kb":%s,"exit":%s,"members":[],"path":"%s"}\n' \
    "$pf_hook" "${pf_seat:+,\"seat\":\"$pf_seat\"}" "$pf_event" "$pf_tool" "$$" \
    "$pf_at" "$pf_ms" "$pf_cpu" "$pf_child" "$pf_rss" "$pf_exit" "$pf_path" \
    2>/dev/null >>"$pf_file" || :
}
