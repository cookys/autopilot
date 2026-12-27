#!/usr/bin/env bash
# local_busy_fallback: a mixed candidate detail must not reach the cloud step without the opt-in.
. "$(dirname "$0")/lib.sh"
CALLS="$TEST_TMP/cloud.calls"
FAILS=0

# reach <dispatch-hetero.sh> <allow 0|1> <detail>: prints how often the cloud-candidate step ran.
reach() {
  : > "$CALLS"
  local fn; fn="$(sed -n '/^local_busy_fallback() {/,/^}/p' "$1")"
  (
    record_task_fail_line() { :; }
    _fb_cloud_candidates() { echo x >> "$CALLS"; exit 7; }
    ALLOW_CLOUD_FALLBACK="$2"; PACE_ROLE=""; MODEL=m; LOCAL_FALLBACK_JSON=null
    eval "$fn"
    local_busy_fallback no_free_slot "$3"
  ) >/dev/null 2>&1 || true
  grep -c . "$CALLS"
}

# check <want> <allow> <detail>
check() {
  local f got
  for f in "$REPO_ROOT/scripts/dispatch-hetero.sh" "$REPO_ROOT/platforms/codex/plugin/scripts/dispatch-hetero.sh"; do
    got="$(reach "$f" "$2" "$3")"
    [ "$got" = "$1" ] || { echo "FAIL ${f#"$REPO_ROOT"/} allow=$2 detail=$3 cloud=$got want=$1"; FAILS=$((FAILS + 1)); }
  done
}

# lease_detail <ready true|false>: the detail the real lease code emits for a dead loopback port.
lease_detail() {
  local f="$REPO_ROOT/scripts/lib/local-impl-slot.js"
  env -i PATH="$PATH" HOME="$TEST_TMP" timeout 30 node -e '
    require(process.argv[1]).acquireLocalLease({ env: { FAKE_TOK: "x", AUTOPILOT_FLEET_TASK: "01MATJ43WB3VY3Y6DWP65MJ5AX" }, cfg: {},
      endpoint: { ready: process.argv[2] === "true", baseUrl: "http://127.0.0.1:9", tokenEnv: "FAKE_TOK" }, family: "qwen" })
      .then((r) => process.stdout.write(r.detail));' "$f" "$1"
}
DEAD="$(lease_detail true)"
NOCFG="$(lease_detail false)"
assert_eq "lease_query_failed:unreachable" "$DEAD" "a configured dead endpoint reports unreachable"
assert_eq "lease_query_failed:unconfigured" "$NOCFG" "an unconfigured endpoint reports unconfigured"

# 1. single endpoint, configured, unreachable
check 0 0 "$DEAD"
# 2. one unconfigured, the other unreachable
check 0 0 "glm=$NOCFG;qwen=$DEAD"
check 0 0 "glm=$NOCFG;qwen=ECONNREFUSED"
check 0 0 "health_probe_failed:gpu1=unreachable;qwen=$NOCFG"
check 0 0 "glm=$NOCFG;qwen=lease_query_failed:http_500"
# 3. no local endpoint configured at all: same as before (cloud step reached)
check 1 0 "$NOCFG"
check 1 0 'endpoint_not_ready'
check 1 0 "glm=$NOCFG;qwen=$NOCFG"
# busy is not unreachable
check 1 0 "glm=$NOCFG;qwen=lease_429"
check 1 0 "glm=$NOCFG;qwen=lease_409"
check 0 0 "glm=lease_429;qwen=$DEAD"
# opt-in still works
check 1 1 "$DEAD"

[ "$FAILS" = 0 ] || exit 1
echo PASS
