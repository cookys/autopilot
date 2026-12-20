#!/bin/sh
# stop-aggregator-prefilter.sh — pure-sh member router in front of hooks/stop-aggregator.js
# (單 01M9V94HT5PSXH5PH9X1P428SF, hook 熱點改 native 殘餘目標).
#
# hooks.json registers ONE command for every blocking Stop member:
#   sh ${CLAUDE_PLUGIN_ROOT}/hooks/stop-aggregator-prefilter.sh <member stems in MEMBERS order>
# This filter drops every member whose cheap necessary condition provably fails, so the common
# "nothing to do" Stop starts no node at all (exit 0) and a partial Stop starts fewer node
# processes. It follows the fleet-hook-run.sh S5a precedent: every doubt falls through to node —
# one extra node startup beats a missed guard.
#
# Rollback: AUTOPILOT_STOP_PREFILTER=0 runs node with the full original argv (pre-filter shape).
#
# Soundness contract — a member is dropped only when its own code proves it would do nothing:
#   native-msg-record        transcript ≤ 4 MiB (no line can exceed the 4 MiB scan chunk; byte
#                            length bounds UTF-16 code-unit length from above) and no
#                            `queued_command` anywhere (its own scan prefilter; the offset
#                            rewrite it would skip is a no-op when nothing matched).
#   redo-on-reject           seat env defined but no `channel` anywhere (its own scan prefilter),
#                            or no seat env at all (it returns before scanning).
#   owner-question-guard     no needle of hooks/stop-aggregator-needles.txt (case-insensitive)
#                            anywhere in the transcript; the needle set over-approximates every
#                            HIT_PATTERNS question / promise / operator-step / condition-on-owner
#                            / duty matcher plus the card-id lint (`d-`). A configured
#                            reply_language keeps the member. A transcript line carrying a `\u`
#                            escape also keeps it: the escaped text is invisible to the literal
#                            needle scan, so absence is not provable (review owner-escaped-text).
#   context-land-gate        a session id is known and neither <live>/context-budget/<sid>.json
#                            nor its .fires sibling exists in ANY liveDirCandidates() entry (its
#                            main() returns silently on a missing state file).
#   per-turn-gate            not enabled by env/config and no per-turn-gate/<sid>.gate.json in any
#                            liveDirCandidates() entry (perTurnGateNeedsSpawn).
#   fleet-stop               not enabled by env/config (opt-in member, off by default).
#   7 PM-seat members        seat env DEFINED and its member part not pm--claude (thisSeat /
#                            resolveFleetSeat treat a defined env as authoritative) and, for the
#                            isPmConsole members, no program-mode console.json above the cwd;
#                            inbox-drain-gate also keeps lead seats (its env/config lead switch).
# An unparseable payload, an unreadable transcript, or any undecidable condition keeps the full
# argv — including a transcript scan that died mid-file (a read error, not EOF) and a candidate
# live-dir list that could not be enumerated (review transcript-read-error /
# per-turn-unknown-path / live-uid-lookup).
#
# Hot-path discipline: the common (all-idle) path forks exactly three processes — one mktemp (the
# private staging dir), one awk (facts + payload fields in a single pass) and one rm — and nothing
# else; every other decision is a shell builtin, because on the fleet's seats each fork costs more
# than the whole scan. stdin is read byte-exact by the builtin read loop (a payload without a
# trailing newline stays without one; NUL bytes cannot survive a shell variable, and JSON payloads
# do not carry them).
set -u

# Normalize the argv: hooks.json passes the stems as separate words, and a caller that joins
# them into one argument is re-split here so both shapes reach node the same way.
set -- $*
stems=$*
# The argv node runs: the full list until the decision loop below proves otherwise (the rollback
# and undecidable-input paths keep it), then the surviving subset.
kept=" $stems"

ROOT=${CLAUDE_PLUGIN_ROOT:-$(cd -- "$(dirname -- "$0")/.." 2>/dev/null && pwd)}
TARGET=$ROOT/hooks/stop-aggregator.js

# Rollback switch: the pre-filter shape is every call goes to node, on the ORIGINAL stdin — no
# staging, so a staging failure can never keep node from receiving the payload.
if [ "${AUTOPILOT_STOP_PREFILTER:-1}" = 0 ]; then exec node "$TARGET" $kept; fi

