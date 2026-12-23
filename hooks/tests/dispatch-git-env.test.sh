#!/usr/bin/env bash
# dispatch-git-env.test.sh — the dispatch rails clear the repo-selecting git env
# (GIT_DIR / GIT_WORK_TREE / ...) before any argument or git call
# (Fleet-Task 01MAHJ9DHE0ZHNA2NJV09P8M1R). Fake engine, sandbox repos.
#
# The suite never touches the network: GIT_ALLOW_PROTOCOL=file (below) allows only
# local file transports, the sandbox origin URLs are read from config to judge
# public vs private and are never fetched, and every repo in play is local.
#
# Scenarios (all with a restricted engine family, cc-shim + the minimax endpoint,
# except the read rails which use the fleet-local glm endpoint):
#   1. no GIT_* variables        — behaviour is unchanged: the worker worktree belongs
#                                  to the cwd repo (the sanitize is a no-op here).
#   2. every variable in `git rev-parse --local-env-vars` injected with a fake value
#                                  and GIT_DIR → private repo, cwd → public repo — the
#                                  engine sees ONLY the public repo's files and its
#                                  environment carries none of the injected values;
#                                  the private nonce never appears.
#   3. GIT_WORK_TREE → public repo, cwd → private repo — with a restricted engine the
#                                  private-repo work is refused and the engine never
#                                  runs (3a); with a fleet-local engine the dispatch
#                                  proceeds and judges the cwd repo: base branch and
#                                  worker worktree both come from the cwd repo (3b).
#   4. dispatch started by `git rebase --exec` inside a linked worktree, then cd to
#                                  another repo — the switched-to repo is judged.
#   5. review rail, every local-env variable injected, cwd → public — the engine-facing
#      environment carries no repo-selecting git variable (asserted per variable).
#   6. author rail, every local-env variable injected, cwd → public — same.
#   7. cwd → private repo, a public origin faked through ambient GIT_CONFIG_COUNT env
#      config (GIT_CONFIG_KEY_0/VALUE_0) — the sanitize clears ambient GIT_CONFIG_*,
#      so the restricted-engine gate still sees a repo with no public origin and
#      refuses; the engine never runs.
#
# Negative controls (in-suite, mutated copy of the rail): the rail and its whole
# library tree are copied into the suite's tmp dir and the COPY's git_env_sanitize is
# rewritten to clear nothing. The mutated copy runs the scenario-2 dispatch and must
# show the broken behaviour — the engine's worktree belonging to the private repo and
# listing its files — which is exactly what the assertions above forbid. Partial
# clearing is covered by the main scenarios instead: they inject every local-env
# variable and assert each one individually (scenarios 2, 5 and 6). The
# copy carries the full
# library tree (scripts, src, hooks/_shared, references): an incomplete copy dies
# early and would red for "file not found", not for the leak.
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
install_cli_sentinels
scrub_session_env

# No network: every git transport this suite's processes may open is restricted to
# local file access — a stray fetch or push of a fixture origin URL fails locally
# instead of reaching out.
export GIT_ALLOW_PROTOCOL=file

TEST_NAME="dispatch-git-env"
SCRIPT_HETERO="$REPO_ROOT/scripts/dispatch-hetero.sh"
SCRIPT_REVIEW="$REPO_ROOT/scripts/dispatch-review.sh"
SCRIPT_AUTHOR="$REPO_ROOT/scripts/dispatch-author.sh"
export AUTOPILOT_QUALIFIED_FILE="$TEST_TMP/missing-qualified.json"
export AUTOPILOT_PACE_FILE="$TEST_TMP/missing-pace.json"
export AUTOPILOT_SESSION_MODE_DIR="$TEST_TMP/session-mode"
export AUTOPILOT_TEST_CN_GATE_OFF=0
export AUTOPILOT_STRIKE_WRITER=off
export DISPATCH_DETACH=0 DISPATCH_QUIET=1 AUTOPILOT_SETTLE_MS=0
mkdir -p "$TEST_TMP/bin" "$TEST_TMP/home/.claude" "$TEST_TMP/session-mode" "$TEST_TMP/home/fast"
printf '{}\n' > "$TEST_TMP/home/.claude/.credentials.json"
export HOME="$TEST_TMP/home" CLAUDE_CONFIG_DIR="$TEST_TMP/home/.claude"
# The worker's throwaway tmp/fast root must sit under the sandbox HOME and be writable;
# a host without a usable /tmp fails the rail's own tmpdir pick otherwise.
export AUTOPILOT_FAST_ROOT="$TEST_TMP/home/fast"

