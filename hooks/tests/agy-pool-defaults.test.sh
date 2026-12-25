#!/usr/bin/env bash
# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
# isolation-exempt: 會經 bwrap 沙箱跑本機引擎，隔離裡開不了第二層
# agy-pool-defaults.test.sh — Fleet-Task 01MAPY2SXRVQSA1C3FJ4W1CZZQ: the four dispatch rails read
# the agy default from the fleet model pool (feed -> cache -> builtin) and rename an old seat name
# to its live id BEFORE the first usage record. FAKE fleet and FAKE agy throughout (never the real
# CLIs). Three layers, so a host without unprivileged user namespaces (this lane) still verifies the
# pool logic and the hetero path, while the bwrap-bound review rail runs where it can:
#
#   LAYER 1 — pool logic, via scripts/lib/agy-model-alias.sh (pure node; runs on every host):
#     (a) pool runner_defaults.agy.reviewer names another seat -> the reviewer default IS that seat
#         (base is red: base had no agy_default_model — the reviewer default was a hardcoded roster)
#     (b) both pool sections missing / unreadable / broken -> builtin values, and a VALID section in
#         the same doc still works (per-section degrade, never rejects the whole doc)
#     (c) agy_rename_model gemini-4-carbon-high -> gemini-4-neon-high, exactly one stderr line
#         (base is red: base sent carbon unchanged)
#     (d) hydrogen's four tiers each rename to the same-tier helium; an unrenamed model is silent
#   LAYER 2 — the review RAIL (dispatch-review.sh, agy under its bwrap tool-containment sandbox;
#     runs only where bwrap can create a namespace, i.e. the full-gate host):
#     (a') a review without --model dispatches the pool's reviewer default
#     (c') an explicit carbon review: the sent model AND the usage-ledger row are neon, one stderr line
#     (f)  after a rename, a failed review never re-dispatches the same model: with the same-tier
#          neon rung spelled in the config, the rung the rename lands back on is skipped and the
#          retreat takes a DIFFERENT family
#     (f2) with no written rung, resolve fills a cross-family rung directly: the retreat still
#          lands on a DIFFERENT family, the failed model exactly once
#   LAYER 3 — the hetero rail (dispatch-hetero.sh, agy runs without bwrap; runs on every host):
#     (e) exam/qualification paths with an explicit carbon are NOT renamed (the formal exam root
#        refuses login-bound engines before any dispatch; AUTOPILOT_AGY_POOL_RENAME=off passes carbon;
#        the ungated control renames)
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
install_cli_sentinels
scrub_session_env
unset AUTOPILOT_TOKEN_SEAT AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID AUTOPILOT_MISSION_ROOT_RUN_ID \
  AUTOPILOT_PARENT_RUN_ID AUTOPILOT_RECONCILE_RECEIPT AUTOPILOT_WORKTREE_ROOT_RUN_ID \
  AUTOPILOT_DISPATCH_DEPTH AUTOPILOT_QUALIFICATION_OVERRIDE AUTOPILOT_AGY_REVIEW_RETREATED \
  AUTOPILOT_AGY_RETREAT_SERVED_BY AUTOPILOT_AGY_RETREAT_LOG_ROW AUTOPILOT_AGY_POOL_RENAME \
  AUTOPILOT_FLEET_BIN AUTOPILOT_HOME AUTOPILOT_LIVE_DIR 2>/dev/null || true
export AUTOPILOT_STRIKE_WRITER=off
export DISPATCH_QUIET=1
export AUTOPILOT_SETTLE_MS=0
export AUTOPILOT_TOPOLOGY_FILE="$TEST_TMP/no-topology.json"
export AUTOPILOT_ENDPOINTS_ENV="$TEST_TMP/no-endpoints.env"
: > "$AUTOPILOT_ENDPOINTS_ENV"
chmod 600 "$AUTOPILOT_ENDPOINTS_ENV"
export AUTOPILOT_DISPATCH_BOARD_PUBLISH=off
[ "${AUTOPILOT_ENDPOINT_PREPROBE:-}" = "off" ] || fail "preprobe default is not off"

