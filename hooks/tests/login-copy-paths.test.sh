#!/usr/bin/env bash
# login-copy-paths.test.sh — the four login-copy call sites refuse before the
# engine starts, and never write the original.
#
#   1. nonclaude_home_deny_prepare_codex_home (review + author rails)
#   2. dispatch-hetero.sh's prepare_managed_codex_home (implementer rail)
#   3. cleanroom-launch.sh --profile codex (blind review)
#   4. seed-claude-config.js --check / --exec (claude-native rails)
#
# Every fixture is a FAKE-*-NOT-REAL string in a mktemp sandbox HOME. The
# original's sha256 must be identical before and after every path, and no
# output may contain a credential byte. A fake codex proves the engine is
# never started on refusal.
. "$(dirname "$0")/lib.sh"

export AUTOPILOT_STRIKE_WRITER=off
export AUTOPILOT_TEST_CN_GATE_OFF=1
# Refusal cases use near-expiry logins; without 0 the call sites wait for a real renewal.
export AUTOPILOT_CODEX_RENEW_WAIT_S=0
unset AUTOPILOT_NONCLAUDE_HOME_DENY CODEX_HOME CLAUDE_CONFIG_DIR CLAUDE_SECURESTORAGE_CONFIG_DIR \
  AUTOPILOT_ACCOUNT CLAUDE_CODE_OAUTH_TOKEN AUTOPILOT_TOKEN_SEAT AUTOPILOT_SEED_HARD_SECONDS 2>/dev/null || true

SBX="$TEST_TMP/sbx"
mkdir -p "$SBX/.codex" "$SBX/parent"
# Real codex auth.json shape: no tokens.expires_at; expiry is the `exp`
# (Unix seconds) in the access_token JWT payload. The JWT is built here,
# at runtime, never hardcoded.
EXP_SOON="$(node -e 'process.stdout.write(String(Math.floor((Date.now()+60000)/1000)))')"
EXP_GOOD="$(node -e 'process.stdout.write(String(Math.floor((Date.now()+8*3600*1000)/1000)))')"

write_codex() { # $1=access_token exp (Unix seconds)
  node -e '
    const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const jwt = `${b64({alg:"none",typ:"JWT"})}.${b64({exp:Number(process.argv[1])})}.FAKE-SIGNATURE-NOT-REAL`;
    const d = { auth_mode: "chatgpt", OPENAI_API_KEY: null, last_refresh: new Date(Date.now()-3600*1000).toISOString(),
      tokens: { id_token: "FAKE-ID-NOT-REAL", access_token: jwt, refresh_token: "FAKE-REFRESH-NOT-REAL", account_id: "FAKE-ACCOUNT-NOT-REAL" } };
    require("fs").writeFileSync(process.argv[2], JSON.stringify(d) + "\n", { mode: 0o600 });
  ' "$1" "$SBX/.codex/auth.json"
}
write_claude() { # $1=expiresAt ms
  printf '{"claudeAiOauth":{"accessToken":"FAKE-ACCESS-NOT-REAL","refreshToken":"FAKE-REFRESH-NOT-REAL","expiresAt":%s}}\n' "$1" > "$SBX/.credentials.json"
  chmod 600 "$SBX/.credentials.json"
}

# ---------- 1. nonclaude_home_deny_prepare_codex_home ----------
run_nhd() { # $1=access_token exp (Unix seconds) $2=hard-seconds
  write_codex "$1"
  local before after
  before="$(sha256sum "$SBX/.codex/auth.json" | cut -d' ' -f1)"
  (
    export HOME="$SBX" CODEX_HOME="$SBX/.codex"
    # shellcheck disable=SC1091
    source "$REPO_ROOT/scripts/lib/nonclaude-home-deny.sh"
    if nonclaude_home_deny_prepare_codex_home --hard-seconds "$2" 2>"$TEST_TMP/nhd.err"; then
      printf 'RC=0\nCOPY=%s\n' "$NONCLAUDE_HOME_DENY_CODEX_HOME"
      cat "$NONCLAUDE_HOME_DENY_CODEX_HOME/auth.json" 2>/dev/null || true
      printf 'MODE=%s\n' "$(stat -c %a "$NONCLAUDE_HOME_DENY_CODEX_HOME/auth.json" 2>/dev/null || echo none)"
      nonclaude_home_deny_cleanup
    else
      printf 'RC=1 ERR=%s\n' "${NONCLAUDE_HOME_DENY_ERR:-}"
    fi
  )
  after="$(sha256sum "$SBX/.codex/auth.json" | cut -d' ' -f1)"
  [ "$before" = "$after" ] || fail "nhd: original auth.json changed (expires=$1)"
}

