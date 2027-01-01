# fast-gate: full-only (14-day gate review: over 10s, no red record; runs in post-merge-suite only)
#!/usr/bin/env bash
# Tip verification: the rail re-runs acceptance at the committed tip.
# A worker that claims green on a failing command must not be reported done.
. "$(dirname "$0")/lib.sh"
pin_fake_build_host

install_cli_sentinels
unset AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID AUTOPILOT_MISSION_ROOT_RUN_ID \
  AUTOPILOT_PARENT_RUN_ID AUTOPILOT_RECONCILE_RECEIPT AUTOPILOT_WORKTREE_ROOT_RUN_ID \
  AUTOPILOT_DISPATCH_DEPTH 2>/dev/null || true
unset GIT_CONFIG_COUNT GIT_ALLOW_PROTOCOL
for _git_cfg_i in 0 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
  unset "GIT_CONFIG_KEY_${_git_cfg_i}" "GIT_CONFIG_VALUE_${_git_cfg_i}"
done
unset _git_cfg_i

SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
export DISPATCH_QUIET=1
export AUTOPILOT_GROK_EFFORT_PROBE=0
mkdir -p "$TEST_TMP/engine-capability"
export ENGINE_CAPABILITY_DIR="$TEST_TMP/engine-capability"
EMPTY_SESSION_MODE_DIR="$TEST_TMP/session-mode-empty"
mkdir -p "$EMPTY_SESSION_MODE_DIR"
export AUTOPILOT_SESSION_MODE_DIR="$EMPTY_SESSION_MODE_DIR"
unset AUTOPILOT_TIP_VERIFY_REQUIRE AUTOPILOT_TIP_VERIFY_GRACE_FILE

SBX="$TEST_TMP/repo"
mkdir -p "$SBX"
git -C "$SBX" init -q -b develop
git -C "$SBX" -c user.email=t@t -c user.name=t commit -q --allow-empty -m base

AGY_FIXTURE_HELPER="$TEST_TMP/emit-agy-envelope"
cat > "$AGY_FIXTURE_HELPER" <<'EOF'
#!/usr/bin/env bash
response="${1:-self-report: DONE}"
RESPONSE="$response" node -e '
  process.stdout.write(JSON.stringify({
    conversation_id: "fixture",
    duration_seconds: 1,
    num_turns: 1,
    response: process.env.RESPONSE,
    status: "SUCCESS",
    usage: { cache_read_tokens: 0, input_tokens: 1, output_tokens: 1, thinking_tokens: 0, total_tokens: 2 }
  }));
'
EOF
chmod +x "$AGY_FIXTURE_HELPER"
export AGY_FIXTURE_HELPER

MARKER="$TEST_TMP/stub-ran"
STUB="$TEST_TMP/agy-commit"
cat > "$STUB" <<EOF
#!/usr/bin/env bash
echo ran > "$MARKER"
echo ok > ok.txt
git add ok.txt
git -c user.email=t@t -c user.name=t commit -q -m "test: tip"
"$AGY_FIXTURE_HELPER" "self-report: all green"
exit 0
EOF
chmod +x "$STUB"
make_agy_stub_versioned "$STUB"

PROMPT_PLAIN="$TEST_TMP/prompt-plain.txt"
printf 'edit the tree\n' > "$PROMPT_PLAIN"
PROMPT_ACC="$TEST_TMP/prompt-acc.txt"
cat > "$PROMPT_ACC" <<'EOF'
edit the tree

## Acceptance
`tip_verify.status` is not a command.

```bash
test ! -f ok.txt
```

## Notes
done
EOF
PROMPT_ACC_PASS="$TEST_TMP/prompt-acc-pass.txt"
cat > "$PROMPT_ACC_PASS" <<'EOF'
edit the tree

## Acceptance
```bash
true
```
EOF
PROMPT_PROSE="$TEST_TMP/prompt-prose.txt"
cat > "$PROMPT_PROSE" <<'EOF'
edit the tree

## Acceptance
Run `false`, then `bash scripts/sync-all.sh` and `--check; echo $?`.
EOF
PROMPT_PH="$TEST_TMP/prompt-ph.txt"
cat > "$PROMPT_PH" <<'EOF'
edit the tree

## Acceptance
```bash
bash <f> < /dev/null
```
EOF

last_json() { printf '%s\n' "$1" | grep '^{' | tail -n 1; }
jget() {
  printf '%s' "$1" | node -e '
let s = "";
process.stdin.on("data", (d) => { s += d; });
process.stdin.on("end", () => {
  let o;
  try { o = JSON.parse(s); } catch (e) { process.stdout.write(""); return; }
  let c = o;
  for (const k of process.argv[1].split(".")) {
    if (c === null || c === undefined) { c = ""; break; }
    c = c[k];
  }
  if (c === undefined || c === null) process.stdout.write("");
  else if (typeof c === "object") process.stdout.write(JSON.stringify(c));
  else process.stdout.write(String(c));
});
' "$2"
}

# Finalized manifest compact tip_verify. jget prints "" for both null and a missing key.
assert_manifest_tip() {
  local expect_tip="$1" expect_src="$2" label="$3"
  local id mf runs
  id="$(jget "$J" run_id)"
  [ -n "$id" ] || fail "$label manifest: result has no run_id"
  if [ -n "${AUTOPILOT_DISPATCH_RUNS_DIR:-}" ]; then
    runs="$AUTOPILOT_DISPATCH_RUNS_DIR"
  else
    runs="${TMPDIR:-/tmp}/autopilot-dispatch-runs"
  fi
  mf="$runs/${id}.manifest.json"
  assert_file_exists "$mf" "$label manifest exists"
  node -e '
    const fs = require("fs");
    const m = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    const tip = process.argv[2] === "null" ? null : process.argv[2];
    const src = process.argv[3] === "null" ? null : process.argv[3];
    // target_precommit legitimately carries its own {status,hook,rc,tail}; the check is that tip_verify never copies a command tail.
    const { target_precommit: _tp, ...rest } = m;
    const text = JSON.stringify(rest);
    function die(code, msg) { process.stderr.write(msg + "\n"); process.exit(code); }
    if (!Object.prototype.hasOwnProperty.call(m, "tip_verify")) die(1, "missing tip_verify");
    if (!Object.prototype.hasOwnProperty.call(m, "tip_verify_source")) die(2, "missing tip_verify_source");
    if (m.tip_verify !== tip) die(3, "tip_verify " + JSON.stringify(m.tip_verify));
    if (m.tip_verify_source !== src) die(4, "tip_verify_source " + JSON.stringify(m.tip_verify_source));
    if (m.tip_verify !== null && typeof m.tip_verify !== "string") die(5, "tip_verify is not a string");
    if (m.final_status === null || m.final_status === undefined) die(6, "manifest not finalized");
    if (text.indexOf("\"tail\"") !== -1) die(7, "manifest copied a command tail");
    if (text.indexOf("\"commands\"") !== -1) die(8, "manifest copied commands");
  ' "$mf" "$expect_tip" "$expect_src" || fail "$label manifest tip_verify"
}

# run_case <branch> [extra args...] — prompt is $CASE_PROMPT (default plain).
run_case() {
  local br="$1"; shift
  local prompt="${CASE_PROMPT:-$PROMPT_PLAIN}"
  EXIT=0
  OUT="$(cd "$SBX" && "$SCRIPT" --branch "$br" --prompt-file "$prompt" --agy-bin "$STUB" --runner agy --pin-reason "test fixture" "$@" 2>&1)" || EXIT=$?
  J="$(last_json "$OUT")"
}

# The full header comment now lives in references/dispatch-hetero-header.md (the
# script's line-2 comment only points at it); the acceptance-guidance sentence is
# documented there, so read it from the doc instead of the trimmed script header.
HELP="$(cat "$REPO_ROOT/references/dispatch-hetero-header.md" 2>/dev/null)"
assert_contains "$HELP" "put acceptance commands in a fenced block under ## Acceptance" "help says to put acceptance commands in a fenced block under ## Acceptance"
# The script header itself must still point readers at the guidance document.
assert_contains "$(head -2 "$SCRIPT")" "references/dispatch-hetero-header.md" "script header references the guidance document"

# --- no source, grace list non-empty: committed, tip_verify no_source, stderr names this sandbox ---
SBX_NAME="$(node -e 'const m=require(process.argv[1]); process.stdout.write(m.repoName(process.argv[2] || "", process.argv[3] || ""))' \
  "$REPO_ROOT/scripts/lib/tip-verify-repo-default.js" \
  "$(git -C "$SBX" remote get-url origin 2>/dev/null || true)" \
  "$(git -C "$SBX" rev-parse --show-toplevel)")"
assert_eq "$SBX_NAME" "repo" "sandbox repo name is the toplevel basename"
NOSRC_LINE="dispatch-hetero: tip verify: ${SBX_NAME} has no default test command; add a fenced bash block under ## Test Command in .claude/quality-gate-config.md (or a fenced block under ## Acceptance in the brief); the tip is not re-verified"
rm -f "$MARKER"
run_case tv-none
assert_eq "$EXIT" "0" "no source exits 0"
assert_eq "$(jget "$J" status)" "committed" "no source status committed"
assert_eq "$(jget "$J" tip_verify)" "no_source" "no source tip_verify no_source"
assert_manifest_tip no_source null "no source"
assert_eq "$(printf '%s\n' "$OUT" | grep -F -c "$NOSRC_LINE")" "1" "no source prints the stderr line once"
assert_file_exists "$MARKER" "no source: runner stub ran"

