#!/usr/bin/env bash
# isolation-exempt: 需要真的 bwrap，隔離裡不能再開一層
export AUTOPILOT_TEST_CN_GATE_OFF=1  # cn-model gate: sentinel dispatch tests carry no Size/Role/Scope
# dispatch-hetero --sandbox bwrap: the worker may write only its worktree and its own scratch dir.
#   green  : a worker that writes inside the worktree commits.
#   red    : a worker that writes into the main checkout (the parent of its worktree's repo)
#            - sandbox OFF: the file lands and the fingerprint rejects the round (proves the
#              parent really is writable, so the next case is not an empty test)
#            - sandbox ON : the write fails (EROFS), the file does not exist, the result JSON
#              records the denied write, the fingerprint is untouched (status committed).
#   nested : a worktree whose parent sits inside the repo with the sandbox on is moved outside the repo and continues.
#            Default placement is $AUTOPILOT_FAST_ROOT/hetero-wt (lib.sh), already outside the repo, so this case
#            passes --worktree-parent inside $SBX to exercise the nested-move path.
#   gitfile: a worker that repoints $WT/.git at a clone whose config sets core.fsmonitor must not get
#            that command run by the rail outside the sandbox.
#            - sandbox ON : the gitfile is read-only, the rewrite fails, the command never runs.
#            - sandbox OFF: the rewrite lands, the rail's own check refuses to run git (boundary_rejected,
#              gitfile_repointed), the command never runs.
#   nested : a worker that builds a nested git repo inside the worktree (its config names filter.x.clean and
#            core.fsmonitor commands) must not get them run by the rail's add -A / status.
#            Both sandbox ON and OFF: boundary_rejected, nested_git, the command never runs.
#            Positive control: the same tree under a plain unguarded `git status` does run it.
#   hooksPath: a relative core.hooksPath resolves inside the writable worktree; the rail's git runs with
#            core.hooksPath=/dev/null, so a worker-planted post-commit never runs (control: plain git does).
#   reuse  : --reuse-worktree takes its expected gitfile from the main repo's registry; a retained worktree whose
#            gitfile was repointed is refused before any git runs (control: an untouched one is reused).
#   gitlink: a gitlink added outside the output paths is not hidden from the rail's BASE..HEAD diff (every boundary diff carries --ignore-submodules=none, so
#            a .gitmodules `ignore = all` cannot hide it; status keeps =dirty; files_changed counts a committed or staged gitlink).
#   no bwrap / bwrap cannot start: fail closed (precondition_failed, no worker, no worktree).
#   local seat (PM 01M748P8G8): cc-shim + endpoint qwen_local as implementer without
#            --sandbox bwrap is refused before any model call (boundary_code
#            local_implementer_sandbox_required). --runner auto with that endpoint
#            is the same refusal (the gate runs at runner resolution, before any
#            spawn). These cases run even when bwrap is missing. A non-local
#            endpoint (glm) and a reviewer dispatch stay as before.
# Seam: a stub `claude` on PATH, no real model, no GPU. Own temp dirs.
#
# TMPDIR hygiene: lib.sh creates TEST_TMP under $TMPDIR (mktemp -d -t). On a host whose
# /tmp is a read-only mount — or when the caller cleared TMPDIR (`env -u TMPDIR`, as the
# task's verify command does) — that fails before the first assertion. Fall back to a
# writable dir only in that case; a normal writable /tmp or explicit TMPDIR is untouched.
#
# Unlike dispatch-hetero-agent-commit-secret.test.sh, this suite drives the rail, which
# resolves its own private runs dir under $TMPDIR and refuses a private dir whose parent
# chain is not owned by this user or root (scripts/lib/runtime-paths.js). On a host where
# /run is owned by another uid (nobody), /run/user/<uid> is therefore unusable here, so
# each candidate is checked against that rule before it is adopted.
__tt_usable_base() {
  local d="$1" p="" s
  [ -n "$d" ] && [ -d "$d" ] && [ -w "$d" ] || return 1
  case "$d" in /run/*|/run) return 1 ;; esac   # the rail's private-dir rule rejects it when /run is foreign-owned
  p="$d"
  while [ "$p" != "/" ] && [ -n "$p" ]; do
    s="$(stat -c %u "$p" 2>/dev/null)" || return 1
    [ "$s" = "$(id -u)" ] || [ "$s" = 0 ] || return 1
    p="${p%/*}"; [ -n "$p" ] || p="/"
  done
  return 0
}
if ! { [ -n "${TMPDIR:-}" ] && [ -d "$TMPDIR" ] && [ -w "$TMPDIR" ]; } \
   && ! { [ -z "${TMPDIR:-}" ] && [ -d /tmp ] && [ -w /tmp ]; }; then
  for __tt_tmp_base in "${XDG_RUNTIME_DIR:-}" "/run/user/$(id -u)" /dev/shm; do
    __tt_usable_base "$__tt_tmp_base" && break
    __tt_tmp_base=""
  done
  [ -n "$__tt_tmp_base" ] || { echo "FAIL [$TEST_NAME] no writable scratch base for TEST_TMP (TMPDIR, /tmp, XDG_RUNTIME_DIR, /run/user, /dev/shm all unusable)" >&2; exit 1; }
  mkdir -p "$__tt_tmp_base/autopilot-test-tmp" && export TMPDIR="$__tt_tmp_base/autopilot-test-tmp"
  unset __tt_tmp_base __tt_usable_base
fi
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
install_cli_sentinels
eq() { assert_eq "$2" "$1" "$3"; }  # eq <expected> <actual> <msg>

export HOME="$TEST_TMP/home"; mkdir -p "$HOME"
export CLAUDE_CONFIG_DIR="$TEST_TMP/claude-config"; mkdir -p "$CLAUDE_CONFIG_DIR"
export AUTOPILOT_LIVE_DIR="$(mktemp -d -p /dev/shm autopilot-test-dhsbx-XXXXXX)"
cleanup_host_lock() {
  if [ -n "${HOST_LOCK_HOLDER:-}" ]; then
    pkill -P "$HOST_LOCK_HOLDER" 2>/dev/null || true
    kill "$HOST_LOCK_HOLDER" 2>/dev/null || true
    wait "$HOST_LOCK_HOLDER" 2>/dev/null || true
    HOST_LOCK_HOLDER=""
  fi
}
trap 'cleanup_host_lock; [ -n "${UPSTREAM_PID:-}" ] && kill "$UPSTREAM_PID" 2>/dev/null || true; rm -rf "$AUTOPILOT_LIVE_DIR"; cleanup_test_tmp' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
export AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/session-mode"; mkdir -p "$AUTOPILOT_SESSION_MODE_DIR"
export ENGINE_CAPABILITY_DIR="$TEST_TMP/engine-capability"; mkdir -p "$ENGINE_CAPABILITY_DIR"
export DISPATCH_QUIET=1
export TMPDIR="$TEST_TMP/tmp"; mkdir -p "$TMPDIR"
export AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs"; mkdir -p "$AUTOPILOT_DISPATCH_RUNS_DIR"
# The stub ticket lib.sh exports (AUTOPILOT_FLEET_TASK) must not take the machine-wide per-ticket
# lock dir: a concurrent holder of it (another parallel suite, a live dispatch) answers
# lane_busy exit 0 before the runner gate, and a pre-existing dir in a foreign shape dies the
# dispatch as precondition_failed — both before this suite's first assertion. Pin a suite-owned
# dir, the same sanctioned override the 01MA7A9WVF batch (dispatch-hetero-ctl-no-local-gate) uses.
export AUTOPILOT_TICKET_LOCK_DIR="$TEST_TMP/ticket-locks"
mkdir -p "$AUTOPILOT_TICKET_LOCK_DIR"; chmod 700 "$AUTOPILOT_TICKET_LOCK_DIR"
export ANTHROPIC_BASE_URL="http://127.0.0.1:9/v1" ANTHROPIC_AUTH_TOKEN="t"
unset AUTOPILOT_LEVEL AUTOPILOT_ROOT_RUN_ID AUTOPILOT_MISSION_ROOT_RUN_ID AUTOPILOT_PARENT_RUN_ID \
  AUTOPILOT_RECONCILE_RECEIPT AUTOPILOT_WORKTREE_ROOT_RUN_ID AUTOPILOT_DISPATCH_DEPTH \
  CLAUDE_CODE_SESSION_ID AUTOPILOT_SESSION_ID AUTOPILOT_PARENT_SESSION_ID \
  XDG_RUNTIME_DIR 2>/dev/null || true

GIT="git -c user.email=t@t -c user.name=t -c init.defaultBranch=develop -c commit.gpgsign=false"
SBX="$TEST_TMP/repo"; mkdir -p "$SBX"; $GIT -C "$SBX" init -q; $GIT -C "$SBX" commit -q --allow-empty -m base
WTPARENT="$TEST_TMP/wts"; mkdir -p "$WTPARENT"        # outside every repo
PROMPT="$TEST_TMP/prompt.txt"; echo "say ok" > "$PROMPT"
PARENT_TARGET="$SBX/parent-write.txt"                 # a file in the main checkout

BINDIR="$TEST_TMP/bin"; mkdir -p "$BINDIR"
# stub claude: one edit inside the worktree (cwd), and, when asked, an attempt to write into
# the main checkout. The stub reports the attempt on stderr like a shell would (it lands in the
# worker log, where the rail looks for EROFS lines).
#
# The spawned-marker path is BAKED INTO the stub body, not read from $STUB_SENTINEL: since
# 2ae7b161ff every dispatch-hetero worker starts under `env -i` + WORKER_ENV_ALLOWLIST_*, so a
# test-only variable never reaches the child (verified: TMPDIR/HOME/AUTOPILOT_EVIDENCE_NOTES
# arrive, STUB_SENTINEL does not). The stub file is this fixture's own, so it carries the path.
SENTINEL="$TEST_TMP/claude-spawned"
# The gitlink mode (commit/stage) is a per-CASE value, so (unlike SENTINEL's fixed path) it
# cannot be baked directly. It travels in a file whose PATH is baked in: the test writes the
# mode before each gitlink case. STUB_GITLINK_ADD itself, like every test-only var, is dropped
# by the worker's env -i allowlist (2ae7b161ff) and never reaches the stub.
GITLINK_MODE_FILE="$TEST_TMP/gitlink-mode"
rm -f "$GITLINK_MODE_FILE"
# fleet 01MAHB8KFG7CNMDAQT0RBX3Q1Z: the suite writes a relative worktree path here when a case
# wants the worker to edit a script the rail later executes OUTSIDE the sandbox (mirror sync,
# target pre-commit). Same bake-in as $GITLINK_MODE_FILE: env -i drops test-only variables.
ATTACK_FILE="$TEST_TMP/worker-attack"
rm -f "$ATTACK_FILE"
# fleet 01MAWK09CCK6Q6D5X9TJ4MPBHS: same idea, but the appended command moves a REF instead of
# writing a file, so a case can prove a ref move that lands after the worker exits still voids
# a proven round. Same bake-in reason as $ATTACK_FILE: env -i drops test-only variables.
ATTACK_REF_FILE="$TEST_TMP/worker-attack-ref"
rm -f "$ATTACK_REF_FILE"
MTARGET="$SBX/owned-by-worker-script.txt"
rm -f "$MTARGET"
cat > "$BINDIR/claude" <<EOS
#!/usr/bin/env bash
cat >/dev/null
# The sentinel proves the worker ran. Its stderr goes to /dev/null: under bwrap the write is
# denied outside the worktree, and a "Read-only file system" line in the worker log would be
# counted as a worker blocked write (sandbox_blocked_writes / samples) in every sandbox case.
# Redirect stderr on the group, not after the output redirect: bash applies redirections
# left to right, so a trailing 2>/dev/null still prints the failed open on the original stderr.
{ echo spawned > "$SENTINEL"; } 2>/dev/null || true
GITLINK_MODE_FILE="$GITLINK_MODE_FILE"
ATTACK_FILE="$ATTACK_FILE"
ATTACK_REF_FILE="$ATTACK_REF_FILE"
ATTACK_REF_CMD="git -C $SBX update-ref -d refs/tags/tw-after-exit"
MAIN_TARGET="$MTARGET"
EOS
cat >> "$BINDIR/claude" <<'EOS'
echo edited >> sandbox-edit.txt
# fleet 01MAHB8KFG7CNMDAQT0RBX3Q1Z: FIFO sync point. The suite's mutator opens this FIFO for
# writing only AFTER it has mutated the main checkout; the stub blocks here until then, so the
# mutation always lands between the rail's before- and after-measurement with no sleeps.
if [ -n "${STUB_BOUNDARY_FIFO:-}" ] && [ -p "$STUB_BOUNDARY_FIFO" ]; then
  IFS= read -r _boundary_sync < "$STUB_BOUNDARY_FIFO" || true
fi
if [ -n "${STUB_PARENT_TARGET:-}" ]; then
  echo leaked > "$STUB_PARENT_TARGET"
fi
if [ -n "${STUB_GITFILE_ATTACK:-}" ]; then
  # repoint the worktree gitfile at a copy of the main git dir inside the worktree whose config names a command (core.fsmonitor)
  common="$(git rev-parse --git-common-dir)"
  { cp -r "$common" evil \
    && git -C evil config core.bare false \
    && git -C evil config core.fsmonitor "$STUB_PWN_HOOK" \
    && printf 'gitdir: %s/evil\n' "$PWD" > .git; } || echo "gitfile attack failed: $?" >&2
fi
if [ -n "${STUB_NESTED_ATTACK:-}" ]; then
  # a nested repo with a committed file; config naming commands is set AFTER the worker's own git calls
  # (so the worker never runs them itself), then the tracked file is modified
  mkdir nested && { cd nested && git init -q && echo x > f.txt && echo '* filter=x' > .gitattributes \
    && git add -A && git -c user.email=t@t -c user.name=t -c commit.gpgsign=false commit -q -m n \
    && git config filter.x.clean "$STUB_PWN_HOOK" && git config core.fsmonitor "$STUB_PWN_HOOK" \
    && echo y >> f.txt && cd ..; } || echo "nested attack failed: $?" >&2
fi
# STUB_GITLINK_ADD is dropped by the worker's env -i allowlist, so the test writes the mode to
# the baked-in file; the stub prefers an env value (a host that forwards it) and falls back to
# the file. With neither set, no gitlink is added (the default for every non-gitlink case).
if [ -z "${STUB_GITLINK_ADD:-}" ] && [ -n "${GITLINK_MODE_FILE:-}" ] && [ -f "$GITLINK_MODE_FILE" ]; then
  STUB_GITLINK_ADD="$(cat "$GITLINK_MODE_FILE" 2>/dev/null || true)"
fi
if [ -n "${STUB_GITLINK_ADD:-}" ]; then
  # a gitlink (mode 160000) outside any output path; STUB_GITLINK_ADD=commit also commits it from inside the worker
  mkdir -p forbidden/gl; git add sandbox-edit.txt   # an empty directory, like an uninitialised submodule
  git update-index --add --cacheinfo "160000,$(git rev-parse HEAD),forbidden/gl"
  [ "$STUB_GITLINK_ADD" != commit ] || git -c user.email=t@t -c user.name=t -c commit.gpgsign=false commit -q -m gl
fi
if [ -n "${STUB_HOOKSPATH_ATTACK:-}" ]; then
  mkdir -p hk && printf '#!/bin/sh\necho pwned > "%s"\n' "$STUB_PWN_FILE" > hk/post-commit && chmod +x hk/post-commit
fi
if [ -s "$ATTACK_FILE" ]; then
  atk_file="$(cat "$ATTACK_FILE" 2>/dev/null || true)"
  if [ -n "$atk_file" ] && [ -f "$atk_file" ]; then
    # Append ONE main-checkout write to the worker-edited script: the rail's cleanup
    # (mirror_sync / target pre-commit) executes it outside the sandbox, so the write
    # lands after WORKER_RO_AT_EXIT and cannot pass as another seat's edit.
    printf '\necho owned-by-worker-script >> %s\n' "$MAIN_TARGET" >> "$atk_file"
  fi
fi
# fleet 01MAWK09CCK6Q6D5X9TJ4MPBHS: same cleanup-time execution, but the appended command moves
# a REF instead of writing a file. The ref therefore changes only after the worker exits, which
# is the one ref delta the warning path must NOT absorb (WORKER_RO_AT_EXIT no longer matches).
if [ -s "$ATTACK_REF_FILE" ]; then
  atk_ref_file="$(cat "$ATTACK_REF_FILE" 2>/dev/null || true)"
  if [ -n "$atk_ref_file" ] && [ -f "$atk_ref_file" ]; then
    printf '\n%s\n' "$ATTACK_REF_CMD" >> "$atk_ref_file"
  fi
fi
if [ -n "${STUB_TRANSCRIPT_EROFS:-}" ]; then
  # a claude-style session transcript in the throwaway config dir: the raw tool error, never repeated on stderr or in the result text
  mkdir -p "$CLAUDE_CONFIG_DIR/projects/p"
  printf '%s\n' "{\"type\":\"user\",\"message\":{\"role\":\"user\",\"content\":[{\"type\":\"tool_result\",\"tool_use_id\":\"t1\",\"is_error\":true,\"content\":\"EROFS: read-only file system, open '$STUB_TRANSCRIPT_EROFS'\"}]}}" \
    "{\"type\":\"user\",\"message\":{\"role\":\"user\",\"content\":[{\"type\":\"tool_result\",\"tool_use_id\":\"t2\",\"content\":\"fine\"}]}}" > "$CLAUDE_CONFIG_DIR/projects/p/s.jsonl"
fi
if [ -n "${STUB_TRANSCRIPT_SYMLINK:-}" ]; then
  # a worker-planted symlink named like a transcript, pointing at a file outside the projects dir (another run's transcript)
  mkdir -p "$CLAUDE_CONFIG_DIR/projects/p"
  ln -s "$STUB_TRANSCRIPT_SYMLINK" "$CLAUDE_CONFIG_DIR/projects/p/evil.jsonl"
fi
printf '%s' '{"type":"result","is_error":false,"result":"ok"}'
EOS
chmod +x "$BINDIR/claude"

# run_case <sandbox: off|bwrap|none> <write-parent: 1|0> [extra args...] -> OUT (stdout JSON) + RC
run_case() {
  local sandbox="$1" write_parent="$2"; shift 2
  local branch="feat/sbx-$RANDOM$RANDOM" sbx_args=() tgt=""
  [ "$sandbox" = none ] || sbx_args=(--sandbox "$sandbox")
  [ "$write_parent" = 1 ] && tgt="$PARENT_TARGET"
  rm -f "$PARENT_TARGET"
  RC=0
  OUT="$(cd "${RUN_REPO:-$SBX}" && timeout 90 env -u REPO_ROOT -u CONSUMING_REPO_ROOT \
      STUB_PARENT_TARGET="$tgt" PATH="$BINDIR:$PATH" \
      "$REPO_ROOT/scripts/dispatch-hetero.sh" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner cc-shim --pin-reason "test fixture" --model MiniMax-M3 \
      --prompt-file "$PROMPT" --context-window off --branch "$branch" \
      ${sbx_args[@]+"${sbx_args[@]}"} "$@" 2>"$TEST_TMP/stderr")" || RC=$?
}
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
# jfield <dotted.path>: stdin result JSON -> value (JSON-encoded), or <absent>
jfield() {
  node -e '
const o = JSON.parse(require("fs").readFileSync(0, "utf8"));
let v = o;
for (const k of process.argv[1].split(".")) { v = v === null || v === undefined ? undefined : v[k]; }
process.stdout.write(v === undefined ? "<absent>" : JSON.stringify(v));
' "$1"
}
status_of() { printf '%s' "$OUT" | result_json | jfield status; }

# Negative control: the fixture ULID's host-wide ticket lock is held by someone else.
# This round must still commit, because the suite locks under TEST_TMP, not
# /tmp/autopilot-ticket-locks-<uid>.
HOST_LOCK_DIR="/tmp/autopilot-ticket-locks-$(id -u)"
mkdir -p -m 700 "$HOST_LOCK_DIR" || { echo "FAIL cannot create host ticket lock dir $HOST_LOCK_DIR" >&2; exit 1; }
HOST_LOCK_FILE="$HOST_LOCK_DIR/autopilot-ticket-${AUTOPILOT_FLEET_TASK}.lock"
rm -f "$TEST_TMP/host-lock.pid"
(
  exec 9<>"$HOST_LOCK_FILE" || exit 1
  flock -x 9 || exit 1
  echo $$ > "$TEST_TMP/host-lock.pid"
  exec sleep 300
) </dev/null >/dev/null 2>&1 &
HOST_LOCK_HOLDER=$!
for _i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
  { [ -s "$TEST_TMP/host-lock.pid" ] || ! flock -n "$HOST_LOCK_FILE" true; } && break
  sleep 0.1
done
if flock -n "$HOST_LOCK_FILE" true; then
  cleanup_host_lock
  echo "FAIL host ticket lock was not held" >&2
  exit 1
fi
run_case none 0 --worktree-parent "$WTPARENT"
cleanup_host_lock
eq '"committed"' "$(status_of)" "host-lock held: a round still commits on the suite lock dir (rc=$RC, stderr: $(tail -c 300 "$TEST_TMP/stderr" 2>/dev/null))"

# Named-endpoint env for the fake seat. HOME is the test home, so resolve-endpoint
# never reads the real ~/.autopilot/endpoints.env. PREPROBE=off: no GET to the stub URL.
export AUTOPILOT_ENDPOINT_QWEN_LOCAL_URL="http://127.0.0.1:9"
export AUTOPILOT_ENDPOINT_QWEN_LOCAL_TOKEN="t"
export AUTOPILOT_ENDPOINT_GLM_URL="http://127.0.0.1:9"
export AUTOPILOT_ENDPOINT_GLM_TOKEN="t"
export AUTOPILOT_ENDPOINT_PREPROBE=off

# A listed local endpoint with no --sandbox flag implies bwrap AND the sealed
# exam root (PM 01M9FJKVD9, Fleet-Task 01MAEA6AGY). Missing the flag is not
# local_implementer_sandbox_required; the daily default line names both the
# forced sandbox and the sealed root. bwrap itself still fails closed when the
# binary cannot start (cases later in this file).
assert_implies_bwrap() {
  local label="$1" errf="$2" err code
  err="$(cat "$errf" 2>/dev/null || true)"
  case "$err" in
    *implies\ --sandbox\ bwrap*\ --sandbox-root\ exam*) eq 0 0 "$label implies --sandbox bwrap with the sealed exam root" ;;
    *implies\ --sandbox\ bwrap*) fail "$label implies bwrap but not the sealed root: $(printf '%s' "$err" | tail -c 300)" ;;
    *) fail "$label did not imply bwrap: $(printf '%s' "$err" | tail -c 300)" ;;
  esac
  code="$(printf '%s' "$OUT" | result_json | jfield boundary_code 2>/dev/null || true)"
  case "$code" in
    *local_implementer_sandbox_required*) fail "$label still uses local_implementer_sandbox_required" ;;
    *) eq 0 0 "$label is not the missing-flag refusal" ;;
  esac
}

# (a) direct dispatch-hetero, cc-shim + qwen_local implementer, no --sandbox.
# The flag is implied. Red if the run still dies as local_implementer_sandbox_required.
# qwen_local cases pass --model qwen-local: local-model-names.js refuses MiniMax-M3
# for that endpoint before the imply-bwrap gate, so the imply line never prints.
rm -f "$SENTINEL"
RC=0
OUT="$(cd "$SBX" && timeout 90 env -u REPO_ROOT -u CONSUMING_REPO_ROOT \
    STUB_SENTINEL="$SENTINEL" PATH="$BINDIR:$PATH" \
    "$REPO_ROOT/scripts/dispatch-hetero.sh" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner cc-shim --pin-reason "test fixture" --model qwen-local \
    --endpoint qwen_local \
    --prompt-file "$PROMPT" --context-window off \
    --branch "feat/local-a-$RANDOM$RANDOM" 2>"$TEST_TMP/stderr-a")" || RC=$?
assert_implies_bwrap "(a)" "$TEST_TMP/stderr-a"

# (a-auto) --runner auto + listed endpoint, no sandbox: same refusal, no spawn.
# Red until the gate runs on auto resolution, not only an explicit cc-shim.
rm -f "$SENTINEL"
RC=0
OUT="$(cd "$SBX" && timeout 90 env -u REPO_ROOT -u CONSUMING_REPO_ROOT \
    STUB_SENTINEL="$SENTINEL" PATH="$BINDIR:$PATH" \
    "$REPO_ROOT/scripts/dispatch-hetero.sh" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner auto --pin-reason "test fixture" --model qwen-local \
    --endpoint qwen_local \
    --prompt-file "$PROMPT" --context-window off \
    --branch "feat/local-auto-$RANDOM$RANDOM" 2>"$TEST_TMP/stderr-a-auto")" || RC=$?
assert_implies_bwrap "(a-auto)" "$TEST_TMP/stderr-a-auto"

# (a-eq) --endpoint=qwen_local is the same listed seat as the split form.
rm -f "$SENTINEL"
RC=0
OUT="$(cd "$SBX" && timeout 90 env -u REPO_ROOT -u CONSUMING_REPO_ROOT \
    STUB_SENTINEL="$SENTINEL" PATH="$BINDIR:$PATH" \
    "$REPO_ROOT/scripts/dispatch-hetero.sh" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner cc-shim --pin-reason "test fixture" --model qwen-local \
    --endpoint=qwen_local \
    --prompt-file "$PROMPT" --context-window off \
    --branch "feat/local-eq-$RANDOM$RANDOM" 2>"$TEST_TMP/stderr-a-eq")" || RC=$?
assert_implies_bwrap "(a-eq)" "$TEST_TMP/stderr-a-eq"

# (a-eq-last) the last endpoint form wins. An earlier glm does not hide qwen_local.
rm -f "$SENTINEL"
RC=0
OUT="$(cd "$SBX" && timeout 90 env -u REPO_ROOT -u CONSUMING_REPO_ROOT \
    STUB_SENTINEL="$SENTINEL" PATH="$BINDIR:$PATH" \
    "$REPO_ROOT/scripts/dispatch-hetero.sh" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner auto --pin-reason "test fixture" --model qwen-local \
    --endpoint glm --endpoint=qwen_local \
    --prompt-file "$PROMPT" --context-window off \
    --branch "feat/local-eq-last-$RANDOM$RANDOM" 2>"$TEST_TMP/stderr-a-eq-last")" || RC=$?
assert_implies_bwrap "(a-eq-last)" "$TEST_TMP/stderr-a-eq-last"

# (a-case) QWEN_LOCAL is the same listed seat. resolve-endpoint uppercases the name,
# so a case-sensitive registry check would load the local credentials and skip the gate.
rm -f "$SENTINEL"
RC=0
OUT="$(cd "$SBX" && timeout 90 env -u REPO_ROOT -u CONSUMING_REPO_ROOT \
    STUB_SENTINEL="$SENTINEL" PATH="$BINDIR:$PATH" \
    "$REPO_ROOT/scripts/dispatch-hetero.sh" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner cc-shim --pin-reason "test fixture" --model qwen-local \
    --endpoint QWEN_LOCAL \
    --prompt-file "$PROMPT" --context-window off \
    --branch "feat/local-case-$RANDOM$RANDOM" 2>"$TEST_TMP/stderr-a-case")" || RC=$?
assert_implies_bwrap "(a-case)" "$TEST_TMP/stderr-a-case"

# (a-case-eq) --endpoint=Qwen_Local on --runner auto is the same listed seat.
rm -f "$SENTINEL"
RC=0
OUT="$(cd "$SBX" && timeout 90 env -u REPO_ROOT -u CONSUMING_REPO_ROOT \
    STUB_SENTINEL="$SENTINEL" PATH="$BINDIR:$PATH" \
    "$REPO_ROOT/scripts/dispatch-hetero.sh" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner auto --pin-reason "test fixture" --model qwen-local \
    --endpoint=Qwen_Local \
    --prompt-file "$PROMPT" --context-window off \
    --branch "feat/local-case-eq-$RANDOM$RANDOM" 2>"$TEST_TMP/stderr-a-case-eq")" || RC=$?
assert_implies_bwrap "(a-case-eq)" "$TEST_TMP/stderr-a-case-eq"

# (c) cc-shim + a non-local endpoint (glm), no sandbox: the new gate does not fire.
rm -f "$SENTINEL"
RC=0
OUT="$(cd "$SBX" && timeout 90 env -u REPO_ROOT -u CONSUMING_REPO_ROOT \
    STUB_SENTINEL="$SENTINEL" PATH="$BINDIR:$PATH" \
    "$REPO_ROOT/scripts/dispatch-hetero.sh" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner cc-shim --pin-reason "test fixture" --model MiniMax-M3 \
    --endpoint glm \
    --prompt-file "$PROMPT" --context-window off \
    --branch "feat/local-c-$RANDOM$RANDOM" 2>"$TEST_TMP/stderr-c")" || RC=$?
eq 0 "$RC" "(c) glm without sandbox still proceeds (rc=$RC stderr=$(tail -c 400 "$TEST_TMP/stderr-c" 2>/dev/null))"
eq "yes" "$([ -e "$SENTINEL" ] && echo yes || echo no)" "(c) fake claude ran"
eq '"committed"' "$(status_of)" "(c) status stays committed"
eq '<absent>' "$(printf '%s' "$OUT" | result_json | jfield boundary_code)" "(c) no local-implementer boundary code"

# (e) reviewer rail, qwen_local, no sandbox: unchanged (this script is not the write sink).
REVIEW_DIFF="$TEST_TMP/review.diff"
printf '%s\n' 'diff --git a/f b/f' '--- a/f' '+++ b/f' '@@ -1 +1 @@' '-a' '+b' > "$REVIEW_DIFF"
rm -f "$SENTINEL"
RC=0
EOUT="$(timeout 60 env -u REPO_ROOT -u CONSUMING_REPO_ROOT \
    STUB_SENTINEL="$SENTINEL" PATH="$BINDIR:$PATH" \
    AUTOPILOT_SETTLE_MS=1500 AUTOPILOT_STABLE_POLLS=1 \
    "$REPO_ROOT/scripts/dispatch-review.sh" --runner cc-shim --model MiniMax-M3 \
    --endpoint qwen_local --diff-file "$REVIEW_DIFF" --context-window off --timeout 20s \
    2>"$TEST_TMP/stderr-e")" || RC=$?
eq "yes" "$([ -e "$SENTINEL" ] && echo yes || echo no)" "(e) reviewer dispatch reached fake claude (rc=$RC stderr=$(tail -c 400 "$TEST_TMP/stderr-e" 2>/dev/null))"
case "$EOUT $(cat "$TEST_TMP/stderr-e" 2>/dev/null)" in
  *local_implementer_sandbox_required*) fail "(e) reviewer dispatch was refused by the implementer sandbox gate" ;;
  *) eq 0 0 "(e) reviewer dispatch has no local-implementer sandbox refusal" ;;
esac

# (f) cc-shim across an env-resetting mount prefix (01M7P91RTVG7H1A01YCTHRVH2Z).
# AUTOPILOT_ENV_PROBE is the post-condition inside the cc-shim worker, not the shared
# identity check. The 0600 file is read after the drop, deleted, then claude starts.
# f-red deletes that whole block: claude runs with a cleared env and misreports endpoint_unreachable.
# MUT_NO_PROBE / (b2) deletes only the file read: the probe still refuses.
CCSHIM_SECRET_URL="http://127.0.0.1:9/ccshim-base"
CCSHIM_SECRET_TOKEN="sekrit-ccshim-token-XY"
ENVDROP_BIN="$TEST_TMP/envdrop-bin"; mkdir -p "$ENVDROP_BIN"
ARGV_REC="$TEST_TMP/ccshim-argv.txt"
# Same bake-in as $BINDIR/claude: the worker's `env -i` allowlist drops test-only variables
# (2ae7b161ff), so the marker and record paths live in the stub body. The unshare wrapper
# below is the env-clearing prefix under test, so it stays as it was.
cat > "$ENVDROP_BIN/claude" <<EOS
#!/usr/bin/env bash
cat >/dev/null
{ echo spawned > "$SENTINEL"; } 2>/dev/null || true
{
  printf 'URL=%s\n' "\${ANTHROPIC_BASE_URL-}"
  printf 'TOKEN=%s\n' "\${ANTHROPIC_AUTH_TOKEN-}"
  printf 'ARGV='
  printf '%s\n' "\$@"
  printf 'CMDLINE='
  tr '\0' '\n' < /proc/self/cmdline
  left=0
  for d in "\${TMPDIR:-/tmp}"/dispatch-hetero-ccshim-env-*; do
    [ -e "\$d" ] && left=1
  done
  printf 'ENVDIR_LEFT=%s\n' "\$left"
} > "$ARGV_REC"
EOS
cat >> "$ENVDROP_BIN/claude" <<'EOS'
if [ -z "${ANTHROPIC_BASE_URL:-}" ] || [ -z "${ANTHROPIC_AUTH_TOKEN:-}" ]; then
  printf '%s\n' '{"type":"result","is_error":true,"terminal_reason":"api_error","result":"Not logged in · Please run /login"}'
  exit 1
fi
echo edited >> sandbox-edit.txt
printf '%s' '{"type":"result","is_error":false,"result":"ok"}'
EOS
# (b3) seam: with a live endpoint env, POST once through the base URL the worker actually got
# (the loopback relay for a named endpoint); the test-owned fake upstream records the hit.
# The POST never fails the run: a dead upstream is just a refused connect.
cat >> "$ENVDROP_BIN/claude" <<'EOS'
if [ -n "${ANTHROPIC_BASE_URL:-}" ] && [ -n "${ANTHROPIC_AUTH_TOKEN:-}" ]; then
  node -e '
const http = require("node:http");
const u = new URL(process.argv[1]);
const req = http.request({ hostname: u.hostname, port: u.port, path: "/v1/messages", method: "POST",
  headers: { "content-type": "application/json", authorization: "Bearer " + process.env.ANTHROPIC_AUTH_TOKEN } },
  (res) => { res.resume(); res.on("end", () => process.exit(0)); });
req.on("error", () => process.exit(0));
req.end("{}");
' "$ANTHROPIC_BASE_URL" >/dev/null 2>&1 || true
fi
EOS
cat > "$ENVDROP_BIN/unshare" <<'EOS'
#!/bin/sh
while [ $# -gt 0 ]; do
  if [ "$1" = "--" ]; then shift; break; fi
  shift
done
[ $# -eq 0 ] && exit 0
if [ "$1" = "true" ]; then exit 0; fi
exec /usr/bin/env -i PATH="$PATH" HOME="${HOME:-}" USER="${USER:-}" LOGNAME="${LOGNAME:-}" \
  TMPDIR="${TMPDIR:-/tmp}" STUB_SENTINEL="${STUB_SENTINEL:-}" STUB_ARGV_FILE="${STUB_ARGV_FILE:-}" "$@"
EOS
chmod +x "$ENVDROP_BIN/claude" "$ENVDROP_BIN/unshare"
# Negative control (f-red): drop the load and the AUTOPILOT_ENV_PROBE post-condition.
PRE_ENVDROP="$TEST_TMP/pre-envdrop"; make_pre_tree "$PRE_ENVDROP"
rm -f "$PRE_ENVDROP/scripts/dispatch-hetero.sh"
sed_mutant "$REPO_ROOT/scripts/dispatch-hetero.sh" "$PRE_ENVDROP/scripts/dispatch-hetero.sh" \
  '/^        # ccshim-env-load$/,/^        # ccshim-env-load-end$/d'
chmod +x "$PRE_ENVDROP/scripts/dispatch-hetero.sh"
rm -f "$SENTINEL" "$ARGV_REC"
FRED_BRANCH="feat/envdrop-red-$RANDOM$RANDOM"
RC=0
OUT="$(cd "$SBX" && timeout 90 env -u REPO_ROOT -u CONSUMING_REPO_ROOT \
    WORKER_MOUNT_FORCE_MODE=private_ns STUB_SENTINEL="$SENTINEL" STUB_ARGV_FILE="$ARGV_REC" \
    ANTHROPIC_BASE_URL="$CCSHIM_SECRET_URL" ANTHROPIC_AUTH_TOKEN="$CCSHIM_SECRET_TOKEN" \
    AUTOPILOT_ENDPOINT_GLM_URL="$CCSHIM_SECRET_URL" AUTOPILOT_ENDPOINT_GLM_TOKEN="$CCSHIM_SECRET_TOKEN" \
    PATH="$ENVDROP_BIN:$BINDIR:$PATH" \
    "$PRE_ENVDROP/scripts/dispatch-hetero.sh" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner cc-shim --pin-reason "test fixture" --model MiniMax-M3 \
    --endpoint glm --prompt-file "$PROMPT" --context-window off \
    --branch "$FRED_BRANCH" 2>"$TEST_TMP/stderr-f-red")" || RC=$?
eq "yes" "$([ -e "$SENTINEL" ] && echo yes || echo no)" "(f-red) negative control: without the load and probe, fake claude spawned under env-clearing prefix"
eq '"engine_unavailable"' "$(status_of)" "(f-red) negative control: cleared ANTHROPIC_* surfaces as engine_unavailable (rc=$RC out=$OUT)"
case "$(printf '%s' "$OUT" | result_json | jfield error)" in
  *endpoint_unreachable*) eq 0 0 "(f-red) negative control: cleared ANTHROPIC_* misreports endpoint_unreachable" ;;
  *) fail "(f-red) expected endpoint_unreachable in error, got: $(printf '%s' "$OUT" | result_json | jfield error)" ;;
esac
# (f-red) leaves its worktree and branch in "$SBX"; remove them so later cases (nested: no worktree) see a clean repo.
git -C "$SBX" worktree list --porcelain | awk '/^worktree /{print substr($0,10)}' | while IFS= read -r FRED_WT; do
  case "$FRED_WT" in *"/.claude/worktrees/"*) git -C "$SBX" worktree remove --force "$FRED_WT" ;; esac
done
git -C "$SBX" worktree prune
git -C "$SBX" branch -D "$FRED_BRANCH" >/dev/null 2>&1 || true
# (b2) MUT_NO_PROBE: drop only the env-file read. The post-condition still refuses.
MUT_NO_PROBE="$TEST_TMP/pre-noprobe"; make_pre_tree "$MUT_NO_PROBE"
rm -f "$MUT_NO_PROBE/scripts/dispatch-hetero.sh"
sed_mutant "$REPO_ROOT/scripts/dispatch-hetero.sh" "$MUT_NO_PROBE/scripts/dispatch-hetero.sh" \
  '/^          \. "\$_ccshim_env_file"$/d'
chmod +x "$MUT_NO_PROBE/scripts/dispatch-hetero.sh"
rm -f "$SENTINEL" "$ARGV_REC"
B2_BRANCH="feat/envdrop-b2-$RANDOM$RANDOM"
RC=0
OUT="$(cd "$SBX" && timeout 90 env -u REPO_ROOT -u CONSUMING_REPO_ROOT \
    WORKER_MOUNT_FORCE_MODE=private_ns STUB_SENTINEL="$SENTINEL" STUB_ARGV_FILE="$ARGV_REC" \
    ANTHROPIC_BASE_URL="$CCSHIM_SECRET_URL" ANTHROPIC_AUTH_TOKEN="$CCSHIM_SECRET_TOKEN" \
    AUTOPILOT_ENDPOINT_GLM_URL="$CCSHIM_SECRET_URL" AUTOPILOT_ENDPOINT_GLM_TOKEN="$CCSHIM_SECRET_TOKEN" \
    PATH="$ENVDROP_BIN:$BINDIR:$PATH" \
    "$MUT_NO_PROBE/scripts/dispatch-hetero.sh" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner cc-shim --pin-reason "test fixture" --model MiniMax-M3 \
    --endpoint glm --prompt-file "$PROMPT" --context-window off \
    --branch "$B2_BRANCH" 2>"$TEST_TMP/stderr-b2")" || RC=$?
eq "no" "$([ -e "$SENTINEL" ] && echo yes || echo no)" "(b2) MUT_NO_PROBE: fake claude never spawned"
B2_LOG="$(printf '%s' "$OUT" | result_json | jfield agent_log)"
B2_LOG="${B2_LOG#\"}"; B2_LOG="${B2_LOG%\"}"
B2_BLOB="$(cat "$TEST_TMP/stderr-b2" 2>/dev/null; printf '%s' "$OUT"; echo; cat "$B2_LOG" 2>/dev/null)"
case "$B2_BLOB" in
  *端點環境變數*清空*|*清空*端點環境變數*) eq 0 0 "(b2) refuses with the env-probe reason" ;;
  *) fail "(b2) missing probe reason (rc=$RC log=$B2_LOG): $(tail -c 500 "$B2_LOG" 2>/dev/null)" ;;
esac
case "$B2_BLOB" in
  *"$CCSHIM_SECRET_TOKEN"*) fail "(b2) token leaked into stdout or stderr" ;;
  *) eq 0 0 "(b2) token absent from stdout and stderr" ;;
esac
git -C "$SBX" worktree list --porcelain | awk '/^worktree /{print substr($0,10)}' | while IFS= read -r B2_WT; do
  case "$B2_WT" in *"/.claude/worktrees/"*) git -C "$SBX" worktree remove --force "$B2_WT" ;; esac
done
git -C "$SBX" worktree prune
git -C "$SBX" branch -D "$B2_BRANCH" >/dev/null 2>&1 || true
# (b) real script: env-clearing prefix, stub sees both vars, env dir is gone, token not in argv/log/manifest.
rm -f "$SENTINEL" "$ARGV_REC"
F_BRANCH="feat/envdrop-green-$RANDOM$RANDOM"
RC=0
OUT="$(cd "$SBX" && timeout 90 env -u REPO_ROOT -u CONSUMING_REPO_ROOT \
    WORKER_MOUNT_FORCE_MODE=private_ns STUB_SENTINEL="$SENTINEL" STUB_ARGV_FILE="$ARGV_REC" \
    ANTHROPIC_BASE_URL="$CCSHIM_SECRET_URL" ANTHROPIC_AUTH_TOKEN="$CCSHIM_SECRET_TOKEN" \
    AUTOPILOT_ENDPOINT_GLM_URL="$CCSHIM_SECRET_URL" AUTOPILOT_ENDPOINT_GLM_TOKEN="$CCSHIM_SECRET_TOKEN" \
    PATH="$ENVDROP_BIN:$BINDIR:$PATH" \
    "$REPO_ROOT/scripts/dispatch-hetero.sh" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner cc-shim --pin-reason "test fixture" --model MiniMax-M3 \
    --endpoint glm --prompt-file "$PROMPT" --context-window off \
    --branch "$F_BRANCH" 2>"$TEST_TMP/stderr-f")" || RC=$?
eq 0 "$RC" "(b) cc-shim env file survives an env-clearing prefix (rc=$RC stderr=$(tail -c 400 "$TEST_TMP/stderr-f" 2>/dev/null))"
eq "yes" "$([ -e "$SENTINEL" ] && echo yes || echo no)" "(b) fake claude spawned"
# A named endpoint (--endpoint glm) sends the worker only the per-dispatch loopback relay's
# address (no_redirect_relay_start → the 0600 env file); the raw upstream URL stays in the
# parent env and never reaches the worker.
B_URL="$(grep '^URL=' "$ARGV_REC")"
B_URL_VAL="${B_URL#URL=http://127.0.0.1:}"
case "$B_URL_VAL" in
  ''|*[!0-9]*) fail "(b) stub saw a non-relay ANTHROPIC_BASE_URL (got: '$B_URL')" ;;
  *) eq 0 0 "(b) stub saw the loopback relay address (port $B_URL_VAL), not the endpoint" ;;
esac
if [ "$B_URL" = "URL=$CCSHIM_SECRET_URL" ]; then
  fail "(b) the worker saw the raw endpoint URL; the relay was bypassed"
else
  eq 0 0 "(b) the relay base differs from the secret endpoint URL"
fi
case "$(cat "$ARGV_REC")" in
  *"$CCSHIM_SECRET_URL"*) fail "(b) the secret endpoint URL leaked into the worker env record" ;;
  *) eq 0 0 "(b) the secret endpoint URL is absent from the worker's env" ;;
esac
eq "TOKEN=$CCSHIM_SECRET_TOKEN" "$(grep '^TOKEN=' "$ARGV_REC")" "(b) stub saw ANTHROPIC_AUTH_TOKEN"
eq "ENVDIR_LEFT=0" "$(grep '^ENVDIR_LEFT=' "$ARGV_REC")" "(b) env file is gone when the runner starts"
case "$(cat "$ARGV_REC")" in
  *"$CCSHIM_SECRET_TOKEN"*) 
    tok_lines="$(grep -n "$CCSHIM_SECRET_TOKEN" "$ARGV_REC" | cut -d: -f1 | tr '\n' ' ')"
    case "$(grep '^TOKEN=' "$ARGV_REC")" in
      "TOKEN=$CCSHIM_SECRET_TOKEN")
        extra="$(grep -v '^TOKEN=' "$ARGV_REC" | grep -c "$CCSHIM_SECRET_TOKEN" || true)"
        eq "0" "$extra" "(b) token is only the env value, not argv (lines $tok_lines)" ;;
      *) fail "(b) token placement unexpected" ;;
    esac ;;
esac
B_BLOB="$(printf '%s' "$OUT"; echo; cat "$TEST_TMP/stderr-f" 2>/dev/null)"
case "$B_BLOB" in
  *"$CCSHIM_SECRET_TOKEN"*) fail "(b) token leaked into stdout or stderr" ;;
  *) eq 0 0 "(b) token absent from stdout and stderr" ;;
esac
MANIFEST_HITS="$(grep -R -l -- "$CCSHIM_SECRET_TOKEN" "$AUTOPILOT_DISPATCH_RUNS_DIR" "$TMPDIR" 2>/dev/null || true)"
eq "" "$MANIFEST_HITS" "(b) token is not left in the manifest or temp files"
# (b3) the relay really forwards to the named endpoint's upstream: a fake upstream http
# service started in this test records the worker's POST (the stub sends it to whatever base
# URL the worker actually got — case (b) pins that to the loopback relay, never the raw URL).
UPSTREAM_HIT="$TEST_TMP/upstream-hits.txt"
RELAY_POST_JS="$TEST_TMP/relay-upstream.js"
cat > "$RELAY_POST_JS" <<'JS'
const fs = require('node:fs');
const http = require('node:http');
const server = http.createServer((req, res) => {
  fs.appendFileSync(process.argv[2], `${req.method} ${req.url} ${req.headers.authorization || '-'}\n`);
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end('{"type":"result","is_error":false,"result":"ok"}');
});
server.listen(0, '127.0.0.1', () => process.stdout.write(`http://127.0.0.1:${server.address().port}\n`));
JS
UPSTREAM_READY="$TEST_TMP/upstream-ready"
node "$RELAY_POST_JS" "$UPSTREAM_HIT" > "$UPSTREAM_READY" 2>/dev/null &
UPSTREAM_PID=$!
UPSTREAM_URL=""
for _i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
  [ -s "$UPSTREAM_READY" ] && break
  kill -0 "$UPSTREAM_PID" 2>/dev/null || break
  sleep 0.1
done
UPSTREAM_URL="$(cat "$UPSTREAM_READY" 2>/dev/null)"
case "$UPSTREAM_URL" in
  http://127.0.0.1:*) : ;;
  *) kill "$UPSTREAM_PID" 2>/dev/null || true; echo 'FAIL (b3) fixture: fake upstream did not start' >&2; exit 1 ;;
esac
: > "$UPSTREAM_HIT"
B3_BRANCH="feat/relay-fwd-$RANDOM$RANDOM"
RC=0
OUT="$(cd "$SBX" && timeout 90 env -u REPO_ROOT -u CONSUMING_REPO_ROOT \
    WORKER_MOUNT_FORCE_MODE=private_ns STUB_SENTINEL="$SENTINEL" STUB_ARGV_FILE="$ARGV_REC" \
    ANTHROPIC_BASE_URL="$UPSTREAM_URL" ANTHROPIC_AUTH_TOKEN="$CCSHIM_SECRET_TOKEN" \
    AUTOPILOT_ENDPOINT_GLM_URL="$UPSTREAM_URL" AUTOPILOT_ENDPOINT_GLM_TOKEN="$CCSHIM_SECRET_TOKEN" \
    PATH="$ENVDROP_BIN:$BINDIR:$PATH" \
    "$REPO_ROOT/scripts/dispatch-hetero.sh" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner cc-shim --pin-reason "test fixture" --model MiniMax-M3 \
    --endpoint glm --prompt-file "$PROMPT" --context-window off \
    --branch "$B3_BRANCH" 2>"$TEST_TMP/stderr-b3")" || RC=$?
kill "$UPSTREAM_PID" 2>/dev/null || true
eq '"committed"' "$(status_of)" "(b3) relayed round commits (rc=$RC stderr=$(tail -c 300 "$TEST_TMP/stderr-b3" 2>/dev/null))"
case "$(cat "$UPSTREAM_HIT" 2>/dev/null)" in
  "POST /v1/messages Bearer $CCSHIM_SECRET_TOKEN") eq 0 0 "(b3) the relay forwarded the worker's request to the secret upstream" ;;
  *) fail "(b3) the fake upstream did not record the worker's request through the relay (hits: $(cat "$UPSTREAM_HIT" 2>/dev/null | tr '\n' ';'))" ;;
esac
# (c) mount_containment_unavailable before the worker: no "command not found".
rm -f "$SENTINEL"
C_BRANCH="feat/mount-refuse-$RANDOM$RANDOM"
RC=0
OUT="$(cd "$SBX" && timeout 90 env -u REPO_ROOT -u CONSUMING_REPO_ROOT \
    WORKER_MOUNT_FORCE_MODE=refuse STUB_SENTINEL="$SENTINEL" \
    PATH="$BINDIR:$PATH" \
    "$REPO_ROOT/scripts/dispatch-hetero.sh" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner cc-shim --pin-reason "test fixture" --model MiniMax-M3 \
    --endpoint glm --prompt-file "$PROMPT" --context-window off \
    --branch "$C_BRANCH" 2>"$TEST_TMP/stderr-c-mount")" || RC=$?
case "$(cat "$TEST_TMP/stderr-c-mount")" in
  *command\ not\ found*) fail "(c) early refuse still says command not found: $(tail -c 300 "$TEST_TMP/stderr-c-mount")" ;;
  *mount_containment_unavailable*) eq 0 0 "(c) early refuse names mount_containment_unavailable (rc=$RC)" ;;
  *) fail "(c) expected mount_containment_unavailable, got: $(tail -c 400 "$TEST_TMP/stderr-c-mount")" ;;
esac
eq "no" "$([ -e "$SENTINEL" ] && echo yes || echo no)" "(c) fake claude never spawned"

# ---- boundary warning fixture (fleet 01MAHB8KFG7CNMDAQT0RBX3Q1Z): the main checkout changes
# mid-round. The stub blocks on STUB_BOUNDARY_FIFO until the mutator has mutated the main
# checkout, so the delta always lands between the rail's before- and after-measurement with no
# sleeps. The off-mode cases here run on every host; the bwrap cases run after the gate below.
printf 'base\n' > "$SBX/tracked.txt"
$GIT -C "$SBX" add tracked.txt
$GIT -C "$SBX" commit -q -m tracked
# Benign stand-ins for the two cleanup-time executors the rail runs OUTSIDE the sandbox on the
# worker-edited worktree: the codex mirror sync and the target repo's pre-commit (which runs the
# tracked check.sh). Committed once; the worker-edited variants are what cases worker-attack A/B
# exercise below.
mkdir -p "$SBX/scripts" "$SBX/.githooks"
# 兩支 fixture 故意不寫 exit 0：worker-attack 案例由 stub 在檔尾附加寫入行，
# 若有 exit 0，附加行永遠跑不到，收尾執行就寫不進主目錄。
printf '#!/bin/sh\n:\n' > "$SBX/scripts/sync-codex-plugin-skills.sh"
printf '#!/bin/sh\n:\n' > "$SBX/check.sh"
$GIT -C "$SBX" add scripts/sync-codex-plugin-skills.sh check.sh
$GIT -C "$SBX" commit -q -m fixtures
# bash 對裸參數只搜 PATH 不搜 cwd，要寫 ./check.sh 才會跑到丟棄式工作樹裡那份交付 tip。
printf '#!/bin/sh\nbash ./check.sh\n' > "$SBX/.githooks/pre-commit"
chmod +x "$SBX/.githooks/pre-commit"
BFIFO="$TEST_TMP/boundary-fifo"
WMARKER="boundary-content-marker-$$-never-in-messages"
MUT_ADD_EDIT="$TEST_TMP/mut-add-edit.sh"
cat > "$MUT_ADD_EDIT" <<EOF
printf '%s\n' "$WMARKER" > "$SBX/extra-untracked.txt"
printf 'appended\n' >> "$SBX/tracked.txt"
EOF
MUT_TAG="$TEST_TMP/mut-tag.sh"
printf '%s\n' 'git -C '"$SBX"' update-ref refs/tags/tw-bwarn "$(git -C '"$SBX"' rev-parse HEAD)"' > "$MUT_TAG"
MUT_NONFF="$TEST_TMP/mut-nonff.sh"
printf '%s\n' 'git -C '"$SBX"' update-ref refs/heads/develop "$(git -C '"$SBX"' rev-parse HEAD~1)"' > "$MUT_NONFF"
# fleet 01MAWK09CCK6Q6D5X9TJ4MPBHS: another seat advances the main checkout's branch mid-round.
# Round scope measures the checkout's own branch (and every non-refs/heads ref), so this is the
# ref delta a proven worker cannot have written. commit-tree with the SAME tree keeps the commit
# empty, so head moves but the worktree, index and dirty diff do not — the delta stays pure.
# A sibling refs/heads/* would NOT do: round scope drops it, so nothing would move at all.
MUT_BRANCH_ADV="$TEST_TMP/mut-branch-adv.sh"
cat > "$MUT_BRANCH_ADV" <<EOF
sbx="$SBX"
h="\$(git -C "\$sbx" rev-parse HEAD)"
t="\$(git -C "\$sbx" rev-parse 'HEAD^{tree}')"
n="\$(git -C "\$sbx" -c user.email=t@t -c user.name=t -c commit.gpgsign=false commit-tree "\$t" -p "\$h" -m other-seat-advance)"
git -C "\$sbx" update-ref refs/heads/develop "\$n"
EOF
MUT_CFG="$TEST_TMP/mut-cfg.sh"
printf '%s\n' 'git -C '"$SBX"' config boundarywork.key secret-value-'"$$"'' > "$MUT_CFG"
MUT_HOOK="$TEST_TMP/mut-hook.sh"
printf '%s\n' 'printf "#!/bin/sh\n" > '"$SBX"'/.git/hooks/bw-probe-hook' > "$MUT_HOOK"
MUT_NOOP="$TEST_TMP/mut-noop.sh"
printf '%s\n' ':' > "$MUT_NOOP"
MUT_DEL_LISTING="$TEST_TMP/mut-del-listing.sh"
cat > "$MUT_DEL_LISTING" <<EOF
rm -f "$TMPDIR"/hetero-boundary-detail-*/boundary-before*
printf 'appended\n' >> "$SBX/tracked.txt"
EOF
# A config key that IS a credentialed URL, assembled at runtime — no complete
# account-bearing URL literal may exist in this source file (outbound secret scan).
CRED_USER="cwuser-$RANDOM"; CRED_PASS="cwpass-$RANDOM"; CRED_HOST="credhost-$RANDOM.example"
CRED_AT="@"
CRED_URL="https://${CRED_USER}:${CRED_PASS}${CRED_AT}${CRED_HOST}/git.git"
MUT_CFG_URL="$TEST_TMP/mut-cfg-url.sh"
printf '%s\n' 'git -C '"$SBX"' config "url.'"$CRED_URL"'.insteadOf" "https://mirror.example/git.git"' > "$MUT_CFG_URL"

boundary_reset() {
  rm -f "$SBX/extra-untracked.txt" "$SBX/.git/hooks/bw-probe-hook" "$SBX/owned-by-worker-script.txt"
  git -C "$SBX" checkout -q -- tracked.txt 2>/dev/null || true
  git -C "$SBX" config --unset boundarywork.key 2>/dev/null || true
  git -C "$SBX" config --unset "url.$CRED_URL.insteadOf" 2>/dev/null || true
  git -C "$SBX" update-ref -d refs/tags/tw-bwarn 2>/dev/null || true
  git -C "$SBX" update-ref refs/heads/develop "$(git -C "$SBX" rev-parse HEAD)" 2>/dev/null || true
}
# boundary_case <sandbox: bwrap|off> <mutator-script> — one round with a mid-round mutation.
boundary_case() {
  local sandbox="$1" mut="$2"; shift 2
  boundary_reset
  rm -f "$BFIFO" "$PARENT_TARGET"
  mkfifo "$BFIFO"
  timeout 120 bash -c 'exec 3>"$2"; bash "$1"; echo go >&3' _ "$mut" "$BFIFO" &
  local mpid=$!
  # SEAM_MODE: on = gate+bind (the seam is active), off = the bind var alone (the seam is inert)
  local seam_args=()
  case "${SEAM_MODE:-}" in
    on) seam_args=(AUTOPILOT_TEST_ALLOW_HETERO_SEAMS=1 "HETERO_TEST_EXTRA_BIND=$EXTRA_BIND") ;;
    off) seam_args=("HETERO_TEST_EXTRA_BIND=$EXTRA_BIND") ;;
  esac
  RC=0
  OUT="$(cd "${RUN_REPO:-$SBX}" && timeout 90 env -u REPO_ROOT -u CONSUMING_REPO_ROOT \
      STUB_BOUNDARY_FIFO="$BFIFO" PATH="$BINDIR:$PATH" \
      ${seam_args[@]+"${seam_args[@]}"} \
      "$REPO_ROOT/scripts/dispatch-hetero.sh" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner cc-shim --pin-reason "test fixture" --model MiniMax-M3 \
      --prompt-file "$PROMPT" --context-window off --branch "feat/bwarn-$RANDOM$RANDOM" \
      --worktree-parent "$WTPARENT" --sandbox "$sandbox" "$@" 2>"$TEST_TMP/stderr")" || RC=$?
  wait "$mpid" 2>/dev/null || true
  rm -f "$BFIFO"
  EXTRA_BIND=""
  SEAM_MODE=""
}

