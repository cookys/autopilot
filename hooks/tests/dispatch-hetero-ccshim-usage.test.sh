#!/usr/bin/env bash
export AUTOPILOT_TEST_CN_GATE_OFF=1  # cn-model gate: sentinel dispatch tests carry no Size/Role/Scope
# dispatch-hetero cc-shim usage: the result JSON's "usage" for runner cc-shim is the
# HARNESS-WRITTEN envelope's (the claude CLI's `--output-format json` stdout, captured by
# dispatch-hetero.sh into $CCSHIM_ENVELOPE) `usage` object — four non-negative-integer
# keys — read from a file the worker never sees, not worker self-report and not the
# plain worker log (which carries no token counts). Seam: a stub `claude` on PATH whose
# stdout IS the envelope; own temp dirs; no real claude is started.
# The usage cases (1-4) run through a listed local endpoint, so they cross the sealed
# exam sandbox (the daily default): the shared fixture's fake bwrap maps the sealed
# argv back onto the host (staged engine at /opt/exam-bin, key proxy, exam env file).
. "$(dirname "$0")/lib/sealed-fixture.sh"
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
install_cli_sentinels
# TMPDIR hygiene (same block as dispatch-hetero-canary-env-name.test.sh): lib.sh creates
# TEST_TMP under $TMPDIR (mktemp -d -t). On a host whose /tmp is a read-only mount — or when
# the caller cleared TMPDIR (`env -u TMPDIR`, as the task's verify command does) — that fails
# before the first assertion. Fall back to a writable per-user runtime dir (XDG_RUNTIME_DIR →
# /run/user/<uid> → /dev/shm) only in that case; a normal writable /tmp or explicit TMPDIR is
# untouched. The rail then re-picks its own scratch from AUTOPILOT_FAST_ROOT (pinned below),
# so nothing here needs the /tmp or /fast roots either.
if ! { [ -n "${TMPDIR:-}" ] && [ -d "$TMPDIR" ] && [ -w "$TMPDIR" ]; } \
   && ! { [ -z "${TMPDIR:-}" ] && [ -d /tmp ] && [ -w /tmp ]; }; then
  __tt_tmp_base="${XDG_RUNTIME_DIR:-}"
  { [ -n "$__tt_tmp_base" ] && [ -d "$__tt_tmp_base" ] && [ -w "$__tt_tmp_base" ]; } || __tt_tmp_base="/run/user/$(id -u)"
  { [ -d "$__tt_tmp_base" ] && [ -w "$__tt_tmp_base" ]; } || __tt_tmp_base="/dev/shm"
  mkdir -p "$__tt_tmp_base/autopilot-test-tmp" && export TMPDIR="$__tt_tmp_base/autopilot-test-tmp"
  unset __tt_tmp_base
fi
eq() { assert_eq "$2" "$1" "$3"; }  # eq <expected> <actual> <msg>

# The ticket-lock namespace default /tmp/autopilot-ticket-locks-<uid> cannot be created on a
# read-only-/tmp host (9f47687c1a made the path uid-only, environment-independent by design),
# so every dispatch here dies "cannot open ticket lock metadata" before the worker starts.
# Same pin the sibling dispatch suites use (dispatch-hetero-watchdog-followups.test.sh).
export AUTOPILOT_TICKET_LOCK_DIR="$TEST_TMP/.ticket-locks"
mkdir -p "$AUTOPILOT_TICKET_LOCK_DIR"; chmod 700 "$AUTOPILOT_TICKET_LOCK_DIR"