# --- AUTOPILOT_TIP_VERIFY_REQUIRE=1 restores the old refusal ---
rm -f "$MARKER"
AUTOPILOT_TIP_VERIFY_REQUIRE=1 run_case tv-require
assert_eq "$EXIT" "2" "require=1 exits 2"
assert_eq "$(jget "$J" status)" "precondition_failed" "require=1 is precondition_failed"
assert_contains "$OUT" "--verify-cmd" "require=1 names --verify-cmd"
assert_contains "$OUT" "## Acceptance" "require=1 names ## Acceptance"
assert_contains "$OUT" "## Test Command" "require=1 names ## Test Command"
assert_contains "$OUT" '```bash' "require=1 shows a paste-ready bash block"
assert_contains "$OUT" 'bash <path/to/the/test/you/changed>' "require=1 shows a paste-ready acceptance command with a placeholder"
assert_eq "$(printf '%s\n' "$OUT" | grep -F -c -- "--no-verify-tip")" "0" "require=1 does not teach --no-verify-tip"
assert_eq "$(printf '%s\n' "$OUT" | grep -F -c "$NOSRC_LINE")" "0" "require=1 does not print the no_source line"
assert_file_absent "$MARKER" "require=1: runner stub never ran"

# --- empty grace list refuses with the same die_precondition text ---
EMPTY_GRACE="$TEST_TMP/grace-empty.json"
printf '%s\n' '{"repos":[]}' > "$EMPTY_GRACE"
rm -f "$MARKER"
AUTOPILOT_TIP_VERIFY_GRACE_FILE="$EMPTY_GRACE" run_case tv-grace-empty
assert_eq "$EXIT" "2" "empty grace exits 2"
assert_eq "$(jget "$J" status)" "precondition_failed" "empty grace is precondition_failed"
assert_contains "$OUT" "--verify-cmd" "empty grace names --verify-cmd"
assert_contains "$OUT" "## Acceptance" "empty grace names ## Acceptance"
assert_contains "$OUT" "## Test Command" "empty grace names ## Test Command"
assert_contains "$OUT" '```bash' "empty grace shows a paste-ready bash block"
assert_contains "$OUT" 'bash <path/to/the/test/you/changed>' "empty grace shows a paste-ready acceptance command with a placeholder"
assert_eq "$(printf '%s\n' "$OUT" | grep -F -c -- "--no-verify-tip")" "0" "empty grace does not teach --no-verify-tip"
assert_eq "$(printf '%s\n' "$OUT" | grep -F -c "$NOSRC_LINE")" "0" "empty grace does not print the no_source line"
assert_file_absent "$MARKER" "empty grace: runner stub never ran"

# --- prose with inline code only: not a brief source ---
rm -f "$MARKER"
CASE_PROMPT="$PROMPT_PROSE"
run_case tv-prose
CASE_PROMPT="$PROMPT_PLAIN"
assert_eq "$EXIT" "0" "prose inline acceptance exits 0"
assert_eq "$(jget "$J" status)" "committed" "prose inline acceptance is committed"
assert_eq "$(jget "$J" tip_verify)" "no_source" "prose inline is not a brief source"
assert_neq "$(jget "$J" tip_verify.source)" "brief" "prose inline is not source brief"
assert_file_exists "$MARKER" "prose inline: runner stub ran"

# --- flag true: success, tip_verify pass, commit is the branch tip ---
run_case tv-true --verify-cmd true
assert_eq "$EXIT" "0" "true exits 0"
assert_eq "$(jget "$J" status)" "committed" "true status committed (success)"
assert_eq "$(jget "$J" tip_verify.status)" "pass" "true tip_verify.status pass"
TIP="$(git -C "$SBX" rev-parse refs/heads/tv-true)"
assert_eq "$(jget "$J" commit)" "$TIP" "true commit is the branch tip"
assert_eq "$(jget "$J" tip_verify.commit)" "$TIP" "true tip_verify.commit is the branch tip"
assert_eq "$(jget "$J" tip_verify.source)" "flag" "true source flag"
assert_file_exists "$MARKER" "true: runner stub ran"

# --- tip red, base green: verify_failed, non-zero exit, rc 1 ---
# (was --verify-cmd false: base-red commands now classify as verify_inconclusive, so the
# "really red" case names a failure the base does not have — ok.txt exists only on the tip.)
run_case tv-false --verify-cmd 'test ! -f ok.txt'
assert_neq "$EXIT" "0" "false exits non-zero"
assert_eq "$EXIT" "3" "false exits 3"
assert_eq "$(jget "$J" status)" "verify_failed" "false status verify_failed"
assert_eq "$(jget "$J" tip_verify.status)" "fail" "false tip_verify.status fail"
assert_eq "$(jget "$J" tip_verify.commands.0.rc)" "1" "false records rc 1"
FALSE_TIP="$(git -C "$SBX" rev-parse refs/heads/tv-false)"
assert_eq "$(jget "$J" tip_verify.commit)" "$FALSE_TIP" "false commit stays on the branch"

# --- hydrogen: worker commits and claims green; brief command is red on the tip, green on the base ---
CASE_PROMPT="$PROMPT_ACC"
run_case tv-hydrogen
CASE_PROMPT="$PROMPT_PLAIN"
assert_neq "$EXIT" "0" "hydrogen exits non-zero"
assert_eq "$EXIT" "3" "hydrogen exits 3"
assert_eq "$(jget "$J" status)" "verify_failed" "hydrogen status verify_failed"
assert_eq "$(jget "$J" tip_verify.source)" "brief" "hydrogen source brief"
assert_eq "$(jget "$J" tip_verify.commands.0.cmd)" "test ! -f ok.txt" "hydrogen command text"
assert_eq "$(jget "$J" tip_verify.commands.0.rc)" "1" "hydrogen records rc 1"
assert_eq "$(jget "$J" tip_verify.commands.1.cmd)" "" "non-command span is not a command"
assert_manifest_tip fail brief "hydrogen"

# --- brief Acceptance pass: committed, manifest tip_verify pass / source brief ---
CASE_PROMPT="$PROMPT_ACC_PASS"
run_case tv-brief-pass
CASE_PROMPT="$PROMPT_PLAIN"
assert_eq "$EXIT" "0" "brief pass exits 0"
assert_eq "$(jget "$J" status)" "committed" "brief pass status committed"
assert_eq "$(jget "$J" tip_verify.status)" "pass" "brief pass tip_verify.status pass"
assert_eq "$(jget "$J" tip_verify.source)" "brief" "brief pass source brief"
assert_manifest_tip pass brief "brief pass"

# --- this repo's real ## Test Command shape: prose + numbered inline code is not a command ---
rm -f "$MARKER"
mkdir -p "$SBX/.claude"
cat > "$SBX/.claude/quality-gate-config.md" <<'EOF'
## Test Command

Test step: select first, then run (from the repository root).

1. Run `node scripts/affected-suites.js --base <target-branch> --head HEAD --json`.
2. `mode: "selective"`: run every path in `suites` (it already includes `always_run`) and every path in `extra_runners`, and nothing else is required. `mode: "full"`: run `bash hooks/tests/run.sh` (the whole suite) plus every `extra_runners` entry, because run.sh does not run those.
3. An empty `suites` list is a pass only when every changed file is prose (selective, no `full_reasons`). An empty list from a non-prose change, or any `full` mode, is never a pass.
4. Release preflight is always the whole suite (`bash hooks/tests/run.sh` plus `extra_runners`), whatever the selector says.

`bash hooks/tests/run.sh` runs the L1 unit suite (`node --test hooks/*.test.js`) plus all L2 integration tests under `hooks/tests/*.test.sh`.
EOF
run_case tv-repo-prose
assert_eq "$EXIT" "0" "real-shape repo prose exits 0"
assert_eq "$(jget "$J" status)" "committed" "real-shape repo prose is committed"
assert_eq "$(jget "$J" tip_verify)" "no_source" "real-shape repo prose is no_source"
assert_neq "$(jget "$J" status)" "verify_failed" "real-shape repo prose is not verify_failed"
assert_neq "$(jget "$J" tip_verify.source)" "repo_config" "real-shape repo prose is not repo_config"
assert_file_exists "$MARKER" "real-shape repo prose: runner stub ran"

# --- repo config Test Command, no flag, no Acceptance ---
mkdir -p "$SBX/.claude"
cat > "$SBX/.claude/quality-gate-config.md" <<'EOF'
# repo default
## Test Command
# not this
Test step: select first, then run (from the repository root).
```bash
true
```

## Later
false
EOF
run_case tv-repo
assert_eq "$EXIT" "0" "repo_config exits 0"
assert_eq "$(jget "$J" status)" "committed" "repo_config status committed"
assert_eq "$(jget "$J" tip_verify.status)" "pass" "repo_config pass"
assert_eq "$(jget "$J" tip_verify.source)" "repo_config" "repo_config source"

# --- whole line that is one inline span is a repo_config command ---
cat > "$SBX/.claude/quality-gate-config.md" <<'EOF'
## Test Command

`true`
EOF
run_case tv-repo-inline
assert_eq "$EXIT" "0" "whole-line inline repo_config exits 0"
assert_eq "$(jget "$J" tip_verify.source)" "repo_config" "whole-line inline source repo_config"
assert_eq "$(jget "$J" tip_verify.status)" "pass" "whole-line inline repo_config pass"

# --- fenced <f> is a precondition before the runner, even when repo_config would pass ---
rm -f "$MARKER"
CASE_PROMPT="$PROMPT_PH"
run_case tv-ph
CASE_PROMPT="$PROMPT_PLAIN"
assert_eq "$EXIT" "2" "placeholder fence exits 2"
assert_eq "$(jget "$J" status)" "precondition_failed" "placeholder fence is precondition_failed"
assert_contains "$OUT" "<f>" "placeholder fence names the line"
assert_contains "$OUT" "bash <f> < /dev/null" "placeholder fence quotes the line"
assert_file_absent "$MARKER" "placeholder fence: runner stub never ran"

# --- explicit skip with a reason ---
run_case tv-skip --no-verify-tip --no-verify-reason "test stub scores its own output"
assert_eq "$EXIT" "0" "skip exits 0"
assert_eq "$(jget "$J" status)" "committed" "skip status committed"
assert_eq "$(jget "$J" tip_verify)" "skipped_by_flag" "skip records skipped_by_flag"
assert_manifest_tip skipped_by_flag null "skip"