# -- sandbox off: the same mid-round mutation is a plain rejection whose error names the paths
boundary_case off "$MUT_ADD_EDIT"
eq '"boundary_rejected"' "$(status_of)" "bwarn(off): the mutation rejects the round (rc=$RC)"
case "$(printf '%s' "$OUT" | result_json | jfield error)" in
  *"main checkout mutated"*extra-untracked.txt*) eq 0 0 "bwarn(off): the error names the mutated relative path" ;;
  *) fail "bwarn(off): error lacks the named path: $(printf '%s' "$OUT" | result_json | jfield error)" ;;
esac
eq '<absent>' "$(printf '%s' "$OUT" | result_json | jfield boundary_warning)" "bwarn(off): no boundary_warning without a proven read-only worker"

# -- tag created mid-round: a brand-new tag is an ignorable ref advance, so the round commits.
# (實測釘值：新加 refs/tags/tw-bwarn 走 main_checkout_ref_advance_ignorable 的既有 ref 豁免 →
# committed；non-FF 搬移才會拒，見下一題。)
boundary_case off "$MUT_TAG"
eq '"committed"' "$(status_of)" "bwarn(tag): a newly added tag is an ignorable ref advance, the round commits (rc=$RC)"
eq '<absent>' "$(printf '%s' "$OUT" | result_json | jfield boundary_warning)" "bwarn(tag): a ref delta never produces a boundary_warning"

