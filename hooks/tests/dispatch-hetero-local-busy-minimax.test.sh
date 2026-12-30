# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
# isolation-exempt: 會起派工沙箱，隔離裡開不了第二層 bwrap
#!/usr/bin/env bash
# Fleet-Task 01MAEC9WN3ZTB4RSVJZH0F7F47 (second round, PM ruling 01MAG8Z7HT): when the local
# slot probe reports the slots full (no_free_slot) or the local engine unavailable, the
# unpinned implementer switches once to model-pool role_pools.implementer.cloud in the
# published order (builtin list when unreadable, source printed). Every candidate runs the
# binary/endpoint, CN-gate, data-class and quota-record checks; a failure is recorded and the
# next candidate is tried. The result JSON and manifest carry fell_back with the trigger,
# reason, chosen seat and skipped candidates; a second stderr line names from/reason/to/skipped.
# Stub claude / stub grok / stub agy / stub slot probe only. No live CLI and no HTTP endpoint.
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
install_cli_sentinels
# Every dispatch needs an open Fleet-Task (the precondition fails first otherwise).
# Give the suite one through a stub fleet, never the real fleet.
LBM_FLEET="$TEST_TMP/lbm-fleet-open"
cat > "$LBM_FLEET" <<'EOF'
#!/bin/sh
if [ "${1:-}" = "feed" ] && [ "${2:-}" = "show" ]; then
  if [ -n "${LBM_POOL_FEED_FILE:-}" ] && [ -f "$LBM_POOL_FEED_FILE" ]; then
    "$LBM_REAL_NODE" -e 'const fs=require("fs");const d=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));process.stdout.write(JSON.stringify({entries:[{name:"fleet.model-pool",payload:JSON.stringify(d)}]})+"\n")' "$LBM_POOL_FEED_FILE"
    exit 0
  fi
  exit 1
fi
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
export AUTOPILOT_GROK_EFFORT_PROBE=0   # grok_effort_clamp uses the static table; the stub's argv is the proof
export AUTOPILOT_ENDPOINT_PREPROBE=off # the minimax stub URL is not a real HTTP endpoint
# This suite's sandbox forbids nested user namespaces, so the bwrap probe of the
# non-Claude-home deny sandbox cannot run here; the documented override keeps the
# suite about the ladder fallback. The gate has its own suites.
export AUTOPILOT_NONCLAUDE_HOME_DENY=0
export AUTOPILOT_ENDPOINT_MINIMAX_TOKEN=fake-test-minimax-token
export CLAUDE_CODE_OAUTH_TOKEN=fake-test-oauth-token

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
printf 'claude %s\n' "$*" >> "${0%/*}/claude-calls.log"
printf 'minimax fixture\n' > minimax-result.txt
git add minimax-result.txt
git -c user.email=t@t -c user.name=t commit -q -m "stub minimax change base=${ANTHROPIC_BASE_URL:-none} token=$([ -n "${ANTHROPIC_AUTH_TOKEN:-}" ] && echo yes || echo no)"
printf '%s' '{"type":"result","is_error":false,"result":"ok"}'
EOF_CLAUDE
chmod +x "$TEST_TMP/bin/claude"

# Stub grok worker for the fall-through cases (overrides the CLI sentinel).
cat > "$TEST_TMP/bin/grok" <<'EOF_GROK'
#!/usr/bin/bash
printf 'grok %s\n' "$*" >> "${0%/*}/grok-calls.log"
printf 'normal route fixture\n' > normal-result.txt
git add normal-result.txt
git -c user.email=t@t -c user.name=t commit -q -m 'stub normal route'
EOF_GROK
chmod +x "$TEST_TMP/bin/grok"

# Stub codex: a preflight/quota probe must not hit the CLI sentinel (it would
# write the sentinel marker and fail finalize_test). Mirrors the shed suite.
cat > "$TEST_TMP/bin/codex" <<'EOF_CODEX'
#!/usr/bin/bash
printf 'codex %s\n' "$*" >> "${0%/*}/codex-calls.log"
case "$*" in
  *"exec --help"*) printf -- '--dangerously-bypass-approvals-and-sandbox\n--dangerously-bypass-hook-trust\n'; exit 0 ;;
  *"--version"*) echo 'codex-cli 9.9.9 (test stub)'; exit 0 ;;
esac
printf 'shed fixture\n' > shed-result.txt
git add shed-result.txt
git -c user.email=t@t -c user.name=t commit -q -m 'stub change'
EOF_CODEX
chmod +x "$TEST_TMP/bin/codex"

# Stub agy / opencode: the candidates after grok in the implementer routing table.
# Each invocation is logged so the quota-skip cases can prove no cloud process ran.
cat > "$TEST_TMP/bin/agy" <<'EOF_AGY'
#!/usr/bin/bash
printf 'agy %s\n' "$*" >> "${0%/*}/agy-calls.log"
if [ "${1:-}" = "--version" ]; then echo 'agy 1.1.10'; exit 0; fi
if [ "${1:-}" = "models" ]; then printf 'gemini-4-hydrogen-low\tHydrogen\n'; exit 0; fi
case " $* " in *" --input-format "*) cat >/dev/null ;; esac
printf 'agy route fixture\n' > agy-result.txt
git add agy-result.txt
git -c user.email=t@t -c user.name=t commit -q -m 'stub agy route'
printf '%s\n' '{"event":"result","result":{"status":"SUCCESS","response":"ok"}}'
EOF_AGY
chmod +x "$TEST_TMP/bin/agy"

