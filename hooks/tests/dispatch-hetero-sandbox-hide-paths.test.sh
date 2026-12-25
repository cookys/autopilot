#!/usr/bin/env bash
# isolation-exempt: 需要真的 bwrap，隔離裡不能再開一層
# dispatch-hetero-sandbox-hide-paths.test.sh — AUTOPILOT_SANDBOX_HIDE_PATHS masks
# extra absolute paths in the bwrap SANDBOX_ARGV, re-binds protected paths after
# the masks, and fails closed on bad values. Unset leaves the argv unchanged.
# Uses only temporary HOME / fake dirs; never reads real home or credential paths.
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
install_cli_sentinels

SCRIPT="$REPO_ROOT/scripts/dispatch-hetero.sh"
FNS="$TEST_TMP/hide-paths-fns.sh"
: > "$FNS"
for f in current_runner_name sandbox_setup; do
  awk -v f="$f" '$0 == f "() {" {p=1} p {print} p && $0 == "}" {exit}' "$SCRIPT" >> "$FNS"
done
grep -q '^sandbox_setup() {' "$FNS" || fail "could not extract sandbox_setup"

# The cc-shim prompt move into $SANDBOX_TMP must retarget CCSHIM_PROMPT_ARG
# (the value actually passed to the engine) when it still names the original
# temp file, leave an exam-mode sealed path alone, and leave both variables
# and the original file untouched when the copy fails. Extracted from the
# cc-shim bwrap branch and run without bwrap.
PROMPT_MOVE="$TEST_TMP/prompt-move.sh"
awk '/^    if \[ -n "\$\{SANDBOX_TMP:-\}" \] && \[ -f "\$CCSHIM_PROMPT_FILE" \]; then$/ {p=1} p {print} p && /^    fi$/ {exit}' "$SCRIPT" > "$PROMPT_MOVE"
grep -q '_ccshim_prompt_sbx' "$PROMPT_MOVE" || fail "could not extract the cc-shim prompt-move block"
# Plain sandbox dispatch: ARG follows FILE into $SANDBOX_TMP.
prompt_case_plain() {
  (
    seal_runner_prompt_bytes() { return 0; }
    SANDBOX_TMP="$TEST_TMP/pm-plain"; mkdir -p "$SANDBOX_TMP"
    CCSHIM_PROMPT_FILE="$TEST_TMP/pm-plain-old"; printf 'PROMPT_BODY\n' > "$CCSHIM_PROMPT_FILE"
    CCSHIM_PROMPT_ARG="$CCSHIM_PROMPT_FILE"
    . "$PROMPT_MOVE"
    [ "$CCSHIM_PROMPT_ARG" = "$CCSHIM_PROMPT_FILE" ] || exit 11
    [ -n "$CCSHIM_PROMPT_FILE" ] && [ "$CCSHIM_PROMPT_FILE" != "$TEST_TMP/pm-plain-old" ] || exit 12
    [ ! -e "$TEST_TMP/pm-plain-old" ] || exit 13
    [ "$(cat "$CCSHIM_PROMPT_FILE")" = "PROMPT_BODY" ] || exit 14
  )
}
prompt_case_plain || fail "prompt move: CCSHIM_PROMPT_ARG must follow the moved file"
__TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
# Exam mode: CCSHIM_PROMPT_ARG is the sealed /run path and must stay put.
prompt_case_exam() {
  (
    seal_runner_prompt_bytes() { return 0; }
    SANDBOX_TMP="$TEST_TMP/pm-exam"; mkdir -p "$SANDBOX_TMP"
    CCSHIM_PROMPT_FILE="$TEST_TMP/pm-exam-old"; printf 'PROMPT_BODY\n' > "$CCSHIM_PROMPT_FILE"
    CCSHIM_PROMPT_ARG="/run/ccshim-prompt"
    . "$PROMPT_MOVE"
    [ "$CCSHIM_PROMPT_ARG" = "/run/ccshim-prompt" ] || exit 11
    [ -n "$CCSHIM_PROMPT_FILE" ] && [ "$CCSHIM_PROMPT_FILE" != "$TEST_TMP/pm-exam-old" ] || exit 12
    [ ! -e "$TEST_TMP/pm-exam-old" ] || exit 13
  )
}
prompt_case_exam || fail "prompt move: exam sealed path must not be retargeted"
__TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
# Failed copy (seal rejects the moved bytes): both variables keep the original
# path and the original file is not deleted.
prompt_case_fail() {
  (
    seal_runner_prompt_bytes() { return 1; }
    SANDBOX_TMP="$TEST_TMP/pm-fail"; mkdir -p "$SANDBOX_TMP"
    CCSHIM_PROMPT_FILE="$TEST_TMP/pm-fail-old"; printf 'PROMPT_BODY\n' > "$CCSHIM_PROMPT_FILE"
    CCSHIM_PROMPT_ARG="$CCSHIM_PROMPT_FILE"
    . "$PROMPT_MOVE"
    [ "$CCSHIM_PROMPT_FILE" = "$TEST_TMP/pm-fail-old" ] || exit 11
    [ "$CCSHIM_PROMPT_ARG" = "$TEST_TMP/pm-fail-old" ] || exit 12
    [ -f "$TEST_TMP/pm-fail-old" ] || exit 13
    [ "$(cat "$TEST_TMP/pm-fail-old")" = "PROMPT_BODY" ] || exit 14
  )
}
prompt_case_fail || fail "prompt move: failed copy must leave both variables and the original file untouched"
__TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))