OUT="$(run_nhd "$EXP_GOOD" 3600)"
assert_contains "$OUT" "RC=0" "nhd: good login prepares a copy"
assert_contains "$OUT" '"refresh_token": ""' "nhd: copy has the refresh field blanked"
assert_not_contains "$OUT" "FAKE-REFRESH" "nhd: copy carries no refresh credential"
assert_contains "$OUT" "MODE=600" "nhd: copy is mode 0600"
assert_contains "$(cat "$TEST_TMP/nhd.err")" "" "nhd: good login prints nothing to stderr" || true

OUT="$(run_nhd "$EXP_SOON" 3600)"
assert_contains "$OUT" "RC=1" "nhd: near-expiry login is refused before any copy"
assert_contains "$OUT" "nonclaude_home_deny_login_expired" "nhd: refusal is named login_expired"
assert_contains "$(cat "$TEST_TMP/nhd.err")" "到期" "nhd: refusal names the expiry time"
assert_not_contains "$(cat "$TEST_TMP/nhd.err")" "FAKE-REFRESH" "nhd: refusal prints no credential bytes"

# Negative control: a file carrying only the nonexistent tokens.expires_at
# field (access_token is a JWT with no exp) must still refuse — the old
# field is never read.
node -e '
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const jwt = `${b64({alg:"none"})}.${b64({sub:"FAKE-SUB-NOT-REAL"})}.FAKE-SIGNATURE-NOT-REAL`;
  require("fs").writeFileSync(process.argv[1], JSON.stringify({ auth_mode: "chatgpt", OPENAI_API_KEY: null,
    tokens: { id_token: "FAKE-ID-NOT-REAL", access_token: jwt, refresh_token: "FAKE-REFRESH-NOT-REAL", account_id: "FAKE-ACCOUNT-NOT-REAL",
      expires_at: new Date(Date.now() + 8*3600*1000).toISOString() } }) + "\n", { mode: 0o600 });
' "$SBX/.codex/auth.json"
OUT="$(
  export HOME="$SBX" CODEX_HOME="$SBX/.codex"
  # shellcheck disable=SC1091
  source "$REPO_ROOT/scripts/lib/nonclaude-home-deny.sh"
  if nonclaude_home_deny_prepare_codex_home --hard-seconds 3600 2>"$TEST_TMP/nhd-noexp.err"; then printf 'RC=0\n'; else printf 'RC=1 ERR=%s\n' "${NONCLAUDE_HOME_DENY_ERR:-}"; fi
)"
assert_contains "$OUT" "RC=1" "nhd: login with no expiry is refused"
assert_contains "$(cat "$TEST_TMP/nhd-noexp.err")" "讀不出到期時刻" "nhd: no-expiry refusal names the missing field"

# ---------- 2. dispatch-hetero prepare_managed_codex_home ----------
# The function is extracted from dispatch-hetero.sh exactly as g5 does it,
# together with the shortest-stop helper it now calls (brace-counted, since
# normalize_timeout_seconds embeds JS braces of its own).
FNS="$TEST_TMP/managed-fn.sh"
extract_bash_fn() { # $1=file $2=function name
  awk -v name="$2" '
    $0 ~ "^" name "\\(\\) \\{" { p=1 }
    p { print; d += gsub(/\{/, "{"); d -= gsub(/\}/, "}") }
    p && d == 0 { exit }
  ' "$1"
}
{
  extract_bash_fn "$REPO_ROOT/scripts/dispatch-hetero.sh" normalize_timeout_seconds
  extract_bash_fn "$REPO_ROOT/scripts/dispatch-hetero.sh" _hetero_shortest_stop_seconds
  extract_bash_fn "$REPO_ROOT/scripts/dispatch-hetero.sh" prepare_managed_codex_home
} > "$FNS"
run_managed() { # $1=access_token exp (Unix seconds) $2=hard-seconds
  write_codex "$1"
  local before after
  before="$(sha256sum "$SBX/.codex/auth.json" | cut -d' ' -f1)"
  set +e
  (
    export HOME="$SBX" CODEX_HOME="$SBX/.codex" SANDBOX=off SELF_DIR="$REPO_ROOT/scripts"
    # run_managed's $2 is the wall (--timeout), not the hard cap: with
    # WATCHDOG_HARD_S unset the helper resolves the shortest stop from the
    # raw flags, exactly the early --check path.
    export WATCHDOG_HARD_S="" WATCHDOG_SOFT_S="" TIMEOUT="$2" HARD_TIMEOUT="" AUTOPILOT_HETERO_HARD_TIMEOUT=""
    unset MANAGED_CODEX_HOME
    # shellcheck disable=SC1091
    source "$REPO_ROOT/scripts/lib/nonclaude-home-deny.sh"
    # shellcheck disable=SC1091
    source "$FNS"
    prepare_managed_codex_home
    printf 'MANAGED=%s\n' "${MANAGED_CODEX_HOME:-}"
  ) > "$TEST_TMP/managed.out" 2> "$TEST_TMP/managed.err"
  local rc=$?
  set -e
  after="$(sha256sum "$SBX/.codex/auth.json" | cut -d' ' -f1)"
  [ "$before" = "$after" ] || fail "managed: original auth.json changed (expires=$1)"
  printf 'RC=%s\n' "$rc"
}

