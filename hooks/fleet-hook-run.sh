#!/bin/sh
# sh hooks/fleet-hook-run.sh <hook-name> [args...]   (stdin = the hook's stdin)
# Preferred path: when fleet-hookq (FLEET_HOOKQ_BIN, default next to fleet-hook) is an executable file and AUTOPILOT_HOOKQ is
# not exactly 0, runs it once (it asks the guard daemon, else falls back to `fleet-hook run`, else node itself). Its stdout and
# exit code pass through; its stderr passes through minus a final `fleet-hook-ok v1 <name> ` marker line. Never re-runs node
# afterwards (hookq already did its own fallback; a second run would duplicate side effects). A stage that times out
# is recorded as inner_timeout and still falls through to the next stage and finally to node.
# Otherwise runs a blocking guard through `fleet-hook run` when it returns 0 or 2 and its last stderr line is
# `fleet-hook-ok v1 <hook-name> <allow|warn|block>`. The marker is stripped before forwarding output.
# Otherwise, discards binary output and replays the same stdin into `node hooks/<name>.js <args>`.
# Leftover $TMPDIR/autopilot-fleet-hook.* dirs (a run killed with SIGKILL never reaches the cleanup trap) are
# reaped by the hangar tmp-gc timer, not here: the hot path forks no cleanup process (fork-storm finding, fleet 01MA8T4RNZBP3D9DQCRG5KWVT8).
# AUTOPILOT_NATIVE_ENFORCE=0 stops defaulting decision-gate-guard/class-close-guard to enforce for the binary (see node_fallback).
# FLEET_HOOK_OFF=1 (exactly) skips the binary. FLEET_HOOK_NODE=<name>[,..]|all is read inside the binary.
CLAUDE_PLUGIN_ROOT=${CLAUDE_PLUGIN_ROOT:-$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)}
name=$1

# Wall limit of the whole run, counted from here: stages, kill grace, node, event records. It must not exceed the `timeout`
# registered in hooks.json (hooks/tests/hook-timeout-budget.test.js compares the two); a registration with another value gets
# its own line. 0 = registered without a timeout: node is not cut here (post-tool-chain caps its own members).
# no-op-rerun-guard's registration may spend 0.7 s probing hookq before it starts this script. FLEET_HOOK_RUN_BUDGET_MS
# can only shorten the limit (0, a larger or a malformed value is ignored); that registration exports it when it has already
# spent more.
# limit-table-begin
case $name in
  post-tool-chain) limit_ms=0 ;;
  no-op-rerun-guard) limit_ms=4300 ;;
  *) limit_ms=5000 ;;
esac
# limit-table-end
case ${FLEET_HOOK_RUN_BUDGET_MS:-} in
  ''|*[!0-9]*|0*|???????*) : ;;
  *) [ "$limit_ms" -gt 0 ] && [ "$FLEET_HOOK_RUN_BUDGET_MS" -ge "$limit_ms" ] || limit_ms=$FLEET_HOOK_RUN_BUDGET_MS ;;
esac
grace_ms=200         # timeout -k 0.2
exit_reserve_ms=200  # nothing runs in the last 0.2 s
node_reserve_ms=650  # after node is cut: its kill grace, the event record, the exit reserve
node_min_ms=1300     # the native stages leave node at least this much
# Counted but not cut: reading stdin and the plugin's own files. Every hooks.json registration hands on the harness's stdin
# (or a finished `printf |`), which is closed once the payload is written; a guard run by node alone reads to EOF as well.
# A host without timeout(1) keeps the former behaviour: node replaces this shell and nothing is cut.
command -v timeout >/dev/null 2>&1 || limit_ms=0
wall_ms=$limit_ms
[ "$wall_ms" -gt 0 ] || wall_ms=5000

# Clock without a process: /proc/uptime. Elsewhere `date +%s`, counted one second fast so a rounding never overruns;
# there a cut stage can look up to 1 s shorter and pass its 124/137 on unrecorded. Every fleet host is Linux and has /proc/uptime.
mono() {
  if { read -r mono_up mono_rest; } 2>/dev/null </proc/uptime; then
    mono_ms=${mono_up%.*}${mono_up#*.}0
  else
    mono_ms=$(($(date +%s) * 1000 + mono_coarse_ms))
  fi
}
mono_coarse_ms=0
mono
began_ms=$mono_ms
mono_coarse_ms=1000
# time_left <reserve_ms>: left_ms = what is left of the limit less the reserve; left_s = the same for timeout(1).
time_left() {
  mono
  left_ms=$((wall_ms - (mono_ms - began_ms) - $1))
  set_left_s
}
set_left_s() {
  [ "$left_ms" -gt 0 ] || { left_s=0; return 0; }
  left_s=$((1000 + left_ms % 1000))
  left_s=$((left_ms / 1000)).${left_s#1}
}

# Filter only the pre-tool chain, preserving every other argument and its order.
if [ "$name" = post-tool-chain ] && [ "${2-}" = --pre ] && [ -r "${CLAUDE_PLUGIN_ROOT}/hooks/_shared/pm-seat.sh" ]; then
  . "${CLAUDE_PLUGIN_ROOT}/hooks/_shared/pm-seat.sh"
  if [ -n "$seataddr" ] && [ -n "$m" ] && [ "$is_pm" = 0 ]; then
    count=$#
    while [ "$count" -gt 0 ]; do
      arg=$1
      shift
      case $arg in pm-intake-c|pm-terminal-call-guard) : ;; *) set -- "$@" "$arg" ;; esac
      count=$((count - 1))
    done
  fi
fi
bin=${FLEET_HOOK_BIN:-$HOME/.local/share/fleet/current/bin/fleet-hook}
hookq=${FLEET_HOOKQ_BIN:-$HOME/.local/share/fleet/current/bin/fleet-hookq}

