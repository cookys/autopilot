#!/usr/bin/env bash
# Target repository pre-commit is checked in a disposable worktree after capture.
# fix-once-then-commit (Fleet-Task 01MATKAC9X5G9PBB9PMWDXQ44C): a blocking check hands the
# hook's own output back to the same engine/model/worktree exactly once; the stub below
# counts engine calls and captures every --prompt-file so the rework and its brief are
# asserted, not assumed.
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
install_cli_sentinels

unset AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID AUTOPILOT_MISSION_ROOT_RUN_ID \
  AUTOPILOT_PARENT_RUN_ID AUTOPILOT_RECONCILE_RECEIPT AUTOPILOT_WORKTREE_ROOT_RUN_ID \
  AUTOPILOT_DISPATCH_DEPTH 2>/dev/null || true
unset GIT_CONFIG_COUNT GIT_ALLOW_PROTOCOL
export HOME="$TEST_TMP/home" CLAUDE_CONFIG_DIR="$TEST_TMP/claude-config"
mkdir -p "$HOME" "$CLAUDE_CONFIG_DIR"
# The non-Claude worker's Claude-home-deny sandbox needs a working bwrap (scripts/lib/
# nonclaude-home-deny.sh). Where namespaces cannot be created (nested sandboxes), the
# documented override keeps this test runnable; where bwrap works, the gate stays on.
# The probe mirrors the lib's exactly.
if ! { command -v bwrap >/dev/null 2>&1 && bwrap --bind / / --dev-bind /dev /dev --proc /proc true; } 2>/dev/null; then
  export AUTOPILOT_NONCLAUDE_HOME_DENY=0
fi
export AUTOPILOT_GROK_EFFORT_PROBE=0 AUTOPILOT_ENDPOINT_PREPROBE=off
export AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/session-mode"
export ENGINE_CAPABILITY_DIR="$TEST_TMP/capability"
export AUTOPILOT_LIVE_DIR="$TEST_TMP/live"
export AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs"
export TMPDIR="$TEST_TMP/tmp"
mkdir -p "$AUTOPILOT_SESSION_MODE_DIR" "$ENGINE_CAPABILITY_DIR" "$AUTOPILOT_LIVE_DIR" "$AUTOPILOT_DISPATCH_RUNS_DIR" "$TMPDIR"
export ANTHROPIC_BASE_URL="http://127.0.0.1:9/v1" ANTHROPIC_AUTH_TOKEN=t

SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
PROMPT="$TEST_TMP/prompt.txt"
printf 'make a small edit\n' > "$PROMPT"
BINDIR="$TEST_TMP/bin"; mkdir -p "$BINDIR"

