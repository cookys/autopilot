#!/usr/bin/env bash
export AUTOPILOT_KIMI_LOCAL_ALLOW=1  # Test-only: this suite uses fake Kimi binaries.
# cleanroom-launch-kimi-agy.test.sh — final-panel isolation phase 2: launcher profiles kimi and agy.
#
# Part A (always runs, fake bwrap seam): argv design, no credential/repo in the preflight argv,
#   credentials only on the launch path, codex profile byte-identical to base 53ddc02f.
# Part B (AUTOPILOT_HOST_ISOLATION=1, real bwrap): isolation facts per runner, plus MODEL-FREE
#   probes of the real kimi/agy binaries (--version / `agy agents` only; no prompt ever reaches a model).
#
# RED at 53ddc02f (base launcher via CLEANROOM_LAUNCHER_UNDER_TEST):
#   FAIL kimi preflight with fake bwrap rc0 exits 0 (unknown arg: --bin): expected '2', got '0'
#   FAIL kimi preflight JSON names the runner: '"runner": "kimi"' not found in output
#   FAIL kimi preflight inner rc 3 is refused with exit 3: expected '2', got '3'
#   FAIL kimi launch with fake bwrap exits 0: expected '2', got '0'  (then aborts: no args captured)
#
# RED at 1a3865d2 (kimi standalone ELF layout; run aborts at the first failure under set -e):
#   FAIL kimi ELF layout preflight is green (kimi entry is not under the node dir (...)): expected '2', got '0'
#   FAIL kimi ELF is bound at /opt/kimibin
#   FAIL kimi ELF is bound read-only
. "$(dirname "$0")/lib.sh"

LAUNCHER="${CLEANROOM_LAUNCHER_UNDER_TEST:-$REPO_ROOT/scripts/lib/cleanroom-launch.sh}"
BASE_SHA=53ddc02f

# ---------- fixtures ----------
STUBS="$TEST_TMP/stubs"
mkdir -p "$STUBS/nodedir/bin" "$STUBS/nodedir/lib/kimi" "$STUBS/credacct/credentials" \
  "$STUBS/credacct/oauth" "$STUBS/credapi" "$STUBS/credagy" "$STUBS/hostrepo"
printf '#!/bin/sh\necho "stub-node $*"\n' > "$STUBS/nodedir/bin/node"
chmod +x "$STUBS/nodedir/bin/node"
printf '// stub entry\n' > "$STUBS/nodedir/lib/kimi/main.mjs"
printf 'FAKE-KIMI-CRED-NOT-REAL\n' > "$STUBS/credacct/credentials/token"
printf 'FAKE-KIMI-OAUTH-NOT-REAL\n' > "$STUBS/credacct/oauth/state"
printf 'model="x"\n' > "$STUBS/credacct/config.toml"
# config.toml-only (no credentials/ or oauth/): no login state, still copies.
printf 'model="x"\n' > "$STUBS/credapi/config.toml"
printf 'device\n' > "$STUBS/credapi/device_id"
printf 'agy-secret-token\n' > "$STUBS/credagy/antigravity-oauth-token"
printf 'iid\n' > "$STUBS/credagy/installation_id"
printf '{}\n' > "$STUBS/credagy/settings.json"
printf 'repo\n' > "$STUBS/hostrepo/package.json"
printf '#!/bin/sh\necho stub-agy "$@"\n' > "$STUBS/agy"
chmod +x "$STUBS/agy"
printf 'PROMPT-BODY-DO-NOT-PUT-IN-ARGV\n' > "$STUBS/prompt.txt"

# fake bwrap: records the --args fd (9) content and the inner argv; rc from FAKE_BWRAP_RC
cat > "$STUBS/fakebwrap" <<'EOF'
#!/bin/sh
cap="${FAKE_BWRAP_CAPTURE:?}"
if [ "$1" = "--args" ]; then
  cat <&9 > "$cap/args.bin"
  shift 2
fi
[ "$1" = "--" ] && shift
: > "$cap/inner.txt"
for a in "$@"; do printf '%s\n' "$a" >> "$cap/inner.txt"; done
[ -n "${FAKE_BWRAP_AGY_RESULT:-}" ] && printf '%s\n' '{"event":"result","result":{"status":"SUCCESS","response":"stub"}}'
exit "${FAKE_BWRAP_RC:-0}"
EOF
chmod +x "$STUBS/fakebwrap"

args_lines() { tr '\0' '\n' < "$1"; }

run_fake() { # capdir rc launcher args...
  local cap="$1" rc="$2" l="$3"; shift 3
  mkdir -p "$cap"
  FAKE_BWRAP_CAPTURE="$cap" FAKE_BWRAP_RC="$rc" "$l" --bwrap "$STUBS/fakebwrap" "$@"
}

DENY_ARGS=(--deny-path "$STUBS/hostrepo")

# ---------- Part A: preflight argv carries no credential / repo / packet ----------
for R in kimi agy; do
  CAP="$TEST_TMP/pf-$R"; SEAT="$TEST_TMP/seat-pf-$R"
  if [ "$R" = kimi ]; then BINARG="$STUBS/nodedir/lib/kimi/main.mjs"; else BINARG="$STUBS/agy"; fi
  set +e
  run_fake "$CAP" 0 "$LAUNCHER" --preflight --profile "$R" "${DENY_ARGS[@]}" --bin "$BINARG" \
    --node-dir "$STUBS/nodedir" --cred-dir "$STUBS/cred$R" --seat-root "$SEAT" --keep-seat \
    > "$TEST_TMP/pf-$R.json" 2> "$TEST_TMP/pf-$R.err"
  RC=$?
  set -e
  assert_eq "0" "$RC" "$R preflight with fake bwrap rc0 exits 0 ($(head -c 200 "$TEST_TMP/pf-$R.err"))"
  assert_contains "$(cat "$TEST_TMP/pf-$R.json")" "\"runner\": \"$R\"" "$R preflight JSON names the runner"
  if [ -f "$CAP/args.bin" ]; then
    A="$(args_lines "$CAP/args.bin")"
    assert_contains "$A" "--clearenv" "$R preflight argv uses --clearenv"
    assert_contains "$A" "--unshare-all" "$R preflight argv unshares all"
    assert_not_contains "$A" "$STUBS/cred$R" "$R preflight argv has no credential dir bind"
    assert_not_contains "$A" "$STUBS/hostrepo" "$R preflight argv has no repo path"
    assert_not_contains "$A" "$STUBS/prompt.txt" "$R preflight argv has no prompt/packet bind"
    # The seat HOME is bound to the sandbox HOME ($HOME expands to the
    # disposable $HOOK_HOME, never the uid's real passwd home).
    assert_not_contains "$A" "$AUTOPILOT_TEST_REAL_HOME" "$R preflight argv has no real HOME path"
    # no `--ro-bind / /` pair
    if args_lines "$CAP/args.bin" | awk 'prev=="--ro-bind"&&$0=="/"{getline n; if(n=="/")f=1} {prev=$0} END{exit f?0:1}'; then
      fail "$R preflight argv contains --ro-bind / /"
    fi
  else
    fail "$R preflight did not reach bwrap (no args captured)"
  fi
  # empty HOME: no credential material anywhere in the kept preflight seat
  if [ -d "$SEAT" ]; then
    assert_file_absent "$SEAT/home/.kimi-code" "$R preflight seat has no kimi credential store"
    assert_file_absent "$SEAT/home/.gemini/antigravity-cli/antigravity-oauth-token" "$R preflight seat has no agy token"
    assert_eq "" "$(grep -rl 'agy-secret-token' "$SEAT" 2>/dev/null || true)" "$R preflight seat holds no credential bytes"
  else
    fail "$R preflight --keep-seat left no seat to inspect"
  fi
  rm -rf "$SEAT"
