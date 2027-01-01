# fast-gate: full-only (over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# Fleet-Task 01MAF5TRCK0CETR6Q0D2DNC9CF — the local-busy fallback CHAIN: when a cloud seat
# chosen by local_busy_fallback dies engine_unavailable (quota_exhausted / rate_limited /
# overloaded / auth_failed) and left NOTHING behind (no commit, no file change), the dispatch
# continues on the NEXT cloud candidate with that candidate pinned; each hop re-runs the same
# per-candidate checks, each engine runs at most once, every failed rung lands in
# fell_back.skipped as runner/model=reason, and only one result JSON is printed. The cursor
# CLI's own quota death (`ActionRequiredError: ... out of usage` line) classifies
# quota_exhausted and records the quota with the same runner/model/effort/endpoint tuple
# _fb_quota_exhausted queries, so the NEXT dispatch skips that seat up front. A dispatch whose
# worker only QUOTED the phrase never classifies as quota. A candidate with changes or commits
# stops the chain (worktree kept); a private-repo data-class refusal still refuses every hop.
# Stub claude / grok / cursor-agent / agy / slot probe only. No live CLI and no HTTP endpoint.
. "$(dirname "$0")/lib.sh"
# The MiniMax seat in a throwaway repo is refused by the CN repo allowlist (cn-limit.js); this
# suite tests the chain, not that rule, so it uses the product's own test switch.
export AUTOPILOT_TEST_CN_GATE_OFF=1
pin_fake_build_host
install_cli_sentinels
LBN_FLEET="$TEST_TMP/lbn-fleet-open"
cat > "$LBN_FLEET" <<'EOF'
#!/bin/sh
if [ "${1:-}" = "feed" ] && [ "${2:-}" = "show" ]; then
  if [ -n "${LBN_POOL_FEED_FILE:-}" ] && [ -f "$LBN_POOL_FEED_FILE" ]; then
    "$LBN_REAL_NODE" -e 'const fs=require("fs");const d=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));process.stdout.write(JSON.stringify({entries:[{name:"fleet.model-pool",payload:JSON.stringify(d)}]})+"\n")' "$LBN_POOL_FEED_FILE"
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
chmod +x "$LBN_FLEET"
export FLEET_BIN="$LBN_FLEET" AUTOPILOT_FLEET_TASK=01MAF5TRCK0CETR6Q0D2DNC9CF
TEST_NAME="dispatch-hetero-local-busy-next"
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
export AUTOPILOT_GROK_EFFORT_PROBE=0   # grok_effort_clamp uses the static table
export AUTOPILOT_ENDPOINT_PREPROBE=off # the minimax stub URL is not a real HTTP endpoint
export AUTOPILOT_NONCLAUDE_HOME_DENY=0 # no nested user namespaces in this sandbox
export AUTOPILOT_ENDPOINT_MINIMAX_TOKEN=fake-test-minimax-token
export CLAUDE_CODE_OAUTH_TOKEN=fake-test-oauth-token
# No cursor broker socket where the suite looks for one: the cursor seat runs the
# local CLI arm (CURSOR_LOCAL=1), which execs the cursor-agent stub directly.
export AUTOPILOT_CURSOR_BROKER_SOCK="$TEST_TMP/no-such-cursor-broker.sock"

REAL_NODE="$(command -v node)"
REAL_BASH="$(command -v bash)"
# The dispatch's private dirs (runs/manifests, scratch) go through scripts/lib/runtime-paths.js,
# which refuses any chain below a parent not owned by this user or root. Some sandboxes make
# the whole ambient TMPDIR chain unusable; pick the first candidate the check accepts.
lbn_private_ok() { # $1 = candidate runs dir
  "$REAL_NODE" -e '
    const rp = require(process.argv[1]);
    const env = Object.assign({}, process.env, { AUTOPILOT_DISPATCH_RUNS_DIR: process.argv[2] });
    const r = rp.evaluateRunsDir(env);
    process.exit(r.decision === "refuse" ? 1 : 0);
  ' "$REPO_ROOT/scripts/lib/runtime-paths.js" "$1" 2>/dev/null
}
LBN_PRIVATE_BASE=""
for _cand in "${TMPDIR:-/tmp}" /dev/shm "$HOME"; do
  [ -n "$_cand" ] && [ -d "$_cand" ] && [ -w "$_cand" ] || continue
  if lbn_private_ok "$_cand/lbn-runs-probe"; then LBN_PRIVATE_BASE="$_cand"; break; fi
done
if [ -z "$LBN_PRIVATE_BASE" ]; then
  echo "FAIL: no usable private-dir base (runs/manifests) found" >&2
  exit 1
fi
unset _cand
LBN_RUNS_BASE="$(mktemp -d "$LBN_PRIVATE_BASE/lbn-runs-XXXXXX")" \
  || { echo "FAIL: cannot create the runs base under $LBN_PRIVATE_BASE" >&2; exit 1; }
export TMPDIR="$LBN_PRIVATE_BASE/lbn-tmp-$$"
mkdir -p "$TMPDIR"
cleanup_lbn_private() { # chain lib.sh's EXIT trap: clean the private bases, then TEST_TMP
  if [ "${LBN_KEEP:-}" = "1" ]; then
    printf 'LBN_KEEP: TEST_TMP=%s LBN_RUNS_BASE=%s TMPDIR=%s\n' "$TEST_TMP" "$LBN_RUNS_BASE" "$TMPDIR" >&2
    return 0
  fi
  if [ "$BASHPID" = "$__TEST_TOP_BASHPID" ]; then
    rm -rf "$LBN_RUNS_BASE" 2>/dev/null || true
    case "${TMPDIR:-}" in "$LBN_PRIVATE_BASE"/lbn-tmp-*) rm -rf "$TMPDIR" ;; esac
  fi
  cleanup_test_tmp
}
trap cleanup_lbn_private EXIT
export AUTOPILOT_STRIKE_WRITER=off ENGINE_CAPABILITY_DIR="$TEST_TMP/capabilities"
export AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/session-mode"
export DISPATCH_DETACH=0 AUTOPILOT_SETTLE_MS=0 DISPATCH_QUIET=1
mkdir -p "$ENGINE_CAPABILITY_DIR"

