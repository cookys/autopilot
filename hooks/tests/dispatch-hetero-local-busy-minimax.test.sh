# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# Operator 12-09 fallback (Fleet-Task 01M99NQP8Z2JJ1959P3G58A98J): the unpinned implementer
# default seat is local (Qwen4, then 27b). When the local slot probe reports the slots full
# (no_free_slot) or the local engine unavailable, the dispatch must redispatch once to the
# cloud minimax seat (cc-shim + endpoint minimax + MiniMax-M3 — the shed-route's existing
# minimax config, never kimi) and the result JSON must carry fell_back with the trigger and
# reason — never a silent switch. AUTOPILOT_LOCAL_BUSY_MINIMAX_FALLBACK=0 turns it off.
# Red on a dispatch-hetero.sh whose implementer ladder still falls through to pace on a
# busy local seat without recording fell_back.
# Stub claude / stub grok / stub slot probe only. No live CLI and no HTTP endpoint.
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
install_cli_sentinels
# Every dispatch needs an open Fleet-Task (the precondition fails first otherwise).
# Give the suite one through a stub fleet, never the real fleet.
LBM_FLEET="$TEST_TMP/lbm-fleet-open"
cat > "$LBM_FLEET" <<'EOF'
#!/bin/sh
if [ "${1:-}" = "whoami" ]; then
  echo '{"address":"testns/build/lane--claude","courier":"build"}'
  exit 0
fi
echo '{"status":"open"}'
EOF
chmod +x "$LBM_FLEET"
export FLEET_BIN="$LBM_FLEET" AUTOPILOT_FLEET_TASK=01M99NQP8Z2JJ1959P3G58A98J
TEST_NAME="dispatch-hetero-local-busy-minimax"
SCRIPT="${DISPATCH_HETERO_SCRIPT:-$REPO_ROOT/scripts/dispatch-hetero.sh}"
SBX="$TEST_TMP/repo"
mkdir -p "$SBX" "$TEST_TMP/bin" "$TEST_TMP/session-mode"
git -C "$SBX" init -q -b develop
git -C "$SBX" config user.email t@t
git -C "$SBX" config user.name t
git -C "$SBX" commit -q --allow-empty -m base
PROMPT="$TEST_TMP/prompt.txt"
printf 'Work-Class: 文件\nTask-Shape: from-scratch\nPlease make a tiny change.\n' > "$PROMPT"

export AUTOPILOT_GROK_PROBE=off        # no live grok probe from a pace fall-through
export AUTOPILOT_ENDPOINT_PREPROBE=off # the minimax stub URL is not a real HTTP endpoint
# This suite's sandbox forbids nested user namespaces, so the bwrap probe of the
# non-Claude-home deny sandbox cannot run here; the documented override keeps the
# suite about the ladder fallback. The gate has its own suites.
export AUTOPILOT_NONCLAUDE_HOME_DENY=0
export AUTOPILOT_ENDPOINT_MINIMAX_TOKEN=fake-test-minimax-token

# The dispatch's private dirs (runs/manifests, scratch) go through
# scripts/lib/runtime-paths.js, which refuses any chain below a parent not owned
# by this user or root. Some sandboxes make the whole ambient TMPDIR chain
# unusable (manifest never written, worker scratch missing); pick the first
# candidate the check accepts so the suite runs in both places.
REAL_NODE_PROBE="$(command -v node)"
lbm_private_ok() { # $1 = candidate runs dir
  "$REAL_NODE_PROBE" -e '
    const rp = require(process.argv[1]);
    const env = Object.assign({}, process.env, { AUTOPILOT_DISPATCH_RUNS_DIR: process.argv[2] });
    const r = rp.evaluateRunsDir(env);
    process.exit(r.decision === "refuse" ? 1 : 0);
  ' "$REPO_ROOT/scripts/lib/runtime-paths.js" "$1" 2>/dev/null
}
LBM_PRIVATE_BASE=""
for _cand in "${TMPDIR:-/tmp}" /dev/shm "$HOME"; do
  [ -n "$_cand" ] && [ -d "$_cand" ] && [ -w "$_cand" ] || continue
  if lbm_private_ok "$_cand/lbm-runs-probe"; then LBM_PRIVATE_BASE="$_cand"; break; fi