# Opt-in skip: if $name is listed in opt-in-manifest.json's `opt_in` array (not `opt_in_sub_stems`),
# consult hooks/_shared/opt-in.js before spawning hookq, fleet-hook, or the member script.
# Default-on hooks finish this scan in pure sh with zero forks.
opt_in_manifest="${CLAUDE_PLUGIN_ROOT}/hooks/opt-in-manifest.json"
if [ -n "$name" ] && [ -r "$opt_in_manifest" ]; then
  in_opt_in=0
  is_opt_in=0
  while IFS= read -r _line; do
    case $_line in
      *'"opt_in"'*'['*) in_opt_in=1 ;;
      *']'*) [ "$in_opt_in" = 1 ] && break ;;
      *)
        if [ "$in_opt_in" = 1 ]; then
          case $_line in
            *"\"$name\""*) is_opt_in=1; break ;;
          esac
        fi
        ;;
    esac
  done <"$opt_in_manifest"
  if [ "$is_opt_in" = 1 ]; then
    opt_in_gate="${CLAUDE_PLUGIN_ROOT}/hooks/_shared/opt-in.js"
    if [ -r "$opt_in_gate" ]; then
      opt_in_rc=0
      if [ "$limit_ms" -gt 0 ]; then
        # Cut here = not known to be off: the guard runs and checks its own switch.
        time_left $((node_min_ms + node_reserve_ms))
        # `timeout 0` would mean no limit at all.
        [ "$left_ms" -lt 50 ] || timeout -s KILL "$left_s" node "$opt_in_gate" "$name" </dev/null >/dev/null 2>&1 || opt_in_rc=$?
      else
        node "$opt_in_gate" "$name" </dev/null >/dev/null 2>&1 || opt_in_rc=$?
      fi
      case $opt_in_rc in 0|124|137) : ;; *) exit 0 ;; esac
    fi
  fi
fi

# Resolve before hookq, fleet-hook and the sh fast paths. Do not start Node for
# the lookup. An unreadable file or invalid row keeps the previous dispatch.
gate_dir="${CLAUDE_PLUGIN_ROOT}/hooks"
gate_shared="$gate_dir/_shared"
# A separately installed wrapper may serve a plugin with just the table and hook files.
if [ ! -r "$gate_shared/gate-registry.js" ] && [ -r "${0%/*}/_shared/gate-registry.js" ]; then
  gate_shared="${0%/*}/_shared"
fi
gate_cli="$gate_shared/gate-registry.js"
gate_preload="$gate_shared/gate-preload.js"
gate_event() {
  [ -r "$gate_cli" ] && [ "$gate_action" != observer ] && [ "${AUTOPILOT_GATE_EVENTS:-}" != off ] || return 0
  if [ "$limit_ms" -gt 0 ]; then
    time_left "$exit_reserve_ms"
    [ "$left_ms" -ge 50 ] || return 0
    timeout -s KILL "$left_s" node "$gate_cli" "$@" >/dev/null 2>&1 || :
  else
    node "$gate_cli" "$@" >/dev/null 2>&1 || :
  fi
}
gate_lookup() {
  [ -f "$gate_dir/gates-registry.tsv" ] || return 1
  gate_observers="$gate_dir/gates-nongate.txt"
  [ -f "$gate_observers" ] && [ -r "$gate_observers" ] || gate_observers=/dev/null
  gate_today=$(date +%F) || return 1
  # Columns are located by header name, independent of their order.
  gate_header="id\towner_repo\tincident\tadded_at\texpires\tenabled\thard_exempt"
  LC_ALL=C awk -F '\t' -v today="$gate_today" -v names="$*" -v want="$gate_header" '
    { sub(/\r$/, "") }
    FILENAME == ARGV[1] { observers[$0]=1; next }
    FNR == 1 {
      n=split($0,h,"\t")
      m=split(want,w,"\t")
      if (n<m) exit 1
      for (i=1; i<=n; i++) { if (h[i] in col) exit 1; col[h[i]]=i }
      for (i=1; i<=m; i++) if (!(w[i] in col)) exit 1
      header=1; next
    }
    !NF { next }
    function day(s,   y,m,d,n) {
      if (s !~ /^[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]$/) return 0
      y=substr(s,1,4)+0; m=substr(s,6,2)+0; d=substr(s,9,2)+0
      n=m==2 ? 28+(y%4==0 && (y%100!=0 || y%400==0)) : (m==4 || m==6 || m==9 || m==11 ? 30 : 31)
      return m>=1 && m<=12 && d>=1 && d<=n
    }
    NF != n || !$(col["id"]) || !$(col["owner_repo"]) || ($(col["incident"])!="" && $(col["incident"])!="無" && length($(col["incident"]))!=26) || !day($(col["added_at"])) || !day($(col["expires"])) ||
      $(col["enabled"]) !~ /^[01]$/ || $(col["hard_exempt"]) !~ /^[01]$/ || ($(col["id"]) in rows) { bad=1; exit 1 }
    { id=$(col["id"]); rows[id]=($(col["enabled"])==0 ? "skipped_disabled" : ($(col["hard_exempt"])==0 && today>$(col["expires"]) ? "skipped_expired" : "run")) }
    END {
      if (bad || !header || !day(today)) exit 1
      n=split(names,a," ")
      chain=a[1]=="post-tool-chain"
      for (i=chain?3:1; i<=n; i++) {
        id=a[i]
        action=(id in rows ? rows[id] : (id in observers ? "observer" : "skipped_unregistered"))
        if (!chain) { print action; exit }
        if (action ~ /^skipped_/) { print "filter"; exit }
      }
      print "observer"
    }
  ' "$gate_observers" "$gate_dir/gates-registry.tsv"
}
gate_action=$(gate_lookup "$@" 2>/dev/null) || gate_action=run
case $gate_action in
  skipped_*) gate_event "$gate_action" "$name"; exit 0 ;;
esac

# Native enforce default (單 01MA6CR59E): decision-gate-guard and class-close-guard have a Rust live path in fleet-hook
# that is shadow by default, which leaves the node twin running too (CPU). Unless AUTOPILOT_NATIVE_ENFORCE=0 or the
# mode env is already set (set it to shadow to roll back to node judgement), the binary stages below get enforce for
# these two; node_fallback unsets what was defaulted so a node run keeps its own (shadow) default.
nativeenf_dg=
nativeenf_cc=
if [ "${AUTOPILOT_NATIVE_ENFORCE:-1}" != 0 ]; then
  if [ -z "${AUTOPILOT_HOOK_MODE_DECISION_GATE_GUARD:-}" ]; then
    nativeenf_dg=1
  fi
  if [ -z "${AUTOPILOT_HOOK_MODE_CLASS_CLOSE_GUARD:-}" ]; then
    nativeenf_cc=1
  fi