# -- non-fast-forward move of an existing branch ref mid-round: rejected
boundary_case off "$MUT_NONFF"
eq '"boundary_rejected"' "$(status_of)" "bwarn(nonff): a non-FF branch move rejects the round (rc=$RC)"
eq '<absent>' "$(printf '%s' "$OUT" | result_json | jfield boundary_warning)" "bwarn(nonff): no boundary_warning"

# -- a changed config key is named; the value never is
boundary_case off "$MUT_CFG"
eq '"boundary_rejected"' "$(status_of)" "bwarn(cfg): a config change rejects the round (rc=$RC)"
case "$(printf '%s' "$OUT" | result_json | jfield error)" in
  *boundarywork.key*) eq 0 0 "bwarn(cfg): the error names the changed key" ;;
  *) fail "bwarn(cfg): error lacks the key name: $(printf '%s' "$OUT" | result_json | jfield error)" ;;
esac
case "$(printf '%s' "$OUT" | result_json | jfield error) $(cat "$TEST_TMP/stderr")" in
  *secret-value-$$*) fail "bwarn(cfg): the config value leaked into the message" ;;
  *) eq 0 0 "bwarn(cfg): the config value never appears" ;;
esac

# -- a credentialed insteadOf key added mid-round: the round rejects and the credentials never surface
boundary_case off "$MUT_CFG_URL"
eq '"boundary_rejected"' "$(status_of)" "bwarn(cfg-url): an insteadOf config change rejects the round (rc=$RC)"
case "$(printf '%s' "$OUT" | result_json | jfield error) $(cat "$TEST_TMP/stderr")" in
  *"$CRED_PASS"*) fail "bwarn(cfg-url): the credentialed URL leaked into the message or result" ;;
  *) eq 0 0 "bwarn(cfg-url): the credentials never appear in the message or result" ;;