export HOME="$TEST_TMP/home"; mkdir -p "$HOME"
export CLAUDE_CONFIG_DIR="$TEST_TMP/claude-config"; mkdir -p "$CLAUDE_CONFIG_DIR"
export AUTOPILOT_LIVE_DIR="$(mktemp -d -p /dev/shm autopilot-test-dhcu-XXXXXX)"
trap 'rm -rf "$AUTOPILOT_LIVE_DIR"; sealed_fixture_cleanup; cleanup_test_tmp' EXIT
export AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/session-mode"; mkdir -p "$AUTOPILOT_SESSION_MODE_DIR"
export ENGINE_CAPABILITY_DIR="$TEST_TMP/engine-capability"; mkdir -p "$ENGINE_CAPABILITY_DIR"
export DISPATCH_QUIET=1
export TMPDIR="$TEST_TMP/tmp"; mkdir -p "$TMPDIR"   # the rails' mktemp scratch dirs land here, so leftovers are countable
export AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs"; mkdir -p "$AUTOPILOT_DISPATCH_RUNS_DIR"
export ANTHROPIC_BASE_URL="http://127.0.0.1:9/v1" ANTHROPIC_AUTH_TOKEN="t"
unset AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID AUTOPILOT_MISSION_ROOT_RUN_ID AUTOPILOT_PARENT_RUN_ID \
  AUTOPILOT_RECONCILE_RECEIPT AUTOPILOT_WORKTREE_ROOT_RUN_ID AUTOPILOT_DISPATCH_DEPTH \
  CLAUDE_CODE_SESSION_ID AUTOPILOT_SESSION_ID AUTOPILOT_PARENT_SESSION_ID \
  AUTOPILOT_FLEET_GATEWAY_ENDPOINTS 2>/dev/null || true
# S2 round 2: named endpoints the X-Fleet-Task cases dispatch to (TESTEP/qwen_local are the
# allowlisted gateways; glm is the cloud-looking non-gateway), plus the allowlist setting.
export AUTOPILOT_ENDPOINT_TESTEP_URL="http://127.0.0.1:9"
export AUTOPILOT_ENDPOINT_TESTEP_TOKEN="t"
export AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL="http://127.0.0.1:9"
export AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN="t"
export AUTOPILOT_ENDPOINT_GLM_URL="https://api.z.ai/api/anthropic"
export AUTOPILOT_ENDPOINT_GLM_TOKEN="t"
export AUTOPILOT_ENDPOINT_LLMGW_URL="http://127.0.0.1:9"
export AUTOPILOT_ENDPOINT_LLMGW_TOKEN="t"

GIT="git -c user.email=t@t -c user.name=t -c init.defaultBranch=develop -c commit.gpgsign=false"
SBX="$TEST_TMP/repo"; mkdir -p "$SBX"; $GIT -C "$SBX" init -q; $GIT -C "$SBX" commit -q --allow-empty -m base
PROMPT="$TEST_TMP/prompt.txt"; echo "say ok" > "$PROMPT"

BINDIR="$TEST_TMP/bin"; mkdir -p "$BINDIR"
sealed_fixture_install "$BINDIR"
export CCSHIM_STUB_ARGV_FILE="$TEST_TMP/claude-argv.txt"   # one argv entry per line; the stub overwrites it on its one call
export CCSHIM_STUB_ENV_FILE="$TEST_TMP/claude-env.txt"     # @UNSET@ | the ANTHROPIC_CUSTOM_HEADERS the child actually saw
# stub claude: it records its argv (the assertion below reads what the rail actually put on the
# claude command line), dumps its ANTHROPIC_CUSTOM_HEADERS (X-Fleet-Task cases below), leaves one
# edit in the worktree (the rail's wrapper-commit then commits it, so the run lands
# "committed"/exit 0 like a real cc-shim hand) and its stdout is the harness envelope (claude
# --output-format json) — the case's envelope text, verbatim. The prompt is read from stdin like
# the real CLI; the worker never sees its own stdout back.
__sf_reap_q="$(printf '%q' "$BINDIR/sealed-fixture-reap-own-bridge")"
__sf_log_q="$(printf '%q' "$BINDIR/.sealed-fixture-bridge-pids")"
cat > "$BINDIR/claude" <<STUB_HEADER
#!/usr/bin/env bash
# Record and end THIS run's exam-key-proxy bridge (a child of this worker: the
# worker bash execs the engine). Never a host-wide name search. The paths are
# absolute: the worker env is env -i'd and the sealed PATH never carries this
# suite's bin dir, so neither a fixture variable nor a bare name reaches here.
# They are shell-quoted at generation time (printf %q into the assignments
# below) and the trap references them double-quoted: TEST_TMP can contain
# spaces, and a word-split trap command would lose the bridge reclamation.
__sf_reap=$__sf_reap_q
__sf_log=$__sf_log_q
trap '"\$__sf_reap" "\$__sf_log"' EXIT
STUB_HEADER
cat >> "$BINDIR/claude" <<'EOS'
printf '%s\n' "$@" > "${CCSHIM_STUB_ARGV_FILE:-/dev/null}"
if [ -n "${CCSHIM_SCOPE_ENV_FILE:-}" ]; then
  printf '%s\n%s\n%s\n' "$HOME" "$CLAUDE_CONFIG_DIR" "${ANTHROPIC_BASE_URL:+set}" > "$CCSHIM_SCOPE_ENV_FILE"