done
if [ -z "$LBM_PRIVATE_BASE" ]; then
  echo "FAIL: no usable private-dir base (runs/manifests) found" >&2
  exit 1
fi
unset _cand REAL_NODE_PROBE
LBM_RUNS_BASE="$(mktemp -d "$LBM_PRIVATE_BASE/lbm-runs-XXXXXX")" \
  || { echo "FAIL: cannot create the runs base under $LBM_PRIVATE_BASE" >&2; exit 1; }
export TMPDIR="$LBM_PRIVATE_BASE/lbm-tmp-$$"
mkdir -p "$TMPDIR"
# Chain lib.sh's EXIT trap: the runs base and the scratch TMPDIR may live
# outside TEST_TMP (e.g. /dev/shm when the ambient chain is refused here);
# clean both up, then hand back to the standard TEST_TMP cleanup.
cleanup_lbm_private() {
  if [ "$BASHPID" = "$__TEST_TOP_BASHPID" ]; then
    rm -rf "$LBM_RUNS_BASE" 2>/dev/null || true
    case "${TMPDIR:-}" in "$LBM_PRIVATE_BASE"/lbm-tmp-*) rm -rf "$TMPDIR" 2>/dev/null || true ;; esac
  fi
  cleanup_test_tmp
}
trap cleanup_lbm_private EXIT
export AUTOPILOT_STRIKE_WRITER=off ENGINE_CAPABILITY_DIR="$TEST_TMP/capabilities"
# The runs dir is set per case by run_case (under the ownership-check-safe base).
export AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/session-mode"
export DISPATCH_DETACH=0 AUTOPILOT_SETTLE_MS=0 DISPATCH_QUIET=1
mkdir -p "$ENGINE_CAPABILITY_DIR"

# Stub claude worker: commits its endpoint env into the commit message. The
# worktree is reaped after a successful dispatch, so the message on the branch
# is the durable proof the worker ran against the resolved minimax endpoint.
# Shebang is the direct interpreter path: `#!/usr/bin/env bash` would resolve
# through the worker's forwarded PATH back into the stubs below and the exec
# hand-off dies under the worker's `env -i` (LBM_REAL_* does not travel).
cat > "$TEST_TMP/bin/claude" <<'EOF_CLAUDE'
#!/usr/bin/bash
printf 'minimax fixture\n' > minimax-result.txt
git add minimax-result.txt
git -c user.email=t@t -c user.name=t commit -q -m "stub minimax change base=${ANTHROPIC_BASE_URL:-none} token=$([ -n "${ANTHROPIC_AUTH_TOKEN:-}" ] && echo yes || echo no)"
printf '%s' '{"type":"result","is_error":false,"result":"ok"}'
EOF_CLAUDE
chmod +x "$TEST_TMP/bin/claude"

# Stub grok worker for the fall-through cases (overrides the CLI sentinel).
cat > "$TEST_TMP/bin/grok" <<'EOF_GROK'
#!/usr/bin/bash
printf 'normal route fixture\n' > normal-result.txt
git add normal-result.txt
git -c user.email=t@t -c user.name=t commit -q -m 'stub normal route'
EOF_GROK
chmod +x "$TEST_TMP/bin/grok"

# Stub codex: a preflight/quota probe must not hit the CLI sentinel (it would
# write the sentinel marker and fail finalize_test). Mirrors the shed suite.
cat > "$TEST_TMP/bin/codex" <<'EOF_CODEX'
#!/usr/bin/bash
case "$*" in
  *"exec --help"*) printf -- '--dangerously-bypass-approvals-and-sandbox\n--dangerously-bypass-hook-trust\n'; exit 0 ;;
  *"--version"*) echo 'codex-cli 9.9.9 (test stub)'; exit 0 ;;
esac
printf 'shed fixture\n' > shed-result.txt
git add shed-result.txt
git -c user.email=t@t -c user.name=t commit -q -m 'stub change'
EOF_CODEX
chmod +x "$TEST_TMP/bin/codex"

REAL_NODE="$(command -v node)"
REAL_BASH="$(command -v bash)"
cat > "$TEST_TMP/bin/node" <<'EOF_NODE'
#!/usr/bin/env bash
# Slot probe: env-driven result (default: local slots full, all_full).
if [[ "${1:-}" == *"local-impl-slot.js" ]]; then
  _lbm_slot_default='{"choose":false,"reason":"no_free_slot","detail":"all_full","local_lease":{"status":null},"local_slots":{"free":0}}'
  printf '%s\n' "${LBM_SLOT_RESULT:-$_lbm_slot_default}"
  exit 0