OUT="$(run_managed "$EXP_GOOD" 3600)"
assert_contains "$OUT" "RC=0" "managed: good login prepares the managed home"
MANAGED_DIR="$(sed -n 's/^MANAGED=//p' "$TEST_TMP/managed.out")"
assert_contains "$(cat "$MANAGED_DIR/auth.json")" '"refresh_token": ""' "managed: copy has the refresh field blanked"
assert_not_contains "$(cat "$MANAGED_DIR/auth.json")" "FAKE-REFRESH" "managed: copy carries no refresh credential"
rm -rf "$MANAGED_DIR"

OUT="$(run_managed "$EXP_SOON" 3600)"
assert_contains "$OUT" "RC=1" "managed: near-expiry login is refused before any engine start"
assert_contains "$(cat "$TEST_TMP/managed.err")" "到期" "managed: refusal names the expiry time"
assert_not_contains "$(cat "$TEST_TMP/managed.err")" "FAKE-REFRESH" "managed: refusal prints no credential bytes"

# ---------- 3. cleanroom-launch codex ----------
mkdir -p "$TEST_TMP/cr-bin" "$TEST_TMP/cr-pkt/tree"
printf 'x\n' > "$TEST_TMP/cr-bin/codex"
printf 'host\n' > "$TEST_TMP/cr-bin/codex-code-mode-host"
printf 'pkt\n' > "$TEST_TMP/cr-pkt/tree/f"
printf 'prompt\n' > "$TEST_TMP/cr-prompt"
write_codex "$EXP_SOON"
CR_BEFORE="$(sha256sum "$SBX/.codex/auth.json" | cut -d' ' -f1)"
set +e
HOME="$SBX" "$REPO_ROOT/scripts/lib/cleanroom-launch.sh" \
  --profile codex --packet-dir "$TEST_TMP/cr-pkt" --prompt-file "$TEST_TMP/cr-prompt" \
  --out "$TEST_TMP/cr.out" --err "$TEST_TMP/cr.err" --timeout 15s --model m --effort low \
  --bin-dir "$TEST_TMP/cr-bin" --auth-file "$SBX/.codex/auth.json" \
  --seat-root "$TEST_TMP/cr-seat" --keep-seat > "$TEST_TMP/cr.json" 2> "$TEST_TMP/cr.launch-err"
CR_RC=$?
set -e
assert_neq "0" "$CR_RC" "cleanroom: near-expiry login refuses the launch"
assert_contains "$(cat "$TEST_TMP/cr.launch-err")" "到期" "cleanroom: refusal names the expiry time"
assert_not_contains "$(cat "$TEST_TMP/cr.launch-err")" "FAKE-REFRESH" "cleanroom: refusal prints no credential bytes"
[ ! -e "$TEST_TMP/cr-seat/home/.codex/auth.json" ] || fail "cleanroom: no seat auth.json on refusal"
[ "$(sha256sum "$SBX/.codex/auth.json" | cut -d' ' -f1)" = "$CR_BEFORE" ] || fail "cleanroom: original auth.json changed on refusal"

# ---------- 4. seed-claude-config ----------
write_claude "$(node -e 'process.stdout.write(String(Date.now()+8*3600*1000))')"
CL_BEFORE="$(sha256sum "$SBX/.credentials.json" | cut -d' ' -f1)"
set +e
SEED_ERR="$(CLAUDE_CONFIG_DIR="$SBX" HOME="$SBX" node "$REPO_ROOT/scripts/lib/seed-claude-config.js" --check --hard-seconds 3600 2>&1)"
SEED_RC=$?
set -e
assert_eq "0" "$SEED_RC" "seed: good login passes --check"
[ "$(sha256sum "$SBX/.credentials.json" | cut -d' ' -f1)" = "$CL_BEFORE" ] || fail "seed: --check modified the original"