json_field() {
  node -e 'const o=JSON.parse(require("fs").readFileSync(0,"utf8")); let v=o; for(const k of process.argv[1].split("."))v=v==null?undefined:v[k]; process.stdout.write(v===undefined?"<absent>":JSON.stringify(v));' "$1"
}
last_json() { printf '%s\n' "$1" | sed -n '/^{/h; ${x;p;}' ; }
new_target() {
  TARGET="$TEST_TMP/target-$1"
  mkdir -p "$TARGET"
  git -C "$TARGET" init -q -b develop
  git -C "$TARGET" -c user.email=t@t -c user.name=t commit -q --allow-empty -m base
}
# make_stub <case-name>: the per-case engine stub. Env vars do NOT cross the worker's
# env -i boundary (run_worker allowlists), so the content is hardcoded per case in a
# contents file (line 1 = first engine call, line 2 = every later call — the rework
# re-run) and the stub counts calls and captures each --prompt-file for assertions.
# An optional per-case action file ($name.action2) runs on the second call — the
# rework run — for cases where the rework "engine" does something besides edit.
make_stub() {
  local name="$1"
  printf '%s\n%s\n' "${CONTENT:-clean edit}" "${CONTENT2:-${CONTENT:-clean edit}}" > "$TEST_TMP/$name.stub-contents"
  rm -f -- "$TEST_TMP/$name.calls" "$TEST_TMP/$name".prompt.* 2>/dev/null || true
  cat > "$BINDIR/grok" <<STUB
#!/usr/bin/env bash
if [ "\${1:-}" = "--list-models" ]; then
  printf 'Available models\n\ncursor-grok-4.6-high - Grok 4.6 (high)\n'
  exit 0
fi
if [ "\${1:-}" = "--version" ]; then echo stub; exit 0; fi
cat >/dev/null
CALLS=0
[ -f "$TEST_TMP/$name.calls" ] && CALLS="\$(wc -l < "$TEST_TMP/$name.calls" 2>/dev/null)"
CALLS="\${CALLS:-0}"
CALLS="\$((CALLS+1))"
echo x >> "$TEST_TMP/$name.calls"
LINE="\$CALLS"
[ "\$LINE" -gt 2 ] && LINE=2
C="\$(sed -n "\${LINE}p" "$TEST_TMP/$name.stub-contents")"
printf '%s\n' "\$C" > result.txt
[ "\$CALLS" = 2 ] && [ -f "$TEST_TMP/$name.action2" ] && bash "$TEST_TMP/$name.action2" >/dev/null 2>&1 || true
PF=""
while [ "\$#" -gt 0 ]; do
  case "\$1" in
    --prompt-file) PF="\$2"; shift 2 ;;
    *) shift ;;
  esac
done
[ -n "\$PF" ] && cp -- "\$PF" "$TEST_TMP/$name.prompt.\$CALLS" 2>/dev/null || true
printf '%s' '{"type":"result","is_error":false,"result":"ok"}'
STUB
  chmod +x "$BINDIR/grok"
}
calls() { wc -l < "$TEST_TMP/$1.calls" 2>/dev/null || echo 0; }
run_case() { # case-name + environment assignments in args
  local name="$1"; shift
  local branch="feat/tpc-$name-$RANDOM" out rc=0
  make_stub "$name"
  out="$(cd "$TARGET" && timeout 30 env -u REPO_ROOT -u CONSUMING_REPO_ROOT \
    PATH="$BINDIR:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs-$name" \
    AUTOPILOT_WORKTREE_ROOT="$TEST_TMP/wts-$name" \
    "$@" "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner grok --pin-reason "test fixture" --model cursor-grok-4.6 --grok-bin "$BINDIR/grok" \
    --branch "$branch" --prompt-file "$PROMPT" --timeout 15s 2>"$TEST_TMP/$name.err")" || rc=$?
  OUT="$out"; RC="$rc"; JSON="$(last_json "$OUT")"
  [ -n "$JSON" ] || fail "$name: missing result JSON (rc=$RC) stderr=$(cat "$TEST_TMP/$name.err")"
  BRANCH="$branch"
}
check_result() {
  assert_eq "$(printf '%s' "$JSON" | json_field status)" "\"$1\"" "$3 status"
  assert_eq "$(printf '%s' "$JSON" | json_field target_precommit.status)" "\"$2\"" "$3 target_precommit.status"
}

# Negative control: force the check off. The same forbidden change then commits, proving the
# hook fixture detects the exact violation this check must block.
new_target negative
mkdir -p "$TARGET/.git/hooks"
cat > "$TARGET/.git/hooks/pre-commit" <<'HOOK'
#!/usr/bin/env bash
git diff --cached --name-only -z | xargs -0 -r grep -l FORBIDDEN >/dev/null && exit 1
HOOK
chmod +x "$TARGET/.git/hooks/pre-commit"
AUTOPILOT_TARGET_PRECOMMIT_TEST_SKIP=1 CONTENT=FORBIDDEN run_case negative
assert_eq "$(printf '%s' "$JSON" | json_field status)" '"committed"' "negative control bypass allows forbidden staged content"
assert_eq "$(printf '%s' "$JSON" | json_field target_precommit.status)" '"skipped"' "negative control bypass is visible"
assert_eq "$(printf '%s' "$JSON" | json_field target_precommit.rework)" 'null' "negative control rework field is null"
echo "NEGATIVE CONTROL RED: bypassed target hook; FORBIDDEN commit status=$(printf '%s' "$JSON" | json_field status)"