fi
printf '%s' "${ANTHROPIC_CUSTOM_HEADERS-@UNSET@}" > "${CCSHIM_STUB_ENV_FILE:-/dev/null}"
cat >/dev/null
echo edited > ccshim-usage-edit.txt
printf '%s' "${CCSHIM_STUB_ENVELOPE:-ok}"
EOS
chmod +x "$BINDIR/claude"
# The sealed exam sandbox's fake bwrap comes from the shared fixture (sealed-fixture.sh):
# it parses the real sealed argv and maps sandbox paths back to their host sources. The
# old drop-flags bwrap stub here served the x-lane cases, which moved to
# dispatch-hetero-local-sealed-default.test.sh when listed endpoints began to seal.

# run_case <envelope-text> -> sets OUT (the one-line result JSON printed to stdout) + RC.
# CCSHIM_EP (optional): pass --endpoint <name> (the named-endpoint X-Fleet-Task cases).
# CCSHIM_ALLOWLIST (optional, default ''): AUTOPILOT_FLEET_GATEWAY_ENDPOINTS for the run —
# set-but-empty wins over any host config.json, so the default is hermetically "no gateway".
run_case() {
  local env_text="$1"
  local branch="feat/ccshim-usage-$RANDOM$RANDOM"
  local -a ep_args=()
  [ -n "${CCSHIM_EP:-}" ] && ep_args=(--endpoint "$CCSHIM_EP")
  RC=0
  OUT="$(cd "$SBX" && timeout 90 env -u REPO_ROOT -u CONSUMING_REPO_ROOT \
      CCSHIM_STUB_ENVELOPE="$env_text" PATH="$BINDIR:$PATH" \
      AUTOPILOT_FLEET_GATEWAY_ENDPOINTS="${CCSHIM_ALLOWLIST-}" \
      "$REPO_ROOT/scripts/dispatch-hetero.sh" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner cc-shim --pin-reason "test fixture" --model "${CCSHIM_MODEL:-MiniMax-M3}" \
      --prompt-file "$PROMPT" --context-window off --branch "$branch" \
      ${ep_args[@]+"${ep_args[@]}"} 2>"$TEST_TMP/stderr")" || RC=$?
}

# result_json (stdin: the dispatch stdout) -> the one-line result JSON (the last parsable
# line that is an object with a "status" key); exit 3 when there is none.
result_json() {
  node -e '
const s = require("fs").readFileSync(0, "utf8");
let best = "";
for (const line of s.split("\n")) {
  const t = line.trim();
  if (!t.startsWith("{")) continue;
  try { const o = JSON.parse(t); if (o && typeof o === "object" && !Array.isArray(o) && "status" in o) best = t; } catch {}
}
if (best === "") process.exit(3);
process.stdout.write(best);
'
}
# usage_field (stdin: the result JSON) -> compact JSON of .usage, or <null>
usage_field() {
  node -e '
const o = JSON.parse(require("fs").readFileSync(0, "utf8"));
process.stdout.write(o.usage === null ? "<null>" : JSON.stringify(o.usage));
'
}
# usage_deep_eq (stdin: the result JSON) <expected-JSON>: exit 0 iff .usage has EXACTLY
# the expected keys with exactly those values.
usage_deep_eq() {
  node -e '
const s = require("fs").readFileSync(0, "utf8");
const exp = JSON.parse(process.argv[1]);
const u = JSON.parse(s).usage;
const same = u && typeof u === "object" && !Array.isArray(u)
  && Object.keys(u).length === Object.keys(exp).length
  && Object.keys(exp).every((k) => u[k] === exp[k]);
process.exit(same ? 0 : 1);
' "$1"
}
# result_field (stdin: the result JSON) <field> -> the field's value as a string
result_field() {
  node -e '
const o = JSON.parse(require("fs").readFileSync(0, "utf8"));
const v = o[process.argv[1]];
process.stdout.write(v === null || v === undefined ? "<absent>" : String(v));
' "$1"
}
# num_turns_field (stdin: the result JSON) -> the value of .num_turns as a string:
# <integer>, the literal null, or <absent> when the key is not in the result.
num_turns_field() {
  node -e '
const o = JSON.parse(require("fs").readFileSync(0, "utf8"));
const v = o.num_turns;
process.stdout.write(v === undefined ? "<absent>" : (v === null ? "null" : String(v)));
'
}
# argv_value <file> <flag>: the single argument that IMMEDIATELY follows <flag> in a
# one-entry-per-line argv dump; prints nothing and returns 1 when the flag is absent.
argv_value() {
  local file="$1" flag="$2" prev="" a
  while IFS= read -r a; do
    if [ "$prev" = "$flag" ]; then printf '%s' "$a"; return 0; fi
    prev="$a"
  done < "$file"
  return 1
}

