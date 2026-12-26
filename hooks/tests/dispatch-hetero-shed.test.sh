# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# Mechanical unpinned work on a listed seat routes to the shed target and reports its run id.
. "$(dirname "$0")/lib.sh"
install_cli_sentinels
# 517d70c68: every dispatch needs an open Fleet-Task (the precondition fails first as precondition_failed otherwise).
# Give the suite one through a stub fleet, never the real fleet.
SH_FLEET="$TEST_TMP/sh-fleet-open"
cat > "$SH_FLEET" <<'EOF_SH_FLEET'
#!/bin/sh
if [ "${1:-}" = "feed" ] && [ "${2:-}" = "show" ]; then exit 1; fi
echo '{"status":"open"}'
EOF_SH_FLEET
chmod +x "$SH_FLEET"
export FLEET_BIN="$SH_FLEET" AUTOPILOT_FLEET_TASK=01M8F07G74HH0N19TG1BPQPE59
TEST_NAME="dispatch-hetero-shed"
SCRIPT="${DISPATCH_HETERO_SCRIPT:-$REPO_ROOT/scripts/dispatch-hetero.sh}"
SBX="$TEST_TMP/repo"
mkdir -p "$SBX" "$TEST_TMP/bin" "$TEST_TMP/runs" "$TEST_TMP/session-mode"
git -C "$SBX" init -q -b develop
git -C "$SBX" config user.email t@t
git -C "$SBX" config user.name t
git -C "$SBX" commit -q --allow-empty -m base
PROMPT="$TEST_TMP/prompt.txt"
printf 'Work-Class: 文件\nTask-Shape: from-scratch\nPlease make a tiny change.\n' > "$PROMPT"
NOW="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
cat > "$TEST_TMP/burn-more.json" <<EOF_JSON
{"schema":"capacity.burn_more/1","run_id":"bm-hook-fixture","generated_at":"$NOW","shed":{"pools":[{"pool":"fixture-pool","seats":["capacity--claude"]}],"rules":{"mechanical_classes":["文件"],"targets_in_order":["codex"],"keep_on_origin":[],"prefer":"from scratch"}}}
EOF_JSON
cat > "$TEST_TMP/bin/codex" <<'EOF_CODEX'
#!/usr/bin/env bash
case "$*" in
  *"exec --help"*) printf -- '--dangerously-bypass-approvals-and-sandbox\n--dangerously-bypass-hook-trust\n'; exit 0 ;;
  *"--version"*) echo 'codex-cli 9.9.9 (test stub)'; exit 0 ;;
esac
printf 'shed fixture\n' > shed-result.txt
git add shed-result.txt
git -c user.email=t@t -c user.name=t commit -q -m 'stub change'
EOF_CODEX
chmod +x "$TEST_TMP/bin/codex"
export AUTOPILOT_SHED_ROUTE=1 AUTOPILOT_ALLOW_CLOUD_FALLBACK=1 AUTOPILOT_BURN_MORE="$TEST_TMP/burn-more.json"
export AUTOPILOT_FLEET_ADDRESS='ns/host/capacity--claude@fixture'
export AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs" AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/session-mode"
export AUTOPILOT_STRIKE_WRITER=off ENGINE_CAPABILITY_DIR="$TEST_TMP/capabilities"
export DISPATCH_DETACH=0 AUTOPILOT_SETTLE_MS=0 DISPATCH_QUIET=1
# This host blocks user namespaces, so the non-Claude home deny bwrap probe fails closed
# before any worktree (same override as dispatch-hetero-local-busy-minimax.test.sh): the
# suite asserts shed routing, not the deny sandbox.
export AUTOPILOT_NONCLAUDE_HOME_DENY=0
mkdir -p "$ENGINE_CAPABILITY_DIR"
# The codex cases run through dispatch-hetero's pre-start login-copy gate
# (scripts/lib/login-copy.js), which reads the expiry from the access_token JWT
# `exp` and refuses an unreadable one. Built at runtime; never a hardcoded token.
mkdir -p "$TEST_TMP/codex-home"
node -e '
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const exp = Math.floor(Date.now() / 1000) + 3 * 86400;
  const jwt = `${b64({alg:"none",typ:"JWT"})}.${b64({exp})}.FAKE-SIGNATURE-NOT-REAL`;
  require("fs").writeFileSync(process.argv[1], JSON.stringify({ auth_mode: "chatgpt", OPENAI_API_KEY: null,
    tokens: { access_token: jwt, refresh_token: "FAKE-REFRESH-NOT-REAL" } }) + "\n", { mode: 0o600 });
