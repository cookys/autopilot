# fast-gate: full-only (blocks real time on fake engines and signals them; over 10s in the full harness)
#!/usr/bin/env bash
# dispatch-review.sh engine termination: a TERM aimed at the review script must take the
# timeout and the engine down with it (2026-12-24: the foreground `timeout ... engine` outlived
# a killed review by the whole wall cap). One TERM case per fake-startable runner, each run
# with AUTOPILOT_REVIEW_SELF_RETRY=0 and again with the default self-retry (on). The fake
# engine ignores stdin, blocks, and records "<pid> <ppid>" (ppid = the timeout the script
# spawned). Also: an engine ignoring TERM is group-KILLed ~2s later; without a signal the rc
# and output match a forwarding-disabled copy of the script and --timeout still reports
# exit_code 124; the negative control disables the forwarding in that copy and the codex case
# goes red (engine and timeout survive). 2026-12-24 second cut: the three REAL cleanroom
# launcher profiles stop their own TERM-ignoring engine (setsid + launcher-side forwarding);
# the pid-record window (a TERM between the background launch and the pid assignment) is
# covered for the outer self-retry layer and the runner branches, each with a red negative
# control (the opencode branch for TERM, INT and HUP, retry off and on); a structural check
# pins every launch site (_ACCT_CHILD=$! and OC_PID=$!) to arm before the launch and disarm
# after the wait.
. "$(dirname "$0")/lib.sh"
. "$(dirname "$0")/lib/dispatch-review-fixtures.sh"
export DISPATCH_QUIET=1 AUTOPILOT_SETTLE_MS=0
export AUTOPILOT_NONCLAUDE_HOME_DENY=0
export AUTOPILOT_GROK_EFFORT_PROBE=0   # the blocker would hold the live-enum probe for its 20s cap
export AUTOPILOT_KIMI_LOCAL_ALLOW=1
export AUTOPILOT_TEST_CN_GATE_OFF=1
unset CLAUDE_CONFIG_DIR

# --- fake engines -----------------------------------------------------------
# Blocker: records "<pid> <ppid>", reads nothing, blocks until killed (30s sleep backstop
# under the 60s --timeout). Never exits on its own and never watches other processes.
BLOCK_ENG="$TEST_TMP/engine-block"
printf '%s\n' \
  '#!/usr/bin/env bash' \
  'if [ -n "${ENGINE_RECORD:-}" ]; then printf "%s %s\n" "$$" "$PPID" >> "$ENGINE_RECORD"; fi' \
  'sleep 30 & wait "$!"' > "$BLOCK_ENG"

# Ignorer: same, but ignores TERM — exercises the 2s process-group KILL escalation.
IGNORE_ENG="$TEST_TMP/engine-ignore-term"
printf '%s\n' \
  '#!/usr/bin/env bash' \
  'if [ -n "${ENGINE_RECORD:-}" ]; then printf "%s %s\n" "$$" "$PPID" >> "$ENGINE_RECORD"; fi' \
  'trap "" TERM' \
  'sleep 30 & wait "$!"' > "$IGNORE_ENG"

# Same TERM-ignoring engine, but it answers the capability reprobe's `--version` with a fast
# exit (without recording): the D2 claim validation completes, and the first record in
# ENGINE_RECORD is the launcher's own model-run engine instance, which is what the real-launcher
# TERM cases below assert on.
IGNORE_ENG_V="$TEST_TMP/engine-ignore-term-v"
printf '%s\n' \
  '#!/usr/bin/env bash' \
  'case "$*" in *--version*) exit 0;; esac' \
  'if [ -n "${ENGINE_RECORD:-}" ]; then printf "%s %s\n" "$$" "$PPID" >> "$ENGINE_RECORD"; fi' \
  'trap "" TERM' \
  'sleep 30 & wait "$!"' > "$IGNORE_ENG_V"

# Passer: emits a well-formed verdict block (no-signal comparison case). Delegates to the
# shared fixture stub, which already parses the prompt from stdin or --prompt-file.
PASS_ENG="$TEST_TMP/engine-pass"
printf '%s\n' "#!/usr/bin/env bash" "exec \"$STUB_MARKER\" \"\$@\"" > "$PASS_ENG"

# opencode engine: the containment plan preflight needs --version and `auth` first.
OC_ENG="$TEST_TMP/engine-oc"
printf '%s\n' \
  '#!/usr/bin/env bash' \
  'if [ "${1:-}" = "--version" ]; then echo 1.19.2; exit 0; fi' \
  'if [ "${1:-}" = "auth" ] && [ "${2:-}" = "export" ]; then printf "{\"credential\":\"fixture\"}"; exit 0; fi' \
  'if [ "${1:-}" = "auth" ]; then exit 0; fi' \
  'if [ -n "${ENGINE_RECORD:-}" ]; then printf "%s %s\n" "$$" "$PPID" >> "$ENGINE_RECORD"; fi' \
  'sleep 30 & wait "$!"' > "$OC_ENG"

# agy engine: versioned stub (answers --version/models); the adapter spawnSync's the moved
# implementation, which records its pid and blocks. The record MUST live in the base body:
# the wrapper the generator installs execs `node agy-stdin-adapter.js <impl>`, so only the
# implementation's own lines ever run as the engine.
AGY_ENG="$TEST_TMP/engine-agy"
printf '%s\n' \
  '#!/usr/bin/env bash' \
  'if [ -n "${ENGINE_RECORD:-}" ]; then printf "%s %s\n" "$$" "$PPID" >> "$ENGINE_RECORD"; fi' \
  'sleep 30 & wait "$!"' > "$AGY_ENG"
# Exec bit BEFORE the generator: it mv's this file to <stub>.agy-implementation and the adapter
# spawnSync's that path — a non-executable implementation fails the spawn with EACCES.
chmod +x "$AGY_ENG"
make_agy_stub_versioned "$AGY_ENG"

# Stub cleanroom launcher: --preflight answers, a launch records its pid and blocks (the
# launcher owns the wall cap — there is no outer timeout pid on this rail).
LAUNCH_ENG="$TEST_TMP/engine-launcher"
printf '%s\n' \
  '#!/usr/bin/env bash' \
  'if [ "${1:-}" = "--preflight" ]; then echo "{}"; exit 0; fi' \
  'if [ -n "${ENGINE_RECORD:-}" ]; then printf "%s %s\n" "$$" "$PPID" >> "$ENGINE_RECORD"; fi' \
  'sleep 30 & wait "$!"' > "$LAUNCH_ENG"

for _eng in "$BLOCK_ENG" "$IGNORE_ENG" "$IGNORE_ENG_V" "$PASS_ENG" "$OC_ENG" "$AGY_ENG" "$LAUNCH_ENG"; do
  chmod +x "$_eng"
done

