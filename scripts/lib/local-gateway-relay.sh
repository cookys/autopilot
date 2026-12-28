# local-gateway-relay.sh — per-dispatch loopback relay lifecycle for the rails that do not
# already own one (dispatch-review.sh, dispatch-author.sh).
#
# The cc-shim child reaches the gateway from inside a subprocess, so the gateway response header
# x-backend cannot be observed from outside it. lib/no-redirect-relay.js is the one place that
# can: it forwards every request and, with --backend-file, records which backend answered.
# This lib starts that relay for a single dispatch, points the child at it, and reads the verdict
# back through lib/gateway-backend.js.
#
#   local_gateway_relay_start <upstream_url>   # sets LGW_RELAY_URL; 0 on success
#   local_gateway_relay_stop
#   local_gateway_backend_verdict              # sets LGW_BACKEND_JSON / LGW_X_BACKEND / LGW_BACKEND_VALID
#
# Keys and authorization headers are never written by the relay and never read here; only the
# x-backend value is recorded. Callers that only record (the implementer rails) ignore the
# verdict; the review rail refuses `reviewed` when it is false.

LGW_RELAY_PID=""
LGW_RELAY_URL=""
LGW_RELAY_STATE_FILE=""
LGW_RELAY_BACKEND_FILE=""
LGW_RELAY_READY_FILE=""
LGW_BACKEND_JSON=""
LGW_X_BACKEND=""
LGW_BACKEND_VALID=""
LGW_GATE_REASON=""

local_gateway_relay_self_dir() {
  printf '%s' "${SELF_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
}

# local_gateway_relay_rm_tmp <file>... — remove whatever the relay allocated that is not empty.
# Every removal in this lib goes through here so a failed mktemp or a half-started relay cannot
# leave a dispatch-gw-relay-* file behind. `if` rather than `[ -n ] &&`: this lib is sourced into
# caller shells that may run under set -e, and an empty argument must not abort them.
local_gateway_relay_rm_tmp() {
  local f
  for f in "$@"; do
    if [ -n "$f" ]; then rm -f -- "$f" 2>/dev/null || true; fi
  done
  return 0
}

local_gateway_relay_stop() {
  local pid="${LGW_RELAY_PID:-}"
  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
    kill -TERM "$pid" 2>/dev/null || true
    local i
    for i in 1 2 3 4 5 6 7 8 9 10; do
      kill -0 "$pid" 2>/dev/null || break
      sleep 0.1
    done
    kill -0 "$pid" 2>/dev/null && kill -KILL "$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
  fi
  LGW_RELAY_PID=""
  LGW_RELAY_URL=""
  # The backend record is deliberately NOT removed here: both rails call stop and then
  # local_gateway_backend_verdict, and verdict is the only reader that may consume it. State and
  # ready have no reader left once the relay is down, so they go now.
  local_gateway_relay_rm_tmp "${LGW_RELAY_STATE_FILE:-}" "${LGW_RELAY_READY_FILE:-}"
  LGW_RELAY_STATE_FILE=""
  LGW_RELAY_READY_FILE=""
}