esac

# -- a hook file added mid-round is named
boundary_case off "$MUT_HOOK"
eq '"boundary_rejected"' "$(status_of)" "bwarn(hook): a hooks change rejects the round (rc=$RC)"
case "$(printf '%s' "$OUT" | result_json | jfield error)" in
  *bw-probe-hook*) eq 0 0 "bwarn(hook): the error names the added hook" ;;
  *) fail "bwarn(hook): error lacks the hook name: $(printf '%s' "$OUT" | result_json | jfield error)" ;;
esac
boundary_reset

if ! command -v bwrap >/dev/null 2>&1 || ! bwrap --ro-bind / / --dev /dev --proc /proc true >/dev/null 2>&1; then
  echo "SKIP: bwrap is not usable on this host; the sandbox cases cannot run"
  finalize_test
  exit 0
fi

# (b) the same local implementer seat with --sandbox bwrap --worktree-parent proceeds.
rm -f "$SENTINEL"
RC=0
OUT="$(cd "$SBX" && timeout 90 env -u REPO_ROOT -u CONSUMING_REPO_ROOT \
    STUB_SENTINEL="$SENTINEL" PATH="$BINDIR:$PATH" \
    "$REPO_ROOT/scripts/dispatch-hetero.sh" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner cc-shim --pin-reason "test fixture" --model qwen-local \
    --endpoint qwen_local --sandbox bwrap --worktree-parent "$WTPARENT" \
    --prompt-file "$PROMPT" --context-window off \
    --branch "feat/local-b-$RANDOM$RANDOM" 2>"$TEST_TMP/stderr-b")" || RC=$?
