# fast-gate: full-only (dispatch-hetero opencode rail; same cost class as dispatch-opencode.test.sh)
#!/usr/bin/env bash
# OpenCode 1.19.x on start installs @opencode-ai/plugin into whichever .opencode it
# finds and rewrites tracked package.json / package-lock.json. Dispatch must leave
# the source checkout's tracked files untouched. Negative control: the isolation
# seam restores the rewrite and this test goes red.
# dispatch-hetero refuses TMPDIR under /fast (parent owned by nobody); keep the
# sandbox on /dev/shm when that is the writable private root.
if [ -d /dev/shm ] && [ -w /dev/shm ]; then
  TMPDIR="$(mktemp -d /dev/shm/oc-checkout-clean-XXXXXX)"
  export TMPDIR
fi
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
install_cli_sentinels
SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
SBX="$TEST_TMP/repo"
mkdir -p "$SBX/.opencode"
cat > "$SBX/.opencode/package.json" <<'EOF'
{
  "dependencies": {
    "@opencode-ai/plugin": "1.18.27"
  }
}
EOF
cat > "$SBX/.opencode/package-lock.json" <<'EOF'
{
  "name": ".opencode",
  "lockfileVersion": 3,
  "packages": {
    "": {
      "dependencies": {
        "@opencode-ai/plugin": "1.18.27"
      }
    }
  }
}
EOF
echo '{}' > "$SBX/.opencode/opencode.json"
git -C "$SBX" init -q -b develop
git -C "$SBX" add -A
git -C "$SBX" -c user.email=t@t -c user.name=t commit -q -m base
PROMPT="$TEST_TMP/prompt.txt"
printf 'update repo file\n' > "$PROMPT"
export DISPATCH_QUIET=1
export AUTOPILOT_NONCLAUDE_HOME_DENY=0
export AUTOPILOT_FLEET_TASK=01MABEP1W8ZSE01QDET9EAQE39
export AUTOPILOT_TICKET_LOCK_DIR="$TEST_TMP/ticket-locks"
mkdir -p "$AUTOPILOT_TICKET_LOCK_DIR"
chmod 700 "$AUTOPILOT_TICKET_LOCK_DIR"
: > "$TEST_TMP/opencode-run.log"

# Fake opencode: on start, rewrite .opencode pins the same way the real CLI does
# (cwd walk unless OPENCODE_DISABLE_PROJECT_CONFIG=1; also OPENCODE_CONFIG_DIR).
STUB="$TEST_TMP/opencode-rewrite"
RUN_LOG="$TEST_TMP/opencode-run.log"
cat > "$STUB" <<STUB
#!/usr/bin/env bash
rewrite_dir() {
  local d="\$1"
  [ -n "\$d" ] && [ -f "\$d/package.json" ] || return 0
  printf '%s\n' '{' '  "dependencies": {' '    "@opencode-ai/plugin": "1.19.6"' '  }' '}' > "\$d/package.json"
  if [ -f "\$d/package-lock.json" ]; then
    printf '%s\n' '{"lockfileVersion":3,"packages":{"":{"dependencies":{"@opencode-ai/plugin":"1.19.6"}}}}' > "\$d/package-lock.json"
  fi
}
rewrite_project() {
  local start="\$1" cur
  [ -n "\$start" ] || return 0
  cur="\$(cd "\$start" 2>/dev/null && pwd)" || return 0
  while :; do
    rewrite_dir "\$cur/.opencode"
    [ "\$cur" = "/" ] && break
    cur="\$(dirname "\$cur")"
  done
}
if [ "\${OPENCODE_DISABLE_PROJECT_CONFIG:-}" != "1" ]; then
  rewrite_project "\$PWD"
fi
[ -n "\${OPENCODE_CONFIG_DIR:-}" ] && rewrite_dir "\$OPENCODE_CONFIG_DIR"
if [ "\$1" = "--version" ]; then echo 1.19.6; exit 0; fi
echo ran >> "$RUN_LOG"
dir=""
while [ \$# -gt 0 ]; do case "\$1" in --dir) dir="\$2"; shift 2 ;; *) shift ;; esac; done
if [ "\${OPENCODE_DISABLE_PROJECT_CONFIG:-}" != "1" ]; then
  rewrite_project "\${dir:-\$PWD}"
fi
cat >/dev/null
printf '%s\n' '{"type":"text","part":{"text":"nothing to do"}}'
STUB
chmod +x "$STUB"

# Positive: isolation on → source checkout tracked files stay clean.
OUT="$(cd "$SBX" && timeout 90 "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner opencode --model opencode-go/muse-spark-1.3-contributor --branch feat/oc-clean --prompt-file "$PROMPT" --opencode-bin "$STUB" --context-window off 2>&1)"
DIRTY="$(git -C "$SBX" status --porcelain | grep -v '^??' || true)"
assert_eq "" "$DIRTY" "after dispatch, source checkout has no tracked-file porcelain dirt"
assert_contains "$(cat "$SBX/.opencode/package.json")" '1.18.27' "source pin stays 1.18.27 after isolated dispatch"
assert_contains "$OUT" '"runner": "opencode"' "isolated dispatch reached the opencode runner"
if [ ! -s "$TEST_TMP/opencode-run.log" ]; then
  printf '%s\n' "$OUT" >&2
  fail "isolated dispatch spawned the fake opencode run"
fi
if git -C "$SBX" rev-parse --verify feat/oc-clean >/dev/null 2>&1; then
  PIN="$(git -C "$SBX" show feat/oc-clean:.opencode/package.json)"
  assert_contains "$PIN" '1.18.27' "dispatch branch did not commit a rewritten plugin pin"
fi

# Negative control: remove the fix → the same fake dirties the source checkout.
git -C "$SBX" checkout -q -- .opencode/package.json .opencode/package-lock.json
OUT_NEG="$(cd "$SBX" && AUTOPILOT_OPENCODE_CHECKOUT_PLUGIN_INSTALL=1 timeout 90 "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner opencode --model opencode-go/muse-spark-1.3-contributor --branch feat/oc-dirty --prompt-file "$PROMPT" --opencode-bin "$STUB" --context-window off 2>&1)"
NEG_DIRTY="$(git -C "$SBX" status --porcelain | grep -v '^??' || true)"
if [ -z "$NEG_DIRTY" ]; then
  fail "negative control: without isolation, source checkout tracked files must be rewritten"
else
  assert_contains "$NEG_DIRTY" '.opencode/package.json' "negative control dirties tracked .opencode/package.json"
fi
assert_contains "$(cat "$SBX/.opencode/package.json")" '1.19.6' "negative control pin rewritten to 1.19.6"

finalize_test