# local_gateway_relay_start <upstream_url>
# Returns 0 and sets LGW_RELAY_URL to the loopback base URL the child must use. The original
# endpoint URL stays in every record and manifest field — only the child env gets the relay.
local_gateway_relay_start() {
  local upstream="${1:-}"
  [ -n "$upstream" ] || return 1
  local self_dir relay_js
  self_dir="$(local_gateway_relay_self_dir)"
  relay_js="$self_dir/lib/no-redirect-relay.js"
  [ -r "$relay_js" ] || return 1
  local state_file backend_file
  state_file="$(mktemp -t dispatch-gw-relay-state-XXXXXX 2>/dev/null)" || return 1
  backend_file="$(mktemp -t dispatch-gw-relay-backend-XXXXXX 2>/dev/null)" || { rm -f -- "$state_file"; return 1; }
  chmod 600 "$state_file" "$backend_file" 2>/dev/null || true
  LGW_RELAY_STATE_FILE="$state_file"
  LGW_RELAY_BACKEND_FILE="$backend_file"
  LGW_RELAY_READY_FILE="$(mktemp -t dispatch-gw-relay-ready-XXXXXX 2>/dev/null)" || { local_gateway_relay_stop; return 1; }
  AUTOPILOT_NO_REDIRECT_UPSTREAM_URL="$upstream" \
    node "$relay_js" --state "$state_file" --backend-file "$backend_file" > "$LGW_RELAY_READY_FILE" 2>/dev/null &
  LGW_RELAY_PID=$!
  local i url=""
  for i in $(seq 1 50); do
    if [ -s "$LGW_RELAY_READY_FILE" ]; then
      IFS= read -r url < "$LGW_RELAY_READY_FILE" || url=""
      break
    fi
    kill -0 "$LGW_RELAY_PID" 2>/dev/null || break
    sleep 0.1
  done
  rm -f -- "$LGW_RELAY_READY_FILE" 2>/dev/null || true
  LGW_RELAY_READY_FILE=""
  if [[ ! "$url" =~ ^http://127\.0\.0\.1:[0-9]+$ ]]; then
    # A start that never announced could not have served a request, so the record is worthless:
    # drop all three here instead of leaning on the caller's verdict to clean up a failure. The
    # verdict still reports x_backend_missing (an empty record and no record read the same), so
    # the review rail refuses exactly as before.
    local_gateway_relay_rm_tmp "${LGW_RELAY_BACKEND_FILE:-}"
    LGW_RELAY_BACKEND_FILE=""
    local_gateway_relay_stop
    return 1
  fi
  LGW_RELAY_URL="$url"
  return 0
}

# local_gateway_review_gate_reason
# Prints the refusal reason when the ANSWERING backend disqualifies a review, and nothing when
# the review may stand. This is the review rail's gate: a stand-in, or a local-gateway dispatch
# whose x-backend header was never obtained, means the result is not a valid review of the engine
# that was asked for. The implementer rails read the record but never call this.
# Expects LGW_RELAY_BACKEND_FILE to name the relay's record (empty => nothing observed).
local_gateway_review_gate_reason() {
  local file="${LGW_RELAY_BACKEND_FILE:-}"
  local self_dir json reason
  self_dir="$(local_gateway_relay_self_dir)"
  # Nothing was recorded: either the relay never ran (a non-local-gateway dispatch — the gate
  # does not apply) or the record is gone. Only a dispatch that DID go through a local gateway
  # reaches here with an empty record, and that is exactly the unknown-backend case.
  if [ -z "$file" ]; then
    printf '%s' "${LGW_GATE_REASON:-}"
    return 0
  fi
  json="$(node "$self_dir/lib/gateway-backend.js" decide --file "$file" 2>/dev/null)" || json=""
  [ -n "$json" ] || { printf '%s' 'x_backend_unreadable'; return 0; }
  reason="$(printf '%s' "$json" | node -e '
let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{
  let j; try { j = JSON.parse(s); } catch { process.stdout.write("x_backend_unreadable"); return; }
  process.stdout.write(j && j.valid ? "" : String((j && j.reason) || "x_backend_missing"));
});' 2>/dev/null)" || reason="x_backend_unreadable"
  printf '%s' "$reason"
}

# local_gateway_backend_verdict — read the record and set LGW_BACKEND_JSON / LGW_X_BACKEND /
# LGW_BACKEND_VALID / LGW_BACKEND_FAMILY. Always succeeds: an absent record is a verdict (unknown
# backend), not an error, so a caller that never started the relay still gets a well-formed empty
# result. LGW_BACKEND_FAMILY is the family of the backend that ACTUALLY answered — a review rail
# needs it to judge family exclusivity against the implementer, so it must not be dropped here.
local_gateway_backend_verdict() {
  local self_dir js="${LGW_RELAY_BACKEND_FILE:-}"
  self_dir="$(local_gateway_relay_self_dir)"
  js="$self_dir/lib/gateway-backend.js"
  LGW_BACKEND_JSON=""
  LGW_X_BACKEND=""
  LGW_BACKEND_VALID=""
  LGW_BACKEND_FAMILY=""
  [ -n "$js" ] && [ -r "$js" ] || return 0
  if [ -z "$LGW_RELAY_BACKEND_FILE" ]; then
    LGW_BACKEND_JSON='{"xBackend":null,"valid":false,"reason":"x_backend_missing","family":"unknown","values":[],"missing":0}'
    LGW_X_BACKEND=""
    LGW_BACKEND_VALID="false"
    LGW_BACKEND_FAMILY="unknown"
    LGW_GATE_REASON="x_backend_missing"
    return 0
  fi
  LGW_BACKEND_JSON="$(node "$js" decide --file "$LGW_RELAY_BACKEND_FILE" 2>/dev/null)" || LGW_BACKEND_JSON=""
  if [ -z "$LGW_BACKEND_JSON" ]; then
    LGW_BACKEND_JSON='{"xBackend":null,"valid":false,"reason":"x_backend_unreadable","family":"unknown","values":[],"missing":0}'
  fi
  LGW_X_BACKEND="$(printf '%s' "$LGW_BACKEND_JSON" | node -e '
let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);process.stdout.write(j&&j.xBackend?String(j.xBackend):"")}catch{}});' 2>/dev/null)" || LGW_X_BACKEND=""
  LGW_BACKEND_VALID="$(printf '%s' "$LGW_BACKEND_JSON" | node -e '
let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);process.stdout.write(j&&j.valid?"true":"false")}catch{process.stdout.write("false")}});' 2>/dev/null)" || LGW_BACKEND_VALID="false"
  [ -n "$LGW_BACKEND_VALID" ] || LGW_BACKEND_VALID="false"
  # The family of the backend that actually answered, so a review rail can compare it with the
  # implementer's family. Empty means the reader produced no family at all.
  LGW_BACKEND_FAMILY="$(printf '%s' "$LGW_BACKEND_JSON" | node -e '
let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);process.stdout.write(j&&j.family?String(j.family):"")}catch{}});' 2>/dev/null)" || LGW_BACKEND_FAMILY=""
  # The reason names the answering backend, so a refusal says WHICH backend stood in.
  LGW_GATE_REASON="$(printf '%s' "$LGW_BACKEND_JSON" | node -e '
let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);process.stdout.write(j&&j.valid?"":String((j&&j.reason)||"x_backend_missing"))}catch{process.stdout.write("x_backend_unreadable")}});' 2>/dev/null)" || LGW_GATE_REASON="x_backend_unreadable"
  # The record file is per-dispatch and holds nothing but backend ids; drop it once read.
  rm -f -- "$LGW_RELAY_BACKEND_FILE" 2>/dev/null || true
  LGW_RELAY_BACKEND_FILE=""
  return 0
}