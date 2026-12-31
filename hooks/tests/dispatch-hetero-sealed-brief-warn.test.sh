#!/usr/bin/env bash
# suite-timeout-secs: 300
# Sealed-sandbox brief with a remote-update instruction (fetch/pull) must warn only
# (Fleet-Task 01MB5T3JKXD0ECQ6XB0R6RP4X1): the warning goes to stderr so the operator
# can fix the brief, the dispatch still runs and commits, and a non-sealed dispatch
# with the same brief does not warn.
# Sealed fixture first: it repins TMPDIR before the test tree allocates TEST_TMP and
# provides the fake bwrap that plays the sealed exam argv on hosts without user
# namespaces.
. "$(dirname "$0")/lib/sealed-fixture.sh"
. "$(dirname "$0")/lib.sh"
export AUTOPILOT_TEST_CN_GATE_OFF=1
pin_fake_build_host
install_cli_sentinels
SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
TEST_WORK="$TEST_TMP/work"; mkdir -p "$TEST_WORK"
export TMPDIR="$TEST_WORK/tmp"; mkdir -p "$TMPDIR"
export HOME="$TEST_WORK/home"; mkdir -p "$HOME/.local/share/opencode" "$HOME/.claude"
export AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_WORK/runs"
export DISPATCH_QUIET=1
export AUTOPILOT_ENDPOINT_PREPROBE=off
export AUTOPILOT_GROK_PROBE=off
export AUTOPILOT_SESSION_MODE_DIR="$TEST_WORK/session-mode"; mkdir -p "$AUTOPILOT_SESSION_MODE_DIR"
export AUTOPILOT_QUALIFIED_FILE="$TEST_WORK/missing-qualified.json"
export AUTOPILOT_PACE_FILE="$TEST_WORK/missing-pace.json"
SBX="$TEST_WORK/repo"; mkdir -p "$SBX"
git -C "$SBX" init -q -b develop
git -C "$SBX" -c user.email=t@t -c user.name=t commit -q --allow-empty -m base
WTPARENT="$TEST_WORK/wts"; mkdir -p "$WTPARENT"

sealed_fixture_install "$TEST_TMP/bin"
__sf_reap_q="$(printf '%q' "$TEST_TMP/bin/sealed-fixture-reap-own-bridge")"
__sf_log_q="$(printf '%q' "$TEST_TMP/bin/.sealed-fixture-bridge-pids")"
cat > "$TEST_TMP/bin/claude" <<STUB
#!/usr/bin/env bash
__sf_reap=$__sf_reap_q
__sf_log=$__sf_log_q
trap '"\$__sf_reap" "\$__sf_log"' EXIT
cat >/dev/null 2>/dev/null || true
if [ "\$1" = "--version" ]; then echo "2.9.9 (test stub)"; exit 0; fi
printf 'edited\n' > answer.txt
printf '%s' '{"type":"result","is_error":false,"result":"ok"}'
STUB
chmod +x "$TEST_TMP/bin/claude"

result_json() { # <file>: print the last status-bearing JSON line
  node -e '
const s = require("fs").readFileSync(process.argv[1], "utf8");
let best = "";
for (const line of s.split("\n")) {
  const t = line.trim();
  if (!t.startsWith("{")) continue;
  try { const o = JSON.parse(t); if (o && typeof o === "object" && "status" in o) best = t; } catch {}
}
process.stdout.write(best);
' "$1"
}
jget() { # <file> <dotted.path>
  node -e 'let v=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8").trim().split("\n").filter(Boolean).pop()||"{}"); for (const k of process.argv[2].split(".")) v = v == null ? v : v[k]; console.log(v === null || v === undefined ? "null" : String(v));' "$1" "$2"
}

WARN_FRAGMENT="brief 含遠端更新指令"