fi
# CN gate: refuse cc-shim seats only when LBM_GATE_REJECT=1; every other seat allowed.
if [[ " $* " == *"cn-model-dispatch-gate.js"* ]]; then
  if [ "${LBM_GATE_REJECT:-0}" = "1" ] && [[ " $* " == *"--runner cc-shim"* ]]; then
    echo 'cn_model_dispatch_barred minimax restricted_operator_private_workdir' >&2
    exit 2
  fi
  exit 0
fi
# Data-class lane check: allowed. The private-lane refusal of minimax is the shared
# lib's contract (scripts/lib/data-class-policy.test.js); this suite tests the switch.
if [[ " $* " == *"data-class-policy.js"*"check-lane"* ]]; then
  exit 0
fi
# Under a worker's `env -i` spawn LBM_REAL_NODE is not allowlisted and does not
# travel; re-resolve node from PATH without this stub's directory.
if [ -z "${LBM_REAL_NODE:-}" ]; then
  _lb_self="${0%/*}"; _lb_old_ifs="$IFS"; IFS=:
  for _lb_p in $PATH; do
    [ "$_lb_p" = "$_lb_self" ] && continue
    [ -x "$_lb_p/node" ] && { LBM_REAL_NODE="$_lb_p/node"; break; }
  done
  IFS="$_lb_old_ifs"
fi
[ -n "${LBM_REAL_NODE:-}" ] || { echo "node stub: no real node found" >&2; exit 127; }
exec "$LBM_REAL_NODE" "$@"
EOF_NODE
chmod +x "$TEST_TMP/bin/node"
export LBM_REAL_NODE="$REAL_NODE"
# Shebang is the direct interpreter path: `#!/usr/bin/env bash` would resolve
# back to this stub through PATH and recurse (the shed suite uses the same form).
cat > "$TEST_TMP/bin/bash" <<'EOF_BASH'
#!/usr/bin/bash
case "${1:-}" in
  */resolve-endpoint.sh)
    printf '%s\n' '{"name":"minimax","base_url":"https://minimax.example.test","base_url_source":"stub","token_env":"AUTOPILOT_ENDPOINT_MINIMAX_TOKEN","token_present":true,"url_safe":true,"transport_security":"tls","ready":true,"missing":[],"source":"stub"}'
    exit 0 ;;
esac
# Under a worker's `env -i` spawn LBM_REAL_BASH is not allowlisted and does not
# travel; fall back to the system bash so the hand-off never dies on an empty exec.
for _lb_c in "${LBM_REAL_BASH:-}" /usr/bin/bash /bin/bash; do
  [ -n "$_lb_c" ] && [ -x "$_lb_c" ] && exec "$_lb_c" "$@"
done
echo "bash stub: no real bash found" >&2
exit 127
EOF_BASH
chmod +x "$TEST_TMP/bin/bash"
export LBM_REAL_BASH="$REAL_BASH"