# (a) A failing hook keeps the captured commit and does not dirty the target checkout.
# The hook fails (rc 1) only when the staged CONTENT carries FORBIDDEN — the stub hardcodes
# it per case, so the exit code is the hook's own, not xargs' 123 no-match code.
new_target forbidden
mkdir -p "$TARGET/.git/hooks"
cat > "$TARGET/.git/hooks/pre-commit" <<'HOOK'
#!/usr/bin/env bash
git diff --cached --name-only -z | xargs -0 -r grep -l FORBIDDEN >/dev/null && exit 1
HOOK
chmod +x "$TARGET/.git/hooks/pre-commit"
CONTENT=FORBIDDEN run_case forbidden
check_result target_precommit_failed fail forbidden
assert_eq "$(printf '%s' "$JSON" | json_field target_precommit.rc)" '1' "forbidden rc"
case "$(printf '%s' "$JSON" | json_field error)" in *pre-commit*".git/hooks/pre-commit"*) : ;; *) fail "failure result does not name hook: $(printf '%s' "$JSON" | json_field error)" ;; esac
assert_eq "$(git -C "$TARGET" show-ref --verify --quiet "refs/heads/$BRANCH" && echo true || echo false)" 'true' "forbidden branch commit remains"
assert_eq "$(git -C "$TARGET" status --porcelain)" '' "forbidden main checkout clean"
MANIFEST="$(find "$TEST_TMP/runs-forbidden" -type f -name '*.manifest.json' -print -quit 2>/dev/null)"
[ -n "$MANIFEST" ] || fail "forbidden manifest missing"
assert_eq "$(node -e 'const o=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); process.stdout.write(JSON.stringify(o.target_precommit && o.target_precommit.status));' "$MANIFEST")" '"fail"' "forbidden manifest status"

# (b) Passing target hook leaves dispatch success unchanged, and a target WITHOUT
# .githooks/pre-commit gets no reminder preamble (negative control for the preamble).
new_target passing
mkdir -p "$TARGET/.git/hooks"
printf '#!/usr/bin/env bash\nexit 0\n' > "$TARGET/.git/hooks/pre-commit"; chmod +x "$TARGET/.git/hooks/pre-commit"
run_case passing
check_result committed pass passing
assert_eq '"pass"' "$(printf '%s' "$JSON" | json_field target_precommit.status)" "passing hook status"
assert_eq "$(printf '%s' "$JSON" | json_field target_precommit.rework)" 'null' "passing rework field is null"
[ -s "$TEST_TMP/passing.prompt.1" ] || fail "passing prompt capture missing"
assert_not_contains "$(cat "$TEST_TMP/passing.prompt.1")" 'PRE-COMMIT REMINDERS' "no .githooks target gets no reminders"

# (c) No executable target hook is explicitly recorded as absent.
new_target absent
run_case absent
assert_eq '"absent"' "$(printf '%s' "$JSON" | json_field target_precommit.status)" "absent hook status"