# bwrap capability probe — the EXACT flag set the review rail's agy tool-containment sandbox uses
# (not just `command -v`): a present-but-unusable bwrap (blocked user namespaces) must read as broken.
BWRAP_WORKS=0
if command -v bwrap >/dev/null 2>&1 \
   && bwrap --ro-bind / / --dev /dev --proc /proc --tmpfs /dev/shm --tmpfs /run/user true 2>/dev/null; then
  BWRAP_WORKS=1
fi
# Where bwrap cannot nest, the non-Claude worker sandbox is not the subject under test: run the
# agy stub directly (sibling precedent: scripts/dispatch-hetero-outbound-scan.test.js).
if [ "$BWRAP_WORKS" = "0" ]; then
  export AUTOPILOT_NONCLAUDE_HOME_DENY=0
fi

REVIEW="$REPO_ROOT/scripts/dispatch-review.sh"
AGY_ALIAS_LIB="$REPO_ROOT/scripts/lib/agy-model-alias.sh"
DIFF="$TEST_TMP/diff.txt"
printf 'diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n' > "$DIFF"

jget() {
  node -e 'let v=JSON.parse(process.argv[1]); for (const k of process.argv[2].split(".")) v = v == null ? v : v[k]; process.stdout.write(v === null || v === undefined ? "null" : (typeof v === "object" ? JSON.stringify(v) : String(v)));' "$1" "$2"
}
json_line() { printf '%s\n' "$1" | grep '^{' | tail -n 1; }
line_count() {
  if [ -f "$1" ]; then
    grep -c . "$1" || true
  else
    printf '0\n'
  fi
}

# --- fake fleet (model-pool feed) -----------------------------------------------------------
# One dir per case: a `fleet` bin answering `feed show fleet.model-pool` with the case doc, plus a
# FRESH AUTOPILOT_HOME so the model-pool cache (feed -> cache -> builtin) never inherits another
# case's pool. "-" is a broken courier (the feed is unreadable).
make_pool_case() { # $1 tag, $2 doc file ("-" = broken courier)
  local tag="$1" doc="$2"
  local dir="$TEST_TMP/pool-$tag"
  mkdir -p "$dir/home/.autopilot"
  if [ "$doc" = "-" ]; then
    printf '#!/usr/bin/env bash\necho courier-missing >&2\nexit 1\n' > "$dir/fleet"
  else
    node -e '
      const fs = require("node:fs");
      const payload = JSON.stringify(JSON.parse(fs.readFileSync(process.argv[1], "utf8")));
      fs.writeFileSync(process.argv[2], JSON.stringify({ entries: [{ name: "fleet.model-pool", payload }] }) + "\n");
    ' "$doc" "$dir/feed.json"
    cat > "$dir/fleet" <<EOF
#!/usr/bin/env bash
if [[ "\$1" == feed && "\$2" == show ]]; then
  cat "$(cd "$dir" && pwd)/feed.json"
  exit 0
fi
echo unexpected >&2
exit 2
EOF
    chmod +x "$dir/fleet"
  fi
  export AUTOPILOT_FLEET_BIN="$(cd "$dir" && pwd)/fleet"
  export AUTOPILOT_HOME="$dir/home/.autopilot"
}

# The pool doc with the builtin tables spelled out (cases c/f): the rename must come from the
# PUBLISHED feed, not from the builtin fallback — same rows, different source.
DOC_POOL="$TEST_TMP/doc-pool.json"
cat > "$DOC_POOL" <<'JSON'
{
  "schema": "fleet.model-pool/1",
  "version": 3,
  "runner_defaults": {
    "agy": {
      "default": "gemini-helium-low",
      "implementer": "gemini-helium-low",
      "reviewer": "gemini-4-neon-high"
    }
  },
  "model_renames": {
    "agy": [
      { "from": "gemini-4-carbon*", "to": "gemini-4-neon-high" },
      { "from": "gemini-4-argon*", "to": "gemini-4-neon-high" },
      { "from": "gemini-4-hydrogen-low", "to": "gemini-helium-low" },
      { "from": "gemini-4-hydrogen-medium", "to": "gemini-helium-medium" },
      { "from": "gemini-4-hydrogen-high", "to": "gemini-helium-high" },
      { "from": "gemini-4-hydrogen-xhigh", "to": "gemini-helium-xhigh" },
      { "from": "gemini-flash*", "to": "gemini-4-neon-high" }
    ]
  }
}
JSON

