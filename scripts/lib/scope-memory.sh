#!/usr/bin/env bash
# scope-memory.sh — memory cap for dispatch systemd-run --user --scope groups
# (fleet 01MAKQK7M6B8X0KF897WM3HM6Q; 2026-12-25 05:20:43 game-host incident: an
# unbounded python3 inside one dispatch ate 15.8 GB, the host ran out of memory
# and the kernel killed processes).
#
# Additive ONLY — no gate, no review step, no refusal: when the cap cannot be
# resolved or applied, the caller dispatches exactly as before.
#
# scope_memory_args_into <array_name> fills <array_name> with
#   -p MemoryMax=<N>G -p MemorySwapMax=1G -p OOMPolicy=continue
# or leaves it empty when there is no cap. N resolution order:
#   1. env AUTOPILOT_DISPATCH_MEM_MAX_GB
#   2. config key dispatch.mem_max_gb (~/.autopilot/config.json;
#      AUTOPILOT_CONFIG_FILE honoured, same ladder as dispatch-foreman.sh)
#   3. default: one quarter of total RAM from /proc/meminfo, clamped to
#      [4, 32] GiB (integer division)
# Value rules: "off" → no cap, no probe, no message. A set value that is not an
# integer in 1..4096 falls back to the default with ONE stderr line.
# /proc/meminfo unreadable → no cap. The chosen properties are probed ONCE per
# dispatch (per process) with `systemd-run --user --scope <props> -- true`;
# unsupported → no cap, one stderr line, dispatch as before. The probe is never
# retried within the same dispatch.
#
# scope_memory_read_oom_kills <unit> [countfile] reads the dispatch's
# oom_kill count into WORKER_OOM_KILLS: a non-empty <countfile> (written by the
# in-scope shell from scope_memory_wrap_prepare) wins, else the unit's
# memory.events is read via systemctl — which only works before the scope is
# torn down; unreadable/unknown → empty (the result JSON then omits the field).
#
# scope_memory_json_fields builds the result-JSON suffix from WORKER_OOM_KILLS /
# SCOPE_MEMORY_GB and prints the operator stderr line when the cap killed a
# worker. Empty unless oom_kill > 0.
#
# scope_memory_bus_prefix_into <array_name> fills <array_name> with the argv
# prefix that lets `systemd-run --user` reach the user bus on seats whose
# environment carries neither XDG_RUNTIME_DIR nor DBUS_SESSION_BUS_ADDRESS
# (01MAMZ6M6HPM97Y6FGMZVQ1KW1: the agent seat lacks both, the probe could not
# connect and the cap was silently dropped — while /run/user/<uid>/bus is right
# there). The two variables are NEVER exported: the dispatcher derives worktree
# and temp locations from XDG_RUNTIME_DIR, so the prefix applies to the one
# systemd-run invocation only, and the worker's own env is cleaned by env -i.
#
# No side effects at source time beyond initializing two globals.

# Once-per-dispatch probe cache: SCOPE_MEMORY_RESOLVED=1 after the first
# resolution; SCOPE_MEMORY_ARGS holds the systemd-run properties (possibly
# empty); SCOPE_MEMORY_GB holds the resolved cap in GiB (empty when no cap).
# SCOPE_MEMORY_WRAP=1 whenever a cap VALUE resolved (even when the probe later
# drops the properties) — it gates the in-scope counting shell.
SCOPE_MEMORY_RESOLVED=0
SCOPE_MEMORY_GB=""
SCOPE_MEMORY_ARGS=()
SCOPE_MEMORY_WRAP=0
# SCOPE_MEMORY_BUS_PREFIX (scope_memory_bus_prefix_into's once-per-process
# cache) is deliberately NOT initialized here: the function treats "unset" as
# not-yet-computed, and a source-time empty array would cache the empty prefix
# before the environment was ever looked at.

scope_memory_stderr() { printf 'scope-memory: %s\n' "$1" >&2; }

# scope_memory_gb_is_valid <value> → 0 when value is an integer in 1..4096.
scope_memory_gb_is_valid() {
  case "$1" in
    ''|*[!0-9]*) return 1 ;;
  esac
  [ "$1" -ge 1 ] && [ "$1" -le 4096 ]
}