# Fixtures: blind packet, codex bin dir (codex + codex-code-mode-host sibling), codex auth,
# claude-native seeded-credential HOME (far-future claudeAiOauth.expiresAt).
PKT="$TEST_TMP/pkt"; mkdir -p "$PKT/tree"
printf '{}\n' > "$PKT/MANIFEST.json"; printf 'x\n' > "$PKT/tree/README.md"
CODEX_BINDIR="$TEST_TMP/codex-bindir"; mkdir -p "$CODEX_BINDIR"
printf '%s\n' '#!/usr/bin/env bash' 'exit 0' > "$CODEX_BINDIR/codex"
cp "$CODEX_BINDIR/codex" "$CODEX_BINDIR/codex-code-mode-host"
chmod +x "$CODEX_BINDIR/codex" "$CODEX_BINDIR/codex-code-mode-host"
# The dir's last segment must be "home": the real launcher keeps the caller's HOME for the
# engine binary, and the fake bwrap's materialization rule matches the codex bin under that
# home segment (the real seat layout; see seat_home in the fake bwrap below).
CODEX_BLIND_HOME="$TEST_TMP/home"; mkdir -p "$CODEX_BLIND_HOME/.codex"
# Real codex auth.json shape (the real launcher's login-copy reads the JWT exp):
printf '{}\n' > "$CODEX_BLIND_HOME/.codex/auth.json"
node -e '
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const jwt = `${b64({alg:"none",typ:"JWT"})}.${b64({exp:32503680000})}.FAKE-SIGNATURE-NOT-REAL`;
  require("fs").writeFileSync(process.argv[1], JSON.stringify({ auth_mode: "chatgpt", OPENAI_API_KEY: null,
    tokens: { id_token: "FAKE-ID-NOT-REAL", access_token: jwt, refresh_token: "FAKE-REFRESH-NOT-REAL", account_id: "FAKE-ACCOUNT-NOT-REAL" } }) + "\n", { mode: 0o600 });
' "$CODEX_BLIND_HOME/.codex/auth.json"
CN_HOME="$TEST_TMP/cnative-home"; mkdir -p "$CN_HOME/.claude"
# expiresAt must be a JSON NUMBER (epoch ms): login-copy parses a string with Date.parse,
# which rejects a bare epoch-ms string.
printf '{"claudeAiOauth":{"token":"fixture-token","expiresAt":%s}}\n' \
  "$(( ($(date +%s) + 3600) * 1000 ))" > "$CN_HOME/.claude/.credentials.json"

# Fake bwrap: this sandbox's kernel refuses non-privileged user namespaces, so the real bwrap
# cannot run the agy seat. The fake honors only --chdir and execs the wrapped engine, which
# keeps the process tree (and the recorded pids) the termination assertions need.
FAKE_BWRAP_DIR="$TEST_TMP/fake-bwrap-bin"; mkdir -p "$FAKE_BWRAP_DIR"
printf '%s\n' \
  '#!/usr/bin/env bash' \
  'args=("$@")' \
  'for i in "${!args[@]}"; do' \
  '  if [ "${args[$i]}" = "--chdir" ]; then' \
  '    cd "${args[$((i + 1))]}" || exit 111' \
  '    exec "${args[@]:$((i + 2))}"' \
  '  fi' \
  'done' \
  'exec "${args[@]}"' > "$FAKE_BWRAP_DIR/bwrap"
chmod +x "$FAKE_BWRAP_DIR/bwrap"

# Materializing bwrap for the REAL cleanroom launcher: honors --chdir/--setenv/--args, answers
# the preflight probe green, rewrites the in-seat /opt/* engine paths to the host fixtures, and
# materializes the seat's ro-bound codex binary (the real launcher only ro-binds it, and this
# sandbox's kernel refuses the user namespaces the real bwrap needs).
REAL_BWRAP_DIR="$TEST_TMP/real-bwrap"; mkdir -p "$REAL_BWRAP_DIR"
printf '%s\n' \
  '#!/usr/bin/env bash' \
  'args=("$@")' \
  'seat_home="home"' \
  'case "${args[*]:-}" in *"probe.sh"*) exit 0 ;; esac' \
  'i=0; start=""; while [ "$i" -lt "${#args[@]}" ]; do' \
  '  case "${args[$i]}" in' \
  '    --chdir) cd "${args[$((i+1))]}" || exit 111; i=$((i+2)) ;;' \
  '    --setenv) export "${args[$((i+1))]}=${args[$((i+2))]}"; i=$((i+3)) ;;' \
  '    --args) i=$((i+2)) ;;' \
  '    --*) i=$((i+1)) ;;' \
  '    *) start="$i"; break ;;' \
  '  esac' \
  'done' \
  '[ -n "$start" ] || exit 112' \
  'rest=("${args[@]:$start}")' \
  'for j in "${!rest[@]}"; do' \
  '  case "${rest[$j]}" in' \
  '    *"/$seat_home"/bin/codex) mkdir -p "$(dirname "${rest[$j]}")"; cp "${ENGINE_SOURCE:?}" "${rest[$j]}"; chmod +x "${rest[$j]}" ;;' \
  '    /opt/node/*) rest[$j]="${FAKE_NODE_DIR:?}/${rest[$j]#/opt/node/}" ;;' \
  '    /opt/agybin|/opt/kimibin) rest[$j]="${ENGINE_SOURCE:?}" ;;' \
  '    -c*) rest[$j]="${rest[$j]//\/opt\/agybin/${ENGINE_SOURCE:?}}" ;;' \
  '  esac' \
  'done' \
  'exec "${rest[@]}"' > "$REAL_BWRAP_DIR/bwrap"
chmod +x "$REAL_BWRAP_DIR/bwrap"

# kimi node-dir fixture: the launcher requires the kimi entry to sit under the node dir.
FAKE_NODE_DIR="$TEST_TMP/fake-node-dir"; mkdir -p "$FAKE_NODE_DIR/bin"
printf '%s\n' '#!/usr/bin/env bash' 'exec bash "${FAKE_NODE_DIR:?}/kimi-entry.mjs" "$@"' \
  > "$FAKE_NODE_DIR/bin/node"
cp "$IGNORE_ENG_V" "$FAKE_NODE_DIR/kimi-entry.mjs"
chmod +x "$FAKE_NODE_DIR/bin/node" "$FAKE_NODE_DIR/kimi-entry.mjs"
KIMI_CRED_DIR="$TEST_TMP/kimi-cred"; mkdir -p "$KIMI_CRED_DIR"
printf 'model = "kimi-code/k3"\n' > "$KIMI_CRED_DIR/config.toml"
AGY_CRED_DIR="$TEST_TMP/agy-cred"; mkdir -p "$AGY_CRED_DIR"
printf 'fixture-token\n' > "$AGY_CRED_DIR/antigravity-oauth-token"

# Forwarding-disabled copy of the script (negative control + no-signal baseline). The sed
# turns every `trap '_acct_forward SIG' SIG` arming into a no-op; nothing else differs.
DIS="$TEST_TMP/disabled"; mkdir -p "$DIS/hooks"
cp -r "$REPO_ROOT/hooks/_shared" "$DIS/hooks/_shared"
cp -r "$REPO_ROOT/scripts" "$DIS/scripts"
sed "s/trap '_acct_forward /trap ': /g" "$DIS/scripts/dispatch-review.sh" > "$DIS/scripts/dispatch-review.sh.new"
mv "$DIS/scripts/dispatch-review.sh.new" "$DIS/scripts/dispatch-review.sh"
chmod +x "$DIS/scripts/dispatch-review.sh"
DISABLED="$DIS/scripts/dispatch-review.sh"
grep -q "trap ': TERM' TERM" "$DISABLED" \
  || { fail "forwarding-disabled copy: sed did not disarm the traps"; }
grep -q "_acct_forward" "$DISABLED" \
  || { fail "forwarding-disabled copy: helper vanished, the sed is wrong"; }