cat > "$TEST_TMP/bin/opencode" <<'EOF_OPENCODE'
#!/usr/bin/bash
printf 'opencode %s\n' "$*" >> "${0%/*}/opencode-calls.log"
if [ "${1:-}" = "--version" ]; then echo 'opencode 1.0.0'; exit 0; fi
printf 'opencode route fixture\n' > opencode-result.txt
git add opencode-result.txt
git -c user.email=t@t -c user.name=t commit -q -m 'stub opencode route'
printf 'ok\n'
EOF_OPENCODE
chmod +x "$TEST_TMP/bin/opencode"

REAL_NODE="$(command -v node)"
REAL_BASH="$(command -v bash)"
# claude-native cases: the owner confirmation lives only in the canonical
# <HOME>/.autopilot/config.json (lib.sh pinned HOME to the sandbox). Write a
# fresh, non-future confirmed_at once; the token-seat env above then satisfies
# seed-claude-config without a credentials file.
"$REAL_NODE" -e 'const fs=require("fs"),path=require("path");const f=path.join(process.env.HOME,".autopilot","config.json");fs.mkdirSync(path.dirname(f),{recursive:true});fs.writeFileSync(f,JSON.stringify({implementer_claude_native:{confirmed_at:new Date().toISOString()}},null,2)+"\n")' \
  || fail 'claude-native fixture: could not write the sandbox owner confirmation'
cat > "$TEST_TMP/bin/node" <<'EOF_NODE'
#!/usr/bin/env bash
# Slot probe: env-driven result (default: local slots full, all_full).
if [[ "${1:-}" == *"local-impl-slot.js" ]]; then
  _lbm_slot_default='{"choose":false,"reason":"no_free_slot","detail":"all_full","local_lease":{"status":null},"local_slots":{"free":0}}'
  printf '%s\n' "${LBM_SLOT_RESULT:-$_lbm_slot_default}"
  exit 0
fi
# CN gate: refuse the grok seat only when LBM_GATE_REJECT=1; every other seat allowed.
if [[ " $* " == *"cn-model-dispatch-gate.js"* ]]; then
  if [ "${LBM_GATE_REJECT:-0}" = "1" ] && [[ " $* " == *"--runner grok"* ]]; then
    echo 'stub_gate_refused grok' >&2
    exit 2
  fi
  exit 0