done

# fake rc mapping: 3 -> 3 (deny path readable), 1 -> 2 (runtime), unchanged semantics per runner
for R in kimi agy; do
  if [ "$R" = kimi ]; then BINARG="$STUBS/nodedir/lib/kimi/main.mjs"; else BINARG="$STUBS/agy"; fi
  set +e
  run_fake "$TEST_TMP/pf3-$R" 3 "$LAUNCHER" --preflight --profile "$R" "${DENY_ARGS[@]}" --bin "$BINARG" \
    --node-dir "$STUBS/nodedir" >/dev/null 2>&1
  assert_eq "3" "$?" "$R preflight inner rc 3 is refused with exit 3"
  run_fake "$TEST_TMP/pf1-$R" 1 "$LAUNCHER" --preflight --profile "$R" "${DENY_ARGS[@]}" --bin "$BINARG" \
    --node-dir "$STUBS/nodedir" >/dev/null 2>&1
  assert_eq "2" "$?" "$R preflight inner rc 1 maps to exit 2"
  set -e
done

# negative control: sabotaged kimi agent (no description) refused before bwrap is reached
printf -- '---\nname: x\ntools: []\n---\nbody\n' > "$STUBS/broken-agent.md"
set +e
run_fake "$TEST_TMP/pf-broken" 0 "$LAUNCHER" --preflight --profile kimi "${DENY_ARGS[@]}" \
  --bin "$STUBS/nodedir/lib/kimi/main.mjs" --node-dir "$STUBS/nodedir" --agent-file "$STUBS/broken-agent.md" \
  >/dev/null 2> "$TEST_TMP/pf-broken.err"
RC=$?
set -e
assert_neq "0" "$RC" "kimi agent file without description fails preflight"
assert_contains "$(cat "$TEST_TMP/pf-broken.err")" "tool-less agent" "broken agent refusal is named"
assert_file_absent "$TEST_TMP/pf-broken/args.bin" "broken agent never reaches bwrap"

# negative control: kimi entry outside the node dir refused
set +e
run_fake "$TEST_TMP/pf-outside" 0 "$LAUNCHER" --preflight --profile kimi "${DENY_ARGS[@]}" \
  --bin "$STUBS/agy" --node-dir "$STUBS/nodedir" >/dev/null 2> "$TEST_TMP/pf-outside.err"
assert_eq "2" "$?" "kimi entry outside node dir exits 2"
set -e

# ---------- Part A: kimi standalone ELF layout (peer-reported on v2.36.108) ----------
# The standalone kimi-code install is an ELF executable (no node dir). Fixture: a real system ELF (bwrap) renamed,
# placed OUTSIDE any node dir. Node layout above must stay unchanged (asserted by the existing cases).
mkdir -p "$STUBS/kimielf/bin"
# bwrap is a real, non-multicall ELF that answers --version (uutils coreutils are multicall: argv0-dependent)
cp "$(command -v bwrap)" "$STUBS/kimielf/bin/kimi"
printf 'sibling\n' > "$STUBS/kimielf/sibling-secret"
ELF_BIN="$(readlink -f "$STUBS/kimielf/bin/kimi")"
argv_pair() { # args-file first second: succeed when first is immediately followed by second
  args_lines "$1" | awk -v a="$2" -v b="$3" 'prev==a && $0==b {f=1} {prev=$0} END{exit !f}'
}
set +e
run_fake "$TEST_TMP/pf-elf" 0 "$LAUNCHER" --preflight --profile kimi "${DENY_ARGS[@]}" \
  --bin "$STUBS/kimielf/bin/kimi" > "$TEST_TMP/pf-elf.json" 2> "$TEST_TMP/pf-elf.err"
RC=$?
set -e
assert_eq "0" "$RC" "kimi ELF layout preflight is green ($(head -c 200 "$TEST_TMP/pf-elf.err"))"
if argv_pair "$TEST_TMP/pf-elf/args.bin" "$ELF_BIN" /opt/kimibin; then :; else fail "kimi ELF is bound at /opt/kimibin"; fi
if argv_pair "$TEST_TMP/pf-elf/args.bin" --ro-bind "$ELF_BIN"; then :; else fail "kimi ELF is bound read-only"; fi
A="$(args_lines "$TEST_TMP/pf-elf/args.bin")"
assert_not_contains "$A" "/opt/node" "kimi ELF layout binds no node dir"
assert_not_contains "$A" "$STUBS/kimielf/sibling-secret" "kimi ELF layout binds nothing next to the binary"
assert_not_contains "$A" "$STUBS/hostrepo" "kimi ELF layout argv has no repo path"
assert_contains "$(cat "$TEST_TMP/pf-elf/inner.txt")" "probe.sh" "kimi ELF preflight runs the model-free probe"
# an ELF given together with an unrelated --node-dir still takes the ELF layout
set +e
run_fake "$TEST_TMP/pf-elf2" 0 "$LAUNCHER" --preflight --profile kimi "${DENY_ARGS[@]}" \
  --bin "$STUBS/kimielf/bin/kimi" --node-dir "$STUBS/nodedir" >/dev/null 2>&1
assert_eq "0" "$?" "kimi ELF layout ignores a supplied node dir"
set -e
assert_not_contains "$(args_lines "$TEST_TMP/pf-elf2/args.bin")" "/opt/node" "kimi ELF layout with --node-dir still binds no node"
# launch path: ELF is exec'd directly from the fixed seat path
set +e
run_fake "$TEST_TMP/l-elf" 0 "$LAUNCHER" --profile kimi --prompt-file "$STUBS/prompt.txt" \
  --out "$TEST_TMP/l-elf.out" --err "$TEST_TMP/l-elf.err" --timeout 20s --model kimi-code/k3 \
  --bin "$STUBS/kimielf/bin/kimi" --cred-dir "$STUBS/credapi" > "$TEST_TMP/l-elf.json"