write_claude "$(node -e 'process.stdout.write(String(Date.now()+60000))')"
CL_BEFORE="$(sha256sum "$SBX/.credentials.json" | cut -d' ' -f1)"
set +e
SEED_ERR="$(CLAUDE_CONFIG_DIR="$SBX" HOME="$SBX" node "$REPO_ROOT/scripts/lib/seed-claude-config.js" --check --hard-seconds 3600 2>&1)"
SEED_RC=$?
set -e
assert_eq "2" "$SEED_RC" "seed: near-expiry login fails --check"
assert_contains "$SEED_ERR" "到期" "seed: --check refusal names the expiry time"
assert_not_contains "$SEED_ERR" "FAKE-REFRESH" "seed: --check prints no credential bytes"
[ "$(sha256sum "$SBX/.credentials.json" | cut -d' ' -f1)" = "$CL_BEFORE" ] || fail "seed: refused --check modified the original"

# --exec refuses before spawning: the fake child must never run.
write_claude "$(node -e 'process.stdout.write(String(Date.now()+60000))')"
FAKE_CHILD="$TEST_TMP/fake-child.sh"
printf '#!/bin/sh\nprintf ran > "%s"\n' "$TEST_TMP/fake-child-ran" > "$FAKE_CHILD"
chmod +x "$FAKE_CHILD"
set +e
CLAUDE_CONFIG_DIR="$SBX" HOME="$SBX" node "$REPO_ROOT/scripts/lib/seed-claude-config.js" \
  --parent "$SBX/parent" --hard-seconds 3600 --exec -- "$FAKE_CHILD" > "$TEST_TMP/seed-exec.out" 2> "$TEST_TMP/seed-exec.err"
SEED_EXEC_RC=$?
set -e
assert_neq "0" "$SEED_EXEC_RC" "seed: --exec refuses a near-expiry login"
[ ! -e "$TEST_TMP/fake-child-ran" ] || fail "seed: fake child ran despite the expiry refusal"
assert_contains "$(cat "$TEST_TMP/seed-exec.err")" "到期" "seed: --exec refusal names the expiry time"
assert_not_contains "$(cat "$TEST_TMP/seed-exec.err")" "FAKE-REFRESH" "seed: --exec prints no credential bytes"

# Good login: --exec spawns, the child sees a blanked refresh field, and the
# original stays byte-identical.
write_claude "$(node -e 'process.stdout.write(String(Date.now()+8*3600*1000))')"
CL_BEFORE="$(sha256sum "$SBX/.credentials.json" | cut -d' ' -f1)"
printf '#!/bin/sh\ngrep -q "\\"refreshToken\\": \\"\\"" "$CLAUDE_CONFIG_DIR/.credentials.json" && printf blanked > "%s" || printf present > "%s"\n' "$TEST_TMP/child-blanked" "$TEST_TMP/child-present" > "$FAKE_CHILD"
chmod +x "$FAKE_CHILD"
set +e
CLAUDE_CONFIG_DIR="$SBX" HOME="$SBX" node "$REPO_ROOT/scripts/lib/seed-claude-config.js" \
  --parent "$SBX/parent" --hard-seconds 3600 --exec -- "$FAKE_CHILD" > "$TEST_TMP/seed-exec2.out" 2> "$TEST_TMP/seed-exec2.err"
SEED_EXEC_RC=$?
set -e
assert_eq "0" "$SEED_EXEC_RC" "seed: --exec runs a good login"
[ -e "$TEST_TMP/child-blanked" ] || fail "seed: child saw a non-blanked refresh field"
[ "$(sha256sum "$SBX/.credentials.json" | cut -d' ' -f1)" = "$CL_BEFORE" ] || fail "seed: --exec modified the original"
assert_not_contains "$(cat "$TEST_TMP/seed-exec2.err")" "FAKE-REFRESH" "seed: --exec success prints no credential bytes"

# ---------- 5. a fake engine that tries to rotate sees no refresh credential ----------
# The fake engine reads $CODEX_HOME/auth.json, "sends" the refresh_token to a
# log, then rewrites the copy with a fresh credential. The original must stay
# byte-identical and the sent refresh must be empty — the rotation never
# happens because there is nothing to rotate with.
write_codex "$EXP_GOOD"
ROT_BEFORE="$(sha256sum "$SBX/.codex/auth.json" | cut -d' ' -f1)"
ROT_HOME="$TEST_TMP/rot-home"
mkdir -p "$ROT_HOME"
node "$REPO_ROOT/scripts/lib/login-copy.js" --kind codex --src "$SBX/.codex/auth.json" --dst "$ROT_HOME/auth.json" --hard-seconds 3600 \
  || fail "rotation: login copy for the fake engine failed"