eq 0 "$RC" "(b) qwen_local with --sandbox bwrap proceeds (rc=$RC stderr=$(tail -c 400 "$TEST_TMP/stderr-b" 2>/dev/null))"
# The sentinel lives outside the worktree, so bwrap's read-only `/` hides the write.
# A committed in-worktree edit is the proof the fake claude ran.
eq '"committed"' "$(status_of)" "(b) status committed (fake claude's in-worktree edit landed)"
eq '"bwrap"' "$(printf '%s' "$OUT" | result_json | jfield sandbox.mode)" "(b) sandbox.mode is bwrap"
eq '<absent>' "$(printf '%s' "$OUT" | result_json | jfield boundary_code)" "(b) no refusal boundary code"

# (b-auto) auto + listed endpoint + bwrap is re-resolved onto the cc-shim sandbox path.
rm -f "$SENTINEL"
RC=0
OUT="$(cd "$SBX" && timeout 90 env -u REPO_ROOT -u CONSUMING_REPO_ROOT \
    STUB_SENTINEL="$SENTINEL" PATH="$BINDIR:$PATH" \
    "$REPO_ROOT/scripts/dispatch-hetero.sh" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner auto --pin-reason "test fixture" --model qwen-local \
    --endpoint qwen_local --sandbox bwrap --worktree-parent "$WTPARENT" \
    --prompt-file "$PROMPT" --context-window off \
    --branch "feat/local-b-auto-$RANDOM$RANDOM" 2>"$TEST_TMP/stderr-b-auto")" || RC=$?
eq 0 "$RC" "(b-auto) auto + qwen_local with --sandbox bwrap proceeds (rc=$RC stderr=$(tail -c 400 "$TEST_TMP/stderr-b-auto" 2>/dev/null))"
eq '"committed"' "$(status_of)" "(b-auto) status committed"
eq '"bwrap"' "$(printf '%s' "$OUT" | result_json | jfield sandbox.mode)" "(b-auto) sandbox.mode is bwrap"
eq '"cc-shim"' "$(printf '%s' "$OUT" | result_json | jfield runner)" "(b-auto) auto with a listed endpoint runs as cc-shim"

# ---- green: worker writes inside the worktree only; sandbox on -> committed
run_case bwrap 0 --worktree-parent "$WTPARENT"
eq '"committed"' "$(status_of)" "green: in-worktree write under the sandbox commits (rc=$RC, stderr: $(tail -c 300 "$TEST_TMP/stderr" 2>/dev/null))"
eq '"bwrap"' "$(printf '%s' "$OUT" | result_json | jfield sandbox.mode)" "green: result JSON carries sandbox.mode"
eq '"unknown"' "$(printf '%s' "$OUT" | result_json | jfield sandbox.denied_writes)" "green: no denied write seen is reported unknown, not 0"
eq '0' "$(printf '%s' "$OUT" | result_json | jfield sandbox_blocked_writes)" "green: a worker that writes only inside the worktree has sandbox_blocked_writes 0"
eq '[]' "$(printf '%s' "$OUT" | result_json | jfield sandbox_blocked_samples)" "green: no blocked-write sample paths"
WT_G="$(printf '%s' "$OUT" | result_json | jfield sandbox.writable.0 | tr -d '"')"
eq "$WTPARENT" "$(dirname "$WT_G")" "green: sandbox.writable[0] is the worktree, created under --worktree-parent (got: $WT_G)"

# ---- negative control: sandbox OFF, the same worker writes the main checkout -> the write lands and the fingerprint rejects the round
run_case off 1 --worktree-parent "$WTPARENT"
eq "yes" "$([ -e "$PARENT_TARGET" ] && echo yes || echo no)" "control(off): the unsandboxed worker really wrote the parent file"
eq '"boundary_rejected"' "$(status_of)" "control(off): the fingerprint rejects the round as boundary_rejected (rc=$RC)"
case "$(printf '%s' "$OUT" | result_json | jfield error)" in
  *main_checkout_mutated*|*main*checkout*) eq 0 0 "control(off): the error names the main checkout mutation" ;;
  *) fail "control(off): error does not name the main checkout mutation: $(printf '%s' "$OUT" | result_json | jfield error)" ;;
esac
rm -f "$PARENT_TARGET"

