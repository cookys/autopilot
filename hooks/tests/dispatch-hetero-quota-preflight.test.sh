# fast-gate: full-only (over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# Fleet-Task 01MAHKD57QE2GQD5DT809D976X — quota preflight for a PINNED cloud runner.
# A caller naming --runner grok|kimi|cursor while that engine's fleet quota already reads
# 100% with the reset still ahead used to build the worktree, start the engine and die on
# one 402. Before the worktree, dispatch-hetero asks scripts/lib/quota-skip.js; exhausted
# → it walks the SAME cloud candidate list the local-busy chain walks (data-class, CN gate
# and quota records still judged per candidate), quota-checks every pick, prints one
# 原引擎…→ 換成… line, records fell_back and re-execs onto the usable seat with the
# requested branch intact. Unreadable quota, a past reset, <100% usage or no usable
# candidate dispatches the pinned engine exactly as before (no new gate). opencode (incl.
# opencode-go grok-named models), exams, resumes, reuse and already-switched children are
# never re-routed. Fake fleet-quota file via AUTOPILOT_FLEET_QUOTA_JSON_FILE, fake pool
# feed, fake engines; no live CLI and no HTTP endpoint.
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
QP_FLEET="$TEST_TMP/qpre-fleet-open"
cat > "$QP_FLEET" <<'EOF'
#!/bin/sh
if [ "${1:-}" = "feed" ] && [ "${2:-}" = "show" ]; then
  if [ -n "${QP_POOL_FEED_FILE:-}" ] && [ -f "$QP_POOL_FEED_FILE" ]; then
    "$QP_REAL_NODE" -e 'const fs=require("fs");const d=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));process.stdout.write(JSON.stringify({entries:[{name:"fleet.model-pool",payload:JSON.stringify(d)}]})+"\n")' "$QP_POOL_FEED_FILE"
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
chmod +x "$QP_FLEET"
export FLEET_BIN="$QP_FLEET" AUTOPILOT_FLEET_TASK=01MAHKD57QE2GQD5DT809D976X
TEST_NAME="dispatch-hetero-quota-preflight"
SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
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
export AUTOPILOT_ENDPOINT_PREPROBE=off # no real HTTP endpoint in this sandbox
export AUTOPILOT_NONCLAUDE_HOME_DENY=0 # no nested user namespaces in this sandbox
# No cursor broker socket where the suite looks for one: the cursor seat runs the
# local CLI arm (CURSOR_LOCAL=1), which execs the cursor-agent stub directly.
export AUTOPILOT_CURSOR_BROKER_SOCK="$TEST_TMP/no-such-cursor-broker.sock"
export AUTOPILOT_STRIKE_WRITER=off ENGINE_CAPABILITY_DIR="$TEST_TMP/capabilities"
export AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/session-mode"
export DISPATCH_DETACH=0 AUTOPILOT_SETTLE_MS=0 DISPATCH_QUIET=1
mkdir -p "$ENGINE_CAPABILITY_DIR"
# quota-skip.js reads the fleet quota from this file (its own env seam; no new knob).
export AUTOPILOT_FLEET_QUOTA_JSON_FILE="$TEST_TMP/fleet-quota.json"

# Stub grok worker: the pinned engine that must NEVER be launched once the preflight
# switches; when it does run it dies with the quota line the classifier knows.
cat > "$TEST_TMP/bin/grok" <<'EOF_GROK'
#!/usr/bin/bash
printf 'grok %s\n' "$*" >> "${0%/*}/grok-calls.log"
case "$1" in
  --version) echo 'grok-cli 9.9.9 (test stub)'; exit 0 ;;
esac
echo 'grok stub: quota exceeded for this account' >&2
exit 1
EOF_GROK
chmod +x "$TEST_TMP/bin/grok"

# Stub cursor-agent (local cursor arm): completes with a commit so the switched child
# finishes the dispatch on the requested branch.
cat > "$TEST_TMP/bin/cursor-agent" <<'EOF_CURSOR'
#!/usr/bin/bash
printf 'cursor-agent %s\n' "$*" >> "${0%/*}/cursor-calls.log"
case "$1" in
  --version) echo 'cursor-agent 9.9.9 (test stub)'; exit 0 ;;