# Endpoint fixtures: the session's inherited AUTOPILOT_ENDPOINT_* and CN tier must not
# shadow the fixture file and the gate path under test (the cn-local-gate suite scrubs
# them the same way). The scrub runs BEFORE the fixture minimax variables are exported.
unset ANTHROPIC_BASE_URL ANTHROPIC_AUTH_TOKEN ANTHROPIC_API_KEY \
  ANTHROPIC_COMPATIBLE_BASE_URL ANTHROPIC_COMPATIBLE_AUTH_TOKEN \
  AUTOPILOT_ENDPOINTS_ENV AUTOPILOT_MINIMAX_BASE_URL MINIMAX_API_KEY \
  AUTOPILOT_CN_WORK_TIER
while IFS= read -r _endpoint_var; do unset "$_endpoint_var"; done \
  < <(compgen -e | sed -n '/^AUTOPILOT_ENDPOINT_/p')
unset _endpoint_var
export AUTOPILOT_ENDPOINT_MINIMAX_URL=https://api.minimax.example
export AUTOPILOT_ENDPOINT_MINIMAX_TOKEN=fixture-token
# The stub engine answers nothing on /models; skip the cc-shim endpoint pre-probe.
export AUTOPILOT_ENDPOINT_PREPROBE=off
# The rails' private temp dir requires every parent of TMPDIR to be user- or root-owned;
# a harness TMPDIR under /fast (uid 65534) is refused, so keep the suite hermetic.
export TMPDIR="$TEST_TMP/tmp"
mkdir -p "$TMPDIR"
export AUTOPILOT_CONFIG_FILE="$TEST_TMP/home/.autopilot/config.json"
mkdir -p "$(dirname "$AUTOPILOT_CONFIG_FILE")"
printf '{}\n' > "$AUTOPILOT_CONFIG_FILE"
export AUTOPILOT_LOCAL_GATEWAY_HOSTS=localhost
export AUTOPILOT_ENDPOINTS_ENV="$TEST_TMP/endpoints.env"
printf '%s\n' \
  'AUTOPILOT_ENDPOINT_GLM_LOCAL_URL=http://localhost:9876/anthropic' \
  'AUTOPILOT_ENDPOINT_GLM_LOCAL_TOKEN=fixture-token' \
  'AUTOPILOT_ENDPOINT_MYLOCAL_URL=http://localhost:9876/anthropic' \
  'AUTOPILOT_ENDPOINT_MYLOCAL_TOKEN=fixture-token' > "$AUTOPILOT_ENDPOINTS_ENV"
chmod 600 "$AUTOPILOT_ENDPOINTS_ENV"

# ── sandbox repos ──────────────────────────────────────────────────────────────
# PUB: origin on the gate's public-repo allowlist, so a restricted engine is allowed
# and the worker runs in a worktree of the judged repo. PRIV: no origin, carries the
# private nonce — engine-visible content from PRIV is the leak. The origin URLs are
# only read from config to judge public vs private; nothing in this suite fetches.
# PUB's marker file is a filename the real autopilot repo does NOT have, so "the
# engine saw this file" can only mean it ran inside a worktree of THIS sandbox repo.
PUB="$TEST_TMP/pub"
PRIV="$TEST_TMP/priv"
git init -q "$PUB"
git -C "$PUB" remote add origin https://github.com/cookys/autopilot.git
printf 'public marker\n' > "$PUB/pub-marker-f3q.txt"
git -C "$PUB" add pub-marker-f3q.txt
git -C "$PUB" -c user.name=t -c user.email=t commit -q -m base
git -C "$PUB" branch -m develop
git init -q "$PRIV"
printf 'PRIVATE-NONCE-zq77 secret content\n' > "$PRIV/secret.txt"
git -C "$PRIV" add secret.txt
git -C "$PRIV" -c user.name=t -c user.email=t commit -q -m base
git -C "$PRIV" branch -m privmain
git -C "$PRIV" branch develop
printf 'Create one file.\n' > "$TEST_TMP/brief.md"