fi
# Data-class lane check: allowed unless the case simulates a private repo refusing
# a MiniMax candidate (the shared lib owns the real policy; this suite checks that the
# dispatch records the refusal and moves on).
if [[ " $* " == *"data-class-policy.js"*"check-lane"* ]]; then
  if [ "${LBM_BLOCK_MINIMAX_PRIVATE:-0}" = "1" ]; then
    _lbm_block=0
    while [ "$#" -gt 0 ]; do
      case "$1" in
        --engine|--model|--endpoint)
          case "${2:-}" in *[Mm][Ii][Nn][Ii][Mm][Aa][Xx]*) _lbm_block=1 ;; esac
          shift 2 ;;
        *) shift ;;
      esac
    done
    if [ "$_lbm_block" = "1" ]; then
      echo 'data-class-lane: private lane refused MiniMax family=minimax (not allowed)' >&2
      exit 3
    fi
  fi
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
    printf '%s\n' '{"name":"minimax","base_url":"https://minimax.example.test","base_url_source":"stub","token_env":"AUTOPILOT_ENDPOINT_MINIMAX_TOKEN","token_present":true,"url_safe":true,"transport_security":"tls","ready":true,"missing":[],"source":"autopilot-namespace"}'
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
  rm -f "$TEST_TMP/bin/grok-calls.log" "$TEST_TMP/bin/agy-calls.log" \
    "$TEST_TMP/bin/claude-calls.log" "$TEST_TMP/bin/opencode-calls.log" \
    "$TEST_TMP/bin/codex-calls.log"
  rm -f "$HOME/.autopilot/model-pool.cache.json"
  CASE_EXIT=0
  # The dispatch runs inside the sandbox repo: the main checkout carries
  # .claude/owner-kernel-governance.json, which turns on mission enforce mode.
  (cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$runs" "$@" \
    "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --grok-bin "$TEST_TMP/bin/grok" \
    --codex-bin "$TEST_TMP/bin/codex" --agy-bin "$TEST_TMP/bin/agy" \
    --opencode-bin "$TEST_TMP/bin/opencode" \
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

# Official capability-state write path (same command passive_capture uses): build the exact
# quota payload and pass it through `engine-capability-state.js record`.
lbm_record_quota() { # runner model effort endpoint|@none observed_at ttl_seconds
  local payload
  payload="$("$REAL_NODE" -e '
const [runner, model, effort, endpointArg, observedAt, ttl] = process.argv.slice(1);
const endpoint = endpointArg === "@none" || endpointArg === "" ? null : endpointArg;
process.stdout.write(JSON.stringify({
  schema_version: 1,
  observed_at: observedAt,
  runner,
  model,
  role: "implementer",
  effort: effort === "" ? null : effort,
  endpoint,
  runner_version: null,
  capability: {
    quota: {
      status: "exhausted",
      reset_at: null,
      confidence: "high",
      evidence: "Passive capture from dispatch failure",
      ttl_seconds: Number(ttl),
    },
  },
}));
' "$1" "$2" "$3" "$4" "$5" "$6")" || return 1
  printf '%s' "$payload" | "$REAL_NODE" "$REPO_ROOT/scripts/engine-capability-state.js" record --store "$ENGINE_CAPABILITY_DIR" >/dev/null
}
lbm_fresh_quota_dir() {
  rm -rf "$ENGINE_CAPABILITY_DIR"; mkdir -p "$ENGINE_CAPABILITY_DIR"
}
lbm_pool_rows() { # $1 = JSON array of cloud implementer rows
  "$REAL_NODE" -e '
const fs=require("fs");
const rows=JSON.parse(process.argv[2]);
const doc={schema:"fleet.model-pool/1",version:1,role_pools:{implementer:{cloud:rows,local:[]}}};
fs.writeFileSync(process.argv[1],JSON.stringify(doc));
' "$TEST_TMP/pool-doc.json" "$1" || fail "could not write fake pool doc: $1"
  export LBM_POOL_FEED_FILE="$TEST_TMP/pool-doc.json"
}
lbm_clear_pool() { unset LBM_POOL_FEED_FILE; }
lbm_calls_absent() { # log basename, case label
  if [ -s "$TEST_TMP/bin/$1-calls.log" ]; then
    fail "$2: $1 stub was invoked ($(wc -l < "$TEST_TMP/bin/$1-calls.log") calls)"
  fi
}
lbm_assert_effort() { # <calls.log basename> <effort needle> <case label> — the stub's logged argv
  local log="$TEST_TMP/bin/$1-calls.log"
  [ -s "$log" ] || fail "$3: $1 stub was not invoked"
  grep -qF -- "$2" "$log" || fail "$3: $1 stub argv missing '$2' ($(cat "$log" | head -n 1))"
}

# (1) positive: local slots full -> grok, fell_back records trigger and reason.
run_case busy-grok
assert_eq "$CASE_EXIT" 0 'busy local slots redispatch exits 0'
case "$CASE_OUT" in 'actual_engine: grok/grok-4.7'*) ;; *) fail "busy-grok first stdout line is actual_engine: grok/grok-4.7: $(printf '%s' "$CASE_OUT" | head -n 1)" ;; esac
case "$CASE_OUT" in *no_free_slot*) ;; *) fail 'busy-grok actual_engine line names the reason no_free_slot' ;; esac
assert_contains "$CASE_ERR" 'leaving local: reason=no_free_slot detail=all_full' 'busy-grok prints why local was left'
assert_contains "$CASE_ERR" 'local-busy-fallback: candidate source=builtin' 'busy-grok prints the builtin fallback list source'
assert_contains "$CASE_ERR" 'local-busy-fallback: from=local/qwen#qwen_local reason=no_free_slot to=grok/grok-4.7 skipped=none' 'busy-grok prints one handover line with from, reason, to and skipped'
assert_not_contains "$CASE_OUT$CASE_ERR" 'MiniMax' 'busy-grok never names MiniMax'
"$REAL_NODE" -e 'const o=JSON.parse(process.argv[1]); if(o.runner!=="grok"||o.model!=="grok-4.7") process.exit(1)' "$CASE_JSON" \
  || fail 'busy-grok result selects the grok seat'
"$REAL_NODE" -e '
const o=JSON.parse(process.argv[1]);
const fb=o.fell_back;
if(!fb||typeof fb!=="object"){console.error("DIAG: no fell_back");process.exit(1);}
if(fb.error_class!=="no_free_slot"){console.error("DIAG: error_class="+fb.error_class);process.exit(2);}
if(fb.trigger!=="local_slots_full"){console.error("DIAG: trigger="+fb.trigger);process.exit(3);}
if(fb.to_rung!=="grok/grok-4.7"){console.error("DIAG: to_rung="+fb.to_rung);process.exit(4);}
if(!fb.fallback||fb.fallback.reason!=="no_free_slot"||fb.fallback.to!=="grok/grok-4.7"){console.error("DIAG: fallback="+JSON.stringify(fb.fallback));process.exit(5);}
if(fb.from_runner!=="local"||fb.from_endpoint!=="qwen_local"){console.error("DIAG: from="+fb.from_runner+"@"+fb.from_model+"#"+fb.from_endpoint);process.exit(6);}
' "$CASE_JSON" || fail "busy-grok result JSON carries fell_back with trigger, reason, to_rung and fallback record: CASE_JSON=$CASE_JSON"
"$REAL_NODE" -e 'const o=JSON.parse(process.argv[1]); if(!o.local_fallback||o.local_fallback.reason!=="no_free_slot") process.exit(1)' "$CASE_JSON" \
  || fail 'busy-grok keeps the existing local_fallback record'
