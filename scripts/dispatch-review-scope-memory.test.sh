#!/usr/bin/env bash
# dispatch-review.sh — scope-memory wiring (Fleet-Task 01MB3WZ5RXJE7DHTN6QEATT5A9).
#
# With a cap resolved (AUTOPILOT_DISPATCH_MEM_MAX_GB), the review engine launch
# goes through `systemd-run --user --scope` with MemoryMax/MemorySwapMax and a
# review-* unit, wrapped in the oom-counting shell; with the cap off the launch
# is unchanged (no systemd-run at all). Fake grok + fake systemd-run only —
# no real engine and no real user bus.
#
# Run: bash scripts/dispatch-review-scope-memory.test.sh
# RED CONTROL: point at a clean HEAD worktree — case (a) scope assertions must
# be red while (b) stays green:
#   git worktree add --detach /tmp/base-wt HEAD
#   AUTOPILOT_REVIEW_UNDER_TEST=/tmp/base-wt/scripts/dispatch-review.sh \
#     bash scripts/dispatch-review-scope-memory.test.sh
set -u

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SCRIPT="${AUTOPILOT_REVIEW_UNDER_TEST:-$ROOT/scripts/dispatch-review.sh}"

TEST_TMP="$(mktemp -d "${TMPDIR:-/tmp}/dr-scope-mem-XXXXXX")" || exit 2
trap 'rm -rf "$TEST_TMP"' EXIT
PASS=0; FAIL=0
pass() { PASS=$((PASS + 1)); printf 'ok %s\n' "$1"; }
fail() { FAIL=$((FAIL + 1)); printf 'not ok %s\n' "$1"; }
assert_eq() { if [ "$1" = "$2" ]; then pass "$3"; else fail "$3 (expected [$1] got [$2])"; fi; }
assert_contains() { case "$1" in *"$2"*) pass "$3" ;; *) fail "$3 (missing [$2])" ;; esac; }
assert_not_contains() { case "$1" in *"$2"*) fail "$3 (unexpected [$2])" ;; *) pass "$3" ;; esac; }

export DISPATCH_QUIET=1 AUTOPILOT_SETTLE_MS=0 AUTOPILOT_NONCLAUDE_HOME_DENY=0 \
  AUTOPILOT_ENDPOINT_PREPROBE=off AUTOPILOT_GROK_EFFORT_PROBE=0 AUTOPILOT_RUNNER_HOME_FALLBACK=off \
  AUTOPILOT_INFLIGHT_GUARD=0
mkdir -p "$TEST_TMP/runtime"
export XDG_RUNTIME_DIR="$TEST_TMP/runtime"

DIFF="$TEST_TMP/diff.patch"
cat > "$DIFF" <<'EOF'
diff --git a/foo.sh b/foo.sh
index 1111111..2222222 100644
--- a/foo.sh
+++ b/foo.sh
@@ -1 +1,2 @@
 old line
+new line
EOF

FAKE_BIN="$TEST_TMP/bin"; mkdir -p "$FAKE_BIN"
GROK_LOG="$TEST_TMP/grok-spawns.log"
SR_LOG="$TEST_TMP/systemd-run.log"

cat > "$FAKE_BIN/grok" <<'EOF'
#!/usr/bin/env bash
pf=""; prev=""
for a in "$@"; do case "$prev" in --prompt-file) pf="$a" ;; esac; prev="$a"; done
printf 'grok\n' >> "${FAKE_GROK_SPAWN_LOG:?}"
prompt="$(cat "$pf" 2>/dev/null)"
begin="$(printf '%s\n' "$prompt" | sed -n 's/^\(<<<AUTOPILOT-REVIEW-[0-9a-f]\{32\}>>>\)$/\1/p' | sed -n '1p')"
end="$(printf '%s\n' "$prompt" | sed -n 's/^\(<<<AUTOPILOT-END-[0-9a-f]\{32\}>>>\)$/\1/p' | sed -n '1p')"
printf '%s\nVERDICT: SHIP-AS-IS\nFINDINGS: none\nNO-FINDING-PROOF: checked=fixture diff and acceptance criteria; evidence=the changed slice was traced against the fixture; conclusion=no concrete blocking discrepancy was observed\n%s\n' "$begin" "$end"
exit 0
EOF
chmod +x "$FAKE_BIN/grok"