EXP1='{"input_tokens":120,"output_tokens":45,"cache_read_input_tokens":7,"cache_creation_input_tokens":0}'

# Emulate systemd's argv expansion, including its scope capability probe.
SCOPE_BIN="$TEST_TMP/scope-bin"; mkdir -p "$SCOPE_BIN"
cat > "$SCOPE_BIN/systemd-run" <<'EOS'
#!/usr/bin/env bash
expand=1
args=()
while [ "$#" -gt 0 ]; do
  case "$1" in
    --expand-environment=no) expand=0 ;;
    --) shift; break ;;
  esac
  shift
done
for arg in "$@"; do
  if [ "$expand" -eq 1 ] && [[ "$arg" == *'${'* ]]; then
    printf '%s\n' 'Invalid environment variable name evaluates to an empty string' >&2
    arg="$(printf '%s' "$arg" | sed 's/\${[^}]*}//g')"
  fi
  args+=("$arg")
done
exec "${args[@]}"
EOS
chmod +x "$SCOPE_BIN/systemd-run"
ln -s "$BINDIR/claude" "$SCOPE_BIN/claude"
ORIGINAL_BINDIR="$BINDIR"; BINDIR="$SCOPE_BIN"
export CCSHIM_SCOPE_ENV_FILE="$TEST_TMP/scope-env"
unset WORKER_CONTAINMENT_FORCE_NO_CGROUP
run_case '{"type":"result","is_error":false,"result":"ok"}'
assert_eq "$RC" "0" "scope: dispatch exits successfully"
SCOPE_HOME="$(sed -n '1p' "$CCSHIM_SCOPE_ENV_FILE" 2>/dev/null)"
SCOPE_CONFIG="$(sed -n '2p' "$CCSHIM_SCOPE_ENV_FILE" 2>/dev/null)"
SCOPE_ENDPOINT="$(sed -n '3p' "$CCSHIM_SCOPE_ENV_FILE" 2>/dev/null)"
assert_eq "$SCOPE_HOME" "$HOME" "scope: worker HOME is preserved"
# 506981f5f5 (2026-12-08) isolates the cc-shim worker's Claude config into a per-dispatch
# scratch dir (CCSHIM_CONFIG_TMP under $TMPDIR) so the worker never reads the host's real
# ~/.claude. The worker config is therefore NOT the host CLAUDE_CONFIG_DIR anymore; what
# systemd-run --scope must still preserve is that the worker got A config dir at all
# (non-empty, distinct from the host's), not the host's exact path.
case "$SCOPE_CONFIG" in
  ""|"$CLAUDE_CONFIG_DIR") fail "scope: worker config is an isolated non-empty dir (got: '$SCOPE_CONFIG')" ;;
  *) eq 0 0 "scope: worker config is isolated (got: '$SCOPE_CONFIG')" ;;
esac
assert_eq "$SCOPE_ENDPOINT" "set" "scope: worker endpoint is present"
BINDIR="$ORIGINAL_BINDIR"; unset CCSHIM_SCOPE_ENV_FILE

