#!/usr/bin/env bash
# refill-sweep gateway config fallback (Fleet-Task 01MB2J12PGNQP54WCWZ2KVM6CS):
# with neither AUTOPILOT_LOCAL_SLOTS_CMD nor AUTOPILOT_LOCAL_SLOTS_URL set,
# sweep_gateway_free must read local_slots_url from the config file (the module's
# readConfig/slotsUrl path) instead of returning rc=1. Negative control: no env
# seam and no config url -> rc=1, and sweep_notify_pm_slots_unreadable sends one
# `fleet send :pm` line naming the seat and slots_unreadable.
. "$(dirname "$0")/../../hooks/tests/lib.sh"
SCRIPT="$REPO_ROOT/scripts/refill-sweep.sh"
export HOME="$TEST_TMP/home" AUTOPILOT_HOME="$TEST_TMP/home" AUTOPILOT_STATE_DIR="$TEST_TMP/home/state" TMPDIR="$TEST_TMP"
mkdir -p "$HOME" "$AUTOPILOT_STATE_DIR"
unset AUTOPILOT_LOCAL_SLOTS_CMD AUTOPILOT_LOCAL_SLOTS_URL AUTOPILOT_REFILL_PER_SEAT
export SELF_DIR="$REPO_ROOT/scripts"
# Extract only the two functions under test (no main body runs).
python3 -I - "$SCRIPT" "$TEST_TMP/funcs.sh" <<'PYEOF'
import pathlib, sys
s = pathlib.Path(sys.argv[1]).read_text().splitlines(True)
out = []
for name in ("sweep_gateway_free", "sweep_notify_pm_slots_unreadable"):
    i = next(j for j, l in enumerate(s) if l.startswith(name + "() {"))
    k = i + 1
    while not s[k].startswith("}"):
        k += 1
    out.extend(s[i:k+1])
pathlib.Path(sys.argv[2]).write_text("".join(out))
PYEOF
assert_contains "$(cat "$TEST_TMP/funcs.sh")" 'readConfig' 'extracted sweep_gateway_free uses readConfig'
. "$TEST_TMP/funcs.sh"
# Fake gateway: GET /v1/local/slots -> {"free":3,"draining":false}
cat > "$TEST_TMP/gateway.js" <<'GW'
require('http').createServer((req, res) => {
  if (req.url === '/v1/local/slots') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"free":3,"draining":false}'); }
  else { res.writeHead(404); res.end('{}'); }
}).listen(Number(process.argv[2]), '127.0.0.1');
GW
GW_PORT=$((19000 + $$ % 900))
node "$TEST_TMP/gateway.js" "$GW_PORT" &
GW_PID=$!
trap 'kill $GW_PID 2>/dev/null || true' EXIT
for _ in 1 2 3 4 5 6 7 8 9 10; do curl -sf "http://127.0.0.1:$GW_PORT/v1/local/slots" >/dev/null 2>&1 && break; sleep 0.2; done
export AUTOPILOT_CONFIG_FILE="$HOME/config.json"
printf '{"local_slots_url":"http://127.0.0.1:%s/v1/local/slots"}\n' "$GW_PORT" > "$AUTOPILOT_CONFIG_FILE"
out="$(sweep_gateway_free)"; rc=$?
assert_eq "$rc" "0" 'config local_slots_url (no env seam): rc 0'
assert_eq "$out" "3" 'config local_slots_url (no env seam): free count from gateway'
# Negative control: config without local_slots_url and no env seam -> rc 1.
printf '{}\n' > "$AUTOPILOT_CONFIG_FILE"
out="$(sweep_gateway_free)"; rc=$?
assert_eq "$rc" "1" 'no env seam, no config url: rc 1 (slots_unreadable)'
assert_eq "$out" "" 'no env seam, no config url: no free count printed'
# Notify: stub fleet records the send. One send per reason (rc) per hour across all seats;
# --dry-run never sends; a failed send leaves no stamp, so the next call retries.
cat > "$TEST_TMP/fleet" <<'FLEET'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "${GW_SENDS:?}/fleet-sends"
exit "$(cat "$GW_SENDS/fleet-rc")"
FLEET
chmod +x "$TEST_TMP/fleet"
export GW_SENDS="$TEST_TMP"
FLEET="$TEST_TMP/fleet" state_dir="$AUTOPILOT_STATE_DIR" DRY_RUN=1
: > "$TEST_TMP/fleet-sends"; echo 0 > "$TEST_TMP/fleet-rc"
sends() { wc -l < "$TEST_TMP/fleet-sends" | tr -d ' '; }
sweep_notify_pm_slots_unreadable "ns/box/alpha" 1
assert_eq "$(sends)" "0" 'dry-run: no send'
DRY_RUN=0
echo 1 > "$TEST_TMP/fleet-rc"
sweep_notify_pm_slots_unreadable "ns/box/alpha" 1
assert_eq "$?" "0" 'failed send: never changes the sweep outcome'
echo 0 > "$TEST_TMP/fleet-rc"
sweep_notify_pm_slots_unreadable "ns/box/alpha" 1
assert_eq "$(sends)" "2" 'failed send is retried by the next call (and dry-run left no stamp)'
assert_contains "$(cat "$TEST_TMP/fleet-sends")" 'send :pm' 'notify sends to :pm'
assert_contains "$(cat "$TEST_TMP/fleet-sends")" 'slots_unreadable seat=ns/box/alpha' 'notify names seat and slots_unreadable'
sweep_notify_pm_slots_unreadable "ns/box/alpha" 1
sweep_notify_pm_slots_unreadable "ns/box/beta" 1
assert_eq "$(sends)" "2" 'same reason within the hour: silent for the same and for another seat'
sweep_notify_pm_slots_unreadable "ns/box/alpha" 2
assert_eq "$(sends)" "3" 'a different reason is sent'
touch -d '61 minutes ago' "$state_dir"/refill-slots-unreadable-rc1.notified
sweep_notify_pm_slots_unreadable "ns/box/beta" 1
assert_eq "$(sends)" "4" 'same reason after an hour: sent again'
: > "$TEST_TMP/blocker"; state_dir="$TEST_TMP/blocker/state"
sweep_notify_pm_slots_unreadable "ns/box/alpha" 1
assert_eq "$?" "0" 'stamp cannot be written: the sweep outcome is unchanged'
assert_eq "$(sends)" "4" 'stamp cannot be written: no send'
finalize_test