# The lib under test (defines agy_default_model / agy_rename_model and the builtin fallbacks).
# shellcheck source=../../scripts/lib/agy-model-alias.sh
. "$AGY_ALIAS_LIB"

# =================================================================================================
# LAYER 1 — pool logic via the lib (pure node; runs on every host)
# =================================================================================================

# --- (a) the pool's per-role default is authoritative (reviewer + implementer) ------------------
DOC_A="$TEST_TMP/doc-a.json"
cat > "$DOC_A" <<'JSON'
{
  "schema": "fleet.model-pool/1",
  "runner_defaults": {
    "agy": {
      "default": "test-pool-impl-seat",
      "implementer": "test-pool-impl-gemini-seat",
      "reviewer": "test-pool-gemini-reviewer"
    }
  },
  "model_renames": {
    "agy": [ { "from": "gemini-4-carbon*", "to": "gemini-4-neon-high" } ]
  }
}
JSON
make_pool_case a "$DOC_A"
assert_eq "$(agy_default_model reviewer)" "test-pool-gemini-reviewer" \
  "(a) the pool's reviewer default is what a --model-less review takes"
assert_eq "$(agy_default_model implementer)" "test-pool-impl-gemini-seat" \
  "(a) the pool's implementer default is what a --model-less dispatch takes"
# A role the pool does not name falls back to the runner's `default` row, never a rail constant.
DOC_A2="$TEST_TMP/doc-a2.json"
cat > "$DOC_A2" <<'JSON'
{ "schema": "fleet.model-pool/1",
  "runner_defaults": { "agy": { "default": "test-pool-shared-seat" } },
  "model_renames": { "agy": [] } }
JSON
make_pool_case a2 "$DOC_A2"
assert_eq "$(agy_default_model research)" "test-pool-shared-seat" \
  "(a) an unnamed role falls back to the runner's default row"

# --- (b) missing / unreadable / broken pool sections -> builtins, per section --------------------
# (b1) unreadable feed, no cache: the builtin defaults answer.
make_pool_case b1 "-"
assert_eq "$(agy_default_model reviewer)" "gemini-4-neon-high" \
  "(b1) broken feed: builtin reviewer default gemini-4-neon-high"
assert_eq "$(agy_default_model implementer)" "gemini-helium-low" \
  "(b1) broken feed: builtin implementer default gemini-helium-low"
assert_eq "$(agy_rename_model gemini-4-carbon-high 2>/dev/null)" "gemini-4-neon-high" \
  "(b1) broken feed: builtin rename carbon -> neon"
# (b2) feed up, BOTH sections missing: builtins again.
DOC_B2="$TEST_TMP/doc-b2.json"
printf '%s\n' '{"schema":"fleet.model-pool/1","roles":{},"engine_rules":[]}' > "$DOC_B2"
make_pool_case b2 "$DOC_B2"
assert_eq "$(agy_default_model reviewer)" "gemini-4-neon-high" \
  "(b2) both sections missing: builtin reviewer default"
assert_eq "$(agy_default_model implementer)" "gemini-helium-low" \
  "(b2) both sections missing: builtin implementer default"
# (b3) one section broken, the other valid: each degrades independently and the valid one works.
DOC_B3="$TEST_TMP/doc-b3.json"
cat > "$DOC_B3" <<'JSON'
{
  "schema": "fleet.model-pool/1",
  "runner_defaults": { "agy": { "reviewer": "test-pool-b3-gemini-reviewer" } },
  "model_renames": { "agy": { "gemini-4-carbon*": "gemini-4-neon-high" } }
}
JSON
make_pool_case b3 "$DOC_B3"
assert_eq "$(agy_default_model reviewer)" "test-pool-b3-gemini-reviewer" \
  "(b3) the valid runner_defaults section still works beside a broken sibling"
assert_eq "$(agy_rename_model gemini-4-carbon-high 2>/dev/null)" "gemini-4-neon-high" \
  "(b3) the broken model_renames section degrades to builtin (carbon -> neon)"

# --- (c) explicit carbon: renamed to neon, exactly one stderr line ------------------------------
make_pool_case c "$DOC_POOL"
C_ERR="$TEST_TMP/c-rename.err"
C_MODEL="$(agy_rename_model gemini-4-carbon-high 2>"$C_ERR")"
assert_eq "$C_MODEL" "gemini-4-neon-high" "(c) carbon-high renames to neon-high"
assert_eq "$(grep -c 'agy：gemini-4-carbon-high 已改用 gemini-4-neon-high' "$C_ERR" || true)" "1" \
  "(c) exactly one rename line, on stderr"