# Stub claude worker (the cc-shim/MiniMax seat): commits its proof file. When an exit-sidecar
# probe path is planted (bg chain tests), it also records whether the run's .exit already
# exists the moment this seat STARTS — the deferred sidecar must still be absent there.
cat > "$TEST_TMP/bin/claude" <<'EOF_CLAUDE'
#!/usr/bin/bash
printf 'claude %s\n' "$*" >> "${0%/*}/claude-calls.log"
if [ -s "${0%/*}/lbn-exit-path" ]; then
  if [ -e "$(cat "${0%/*}/lbn-exit-path")" ]; then
    echo present > "${0%/*}/lbn-midflight-exit"
  else
    echo absent > "${0%/*}/lbn-midflight-exit"
  fi
fi
if [ -f "${0%/*}/lbn-claude-slow" ]; then sleep 4; fi
printf 'minimax chain fixture\n' > minimax-result.txt
git add minimax-result.txt
git -c user.email=t@t -c user.name=t commit -q -m 'stub minimax chain change'
printf '%s' '{"type":"result","is_error":false,"result":"ok"}'
EOF_CLAUDE
chmod +x "$TEST_TMP/bin/claude"

# Stub grok worker: default mode dies with a quota line the generic classifier knows;
# "dirty" mode leaves an uncommitted change behind before dying (chain must stop).
cat > "$TEST_TMP/bin/grok" <<'EOF_GROK'
#!/usr/bin/bash
printf 'grok %s\n' "$*" >> "${0%/*}/grok-calls.log"
case "$1" in
  --version) echo 'grok-cli 9.9.9 (test stub)'; exit 0 ;;
esac
if [ -f "${0%/*}/lbn-grok-dirty" ]; then
  printf 'grok half-done work\n' > grok-partial.txt
  git add grok-partial.txt
  echo 'grok stub: dying with uncommitted work' >&2
  exit 1
fi
if [ -f "${0%/*}/lbn-grok-slow" ]; then sleep 4; fi
echo 'grok stub: quota exceeded for this account' >&2
exit 1
EOF_GROK
chmod +x "$TEST_TMP/bin/grok"

# Stub cursor-agent (local cursor arm): default mode prints the CLI's own quota death line;
# "prose" mode has the implementer merely quoting the phrase — never the CLI's own line shape.
cat > "$TEST_TMP/bin/cursor-agent" <<'EOF_CURSOR'
#!/usr/bin/bash
printf 'cursor-agent %s\n' "$*" >> "${0%/*}/cursor-calls.log"
case "$1" in
  --version) echo 'cursor-agent 9.9.9 (test stub)'; exit 0 ;;
esac
cat > /dev/null   # consume the prompt on stdin
if [ -f "${0%/*}/lbn-cursor-prose" ]; then
  printf 'I saw the CLI print: ActionRequiredError: You are out of usage. — we are out of usage today\n'
else
  printf 'ActionRequiredError: Increase limits for faster responses You are out of usage. Switch to Auto, or increase your limit to continue.\n'
fi
exit 1
EOF_CURSOR
chmod +x "$TEST_TMP/bin/cursor-agent"

# Stub codex / agy / opencode: preflight and later pool candidates must never hit the sentinel.
cat > "$TEST_TMP/bin/codex" <<'EOF_CODEX'
#!/usr/bin/bash
printf 'codex %s\n' "$*" >> "${0%/*}/codex-calls.log"
case "$*" in
  *"exec --help"*) printf -- '--dangerously-bypass-approvals-and-sandbox\n--dangerously-bypass-hook-trust\n'; exit 0 ;;
  *"--version"*) echo 'codex-cli 9.9.9 (test stub)'; exit 0 ;;
esac
printf 'codex chain fixture\n' > codex-result.txt
git add codex-result.txt
git -c user.email=t@t -c user.name=t commit -q -m 'stub codex chain'
EOF_CODEX
chmod +x "$TEST_TMP/bin/codex"
cat > "$TEST_TMP/bin/agy" <<'EOF_AGY'
#!/usr/bin/bash
printf 'agy %s\n' "$*" >> "${0%/*}/agy-calls.log"
if [ "${1:-}" = "--version" ]; then echo 'agy 1.1.10'; exit 0; fi
if [ "${1:-}" = "models" ]; then printf 'gemini-4-hydrogen-low\tHydrogen\n'; exit 0; fi
case " $* " in *" --input-format "*) cat >/dev/null ;; esac
printf 'agy chain fixture\n' > agy-result.txt
git add agy-result.txt
git -c user.email=t@t -c user.name=t commit -q -m 'stub agy chain'
printf '%s\n' '{"event":"result","result":{"status":"SUCCESS","response":"ok"}}'
EOF_AGY
chmod +x "$TEST_TMP/bin/agy"
cat > "$TEST_TMP/bin/opencode" <<'EOF_OPENCODE'
#!/usr/bin/bash
printf 'opencode %s\n' "$*" >> "${0%/*}/opencode-calls.log"
if [ "${1:-}" = "--version" ]; then echo 'opencode 1.0.0'; exit 0; fi
printf 'opencode chain fixture\n' > opencode-result.txt
git add opencode-result.txt
git -c user.email=t@t -c user.name=t commit -q -m 'stub opencode chain'
printf 'ok\n'
EOF_OPENCODE
chmod +x "$TEST_TMP/bin/opencode"

# Stub node: the local slot probe (always full), the CN gate and the data-class lane check.
cat > "$TEST_TMP/bin/node" <<'EOF_NODE'
#!/usr/bin/env bash
if [[ "${1:-}" == *"runner-binary.js"* ]] && [ -f "${0%/*}/lbn-needs-fail" ]; then
  for _lb_a in "$@"; do
    if [ "$_lb_a" = "cc-shim" ]; then
      echo 'runner-binary: stub needs refusal for cc-shim' >&2
      exit 1
    fi
  done
fi
if [[ "${1:-}" == *"local-impl-slot.js" ]]; then
  _lbn_slot_default='{"choose":false,"reason":"no_free_slot","detail":"all_full","local_lease":{"status":null},"local_slots":{"free":0}}'
  printf '%s\n' "${LBN_SLOT_RESULT:-$_lbn_slot_default}"
  exit 0
fi
if [[ " $* " == *"cn-model-dispatch-gate.js"* ]]; then
  # env probe (case 13): record ONLY the three chain-marker variables a child process
  # spawned by the dispatch actually may carry, keyed by the gate invocation args
  # (one "=== args" section per call). The whole environment is deliberately NOT dumped.
  { printf '=== '; printf '%s ' "$@"; printf '\n'; env | grep -E '^(AUTOPILOT_LOCAL_BUSY_NEXT|AUTOPILOT_LOCAL_BUSY_NEXT_EFFORT|AUTOPILOT_LOCAL_BUSY_NEXT_USER_EFFORT)=' || true; } >> "${0%/*}/cn-gate-env.log" 2>/dev/null || true
  exit 0
fi
if [[ " $* " == *"data-class-policy.js"*"check-lane"* ]]; then
  # LBN_BLOCK_PRIVATE_CWD: the private cwd repo refuses MiniMax; the public --source-repo
  # clone allows it. A candidate check that only judges ONE repo never sees the refusal.
  if [ "${LBN_BLOCK_PRIVATE_CWD:-0}" = "1" ]; then
    _lbn_args=("$@")
    _lbn_pub_ok=0 _lbn_mini=0 _lbn_i=1
    while [ "$_lbn_i" -lt "${#_lbn_args[@]}" ]; do
      case "${_lbn_args[_lbn_i]}" in
        --repo-dir)
          [ -n "${LBN_PUBLIC_REPO:-}" ] && [ "${_lbn_args[_lbn_i+1]:-}" = "$LBN_PUBLIC_REPO" ] && _lbn_pub_ok=1
          _lbn_i=$((_lbn_i + 2)) ;;
        --engine|--model|--endpoint)
          case "${_lbn_args[_lbn_i+1]:-}" in *[Mm][Ii][Nn][Ii][Mm][Aa][Xx]*) _lbn_mini=1 ;; esac
          _lbn_i=$((_lbn_i + 2)) ;;
        *) _lbn_i=$((_lbn_i + 1)) ;;
      esac
    done
    if [ "$_lbn_mini" = "1" ] && [ "$_lbn_pub_ok" = "0" ]; then
      echo 'data-class-lane: private cwd repo refused MiniMax family=minimax (not allowed)' >&2
      exit 3
    fi
  fi
  if [ "${LBN_BLOCK_MINIMAX_PRIVATE:-0}" = "1" ]; then
    _lbn_block=0
    while [ "$#" -gt 0 ]; do
      case "$1" in
        --engine|--model|--endpoint)
          case "${2:-}" in *[Mm][Ii][Nn][Ii][Mm][Aa][Xx]*) _lbn_block=1 ;; esac
          shift 2 ;;
        *) shift ;;
      esac
    done
    if [ "$_lbn_block" = "1" ]; then
      echo 'data-class-lane: private lane refused MiniMax family=minimax (not allowed)' >&2
      exit 3
    fi
  fi
  exit 0
fi
if [ -z "${LBN_REAL_NODE:-}" ]; then
  _lb_self="${0%/*}"; _lb_old_ifs="$IFS"; IFS=:
  for _lb_p in $PATH; do
    [ "$_lb_p" = "$_lb_self" ] && continue
    [ -x "$_lb_p/node" ] && { LBN_REAL_NODE="$_lb_p/node"; break; }
  done
  IFS="$_lb_old_ifs"
fi
[ -n "${LBN_REAL_NODE:-}" ] || { echo "node stub: no real node found" >&2; exit 127; }
exec "$LBN_REAL_NODE" "$@"
EOF_NODE
chmod +x "$TEST_TMP/bin/node"
export LBN_REAL_NODE="$REAL_NODE"
cat > "$TEST_TMP/bin/bash" <<'EOF_BASH'
#!/usr/bin/bash
case "${1:-}" in
  */resolve-endpoint.sh)
    printf 'resolve-endpoint %s\n' "$*" >> "${0%/*}/ep-calls.log"
    if [ -f "${0%/*}/lbn-ep-fail" ]; then
      printf '%s\n' '{"name":"minimax","ready":false,"missing":["AUTOPILOT_ENDPOINT_MINIMAX_TOKEN"]}'
      exit 1
    fi
    if [ -f "${0%/*}/lbn-ep-delay" ]; then sleep 3; fi
    printf '%s\n' '{"name":"minimax","base_url":"https://minimax.example.test","base_url_source":"stub","token_env":"AUTOPILOT_ENDPOINT_MINIMAX_TOKEN","token_present":true,"url_safe":true,"transport_security":"tls","ready":true,"missing":[],"source":"autopilot-namespace"}'
    exit 0 ;;
esac
for _lb_c in "${LBN_REAL_BASH:-}" /usr/bin/bash /bin/bash; do
  [ -n "$_lb_c" ] && [ -x "$_lb_c" ] && exec "$_lb_c" "$@"
done
echo "bash stub: no real bash found" >&2
exit 127
EOF_BASH
chmod +x "$TEST_TMP/bin/bash"
export LBN_REAL_BASH="$REAL_BASH"

# run_case <tag> [env-assignments...] — leaves CASE_EXIT / CASE_OUT / CASE_ERR / CASE_JSON.
run_case() {
  local tag="$1"; shift
  local runs="$LBN_RUNS_BASE/$tag"
  rm -rf "$runs"; mkdir -p "$runs"
  # Worker stubs run under env -i, so per-case modes travel as marker files next to
  # the stubs, not as environment variables.
  rm -f "$TEST_TMP/bin/lbn-grok-dirty" "$TEST_TMP/bin/lbn-cursor-prose" \
    "$TEST_TMP/bin/lbn-grok-slow" "$TEST_TMP/bin/lbn-exit-path" "$TEST_TMP/bin/lbn-midflight-exit" \
    "$TEST_TMP/bin/lbn-claude-slow" "$TEST_TMP/bin/lbn-ep-fail" "$TEST_TMP/bin/lbn-ep-delay" \
    "$TEST_TMP/bin/lbn-needs-fail"
  local _lbn_a
  for _lbn_a in "$@"; do
    case "$_lbn_a" in
      LBN_GROK_MODE=dirty) : > "$TEST_TMP/bin/lbn-grok-dirty" ;;
      LBN_GROK_MODE=slow) : > "$TEST_TMP/bin/lbn-grok-slow" ;;
      LBN_CURSOR_MODE=prose) : > "$TEST_TMP/bin/lbn-cursor-prose" ;;
      LBN_EXIT_PROBE=*) printf '%s\n' "${_lbn_a#LBN_EXIT_PROBE=}" > "$TEST_TMP/bin/lbn-exit-path" ;;
    esac
  done
  rm -f "$TEST_TMP/bin/grok-calls.log" "$TEST_TMP/bin/agy-calls.log" \
    "$TEST_TMP/bin/claude-calls.log" "$TEST_TMP/bin/opencode-calls.log" \
    "$TEST_TMP/bin/codex-calls.log" "$TEST_TMP/bin/cursor-calls.log" \
    "$TEST_TMP/bin/cn-gate-env.log" "$TEST_TMP/bin/ep-calls.log"
  rm -f "$HOME/.autopilot/model-pool.cache.json"
  CASE_EXIT=0
  (cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$runs" "$@" \
    "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --grok-bin "$TEST_TMP/bin/grok" \
    --codex-bin "$TEST_TMP/bin/codex" --agy-bin "$TEST_TMP/bin/agy" \
    --opencode-bin "$TEST_TMP/bin/opencode" --cursor-bin "$TEST_TMP/bin/cursor-agent" \
    --branch "feat/lbn-$tag" --prompt-file "$PROMPT" ${LBN_EXTRA_ARGS+"${LBN_EXTRA_ARGS[@]}"}) \
    </dev/null >"$TEST_TMP/$tag.out" 2>"$TEST_TMP/$tag.err" || CASE_EXIT=$?
  CASE_OUT="$(cat "$TEST_TMP/$tag.out")"
  CASE_ERR="$(cat "$TEST_TMP/$tag.err")"
  CASE_JSON="$(printf '%s\n' "$CASE_OUT" | "$REAL_NODE" -e 'let s="";process.stdin.on("data",x=>s+=x).on("end",()=>{const o=s.trim().split(/\r?\n/).filter(x=>x.startsWith("{")).map(JSON.parse).pop();process.stdout.write(JSON.stringify(o||{}))})')"
  # keep the case logs beside the run artifacts (survive under LBN_KEEP=1 for debugging)
  cp -f "$TEST_TMP/$tag.out" "$TEST_TMP/$tag.err" "$runs/" 2>/dev/null || true
  if [ -n "${LBN_DEBUG:-}" ]; then
    echo "=== DEBUG $tag stdout ==="; cat "$TEST_TMP/$tag.out"
    echo "=== DEBUG $tag stderr (tail 60) ==="; tail -n 60 "$TEST_TMP/$tag.err"
  fi
}