# run_case <tag> [env-assignments...] — dispatches the suite; the case leaves
# CASE_EXIT / CASE_OUT / CASE_ERR / CASE_JSON / CASE_MANIFEST for the assertions.
run_case() {
  local tag="$1"; shift
  local runs="$LBM_RUNS_BASE/$tag"
  rm -rf "$runs"; mkdir -p "$runs"
  CASE_EXIT=0
  # The dispatch runs inside the sandbox repo: the main checkout carries
  # .claude/owner-kernel-governance.json, which turns on mission enforce mode.
  (cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$runs" "$@" \
    "$SCRIPT" --no-verify-tip --context-window off --grok-bin "$TEST_TMP/bin/grok" \
    --codex-bin "$TEST_TMP/bin/codex" \
    --branch "feat/lbm-$tag" --prompt-file "$PROMPT") \
    </dev/null >"$TEST_TMP/$tag.out" 2>"$TEST_TMP/$tag.err" || CASE_EXIT=$?
  CASE_OUT="$(cat "$TEST_TMP/$tag.out")"
  CASE_ERR="$(cat "$TEST_TMP/$tag.err")"
  CASE_JSON="$(printf '%s\n' "$CASE_OUT" | "$REAL_NODE" -e 'let s="";process.stdin.on("data",x=>s+=x).on("end",()=>{const o=s.trim().split(/\r?\n/).filter(x=>x.startsWith("{")).map(JSON.parse).pop();process.stdout.write(JSON.stringify(o||{}))})')"
  CASE_MANIFEST="$("$REAL_NODE" -e 'const fs=require("fs"),p=process.argv[1]; const f=fs.readdirSync(p).find(x=>x.endsWith(".manifest.json")); process.stdout.write(f?`${p}/${f}`:"")' "$runs")"
  # LBM_DEBUG=1 dumps the failing case's full output for diagnosis.
  if [ -n "${LBM_DEBUG:-}" ] && [ "$CASE_EXIT" != 0 ]; then
    echo "=== DEBUG $tag stdout ==="; cat "$TEST_TMP/$tag.out"
    echo "=== DEBUG $tag stderr (tail 40) ==="; tail -n 40 "$TEST_TMP/$tag.err"
  fi
}

# (1) positive: local slots full -> cloud minimax, fell_back records trigger and reason.
run_case busy-minimax
assert_eq "$CASE_EXIT" 0 'busy local slots redispatch exits 0'
case "$CASE_OUT" in 'actual_engine: cc-shim/MiniMax-M3'*) ;; *) fail "busy-minimax first stdout line is actual_engine: cc-shim/MiniMax-M3: $(printf '%s' "$CASE_OUT" | head -n 1)" ;; esac
case "$CASE_OUT" in *no_free_slot*) ;; *) fail 'busy-minimax actual_engine line names the reason no_free_slot' ;; esac
"$REAL_NODE" -e 'const o=JSON.parse(process.argv[1]); if(o.runner!=="cc-shim"||o.model!=="MiniMax-M3") process.exit(1)' "$CASE_JSON" \
  || fail 'busy-minimax result selects the minimax seat (cc-shim/MiniMax-M3)'
"$REAL_NODE" -e '
const o=JSON.parse(process.argv[1]);
const fb=o.fell_back;
if(!fb||typeof fb!=="object"){console.error("DIAG: no fell_back; result keys="+Object.keys(o).join(","));process.exit(1);}
if(fb.error_class!=="no_free_slot"){console.error("DIAG: error_class="+fb.error_class);process.exit(2);}
if(fb.trigger!=="local_slots_full"){console.error("DIAG: trigger="+fb.trigger);process.exit(3);}
if(fb.to_rung!=="cc-shim/MiniMax-M3#minimax"){console.error("DIAG: to_rung="+fb.to_rung);process.exit(4);}
if(!fb.fallback||fb.fallback.reason!=="no_free_slot"||fb.fallback.to!=="cc-shim/MiniMax-M3#minimax"){console.error("DIAG: fallback="+JSON.stringify(fb.fallback));process.exit(5);}
if(fb.from_runner!=="local"||fb.from_endpoint!=="qwen_local"){console.error("DIAG: from="+fb.from_runner+"@"+fb.from_model+"#"+fb.from_endpoint);process.exit(6);}
' "$CASE_JSON" || fail "busy-minimax result JSON carries fell_back with trigger, reason, to_rung and fallback record: CASE_JSON=$CASE_JSON"
"$REAL_NODE" -e 'const o=JSON.parse(process.argv[1]); if(!o.local_fallback||o.local_fallback.reason!=="no_free_slot") process.exit(1)' "$CASE_JSON" \
  || fail 'busy-minimax keeps the existing local_fallback record'
assert_file_exists "$CASE_MANIFEST" 'busy-minimax manifest written'
if [ -n "$CASE_MANIFEST" ]; then
  "$REAL_NODE" -e 'const o=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); if(!o.fell_back||o.fell_back.error_class!=="no_free_slot") process.exit(1)' "$CASE_MANIFEST" \
    || fail 'busy-minimax manifest carries fell_back'