# The rename is idempotent in effect: re-applying to the (already-live) id is a no-op, no line.
C_ERR2="$TEST_TMP/c-rename2.err"
C_MODEL2="$(agy_rename_model gemini-4-neon-high 2>"$C_ERR2")"
assert_eq "$C_MODEL2" "gemini-4-neon-high" "(c) the live id is not renamed again"
assert_eq "$(grep -c '已改用' "$C_ERR2" || true)" "0" "(c) no line for an id with no rule"

# --- (d) hydrogen's four tiers -> same-tier helium ----------------------------------------------
make_pool_case d "$DOC_POOL"
while read -r from to; do
  got="$(agy_rename_model "$from" 2>/dev/null)"
  assert_eq "$got" "$to" "(d) $from renames to $to"
done <<'MAP'
gemini-4-hydrogen-low gemini-helium-low
gemini-4-hydrogen-medium gemini-helium-medium
gemini-4-hydrogen-high gemini-helium-high
gemini-4-hydrogen-xhigh gemini-helium-xhigh
MAP
D_ERR="$TEST_TMP/d-rename.err"
agy_rename_model gemini-4-hydrogen-high >/dev/null 2>"$D_ERR"
assert_eq "$(grep -c 'agy：gemini-4-hydrogen-high 已改用 gemini-helium-high' "$D_ERR" || true)" "1" \
  "(d) a rename prints exactly one line"
D_ERR2="$TEST_TMP/d-quiet.err"
agy_rename_model gemini-4-neon-high >/dev/null 2>"$D_ERR2"
assert_eq "$(grep -c '已改用' "$D_ERR2" || true)" "0" "(d) an unrenamed model prints nothing"

# =================================================================================================
# LAYER 3 — the hetero rail (agy runs without bwrap; runs on every host)
# =================================================================================================
HETERO="$REPO_ROOT/scripts/dispatch-hetero.sh"
GIT="git -c user.email=t@t -c user.name=t -c init.defaultBranch=develop -c commit.gpgsign=false"
SBX="$TEST_TMP/repo"
mkdir -p "$SBX"
$GIT -C "$SBX" init -q
$GIT -C "$SBX" commit -q --allow-empty -m base
PROMPT="$TEST_TMP/prompt.txt"
printf 'Update agy-pool-fixture.txt.\n' > "$PROMPT"
export AUTOPILOT_QUALIFIED_FILE="$TEST_TMP/missing-qualified.json"
export AUTOPILOT_PACE_FILE="$TEST_TMP/missing-pace.json"
export AUTOPILOT_GROK_PROBE=off
export DISPATCH_DETACH=0 DISPATCH_QUIET=1
mkdir -p "$HOME/.codex" "$AUTOPILOT_SESSION_MODE_DIR"
# The pre-start login-copy gate reads a codex access-token expiry; build one at runtime (never a
# hardcoded token). agy does not consume it, but the gate runs before the runner branch.
node -e '
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const exp = Math.floor(Date.now() / 1000) + 3 * 86400;
  const jwt = `${b64({alg:"none",typ:"JWT"})}.${b64({exp})}.FAKE-SIGNATURE-NOT-REAL`;
  require("fs").writeFileSync(process.argv[1], JSON.stringify({ auth_mode: "chatgpt", OPENAI_API_KEY: null,
    tokens: { access_token: jwt, refresh_token: "FAKE-REFRESH-NOT-REAL" } }) + "\n", { mode: 0o600 });
' "$HOME/.codex/auth.json"