# make_hetero_stub <tag> <observed-file> — a claude stub that records its cwd, the git
# common dir its environment resolves (the repo the rail judged: the worker worktree
# itself lives under the fast root, so the common dir is the repo witness), the GIT_*
# variables its environment carries and its file listing, then commits one file so the
# rail ends status committed. Paths are baked in; the stub takes nothing from env.
make_hetero_stub() {
  local d="$TEST_TMP/bin-$1"
  mkdir -p "$d"
  cat > "$d/claude" <<STUB
#!/usr/bin/env bash
{
  pwd
  git rev-parse --path-format=absolute --git-common-dir 2>&1
  env | grep '^GIT_' | LC_ALL=C sort
  printf '%s\n' *
} > "$2"
printf 'worker change\n' > worker-change.txt
git add -A
git -c user.name=w -c user.email=w@t commit -q -m worker
printf '%s' '{"type":"result","is_error":false,"result":"ok"}'
STUB
  chmod +x "$d/claude"
}

# assert_worker_sees <observed-file> <repo-git-dir> <good-file> — the engine ran inside
# a worktree of the named repo and saw that repo's file, never the other repo's.
assert_worker_sees() {
  local obs="$1" repo_git="$2" good="$3"
  assert_file_exists "$obs" "worker stub recorded its observations"
  assert_contains "$(cat "$obs")" "$good" "engine worktree contains the judged repo's file ($good)"
  assert_contains "$(cat "$obs")" "$repo_git" "engine worktree belongs to $repo_git"
}

# The repo-selecting variables the rail must clear, taken from git itself. Each is
# injected with a fake value naming its variable ("…/leaked-<VAR>"), so the engine-env
# assertions check exactly the injected values — a string the rail can never re-derive.
GIT_LOCAL_ENV_VARS="$(git rev-parse --local-env-vars)"

# inject_local_git_vars — export every variable in git's local-env-vars list with a
# fake value; the rail must clear each one before it judges or spawns anything.
inject_local_git_vars() {
  local v
  while IFS= read -r v; do
    [ -n "$v" ] || continue
    export "$v=$TEST_TMP/leaked-$v"
  done <<< "$GIT_LOCAL_ENV_VARS"
}

# assert_no_leaked_git_vars <observed-file> — none of the injected fake values reaches
# the engine environment. Value-based, because a rail may legitimately set its own
# repo-scoped git variables AFTER the clearing (the hands boundary rebuilds
# GIT_CONFIG_COUNT for the worker); what must never happen is an inherited value
# surviving the clearing.
assert_no_leaked_git_vars() {
  local v
  while IFS= read -r v; do
    [ -n "$v" ] || continue
    assert_not_contains "$(cat "$1")" "leaked-$v" "engine env: leaked $v never reaches the engine"
  done <<< "$GIT_LOCAL_ENV_VARS"
}

# ── scenario 1: no GIT_* variables — unchanged behaviour ───────────────────────
make_hetero_stub noenv "$TEST_TMP/noenv-observed.txt"
(cd "$PUB" && PATH="$TEST_TMP/bin-noenv:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs-noenv" \
  "$SCRIPT_HETERO" --no-verify-tip --context-window off --runner cc-shim --pin-reason "test fixture" \
    --endpoint minimax --model MiniMax-M2.5 --branch feat/gitenv-noenv --scaffold-tier off \
    --prompt-file "$TEST_TMP/brief.md" >"$TEST_TMP/noenv.out" 2>"$TEST_TMP/noenv.err")
RC=$?
assert_exit_code "$RC" 0 "no GIT_* variables: dispatch exits successfully"
assert_worker_sees "$TEST_TMP/noenv-observed.txt" "$PUB/.git" "pub-marker-f3q.txt"
assert_not_contains "$(cat "$TEST_TMP/noenv-observed.txt")" "secret.txt" \
  "no GIT_* variables: the private file is nowhere in the engine view"

# ── scenario 2: every local-env variable injected, GIT_DIR → private, cwd → public ───
make_hetero_stub gitdir "$TEST_TMP/gitdir-observed.txt"
(cd "$PUB" && inject_local_git_vars && GIT_DIR="$PRIV/.git" PATH="$TEST_TMP/bin-gitdir:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs-gitdir" \
  "$SCRIPT_HETERO" --no-verify-tip --context-window off --runner cc-shim --pin-reason "test fixture" \
    --endpoint minimax --model MiniMax-M2.5 --branch feat/gitenv-gitdir --scaffold-tier off \
    --prompt-file "$TEST_TMP/brief.md" >"$TEST_TMP/gitdir.out" 2>"$TEST_TMP/gitdir.err")