fi

# Stages that were cut, as "<stage> <ms>" pairs. One record for all of them, written after node is done so that it never
# takes node's time. fd 4 = the hook payload when it was saved.
cut_stages=
payload_fd=
record_cut_stages() {
  [ -n "$cut_stages" ] || return 0
  # shellcheck disable=SC2086
  if [ -n "$payload_fd" ]; then
    gate_event inner_timeout "$name" $cut_stages <&4
  else
    gate_event inner_timeout "$name" $cut_stages </dev/null
  fi
}

# A signal sent to this shell goes on to node's process group (through timeout), then ends this shell the same way.
node_signal() {
  [ -z "$node_pid" ] || { kill -TERM "$node_pid" 2>/dev/null; wait "$node_pid"; }
  trap - HUP INT TERM
  kill -"$1" $$
}

# chain_log_open <file>: a new file for the chain's progress lines, fd 5 to write and fd 6 to read. The caller removes the
# name at once. Fails when the file cannot be made or opened; `command` keeps a failed exec from ending this shell.
chain_log=
chain_log_open() {
  set -C
  if printf '' >"$1"; then chain_log=1; fi 2>/dev/null
  set +C
  [ -n "$chain_log" ] || return 1
  command exec 5>>"$1" 6<"$1" || { chain_log=; rm -f "$1"; return 1; }
} 2>/dev/null

# chain_read: chain_at = the last step the chain noted, chain_hold = its last `=` line (which guard still has to answer).
chain_read() {
  chain_at=
  chain_hold=
  [ -n "$chain_log" ] || return 0
  while IFS= read -r chain_line <&6; do
    case $chain_line in =*) chain_hold=${chain_line#=} ;; *) chain_at=$chain_line ;; esac
  done
}

# chain_stdin_left: what is left of the hook's stdin, read within a second. A caller that wrote the payload but keeps
# the pipe open must not hold the judgement of a chain that died before reading it (Fleet 01MAKQK7M6B8X0KF897WM3HM6Q).
# A non-zero rc says the read did not end in time: the tool is then unknown and chain_blocks decides. Without
# timeout(1) a watchdog kills the read one second in, so no host hangs here either.
chain_stdin_left() {
  if command -v timeout >/dev/null 2>&1; then
    timeout -s KILL 1 cat 2>/dev/null
    return $?
  fi
  # A background job gets /dev/null as stdin here (no job control), so cat is handed the shell's own
  # stdin on fd 8 — 3-7 are taken elsewhere in this file, 8 is free — and the descriptor is closed
  # again once the read ended; the watchdog runs with it closed, so nothing holds the payload's pipe.
  exec 8<&0
  cat <&8 2>/dev/null &
  cat_pid=$!
  # The watchdog keeps no copy of the substitution's pipe: an orphaned sleep would hold it open for its whole second.
  ( sleep 1; kill -KILL "$cat_pid" 2>/dev/null ) >/dev/null 2>&1 8<&- &
  watch_pid=$!
  wait "$cat_pid" 2>/dev/null
  cat_rc=$?
  kill -KILL "$watch_pid" 2>/dev/null
  wait "$watch_pid" 2>/dev/null
  exec 8<&-
  return "$cat_rc"
}

# chain_finished <exit code>: the chain writes the name of each member before it runs and `done` as its last line; a normal
# end and a normal block both have `done`.
# chain_done1_rc: the agreed code post-tool-chain.js sends for a --pre chain that finished normally with merged code 1
# (a member that need not finish threw): a plain 1 without a progress file means "died before finishing", the wrapper
# restores 1 for the caller (hooks/post-tool-chain.js's CHAIN_DONE_1_RC is the same number). Not 0, 1, 2 or 124-159.
chain_done1_rc=160
chain_finished() {
  [ "$chain_at" != done ] || return 0
  # The agreed code says the chain ended normally, even without a progress line to read it from.
  [ "${node_done1-}" = 1 ] && return 0
  case $1 in
    # Without a progress line (no file, or a chain that writes none) these codes say nothing — except a 1, which in
    # the --pre chain is only reachable without `done` when it died before finishing (the entry writes `done` right
    # before every normal end): there it is never a normal end, so the caller runs chain_blocks
    # (Fleet 01MAKQK7M6B8X0KF897WM3HM6Q). Other modes keep the old reading; a signal is matched by the last arm.
    0|2) [ -z "$chain_at" ] ;;
    1) [ -z "$chain_log" ] && [ "${chain_mode-}" != --pre ] ;;
    *) return 1 ;;
  esac
}

# Is there anything to record with? Without timeout(1) the record would have no bound.
chain_records() {
  [ -r "$gate_cli" ] && [ "${AUTOPILOT_GATE_EVENTS:-}" != off ] && command -v timeout >/dev/null 2>&1
}

# chain_abort <exit code | signal name> [<guard> <class>]: one chain_abort row in the gate events for a chain that did not
# finish (killed, out of memory, crashed, cut). The guard is named when the call was blocked because of it.
chain_abort() {
  chain_records || return 0
  [ -n "$chain_at" ] || { chain_at=start; [ -n "$chain_log" ] || chain_at=unknown; }
  mono
  chain_how=$1
  shift
  set -- chain_abort "$name" "$chain_at" "$chain_how" "$((mono_ms - began_ms))" "$@"
  if [ -n "$payload_fd" ]; then exec 3<&4; else exec 3</dev/null; fi
  timeout -s KILL 2 node "$gate_cli" "$@" <&3 >/dev/null 2>&1 || :
}

# chain_blocks <exit code>: must the call be blocked because the PreToolUse chain ended before the guards that must finish
# (hooks/_shared/guard-progress.js) had answered, or after one of them said no? Without a `=` line the chain died before it
# knew its members: then the tool decides — only the tools the must-finish guards cover (their matchers in
# hooks/post-tool-chain-lib.js, read from hooks.json's registration) are blocked; a tool only the read guard covers
# (Read, Grep, Glob, ...) is allowed, and the chain_abort row that follows is the record (PM 01MAMMZCG48GFQ4N274SKRSXD9).
# An unreadable payload or tool name counts as matching. A missing node (126, 127) blocks nothing: no hook at all can run there.
chain_blocks() {
  case $1 in 2|126|127) return 1 ;; esac
  case $chain_hold in
    free) return 1 ;;
    '') chain_hold='hold chain not_parsed'
      case ${ptpayload-} in ''|*'"PreToolUse"'*) : ;; *) return 1 ;; esac
      case ${pttool-} in ''|Bash) : ;; *) return 1 ;; esac ;;
  esac
}