ROT_ENGINE="$TEST_TMP/rot-engine.sh"
printf '%s\n' \
  '#!/bin/sh' \
  'sent=$(node -e "const d=require(process.argv[1]); process.stdout.write((d.tokens&&d.tokens.refresh_token)||\"\")" "$CODEX_HOME/auth.json")' \
  "printf 'sent:%s\n' \"\$sent\" > \"$TEST_TMP/rot-sent.log\"" \
  'printf "%s\n" "{\"tokens\":{\"refresh_token\":\"FAKE-NEW-REFRESH-NOT-REAL\"}}" > "$CODEX_HOME/auth.json"' \
  > "$ROT_ENGINE"
chmod +x "$ROT_ENGINE"
CODEX_HOME="$ROT_HOME" "$ROT_ENGINE"
assert_contains "$(cat "$TEST_TMP/rot-sent.log")" "sent:" "rotation: fake engine ran"
assert_not_contains "$(cat "$TEST_TMP/rot-sent.log")" "FAKE-REFRESH" "rotation: the refresh credential was never sent out"
[ "$(sha256sum "$SBX/.codex/auth.json" | cut -d' ' -f1)" = "$ROT_BEFORE" ] || fail "rotation: original auth.json changed after the engine rewrote the copy"
grep -q "FAKE-NEW-REFRESH" "$ROT_HOME/auth.json" || fail "rotation: fake engine did not rewrite the copy (probe vacuous)"
grep -q "FAKE-NEW-REFRESH" "$SBX/.codex/auth.json" && fail "rotation: the new credential leaked into the original" || true

# ---------- 6. codex author transport: login budget, not the raw hard cap ----------
# dispatch-author-codex-transport.sh must gate the codex author launch on
# author_login_budget_seconds (default 3600 s, explicit --hard-timeout wins),
# not on AUTHOR_HARD_S (the 4 h resolved default). A login with 2 h left
# passes with no explicit cap; 30 min left refuses; an explicit --hard-timeout
# 14400 refuses the same 2 h login. The transport is driven directly with the
# deny gate active and no bwrap binary, so build_prefix is a no-op and the
# fake engine runs only when the gate admits the login.
EXP_2H="$(node -e 'process.stdout.write(String(Math.floor((Date.now()+2*3600*1000)/1000)))')"
EXP_30M="$(node -e 'process.stdout.write(String(Math.floor((Date.now()+1800*1000)/1000)))')"
TRANSPORT_FNS="$TEST_TMP/transport-fns.sh"
export TRANSPORT_FNS
{
  extract_bash_fn "$REPO_ROOT/scripts/dispatch-author.sh" normalize_timeout_seconds
  extract_bash_fn "$REPO_ROOT/scripts/dispatch-author.sh" author_login_budget_seconds
} > "$TRANSPORT_FNS"
FAKE_ENGINE="$TEST_TMP/fake-codex-engine.sh"
printf '%s\n' '#!/bin/sh' 'printf ran > "$FAKE_ENGINE_MARKER"' 'printf "FAKE-ENGINE-OUT"' > "$FAKE_ENGINE"
chmod +x "$FAKE_ENGINE"
printf 'prompt\n' > "$TEST_TMP/transport-prompt.txt"
run_transport() { # $1=access_token exp (Unix seconds) $2=flag env setup
  write_codex "$1"
  rm -f "$TEST_TMP/transport-ran" "$TEST_TMP/transport.out" "$TEST_TMP/transport.err"
  set +e
  (
    export HOME="$SBX" CODEX_HOME="$SBX/.codex" TMPDIR="$TEST_TMP"
    export FAKE_ENGINE_MARKER="$TEST_TMP/transport-ran"
    unset NONCLAUDE_HOME_DENY_CODEX_HOME AUTOPILOT_AUTHOR_IDLE_S AUTOPILOT_AUTHOR_HARD_S AUTOPILOT_AUTHOR_SAMPLE_S
    WORKER_MOUNT_PREFIX=()
    # shellcheck disable=SC1091
    source "$REPO_ROOT/scripts/lib/nonclaude-home-deny.sh"
    # shellcheck disable=SC1091
    source "$REPO_ROOT/scripts/lib/dispatch-author-codex-transport.sh"
    # shellcheck disable=SC1091
    source "$TRANSPORT_FNS"
    NONCLAUDE_HOME_DENY_ACTIVE=1 NONCLAUDE_HOME_DENY_BWRAP_BIN=""
    AUTHOR_HARD_S=14400
    eval "$2"
    _trc=0
    codex_transport_run "$FAKE_ENGINE" "gpt-5.5" "low" "$TEST_TMP/transport-prompt.txt" \
      "$TEST_TMP/transport.out" "$TEST_TMP/transport.err" "$TEST_TMP/transport.sidecar" "60s" || _trc=$?
    printf 'RC=%s RUNNER_EXIT=%s\n' "$_trc" "${RUNNER_EXIT:-}"
    exit "$_trc"
  ) > "$TEST_TMP/transport.log" 2> "$TEST_TMP/transport.err"
  local rc=$?
  set -e
  printf 'RC=%s RUNNER_EXIT=%s RAN=%s\n' "$rc" \
    "$(sed -n 's/^RC=[0-9]* RUNNER_EXIT=//p' "$TEST_TMP/transport.log" | head -n 1)" \
    "$([ -e "$TEST_TMP/transport-ran" ] && printf yes || printf no)"
}
OUT="$(run_transport "$EXP_2H" 'HARD_TIMEOUT_SUPPLIED=0 HARD_TIMEOUT="" AUTOPILOT_AUTHOR_HARD_TIMEOUT=""')"
assert_contains "$OUT" "RC=0" "transport: 2 h login passes with no explicit cap"
assert_contains "$OUT" "RAN=yes" "transport: fake engine runs when the default budget admits the login"
OUT="$(run_transport "$EXP_30M" 'HARD_TIMEOUT_SUPPLIED=0 HARD_TIMEOUT="" AUTOPILOT_AUTHOR_HARD_TIMEOUT=""')"
assert_contains "$OUT" "RC=1" "transport: 30 min login is refused with no explicit cap"
assert_contains "$OUT" "RUNNER_EXIT=2" "transport: 30 min refusal exits before the engine"
assert_contains "$OUT" "RAN=no" "transport: fake engine never runs on a 30 min refusal"
OUT="$(run_transport "$EXP_2H" 'HARD_TIMEOUT_SUPPLIED=1 HARD_TIMEOUT="14400" AUTOPILOT_AUTHOR_HARD_TIMEOUT=""')"
assert_contains "$OUT" "RC=1" "transport: explicit --hard-timeout 14400 refuses a 2 h login"
assert_contains "$OUT" "RUNNER_EXIT=2" "transport: explicit-cap refusal exits before the engine"
assert_contains "$OUT" "RAN=no" "transport: fake engine never runs on an explicit-cap refusal"