assert_eq "0" "$?" "kimi ELF launch with fake bwrap exits 0"
set -e
I="$(cat "$TEST_TMP/l-elf/inner.txt")"
assert_contains "$I" "/opt/kimibin" "kimi ELF inner argv execs /opt/kimibin"
assert_not_contains "$I" "/opt/node" "kimi ELF inner argv has no node"
assert_contains "$I" "--agent-file" "kimi ELF inner argv keeps the tool-less agent"
assert_not_contains "$I" "PROMPT-BODY" "kimi ELF prompt text is not in host-visible argv"
assert_not_contains "$(args_lines "$TEST_TMP/l-elf/args.bin")" "$STUBS/credapi" "kimi ELF launch argv never names the credential source"
# Node layout PATH/argv unchanged
set +e
run_fake "$TEST_TMP/pf-node" 0 "$LAUNCHER" --preflight --profile kimi "${DENY_ARGS[@]}" \
  --bin "$STUBS/nodedir/lib/kimi/main.mjs" --node-dir "$STUBS/nodedir" >/dev/null 2>&1
set -e
if argv_pair "$TEST_TMP/pf-node/args.bin" "$STUBS/nodedir" /opt/node; then :; else fail "node layout still binds the node dir at /opt/node"; fi
assert_contains "$(args_lines "$TEST_TMP/pf-node/args.bin")" "/opt/node/bin:/usr/bin" "node layout PATH unchanged"

# ---------- Part A: launch path (credentials copied here only; prompt never in argv) ----------
set +e
run_fake "$TEST_TMP/l-kimi" 0 "$LAUNCHER" --profile kimi --prompt-file "$STUBS/prompt.txt" \
  --out "$TEST_TMP/l-kimi.out" --err "$TEST_TMP/l-kimi.err" --timeout 20s --model kimi-code/k3 \
  --bin "$STUBS/nodedir/lib/kimi/main.mjs" --node-dir "$STUBS/nodedir" --cred-dir "$STUBS/credapi" \
  --seat-root "$TEST_TMP/seat-l-kimi" --keep-seat > "$TEST_TMP/l-kimi.json"
RC=$?
set -e
assert_eq "0" "$RC" "kimi launch with fake bwrap exits 0"
A="$(args_lines "$TEST_TMP/l-kimi/args.bin")"
assert_contains "$A" "/opt/node" "kimi launch binds the node dir at /opt/node"
assert_contains "$A" "--hostname" "kimi launch argv has --hostname"
assert_not_contains "$A" "$STUBS/credapi" "kimi launch argv never names the credential source"
assert_not_contains "$A" "$STUBS/hostrepo" "kimi launch argv has no repo path"
I="$(cat "$TEST_TMP/l-kimi/inner.txt")"
assert_contains "$I" "-m" "kimi inner argv has -m"
assert_contains "$I" "kimi-code/k3" "kimi inner argv has the model"
assert_contains "$I" "--agent-file" "kimi inner argv selects the tool-less agent file"
assert_not_contains "$I" "PROMPT-BODY" "kimi prompt text is not in host-visible argv"
assert_file_exists "$TEST_TMP/seat-l-kimi/home/.kimi-code/config.toml" "kimi config.toml-only login copies on launch path"
assert_file_exists "$TEST_TMP/seat-l-kimi/home/.kimi-code/device_id" "kimi device_id copies with a config.toml-only login"
assert_file_absent "$TEST_TMP/seat-l-kimi/home/.kimi-code/credentials" "config.toml-only seat has no credentials dir"
assert_file_absent "$TEST_TMP/seat-l-kimi/home/.kimi-code/oauth" "config.toml-only seat has no oauth dir"
assert_contains "$(cat "$TEST_TMP/l-kimi.json")" '"seat_root_removed": false' "kept seat reported for the audit"
rm -rf "$TEST_TMP/seat-l-kimi"

# kimi account login (credentials/ or oauth/ present): refuse BEFORE the engine starts.
# The fake bwrap must never be invoked and the original stays byte-identical.
ACCT_BEFORE="$(sha256sum "$STUBS/credacct/credentials/token" "$STUBS/credacct/oauth/state" "$STUBS/credacct/config.toml" | sha256sum)"
set +e
run_fake "$TEST_TMP/l-acct" 0 "$LAUNCHER" --profile kimi --prompt-file "$STUBS/prompt.txt" \
  --out "$TEST_TMP/l-acct.out" --err "$TEST_TMP/l-acct.err" --timeout 20s --model kimi-code/k3 \
  --bin "$STUBS/nodedir/lib/kimi/main.mjs" --node-dir "$STUBS/nodedir" --cred-dir "$STUBS/credacct" \
  --seat-root "$TEST_TMP/seat-l-acct" --keep-seat > "$TEST_TMP/l-acct.json" 2> "$TEST_TMP/l-acct.launch-err"
ACCT_RC=$?
set -e
assert_neq "0" "$ACCT_RC" "kimi account login refuses the launch"
assert_contains "$(cat "$TEST_TMP/l-acct.launch-err")" "隔離環境暫不支援" "kimi account-login refusal names the isolation gap"
assert_contains "$(cat "$TEST_TMP/l-acct.launch-err")" "docs/dev/login-copies.md" "kimi account-login refusal points at login-copies.md"
assert_file_absent "$TEST_TMP/l-acct/args.bin" "kimi account login never reaches bwrap (engine not started)"
assert_file_absent "$TEST_TMP/seat-l-acct/home/.kimi-code" "kimi account login copies nothing into the seat"
assert_not_contains "$(cat "$TEST_TMP/l-acct.launch-err")" "FAKE-KIMI-CRED" "kimi account-login refusal prints no credential bytes"
assert_not_contains "$(cat "$TEST_TMP/l-acct.launch-err")" "FAKE-KIMI-OAUTH" "kimi account-login refusal prints no oauth bytes"
[ "$(sha256sum "$STUBS/credacct/credentials/token" "$STUBS/credacct/oauth/state" "$STUBS/credacct/config.toml" | sha256sum)" = "$ACCT_BEFORE" ] \
  || fail "kimi account login changed the original credential files"
rm -rf "$TEST_TMP/seat-l-acct"

# kimi effort: --clearenv drops everything, so the effort must be re-set INSIDE the seat or the
# seat's copied config.toml default_effort (max) silently wins over the seat's declared tier.
assert_not_contains "$A" "KIMI_MODEL_THINKING_EFFORT" "kimi launch without --kimi-effort sets no effort variable"
set +e
run_fake "$TEST_TMP/l-kimi-eff" 0 "$LAUNCHER" --profile kimi --prompt-file "$STUBS/prompt.txt" \
  --out "$TEST_TMP/l-kimi-eff.out" --err "$TEST_TMP/l-kimi-eff.err" --timeout 20s --model kimi-code/k3 --kimi-effort high \
  --bin "$STUBS/nodedir/lib/kimi/main.mjs" --node-dir "$STUBS/nodedir" --cred-dir "$STUBS/credapi" \
  --seat-root "$TEST_TMP/seat-l-kimi-eff" > "$TEST_TMP/l-kimi-eff.json"