esac
cat > /dev/null   # consume the prompt on stdin
printf 'cursor switch fixture\n' > cursor-result.txt
git add cursor-result.txt
git -c user.email=t@t -c user.name=t commit -q -m 'stub cursor switch change'
exit 0
EOF_CURSOR
chmod +x "$TEST_TMP/bin/cursor-agent"

# Stub codex / agy / opencode: preflight candidates and the case-F pinned seat.
cat > "$TEST_TMP/bin/codex" <<'EOF_CODEX'
#!/usr/bin/bash
printf 'codex %s\n' "$*" >> "${0%/*}/codex-calls.log"
case "$*" in
  *"exec --help"*) printf -- '--dangerously-bypass-approvals-and-sandbox\n--dangerously-bypass-hook-trust\n'; exit 0 ;;
  *"--version"*) echo 'codex-cli 9.9.9 (test stub)'; exit 0 ;;
esac
printf 'codex switch fixture\n' > codex-result.txt
git add codex-result.txt
git -c user.email=t@t -c user.name=t commit -q -m 'stub codex switch change'
EOF_CODEX
chmod +x "$TEST_TMP/bin/codex"
cat > "$TEST_TMP/bin/agy" <<'EOF_AGY'
#!/usr/bin/bash
printf 'agy %s\n' "$*" >> "${0%/*}/agy-calls.log"
if [ "${1:-}" = "--version" ]; then echo 'agy 1.1.10'; exit 0; fi
if [ "${1:-}" = "models" ]; then printf 'gemini-4-hydrogen-low\tHydrogen\n'; exit 0; fi
case " $* " in *" --input-format "*) cat >/dev/null ;; esac
printf 'agy switch fixture\n' > agy-result.txt
git add agy-result.txt
git -c user.email=t@t -c user.name=t commit -q -m 'stub agy switch change'
printf '%s\n' '{"event":"result","result":{"status":"SUCCESS","response":"ok"}}'
EOF_AGY
chmod +x "$TEST_TMP/bin/agy"
cat > "$TEST_TMP/bin/opencode" <<'EOF_OPENCODE'
#!/usr/bin/bash
printf 'opencode %s\n' "$*" >> "${0%/*}/opencode-calls.log"
if [ "${1:-}" = "--version" ]; then echo 'opencode 1.0.0'; exit 0; fi
printf 'opencode switch fixture\n' > opencode-result.txt
git add opencode-result.txt
git -c user.email=t@t -c user.name=t commit -q -m 'stub opencode switch change'
printf 'ok\n'
EOF_OPENCODE
chmod +x "$TEST_TMP/bin/opencode"

# Stub node: the CN gate and the data-class lane check (case G refuses the cursor model).
cat > "$TEST_TMP/bin/node" <<'EOF_NODE'
#!/usr/bin/env bash
if [[ " $* " == *"cn-model-dispatch-gate.js"* ]]; then
  exit 0
fi
if [[ " $* " == *"data-class-policy.js"*"check-lane"* ]]; then
  if [ "${QP_BLOCK_CURSOR:-0}" = "1" ]; then
    _qp_i=1
    while [ "$_qp_i" -lt "$#" ]; do
      if [ "${!_qp_i}" = "--engine" ]; then
        _qp_next=$((_qp_i + 1))
        case "${!_qp_next}" in *grok-4.6*) echo 'data-class-lane: fixture refuses cursor model' >&2; exit 3 ;; esac
      fi
      _qp_i=$((_qp_i + 1))
    done
  fi
  exit 0
fi
if [ -z "${QP_REAL_NODE:-}" ]; then
  _qp_self="${0%/*}"; _qp_old_ifs="$IFS"; IFS=:
  for _qp_p in $PATH; do
    [ "$_qp_p" = "$_qp_self" ] && continue
    [ -x "$_qp_p/node" ] && { QP_REAL_NODE="$_qp_p/node"; break; }
  done
  IFS="$_qp_old_ifs"
fi
[ -n "${QP_REAL_NODE:-}" ] || { echo "node stub: no real node found" >&2; exit 127; }
exec "$QP_REAL_NODE" "$@"
EOF_NODE
chmod +x "$TEST_TMP/bin/node"
export QP_REAL_NODE="$(command -v node)"