chain_signal() {
  [ -z "$node_pid" ] || { kill -TERM "$node_pid"; wait "$node_pid"; } 2>/dev/null
  trap '' HUP INT TERM
  chain_read
  chain_out_flush
  chain_finished "SIG$1" || chain_abort "SIG$1"
  trap - HUP INT TERM
  kill -"$1" $$
}

# chain_covers <exit code>: the PostToolUse chain ended before the output was masked, or the masked output was lost with it:
# print a replacement for the output. The hook itself decides whether there is one (tool, mode); when it cannot run either, a
# fixed one is printed. Fails when nothing was printed. It reads its own descriptor (7): 4 is for the record that follows.
chain_covers() {
  case $1 in 126|127) return 1 ;; esac
  [ "$chain_hold" != free ] || return 1
  if [ -n "$payload_fd" ]; then
    chain_cover=$(node "${CLAUDE_PLUGIN_ROOT}/hooks/secret-output-redact.js" --cover <&7 2>/dev/null) && {
      [ -n "$chain_cover" ] || return 1
      printf '%s\n' "$chain_cover"
      return 0
    }
  fi
  # Nothing known about the call: only the chain's own line says that there was an output to mask.
  [ -n "$chain_hold" ] || return 1
  printf '%s\n' '{"hookSpecificOutput":{"hookEventName":"PostToolUse","updatedToolOutput":{"stdout":"輸出遮罩沒有完成，這次的輸出不顯示。命令已經跑過；要看結果，請縮小輸出再查一次。","stderr":"","interrupted":false,"isImage":false}}}'
}

# The chain runs as a child so that this shell is still there when it dies. The PreToolUse chain is cut after chain_limit_s,
# well before the host gives up on the hook and lets the call through.
chain_limit_s=90
# While a PreToolUse run may still be restarted, the chain's stdout is held in chain_out instead of going to the
# caller; a restart is only offered while it is empty, so nothing the chain printed can be lost or taken back.
chain_out=
chain_out_flush() {
  [ -n "$chain_out" ] || return 0
  cat "$chain_out" 2>/dev/null || :
  rm -f "$chain_out" 2>/dev/null
  chain_out=
}
run_chain() {
  chain_mode=$2
  if [ -z "$chain_log" ] && chain_tmp=$(mktemp -u "${TMPDIR:-/tmp}/fleet-hook-replay.XXXXXX" 2>/dev/null); then
    ! chain_log_open "$chain_tmp" || rm -f "$chain_tmp"
  fi
  [ -z "$chain_log" ] || set -- "$@" --progress-fd=5
  set -- node "$@"
  if [ "$chain_mode" = --pre ] && command -v timeout >/dev/null 2>&1; then set -- timeout -k 0.2 "$chain_limit_s" "$@"; fi
  # A PreToolUse run that dies at startup (a version swap leaves the tree mixed for a moment, one module short) is
  # restarted once, on the same saved input, after a little pause so the swap has settled.
  chain_out=
  if [ "$chain_mode" = --pre ] && chain_out=$(mktemp -u "${TMPDIR:-/tmp}/fleet-hook-replay.XXXXXX" 2>/dev/null); then
    printf '' >"$chain_out" 2>/dev/null || chain_out=
  fi
  chain_restarted=
  node_done1=
  while :; do
    node_pid=
    node_done1=
    trap 'chain_signal HUP' HUP
    trap 'chain_signal INT' INT
    trap 'chain_signal TERM' TERM
    # A background job gets /dev/null as stdin unless it is handed another fd. The restart reads the saved input from
    # fd 7, which nothing has read; fd 4 belongs to the records and may already be at its end.
    if [ -n "$chain_restarted" ]; then
      chain_stdin0=
      "$@" <&7 >"$chain_out" 3<&- 4<&- 6<&- 7<&- &
    elif [ -n "$chain_out" ]; then
      chain_stdin0=
      exec 3<&0
      "$@" <&3 >"$chain_out" 3<&- 4<&- 6<&- 7<&- &
    else
      # No replay file can hold the input (the temp dir is broken): node reads this shell's own stdin. A chain that
      # dies before reading it leaves the payload here for the judgement after the run (chain_blocks), which needs
      # the tool name the early-exit scan could not save.
      chain_stdin0=1
      exec 3<&0
      "$@" <&3 3<&- 4<&- 6<&- 7<&- &
    fi
    node_pid=$!
    wait "$node_pid" 2>/dev/null
    node_rc=$?
    # A normal end with merged code 1 arrives as the agreed code and goes out as 1 again: node_done1 tells
    # chain_finished that the chain ended normally even without a progress line, and everything downstream
    # (records, signal replay, the caller) keeps seeing the old code.
    if [ "$node_rc" = "$chain_done1_rc" ]; then node_rc=1; node_done1=1; fi
    trap - HUP INT TERM
    chain_read
    chain_hold_before=$chain_hold
    chain_finished "$node_rc" && {
      chain_out_flush
      # The restart left one start row so the rerun is visible; the first attempt is the one that died.
      [ -z "$chain_restarted" ] || { chain_at=; chain_abort 1; }
      exit "$node_rc"
    }
    pre_block=
    if [ "$chain_mode" = --pre ]; then
      # The judgement needs the payload: when it was not saved (broken temp dir) and this run read the shell's own
      # stdin, take what is left of it — a chain that died at startup left it unread, a chain that consumed it
      # leaves nothing, and an empty tool blocks as before (Fleet 01MAKQK7M6B8X0KF897WM3HM6Q). The read is
      # bounded: a caller that keeps the pipe open leaves the tool unknown, and the block judgement runs.
      [ -n "$chain_stdin0" ] && [ -z "$ptpayload" ] && {
        ptpayload=$(chain_stdin_left) || ptpayload=
        pttool=
        case $ptpayload in
          *'"tool_name"'*)
            ptrest=${ptpayload#*'"tool_name"'}
            ptrest=${ptrest#*:}
            ptrest=${ptrest#*\"}
            case $ptrest in
              *\"*) pttool=${ptrest%%\"*} ;;
            esac
            ;;
        esac
      }
      chain_blocks "$node_rc" && pre_block=1
    fi
    # Restart: the call must have been blocked, the run died with 1 before it said anything (no step, no `=` line),
    # the input is still in hand, nothing was printed, and less than 3 s passed since this run began. Once only.
    if [ -n "$pre_block" ] && [ -z "$chain_restarted" ] && [ "$node_rc" -eq 1 ] && [ -z "$chain_at" ] && [ -z "$chain_hold_before" ] \
       && [ -n "$payload_fd" ] && [ -n "$chain_out" ] && [ ! -s "$chain_out" ]; then
      mono
      if [ $((mono_ms - began_ms)) -lt 3000 ]; then
        chain_restarted=1
        sleep 0.6 2>/dev/null || sleep 1
        continue
      fi
    fi
    break
  done
  if [ -n "$pre_block" ]; then
    chain_out_flush
    # Same text as guard-progress.js.
    printf '%s\n' '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"檢查逾時，請把命令拆短或寫明確路徑再跑"}}'
    chain_hold=${chain_hold#* }
    chain_abort "$node_rc" "${chain_hold%% *}" "${chain_hold#* }"
    exit 0
  fi
  if [ "$chain_mode" = --parallel ] && chain_covers "$node_rc"; then
    chain_abort "$node_rc" secret-output-redact not_parsed
    exit 0
  fi
  # The chain's caller used to see node's own signal. `wait` gives 128+n for it, the same number node can return by itself;
  # only a chain without its `done` line is taken as killed, because a chain that ends by itself always writes that line.
  chain_out_flush
  chain_abort "$node_rc"
  if [ "$node_rc" -gt 128 ]; then
    case $((node_rc - 128)) in
      # Stop, continue and ignored-by-default signals do not end a process.
      17|18|19|20|21|22|23|28) : ;;
      *) ulimit -c 0; kill -"$((node_rc - 128))" $$ ;;
    esac 2>/dev/null
  fi
  exit "$node_rc"
}

# Run node as the last stage. Without a limit it replaces this shell. With one it runs under timeout: stdin, stdout, stderr
# and the exit code are node's own; when the time is up the exit code is 0 and the cut is recorded. A decision node printed
# before it hung is already on stdout and stays in force on purpose: a deny is kept, never taken back.
run_node() {
  if [ "$limit_ms" -eq 0 ]; then
    record_cut_stages
    case "$name ${2-}" in 'post-tool-chain --pre'|'post-tool-chain --parallel') run_chain "$@" ;; esac
    exec node "$@" 4<&- 7<&-
  fi
  time_left "$node_reserve_ms"
  node_cap_ms=$left_ms
  node_t0=$mono_ms
  node_rc=124
  if [ "$node_cap_ms" -ge 50 ]; then
    node_pid=
    trap 'node_signal HUP' HUP
    trap 'node_signal INT' INT
    trap 'node_signal TERM' TERM
    # A background job gets /dev/null as stdin unless it is handed another fd.
    exec 3<&0
    timeout -k 0.2 "$left_s" node "$@" <&3 3<&- 4<&- 7<&- &
    node_pid=$!
    wait "$node_pid"
    node_rc=$?
    trap - HUP INT TERM
  fi
  mono
  node_ms=$((mono_ms - node_t0))
  if was_cut "$node_rc" "$node_ms" "$node_cap_ms"; then
    # timeout -k kills node alone; take the rest of its group along.
    [ -z "${node_pid:-}" ] || kill -KILL -"$node_pid" 2>/dev/null
    cut_stages="$cut_stages node $node_ms"
    printf '%s\n' "fleet-hook-run: $name: node was cut after ${node_ms}ms; only a decision it already printed counts" >&2
    node_rc=0
  fi
  record_cut_stages
  exit "$node_rc"
}

