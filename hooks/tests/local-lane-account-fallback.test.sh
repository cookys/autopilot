#!/usr/bin/env bash
# local-lane-account-fallback.test.sh — with no seat named anywhere, the x-lane is
# the ACCOUNT name (id -un), never the fixed string "autopilot" that booked other
# accounts' gateway usage under one seat (Fleet-Task 01MAMFMJ6FAQAPX0EK9VZ8AKZS).
#   green  : no AUTOPILOT_LANE / brief Lane line / seat env / whoami member
#            -> LOCAL_LANE is the account name.
#   green  : FLEET_MEMBER (or AUTOPILOT_LANE) explicitly set -> unchanged.
#   red    : an account name outside [A-Za-z0-9._-] (or empty, "." , "..") is
#            refused with one line — never sent under a borrowed lane.
# Pure unit: sources scripts/lib/dispatch-lane.sh + scripts/lib/local-lane.sh with
# a stub fleet binary; no dispatch, no gateway, no real seat identity.
. "$(dirname "$0")/lib.sh"

REPO_LIB="$REPO_ROOT/scripts/lib"
die_precondition() { printf 'REFUSED: %s\n' "$1"; exit 2; }
# shellcheck source=../tests/lib.sh sourced above
. "$REPO_LIB/dispatch-lane.sh"
. "$REPO_LIB/local-lane.sh"

# A fleet stub that answers nothing useful: whoami exits 1, so the whoami branch
# of _local_lane_from_seat stays empty and the account fallback decides.
NO_FLEET="$TEST_TMP/no-fleet"
mkdir -p "$NO_FLEET"
printf '#!/bin/sh\nexit 1\n' > "$NO_FLEET/fleet"
chmod +x "$NO_FLEET/fleet"

resolve_with() { # resolve_with <env-assignments...> -> LOCAL_LANE, or REFUSED when the lane check refuses
  eval "$*"
  local out=""
  # die_precondition exits the subshell, so the refusal is detected via the
  # command substitution's status, not via a follow-up branch.
  if out="$(resolve_local_lane 2>/dev/null && printf '%s' "$LOCAL_LANE")"; then
    printf '%s' "$out"
  else
    printf 'REFUSED'
  fi
}

unset AUTOPILOT_LANE FLEET_ADDRESS AUTOPILOT_FLEET_ADDRESS FLEET_MEMBER FLEET_SEAT 2>/dev/null || true
unset PROMPT_FILE CLAUDE_CODE_SESSION_ID AUTOPILOT_SESSION_ID 2>/dev/null || true

# 1. No lane source at all: the account name, not "autopilot". The neq check
#    applies only when the account is not itself named "autopilot": for that
#    account the fallback IS the account name, so asserting != "autopilot"
#    would red the suite against a correct result.
OUT="$(PATH="$NO_FLEET:$PATH" resolve_with 'true')"
assert_eq "$OUT" "$(id -un)" "no lane source: LOCAL_LANE is the account name (id -un)"
if [ "$(id -un)" != "autopilot" ]; then
  assert_neq "$OUT" "autopilot" "no lane source: LOCAL_LANE is not the fixed string autopilot"
fi

# 2. FLEET_MEMBER set: the explicit seat wins, behaviour unchanged.
OUT="$(PATH="$NO_FLEET:$PATH" resolve_with 'FLEET_MEMBER=seat-nine')"
assert_eq "$OUT" "seat-nine" "FLEET_MEMBER set: the named seat is used unchanged"

# 3. AUTOPILOT_LANE set: wins as before.
OUT="$(PATH="$NO_FLEET:$PATH" resolve_with 'AUTOPILOT_LANE=env-lane')"
assert_eq "$OUT" "env-lane" "AUTOPILOT_LANE set: unchanged"

# 4. The account name must pass the same lane check: a name outside
#    [A-Za-z0-9._-] is refused (one line, no dispatch), not renamed.
stub_id() { eval "$1"; }
OUT="$(
  stub_id 'id() { case "$1" in -un) printf "bad/name!";; *) printf "7";; esac; }'
  PATH="$NO_FLEET:$PATH"
  resolve_with 'true'
)"
assert_eq "$OUT" "REFUSED" "account name outside the lane charset: refused, not sent"

OUT="$(
  stub_id 'id() { case "$1" in -un) printf "";; *) printf "7";; esac; }'
  PATH="$NO_FLEET:$PATH"
  resolve_with 'true'
)"
assert_eq "$OUT" "REFUSED" "empty account name: refused, not sent"

OUT="$(
  stub_id 'id() { case "$1" in -un) printf "acct.name-1";; *) printf "7";; esac; }'
  PATH="$NO_FLEET:$PATH"
  resolve_with 'true'
)"
assert_eq "$OUT" "acct.name-1" "a valid account name passes the same check and is sent"

# 5. A set-but-empty AUTOPILOT_LANE is still refused (unchanged behaviour).
OUT="$(PATH="$NO_FLEET:$PATH" resolve_with 'AUTOPILOT_LANE=')"
assert_eq "$OUT" "REFUSED" "set-but-empty AUTOPILOT_LANE: still refused"

finalize_test