FAKE_HOME="$TEST_TMP/fake-home"
WT_PARENT="$TEST_TMP/parent"
WT_DIR="$WT_PARENT/wt-hide"
HIDDEN="$TEST_TMP/hidden-src"
mkdir -p "$FAKE_HOME" "$WT_DIR" "$HIDDEN/sub"
printf 'SOLUTION_SENTINEL\n' > "$HIDDEN/sub/answer.txt"
git -C "$WT_DIR" init -q -b ab-base 2>/dev/null || git init -q -b ab-base "$WT_DIR"

# build_argv <out-file> <hide-value-or-UNSET>
build_argv() {
  local out="$1" hide="$2"
  (
    export HOME="$FAKE_HOME" WT="$WT_DIR" RUNNER_RESOLVED=1 IS_CCSHIM=1
    unset TMUX_TMPDIR FLEET_READONLY
    if [ "$hide" = "UNSET" ]; then unset AUTOPILOT_SANDBOX_HIDE_PATHS; else export AUTOPILOT_SANDBOX_HIDE_PATHS="$hide"; fi
    . "$FNS"
    sandbox_setup || exit 9
    printf '%s\n' "${SANDBOX_ARGV[@]}"
    rm -rf "$SANDBOX_TMP"
  ) > "$out"
}

BASE="$TEST_TMP/argv-base.txt"
mkdir -p "$FAKE_HOME/.claude"
build_argv "$BASE" "UNSET" || fail "sandbox_setup without hide failed"

# Unset: argv has no mask for the hidden dir.
if grep -qxF -- "$HIDDEN" "$BASE"; then fail "unset: hidden dir leaked into argv"; fi
__TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))