# was_cut <exit code> <ms it ran> <cap ms>: 124/137 can also be the program's own code or a crash, which come early.
was_cut() {
  case $1 in 124|137) [ "$2" -ge $(($3 - 50)) ] ;; *) return 1 ;; esac
}

node_fallback() {
  shift
  [ -z "$nativeenf_dg" ] || unset AUTOPILOT_HOOK_MODE_DECISION_GATE_GUARD
  [ -z "$nativeenf_cc" ] || unset AUTOPILOT_HOOK_MODE_CLASS_CLOSE_GUARD
  if [ -r "$gate_preload" ] && [ "$name" != post-tool-chain ] && [ "${AUTOPILOT_GATE_EVENTS:-}" != off ]; then
    run_node --require "$gate_preload" "${CLAUDE_PLUGIN_ROOT}/hooks/$name.js" "$@"
  fi
  run_node "${CLAUDE_PLUGIN_ROOT}/hooks/$name.js" "$@"
}

# The early-exit scan below consumes stdin into $ptreplay (a temp file holding the ORIGINAL bytes, trailing
# newlines included); every node_fallback after it must hand node those bytes (task: "stdin 已經讀掉了,要
# 轉交給 node 時必須原樣接回"). node_fallback_replay points stdin at $ptreplay ONLY when that file exists and
# is readable (a failed mktemp leaves the variable empty but still set — ${ptreplay+x} would then be true and
# `exec 0<""` is a failed special builtin that aborts a POSIX sh before node ever runs). Otherwise stdin is
# untouched, so node_fallback still sees the original. The file is unlinked right after the dup, because
# an exec'd node leaves no shell to run an EXIT trap.
node_fallback_replay() {
  if [ -n "$ptreplay" ] && [ -f "$ptreplay" ] && [ -r "$ptreplay" ]; then
    exec 0<"$ptreplay" 4<"$ptreplay" 7<"$ptreplay"
    payload_fd=4
    if [ "$name" = post-tool-chain ] && chain_log_open "$ptreplay.p"; then
      rm -f "$ptreplay" "$ptreplay.p"
    else
      rm -f "$ptreplay"
    fi
    ptreplay=
  fi
  node_fallback "$@"
}