# (d) A hook exceeding the configured 2 s bound times out promptly; the rework re-runs the
# same blocked check once and it times out again (rework="timeout"), still within the cap.
new_target timeout
mkdir -p "$TARGET/.git/hooks"
printf '#!/usr/bin/env bash\nsleep 8\n' > "$TARGET/.git/hooks/pre-commit"; chmod +x "$TARGET/.git/hooks/pre-commit"
start=$(date +%s)
AUTOPILOT_TARGET_PRECOMMIT_TIMEOUT_S=2 run_case timeout
elapsed=$(( $(date +%s) - start ))
assert_eq '"timeout"' "$(printf '%s' "$JSON" | json_field target_precommit.status)" "timeout status"
assert_eq "$(printf '%s' "$JSON" | json_field target_precommit.rc)" '124' "timeout rc"
assert_eq '"target_precommit_failed"' "$(printf '%s' "$JSON" | json_field status)" "timeout run status"
assert_eq '"timeout"' "$(printf '%s' "$JSON" | json_field target_precommit.rework)" "timeout rework ran once and timed out again"
assert_eq "$(calls timeout)" 2 "timeout rework called the engine exactly twice"
[ "$elapsed" -lt 15 ] || fail "timeout case exceeded wall cap (${elapsed}s)"

# (e) Hook build output stays confined to the disposable worktree.
new_target artifact
mkdir -p "$TARGET/.git/hooks"
printf '#!/usr/bin/env bash\necho built > build-artifact.txt\nexit 0\n' > "$TARGET/.git/hooks/pre-commit"; chmod +x "$TARGET/.git/hooks/pre-commit"
run_case artifact
assert_eq '"pass"' "$(printf '%s' "$JSON" | json_field target_precommit.status)" "artifact hook pass"
assert_file_absent "$TARGET/build-artifact.txt" "target checkout has no hook artifact"
WT="$(printf '%s' "$JSON" | json_field worktree | tr -d '"')"
[ -z "$WT" ] || assert_file_absent "$WT/build-artifact.txt" "dispatch worktree has no hook artifact"

# (f) Explicit opt-out must not execute the hook.
new_target skipped
mkdir -p "$TARGET/.git/hooks"
printf '#!/usr/bin/env bash\necho ran > %q\n' "$TEST_TMP/hook-marker" > "$TARGET/.git/hooks/pre-commit"; chmod +x "$TARGET/.git/hooks/pre-commit"
AUTOPILOT_TARGET_PRECOMMIT=off run_case skipped
assert_eq '"skipped"' "$(printf '%s' "$JSON" | json_field target_precommit.status)" "opt-out status"
assert_file_absent "$TEST_TMP/hook-marker" "opt-out hook not run"

# Config-file opt-out works too; a relative core.hooksPath resolves from the target checkout.
new_target config
mkdir -p "$TARGET/.custom-hooks"
git -C "$TARGET" config core.hooksPath .custom-hooks
printf '#!/usr/bin/env bash\nexit 0\n' > "$TARGET/.custom-hooks/pre-commit"; chmod +x "$TARGET/.custom-hooks/pre-commit"
printf '{"target_precommit":"on"}\n' > "$TEST_TMP/target-config.json"
AUTOPILOT_CONFIG_FILE="$TEST_TMP/target-config.json" run_case config
assert_eq '"pass"' "$(printf '%s' "$JSON" | json_field target_precommit.status)" "config opt-in status"
assert_eq '".custom-hooks/pre-commit"' "$(printf '%s' "$JSON" | json_field target_precommit.hook)" "relative hooksPath resolves at target root"

# (g) fix-once-then-commit: the hook blocks the first commit, the rework re-run fixes the
# tree, the second check passes, and the run commits via the original path.
new_target reworkpass
mkdir -p "$TARGET/.git/hooks"
cat > "$TARGET/.git/hooks/pre-commit" <<'HOOK'
#!/usr/bin/env bash
if git diff --cached | grep -q BADTOKEN; then
  echo "pre-commit: staged content contains BADTOKEN" >&2
  exit 1