assert_file_exists "$CASE_MANIFEST" 'busy-grok manifest written'
if [ -n "$CASE_MANIFEST" ]; then
  "$REAL_NODE" -e 'const o=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); if(!o.fell_back||o.fell_back.error_class!=="no_free_slot") process.exit(1)' "$CASE_MANIFEST" \
    || fail 'busy-grok manifest carries fell_back'
fi
# The successful dispatch reaps the worktree, so the worker proof lives on in the commit
# message the grok stub left on the branch.
LBM_COMMIT_SHA="$("$REAL_NODE" -e 'process.stdout.write(String(JSON.parse(process.argv[1]).commit||""))' "$CASE_JSON")"
LBM_COMMIT_MSG=""
[ -n "$LBM_COMMIT_SHA" ] && LBM_COMMIT_MSG="$(git -C "$SBX" log -1 --format=%s "$LBM_COMMIT_SHA" 2>/dev/null || true)"
if [ -n "$LBM_COMMIT_MSG" ]; then
  assert_contains "$LBM_COMMIT_MSG" 'stub normal route' 'busy-grok worker was the grok stub'
else
  fail 'busy-grok worker ran (commit message on the branch): no commit found'
fi

# (2) the removed kill switch changes nothing: the published list decides the seat.
run_case kill-switch-off AUTOPILOT_LOCAL_BUSY_MINIMAX_FALLBACK=0
assert_eq "$CASE_EXIT" 0 'old kill switch: busy local slots still dispatch'
"$REAL_NODE" -e 'const o=JSON.parse(process.argv[1]); if(o.runner!=="grok"||o.model!=="grok-4.7") process.exit(1)' "$CASE_JSON" \
  || fail 'old kill switch: grok-4.7'
"$REAL_NODE" -e 'const o=JSON.parse(process.argv[1]); if(!o.fell_back||o.fell_back.to_rung!=="grok/grok-4.7") process.exit(1)' "$CASE_JSON" \
  || fail 'old kill switch: the grok switch is still recorded'
case "$CASE_OUT" in *actual_engine:cc-shim*) fail 'old kill switch: a cc-shim seat was selected' ;; *) : ;; esac

# (3) a grok seat refused by the gate is recorded and the next published candidate runs.
lbm_clear_pool
lbm_pool_rows '[{"runner":"grok","model":"grok-4.7","hint":"test grok"},{"runner":"agy","model":"gemini-4-hydrogen-low","hint":"test agy"}]'
run_case gate-refuses LBM_GATE_REJECT=1
assert_eq "$CASE_EXIT" 0 'gate refusal: the next candidate completes the dispatch'
case "$CASE_OUT" in 'actual_engine: agy/gemini-4-hydrogen-low'*) ;; *) fail "gate refusal: next candidate is agy: $(printf '%s' "$CASE_OUT" | head -n 1)" ;; esac
assert_contains "$CASE_ERR" 'leaving local: reason=no_free_slot' 'gate refusal: the local reason is printed'
assert_contains "$CASE_ERR" 'local-busy-fallback: from=local/qwen#qwen_local reason=no_free_slot to=agy/gemini-4-hydrogen-low skipped=grok/grok-4.7=cn_gate_refused' 'gate refusal: recorded and moves to the next candidate'
assert_not_contains "$CASE_OUT$CASE_ERR" 'MiniMax' 'gate refusal: no MiniMax named'
"$REAL_NODE" -e '
const o=JSON.parse(process.argv[1]);
const fb=o.fell_back;
if(o.runner!=="agy"||o.model!=="gemini-4-hydrogen-low"){console.error("DIAG: runner="+o.runner+" model="+o.model);process.exit(1);}
if(!fb||fb.to_rung!=="agy/gemini-4-hydrogen-low"||!Array.isArray(fb.skipped)||fb.skipped.length!==1||fb.skipped[0]!=="grok/grok-4.7=cn_gate_refused"){console.error("DIAG: fell_back="+JSON.stringify(fb));process.exit(2);}
' "$CASE_JSON" || fail 'gate refusal: result selects agy and records grok=cn_gate_refused'
lbm_clear_pool

# (4) control: local_ctx_over is not this fallback — the trigger set was not widened.
run_case ctx-over AUTOPILOT_ALLOW_CLOUD_FALLBACK=1 \
  LBM_SLOT_RESULT='{"choose":false,"reason":"local_ctx_over","detail":"est_tokens=999999 limit=100"}'
assert_eq "$CASE_EXIT" 0 'ctx-over: oversized local context still dispatches via the existing path'
"$REAL_NODE" -e 'const o=JSON.parse(process.argv[1]); if(o.runner==="cc-shim"||o.fell_back!=null) process.exit(1)' "$CASE_JSON" \
  || fail 'ctx-over: the grok fallback did not widen to local_ctx_over'
"$REAL_NODE" -e 'const o=JSON.parse(process.argv[1]); if(!o.local_fallback||o.local_fallback.reason!=="local_ctx_over") process.exit(1)' "$CASE_JSON" \
  || fail 'ctx-over: the existing local_ctx_over record is kept'