lbn_pool_rows() { # $1 = JSON array of cloud implementer rows
  "$REAL_NODE" -e '
const fs=require("fs");
const rows=JSON.parse(process.argv[2]);
const doc={schema:"fleet.model-pool/1",version:1,role_pools:{implementer:{cloud:rows,local:[]}}};
fs.writeFileSync(process.argv[1],JSON.stringify(doc));
' "$TEST_TMP/pool-doc.json" "$1" || fail "could not write fake pool doc: $1"
  export LBN_POOL_FEED_FILE="$TEST_TMP/pool-doc.json"
}
lbn_clear_pool() { unset LBN_POOL_FEED_FILE; }
lbn_fresh_quota_dir() {
  rm -rf "$ENGINE_CAPABILITY_DIR"; mkdir -p "$ENGINE_CAPABILITY_DIR"
}
lbn_record_quota() { # runner model effort endpoint|@none observed_at ttl_seconds — the official write path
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
lbn_calls_absent() { # log basename, case label
  if [ -s "$TEST_TMP/bin/$1-calls.log" ]; then
    fail "$2: $1 stub was invoked ($(wc -l < "$TEST_TMP/bin/$1-calls.log") calls)"
  fi
}
lbn_calls_count() { # log basename, expected count, case label
  local n=0
  [ -f "$TEST_TMP/bin/$1-calls.log" ] && n="$(wc -l < "$TEST_TMP/bin/$1-calls.log")"
  [ "$n" = "$2" ] || fail "$3: $1 stub calls = $n, expected $2"
}
lbn_cursor_record_absent() { # case label — the official query _fb_quota_exhausted runs
  local eff out
  for eff in default low high; do
    out="$("$REAL_NODE" "$REPO_ROOT/scripts/engine-capability-state.js" current \
      --runner cursor --model cursor-grok-4.6-low --role implementer --effort "$eff" \
      --endpoint @none --store "$ENGINE_CAPABILITY_DIR" 2>/dev/null || true)"
    if printf '%s' "$out" | "$REAL_NODE" -e 'let s="";process.stdin.on("data",x=>s+=x).on("end",()=>{try{const d=JSON.parse(s);process.exit(d&&d.capability&&d.capability.quota&&d.capability.quota.status==="exhausted"?0:1)}catch{process.exit(1)}})'; then
      fail "$1: cursor quota record exists (effort=$eff) but must not"
      return 0
    fi
  done
}

# The three-seat list from the incident: grok and cursor are quota-dead, minimax is healthy.
lbn_pool_rows '[{"runner":"grok","model":"grok-4.7","hint":"test grok"},{"runner":"cursor","model":"cursor-grok-4.6-low","hint":"test cursor"},{"runner":"cc-shim","model":"MiniMax-M3","endpoint":"minimax","hint":"test minimax"}]'

# (1) grok dies quota, cursor dies with the CLI quota line, minimax completes: one dispatch,
#     skipped carries the first two with reasons, requested branch name, no leftover trees.
lbn_fresh_quota_dir
run_case chain
assert_eq "$CASE_EXIT" 0 'chain: the dispatch completes on the third candidate'
"$REAL_NODE" -e '
const o=JSON.parse(process.argv[1]);
if(o.runner!=="cc-shim"||o.model!=="MiniMax-M3"){console.error("DIAG: runner="+o.runner+" model="+o.model);process.exit(1);}
if(o.branch!=="feat/lbn-chain"){console.error("DIAG: branch="+o.branch);process.exit(2);}
const fb=o.fell_back;
if(!fb){console.error("DIAG: no fell_back");process.exit(3);}
if(JSON.stringify(fb.skipped||[])!==JSON.stringify(["grok/grok-4.7=quota_exhausted","cursor/cursor-grok-4.6-low=quota_exhausted"])){console.error("DIAG: skipped="+JSON.stringify(fb.skipped));process.exit(4);}
if(fb.to_rung!=="cc-shim/MiniMax-M3"){console.error("DIAG: to_rung="+fb.to_rung);process.exit(5);}
if(fb.from_runner!=="local"){console.error("DIAG: from="+fb.from_runner);process.exit(6);}
' "$CASE_JSON" || fail "chain: result selects minimax on the requested branch with both failures in fell_back.skipped: $CASE_JSON"
lbn_calls_count grok 1 'chain'
lbn_calls_count cursor 1 'chain'
lbn_calls_count claude 1 'chain'
# The success tree is removed at closeout too (bcf78499e8): archived first, ref and branch keep it.
LBN_WT_COUNT="$(git -C "$SBX" worktree list --porcelain | grep '^worktree' | grep -c 'hetero-feat-lbn-chain')"
assert_eq "$LBN_WT_COUNT" 0 'chain: no worktree remains (failed hops reaped, success tree closed out)'
"$REAL_NODE" -e '
const o=JSON.parse(process.argv[1]);
if(o.worktree_removed!==true||o.worktree_archive_commit!==o.commit){console.error("DIAG: "+o.worktree_removed+" "+o.worktree_archive_commit);process.exit(1);}
' "$CASE_JSON" || fail 'chain: the closed-out success tree is archived at the reported commit'
LBN_BRANCH_COUNT="$(git -C "$SBX" branch --list 'feat/lbn-chain*' | wc -l)"
assert_eq "$LBN_BRANCH_COUNT" 1 'chain: exactly the requested branch remains (failed hops reaped)'
LBN_COMMIT_SHA="$("$REAL_NODE" -e 'process.stdout.write(String(JSON.parse(process.argv[1]).commit||""))' "$CASE_JSON")"
LBN_COMMIT_MSG=""
[ -n "$LBN_COMMIT_SHA" ] && LBN_COMMIT_MSG="$(git -C "$SBX" log -1 --format=%s "$LBN_COMMIT_SHA" 2>/dev/null || true)"
assert_contains "$LBN_COMMIT_MSG" 'stub minimax chain change' 'chain: the final worker was the minimax stub on the requested branch'
assert_contains "$CASE_ERR" 'local-busy-next: grok/grok-4.7 unavailable (quota_exhausted); trying cursor/cursor-grok-4.6-low' 'chain: the handover line names grok to cursor'
assert_contains "$CASE_ERR" 'local-busy-next: cursor/cursor-grok-4.6-low unavailable (quota_exhausted); trying cc-shim/MiniMax-M3' 'chain: the handover line names cursor to minimax'

# (2) the next dispatch skips grok and cursor UP FRONT from the records part A wrote:
#     neither stub is invoked, minimax is picked by the first selection directly.
lbn_pool_rows '[{"runner":"grok","model":"grok-4.7","hint":"test grok"},{"runner":"cursor","model":"cursor-grok-4.6-low","hint":"test cursor"},{"runner":"cc-shim","model":"MiniMax-M3","endpoint":"minimax","hint":"test minimax"}]'
run_case next-dispatch
assert_eq "$CASE_EXIT" 0 'next-dispatch: the dispatch completes'
lbn_calls_absent grok 'next-dispatch'
lbn_calls_absent cursor 'next-dispatch'
"$REAL_NODE" -e '
const o=JSON.parse(process.argv[1]);
const fb=o.fell_back;
if(o.runner!=="cc-shim"){console.error("DIAG: runner="+o.runner);process.exit(1);}
if(!fb||JSON.stringify(fb.skipped||[])!==JSON.stringify(["grok/grok-4.7=quota_exhausted","cursor/cursor-grok-4.6-low=quota_exhausted"])){console.error("DIAG: skipped="+JSON.stringify(fb&&fb.skipped));process.exit(2);}
' "$CASE_JSON" || fail 'next-dispatch: the quota records part A wrote skip both dead seats without invoking them'

# (3) every candidate quota-dead: engine_unavailable, non-zero exit, every reason listed.
lbn_fresh_quota_dir
LBN_NOW_ISO="$("$REAL_NODE" -e 'process.stdout.write(new Date().toISOString().replace(/\.\d{3}Z$/, "Z"))')"
lbn_record_quota cc-shim MiniMax-M3 default minimax "$LBN_NOW_ISO" 3600 \
  || fail 'all-dead: record minimax quota'
run_case all-dead
assert_eq "$CASE_EXIT" 1 'all-dead: exits 1'
"$REAL_NODE" -e '
const o=JSON.parse(process.argv[1]);
if(o.status!=="engine_unavailable"){console.error("DIAG: status="+o.status);process.exit(1);}
const fb=o.fell_back;
const want=JSON.stringify(["grok/grok-4.7=quota_exhausted","cursor/cursor-grok-4.6-low=quota_exhausted","cc-shim/MiniMax-M3=quota_exhausted"]);
if(!fb||JSON.stringify(fb.skipped||[])!==want){console.error("DIAG: skipped="+JSON.stringify(fb&&fb.skipped));process.exit(2);}
if(String(o.error||"").indexOf("local-busy fallback exhausted")<0){console.error("DIAG: error="+o.error);process.exit(3);}
' "$CASE_JSON" || fail 'all-dead: engine_unavailable lists every candidate reason'
assert_contains "$CASE_ERR" 'no usable candidate left: cc-shim/MiniMax-M3=quota_exhausted' 'all-dead: the stderr line names the remaining candidate reason'

# (4) the first engine leaves CHANGES behind: the chain stops, the worktree is kept.
lbn_fresh_quota_dir
run_case dirty-hop LBN_GROK_MODE=dirty
if [ "$CASE_EXIT" = 0 ]; then fail 'dirty-hop: a dirty failed hop must not complete the dispatch'; fi
lbn_calls_count grok 1 'dirty-hop'
lbn_calls_absent cursor 'dirty-hop'
lbn_calls_absent claude 'dirty-hop'
# The tree is removed at closeout (bcf78499e8); the changes must survive in its archive ref.
lbn_dirty_survives() { # $1 = result JSON, $2 = case label
  local ref
  ref="$("$REAL_NODE" -e 'const o=JSON.parse(process.argv[1]);process.stdout.write(o.worktree_removed===true?String(o.worktree_archive_ref||""):"")' "$1")"
  [ -n "$ref" ] || { fail "$2: the closed-out tree names its archive ref"; return 0; }
  assert_eq "$(git -C "$SBX" show "$ref:grok-partial.txt" 2>/dev/null)" 'grok half-done work' \
    "$2: the half-done change survives for inspection"
}
lbn_dirty_survives "$CASE_JSON" dirty-hop

# (5) the next candidate is refused for a private repo: the per-hop data-class check still
#     refuses — continuing the chain never bypasses the gate.
lbn_fresh_quota_dir
lbn_pool_rows '[{"runner":"grok","model":"grok-4.7","hint":"test grok"},{"runner":"cc-shim","model":"MiniMax-M3","endpoint":"minimax","hint":"test minimax"}]'
run_case private-next LBN_BLOCK_MINIMAX_PRIVATE=1
assert_eq "$CASE_EXIT" 1 'private-next: no usable candidate after the refusal, exits 1'
lbn_calls_absent claude 'private-next'
"$REAL_NODE" -e '
const o=JSON.parse(process.argv[1]);
if(o.status!=="engine_unavailable"){console.error("DIAG: status="+o.status);process.exit(1);}
const sk=(o.fell_back&&o.fell_back.skipped)||[];
if(JSON.stringify(sk)!==JSON.stringify(["grok/grok-4.7=quota_exhausted","cc-shim/MiniMax-M3=data_class_refused"])){console.error("DIAG: skipped="+JSON.stringify(sk));process.exit(2);}
' "$CASE_JSON" || fail 'private-next: the refusal is recorded, not bypassed'

# (6) an explicitly pinned engine stays pinned: quota death ends the round, no chain.
lbn_fresh_quota_dir
lbn_clear_pool
rm -f "$TEST_TMP/bin/grok-calls.log" "$TEST_TMP/bin/claude-calls.log" "$TEST_TMP/bin/cursor-calls.log"
CASE_EXIT=0
(cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$LBN_RUNS_BASE/pinned" \
  "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --grok-bin "$TEST_TMP/bin/grok" \
  --codex-bin "$TEST_TMP/bin/codex" --agy-bin "$TEST_TMP/bin/agy" \
  --opencode-bin "$TEST_TMP/bin/opencode" --cursor-bin "$TEST_TMP/bin/cursor-agent" \
  --runner grok --model grok-4.7 \
  --branch "feat/lbn-pinned" --prompt-file "$PROMPT") \
  </dev/null >"$TEST_TMP/pinned.out" 2>"$TEST_TMP/pinned.err" || CASE_EXIT=$?
CASE_OUT="$(cat "$TEST_TMP/pinned.out")"; CASE_ERR="$(cat "$TEST_TMP/pinned.err")"
CASE_JSON="$(printf '%s\n' "$CASE_OUT" | "$REAL_NODE" -e 'let s="";process.stdin.on("data",x=>s+=x).on("end",()=>{const o=s.trim().split(/\r?\n/).filter(x=>x.startsWith("{")).map(JSON.parse).pop();process.stdout.write(JSON.stringify(o||{}))})')"
assert_eq "$CASE_EXIT" 1 'pinned: the quota death exits 1 exactly as before'
lbn_calls_count grok 1 'pinned'
lbn_calls_absent cursor 'pinned'
lbn_calls_absent claude 'pinned'
"$REAL_NODE" -e '
const o=JSON.parse(process.argv[1]);
if(o.status!=="engine_unavailable"){console.error("DIAG: status="+o.status);process.exit(1);}
if(o.fell_back){console.error("DIAG: fell_back="+JSON.stringify(o.fell_back));process.exit(2);}
' "$CASE_JSON" || fail 'pinned: engine_unavailable with no fallback record (unchanged behavior)'

# (7) the implementer quoting the phrase is not the CLI line: no quota classification,
#     no quota record for cursor.
lbn_fresh_quota_dir
lbn_pool_rows '[{"runner":"cursor","model":"cursor-grok-4.6-low","hint":"test cursor"},{"runner":"cc-shim","model":"MiniMax-M3","endpoint":"minimax","hint":"test minimax"}]'
run_case prose-quote LBN_CURSOR_MODE=prose
if [ -n "${LBN_DEBUG:-}" ]; then
  echo "=== DEBUG prose-quote agent log ==="
  LBN_PROSE_LOG="$("$REAL_NODE" -e 'process.stdout.write(String(JSON.parse(process.argv[1]).agent_log||""))' "$CASE_JSON")"
  cat "${LBN_PROSE_LOG:-/dev/null}" 2>/dev/null | head -20
fi
"$REAL_NODE" -e '
const o=JSON.parse(process.argv[1]);
if(o.error_category==="quota_exhausted"){console.error("DIAG: error_category="+o.error_category);process.exit(1);}
if(o.status==="committed"){console.error("DIAG: prose failure must not complete");process.exit(2);}
' "$CASE_JSON" || fail 'prose-quote: the quoted phrase is not classified quota_exhausted'
lbn_calls_count cursor 1 'prose-quote'
lbn_calls_absent claude 'prose-quote'
lbn_cursor_record_absent 'prose-quote'

# (8) the cwd repo is private, --source-repo names a public clone: the first candidate dies of
#     quota, the chain walks to the restricted engine — the per-candidate check judges BOTH
#     repos, so the private cwd repo refuses it and it is never selected (skipped, with reason).
lbn_fresh_quota_dir
rm -rf "$TEST_TMP/public-repo"
git -C "$TEST_TMP" init -q -b develop public-repo
git -C "$TEST_TMP/public-repo" config user.email t@t
git -C "$TEST_TMP/public-repo" config user.name t
git -C "$TEST_TMP/public-repo" commit -q --allow-empty -m public-base
lbn_pool_rows '[{"runner":"grok","model":"grok-4.7","hint":"test grok"},{"runner":"cc-shim","model":"MiniMax-M3","endpoint":"minimax","hint":"test minimax"}]'
LBN_EXTRA_ARGS=(--source-repo "$TEST_TMP/public-repo")
run_case private-cwd LBN_BLOCK_PRIVATE_CWD=1 LBN_PUBLIC_REPO="$TEST_TMP/public-repo"
unset LBN_EXTRA_ARGS
assert_eq "$CASE_EXIT" 1 'private-cwd: the restricted second candidate is not selected, the dispatch refuses'
lbn_calls_count grok 1 'private-cwd'
lbn_calls_absent claude 'private-cwd'
"$REAL_NODE" -e '
const o=JSON.parse(process.argv[1]);
if(o.status!=="engine_unavailable"){console.error("DIAG: status="+o.status);process.exit(1);}
const sk=(o.fell_back&&o.fell_back.skipped)||[];
if(JSON.stringify(sk)!==JSON.stringify(["grok/grok-4.7=quota_exhausted","cc-shim/MiniMax-M3=data_class_refused"])){console.error("DIAG: skipped="+JSON.stringify(sk));process.exit(2);}
' "$CASE_JSON" || fail 'private-cwd: the restricted engine is skipped for the PRIVATE cwd repo, reason recorded'
assert_contains "$CASE_ERR" 'no usable candidate left: cc-shim/MiniMax-M3=data_class_refused' 'private-cwd: the refusal names the private-repo reason'

# --- fix 1: the hop's own --effort must never read as a user effort in the next hop. ---
# (9) cursor→grok→codex with row efforts low/high: grok runs its row low, codex runs its OWN
#     row high (not the low effort the previous hop was handed), and no hop warns about a
#     missing --pin-reason (the pin determination travels with the chain).
lbn_fresh_quota_dir
lbn_pool_rows '[{"runner":"cursor","model":"cursor-grok-4.6-low","hint":"test cursor"},{"runner":"grok","model":"grok-4.7","effort":"low","hint":"test grok"},{"runner":"codex","model":"gpt-6.1-terra","effort":"high","hint":"test codex"}]'
run_case effort-next
assert_eq "$CASE_EXIT" 0 'effort-next: the dispatch completes on codex'
assert_contains "$(cat "$TEST_TMP/bin/grok-calls.log")" '--reasoning-effort low' 'effort-next: grok ran with its own row effort low'
assert_contains "$(cat "$TEST_TMP/bin/codex-calls.log")" 'model_reasoning_effort="high"' 'effort-next: codex ran with its own row effort high'
if grep -q 'model_reasoning_effort="low"' "$TEST_TMP/bin/codex-calls.log"; then
  fail 'effort-next: codex must not inherit the previous hop effort low'
fi
if grep -q 'hard pin without --pin-reason' "$TEST_TMP/effort-next.err"; then
  fail 'effort-next: a chain hop must not warn about a missing --pin-reason (the pin origin travels)'
fi

# (10) skip side: the third seat's quota was recorded under ITS OWN effort — the chain must
#      query with that effort and skip it up front instead of dispatching it again.
lbn_fresh_quota_dir
lbn_pool_rows '[{"runner":"cursor","model":"cursor-grok-4.6-low","hint":"test cursor"},{"runner":"grok","model":"grok-4.7","effort":"low","hint":"test grok"},{"runner":"codex","model":"gpt-6.1-terra","effort":"high","hint":"test codex"}]'
LBN_NOW_ISO="$("$REAL_NODE" -e 'process.stdout.write(new Date().toISOString().replace(/\.\d{3}Z$/, "Z"))')"
lbn_record_quota codex gpt-6.1-terra high @none "$LBN_NOW_ISO" 3600 \
  || fail 'effort-quota-skip: record codex quota under its own effort'
run_case effort-quota-skip
assert_eq "$CASE_EXIT" 1 'effort-quota-skip: exits 1 after every candidate is out'
lbn_calls_absent codex 'effort-quota-skip'
"$REAL_NODE" -e '
const o=JSON.parse(process.argv[1]);
const sk=(o.fell_back&&o.fell_back.skipped)||[];
if(sk.indexOf("codex/gpt-6.1-terra=quota_exhausted")<0){console.error("DIAG: skipped="+JSON.stringify(sk));process.exit(1);}
if(String(o.error||"").indexOf("codex/gpt-6.1-terra=quota_exhausted")<0){console.error("DIAG: error="+o.error);process.exit(2);}
' "$CASE_JSON" || fail 'effort-quota-skip: the third seat is skipped for quota, never dispatched'
assert_contains "$CASE_ERR" 'no usable candidate left' 'effort-quota-skip: the exhaustion line names the situation'

# (11) an explicit user --effort medium follows the whole chain: every seat runs medium, the
#      row efforts (grok low, codex high) lose against it.
lbn_fresh_quota_dir
lbn_pool_rows '[{"runner":"cursor","model":"cursor-grok-4.6-low","hint":"test cursor"},{"runner":"grok","model":"grok-4.7","effort":"low","hint":"test grok"},{"runner":"codex","model":"gpt-6.1-terra","effort":"high","hint":"test codex"}]'
LBN_EXTRA_ARGS=(--effort medium)
run_case effort-user
unset LBN_EXTRA_ARGS
assert_eq "$CASE_EXIT" 0 'effort-user: the dispatch completes on codex'
assert_contains "$(cat "$TEST_TMP/bin/grok-calls.log")" '--reasoning-effort medium' 'effort-user: grok ran the user effort medium'
assert_contains "$(cat "$TEST_TMP/bin/codex-calls.log")" 'model_reasoning_effort="medium"' 'effort-user: codex ran the user effort medium'

# (12) fix 2: both seats RAN to their own quota death — nothing was skipped, and the death
#      must still name the tried seats, not just relay the last engine's error.
lbn_fresh_quota_dir
lbn_pool_rows '[{"runner":"cursor","model":"cursor-grok-4.6-low","hint":"test cursor"},{"runner":"grok","model":"grok-4.7","hint":"test grok"}]'
run_case all-ran-dead
assert_eq "$CASE_EXIT" 1 'all-ran-dead: exits 1'
assert_contains "$CASE_ERR" 'no usable candidate left' 'all-ran-dead: the exhaustion line is printed even with no skipped candidate'
"$REAL_NODE" -e '
const o=JSON.parse(process.argv[1]);
const e=String(o.error||"");
if(e.indexOf("cursor/cursor-grok-4.6-low")<0||e.indexOf("grok/grok-4.7")<0){console.error("DIAG: error="+e);process.exit(1);}
' "$CASE_JSON" || fail 'all-ran-dead: the result error names both seats that ran'

# (13) the chain markers are this-process-only: after a hop, a child process (here the CN
#      gate evaluating codex inside the second hop) sees NONE of the three variables.
lbn_fresh_quota_dir
lbn_pool_rows '[{"runner":"cursor","model":"cursor-grok-4.6-low","hint":"test cursor"},{"runner":"grok","model":"grok-4.7","effort":"low","hint":"test grok"},{"runner":"codex","model":"gpt-6.1-terra","effort":"high","hint":"test codex"}]'
run_case env-clean
# With the env probe reduced to the three marker names, an EMPTY codex section body is the
# expected no-leak shape; the section itself (the codex gate evaluation) must still exist.
grep -q -- '--runner codex' "$TEST_TMP/bin/cn-gate-env.log" || fail 'env-clean: the codex candidate was evaluated (CN gate env section missing)'
LBN_CN_SEC="$(awk '/^=== /{insec=($0 ~ /--runner codex/); next} insec{print}' "$TEST_TMP/bin/cn-gate-env.log")"
for _lbn_v in AUTOPILOT_LOCAL_BUSY_NEXT AUTOPILOT_LOCAL_BUSY_NEXT_EFFORT AUTOPILOT_LOCAL_BUSY_NEXT_USER_EFFORT; do
  if grep -q "^${_lbn_v}=" <<<"$LBN_CN_SEC"; then
    fail "env-clean: $_lbn_v leaked into a child process after the hop"
  fi
done
unset _lbn_v
lbn_clear_pool

# --- negative controls: A and B each reverted once, the matching case turns red. ---
lbn_mutant_tree() {
  local t="$TEST_TMP/lbn-mutant" e b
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
LBN_MUT="$(lbn_mutant_tree)"
lbn_run_mutant() { # $1 = tag, $2 = sed expression, $3... = extra run_case arguments (env)
  local tag="$1"
  sed_mutant "$REPO_ROOT/scripts/dispatch-hetero.sh" "$LBN_MUT/scripts/dispatch-hetero.sh" "$2"
  chmod +x "$LBN_MUT/scripts/dispatch-hetero.sh"
  lbn_fresh_quota_dir
  local runs="$LBN_RUNS_BASE/$tag" save="$SCRIPT"
  rm -rf "$runs"; mkdir -p "$runs"
  SCRIPT="$LBN_MUT/scripts/dispatch-hetero.sh"
  shift 2
  run_case "$tag" "$@"
  SCRIPT="$save"
}
# Mutant A (part A reverted: the cursor line is never recognized) — the chain case goes red.
lbn_pool_rows '[{"runner":"grok","model":"grok-4.7","hint":"test grok"},{"runner":"cursor","model":"cursor-grok-4.6-low","hint":"test cursor"},{"runner":"cc-shim","model":"MiniMax-M3","endpoint":"minimax","hint":"test minimax"}]'
lbn_run_mutant mutant-a 's#ActionRequiredError:\.\*out of usage#NEVERMATCHESNEVER#'
if "$REAL_NODE" -e 'const o=JSON.parse(process.argv[1]);process.exit(o.status==="committed"&&o.runner==="cc-shim"?0:1)' "$CASE_JSON"; then
  fail 'mutant-a: with the cursor classification reverted the chain case must go red (expected non-completion)'
fi
lbn_calls_absent claude 'mutant-a'
# Mutant B (part B reverted: the chain never continues) — the chain case goes red too.
lbn_pool_rows '[{"runner":"grok","model":"grok-4.7","hint":"test grok"},{"runner":"cursor","model":"cursor-grok-4.6-low","hint":"test cursor"},{"runner":"cc-shim","model":"MiniMax-M3","endpoint":"minimax","hint":"test minimax"}]'
lbn_run_mutant mutant-b 's#quota_exhausted|rate_limited|overloaded|auth_failed)#__never)#'
if "$REAL_NODE" -e 'const o=JSON.parse(process.argv[1]);process.exit(o.status==="committed"&&o.runner==="cc-shim"?0:1)' "$CASE_JSON"; then
  fail 'mutant-b: with the chain reverted the chain case must go red (expected non-completion)'
fi
lbn_calls_absent claude 'mutant-b'
# Mutant C (the per-candidate data-class check reverted to judging ONE repo — the pre-fix
# --repo-dir-only form) — the private-cwd case goes red: the restricted engine is no longer
# skipped at candidate evaluation, so it never lands in skipped as data_class_refused.
lbn_pool_rows '[{"runner":"grok","model":"grok-4.7","hint":"test grok"},{"runner":"cc-shim","model":"MiniMax-M3","endpoint":"minimax","hint":"test minimax"}]'
LBN_EXTRA_ARGS=(--source-repo "$TEST_TMP/public-repo")
lbn_run_mutant mutant-c 's#_fb_msg="$(_dc_check_lane "$PROMPT_FILE" "$_pm" "$_pr" "$_dc_ep")"#_fb_msg="$(node "$SELF_DIR/lib/data-class-policy.js" check-lane --prompt-file "$PROMPT_FILE" "${_DC_REPO_ARGS[@]}" --engine "$_pm" --runner "$_pr" ${_dc_ep:+--endpoint "$_dc_ep"} 2>\&1 >/dev/null)"#' \
  LBN_BLOCK_PRIVATE_CWD=1 LBN_PUBLIC_REPO="$TEST_TMP/public-repo"
unset LBN_EXTRA_ARGS
if "$REAL_NODE" -e '
const o=JSON.parse(process.argv[1]);
const sk=(o.fell_back&&o.fell_back.skipped)||[];
process.exit(sk.indexOf("cc-shim/MiniMax-M3=data_class_refused")>=0?0:1);
' "$CASE_JSON"; then
  fail 'mutant-c: with the candidate check reverted to one repo the private-cwd case must go red (no per-candidate private-repo refusal)'
fi
lbn_clear_pool

# --- background (detached) chain: the .exit sidecar lands only when the chain ends ---
# The detached child used to publish <run>.<stage>.exit on EVERY seat death, so the
# foreman's wait-dispatch-results read "final, failed" while the parent was still about to
# re-exec onto the next seat; and a fully exhausted background run relayed the last seat's
# bare result without the tried-seats error/fell_back record the foreground emit prints.
LBN_BG_STAGE="implement"
lbn_bg_paths() { # $1 = tag — the deterministic detached-run artifact paths
  LBN_BG_RUN_ID="lbn-bg-$1"
  LBN_BG_LEDGER="$LBN_RUNS_BASE/$1/ledger.json"
  LBN_BG_RESULT="${LBN_BG_LEDGER}.results/${LBN_BG_RUN_ID}.${LBN_BG_STAGE}.result.json"
  LBN_BG_EXIT="${LBN_BG_LEDGER}.results/${LBN_BG_RUN_ID}.${LBN_BG_STAGE}.exit"
  LBN_EXTRA_ARGS=(--ledger "$LBN_BG_LEDGER" --run-id "$LBN_BG_RUN_ID" --stage "$LBN_BG_STAGE" ${LBN_BG_PINNED_ARGS:+${LBN_BG_PINNED_ARGS[@]}})
}
lbn_wait_for() { # $1 = shell condition, $2 = timeout secs, $3 = label — bounded poll
  local _n=0
  until eval "$1"; do
    _n=$(( _n + 1 ))
    if [ "$_n" -ge "$(( $2 * 5 ))" ]; then fail "$3: condition not met within ${2}s"; return 1; fi
    sleep 0.2
  done
}
lbn_clear_markers() { # — every per-case stub mode marker (custom bg runs bypass run_case's clearing)
  rm -f "$TEST_TMP/bin/lbn-grok-dirty" "$TEST_TMP/bin/lbn-cursor-prose" \
    "$TEST_TMP/bin/lbn-grok-slow" "$TEST_TMP/bin/lbn-claude-slow" \
    "$TEST_TMP/bin/lbn-ep-fail" "$TEST_TMP/bin/lbn-ep-delay" "$TEST_TMP/bin/lbn-needs-fail"
}
lbn_run_bg_custom() { # $1 = tag, $2 = branch suffix — detached run in the background the test can signal
  local tag="$1"
  (
    cd "$SBX" && exec env PATH="$TEST_TMP/bin:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$LBN_RUNS_BASE/$tag" \
      DISPATCH_DETACH=1 \
      "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --grok-bin "$TEST_TMP/bin/grok" \
      --codex-bin "$TEST_TMP/bin/codex" --agy-bin "$TEST_TMP/bin/agy" \
      --opencode-bin "$TEST_TMP/bin/opencode" --cursor-bin "$TEST_TMP/bin/cursor-agent" \
      --branch "feat/lbn-$2" --prompt-file "$PROMPT" ${LBN_EXTRA_ARGS+"${LBN_EXTRA_ARGS[@]}"}
  ) </dev/null >"$TEST_TMP/$tag.out" 2>"$TEST_TMP/$tag.err" &
  LBN_BG_PID=$!
}
lbn_poll_no_143() { # $1 = result file, $2 = exit file, $3 = label — while the child runs, the sidecar must never read the parent's abort code
  local _n=0
  until [ -f "$1" ]; do
    if [ -f "$2" ] && [ "$(cat "$2" 2>/dev/null)" = "143" ]; then
      fail "$3: the sidecar carried the parent abort code 143 while the detached child was still running"
      return 0
    fi
    _n=$(( _n + 1 ))
    if [ "$_n" -gt 450 ]; then return 0; fi
    sleep 0.2
  done
}
lbn_wait_ticket_lock() { # — the orphaned detached child holds the per-ticket flock until ITS exit
  LBN_TICKET_LOCK="${AUTOPILOT_TICKET_LOCK_DIR:-/tmp/autopilot-ticket-locks-$(id -u)}/autopilot-ticket-01MAF5TRCK0CETR6Q0D2DNC9CF.lock"
  lbn_wait_for 'flock -n "$LBN_TICKET_LOCK" true 2>/dev/null' 120 \
    'the orphaned child released the ticket lock' || true
}
lbn_wdr_assert() { # $1 = waiter json, $2 = expected exit code, $3 = label — the waiter landed complete with that code
  "$REAL_NODE" -e '
const o=JSON.parse(process.argv[1]);
const d=(o.done||[])[0]||{};
if(!o.complete||d.exit_code!==Number(process.argv[2])){console.error("DIAG: "+process.argv[1]);process.exit(1);}
' "$1" "$2" || fail "$3"
}

# (14) bg a: seat 1 quota-dead chains to seat 2 — mid-chain the sidecar is still absent
#      (the deferred chain owner has not landed it), the final sidecar carries seat 2's
#      success, and wait-dispatch-results reads exit 0 off the SAME run/stage paths.
lbn_fresh_quota_dir
lbn_pool_rows '[{"runner":"grok","model":"grok-4.7","hint":"test grok"},{"runner":"cc-shim","model":"MiniMax-M3","endpoint":"minimax","hint":"test minimax"}]'
lbn_bg_paths bg-chain-a
run_case bg-chain-a DISPATCH_DETACH=1 LBN_EXIT_PROBE="$LBN_BG_EXIT"
assert_eq "$CASE_EXIT" 0 'bg-chain-a: the chained dispatch completes on the second seat'
assert_eq "$(cat "$TEST_TMP/bin/lbn-midflight-exit")" 'absent' \
  'bg-chain-a: seat 2 starts while the .exit sidecar is still absent (the chain, not the first seat, owns it)'
assert_eq "$(cat "$LBN_BG_EXIT")" '0' 'bg-chain-a: the final sidecar carries the second seat exit 0'
"$REAL_NODE" -e '
const o=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));
if(o.status!=="committed"||o.runner!=="cc-shim"||o.model!=="MiniMax-M3"){console.error("DIAG: "+JSON.stringify(o).slice(0,300));process.exit(1);}
' "$LBN_BG_RESULT" || fail 'bg-chain-a: the result file on the original run/stage path holds the second seat success'
LBN_WDR="$("$REAL_NODE" "$REPO_ROOT/scripts/wait-dispatch-results.js" --ledger "$LBN_BG_LEDGER" --expect "${LBN_BG_RUN_ID}.${LBN_BG_STAGE}" 2>&1)"
"$REAL_NODE" -e '
const o=JSON.parse(process.argv[1]);
const d=(o.done||[])[0]||{};
if(!o.complete||d.exit_code!==0){console.error("DIAG: "+process.argv[1]);process.exit(1);}
' "$LBN_WDR" || fail 'bg-chain-a: wait-dispatch-results lands complete with exit_code 0'

# (14b) background twin of (4): the first seat leaves changes, the detached child removes the
#       tree — the parent must still stop there and never hand the branch to the next seat.
lbn_fresh_quota_dir
lbn_bg_paths bg-dirty-hop
run_case bg-dirty-hop DISPATCH_DETACH=1 LBN_GROK_MODE=dirty
if [ "$CASE_EXIT" = 0 ]; then fail 'bg-dirty-hop: a dirty failed hop must not complete the dispatch'; fi
lbn_calls_count grok 1 'bg-dirty-hop'
lbn_calls_absent claude 'bg-dirty-hop'
assert_eq "$(cat "$LBN_BG_EXIT")" "$CASE_EXIT" 'bg-dirty-hop: the sidecar lands with the dispatch exit code'
lbn_dirty_survives "$(cat "$LBN_BG_RESULT")" bg-dirty-hop

# (15) bg b: every seat exhausted — the background result carries the SAME error and
#      fell_back.skipped the foreground emit prints for the identical case; .exit non-zero.
lbn_pool_rows '[{"runner":"grok","model":"grok-4.7","hint":"test grok"},{"runner":"cursor","model":"cursor-grok-4.6-low","hint":"test cursor"},{"runner":"cc-shim","model":"MiniMax-M3","endpoint":"minimax","hint":"test minimax"}]'
LBN_NOW_ISO="$("$REAL_NODE" -e 'process.stdout.write(new Date().toISOString().replace(/\.\d{3}Z$/, "Z"))')"
lbn_fresh_quota_dir
lbn_record_quota cc-shim MiniMax-M3 default minimax "$LBN_NOW_ISO" 3600 || fail 'bg-parity: record minimax quota (foreground reference)'
LBN_EXTRA_ARGS=() # the foreground reference runs inline: no ledger coordinates
run_case bg-fg-ref
assert_eq "$CASE_EXIT" 1 'bg-parity: the foreground reference dies engine_unavailable'
LBN_FG_JSON="$CASE_JSON"
lbn_fresh_quota_dir
lbn_record_quota cc-shim MiniMax-M3 default minimax "$LBN_NOW_ISO" 3600 || fail 'bg-parity: record minimax quota (background twin)'
lbn_bg_paths bg-all-dead
run_case bg-all-dead DISPATCH_DETACH=1
assert_eq "$CASE_EXIT" 1 'bg-all-dead: exits 1'
assert_eq "$(cat "$LBN_BG_EXIT")" '1' 'bg-all-dead: the sidecar lands non-zero'
"$REAL_NODE" -e '
const [fgS, bgS] = process.argv.slice(1);
const fg = JSON.parse(fgS), bg = JSON.parse(bgS);
if (fg.error !== bg.error) { console.error("DIAG error fg="+JSON.stringify(fg.error)+" bg="+JSON.stringify(bg.error)); process.exit(1); }
const fsk = JSON.stringify((fg.fell_back&&fg.fell_back.skipped)||[]);
const bsk = JSON.stringify((bg.fell_back&&bg.fell_back.skipped)||[]);
if (fsk !== bsk || bsk.indexOf("cc-shim/MiniMax-M3") < 0) { console.error("DIAG skipped fg="+fsk+" bg="+bsk); process.exit(2); }
if (String(bg.error||"").indexOf("local-busy fallback exhausted") < 0) { console.error("DIAG exhausted-missing: "+bg.error); process.exit(3); }
' "$LBN_FG_JSON" "$(cat "$LBN_BG_RESULT")" || fail 'bg-all-dead: the background result error/skipped match the foreground emit for the same case'

# (16) bg c: the parent is aborted while seat 1 (slow grok) runs — the sidecar must never
#      carry the parent's abort code while the child is mid-flight, and wait-dispatch-results
#      must read the child's REAL outcome (grok's own quota death, exit 1), not 143.
lbn_fresh_quota_dir
lbn_pool_rows '[{"runner":"grok","model":"grok-4.7","hint":"test grok"},{"runner":"cc-shim","model":"MiniMax-M3","endpoint":"minimax","hint":"test minimax"}]'
lbn_bg_paths bg-abort
lbn_clear_markers
: > "$TEST_TMP/bin/lbn-grok-slow"
rm -f "$TEST_TMP/bin/grok-calls.log" "$TEST_TMP/bin/claude-calls.log"
(
  cd "$SBX" && exec env PATH="$TEST_TMP/bin:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$LBN_RUNS_BASE/bg-abort" \
    DISPATCH_DETACH=1 \
    "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --grok-bin "$TEST_TMP/bin/grok" \
    --codex-bin "$TEST_TMP/bin/codex" --agy-bin "$TEST_TMP/bin/agy" \
    --opencode-bin "$TEST_TMP/bin/opencode" --cursor-bin "$TEST_TMP/bin/cursor-agent" \
    --branch "feat/lbn-bg-abort" --prompt-file "$PROMPT" "${LBN_EXTRA_ARGS[@]}"
) </dev/null >"$TEST_TMP/bg-abort.out" 2>"$TEST_TMP/bg-abort.err" &
LBN_BG_PID=$!
lbn_wait_for '[ -s "$TEST_TMP/bin/grok-calls.log" ]' 30 'bg-abort: seat 1 starts' || true
kill -TERM "$LBN_BG_PID" 2>/dev/null || true
lbn_poll_no_143 "$LBN_BG_RESULT" "$LBN_BG_EXIT" 'bg-abort'
lbn_wait_for '[ -f "$LBN_BG_EXIT" ]' 90 'bg-abort: the sidecar lands despite the abort' || true
case "$(cat "$LBN_BG_EXIT" 2>/dev/null || printf novalue)" in
  ''|*[!0-9]*) fail 'bg-abort: the sidecar holds an integer exit code' ;;
  *) : ;;
