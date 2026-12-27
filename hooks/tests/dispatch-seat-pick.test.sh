#!/usr/bin/env bash
# Fleet-Task 01MAEC9WN3ZTB4RSVJZH0F7F47: one seat pick feeds the recorded manifest seat/
# seat_source and the gateway x-lane; AUTOPILOT_LANE is never a seat, only the brief Lane.
. "$(dirname "$0")/lib.sh"
TEST_NAME="dispatch-seat-pick"
eq() { assert_eq "$2" "$1" "$3"; }
# Nothing from the host's endpoints, seat names, lane or home may reach the resolver.
for __v in $(compgen -e | grep -E '^(AUTOPILOT_ENDPOINT_|AUTOPILOT_LOCAL_|AUTOPILOT_LANE$|AUTOPILOT_FLEET_ADDRESS$|FLEET_ADDRESS$|FLEET_MEMBER$|FLEET_SEAT$|FLEET_BIN$|AUTOPILOT_FLEET_BIN$)' || true); do unset "$__v"; done; unset __v
unset FLEET_ADDRESS AUTOPILOT_FLEET_ADDRESS FLEET_MEMBER FLEET_SEAT AUTOPILOT_LANE
export HOME="$TEST_TMP/home" XDG_CONFIG_HOME="$TEST_TMP/xdg-config" XDG_STATE_HOME="$TEST_TMP/xdg-state" XDG_CACHE_HOME="$TEST_TMP/xdg-cache"
mkdir -p "$HOME" "$XDG_CONFIG_HOME" "$XDG_STATE_HOME" "$XDG_CACHE_HOME"
export AUTOPILOT_HOME="$HOME/.autopilot" AUTOPILOT_ENDPOINTS_ENV="$TEST_TMP/no-endpoints.env"
unset CLAUDE_CONFIG_DIR 2>/dev/null || true

LIB="$REPO_ROOT/scripts/lib/dispatch-lane.sh"
LOCAL_LANE_LIB="$REPO_ROOT/scripts/lib/local-lane.sh"
NONE="$TEST_TMP/no-lane.txt"; printf 'create ok.txt\n' > "$NONE"
LANED="$TEST_TMP/laned.txt"; printf 'Engine: sonnet | Lane: brief-lane | Size: S\n\ncreate ok.txt\n' > "$LANED"

# (2) AUTOPILOT_LANE never becomes the seat: no seat vars + env lane + no brief Lane -> null.
eq "null" "$(unset FLEET_ADDRESS AUTOPILOT_FLEET_ADDRESS FLEET_MEMBER FLEET_SEAT; AUTOPILOT_LANE=envlane; . "$LIB"; dispatch_seat_json "$NONE")" "seat: no seat vars, AUTOPILOT_LANE set, brief has no Lane -> null"
eq "null" "$(unset FLEET_ADDRESS AUTOPILOT_FLEET_ADDRESS FLEET_MEMBER FLEET_SEAT; AUTOPILOT_LANE=envlane; . "$LIB"; dispatch_seat_source "$NONE")" "seat_source: no seat vars, AUTOPILOT_LANE set, brief has no Lane -> null"
# An invalid AUTOPILOT_LANE must not block a valid brief Lane line.
eq '"brief-lane"' "$(unset FLEET_ADDRESS AUTOPILOT_FLEET_ADDRESS FLEET_MEMBER FLEET_SEAT; AUTOPILOT_LANE='Bad Env'; . "$LIB"; dispatch_seat_json "$LANED")" "seat: invalid AUTOPILOT_LANE still reads the brief Lane"
eq '"brief"' "$(unset FLEET_ADDRESS AUTOPILOT_FLEET_ADDRESS FLEET_MEMBER FLEET_SEAT; AUTOPILOT_LANE='Bad Env'; . "$LIB"; dispatch_seat_source "$LANED")" "seat_source: invalid AUTOPILOT_LANE still names brief"

# (1) FLEET_ADDRESS cleans to empty and falls through to FLEET_MEMBER; the recorded seat
# equals the x-lane the fake gateway receives.
SEEN="$TEST_TMP/xlane.seen"; PORT_FILE="$TEST_TMP/gw.port"
node - "$PORT_FILE" "$SEEN" <<'EOF_GW' >/dev/null 2>&1 &
const http = require('http'), fs = require('fs');
const [portFile, seen] = process.argv.slice(2);
const s = http.createServer((req, res) => {
  fs.writeFileSync(seen, String(req.headers['x-lane'] || ''));
  req.resume();
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end('{}');
});
s.listen(0, '127.0.0.1', () => fs.writeFileSync(portFile, String(s.address().port)));
EOF_GW
GW_PID=$!
cleanup_seat() { kill "$GW_PID" 2>/dev/null || true; wait "$GW_PID" 2>/dev/null || true; cleanup_test_tmp; }
trap cleanup_seat EXIT
for _i in $(seq 1 100); do [ -s "$PORT_FILE" ] && break; sleep 0.05; done

. "$LIB"
# _local_lane_from_seat_env lives in the shared local-lane lib, which the rail
# sources (dispatch-hetero.sh `. "$SELF_DIR/lib/local-lane.sh"`). Source the lib
# rather than scraping the function body out of the rail: the scrape silently
# yielded nothing once the function moved, and the empty x-lane read as a
# product failure. Source order matches the rail's: dispatch-lane first, so
# _dispatch_seat_pick exists before local-lane resolves through it.
. "$LOCAL_LANE_LIB"
seat_json="$(unset FLEET_ADDRESS AUTOPILOT_FLEET_ADDRESS FLEET_MEMBER FLEET_SEAT; FLEET_ADDRESS='ns/build/!!!' FLEET_MEMBER='member-seat' dispatch_seat_json "$NONE")"
seat_src="$(unset FLEET_ADDRESS AUTOPILOT_FLEET_ADDRESS FLEET_MEMBER FLEET_SEAT; FLEET_ADDRESS='ns/build/!!!' FLEET_MEMBER='member-seat' dispatch_seat_source "$NONE")"
x_lane="$(unset FLEET_ADDRESS AUTOPILOT_FLEET_ADDRESS FLEET_MEMBER FLEET_SEAT; FLEET_ADDRESS='ns/build/!!!' FLEET_MEMBER='member-seat' _local_lane_from_seat_env)"
eq '"member-seat"' "$seat_json" "seat: FLEET_ADDRESS cleans empty -> FLEET_MEMBER recorded"
eq '"FLEET_MEMBER"' "$seat_src" "seat_source: FLEET_MEMBER named"
eq "member-seat" "$x_lane" "x-lane: shared pick derives FLEET_MEMBER too"
node -e 'const http=require("http");const [port,x]=process.argv.slice(1);const req=http.request({host:"127.0.0.1",port,path:"/",headers:{"x-lane":x}},res=>{res.resume();res.on("end",()=>process.exit(0));});req.on("error",()=>process.exit(1));req.end();' "$(cat "$PORT_FILE")" "$x_lane"
for _i in $(seq 1 100); do [ -f "$SEEN" ] && break; sleep 0.05; done
eq "$seat_json" "\"$(cat "$SEEN")\"" "seat: recorded seat equals the x-lane the fake gateway received"
finalize_test