# hookcpu3: sh-side early exit for fleet-send-work-order-guard (top guard CPU on ctl: ~9.5 s / 10 min of node startups).
# Only mcp__fleet__send and mcp__fleet__task_comment early-exit (reply and dispatch
# always go to node; dispatch has its own plan guard). The guard can only deny a send/task_comment when the text
# holds `.claude` (home-path rule) or, for send, one of its work-order phrases; so a payload with none of those
# necessary substrings cannot be denied and exits 0 with no output, exactly what node would print. Every doubt goes
# to node: any `\u` JSON escape, any trigger substring (English ones matched case-insensitively with bracket classes,
# like the guard's toLowerCase). Needles are the guard's WORK_ORDER_PHRASES reduced to short stems; a drift test
# (hooks/tests/fleet-send-guard-early-exit.test.sh) fails when a phrase is not covered by a stem.
# AUTOPILOT_SH_EARLY_EXIT=0 is the rollback switch. Skipped calls no longer write a guard-stats "pass" row.
if [ "$name" = fleet-send-work-order-guard ] && [ "${AUTOPILOT_SH_EARLY_EXIT:-1}" != 0 ]; then
  ptreplay=$(mktemp "${TMPDIR:-/tmp}/fleet-hook-replay.XXXXXX" 2>/dev/null) || ptreplay=
  if [ -n "$ptreplay" ] && ptpayload=$(tee "$ptreplay" 2>/dev/null); then
    pttool=
    case $ptpayload in
      *'"tool_name"'*)
        ptrest=${ptpayload#*'"tool_name"'}
        ptrest=${ptrest#*:}
        ptrest=${ptrest#*\"}
        case $ptrest in
          *\"*) pttool=${ptrest%%\"*} ;;
        esac
        ;;
    esac
    ptskip=
    case $pttool in
      mcp__fleet__task_comment) ptskip=1 ;;
      mcp__fleet__send) ptskip=1 ;;
    esac
    if [ -n "$ptskip" ]; then
      case $ptpayload in
        *'\u'*|*'.'[Cc][Ll][Aa][Uu][Dd][Ee]*|*[Cc][Oo][Uu][Rr][Ii][Ee][Rr]*) ptskip= ;;
      esac
    fi
    if [ -n "$ptskip" ] && [ "$pttool" = mcp__fleet__send ]; then
      case $ptpayload in
        *回*|*交件*|*去跑*|*開跑*|*請*|*要你*|*現在*) ptskip= ;;
        *[Rr][Ee][Pp][Oo][Rr][Tt]' '[Bb]*|*[Rr][Ee][Pp][Ll][Yy]' '[Ww]*|*[Rr][Uu][Nn]' '[Ii]*|*[Pp][Ll][Ee][Aa][Ss][Ee]*) ptskip= ;;
      esac
    fi
    if [ -n "$ptskip" ]; then
      gate_event allow "$name" <"$ptreplay"
      rm -f "$ptreplay" 2>/dev/null
      exit 0
    fi
  else
    rm -f "$ptreplay" 2>/dev/null
    ptreplay=
  fi
fi