esac
wait "$LBN_BG_PID" 2>/dev/null || true
# The orphaned detached child inherited the per-ticket flock and holds it until ITS exit;
# any later bg case would hit lane_busy (exit 75) racing its closeout. Wait for the lock,
# THEN assert the orphan's final artifacts.
lbn_wait_ticket_lock
[ -f "$LBN_BG_RESULT" ] || fail 'bg-abort: the result file exists'
# The waiter reads the CHILD's real result off the same run/stage paths: complete, and the
# child's own exit code (1, the quota death) — never the interrupted parent's 143.
LBN_WDR="$("$REAL_NODE" "$REPO_ROOT/scripts/wait-dispatch-results.js" --ledger "$LBN_BG_LEDGER" --expect "${LBN_BG_RUN_ID}.${LBN_BG_STAGE}" --timeout 60 2>&1)"
lbn_wdr_assert "$LBN_WDR" 1 'bg-abort: wait-dispatch-results reads the child real result (complete, exit 1)'
"$REAL_NODE" -e '
const o=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));
if(o.status!=="engine_unavailable"){console.error("DIAG status="+o.status);process.exit(1);}
' "$LBN_BG_RESULT" || fail 'bg-abort: the result file holds the child own engine_unavailable verdict'
assert_eq "$(cat "$LBN_BG_EXIT" 2>/dev/null)" '1' 'bg-abort: the landed sidecar carries the child own exit code 1'
# The 0600 detached handover state file is deleted by the child right after sourcing; an
# aborted parent must not leave one lingering on disk (the token env crosses inside it).
LBN_STATE_LEFT="$(find "$TMPDIR" -maxdepth 1 -name 'hetero-detach-state-*' 2>/dev/null | wc -l)"
assert_eq "$LBN_STATE_LEFT" 0 'bg-abort: the detached handover state file does not linger after the abnormal end'