HIDDEN_REAL="$(readlink -m -- "$HIDDEN")"
WT_REAL="$(readlink -m -- "$WT_DIR")"
WT_PARENT_REAL="$(readlink -m -- "$WT_PARENT")"
HIDDEN_ARGV="$TEST_TMP/argv-hidden.txt"
build_argv "$HIDDEN_ARGV" "$HIDDEN" || fail "sandbox_setup with --hide failed"
assert_contains "$(paste -sd' ' "$HIDDEN_ARGV")" "--ro-bind" "hide argv has masks"
# The mask is an empty tmpfs mounted onto the hidden dir (a read-only empty-dir
# bind would make the later --bind of a nested worktree fail: "Can't mkdir ...
# Read-only file system").
python3 - "$HIDDEN_ARGV" "$HIDDEN_REAL" <<'PY' || fail "hide mask missing: dir must be masked with --tmpfs"
import sys
lines = open(sys.argv[1]).read().splitlines()
hidden = sys.argv[2]
ok = any(lines[i] == '--tmpfs' and lines[i+1] == hidden for i in range(len(lines)-1))
sys.exit(0 if ok else 1)
PY
__TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
# Hide masks land FIRST: before the worktree bind, before the login-dir masks.
python3 - "$HIDDEN_ARGV" "$HIDDEN_REAL" "$WT_REAL" "$FAKE_HOME" <<'PY' || fail "hide mask must precede the worktree bind and the login-dir masks"
import sys
lines = open(sys.argv[1]).read().splitlines()
hidden, wt, home = sys.argv[2], sys.argv[3], sys.argv[4]
mask = next((i for i in range(len(lines)-1) if lines[i] == '--tmpfs' and lines[i+1] == hidden), -1)
wtbind = next((i for i in range(len(lines)-2) if lines[i] == '--bind' and lines[i+2] == wt), -1)
login = next((i for i in range(len(lines)-2) if lines[i] in ('--ro-bind', '--bind') and lines[i+2] == home + '/.claude'), -1)
sys.exit(0 if mask >= 0 and wtbind > mask and login > mask else 1)
PY
__TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
# Hide an ancestor of the worktree: mask then the normal worktree bind on top.
ANCESTOR_ARGV="$TEST_TMP/argv-ancestor.txt"
build_argv "$ANCESTOR_ARGV" "$WT_PARENT" || fail "sandbox_setup with ancestor hide failed"
python3 - "$ANCESTOR_ARGV" "$WT_PARENT_REAL" "$WT_REAL" <<'PY' || fail "ancestor hide must mask parent then re-bind worktree"
import sys
lines = open(sys.argv[1]).read().splitlines()
parent, wt = sys.argv[2], sys.argv[3]
mask = next((i for i in range(len(lines)-1) if lines[i] == '--tmpfs' and lines[i+1] == parent), -1)
rebind = max([i for i in range(len(lines)-2) if lines[i] == '--bind' and lines[i+2] == wt], default=-1)
sys.exit(0 if mask >= 0 and rebind > mask else 1)
PY
__TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
# Nested hide paths: the lower one is covered by the upper tmpfs mask, so only
# the upper mask appears (bwrap would otherwise recreate the lower as empty).
NESTED_ARGV="$TEST_TMP/argv-nested.txt"
build_argv "$NESTED_ARGV" "$HIDDEN:$HIDDEN/sub" || fail "sandbox_setup with nested hides failed"
python3 - "$NESTED_ARGV" "$HIDDEN_REAL" <<'PY' || fail "covered lower hide path must be dropped"
import sys
lines = open(sys.argv[1]).read().splitlines()
hidden = sys.argv[2]
masks = [lines[i+1] for i in range(len(lines)-1) if lines[i] == '--tmpfs']
sys.exit(0 if hidden in masks and hidden + '/sub' not in masks else 1)
PY
__TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
# A hidden file keeps the /dev/null read-only bind.
HIDDEN_FILE="$HIDDEN/sub/answer.txt"
FILE_ARGV="$TEST_TMP/argv-file.txt"
build_argv "$FILE_ARGV" "$HIDDEN_FILE" || fail "sandbox_setup with file hide failed"
python3 - "$FILE_ARGV" "$(readlink -m -- "$HIDDEN_FILE")" <<'PY' || fail "file hide must keep the /dev/null ro-bind"
import sys
lines = open(sys.argv[1]).read().splitlines()
target = sys.argv[2]
ok = any(lines[i] == '--ro-bind' and lines[i+1] == '/dev/null' and lines[i+2] == target for i in range(len(lines)-2))
sys.exit(0 if ok else 1)
PY
__TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
# Linked worktree: hiding the parent of the source repo masks both the
# per-worktree admin dir and the shared common dir; both must be re-bound
# read-only (same mode as unhidden), and the source worktree itself must NOT
# be bound back.
SRC_REPO="$TEST_TMP/src-repo"
git init -q -b main "$SRC_REPO" 2>/dev/null || git init -q "$SRC_REPO"
printf 'x\n' > "$SRC_REPO/f.txt"
git -C "$SRC_REPO" add -A
GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@x.invalid GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@x.invalid git -C "$SRC_REPO" commit -q -m seed
LINKED_WT="$TEST_TMP/linked-parent/linked-wt"
git -C "$SRC_REPO" worktree add -q --detach "$LINKED_WT" HEAD
LINKED_ARGV="$TEST_TMP/argv-linked.txt"
( export HOME="$FAKE_HOME" WT="$LINKED_WT" RUNNER_RESOLVED=1 IS_CCSHIM=1
  unset TMUX_TMPDIR FLEET_READONLY
  export AUTOPILOT_SANDBOX_HIDE_PATHS="$TEST_TMP/src-repo"
  . "$FNS"; sandbox_setup || exit 9
  printf '%s\n' "${SANDBOX_ARGV[@]}"; rm -rf "$SANDBOX_TMP" ) > "$LINKED_ARGV" || fail "sandbox_setup with linked-worktree hide failed"
python3 - "$LINKED_ARGV" "$SRC_REPO" "$LINKED_WT" <<'PY' || fail "linked worktree: gitdir and common dir must be ro-rebound, source repo must not"
import subprocess, sys
lines = open(sys.argv[1]).read().splitlines()
def robinds():
    return [lines[i+1] for i in range(len(lines)-2) if lines[i] == '--ro-bind' and lines[i+1] == lines[i+2]]
def bindsrc():
    return [lines[i+1] for i in range(len(lines)-2) if lines[i] == '--bind' and lines[i+1] == lines[i+2]]
linked = sys.argv[3]
gitdir = subprocess.check_output(['git', '-C', linked, 'rev-parse', '--absolute-git-dir'], text=True).strip()
common = subprocess.check_output(['git', '-C', linked, 'rev-parse', '--path-format=absolute', '--git-common-dir'], text=True).strip()
ro = robinds()
# Both the per-worktree admin dir and the shared common dir must be re-bound read-only.
# argv[3] is the linked worktree (argv[2] is the source repo): gitdir/common must
# come from the worktree itself, not from the source repo checkout.
ok = gitdir in ro and common in ro
# The source repo worktree itself must not be bound writable back (argv[2]).
ok = ok and sys.argv[2] not in bindsrc()
sys.exit(0 if ok else 1)
PY
__TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))