' "$TEST_TMP/codex-home/auth.json"
export CODEX_HOME="$TEST_TMP/codex-home"
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --codex-bin "$TEST_TMP/bin/codex" --branch feat/shed-test --prompt-file "$PROMPT" </dev/null 2>"$TEST_TMP/dispatch.err")"
EXIT=$?
assert_eq 0 "$EXIT" 'shed codex dispatch exits successfully'
case "$OUT" in actual_engine:*) ;; *) fail "shed opt-in first line is actual_engine: $(printf '%s' "$OUT" | head -n 1)" ;; esac
JSON="$(printf '%s\n' "$OUT" | node -e 'let s="";process.stdin.on("data",x=>s+=x).on("end",()=>{const o=s.trim().split(/\r?\n/).filter(x=>x.startsWith("{")).map(JSON.parse).pop();process.stdout.write(JSON.stringify(o||{}))})')"
node -e 'const o=JSON.parse(process.argv[1]); if(o.runner!=="codex"||!o.shed||o.shed.run_id!=="bm-hook-fixture") { console.error(JSON.stringify({runner:o.runner,shed:o.shed})); process.exit(1); }' "$JSON" || fail 'status JSON carries shed.run_id and selects codex'
MF="$(node -e 'const fs=require("fs"),p=process.argv[1]; const f=fs.readdirSync(p).find(x=>x.endsWith(".manifest.json")); process.stdout.write(f?`${p}/${f}`:"")' "$AUTOPILOT_DISPATCH_RUNS_DIR")"
assert_file_exists "$MF" 'dispatch manifest written'
node -e 'const o=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); if(o.shed?.run_id!=="bm-hook-fixture") process.exit(1)' "$MF" || fail 'manifest carries shed decision'

REAL_NODE="$(command -v node)"
cat > "$TEST_TMP/bin/node" <<'EOF_NODE'
#!/usr/bin/bash
if [[ "${SHED_TEST_GATE:-}" == reject-all && "${1:-}" == *"shed-route.js" ]]; then
  printf '%s\n' '{"shed":true,"run_id":"bm-hook-fixture","pool":"fixture-pool","target":"codex","reason":"listed_mechanical"}'
  exit 0
fi
if [[ "${1:-}" == *"shed-route.js" && -n "${SHED_TEST_TARGET:-}" ]]; then
  printf '%s\n' "$*" >> "$SHED_TEST_SHED_LOG"
  printf '{"shed":true,"run_id":"bm-hook-fixture","pool":"fixture-pool","target":"%s","reason":"listed_mechanical"}\n' "$SHED_TEST_TARGET"
  exit 0
fi
if [[ "${1:-}" == *"local-impl-slot.js" ]]; then
  printf '%s\n' "$*" >> "$SHED_TEST_SLOT_LOG"
  printf '%s\n' "${SHED_TEST_SLOT_RESULT:-{\"choose\":false,\"reason\":\"no_free_slot\",\"detail\":\"stub_no_free_slot\",\"local_lease\":{\"status\":null},\"local_slots\":{\"free\":0}}}"
  exit 0
fi
if [[ "${1:-}" == *"cn-model-dispatch-gate.js" ]]; then
  if [[ "${SHED_TEST_ALLOW_LOCAL:-}" == 1 ]]; then exit 0; fi
  case "$*" in
    *"--runner cc-shim --model qwen --endpoint qwen_local"*) exit 0 ;;
  esac
  case "${SHED_TEST_GATE:-} $*" in
    *"--runner cc-shim"*) echo 'cn_model_dispatch_barred minimax restricted_operator_private_workdir' >&2; exit 2 ;;
    *"--runner kimi"*) echo 'cn_model_dispatch_barred moonshot restricted_operator_unknown_endpoint' >&2; exit 2 ;;
    reject-all*"--runner codex"*) echo 'cn_model_dispatch_barred codex restricted_operator_unknown_endpoint' >&2; exit 2 ;;
  esac