fi
# The successful dispatch reaps the worktree, so the endpoint proof lives on in
# the commit message the claude stub left on the branch.
LBM_COMMIT_SHA="$("$REAL_NODE" -e 'process.stdout.write(String(JSON.parse(process.argv[1]).commit||""))' "$CASE_JSON")"
LBM_COMMIT_MSG=""
[ -n "$LBM_COMMIT_SHA" ] && LBM_COMMIT_MSG="$(git -C "$SBX" log -1 --format=%s "$LBM_COMMIT_SHA" 2>/dev/null || true)"
if [ -n "$LBM_COMMIT_MSG" ]; then
  assert_contains "$LBM_COMMIT_MSG" 'base=https://minimax.example.test' 'busy-minimax worker ran against the minimax endpoint'
  assert_contains "$LBM_COMMIT_MSG" 'token=yes' 'busy-minimax worker received the endpoint token'
else
  fail 'busy-minimax worker ran (commit message on the branch): no commit found'
fi

# (2) negative control: the kill switch restores the previous pace fall-through.
run_case kill-switch-off AUTOPILOT_LOCAL_BUSY_MINIMAX_FALLBACK=0
assert_eq "$CASE_EXIT" 0 'kill switch off: busy local slots still dispatch via normal routing'
"$REAL_NODE" -e 'const o=JSON.parse(process.argv[1]); if(o.runner!=="grok"||o.model!=="grok-4.7") process.exit(1)' "$CASE_JSON" \
  || fail 'kill switch off: no minimax switch, pace fall-through keeps grok-4.7'
"$REAL_NODE" -e 'const o=JSON.parse(process.argv[1]); if(o.fell_back!=null) process.exit(1)' "$CASE_JSON" \
  || fail 'kill switch off: no fell_back is recorded'
case "$CASE_OUT" in *actual_engine:cc-shim*) fail 'kill switch off: minimax seat was still selected' ;; *) : ;; esac

# (3) negative control: a minimax seat refused by the CN gate is not switched to.
run_case gate-refuses LBM_GATE_REJECT=1
assert_eq "$CASE_EXIT" 0 'gate refusal: busy local slots still dispatch via normal routing'
assert_contains "$CASE_ERR" 'local-busy-minimax-fallback: skipped' 'gate refusal: the skipped switch is printed, never silent'
"$REAL_NODE" -e 'const o=JSON.parse(process.argv[1]); if(o.runner!=="grok") process.exit(1)' "$CASE_JSON" \
  || fail 'gate refusal: no minimax switch, normal routing keeps grok'
"$REAL_NODE" -e 'const o=JSON.parse(process.argv[1]); if(o.fell_back!=null) process.exit(1)' "$CASE_JSON" \
  || fail 'gate refusal: no fell_back is recorded for a seat that was not switched to'

# (4) control: local_ctx_over is not this fallback — the trigger set was not widened.
run_case ctx-over AUTOPILOT_ALLOW_CLOUD_FALLBACK=1 \
  LBM_SLOT_RESULT='{"choose":false,"reason":"local_ctx_over","detail":"est_tokens=999999 limit=100"}'
assert_eq "$CASE_EXIT" 0 'ctx-over: oversized local context still dispatches via the existing path'
"$REAL_NODE" -e 'const o=JSON.parse(process.argv[1]); if(o.runner==="cc-shim"||o.fell_back!=null) process.exit(1)' "$CASE_JSON" \
  || fail 'ctx-over: the minimax fallback did not widen to local_ctx_over'
"$REAL_NODE" -e 'const o=JSON.parse(process.argv[1]); if(!o.local_fallback||o.local_fallback.reason!=="local_ctx_over") process.exit(1)' "$CASE_JSON" \
  || fail 'ctx-over: the existing local_ctx_over record is kept'

# (5) trigger mapping: an unavailable local engine (endpoint not ready) reports engine_unavailable.
run_case engine-unavailable \
  LBM_SLOT_RESULT='{"choose":false,"reason":"no_free_slot","detail":"endpoint_not_ready","local_lease":{"status":null},"local_slots":{"free":0}}'
assert_eq "$CASE_EXIT" 0 'engine-unavailable: busy local engine redispatch exits 0'
"$REAL_NODE" -e 'const o=JSON.parse(process.argv[1]); const fb=o.fell_back; if(o.runner!=="cc-shim"||!fb||fb.trigger!=="engine_unavailable"||fb.error_class!=="no_free_slot") process.exit(1)' "$CASE_JSON" \
  || fail 'engine-unavailable: minimax switch records fell_back.trigger=engine_unavailable'

finalize_test
