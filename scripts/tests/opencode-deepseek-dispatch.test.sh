#!/usr/bin/env bash
# opencode-deepseek-dispatch.test.sh — --runner opencode --model opencode-go/deepseek-v4.1-flash
# is kept (not overwritten by beam-free). Allowlisted repos pass the CN gate; others are barred.
. "$(dirname "$0")/../../hooks/tests/lib.sh"
SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
PROMPT="$TEST_TMP/prompt.txt"
printf 'Add a pure function that adds two integers.\n' > "$PROMPT"
STUB="$TEST_TMP/opencode"
cat > "$STUB" <<'EOF'
#!/usr/bin/env bash
if [ "${1:-}" = "--version" ]; then echo 1.19.2; exit 0; fi
printf '%s\n' "$@" > "${OC_ARGV:-/dev/null}"
cat >/dev/null
exit 0
EOF
chmod +x "$STUB"
export DISPATCH_QUIET=1 DISPATCH_DETACH=0 AUTOPILOT_SETTLE_MS=0
export AUTOPILOT_NONCLAUDE_HOME_DENY=0
export ENGINE_CAPABILITY_DIR="$TEST_TMP/caps"
mkdir -p "$ENGINE_CAPABILITY_DIR"
# lib.sh pins AUTOPILOT_FLEET_TASK=01ARZ3NDEKTSV4RRFFQ69G5FAV, so dispatch-hetero
# takes the host-wide ticket lock. Isolate it: a held shared lock answers
# lane_busy (exit 0, JSON with no model) and the CN-gate assertions never run.
export AUTOPILOT_TICKET_LOCK_DIR="$TEST_TMP/.ticket-locks"
mkdir -p "$AUTOPILOT_TICKET_LOCK_DIR"
chmod 700 "$AUTOPILOT_TICKET_LOCK_DIR"
export OC_ARGV="$TEST_TMP/opencode.argv"

make_repo() { # dir url
  rm -rf "$1"
  mkdir -p "$1"
  git -C "$1" init -q -b develop
  git -C "$1" -c user.email=t@t -c user.name=t commit -q --allow-empty -m base
  git -C "$1" config remote.origin.url "$2"
}

json_model() {
  # Result JSON is one line starting with `{ "status"`. lane_busy is `{"status"`
  # with no model; taking any `{` line would read that as an empty model.
  printf '%s\n' "$1" | node -e '
    const lines = String(require("fs").readFileSync(0, "utf8")).split(/\n/).reverse();
    const raw = lines.find((l) => l.startsWith("{ \"status\""));
    if (!raw) process.exit(0);
    process.stdout.write(String(JSON.parse(raw).model || ""));
  '
}

OK="$TEST_TMP/ok"
BAD="$TEST_TMP/bad"

# Allowlisted repo: explicit deepseek model is kept through the CN gate.
make_repo "$OK" "https://github.com/cookys/autopilot.git"
OUT="$(cd "$OK" && AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs-ok" "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output \
  --runner opencode --model opencode-go/deepseek-v4.1-flash --pin-reason "test fixture" --branch feat/oc-ds \
  --prompt-file "$PROMPT" --opencode-bin "$STUB" --context-window off --timeout 30s </dev/null 2>&1)"
assert_not_contains "$OUT" "cn_model_dispatch_barred" "allowlisted opencode deepseek is not CN-barred"
assert_eq "$(json_model "$OUT")" "opencode-go/deepseek-v4.1-flash" "result JSON keeps the explicit deepseek model"
assert_not_contains "$OUT" "opencode-go/beam-free" "explicit --model is not overwritten by beam-free"

# Negative: no --model still defaults to beam-free.
make_repo "$OK" "https://github.com/cookys/autopilot.git"
OUT="$(cd "$OK" && AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs-def" "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output \
  --runner opencode --pin-reason "test fixture" --branch feat/oc-def --prompt-file "$PROMPT" --opencode-bin "$STUB" \
  --context-window off --timeout 30s </dev/null 2>&1)"
assert_eq "$(json_model "$OUT")" "opencode-go/beam-free" "unpinned opencode still defaults to beam-free"

# Non-allowlisted origin: deepseek is refused before spawn.
make_repo "$BAD" "https://github.com/other/x.git"
OUT="$(cd "$BAD" && AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs-bad" "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output \
  --runner opencode --model opencode-go/deepseek-v4.1-flash --pin-reason "test fixture" --branch feat/oc-ds-bad \
  --prompt-file "$PROMPT" --opencode-bin "$STUB" --context-window off --timeout 30s </dev/null 2>&1)"
RC=$?
assert_neq "$RC" "0" "non-allowlisted opencode deepseek is refused"
assert_contains "$OUT" "cn_model_dispatch_barred" "refusal names the CN gate"

finalize_test