# Fake systemd-run: record argv, then exec everything after `--` (probe runs `true`).
cat > "$FAKE_BIN/systemd-run" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "${FAKE_SYSTEMD_RUN_LOG:?}"
seen=0
for a in "$@"; do
  if [ "$seen" = 1 ]; then exec_cmd+=("$a"); fi
  [ "$a" = "--" ] && seen=1
done
[ "${#exec_cmd[@]}" -gt 0 ] || exit 2
exec "${exec_cmd[@]}"
EOF
chmod +x "$FAKE_BIN/systemd-run"

run_review() { # $1 tag, $2 cap value
  local tag="$1" cap="$2"
  local out="$TEST_TMP/out-$tag" err="$TEST_TMP/err-$tag"
  : > "$GROK_LOG"; : > "$SR_LOG"
  AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs-$tag" \
  AUTOPILOT_LIVE_DIR="$TEST_TMP/live-$tag" \
  ENGINE_CAPABILITY_DIR="$TEST_TMP/cap-$tag" \
  AUTOPILOT_DISPATCH_MEM_MAX_GB="$cap" \
  FAKE_GROK_SPAWN_LOG="$GROK_LOG" FAKE_SYSTEMD_RUN_LOG="$SR_LOG" \
  PATH="$FAKE_BIN:$PATH" \
  "$SCRIPT" --runner grok --model grok-4.7 --diff-file "$DIFF" --context-window off \
    >"$out" 2>"$err" < /dev/null
  RUN_RC=$?; RUN_OUT="$(cat "$out")"; RUN_ERR="$(cat "$err")"
}
jget() {
  JGET_LINE="$RUN_OUT" JGET_KEY="$1" node -e '
    const s = process.env.JGET_LINE; const k = process.env.JGET_KEY;
    let line = ""; for (const l of s.trim().split("\n")) if (l.startsWith("{")) line = l;
    let v; try { v = JSON.parse(line)[k]; } catch { v = undefined; }
    process.stdout.write(v === undefined || v === null ? "" : String(v));
  ' 2>/dev/null
}

# (a) cap set -> engine runs inside a systemd-run --user --scope group
run_review a 7
assert_eq "0" "$RUN_RC" "(a) capped review exits 0"
assert_eq "reviewed" "$(jget status)" "(a) status reviewed"
SR="$(cat "$SR_LOG")"
assert_contains "$SR" "--user --scope" "(a) launch goes through systemd-run --user --scope"
assert_contains "$SR" "MemoryMax=7G" "(a) MemoryMax=7G from AUTOPILOT_DISPATCH_MEM_MAX_GB"
assert_contains "$SR" "MemorySwapMax=1G" "(a) MemorySwapMax=1G"
assert_contains "$SR" --unit=review- "(a) review-owned unit name"
assert_eq "1" "$(wc -l < "$GROK_LOG" | tr -d ' ')" "(a) grok ran exactly once, inside the scope"

# (b) cap off -> argv unchanged, systemd-run never invoked
run_review b off
assert_eq "0" "$RUN_RC" "(b) uncapped review exits 0"
assert_eq "reviewed" "$(jget status)" "(b) status reviewed"
assert_eq "0" "$(wc -c < "$SR_LOG" | tr -d ' ')" "(b) systemd-run never invoked when cap is off"
assert_eq "1" "$(wc -l < "$GROK_LOG" | tr -d ' ')" "(b) grok ran exactly once, unwrapped"

echo
echo "pass=$PASS fail=$FAIL"
[ "$FAIL" -eq 0 ]