# --- refusal example executed verbatim must fail (placeholder not replaced) ---
# The repo-config sections above leave a ## Test Command source in the sandbox;
# the refusal needs a run with no acceptance source at all.
rm -f "$SBX/.claude/quality-gate-config.md"
rm -f "$MARKER"
AUTOPILOT_TIP_VERIFY_REQUIRE=1 run_case tv-refuse-example
# die_precondition emits the message inside one JSON line (newlines escaped),
# so extract the example by substring, not by anchored whole line.
VERBATIM_EXAMPLE="$(printf '%s\n' "$OUT" | grep -o 'bash <path/to/the/test/you/changed>' | head -1)"
assert_eq "$VERBATIM_EXAMPLE" "bash <path/to/the/test/you/changed>" "refusal message carries the placeholder example"
if bash -c "$VERBATIM_EXAMPLE" >/dev/null 2>&1; then
  fail "refusal example pasted verbatim runs green (placeholder must fail until replaced)"
else
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
fi
assert_file_absent "$MARKER" "refusal example case: runner stub never ran"

# --- manifest tip_verify_reason lookup: echoes __absent__ when the key is missing ---
manifest_reason() {
  local id runs
  id="$(jget "$J" run_id)"
  [ -n "$id" ] || { echo "__absent__"; return; }
  runs="${AUTOPILOT_DISPATCH_RUNS_DIR:-${TMPDIR:-/tmp}/autopilot-dispatch-runs}"
  node -e 'const m=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const v=m.tip_verify_reason;process.stdout.write(v===undefined?"__absent__":String(v))' "$runs/${id}.manifest.json" 2>/dev/null || echo "__absent__"
}

# --- --no-verify-tip without a reason passes and records not_given ---
rm -f "$MARKER"
run_case tv-nvr-missing --no-verify-tip
assert_eq "$EXIT" "0" "no reason exits 0"
assert_eq "$(jget "$J" status)" "committed" "no reason status committed"
assert_eq "$(jget "$J" tip_verify)" "skipped_by_flag" "no reason records skipped_by_flag"
assert_eq "$(jget "$J" tip_verify_reason)" "not_given" "no reason records not_given in the result JSON"
assert_eq "$(manifest_reason)" "not_given" "no reason records not_given in the manifest"
assert_contains "$OUT" "tip_verify_reason=not_given" "no reason prints the recorded-reason note"
assert_file_exists "$MARKER" "no reason: runner stub ran"

# --- a whitespace-only reason is blank and refuses too ---
rm -f "$MARKER"
run_case tv-nvr-blank --no-verify-tip --no-verify-reason "   "
assert_eq "$EXIT" "2" "blank reason exits 2"
assert_eq "$(jget "$J" status)" "precondition_failed" "blank reason is precondition_failed"
assert_file_absent "$MARKER" "blank reason: runner stub never ran"

# --- the reason without the flag refuses: it only records a skip ---
rm -f "$MARKER"
run_case tv-nvr-orphan --no-verify-reason "why not"
assert_eq "$EXIT" "2" "reason without the flag exits 2"
assert_eq "$(jget "$J" status)" "precondition_failed" "reason without the flag is precondition_failed"
assert_file_absent "$MARKER" "reason without the flag: runner stub never ran"

# --- a reason with quotes, a backslash and a newline round-trips verbatim ---
NVR_REASON=$'exam "scores" its own output \\ path\ntip already checked'
rm -f "$MARKER"
run_case tv-nvr-ok --no-verify-tip --no-verify-reason "$NVR_REASON"
assert_eq "$EXIT" "0" "reason skip exits 0"
assert_eq "$(jget "$J" status)" "committed" "reason skip status committed"
assert_eq "$(jget "$J" tip_verify)" "skipped_by_flag" "reason skip keeps tip_verify skipped_by_flag"
assert_eq "$(jget "$J" tip_verify_reason)" "$NVR_REASON" "result JSON carries the reason verbatim"
assert_eq "$(manifest_reason)" "$NVR_REASON" "manifest carries the reason verbatim"
assert_file_exists "$MARKER" "reason skip: runner stub ran"

# --- runs that do not skip carry no tip_verify_reason ---
run_case tv-nvr-nonskip --verify-cmd true
assert_eq "$(jget "$J" tip_verify.status)" "pass" "non-skip case passes"
assert_eq "$(jget "$J" tip_verify_reason)" "" "non-skip result JSON has no tip_verify_reason"
assert_eq "$(manifest_reason)" "__absent__" "non-skip manifest has no tip_verify_reason"

# --- timeout ---
START="$(date +%s)"
run_case tv-timeout --verify-cmd 'sleep 5' --verify-timeout 1
ELAPSED=$(( $(date +%s) - START ))
assert_eq "$EXIT" "0" "timeout exits 0 (verify_timeout is environment, 01M9K9EM79)"
assert_eq "$(jget "$J" status)" "verify_timeout" "timeout dispatch status verify_timeout"
assert_eq "$(jget "$J" tip_verify.status)" "timeout" "timeout tip_verify.status timeout"
assert_manifest_tip timeout flag "timeout"
[ "$ELAPSED" -lt 30 ] || fail "timeout case took ${ELAPSED}s (timeout did not fire)"
[ "$ELAPSED" -lt 30 ] && __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))

# --- untracked and modified files left by verify are not a failure (test caches) ---
run_case tv-cache --verify-cmd 'echo more >> ok.txt; echo cache > tip-cache.tmp'
assert_eq "$EXIT" "0" "cache file exits 0"
assert_eq "$(jget "$J" status)" "committed" "untracked and modified files left by verify are not a failure"
assert_eq "$(jget "$J" tip_verify.status)" "pass" "cache file tip_verify pass"

# --- a verify command that commits moves the tip and must not be reported committed ---
git -C "$SBX" config user.email t@t
git -C "$SBX" config user.name t
git -C "$SBX" config commit.gpgsign false
MOVE_CMD='git commit --allow-empty -m x'
run_case tv-move --verify-cmd "$MOVE_CMD"
assert_eq "$EXIT" "3" "commit --allow-empty during verify exits 3"
assert_eq "$(jget "$J" status)" "verify_failed" "commit --allow-empty during verify is verify_failed"
assert_eq "$(jget "$J" tip_verify.status)" "fail" "moved tip is tip_verify fail"
assert_eq "$(jget "$J" tip_verify.commands.0.rc)" "1" "moved tip records rc 1"
assert_contains "$(jget "$J" tip_verify.commands.0.cmd)" "git commit --allow-empty -m x" "moved tip names the command"
MOVE_OLD="$(jget "$J" tip_verify.commit)"
MOVE_NEW="$(git -C "$SBX" rev-parse refs/heads/tv-move)"
assert_neq "$MOVE_OLD" "$MOVE_NEW" "moved tip: branch ref left the committed sha"
MOVE_TAIL="$(jget "$J" tip_verify.commands.0.tail)"
assert_contains "$MOVE_TAIL" "expected=$MOVE_OLD" "moved tip tail names the expected sha"
assert_contains "$MOVE_TAIL" "head=$MOVE_NEW" "moved tip tail names the new HEAD sha"
assert_contains "$MOVE_TAIL" "branch=$MOVE_NEW" "moved tip tail names the new branch sha"
assert_contains "$MOVE_TAIL" "git commit --allow-empty -m x" "moved tip tail names the command"
assert_eq "$(jget "$J" commit)" "$MOVE_OLD" "reported commit stays the pre-verify sha"

# --- ~3 MiB of stdout on a zero exit is a pass (default 1 MiB maxBuffer would ENOBUFS) ---
run_case tv-big --verify-cmd 'node -e "process.stdout.write((\"x\".repeat(80)+String.fromCharCode(10)).repeat(40000))"'
assert_eq "$EXIT" "0" "~3 MiB verify stdout exits 0"
assert_eq "$(jget "$J" status)" "committed" "~3 MiB verify stdout is committed"
assert_eq "$(jget "$J" tip_verify.status)" "pass" "~3 MiB verify stdout tip_verify pass"
assert_eq "$(jget "$J" tip_verify.commands.0.rc)" "0" "~3 MiB verify stdout records rc 0"

# --- this repo's real quality-gate-config.md: fenced default, source repo_config ---
rm -f "$SBX/.claude/quality-gate-config.md"
ln -s "$REPO_ROOT/.claude/quality-gate-config.md" "$SBX/.claude/quality-gate-config.md"
CASE_PROMPT="$PROMPT_PLAIN"
run_case tv-real-repo-config
assert_eq "$(jget "$J" tip_verify.source)" "repo_config" "real quality-gate-config source repo_config"
assert_eq "$(jget "$J" tip_verify.commands.0.cmd)" "node scripts/affected-suites.js --base develop --fast --jobs 2 --run" "real quality-gate-config command"
assert_eq "$(jget "$J" tip_verify.commands.1.cmd)" "" "real quality-gate-config is one command"