# (17) bg d: no chain configured (explicit pin) — a chainable death still lets the child
#      write the sidecar itself, immediately, exactly as before.
lbn_fresh_quota_dir
lbn_clear_pool
LBN_BG_PINNED_ARGS=(--runner grok --model grok-4.7)
lbn_bg_paths bg-nochain
run_case bg-nochain DISPATCH_DETACH=1
unset LBN_BG_PINNED_ARGS
assert_eq "$CASE_EXIT" 1 'bg-nochain: exits 1 exactly as before'
assert_eq "$(cat "$LBN_BG_EXIT")" '1' 'bg-nochain: the child itself wrote the sidecar, exit 1'
"$REAL_NODE" -e '
const o=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));
if(o.status!=="engine_unavailable"||o.fell_back){console.error("DIAG: "+JSON.stringify(o).slice(0,300));process.exit(1);}
' "$LBN_BG_RESULT" || fail 'bg-nochain: engine_unavailable with no fallback record (unchanged behavior)'

# (18) bg e: TERM hits the parent while the LAST seat runs slow toward success — the
#      sidecar must never read the parent's abort code mid-flight, and the waiter lands
#      the child's OWN success (exit 0), not 143.
lbn_fresh_quota_dir
lbn_pool_rows '[{"runner":"cc-shim","model":"MiniMax-M3","endpoint":"minimax","hint":"test minimax"}]'
lbn_bg_paths bg-abort-term
lbn_clear_markers
: > "$TEST_TMP/bin/lbn-claude-slow"
rm -f "$TEST_TMP/bin/claude-calls.log" "$TEST_TMP/bin/grok-calls.log"
lbn_run_bg_custom bg-abort-term bg-abort-term
lbn_wait_for '[ -s "$TEST_TMP/bin/claude-calls.log" ]' 30 'bg-abort-term: the last seat starts' || true
kill -TERM "$LBN_BG_PID" 2>/dev/null || true
lbn_poll_no_143 "$LBN_BG_RESULT" "$LBN_BG_EXIT" 'bg-abort-term'
lbn_wait_for '[ -f "$LBN_BG_EXIT" ]' 90 'bg-abort-term: the sidecar lands (the child wrote it)' || true
wait "$LBN_BG_PID" 2>/dev/null || true
lbn_wait_ticket_lock
assert_eq "$(cat "$LBN_BG_EXIT" 2>/dev/null)" '0' 'bg-abort-term: the final sidecar is the child own exit 0, not the parent abort 143'
LBN_WDR="$("$REAL_NODE" "$REPO_ROOT/scripts/wait-dispatch-results.js" --ledger "$LBN_BG_LEDGER" --expect "${LBN_BG_RUN_ID}.${LBN_BG_STAGE}" --timeout 60 2>&1)"
lbn_wdr_assert "$LBN_WDR" 0 'bg-abort-term: wait-dispatch-results lands complete with the child exit 0'
"$REAL_NODE" -e '
const o=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));
if(o.status!=="committed"||o.runner!=="cc-shim"){console.error("DIAG: "+JSON.stringify(o).slice(0,300));process.exit(1);}
' "$LBN_BG_RESULT" || fail 'bg-abort-term: the result file holds the child committed success'