fi
# Bake the real node path into the stub at generation time, not
# $SHED_TEST_REAL_NODE: run_worker spawns the worker under `env -i` with a
# fixed allowlist, so any caller-exported seam variable is dropped and the
# fallback exec would run with an empty target.
exec __REAL_NODE_PATH__ "$@"
EOF_NODE
# The heredoc above is quoted, so __REAL_NODE_PATH__ survives generation
# untouched; substitute $REAL_NODE now (generation time), not at stub runtime.
_real_node_esc="${REAL_NODE//\\/\\\\}"; _real_node_esc="${_real_node_esc//|/\\|}"; _real_node_esc="${_real_node_esc//&/\\&}"
sed -i "s|__REAL_NODE_PATH__|${_real_node_esc}|g" "$TEST_TMP/bin/node"
chmod +x "$TEST_TMP/bin/node"
cat > "$TEST_TMP/bin/bash" <<'EOF_BASH'
#!/usr/bin/bash
# Hardcode the real bash path, not $SHED_TEST_REAL_BASH: run_worker spawns the
# worker under `env -i` with a fixed allowlist, so any caller-exported seam
# variable is dropped and the fallback exec would run with an empty target.
case "${1:-}" in
  */resolve-endpoint.sh) exit 0 ;;
esac
exec /usr/bin/bash "$@"
EOF_BASH
chmod +x "$TEST_TMP/bin/bash"
cat > "$TEST_TMP/bin/grok" <<'EOF_GROK'
#!/usr/bin/bash
# grok_effort_clamp probes the model's live enum with a bogus --reasoning-effort
# before every run; answer it like the real CLI (exit 2, enum on stderr) so the
# clamp sees a parseable enum instead of a 127. --version mirrors the codex stub.
case "$*" in
  *"__autopilot_probe__"*) printf '%s\n' "Error: --effort/--reasoning-effort: unknown effort level '__autopilot_probe__'; use one of: xhigh, high, medium, low" >&2; exit 2 ;;
  *"--version"*) echo 'grok-cli 0.2.111 (test stub)'; exit 0 ;;