# --- negative control: ignore a failing rc → the base-green/tip-red case goes wrongly green ---
FARM="$TEST_TMP/farm-tip"
rm -rf "$FARM"
mkdir -p "$FARM"
for e in "$REPO_ROOT"/* "$REPO_ROOT"/.[!.]*; do
  [ -e "$e" ] || continue
  [ "$(basename "$e")" = .git ] && continue
  ln -s "$e" "$FARM/$(basename "$e")"
done
real="$(readlink -f "$FARM/scripts")"
rm "$FARM/scripts"
mkdir "$FARM/scripts"
for e in "$real"/* "$real"/.[!.]*; do
  [ -e "$e" ] || continue
  ln -s "$e" "$FARM/scripts/$(basename "$e")"
done
rm "$FARM/scripts/dispatch-hetero.sh"
sed_mutant "$SCRIPT" "$FARM/scripts/dispatch-hetero.sh" \
  's/if \[ "\$tip_verify_rc" -ne 0 \]; then/if false; then/' \
  || fail "negative control: sed did not change the gate"
chmod +x "$FARM/scripts/dispatch-hetero.sh"
BROKEN="$FARM/scripts/dispatch-hetero.sh"
grep -q 'if false; then' "$BROKEN" || fail "negative control: broken rail missing if false"
grep -q 'if \[ "\$tip_verify_rc" -ne 0 \]; then' "$SCRIPT" \
  || fail "negative control: original gate was modified"
SAVED_SCRIPT="$SCRIPT"
SCRIPT="$BROKEN"
run_case tv-neg --verify-cmd 'test ! -f ok.txt'
SCRIPT="$SAVED_SCRIPT"
if [ "$(jget "$J" status)" = "verify_failed" ]; then
  fail "negative control: base-green tip-red case stayed verify_failed (assertion did not go red)"
else
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
fi
assert_eq "$(jget "$J" status)" "committed" "negative control: ignoring rc reports committed"
assert_eq "$EXIT" "0" "negative control: ignoring rc exits 0"
assert_eq "$(jget "$J" tip_verify.status)" "fail" "negative control: command rc still recorded as fail"

# --- negative control: remove the tip re-check → the empty commit is wrongly committed ---
rm -f "$FARM/scripts/dispatch-hetero.sh"
sed_mutant "$SCRIPT" "$FARM/scripts/dispatch-hetero.sh" \
  's/if (headNow !== commit || branchNow !== commit)/if (false)/' \
  || fail "negative control: sed did not remove the tip gate"
chmod +x "$FARM/scripts/dispatch-hetero.sh"
BROKEN="$FARM/scripts/dispatch-hetero.sh"
grep -q 'if (false)' "$BROKEN" || fail "negative control: broken rail missing if (false)"
grep -q 'if (headNow !== commit || branchNow !== commit)' "$SCRIPT" \
  || fail "negative control: original tip gate was modified"
SCRIPT="$BROKEN"
run_case tv-neg-move --verify-cmd "$MOVE_CMD"
SCRIPT="$SAVED_SCRIPT"
if [ "$(jget "$J" status)" = "verify_failed" ]; then
  fail "negative control: empty commit stayed verify_failed (tip gate assertion did not go red)"
else
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
fi
assert_eq "$(jget "$J" status)" "committed" "negative control: without the tip gate an empty commit is committed"
assert_eq "$EXIT" "0" "negative control: without the tip gate an empty commit exits 0"

# --- negative control (paste): no-source refuses unconditionally → the no_source case goes red ---
rm -f "$FARM/scripts/dispatch-hetero.sh"
rm -f "$SBX/.claude/quality-gate-config.md"
sed_mutant "$SAVED_SCRIPT" "$FARM/scripts/dispatch-hetero.sh" \
  's/if \[ "\${AUTOPILOT_TIP_VERIFY_REQUIRE:-}" = "1" \]; then/if true; then/' \
  || fail "negative control: sed did not force the no-source refusal"
chmod +x "$FARM/scripts/dispatch-hetero.sh"
BROKEN="$FARM/scripts/dispatch-hetero.sh"
grep -q 'if true; then' "$BROKEN" || fail "negative control: broken rail missing if true"
grep -q 'if \[ "${AUTOPILOT_TIP_VERIFY_REQUIRE:-}" = "1" \]; then' "$SAVED_SCRIPT" \
  || fail "negative control: original require check was modified"
SCRIPT="$BROKEN"
rm -f "$MARKER"
CASE_PROMPT="$PROMPT_PLAIN"
run_case tv-neg-nosource
SCRIPT="$SAVED_SCRIPT"
if [ "$(jget "$J" status)" = "committed" ] && [ "$(jget "$J" tip_verify)" = "no_source" ]; then
  fail "negative control: no source stayed no_source (assertion did not go red)"
else
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
fi
assert_eq "$(jget "$J" status)" "precondition_failed" "negative control: unconditional refuse is precondition_failed"
assert_eq "$EXIT" "2" "negative control: unconditional refuse exits 2"
assert_file_absent "$MARKER" "negative control: unconditional refuse never runs the stub"

# --- negative control (paste): empty grace list takes no_source → the empty-grace case goes red ---
rm -f "$FARM/scripts/dispatch-hetero.sh"
rm -f "$SBX/.claude/quality-gate-config.md"
sed_mutant "$SAVED_SCRIPT" "$FARM/scripts/dispatch-hetero.sh" \
  's/tip_verify_refuse # empty-grace-refuse/tip_verify_no_source; return 0 # empty-grace-refuse/' \
  || fail "negative control: sed did not make the empty list take no_source"
chmod +x "$FARM/scripts/dispatch-hetero.sh"
BROKEN="$FARM/scripts/dispatch-hetero.sh"
grep -q 'tip_verify_no_source; return 0 # empty-grace-refuse' "$BROKEN" \
  || fail "negative control: broken rail missing the no_source return"
grep -q 'tip_verify_refuse # empty-grace-refuse' "$SAVED_SCRIPT" \
  || fail "negative control: original empty-grace refuse was modified"
SCRIPT="$BROKEN"
rm -f "$MARKER"
CASE_PROMPT="$PROMPT_PLAIN"
AUTOPILOT_TIP_VERIFY_GRACE_FILE="$EMPTY_GRACE" run_case tv-neg-empty-grace
SCRIPT="$SAVED_SCRIPT"
if [ "$(jget "$J" status)" = "precondition_failed" ]; then
  fail "negative control: empty grace stayed refused (assertion did not go red)"
else
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
fi
assert_eq "$(jget "$J" status)" "committed" "negative control: empty list taking no_source is committed"
assert_eq "$(jget "$J" tip_verify)" "no_source" "negative control: empty list taking no_source records no_source"
assert_eq "$EXIT" "0" "negative control: empty list taking no_source exits 0"
assert_file_exists "$MARKER" "negative control: empty list taking no_source runs the stub"
grep -q 'tip_verify_refuse # empty-grace-refuse' "$SAVED_SCRIPT" \
  || fail "negative control: original empty-grace refuse was not restored"

# --- a failing name printed before a long tail is still in tip_verify tail ---
run_case tv-fail-name --verify-cmd 'node -e "if (!require(\"fs\").existsSync(\"ok.txt\")) process.exit(0); process.stdout.write(\"FAIL: my_broken_test\\n\"); for (let i = 0; i < 60; i++) process.stdout.write(\"noise \" + i + \"\\n\"); process.exit(1)"'
assert_eq "$EXIT" "3" "buried failing name exits 3"
assert_eq "$(jget "$J" tip_verify.status)" "fail" "buried failing name is tip_verify fail"
FAIL_TAIL="$(jget "$J" tip_verify.commands.0.tail)"
assert_contains "$FAIL_TAIL" "failing lines:" "buried failing name prepends failing lines"
assert_contains "$FAIL_TAIL" "my_broken_test" "buried failing name is in the tail"
run_case tv-pass-fail-word --verify-cmd 'printf "FAIL: my_broken_test\n"; exit 0'
PASS_TAIL="$(jget "$J" tip_verify.commands.0.tail)"
assert_eq "$EXIT" "0" "passing command that prints FAIL exits 0"
assert_eq "$PASS_TAIL" "FAIL: my_broken_test" "passing command tail stays the raw last lines"

# Baseline comparison: a red that already fails on DIFF_BASE_SHA is not a new failure.
# The verify command reads ok.txt, which the stub commits only on the tip.
BASE_SHA_SBX="$(git -C "$SBX" rev-parse HEAD)"
manifest_baseline() {
  local id runs mf
  id="$(jget "$J" run_id)"
  [ -n "$id" ] || fail "baseline manifest: result has no run_id"
  if [ -n "${AUTOPILOT_DISPATCH_RUNS_DIR:-}" ]; then
    runs="$AUTOPILOT_DISPATCH_RUNS_DIR"
  else
    runs="${TMPDIR:-/tmp}/autopilot-dispatch-runs"
  fi
  mf="$runs/${id}.manifest.json"
  node -e '
    const fs = require("fs");
    const m = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    const b = m.tip_verify_baseline;
    process.stdout.write(b === undefined || b === null ? "null" : JSON.stringify(b));
  ' "$mf"
}

run_case tv-base-same --verify-cmd 'printf "FAIL: shared_red\n"; exit 1'
assert_eq "$EXIT" "0" "same red on base and tip exits 0"
assert_neq "$(jget "$J" status)" "verify_failed" "same red is not verify_failed"
assert_eq "$(jget "$J" status)" "committed" "same red status committed"
assert_eq "$(jget "$J" tip_verify.status)" "pass" "same red tip_verify.status pass"
assert_eq "$(jget "$J" tip_verify.commands.0.rc)" "1" "same red keeps the real rc"
assert_eq "$(jget "$J" tip_verify.commands.0.baseline.base)" "$BASE_SHA_SBX" "same red records the base sha"
assert_eq "$(jget "$J" tip_verify.commands.0.baseline.base_rc)" "1" "same red base rc matches"
assert_eq "$(jget "$J" tip_verify.commands.0.baseline.tip_reds)" '["shared_red"]' "same red tip set"
assert_eq "$(jget "$J" tip_verify.commands.0.baseline.base_reds)" '["shared_red"]' "same red base set"
assert_eq "$(jget "$J" tip_verify.commands.0.baseline.new_reds)" "[]" "same red new_reds empty"
assert_eq "$(jget "$J" tip_verify.commands.0.baseline.accepted)" "true" "same red accepted"
SAME_MF="$(manifest_baseline)"
assert_contains "$SAME_MF" '"accepted":true' "same red manifest records accepted"
assert_contains "$SAME_MF" '"new_reds":[]' "same red manifest new_reds empty"
assert_contains "$SAME_MF" 'shared_red' "same red manifest records both sets"

# Baseline root normalisation: node --test prints names rooted at each run's own worktree,
# so the same red would differ by root. Each side strips only its own run root.
# Standalone: run the file preamble through run_case + the FARM setup near line 394 + this block.
ROOT_SAME_CMD='printf "FAIL: $PWD/scripts/qualification-case-broker.test.js\n"; exit 1'
run_case tv-base-root-same --verify-cmd "$ROOT_SAME_CMD"
assert_eq "$EXIT" "0" "same red with different run roots exits 0"
assert_eq "$(jget "$J" status)" "committed" "same red with different run roots committed"
assert_eq "$(jget "$J" tip_verify.commands.0.baseline.accepted)" "true" "root-normalised red accepted"
assert_eq "$(jget "$J" tip_verify.commands.0.baseline.tip_reds)" '["scripts/qualification-case-broker.test.js"]' "tip_reds records repo-relative name"
assert_eq "$(jget "$J" tip_verify.commands.0.baseline.base_reds)" '["scripts/qualification-case-broker.test.js"]' "base_reds records repo-relative name"
assert_eq "$(jget "$J" tip_verify.commands.0.baseline.new_reds)" "[]" "root-normalised new_reds empty"

# ANSI-coloured absolute red paths: the colour code ends in `m` right before the
# root, so the root only matches after colour codes are stripped.
ROOT_ANSI_CMD='printf "FAIL: \033[31m$PWD/scripts/qualification-case-broker.test.js\033[0m\n"; exit 1'
run_case tv-base-root-ansi --verify-cmd "$ROOT_ANSI_CMD"
assert_eq "$EXIT" "0" "ANSI-coloured red with different run roots exits 0"
assert_eq "$(jget "$J" status)" "committed" "ANSI-coloured red with different run roots committed"
assert_eq "$(jget "$J" tip_verify.commands.0.baseline.accepted)" "true" "ANSI-coloured root-normalised red accepted"
assert_eq "$(jget "$J" tip_verify.commands.0.baseline.new_reds)" "[]" "ANSI-coloured root-normalised new_reds empty"

ROOT_EXTRA_CMD='printf "FAIL: $PWD/scripts/qualification-case-broker.test.js\n"; if test -f ok.txt; then printf "FAIL: $PWD/scripts/extra-red.test.js\n"; fi; exit 1'
run_case tv-base-root-extra --verify-cmd "$ROOT_EXTRA_CMD"
assert_eq "$EXIT" "3" "extra red with different run roots exits 3"
assert_eq "$(jget "$J" status)" "verify_failed" "extra red with different run roots verify_failed"
assert_eq "$(jget "$J" tip_verify.commands.0.baseline.accepted)" "false" "extra root-normalised red not accepted"
assert_eq "$(jget "$J" tip_verify.commands.0.baseline.new_reds)" '["scripts/extra-red.test.js"]' "new_reds names only the extra red as a relative path"

# Negative control: drop the root-stripping step and the first root case goes red.
rm -f "$FARM/scripts/dispatch-hetero.sh"
sed_mutant "$SCRIPT" "$FARM/scripts/dispatch-hetero.sh" \
  's/^function stripRunRoot(text, root) {/function stripRunRoot(text, root) { return String(text);/' \
  || fail "root mutant: sed did not change the helper"
chmod +x "$FARM/scripts/dispatch-hetero.sh"
SAVED_SCRIPT_ROOT="$SCRIPT"; SCRIPT="$FARM/scripts/dispatch-hetero.sh"
run_case tv-base-root-neg --verify-cmd "$ROOT_SAME_CMD"
SCRIPT="$SAVED_SCRIPT_ROOT"
if [ "$(jget "$J" tip_verify.commands.0.baseline.accepted)" = "true" ]; then
  fail "root negative control: unnormalised roots still accepted (assertion did not go red)"
fi
assert_eq "$(jget "$J" tip_verify.commands.0.baseline.accepted)" "false" "root negative control: unnormalised roots are not accepted"
assert_neq "$(jget "$J" tip_verify.commands.0.baseline.new_reds)" "[]" "root negative control: unnormalised roots produce a new red"

run_case tv-base-new --verify-cmd 'printf "FAIL: shared_red\n"; if test -f ok.txt; then printf "FAIL: new_one\n"; fi; exit 1'
assert_eq "$EXIT" "3" "new red on top of the base red exits 3"
assert_eq "$(jget "$J" status)" "verify_failed" "new red is verify_failed"
assert_eq "$(jget "$J" tip_verify.commands.0.baseline.accepted)" "false" "new red is not accepted"
assert_eq "$(jget "$J" tip_verify.commands.0.baseline.new_reds)" '["new_one"]' "new red names new_one"
NEW_MF="$(manifest_baseline)"
assert_contains "$NEW_MF" 'new_one' "new red manifest names new_one"
assert_contains "$NEW_MF" '"accepted":false' "new red manifest accepted false"

run_case tv-base-unparsed --verify-cmd 'printf "no case id\n"; exit 1'
assert_eq "$EXIT" "0" "unparsed non-zero exits 0"
assert_eq "$(jget "$J" status)" "verify_inconclusive" "unparsed non-zero with the same red on base is verify_inconclusive"
assert_eq "$(jget "$J" tip_verify.commands.0.baseline.accepted)" "false" "unparsed non-zero is not accepted"
assert_eq "$(jget "$J" tip_verify.commands.0.baseline.tip_reds)" "[]" "unparsed tip set empty"
assert_eq "$(jget "$J" tip_verify.commands.0.baseline.base_reds)" "[]" "unparsed base set empty"

run_case tv-base-green --verify-cmd 'if test -f ok.txt; then printf "FAIL: tip_only\n"; exit 1; fi; exit 0'
assert_eq "$EXIT" "3" "base green tip red exits 3"
assert_eq "$(jget "$J" status)" "verify_failed" "base green tip red is verify_failed"
assert_eq "$(jget "$J" tip_verify.commands.0.baseline.base_rc)" "0" "base green records base rc 0"
assert_eq "$(jget "$J" tip_verify.commands.0.baseline.accepted)" "false" "base green tip red is not accepted"
assert_eq "$(jget "$J" tip_verify.commands.0.baseline.new_reds)" '["tip_only"]' "base green tip red names tip_only"

# bats prints `not ok N name` with no ` - ` between the number and the name: the id must
# still be read, or every bats red arrives as an unnamed red.
run_case tv-base-bats-name --verify-cmd 'if test -f ok.txt; then printf "not ok 1 第一題\n"; exit 1; fi; exit 0'
assert_eq "$EXIT" "3" "bats-format tip red exits 3"
assert_eq "$(jget "$J" status)" "verify_failed" "bats-format tip red is verify_failed"
assert_eq "$(jget "$J" tip_verify.commands.0.baseline.base_rc)" "0" "bats-format base is green"
assert_eq "$(jget "$J" tip_verify.commands.0.baseline.tip_reds)" '["第一題"]' "bats-format red names 第一題 without a dash"
assert_eq "$(jget "$J" tip_verify.commands.0.baseline.new_reds)" '["第一題"]' "bats-format new_reds names 第一題"

# A bats name that itself starts with a hyphen (a CLI-flag test) keeps that hyphen: only a
# dash followed by whitespace is the TAP separator.
run_case tv-base-bats-flag-name --verify-cmd 'if test -f ok.txt; then printf "not ok 1 --help prints usage\n"; exit 1; fi; exit 0'
assert_eq "$(jget "$J" tip_verify.commands.0.baseline.tip_reds)" '["--help prints usage"]' "bats-format red keeps a leading --flag"

# Duration suffix: the same red with different timings on base and tip is not a new red.
manifest_get() { # field → JSON of manifest field
  local id runs
  id="$(jget "$J" run_id)"
  runs="${AUTOPILOT_DISPATCH_RUNS_DIR:-${TMPDIR:-/tmp}/autopilot-dispatch-runs}"
  node -e 'const m=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const v=m[process.argv[2]];process.stdout.write(v===undefined?"undefined":JSON.stringify(v))' "$runs/${id}.manifest.json" "$1"
}
DUR_CMD='if test -f ok.txt; then printf "not ok 1 - dur_a (959.12ms)\nFAIL: dur_b (12µs)\nFAIL: dur_c (3m 2s)\nFAIL: dur_d (1.5s)\n"; else printf "not ok 1 - dur_a (936.26ms)\nFAIL: dur_b (15µs)\nFAIL: dur_c (2m 58s)\nFAIL: dur_d (1.2s)\n"; fi; exit 1'
run_case tv-dur --verify-cmd "$DUR_CMD"
assert_eq "$(jget "$J" tip_verify.commands.0.baseline.new_reds)" "[]" "duration suffixes differ: no new red"
assert_eq "$(jget "$J" tip_verify.commands.0.baseline.accepted)" "true" "duration suffixes differ: accepted"
assert_eq "$(jget "$J" tip_verify.commands.0.baseline.tip_reds)" '["dur_a","dur_b","dur_c","dur_d"]' "duration suffixes are stripped from ids"
# Negative control: restore the old narrow suffix pattern and the same case goes red.
rm -f "$FARM/scripts/dispatch-hetero.sh"
sed_mutant "$SCRIPT" "$FARM/scripts/dispatch-hetero.sh" 's/(?:ms|µs|μs|us|ns|s|m|h)(?:/(?:s)(?:/' \
  || fail "dur mutant: sed did not change the regex"
chmod +x "$FARM/scripts/dispatch-hetero.sh"
SAVED_SCRIPT2="$SCRIPT"; SCRIPT="$FARM/scripts/dispatch-hetero.sh"
run_case tv-dur-neg --verify-cmd "$DUR_CMD"
SCRIPT="$SAVED_SCRIPT2"
if [ "$(jget "$J" tip_verify.commands.0.baseline.accepted)" = "true" ]; then
  fail "dur negative control: narrow regex still accepted (assertion did not go red)"
fi

# Verify failure with no named red keeps the last 20 lines (masked) in the receipt and the manifest.
export FAKE_KEY="sk""-abcdefghijklmnopqrstuv0123456789"
TAIL_CMD='if test -f ok.txt; then i=1; while [ $i -le 30 ]; do echo "out line $i"; i=$((i+1)); done; echo "$FAKE_KEY"; exit 1; fi; exit 0'
run_case tv-vtail --verify-cmd "$TAIL_CMD"
assert_eq "$EXIT" "3" "unnamed red exits 3"
VT="$(jget "$J" tip_verify.verify_tail)"
assert_contains "$VT" "out line 30" "verify_tail keeps the end of the output"
assert_not_contains "$VT" "out line 5" "verify_tail is only the last lines"
assert_not_contains "$VT" "$FAKE_KEY" "verify_tail is masked"
MVT="$(manifest_get verify_tail)"
assert_contains "$MVT" "out line 30" "manifest carries verify_tail"
assert_not_contains "$MVT" "$FAKE_KEY" "manifest verify_tail is masked"
# A named red does not get a verify_tail.
run_case tv-vtail-named --verify-cmd 'if test -f ok.txt; then printf "FAIL: named_red\n"; exit 1; fi; exit 0'
assert_eq "$(jget "$J" tip_verify.verify_tail)" "" "named red has no verify_tail"

# commands[].tail, baseline id lists and the manifest never carry a fake key (g1 finding: only verify_tail was masked).
LEAK_CMD='if test -f ok.txt; then echo "FAIL: leak $FAKE_KEY"; echo "$FAKE_KEY"; exit 1; fi; exit 0'
run_case tv-leak --verify-cmd "$LEAK_CMD"
assert_eq "$(jget "$J" tip_verify.status)" "fail" "leak case: tip verify failed"
assert_contains "$(jget "$J" tip_verify.commands.0.tail)" "FAIL: leak" "leak case: tail still names the failure"
assert_not_contains "$J" "$FAKE_KEY" "leak case: receipt JSON carries no fake key anywhere"
LEAK_MF="$(manifest_get tip_verify)"
assert_not_contains "$LEAK_MF" "$FAKE_KEY" "leak case: manifest carries no fake key"
# Negative control: write the raw tail back and the same case goes red.
rm -f "$FARM/scripts/dispatch-hetero.sh"
sed_mutant "$SCRIPT" "$FARM/scripts/dispatch-hetero.sh" 's/tail: maskOut(tail) };/tail };/' \
  || fail "leak mutant: sed did not change the row"
chmod +x "$FARM/scripts/dispatch-hetero.sh"
SAVED_SCRIPT3="$SCRIPT"; SCRIPT="$FARM/scripts/dispatch-hetero.sh"
run_case tv-leak-neg --verify-cmd "$LEAK_CMD"
SCRIPT="$SAVED_SCRIPT3"
case "$J" in *"$FAKE_KEY"*) ;; *) fail "leak negative control: raw tail did not leak (assertion did not go red)";; esac

# Mask helper unavailable: fail closed, no tail text at all, one withheld line.
rm -f "$FARM/scripts/dispatch-hetero.sh"
sed_mutant "$SCRIPT" "$FARM/scripts/dispatch-hetero.sh" 's/mask-secrets\.js/mask-secrets-missing.js/' \
  || fail "no-mask mutant: sed did not change the helper name"
chmod +x "$FARM/scripts/dispatch-hetero.sh"
SAVED_SCRIPT4="$SCRIPT"; SCRIPT="$FARM/scripts/dispatch-hetero.sh"
run_case tv-nomask --verify-cmd "$TAIL_CMD"
SCRIPT="$SAVED_SCRIPT4"
assert_eq "$(jget "$J" tip_verify.verify_tail)" "tail withheld: mask unavailable" "no mask helper: verify_tail is the withheld line"
assert_eq "$(jget "$J" tip_verify.commands.0.tail)" "tail withheld: mask unavailable" "no mask helper: commands tail is the withheld line"
assert_not_contains "$J" "out line 30" "no mask helper: no tail text in the receipt"
assert_not_contains "$J" "$FAKE_KEY" "no mask helper: no fake key in the receipt"

# Parallel full verifies are serialised by the slot set (limit 1): no overlap. Limit 2 overlaps (control).
SLOT_SRC="$TEST_TMP/slot-funcs.sh"
sed -n '/^_VERIFY_SLOT_FD=""/,/^_verify_slot_release()/p' "$SCRIPT" | sed '$d' > "$SLOT_SRC"
sed -n '/^_verify_slot_release()/,/^}/p' "$SCRIPT" >> "$SLOT_SRC"
bash -n "$SLOT_SRC" || fail "slot functions did not extract"
slot_run() { # limit logfile
  local lim="$1" log="$2" dir="$TEST_TMP/slots-$1"
  rm -rf "$dir"; : > "$log"
  for w in 1 2; do
    ( . "$SLOT_SRC"; export AUTOPILOT_VERIFY_MAX_PARALLEL="$lim" AUTOPILOT_VERIFY_SLOT_DIR="$dir"
      _verify_slot_acquire; echo "start $w $(date +%s.%N)" >> "$log"; sleep 1; echo "end $w $(date +%s.%N)" >> "$log"; _verify_slot_release ) &
  done
  wait
}
overlap_of() { # logfile → yes|no
  node -e 'const l=require("fs").readFileSync(process.argv[1],"utf8").trim().split("\n").map(x=>x.split(" "));const s={},e={};for(const [k,w,t] of l){(k==="start"?s:e)[w]=Number(t)};process.stdout.write((s[1]<e[2]&&s[2]<e[1])?"yes":"no")' "$1"
}
slot_run 1 "$TEST_TMP/slot1.log"
assert_eq "$(overlap_of "$TEST_TMP/slot1.log")" "no" "limit 1: two verifies run one after the other"
slot_run 2 "$TEST_TMP/slot2.log"
assert_eq "$(overlap_of "$TEST_TMP/slot2.log")" "yes" "limit 2 control: the same two verifies overlap"

# limit 2, slot.0 held long, slot.1 held briefly: a waiter must take slot.1 when it frees, not sit on slot.0.
seed=1; while [ $seed -lt 50 ]; do RANDOM=$seed; [ $((RANDOM % 2)) -eq 0 ] && break; seed=$((seed + 1)); done
wait_dir="$TEST_TMP/slots-wait"; rm -rf "$wait_dir"; mkdir -p "$wait_dir"
flock "$wait_dir/slot.0" -c "touch '$wait_dir/r0'; sleep 8" &
H0=$!
flock "$wait_dir/slot.1" -c "touch '$wait_dir/r1'; sleep 1" &
H1=$!
for _w in $(seq 1 100); do [ -f "$wait_dir/r0" ] && [ -f "$wait_dir/r1" ] && break; sleep 0.05; done
T0="$(date +%s)"
( . "$SLOT_SRC"; RANDOM=$seed; export AUTOPILOT_VERIFY_MAX_PARALLEL=2 AUTOPILOT_VERIFY_SLOT_DIR="$wait_dir" AUTOPILOT_VERIFY_SLOT_WAIT=30
  _verify_slot_acquire; echo "${_VERIFY_SLOT_FD:-none}" > "$wait_dir/got"; _verify_slot_release )
T1="$(date +%s)"
assert_neq "$(cat "$wait_dir/got")" "none" "waiter acquired a slot before the wait ran out"
[ $((T1 - T0)) -lt 6 ] || fail "waiter sat on the busy slot (${T0}..${T1}) instead of taking the freed one"
kill "$H0" "$H1" 2>/dev/null; wait "$H0" "$H1" 2>/dev/null || true
# Negative control: the old single-random-slot wait goes red here.
OLD_SLOT="$TEST_TMP/slot-old.sh"
node -e 'const fs=require("fs");let s=fs.readFileSync(process.argv[1],"utf8");const a=s.indexOf("  # All slots busy");const b=s.indexOf("_verify_slot_release()")>0?s.length:0;const e=s.indexOf("\n}\n",a);s=s.slice(0,a)+"  i=$(( RANDOM % limit ))\n  exec {fd}>>\"$dir/slot.$i\" 2>/dev/null || return 0\n  if flock -w \"${AUTOPILOT_VERIFY_SLOT_WAIT:-3600}\" \"$fd\" 2>/dev/null; then _VERIFY_SLOT_FD=\"$fd\"; else exec {fd}>&-; fi\n  return 0"+s.slice(e);fs.writeFileSync(process.argv[2],s)' "$SLOT_SRC" "$OLD_SLOT"
bash -n "$OLD_SLOT" || fail "old slot mutant does not parse"
rm -rf "$wait_dir"; mkdir -p "$wait_dir"
flock "$wait_dir/slot.0" -c "touch '$wait_dir/r0'; sleep 8" &
H0=$!
flock "$wait_dir/slot.1" -c "touch '$wait_dir/r1'; sleep 1" &
H1=$!
for _w in $(seq 1 100); do [ -f "$wait_dir/r0" ] && [ -f "$wait_dir/r1" ] && break; sleep 0.05; done
T0="$(date +%s)"
( . "$OLD_SLOT"; RANDOM=$seed; export AUTOPILOT_VERIFY_MAX_PARALLEL=2 AUTOPILOT_VERIFY_SLOT_DIR="$wait_dir" AUTOPILOT_VERIFY_SLOT_WAIT=30
  _verify_slot_acquire; _verify_slot_release )
T1="$(date +%s)"
[ $((T1 - T0)) -ge 6 ] || fail "slot negative control: old single-slot wait was not slow (assertion did not go red)"
kill "$H0" "$H1" 2>/dev/null; wait "$H0" "$H1" 2>/dev/null || true

# Two originally failing suites: a PASS summary still counts as a completed suite.
FIXED_CMD='printf "FAIL [a] old_a\nFAIL [a] 0 passed, 1 failed\n"; if test -f ok.txt; then printf "PASS [b] 1 assertions\n"; else printf "FAIL [b] old_b\nFAIL [b] 0 passed, 1 failed\n"; fi; exit 1'
run_case tv-base-fixed --verify-cmd "$FIXED_CMD"
assert_eq "$EXIT" "0" "fixed suite exits 0"
assert_eq "$(jget "$J" status)" "committed" "fixed suite committed"
assert_eq "$(jget "$J" tip_verify.commands.0.baseline.base_reds)" '["[a] old_a","[b] old_b"]' "fixed suite base reds"
assert_eq "$(jget "$J" tip_verify.commands.0.baseline.note)" '基線原本 2 紅' "fixed suite note"
FIXED_MF="$(manifest_baseline)"
assert_contains "$FIXED_MF" '基線原本 2 紅' "fixed suite manifest note"
assert_contains "$FIXED_MF" '"rc":1' "fixed suite manifest tip rc"
assert_contains "$FIXED_MF" '"base_rc":1' "fixed suite manifest base rc"
assert_contains "$FIXED_MF" '"unnamed":[]' "fixed suite manifest unnamed"

run_case tv-base-identical-summaries --verify-cmd 'printf "FAIL [a] old_a\nFAIL [a] 0 passed, 1 failed\nFAIL [b] old_b\nFAIL [b] 0 passed, 1 failed\n"; exit 1'
assert_eq "$(jget "$J" status)" "committed" "identical summaries committed"
assert_eq "$(jget "$J" tip_verify.commands.0.baseline.note)" '基線原本 2 紅' "identical summaries note"
assert_contains "$(manifest_baseline)" '基線原本 2 紅' "identical summaries manifest note"

run_case tv-base-summary-new --verify-cmd 'printf "FAIL [a] old_a\nFAIL [a] 0 passed, 1 failed\n"; if test -f ok.txt; then printf "FAIL [b] new_b\nFAIL [b] 0 passed, 1 failed\n"; else printf "PASS [b] 1 assertions\n"; fi; exit 1'
assert_eq "$(jget "$J" status)" "verify_failed" "new summary red rejected"

run_case tv-base-summary-missing --verify-cmd 'printf "FAIL [a] old_a\nFAIL [a] 0 passed, 1 failed\n"; if test ! -f ok.txt; then printf "FAIL [b] old_b\nFAIL [b] 0 passed, 1 failed\n"; fi; exit 1'
assert_eq "$(jget "$J" status)" "verify_failed" "missing summary rejected"
assert_contains "$(manifest_baseline)" 'summary lines fewer' "missing summary manifest unnamed"

# The mutant lives beside the real script so its relative dependencies are unchanged.
(
  MUTANT_FAILS=${#__TEST_FAIL_MSGS[@]}
  MUTANT="$(mktemp "$REPO_ROOT/scripts/.dispatch-hetero-mutant.XXXXXX")"
  trap 'rm -f "$MUTANT"' EXIT
  node -e 'const fs=require("fs"); const p=process.argv[1]; let s=fs.readFileSync(p,"utf8"); const line=s.split("\n").find(x=>x.includes("if (/^PASS ") && x.includes("lines += 1")); if (!line) process.exit(1); fs.writeFileSync(process.argv[2],s.replace(line+"\n",""));' "$SCRIPT" "$MUTANT" || { fail "cannot create summary mutant"; exit 1; }
  chmod +x "$MUTANT"
  SCRIPT="$MUTANT"
  run_case tv-base-fixed-mutant --verify-cmd "$FIXED_CMD"
  assert_eq "$(jget "$J" status)" "verify_failed" "summary mutant rejects fixed suite"
  assert_contains "$(jget "$J" tip_verify.commands.0.baseline.unnamed)" 'summary lines fewer' "summary mutant exposes missing count"
  [ "${#__TEST_FAIL_MSGS[@]}" -eq "$MUTANT_FAILS" ]
) || fail "summary mutant negative control"

# A suite summary (`N passed, M failed`), including after `FAIL [suite] `, is not an id.
# A changed pass count with the same named failure stays accepted.
run_case tv-base-summary --verify-cmd 'printf "FAIL [s] old\n"; if test -f ok.txt; then printf "FAIL [s] 5 passed, 1 failed\n"; else printf "FAIL [s] 3 passed, 1 failed\n"; fi; exit 1'
assert_eq "$EXIT" "0" "summary count change with the same named failure exits 0"
assert_eq "$(jget "$J" status)" "committed" "summary count change is committed"
assert_eq "$(jget "$J" tip_verify.status)" "pass" "summary count change tip_verify.status pass"
assert_eq "$(jget "$J" tip_verify.commands.0.baseline.accepted)" "true" "summary count change accepted"
assert_eq "$(jget "$J" tip_verify.commands.0.baseline.tip_reds)" '["[s] old"]' "summary count change tip set is the named failure"
assert_eq "$(jget "$J" tip_verify.commands.0.baseline.base_reds)" '["[s] old"]' "summary count change base set is the named failure"
assert_eq "$(jget "$J" tip_verify.commands.0.baseline.new_reds)" "[]" "summary count change new_reds empty"

# A summary with no named failure is still not a pass — and when the base carries the
# same summary-only red, the verdict is verify_inconclusive (nothing names the change).
run_case tv-base-summary-only --verify-cmd 'printf "FAIL [s] 3 passed, 1 failed\n"; exit 1'
assert_eq "$EXIT" "0" "summary alone exits 0"
assert_eq "$(jget "$J" status)" "verify_inconclusive" "summary alone with the same base red is verify_inconclusive"
assert_eq "$(jget "$J" tip_verify.commands.0.baseline.accepted)" "false" "summary alone is not accepted"
assert_eq "$(jget "$J" tip_verify.commands.0.baseline.tip_reds)" "[]" "summary alone tip set empty"
assert_eq "$(jget "$J" tip_verify.commands.0.baseline.new_reds)" "[]" "summary alone new_reds empty"

# Base run killed by a signal (ok.txt is absent only on the base worktree) still records a baseline.
# SIGKILL the timeout parent: SIGTERM is caught and reaped as exit 143, which is a normal exit.
run_case tv-base-signal --verify-cmd 'if test ! -f ok.txt; then [ "$(cat /proc/$PPID/comm)" = timeout ] || exit 1; kill -KILL "$PPID"; sleep 3; exit 1; fi; printf "FAIL: tip_red\n"; exit 1'
assert_eq "$EXIT" "3" "base signal exits 3"
assert_eq "$(jget "$J" status)" "verify_failed" "base signal is verify_failed"
assert_eq "$(jget "$J" tip_verify.commands.0.baseline.base)" "$BASE_SHA_SBX" "base signal records the base sha"
assert_eq "$(jget "$J" tip_verify.commands.0.baseline.base_rc)" "" "base signal base_rc is null"
assert_eq "$(jget "$J" tip_verify.commands.0.baseline.tip_reds)" '["tip_red"]' "base signal tip set"
assert_eq "$(jget "$J" tip_verify.commands.0.baseline.base_reds)" "[]" "base signal base set empty"
assert_eq "$(jget "$J" tip_verify.commands.0.baseline.new_reds)" '["tip_red"]' "base signal new_reds are the tip reds"
assert_eq "$(jget "$J" tip_verify.commands.0.baseline.accepted)" "false" "base signal is not accepted"
assert_neq "$(jget "$J" tip_verify.commands.0.baseline.error)" "" "base signal records an error"
assert_contains "$(manifest_baseline)" '"error":' "base signal manifest records error"

# A `#N` inside a FAIL [suite] name is part of the id. Stripping every ` #...`
# collapses `parameter #1` and `parameter #2` into one id and accepts a new red.
run_case tv-base-hash-param --verify-cmd 'if test -f ok.txt; then printf "FAIL [s] parameter #2\n"; else printf "FAIL [s] parameter #1\n"; fi; exit 1'
assert_eq "$EXIT" "3" "hash suffix in a FAIL name exits 3"
assert_eq "$(jget "$J" status)" "verify_failed" "hash suffix in a FAIL name is verify_failed"
assert_eq "$(jget "$J" tip_verify.commands.0.baseline.accepted)" "false" "hash suffix in a FAIL name is not accepted"
assert_eq "$(jget "$J" tip_verify.commands.0.baseline.base_reds)" '["[s] parameter #1"]' "hash suffix keeps the base parameter number"
assert_eq "$(jget "$J" tip_verify.commands.0.baseline.tip_reds)" '["[s] parameter #2"]' "hash suffix keeps the tip parameter number"
assert_eq "$(jget "$J" tip_verify.commands.0.baseline.new_reds)" '["[s] parameter #2"]' "hash suffix new_reds names [s] parameter #2"

# An extra crash or a worse summary, with no new failing-case id, is not accepted.
run_case tv-base-segfault --verify-cmd 'printf "FAIL: shared_red\n"; if test -f ok.txt; then printf "Segmentation fault\n"; fi; exit 1'
assert_eq "$EXIT" "3" "tip segmentation fault exits 3"
assert_eq "$(jget "$J" status)" "verify_failed" "tip segmentation fault is verify_failed"
assert_eq "$(jget "$J" tip_verify.commands.0.baseline.accepted)" "false" "tip segmentation fault is not accepted"
assert_eq "$(jget "$J" tip_verify.commands.0.baseline.new_reds)" "[]" "tip segmentation fault adds no id"
assert_contains "$(jget "$J" tip_verify.commands.0.baseline.unnamed)" "Segmentation fault" "tip segmentation fault records unnamed"

run_case tv-base-typeerror --verify-cmd 'printf "FAIL: shared_red\n"; if test -f ok.txt; then printf "TypeError: x is not a function\n"; fi; exit 1'
assert_eq "$EXIT" "3" "tip TypeError exits 3"
assert_eq "$(jget "$J" status)" "verify_failed" "tip TypeError is verify_failed"
assert_eq "$(jget "$J" tip_verify.commands.0.baseline.accepted)" "false" "tip TypeError is not accepted"
assert_contains "$(jget "$J" tip_verify.commands.0.baseline.unnamed)" "TypeError" "tip TypeError records unnamed"

run_case tv-base-summary-up --verify-cmd 'printf "FAIL: shared_red\n"; if test -f ok.txt; then printf "1 passed, 2 failed\n"; else printf "1 passed, 1 failed\n"; fi; exit 1'
assert_eq "$EXIT" "3" "summary failed count up exits 3"
assert_eq "$(jget "$J" status)" "verify_failed" "summary failed count up is verify_failed"
assert_eq "$(jget "$J" tip_verify.commands.0.baseline.accepted)" "false" "summary failed count up is not accepted"
assert_eq "$(jget "$J" tip_verify.commands.0.baseline.new_reds)" "[]" "summary failed count up adds no id"
assert_contains "$(jget "$J" tip_verify.commands.0.baseline.unnamed)" "summary failed up" "summary failed count up records unnamed"

run_case tv-base-summary-drop --verify-cmd 'printf "FAIL: shared_red\n"; if test ! -f ok.txt; then printf "1 passed, 1 failed\n"; fi; exit 1'
assert_eq "$EXIT" "3" "dropped summary line exits 3"
assert_eq "$(jget "$J" status)" "verify_failed" "dropped summary line is verify_failed"
assert_eq "$(jget "$J" tip_verify.commands.0.baseline.accepted)" "false" "dropped summary line is not accepted"
assert_contains "$(jget "$J" tip_verify.commands.0.baseline.unnamed)" "summary lines fewer" "dropped summary line records unnamed"

run_case tv-base-crash-same --verify-cmd 'printf "FAIL: shared_red\nSegmentation fault\n"; exit 1'
assert_eq "$EXIT" "0" "same crash on base and tip exits 0"
assert_neq "$(jget "$J" status)" "verify_failed" "same crash is not verify_failed"
assert_eq "$(jget "$J" tip_verify.commands.0.baseline.accepted)" "true" "same crash accepted"
assert_eq "$(jget "$J" tip_verify.commands.0.baseline.unnamed)" "[]" "same crash unnamed empty"

run_case tv-base-crash-digit --verify-cmd 'printf "FAIL: shared_red\n"; if test -f ok.txt; then printf "Error: failure 2\n"; else printf "Error: failure 1\n"; fi; exit 1'
assert_eq "$EXIT" "3" "crash message differing by a digit exits 3"
assert_eq "$(jget "$J" tip_verify.commands.0.baseline.accepted)" "false" "crash message differing by a digit is not accepted"

run_case tv-base-buserror --verify-cmd 'printf "FAIL: shared_red\n"; if test -f ok.txt; then printf "Bus error\n"; fi; exit 1'
assert_eq "$EXIT" "3" "tip bus error exits 3"
assert_eq "$(jget "$J" tip_verify.commands.0.baseline.accepted)" "false" "tip bus error is not accepted"

# Diff-relative verify command (the affected-suites shape): `--base develop` names a moving
# branch. The baseline run on the base tree must keep the tip's selection, not see an empty diff.
SEL="$TEST_TMP/fake-selector.sh"
cat > "$SEL" <<'EOF2'
#!/usr/bin/env bash
base=""; head="HEAD"
while [ $# -gt 0 ]; do
  case "$1" in --base) base="$2"; shift 2 ;; --head) head="$2"; shift 2 ;; *) shift ;; esac
done
[ -n "$(git diff --name-only "$base" "$head")" ] || exit 0
printf 'FAIL: pre_existing_red\n'
exit 1
EOF2
chmod +x "$SEL"
run_case tv-base-pinned --verify-cmd "bash $SEL --base develop --fast --run"
assert_eq "$EXIT" "0" "pre-existing red under --base develop exits 0"
assert_eq "$(jget "$J" status)" "committed" "pre-existing red under --base develop is committed"
assert_eq "$(jget "$J" tip_verify.commands.0.baseline.base_reds)" '["pre_existing_red"]' "baseline keeps the tip selection"
assert_eq "$(jget "$J" tip_verify.commands.0.baseline.new_reds)" "[]" "pre-existing red is not a new red"
assert_eq "$(jget "$J" tip_verify.commands.0.baseline.accepted)" "true" "pre-existing red under --base develop accepted"

# A genuinely new red under the same command shape is still refused.
run_case tv-base-pinned-new --verify-cmd "if test -f ok.txt; then printf 'FAIL: brand_new\\n'; fi; bash $SEL --base develop; exit 1"
assert_eq "$EXIT" "3" "new red under --base develop exits 3"
assert_eq "$(jget "$J" tip_verify.commands.0.baseline.new_reds)" '["brand_new"]' "new red under --base develop names brand_new"

# Stale local develop: origin/develop is ahead. The default base is the fetched origin/develop.
ORIGIN2="$TEST_TMP/origin2.git"
SBX2="$TEST_TMP/repo2"
git init -q --bare -b develop "$ORIGIN2"
git init -q -b develop "$SBX2"
git -C "$SBX2" -c user.email=t@t -c user.name=t commit -q --allow-empty -m c0
git -C "$SBX2" remote add origin "$ORIGIN2"
git -C "$SBX2" push -q origin develop
git clone -q "$ORIGIN2" "$TEST_TMP/up2"
git -C "$TEST_TMP/up2" -c user.email=t@t -c user.name=t commit -q --allow-empty -m c1-upstream
git -C "$TEST_TMP/up2" push -q origin develop
C1_SHA="$(git -C "$TEST_TMP/up2" rev-parse HEAD)"
assert_neq "$(git -C "$SBX2" rev-parse develop)" "$C1_SHA" "fixture: local develop is behind origin"
SBX_KEEP="$SBX"; SBX="$SBX2"
run_case tv-stale-develop --verify-cmd "bash $SEL --base develop --fast --run"
SBX="$SBX_KEEP"
assert_eq "$EXIT" "0" "stale local develop exits 0"
assert_eq "$(jget "$J" status)" "committed" "stale local develop is committed"
assert_eq "$(jget "$J" tip_verify.commands.0.baseline.base)" "$C1_SHA" "stale local develop: base is the fetched origin/develop"
assert_eq "$(jget "$J" tip_verify.commands.0.baseline.new_reds)" "[]" "stale local develop: no new reds"

# Diverged local develop (unpushed merges, not an ancestor of origin/develop): a successful fetch
# still makes the remote the default base (the stale-clone grok rerun was cut from local develop).
SBX3="$TEST_TMP/repo3"
git clone -q "$ORIGIN2" "$SBX3"
git -C "$SBX3" -c user.email=t@t -c user.name=t commit -q --allow-empty -m local-only
git -C "$TEST_TMP/up2" -c user.email=t@t -c user.name=t commit -q --allow-empty -m c2-upstream
git -C "$TEST_TMP/up2" push -q origin develop
C2_SHA="$(git -C "$TEST_TMP/up2" rev-parse HEAD)"
SBX_KEEP="$SBX"; SBX="$SBX3"
run_case tv-diverged-develop --verify-cmd "bash $SEL --base develop --fast --run"
SBX="$SBX_KEEP"
assert_eq "$EXIT" "0" "diverged local develop exits 0"
assert_eq "$(jget "$J" tip_verify.commands.0.baseline.base)" "$C2_SHA" "diverged local develop: base is the fetched origin/develop"

# Tip-verify runs inside a private PID namespace (isolated-run.sh): PID 1 is
# bwrap both for a fresh namespace and when this suite itself runs isolated
# and the nested call execs directly in the outer namespace.
run_case tv-iso-pid1 --verify-cmd 'test "$(cat /proc/1/comm)" = bwrap'
assert_eq "$EXIT" "0" "iso pid1 exits 0"
assert_eq "$(jget "$J" status)" "committed" "iso pid1 committed"
assert_eq "$(jget "$J" tip_verify.status)" "pass" "iso pid1 tip_verify pass"

# The changed-files file lives outside the namespace's private /tmp; --ro
# brings its directory in so the command can read it.
run_case tv-iso-changed-file --verify-cmd 'grep -qx "ok.txt" "$AUTOPILOT_TIP_VERIFY_CHANGED_FILE"'
assert_eq "$EXIT" "0" "iso changed-file exits 0"
assert_eq "$(jget "$J" tip_verify.status)" "pass" "iso changed-file tip_verify pass"

# The workdir itself stays writable inside the namespace.
run_case tv-iso-write --verify-cmd 'printf "iso\n" > iso-write-check.txt && test "$(cat iso-write-check.txt)" = iso'
assert_eq "$EXIT" "0" "iso write exits 0"
assert_eq "$(jget "$J" tip_verify.status)" "pass" "iso write tip_verify pass"

# Isolation that cannot start (fake bwrap exiting 1) is "not verified", never a
# bare run or a red test: the command must not execute and the tail names the cause.
# Clear the nested-isolation markers so isolated-run.sh really tries bwrap
# instead of exec-ing directly in this suite's outer namespace.
FAKE_BWRAP_BIN="$TEST_TMP/fake-bwrap-bin"
mkdir -p "$FAKE_BWRAP_BIN"
printf '#!/usr/bin/env bash\nexit 1\n' > "$FAKE_BWRAP_BIN/bwrap"
chmod +x "$FAKE_BWRAP_BIN/bwrap"
rm -f "$SBX/iso-never-ran.txt"
PATH="$FAKE_BWRAP_BIN:$PATH" AUTOPILOT_ISOLATED= AUTOPILOT_ISO_MARKER= AUTOPILOT_ISO_TOKEN= AUTOPILOT_ISO_OUTER_PIDNS= \
  run_case tv-iso-unavailable --verify-cmd 'touch ../../iso-never-ran.txt'
assert_eq "$EXIT" "0" "iso unavailable exits 0"
assert_eq "$(jget "$J" status)" "verify_env_error" "iso unavailable is verify_env_error"
assert_eq "$(jget "$J" verify_verdict.cause)" "not_run" "iso unavailable verdict is not_run"
assert_eq "$(jget "$J" tip_verify.status)" "fail" "iso unavailable tip_verify fail"
assert_eq "$(jget "$J" tip_verify.commands.0.rc)" "1" "iso unavailable rc is 1"
assert_contains "$(jget "$J" tip_verify.commands.0.tail)" "隔離起不來" "iso unavailable tail names isolation failure"
assert_contains "$(jget "$J" tip_verify.commands.0.tail)" "refusing to run without isolation" "iso unavailable tail carries the isolation reason"
assert_file_absent "$SBX/iso-never-ran.txt" "iso unavailable: command never ran"

finalize_test