# case 1: a result envelope WITH usage -> the result JSON carries exactly that object.
EN1='{"type":"result","is_error":false,"result":"ok","usage":{"input_tokens":120,"output_tokens":45,"cache_read_input_tokens":7,"cache_creation_input_tokens":0}}'
# Cases 1-4 cross the sealed exam sandbox: qwen_local is a listed local endpoint
# (scripts/lib/local-sandbox-endpoints.json), so a cc-shim run onto it seals
# (engine staged at /opt/exam-bin, key proxy bearer, exam env file). qwen-local is
# its roster model name; the fixture's fake bwrap plays the sealed argv.
CCSHIM_EP=qwen_local
CCSHIM_MODEL=qwen-local
run_case "$EN1"
assert_eq "$RC" "0" "case1: cc-shim run exits 0 (stderr: $(tail -c 300 "$TEST_TMP/stderr" 2>/dev/null))"
# The cc-shim hand never gets the Task tools: the rail must pass --disallowedTools followed by
# EXACTLY the four tool names — otherwise the CLI's "task tools haven't been used recently"
# reminder lands mid-prompt and breaks the cached prefix on a prefix-caching endpoint.
# Red on the unfixed rail (the flag is absent from the argv).
AD1="$(argv_value "$CCSHIM_STUB_ARGV_FILE" --disallowedTools)"
eq "TaskCreate,TaskUpdate,TaskGet,TaskList" "$AD1" "case1: the cc-shim claude argv passes --disallowedTools followed by exactly TaskCreate,TaskUpdate,TaskGet,TaskList (got: '$AD1')"
U1="$(printf '%s' "$OUT" | result_json | usage_field 2>/dev/null)" || U1="<no-result-json>"
eq "cc-shim" "$(printf '%s' "$OUT" | result_json | result_field runner 2>/dev/null)" "case1: the run is the cc-shim runner"
eq "$EXP1" "$U1" "case1: result usage is exactly the envelope usage object (got: $U1)"
if printf '%s' "$OUT" | result_json | usage_deep_eq "$EXP1"; then
  eq "0" "0" "case1: usage deep-equals the envelope object (exactly the four keys)"
else
  fail "case1: usage does not deep-equal $EXP1 (got: $U1)"
fi

# case 2: a result envelope WITHOUT a usage object -> usage stays null.
EN2='{"type":"result","is_error":false,"result":"ok"}'
run_case "$EN2"
assert_eq "$RC" "0" "case2: cc-shim run exits 0"
U2="$(printf '%s' "$OUT" | result_json | usage_field 2>/dev/null)" || U2="<no-result-json>"
eq "<null>" "$U2" "case2: result without a usage object keeps usage null (got: $U2)"
NT2="$(printf '%s' "$OUT" | result_json | num_turns_field 2>/dev/null)" || NT2="<no-result-json>"
eq "null" "$NT2" "case2: envelope without a num_turns keeps num_turns null (got: $NT2)"

# case 3: the envelope is not JSON at all -> usage stays null.
run_case 'this is not json at all'
assert_eq "$RC" "0" "case3: cc-shim run exits 0"
U3="$(printf '%s' "$OUT" | result_json | usage_field 2>/dev/null)" || U3="<no-result-json>"
eq "<null>" "$U3" "case3: non-JSON envelope keeps usage null (got: $U3)"
NT3="$(printf '%s' "$OUT" | result_json | num_turns_field 2>/dev/null)" || NT3="<no-result-json>"
eq "null" "$NT3" "case3: non-JSON envelope keeps num_turns null (got: $NT3)"

# case 4: a result envelope WITH an integer num_turns -> the result JSON carries it
# next to usage, verbatim; the usage object is untouched.
EN4='{"type":"result","is_error":false,"result":"ok","num_turns":18,"usage":{"input_tokens":120,"output_tokens":45,"cache_read_input_tokens":7,"cache_creation_input_tokens":0}}'
run_case "$EN4"
assert_eq "$RC" "0" "case4: cc-shim run exits 0 (stderr: $(tail -c 300 "$TEST_TMP/stderr" 2>/dev/null))"
U4="$(printf '%s' "$OUT" | result_json | usage_field 2>/dev/null)" || U4="<no-result-json>"
eq "$EXP1" "$U4" "case4: result usage is still exactly the envelope usage object (got: $U4)"
NT4="$(printf '%s' "$OUT" | result_json | num_turns_field 2>/dev/null)" || NT4="<no-result-json>"
eq "18" "$NT4" "case4: result num_turns is the envelope integer (got: $NT4)"
# Back to the default model for the named-endpoint cases below (TESTEP is not a
# listed local endpoint, so those runs stay unsealed, as before).
unset CCSHIM_EP CCSHIM_MODEL

# S2 X-Fleet-Task gateway join (2026-11-14) + S2 round 2 allowlist: cc-shim requests carry
# X-Fleet-Task only when the run's NAMED endpoint is allowlisted as a fleet gateway
# (AUTOPILOT_FLEET_GATEWAY_ENDPOINTS) AND AUTOPILOT_UPSTREAM_TASK_ID is a ULID (both checks in
# lib/fleet-task-header.js). Red on the unfixed rail: the rail never set ANTHROPIC_CUSTOM_HEADERS.
ULID_OK="01ARZ3NDEKTSV4RRFFQ69G5FAV"