esac
printf 'normal route fixture\n' > normal-result.txt
git add normal-result.txt
git -c user.email=t@t -c user.name=t commit -q -m 'stub normal route'
EOF_GROK
chmod +x "$TEST_TMP/bin/grok"
# Deterministic effort clamp: static table only, no live probe against the stub.
export AUTOPILOT_GROK_EFFORT_PROBE=0
# The suite re-exports AUTOPILOT_FLEET_ADDRESS below for the pinned cases; every
# dispatch (including the unpinned grok fall-throughs) needs a full address to
# clear the ctl precondition, so pin it once here instead of per case.
export AUTOPILOT_FLEET_ADDRESS='ns/host/capacity--claude@fixture'
cat > "$TEST_TMP/burn-more.json" <<EOF_JSON
{"schema":"capacity.burn_more/1","run_id":"bm-hook-fixture","generated_at":"$NOW","shed":{"pools":[{"pool":"fixture-pool","seats":["capacity--claude"]}],"rules":{"mechanical_classes":["文件"],"targets_in_order":["minimax","kimi","codex"],"keep_on_origin":[],"prefer":"from scratch"}}}
EOF_JSON
rm -f "$AUTOPILOT_DISPATCH_RUNS_DIR"/*
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" SHED_TEST_GATE=reject-restricted "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --codex-bin "$TEST_TMP/bin/codex" --grok-bin "$TEST_TMP/bin/grok" --branch feat/shed-skip --prompt-file "$PROMPT" </dev/null 2>"$TEST_TMP/skip.err")"
EXIT=$?
assert_eq 0 "$EXIT" 'refused shed targets fall through to codex'
JSON="$(printf '%s\n' "$OUT" | "$REAL_NODE" -e 'let s="";process.stdin.on("data",x=>s+=x).on("end",()=>{const o=s.trim().split(/\r?\n/).filter(x=>x.startsWith("{")).map(JSON.parse).pop();process.stdout.write(JSON.stringify(o||{}))})')"
"$REAL_NODE" -e 'const o=JSON.parse(process.argv[1]),s=o.shed?.skipped_targets||[]; if(o.runner!=="codex"||s.length!==2||!s[0].reason.includes("restricted_operator_private_workdir")||!s[1].reason.includes("restricted_operator_unknown_endpoint")) process.exit(1)' "$JSON" || fail 'status records skipped targets and reasons, then selects codex'

sed -i 's/"targets_in_order":\["minimax","kimi","codex"\]/"targets_in_order":["minimax","kimi"]/' "$TEST_TMP/burn-more.json"
rm -f "$AUTOPILOT_DISPATCH_RUNS_DIR"/*
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" SHED_TEST_GATE=reject-restricted "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --grok-bin "$TEST_TMP/bin/grok" --branch feat/shed-all-refused --prompt-file "$PROMPT" </dev/null 2>"$TEST_TMP/all-refused.err")"
EXIT=$?
assert_eq 0 "$EXIT" 'all refused shed targets preserve ordinary routing'
JSON="$(printf '%s\n' "$OUT" | "$REAL_NODE" -e 'let s="";process.stdin.on("data",x=>s+=x).on("end",()=>{const o=s.trim().split(/\r?\n/).filter(x=>x.startsWith("{")).map(JSON.parse).pop();process.stdout.write(JSON.stringify(o||{}))})')"
"$REAL_NODE" -e 'const o=JSON.parse(process.argv[1]); if(o.runner!=="grok"||o.shed?.reason!=="no_eligible_target") process.exit(1)' "$JSON" || fail 'all-refused status reports normal route and no_eligible_target'
MF="$(node -e 'const fs=require("fs"),p=process.argv[1]; const f=fs.readdirSync(p).find(x=>x.endsWith(".manifest.json")); process.stdout.write(f?`${p}/${f}`:"")' "$AUTOPILOT_DISPATCH_RUNS_DIR")"
node -e 'const o=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); if(o.shed!==null) process.exit(1)' "$MF" || fail 'all-refused manifest records shed null'

sed -i 's/"targets_in_order":\["minimax","kimi"\]/"targets_in_order":["minimax","kimi","codex"]/' "$TEST_TMP/burn-more.json"
rm -f "$AUTOPILOT_DISPATCH_RUNS_DIR"/*
OUT="$(cd "$SBX" && timeout 60 env PATH="$TEST_TMP/bin:$PATH" SHED_TEST_GATE=reject-all "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --codex-bin "$TEST_TMP/bin/codex" --grok-bin "$TEST_TMP/bin/grok" --branch feat/shed-codex-refused --prompt-file "$PROMPT" </dev/null 2>"$TEST_TMP/codex-refused.err")"
EXIT=$?
assert_eq 0 "$EXIT" 'refused codex shed target terminates within 60 seconds'
JSON="$(printf '%s\n' "$OUT" | "$REAL_NODE" -e 'let s="";process.stdin.on("data",x=>s+=x).on("end",()=>{const o=s.trim().split(/\r?\n/).filter(x=>x.startsWith("{")).map(JSON.parse).pop();process.stdout.write(JSON.stringify(o||{}))})')"
"$REAL_NODE" -e 'const o=JSON.parse(process.argv[1]); if(o.runner!=="grok") process.exit(1)' "$JSON" || fail 'refused codex status falls back to normal routing'
MF="$(node -e 'const fs=require("fs"),p=process.argv[1]; const f=fs.readdirSync(p).find(x=>x.endsWith(".manifest.json")); process.stdout.write(f?`${p}/${f}`:"")' "$AUTOPILOT_DISPATCH_RUNS_DIR")"
node -e 'const o=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); if(o.shed!==null) process.exit(1)' "$MF" || fail 'refused codex manifest records shed null'
if ! node -e 'const s=require("fs").readFileSync(process.argv[1],"utf8"); if(!s.includes("shed route pre-check exceeded target limit; falling back to normal routing")) process.exit(1)' "$TEST_TMP/codex-refused.err"; then fail 'refused codex emits iteration-limit warning'; fi

rm -f "$AUTOPILOT_DISPATCH_RUNS_DIR"/*
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" AUTOPILOT_SHED_ROUTE=0 "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --grok-bin "$TEST_TMP/bin/grok" --branch feat/shed-off --prompt-file "$PROMPT" </dev/null 2>"$TEST_TMP/off.err")"
EXIT=$?
assert_eq 0 "$EXIT" 'disabled shedding preserves ordinary routing'
MF="$(node -e 'const fs=require("fs"),p=process.argv[1]; const f=fs.readdirSync(p).find(x=>x.endsWith(".manifest.json")); process.stdout.write(f?`${p}/${f}`:"" )' "$AUTOPILOT_DISPATCH_RUNS_DIR")"
node -e 'const o=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); if(o.shed!==null) process.exit(1)' "$MF" || fail 'not-applied manifest records shed null'

# Explicit pins bypass shedding and the local slot/lease path.
: > "$TEST_TMP/slot-calls"
export SHED_TEST_SLOT_LOG="$TEST_TMP/slot-calls" SHED_TEST_TARGET=codex
export SHED_TEST_SHED_LOG="$TEST_TMP/shed-calls"
export AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL='http://127.0.0.1:12345/v1' AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN='stub-endpoint-token'
export SHED_TEST_ALLOW_LOCAL=1
run_pinned_case() {
  local tag="$1"; shift
  local runs="$TEST_TMP/runs-$tag"
  mkdir -p "$runs"
  OUT="$(cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$runs" \
    "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --codex-bin "$TEST_TMP/bin/codex" --grok-bin "$TEST_TMP/bin/grok" \
    --branch "feat/$tag" --prompt-file "$PROMPT" "$@" </dev/null 2>"$TEST_TMP/$tag.err")"
  EXIT=$?
  if [ "$EXIT" -ne 0 ]; then cat "$TEST_TMP/$tag.err" >&2; printf 'dispatch output: %s\n' "$OUT" >&2; fi
  assert_eq 0 "$EXIT" "$tag dispatch succeeds"
  local json manifest
  json="$(printf '%s\n' "$OUT" | "$REAL_NODE" -e 'let s="";process.stdin.on("data",x=>s+=x).on("end",()=>{const o=s.trim().split(/\r?\n/).filter(x=>x.startsWith("{")).map(JSON.parse).pop();process.stdout.write(JSON.stringify(o||{}))})')"
  manifest="$(node -e 'const fs=require("fs"),p=process.argv[1]; const f=fs.readdirSync(p).find(x=>x.endsWith(".manifest.json")); process.stdout.write(f?`${p}/${f}`:"")' "$runs")"
  assert_file_exists "$manifest" "$tag manifest written"
  printf '%s\n%s\n' "$json" "$manifest"
}

# --model alone preserves the chosen model and cannot be rewritten to the shed codex runner.
PINNED_RESULT="$(run_pinned_case explicit-model --model grok-4.7 --pin-reason "test fixture")"
PINNED_JSON="$(printf '%s\n' "$PINNED_RESULT" | sed -n '1p')"
PINNED_MF="$(printf '%s\n' "$PINNED_RESULT" | sed -n '2p')"
"$REAL_NODE" -e 'const o=JSON.parse(process.argv[1]);if(o.runner!=="grok"||o.model!=="grok-4.7"||o.shed!==null)process.exit(1)' "$PINNED_JSON" || fail 'explicit model pins grok-4.7 and bypasses shed routing'
"$REAL_NODE" -e 'const o=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));if(o.runner!=="grok"||o.model!=="grok-4.7"||o.shed!==null)process.exit(1)' "$PINNED_MF" || fail 'explicit model manifest retains grok-4.7 runner/model'
assert_eq "" "$(cat "$TEST_TMP/slot-calls")" 'explicit model takes no local slot or lease'

# --endpoint alone is a pin; cc-shim later requires a model, but shed and local-slot routing
# must already have been bypassed before that existing precondition is reported.
: > "$TEST_TMP/slot-calls"
: > "$TEST_TMP/shed-calls"
ENDPOINT_OUT="$(cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs-explicit-endpoint" \
  "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --endpoint qwen_local --sandbox bwrap \
  --branch feat/explicit-endpoint --prompt-file "$PROMPT" </dev/null 2>"$TEST_TMP/explicit-endpoint.err")"
ENDPOINT_EXIT=$?
assert_eq 2 "$ENDPOINT_EXIT" 'endpoint-only cc-shim call reaches existing required-model precondition'
assert_contains "$ENDPOINT_OUT" 'precondition_failed' 'endpoint-only invocation is rejected before dispatch'
assert_eq "" "$(cat "$TEST_TMP/shed-calls")" 'explicit endpoint bypasses shed routing'
assert_eq "" "$(cat "$TEST_TMP/slot-calls")" 'explicit endpoint takes no local slot or lease'

# An explicit runner (not `auto`, which names no seat and lets pace choose) is a caller pin and must not enter shed routing.
: > "$TEST_TMP/slot-calls"
PINNED_RESULT="$(run_pinned_case explicit-runner --runner grok --pin-reason "test fixture")"
PINNED_JSON="$(printf '%s\n' "$PINNED_RESULT" | sed -n '1p')"
PINNED_MF="$(printf '%s\n' "$PINNED_RESULT" | sed -n '2p')"
"$REAL_NODE" -e 'const o=JSON.parse(process.argv[1]);if(o.runner!=="grok"||o.model!=="grok-4.7"||o.shed!==null)process.exit(1)' "$PINNED_JSON" || fail 'explicit runner resolves normally without shed routing'
"$REAL_NODE" -e 'const o=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));if(o.runner!=="grok"||o.model!=="grok-4.7"||o.shed!==null)process.exit(1)' "$PINNED_MF" || fail 'explicit runner manifest records normal runner/model'
assert_eq "" "$(cat "$TEST_TMP/slot-calls")" 'explicit runner takes no local slot or lease'

# When shed selects local but the stub slot response has no free lease, it goes to the
# model-pool role_pools.implementer.cloud list in published order (unreadable feed -> builtin
# fallback list, whose first row is grok; Fleet-Task 01MAEC9WN3ZTB4RSVJZH0F7F47).
: > "$TEST_TMP/slot-calls"
export SHED_TEST_TARGET=local SHED_TEST_SLOT_RESULT='{"choose":false,"reason":"no_free_slot","detail":"stub_no_free_slot","local_lease":{"status":null},"local_slots":{"free":0}}'
RUNS="$TEST_TMP/runs-local-no-slot"
mkdir -p "$RUNS"
OUT="$(cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS" \
  "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --codex-bin "$TEST_TMP/bin/codex" \
  --branch feat/local-no-slot --prompt-file "$PROMPT" </dev/null 2>"$TEST_TMP/local-no-slot.err")"
EXIT=$?
assert_eq 0 "$EXIT" 'local shed target without a free slot falls back successfully'
JSON="$(printf '%s\n' "$OUT" | "$REAL_NODE" -e 'let s="";process.stdin.on("data",x=>s+=x).on("end",()=>{const o=s.trim().split(/\r?\n/).filter(x=>x.startsWith("{")).map(JSON.parse).pop();process.stdout.write(JSON.stringify(o||{}))})')"
MF="$(node -e 'const fs=require("fs"),p=process.argv[1]; const f=fs.readdirSync(p).find(x=>x.endsWith(".manifest.json")); process.stdout.write(f?`${p}/${f}`:"")' "$RUNS")"
assert_file_exists "$MF" 'local no-slot manifest written'
"$REAL_NODE" -e 'const o=JSON.parse(process.argv[1]);if(o.runner!=="grok"||o.shed?.target!=="local")process.exit(1)' "$JSON" || fail 'local shed target without slot runs on grok'
"$REAL_NODE" -e 'const o=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));if(o.runner!=="grok"||o.shed?.target!=="local")process.exit(1)' "$MF" || fail 'local no-slot manifest records grok and local shed target'
assert_contains "$(cat "$TEST_TMP/slot-calls")" 'local-impl-slot.js' 'local shed target queries the stub slot'
# Cloud shed target without the opt-in flag fails closed. The deny check reads
# the REAL shed-route.js, so it must run after the local-no-slot case clears its
# SHED_TEST_TARGET=local / SHED_TEST_SLOT_RESULT overrides; otherwise the node
# shim answers "local" and the fallback (not the shed deny) is what gets tested.
unset SHED_TEST_TARGET SHED_TEST_SLOT_RESULT SHED_TEST_ALLOW_LOCAL
DENY_RC=0
OUT_DENY="$(cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" AUTOPILOT_ALLOW_CLOUD_FALLBACK=0 \
  "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --codex-bin "$TEST_TMP/bin/codex" \
  --branch feat/shed-deny --prompt-file "$PROMPT" </dev/null 2>"$TEST_TMP/shed-deny.err")" || DENY_RC=$?
assert_eq "$DENY_RC" 1 'shed codex without --allow-cloud-fallback exits 1'
case "$OUT_DENY" in
  engine_unavailable:*reason\ shed_codex*) ;;
  *) fail "shed deny first line: $OUT_DENY" ;;
esac
finalize_test
