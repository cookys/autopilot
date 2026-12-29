#!/usr/bin/env bash
# endpoint-probe.sh — sourced by dispatch-hetero.sh, dispatch-consult.sh and dispatch-review.sh. One function:
#   endpoint_preprobe <endpoint-name> <model>
# Runs scripts/lib/endpoint-probe.js (GET <base>/models, 2 s total) and sets
#   PROBE_JSON  the helper's one-line JSON ("" when the probe is off or produced nothing)
#   PROBE_DECISION  ok|unreachable|busy|inconclusive|skipped|"" (off)
#   PROBE_CLASS  endpoint_unreachable|endpoint_busy|endpoint_auth_refused|""   PROBE_STATUS  PROBE_MS  PROBE_REASON
#   PROBE_SERVED_MODEL  the first listed id when <model> is not listed (ok, not pinned); "" otherwise
# A third argument (any non-empty value) pins <model>: the id is left unchanged (reachability only).
# AUTOPILOT_ENDPOINT_PREPROBE=off turns the probe off (a LAN endpoint that serves no /models).
# The formal call's resolved LOCAL_LANE travels as PROBE_LANE so the probe carries the same
# x-lane the dispatch would send; empty/unset falls back to the probe's own seat-name judgment
# (scripts/lib/local-impl-slot.js probeLaneValue), never a rejection.
# Pure: no state is written, so one failed probe never marks the endpoint down for the next dispatch.

endpoint_preprobe() {
  local name="$1" model="$2" strict="${3:-}" helper_dir
  helper_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  PROBE_JSON=""; PROBE_DECISION=""; PROBE_CLASS=""; PROBE_STATUS=""; PROBE_MS=""; PROBE_REASON=""; PROBE_SERVED_MODEL=""
  [ "${AUTOPILOT_ENDPOINT_PREPROBE:-on}" = "off" ] && return 0
  if declare -F note_first_gateway_request >/dev/null 2>&1; then
    # The helper writes DISPATCH_NOTE_FIFO only when it is about to send GET /models.
    # note_first_gateway_request runs in this shell, then the ack lets req.end() proceed.
    local note_fifo ack_fifo note_fd probe_out probe_pid noted=""
    note_fifo="$(mktemp -u "${TMPDIR:-/tmp}/ep-note.XXXXXX")"
    ack_fifo="$(mktemp -u "${TMPDIR:-/tmp}/ep-ack.XXXXXX")"
    probe_out="$(mktemp "${TMPDIR:-/tmp}/ep-out.XXXXXX")"
    mkfifo "$note_fifo" "$ack_fifo"
    exec {note_fd}<>"$note_fifo"
    PROBE_LANE="${LOCAL_LANE:-}" DISPATCH_NOTE_FIFO="$note_fifo" DISPATCH_ACK_FIFO="$ack_fifo" \
      node "$helper_dir/endpoint-probe.js" --endpoint "$name" --model "$model" ${strict:+--strict-model} >"$probe_out" 2>/dev/null < /dev/null &
    probe_pid=$!
    while kill -0 "$probe_pid" 2>/dev/null; do
      if IFS= read -r -t 0.05 -u "$note_fd" _; then noted=1; break; fi
    done
    if [ -z "$noted" ] && IFS= read -r -t 0.05 -u "$note_fd" _; then noted=1; fi
    if [ -n "$noted" ]; then
      note_first_gateway_request
      printf 'ok\n' > "$ack_fifo"
    fi
    wait "$probe_pid" || true
    PROBE_JSON="$(cat "$probe_out" 2>/dev/null || true)"
    exec {note_fd}>&-
    rm -f "$note_fifo" "$ack_fifo" "$probe_out"
  else
    PROBE_JSON="$(PROBE_LANE="${LOCAL_LANE:-}" node "$helper_dir/endpoint-probe.js" --endpoint "$name" --model "$model" ${strict:+--strict-model} 2>/dev/null < /dev/null)" || PROBE_JSON=""
  fi
  [ -n "$PROBE_JSON" ] || return 0
  local parsed
  parsed="$(node -e '
let j; try { j = JSON.parse(process.argv[1]); } catch { process.exit(0); }
const f = (v) => (v === null || v === undefined ? "" : String(v)).replace(/[|\n]/g, " ");
process.stdout.write([j.decision, j.class, j.status, j.ms, j.reason].map(f).join("|"));
' "$PROBE_JSON" 2>/dev/null)" || parsed=""
  IFS='|' read -r PROBE_DECISION PROBE_CLASS PROBE_STATUS PROBE_MS PROBE_REASON <<< "$parsed"
  # The served id travels unaltered, outside the delimiter-sanitized fields; an id with whitespace or a
  # control character is not usable as an argv model and is dropped (the run keeps its own model).
  PROBE_SERVED_MODEL="$(node -e '
let j; try { j = JSON.parse(process.argv[1]); } catch { process.exit(0); }
const m = j.served_model;
if (typeof m === "string" && /^[\x21-\x7e]{1,200}$/.test(m)) process.stdout.write(m);
' "$PROBE_JSON" 2>/dev/null)" || PROBE_SERVED_MODEL=""
  return 0
}