# case 5: allowlisted endpoint + a valid ULID -> the child's ANTHROPIC_CUSTOM_HEADERS is exactly
# the one X-Fleet-Task line.
CCSHIM_EP=TESTEP CCSHIM_ALLOWLIST=TESTEP AUTOPILOT_UPSTREAM_TASK_ID="$ULID_OK" run_case "$EN1"
assert_eq "$RC" "0" "case5: cc-shim run exits 0 with a valid upstream task id (stderr: $(tail -c 300 "$TEST_TMP/stderr" 2>/dev/null))"
eq "X-Fleet-Task: $ULID_OK" "$(cat "$CCSHIM_STUB_ENV_FILE")" \
  "case5: valid ULID on allowlisted TESTEP -> child env is exactly 'X-Fleet-Task: <V>' (got: '$(cat "$CCSHIM_STUB_ENV_FILE")')"
unset CCSHIM_EP CCSHIM_ALLOWLIST

# case 6: id unset + an inherited ANTHROPIC_CUSTOM_HEADERS -> the child must NOT see the inherited
# value (the rail drops it and sets nothing). Red on the unfixed rail: 'Evil: 1' passed straight through.
unset AUTOPILOT_UPSTREAM_TASK_ID
export ANTHROPIC_CUSTOM_HEADERS="Evil: 1"
run_case "$EN1"
assert_eq "$RC" "0" "case6: cc-shim run exits 0 without an upstream task id (stderr: $(tail -c 300 "$TEST_TMP/stderr" 2>/dev/null))"
eq "@UNSET@" "$(cat "$CCSHIM_STUB_ENV_FILE")" \
  "case6: unset id -> no X-Fleet-Task and the inherited ANTHROPIC_CUSTOM_HEADERS never reaches the child (got: '$(cat "$CCSHIM_STUB_ENV_FILE")')"
unset ANTHROPIC_CUSTOM_HEADERS

# case 7: allowlisted endpoint, id set but not a ULID (newline + a second header = injection
# attempt) -> no header reaches the child and the rail names the refusal on stderr. Red on the
# unfixed rail: the raw value passed through.
CCSHIM_EP=TESTEP CCSHIM_ALLOWLIST=TESTEP AUTOPILOT_UPSTREAM_TASK_ID=$'01ABC\nX-Evil: 1' run_case "$EN1"
assert_eq "$RC" "0" "case7: cc-shim run still exits 0 with a non-ULID upstream task id (stderr: $(tail -c 300 "$TEST_TMP/stderr" 2>/dev/null))"
eq "@UNSET@" "$(cat "$CCSHIM_STUB_ENV_FILE")" \
  "case7: non-ULID id -> no header reaches the child (got: '$(cat "$CCSHIM_STUB_ENV_FILE")')"
assert_contains "$(cat "$TEST_TMP/stderr")" \
  "dispatch-hetero: AUTOPILOT_UPSTREAM_TASK_ID is not a ULID; X-Fleet-Task not sent" \
  "case7: the rail says on stderr that X-Fleet-Task was not sent"
unset AUTOPILOT_UPSTREAM_TASK_ID CCSHIM_EP CCSHIM_ALLOWLIST

# case 8 (S2 round 2, the PM red test): a valid ULID on a cloud-looking endpoint NOT in the
# allowlist (glm, https URL) -> NO header reaches the child and the rail stays silent (not
# allowlisted is the normal case). Red at 2180f0238: the header was present.
: > "$CCSHIM_STUB_ENV_FILE"; : > "$TEST_TMP/stderr"
CCSHIM_EP=glm CCSHIM_ALLOWLIST=TESTEP AUTOPILOT_UPSTREAM_TASK_ID="$ULID_OK" run_case "$EN1"
assert_eq "$RC" "0" "case8: cc-shim run exits 0 on a non-allowlisted endpoint (stderr: $(tail -c 300 "$TEST_TMP/stderr" 2>/dev/null))"
eq "@UNSET@" "$(cat "$CCSHIM_STUB_ENV_FILE")" \
  "case8: valid ULID on non-allowlisted glm -> no X-Fleet-Task reaches the child (got: '$(cat "$CCSHIM_STUB_ENV_FILE")')"