# Bad values fail closed.
if build_argv "$TEST_TMP/argv-bad1.txt" "relative/path" 2>/dev/null; then fail "relative hide path must refuse"; fi
__TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
if build_argv "$TEST_TMP/argv-bad2.txt" "$TEST_TMP/does-not-exist" 2>/dev/null; then fail "non-existent hide path must refuse"; fi
__TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
if build_argv "$TEST_TMP/argv-bad3.txt" "$WT_DIR" 2>/dev/null; then fail "hide path equal to the worktree must refuse"; fi
__TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
if build_argv "$TEST_TMP/argv-bad4.txt" "$WT_DIR/sub" 2>/dev/null; then fail "hide path inside the worktree must refuse"; fi
__TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
# Hiding a $HOME subdir is allowed (the login-dir masks still land after the hide
# masks), and hiding a PATH dir is allowed (the dispatch just fails to find tools).
HOME_SUB="$FAKE_HOME/private"; mkdir -p "$HOME_SUB"
build_argv "$TEST_TMP/argv-home-sub.txt" "$HOME_SUB" || fail "sandbox_setup with home-subdir hide failed"
__TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
build_argv "$TEST_TMP/argv-path-dir.txt" "/usr/bin" || fail "sandbox_setup with PATH-dir hide failed"
__TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
# A hide path holding glob characters is split literally (IFS=: read -r -a),
# never glob-expanded: a sibling whose name the pattern would match stays
# unmasked, and only the named dir gets the tmpfs.
GLOB_DIR1="$TEST_TMP/glob*dir"
GLOB_DIR2="$TEST_TMP/glob*Xdir"
mkdir -p "$GLOB_DIR1" "$GLOB_DIR2"
build_argv "$TEST_TMP/argv-glob.txt" "$GLOB_DIR1" || fail "sandbox_setup with glob-char hide failed"
python3 - "$TEST_TMP/argv-glob.txt" "$GLOB_DIR1" "$GLOB_DIR2" <<'PY' || fail "glob-char hide path must be masked literally, never expanded"
import sys
lines = open(sys.argv[1]).read().splitlines()
g1, g2 = sys.argv[2], sys.argv[3]
masks = [lines[i+1] for i in range(len(lines)-1) if lines[i] == '--tmpfs']
sys.exit(0 if g1 in masks and g2 not in masks else 1)
PY
__TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
# opencode with hide paths refuses instead of silently dispatching unmasked.
if ( export HOME="$FAKE_HOME" WT="$WT_DIR" RUNNER_RESOLVED=1 IS_OPENCODE=1 AUTOPILOT_SANDBOX_HIDE_PATHS="$HIDDEN"; . "$FNS"; sandbox_setup ) 2>"$TEST_TMP/oc-err"; then
  fail "opencode with hide paths must refuse"
fi
grep -q "opencode" "$TEST_TMP/oc-err" || fail "opencode refusal must print the reason"
__TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
# Exam mode also builds its own isolation argv, so hide paths refuse there too.
if ( export HOME="$FAKE_HOME" WT="$WT_DIR" RUNNER_RESOLVED=1 IS_OPENCODE=0 SANDBOX_ROOT=exam AUTOPILOT_SANDBOX_HIDE_PATHS="$HIDDEN"; . "$FNS"; sandbox_setup ) 2>"$TEST_TMP/exam-err"; then
  fail "exam mode with hide paths must refuse"
fi
grep -q "opencode" "$TEST_TMP/exam-err" || fail "exam refusal must print the reason"
grep -q "exam mode" "$TEST_TMP/exam-err" || fail "exam refusal must name exam mode"
__TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
# Unset argv is deterministic once the per-run scratch dir name is normalized,
# and carries no hide masks.
build_argv "$TEST_TMP/argv-base2.txt" "UNSET" || fail "second unset sandbox_setup failed"
python3 - "$BASE" "$TEST_TMP/argv-base2.txt" <<'PY' || fail "unset argv must be identical across runs (modulo scratch dir)"
import sys, re
def norm(p):
    lines = open(p).read().splitlines()
    return [re.sub(r'dispatch-hetero-sandbox-[A-Za-z0-9_.-]*', 'dispatch-hetero-sandbox-X', l) for l in lines]
sys.exit(0 if norm(sys.argv[1]) == norm(sys.argv[2]) else 1)
PY
__TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))