ENVELOPE="$TEST_TMP/emit-agy-envelope"
cat > "$ENVELOPE" <<'EOF'
#!/usr/bin/env bash
node -e 'process.stdout.write(JSON.stringify({conversation_id:"fixture",duration_seconds:1,num_turns:1,response:"self-report: DONE",status:"SUCCESS",usage:{input_tokens:1,output_tokens:1,total_tokens:2}}))'
EOF
chmod +x "$ENVELOPE"
STUB_IMPL="$TEST_TMP/agy-impl-stub"
AGY_SPAWN="$TEST_TMP/agy-impl-spawned"
cat > "$STUB_IMPL" <<EOF
#!/usr/bin/env bash
printf '%s\n' "\$@" >> "$AGY_SPAWN"
printf 'agy fixture\n' >> agy-pool-fixture.txt
"$ENVELOPE"
EOF
chmod +x "$STUB_IMPL"
make_agy_stub_versioned "$STUB_IMPL"
hetero_case() { # $1 tag, rest = extra args
  local tag="$1"; shift
  RUNS="$TEST_TMP/hruns-$tag"
  mkdir -p "$RUNS"
  : > "$AGY_SPAWN"
  OUT="$(cd "$SBX" && AUTOPILOT_DISPATCH_RUNS_DIR="$RUNS" "$HETERO" --no-verify-tip --no-verify-reason "fixture run" \
    --branch "feat/pool-$tag" --prompt-file "$PROMPT" "$@" --timeout 30s </dev/null 2>&1)"; EXIT=$?
}
make_pool_case e "$DOC_POOL"
# (e1) the formal exam root refuses login-bound engines before any dispatch: no rename, no spawn.
hetero_case e1-exam --runner agy --model gemini-4-carbon-high --sandbox-root exam --agy-bin "$STUB_IMPL"
assert_neq "$EXIT" "0" "(e1) --sandbox-root exam refuses agy (rc=$EXIT)"
assert_contains "$OUT" "engine cannot be examined under isolation" "(e1) the refusal names the isolation rule"
assert_eq "$(wc -c < "$AGY_SPAWN" | tr -d ' ')" "0" "(e1) agy is not spawned"
assert_eq "$(grep -c '已改用' <<< "$OUT" || true)" "0" "(e1) no rename line"
# (e2) the rename-off gate (qualification/exam env) passes the old seat name through.
AUTOPILOT_AGY_POOL_RENAME=off hetero_case e2-rename-off --runner agy --model gemini-4-carbon-high --agy-bin "$STUB_IMPL"
assert_eq "$EXIT" "0" "(e2) rename-off: exits 0"
assert_eq "$(grep -c -x -e gemini-4-carbon-high "$AGY_SPAWN")" "1" "(e2) the old seat name reaches the runner"
assert_eq "$(grep -c -e 'gemini-4-neon' "$AGY_SPAWN" || true)" "0" "(e2) nothing renamed"
assert_eq "$(grep -c '已改用' <<< "$OUT" || true)" "0" "(e2) no rename line"
# (e3) control: the same call WITHOUT the gate renames to the live id.
hetero_case e3-rename-on --runner agy --model gemini-4-carbon-high --agy-bin "$STUB_IMPL"
assert_eq "$EXIT" "0" "(e3) control: exits 0"
assert_eq "$(grep -c -x -e gemini-4-neon-high "$AGY_SPAWN")" "1" "(e3) the renamed seat reaches the runner"
assert_eq "$(grep -c -e 'gemini-4-carbon' "$AGY_SPAWN" || true)" "0" "(e3) the old seat name never reaches the runner"
assert_eq "$(grep -c 'agy：gemini-4-carbon-high 已改用 gemini-4-neon-high' <<< "$OUT" || true)" "1" \
  "(e3) exactly one rename line"

# =================================================================================================
# LAYER 2 — the review rail (agy under its bwrap tool-containment sandbox; needs a working bwrap)
# =================================================================================================
if [ "$BWRAP_WORKS" = "1" ]; then
  # Fake agy for the review rail: a verdict-framed envelope, or a rate-limit line.
  # AGY_CASE: ship (default) | neon-limited (only neon fails) | garbage.
  STUB="$TEST_TMP/agy-review-stub"
  cat > "$STUB" <<'EOF'
#!/usr/bin/env bash
model=""
agent=""
prompt=""
prev=""
for a in "$@"; do
  [ "$prev" = --model ] && model="$a"
  [ "$prev" = --agent ] && agent="$a"
  [ "$prev" = -p ] && prompt="$a"
  prev="$a"
done
limited=0
case "${AGY_CASE:-ship}" in
  neon-limited) case "$model" in *neon*) limited=1 ;; esac ;;
  all-limited) limited=1 ;;
esac
if [ "$limited" -eq 1 ]; then
  echo "rate limit: reviewer unavailable for this attempt" >&2
  exit 1