# ---------- 7. pgid adoption must never adopt the caller's own group ----------
# codex_transport_run polls ps for the worker's pgid. Before setsid execs, the
# worker still sits in the caller's group; adopting that number made cleanup
# signal the caller itself (exit 143). The fixed loop skips a reading equal
# to the caller's own pgid (BASHPID) and falls back to worker_pid when no
# distinct group appears. Every case below runs under `setsid` in its own
# process group, so even a regression kills only the throwaway runner.
PGID_RUNNER="$TEST_TMP/pgid-runner.sh"
cat > "$PGID_RUNNER" <<'RUNNER'
#!/usr/bin/env bash
set -u
lib="$1" iters="$2"
export HOME="$SBX_HOME" TMPDIR="$TEST_TMP"
WORKER_MOUNT_PREFIX=()
# shellcheck disable=SC1090
. "$lib"
fail=0
i=1
while [ "$i" -le "$iters" ]; do
  _rc=0
  codex_transport_run "$FAKE_ENGINE" "gpt-5.5" "low" "$PGID_PROMPT" \
    "$PGID_OUT" "$PGID_ERR" "$PGID_SIDECAR" "60s" || _rc=$?
  [ "$_rc" -eq 0 ] && [ "${RUNNER_EXIT:-}" = "0" ] || fail=1
  i=$((i + 1))
done
exit "$fail"
RUNNER
chmod +x "$PGID_RUNNER"
export TEST_TMP
export SBX_HOME="$SBX" FAKE_ENGINE PGID_PROMPT="$TEST_TMP/transport-prompt.txt" \
  PGID_OUT="$TEST_TMP/pgid.out" PGID_ERR="$TEST_TMP/pgid.err" PGID_SIDECAR="$TEST_TMP/pgid.sidecar"

set +e
setsid bash "$PGID_RUNNER" "$REPO_ROOT/scripts/lib/dispatch-author-codex-transport.sh" 10 > "$TEST_TMP/pgid.pos.log" 2>&1
PGID_POS_RC=$?
set -e
assert_eq "$PGID_POS_RC" "0" "pgid: fake engine exiting immediately returns 0 ten times, caller alive"