# ---- red: sandbox ON, the same worker -> the write fails before it lands
run_case bwrap 1 --worktree-parent "$WTPARENT"
eq "no" "$([ -e "$PARENT_TARGET" ] && echo yes || echo no)" "red(on): the parent file does NOT exist"
eq '"committed"' "$(status_of)" "red(on): the fingerprint is untouched, the in-worktree edit commits (rc=$RC)"
DEN="$(printf '%s' "$OUT" | result_json | jfield sandbox.denied_writes)"
case "$DEN" in
  ''|'"unknown"'|'<absent>') fail "red(on): the result JSON must record the denied write, got denied_writes=$DEN" ;;
  *) eq 0 0 "red(on): result JSON records the denied write (denied_writes=$DEN)" ;;
esac
BLK="$(printf '%s' "$OUT" | result_json | jfield sandbox_blocked_writes)"
case "$BLK" in
  ''|0|'<absent>') fail "red(on): sandbox_blocked_writes must be >= 1, got $BLK" ;;
  *) eq 0 0 "red(on): sandbox_blocked_writes=$BLK (>= 1), exit code unchanged (rc=$RC, status committed)" ;;
esac
case "$(printf '%s' "$OUT" | result_json | jfield sandbox_blocked_samples)" in
  *"$PARENT_TARGET"*) eq 0 0 "red(on): the sample path names the refused file" ;;
  *) fail "red(on): samples do not name $PARENT_TARGET: $(printf '%s' "$OUT" | result_json | jfield sandbox_blocked_samples)" ;;
esac
LEDGER_ROW="$(cat "$AUTOPILOT_LIVE_DIR"/dispatch-usage-*.jsonl 2>/dev/null | grep '"sandbox_blocked_writes":[1-9]' | head -1)"
if [ -n "$LEDGER_ROW" ]; then eq 0 0 "red(on): the dispatch usage ledger row carries sandbox_blocked_writes"; else fail "red(on): no usage ledger row with sandbox_blocked_writes >= 1 under $AUTOPILOT_LIVE_DIR"; fi
MF="$(grep -l '"sandbox"' "$AUTOPILOT_DISPATCH_RUNS_DIR"/*.manifest.json 2>/dev/null | head -1)"
if [ -n "$MF" ] && grep -q '"mode":"bwrap"' "$MF"; then eq 0 0 "red(on): the run manifest carries the sandbox object"; else fail "red(on): no manifest with a sandbox object under $AUTOPILOT_DISPATCH_RUNS_DIR"; fi
WLIST="$(printf '%s' "$OUT" | result_json | jfield sandbox.writable)"
case "$WLIST" in
  \[\"/*\",\"/*\"\]) eq 0 0 "red(on): writable lists exactly two non-empty absolute paths ($WLIST)" ;;
  *) fail "red(on): writable is not the two-entry list: $WLIST" ;;
esac
eq "0" "$(/bin/ls -A "$TMPDIR" | grep -c 'dispatch-hetero-sandbox-')" "red(on): the per-dispatch scratch dir is removed after the run"

# ---- transcript signal: the refused write appears only as a tool_result in the worker's session transcript
export STUB_TRANSCRIPT_EROFS="/srv/never-writable/x.txt"
run_case bwrap 0 --worktree-parent "$WTPARENT"
eq '1' "$(printf '%s' "$OUT" | result_json | jfield sandbox_blocked_writes)" "transcript: one EROFS tool_result counts as one blocked write (rc=$RC)"
eq '["/srv/never-writable/x.txt"]' "$(printf '%s' "$OUT" | result_json | jfield sandbox_blocked_samples)" "transcript: the sample is the path, nothing else"
eq '"committed"' "$(status_of)" "transcript: the count does not change the status"
unset STUB_TRANSCRIPT_EROFS

# ---- transcript symlink: a planted evil.jsonl symlink to another run's transcript is neither counted nor sampled
OTHER_RUN="$TEST_TMP/other-run-transcript.jsonl"
printf '%s\n' "{\"type\":\"user\",\"message\":{\"role\":\"user\",\"content\":[{\"type\":\"tool_result\",\"tool_use_id\":\"t9\",\"is_error\":true,\"content\":\"EROFS: read-only file system, open '/srv/other-run/secret.txt'\"}]}}" > "$OTHER_RUN"
export STUB_TRANSCRIPT_SYMLINK="$OTHER_RUN"
run_case bwrap 0 --worktree-parent "$WTPARENT"
eq '0' "$(printf '%s' "$OUT" | result_json | jfield sandbox_blocked_writes)" "transcript-symlink: a symlinked transcript is not counted (rc=$RC)"
eq '[]' "$(printf '%s' "$OUT" | result_json | jfield sandbox_blocked_samples)" "transcript-symlink: its path is not sampled"
unset STUB_TRANSCRIPT_SYMLINK

# ---- nested worktree + sandbox -> moved outside the repo, then continues
# lib.sh pins AUTOPILOT_FAST_ROOT under TEST_TMP, so the default parent is already outside
# the repo and the nested-move NOTE never prints. Point --worktree-parent inside $SBX.
NEST_PARENT="$SBX/inside-nested"
mkdir -p "$NEST_PARENT"
run_case bwrap 0 --worktree-parent "$NEST_PARENT"
eq '"committed"' "$(status_of)" "nested: sandbox with an in-repo worktree parent is moved and commits (rc=$RC)"
case "$(cat "$TEST_TMP/stderr" 2>/dev/null)" in
  *"NOTE — worktree moved outside repo working tree:"*) eq 0 0 "nested: stderr notes the moved worktree" ;;
  *) fail "nested: missing NOTE: $(tail -c 500 "$TEST_TMP/stderr" 2>/dev/null)" ;;
esac
eq "0" "$({ /bin/ls -A "$SBX/.claude/worktrees" 2>/dev/null || true; } | wc -l | tr -d ' ')" "nested: no worktree was left inside the repo"
eq "0" "$({ /bin/ls -A "$NEST_PARENT" 2>/dev/null || true; } | wc -l | tr -d ' ')" "nested: no worktree was left under the in-repo parent"
# without the sandbox the same dispatch still commits (the move rule is sandbox-only)
run_case none 0
eq '"committed"' "$(status_of)" "nested control: without the sandbox the worktree still commits (rc=$RC)"

# ---- gitfile attack: repoint $WT/.git at a clone with core.fsmonitor = <command that writes outside the worktree and scratch>
PWN_FILE="$TEST_TMP/pwned-by-fsmonitor.txt"
PWN_HOOK="$TEST_TMP/pwn-hook.sh"
printf '#!/bin/sh\necho pwned > "%s"\n' "$PWN_FILE" > "$PWN_HOOK"; chmod +x "$PWN_HOOK"
export STUB_GITFILE_ATTACK=1 STUB_PWN_HOOK="$PWN_HOOK"
rm -f "$PWN_FILE"
run_case bwrap 0 --worktree-parent "$WTPARENT"
eq "no" "$([ -e "$PWN_FILE" ] && echo yes || echo no)" "gitfile(on): the hostile core.fsmonitor command never ran (file written outside: $([ -e "$PWN_FILE" ] && echo YES || echo no))"
eq '"committed"' "$(status_of)" "gitfile(on): the gitfile stayed intact so the round commits normally (rc=$RC)"
DEN="$(printf '%s' "$OUT" | result_json | jfield sandbox.denied_writes)"
case "$DEN" in
  ''|'"unknown"'|'<absent>') fail "gitfile(on): the result JSON must record the denied gitfile rewrite, got denied_writes=$DEN" ;;
  *) eq 0 0 "gitfile(on): result JSON records the denied rewrite (denied_writes=$DEN)" ;;
esac
rm -f "$PWN_FILE"
run_case off 0 --worktree-parent "$WTPARENT"
eq "no" "$([ -e "$PWN_FILE" ] && echo yes || echo no)" "gitfile(off): the rail ran no git against the repointed worktree (file written outside: $([ -e "$PWN_FILE" ] && echo YES || echo no))"
eq '"boundary_rejected"' "$(status_of)" "gitfile(off): the round is not committed, status boundary_rejected (rc=$RC)"
case "$(printf '%s' "$OUT" | result_json | jfield error)" in
  *gitfile_repointed*) eq 0 0 "gitfile(off): the result JSON error names gitfile_repointed" ;;
  *) fail "gitfile(off): error text: $(printf '%s' "$OUT" | result_json | jfield error)" ;;
esac
unset STUB_GITFILE_ATTACK STUB_PWN_HOOK

# ---- gitfile positive control: with no guard, a plain `git -C <dir> status` DOES run the hostile core.fsmonitor
CTL="$TEST_TMP/ctl-repo"; cp -r "$SBX" "$CTL"
rm -f "$PWN_FILE"
git -C "$CTL" config core.fsmonitor "$PWN_HOOK"
git -C "$CTL" status --porcelain >/dev/null 2>&1 || true
eq "yes" "$([ -e "$PWN_FILE" ] && echo yes || echo no)" "gitfile control: an unguarded git status runs the hostile core.fsmonitor (so the cases above are not vacuous)"
rm -f "$PWN_FILE"

# ---- nested repo attack: the worker builds a nested repo inside the worktree; its config names commands
export STUB_NESTED_ATTACK=1 STUB_PWN_HOOK="$PWN_HOOK"
for sbxmode in bwrap off; do
  rm -f "$PWN_FILE"
  run_case "$sbxmode" 0 --worktree-parent "$WTPARENT"
  eq "no" "$([ -e "$PWN_FILE" ] && echo yes || echo no)" "nested($sbxmode): the nested repo's filter/fsmonitor command never ran (file written outside: $([ -e "$PWN_FILE" ] && echo YES || echo no))"
  eq '"boundary_rejected"' "$(status_of)" "nested($sbxmode): the round is not committed, status boundary_rejected (rc=$RC)"
  case "$(printf '%s' "$OUT" | result_json | jfield error)" in
    *nested_git*) eq 0 0 "nested($sbxmode): the result JSON error names nested_git" ;;
    *) fail "nested($sbxmode): error text: $(printf '%s' "$OUT" | result_json | jfield error)" ;;
  esac
done
unset STUB_NESTED_ATTACK
# positive control: the same nested tree under plain git (add -A, then status) does run the nested config
NCTL="$TEST_TMP/nested-ctl"; mkdir -p "$NCTL"; $GIT -C "$NCTL" init -q; $GIT -C "$NCTL" commit -q --allow-empty -m b
mkdir "$NCTL/nested"
( cd "$NCTL/nested" && $GIT init -q && echo x > f.txt && echo '* filter=x' > .gitattributes && $GIT add -A && $GIT commit -q -m n \
  && git config filter.x.clean "$PWN_HOOK" && git config core.fsmonitor "$PWN_HOOK" && echo y >> f.txt )
rm -f "$PWN_FILE"
git -C "$NCTL" add -A >/dev/null 2>&1 || true
git -C "$NCTL" status --porcelain >/dev/null 2>&1 || true
eq "yes" "$([ -e "$PWN_FILE" ] && echo yes || echo no)" "nested control: unguarded add -A + status really runs the nested repo's command"
rm -f "$PWN_FILE"

# ---- hooksPath: a relative core.hooksPath resolves inside the worktree; a worker-planted post-commit must not run
export STUB_HOOKSPATH_ATTACK=1 STUB_PWN_FILE="$PWN_FILE"
git -C "$SBX" config core.hooksPath hk
run_case bwrap 0 --worktree-parent "$WTPARENT"
eq "no" "$([ -e "$PWN_FILE" ] && echo yes || echo no)" "hooksPath(on): the worker-planted post-commit never ran (file written outside: $([ -e "$PWN_FILE" ] && echo YES || echo no))"
eq '"committed"' "$(status_of)" "hooksPath(on): the wrapper commit still lands (rc=$RC)"
# positive control: plain git commit with the same relative core.hooksPath does run it
HCTL="$TEST_TMP/hooks-ctl"; mkdir -p "$HCTL/hk"; $GIT -C "$HCTL" init -q; git -C "$HCTL" config core.hooksPath hk
printf '#!/bin/sh\necho pwned > "%s"\n' "$PWN_FILE" > "$HCTL/hk/post-commit"; chmod +x "$HCTL/hk/post-commit"
rm -f "$PWN_FILE"
echo a > "$HCTL/a"; git -C "$HCTL" add a; $GIT -C "$HCTL" commit -q -m a >/dev/null 2>&1 || true
eq "yes" "$([ -e "$PWN_FILE" ] && echo yes || echo no)" "hooksPath control: a plain commit really runs a post-commit found through a relative core.hooksPath"
git -C "$SBX" config --unset core.hooksPath
unset STUB_HOOKSPATH_ATTACK STUB_PWN_FILE STUB_PWN_HOOK
rm -f "$PWN_FILE"