# Private staging dir (mktemp, 0700) allocated BEFORE stdin is consumed: a predictable shared path
# at default permissions would expose the Stop payload to other local users (review
# stop-replay-staging). Cleanup is installed BEFORE the staging dir exists: every exit path (a
# failed mktemp, the node_run exec, the all-idle exit, a signal) then leaves no residue in the
# temp root — the tmp-residue gate reads exactly this ordering (trap ... EXIT guarding the
# variable before the mktemp). The handler tolerates an empty $stagedir (trap installed
# pre-allocation; rm never runs on an empty value). A failed mktemp leaves the routing
# undecidable, never idle: run node on the ORIGINAL stdin — the rollback shape, nothing dropped,
# nothing staged.
cleanup() { [ -n "${stagedir:-}" ] && rm -rf "$stagedir" 2>/dev/null; return 0; }
stagedir=
trap 'cleanup' EXIT
stagedir=$(mktemp -d "${TMPDIR:-/tmp}/stop-aggregator-prefilter.XXXXXX" 2>/dev/null) || stagedir=
case $stagedir in
  ?*) : ;;
  *) exec node "$TARGET" $kept ;;
esac
replay=$stagedir/replay.json
facts=$stagedir/facts

# Byte-exact stdin via builtins: every 0-returning read had a delimiter, so its newline is
# re-appended; a final read that hit EOF with data left in $line is the no-newline tail and is
# appended as-is.
payload=
line=
while IFS= read -r line; do
  payload="$payload$line
"
done
[ -n "$line" ] && payload="$payload$line"
printf %s "$payload" >"$replay" || { exec node "$TARGET" $kept; }

node_run() {
  exec 0<"$replay"
  # Remove the whole private staging dir: exec replaces this shell, so the EXIT trap never runs
  # on this path — a leftover dir (even empty) would accumulate per Stop and the facts file
  # inside it could still hold payload-derived strings.
  rm -rf "$stagedir" 2>/dev/null
  replay=
  exec node "$TARGET" $kept
}