# (5) trigger mapping: an unavailable local engine (endpoint not ready) reports engine_unavailable.
# 01MATJ43: a configured local engine that cannot be reached is not busy. Without the opt-in the run fails and no cloud runner starts.
run_case unreachable-deny \
  LBM_SLOT_RESULT='{"choose":false,"reason":"no_free_slot","detail":"health_probe_failed:loopback=unreachable","local_lease":{"status":null},"local_slots":{"free":0}}'
[ "$CASE_EXIT" != 0 ] || fail 'unreachable-deny: an unreachable local seat must fail without the opt-in'
case "$CASE_OUT" in *'engine_unavailable: local/'*) ;; *) fail 'unreachable-deny: stdout states engine_unavailable' ;; esac
lbm_calls_absent grok 'unreachable-deny'
run_case engine-unavailable \
  LBM_SLOT_RESULT='{"choose":false,"reason":"no_free_slot","detail":"endpoint_not_ready","local_lease":{"status":null},"local_slots":{"free":0}}'
assert_eq "$CASE_EXIT" 0 'engine-unavailable: busy local engine redispatch exits 0'
"$REAL_NODE" -e 'const o=JSON.parse(process.argv[1]); const fb=o.fell_back; if(o.runner!=="grok"||!fb||fb.trigger!=="engine_unavailable"||fb.error_class!=="no_free_slot") process.exit(1)' "$CASE_JSON" \
  || fail 'engine-unavailable: grok switch records fell_back.trigger=engine_unavailable'

# (6) quota exhausted (fresh) -> grok skipped without a process, next routing-table candidate runs.
lbm_fresh_quota_dir
NOW_ISO="$("$REAL_NODE" -e 'process.stdout.write(new Date().toISOString().replace(/\.\d{3}Z$/, "Z"))')"
lbm_record_quota grok grok-4.7 low @none "$NOW_ISO" 3600 \
  || fail 'quota-skip-grok: official capability-state record wrote the exhausted grok row'
lbm_pool_rows '[{"runner":"grok","model":"grok-4.7","hint":"test grok"},{"runner":"agy","model":"gemini-4-hydrogen-low","hint":"test agy"}]'
run_case quota-skip-grok
assert_eq "$CASE_EXIT" 0 'quota-skip-grok: fallback to the next candidate exits 0'
assert_contains "$CASE_ERR" 'local-busy-fallback: candidate source=feed' 'quota-skip-grok: prints the published list source'
lbm_calls_absent grok 'quota-skip-grok'
case "$CASE_OUT" in 'actual_engine: agy/gemini-4-hydrogen-low'*) ;; *) fail "quota-skip-grok stdout names the next candidate as agy: $(printf '%s' "$CASE_OUT" | head -n 1)" ;; esac
"$REAL_NODE" -e '
const o=JSON.parse(process.argv[1]);
if(o.runner!=="agy"||o.model!=="gemini-4-hydrogen-low"){console.error("DIAG: runner="+o.runner+" model="+o.model);process.exit(1);}
const fb=o.fell_back;
if(!fb||fb.to_rung!=="agy/gemini-4-hydrogen-low"){console.error("DIAG: fell_back="+JSON.stringify(fb));process.exit(2);}
if(!Array.isArray(fb.skipped)||fb.skipped.length!==1||fb.skipped[0]!=="grok/grok-4.7=quota_exhausted"){console.error("DIAG: skipped="+JSON.stringify(fb&&fb.skipped));process.exit(3);}
' "$CASE_JSON" || fail 'quota-skip-grok: result selects agy and records fell_back.skipped=[grok/grok-4.7=quota_exhausted]'
LBM_COMMIT_SHA="$("$REAL_NODE" -e 'process.stdout.write(String(JSON.parse(process.argv[1]).commit||""))' "$CASE_JSON")"
LBM_COMMIT_MSG=""
[ -n "$LBM_COMMIT_SHA" ] && LBM_COMMIT_MSG="$(git -C "$SBX" log -1 --format=%s "$LBM_COMMIT_SHA" 2>/dev/null || true)"
[ -n "$LBM_COMMIT_MSG" ] || fail 'quota-skip-grok: next candidate ran and left a commit'
assert_contains "$LBM_COMMIT_MSG" 'stub agy route' 'quota-skip-grok: the agy stub was the worker'

# (7) expired quota record -> grok is tried as before.
lbm_fresh_quota_dir
OLD_ISO="$("$REAL_NODE" -e 'process.stdout.write(new Date(Date.now()-7200000).toISOString().replace(/\.\d{3}Z$/, "Z"))')"
lbm_record_quota grok grok-4.7 low @none "$OLD_ISO" 3600 \
  || fail 'quota-expired: official capability-state record wrote the expired grok row'