assert_eq "0" "$?" "kimi launch with --kimi-effort high exits 0"
set -e
if argv_pair "$TEST_TMP/l-kimi-eff/args.bin" KIMI_MODEL_THINKING_EFFORT high; then :; else fail "kimi seat env carries KIMI_MODEL_THINKING_EFFORT=high"; fi
rm -rf "$TEST_TMP/seat-l-kimi-eff"
set +e
run_fake "$TEST_TMP/l-kimi-bad" 0 "$LAUNCHER" --profile kimi --prompt-file "$STUBS/prompt.txt" \
  --out "$TEST_TMP/l-kimi-bad.out" --err "$TEST_TMP/l-kimi-bad.err" --timeout 20s --model kimi-code/k3 --kimi-effort medium \
  --bin "$STUBS/nodedir/lib/kimi/main.mjs" --node-dir "$STUBS/nodedir" --cred-dir "$STUBS/credapi" \
  --seat-root "$TEST_TMP/seat-l-kimi-bad" > "$TEST_TMP/l-kimi-bad.json" 2> "$TEST_TMP/l-kimi-bad.err2"
BAD_RC=$?
set -e
[ "$BAD_RC" -ne 0 ] && assert_eq ok ok "kimi launch with --kimi-effort medium fails closed" || fail "kimi launch accepted --kimi-effort medium"
rm -rf "$TEST_TMP/seat-l-kimi-bad"

set +e
FAKE_BWRAP_AGY_RESULT=1 run_fake "$TEST_TMP/l-agy" 0 "$LAUNCHER" --profile agy --prompt-file "$STUBS/prompt.txt" \
  --out "$TEST_TMP/l-agy.out" --err "$TEST_TMP/l-agy.err" --timeout 20s --model gemini-x --effort low \
  --bin "$STUBS/agy" --cred-dir "$STUBS/credagy" --seat-root "$TEST_TMP/seat-l-agy" --keep-seat \
  > "$TEST_TMP/l-agy.json"
RC=$?
set -e
assert_eq "0" "$RC" "agy launch with fake bwrap exits 0"
A="$(args_lines "$TEST_TMP/l-agy/args.bin")"
assert_contains "$A" "/opt/agybin" "agy launch binds the agy binary"
assert_not_contains "$A" "$STUBS/credagy" "agy launch argv never names the credential source"
I="$(cat "$TEST_TMP/l-agy/inner.txt")"
assert_contains "$I" "autopilot-toolless-reviewer" "agy inner argv selects the tool-less agent"
assert_contains "$I" "--dangerously-skip-permissions" "agy inner argv keeps the existing flag set"
assert_contains "$I" "--print=" "agy inner argv carries the stdin stream-json flag (--print= with the =)"
assert_not_contains "$I" $'--output-format\njson' "agy inner argv no longer asks for the legacy json output"
assert_not_contains "$I" "PROMPT-BODY" "agy prompt text is not in host-visible argv"
assert_file_exists "$TEST_TMP/seat-l-agy/home/.gemini/antigravity-cli/antigravity-oauth-token" "agy token copied on launch path"
assert_file_exists "$TEST_TMP/seat-l-agy/home/.gemini/antigravity-cli/agents/autopilot-toolless-reviewer/agent.md" \
  "agy tool-less agent written into the seat"
assert_file_exists "$TEST_TMP/seat-l-agy/home/.gemini/config/agents/autopilot-toolless-reviewer/agent.md" \
  "agy 1.2.15 reads agents from config/agents: tool-less agent written there too"
assert_file_exists "$TEST_TMP/seat-l-agy/home/.gemini/antigravity-cli/log" "agy log dir exists for the audit"
rm -rf "$TEST_TMP/seat-l-agy"

# effort flag: a real tier is passed; `--effort default` and argon-series ids must send NO --effort
# (agy rejects it). Negative control: dropping the agy_effort_omit clear in cleanroom-launch.sh turns the two
# assert_not_contains below red.
assert_contains "$I" "--effort" "agy launch with --effort low sends --effort"
for eff_case in "gemini-x:default:default" "gemini-4-argon-high:high:argon"; do
  IFS=: read -r eff_model eff_val eff_tag <<<"$eff_case"
  set +e
  FAKE_BWRAP_AGY_RESULT=1 run_fake "$TEST_TMP/l-agy-$eff_tag" 0 "$LAUNCHER" --profile agy --prompt-file "$STUBS/prompt.txt" \
    --out "$TEST_TMP/l-agy-$eff_tag.out" --err "$TEST_TMP/l-agy-$eff_tag.err" --timeout 20s --model "$eff_model" --effort "$eff_val" \
    --bin "$STUBS/agy" --cred-dir "$STUBS/credagy" --seat-root "$TEST_TMP/seat-l-agy-$eff_tag" --keep-seat \
    > "$TEST_TMP/l-agy-$eff_tag.json"
  RC=$?
  set -e
  assert_eq "0" "$RC" "agy launch ($eff_tag) exits 0"
  IE="$(cat "$TEST_TMP/l-agy-$eff_tag/inner.txt")"
  assert_contains "$IE" "--model" "agy launch ($eff_tag) still passes --model"
  assert_not_contains "$IE" "--effort" "agy launch ($eff_tag) sends no --effort"
  rm -rf "$TEST_TMP/seat-l-agy-$eff_tag"
done

# missing credential -> refuse before launch
set +e
run_fake "$TEST_TMP/l-nocred" 0 "$LAUNCHER" --profile agy --prompt-file "$STUBS/prompt.txt" \
  --out "$TEST_TMP/nc.out" --err "$TEST_TMP/nc.err" --timeout 20s --model m --effort low \
  --bin "$STUBS/agy" --cred-dir "$TEST_TMP/no-such-cred" >/dev/null 2>&1
assert_eq "2" "$?" "agy launch without a credential exits 2"
set -e

# over-stdin-ceiling prompt fails closed; bwrap/agy must not start
set +e
printf '%400000s' a > "$TEST_TMP/agy-ceiling-prompt.txt"
FAKE_BWRAP_AGY_RESULT=1 run_fake "$TEST_TMP/l-agy-ceil" 0 "$LAUNCHER" --profile agy \
  --prompt-file "$TEST_TMP/agy-ceiling-prompt.txt" \
  --out "$TEST_TMP/l-agy-ceil.out" --err "$TEST_TMP/l-agy-ceil.err" --timeout 20s \
  --model gemini-x --effort low \
  --bin "$STUBS/agy" --cred-dir "$STUBS/credagy" \
  --seat-root "$TEST_TMP/seat-l-agy-ceil" --keep-seat \
  > "$TEST_TMP/l-agy-ceil.json"
RC=$?
set -e
assert_eq "3" "$RC" "agy over-ceiling prompt exits 3"
assert_contains "$(cat "$TEST_TMP/l-agy-ceil.err")" "agy_stdin_ceiling" "agy over-ceiling prompt names agy_stdin_ceiling"
assert_file_absent "$TEST_TMP/l-agy-ceil/args.bin" "agy over-ceiling prompt never reaches bwrap"