# Hide paths set but the final sandbox is not bwrap: refuse before any engine
# runs (a silently unmasked dispatch would leak the hidden path). Without hide
# paths, --sandbox off keeps dispatching as before.
printf 'Fleet-Task: 01ARZ3NDEKTSV4RRFFQ69G5FAV\ngate check\n' > "$TEST_TMP/gate-prompt.txt"
git -C "$WT_DIR" -c user.name=t -c user.email=t@t commit -q --allow-empty -m gate-base 2>/dev/null || true
mkdir -p "$TEST_TMP/wts"
if (cd "$WT_DIR" && timeout 90 env HOME="$FAKE_HOME" AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off AUTOPILOT_ENDPOINTS_ENV="$FAKE_HOME/.autopilot/endpoints.env" AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL="http://127.0.0.1:9" AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN="fake" AUTOPILOT_SANDBOX_HIDE_PATHS="$HIDDEN" "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --no-campaign --runner cc-shim --model qwen-local --endpoint unlisted_ep --sandbox off --worktree-parent "$TEST_TMP/wts" --prompt-file "$TEST_TMP/gate-prompt.txt" --context-window off --branch "feat/rb-gate-off" >"$TEST_TMP/gate-out" 2>"$TEST_TMP/gate-err" < /dev/null); then
  fail "hide paths with --sandbox off must be refused"
fi
assert_contains "$(cat "$TEST_TMP/gate-out" "$TEST_TMP/gate-err")" 'AUTOPILOT_SANDBOX_HIDE_PATHS is set but --sandbox resolved to' "hide+off refusal names the reason"
assert_contains "$(cat "$TEST_TMP/gate-out" "$TEST_TMP/gate-err")" "precondition_failed" "hide+off refusal is a precondition failure"
# No engine was called: the cc-shim sentinel marker stays absent, and the fake
# claude never wrote anything into the repo.
[ ! -f "$CLI_SENTINEL_MARKER" ] || fail "hide+off must refuse before any engine call"
__TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
# Control: without hide paths, --sandbox off proceeds past the guard (it may
# fail later on the unreachable endpoint, but never on the hide guard).
(cd "$WT_DIR" && timeout 90 env -u AUTOPILOT_SANDBOX_HIDE_PATHS HOME="$FAKE_HOME" AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off AUTOPILOT_ENDPOINTS_ENV="$FAKE_HOME/.autopilot/endpoints.env" AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL="http://127.0.0.1:9" AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN="fake" "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --no-campaign --runner cc-shim --model qwen-local --endpoint unlisted_ep --sandbox off --worktree-parent "$TEST_TMP/wts" --prompt-file "$TEST_TMP/gate-prompt.txt" --context-window off --branch "feat/rb-gate-off-unset" >"$TEST_TMP/gate-out2" 2>"$TEST_TMP/gate-err2" < /dev/null) || true
if grep -q "AUTOPILOT_SANDBOX_HIDE_PATHS is set but" "$TEST_TMP/gate-out2" "$TEST_TMP/gate-err2"; then
  fail "unset hide paths must not trip the hide+sandbox guard"
fi
__TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))