lbm_pool_rows '[{"runner":"grok","model":"grok-4.7","hint":"test grok"},{"runner":"agy","model":"gemini-4-hydrogen-low","hint":"test agy"}]'
run_case quota-expired
assert_eq "$CASE_EXIT" 0 'quota-expired: fallback still exits 0'
if [ -s "$TEST_TMP/bin/grok-calls.log" ]; then :; else fail 'quota-expired: grok stub was not invoked'; fi
"$REAL_NODE" -e '
const o=JSON.parse(process.argv[1]);
if(o.runner!=="grok"||o.model!=="grok-4.7"){console.error("DIAG: runner="+o.runner+" model="+o.model);process.exit(1);}
const fb=o.fell_back;
if(!fb||fb.to_rung!=="grok/grok-4.7"||!Array.isArray(fb.skipped)||fb.skipped.length!==0){console.error("DIAG: fell_back="+JSON.stringify(fb));process.exit(2);}
' "$CASE_JSON" || fail 'quota-expired: result keeps grok/grok-4.7 and empty fell_back.skipped'

# (8) every candidate quota-exhausted -> exit 1, itemized reasons, no cloud process started.
lbm_fresh_quota_dir
lbm_record_quota grok grok-4.7 low @none "$NOW_ISO" 3600 || fail 'all-skipped: record grok quota'
lbm_record_quota agy gemini-4-hydrogen-low low @none "$NOW_ISO" 3600 || fail 'all-skipped: record agy quota'
lbm_record_quota cc-shim glm-5.3 default glm "$NOW_ISO" 3600 || fail 'all-skipped: record glm quota'
lbm_pool_rows '[{"runner":"grok","model":"grok-4.7","hint":"test grok"},{"runner":"agy","model":"gemini-4-hydrogen-low","hint":"test agy"},{"runner":"cc-shim","model":"glm-5.3","endpoint":"glm","hint":"test glm"}]'
run_case quota-all-exhausted
assert_eq "$CASE_EXIT" 1 'quota-all-exhausted: exits 1'
assert_contains "$CASE_OUT" 'engine_unavailable: grok/grok-4.7' 'quota-all-exhausted: engine_unavailable on stdout'
assert_contains "$CASE_ERR" 'grok/grok-4.7=quota_exhausted' 'quota-all-exhausted: names grok reason'
assert_contains "$CASE_ERR" 'agy/gemini-4-hydrogen-low=quota_exhausted' 'quota-all-exhausted: names agy reason'
assert_contains "$CASE_ERR" 'cc-shim/glm-5.3=quota_exhausted' 'quota-all-exhausted: names glm reason'
lbm_calls_absent grok 'quota-all-exhausted'
lbm_calls_absent agy 'quota-all-exhausted'
lbm_calls_absent claude 'quota-all-exhausted'
lbm_calls_absent opencode 'quota-all-exhausted'
assert_contains "$CASE_ERR" 'local-busy-fallback: from=local/qwen#qwen_local reason=no_free_slot to=none skipped=' 'quota-all-exhausted: one stderr line names from, reason and every skipped candidate'

# (9) order comes from the published list: swapping the first two rows changes the seat.
lbm_clear_pool
lbm_fresh_quota_dir
lbm_pool_rows '[{"runner":"grok","model":"grok-4.7","hint":"test grok"},{"runner":"agy","model":"gemini-4-hydrogen-low","hint":"test agy"}]'
run_case order-grok-first
assert_eq "$CASE_EXIT" 0 'order-grok-first: exits 0'
"$REAL_NODE" -e 'const o=JSON.parse(process.argv[1]);if(o.runner!=="grok"||o.model!=="grok-4.7"||o.fell_back?.to_rung!=="grok/grok-4.7")process.exit(1)' "$CASE_JSON"   || fail 'order-grok-first: published first row grok selected'
lbm_pool_rows '[{"runner":"agy","model":"gemini-4-hydrogen-low","hint":"test agy"},{"runner":"grok","model":"grok-4.7","hint":"test grok"}]'
run_case order-agy-first
assert_eq "$CASE_EXIT" 0 'order-agy-first: exits 0'
case "$CASE_OUT" in 'actual_engine: agy/gemini-4-hydrogen-low'*) ;; *) fail "order-agy-first: swapped first row is agy: $(printf '%s' "$CASE_OUT" | head -n 1)" ;; esac
"$REAL_NODE" -e 'const o=JSON.parse(process.argv[1]);if(o.runner!=="agy"||o.model!=="gemini-4-hydrogen-low"||o.fell_back?.to_rung!=="agy/gemini-4-hydrogen-low")process.exit(1)' "$CASE_JSON"   || fail 'order-agy-first: swapped published order selected agy (not a hardcoded engine)'
lbm_calls_absent grok 'order-agy-first'