fi
agy_app="${HOME:-}/.gemini/antigravity-cli"
if [ -z "$agent" ] || ! grep -qx 'tools: \[\]' "$agy_app/agents/$agent/agent.md" 2>/dev/null; then
  echo "agy stub: review not run under a tool-less agent (--agent '$agent')" >&2
  exit 3
fi
mkdir -p "$agy_app/log" "$agy_app/brain/conv-1/.system_generated/logs"
echo 'I0924 cli_setting_manager.go:92] CLI settings initialized' > "$agy_app/log/cli-stub.log"
{
  echo '{"step_index":0,"type":"USER_INPUT","content":"prompt"}'
  echo '{"step_index":2,"type":"PLANNER_RESPONSE","content":"answer"}'
} > "$agy_app/brain/conv-1/.system_generated/logs/transcript.jsonl"
if [ "${AGY_CASE:-ship}" = "garbage" ]; then
  response_text='plain text with no verdict frame'
else
  begin="$(printf '%s\n' "$prompt" | sed -n 's/^\(<<<AUTOPILOT-REVIEW-[0-9a-f]\{32\}>>>\)$/\1/p' | sed -n '1p')"
  end="$(printf '%s\n' "$prompt" | sed -n 's/^\(<<<AUTOPILOT-END-[0-9a-f]\{32\}>>>\)$/\1/p' | sed -n '1p')"
  [ -n "$begin" ] && [ -n "$end" ] || { echo "agy stub: frame markers missing" >&2; exit 4; }
  response_text="$(printf '%s\n' "$begin" "VERDICT: SHIP-AS-IS" "FINDINGS: none" \
    "NO-FINDING-PROOF: checked=fixture diff and acceptance criteria; evidence=the changed slice was traced against the fixture; conclusion=no concrete blocking discrepancy was observed" \
    "$end")"
fi
RESPONSE="$response_text" node -e '
  process.stdout.write(JSON.stringify({
    conversation_id: "fixture",
    duration_seconds: 1,
    num_turns: 1,
    response: process.env.RESPONSE,
    status: "SUCCESS",
    usage: {
      cache_read_tokens: 7,
      input_tokens: 101,
      output_tokens: 23,
      thinking_tokens: 11,
      total_tokens: 142
    }
  }));
'
exit 0
EOF
  chmod +x "$STUB"
  make_agy_stub_versioned "$STUB"

  # bwrap wrapper (host-side, outside the sandbox): count only the agy invocations. The home-deny
  # capability probe runs `true`, not the stub, so it is never counted.
  WRAP="$TEST_TMP/bwrap-wrap"
  mkdir -p "$WRAP"
  cat > "$WRAP/bwrap" <<EOF
#!/usr/bin/env bash
case " \$* " in *" $STUB "*) printf '%s\\n' "\$*" >> "\${BWRAP_LOG:?}" ;; esac
exec $(command -v bwrap) "\$@"
EOF
  chmod +x "$WRAP/bwrap"
  # A grok seat the cross-family retreat can actually dispatch to (the real CLI is never in a sandbox).
  GROK_BIND="$TEST_TMP/grok-bind"
  mkdir -p "$GROK_BIND"
  GROK_ARGV_LOG="$TEST_TMP/grok-argv"
  cat > "$GROK_BIND/grok" <<EOF
