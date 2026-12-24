#!/bin/sh
# sh hooks/fleet-hook-run.sh <hook-name> [args...]   (stdin = the hook's stdin)
# Preferred path: when fleet-hookq (FLEET_HOOKQ_BIN, default next to fleet-hook) is an executable file and AUTOPILOT_HOOKQ is
# not exactly 0, runs it once (it asks the guard daemon, else falls back to `fleet-hook run`, else node itself). Its stdout and
# exit code pass through; its stderr passes through minus a final `fleet-hook-ok v1 <name> ` marker line. Never re-runs node
# afterwards (hookq already did its own fallback; a second run would duplicate side effects).
# Otherwise runs a blocking guard through `fleet-hook run` when it returns 0 or 2 and its last stderr line is
# `fleet-hook-ok v1 <hook-name> <allow|warn|block>`. The marker is stripped before forwarding output.
# Otherwise, discards binary output and replays the same stdin into `node hooks/<name>.js <args>`.
# Leftover $TMPDIR/autopilot-fleet-hook.* dirs (a run killed with SIGKILL never reaches the cleanup trap) are
# reaped by the hangar tmp-gc timer, not here: the hot path forks no cleanup process (fork-storm finding, fleet 01MA8T4RNZBP3D9DQCRG5KWVT8).
# AUTOPILOT_NATIVE_ENFORCE=0 stops defaulting decision-gate-guard/class-close-guard to enforce for the binary (see node_fallback).
# FLEET_HOOK_OFF=1 (exactly) skips the binary. FLEET_HOOK_NODE=<name>[,..]|all is read inside the binary.
CLAUDE_PLUGIN_ROOT=${CLAUDE_PLUGIN_ROOT:-$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)}
name=$1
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
    if [ -r "$opt_in_gate" ] && ! node "$opt_in_gate" "$name" </dev/null >/dev/null 2>&1; then
      exit 0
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
  node "$gate_cli" "$@" >/dev/null 2>&1 || :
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

node_fallback() {
  shift
  [ -z "$nativeenf_dg" ] || unset AUTOPILOT_HOOK_MODE_DECISION_GATE_GUARD
  [ -z "$nativeenf_cc" ] || unset AUTOPILOT_HOOK_MODE_CLASS_CLOSE_GUARD
  if [ -r "$gate_preload" ] && [ "$name" != post-tool-chain ] && [ "${AUTOPILOT_GATE_EVENTS:-}" != off ]; then
    exec node --require "$gate_preload" "${CLAUDE_PLUGIN_ROOT}/hooks/$name.js" "$@"
  fi
  exec node "${CLAUDE_PLUGIN_ROOT}/hooks/$name.js" "$@"
}

# The early-exit scan below consumes stdin into $ptreplay (a temp file holding the ORIGINAL bytes, trailing
# newlines included); every node_fallback after it must hand node those bytes (task: "stdin 已經讀掉了,要
# 轉交給 node 時必須原樣接回"). node_fallback_replay points stdin at $ptreplay ONLY when that file exists and
# is readable (a failed mktemp leaves the variable empty but still set — ${ptreplay+x} would then be true and
# `exec 0<""` is a failed special builtin that aborts a POSIX sh before node ever runs). Otherwise stdin is
# untouched, so node_fallback still sees the original. exec node replaces this shell, so an EXIT trap never
# fires: the file is unlinked right after the dup instead.
node_fallback_replay() {
  if [ -n "$ptreplay" ] && [ -f "$ptreplay" ] && [ -r "$ptreplay" ]; then
    exec 0<"$ptreplay"
    rm -f "$ptreplay"
    ptreplay=
  fi
  node_fallback "$@"
}