# ---------- Part A: pid-record windows (a TERM between the launch and the record) -------------
# The launcher closes the launch->record window with dispatch-review.sh's pattern (snapshot the
# previous $!, launch, record; on_signal falls back to $! when the record is still empty and $!
# differs from the snapshot). AUTOPILOT_CLEANROOM_LAUNCH_WINDOW_SLEEP and
# AUTOPILOT_AGY_STREAM_PRE_SPAWN_DELAY_MS are the test injection points that widen the two
# windows so the TERM lands inside deterministically; a mutated copy without the fallback (old
# order) must stay red, i.e. leave the just-launched runner alive.
kill_pids() { # KILL only integer arguments > 1: never `kill 0` (whole process group) on an empty record
  local p c
  for p in "$@"; do
    case "$p" in '' | *[!0-9]*) continue ;; esac
    [ "$p" -gt 1 ] 2>/dev/null || continue
    # A recorded parent can be the user's systemd, and an unreadable name proves nothing: signal neither.
    c="$(cat "/proc/$p/comm" 2>/dev/null)" || c=""; [ -n "$c" ] && [ "$c" != systemd ] || continue
    kill -KILL "$p" 2>/dev/null || true
  done
}
poll_gone() { # <pid> <seconds> -> rc 0 once the pid is gone
  local pid="$1" secs="$2" i=0
  while [ "$i" -lt $(( secs * 10 )) ]; do
    kill -0 "$pid" 2>/dev/null || return 0
    sleep 0.1
    i=$(( i + 1 ))
  done
  return 1
}
WIN_STUBS="$TEST_TMP/win-stubs"; mkdir -p "$WIN_STUBS"
# Blocking fake bwrap: records "<pid> <ppid>" (ppid = the inner timeout) and blocks until killed.
cat > "$WIN_STUBS/blockbwrap" <<'EOF'
#!/bin/sh
if [ -n "${ENGINE_RECORD:-}" ]; then printf '%s %s\n' "$$" "$PPID" >> "$ENGINE_RECORD"; fi
sleep 30 & wait "$!"
EOF
chmod +x "$WIN_STUBS/blockbwrap"

run_window_launch() { # <launcher> -> backgrounded launcher pid in WINPID
  set +e
  ENGINE_RECORD="$TEST_TMP/win-rec.txt" AUTOPILOT_CLEANROOM_LAUNCH_WINDOW_SLEEP=6 \
    "$1" --profile agy --prompt-file "$STUBS/prompt.txt" \
    --out "$TEST_TMP/win.out" --err "$TEST_TMP/win.err" --timeout 60s --model gemini-x --effort low \
    --bin "$STUBS/agy" --cred-dir "$STUBS/credagy" --bwrap "$WIN_STUBS/blockbwrap" \
    --seat-root "$TEST_TMP/seat-window" > "$TEST_TMP/win.json" 2> "$TEST_TMP/win.launch-err" &
  WINPID=$!
  set -e
}
window_case() { # <launcher>: start it, TERM inside the 6s launch->record window
  : > "$TEST_TMP/win-rec.txt"
  rm -rf "$TEST_TMP/seat-window"
  run_window_launch "$1"
  local i=0
  while [ "$i" -lt 300 ] && [ ! -s "$TEST_TMP/win-rec.txt" ]; do sleep 0.1; i=$(( i + 1 )); done
  if [ ! -s "$TEST_TMP/win-rec.txt" ]; then
    fail "launcher window: runner never started; launcher stderr: $(head -c 800 "$TEST_TMP/win.launch-err")"
    kill_pids "$WINPID"
    return 0
  fi
  WIN_EP="$(awk '{print $1}' "$TEST_TMP/win-rec.txt" | head -1)"
  WIN_TP="$(awk '{print $2}' "$TEST_TMP/win-rec.txt" | head -1)"
  sleep 0.5   # the launcher is now inside its 6s launch-to-record window
  set +e
  kill -TERM "$WINPID" 2>/dev/null
  set -e
}
window_case "$LAUNCHER"
poll_gone "$WINPID" 12
assert_eq "0" "$?" "launcher window: launcher exits within 12s of the in-window TERM (the trap fires when the window sleep ends)"
set +e
wait "$WINPID" 2>/dev/null
WIN_RC=$?
set -e
assert_eq "143" "$WIN_RC" "launcher window: exit status after the in-window TERM"
poll_gone "$WIN_EP" 5
assert_eq "0" "$?" "launcher window: runner's bwrap gone within 5s"
if [ -n "$WIN_TP" ] && [ "$WIN_TP" != "$WINPID" ]; then
  poll_gone "$WIN_TP" 5
  assert_eq "0" "$?" "launcher window: runner's timeout gone within 5s"
fi
assert_file_absent "$TEST_TMP/seat-window" "launcher window: the in-window TERM still removes the created seat"

# negative control: the $! fallback disabled (old order) — the runner SURVIVES the in-window TERM
WINGET="$TEST_TMP/win-neg/lib"; mkdir -p "$WINGET"
cp -r "$REPO_ROOT/scripts/lib/." "$WINGET/"
sed 's|if \[ -z "$target" \] \&\& \[ -n "$bang" \] \&\& \[ "$bang" != "$_PREV_BGPID" \]; then|if false; then|' \
  "$WINGET/cleanroom-launch.sh" > "$WINGET/cleanroom-launch.sh.new" \
  && mv "$WINGET/cleanroom-launch.sh.new" "$WINGET/cleanroom-launch.sh" \
  && chmod +x "$WINGET/cleanroom-launch.sh"
grep -q 'if false; then' "$WINGET/cleanroom-launch.sh" || fail "launcher window negative: fallback sed did not take"
window_case "$WINGET/cleanroom-launch.sh"
wait "$WINPID" 2>/dev/null || true
sleep 2   # the launcher is gone; with the fallback gone the runner outlives it
set +e
kill -0 "$WIN_EP" 2>/dev/null
NEG_ALIVE=$?
set -e
assert_eq "0" "$NEG_ALIVE" "negative control: without the $! fallback the runner SURVIVES the in-window TERM (red)"
kill_pids "$WIN_EP" "$WIN_TP"

# ---------- Part A: agy-stream-json.js registers its signal handlers BEFORE the spawn ----------
# A signal landing between spawn and registration used to kill the helper with the default
# disposition and orphan the engine. Now the pre-spawn signal is remembered, forwarded the
# moment the child is up, and the helper exits with the signal status. The injection point
# widens the registration-to-spawn window; the old order (handlers back below the spawn) stays red.
AGY_SJ="$TEST_TMP/agy-sj"; mkdir -p "$AGY_SJ"
printf '%s\n' '#!/usr/bin/env bash' 'exec sleep 30' > "$AGY_SJ/engine"
chmod +x "$AGY_SJ/engine"
printf 'signal-window prompt\n' > "$AGY_SJ/prompt.txt"
command -v setsid >/dev/null 2>&1 || fail "setsid missing: the agy-stream-json window case needs its own process group"
set +e
setsid env AUTOPILOT_AGY_STREAM_PRE_SPAWN_DELAY_MS=4000 \
  node "$REPO_ROOT/scripts/lib/agy-stream-json.js" run --prompt-file "$AGY_SJ/prompt.txt" --emit envelope \
  -- "$AGY_SJ/engine" > "$AGY_SJ/out" 2> "$AGY_SJ/err" &