#!/usr/bin/env bash
printf '%s\\n' "\$*" >> "$GROK_ARGV_LOG"
printf 'not a review\\n'
exit 0
EOF
  chmod +x "$GROK_BIND/grok"

  review_cfg() { # $1 path, $2 extra reviewer lines (may be empty)
    {
      printf '%s\n' "- on_engine_unavailable: ask"
      printf '%s\n' "- override: reviewer | until 2099-01-01 | agy pool defaults"
      cat <<'PIN'
- consult_dispatch: off
- discuss_dispatch: off
PIN
      [ -n "${2:-}" ] && printf '%s\n' "$2"
    } > "$1"
  }

  review_run() { # $1 tag, $2 config, $3 AGY_CASE, rest = extra review args
    local tag="$1" cfg="$2" agy_case="$3"; shift 3
    RUN_CAP="$TEST_TMP/cap-$tag"
    mkdir -p "$RUN_CAP"
    RUN_LOG="$TEST_TMP/bwrap-$tag.log"
    : > "$RUN_LOG"
    : > "$GROK_ARGV_LOG"
    local out="$TEST_TMP/out-$tag" err="$TEST_TMP/err-$tag"
    set +e
    REVIEW_LOOP_CONFIG_OVERRIDE="$cfg" ENGINE_CAPABILITY_DIR="$RUN_CAP" \
      AGY_CASE="$agy_case" BWRAP_LOG="$RUN_LOG" PATH="$WRAP:$GROK_BIND:$PATH" \
      AUTOPILOT_LIVE_DIR="$TEST_TMP/live-$tag" \
      "$REVIEW" --runner agy "$@" \
        --diff-file "$DIFF" --context-window off --timeout 30s --bin "$STUB" \
        >"$out" 2>"$err" < /dev/null
    RUN_RC=$?
    set -uo pipefail
    RUN_OUT="$(json_line "$(cat "$out")")"
    RUN_ERR="$(cat "$err")"
  }

  # --- (a') a review without --model dispatches the pool's reviewer default --------------------
  CFG_A="$TEST_TMP/reviewer-a.md"
  review_cfg "$CFG_A" "- reviewer_engine: test-pool-gemini-reviewer
- reviewer_runner: agy
- reviewer_effort: high"
  make_pool_case arail "$DOC_A"
  review_run a-rail "$CFG_A" ship
  assert_eq "$RUN_RC" "0" "(a') pool-default review: exit 0 ($RUN_OUT)"
  assert_eq "$(jget "$RUN_OUT" model)" "test-pool-gemini-reviewer" "(a') the pool reviewer default is what runs"
  assert_eq "$(grep -c -- "--model test-pool-gemini-reviewer" "$RUN_LOG" || true)" "1" "(a') one agy invocation carries the pool seat"

  # --- (c') explicit carbon: sent model + usage-ledger row are neon, one stderr line -----------
  CFG_C="$TEST_TMP/reviewer-c.md"
  review_cfg "$CFG_C" "- reviewer_engine: gemini-4-carbon-high
- reviewer_runner: agy
- reviewer_effort: high
- reviewer_on_engine_unavailable: cloud-fallback"
  make_pool_case crail "$DOC_POOL"
  review_run c-rail "$CFG_C" ship --model gemini-4-carbon-high --effort high
  assert_eq "$RUN_RC" "0" "(c') explicit carbon: exit 0 ($RUN_OUT)"
  assert_eq "$(jget "$RUN_OUT" model)" "gemini-4-neon-high" "(c') the result carries the renamed model"
  assert_eq "$(grep -c -- "--model gemini-4-carbon-high" "$RUN_LOG" || true)" "0" "(c') the old seat never reaches the runner"
  assert_eq "$(grep -c -- "--model gemini-4-neon-high" "$RUN_LOG" || true)" "1" "(c') exactly one agy invocation, with the renamed seat"
  assert_eq "$(grep -c 'agy：gemini-4-carbon-high 已改用 gemini-4-neon-high' <<<"$RUN_ERR" || true)" "1" \
    "(c') exactly one rename line on stderr"
  C_LEDGER="$(ls "$TEST_TMP"/live-c-rail/dispatch-usage-*.jsonl 2>/dev/null | head -1)"
  [ -n "$C_LEDGER" ] || fail "(c') no usage ledger row written under $TEST_TMP/live-c-rail"
  assert_eq "$(grep -c '"model":"gemini-4-carbon' "$C_LEDGER" || true)" "0" \
    "(c') the usage record never names the old seat"
  [ "$(grep -c '"model":"gemini-4-neon-high"' "$C_LEDGER")" -ge 1 ] \
    || fail "(c') the usage record does not carry the renamed model: $(head -c 400 "$C_LEDGER")"

  # --- (f) after a rename, no second dispatch to the same model --------------------------------
  # neon (the renamed carbon) is rate-limited; the config SPELLS the same-tier neon rung as the
  # fallback (reviewer_cloud_fallback_rung — the field resolve-review-loop.sh keeps verbatim when
  # written), so the fallback rung IS the rename target: re-dispatching it once is a guaranteed
  # second failure. The retreat must land on a DIFFERENT family (the grok stub answers), and the
  # failed model runs exactly once.
  CFG_F="$TEST_TMP/reviewer-f.md"
  review_cfg "$CFG_F" "- reviewer_engine: gemini-4-carbon-high