# (19) bg f: same shape as (18) with INT — the interrupt handler must behave identically.
lbn_fresh_quota_dir
lbn_pool_rows '[{"runner":"cc-shim","model":"MiniMax-M3","endpoint":"minimax","hint":"test minimax"}]'
lbn_bg_paths bg-abort-int
lbn_clear_markers
: > "$TEST_TMP/bin/lbn-claude-slow"
rm -f "$TEST_TMP/bin/claude-calls.log" "$TEST_TMP/bin/grok-calls.log"
lbn_run_bg_custom bg-abort-int bg-abort-int
lbn_wait_for '[ -s "$TEST_TMP/bin/claude-calls.log" ]' 30 'bg-abort-int: the last seat starts' || true
kill -INT "$LBN_BG_PID" 2>/dev/null || true
lbn_poll_no_143 "$LBN_BG_RESULT" "$LBN_BG_EXIT" 'bg-abort-int'
lbn_wait_for '[ -f "$LBN_BG_EXIT" ]' 90 'bg-abort-int: the sidecar lands (the child wrote it)' || true
wait "$LBN_BG_PID" 2>/dev/null || true
lbn_wait_ticket_lock
assert_eq "$(cat "$LBN_BG_EXIT" 2>/dev/null)" '0' 'bg-abort-int: the final sidecar is the child own exit 0, not the parent abort 143'
LBN_WDR="$("$REAL_NODE" "$REPO_ROOT/scripts/wait-dispatch-results.js" --ledger "$LBN_BG_LEDGER" --expect "${LBN_BG_RUN_ID}.${LBN_BG_STAGE}" --timeout 60 2>&1)"
lbn_wdr_assert "$LBN_WDR" 0 'bg-abort-int: wait-dispatch-results lands complete with the child exit 0'