# Real bwrap: masked file unreadable, worktree writable.
if command -v bwrap >/dev/null 2>&1 && timeout 30 bwrap --ro-bind / / --dev /dev --proc /proc true >/dev/null 2>&1; then
  # The real dispatches below need a worktree parent and a source repo with a
  # base commit on develop; the argv-only sections above only needed an init.
  mkdir -p "$TEST_TMP/wts"
  git -C "$WT_DIR" -c user.name=t -c user.email=t@t commit -q --allow-empty -m base || fail "seeding base commit in $WT_DIR failed"
  git -C "$WT_DIR" branch develop || fail "creating develop branch in $WT_DIR failed"
  # Print the dispatch result JSON's `error` field (stdout's last JSON line)
  # when a real dispatch fails: stderr alone hides the precondition reason.
  dispatch_error_from() {
    local out="$1" err=""
    err="$(node -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>{const ls=s.split("\n").map(l=>l.trim()).filter(l=>l.startsWith("{"));for(let i=ls.length-1;i>=0;i--){try{const o=JSON.parse(ls[i]);if(typeof o.error==="string"&&o.error.trim()){process.stdout.write("dispatch error: "+o.error);return}}catch{}}})' < "$out" 2>/dev/null || true)"
    if [ -n "$err" ]; then printf '%s; ' "$err"; fi
    printf '%s' "$(tail -c 300 "$2" 2>/dev/null || true)"
  }
  # A hide path that no longer exists (it vanished after the run started, e.g.
  # cleaned by another cell) is an environment problem: refused with
  # die_precondition BEFORE any worktree exists, so the caller records
  # precondition_failed and can rerun the same cell instead of failing it.
  VANISH_WTS="$TEST_TMP/wts-vanish"
  mkdir -p "$VANISH_WTS"
  printf 'Fleet-Task: 01ARZ3NDEKTSV4RRFFQ69G5FAV\nvanished hide\n' > "$TEST_TMP/vanish-prompt.txt"
  if (cd "$WT_DIR" && timeout 90 env HOME="$FAKE_HOME" AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off AUTOPILOT_ENDPOINTS_ENV="$FAKE_HOME/.autopilot/endpoints.env" AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL="http://127.0.0.1:9" AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN="fake" AUTOPILOT_SANDBOX_HIDE_PATHS="$TEST_TMP/never-existed-hide" "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --no-campaign --runner cc-shim --model qwen-local --endpoint qwen_local --sandbox bwrap --worktree-parent "$VANISH_WTS" --prompt-file "$TEST_TMP/vanish-prompt.txt" --context-window off --branch "feat/rb-vanish" >"$TEST_TMP/vanish-out" 2>"$TEST_TMP/vanish-err" < /dev/null); then
    fail "non-existent hide path must refuse the dispatch"
  fi
  assert_contains "$(cat "$TEST_TMP/vanish-out" "$TEST_TMP/vanish-err")" "precondition_failed" "vanished hide path refuses with precondition_failed"
  assert_contains "$(cat "$TEST_TMP/vanish-out" "$TEST_TMP/vanish-err")" "environment problem" "vanished hide path refusal names it an environment problem"
  assert_contains "$(cat "$TEST_TMP/vanish-out" "$TEST_TMP/vanish-err")" "$TEST_TMP/never-existed-hide" "vanished hide path refusal names the path"
  [ -z "$(ls -A "$VANISH_WTS")" ] || fail "vanished hide path must refuse before any worktree is created"
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
  REAL_BIN="$TEST_TMP/real-bin"; mkdir -p "$REAL_BIN"
  cat > "$REAL_BIN/claude" <<EOS
#!/usr/bin/env bash
cat >/dev/null
if [ -r "$HIDDEN/sub/answer.txt" ]; then echo READ_OK; else echo READ_BLOCKED; fi > hide-probe.txt
printf '%s' '{"type":"result","is_error":false,"result":"ok"}'
EOS
  chmod +x "$REAL_BIN/claude"
  RB_OUT="$TEST_TMP/rb-out"; RB_ERR="$TEST_TMP/rb-err"
  printf 'Fleet-Task: 01ARZ3NDEKTSV4RRFFQ69G5FAV\nupdate repo file\n' > "$TEST_TMP/prompt.txt"
  (cd "$WT_DIR" && timeout 90 env PATH="$REAL_BIN:$PATH" HOME="$FAKE_HOME" AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off AUTOPILOT_ENDPOINTS_ENV="$FAKE_HOME/.autopilot/endpoints.env" AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL="http://127.0.0.1:9" AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN="fake" AUTOPILOT_SANDBOX_HIDE_PATHS="$HIDDEN" "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --no-campaign --runner cc-shim --model qwen-local --endpoint qwen_local --sandbox bwrap --worktree-parent "$TEST_TMP/wts" --prompt-file "$TEST_TMP/prompt.txt" --context-window off --branch "feat/rb-hide" >"$RB_OUT" 2>"$RB_ERR" < /dev/null) || fail "real bwrap hide dispatch failed: $(dispatch_error_from "$RB_OUT" "$RB_ERR")"
  assert_contains "$(git -C "$WT_DIR" show 'feat/rb-hide:hide-probe.txt' 2>/dev/null || true)" "READ_BLOCKED" "real bwrap: hidden file unreadable inside sandbox"

  # Fake login dirs under a fake HOME, with a hide path set: the login-dir masks
  # still apply (they land after the hide masks), so the files stay unreadable.
  # Hiding $HOME itself re-binds it writable afterwards only if the masks follow;
  # here hide a sibling dir to prove the masks are not undone by the hide block.
  mkdir -p "$FAKE_HOME/.claude" "$FAKE_HOME/.ssh" "$FAKE_HOME/.autopilot"
  printf 'LOGIN_SECRET\n' > "$FAKE_HOME/.claude/credentials.json"
  printf 'LOGIN_SECRET\n' > "$FAKE_HOME/.ssh/id_ed25519"
  mkdir -p "$TEST_TMP/home-sibling"
  cat > "$REAL_BIN/claude" <<EOS
#!/usr/bin/env bash
cat >/dev/null
if [ -r "$FAKE_HOME/.claude/credentials.json" ]; then echo LOGIN_LEAK; else echo LOGIN_HIDDEN; fi > login-probe.txt
if [ -r "$FAKE_HOME/.ssh/id_ed25519" ]; then echo SSH_LEAK; else echo SSH_HIDDEN; fi >> login-probe.txt
printf '%s' '{"type":"result","is_error":false,"result":"ok"}'
EOS
  chmod +x "$REAL_BIN/claude"
  (cd "$WT_DIR" && timeout 90 env PATH="$REAL_BIN:$PATH" HOME="$FAKE_HOME" AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off AUTOPILOT_ENDPOINTS_ENV="$FAKE_HOME/.autopilot/endpoints.env" AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL="http://127.0.0.1:9" AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN="fake" AUTOPILOT_SANDBOX_HIDE_PATHS="$TEST_TMP/home-sibling" "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --no-campaign --runner cc-shim --model qwen-local --endpoint qwen_local --sandbox bwrap --worktree-parent "$TEST_TMP/wts" --prompt-file "$TEST_TMP/prompt.txt" --context-window off --branch "feat/rb-login" >"$TEST_TMP/rb-out2" 2>"$TEST_TMP/rb-err2" < /dev/null) || fail "real bwrap login-mask dispatch failed: $(dispatch_error_from "$TEST_TMP/rb-out2" "$TEST_TMP/rb-err2")"
  assert_contains "$(git -C "$WT_DIR" show 'feat/rb-login:login-probe.txt' 2>/dev/null || true)" "LOGIN_HIDDEN" "real bwrap: .claude stays hidden with hide paths set"
  assert_contains "$(git -C "$WT_DIR" show 'feat/rb-login:login-probe.txt' 2>/dev/null || true)" "SSH_HIDDEN" "real bwrap: .ssh stays hidden with hide paths set"
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))

  # Hiding a $HOME subdir and hiding the worktree's parent both dispatch fine and
  # leave the worktree writable.
  for spec in "$FAKE_HOME/private|feat/rb-home-sub" "$WT_PARENT|feat/rb-ancestor"; do
    hide_path="${spec%%|*}"; branch="${spec##*|}"
    cat > "$REAL_BIN/claude" <<EOS
#!/usr/bin/env bash
cat >/dev/null
if printf w > write-probe.txt 2>/dev/null && [ -f write-probe.txt ]; then echo WRITABLE; else echo NOT_WRITABLE; fi > write-probe-result.txt
printf '%s' '{"type":"result","is_error":false,"result":"ok"}'
EOS
    chmod +x "$REAL_BIN/claude"
    (cd "$WT_DIR" && timeout 90 env PATH="$REAL_BIN:$PATH" HOME="$FAKE_HOME" AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off AUTOPILOT_ENDPOINTS_ENV="$FAKE_HOME/.autopilot/endpoints.env" AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL="http://127.0.0.1:9" AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN="fake" AUTOPILOT_SANDBOX_HIDE_PATHS="$hide_path" "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --no-campaign --runner cc-shim --model qwen-local --endpoint qwen_local --sandbox bwrap --worktree-parent "$TEST_TMP/wts" --prompt-file "$TEST_TMP/prompt.txt" --context-window off --branch "$branch" >"$TEST_TMP/rb-out3" 2>"$TEST_TMP/rb-err3" < /dev/null) || fail "real bwrap dispatch with hide $hide_path failed: $(dispatch_error_from "$TEST_TMP/rb-out3" "$TEST_TMP/rb-err3")"
    assert_contains "$(git -C "$WT_DIR" show "$branch:write-probe-result.txt" 2>/dev/null || true)" "WRITABLE" "real bwrap: worktree writable with hide $hide_path"
    __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
  done
  # Hiding the worktree's upper directory: the worktree stays writable, git
  # still commits, and a sibling file under the hidden parent is unreadable.
  printf 'SIBLING_SENTINEL\n' > "$WT_PARENT/sibling-secret.txt"
  cat > "$REAL_BIN/claude" <<EOS
#!/usr/bin/env bash
cat >/dev/null
if [ -r "$WT_PARENT/sibling-secret.txt" ]; then echo SIBLING_LEAK; else echo SIBLING_HIDDEN; fi > ancestor-probe.txt
printf 'ancestor-commit\n' > ancestor-commit.txt
printf '%s' '{"type":"result","is_error":false,"result":"ok"}'
EOS
  chmod +x "$REAL_BIN/claude"
  (cd "$WT_DIR" && timeout 90 env PATH="$REAL_BIN:$PATH" HOME="$FAKE_HOME" AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off AUTOPILOT_ENDPOINTS_ENV="$FAKE_HOME/.autopilot/endpoints.env" AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL="http://127.0.0.1:9" AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN="fake" AUTOPILOT_SANDBOX_HIDE_PATHS="$WT_PARENT" "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --no-campaign --runner cc-shim --model qwen-local --endpoint qwen_local --sandbox bwrap --worktree-parent "$TEST_TMP/wts" --prompt-file "$TEST_TMP/prompt.txt" --context-window off --branch "feat/rb-ancestor-git" >"$TEST_TMP/rb-out4" 2>"$TEST_TMP/rb-err4" < /dev/null) || fail "real bwrap dispatch hiding the worktree parent failed: $(dispatch_error_from "$TEST_TMP/rb-out4" "$TEST_TMP/rb-err4")"
  assert_contains "$(git -C "$WT_DIR" show 'feat/rb-ancestor-git:ancestor-probe.txt' 2>/dev/null || true)" "SIBLING_HIDDEN" "real bwrap: sibling file under hidden parent unreadable"
  assert_contains "$(git -C "$WT_DIR" show 'feat/rb-ancestor-git:ancestor-commit.txt' 2>/dev/null || true)" "ancestor-commit" "real bwrap: git still commits with worktree parent hidden"
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
  # Hiding the caller's TMPDIR itself: the cc-shim prompt file is created in
  # TMPDIR, so hiding it must not strand the prompt. The dispatch moves the
  # prompt into $SANDBOX_TMP (the envelope's home); the fake claude must still
  # read the combined prompt from stdin and answer, and the TMPDIR mask must
  # still hide the caller's own file under it. TMPDIR is a sibling of the
  # worktree parent so hiding it cannot mask the worktree or $SANDBOX_TMP.
  TMPDIR_HIDE="$TEST_TMP/caller-tmpdir"; mkdir -p "$TMPDIR_HIDE"
  printf 'TMPDIR_SENTINEL\n' > "$TMPDIR_HIDE/secret.txt"
  cat > "$REAL_BIN/claude" <<EOS
#!/usr/bin/env bash
prompt=\$(cat)
if printf '%s' "\$prompt" | grep -q 'update repo file'; then echo PROMPT_READ; else echo PROMPT_MISSING; fi > tmpdir-probe.txt
if [ -r "$TMPDIR_HIDE/secret.txt" ]; then echo TMPDIR_LEAK; else echo TMPDIR_HIDDEN; fi >> tmpdir-probe.txt
printf '%s' '{"type":"result","is_error":false,"result":"ok"}'
EOS
  chmod +x "$REAL_BIN/claude"
  (cd "$WT_DIR" && timeout 90 env TMPDIR="$TMPDIR_HIDE" PATH="$REAL_BIN:$PATH" HOME="$FAKE_HOME" AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off AUTOPILOT_ENDPOINTS_ENV="$FAKE_HOME/.autopilot/endpoints.env" AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL="http://127.0.0.1:9" AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN="fake" AUTOPILOT_SANDBOX_HIDE_PATHS="$TMPDIR_HIDE" "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --no-campaign --runner cc-shim --model qwen-local --endpoint qwen_local --sandbox bwrap --worktree-parent "$TEST_TMP/wts" --prompt-file "$TEST_TMP/prompt.txt" --context-window off --branch "feat/rb-tmpdir-hide" >"$TEST_TMP/rb-out5" 2>"$TEST_TMP/rb-err5" < /dev/null) || fail "real bwrap dispatch hiding TMPDIR failed: $(dispatch_error_from "$TEST_TMP/rb-out5" "$TEST_TMP/rb-err5")"
  assert_contains "$(git -C "$WT_DIR" show 'feat/rb-tmpdir-hide:tmpdir-probe.txt' 2>/dev/null || true)" "PROMPT_READ" "real bwrap: prompt readable with TMPDIR hidden"
  assert_contains "$(git -C "$WT_DIR" show 'feat/rb-tmpdir-hide:tmpdir-probe.txt' 2>/dev/null || true)" "TMPDIR_HIDDEN" "real bwrap: caller TMPDIR still masked when it is a hide path"
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
  # No hide paths set: the sandbox dispatch must still succeed and the engine
  # must actually read the prompt. The prompt file is moved into $SANDBOX_TMP
  # before spawn; if only CCSHIM_PROMPT_FILE (not CCSHIM_PROMPT_ARG) is updated,
  # the inner shell opens the deleted original path and every such dispatch fails.
  cat > "$REAL_BIN/claude" <<EOS
#!/usr/bin/env bash
prompt=\$(cat)
if printf '%s' "\$prompt" | grep -q 'update repo file'; then echo PROMPT_READ; else echo PROMPT_MISSING; fi > no-hide-probe.txt
printf '%s' '{"type":"result","is_error":false,"result":"ok"}'
EOS
  chmod +x "$REAL_BIN/claude"
  (cd "$WT_DIR" && timeout 90 env -u AUTOPILOT_SANDBOX_HIDE_PATHS PATH="$REAL_BIN:$PATH" HOME="$FAKE_HOME" AUTOPILOT_TEST_CN_GATE_OFF=1 AUTOPILOT_ENDPOINT_PREPROBE=off AUTOPILOT_ENDPOINTS_ENV="$FAKE_HOME/.autopilot/endpoints.env" AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL="http://127.0.0.1:9" AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN="fake" "$SCRIPT" --no-verify-tip --no-verify-reason test-stub-scores-own-output --no-campaign --runner cc-shim --model qwen-local --endpoint qwen_local --sandbox bwrap --worktree-parent "$TEST_TMP/wts" --prompt-file "$TEST_TMP/prompt.txt" --context-window off --branch "feat/rb-no-hide" >"$TEST_TMP/rb-out6" 2>"$TEST_TMP/rb-err6" < /dev/null) || fail "real bwrap dispatch without hide paths failed: $(dispatch_error_from "$TEST_TMP/rb-out6" "$TEST_TMP/rb-err6")"
  assert_contains "$(git -C "$WT_DIR" show 'feat/rb-no-hide:no-hide-probe.txt' 2>/dev/null || true)" "PROMPT_READ" "real bwrap: engine reads the prompt with no hide paths set"
  __TEST_PASS_COUNT=$((__TEST_PASS_COUNT + 1))
else
  echo "SKIP: real bwrap userns unavailable in this sandbox; argv-level negative controls verified"
fi

finalize_test