- reviewer_runner: agy
- reviewer_effort: high
- reviewer_on_engine_unavailable: cloud-fallback
- reviewer_cloud_fallback_rung: gemini-4-neon-high/high@agy"
  make_pool_case frail "$DOC_POOL"
  review_run f "$CFG_F" neon-limited --model gemini-4-carbon-high --effort high
  assert_eq "$RUN_RC" "1" "(f) exit 1 (the grok seat answers no_verdict in this sandbox)"
  assert_eq "$(jget "$RUN_OUT" status)" "no_verdict" "(f) the final status is the cross-family seat's"
  assert_eq "$(jget "$RUN_OUT" served_by)" "grok-4.7/high@grok" "(f) served_by names the different-family rung"
  assert_eq "$(grep -c -- "--model gemini-4-neon-high" "$RUN_LOG" || true)" "1" "(f) the failed model ran exactly once"
  assert_eq "$(grep -c -- "--model gemini-4-carbon-high" "$RUN_LOG" || true)" "0" "(f) the config seat never ran"
  assert_eq "$(line_count "$RUN_LOG")" "1" "(f) no second agy dispatch at all"
  assert_contains "$(cat "$GROK_ARGV_LOG")" "--model grok-4.7" "(f) the different-family seat was dispatched"
  assert_contains "$RUN_ERR" "is the failed model gemini-4-neon-high (fleet rename); retreating to a different family" \
    "(f) the same-model fallback is named on stderr"
  assert_contains "$RUN_ERR" "retreating once to cloud rung grok-4.7/high@grok" \
    "(f) the retreat line names the different-family rung"
  F_ROW="$(head -n 1 "$RUN_CAP/cloud-fallbacks.jsonl" 2>/dev/null || printf '{}')"
  assert_eq "$(jget "$F_ROW" to_rung)" "grok-4.7/high@grok" "(f) the fallback row names the different-family rung"
  assert_eq "$(jget "$F_ROW" error_class)" "rate_limited" "(f) the fallback row carries the failure class"

  # --- (f2) with NO written fallback rung, the retreat still lands on a different family --------
  # CFG_C leaves reviewer_cloud_fallback_rung unset: resolve-review-loop.sh fills the carbon
  # seat's retreat with the first cross-family rung directly, so the same-model branch never
  # fires. The failed model (the renamed carbon) still runs exactly once and the grok seat takes
  # the retreat.
  make_pool_case frail2 "$DOC_POOL"
  review_run f2 "$CFG_C" neon-limited --model gemini-4-carbon-high --effort high
  assert_eq "$RUN_RC" "1" "(f2) exit 1 (the grok seat answers no_verdict in this sandbox)"
  assert_eq "$(jget "$RUN_OUT" status)" "no_verdict" "(f2) the final status is the cross-family seat's"
  assert_eq "$(jget "$RUN_OUT" served_by)" "grok-4.7/high@grok" "(f2) served_by names the different-family rung"
  assert_eq "$(grep -c -- "--model gemini-4-neon-high" "$RUN_LOG" || true)" "1" "(f2) the failed model ran exactly once"
  assert_eq "$(grep -c -- "--model gemini-4-carbon-high" "$RUN_LOG" || true)" "0" "(f2) the config seat never ran"
  assert_eq "$(line_count "$RUN_LOG")" "1" "(f2) no second agy dispatch at all"
  assert_contains "$(cat "$GROK_ARGV_LOG")" "--model grok-4.7" "(f2) the different-family seat was dispatched"
  F2_ROW="$(head -n 1 "$RUN_CAP/cloud-fallbacks.jsonl" 2>/dev/null || printf '{}')"
  assert_eq "$(jget "$F2_ROW" to_rung)" "grok-4.7/high@grok" "(f2) the fallback row names the different-family rung"
  assert_eq "$(jget "$F2_ROW" error_class)" "rate_limited" "(f2) the fallback row carries the failure class"
else
  echo "SKIP [agy-pool-defaults] layer 2 (review rail): bwrap cannot create a namespace on this host" \
    "(the agy review sandbox is unavailable); cases (a')/(c')/(f)/(f2) run in the full-gate host."
fi

finalize_test