assert_not_contains "$(cat "$TEST_TMP/stderr")" "X-Fleet-Task not sent" \
  "case8: no warning line on a non-gateway endpoint (not allowlisted is the normal case)"
unset CCSHIM_EP CCSHIM_ALLOWLIST AUTOPILOT_UPSTREAM_TASK_ID

# case 9 (S2 round 2): no endpoint name at all (raw ANTHROPIC_BASE_URL) + a valid ULID -> no
# header. Red at 2180f0238: the header was present.
: > "$CCSHIM_STUB_ENV_FILE"; : > "$TEST_TMP/stderr"
AUTOPILOT_UPSTREAM_TASK_ID="$ULID_OK" run_case "$EN1"
assert_eq "$RC" "0" "case9: cc-shim run exits 0 without a named endpoint (stderr: $(tail -c 300 "$TEST_TMP/stderr" 2>/dev/null))"
eq "@UNSET@" "$(cat "$CCSHIM_STUB_ENV_FILE")" \
  "case9: valid ULID with no endpoint name -> no X-Fleet-Task reaches the child (got: '$(cat "$CCSHIM_STUB_ENV_FILE")')"
unset AUTOPILOT_UPSTREAM_TASK_ID

# case 10 (S2 round 2): allowlist matching is case-insensitive (TESTEP allowlist vs testep endpoint) ->
# header present.
CCSHIM_EP=testep CCSHIM_ALLOWLIST=TESTEP AUTOPILOT_UPSTREAM_TASK_ID="$ULID_OK" run_case "$EN1"
assert_eq "$RC" "0" "case10: cc-shim run exits 0 on the case-insensitive allowlist match (stderr: $(tail -c 300 "$TEST_TMP/stderr" 2>/dev/null))"
eq "X-Fleet-Task: $ULID_OK" "$(cat "$CCSHIM_STUB_ENV_FILE")" \
  "case10: valid ULID, allowlist TESTEP matches endpoint testep -> child env is exactly 'X-Fleet-Task: <V>' (got: '$(cat "$CCSHIM_STUB_ENV_FILE")')"
unset CCSHIM_EP CCSHIM_ALLOWLIST AUTOPILOT_UPSTREAM_TASK_ID

# A listed local endpoint reached as --runner cc-shim sends x-lane with the same
# lane value rules as --runner local: headers.x-lane then AUTOPILOT_LANE then seat.
# The cases that assert this (old case11/case12) live in
# dispatch-hetero-local-sealed-default.test.sh now: a listed-endpoint cc-shim
# dispatch seals by default (daily default: sealed exam sandbox), and the sealed
# child cannot write $CCSHIM_STUB_ENV_FILE outside the isolation — the header is
# asserted there through the fake endpoint inside the sealed run instead.

# Unlisted cloud endpoint: no x-lane, and inherited ANTHROPIC_CUSTOM_HEADERS stays scrubbed.
: > "$CCSHIM_STUB_ENV_FILE"
export ANTHROPIC_CUSTOM_HEADERS="X-Cloud-Caller: hidden"
AUTOPILOT_LANE=cc-lane-cloud CCSHIM_EP=glm run_case "$EN1"
assert_eq "$RC" "0" "case13: cc-shim cloud endpoint dispatch exits 0 (stderr: $(tail -c 300 "$TEST_TMP/stderr" 2>/dev/null))"
eq "@UNSET@" "$(cat "$CCSHIM_STUB_ENV_FILE")" \
  "case13: unlisted cloud endpoint sends no x-lane and scrubs inherited headers (got: '$(cat "$CCSHIM_STUB_ENV_FILE")')"
unset ANTHROPIC_CUSTOM_HEADERS CCSHIM_EP