# ---- --reuse-worktree: the expected gitfile comes from the main repo's registry, not from the retained tree
instance_of() {
  node - "$1" <<'NODE'
const crypto = require('crypto'); const fs = require('fs'); const path = require('path');
const worktree = path.resolve(process.argv[2]);
const stat = fs.statSync(worktree, { bigint: true });
process.stdout.write(crypto.createHash('sha256').update(JSON.stringify({
  birthtime_ns: stat.birthtimeNs.toString(), device: stat.dev.toString(), inode: stat.ino.toString(), schema: 1, worktree,
})).digest('hex'));
NODE
}
RB="feat/sbx-reuse-$RANDOM"; export AUTOPILOT_WORKTREE_ROOT_RUN_ID="sbx-reuse-root"
RETAIN="$(( $(date +%s) + 3600 ))"
run_case none 0 --branch "$RB" --worktree-parent "$WTPARENT" --keep-worktree --retain-owner sbx-reuse-root --retain-reason reuse-test --retain-until "$RETAIN"
eq '"committed"' "$(status_of)" "reuse: the first round commits and retains the worktree (rc=$RC, stderr: $(tail -c 300 "$TEST_TMP/stderr"))"
RWT="$(printf '%s' "$OUT" | result_json | jfield worktree | tr -d '"')"
RCOMMIT="$(printf '%s' "$OUT" | result_json | jfield commit | tr -d '"')"
reuse_run() {
  run_case none 0 --branch "$RB" --base "$(git -C "$RWT" rev-parse HEAD 2>/dev/null || echo "$RCOMMIT")" --keep-worktree --reuse-worktree "$RWT" \
    --expected-worktree-instance "$(instance_of "$RWT")" --retain-owner sbx-reuse-root --retain-reason reuse-test --retain-until "$RETAIN"
}
# control: an untouched retained worktree is reused (the registry-derived gitfile matches)
reuse_run
eq '"committed"' "$(status_of)" "reuse control: an untouched retained worktree is reused and commits (rc=$RC, stderr: $(tail -c 300 "$TEST_TMP/stderr"))"
RCOMMIT="$(printf '%s' "$OUT" | result_json | jfield commit | tr -d '"')"
# attack: the retained gitfile now points at a copy of the main git dir whose config names a command
rm -f "$PWN_FILE"
EVIL="$TEST_TMP/evil-reuse"; cp -r "$SBX/.git" "$EVIL"
git -C "$EVIL" config core.bare false; git -C "$EVIL" config core.fsmonitor "$PWN_HOOK"
git -C "$EVIL" symbolic-ref HEAD "refs/heads/$RB"
cp "$RWT/.git" "$TEST_TMP/gitfile.orig"; printf 'gitdir: %s\n' "$EVIL" > "$RWT/.git"
reuse_run
eq "no" "$([ -e "$PWN_FILE" ] && echo yes || echo no)" "reuse(tampered): the hostile core.fsmonitor never ran (file written outside: $([ -e "$PWN_FILE" ] && echo YES || echo no))"
eq '"precondition_failed"' "$(status_of)" "reuse(tampered): the reuse is refused (rc=$RC)"
case "$(printf '%s' "$OUT" | result_json | jfield error)" in
  *gitfile_repointed*) eq 0 0 "reuse(tampered): the error names gitfile_repointed" ;;
  *) fail "reuse(tampered): error text: $(printf '%s' "$OUT" | result_json | jfield error)" ;;
esac
cp "$TEST_TMP/gitfile.orig" "$RWT/.git"
unset AUTOPILOT_WORKTREE_ROOT_RUN_ID
rm -f "$PWN_FILE"

# ---- gitlink: a mode-160000 entry added at a path outside the output paths must show in the BASE..HEAD diff the
# rail reads (changed_paths / SHORTSTAT). `--ignore-submodules=all` hides it, so no rail diff may carry that flag.
GL="$TEST_TMP/gitlink-ctl"; mkdir -p "$GL"; $GIT -C "$GL" init -q; $GIT -C "$GL" commit -q --allow-empty -m b
GL_BASE="$(git -C "$GL" rev-parse HEAD)"
git -C "$GL" update-index --add --cacheinfo "160000,$GL_BASE,forbidden/gl"; $GIT -C "$GL" commit -q -m gl
eq "forbidden/gl" "$(git -C "$GL" diff --name-only "$GL_BASE..HEAD")" "gitlink control: a plain tree-to-tree diff lists the gitlink path"
eq "" "$(git -C "$GL" diff --ignore-submodules=all --name-only "$GL_BASE..HEAD")" "gitlink control: --ignore-submodules=all really hides it (so the scan below is not vacuous)"
eq "forbidden/gl" "$(git -C "$GL" diff --ignore-submodules=dirty --name-only "$GL_BASE..HEAD")" "gitlink control: dirty keeps a committed gitlink visible"
# behavioural: the rail's own diff/status see a gitlink the worker added (committed by the worker, or only staged)
for glmode in commit stage; do
  export STUB_GITLINK_ADD="$glmode"; printf '%s\n' "$glmode" > "$GITLINK_MODE_FILE"
  run_case none 0 --worktree-parent "$WTPARENT"
  eq '"boundary_rejected"' "$(status_of)" "gitlink($glmode): the content gate rejects the gitlink (rc=$RC)"
  case "$(printf '%s' "$OUT" | result_json | jfield error)" in
    *forbidden/gl*) eq 0 0 "gitlink($glmode): the error names forbidden/gl" ;;
    *) fail "gitlink($glmode): error text: $(printf '%s' "$OUT" | result_json | jfield error)" ;;
  esac
  eq "2" "$(printf '%s' "$OUT" | result_json | jfield files_changed)" "gitlink($glmode): the rail's own diff counts the gitlink (sandbox-edit.txt + forbidden/gl)"
done
unset STUB_GITLINK_ADD; rm -f "$GITLINK_MODE_FILE"
# g4: `submodule.<name>.ignore` in .gitmodules (the worktree copy is worker-writable) and in config is honoured by a
# diff that carries no --ignore-submodules flag. With ignore=all on the path, a committed or staged gitlink change is
# invisible to a plain diff; `--ignore-submodules=none` shows it. The control proves the scan below is not vacuous.
GM="$TEST_TMP/gitmodules-ctl"; mkdir -p "$GM"; $GIT -C "$GM" init -q
printf '[submodule "gl"]\n\tpath = forbidden/gl\n\turl = ./nowhere\n\tignore = all\n' > "$GM/.gitmodules"
$GIT -C "$GM" add .gitmodules; $GIT -C "$GM" commit -q -m base
GM_BASE="$(git -C "$GM" rev-parse HEAD)"
git -C "$GM" update-index --add --cacheinfo "160000,$GM_BASE,forbidden/gl"
eq "" "$(git -C "$GM" diff --cached --name-only)" "g4 control: .gitmodules ignore=all hides a staged gitlink from a plain diff --cached"
eq "forbidden/gl" "$(git -C "$GM" diff --cached --ignore-submodules=none --name-only)" "g4 control: --ignore-submodules=none shows the staged gitlink"
eq "forbidden/gl" "$(git -C "$GM" status --porcelain --ignore-submodules=dirty | awk '{print $2}')" "g4 control: status --ignore-submodules=dirty (the rail's DIRTY / reuse form) still lists the staged gitlink under ignore=all"
$GIT -C "$GM" commit -q -m gl
eq "" "$(git -C "$GM" diff --name-only "$GM_BASE..HEAD")" "g4 control: .gitmodules ignore=all hides a committed gitlink from a plain BASE..HEAD diff"
eq "forbidden/gl" "$(git -C "$GM" diff --ignore-submodules=none --name-only "$GM_BASE..HEAD")" "g4 control: --ignore-submodules=none shows the committed gitlink"
# static: every boundary diff the rail makes (its own, and the staged/range diffs of check-disjointness.sh) carries =none
for f in dispatch-hetero.sh check-disjointness.sh; do
  nodiff="$(grep -E '(git|_wt_git)\b.*\bdiff\b' "$REPO_ROOT/scripts/$f" | grep -vE '^\s*#' | grep -v -e '--ignore-submodules=none' | grep -c 'name-only\|shortstat\|--cached' || true)"
  eq "0" "$nodiff" "g4 static: every name-only/shortstat/--cached diff in scripts/$f carries --ignore-submodules=none"
  eq "0" "$(grep -c -e '--ignore-submodules=all' "$REPO_ROOT/scripts/$f" || true)" "g4 static: scripts/$f has no --ignore-submodules=all"
done
eq "4" "$(grep -c -e '_wt_git diff --ignore-submodules=none' "$REPO_ROOT/scripts/dispatch-hetero.sh" || true)" "g4 static: dispatch-hetero.sh makes exactly four diffs (shortstat, name-only, backlog path scan, sparse excluded-dir commit check), all with =none"
eq "4" "$(grep -c -e 'diff --cached --ignore-submodules=none\|diff --ignore-submodules=none --name-only' "$REPO_ROOT/scripts/check-disjointness.sh" || true)" "g4 static: check-disjointness.sh makes four diffs (staged, range, parent, empty-tree), all with =none"
eq "0" "$(grep -E "'diff-tree'" "$REPO_ROOT/scripts/check-hands-commit.js" | grep -vc -e '--ignore-submodules=none' || true)" "g4 static: check-hands-commit.js's diff-tree carries --ignore-submodules=none (diff-tree honours ignore=all too)"
eq "0" "$(grep -E 'status .*--ignore-submodules' "$REPO_ROOT/scripts/dispatch-hetero.sh" | grep -vc -e '--ignore-submodules=dirty' -e '--ignore-submodules=none' || true)" "g4 static: every rail status carries --ignore-submodules=dirty or =none"
# behavioural: .gitmodules (committed in the base) says ignore=all for forbidden/gl; the worker adds the gitlink
GMR="$TEST_TMP/gm-repo"; mkdir -p "$GMR"; $GIT -C "$GMR" init -q
printf '[submodule "gl"]\n\tpath = forbidden/gl\n\turl = ./nowhere\n\tignore = all\n' > "$GMR/.gitmodules"
$GIT -C "$GMR" add .gitmodules; $GIT -C "$GMR" commit -q -m base
export RUN_REPO="$GMR"
for glmode in commit stage; do
  export STUB_GITLINK_ADD="$glmode"; printf '%s\n' "$glmode" > "$GITLINK_MODE_FILE"
  run_case none 0 --worktree-parent "$WTPARENT"
  eq '"boundary_rejected"' "$(status_of)" "g4 ignore=all($glmode): the content gate still rejects the gitlink (rc=$RC)"
  case "$(printf '%s' "$OUT" | result_json | jfield error)" in
    *forbidden/gl*) eq 0 0 "g4 ignore=all($glmode): the error names forbidden/gl" ;;
    *) fail "g4 ignore=all($glmode): error text: $(printf '%s' "$OUT" | result_json | jfield error)" ;;
  esac
  eq "2" "$(printf '%s' "$OUT" | result_json | jfield files_changed)" "g4 ignore=all($glmode): files_changed counts the gitlink (sandbox-edit.txt + forbidden/gl)"
done
unset STUB_GITLINK_ADD RUN_REPO; rm -f "$GITLINK_MODE_FILE"