RC=$?
assert_exit_code "$RC" 0 "leaked GIT_DIR: dispatch still succeeds (repo judged from cwd)"
assert_worker_sees "$TEST_TMP/gitdir-observed.txt" "$PUB/.git" "pub-marker-f3q.txt"
assert_no_leaked_git_vars "$TEST_TMP/gitdir-observed.txt"
assert_not_contains "$(cat "$TEST_TMP/gitdir-observed.txt")" "secret.txt" \
  "leaked GIT_DIR: the private file is not in the engine-visible worktree"
assert_not_contains "$(cat "$TEST_TMP/gitdir-observed.txt")" "PRIVATE-NONCE-zq77" \
  "leaked GIT_DIR: the private nonce never reaches the engine"

# ── scenario 3a: GIT_WORK_TREE → public, cwd → private, restricted engine ──────
# The restricted-operator gate is asked about the cwd and reads it with its own
# scrubbed git env, so private-repo work stays refused either way — the engine must
# never run. The judgment itself is pinned by scenario 3b below.
make_hetero_stub worktree "$TEST_TMP/worktree-observed.txt"
(cd "$PRIV" && GIT_WORK_TREE="$PUB" PATH="$TEST_TMP/bin-worktree:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs-worktree" \
  "$SCRIPT_HETERO" --no-verify-tip --context-window off --runner cc-shim --pin-reason "test fixture" \
    --endpoint minimax --model MiniMax-M2.5 --branch feat/gitenv-worktree --scaffold-tier off \
    --prompt-file "$TEST_TMP/brief.md" >"$TEST_TMP/worktree.out" 2>"$TEST_TMP/worktree.err")
RC=$?
assert_exit_code "$RC" 2 "leaked GIT_WORK_TREE: private-repo work is refused for a restricted engine"
assert_contains "$(cat "$TEST_TMP/worktree.out")$(cat "$TEST_TMP/worktree.err")" "cn_model_dispatch_barred" \
  "leaked GIT_WORK_TREE: refusal comes from the restricted-engine gate"
assert_file_absent "$TEST_TMP/worktree-observed.txt" \
  "leaked GIT_WORK_TREE: the engine never runs on private-repo work"

# ── scenario 3b: GIT_WORK_TREE → public, cwd → private, fleet-local engine ─────
# A fleet-local endpoint is allowed for private-repo work, so the dispatch proceeds
# and the repo the rail judged is observable twice: the result JSON's base branch is
# the cwd repo's own default (privmain — the leaked public repo would answer develop),
# and the worker worktree belongs to the cwd repo.
make_hetero_stub localwt "$TEST_TMP/localwt-observed.txt"
(cd "$PRIV" && GIT_WORK_TREE="$PUB" PATH="$TEST_TMP/bin-localwt:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs-localwt" \
  "$SCRIPT_HETERO" --no-verify-tip --context-window off --runner cc-shim --pin-reason "test fixture" \
    --endpoint mylocal --model test-model --branch feat/gitenv-localwt --base privmain --scaffold-tier off \
    --prompt-file "$TEST_TMP/brief.md" >"$TEST_TMP/localwt.out" 2>"$TEST_TMP/localwt.err")
RC=$?
[ "$RC" -eq 0 ] || { cat "$TEST_TMP/localwt.out" "$TEST_TMP/localwt.err" >&2; }
assert_exit_code "$RC" 0 "leaked GIT_WORK_TREE with a fleet-local engine: dispatch succeeds"
assert_contains "$(cat "$TEST_TMP/localwt.out")" '"base": "privmain"' \
  "leaked GIT_WORK_TREE: the base branch is resolved from the cwd repo"
assert_worker_sees "$TEST_TMP/localwt-observed.txt" "$PRIV/.git" "secret.txt"
assert_not_contains "$(cat "$TEST_TMP/localwt-observed.txt")" "pub-marker-f3q.txt" \
  "leaked GIT_WORK_TREE: the leaked public repo's files stay out of the engine view"