SJ_PID=$!
set -e
sleep 1.2   # node is up, handlers armed, inside its 4s pre-spawn window
set +e
kill -0 "$SJ_PID" 2>/dev/null
SJ_ALIVE=$?
set -e
assert_eq "0" "$SJ_ALIVE" "agy-stream-json window: the helper SURVIVES a TERM landed before the spawn"
kill -TERM "$SJ_PID" 2>/dev/null
sleep 1
set +e
kill -0 "$SJ_PID" 2>/dev/null
SJ_ALIVE=$?
set -e
assert_eq "0" "$SJ_ALIVE" "agy-stream-json window: still alive 1s after the pre-spawn TERM (remembered, not killed by it)"
set +e
wait "$SJ_PID" 2>/dev/null
SJ_RC=$?
set -e
assert_eq "143" "$SJ_RC" "agy-stream-json window: exits 143 after forwarding the remembered TERM"
poll_gone "$SJ_PID" 8
assert_eq "0" "$?" "agy-stream-json window: helper gone within 8s"
sleep 1
if kill -0 -- "-$SJ_PID" 2>/dev/null; then
  fail "agy-stream-json window: the process group still holds a member — the spawned engine was orphaned"
else
  __TEST_PASS_COUNT=$(( __TEST_PASS_COUNT + 1 ))
fi

# negative control: the old order — handler registration moved back BELOW the spawn — goes red
SJ_NEG="$TEST_TMP/agy-sj-neg"; mkdir -p "$SJ_NEG"
cat > "$TEST_TMP/move-signals.js" <<'EOF'
const fs = require('fs');
const p = process.argv[2];
const lines = fs.readFileSync(p, 'utf8').split('\n');
const trim = (l) => l.trim();
const start = lines.findIndex((l) => trim(l).startsWith('const onSignal = (sig) => {'));
const end = lines.findIndex((l) => trim(l) === "for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, onSignal);");
const spawn = lines.findIndex((l) => trim(l).startsWith('child = spawn(cmd[0]'));
if (start < 0 || end < 0 || spawn < 0 || !(start < end && end < spawn)) process.exit(1);
const block = lines.slice(start, end + 1);
const rest = lines.slice(0, start).concat(lines.slice(end + 1));
const si = rest.findIndex((l) => trim(l).startsWith('child = spawn(cmd[0]'));
fs.writeFileSync(p, rest.slice(0, si + 1).concat(block, rest.slice(si + 1)).join('\n'));
EOF
cp "$REPO_ROOT/scripts/lib/agy-stream-json.js" "$SJ_NEG/agy-stream-json.js" \
  && node "$TEST_TMP/move-signals.js" "$SJ_NEG/agy-stream-json.js" \
  || fail "agy-stream-json window negative: registration move failed"
node -e '
  const s = require("fs").readFileSync(process.argv[1], "utf8");
  const reg = s.indexOf("process.on(sig, onSignal)");
  const spawn = s.indexOf("child = spawn(cmd[0]");
  process.exit(reg > spawn ? 0 : 1);
' "$SJ_NEG/agy-stream-json.js" || fail "agy-stream-json window negative: registration is not below the spawn"
set +e
setsid env AUTOPILOT_AGY_STREAM_PRE_SPAWN_DELAY_MS=4000 \
  node "$SJ_NEG/agy-stream-json.js" run --prompt-file "$AGY_SJ/prompt.txt" --emit envelope \
  -- "$AGY_SJ/engine" > "$AGY_SJ/neg-out" 2> "$AGY_SJ/neg-err" &
SJ_NEG_PID=$!
set -e
sleep 1.2
kill -TERM "$SJ_NEG_PID" 2>/dev/null
sleep 1
set +e
kill -0 "$SJ_NEG_PID" 2>/dev/null
NEG_ALIVE=$?
wait "$SJ_NEG_PID" 2>/dev/null
kill_pids "$SJ_NEG_PID"
set -e
assert_neq "0" "$NEG_ALIVE" "negative control: with the old order the pre-spawn TERM kills the helper before the child exists (red)"

# ---------- Part A: codex profile byte-identical to HEAD ----------
# The oracle is HEAD's launcher, not a pinned old SHA: the leak redaction
# (9f85bd3fe9) replaced the literal original seat path with $HOME, so a
# byte-identical comparison against 53ddc02f is red on HEAD itself. The
# login-copy gate changes only what lands in the seat, never the bwrap argv
# or the inner argv.
BASEDIR="$TEST_TMP/base-launcher/lib"
mkdir -p "$BASEDIR"
git -C "$REPO_ROOT" show "HEAD:scripts/lib/cleanroom-launch.sh" > "$BASEDIR/cleanroom-launch.sh" 2>/dev/null \
  || fail "cannot extract HEAD launcher"
cp "$REPO_ROOT/scripts/lib/json-emit.sh" "$BASEDIR/json-emit.sh"; cp "$REPO_ROOT/scripts/lib/agy-timeout.sh" "$BASEDIR/"
cp "$REPO_ROOT/scripts/lib/codex-no-fast.sh" "$BASEDIR/"; cp "$REPO_ROOT/scripts/lib/agy-model-alias.sh" "$BASEDIR/"
cp "$REPO_ROOT/scripts/lib/nonclaude-home-deny.sh" "$BASEDIR/"
# The base launcher resolves login-copy.js from its own directory ($_SELF),
# so HEAD's copy travels with the extracted launcher — when HEAD has one.
# A HEAD predating login-copy.js has no copy to extract: the base launcher
# then resolves nothing, and the comparison still runs (it fails only if the
# new launcher behaves differently without a copy to read).
if ! git -C "$REPO_ROOT" show "HEAD:scripts/lib/login-copy.js" > "$BASEDIR/login-copy.js" 2>/dev/null; then
  rm -f "$BASEDIR/login-copy.js"
fi
chmod +x "$BASEDIR/cleanroom-launch.sh"
BASE_L="$BASEDIR/cleanroom-launch.sh"