run_sealed() { # <branch> <brief> <stderr-file> -> OUT + RC
  local branch="$1" brief="$2" errf="$3"
  RC=0
  OUT="$(cd "$SBX" && env -u AUTOPILOT_FLEET_TASK \
    AUTOPILOT_ENDPOINT_GLM_LOCAL_URL="http://127.0.0.1:9" \
    ANTHROPIC_BASE_URL="http://127.0.0.1:9" ANTHROPIC_AUTH_TOKEN="fake-sealed-warn-token-$$" \
    PATH="$TEST_TMP/bin:$PATH" \
    "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner local --model GLM-5.3-Flash --endpoint glm_local \
    --pin-reason "test fixture" --prompt-file "$brief" --context-window off --branch "$branch" \
    --worktree-parent "$WTPARENT" 2>"$errf")" || RC=$?
}

# ── sealed fetch brief: warn on stderr, still dispatch and commit ──────────────
FETCH_BRIEF="$TEST_WORK/brief-fetch.txt"
printf 'start by updating\nrun git fetch origin main\nedit answer.txt\n' > "$FETCH_BRIEF"
run_sealed feat/sealed-warn-fetch "$FETCH_BRIEF" "$TEST_WORK/fetch.err"
printf '%s\n' "$OUT" > "$TEST_WORK/fetch.out"
result_json "$TEST_WORK/fetch.out" > "$TEST_WORK/fetch.json"
assert_eq "$RC" "0" "sealed fetch brief: warn-only, dispatch exits 0 (stderr $(tail -c 300 "$TEST_WORK/fetch.err"))"
assert_eq "$(jget "$TEST_WORK/fetch.json" status)" "committed" "sealed fetch brief: dispatch still commits (error $(jget "$TEST_WORK/fetch.json" error))"
assert_contains "$(cat "$TEST_WORK/fetch.err")" "$WARN_FRAGMENT" "sealed fetch brief: stderr warns about the remote-update instruction"
assert_contains "$(cat "$TEST_WORK/fetch.err")" "git fetch origin main" "sealed fetch brief: warning quotes the matched brief line"

# ── sealed pull brief: same warn-only contract ─────────────────────────────────
PULL_BRIEF="$TEST_WORK/brief-pull.txt"
printf 'start by updating\nrun git pull --rebase\nedit answer.txt\n' > "$PULL_BRIEF"
run_sealed feat/sealed-warn-pull "$PULL_BRIEF" "$TEST_WORK/pull.err"
printf '%s\n' "$OUT" > "$TEST_WORK/pull.out"
result_json "$TEST_WORK/pull.out" > "$TEST_WORK/pull.json"
assert_eq "$RC" "0" "sealed pull brief: warn-only, dispatch exits 0 (stderr $(tail -c 300 "$TEST_WORK/pull.err"))"
assert_eq "$(jget "$TEST_WORK/pull.json" status)" "committed" "sealed pull brief: dispatch still commits (error $(jget "$TEST_WORK/pull.json" error))"
assert_contains "$(cat "$TEST_WORK/pull.err")" "$WARN_FRAGMENT" "sealed pull brief: stderr warns about the remote-update instruction"

# ── sealed brief with word-prefix lookalike: "fetch original" must not warn ────
ORIGINAL_BRIEF="$TEST_WORK/brief-original.txt"
printf 'start by reading\nfetch original notes before editing\nedit answer.txt\n' > "$ORIGINAL_BRIEF"
run_sealed feat/sealed-warn-original "$ORIGINAL_BRIEF" "$TEST_WORK/original.err"
printf '%s\n' "$OUT" > "$TEST_WORK/original.out"
result_json "$TEST_WORK/original.out" > "$TEST_WORK/original.json"
assert_eq "$RC" "0" "sealed original lookalike brief: dispatch exits 0 (stderr $(tail -c 300 "$TEST_WORK/original.err"))"
assert_eq "$(jget "$TEST_WORK/original.json" status)" "committed" "sealed original lookalike brief: dispatch commits"
assert_not_contains "$(cat "$TEST_WORK/original.err")" "$WARN_FRAGMENT" "sealed original lookalike brief: 'fetch original' does not warn"