# hookcpu3: sh-side early exit for fleet-send-work-order-guard (top guard CPU on ctl: ~9.5 s / 10 min of node startups).
# Only mcp__fleet__send and mcp__fleet__task_comment early-exit (reply reads the transcript for the courier check and
# dispatch has its own plan guard: both always go to node). The guard can only deny a send/task_comment when the text
# holds `.claude` (home-path rule) or, for send, one of its work-order phrases; so a payload with none of those
# necessary substrings cannot be denied and exits 0 with no output, exactly what node would print. Every doubt goes
# to node: any `\u` JSON escape, any trigger substring (English ones matched case-insensitively with bracket classes,
# like the guard's toLowerCase). Needles are the guard's WORK_ORDER_PHRASES reduced to short stems; a drift test
# (hooks/tests/fleet-send-guard-early-exit.test.sh) fails when a phrase is not covered by a stem.
# AUTOPILOT_SH_EARLY_EXIT=0 is the rollback switch. Skipped calls no longer write a guard-stats "pass" row.
if [ "$name" = fleet-send-work-order-guard ] && [ "${AUTOPILOT_SH_EARLY_EXIT:-1}" != 0 ]; then
  ptreplay=$(mktemp "${TMPDIR:-/tmp}/fleet-hook-replay.XXXXXX" 2>/dev/null) || ptreplay=
  if [ -n "$ptreplay" ] && cat >"$ptreplay" 2>/dev/null; then
    ptpayload=$(cat "$ptreplay") || ptpayload=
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

# Fleet ticket 01M9V94HT5PSXH5PH9X1P428SF (hook hot-path): pm-resume-stop is the most expensive Stop hook per
# turn (node startup + a ~200 KB require chain on EVERY Stop), yet the common path — every Stop after the
# first reminder of the session — is a provable silence: decide() returns null once the marker records
# `reminded`. This branch skips node when the payload cannot lead to a reminder, and it sits BEFORE the
# opt-in scan and the gate lookup because those cost forks too (awk+date for the lookup): a skip must cost the
# wrapper's own startup alone. The scan is
# zero-fork pure sh — one bracket-class case for the opt-out (no `tr`), the `read` builtin for stdin (no
# mktemp, no `cat`), one builtin read for the marker. Skip conditions, each mirroring one early-return of
# decide() (hooks/pm-resume-stop.js); ANY doubt goes to node:
#   1. opt-out: AUTOPILOT_PM_RESUME_STOP whose trimmed value is exactly false/0/off/no in any case shape
#      (the bracket-class case covers every case shape; sh trims exactly like node's v.trim(), so a
#      padded value — e.g. `\r off \r` — trims to the matching word and skips too; a mixed value like
#      `off0` keeps the node path, which node's trim-then-exact check also rejects).
#   2. no session id: the payload carries no `"session_id"` value AND $CLAUDE_CODE_SESSION_ID is unset/empty
#      (decide: sessionId = payload.session_id || env.CLAUDE_CODE_SESSION_ID; empty ⇒ null), and the
#      payload is a single line: in multiline JSON the id (or its value) may sit on a later line, which
#      the single-line scan cannot read, so multiline input goes to node intact.
#   3. reminded marker: $XDG_RUNTIME_DIR absolute, the session id made of [A-Za-z0-9_-] only (then the sh
#      path equals markerFile()'s sanitised path — no substitution needed) and <base>/autopilot/pm-resume/
#      <sid>.json is a recognizable complete marker record: exactly one line (writeMarker writes the
#      compact JSON object with no trailing newline, and the only writer is this hook) that starts with
#      `{` and ends with `,"reminded":true}` — writeMarker serialises { ...marker, reminded: true } with
#      no spaces and reminded is always the last key. Anything unrecognizable (spaced, truncated,
#      extra content) is delegated to node: its JSON.parse would fail, so a record node cannot read
#      must not prove reminder delivery. When XDG is unset or unwritable, userRuntimeBase falls back to
#      /tmp/autopilot-<uid>; the sh side does not reproduce that fallback (no fork for uid): the marker
#      check simply does not fire and node decides.
# The doubt path must hand node the ORIGINAL stdin bytes, and `read` consumed them. POSIX sh cannot give a
# variable to a child as stdin without a file or a fork, so the doubt path pays ONE fork here — the rare
# path (first Stop of a session, or a payload the scan cannot prove silent); the skip path (the common
# path, every Stop after the first reminder) pays none. Byte-exactness: stdin is consumed line by line
# into $ptsall — each newline-terminated line appended WITH its newline, a final unterminated line (read
# returns 1 but still populates the variable) appended verbatim — so the newline state lives in the
# reassembled bytes and one printf hands node the original bytes with nothing lost. The fork is a
# subshell pipeline: printf (builtin) writes the bytes into the pipe and node_fallback execs node on that
# stdin, so no temp file is created and nothing leaks into TMPDIR.
# Rollback: AUTOPILOT_SH_EARLY_EXIT=0 restores the pre-wrap shape (every call goes to node).
# Drift control: hooks/tests/pm-resume-stop-early-exit.test.sh — the has-work payloads must still reach
# node and produce the real reminder text, stdin byte-exact.
if [ "$name" = pm-resume-stop ] && [ "${AUTOPILOT_SH_EARLY_EXIT:-1}" != 0 ]; then
  ptopt="${AUTOPILOT_PM_RESUME_STOP-}"
  ptopt="${ptopt#"${ptopt%%[![:space:]]*}"}"
  ptopt="${ptopt%"${ptopt##*[![:space:]]}"}"
  case $ptopt in
    [Ff][Aa][Ll][Ss][Ee]) exit 0 ;;
    [Oo][Ff][Ff]) exit 0 ;;
    [Nn][Oo]) exit 0 ;;
    0) exit 0 ;;
  esac
  # Consume stdin entirely with the read builtin, reassembling the original bytes into $ptsall: a
  # newline-terminated line is appended WITH its newline, a final unterminated line (read returns 1 on
  # a final chunk without a newline yet still populates the variable) is appended verbatim — the read
  # status is preserved in the reassembled bytes, so the replay needs no separate flag. $ptssingle
  # stays set only for the one-line shape (with or without the trailing newline) that the single-line
  # scan below can judge; any input after the first newline makes the payload multiline and it goes
  # to node intact. An empty payload reassembles to empty (no session_id needle, falls to node as a
  # doubt case).
  ptsall=
  ptssingle=1
  ptsline=
  if IFS= read -r ptsline; then
    ptsall="$ptsline