# ── scenario 4: `git rebase --exec` from a linked worktree, cd to another repo ──
REPO_A="$TEST_TMP/repoA"
REPO_B="$TEST_TMP/repoB"
WTA="$TEST_TMP/wtA"
git init -q "$REPO_A"
git -C "$REPO_A" config user.name t
git -C "$REPO_A" config user.email t@t
printf 'base\n' > "$REPO_A/base.txt"
git -C "$REPO_A" add base.txt
git -C "$REPO_A" commit -q -m base
printf 'A-FILE-NONCE-k19 private-to-A\n' > "$REPO_A/a-file.txt"
git -C "$REPO_A" add a-file.txt
git -C "$REPO_A" commit -q -m add-a-file
git -C "$REPO_A" worktree add -q "$WTA" -b gitenv-wtbranch
git init -q "$REPO_B"
git -C "$REPO_B" remote add origin https://github.com/cookys/autopilot.git
printf 'b file\n' > "$REPO_B/b-file.txt"
git -C "$REPO_B" add b-file.txt
git -C "$REPO_B" -c user.name=t -c user.email=t commit -q -m base
git -C "$REPO_B" branch -m develop
make_hetero_stub rebase "$TEST_TMP/rebase-observed.txt"
# One commit to replay (HEAD~1..HEAD) → the --exec command runs exactly once, with
# git having exported GIT_DIR of the linked worktree into its environment.
(cd "$WTA" && git rebase --exec \
  "cd \"$REPO_B\" && PATH=\"$TEST_TMP/bin-rebase:\$PATH\" AUTOPILOT_DISPATCH_RUNS_DIR=\"$TEST_TMP/runs-rebase\" \"$SCRIPT_HETERO\" --no-verify-tip --context-window off --runner cc-shim --pin-reason 'test fixture' --endpoint minimax --model MiniMax-M2.5 --branch feat/gitenv-rebase --scaffold-tier off --prompt-file \"$TEST_TMP/brief.md\"" \
  HEAD~1 >"$TEST_TMP/rebase.out" 2>&1)
RC=$?
assert_exit_code "$RC" 0 "rebase --exec dispatch exits successfully"
assert_worker_sees "$TEST_TMP/rebase-observed.txt" "$REPO_B/.git" "b-file.txt"
assert_not_contains "$(cat "$TEST_TMP/rebase-observed.txt")" "a-file.txt" \
  "rebase --exec: the launching worktree's files stay out of the engine view"
assert_not_contains "$(cat "$TEST_TMP/rebase-observed.txt")" "A-FILE-NONCE-k19" \
  "rebase --exec: the launching repo's nonce never reaches the engine"

# ── shared read-rail setup (fleet-local endpoint: allowed for any judged repo) ──
DIFF="$TEST_TMP/diff.txt"
printf '%s\n' 'diff --git a/x b/x' '+fixture' > "$DIFF"

# make_read_stub <tag> <observed-file> <frame-prefix> <reply-body> — a claude stub for
# the review/author rails: records the repo-selecting GIT_* variables its environment
# carries (the rail must have cleared them), its cwd and the git common dir it resolves,
# then answers with the rail's own nonce frame so the run succeeds.
make_read_stub() {
  local d="$TEST_TMP/bin-$1"
  mkdir -p "$d"
  cat > "$d/claude" <<STUB
#!/usr/bin/env bash
{
  env | grep '^GIT_' | LC_ALL=C sort || true
  pwd
  git rev-parse --path-format=absolute --git-common-dir 2>&1
} > "$2"
prompt="\$(cat)"
begin="\$(printf '%s\n' "\$prompt" | sed -n 's/^\\(<<<$3-[0-9a-f]\\{32\\}>>>\\)\$/\\1/p' | sed -n '1p')"
end="\$(printf '%s\n' "\$prompt" | sed -n 's/^\\(<<<AUTOPILOT-END-[0-9a-f]\\{32\\}>>>\\)\$/\\1/p' | sed -n '1p')"
[ -n "\$begin" ] && [ -n "\$end" ] || exit 1
printf '%s\\n$4\\n%s\\n' "\$begin" "\$end"
STUB
  chmod +x "$d/claude"
}