# run_case <tag> [ENV=v...] — leaves CASE_EXIT / CASE_OUT / CASE_ERR / CASE_JSON.
run_case() {
  local tag="$1"; shift
  local runs="$TEST_TMP/runs-$tag"
  rm -rf "$runs"; mkdir -p "$runs"
  rm -f "$TEST_TMP/bin/grok-calls.log" "$TEST_TMP/bin/cursor-calls.log" \
    "$TEST_TMP/bin/codex-calls.log" "$TEST_TMP/bin/agy-calls.log" "$TEST_TMP/bin/opencode-calls.log"
  rm -f "$HOME/.autopilot/model-pool.cache.json"
  CASE_EXIT=0
  (cd "$SBX" && env PATH="$TEST_TMP/bin:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$runs" "$@" \
    "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --grok-bin "$TEST_TMP/bin/grok" \
    --codex-bin "$TEST_TMP/bin/codex" --agy-bin "$TEST_TMP/bin/agy" \
    --opencode-bin "$TEST_TMP/bin/opencode" --cursor-bin "$TEST_TMP/bin/cursor-agent" \
    --branch "feat/qpre-$tag" --prompt-file "$PROMPT" ${QP_EXTRA_ARGS+"${QP_EXTRA_ARGS[@]}"}) \
    </dev/null >"$TEST_TMP/$tag.out" 2>"$TEST_TMP/$tag.err" || CASE_EXIT=$?
  CASE_OUT="$(cat "$TEST_TMP/$tag.out")"
  CASE_ERR="$(cat "$TEST_TMP/$tag.err")"
  CASE_JSON="$(printf '%s\n' "$CASE_OUT" | "$QP_REAL_NODE" -e 'let s="";process.stdin.on("data",x=>s+=x).on("end",()=>{const rows=s.trim().split(/\r?\n/).filter(x=>x.startsWith("{"));let o=null;for(const r of rows){try{o=JSON.parse(r)}catch{}}process.stdout.write(JSON.stringify(o||{}))})')"
  if [ -n "${QP_DEBUG:-}" ]; then
    echo "=== DEBUG $tag stdout ==="; cat "$TEST_TMP/$tag.out"
    echo "=== DEBUG $tag stderr (tail 60) ==="; tail -n 60 "$TEST_TMP/$tag.err"
  fi
}

# qpre_pool <json array of cloud rows> — fake model-pool feed for _fb_cloud_candidates.
qpre_pool() {
  "$QP_REAL_NODE" -e '
const fs=require("fs");
const rows=JSON.parse(process.argv[2]);
const doc={schema:"fleet.model-pool/1",version:1,role_pools:{implementer:{cloud:rows,local:[]}}};
fs.writeFileSync(process.argv[1],JSON.stringify(doc));
' "$TEST_TMP/pool-doc.json" "$1" || fail "could not write fake pool doc"
  export QP_POOL_FEED_FILE="$TEST_TMP/pool-doc.json"
}
qpre_quota() { # used_7d reset_at_iso — the fake fleet quota file for quota-skip.js
  "$QP_REAL_NODE" -e 'process.stdout.write(JSON.stringify({harness:{grok:{used_7d:Number(process.argv[1]),used_5h:null,reset_at:process.argv[2]},kimi:{used_7d:0,used_5h:null,reset_at:null}}}))' "$1" "$2" > "$TEST_TMP/fleet-quota.json"
}
qp_calls_absent() { # log basename, case label
  if [ -s "$TEST_TMP/bin/$1-calls.log" ]; then
    fail "$2: $1 stub was invoked ($(wc -l < "$TEST_TMP/bin/$1-calls.log") calls)"
  fi
}
qp_calls_count() { # log basename, expected count, case label
  local n=0
  [ -f "$TEST_TMP/bin/$1-calls.log" ] && n="$(wc -l < "$TEST_TMP/bin/$1-calls.log")"
  [ "$n" = "$2" ] || fail "$3: $1 stub calls = $n, expected $2"
}
qp_json() { # js predicate over CASE_JSON (an expression on o), case label
  "$QP_REAL_NODE" -e 'const o=JSON.parse(process.argv[1]);if(!((o)=>('"$1"'))(o)){console.error("DIAG: "+JSON.stringify(o));process.exit(1);}' "$CASE_JSON" \
    || fail "$2"
}

QP_POOL_GROK_CURSOR='[{"runner":"grok","model":"grok-4.7","hint":"test grok"},{"runner":"cursor","model":"cursor-grok-4.6-low","hint":"test cursor"}]'

# (1) grok 100% with the reset in the future: the fake grok is never started, the dispatch
#     completes on the next candidate, the stderr line names from→to, branch unchanged.
qpre_pool "$QP_POOL_GROK_CURSOR"
qpre_quota 100 "2030-01-01T00:00:00Z"
QP_EXTRA_ARGS=(--runner grok --model grok-4.7)
run_case switch
unset QP_EXTRA_ARGS
assert_eq "$CASE_EXIT" 0 'switch: the dispatch completes on the switched seat'
qp_calls_absent grok 'switch'
qp_json 'o.runner==="cursor" && o.model==="cursor-grok-4.6-low"' 'switch: the result engine is the next candidate'
qp_json 'o.branch==="feat/qpre-switch"' 'switch: the requested branch name is unchanged'
qp_json 'o.status==="committed"' 'switch: the switched child ran and committed'
qp_json '(o.fell_back||{}).to_rung==="cursor/cursor-grok-4.6-low" && (o.fell_back||{}).from_runner==="grok" && (o.fell_back||{}).from_model==="grok-4.7" && JSON.stringify((o.fell_back||{}).skipped||[])===JSON.stringify(["grok/grok-4.7=quota_exhausted"])' 'switch: fell_back records from/to and the exhausted rung'
assert_contains "$CASE_ERR" '原引擎 grok/grok-4.7（' 'switch: the handover line names the original engine'
assert_contains "$CASE_ERR" '）→ 換成 cursor/cursor-grok-4.6-low' 'switch: the handover line names the replacement'
qp_calls_count cursor 1 'switch'

# (2) grok 100% but the reset time already passed: dispatch grok as before.
qpre_quota 100 "2020-01-01T00:00:00Z"
QP_EXTRA_ARGS=(--runner grok --model grok-4.7)
run_case reset-past
unset QP_EXTRA_ARGS
qp_calls_count grok 1 'reset-past'
qp_calls_absent cursor 'reset-past'
assert_eq "$CASE_EXIT" 1 'reset-past: the quota death exits 1 exactly as before'
qp_json 'o.status==="engine_unavailable" && !o.fell_back' 'reset-past: no switch, no fallback record'
assert_not_contains "$CASE_ERR" '換成' 'reset-past: no handover line'

# (3) quota file unreadable: dispatch grok as before.
qpre_quota 100 "2030-01-01T00:00:00Z"
printf 'not json at all' > "$TEST_TMP/fleet-quota.json"
QP_EXTRA_ARGS=(--runner grok --model grok-4.7)
run_case unreadable
unset QP_EXTRA_ARGS
qp_calls_count grok 1 'unreadable'
qp_calls_absent cursor 'unreadable'
qp_json 'o.status==="engine_unavailable" && !o.fell_back' 'unreadable: no switch, no fallback record'
assert_not_contains "$CASE_ERR" '換成' 'unreadable: no handover line'

# (4) grok 50%: dispatch grok as before.
qpre_quota 50 "2030-01-01T00:00:00Z"
QP_EXTRA_ARGS=(--runner grok --model grok-4.7)
run_case half
unset QP_EXTRA_ARGS
qp_calls_count grok 1 'half'
qp_calls_absent cursor 'half'
qp_json 'o.status==="engine_unavailable" && !o.fell_back' 'half: no switch, no fallback record'

# (5) every candidate unusable: one reason line, then the pinned engine as before —
#     no new failure kind.
qpre_pool '[{"runner":"grok","model":"grok-4.7","hint":"test grok"},{"runner":"nosuchengine","model":"m1","hint":"no binary"}]'
qpre_quota 100 "2030-01-01T00:00:00Z"
QP_EXTRA_ARGS=(--runner grok --model grok-4.7)
run_case all-dead
unset QP_EXTRA_ARGS
qp_calls_count grok 1 'all-dead'
qp_calls_absent cursor 'all-dead'
assert_eq "$CASE_EXIT" 1 'all-dead: exits 1 like today'
qp_json 'o.status==="engine_unavailable" && !o.fell_back' 'all-dead: the pinned engine result stands unchanged'
assert_contains "$CASE_ERR" '照原引擎續派' 'all-dead: one reason line announces the fall-through'
assert_contains "$CASE_ERR" 'binary_not_found' 'all-dead: the reason names the candidate skip'

# (6) opencode (incl. a grok-named model): another quota, never re-routed.
qpre_pool "$QP_POOL_GROK_CURSOR"
qpre_quota 100 "2030-01-01T00:00:00Z"
QP_EXTRA_ARGS=(--runner opencode --model "opencode-go/grok-4.7")
run_case opencode-go
unset QP_EXTRA_ARGS
assert_not_contains "$CASE_ERR" '換成' 'opencode-go: no handover line'
qp_calls_absent grok 'opencode-go'
qp_calls_absent cursor 'opencode-go'
if [ -s "$TEST_TMP/bin/opencode-calls.log" ]; then
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  fail 'opencode-go: the pinned opencode seat never ran'
fi

# (7) the data-class gate refuses a candidate: it is never picked.
qpre_pool '[{"runner":"grok","model":"grok-4.7","hint":"test grok"},{"runner":"cursor","model":"cursor-grok-4.6-low","hint":"test cursor"},{"runner":"codex","model":"gpt-6.1-terra","hint":"test codex"}]'
qpre_quota 100 "2030-01-01T00:00:00Z"
QP_EXTRA_ARGS=(--runner grok --model grok-4.7)
run_case dc-refused QP_BLOCK_CURSOR=1
unset QP_EXTRA_ARGS
assert_eq "$CASE_EXIT" 0 'dc-refused: the dispatch completes on codex'
qp_calls_absent grok 'dc-refused'
qp_calls_absent cursor 'dc-refused'
qp_json 'o.runner==="codex"' 'dc-refused: the refused candidate is skipped, codex runs'
qp_json 'JSON.stringify((o.fell_back||{}).skipped||[])===JSON.stringify(["grok/grok-4.7=quota_exhausted","cursor/cursor-grok-4.6-low=data_class_refused"])' 'dc-refused: the refusal is recorded, not bypassed'
assert_contains "$CASE_ERR" '→ 換成 codex/gpt-6.1-terra' 'dc-refused: the handover names codex'

# (8) an already-switched child (the chain's own marker) never switches again.
qpre_pool "$QP_POOL_GROK_CURSOR"
qpre_quota 100 "2030-01-01T00:00:00Z"
QP_EXTRA_ARGS=(--runner grok --model grok-4.7)
run_case already AUTOPILOT_HETERO_FELL_BACK=1 AUTOPILOT_HETERO_FELL_BACK_JSON='{"from_runner":"grok","from_model":"grok-4.7","to_rung":"grok/grok-4.7","fallback":{"from":"grok'"@"'grok-4.7","to":"grok/grok-4.7","reason":"quota_exhausted"},"skipped":[]}'
unset QP_EXTRA_ARGS
qp_calls_count grok 1 'already'
qp_calls_absent cursor 'already'
qp_json 'o.fell_back && o.fell_back.to_rung==="grok/grok-4.7"' 'already: the preset fell_back rides through, no new record'
assert_not_contains "$CASE_ERR" '換成' 'already: no second handover'

# (9) explicit --sandbox-root exam (a real exam): never re-route, even at grok 100%.
#     The exam sandbox may fail to build early in this sandbox — that is fine;
#     what must hold is no handover line and no candidate engine started.
qpre_pool "$QP_POOL_GROK_CURSOR"
qpre_quota 100 "2030-01-01T00:00:00Z"
QP_EXTRA_ARGS=(--runner grok --model grok-4.7 --sandbox-root exam)
run_case exam-explicit
unset QP_EXTRA_ARGS
qp_calls_absent cursor 'exam-explicit'
assert_not_contains "$CASE_ERR" '換成' 'exam-explicit: no handover line'

# (10) qualification override: never re-route, even at grok 100%.
qpre_pool "$QP_POOL_GROK_CURSOR"
qpre_quota 100 "2030-01-01T00:00:00Z"
QP_EXTRA_ARGS=(--runner grok --model grok-4.7)
run_case qualification AUTOPILOT_QUALIFICATION_OVERRIDE=test
unset QP_EXTRA_ARGS
qp_calls_count grok 1 'qualification'
qp_calls_absent cursor 'qualification'
assert_not_contains "$CASE_ERR" '換成' 'qualification: no handover line'

finalize_test