# (20) bg g: the chain successor dies at its ENDPOINT check, before spawning its own
#      child — the successor EXIT closeout lands the sidecar (non-zero) and the waiter
#      returns promptly with that code instead of waiting out the full timeout.
lbn_fresh_quota_dir
lbn_pool_rows '[{"runner":"grok","model":"grok-4.7","hint":"test grok"},{"runner":"cc-shim","model":"MiniMax-M3","endpoint":"minimax","hint":"test minimax"}]'
lbn_bg_paths bg-next-ep
lbn_clear_markers
: > "$TEST_TMP/bin/lbn-grok-slow"
: > "$TEST_TMP/bin/lbn-ep-fail"
rm -f "$TEST_TMP/bin/grok-calls.log" "$TEST_TMP/bin/claude-calls.log" "$TEST_TMP/bin/ep-calls.log"
lbn_run_bg_custom bg-next-ep bg-next-ep
lbn_wait_for '[ -s "$TEST_TMP/bin/ep-calls.log" ]' 60 'bg-next-ep: the chained successor reaches its endpoint check' || true
lbn_wait_for '[ -f "$LBN_BG_EXIT" ]' 60 'bg-next-ep: the sidecar lands even though the successor died before its child' || true
wait "$LBN_BG_PID" 2>/dev/null || true
lbn_wait_ticket_lock
case "$(cat "$LBN_BG_EXIT" 2>/dev/null || printf novalue)" in
  0|''|novalue) fail 'bg-next-ep: the successor own closeout wrote a non-zero sidecar' ;;
  *) : ;;
esac
lbn_calls_absent claude 'bg-next-ep'
LBN_WDR="$("$REAL_NODE" "$REPO_ROOT/scripts/wait-dispatch-results.js" --ledger "$LBN_BG_LEDGER" --expect "${LBN_BG_RUN_ID}.${LBN_BG_STAGE}" --timeout 60 2>&1)"
"$REAL_NODE" -e '
const o=JSON.parse(process.argv[1]);
const d=(o.done||[])[0]||{};
if(!o.complete||!d.exit_code||d.exit_code===0){console.error("DIAG: "+process.argv[1]);process.exit(1);}
' "$LBN_WDR" || fail 'bg-next-ep: wait-dispatch-results returns promptly with the successor non-zero code'

# (21) bg h: the chain successor dies at its NEEDS check — same closeout duty.
lbn_fresh_quota_dir
lbn_pool_rows '[{"runner":"grok","model":"grok-4.7","hint":"test grok"},{"runner":"cc-shim","model":"MiniMax-M3","endpoint":"minimax","hint":"test minimax"}]'
lbn_bg_paths bg-next-needs
lbn_clear_markers
: > "$TEST_TMP/bin/lbn-grok-slow"
: > "$TEST_TMP/bin/lbn-needs-fail"
rm -f "$TEST_TMP/bin/grok-calls.log" "$TEST_TMP/bin/claude-calls.log" "$TEST_TMP/bin/ep-calls.log"
lbn_run_bg_custom bg-next-needs bg-next-needs
lbn_wait_for '[ -s "$TEST_TMP/bin/grok-calls.log" ]' 30 'bg-next-needs: seat 1 starts' || true
lbn_wait_for '[ -f "$LBN_BG_EXIT" ]' 60 'bg-next-needs: the sidecar lands even though the successor died before its child' || true
wait "$LBN_BG_PID" 2>/dev/null || true
lbn_wait_ticket_lock
case "$(cat "$LBN_BG_EXIT" 2>/dev/null || printf novalue)" in
  0|''|novalue) fail 'bg-next-needs: the successor own closeout wrote a non-zero sidecar' ;;
  *) : ;;
esac
lbn_calls_absent claude 'bg-next-needs'
LBN_WDR="$("$REAL_NODE" "$REPO_ROOT/scripts/wait-dispatch-results.js" --ledger "$LBN_BG_LEDGER" --expect "${LBN_BG_RUN_ID}.${LBN_BG_STAGE}" --timeout 60 2>&1)"
"$REAL_NODE" -e '
const o=JSON.parse(process.argv[1]);
const d=(o.done||[])[0]||{};
if(!o.complete||!d.exit_code||d.exit_code===0){console.error("DIAG: "+process.argv[1]);process.exit(1);}
' "$LBN_WDR" || fail 'bg-next-needs: wait-dispatch-results returns promptly with the successor non-zero code'

# (22) bg i: the chain successor is TERMed mid-startup (inside its endpoint resolution,
#      before its own detached child exists) — the early successor traps run the EXIT
#      cleanup, which lands the sidecar; the waiter reads it promptly, non-zero.
lbn_fresh_quota_dir
lbn_pool_rows '[{"runner":"grok","model":"grok-4.7","hint":"test grok"},{"runner":"cc-shim","model":"MiniMax-M3","endpoint":"minimax","hint":"test minimax"}]'
lbn_bg_paths bg-next-term
lbn_clear_markers
: > "$TEST_TMP/bin/lbn-grok-slow"
: > "$TEST_TMP/bin/lbn-ep-delay"
rm -f "$TEST_TMP/bin/grok-calls.log" "$TEST_TMP/bin/claude-calls.log" "$TEST_TMP/bin/ep-calls.log"
lbn_run_bg_custom bg-next-term bg-next-term
lbn_wait_for '[ -s "$TEST_TMP/bin/ep-calls.log" ]' 60 'bg-next-term: the chained successor is mid-startup' || true
kill -TERM "$LBN_BG_PID" 2>/dev/null || true
lbn_wait_for '[ -f "$LBN_BG_EXIT" ]' 60 'bg-next-term: the sidecar lands after the mid-startup TERM' || true
wait "$LBN_BG_PID" 2>/dev/null || true
lbn_wait_ticket_lock
case "$(cat "$LBN_BG_EXIT" 2>/dev/null || printf novalue)" in
  0|''|novalue) fail 'bg-next-term: the successor closeout wrote a non-zero sidecar' ;;
  *) : ;;
esac
lbn_calls_absent claude 'bg-next-term'
LBN_WDR="$("$REAL_NODE" "$REPO_ROOT/scripts/wait-dispatch-results.js" --ledger "$LBN_BG_LEDGER" --expect "${LBN_BG_RUN_ID}.${LBN_BG_STAGE}" --timeout 60 2>&1)"
"$REAL_NODE" -e '
const o=JSON.parse(process.argv[1]);
const d=(o.done||[])[0]||{};
if(!o.complete||!d.exit_code||d.exit_code===0){console.error("DIAG: "+process.argv[1]);process.exit(1);}
' "$LBN_WDR" || fail 'bg-next-term: wait-dispatch-results returns promptly with the successor non-zero code'

# --- negative controls for the background fixes: each reverted once, the matching case red ---
lbn_pool_rows '[{"runner":"grok","model":"grok-4.7","hint":"test grok"},{"runner":"cc-shim","model":"MiniMax-M3","endpoint":"minimax","hint":"test minimax"}]'
# Mutant D (the child-side "do not write .exit yet" reverted: the sidecar is written on
# every seat death again) — the mid-chain absence assertion of (14) goes red. Hop 2's own
# `rm` clears the first seat's sidecar before seat 2 starts, so a tight test-side poller
# watches the WINDOW between the first child's death and hop 2's pre-work instead.
lbn_bg_paths bg-mutant-d
: > "$TEST_TMP/bin/lbn-poll-exit"
(
  for _lbn_i in $(seq 1 2400); do
    [ -s "$TEST_TMP/bin/claude-calls.log" ] && break
    if [ -e "$LBN_BG_EXIT" ]; then echo present > "$TEST_TMP/bin/lbn-poll-exit"; break; fi
    sleep 0.05
  done
) &
LBN_POLL_PID=$!
lbn_run_mutant bg-mutant-d 's/_detach_exit_sidecar_skip "\${DETACH_MAY_CHAIN:-0}"/_detach_exit_sidecar_skip "0"/' \
  DISPATCH_DETACH=1
kill "$LBN_POLL_PID" 2>/dev/null || true
wait "$LBN_POLL_PID" 2>/dev/null || true
if [ "$(cat "$TEST_TMP/bin/lbn-poll-exit" 2>/dev/null || printf absent)" != "present" ]; then
  fail 'mutant-d: with the sidecar deferral reverted the mid-chain absence check must go red (.exit published between the first seat death and hop 2)'