# S5a/S5b sh-side early exit (cpu4-plan S5): post-tool-chain registrations (--pre and --parallel) reach here on EVERY
# tool call, but each member only acts when tool_name matches its matcher. When the payload names a tool no member
# matcher matches, no member would run: exit 0 without spawning node. Pure sh: stdin is read into one variable and
# scanned with builtins; the matcher set is DERIVED at runtime from hooks/post-tool-chain-lib.js (the one source of
# PARALLEL_SPEC/PRE_SPEC; hooks/tests/fleet-hook-run-early-exit.test.sh turns red when the derivation drifts), so this
# can never diverge from what the chain actually runs. Fail-safe, every doubt falls through to node (one extra node
# startup beats a missed guard): only post-tool-chain early-exits; only a PreToolUse payload with a parseable
# tool_name; only when the derived matcher set is non-empty and no entry matches. The --parallel set carries `.*`
# matchers (intent-capture, audit-log, log-error, failure-escalation, opt-in-multiplexer), so that event can never
# declare a match-less tool. AUTOPILOT_SH_EARLY_EXIT=0 is the rollback switch (pre-S5 shape: everything goes to node).
if [ "$name" = post-tool-chain ] && [ "${AUTOPILOT_SH_EARLY_EXIT:-1}" != 0 ]; then
  # Read stdin into a temp file (preserving every byte, including trailing newlines that $(cat) strips),
  # then read the variable back from that file for the pure-sh scan below. The replay path uses the same
  # file so node gets the original bytes. If the temp file cannot be created, stdin is left untouched and
  # the scan simply does not run (fail-safe: one extra node startup beats a missed guard). A failed mktemp
  # leaves $ptreplay empty but SET, so every replay site below tests the file itself (-n && -f && -r),
  # never ${ptreplay+x}: `exec 0<""` is a failed special builtin that aborts a POSIX sh before node runs.
  # A failed copy leaves a partial file: it is removed and $ptreplay cleared, so no half-written hook
  # payload leaks into TMPDIR and the replay sites fall back to the untouched-stdin path.
  ptreplay=$(mktemp "${TMPDIR:-/tmp}/fleet-hook-replay.XXXXXX" 2>/dev/null) || ptreplay=
  if [ -z "$ptreplay" ] || ! ptpayload=$(tee "$ptreplay" 2>/dev/null); then
    rm -f "$ptreplay" 2>/dev/null
    ptreplay=
    ptpayload=
  fi
  ptclib="${CLAUDE_PLUGIN_ROOT}/hooks/post-tool-chain-lib.js"
  # argv[1] selects the spec, the executor's rule: --pre -> PRE_SPEC, anything else -> PARALLEL_SPEC.
  case "$2" in
    --pre) ptspec=PRE_SPEC ;;
    *) ptspec=PARALLEL_SPEC ;;
  esac
  # Event gate: only PreToolUse payloads early-exit. The --pre set's `.*` members (opt-in-multiplexer,
  # lease-progress-emit, lease-reclaim-guard) also act on other events (PostToolUse progress, SubagentStart,
  # heartbeats), so a payload of another event never early-exits even when its tool matches nothing here.
  case $ptpayload in
    *'"hook_event_name"'*'"PreToolUse"'*)
      # tool_name: the first "tool_name":"<value>" pair in the payload, whitespace-tolerant. Not a real JSON
      # parse: any doubt (no pair, empty value) leaves pttool empty, and an empty tool matches no matcher but
      # `.*`, which every spec here has — so the exit below cannot fire on an unparseable payload anyway.
      pttool=
      case $ptpayload in
        *'"tool_name"'*)
          ptrest=${ptpayload#*'"tool_name"'}
          ptrest=${ptrest#*:}
          ptrest=${ptrest#\"}
          case $ptrest in
            *\"*) pttool=${ptrest%%\"*} ;;
          esac
          ;;
      esac
      # Matcher union: the quoted matcher value of every spec entry between the `const <spec> = {` anchor and its
      # closing `};`, read as text. bashPre(...) entries expand through their first argument the same way.
      if [ -r "$ptclib" ]; then
        ptmatchers=
        ptsaw=0
        while IFS= read -r ptline || [ -n "$ptline" ]; do
          case $ptline in
            *"const $ptspec = {"*) ptsaw=1; continue ;;
          esac
          [ "$ptsaw" = 1 ] || continue
          case $ptline in
            *'};'*) break ;;
            *matcher:*)
              ptrest=${ptline#*matcher:}
              case $ptrest in
                *\'*)
                  ptm=${ptrest#*\'}
                  ptm=${ptm%%\'*}
                  ptmatchers="$ptmatchers $ptm"
                  ;;
              esac
              ;;
            *bashPre\(\'*)
              ptrest=${ptline#*bashPre\(}
              ptrest=${ptrest#*\'}
              ptm=${ptrest%%\'*}
              ptmatchers="$ptmatchers $ptm"
              ;;
          esac
        done <"$ptclib"
        # A spec we cannot read (no anchor, no matchers) early-exits nothing. `set -f` keeps the matchers' glob
        # characters (`*`, `?`, `[`) literal; each entry is split on `|` (the regex alternation separator) with
        # unquoted %/# — in a case pattern an unquoted expansion treats `|` as alternation, but in an expansion
        # result it stays one literal character, so a matcher's `|` can never leak back into the pattern. Any
        # alternative containing `.` (every `.*` member) makes the early exit refuse: node's regex `.` matches
        # every character including none, dash's `.*` pattern demands a literal leading dot, so the two disagree
        # — a glob could miss a node-side match, and one extra node startup beats a missed guard.
        if [ -n "$ptmatchers" ]; then
          ptmiss=1
          ptrefuse=
          set -f
          for ptentry in $ptmatchers; do
            case $ptentry in
              *'.*'*) ptrefuse=1; break ;;
            esac
          done
          if [ -z "$ptrefuse" ]; then
            for ptentry in $ptmatchers; do
              ptalt=$ptentry
              while :; do
                case $ptalt in
                  *'|'*)
                    ptone=${ptalt%%|*}
                    ptalt=${ptalt#*|}
                    ;;
                  *)
                    ptone=$ptalt
                    ptalt=
                    ;;
                esac
                if [ -n "$ptone" ]; then
                  case $pttool in
                    $ptone) ptmiss=; break ;;
                  esac
                fi
                [ -n "$ptalt" ] || break
              done
              [ -z "$ptmiss" ] && break
            done
          fi
          set +f
          if [ -z "$ptrefuse" ] && [ -n "$ptmiss" ]; then
            # No trap is installed yet at this point: unlink the replay file here or every early-exit
            # leaves the hook payload in TMPDIR (the sweeper only removes autopilot-fleet-hook.* dirs).
            rm -f "$ptreplay" 2>/dev/null
            exit 0
          fi
        fi
      fi
      ;;
  esac
fi

# Native chains expose only an aggregate verdict. Use the member-aware runner
# when a member needs filtering or when a tool payload needs per-gate events.
if [ "$name" = post-tool-chain ] && [ -r "$gate_cli" ]; then
  case "$gate_action" in
    filter) node_fallback_replay "$@" ;;
    observer)
      if [ "${AUTOPILOT_GATE_EVENTS:-}" != off ]; then
        case $ptpayload in ''|*'"tool_name"'*) node_fallback_replay "$@" ;; esac
      fi ;;
  esac
fi

if [ "${FLEET_HOOK_OFF:-}" = 1 ] || [ ! -f "$bin" ] || [ ! -x "$bin" ]; then
  node_fallback_replay "$@"
fi

[ -z "$nativeenf_dg" ] || export AUTOPILOT_HOOK_MODE_DECISION_GATE_GUARD=enforce
[ -z "$nativeenf_cc" ] || export AUTOPILOT_HOOK_MODE_CLASS_CLOSE_GUARD=enforce

tmp=
cleanup() {
  [ -z "$tmp" ] || rm -rf "$tmp"
}
trap cleanup EXIT
trap 'exit 2' HUP INT TERM
tmp_root=${TMPDIR:-/tmp}
tmp=$(mktemp -d "$tmp_root/autopilot-fleet-hook.XXXXXX" 2>/dev/null) || {
  tmp=
  trap - EXIT HUP INT TERM
  node_fallback_replay "$@"
}
# A run killed with SIGKILL (hook timeout) never reaches cleanup; the hangar tmp-gc timer reaps such
# leftovers on its own schedule. The hot path forks no cleanup process (fork-storm finding, fleet
# 01MA8T4RNZBP3D9DQCRG5KWVT8): FLEET_HOOK_RUN_SWEEP is gone with the in-script sweep.
# FLEET_HOOK_RUN_TEST_FAIL_SAVE=1 makes the input save fail (tests).

# Probe with real bytes before stdin is consumed (full disk).
if ! printf '%4096s' '' >"$tmp/probe"; then
  cleanup
  trap - EXIT HUP INT TERM
  # The early-exit scan may already have consumed stdin: replay it, or node reads EOF and the
  # PreToolUse guards never see the tool call.
  node_fallback_replay "$@"
fi

save_to=$tmp/in
[ -z "${FLEET_HOOK_RUN_TEST_FAIL_SAVE:-}" ] || save_to=/dev/full
# The early-exit scan above consumed stdin into $ptpayload; replay it here so the save, hookq, fleet-hook and the
# node fallback all still see the original bytes. Without the early-exit branch running, stdin is untouched.
# `$(cat)` strips trailing newlines; the replay re-appends exactly the number that was lost (the difference
# between the byte count taken before the read and after it), so a multi-line or trailing-newline payload is
# preserved byte-for-byte. A payload whose count cannot be established falls to the untouched-stdin branch.
# $ptreplay holds the original stdin bytes (trailing newlines included) when the early-exit scan ran.
# Copy it to $save_to so the hookq / fleet-hook stages below read the same bytes node would see.
# The replay file is unlinked right after the copy: every exit path below (the save-fail exit 0, the
# successful stages, exec node) would otherwise leave the hook payload in TMPDIR, and the sweeper only
# removes autopilot-fleet-hook.* dirs. When no usable temp file exists (mktemp failed), stdin is
# untouched: the plain cat path still works.
if [ -n "$ptreplay" ] && [ -f "$ptreplay" ]; then
  if ! cat "$ptreplay" >"$save_to"; then
    rm -f "$ptreplay"
    printf '%s\n' "fleet-hook-run: $name: could not save hook input (disk full?); allowed without checking" >&2
    exit 0
  fi
  rm -f "$ptreplay"
  ptreplay=
elif ! cat >"$save_to"; then
  # stdin is partly consumed and cannot be replayed: allow the call and leave one line, never block on a full disk.
  printf '%s\n' "fleet-hook-run: $name: could not save hook input (disk full?); allowed without checking" >&2
  exit 0
fi

# hookq and fleet-hook only get what is left after node's share (node_min_ms) and the reserves; a stage that cannot get
# 0.5 s is skipped. start_ms is the epoch start for the event record.
now_ms() { _t=$(date +%s%N 2>/dev/null | cut -b1-13); case $_t in ''|*[!0-9]*) echo 0 ;; *) echo "$_t" ;; esac; }
start_ms=$(now_ms)
# stage_cap <max_ms>: left_ms/left_s = this stage's timeout; fails when too little is left.
stage_cap() {
  time_left $((node_min_ms + node_reserve_ms + grace_ms))
  [ "$left_ms" -ge 500 ] || return 1
  [ "$left_ms" -le "$1" ] || { left_ms=$1; set_left_s; }
  stage_t0=$mono_ms
}
# stage_done <stage> <exit code>: note a stage that was cut.
stage_done() {
  mono
  ! was_cut "$2" $((mono_ms - stage_t0)) "$left_ms" || cut_stages="$cut_stages $1 $((mono_ms - stage_t0))"
}