# Temp root handed to the script under test. It must sit OUTSIDE this git worktree: a repo-local
# TMPDIR (the acceptance env, or lib.sh's re-pointed one) puts the opencode containment cwd
# under a worktree and gets refused. Run the resolver with TMPDIR unset so it returns the
# big-scratch root itself instead of echoing the ambient (repo-local) TMPDIR back.
SCRIPT_TMPDIR="$(env -u TMPDIR node "$REPO_ROOT/scripts/lib/big-tmp.js" 2>/dev/null)"
case "$SCRIPT_TMPDIR" in "$REPO_ROOT"|"$REPO_ROOT"/*) SCRIPT_TMPDIR="" ;; esac
# A plain /tmp answer does not survive to the script: dispatch-review re-points an unset or /tmp
# TMPDIR to $AUTOPILOT_FAST_ROOT/tmp (lib/fast-tmp.sh), and seat sandboxes point AUTOPILOT_FAST_ROOT
# under the repo — the opencode containment cwd would then sit under a git worktree and the run is
# refused. Treat /tmp as unusable so the shared scratch roots below are used instead.
case "$SCRIPT_TMPDIR" in /tmp|/tmp/) SCRIPT_TMPDIR="" ;; esac
[ -n "$SCRIPT_TMPDIR" ] && [ -w "$SCRIPT_TMPDIR" ] || SCRIPT_TMPDIR=""
# Sandbox fallback: the resolver may land on an unwritable /tmp. /var/tmp and /dev/shm are
# root-owned sticky shared roots outside any worktree — the same class of place the resolver
# itself targets.
if [ -z "$SCRIPT_TMPDIR" ]; then
  for _st in /var/tmp /dev/shm; do
    [ -d "$_st" ] && [ -w "$_st" ] && { SCRIPT_TMPDIR="$_st"; break; }
  done
  unset _st
fi

poll_gone() { # <pid> <seconds> -> rc 0 once the pid is gone (deadline <seconds>s)
  local pid="$1" secs="$2" i=0
  while [ "$i" -lt $(( secs * 10 )) ]; do
    kill -0 "$pid" 2>/dev/null || return 0
    sleep 0.1
    i=$(( i + 1 ))
  done
  return 1
}

# KILL only the arguments that are integers > 1. A record that is missing its pid must send no
# signal at all: the old `${tp:-0}` cleanup turned an empty record into `kill -KILL 0`, which
# takes down the whole process group (this test shell included).
kill_pids() {
  local p c
  for p in "$@"; do
    case "$p" in '' | *[!0-9]*) continue ;; esac
    [ "$p" -gt 1 ] 2>/dev/null || continue
    # A recorded parent can be the user's systemd, and an unreadable name proves nothing: signal neither.
    c="$(cat "/proc/$p/comm" 2>/dev/null)" || c=""; [ -n "$c" ] && [ "$c" != systemd ] || continue
    kill -KILL "$p" 2>/dev/null || true
  done
}

# term_case <label> <retry:0|on> <want_rc> <runner> <model> <bin> [VAR=VAL ...]:
# start the script with the blocking engine, TERM it once the engine is up, then assert the
# outer script exits within 5s and the recorded engine + timeout pids are gone. Kills only the
# pids it recorded.
term_case() {
  local label="$1" retry="$2" want_rc="$3" runner="$4" model="$5" binp="$6"; shift 6
  local rec="$TEST_TMP/pids-$label.txt" outf="$TEST_TMP/out-$label.txt"
  local envs=()
  [ -n "$SCRIPT_TMPDIR" ] && envs+=(TMPDIR="$SCRIPT_TMPDIR")
  [ "$retry" = "0" ] && envs+=(AUTOPILOT_REVIEW_SELF_RETRY=0)
  local _e
  for _e in "$@"; do envs+=("$_e"); done
  : > "$rec"
  env "${envs[@]}" DISPATCH_QUIET=1 AUTOPILOT_SETTLE_MS=0 AUTOPILOT_NONCLAUDE_HOME_DENY=0 \
    ENGINE_RECORD="$rec" \
    "$SCRIPT" --runner "$runner" --model "$model" --diff-file "$DIFF" --bin "$binp" --timeout 60s \
    < /dev/null > "$outf" 2>&1 &
  local dr=$!
  local i=0
  while [ "$i" -lt 300 ] && [ ! -s "$rec" ]; do sleep 0.1; i=$(( i + 1 )); done
  if [ ! -s "$rec" ]; then
    fail "$label: engine never started; script output: $(head -c 1600 "$outf")"
    kill -KILL "$dr" 2>/dev/null; wait "$dr" 2>/dev/null
    return 0
  fi
  local ep tp
  ep="$(awk '{print $1}' "$rec" | head -1)"
  tp="$(awk '{print $2}' "$rec" | head -1)"
  sleep 0.3   # let the script settle into wait before the signal lands
  kill -TERM "$dr" 2>/dev/null
  poll_gone "$dr" 5
  assert_eq "0" "$?" "$label: outer script exits within 5s of TERM"
  wait "$dr" 2>/dev/null
  assert_eq "$want_rc" "$?" "$label: exit status after TERM"
  if [ -n "${ep:-}" ]; then
    poll_gone "$ep" 5
    assert_eq "0" "$?" "$label: engine gone within 5s"
  fi
  if [ -n "${tp:-}" ] && [ "$tp" != "$dr" ]; then
    poll_gone "$tp" 5
    assert_eq "0" "$?" "$label: timeout gone within 5s"
  fi
  # cleanup: only pids this case recorded
  kill_pids "${ep:-}" "${tp:-}" "$dr"
  return 0
}

# --- one TERM case per fake-startable runner, retry off and on (default) ------
CCSHIM_ENV=(ANTHROPIC_BASE_URL=http://127.0.0.1:1 ANTHROPIC_AUTH_TOKEN=fixture)
for RETRY in 0 on; do
  L="retry$RETRY"
  term_case "codex-$L"        "$RETRY" 143 codex         gpt-5.5                    "$BLOCK_ENG"
  term_case "grok-$L"         "$RETRY" 143 grok          grok-4.6                   "$BLOCK_ENG"
  term_case "qoder-$L"        "$RETRY" 143 qoderclicn    qoder-m2-fixture           "$BLOCK_ENG"
  term_case "cursor-$L"       "$RETRY" 143 cursor        cursor-grok-4.6-high-fast  "$BLOCK_ENG"
  term_case "kimi-$L"         "$RETRY" 143 kimi          kimi-code/k3               "$BLOCK_ENG"
  term_case "ccshim-$L"       "$RETRY" 143 cc-shim       fixture-m                  "$BLOCK_ENG" "${CCSHIM_ENV[@]}"
  # opencode owns its TERM trap: both retry modes exit 143 (its own trap exits with the signal's
  # own status now; with the re-ask layer the parent reports the untrapped 143 as before).
  term_case "opencode-$L"     "$RETRY" 143 opencode opencode-go/muse-spark-1.3-contributor "$OC_ENG"
  term_case "cnative-$L"      "$RETRY" 143 claude-native haiku                      "$BLOCK_ENG" HOME="$CN_HOME" CLAUDE_CONFIG_DIR="$CN_HOME/.claude"
  term_case "agy-$L"          "$RETRY" 143 agy           "Gemini 3.5 Flash (High)"  "$AGY_ENG" PATH="$FAKE_BWRAP_DIR:$PATH"
  term_case "codex-blind-$L"  "$RETRY" 143 codex gpt-5.5 \
    "$CODEX_BINDIR/codex" AUTOPILOT_BLIND_DISCOVERY=1 AUTOPILOT_REVIEW_PACKET_DIR="$PKT" \
    AUTOPILOT_CLEANROOM_LAUNCHER="$LAUNCH_ENG" HOME="$CODEX_BLIND_HOME"
  term_case "kimi-blind-$L"   "$RETRY" 143 kimi kimi-code/k3 \
    "$BLOCK_ENG" AUTOPILOT_BLIND_DISCOVERY=1 AUTOPILOT_REVIEW_PACKET_DIR="$PKT" \
    AUTOPILOT_CLEANROOM_LAUNCHER="$LAUNCH_ENG"
  term_case "agy-blind-$L"    "$RETRY" 143 agy "Gemini 3.5 Flash (High)" \
    "$AGY_ENG" AUTOPILOT_BLIND_DISCOVERY=1 AUTOPILOT_REVIEW_PACKET_DIR="$PKT" \
    AUTOPILOT_CLEANROOM_LAUNCHER="$LAUNCH_ENG"
done

# --- an engine that ignores TERM is stopped by the 2s group-KILL escalation ---
term_case "codex-ignore-term" 0 143 codex gpt-5.5 "$IGNORE_ENG"
term_case "ccshim-ignore-term" 0 143 cc-shim fixture-m "$IGNORE_ENG" "${CCSHIM_ENV[@]}"

# --- no signal: rc and output match the forwarding-disabled copy; timeout stays 124 ----
for RETRY in 0 on; do
  RENV=AUTOPILOT_REVIEW_SELF_RETRY=1
  [ "$RETRY" = "0" ] && RENV=AUTOPILOT_REVIEW_SELF_RETRY=0
  out_new="$(env "$RENV" DISPATCH_QUIET=1 AUTOPILOT_SETTLE_MS=0 \
    AUTOPILOT_NONCLAUDE_HOME_DENY=0 \
    "$SCRIPT" --runner codex --model gpt-5.5 --diff-file "$DIFF" --bin "$PASS_ENG" --timeout 60s < /dev/null 2>&1)"
  rc_new=$?
  out_old="$(env "$RENV" DISPATCH_QUIET=1 AUTOPILOT_SETTLE_MS=0 \
    AUTOPILOT_NONCLAUDE_HOME_DENY=0 \
    "$DISABLED" --runner codex --model gpt-5.5 --diff-file "$DIFF" --bin "$PASS_ENG" --timeout 60s < /dev/null 2>&1)"
  rc_old=$?
  assert_eq "$rc_new" "$rc_old" "no-signal retry=$RETRY: rc matches forwarding-disabled copy"
  assert_contains "$out_new" '"verdict": "FIX-THEN-SHIP"' "no-signal retry=$RETRY: verdict parsed"
  assert_eq "$(printf '%s' "$out_new" | grep -o '"status": "[a-z_]*"')" \
            "$(printf '%s' "$out_old" | grep -o '"status": "[a-z_]*"')" \
            "no-signal retry=$RETRY: status matches forwarding-disabled copy"
done
tout_new="$(env AUTOPILOT_REVIEW_SELF_RETRY=0 DISPATCH_QUIET=1 AUTOPILOT_SETTLE_MS=0 \
  AUTOPILOT_NONCLAUDE_HOME_DENY=0 \
  "$SCRIPT" --runner codex --model gpt-5.5 --diff-file "$DIFF" --bin "$BLOCK_ENG" --timeout 2s < /dev/null 2>&1)"; rc_new=$?
tout_old="$(env AUTOPILOT_REVIEW_SELF_RETRY=0 DISPATCH_QUIET=1 AUTOPILOT_SETTLE_MS=0 \
  AUTOPILOT_NONCLAUDE_HOME_DENY=0 \
  "$DISABLED" --runner codex --model gpt-5.5 --diff-file "$DIFF" --bin "$BLOCK_ENG" --timeout 2s < /dev/null 2>&1)"; rc_old=$?
assert_eq "$rc_new" "$rc_old" "timeout: rc matches forwarding-disabled copy"
assert_contains "$tout_new" '"exit_code": 124' "timeout: still reports exit_code 124"

# --- negative control: forwarding disabled -> the codex case goes red ----------
: > "$TEST_TMP/pids-neg.txt"
env AUTOPILOT_REVIEW_SELF_RETRY=0 DISPATCH_QUIET=1 AUTOPILOT_SETTLE_MS=0 \
  AUTOPILOT_NONCLAUDE_HOME_DENY=0 ENGINE_RECORD="$TEST_TMP/pids-neg.txt" \
  "$DISABLED" --runner codex --model gpt-5.5 --diff-file "$DIFF" --bin "$BLOCK_ENG" --timeout 60s \
  < /dev/null > "$TEST_TMP/out-neg.txt" 2>&1 &
dr=$!
i=0
while [ "$i" -lt 100 ] && [ ! -s "$TEST_TMP/pids-neg.txt" ]; do sleep 0.1; i=$(( i + 1 )); done
ep="$(awk '{print $1}' "$TEST_TMP/pids-neg.txt" | head -1)"
tp="$(awk '{print $2}' "$TEST_TMP/pids-neg.txt" | head -1)"
sleep 0.3
kill -TERM "$dr" 2>/dev/null
sleep 5
kill -0 "$ep" 2>/dev/null
assert_eq "0" "$?" "negative control: with forwarding disabled the engine SURVIVES the TERM (red)"
kill -0 "$tp" 2>/dev/null
assert_eq "0" "$?" "negative control: with forwarding disabled the timeout SURVIVES the TERM (red)"
wait "$dr" 2>/dev/null
# cleanup: only pids this test recorded
kill_pids "$ep" "$tp" "$dr"

# --- a record missing the pid: cleanup sends no signal to anything ----------------------------
# The old `${tp:-0}` cleanup turned an empty record into `kill -KILL 0` — the whole process
# group (this test shell included). The guard must skip empty/0/1/garbage pids silently, and
# still take a real recorded pid down.
sleep 30 & _miss_alive=$!
kill_pids "" 0 1 not-a-pid
kill -0 "$_miss_alive" 2>/dev/null
assert_eq "0" "$?" "missing-pid cleanup: no signal reaches any process (empty/0/1/garbage skipped)"
kill_pids "$_miss_alive"
poll_gone "$_miss_alive" 2
assert_eq "0" "$?" "missing-pid cleanup: a real recorded pid is still taken down"

# --- structural check: every launch site arms before the launch and disarms after the wait ----
# (a signal between the launch and the pid assignment must find traps armed + $! snapshotted;
# every wait must reset the traps and clear the recorded pid — the kimi cleanroom branch used
# to miss both). The snapshot, the trap arming and the backgrounded launch must also appear in
# THAT order above the record: presence-only checks passed the cleanroom branches, which
# snapshotted after the launch — there _DR_PREV_BGPID named the new child, so the $! fallback
# in _acct_forward judged "no new process" and an in-window TERM left the engine running.
# Runs against the script and its codex mirror.
check_site_shape() { # <file>
  node -e '
    const fs = require("fs");
    const lines = fs.readFileSync(process.argv[1], "utf8").split("\n");
    let ok = true, sites = 0;
    for (let i = 0; i < lines.length; i++) {
      // Two record forms share the shape contract: the runner branches'"'"' _ACCT_CHILD=$! and the
      // opencode branch'"'"'s OC_PID=$! (its traps call oc_stop_forward, and its reset sits below
      // the quota poll loop, so it gets a wider after-window).
      const isAcct = /^\s*_ACCT_CHILD=\$\!\s*$/.test(lines[i]);
      const isOc = /^\s*OC_PID=\$\!\s*$/.test(lines[i]);
      if (!isAcct && !isOc) continue;
      sites++;
      const armRe = isAcct ? /^trap \x27_acct_forward TERM\x27 TERM$/ : /^trap \x27oc_stop_forward TERM\x27 TERM$/;
      const clearLine = isAcct ? "_ACCT_CHILD=\"\"" : "OC_PID=\"\"";
      const clearName = isAcct ? "_ACCT_CHILD" : "OC_PID";
      const fwd = isAcct ? 13 : 40;
      const after = lines.slice(i + 1, i + 1 + fwd).join("\n");
      if (!after.includes("trap - TERM INT HUP")) { console.log("  line " + (i + 1) + ": no trap reset after wait"); ok = false; }
      if (!after.includes(clearLine)) { console.log("  line " + (i + 1) + ": no " + clearName + " clear after wait"); ok = false; }
      let snap = -1, arm = -1, launch = -1;
      for (let j = i - 1; j >= Math.max(0, i - 22); j--) {
        const t = lines[j].trim();
        if (t === "" || t.startsWith("#")) continue;
        if (launch < 0 && /[^&]&$/.test(t)) launch = j;
        if (arm < 0 && armRe.test(t)) arm = j;
        if (snap < 0 && /^_DR_PREV_BGPID="\$\{!-\}"$/.test(t)) snap = j;
      }
      const at = (n) => (n < 0 ? "missing" : "line " + (n + 1));
      if (snap < 0) { console.log("  line " + (i + 1) + ": no pid-window snapshot before the launch"); ok = false; }
      if (arm < 0) { console.log("  line " + (i + 1) + ": traps not armed before the launch"); ok = false; }
      if (launch < 0) { console.log("  line " + (i + 1) + ": no backgrounded launch before the record"); ok = false; }
      if (snap >= 0 && arm >= 0 && launch >= 0 && !(snap < arm && arm < launch && launch < i)) {
        console.log("  line " + (i + 1) + ": sites must read snapshot -> trap -> launch -> record, got snapshot "
          + at(snap) + ", trap " + at(arm) + ", launch " + at(launch) + ", record line " + (i + 1));
        ok = false;
      }
    }
    if (sites === 0) { console.log("  no launch sites found"); ok = false; }
    process.exit(ok ? 0 : 1);
  ' "$1" || fail "launch-site shape check failed for $1"
}
check_site_shape "$REPO_ROOT/scripts/dispatch-review.sh"
check_site_shape "$REPO_ROOT/platforms/codex/plugin/scripts/dispatch-review.sh"

# --- the real cleanroom launcher stops its engine too (2026-12-24: the launcher only died) ----
# TERM-ignoring fake engines through the REAL launcher for all three profiles: stopping the
# review must take the engine down within 5s (the launcher backgrounds its runner under a
# process group and forwards + escalates; dispatch-review setsids the launcher so the
# escalation's group KILL is addressable at all).
REAL_ENV=(AUTOPILOT_BLIND_DISCOVERY=1 AUTOPILOT_REVIEW_PACKET_DIR="$PKT" \
  AUTOPILOT_CLEANROOM_BWRAP="$REAL_BWRAP_DIR/bwrap" ENGINE_SOURCE="$IGNORE_ENG_V" \
  FAKE_NODE_DIR="$FAKE_NODE_DIR")
for RETRY in 0 on; do
  L="real$RETRY"
  term_case "codex-blind-real-$L" "$RETRY" 143 codex gpt-5.5 "$CODEX_BINDIR/codex" \
    "${REAL_ENV[@]}" HOME="$CODEX_BLIND_HOME"
  term_case "kimi-blind-real-$L" "$RETRY" 143 kimi kimi-code/k3 "$FAKE_NODE_DIR/kimi-entry.mjs" \
    "${REAL_ENV[@]}" AUTOPILOT_CLEANROOM_KIMI_NODE_DIR="$FAKE_NODE_DIR" \
    AUTOPILOT_CLEANROOM_KIMI_CRED_DIR="$KIMI_CRED_DIR"
  term_case "agy-blind-real-$L" "$RETRY" 143 agy "Gemini 3.5 Flash (High)" "$IGNORE_ENG_V" \
    "${REAL_ENV[@]}" AUTOPILOT_CLEANROOM_AGY_CRED_DIR="$AGY_CRED_DIR"
done

# no signal through the real launcher: rc and verdict match the forwarding-disabled copy
blind_env=(DISPATCH_QUIET=1 AUTOPILOT_SETTLE_MS=0 AUTOPILOT_NONCLAUDE_HOME_DENY=0 \
  AUTOPILOT_BLIND_DISCOVERY=1 AUTOPILOT_REVIEW_PACKET_DIR="$PKT" \
  AUTOPILOT_CLEANROOM_BWRAP="$REAL_BWRAP_DIR/bwrap" ENGINE_SOURCE="$PASS_ENG" \
  HOME="$CODEX_BLIND_HOME")
bout_new="$(env "${blind_env[@]}" \
  "$SCRIPT" --runner codex --model gpt-5.5 --diff-file "$DIFF" --bin "$CODEX_BINDIR/codex" --timeout 60s < /dev/null 2>&1)"; brc_new=$?
bout_old="$(env "${blind_env[@]}" \
  "$DISABLED" --runner codex --model gpt-5.5 --diff-file "$DIFF" --bin "$CODEX_BINDIR/codex" --timeout 60s < /dev/null 2>&1)"; brc_old=$?
assert_eq "$brc_new" "$brc_old" "blind no-signal: rc matches forwarding-disabled copy"
assert_eq "$brc_new" "0" "blind no-signal: review succeeds"
assert_contains "$bout_new" '"verdict": "FIX-THEN-SHIP"' "blind no-signal: verdict parsed"
assert_eq "$(printf '%s' "$bout_new" | grep -o '"status": "[a-z_]*"')" \
          "$(printf '%s' "$bout_old" | grep -o '"status": "[a-z_]*"')" "blind no-signal: status matches forwarding-disabled copy"

# --- pid-record window, outer layer: a TERM between the launch and the assignment -------------
# A sleep is inserted between the background launch and `_dr_outer_child=$!`; the TERM lands
# while the recorded pid is still empty. The trap must fall back to $! (the just-launched
# inner layer) and take it — and its engine — down. Without the fallback the inner is orphaned.
make_window_copy() { # <dest-dir> <sed args...>
  local dest="$1"; shift
  mkdir -p "$dest/hooks"
  cp -r "$REPO_ROOT/hooks/_shared" "$dest/hooks/_shared"
  cp -r "$REPO_ROOT/scripts" "$dest/scripts"
  sed "$@" "$dest/scripts/dispatch-review.sh" > "$dest/scripts/dispatch-review.sh.new"
  mv "$dest/scripts/dispatch-review.sh.new" "$dest/scripts/dispatch-review.sh"
  chmod +x "$dest/scripts/dispatch-review.sh"
}
OUTER_WIN="$TEST_TMP/outer-window"
make_window_copy "$OUTER_WIN" -e 's|_dr_outer_first_out" <&0 &$|&\n  sleep 6|'
OUTER_WIN_SCRIPT="$OUTER_WIN/scripts/dispatch-review.sh"
grep -q "sleep 6" "$OUTER_WIN_SCRIPT" || fail "outer-window copy: sleep not inserted"
: > "$TEST_TMP/pids-outerwin.txt"
env DISPATCH_QUIET=1 AUTOPILOT_SETTLE_MS=0 AUTOPILOT_NONCLAUDE_HOME_DENY=0 \
  ENGINE_RECORD="$TEST_TMP/pids-outerwin.txt" \
  "$OUTER_WIN_SCRIPT" --runner codex --model gpt-5.5 --diff-file "$DIFF" --bin "$BLOCK_ENG" --timeout 60s \
  < /dev/null > "$TEST_TMP/out-outerwin.txt" 2>&1 &
dr=$!
i=0
while [ "$i" -lt 300 ] && [ ! -s "$TEST_TMP/pids-outerwin.txt" ]; do sleep 0.1; i=$(( i + 1 )); done
if [ -s "$TEST_TMP/pids-outerwin.txt" ]; then
  sleep 2   # the outer is now inside its 6s launch-to-assignment window
  ep="$(awk '{print $1}' "$TEST_TMP/pids-outerwin.txt" | head -1)"
  tp="$(awk '{print $2}' "$TEST_TMP/pids-outerwin.txt" | head -1)"
  kill -TERM "$dr" 2>/dev/null
  poll_gone "$dr" 8
  assert_eq "0" "$?" "outer window: script exits within 8s of the in-window TERM (the trap fires when the window sleep ends)"
  poll_gone "$ep" 5
  assert_eq "0" "$?" "outer window: inner layer's engine gone within 5s"
  poll_gone "$tp" 5
  assert_eq "0" "$?" "outer window: inner layer's timeout gone within 5s"
  wait "$dr" 2>/dev/null
  kill_pids "${ep:-}" "${tp:-}"
else
  fail "outer window: engine never started; script output: $(head -c 1600 "$TEST_TMP/out-outerwin.txt")"
  kill -KILL "$dr" 2>/dev/null; wait "$dr" 2>/dev/null
fi

# negative control: without the $! fallback the in-window TERM orphans the inner and its engine
OUTER_WIN_NEG="$TEST_TMP/outer-window-neg"
make_window_copy "$OUTER_WIN_NEG" -e 's|_dr_outer_first_out" <&0 &$|&\n  sleep 6|' -e 's|if \[ -z "$_target" \] && \[ -n "$_bang" \] && \[ "$_bang" != "$_dr_outer_prev" \]; then|if false; then|'
: > "$TEST_TMP/pids-outerwin-neg.txt"
env DISPATCH_QUIET=1 AUTOPILOT_SETTLE_MS=0 AUTOPILOT_NONCLAUDE_HOME_DENY=0 \
  ENGINE_RECORD="$TEST_TMP/pids-outerwin-neg.txt" \
  "$OUTER_WIN_NEG/scripts/dispatch-review.sh" --runner codex --model gpt-5.5 --diff-file "$DIFF" --bin "$BLOCK_ENG" --timeout 60s \
  < /dev/null > "$TEST_TMP/out-outerwin-neg.txt" 2>&1 &
dr=$!
i=0
while [ "$i" -lt 300 ] && [ ! -s "$TEST_TMP/pids-outerwin-neg.txt" ]; do sleep 0.1; i=$(( i + 1 )); done
if [ -s "$TEST_TMP/pids-outerwin-neg.txt" ]; then
  sleep 2
  ep="$(awk '{print $1}' "$TEST_TMP/pids-outerwin-neg.txt" | head -1)"
  kill -TERM "$dr" 2>/dev/null
  wait "$dr" 2>/dev/null
  sleep 3
  kill -0 "$ep" 2>/dev/null
  assert_eq "0" "$?" "negative control: without the pid-window fallback the engine SURVIVES the in-window TERM (red)"
  kill -KILL "$ep" 2>/dev/null || true
else
  fail "outer window negative: engine never started"
  kill -KILL "$dr" 2>/dev/null; wait "$dr" 2>/dev/null
fi

# --- pid-record window, engine site: a TERM between the launch and _ACCT_CHILD=$! -------------
# Same window on the runner branches themselves: traps are armed BEFORE the launch and the
# forward falls back to $!, so the just-launched timeout+engine still go down.
ENG_WIN="$TEST_TMP/eng-window"
make_window_copy "$ENG_WIN" -e 's|> "$CODEX_OUT" 2> "$CODEX_ERR" \&$|&\n  sleep 2|'
grep -q 'sleep 2' "$ENG_WIN/scripts/dispatch-review.sh" || fail "engine-window copy: sleep not inserted"
: > "$TEST_TMP/pids-engwin.txt"
env AUTOPILOT_REVIEW_SELF_RETRY=0 DISPATCH_QUIET=1 AUTOPILOT_SETTLE_MS=0 AUTOPILOT_NONCLAUDE_HOME_DENY=0 \
  ENGINE_RECORD="$TEST_TMP/pids-engwin.txt" \
  "$ENG_WIN/scripts/dispatch-review.sh" --runner codex --model gpt-5.5 --diff-file "$DIFF" --bin "$BLOCK_ENG" --timeout 60s \
  < /dev/null > "$TEST_TMP/out-engwin.txt" 2>&1 &
dr=$!
i=0
while [ "$i" -lt 300 ] && [ ! -s "$TEST_TMP/pids-engwin.txt" ]; do sleep 0.1; i=$(( i + 1 )); done
if [ -s "$TEST_TMP/pids-engwin.txt" ]; then
  ep="$(awk '{print $1}' "$TEST_TMP/pids-engwin.txt" | head -1)"
  tp="$(awk '{print $2}' "$TEST_TMP/pids-engwin.txt" | head -1)"
  kill -TERM "$dr" 2>/dev/null
  poll_gone "$dr" 5
  assert_eq "0" "$?" "engine window: script exits within 5s of the in-window TERM"
  poll_gone "$ep" 5
  assert_eq "0" "$?" "engine window: engine gone within 5s"
  poll_gone "$tp" 5
  assert_eq "0" "$?" "engine window: timeout gone within 5s"
  wait "$dr" 2>/dev/null
  kill_pids "${ep:-}" "${tp:-}"
else
  fail "engine window: engine never started; script output: $(head -c 1600 "$TEST_TMP/out-engwin.txt")"
  kill -KILL "$dr" 2>/dev/null; wait "$dr" 2>/dev/null
fi

# negative control: without the $! fallback the in-window TERM orphans the engine
ENG_WIN_NEG="$TEST_TMP/eng-window-neg"
make_window_copy "$ENG_WIN_NEG" -e 's|> "$CODEX_OUT" 2> "$CODEX_ERR" \&$|&\n  sleep 2|' -e 's|if \[ -z "$_target" \] && \[ -n "$_bang" \] && \[ "$_bang" != "$_DR_PREV_BGPID" \]; then|if false; then|'
: > "$TEST_TMP/pids-engwin-neg.txt"
env AUTOPILOT_REVIEW_SELF_RETRY=0 DISPATCH_QUIET=1 AUTOPILOT_SETTLE_MS=0 AUTOPILOT_NONCLAUDE_HOME_DENY=0 \
  ENGINE_RECORD="$TEST_TMP/pids-engwin-neg.txt" \
  "$ENG_WIN_NEG/scripts/dispatch-review.sh" --runner codex --model gpt-5.5 --diff-file "$DIFF" --bin "$BLOCK_ENG" --timeout 60s \
  < /dev/null > "$TEST_TMP/out-engwin-neg.txt" 2>&1 &
dr=$!
i=0
while [ "$i" -lt 300 ] && [ ! -s "$TEST_TMP/pids-engwin-neg.txt" ]; do sleep 0.1; i=$(( i + 1 )); done
if [ -s "$TEST_TMP/pids-engwin-neg.txt" ]; then
  ep="$(awk '{print $1}' "$TEST_TMP/pids-engwin-neg.txt" | head -1)"
  kill -TERM "$dr" 2>/dev/null
  wait "$dr" 2>/dev/null
  sleep 3
  kill -0 "$ep" 2>/dev/null
  assert_eq "0" "$?" "negative control: without the pid-window fallback the engine SURVIVES the in-window TERM (red)"
  kill -KILL "$ep" 2>/dev/null || true
else
  fail "engine window negative: engine never started"
  kill -KILL "$dr" 2>/dev/null; wait "$dr" 2>/dev/null
fi

# --- pid-record window, opencode site: a signal between the launch and OC_PID=$! -------------
# The opencode branch owns its traps (oc_stop_forward): in the window OC_PID is still empty and
# the stop must fall back to $! — the just-launched child — and take its group down, exiting with
# the signal's own status (TERM 143, INT 130, HUP 129), for self-retry off and on. Under the
# default self-retry the outer layer forwards the signal to the inner and waits, so the inner's
# trap fires promptly between the short sleeps in the held window. Without the fallback the engine SURVIVES
# (negative control below).
oc_window_case() { # <label> <signal> <want_rc> <retry:0|on> <script-dir> [gone|survives] [fail-first] [engine]
  local label="$1" sig="$2" want_rc="$3" retry="$4" script_dir="$5"
  local expected="${6:-gone}" fail_first="${7:-0}" engine="${8:-$OC_ENG}"
  local rec="$TEST_TMP/pids-$label.txt" outf="$TEST_TMP/out-$label.txt"
  local mark="$TEST_TMP/mark-$label" release="$TEST_TMP/release-$label"
  local envs=()
  [ -n "$SCRIPT_TMPDIR" ] && envs+=(TMPDIR="$SCRIPT_TMPDIR")
  [ "$retry" = "0" ] && envs+=(AUTOPILOT_REVIEW_SELF_RETRY=0)
  : > "$rec"
  # Job control around the launch: a background job of a non-interactive shell inherits INT
  # ignored and an ignored signal cannot be trapped, so the branch's INT trap would never fire
  # (the script runs to the engine's natural end). `set -m` mirrors the foreground invocation.
  # nohup ignores HUP before exec; the child inherits that disposition and bash will not install
  # a trap for an ignored signal, so reset HUP, INT and TERM to default at launch.
  set -m
  env --default-signal=HUP,INT,TERM "${envs[@]}" DISPATCH_QUIET=1 AUTOPILOT_SETTLE_MS=0 AUTOPILOT_NONCLAUDE_HOME_DENY=0 \
    ENGINE_RECORD="$rec" OC_WINDOW_MARK="$mark" OC_WINDOW_RELEASE="$release" OC_FAIL_ONCE="$TEST_TMP/fail-$label" \
    "$script_dir/scripts/dispatch-review.sh" --runner opencode --model opencode-go/muse-spark-1.3-contributor \
    --diff-file "$DIFF" --bin "$engine" --timeout 60s \
    < /dev/null > "$outf" 2>&1 &
  local dr=$!
  set +m
  local i=0
  while [ "$i" -lt 300 ] && [ ! -s "$rec" ]; do sleep 0.1; i=$(( i + 1 )); done
  if [ ! -s "$rec" ]; then
    fail "$label: engine never started; script output: $(head -c 1600 "$outf")"
    kill -KILL "$dr" 2>/dev/null; wait "$dr" 2>/dev/null
    return 0
  fi
  local ep tp
  ep="$(awk '{print $1}' "$rec" | head -1)"
  tp="$(awk '{print $2}' "$rec" | head -1)"
  kill -"$sig" "$dr" 2>/dev/null
  if [ -n "${ep:-}" ]; then
    poll_gone "$ep" 5
    local gone_rc=$?
    if [ "$expected" = survives ]; then
      assert_eq "1" "$gone_rc" "$label: engine survives without the group retry (negative control)"
      kill -KILL -- "-$tp" 2>/dev/null || true
    else
      assert_eq "0" "$gone_rc" "$label: engine gone within 5s of the signal"
    fi
  fi
  poll_gone "$dr" 8
  assert_eq "0" "$?" "$label: script exits within 8s of the in-window $sig (the trap fires when the window sleep ends)"
  wait "$dr" 2>/dev/null
  assert_eq "$want_rc" "$?" "$label: exit status after in-window $sig"
  [ ! -e "$mark" ]
  assert_eq "0" "$?" "$label: PID assignment was not reached"
  if [ "$fail_first" = 1 ]; then
    [ -e "$TEST_TMP/fail-$label" ]
    assert_eq "0" "$?" "$label: first group kill was forced to fail"
  fi
  if [ -n "${tp:-}" ] && [ "$tp" != "$dr" ]; then
    poll_gone "$tp" 5
    assert_eq "0" "$?" "$label: timeout gone within 5s"
  fi
  kill_pids "${ep:-}" "${tp:-}" "$dr"
  return 0
}
OC_WIN="$TEST_TMP/oc-window"
OC_WINDOW_INJECT='s|  OC_PID=[$]!|  for (( _oc_i=0; _oc_i<300; _oc_i++ )); do [ -e "$OC_WINDOW_RELEASE" ] \&\& break; sleep 0.1; done\n  : > "$OC_WINDOW_MARK"\n&|'
make_window_copy "$OC_WIN" -e "$OC_WINDOW_INJECT"
grep -q 'OC_WINDOW_MARK' "$OC_WIN/scripts/dispatch-review.sh" || fail "oc-window copy: marker not inserted"
for RETRY in 0 on; do
  L="retry$RETRY"
  oc_window_case "ocwin-term-$L" TERM 143 "$RETRY" "$OC_WIN"
  oc_window_case "ocwin-int-$L"  INT 130 "$RETRY" "$OC_WIN"
  oc_window_case "ocwin-hup-$L"  HUP 129 "$RETRY" "$OC_WIN"
done

# Force the first group kill to fail while preserving the actual PID and group kills.
# With the retry removed, the timeout dies but its TERM-ignoring engine remains in the group.
OC_IGNORE_ENG="$TEST_TMP/engine-oc-ignore-term"
sed '2i trap "" TERM' "$OC_ENG" > "$OC_IGNORE_ENG"
chmod +x "$OC_IGNORE_ENG"
OC_FAIL_GROUP='s|  oc_stop_forward() {|&\n    kill() { if [ "${3:-}" = "-$_target" ] \&\& [ ! -e "$OC_FAIL_ONCE" ]; then : > "$OC_FAIL_ONCE"; return 1; fi; builtin kill "$@"; }|'
OC_RETRY_WIN="$TEST_TMP/oc-retry-window"
make_window_copy "$OC_RETRY_WIN" -e "$OC_WINDOW_INJECT" -e "$OC_FAIL_GROUP"
oc_window_case "ocwin-group-retry" TERM 143 0 "$OC_RETRY_WIN" gone 1 "$OC_IGNORE_ENG"
OC_RETRY_NEG="$TEST_TMP/oc-retry-window-neg"
make_window_copy "$OC_RETRY_NEG" -e "$OC_WINDOW_INJECT" -e "$OC_FAIL_GROUP" \
  -e 's@        kill -KILL -- "-$_target" 2>/dev/null || true@        :@'
oc_window_case "ocwin-group-retry-neg" TERM 143 0 "$OC_RETRY_NEG" survives 1 "$OC_IGNORE_ENG"

# negative control: without the $! fallback the in-window TERM orphans the engine
OC_WIN_NEG="$TEST_TMP/oc-window-neg"
make_window_copy "$OC_WIN_NEG" -e "$OC_WINDOW_INJECT" -e 's|if \[ -z "$_target" \] && \[ -n "$_bang" \] && \[ "$_bang" != "$_DR_PREV_BGPID" \]; then|if false; then|'
: > "$TEST_TMP/pids-ocwin-neg.txt"
OC_WIN_NEG_ENVS=()
[ -n "$SCRIPT_TMPDIR" ] && OC_WIN_NEG_ENVS+=(TMPDIR="$SCRIPT_TMPDIR")
env "${OC_WIN_NEG_ENVS[@]}" AUTOPILOT_REVIEW_SELF_RETRY=0 DISPATCH_QUIET=1 AUTOPILOT_SETTLE_MS=0 \
  AUTOPILOT_NONCLAUDE_HOME_DENY=0 ENGINE_RECORD="$TEST_TMP/pids-ocwin-neg.txt" \
  OC_WINDOW_MARK="$TEST_TMP/mark-ocwin-neg" OC_WINDOW_RELEASE="$TEST_TMP/release-ocwin-neg" \
  "$OC_WIN_NEG/scripts/dispatch-review.sh" --runner opencode --model opencode-go/muse-spark-1.3-contributor \
  --diff-file "$DIFF" --bin "$OC_ENG" --timeout 60s \
  < /dev/null > "$TEST_TMP/out-ocwin-neg.txt" 2>&1 &
dr=$!
i=0
while [ "$i" -lt 300 ] && [ ! -s "$TEST_TMP/pids-ocwin-neg.txt" ]; do sleep 0.1; i=$(( i + 1 )); done
if [ -s "$TEST_TMP/pids-ocwin-neg.txt" ]; then
  ep="$(awk '{print $1}' "$TEST_TMP/pids-ocwin-neg.txt" | head -1)"
  tp="$(awk '{print $2}' "$TEST_TMP/pids-ocwin-neg.txt" | head -1)"
  kill -TERM "$dr" 2>/dev/null
  wait "$dr" 2>/dev/null
  [ ! -e "$TEST_TMP/mark-ocwin-neg" ]
  assert_eq "0" "$?" "oc negative control: PID assignment was not reached"
  sleep 3
  kill -0 "$ep" 2>/dev/null
  assert_eq "0" "$?" "negative control: without the pid-window fallback the engine SURVIVES the in-window TERM (red)"
  kill -0 "$tp" 2>/dev/null
  assert_eq "0" "$?" "negative control: without the pid-window fallback the timeout SURVIVES the in-window TERM (red)"
  kill_pids "$ep" "$tp" "$dr"
else
  fail "oc window negative: engine never started"
  kill -KILL "$dr" 2>/dev/null; wait "$dr" 2>/dev/null
fi

# --- pid-record window, cleanroom launcher sites: a TERM between the launch and _ACCT_CHILD=$!
# The cleanroom branches used to snapshot AFTER the launch (the $! fallback in _acct_forward then
# saw "no new process") and armed their traps there too, so an in-window TERM left the engine
# running. The armed-before-launch order must keep the just-launched launcher stoppable.
CLEAN_WIN="$TEST_TMP/clean-window"
make_window_copy "$CLEAN_WIN" -e 's|<\&0 > "$_launch_json" \&$|&\n  sleep 6|'
grep -q 'sleep 6' "$CLEAN_WIN/scripts/dispatch-review.sh" || fail "clean-window copy: sleep not inserted"
: > "$TEST_TMP/pids-cleanwin.txt"
env AUTOPILOT_REVIEW_SELF_RETRY=0 DISPATCH_QUIET=1 AUTOPILOT_SETTLE_MS=0 AUTOPILOT_NONCLAUDE_HOME_DENY=0 \
  AUTOPILOT_BLIND_DISCOVERY=1 AUTOPILOT_REVIEW_PACKET_DIR="$PKT" \
  AUTOPILOT_CLEANROOM_LAUNCHER="$LAUNCH_ENG" HOME="$CODEX_BLIND_HOME" \
  ENGINE_RECORD="$TEST_TMP/pids-cleanwin.txt" \
  "$CLEAN_WIN/scripts/dispatch-review.sh" --runner codex --model gpt-5.5 --diff-file "$DIFF" \
  --bin "$CODEX_BINDIR/codex" --timeout 60s \
  < /dev/null > "$TEST_TMP/out-cleanwin.txt" 2>&1 &
dr=$!
i=0
while [ "$i" -lt 300 ] && [ ! -s "$TEST_TMP/pids-cleanwin.txt" ]; do sleep 0.1; i=$(( i + 1 )); done
if [ -s "$TEST_TMP/pids-cleanwin.txt" ]; then
  ep="$(awk '{print $1}' "$TEST_TMP/pids-cleanwin.txt" | head -1)"
  sleep 2   # the review is now inside its 6s launch-to-record window
  kill -TERM "$dr" 2>/dev/null
  poll_gone "$dr" 8
  assert_eq "0" "$?" "cleanroom window: script exits within 8s of the in-window TERM (the trap fires when the window sleep ends)"
  poll_gone "$ep" 5
  assert_eq "0" "$?" "cleanroom window: cleanroom-launched engine gone within 5s"
  wait "$dr" 2>/dev/null
  kill_pids "${ep:-}"
else
  fail "cleanroom window: engine never started; script output: $(head -c 1600 "$TEST_TMP/out-cleanwin.txt")"
  kill -KILL "$dr" 2>/dev/null; wait "$dr" 2>/dev/null
fi

# negative control: the snapshot + trap arming moved back BELOW the launch (the pre-fix order) —
# the fallback then reads the post-launch snapshot, judges "no new process", and the engine
# SURVIVES the in-window TERM.
CLEAN_WIN_NEG="$TEST_TMP/clean-window-neg"
make_window_copy "$CLEAN_WIN_NEG" -e 's|<\&0 > "$_launch_json" \&$|&\n  sleep 6|'
node -e '
  const fs = require("fs");
  const p = process.argv[1];
  const lines = fs.readFileSync(p, "utf8").split("\n");
  const li = lines.findIndex((l) => l.trim() === `<&0 > "$_launch_json" &`);
  if (li < 5) process.exit(1);
  // the launch is a multi-line statement: walk up over its continuation lines
  let st = li;
  while (st > 0 && !lines[st - 1].trim().startsWith("#") && lines[st - 1].trimEnd().endsWith("\\")) st--;
  let hup = -1, snap = -1;
  for (let j = st - 1; j >= 0; j--) {
    const t = lines[j].trim();
    if (hup < 0 && t === `trap \x27_acct_forward HUP\x27 HUP`) hup = j;
    if (t.startsWith("_DR_PREV_BGPID=")) { snap = j; break; }
  }
  if (hup < 0 || snap < 0 || hup !== st - 1 || hup - snap !== 3) process.exit(1);
  const moved = lines.slice(0, snap).concat(lines.slice(st, li + 1), lines.slice(snap, hup + 1), lines.slice(li + 1));
  fs.writeFileSync(p, moved.join("\n"));
' "$CLEAN_WIN_NEG/scripts/dispatch-review.sh" \
  || fail "clean-window negative: snapshot/trap block move failed"
: > "$TEST_TMP/pids-cleanwin-neg.txt"
env AUTOPILOT_REVIEW_SELF_RETRY=0 DISPATCH_QUIET=1 AUTOPILOT_SETTLE_MS=0 AUTOPILOT_NONCLAUDE_HOME_DENY=0 \
  AUTOPILOT_BLIND_DISCOVERY=1 AUTOPILOT_REVIEW_PACKET_DIR="$PKT" \
  AUTOPILOT_CLEANROOM_LAUNCHER="$LAUNCH_ENG" HOME="$CODEX_BLIND_HOME" \
  ENGINE_RECORD="$TEST_TMP/pids-cleanwin-neg.txt" \
  "$CLEAN_WIN_NEG/scripts/dispatch-review.sh" --runner codex --model gpt-5.5 --diff-file "$DIFF" \
  --bin "$CODEX_BINDIR/codex" --timeout 60s \
  < /dev/null > "$TEST_TMP/out-cleanwin-neg.txt" 2>&1 &
dr=$!
i=0
while [ "$i" -lt 300 ] && [ ! -s "$TEST_TMP/pids-cleanwin-neg.txt" ]; do sleep 0.1; i=$(( i + 1 )); done
if [ -s "$TEST_TMP/pids-cleanwin-neg.txt" ]; then
  ep="$(awk '{print $1}' "$TEST_TMP/pids-cleanwin-neg.txt" | head -1)"
  sleep 2
  kill -TERM "$dr" 2>/dev/null
  wait "$dr" 2>/dev/null
  sleep 3
  kill -0 "$ep" 2>/dev/null
  assert_eq "0" "$?" "negative control: with the pre-fix order the engine SURVIVES the in-window TERM (red)"
  kill -KILL "$ep" 2>/dev/null || true
else
  fail "cleanroom window negative: engine never started"
  kill -KILL "$dr" 2>/dev/null; wait "$dr" 2>/dev/null
fi

finalize_test