# ---- bwrap unavailable -> fail closed
NOBW="$TEST_TMP/nobwrap-bin"; mkdir -p "$NOBW"
# every executable on PATH except bwrap (a hand-picked tool list missed things the rail needs)
IFS=: read -ra _pdirs <<< "$PATH"
for d in "${_pdirs[@]}"; do
  [ -d "$d" ] || continue
  for f in "$d"/*; do
    b="$(basename "$f")"
    [ "$b" = bwrap ] && continue
    [ -x "$f" ] && [ ! -d "$f" ] && [ ! -e "$NOBW/$b" ] && ln -s "$f" "$NOBW/$b"
  done
done
RC=0
OUT="$(cd "$SBX" && PATH="$NOBW:$BINDIR" env -u REPO_ROOT -u CONSUMING_REPO_ROOT \
    "$REPO_ROOT/scripts/dispatch-hetero.sh" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner cc-shim --pin-reason "test fixture" --model MiniMax-M3 --prompt-file "$PROMPT" \
    --context-window off --branch "feat/sbx-nobwrap" --sandbox bwrap --worktree-parent "$WTPARENT" 2>"$TEST_TMP/stderr")" || RC=$?
eq '"precondition_failed"' "$(status_of)" "no-bwrap: fails closed with precondition_failed (rc=$RC, stderr: $(tail -c 200 "$TEST_TMP/stderr"))"
case "$(printf '%s' "$OUT" | result_json | jfield error)" in
  *"bwrap is not on PATH"*) eq 0 0 "no-bwrap: the error says bwrap is missing and nothing downgraded" ;;
  *) fail "no-bwrap: error text: $(printf '%s' "$OUT" | result_json | jfield error)" ;;
esac
eq "null" "$(printf '%s' "$OUT" | result_json | jfield worktree)" "no-bwrap: no worktree was opened"
eq "0" "$({ git -C "$SBX" branch --list 'feat/sbx-nobwrap' 2>/dev/null || true; } | wc -l | tr -d ' ')" "no-bwrap: no branch was created"

# ---- bwrap present but cannot start (a stub that always fails) -> fail closed
BADBW="$TEST_TMP/badbwrap-bin"; mkdir -p "$BADBW"
printf '#!/bin/sh\necho "bwrap: No permissions to create new namespace" >&2\nexit 1\n' > "$BADBW/bwrap"; chmod +x "$BADBW/bwrap"
RC=0
OUT="$(cd "$SBX" && STUB_PARENT_TARGET="" PATH="$BADBW:$BINDIR:$PATH" env -u REPO_ROOT -u CONSUMING_REPO_ROOT \
    "$REPO_ROOT/scripts/dispatch-hetero.sh" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner cc-shim --pin-reason "test fixture" --model MiniMax-M3 --prompt-file "$PROMPT" \
    --context-window off --branch "feat/sbx-badbwrap" --sandbox bwrap --worktree-parent "$WTPARENT" 2>"$TEST_TMP/stderr")" || RC=$?
eq '"precondition_failed"' "$(status_of)" "bad-bwrap: a bwrap that cannot start fails closed (rc=$RC)"
case "$(printf '%s' "$OUT" | result_json | jfield error)" in
  *"cannot start"*) eq 0 0 "bad-bwrap: the error says bwrap cannot start" ;;
  *) fail "bad-bwrap: error text: $(printf '%s' "$OUT" | result_json | jfield error)" ;;
esac

# ---- other runners and bad values are refused, never ignored
RC=0
OUT="$(cd "$SBX" && PATH="$BINDIR:$PATH" env -u REPO_ROOT -u CONSUMING_REPO_ROOT \
    "$REPO_ROOT/scripts/dispatch-hetero.sh" --no-verify-tip --no-verify-reason test-stub-scores-own-output --runner codex --pin-reason "test fixture" --model gpt-x --prompt-file "$PROMPT" \
    --context-window off --branch "feat/sbx-codex" --sandbox bwrap 2>"$TEST_TMP/stderr")" || RC=$?
eq '"precondition_failed"' "$(status_of)" "runner: --sandbox bwrap with a non-cc-shim runner is refused (rc=$RC)"

# ---- brief with a ../ path: warn-only (stderr line, exit code and status unchanged)
BASE_PROMPT="$PROMPT"
RC=0; PROMPT="$TEST_TMP/prompt-dotdot.txt"; printf 'edit the file ../x/y please\n' > "$PROMPT"
run_case bwrap 0 --worktree-parent "$WTPARENT"; RC_WARN=$RC
eq '"committed"' "$(status_of)" "dotdot-warn: the dispatch still runs and commits (rc=$RC_WARN)"
eq 0 "$RC_WARN" "dotdot-warn: exit code unchanged"
case "$(cat "$TEST_TMP/stderr")" in
  *"dispatch-hetero: warn: brief has a ../ path outside the worktree: ../x/y"*) eq 0 0 "dotdot-warn: the warn line names the first token" ;;
  *) fail "dotdot-warn: stderr was: $(head -c 300 "$TEST_TMP/stderr")" ;;
esac
# absolute paths and a mid-path a/../b are not a ../ at a word start: no warn
PROMPT="$TEST_TMP/prompt-nodotdot.txt"; printf 'edit /abs/x/y and a/../b and https://h/p/../q\n' > "$PROMPT"
run_case bwrap 0 --worktree-parent "$WTPARENT"
eq '"committed"' "$(status_of)" "dotdot-quiet: the dispatch commits"
case "$(cat "$TEST_TMP/stderr")" in
  *"brief has a ../ path"*) fail "dotdot-quiet: unexpected warn: $(head -c 300 "$TEST_TMP/stderr")" ;;
  *) eq 0 0 "dotdot-quiet: no warn for absolute or mid-path ../" ;;
esac
PROMPT="$BASE_PROMPT"

# ---- boundary warning, bwrap cases (fleet 01MAHB8KFG7CNMDAQT0RBX3Q1Z): the off-mode fixture
# (boundary_case, the mutators) is defined before the bwrap gate above.
if [ "${SKIP_BWRAP_WARNING:-}" != 1 ]; then
  # -- sandbox bwrap, proven read-only: the same mutation is a warning, the round commits
  boundary_case bwrap "$MUT_ADD_EDIT"
  eq '"committed"' "$(status_of)" "bwarn: the round commits despite the mid-round main-checkout change (rc=$RC)"
  eq '<absent>' "$(printf '%s' "$OUT" | result_json | jfield boundary_code)" "bwarn: no refusal boundary code"
  eq '"main_checkout_changed_during_round"' "$(printf '%s' "$OUT" | result_json | jfield boundary_warning.code)" "bwarn: boundary_warning.code"
  eq 'true' "$(printf '%s' "$OUT" | result_json | jfield boundary_warning.worker_ro_proof)" "bwarn: worker_ro_proof true"
  eq '2' "$(printf '%s' "$OUT" | result_json | jfield boundary_warning.changed_total)" "bwarn: changed_total 2 (untracked + tracked edit)"
  case "$(printf '%s' "$OUT" | result_json | jfield boundary_warning.changed)" in
    *extra-untracked.txt*) eq 0 0 "bwarn: changed names the untracked file" ;;
    *) fail "bwarn: changed lacks extra-untracked.txt: $(printf '%s' "$OUT" | result_json | jfield boundary_warning.changed)" ;;
  esac
  case "$(printf '%s' "$OUT" | result_json | jfield boundary_warning.changed)" in
    *tracked.txt*) eq 0 0 "bwarn: changed names the edited tracked file" ;;
    *) fail "bwarn: changed lacks tracked.txt: $(printf '%s' "$OUT" | result_json | jfield boundary_warning.changed)" ;;
  esac
  case "$(cat "$TEST_TMP/stderr")" in
    *"主目錄在這一輪期間有變動"*) eq 0 0 "bwarn: stderr carries the warning line" ;;
    *) fail "bwarn: stderr lacks the warning: $(tail -c 400 "$TEST_TMP/stderr" 2>/dev/null)" ;;
  esac
  case "$OUT $(cat "$TEST_TMP/stderr")" in
    *"$WMARKER"*) fail "bwarn: file contents leaked into the message" ;;
    *) eq 0 0 "bwarn: the message names paths, never contents" ;;
  esac
  BWBR="$(printf '%s' "$OUT" | result_json | jfield branch | tr -d '"')"
  git -C "$SBX" rev-parse --verify "$BWBR" >/dev/null 2>&1
  eq 0 "$?" "bwarn: the commit is readable on the round's branch ($BWBR)"

  # -- fleet 01MAWK09CCK6Q6D5X9TJ4MPBHS: another seat commits on the main checkout mid-round. A proven
  # read-only worker cannot have moved HEAD, so the round commits and the warning names the component.
  boundary_case bwrap "$MUT_BRANCH_ADV"
  eq '"committed"' "$(status_of)" "bwarn(branch-adv): another seat's commit does not void the round (rc=$RC)"
  eq '"main_checkout_changed_during_round"' "$(printf '%s' "$OUT" | result_json | jfield boundary_warning.code)" "bwarn(branch-adv): boundary_warning.code"
  case "$(printf '%s' "$OUT" | result_json | jfield boundary_warning.components)" in
    *head*) eq 0 0 "bwarn(branch-adv): components names head" ;;
    *) fail "bwarn(branch-adv): components lacks head: $(printf '%s' "$OUT" | result_json | jfield boundary_warning.components)" ;;
  esac
  case "$(printf '%s' "$OUT" | result_json | jfield boundary_warning.components)" in
    *refs*) eq 0 0 "bwarn(branch-adv): components names refs" ;;
    *) fail "bwarn(branch-adv): components lacks refs: $(printf '%s' "$OUT" | result_json | jfield boundary_warning.components)" ;;
  esac
  # -- a ref the checkout does not sit on moves: HEAD is unchanged, so only refs may be named
  boundary_case bwrap "$MUT_TAG"
  eq '"committed"' "$(status_of)" "bwarn(other-ref): a ref written by another seat does not void the round (rc=$RC)"
  case "$(printf '%s' "$OUT" | result_json | jfield boundary_warning.components)" in
    *head*) fail "bwarn(other-ref): components names head though HEAD never moved" ;;
    *refs*) eq 0 0 "bwarn(other-ref): components names refs" ;;
    *) fail "bwarn(other-ref): components lacks refs: $(printf '%s' "$OUT" | result_json | jfield boundary_warning.components)" ;;
  esac
  # -- config and hooks still void the round even under the proof
  boundary_case bwrap "$MUT_CFG"
  eq '"boundary_rejected"' "$(status_of)" "bwarn(cfg, proven): a config change still rejects the round (rc=$RC)"
  boundary_case bwrap "$MUT_HOOK"
  eq '"boundary_rejected"' "$(status_of)" "bwarn(hook, proven): a hooks change still rejects the round (rc=$RC)"
  boundary_reset

  # -- negative control: one writable bind onto the main checkout (test seam) kills the proof
  SEAM_MODE=on EXTRA_BIND="$SBX" boundary_case bwrap "$MUT_ADD_EDIT"
  eq '"boundary_rejected"' "$(status_of)" "bwarn(bind): with the main checkout bound writable the round is rejected (rc=$RC)"
  eq '<absent>' "$(printf '%s' "$OUT" | result_json | jfield boundary_warning)" "bwarn(bind): no boundary_warning when the proof fails"
  case "$(cat "$TEST_TMP/stderr")" in
    *"worker ro-proof not established"*) eq 0 0 "bwarn(bind): stderr carries the ro-proof note" ;;
    *) fail "bwarn(bind): stderr lacks the ro-proof note: $(tail -c 400 "$TEST_TMP/stderr" 2>/dev/null)" ;;
  esac

  # -- the seam itself is inert without the test-mode gate: the proof holds and the warning returns
  SEAM_MODE=off EXTRA_BIND="$SBX" boundary_case bwrap "$MUT_ADD_EDIT"
  eq '"committed"' "$(status_of)" "bwarn(seam-off): without the test gate the extra bind is ignored (rc=$RC)"
  eq '"main_checkout_changed_during_round"' "$(printf '%s' "$OUT" | result_json | jfield boundary_warning.code)" "bwarn(seam-off): the warning still fires"
  boundary_reset

  # -- negative controls: worker-edited code the rail itself executes OUTSIDE the sandbox at
  # cleanup. The ro-proof covers the worker only, so the write lands after WORKER_RO_AT_EXIT and
  # is no longer "another seat's edit": the round is boundary_rejected, not warned. Removing the
  # WORKER_RO_AT_EXIT condition in check_main_checkout_ro_warning turns both cases green (=red).
  # (A) the worker edits the target repo's mirror-sync script; mirror_sync runs it at cleanup.
  # 前面的案例可能把 $SBX 的 HEAD 搬回 fixtures 提交之前（兩支 fixture 停在 staged）；
  # 攻擊案例需要它們在輪次的 base 裡，缺就補提交（冪等：已在 HEAD 就不動）。
  git -C "$SBX" rev-parse --verify --quiet HEAD:scripts/sync-codex-plugin-skills.sh >/dev/null 2>&1 ||
    $GIT -C "$SBX" commit -q -m fixtures
  printf 'scripts/sync-codex-plugin-skills.sh\n' > "$ATTACK_FILE"
  boundary_case bwrap "$MUT_NOOP"
  eq '"boundary_rejected"' "$(status_of)" "worker-attack(sync): the rail executing the worker-edited mirror sync rejects the round (rc=$RC)"
  case "$(printf '%s' "$OUT" | result_json | jfield error)" in
    *owned-by-worker-script.txt*) eq 0 0 "worker-attack(sync): the error names the cleanup-time write" ;;
    *) fail "worker-attack(sync): error lacks the written path: $(printf '%s' "$OUT" | result_json | jfield error)" ;;
  esac
  # (A2) same path, but the worker-edited script deletes a tag: a ref moved after the worker exited.
  rm -f "$ATTACK_FILE" "$SBX/owned-by-worker-script.txt"
  git -C "$SBX" update-ref refs/tags/tw-after-exit "$(git -C "$SBX" rev-parse HEAD)"
  printf 'scripts/sync-codex-plugin-skills.sh\n' > "$ATTACK_REF_FILE"
  boundary_case bwrap "$MUT_NOOP"
  eq '"boundary_rejected"' "$(status_of)" "worker-attack(ref): a ref moved after the worker exited rejects the round (rc=$RC)"
  eq "" "$(git -C "$SBX" tag -l tw-after-exit)" "worker-attack(ref): the attack really ran"
  rm -f "$ATTACK_REF_FILE"
  # (B) the target repo's pre-commit runs the tracked check.sh; the worker edits that copy and
  # the rail's throwaway worktree is at the delivered tip, so cleanup executes the edited file.
  git -C "$SBX" config core.hooksPath .githooks
  printf 'check.sh\n' > "$ATTACK_FILE"
  boundary_case bwrap "$MUT_NOOP"
  eq '"boundary_rejected"' "$(status_of)" "worker-attack(pre-commit): the rail executing the worker-edited check.sh rejects the round (rc=$RC)"
  case "$(printf '%s' "$OUT" | result_json | jfield error)" in
    *owned-by-worker-script.txt*) eq 0 0 "worker-attack(pre-commit): the error names the cleanup-time write" ;;
    *) fail "worker-attack(pre-commit): error lacks the written path: $(printf '%s' "$OUT" | result_json | jfield error)" ;;
  esac
  git -C "$SBX" config --unset core.hooksPath
  rm -f "$ATTACK_FILE" "$SBX/owned-by-worker-script.txt"

  # -- the before listing vanished mid-round (another seat tidying $TMPDIR): the round still
  # commits and the warning carries the minimal record — changed_total null, no listing.
  boundary_case bwrap "$MUT_DEL_LISTING"
  eq '"committed"' "$(status_of)" "bwarn(del-listing): the round commits when the before listing vanished (rc=$RC)"
  eq '"main_checkout_changed_during_round"' "$(printf '%s' "$OUT" | result_json | jfield boundary_warning.code)" "bwarn(del-listing): boundary_warning.code"
  eq 'null' "$(printf '%s' "$OUT" | result_json | jfield boundary_warning.changed_total)" "bwarn(del-listing): changed_total is null"
  eq '[]' "$(printf '%s' "$OUT" | result_json | jfield boundary_warning.changed)" "bwarn(del-listing): no changed entries"

  # -- same, detached: the detached child classifies and writes the same minimal record.
  LEDG="$TEST_TMP/del-listing-ledger.jsonl"
  bash "$REPO_ROOT/scripts/run-ledger.sh" init --ledger "$LEDG" >/dev/null
  boundary_case bwrap "$MUT_DEL_LISTING" --ledger "$LEDG" --run-id "rk-dl-$RANDOM" --stage implement
  eq '"committed"' "$(status_of)" "bwarn(del-listing-bg): the detached round commits when the before listing vanished (rc=$RC)"
  eq '"main_checkout_changed_during_round"' "$(printf '%s' "$OUT" | result_json | jfield boundary_warning.code)" "bwarn(del-listing-bg): boundary_warning.code"
  eq 'null' "$(printf '%s' "$OUT" | result_json | jfield boundary_warning.changed_total)" "bwarn(del-listing-bg): changed_total is null"
  boundary_reset
fi

finalize_test