# scope_memory_default_gb [meminfo_path] → prints the default cap in GiB
# (total/4, clamped to [4,32]); prints nothing when the file is missing,
# unreadable or has no parseable MemTotal line.
scope_memory_default_gb() {
  local f="${1:-/proc/meminfo}" kb n
  [ -r "$f" ] || return 0
  kb="$(awk '$1=="MemTotal:" && $2~/^[0-9]+$/ {print $2; exit}' "$f" 2>/dev/null || true)"
  case "$kb" in
    ''|*[!0-9]*) return 0 ;;
  esac
  n=$(( kb / 4 / 1024 / 1024 ))
  [ "$n" -lt 4 ] && n=4
  [ "$n" -gt 32 ] && n=32
  printf '%s\n' "$n"
}

# scope_memory_config_gb → prints the raw dispatch.mem_max_gb value from the
# operator config (number or string), empty when unset or unreadable.
scope_memory_config_gb() {
  local cfg="${AUTOPILOT_CONFIG_FILE:-$HOME/.autopilot/config.json}" v=""
  [ -f "$cfg" ] || return 0
  v="$(node -e 'try{const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const c=j&&j.dispatch&&j.dispatch.mem_max_gb;if(typeof c==="number"&&Number.isFinite(c))process.stdout.write(String(c));else if(typeof c==="string")process.stdout.write(c);}catch{}' "$cfg" 2>/dev/null || true)"
  printf '%s' "$v"
}