# ── sealed bare "fetch origin" brief (no git prefix): must warn ────────────────
BARE_ORIGIN_BRIEF="$TEST_WORK/brief-bare-origin.txt"
printf 'start by updating\nfetch origin main\nedit answer.txt\n' > "$BARE_ORIGIN_BRIEF"
run_sealed feat/sealed-warn-bare-origin "$BARE_ORIGIN_BRIEF" "$TEST_WORK/bare-origin.err"
printf '%s\n' "$OUT" > "$TEST_WORK/bare-origin.out"
result_json "$TEST_WORK/bare-origin.out" > "$TEST_WORK/bare-origin.json"
assert_eq "$RC" "0" "sealed bare fetch origin brief: warn-only, dispatch exits 0 (stderr $(tail -c 300 "$TEST_WORK/bare-origin.err"))"
assert_eq "$(jget "$TEST_WORK/bare-origin.json" status)" "committed" "sealed bare fetch origin brief: dispatch commits (error $(jget "$TEST_WORK/bare-origin.json" error))"
assert_contains "$(cat "$TEST_WORK/bare-origin.err")" "$WARN_FRAGMENT" "sealed bare fetch origin brief: stderr warns about the remote-update instruction"

# ── sealed quiet brief: no warning ─────────────────────────────────────────────
QUIET_BRIEF="$TEST_WORK/brief-quiet.txt"
printf 'edit answer.txt\n' > "$QUIET_BRIEF"
run_sealed feat/sealed-warn-quiet "$QUIET_BRIEF" "$TEST_WORK/quiet.err"
printf '%s\n' "$OUT" > "$TEST_WORK/quiet.out"
result_json "$TEST_WORK/quiet.out" > "$TEST_WORK/quiet.json"
assert_eq "$RC" "0" "sealed quiet brief: dispatch exits 0 (stderr $(tail -c 300 "$TEST_WORK/quiet.err"))"
assert_eq "$(jget "$TEST_WORK/quiet.json" status)" "committed" "sealed quiet brief: dispatch commits"
assert_not_contains "$(cat "$TEST_WORK/quiet.err")" "$WARN_FRAGMENT" "sealed quiet brief: no remote-update warning"

# ── negative control: non-sealed dispatch with fetch/pull does not warn ────────
RC=0
OUT="$(cd "$SBX" && env -u AUTOPILOT_FLEET_TASK -u REPO_ROOT -u CONSUMING_REPO_ROOT \
  ANTHROPIC_BASE_URL="http://127.0.0.1:9/v1" ANTHROPIC_AUTH_TOKEN="t" \
  PATH="$TEST_TMP/bin:$PATH" \
  "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner cc-shim --model MiniMax-M3 \
  --pin-reason "test fixture" --prompt-file "$FETCH_BRIEF" --context-window off \
  --branch feat/non-sealed-warn-ctl --sandbox off --worktree-parent "$WTPARENT" \
  2>"$TEST_WORK/nonsealed.err")" || RC=$?
printf '%s\n' "$OUT" > "$TEST_WORK/nonsealed.out"
result_json "$TEST_WORK/nonsealed.out" > "$TEST_WORK/nonsealed.json"
assert_eq "$RC" "0" "non-sealed fetch brief: dispatch exits 0 (error $(jget "$TEST_WORK/nonsealed.json" error); stderr $(tail -c 300 "$TEST_WORK/nonsealed.err"))"
assert_eq "$(jget "$TEST_WORK/nonsealed.json" status)" "committed" "non-sealed fetch brief: dispatch commits"
assert_not_contains "$(cat "$TEST_WORK/nonsealed.err")" "$WARN_FRAGMENT" "non-sealed fetch brief: sealed-only warning does not fire"

sealed_fixture_shim_leak_check sealed-brief-warn
sealed_fixture_cleanup
finalize_test