# (9-mutant) hardcoding grok first makes the swapped-order case turn red.
lbm_mutant_tree() {
  local t="$TEST_TMP/lbm-mutant" e b
  rm -rf "$t"; mkdir -p "$t/scripts"
  for e in "$REPO_ROOT"/*; do
    b="${e##*/}"
    case "$b" in scripts|.git|.scratch|.target-local|.autopilot-worktree*) ;; *) ln -s "$e" "$t/$b" ;; esac
  done
  for e in "$REPO_ROOT/scripts"/*; do
    b="${e##*/}"
    [ "$b" = "dispatch-hetero.sh" ] && continue
    ln -s "$e" "$t/scripts/$b"
  done
  printf '%s' "$t"
}
LBM_MUT="$(lbm_mutant_tree)"
sed_mutant "$REPO_ROOT/scripts/dispatch-hetero.sh" "$LBM_MUT/scripts/dispatch-hetero.sh"   's|const rows = Array.isArray(pool.cloud) ? pool.cloud : \[\];|const rows = (Array.isArray(pool.cloud) ? pool.cloud : []).slice().sort((a,b)=>(a.runner==="grok"?-1:1)-(b.runner==="grok"?-1:1));|'
chmod +x "$LBM_MUT/scripts/dispatch-hetero.sh"
lbm_pool_rows '[{"runner":"agy","model":"gemini-4-hydrogen-low","hint":"test agy"},{"runner":"grok","model":"grok-4.7","hint":"test grok"}]'
LBM_SAVE_SCRIPT="$SCRIPT"
SCRIPT="$LBM_MUT/scripts/dispatch-hetero.sh"
run_case order-agy-first-mutant
SCRIPT="$LBM_SAVE_SCRIPT"
if "$REAL_NODE" -e 'const o=JSON.parse(process.argv[1]);process.exit(o.runner==="agy"&&o.model==="gemini-4-hydrogen-low"?0:1)' "$CASE_JSON"; then
  fail 'mutant: hardcoding grok first must make the swapped-order selection differ (expected grok, test should go red)'
fi
"$REAL_NODE" -e 'const o=JSON.parse(process.argv[1]);if(o.runner!=="grok")process.exit(1)' "$CASE_JSON"   || fail 'mutant: hardcoded grok first selected grok on the swapped list'
lbm_clear_pool

# (10) MiniMax listed and allowed by data class is selectable; private repo refuses it and records the reason.
lbm_fresh_quota_dir
lbm_pool_rows '[{"runner":"cc-shim","model":"MiniMax-M3","endpoint":"minimax","hint":"test minimax"}]'
run_case minimax-allowed
assert_eq "$CASE_EXIT" 0 'minimax-allowed: dispatch exits 0'
case "$CASE_OUT" in 'actual_engine: cc-shim/MiniMax-M3'*) ;; *) fail "minimax-allowed: selected MiniMax: $(printf '%s' "$CASE_OUT" | head -n 1)" ;; esac
"$REAL_NODE" -e '
const o=JSON.parse(process.argv[1]);
const fb=o.fell_back;
if(o.runner!=="cc-shim"||o.model!=="MiniMax-M3"){console.error("DIAG: runner="+o.runner+" model="+o.model);process.exit(1);}
if(!fb||fb.to_rung!=="cc-shim/MiniMax-M3"){console.error("DIAG: fell_back="+JSON.stringify(fb));process.exit(2);}
' "$CASE_JSON" || fail 'minimax-allowed: result selects cc-shim/MiniMax-M3 (listed MiniMax is not excluded)'
LBM_COMMIT_SHA="$("$REAL_NODE" -e 'process.stdout.write(String(JSON.parse(process.argv[1]).commit||""))' "$CASE_JSON")"
LBM_COMMIT_MSG=""
[ -n "$LBM_COMMIT_SHA" ] && LBM_COMMIT_MSG="$(git -C "$SBX" log -1 --format=%s "$LBM_COMMIT_SHA" 2>/dev/null || true)"
[ -n "$LBM_COMMIT_MSG" ] || fail 'minimax-allowed: the cc-shim worker ran and left a commit'
assert_contains "$LBM_COMMIT_MSG" 'stub minimax change' 'minimax-allowed: claude stub was the MiniMax worker'

lbm_fresh_quota_dir
lbm_pool_rows '[{"runner":"cc-shim","model":"MiniMax-M3","endpoint":"minimax","hint":"test minimax"},{"runner":"agy","model":"gemini-4-hydrogen-low","hint":"test agy"}]'
run_case minimax-private LBM_BLOCK_MINIMAX_PRIVATE=1
assert_eq "$CASE_EXIT" 0 'minimax-private: next candidate completes the dispatch'
lbm_calls_absent claude 'minimax-private'
case "$CASE_OUT" in 'actual_engine: agy/gemini-4-hydrogen-low'*) ;; *) fail "minimax-private: MiniMax blocked, agy selected: $(printf '%s' "$CASE_OUT" | head -n 1)" ;; esac
assert_contains "$CASE_ERR" 'cc-shim/MiniMax-M3=data_class_refused' 'minimax-private: stderr records the data-class reason'
"$REAL_NODE" -e '
const o=JSON.parse(process.argv[1]);
const fb=o.fell_back;
if(o.runner!=="agy"||o.model!=="gemini-4-hydrogen-low"){console.error("DIAG: runner="+o.runner+" model="+o.model);process.exit(1);}
if(!fb||fb.to_rung!=="agy/gemini-4-hydrogen-low"){console.error("DIAG: fell_back="+JSON.stringify(fb));process.exit(2);}
if(!Array.isArray(fb.skipped)||fb.skipped.length!==1||fb.skipped[0]!=="cc-shim/MiniMax-M3=data_class_refused"){console.error("DIAG: skipped="+JSON.stringify(fb&&fb.skipped));process.exit(3);}
' "$CASE_JSON" || fail 'minimax-private: result records skipped cc-shim/MiniMax-M3=data_class_refused'
lbm_clear_pool