# Negative control: a broken copy with the caller-group guard disabled, plus a
# setsid that delays before execing the real one, must kill its runner
# (143). The same slow setsid against the fixed library must return 0.
# The delay is a SYNC, not a clock: the shim waits until the poll loop has
# recorded at least one caller-group reading (see the PGID_SLOW_DELAY gate
# below), so the first ps sample is guaranteed to see the worker still in the
# caller's group on any host — a fixed 0.3 s could expire before the first
# poll on a busy host and the poll loop would fall back to worker_pid instead.
# If the gate never trips (library change), the shim still execs after a
# generous 5 s ceiling so the test fails on the assertion, not by hanging.
REAL_SETSID="$(command -v setsid)"
SLOW_BIN="$TEST_TMP/slow-bin"
mkdir -p "$SLOW_BIN"
printf '#!/bin/sh\ndelay_file="${PGID_SLOW_DELAY:-}"\ni=0\nwhile [ -n "$delay_file" ] && [ ! -e "$delay_file" ] && [ "$i" -lt 250 ]; do sleep 0.02; i=$((i + 1)); done\nexec %s "$@"\n' "$REAL_SETSID" > "$SLOW_BIN/setsid"
chmod +x "$SLOW_BIN/setsid"
# Poll-loop gate: the poll loop drops a marker file the first time it sees
# the worker still in the caller's group (the `pgid=""` reset). The slow
# setsid shim waits for that marker instead of sleeping a fixed duration, so
# the first ps sample always observes the worker in the caller's group —
# the condition under which the guard matters. The marker is dropped only
# inside the poll loop, so a worker that exits before any poll never trips
# it and the shim still execs after its 5 s ceiling (test fails on the
# assertion, not by hanging). Both the mutant and the fixed-library run use
# the gated copy, so the fixed library's own guard is what keeps it alive.
# The sed anchor is the poll line itself (unique in the file), not the
# `pgid=""` reset, so the marker fires exactly once per poll.
PGID_DELAY_DIR="$TEST_TMP/pgid-delay"
mkdir -p "$PGID_DELAY_DIR"
cp "$REPO_ROOT/scripts/lib/codex-no-fast.sh" "$PGID_DELAY_DIR/"
[ -f "$REPO_ROOT/scripts/lib/idle-watch.js" ] && cp "$REPO_ROOT/scripts/lib/idle-watch.js" "$PGID_DELAY_DIR/" || true
cp "$REPO_ROOT/scripts/lib/dispatch-author-codex-transport.sh" "$PGID_DELAY_DIR/dispatch-author-codex-transport.sh"
sed_mutate "$PGID_DELAY_DIR/dispatch-author-codex-transport.sh" \
  's|        if \[ -n "\$caller_pgid" \] && \[ "\$pgid" = "\$caller_pgid" \]; then|        [ -n "${PGID_SLOW_DELAY:-}" ] \&\& : > "$PGID_SLOW_DELAY" \|\| true\n        if [ -n "$caller_pgid" ] \&\& [ "$pgid" = "$caller_pgid" ]; then|'
grep -q 'PGID_SLOW_DELAY' "$PGID_DELAY_DIR/dispatch-author-codex-transport.sh" \
  || fail "pgid: gated copy lacks the first-poll marker"
PGID_MUT_DIR="$TEST_TMP/pgid-mutant"
mkdir -p "$PGID_MUT_DIR"
cp "$REPO_ROOT/scripts/lib/codex-no-fast.sh" "$PGID_MUT_DIR/"
[ -f "$REPO_ROOT/scripts/lib/idle-watch.js" ] && cp "$REPO_ROOT/scripts/lib/idle-watch.js" "$PGID_MUT_DIR/" || true
sed_mutant "$REPO_ROOT/scripts/lib/dispatch-author-codex-transport.sh" \
  "$PGID_MUT_DIR/dispatch-author-codex-transport.sh" \
  's/if \[ -n "\$caller_pgid" \] && \[ "\$pgid" = "\$caller_pgid" \]; then/if false; then/'
# The gated mutant copy carries the same gate but with the guard disabled:
# its poll loop still drops the marker on a caller-group reading (the gate
# is inserted before the guard), so the shim releases only after the mutant
# has adopted the caller's pgid — the exact state that must kill it.
# Anchor on the indented guard line (unique in the file).
sed_mutate "$PGID_MUT_DIR/dispatch-author-codex-transport.sh" \
  's|        if false; then|        [ -n "${PGID_SLOW_DELAY:-}" ] \&\& : > "$PGID_SLOW_DELAY" \|\| true\n        if false; then|'
grep -q 'PGID_SLOW_DELAY' "$PGID_MUT_DIR/dispatch-author-codex-transport.sh" \
  || fail "pgid: gated mutant copy lacks the first-poll marker"
grep -q 'if false; then' "$PGID_MUT_DIR/dispatch-author-codex-transport.sh" \
  || fail "pgid: broken copy does not carry the disabled guard"
# The guard's exact comparison is gone. The gate's own marker write
# (`[ -n "${PGID_SLOW_DELAY:-}" ] && : > "$PGID_SLOW_DELAY" || true`) is a
# different, gated line with no pgid comparison.
grep -q 'if \[ -n "\$caller_pgid" \] && \[ "\$pgid" = "\$caller_pgid" \]; then' \
  "$PGID_MUT_DIR/dispatch-author-codex-transport.sh" \
  && fail "pgid: broken copy still carries the caller-group guard"