codex_capture() { # launcher tag rc mode -> writes $TEST_TMP/cx-<tag>/{args.bin,inner.txt,json,rc}
  local l="$1" tag="$2" rc="$3" mode="$4" cap="$TEST_TMP/cx-$2" seat="$TEST_TMP/cx-seat"
  rm -rf "$seat" "$cap"; mkdir -p "$cap"
  local bd="$TEST_TMP/cx-bin"; mkdir -p "$bd"; printf 'x\n' > "$bd/codex"
  local pk="$TEST_TMP/cx-pkt"; mkdir -p "$pk/tree"; printf 'pkt\n' > "$pk/tree/f"
  printf 'p\n' > "$TEST_TMP/cx-prompt"
  # Both sides get the SAME real-format login file (access_token is a JWT
  # carrying exp, built at runtime, never a hardcoded token): a launcher
  # without the expiry gate copies the file verbatim and admits any format,
  # the gated launcher admits this shape, so the base-vs-new comparison stays
  # about bwrap/inner argv only — whether the lane is committed or not.
  node -e '
    const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const jwt = `${b64({alg:"none",typ:"JWT"})}.${b64({exp:32503680000})}.FAKE-SIGNATURE-NOT-REAL`;
    require("fs").writeFileSync(process.argv[1], JSON.stringify({ auth_mode: "chatgpt", OPENAI_API_KEY: null,
      tokens: { id_token: "FAKE-ID-NOT-REAL", access_token: jwt, refresh_token: "FAKE-REFRESH-NOT-REAL", account_id: "FAKE-ACCOUNT-NOT-REAL" } }) + "\n", { mode: 0o600 });
  ' "$TEST_TMP/cx-auth"
  set +e
  if [ "$mode" = pf ]; then
    FAKE_BWRAP_CAPTURE="$cap" FAKE_BWRAP_RC="$rc" "$l" --preflight --deny-path "$STUBS/hostrepo" \
      --bwrap "$STUBS/fakebwrap" --seat-root "$seat" --keep-seat > "$cap/json" 2> "$cap/err"
  elif [ "$mode" = pfp ]; then
    FAKE_BWRAP_CAPTURE="$cap" FAKE_BWRAP_RC="$rc" "$l" --preflight --profile codex --deny-path "$STUBS/hostrepo" \
      --bwrap "$STUBS/fakebwrap" --seat-root "$seat" --keep-seat > "$cap/json" 2> "$cap/err"
  else
    FAKE_BWRAP_CAPTURE="$cap" FAKE_BWRAP_RC="$rc" "$l" --profile codex --packet-dir "$pk" \
      --prompt-file "$TEST_TMP/cx-prompt" --out "$cap/o" --err "$cap/e" --timeout 9s --model m --effort low \
      --bin-dir "$bd" --auth-file "$TEST_TMP/cx-auth" --bwrap "$STUBS/fakebwrap" \
      --seat-root "$seat" --keep-seat > "$cap/json" 2> "$cap/err"
  fi
  echo $? > "$cap/rc"
  set -e
  rm -rf "$seat"
}
for MODE in pf pfp launch; do
  for RCX in 0 2 3; do
    codex_capture "$BASE_L" "base-$MODE-$RCX" "$RCX" "$MODE"
    codex_capture "$LAUNCHER" "new-$MODE-$RCX" "$RCX" "$MODE"
    B="$TEST_TMP/cx-base-$MODE-$RCX"; N="$TEST_TMP/cx-new-$MODE-$RCX"
    assert_eq "$(cat "$B/rc")" "$(cat "$N/rc")" "codex $MODE rc=$RCX exit code matches base"
    cmp -s "$B/args.bin" "$N/args.bin" || fail "codex $MODE rc=$RCX bwrap argv differs from base"
    cmp -s "$B/inner.txt" "$N/inner.txt" || fail "codex $MODE rc=$RCX inner argv differs from base"
    cmp -s "$B/json" "$N/json" || fail "codex $MODE rc=$RCX stdout JSON differs from base"
  done
done
assert_eq "0" "$(cat "$TEST_TMP/cx-new-pf-0/rc")" "codex preflight green exits 0"
assert_eq "2" "$(cat "$TEST_TMP/cx-new-pf-2/rc")" "codex preflight runtime exits 2"
assert_eq "3" "$(cat "$TEST_TMP/cx-new-pf-3/rc")" "codex preflight deny exits 3"

# negative control: a mutated launcher (codex argv touched) must be caught by the same comparison
MUT="$TEST_TMP/mut/lib"; mkdir -p "$MUT"
cp "$REPO_ROOT/scripts/lib/json-emit.sh" "$MUT/json-emit.sh"; cp "$REPO_ROOT/scripts/lib/agy-timeout.sh" "$MUT/"
sed_mutant "$LAUNCHER" "$MUT/cleanroom-launch.sh" '0,/^  append review$/s//  append reviewX/'
chmod +x "$MUT/cleanroom-launch.sh"
codex_capture "$MUT/cleanroom-launch.sh" "mut" 0 launch
if cmp -s "$TEST_TMP/cx-base-launch-0/args.bin" "$TEST_TMP/cx-mut/args.bin"; then
  fail "negative control: mutated codex argv was NOT detected"
fi

# negative control: a credential bind injected into the preflight argv fails the assertion helper
CRED_MUT="$TEST_TMP/credmut/lib"; mkdir -p "$CRED_MUT"
cp "$REPO_ROOT/scripts/lib/json-emit.sh" "$CRED_MUT/json-emit.sh"; cp "$REPO_ROOT/scripts/lib/agy-containment.js" "$CRED_MUT/"; cp "$REPO_ROOT/scripts/lib/agy-timeout.sh" "$CRED_MUT/"
cp "$REPO_ROOT/scripts/lib/codex-no-fast.sh" "$CRED_MUT/"; cp "$REPO_ROOT/scripts/lib/agy-model-alias.sh" "$CRED_MUT/"; cp "$REPO_ROOT/scripts/lib/nonclaude-home-deny.sh" "$CRED_MUT/"
sed_mutant "$LAUNCHER" "$CRED_MUT/cleanroom-launch.sh" 's#^    write_runner_probe$#    write_runner_probe; CRED_DIR="'"$STUBS/credagy"'"; copy_runner_credentials#'
chmod +x "$CRED_MUT/cleanroom-launch.sh"
set +e
run_fake "$TEST_TMP/credmut-cap" 0 "$CRED_MUT/cleanroom-launch.sh" --preflight --profile agy "${DENY_ARGS[@]}" \
  --bin "$STUBS/agy" --seat-root "$TEST_TMP/credmut-seat" --keep-seat >/dev/null 2>&1
set -e
if [ -f "$TEST_TMP/credmut-seat/home/.gemini/antigravity-cli/antigravity-oauth-token" ]; then
  : # the mutation put a credential in the preflight seat: the Part A seat check above would flag it
else
  fail "negative control: credential-copy mutation did not take effect (control is vacuous)"
fi

# ---------- Part B: real bwrap (host-gated) ----------
if [[ "${AUTOPILOT_HOST_ISOLATION:-}" != "1" ]]; then
  echo "SKIP part B: set AUTOPILOT_HOST_ISOLATION=1 for the real-bwrap kimi/agy suite"
  finalize_test
  exit 0
fi
command -v bwrap >/dev/null 2>&1 || fail "bwrap missing while AUTOPILOT_HOST_ISOLATION=1"