# (11) a claude-native row is selectable: _fb_runner_bin maps it to `claude`,
# so the fake claude on PATH is not skipped as binary_not_found.
lbm_fresh_quota_dir
lbm_pool_rows '[{"runner":"claude-native","model":"claude-sonnet-4-6","hint":"test claude-native"}]'
run_case cnative-selected
assert_eq "$CASE_EXIT" 0 'claude-native-selected: dispatch exits 0'
case "$CASE_OUT" in 'actual_engine: claude-native/claude-sonnet-4-6'*) ;; *) fail "claude-native-selected stdout names the claude-native seat: $(printf '%s' "$CASE_OUT" | head -n 1)" ;; esac
"$REAL_NODE" -e 'const o=JSON.parse(process.argv[1]); if(o.runner!=="claude-native"||o.model!=="claude-sonnet-4-6") process.exit(1)' "$CASE_JSON" \
  || fail 'claude-native-selected: result selects claude-native/claude-sonnet-4-6'
assert_contains "$CASE_ERR" 'local-busy-fallback: from=local/qwen#qwen_local reason=no_free_slot to=claude-native/claude-sonnet-4-6 skipped=none' 'claude-native-selected: one handover line names the claude-native seat'
lbm_assert_effort claude '--model claude-sonnet-4-6' 'claude-native-selected'
lbm_clear_pool

# (12) a grok row with effort high survives the fresh low-tier quota record:
# the quota check is effort-scoped, so the high seat is picked and the stub
# is sent --reasoning-effort high, not the low default.
lbm_fresh_quota_dir
lbm_record_quota grok grok-4.7 low @none "$NOW_ISO" 3600 \
  || fail 'grok-row-effort: official capability-state record wrote the exhausted grok/low row'
lbm_pool_rows '[{"runner":"grok","model":"grok-4.7","effort":"high","hint":"test grok high"}]'
run_case grok-row-effort
assert_eq "$CASE_EXIT" 0 'grok-row-effort: dispatch exits 0'
case "$CASE_OUT" in 'actual_engine: grok/grok-4.7'*) ;; *) fail "grok-row-effort stdout names grok: $(printf '%s' "$CASE_OUT" | head -n 1)" ;; esac
"$REAL_NODE" -e 'const o=JSON.parse(process.argv[1]); if(o.effort!=="high") process.exit(1)' "$CASE_JSON" \
  || fail 'grok-row-effort: result effort is high'
lbm_assert_effort grok '--reasoning-effort high' 'grok-row-effort'
assert_not_contains "$(cat "$TEST_TMP/bin/grok-calls.log" 2>/dev/null || true)" '--reasoning-effort low' 'grok-row-effort: grok was not sent the low default'
lbm_clear_pool

# (13) a row without effort keeps the established runner default (grok -> low).
lbm_fresh_quota_dir
lbm_pool_rows '[{"runner":"grok","model":"grok-4.7","hint":"test grok no effort"}]'
run_case grok-row-no-effort
assert_eq "$CASE_EXIT" 0 'grok-row-no-effort: dispatch exits 0'
"$REAL_NODE" -e 'const o=JSON.parse(process.argv[1]); if(o.effort!=="low") process.exit(1)' "$CASE_JSON" \
  || fail 'grok-row-no-effort: result effort stays the low default'
lbm_assert_effort grok '--reasoning-effort low' 'grok-row-no-effort'
lbm_clear_pool

# (14) codex row effort is not overwritten by the codex low default.
lbm_fresh_quota_dir
lbm_pool_rows '[{"runner":"codex","model":"gpt-6.1-terra","effort":"high","hint":"test codex high"}]'
run_case codex-row-effort
assert_eq "$CASE_EXIT" 0 'codex-row-effort: dispatch exits 0'
case "$CASE_OUT" in 'actual_engine: codex/gpt-6.1-terra'*) ;; *) fail "codex-row-effort stdout names codex: $(printf '%s' "$CASE_OUT" | head -n 1)" ;; esac
"$REAL_NODE" -e 'const o=JSON.parse(process.argv[1]); if(o.effort!=="high") process.exit(1)' "$CASE_JSON" \
  || fail 'codex-row-effort: result effort is high'
lbm_assert_effort codex 'model_reasoning_effort="high"' 'codex-row-effort'
lbm_clear_pool

# (15) opencode row effort is not overwritten by the opencode default variant.
lbm_fresh_quota_dir
lbm_pool_rows '[{"runner":"opencode","model":"opencode-go/beam-free","effort":"high","hint":"test opencode high"}]'
run_case opencode-row-effort
assert_eq "$CASE_EXIT" 0 'opencode-row-effort: dispatch exits 0'
case "$CASE_OUT" in 'actual_engine: opencode/opencode-go/beam-free'*) ;; *) fail "opencode-row-effort stdout names opencode: $(printf '%s' "$CASE_OUT" | head -n 1)" ;; esac
"$REAL_NODE" -e 'const o=JSON.parse(process.argv[1]); if(o.effort!=="high") process.exit(1)' "$CASE_JSON" \
  || fail 'opencode-row-effort: result effort is high'
lbm_assert_effort opencode '--variant high' 'opencode-row-effort'
lbm_clear_pool

finalize_test