# --- one awk pass: payload fields + transcript facts -----------------------------
# jv() extracts the first "key" string value from the staged payload with a first-occurrence,
# quote-delimited scan. The transcript (tp) is scanned with getline: queued_command and channel
# are the members' own scan prefilters, the needles over-approximate owner-question-guard, and
# the byte size bounds the 4 MiB oversized-line check. A `\u` escape anywhere in the transcript
# also keeps owner-question-guard: the escaped text is invisible to the literal needle scan.
# The scan distinguishes EOF (getline -1) from a read error (getline < 0) and sets err=1 on any
# error, so a failed scan never emits absence facts (review transcript-read-error).
needles=$ROOT/hooks/stop-aggregator-needles.txt
# A missing or emptied needle file makes the owner-question-guard condition unknowable, not
# disproven: record it so the decision below keeps the member (falls back to node).
needles_ok=1
[ -r "$needles" ] && [ -s "$needles" ] || { needles_ok=0; needles=/dev/null; }
LC_ALL=C awk '
  function jv(s, key,   i, j, r) {
    i = index(s, "\"" key "\"")
    if (i == 0) return ""
    r = substr(s, i + length(key) + 2)
    j = index(r, ":")
    if (j == 0) return ""
    r = substr(r, j + 1)
    j = index(r, "\"")
    if (j == 0) return ""
    r = substr(r, j + 1)
    j = index(r, "\"")
    if (j == 0) return ""
    return substr(r, 1, j - 1)
  }
  FILENAME == ARGV[1] {
    if ($0 == "" || $0 ~ /^[ \t]*#/) next
    t = $0
    gsub(/[][\\.+*()|?{}^$]/, "\\\\&", t)
    re = re (re == "" ? "" : "|") t
    next
  }
  {
    if (ev == "") ev = jv($0, "hook_event_name")
    if (tp == "") tp = jv($0, "transcript_path")
    if (sid == "") sid = jv($0, "session_id")
    if (cw == "") cw = jv($0, "cwd")
    next
  }
  END {
    err = 0
    if (tp != "") {
      r = getline line < tp
      if (r == 1) {
        while (1) {
          if (!q && index(line, "queued_command")) q = 1
          if (!c && index(line, "channel")) c = 1
          if (length(line) > 4194304) big = 1
          size += length(line) + 1
          if (re != "" && !o) { l = tolower(line); if (match(l, re)) o = 1 }
          if (e == 0 && index(line, "\\u")) e = 1
          r = getline line < tp
          if (r != 1) break
        }
        # -1 = EOF (complete scan); anything else = a read error: no absence facts are emitted.
        if (r < 0) err = 1
      } else if (r < 0) {
        err = 1
      }
      close(tp)
    }
    printf "%d %d %d %d %d %d %d\n%s\n%s\n%s\n%s\n", q + 0, c + 0, o + 0, big + 0, size + 0, e + 0, err, ev, tp, sid, cw
  }
' "$needles" "$replay" >"$facts" 2>/dev/null
awk_rc=$?

# $1..$7 = q c o big size esc err (line 1); $8..$11 = ev tp sid cwd, one per line — single-variable
# reads, so an empty value keeps its line instead of collapsing. An awk failure, an incomplete
# facts file, or a scan that died mid-file keeps the initialized defaults = full argv.
q=1; c=1; o=1; big=1; tsize=0; esc=1; err=1
ev=; tp=; sid=; cwd=
if [ "$awk_rc" = 0 ] && [ -s "$facts" ]; then
  # One shared fd: four lines, four builtin reads (line 1 = the seven numbers, then ev/tp/sid/cwd).
  # The byte count lands in tsize directly — a second variable name here is exactly the
  # mismatched-size-variable bug the review flagged (read into `size`, checked as `tsize`).
  { read -r q c o big tsize esc err &&
    read -r ev &&
    read -r tp &&
    read -r sid &&
    read -r cwd; } <"$facts"
fi
: >"$facts"

g_queued=$q
g_channel=$c
g_oqg=$o
if [ "$needles_ok" = 0 ]; then g_oqg=1; fi
# An escaped-text transcript makes the literal needle scan inconclusive: keep the member.
if [ "$esc" = 1 ]; then g_oqg=1; fi
# A transcript scan that died mid-file (read error, not EOF) emits no usable absence facts.
if [ "$err" = 1 ]; then
  g_queued=1; g_channel=1; g_oqg=1; big=1; tsize=0
fi
t_small=0
[ "$big" = 0 ] && [ "$tsize" -le 4194304 ] 2>/dev/null && t_small=1

if [ "$ev" != Stop ]; then node_run; fi
if [ -z "$tp" ] || [ ! -f "$tp" ] || [ ! -r "$tp" ]; then node_run; fi

# --- seat env (thisSeat / resolveFleetSeat: a DEFINED env is authoritative) -----
if [ -n "${FLEET_ADDRESS+x}" ]; then
  seataddr=$FLEET_ADDRESS
elif [ -n "${AUTOPILOT_FLEET_ADDRESS+x}" ]; then
  seataddr=$AUTOPILOT_FLEET_ADDRESS
else
  seataddr=
fi
env_defined=0
is_pm=0
is_leadish=0
# Test the original env vars, not ${seataddr+x}: seataddr was just assigned above, so it is
# always "set" — a cleared seat must keep the PM members (the seat is unknowable, node runs).
if [ -n "${FLEET_ADDRESS+x}" ] || [ -n "${AUTOPILOT_FLEET_ADDRESS+x}" ]; then
  env_defined=1
  m=${seataddr##*/}
  m=${m%%'@'*}
  [ "$m" = pm--claude ] && is_pm=1
  case $m in
    *-lead--claude|hangar--claude) is_leadish=1 ;;
  esac
fi

# --- PM console: walk cwd up to the git root, read .claude/console.json --------
# 1 = keep (undetermined); 0 only when a git root was reached and its console.json is not a
# program-mode one — inside the drop rule (env-defined, non-pm seat) isPmConsole is then false.
console_program=1
case $cwd in
  /*)
    dir=$cwd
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
    ;;
esac

# --- config file (opt-in switches) ----------------------------------------------
cfg=${AUTOPILOT_CONFIG_FILE:-${HOME:+$HOME/.autopilot/config.json}}
cfg_ok=0
[ -n "$cfg" ] && [ -r "$cfg" ] && cfg_ok=1
# isAffirmative lowercases before comparing; the tr runs only when a value is actually set.
affirm() {
  [ -n "$1" ] || return 1
  v=$(printf %s "$1" | tr 'A-Z' 'a-z')
  case $v in 1|true|yes|on) return 0 ;; *) return 1 ;; esac
}

# inbox-drain-gate lead switch (its isLeadEnabled: exact '1'/'true', else exact
# '0'/'false', else config inbox_drain_gate_lead === true).
lead_on=0
case ${AUTOPILOT_INBOX_DRAIN_GATE_LEAD:-} in
  1|true) lead_on=1 ;;
  0|false) : ;;
  *)
    if [ "$cfg_ok" = 1 ] && grep -q '"inbox_drain_gate_lead"[[:space:]]*:[[:space:]]*true' "$cfg" 2>/dev/null; then
      lead_on=1
    fi
    ;;
esac

fs_enabled=0
if affirm "${AUTOPILOT_HOOK_FLEET_STOP:-}" \
  || { [ "$cfg_ok" = 1 ] && grep -q '"fleet-stop"' "$cfg" 2>/dev/null; }; then
  fs_enabled=1
fi

ptg_enabled=0
if affirm "${AUTOPILOT_HOOK_PER_TURN_GATE:-}" \
  || { [ "$cfg_ok" = 1 ] && grep -qE '"per-turn-gate"|"per_turn_gate"' "$cfg" 2>/dev/null; }; then
  ptg_enabled=1
fi

# --- live-dir candidates (liveDirCandidates in scripts/lib/live-state-dir.js) ---
live_cands=
live_cands_ok=1
# Field splitting is REQUIRED here: `IFS=` would put the whole "Uid:	1000	…" line into $k and
# leave $v1 empty, so no uid-based candidate would ever be built (review live-uid-lookup).
u=
# Tests only: AUTOPILOT_STOP_PREFILTER_PROC_STATUS=<file> replaces /proc/self/status (the
# worker-containment.sh WORKER_MOUNT_PROC_STATUS precedent) so a test can drive the uid-unknown
# branch that the real /proc never yields in-sandbox.
status_file=${AUTOPILOT_STOP_PREFILTER_PROC_STATUS:-/proc/self/status}
if [ -r "$status_file" ]; then
  # Builtins-only uid: the "Uid:" line's second field is the real uid.
  while read -r k v1 _; do
    if [ "$k" = Uid: ]; then u=$v1; break; fi
  done <"$status_file"
fi
# Extraction failed (no /proc, no Uid line, empty field): fall back to `id -u`.
if [ -z "$u" ] && command -v id >/dev/null 2>&1; then
  u=$(id -u 2>/dev/null) || u=
fi
# The uid may still be unknown (both lookups failed). The explicit override branch below needs no
# uid and stays complete; in the DEFAULT branch the uid-derived candidates cannot be named, so the
# list is incomplete — fail closed there (review live-uid-lookup): the state lookups keep their
# members instead of dropping them on an absence that was never actually checked.
if [ -n "${AUTOPILOT_LIVE_DIR:-}" ]; then
  live_cands=$AUTOPILOT_LIVE_DIR
else
  if [ -n "${XDG_RUNTIME_DIR:-}" ]; then
    live_cands=$XDG_RUNTIME_DIR/autopilot
  elif [ -n "$u" ] && [ -d "/run/user/$u" ]; then
    live_cands=/run/user/$u/autopilot
  fi
  if [ -n "$u" ]; then
    live_cands="$live_cands
/dev/shm/autopilot-$u
/tmp/autopilot-$u"
  else
    live_cands_ok=0
  fi
  live_cands="$live_cands
${HOME:-}/.autopilot"
fi
case $live_cands in
  *' '*) live_cands_ok=0 ;;
esac

# context-land-gate: payload session id, else the env fallback its sessionIdOf takes.
clg_raw=$sid
[ -n "$clg_raw" ] || clg_raw=${CLAUDE_CODE_SESSION_ID:-${CLAUDE_SESSION_ID:-}}
# The state file name is sanitizeSessionId(sid): identity only for a sid already shaped
# [A-Za-z0-9_-]{1,64} (longer or foreign-character ids sanitize per code point, which sh
# cannot replicate byte-safely) — any other shape keeps the member.
clg_sid_ok=0
case $clg_raw in
  *[!A-Za-z0-9_-]*|'') clg_sid_ok=0 ;;
  *) [ ${#clg_raw} -le 64 ] && clg_sid_ok=1 ;;
esac
clg_idle=0
if [ "$clg_sid_ok" = 1 ] && [ "$live_cands_ok" = 1 ]; then
  clg_hit=0
  if [ -n "${AUTOPILOT_CONTEXT_BUDGET_DIR:-}" ]; then
    if [ -f "$AUTOPILOT_CONTEXT_BUDGET_DIR/$clg_raw.json" ] || [ -f "$AUTOPILOT_CONTEXT_BUDGET_DIR/$clg_raw.json.fires" ]; then
      clg_hit=1
    fi
  else
    for c in $live_cands; do
      [ -n "$c" ] || continue
      [ -f "$c/context-budget/$clg_raw.json" ] && clg_hit=1
      [ -f "$c/context-budget/$clg_raw.json.fires" ] && clg_hit=1
    done
  fi
  [ "$clg_hit" = 1 ] || clg_idle=1
fi
# per-turn-gate arming: only a payload session id matching /^[A-Za-z0-9-]{1,128}$/ is checked
# against <live>/per-turn-gate/<sid>.gate.json (perTurnGateNeedsSpawn's own shape gate).
ptg_hit=0
ptg_checked=0
sid_ok=0
case $sid in
  *[!A-Za-z0-9-]*|'') sid_ok=0 ;;
  *) [ ${#sid} -le 128 ] && sid_ok=1 || sid_ok=0 ;;
esac
if [ "$sid_ok" = 1 ] && [ "$ptg_enabled" = 0 ]; then
  # An unenumerable candidate list (a path with a space, an unknown uid) is NOT a clean absence:
  # leave the check unrun (ptg_checked stays 0) so the decision keeps the member instead of
  # dropping it (review per-turn-unknown-path).
  if [ "$live_cands_ok" = 1 ]; then
    ptg_checked=1
    for c in $live_cands; do
      [ -n "$c" ] || continue
      [ -f "$c/per-turn-gate/$sid.gate.json" ] && ptg_hit=1
    done
  fi
fi
[ "$ptg_hit" = 1 ] && ptg_enabled=1
# ptg_checked=1 with ptg_enabled=0 means the arming lookup ran cleanly and found no gate file:
# that is the ONLY state in which the member may be dropped as not-armed.

# --- member decisions: drop only on a proven no-op ------------------------------
kept=
dropped=0
total=0
for stem in $stems; do
  total=$((total + 1))
  drop=0
  case $stem in
    native-msg-record)
      [ "$t_small" = 1 ] && [ "$g_queued" = 0 ] && drop=1
      ;;
    redo-on-reject)
      { [ "$env_defined" = 1 ] && [ "$g_channel" = 0 ]; } && drop=1
      ;;
    owner-question-guard)
      oqg_extra=0
      [ -n "${AUTOPILOT_REPLY_LANGUAGE:-}" ] && oqg_extra=1
      [ "$cfg_ok" = 1 ] && grep -q 'reply_language' "$cfg" 2>/dev/null && oqg_extra=1
      [ "$g_oqg" = 0 ] && [ "$oqg_extra" = 0 ] && drop=1
      ;;
    context-land-gate)
      [ "$clg_idle" = 1 ] && drop=1
      ;;
    per-turn-gate)
      # Drop only when the member is provably not enabled AND the arming lookup ran cleanly and
      # found no gate file. An unenumerable candidate list (a path with a space, an unknown uid)
      # leaves ptg_checked=0: keep the member (review per-turn-unknown-path).
      [ "$ptg_enabled" = 0 ] && [ "$sid_ok" = 1 ] && [ "$ptg_checked" = 1 ] && drop=1
      ;;
    fleet-stop)
      [ "$fs_enabled" = 0 ] && drop=1
      ;;
    operator-quote-source-guard|askpm-remind)
      [ "$env_defined" = 1 ] && [ "$is_pm" = 0 ] && [ "$console_program" = 0 ] && drop=1
      ;;
    pm-intake-b|pm-p0-stop-gate|pm-own-fault-gate|pm-backlog-stop-gate)
      [ "$env_defined" = 1 ] && [ "$is_pm" = 0 ] && drop=1
      ;;
    inbox-drain-gate)
      [ "$env_defined" = 1 ] && [ "$is_pm" = 0 ] && [ "$is_leadish" = 0 ] && [ "$lead_on" = 0 ] && drop=1
      ;;
    *)
      drop=0
      ;;
  esac
  if [ "$drop" = 1 ]; then
    dropped=$((dropped + 1))
  else
    kept="$kept $stem"
  fi
done

# Every member provably idle: the common path — no node at all. An all-pass aggregator run
# prints nothing and exits 0; so does this.
if [ "$dropped" = "$total" ]; then
  cleanup
  exit 0
fi
node_run