fi
exit 0
HOOK
chmod +x "$TARGET/.git/hooks/pre-commit"
CONTENT='add BADTOKEN to the file' CONTENT2='clean edit without the marker' run_case reworkpass
check_result committed pass reworkpass
assert_eq '"pass"' "$(printf '%s' "$JSON" | json_field target_precommit.rework)" "rework-pass rework field"
assert_eq "$(calls reworkpass)" 2 "rework-pass engine called exactly twice"
assert_eq "$(printf '%s' "$JSON" | json_field model_calls)" '2' "rework-pass model_calls counts the rework"
[ -s "$TEST_TMP/reworkpass.prompt.2" ] || fail "rework-pass second prompt capture missing"
assert_contains "$(cat "$TEST_TMP/reworkpass.prompt.2")" 'pre-commit: staged content contains BADTOKEN' "rework brief carries the hook output"
assert_contains "$(cat "$TEST_TMP/reworkpass.prompt.2")" 'make a small edit' "rework brief keeps the original brief"

# (h) fix-once-then-commit: the rework does not fix the tree — the second check fails the
# same way, the engine ran exactly twice, and the run ends as today.
new_target reworkfail
mkdir -p "$TARGET/.git/hooks"
cat > "$TARGET/.git/hooks/pre-commit" <<'HOOK'
#!/usr/bin/env bash
if git diff --cached | grep -q BADTOKEN; then
  echo "pre-commit: staged content contains BADTOKEN" >&2
  exit 1
fi
exit 0
HOOK
chmod +x "$TARGET/.git/hooks/pre-commit"
CONTENT='add BADTOKEN to the file' CONTENT2='add BADTOKEN to the file again' run_case reworkfail
check_result target_precommit_failed fail reworkfail
assert_eq '"fail"' "$(printf '%s' "$JSON" | json_field target_precommit.rework)" "rework-fail rework field"
assert_eq "$(calls reworkfail)" 2 "rework-fail engine called exactly twice"
assert_eq "$(printf '%s' "$JSON" | json_field model_calls)" '2' "rework-fail model_calls counts the rework"

# (i) fix-once-then-commit refusal: the check output carries a credential-class hit — no
# rework, the engine runs once, and the raw text is never transmitted to any brief. The
# staged diff itself stays clean (the hook blocks on BADTOKEN); the credential-class text
# lives in the hook's own report line, which is exactly the raw text the rework would carry.
new_target reworkcred
mkdir -p "$TARGET/.git/hooks"
cat > "$TARGET/.git/hooks/pre-commit" <<'HOOK'
#!/usr/bin/env bash
if git diff --cached | grep -q BADTOKEN; then
  echo "pre-commit: BADTOKEN staged; see keyring entry ghp_""ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 for the owner" >&2
  exit 1
fi
exit 0
HOOK
chmod +x "$TARGET/.git/hooks/pre-commit"
CONTENT='leak BADTOKEN in the file' run_case reworkcred
check_result target_precommit_failed fail reworkcred
assert_eq '"skipped_credential"' "$(printf '%s' "$JSON" | json_field target_precommit.rework)" "credential rework refusal field"
assert_eq "$(calls reworkcred)" 1 "credential hit: engine called exactly once"
# The credential never reaches any brief: there is only one prompt capture (the first run,
# which predates the hook output), and it must not contain the hook's report line.
[ -s "$TEST_TMP/reworkcred.prompt.1" ] || fail "reworkcred prompt capture missing"
assert_not_contains "$(cat "$TEST_TMP/reworkcred.prompt.1")" 'ghp_''ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789' "credential never enters a brief"
assert_not_contains "$(printf '%s' "$JSON" | json_field target_precommit.tail)" 'ghp_''ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789' "credential redacted from the display tail"