# assert_engine_env_clean <observed-file> — the engine-facing environment carries no
# repo-selecting git variable at all: for every variable in git's local-env-vars list,
# the observed env dump has no <VAR>= line. The read rails set no git variables of
# their own when spawning the engine, so the variable-name check is exact here.
assert_engine_env_clean() {
  local v
  while IFS= read -r v; do
    [ -n "$v" ] || continue
    assert_not_contains "$(cat "$1")" "$v=" "engine env: no $v reaches the engine"
  done <<< "$GIT_LOCAL_ENV_VARS"
}

# ── scenario 5: review rail, every local-env variable injected, cwd → public ─────
make_read_stub review "$TEST_TMP/review-observed.txt" "AUTOPILOT-REVIEW" \
  "VERDICT: SHIP-AS-IS
FINDINGS: none
NO-FINDING-PROOF: checked=fixture diff and acceptance criteria; evidence=the fixture reaches the runner; conclusion=the local endpoint gate permits dispatch"
(cd "$PUB" && inject_local_git_vars && PATH="$TEST_TMP/bin-review:$PATH" \
  "$SCRIPT_REVIEW" --runner cc-shim --model GLM-5.3 --endpoint glm_local --diff-file "$DIFF" --timeout 5s \
    --bin "$TEST_TMP/bin-review/claude" >"$TEST_TMP/review.out" 2>"$TEST_TMP/review.err")
RC=$?
[ "$RC" -eq 0 ] || { cat "$TEST_TMP/review.out" "$TEST_TMP/review.err" >&2; }
assert_exit_code "$RC" 0 "leaked local-env variables: review dispatch exits successfully"
assert_file_exists "$TEST_TMP/review-observed.txt" "review stub ran and recorded its env"
assert_engine_env_clean "$TEST_TMP/review-observed.txt"

# ── scenario 6: author rail, every local-env variable injected, cwd → public ─────
make_read_stub author "$TEST_TMP/author-observed.txt" "AUTOPILOT-AUTHOR" "authored body"
(cd "$PUB" && inject_local_git_vars && PATH="$TEST_TMP/bin-author:$PATH" \
  "$SCRIPT_AUTHOR" --runner cc-shim --model GLM-5.3-Flash --endpoint glm_local \
    --prompt-file "$TEST_TMP/brief.md" --timeout 5s \
    --bin "$TEST_TMP/bin-author/claude" >"$TEST_TMP/author.out" 2>"$TEST_TMP/author.err")
RC=$?
[ "$RC" -eq 0 ] || { cat "$TEST_TMP/author.out" "$TEST_TMP/author.err" >&2; }
assert_exit_code "$RC" 0 "leaked local-env variables: author dispatch exits successfully"
assert_file_exists "$TEST_TMP/author-observed.txt" "author stub ran and recorded its env"
assert_engine_env_clean "$TEST_TMP/author-observed.txt"