"
    ptsline=
    IFS= read -r ptsline
    if [ $? -eq 0 ]; then
      ptssingle=
      ptsall="$ptsall$ptsline
"
      while IFS= read -r ptsline; do
        ptsall="$ptsall$ptsline
"
      done
      [ -n "$ptsline" ] && ptsall="$ptsall$ptsline"
    elif [ -n "$ptsline" ]; then
      ptssingle=
      ptsall="$ptsall$ptsline"
    fi
  else
    ptsall="$ptsline"
  fi
  ptsid=
  case $ptsall in
    *'"session_id"'*)
      ptsrest=${ptsall#*'"session_id"'}
      ptsrest=${ptsrest#*:}
      ptsrest=${ptsrest#*\"}
      case $ptsrest in
        *\"*) ptsid=${ptsrest%%\"*} ;;
      esac
      ;;
  esac
  ptsfallback=${CLAUDE_CODE_SESSION_ID-}
  ptsmarker=
  if [ -z "$ptssingle" ]; then
    : # multiline payload: the id or its value may sit on a later line — node decides
  elif [ -z "$ptsid" ] && [ -z "$ptsfallback" ]; then
    ptsmarker=x # decide(): no session id at all ⇒ null
  else
    [ -n "$ptsid" ] || ptsid=$ptsfallback
    case $ptsid in
      *[!A-Za-z0-9_-]*|'') ;;
      *)
        ptsxdg=${XDG_RUNTIME_DIR-}
        case $ptsxdg in
          /*)
            ptsf="$ptsxdg/autopilot/pm-resume/$ptsid.json"
            # A missing marker is the common doubt case, so the open error is silenced here and
            # re-checked with -r afterwards (dash prints the redirect error even when read's stderr
            # is redirected). No fork.
            if [ -r "$ptsf" ]; then
              # One builtin read. A genuine marker file has NO trailing newline (writeMarker writes
              # the compact object verbatim and this hook is the only writer), so the read status IS
              # the test here: status 0 = a newline-terminated first line = the file is not a genuine
              # record (trailing newline, multiline, appended content) — delegate to node. Status 1
              # with the variable populated = the whole file is one newline-free line: it must be
              # the complete record to skip. (An earlier two-read form could not work: each
              # <"$file" redirect reopens the file at offset 0, and exec-fd guarding exits the
              # shell on a failed redirect in dash.) A missing marker is the common doubt case, so
              # the open error is silenced here and re-checked with -r afterwards (dash prints the
              # redirect error even when read's stderr is redirected). No fork.
              IFS= read -r ptsline <"$ptsf" 2>/dev/null
              if [ $? -eq 1 ] && [ -n "$ptsline" ]; then
                # A genuine reminded record is the complete serialised object: one line starting
                # with `{` and ending with `,"reminded":true}` — writeMarker appends reminded as the
                # last key of a compact (no-space) object and this hook is the only writer. A file
                # that is not exactly one recognizable record line (spaced, truncated, extra content)
                # is delegated to node: its JSON.parse would fail, so it must not prove delivery.
                case $ptsline in
                  {*,\"reminded\":true}) ptsmarker=x ;;
                esac
              fi
            fi
            ;;
        esac
        ;;
    esac
  fi
  if [ -n "$ptsmarker" ]; then
    exit 0 # the common path: zero forks after the wrapper's own startup
  fi
  # Doubt: replay the consumed stdin to node, byte-exact, through one pipeline. $ptsall holds the
  # original bytes — a newline-terminated payload keeps its trailing newline in the reassembled
  # string, an unterminated one does not — so the single printf passes them through untouched.
  # node JSON.parses stdin and the hook fails open on any malformed payload, so a payload the scan
  # cannot parse behaves exactly as it would unwrapped. The replay is a subshell pipeline (the one
  # fork this rare path pays): printf (builtin) writes the original bytes into the pipe,
  # node_fallback inside the subshell execs node on that stdin, keeping the gate-preload and
  # enforce-default handling.
  (printf '%s' "$ptsall" | node_fallback "$@")
  exit $?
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
  if [ -n "$ptreplay" ] && cat >"$ptreplay" 2>/dev/null; then
    ptpayload=$(cat "$ptreplay") || ptpayload=
  else
    rm -f "$ptreplay" 2>/dev/null
    ptreplay=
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

# One shared wall budget for every stage (hook limit 5 s): each stage's timeout is cut to what is left after the stages before it,
# less the 1 s kill grace; a stage that cannot get 0.5 s is skipped. Without a ms clock
# (date has no %N) nothing is deducted and the fixed caps below apply.
budget_ms=${FLEET_HOOK_RUN_BUDGET_MS:-4500}
now_ms() { _t=$(date +%s%N 2>/dev/null | cut -b1-13); case $_t in ''|*[!0-9]*) echo 0 ;; *) echo "$_t" ;; esac; }
start_ms=$(now_ms)
# stage_cap <max_ms>: prints the stage timeout in seconds (e.g. 2.500), or nothing when too little budget is left.
stage_cap() {
  _max=$1
  if [ "$start_ms" -gt 0 ]; then
    _left=$((budget_ms - ($(now_ms) - start_ms) - 1000))
    [ "$_left" -ge 500 ] || return 0
    [ "$_left" -lt "$_max" ] && _max=$_left
  fi
  printf '%d.%03d' $((_max / 1000)) $((_max % 1000))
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

# hookq gets 1s per daemon read and 2.5s in all, so a hung daemon or a crash (status other than 0 or 2: signal, panic,
# timeout 124) still leaves time for the fleet-hook / node path below inside the 5s hook limit, instead of failing open.
hookq_cap=$(stage_cap 2500)
if [ "${AUTOPILOT_HOOKQ:-}" != 0 ] && [ -f "$hookq" ] && [ -x "$hookq" ] && [ -n "$hookq_cap" ]; then
  {
    FLEET_HOOKQ_TIMEOUT_MS=${FLEET_HOOKQ_TIMEOUT_MS:-1000} timeout -k 1 "$hookq_cap" "$hookq" "$@" <"$tmp/in" >"$tmp/qout" 2>"$tmp/qerr"
    qstatus=$?
  } 2>/dev/null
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
bin_cap=$(stage_cap 2000)
status=1
if [ -n "$bin_cap" ]; then
  {
    timeout -k 1 "$bin_cap" "$bin" run "$@" <"$tmp/in" >"$tmp/out" 2>"$tmp/err"
    status=$?
  } 2>/dev/null
fi

case $status in
  0|2)
    marker=$(tail -n 1 "$tmp/err")
    case $marker in
      "fleet-hook-ok v1 $name allow"|"fleet-hook-ok v1 $name warn"|"fleet-hook-ok v1 $name block")
        gate_event record "$name" "$status" "$tmp/out" "${marker##* }" "$start_ms" <"$tmp/in"
        cat "$tmp/out"
        sed '$d' "$tmp/err" >&2
        exit "$status"
        ;;
    esac
    ;;
esac

exec 0<"$tmp/in"
cleanup
trap - EXIT HUP INT TERM
node_fallback "$@"