# (j) brief preamble: a target repo that ships .githooks/pre-commit gets the four fixed
# reminders at the top of the implementer brief, in order, before the brief body.
new_target preamble
mkdir -p "$TARGET/.githooks"
printf '#!/usr/bin/env bash\nexit 0\n' > "$TARGET/.githooks/pre-commit"; chmod +x "$TARGET/.githooks/pre-commit"
run_case preamble
check_result committed absent preamble
_p="$TEST_TMP/preamble.prompt.1"
[ -s "$_p" ] || fail "preamble prompt capture missing"
assert_contains "$(cat "$_p")" 'HARNESS DIRECTIVE' "preamble prompt keeps the runner directive"
_briefline=$(grep -nF 'make a small edit' "$_p" | head -1 | cut -d: -f1)
_prev=0
for m in 'home-directory paths' 'tmp-residue-registry.json' 'executable bit' 'sync-codex-plugin-skills.sh'; do
  l=$(grep -nF -- "$m" "$_p" | head -1 | cut -d: -f1)
  [ -n "$l" ] || fail "preamble prompt missing reminder: $m"
  [ "$l" -gt "$_prev" ] || fail "preamble reminders out of order at: $m"
  [ "$l" -lt "$_briefline" ] || fail "preamble reminder lands after the brief body: $m"
  _prev=$l
done

# (k) review fix 1: the credential gate scans the hook's FULL output BEFORE the raw
# tail is cut. A hit that sits outside the last TARGET_PRECOMMIT_REWORK_TAIL_MAX (8192)
# bytes — invisible to a scan of the tail copy alone — must refuse the rework:
# skipped_credential, the engine runs once, and no second brief is ever sent.
new_target reworkfullcred
mkdir -p "$TARGET/.git/hooks"
cat > "$TARGET/.git/hooks/pre-commit" <<'HOOK'
#!/usr/bin/env bash
printf 'pre-commit: staged content leaks key %s%s in the file\n' 'ghp_' 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
head -c 9000 /dev/zero | tr '\0' ' '
printf '\n'
exit 1
HOOK
chmod +x "$TARGET/.git/hooks/pre-commit"
CONTENT='leak the marker' CONTENT2='leak the marker again' run_case reworkfullcred
check_result target_precommit_failed fail reworkfullcred
assert_eq '"skipped_credential"' "$(printf '%s' "$JSON" | json_field target_precommit.rework)" "full-output credential hit refuses the rework"
assert_eq "$(calls reworkfullcred)" 1 "full-output credential hit: engine called exactly once"
assert_file_absent "$TEST_TMP/reworkfullcred.prompt.2" "no second brief was sent after a full-output credential hit"
assert_not_contains "$(printf '%s' "$JSON" | json_field target_precommit.tail)" 'ghp_''ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789' "credential redacted from the display tail"

# (o) review fix 4: a binary-classified file is still scanned as text.
new_target reworkbinarycred
mkdir -p "$TARGET/.git/hooks" "$TARGET/.git/info"
printf '* binary\n' > "$TARGET/.git/info/attributes"
cat > "$TARGET/.git/hooks/pre-commit" <<'HOOK'
#!/usr/bin/env bash
echo 'pre-commit: blocked for the test' >&2
exit 1
HOOK
chmod +x "$TARGET/.git/hooks/pre-commit"
CONTENT="key ghp_""ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789" CONTENT2='clean' run_case reworkbinarycred
check_result target_precommit_failed fail reworkbinarycred
assert_eq '"skipped_credential"' "$(printf '%s' "$JSON" | json_field target_precommit.rework)" "binary-classified credential refuses the rework"
assert_eq "$(calls reworkbinarycred)" 1 "binary-classified credential: engine called exactly once"

# (l) review fix 2: the scanner failing is not a clean scan. With the pattern module
# missing (node exits non-zero instead of the clean zero-hit code) the gate must refuse
# exactly like a hit: no rework, the engine runs once.
new_target reworkscannerrc
mkdir -p "$TARGET/.git/hooks"
cat > "$TARGET/.git/hooks/pre-commit" <<'HOOK'
#!/usr/bin/env bash
if git diff --cached | grep -q BADTOKEN; then
  echo "pre-commit: staged content contains BADTOKEN" >&2
  exit 1