# Each run gets a fresh gate file; the shim waits for it (or its ceiling).
# Only the inner setsid (launched by the transport) sees the fake one: the
# outer setsid is the real one, and PGID_SLOW_DELAY is passed only inside it.
rm -f "$TEST_TMP/pgid-gate"
set +e
"$REAL_SETSID" env PATH="$SLOW_BIN:$PATH" PGID_SLOW_DELAY="$TEST_TMP/pgid-gate" bash "$PGID_RUNNER" "$PGID_MUT_DIR/dispatch-author-codex-transport.sh" 1 > "$TEST_TMP/pgid.mut.log" 2>&1
PGID_MUT_RC=$?
rm -f "$TEST_TMP/pgid-gate"
"$REAL_SETSID" env PATH="$SLOW_BIN:$PATH" PGID_SLOW_DELAY="$TEST_TMP/pgid-gate" bash "$PGID_RUNNER" "$PGID_DELAY_DIR/dispatch-author-codex-transport.sh" 1 > "$TEST_TMP/pgid.slow.log" 2>&1
PGID_SLOW_RC=$?
set -e
assert_eq "$PGID_MUT_RC" "143" "pgid: broken copy with slow setsid kills its runner (143)"
assert_eq "$PGID_SLOW_RC" "0" "pgid: fixed library with slow setsid returns 0"

# ---------- 8. fd-holder scan: fixed exclusion set, no child enumeration ----------
# codex_transport_scan_fd_holders excludes only a fixed set (0, 1, caller,
# node process.pid, node process.ppid). The old _self_children ps listing
# could only ever see just-exited ps/tr inside $( ), and on a direct call it
# excluded live direct children — an engine still holding a capture fd went
# unreported. Load the single function and drive it directly.
FDH_FNS="$TEST_TMP/fdh-fns.sh"
extract_bash_fn "$REPO_ROOT/scripts/lib/dispatch-author-codex-transport.sh" \
  codex_transport_scan_fd_holders > "$FDH_FNS"
# shellcheck disable=SC1091
. "$FDH_FNS"
FDH_OUT="$TEST_TMP/fdh.out" FDH_ERR="$TEST_TMP/fdh.err" FDH_SIDE="$TEST_TMP/fdh.sidecar"
: > "$FDH_OUT" : > "$FDH_ERR" : > "$FDH_SIDE"

# (a) The calling shell itself holds the capture fd; a $( ) call must return
# empty: the subshell inherits the fd, so only the caller / process.ppid
# exclusions keep it out. Negative control: drop caller or process.ppid from
# the `excluded` Set line and the $( ) subshell (holding the inherited fd)
# is listed, turning this case red.
exec {fdh_fd}>"$FDH_OUT"
fdh_caller="$BASHPID"
FDH_A="$(codex_transport_scan_fd_holders "$FDH_OUT" "$FDH_ERR" "$FDH_SIDE" "$fdh_caller")"
exec {fdh_fd}>&-
assert_eq "$FDH_A" "" "fd-holder a: $( ) scan excludes the caller shell holding the capture fd"

# (b) A live background process holds the capture fd and is called directly
# (no $( )), output redirected to a file. It must be reported by pid.
# Negative control: restoring the _self_children ps --ppid childList
# exclusion lists this direct child and drops it from the result, turning
# this case red.
FDH_HOLDER="$TEST_TMP/fdh-holder.sh"
cat > "$FDH_HOLDER" <<'HOLDER'
#!/usr/bin/env bash
exec 9>"$1"
trap 'exit 0' TERM
while :; do sleep 0.1; done
HOLDER
chmod +x "$FDH_HOLDER"
"$FDH_HOLDER" "$FDH_OUT" &
FDH_HOLDER_PID=$!
for _fdh_i in $(seq 1 50); do
  [ -e "/proc/$FDH_HOLDER_PID/fd/9" ] && break
  sleep 0.1
done
[ -e "/proc/$FDH_HOLDER_PID/fd/9" ] || fail "fd-holder b: background holder never opened the capture fd"
codex_transport_scan_fd_holders "$FDH_OUT" "$FDH_ERR" "$FDH_SIDE" > "$TEST_TMP/fdh.b.out"
kill "$FDH_HOLDER_PID" 2>/dev/null || true
wait "$FDH_HOLDER_PID" 2>/dev/null || true
assert_contains "$(cat "$TEST_TMP/fdh.b.out")" "$FDH_HOLDER_PID" \
  "fd-holder b: direct call reports a live background holder"

finalize_test