# Sealed fixture lib, repo-root derivation: the lib lives three levels below the
# repo root. When the default temp candidate is judged unusable, the judge script
# (scripts/lib/local-sandbox-parent.js) must still be FOUND and a usable sandbox
# parent pinned. Red while the derivation stops at ../..: node is then pointed at
# <repo>/hooks/scripts/lib/... which does not exist, every judge call fails and
# the pin silently no-ops. The stub node answers only when the judge script file
# really exists, so "found" is what the assertion proves; its first verdict marks
# the default temp candidate unusable.
SF6_BIN="$TEST_TMP/sf6-bin"; mkdir -p "$SF6_BIN"
cat > "$SF6_BIN/node" <<EOF
#!/usr/bin/env bash
if [[ "\${1:-}" == */scripts/lib/local-sandbox-parent.js ]]; then
  [ -f "\${1:-}" ] || exec "$(command -v node)" "\$@"
  case "\${2:-}" in
    /sf6-default-unusable) exit 1 ;;
    *) printf '%s/autopilot-local-sbx-ok\n' "\${2:-}"; exit 0 ;;
  esac
fi
exec "$(command -v node)" "\$@"
EOF
chmod +x "$SF6_BIN/node"
SF6_PINNED="$(env -u AUTOPILOT_LOCAL_SANDBOX_PARENT PATH="$SF6_BIN:$PATH" XDG_RUNTIME_DIR=/sf6-default-unusable \
  bash -c '. "$1/hooks/tests/lib/sealed-fixture.sh"; printf "%s" "${AUTOPILOT_LOCAL_SANDBOX_PARENT:-}"' \
  _ "$REPO_ROOT" 2>/dev/null)"
case "$SF6_PINNED" in
  *autopilot-local-sbx-ok*) __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1)) ;;
  *) fail "sealed fixture lib: unusable default temp candidate still finds the judge script and pins a usable sandbox parent (got: '$SF6_PINNED')" ;;
esac

# Sealed fixture lib, bridge-swap fail-closed: the product's bridge start line
# with one extra space (between the staged bridge path and `bridge`) is not the
# exact substring the bwrap swaps, so the bwrap must fail closed with exit 2 and
# a one-line reason instead of silently running the real bridge (or the script).
# Negative control: without the post-swap check the token stays unswapped and
# the `-c` command runs, creating the marker and failing both assertions.
SF_BRIDGE_MARKER="$TEST_TMP/sf-bridge-marker"
SF_BRIDGE_MARKER_Q="$(printf '%q' "$SF_BRIDGE_MARKER")"
SF_BRIDGE_RC=0
SF_BRIDGE_ERR="$TEST_TMP/sf-bridge.err"
"$SEALED_FIXTURE_BIN/bwrap" -- /bin/bash -c \
  "printf ran > $SF_BRIDGE_MARKER_Q; node /opt/bridge/exam-key-proxy.js  bridge --socket /run/examkey/proxy.sock --port 41999" \
  >"$TEST_TMP/sf-bridge.out" 2>"$SF_BRIDGE_ERR" || SF_BRIDGE_RC=$?
assert_eq "$SF_BRIDGE_RC" "2" "sealed fixture bwrap: extra space in the bridge start line fails closed with exit 2"
assert_eq "$(grep -c . "$SF_BRIDGE_ERR" 2>/dev/null || true)" "1" "sealed fixture bwrap: the bridge-swap failure explains itself in one line"
assert_contains "$(cat "$SF_BRIDGE_ERR" 2>/dev/null)" "bridge start in bash -c was not replaced" "sealed fixture bwrap: the failure reason names the unreplaced bridge start"
assert_file_absent "$SF_BRIDGE_MARKER" "sealed fixture bwrap: the unreplaced bridge start never runs the command"

# The fixture reaps only what it launched: every sealed case recorded its own
# bridge PID in the fixture log and that PID is gone again (the port is free for
# the next case). An UNRELATED process carrying the same cmdline string must
# survive — the fixture never searches the host by name.
if [ -s "$SEALED_FIXTURE_BRIDGE_PIDS" ]; then
  __reaped_dead=0
  while IFS= read -r __bp; do
    [ -n "$__bp" ] || continue
    if kill -0 "$__bp" 2>/dev/null; then __reaped_dead=1; fi
  done < "$SEALED_FIXTURE_BRIDGE_PIDS"
  eq "0" "$__reaped_dead" "sealed fixture: every recorded bridge pid is ended again after its run"
else
  fail "sealed fixture: no bridge pid recorded for the sealed cases (the own-bridge reap never ran)"
fi

# Sealed fixture leak guard: the fake bwrap's own record must list every shim
# dir it built, each directly inside this suite's bin dir (the bwrap appends at
# creation time, so other tests' concurrent dirs can neither trip nor mask it;
# red again if the shim root leaves the bin dir).
sealed_fixture_shim_leak_check ccshim-usage

finalize_test