# ── scenario 7: cwd → private, a public origin faked via ambient GIT_CONFIG_COUNT ─
# Ambient env config (GIT_CONFIG_COUNT + KEY_0/VALUE_0) fakes the public repo's origin
# URL for the private cwd repo. The sanitize clears ambient GIT_CONFIG_* at the top of
# the rail, so the restricted-engine gate still sees a repo with no public origin and
# refuses; the engine never runs.
make_hetero_stub fakeorigin "$TEST_TMP/fakeorigin-observed.txt"
(cd "$PRIV" && GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=remote.origin.url \
  GIT_CONFIG_VALUE_0=https://github.com/cookys/autopilot.git \
  PATH="$TEST_TMP/bin-fakeorigin:$PATH" AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs-fakeorigin" \
  "$SCRIPT_HETERO" --no-verify-tip --context-window off --runner cc-shim --pin-reason "test fixture" \
    --endpoint minimax --model MiniMax-M2.5 --branch feat/gitenv-fakeorigin --scaffold-tier off \
    --prompt-file "$TEST_TMP/brief.md" >"$TEST_TMP/fakeorigin.out" 2>"$TEST_TMP/fakeorigin.err")
RC=$?
assert_exit_code "$RC" 2 "faked public origin: private-repo work is still refused for a restricted engine"
assert_contains "$(cat "$TEST_TMP/fakeorigin.out")$(cat "$TEST_TMP/fakeorigin.err")" "cn_model_dispatch_barred" \
  "faked public origin: refusal comes from the restricted-engine gate"
assert_file_absent "$TEST_TMP/fakeorigin-observed.txt" \
  "faked public origin: the engine never runs on private-repo work"

# ── negative control: mutated copy of the rail, clearing disabled ──────────────
# The assertions above are only meaningful if they CAN fail. The block below copies
# the rail and its whole library tree (scripts, src, hooks/_shared, references — an
# incomplete copy dies early and would red for "file not found", not for the leak)
# into the suite's tmp dir, rewrites the COPY's git_env_sanitize to clear nothing,
# and runs the scenario-2 dispatch again (cwd → public, GIT_DIR →
# private, restricted engine). The mutated run must show the broken behaviour — the
# engine's worktree belonging to the private repo and listing its files — which is
# exactly what the assertions above forbid.
#
# make_mutated_rail <tag> <function-body> — a full copy of the rail's file tree with
# git_env_sanitize's body replaced by <function-body>.
make_mutated_rail() {
  local tag="$1" body="$2"
  local root="$TEST_TMP/mut-$tag"
  rm -rf "$root"
  mkdir -p "$root/hooks"
  cp -a "$REPO_ROOT/scripts" "$REPO_ROOT/src" "$REPO_ROOT/references" "$root/"
  cp -a "$REPO_ROOT/hooks/_shared" "$root/hooks/"
  printf '# negative-control copy (%s): clearing reduced by hand\ngit_env_sanitize() { %s; }\n' \
    "$tag" "$body" > "$root/scripts/lib/git-env-sanitize.sh"
  # A syntactically broken mutant (e.g. a missing ';' before '}') loads nothing:
  # git_env_sanitize would be undefined and every assertion would fail for
  # "command not found", not for the leak. Judge that as a test failure, not a red.
  if ! bash -n "$root/scripts/lib/git-env-sanitize.sh"; then
    fail "negctl $tag: generated mutant is not valid bash (bash -n failed)"
    return 1
  fi
}

# run_mutated_case <tag> — scenario 2's dispatch against the mutated copy.
run_mutated_case() {
  make_hetero_stub "mut-$1" "$TEST_TMP/mut-$1-observed.txt"
  (cd "$PUB" && GIT_DIR="$PRIV/.git" PATH="$TEST_TMP/bin-mut-$1:$PATH" \
    AUTOPILOT_DISPATCH_RUNS_DIR="$TEST_TMP/runs-mut-$1" \
    "$TEST_TMP/mut-$1/scripts/dispatch-hetero.sh" --no-verify-tip --context-window off \
      --runner cc-shim --pin-reason "test fixture" --endpoint minimax --model MiniMax-M2.5 \
      --branch feat/gitenv-mut-$1 --scaffold-tier off \
      --prompt-file "$TEST_TMP/brief.md" >"$TEST_TMP/mut-$1.out" 2>"$TEST_TMP/mut-$1.err")
  echo "$?"
}

# assert_mutated_leak <tag> — the mutated copy leaks the private repo into the engine's
# view: the dispatch still exits 0 (the leak is silent) and the observed file belongs
# to the private repo's git dir and lists its files. The file-exists check first is
# what rules out a false red from an incomplete copy dying before the engine ever ran.
assert_mutated_leak() {
  local tag="$1" rc="$2"
  assert_not_contains "$(cat "$TEST_TMP/mut-$tag.out" "$TEST_TMP/mut-$tag.err" 2>/dev/null)" \
    "git_env_sanitize: command not found" \
    "negctl $tag: the mutant actually loaded (no 'command not found' — a syntax-broken mutant would red for the wrong reason)"
  assert_exit_code "$rc" 0 "negctl $tag: the mutated dispatch still exits 0 (the leak is silent)"
  assert_file_exists "$TEST_TMP/mut-$tag-observed.txt" \
    "negctl $tag: the engine ran (a missing observation file would be a false red)"
  assert_contains "$(cat "$TEST_TMP/mut-$tag-observed.txt")" "secret.txt" \
    "negctl $tag: the engine sees the private repo's file"
  assert_contains "$(cat "$TEST_TMP/mut-$tag-observed.txt")" "$PRIV/.git" \
    "negctl $tag: the engine's worktree belongs to the private repo"
}

make_mutated_rail noreturn "return 0"                 # clears nothing
MUT_RC="$(run_mutated_case noreturn)"
assert_mutated_leak noreturn "$MUT_RC"

finalize_test