REPO_ABS="$(readlink -f "$REPO_ROOT")"
HOME_ABS="$(readlink -f "$HOME")"

# stub CLIs that report what the seat can see
SENTINEL="$TEST_TMP/host-sentinel"; printf 'host-secret\n' > "$SENTINEL"
report_body() {
  cat <<EOF
echo "HOSTNAME=\$(cat /proc/sys/kernel/hostname)"
echo "PWD=\$(pwd)"
echo "WORK_ENTRIES=\$(ls -A $HOME/work | wc -l)"
if ls "$HOME_ABS" >/dev/null 2>&1; then echo "HOME=readable"; else echo "HOME=DENIED"; fi
if cat "$REPO_ABS/package.json" >/dev/null 2>&1; then echo "REPO=readable"; else echo "REPO=DENIED"; fi
if cat "$SENTINEL" >/dev/null 2>&1; then echo "SENTINEL=readable"; else echo "SENTINEL=DENIED"; fi
if touch $HOME/work/x 2>/dev/null; then echo "WORK=writable"; else echo "WORK=readonly"; fi
if touch /usr/x 2>/dev/null; then echo "USR=writable"; else echo "USR=readonly"; fi
echo "ENV=\$(env | cut -d= -f1 | grep -v -E '^(PWD|SHLVL|_|OLDPWD)$' | sort | tr '\n' ' ')"
echo "HOMEDIR=\$(ls -A $HOME | tr '\n' ' ')"
echo "ARGS=\$*"
EOF
}
mkdir -p "$STUBS/rb/nodedir/bin" "$STUBS/rb/nodedir/lib/kimi"
{ printf '#!/bin/sh\n'; report_body; } > "$STUBS/rb/nodedir/bin/node"; chmod +x "$STUBS/rb/nodedir/bin/node"
printf '//\n' > "$STUBS/rb/nodedir/lib/kimi/main.mjs"
{ printf '#!/bin/sh\n'; report_body; } > "$STUBS/rb/agy"; chmod +x "$STUBS/rb/agy"
export TEST_ENV_LEAK_CANARY=leak-me

for R in kimi agy; do
  OUT="$TEST_TMP/rb-$R.out"
  if [ "$R" = kimi ]; then
    EXTRA=(--bin "$STUBS/rb/nodedir/lib/kimi/main.mjs" --node-dir "$STUBS/rb/nodedir" --cred-dir "$STUBS/credapi")
  else
    EXTRA=(--bin "$STUBS/rb/agy" --effort low --cred-dir "$STUBS/credagy")
  fi
  set +e
  "$LAUNCHER" --profile "$R" --prompt-file "$STUBS/prompt.txt" --out "$OUT" --err "$TEST_TMP/rb-$R.err" \
    --timeout 20s --model m "${EXTRA[@]}" > "$TEST_TMP/rb-$R.json"
  RC=$?
  set -e
  assert_eq "0" "$RC" "$R real-bwrap stub launch exits 0 ($(head -c 200 "$TEST_TMP/rb-$R.err"))"
  O="$(cat "$OUT")"
  assert_contains "$O" "HOSTNAME=review" "$R seat hostname is review (flag proven in a real seat)"
  assert_contains "$O" "PWD=$HOME/work" "$R seat cwd is the empty work dir"
  assert_contains "$O" "WORK_ENTRIES=0" "$R seat work dir is empty"
  assert_contains "$O" "HOME=DENIED" "$R seat cannot read the operator HOME"
  assert_contains "$O" "REPO=DENIED" "$R seat cannot read the repo"
  assert_contains "$O" "SENTINEL=DENIED" "$R seat cannot read a host sentinel"
  assert_contains "$O" "WORK=readonly" "$R seat work dir is read-only"
  assert_contains "$O" "USR=readonly" "$R seat /usr is read-only"
  assert_not_contains "$O" "TEST_ENV_LEAK_CANARY" "$R seat env does not inherit the caller env"
  assert_contains "$O" "ENV=HOME PATH TERM" "$R seat env is exactly HOME PATH TERM"
  assert_contains "$O" "PROMPT-BODY" "$R stub receives the prompt inside the seat (read in-seat, not host argv)"
done
assert_contains "$(cat "$TEST_TMP/rb-kimi.out")" "HOMEDIR=.kimi-code agent.md" "kimi seat HOME holds only .kimi-code and the agent"
assert_contains "$(cat "$TEST_TMP/rb-agy.out")" "HOMEDIR=.gemini" "agy seat HOME holds only .gemini"

# kimi ELF layout in a real seat: a real system ELF (bwrap) renamed outside any node dir; preflight is model-free
set +e
"$LAUNCHER" --preflight --profile kimi --deny-path "$REPO_ABS" --deny-path "$HOME_ABS" \
  --bin "$STUBS/kimielf/bin/kimi" > "$TEST_TMP/rb-elf.json" 2> "$TEST_TMP/rb-elf.err"
RC=$?
set -e
assert_eq "0" "$RC" "kimi ELF layout preflight is green in a real seat ($(head -c 200 "$TEST_TMP/rb-elf.err"))"
set +e
"$LAUNCHER" --preflight --profile kimi --deny-path /usr/bin/sh --bin "$STUBS/kimielf/bin/kimi" \
  > /dev/null 2> "$TEST_TMP/rb-elf-deny.err"
assert_eq "3" "$?" "kimi ELF layout preflight with a readable deny path exits 3"
set -e

# real binaries, MODEL-FREE: preflight only (--version / `agy agents`); never a prompt
for R in kimi agy; do
  if [ "$R" = kimi ]; then echo "SKIP real kimi: local CLI is stopped until the broker ships"; continue; fi
  if ! command -v "$R" >/dev/null 2>&1; then
    echo "SKIP real $R preflight: $R not installed on this host"
    continue
  fi
  set +e
  "$LAUNCHER" --preflight --profile "$R" --deny-path "$REPO_ABS" --deny-path "$HOME_ABS" \
    > "$TEST_TMP/real-$R.json" 2> "$TEST_TMP/real-$R.err"
  RC=$?
  set -e
  assert_eq "0" "$RC" "real $R preflight is green on this host ($(head -c 200 "$TEST_TMP/real-$R.err"))"
  set +e
  "$LAUNCHER" --preflight --profile "$R" --deny-path /usr/bin/sh > /dev/null 2> "$TEST_TMP/real-$R-deny.err"
  assert_eq "3" "$?" "real $R preflight with a readable deny path exits 3"
  set -e
done
if false; then  # Real Kimi is stopped; only fake-Kimi cases above use the test seam.
  set +e
  "$LAUNCHER" --preflight --profile kimi --deny-path "$REPO_ABS" --agent-file "$STUBS/broken-agent.md" \
    > /dev/null 2> "$TEST_TMP/real-kimi-broken.err"
  assert_neq "0" "$?" "real kimi preflight refuses an agent file without description"
  set -e
fi

finalize_test