# _scope_memory_resolve — set SCOPE_MEMORY_GB and SCOPE_MEMORY_ARGS.
_scope_memory_resolve() {
  local raw="" gb=""
  raw="${AUTOPILOT_DISPATCH_MEM_MAX_GB:-}"
  [ -z "$raw" ] && raw="$(scope_memory_config_gb)"
  if [ "$raw" = "off" ]; then
    return 0
  fi
  if [ -z "$raw" ]; then
    gb="$(scope_memory_default_gb)"
    [ -n "$gb" ] || return 0   # /proc/meminfo unreadable → no cap
  else
    if scope_memory_gb_is_valid "$raw"; then
      gb=$((10#$raw))
    else
      gb="$(scope_memory_default_gb)"
      [ -n "$gb" ] || return 0
      scope_memory_stderr "記憶體上限值 '$raw' 不是 1～4096 的整數，改用預設 ${gb} G（AUTOPILOT_DISPATCH_MEM_MAX_GB 或 dispatch.mem_max_gb）"
    fi
  fi
  SCOPE_MEMORY_GB="$gb"
  SCOPE_MEMORY_WRAP=1
  SCOPE_MEMORY_ARGS=(-p "MemoryMax=${gb}G" -p "MemorySwapMax=1G" -p "OOMPolicy=continue")
  return 0
}

# scope_memory_bus_prefix_into <array_name> — the argv prefix for the ONE
# `systemd-run --user` invocation (01MAMZ6M6HPM97Y6FGMZVQ1KW1). Fills
# <array_name> with
#     env XDG_RUNTIME_DIR=<busdir> DBUS_SESSION_BUS_ADDRESS=unix:path=<bus>
# when the environment carries neither variable and the user bus socket exists
# and is owned by this uid (production path: /run/user/$(id -u)/bus; the
# test-only override SCOPE_MEMORY_BUS_SOCK points at a fixture socket and the
# XDG value follows its dirname). Empty when the environment already carries a
# usable setting (either variable set — caller-provided values are never
# overridden) or no owned socket exists (the probe then fails and the cap is
# dropped with the existing one-line explanation, exactly as before). The
# variables are never exported: the dispatcher derives worktree and temp
# locations from XDG_RUNTIME_DIR, so touching the process environment would
# move them; the prefix applies to the systemd-run call only and the worker's
# own env is cleaned by env -i. Resolved once per process and cached in the
# SCOPE_MEMORY_BUS_PREFIX global (which crosses the detach boundary via
# declare -p like the rest of this lib's state).
scope_memory_bus_prefix_into() {
  if [ -z "${SCOPE_MEMORY_BUS_PREFIX[@]+x}" ]; then
    SCOPE_MEMORY_BUS_PREFIX=()
    if [ -z "${XDG_RUNTIME_DIR:-}" ] && [ -z "${DBUS_SESSION_BUS_ADDRESS:-}" ]; then
      local uid="" bus=""
      uid="$(id -u 2>/dev/null || true)"
      case "$uid" in
        ''|*[!0-9]*) uid="" ;;
      esac
      if [ -n "$uid" ]; then
        bus="${SCOPE_MEMORY_BUS_SOCK:-/run/user/$uid/bus}"
        if [ -S "$bus" ] && [ "$(stat -c %u "$bus" 2>/dev/null || true)" = "$uid" ]; then
          SCOPE_MEMORY_BUS_PREFIX=(env "XDG_RUNTIME_DIR=${bus%/*}" "DBUS_SESSION_BUS_ADDRESS=unix:path=$bus")
        fi
      fi
    fi
  fi
  eval "$1=(\"\${SCOPE_MEMORY_BUS_PREFIX[@]}\")"
  return 0
}

# _scope_memory_probe — try the properties once; unsupported → drop the cap.
# The probe carries the same bus prefix the real launch will (a seat without
# the two env vars but with a live /run/user/<uid>/bus must not fail the probe
# and lose the cap), and clears the cap when the probe fails either way.
_scope_memory_probe() {
  [ "${#SCOPE_MEMORY_ARGS[@]}" -gt 0 ] || return 0
  if ! command -v systemd-run >/dev/null 2>&1; then
    scope_memory_stderr "找不到 systemd-run，派工不設記憶體上限"
    SCOPE_MEMORY_ARGS=()
    SCOPE_MEMORY_GB=""
    return 0
  fi
  local -a _sm_bus_pfx=()
  scope_memory_bus_prefix_into _sm_bus_pfx
  if ! ${_sm_bus_pfx[@]+"${_sm_bus_pfx[@]}"} systemd-run --user --scope --quiet ${SCOPE_MEMORY_ARGS[@]+"${SCOPE_MEMORY_ARGS[@]}"} -- true >/dev/null 2>&1; then
    scope_memory_stderr "systemd-run 不支援記憶體上限參數，派工不設記憶體上限"
    SCOPE_MEMORY_ARGS=()
    SCOPE_MEMORY_GB=""
  fi
  return 0
}

# scope_memory_args_into <array_name> — the caller's array is filled with the
# systemd-run property arguments (empty when no cap applies). The first call in
# a dispatch resolves and probes; later calls reuse that result.
scope_memory_args_into() {
  local arr="$1"
  if [ "${SCOPE_MEMORY_RESOLVED:-0}" -ne 1 ]; then
    SCOPE_MEMORY_RESOLVED=1
    _scope_memory_resolve
    _scope_memory_probe
  fi
  if [ "${#SCOPE_MEMORY_ARGS[@]}" -gt 0 ]; then
    eval "$arr=(\"\${SCOPE_MEMORY_ARGS[@]}\")"
  else
    eval "$arr=()"
  fi
  return 0
}

# scope_memory_read_oom_kills <unit> [countfile] sets WORKER_OOM_KILLS from the
# dispatch's memory.events. Priority: a non-empty <countfile> written by the
# in-scope shell (scope_memory_wrap_prepare) wins — it was read while the group
# still existed. Empty/garbage countfile or no countfile → fall back to reading
# the unit's memory.events via systemctl (works only while the unit is still
# resolvable; systemd deletes a scope when its last process exits). Unknown →
# empty (the result JSON then omits the field).

# The POSIX-sh outer shell run as the OUTERMOST process of the worker group
# (01MAMZ6M6HPM97Y6FGMZVQ1KW1): it runs the worker, then — at the moment the
# worker ends, while this shell is still a resident of the scope — reads the
# group's memory.events and stores the oom_kill count in $1, exiting with the
# worker's status. systemd removes the scope when its last process exits, so a
# reader outside the group can never see the counter (2026-12-25 incident: the
# count was always lost, memory_limit_hit never appeared). Builtins only: the
# shell must not spawn node or python.
SCOPE_MEMORY_SHELL_SCRIPT='cf="$1"; shift
"$@"
rc=$?
cg=""
if [ -r /proc/self/cgroup ]; then
  while IFS= read -r _l; do
    case $_l in 0::*) cg=${_l#0::} ;; esac
  done </proc/self/cgroup
fi
if [ -n "$cg" ] && [ -r "/sys/fs/cgroup$cg/memory.events" ]; then
  _oom=""
  while IFS= read -r _l; do
    case $_l in oom_kill" "*) _oom=${_l#oom_kill } ;; esac
  done <"/sys/fs/cgroup$cg/memory.events"
  if [ -n "$_oom" ]; then
    printf "%s" "$_oom" >"$cf" 2>/dev/null || :
  fi
fi
exit "$rc"'

# scope_memory_wrap_prepare <countfile_var> <prefix_array_var> — when the
# memory-cap feature is active for this dispatch (SCOPE_MEMORY_WRAP=1, set by
# _scope_memory_resolve even when the probe later drops the properties: a cap
# parameter being unsupported does not stop a whole-host OOM from killing
# processes, and the shell still counts those), creates the per-dispatch count
# file (mktemp: 0600, in the dispatcher's TMPDIR — never inside the worktree)
# and fills <prefix_array_var> with
#     sh -c "$SCOPE_MEMORY_SHELL_SCRIPT" sh <countfile>
# for the caller to insert right after the systemd-run `--` separator, before
# the worker's env -i. Cap off or unresolvable → both variables stay empty and
# the caller's launch line is byte-identical to the no-cap launch.
scope_memory_wrap_prepare() {
  eval "$1=''"
  eval "$2=()"
  [ "${SCOPE_MEMORY_WRAP:-0}" -eq 1 ] || return 0
  # _sm_cf must not collide with the caller's <countfile_var> name (a local of
  # the same name would shadow the eval-assignment on return).
  local _sm_cf=""
  _sm_cf="$(mktemp -t dispatch-oom-count-XXXXXX)" || return 0
  chmod 600 "$_sm_cf" 2>/dev/null || true
  eval "$1=\$_sm_cf"
  eval "$2=(sh -c \"\$SCOPE_MEMORY_SHELL_SCRIPT\" sh \"\$_sm_cf\")"
  return 0
}

# SCOPE_MEMORY_CGROUP_ROOT overrides the cgroup filesystem root in tests;
# production default is the real /sys/fs/cgroup (the in-scope shell above always
# reads the real /sys/fs/cgroup).
scope_memory_read_oom_kills() {
  WORKER_OOM_KILLS=""
  local cg="" ev="" oom="" cf="${2:-}" v=""
  # In-scope shell's count (scope_memory_wrap_prepare) is authoritative: it was
  # read while the group still existed. Empty file → the shell could not report
  # (killed before writing, or no wrap) → the systemctl path below.
  if [ -n "$cf" ] && [ -s "$cf" ]; then
    v="$(tr -d '[:space:]' <"$cf" 2>/dev/null || true)"
    case "$v" in
      ''|*[!0-9]*) ;;
      *) WORKER_OOM_KILLS="$v"; return 0 ;;
    esac
  fi
  cg="$(systemctl --user show "$1" -p ControlGroup --value 2>/dev/null || true)"
  [ -n "$cg" ] || return 0
  ev="${SCOPE_MEMORY_CGROUP_ROOT:-/sys/fs/cgroup}${cg}/memory.events"
  [ -r "$ev" ] || return 0
  oom="$(awk '$1=="oom_kill" {print $2; exit}' "$ev" 2>/dev/null || true)"
  case "$oom" in
    ''|*[!0-9]*) return 0 ;;
  esac
  WORKER_OOM_KILLS="$oom"
  return 0
}

# scope_memory_json_fields — result-JSON suffix for the dispatch wrap-up.
# oom_kill > 0 → `, "memory_limit_hit": true, "memory_max_gb": <N>` plus ONE
# stderr line naming the knob; otherwise empty (no field, no line).
scope_memory_json_fields() {
  local fields=""
  if [ -n "${WORKER_OOM_KILLS:-}" ] && [ "${WORKER_OOM_KILLS:-0}" -gt 0 ] 2>/dev/null; then
    fields=", \"memory_limit_hit\": true, \"memory_max_gb\": ${SCOPE_MEMORY_GB:-null}"
    printf 'dispatch-hetero: 派工用超過 %s GB 被系統砍掉行程；上限可用 dispatch.mem_max_gb 調\n' "${SCOPE_MEMORY_GB:-?}" >&2
  fi
  printf '%s' "$fields"
}