fi
# Mutant E (the exhausted-result rewrite reverted: the parent relays the bare last-seat
# result again) — the parity assertion of (15) goes red: no exhausted error, no skipped.
lbn_pool_rows '[{"runner":"grok","model":"grok-4.7","hint":"test grok"},{"runner":"cursor","model":"cursor-grok-4.6-low","hint":"test cursor"},{"runner":"cc-shim","model":"MiniMax-M3","endpoint":"minimax","hint":"test minimax"}]'
lbn_fresh_quota_dir
lbn_record_quota cc-shim MiniMax-M3 default minimax "$LBN_NOW_ISO" 3600 || fail 'bg-mutant-e: record minimax quota'
lbn_bg_paths bg-mutant-e
lbn_run_mutant bg-mutant-e 's/_fbn_bg_result_rewrite /: _fbn_bg_result_rewrite /' DISPATCH_DETACH=1
# The child's own emit already carries the accumulated fell_back (the chain env travels);
# the rewrite's distinguishing contribution is the exhausted ERROR line — with the rewrite
# reverted the result error stays the bare/empty last-seat one, so (15)'s parity goes red.
if "$REAL_NODE" -e '
const o=JSON.parse(process.argv[1]);
process.exit(String(o.error||"").indexOf("local-busy fallback exhausted")>=0?0:1);
' "$(cat "$LBN_BG_RESULT" 2>/dev/null || printf '{}')"; then
  fail 'mutant-e: with the result rewrite reverted the parity check must go red (no exhausted error line in the result)'
fi
lbn_clear_pool

# --- negative controls for the two abort/sidecar fixes: each reverted once on an mktemp
# copy of the rail, the matching cases turn red. The red is judged by the tests' own short
# caps — never by the waiter's production timeout. ---
lbn_exit_absent_within() { # $1 = exit file, $2 = secs — rc 0 when the sidecar never landed within the cap
  local _n=0
  while [ "$_n" -lt "$(( $2 * 5 ))" ]; do
    if [ -f "$1" ]; then return 1; fi
    sleep 0.2
    _n=$(( _n + 1 ))
  done
  return 0
}
# Mutant F (abort fix reverted: the parent's interrupt trap writes 143 directly, without
# looking at the child) — the TERM-abort case must go red: the sidecar reads 143 while the
# detached child is still mid-flight toward its success.
lbn_pool_rows '[{"runner":"cc-shim","model":"MiniMax-M3","endpoint":"minimax","hint":"test minimax"}]'
lbn_bg_paths bg-mutant-f
lbn_clear_markers
: > "$TEST_TMP/bin/lbn-claude-slow"
rm -f "$TEST_TMP/bin/claude-calls.log" "$TEST_TMP/bin/grok-calls.log"
sed_mutant "$REPO_ROOT/scripts/dispatch-hetero.sh" "$LBN_MUT/scripts/dispatch-hetero.sh" \
  's#_detach_parent_abort_sidecar 143#printf "%s" 143 > "$EXIT_FILE" 2>/dev/null || true#'
chmod +x "$LBN_MUT/scripts/dispatch-hetero.sh"
lbn_fresh_quota_dir
LBN_SCRIPT_SAVE="$SCRIPT"; SCRIPT="$LBN_MUT/scripts/dispatch-hetero.sh"
lbn_run_bg_custom bg-mutant-f bg-mutant-f
lbn_wait_for '[ -s "$TEST_TMP/bin/claude-calls.log" ]' 30 'mutant-f: the last seat starts' || true
kill -TERM "$LBN_BG_PID" 2>/dev/null || true
LBN_SAW_143=0
LBN_N=0
until [ -f "$LBN_BG_RESULT" ]; do
  if [ -f "$LBN_BG_EXIT" ] && [ "$(cat "$LBN_BG_EXIT" 2>/dev/null)" = "143" ]; then
    LBN_SAW_143=1
    break
  fi
  LBN_N=$(( LBN_N + 1 ))
  if [ "$LBN_N" -gt 450 ]; then break; fi
  sleep 0.2
done
SCRIPT="$LBN_SCRIPT_SAVE"
wait "$LBN_BG_PID" 2>/dev/null || true
lbn_wait_ticket_lock
if [ "$LBN_SAW_143" != "1" ]; then
  fail 'mutant-f: with the abort trap reverted to a direct 143 the abort case must go red (sidecar reads 143 mid-flight)'
fi
# Mutant G (chain-successor closeout reverted: the EXIT cleanup no longer lands the
# sidecar) — all three successor-death cases must go red: the sidecar never lands and the
# waiter reports the key missing within its own short timeout.
sed_mutant "$REPO_ROOT/scripts/dispatch-hetero.sh" "$LBN_MUT/scripts/dispatch-hetero.sh" \
  's#_detach_chain_successor_exit_sidecar "$_cleanup_entry_rc" || true#: _detach_chain_successor_exit_sidecar reverted#'
chmod +x "$LBN_MUT/scripts/dispatch-hetero.sh"
SCRIPT="$LBN_MUT/scripts/dispatch-hetero.sh"
# G1: the successor dies at its endpoint check.
lbn_fresh_quota_dir
lbn_pool_rows '[{"runner":"grok","model":"grok-4.7","hint":"test grok"},{"runner":"cc-shim","model":"MiniMax-M3","endpoint":"minimax","hint":"test minimax"}]'
lbn_bg_paths bg-mutant-g-ep
lbn_clear_markers
: > "$TEST_TMP/bin/lbn-grok-slow"
: > "$TEST_TMP/bin/lbn-ep-fail"
rm -f "$TEST_TMP/bin/grok-calls.log" "$TEST_TMP/bin/claude-calls.log" "$TEST_TMP/bin/ep-calls.log"
lbn_run_bg_custom bg-mutant-g-ep bg-mutant-g-ep
lbn_wait_for '[ -s "$TEST_TMP/bin/ep-calls.log" ]' 60 'mutant-g-ep: the successor reaches its endpoint check' || true
wait "$LBN_BG_PID" 2>/dev/null || true
if lbn_exit_absent_within "$LBN_BG_EXIT" 10; then
  : # red confirmed: the sidecar never landed
else
  fail 'mutant-g-ep: with the successor closeout reverted the endpoint case must go red (the sidecar still landed)'
fi
# G2: the successor dies at its Needs check.
lbn_fresh_quota_dir
lbn_pool_rows '[{"runner":"grok","model":"grok-4.7","hint":"test grok"},{"runner":"cc-shim","model":"MiniMax-M3","endpoint":"minimax","hint":"test minimax"}]'
lbn_bg_paths bg-mutant-g-needs
lbn_clear_markers
: > "$TEST_TMP/bin/lbn-grok-slow"
: > "$TEST_TMP/bin/lbn-needs-fail"
rm -f "$TEST_TMP/bin/grok-calls.log" "$TEST_TMP/bin/claude-calls.log" "$TEST_TMP/bin/ep-calls.log"
lbn_run_bg_custom bg-mutant-g-needs bg-mutant-g-needs
lbn_wait_for '[ -s "$TEST_TMP/bin/grok-calls.log" ]' 30 'mutant-g-needs: seat 1 starts' || true
wait "$LBN_BG_PID" 2>/dev/null || true
if lbn_exit_absent_within "$LBN_BG_EXIT" 10; then
  : # red confirmed
else
  fail 'mutant-g-needs: with the successor closeout reverted the needs case must go red (the sidecar still landed)'
fi
# G3: the successor is TERMed mid-startup.
lbn_fresh_quota_dir
lbn_pool_rows '[{"runner":"grok","model":"grok-4.7","hint":"test grok"},{"runner":"cc-shim","model":"MiniMax-M3","endpoint":"minimax","hint":"test minimax"}]'
lbn_bg_paths bg-mutant-g-term
lbn_clear_markers
: > "$TEST_TMP/bin/lbn-grok-slow"
: > "$TEST_TMP/bin/lbn-ep-delay"
rm -f "$TEST_TMP/bin/grok-calls.log" "$TEST_TMP/bin/claude-calls.log" "$TEST_TMP/bin/ep-calls.log"
lbn_run_bg_custom bg-mutant-g-term bg-mutant-g-term
lbn_wait_for '[ -s "$TEST_TMP/bin/ep-calls.log" ]' 60 'mutant-g-term: the successor is mid-startup' || true
kill -TERM "$LBN_BG_PID" 2>/dev/null || true
wait "$LBN_BG_PID" 2>/dev/null || true
if lbn_exit_absent_within "$LBN_BG_EXIT" 10; then
  : # red confirmed
else
  fail 'mutant-g-term: with the successor closeout reverted the mid-startup TERM case must go red (the sidecar still landed)'
fi
SCRIPT="$LBN_SCRIPT_SAVE"
lbn_clear_pool

# (23) allowlist + local probe not_in_allowlist: stop with engine_unavailable, no engine runs.
lbn_fresh_quota_dir
lbn_pool_rows '[{"runner":"grok","model":"grok-4.7","hint":"test grok"},{"runner":"cc-shim","model":"MiniMax-M3","endpoint":"minimax","hint":"test minimax"}]'
run_case allow-not-in-list \
  'LBN_SLOT_RESULT={"choose":false,"reason":"not_in_allowlist","detail":"model_not_in_allowlist","local_lease":{"status":null},"local_slots":{"free":0}}' \
  'AUTOPILOT_LOCAL_MODEL_ALLOW=qwen4-a3b'
assert_eq "$CASE_EXIT" 1 'allow-not-in-list: exits 1'
assert_contains "$CASE_OUT" 'engine_unavailable' 'allow-not-in-list: engine_unavailable is printed'
assert_contains "$CASE_OUT" 'reason not_in_allowlist' 'allow-not-in-list: the slot reason is named'
for _lbn_eng in grok claude cursor codex agy opencode; do lbn_calls_absent "$_lbn_eng" 'allow-not-in-list'; done

# (24) allowlist + local probe no_free_slot: same stop, never the cloud fallback.
lbn_fresh_quota_dir
lbn_pool_rows '[{"runner":"grok","model":"grok-4.7","hint":"test grok"},{"runner":"cc-shim","model":"MiniMax-M3","endpoint":"minimax","hint":"test minimax"}]'
run_case allow-no-free-slot \
  'LBN_SLOT_RESULT={"choose":false,"reason":"no_free_slot","detail":"all_full","local_lease":{"status":null},"local_slots":{"free":0}}' \
  'AUTOPILOT_LOCAL_MODEL_ALLOW=qwen4-a3b'
assert_eq "$CASE_EXIT" 1 'allow-no-free-slot: exits 1'
assert_contains "$CASE_OUT" 'engine_unavailable' 'allow-no-free-slot: engine_unavailable is printed'
assert_contains "$CASE_OUT" 'reason no_free_slot' 'allow-no-free-slot: the slot reason is named'
for _lbn_eng in grok claude cursor codex agy opencode; do lbn_calls_absent "$_lbn_eng" 'allow-no-free-slot'; done

# (25) no allowlist + no_free_slot: unchanged — moves to the next engine (grok, then minimax).
lbn_fresh_quota_dir
lbn_pool_rows '[{"runner":"grok","model":"grok-4.7","hint":"test grok"},{"runner":"cc-shim","model":"MiniMax-M3","endpoint":"minimax","hint":"test minimax"}]'
run_case no-allow-no-free-slot \
  'LBN_SLOT_RESULT={"choose":false,"reason":"no_free_slot","detail":"all_full","local_lease":{"status":null},"local_slots":{"free":0}}'
assert_eq "$CASE_EXIT" 0 'no-allow-no-free-slot: the dispatch completes on a later engine'
lbn_calls_count grok 1 'no-allow-no-free-slot'
lbn_calls_count claude 1 'no-allow-no-free-slot'
lbn_clear_pool

finalize_test