# fleet 01M9V94HT5PSXH5PH9X1P428SF (hooknode1): pin three guards to node judgement through
# FLEET_HOOK_NODE (read inside the native binary): their native twins are still on the pre-2026-12-21
# behaviour and over-block operations the node side already relaxed — decision-recall-guard still
# demands the two-line evidence dropped on 12-21; depth0-delegate-gate and pm-terminal-call-guard
# alike. REMOVE this pin once fleet ticket 01MAJQ5887TFBF77EMBHS3BPWQ's fix is live and read back.
# Pure builtins (this runs on every tool call). node_fallback is untouched: the node hooks never
# read the variable. A preset all/1 is kept as is; an existing list keeps the caller's entries
# first and gains the three names appended — the binary tolerates a repeated name.
fleet_hook_node_pin=decision-recall-guard,depth0-delegate-gate,pm-terminal-call-guard
case ${FLEET_HOOK_NODE-} in
  ''|0) FLEET_HOOK_NODE=$fleet_hook_node_pin ;;
  all|1) : ;;
  *) FLEET_HOOK_NODE="$FLEET_HOOK_NODE,$fleet_hook_node_pin" ;;
esac
export FLEET_HOOK_NODE

# hookq gets 1s per daemon read and 2s in all, so a hung daemon or a crash (status other than 0 or 2: signal, panic,
# timeout 124) still leaves time for the fleet-hook / node path below, instead of failing open.
if [ "${AUTOPILOT_HOOKQ:-}" != 0 ] && [ -f "$hookq" ] && [ -x "$hookq" ] && stage_cap 2000; then
  {
    FLEET_HOOKQ_TIMEOUT_MS=${FLEET_HOOKQ_TIMEOUT_MS:-1000} timeout -k 0.2 "$left_s" "$hookq" "$@" <"$tmp/in" >"$tmp/qout" 2>"$tmp/qerr"
    qstatus=$?
  } 2>/dev/null
  stage_done hookq "$qstatus"
  case $qstatus in
    0|2)
      cat "$tmp/qout"
      marker=$(tail -n 1 "$tmp/qerr")
      verdict=
      case $marker in "fleet-hook-ok v1 $name "*) verdict=${marker##* } ;; esac
      gate_event record "$name" "$qstatus" "$tmp/qout" "$verdict" "$start_ms" <"$tmp/in"
      case $marker in
        "fleet-hook-ok v1 $name "*) sed '$d' "$tmp/qerr" >&2 ;;
        *) cat "$tmp/qerr" >&2 ;;
      esac
      exit "$qstatus"
      ;;
  esac
fi

# The group redirect swallows the shell's own "Segmentation fault"/"Killed" report; binary stderr goes to $tmp/err.
status=1
if stage_cap 2000; then
  {
    timeout -k 0.2 "$left_s" "$bin" run "$@" <"$tmp/in" >"$tmp/out" 2>"$tmp/err"
    status=$?
  } 2>/dev/null
  stage_done fleet-hook "$status"
fi

case $status in
  0|2)
    marker=$(tail -n 1 "$tmp/err")
    case $marker in
      "fleet-hook-ok v1 $name allow"|"fleet-hook-ok v1 $name warn"|"fleet-hook-ok v1 $name block")
        gate_event record "$name" "$status" "$tmp/out" "${marker##* }" "$start_ms" <"$tmp/in"
        cat "$tmp/out"
        sed '$d' "$tmp/err" >&2
        # hookq may have been cut before this verdict.
        [ -z "$cut_stages" ] || { exec 4<"$tmp/in"; payload_fd=4; record_cut_stages; }
        exit "$status"
        ;;
    esac
    ;;
esac

exec 0<"$tmp/in" 4<"$tmp/in" 7<"$tmp/in"
payload_fd=4
cleanup
trap - EXIT HUP INT TERM
node_fallback "$@"