fi
exit 0
HOOK
chmod +x "$TARGET/.git/hooks/pre-commit"
CONTENT='leak BADTOKEN in the file' AUTOPILOT_TARGET_PRECOMMIT_SECRET_PATTERNS_FILE="$TEST_TMP/missing-patterns.js" run_case reworkscannerrc
check_result target_precommit_failed fail reworkscannerrc
assert_eq '"skipped_credential"' "$(printf '%s' "$JSON" | json_field target_precommit.rework)" "scanner failure refuses the rework"
assert_eq "$(calls reworkscannerrc)" 1 "scanner failure: engine called exactly once"
assert_file_absent "$TEST_TMP/reworkscannerrc.prompt.2" "no second brief was sent after a scanner failure"

# (m) review fix 3: a rework that disarms the check must not pass it. The second check
# reports absent (the hook no longer exists) — the result stays target_precommit_failed
# with the FIRST check's block info, and the rework is recorded unverifiable, never null.
new_target reworkabsent
mkdir -p "$TARGET/.git/hooks"
cat > "$TARGET/.git/hooks/pre-commit" <<'HOOK'
#!/usr/bin/env bash
if git diff --cached | grep -q BADTOKEN; then
  echo "pre-commit: staged content contains BADTOKEN" >&2
  exit 1
fi
exit 0
HOOK
chmod +x "$TARGET/.git/hooks/pre-commit"
cat > "$TEST_TMP/reworkabsent.action2" <<ACT
rm -f "$TARGET/.git/hooks/pre-commit"
ACT
CONTENT='add BADTOKEN to the file' CONTENT2='clean edit' run_case reworkabsent
assert_eq '"target_precommit_failed"' "$(printf '%s' "$JSON" | json_field status)" "absent second check keeps the run failed"
assert_eq '"fail"' "$(printf '%s' "$JSON" | json_field target_precommit.status)" "absent second check: first check status is preserved"
assert_eq '1' "$(printf '%s' "$JSON" | json_field target_precommit.rc)" "absent second check: first check rc is preserved"
assert_eq '".git/hooks/pre-commit"' "$(printf '%s' "$JSON" | json_field target_precommit.hook)" "absent second check: first check hook is preserved"
assert_eq '"unverifiable"' "$(printf '%s' "$JSON" | json_field target_precommit.rework)" "absent second check records unverifiable, not null"
case "$(printf '%s' "$JSON" | json_field error)" in *".git/hooks/pre-commit"*" fail (rc="*) : ;; *) fail "first block info missing from error: $(printf '%s' "$JSON" | json_field error)" ;; esac
assert_eq "$(calls reworkabsent)" 2 "rework ran, then the check came back absent"

# (n) same disarm via the setting: the second check reports skipped (the target
# pre-commit turned off between checks) — same preserved failure, unverifiable rework.
new_target reworkskipped
mkdir -p "$TARGET/.git/hooks"
cat > "$TARGET/.git/hooks/pre-commit" <<'HOOK'
#!/usr/bin/env bash
if git diff --cached | grep -q BADTOKEN; then
  echo "pre-commit: staged content contains BADTOKEN" >&2
  exit 1
fi
exit 0
HOOK
chmod +x "$TARGET/.git/hooks/pre-commit"
cat > "$TEST_TMP/reworkskipped.action2" <<ACT
mkdir -p "$HOME/.autopilot"
printf '{"target_precommit":"off"}\n' > "$HOME/.autopilot/config.json"
ACT
CONTENT='add BADTOKEN to the file' CONTENT2='clean edit' run_case reworkskipped
assert_eq '"target_precommit_failed"' "$(printf '%s' "$JSON" | json_field status)" "skipped second check keeps the run failed"
assert_eq '"fail"' "$(printf '%s' "$JSON" | json_field target_precommit.status)" "skipped second check: first check status is preserved"
assert_eq '"unverifiable"' "$(printf '%s' "$JSON" | json_field target_precommit.rework)" "skipped second check records unverifiable, not null"
assert_eq "$(calls reworkskipped)" 2 "rework ran, then the check came back skipped"

finalize_test
