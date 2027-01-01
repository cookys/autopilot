#!/usr/bin/env bash
# dispatch-git-env.test.sh — the dispatch rails clear the repo-selecting git env
# (GIT_DIR / GIT_WORK_TREE / ...) before any argument or git call
# (Fleet-Task 01MAHJ9DHE0ZHNA2NJV09P8M1R). Fake engine, sandbox repos.
#
# The suite never touches the network: GIT_ALLOW_PROTOCOL=file (below) allows only
# local file transports, the sandbox origin URLs are read from config to judge
# public vs private and are never fetched, and every repo in play is local.
#
# Scenarios 1-7 run with a restricted engine family, cc-shim + the minimax endpoint,
# except the read rails which use the fleet-local glm endpoint. Scenarios 8-18 drive
# rails and entries whose engine side is a stub or a probe, so no model endpoint is
# contacted:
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
#   8. hetero-review-loop (node entry), cwd → public, GIT_DIR → private: the review
#      diff the loop builds and hands the engine must be the PUBLIC repo's diff; the
#      private nonce never reaches the engine-facing payload or environment.
#   9. dispatch-ticket (dry-run), cwd → public, GIT_DIR → private — the rail's first
#      git decision (branch derivation) resolves the cwd repo with a clean env.
#  10. dispatch-foreman, cwd → public, GIT_DIR → private — first git decision (the
#      restricted-engine gate's origin read inside the rail) resolves the cwd repo.
#  11. ladder-run, cwd → public, GIT_DIR → private — the ladder's own first git
#      decision (impl-commit validation) resolves the cwd repo. The impl child is a
#      stubbed dispatch-hetero in a copy of the scripts tree (a seam, not a mutation
#      of ladder-run itself).
#  12. ticket-run, cwd → public, GIT_DIR → private — the attempt-record base-sha
#      resolution (the rail's first git call) resolves the cwd repo. The claim gate
#      and the impl rail are stubbed via their own seams (TICKET_RUN_CLAIM_SH /
#      TICKET_RUN_HETERO, preset AUTOPILOT_TICKET_VERSION / REFILL_CLAIM_TOKEN).
#  13. bin/autopilot.js — the engine's real entry — driving `engine implement-review`
#      with fake implementation and review scripts, cwd → public, GIT_DIR → private:
#      the loop converges and the branch lands in the cwd repo. Negative control: the
#      same tree with the entry's sanitize line removed blocks at prepare_review.
#  14. the cn gate's origin judgment (originAllowlisted, which shares the list):
#      with a public origin faked through ambient GIT_CONFIG_COUNT, the private repo
#      is still judged private.
#  15. requiring the node entries never touches the importer's environment: a caller's
#      GIT_DIR survives a require of each entry.
#  16. dispatch-batch plan, cwd → public, GIT_DIR → private — the plan is emitted and
#      the first git call resolves the cwd repo.
#  17. dispatch-refill (--dry-run pick against a fake fleet), cwd → public,
#      GIT_DIR → private — the first git call (the merged check) resolves the cwd repo.
#  18. lane-launch (config fixture), cwd → public, GIT_DIR → private — the first git
#      call (the base resolution against the configured clone) carries a clean env and
#      answers the cwd repo.
#  19. bin/autopilot (the extensionless wrapper), same invocation as 13 — the wrapper
#      REQUIREs the main program, so autopilot.js's require.main guard never fires and
#      the wrapper's own sanitize call is the only clearing point.
#  20. dispatch-explore, cwd → public, GIT_DIR → private (then + GIT_WORK_TREE) — the
#      `git show` the reading engine answers with describes the public repo only.
#  21. dispatch-readback, cwd → public, GIT_DIR → private — the `git log` output the
#      model-requested read feeds back to the local checker carries only the public
#      repo's commits (a leaked GIT_DIR overrides the rail's `git -C <repo-root>`).
#  22. dispatch-vision-review, noncq and pm-switchboard started for real (not require)
#      with fake children recording the environment they receive — no GIT_DIR,
#      GIT_WORK_TREE or GIT_INDEX_FILE reaches any child.
#  23. dispatch-experience-critic (--review-cmd seat), cwd → public, GIT_DIR → private —
#      a deliverable only the private repo has is refused (rc 1) and the seat never runs.
#  24. offload-intake (fake fleet, fake rail), cwd → public, GIT_DIR + GIT_WORK_TREE →
#      private, payload without base_sha — the rail is bound to the public repo and the
#      private files never reach its working view.
#  25. repo-residue-sweep (scan + reap), cwd → public, GIT_DIR → private — the report
#      describes only the public repo, EVERY git call but the sanitize's own probe carries
#      a clean env, a branch merged into the integration ref is reported integrated (an
#      unmerged one unintegrated), and a reap under a leak pointing at a grafted foreign
#      copy does not delete --repo's unmerged branch; the private repo's worktree and
#      branches are byte-identical before and after, green run and negative controls alike
#      (sanitize line removed, and sanitize call back at the file tail).
#  26. lane-pipe/pipe4, cwd → public, GIT_DIR → private — the tip pin (the wrapper's first
#      git call) carries a clean env and resolves the cwd repo.
#  27. dispatch-plan-review, cwd → public, GIT_DIR → private — the plan-provenance read
#      (the entry's first git calls) carries a clean env and resolves the cwd repo.
#  28. refill-sweep (--dry-run census, fake fleet), cwd → public, GIT_DIR → private — the
#      first git call (the worktree scan) carries a clean env and resolves the cwd repo.
#  29. ticket-reconcile (dry), cwd → public, GIT_DIR → private — the R3 live-ref probe
#      (the first git call) carries a clean env and resolves the cwd repo.
#  30. release-handin (dry, --no-readback), cwd → public, GIT_DIR → private — the
#      merge-evidence git calls carry a clean env and resolve the cwd repo.
#  31. run-grok-implementer-ab, cwd → public, GIT_DIR → private — the base/candidate
#      resolution (the first git calls) carry a clean env; the run stops at its own
#      distinct-refs check before any clone or session.
#  32. mission-convergence-check (prepare, via src/mission), cwd → public, GIT_DIR →
#      private — the repo-identity git call carries a clean env and resolves the cwd repo.
#  33. the fleet tripwire's own negative control: a bare `fleet` on a PATH without any
#      fake fleet lands on the tripwire and is failed (the end-of-suite assertion can
#      red), the tripwire record is the only record, and the real fleet is not on that
#      PATH at all.
#
# No entry is skipped: every one of the entries above (and every entry sanitized on the
# develop side) really calls git, directly or through a child module.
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
# Scenario 8's node entry has its own control: a copy of the scripts tree with the
#     hetero-review-loop.js sanitize call line REMOVED (the pre-change code path)
#     running the scenario-8 collect and leaking the private nonce into the engine
#     payload; and a copy with the node lib reduced to clearing only GIT_DIR, run
#     through the scenario-14 origin probe: the ambient GIT_CONFIG_* env config then
#     survives and the private repo is judged public (the gap the shared list closes).
# Scenario 13's control: the full tree copy WITH the bin/autopilot.js sanitize line
#     removed (the pre-change entry) running the same implement-review invocation and
#     blocking at prepare_review — the phase the green run passes.
. "$(dirname "$0")/lib.sh"
pin_fake_build_host
install_cli_sentinels
scrub_session_env

# ── fleet-call witness + node-only PATH ───────────────────────────────────────
# lib.sh's sentinel logs only send/dispatch/reply. Prepend a per-invocation argv record so
# the end-of-suite assertion can prove EVERY fleet call this suite makes landed on a fake:
# every env -i PATH below leads with a fake fleet — the scenario's own stub where one
# exists (each logs to FLEET_CALLS_LOG), else the sentinel dir — and ends with the
# node-only dir, which holds ONLY a node symlink and the tripwire `fleet` below. The
# host's real fleet is therefore on NONE of these PATHs. THAT is the mechanism that catches
# a missing fake fleet: a rail whose fake fleet fell off its PATH reaches the tripwire,
# which records the argv and fails the call, and the end-of-suite assertion (before
# finalize_test) reds on any tripwire record. A courier write would also trip both the
# no-send assertion below and lib.sh's own finalize_test outbound check.
FLEET_CALLS_LOG="$TEST_TMP/fleet-calls.log"
FLEET_SENTINEL_CALLS="$FLEET_SENTINEL_DIR/calls.log"
# The generated wrapper line must be `printf '%s\n' "$*" >> <log>`: quoted format, a real
# newline escape — an unquoted or %-swallowed escape would record `%sn`-style lines.
{
  printf 'printf %s "$*" >> %q\n' "'%s\\n'" "$FLEET_SENTINEL_CALLS"
  cat "$FLEET_SENTINEL_DIR/fleet"
} > "$FLEET_SENTINEL_DIR/fleet.wrapped"
cat "$FLEET_SENTINEL_DIR/fleet.wrapped" > "$FLEET_SENTINEL_DIR/fleet"

# NODE_ONLY: the PATH backstop every env -i below ends with. `node` resolves (a symlink to
# the real binary — the suite and every rail it drives needs node); a bare `fleet` does
# NOT resolve to anything real — it hits the tripwire, which logs the argv and returns 1.
# The end-of-suite assertion treats any tripwire record as a red: it means a scenario's
# PATH lost its fake fleet and the call would have reached the host's real fleet.
NODE_ONLY="$TEST_TMP/node-only"
FLEET_TRIPWIRE_LOG="$TEST_TMP/fleet-tripwire.log"
mkdir -p "$NODE_ONLY"
ln -s "$(command -v node)" "$NODE_ONLY/node"
cat > "$NODE_ONLY/fleet" <<STUB
#!/usr/bin/env bash
{ printf 'args:'; printf ' <%s>' "\$@"; printf '\n'; } >> "$FLEET_TRIPWIRE_LOG"
exit 1
STUB
chmod +x "$NODE_ONLY/fleet"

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
# Removal records prefer ${XDG_RUNTIME_DIR:-$HOME/.autopilot}/autopilot/worktree-removals.jsonl; an
# ambient host value would send scenario-25 reap records into the live runtime log. Clear it so the
# documented $HOME/.autopilot fallback applies (same pattern as repo-residue-auto.test.sh).
export XDG_RUNTIME_DIR=""
# The worker's throwaway tmp/fast root must sit under the sandbox HOME and be writable;
# a host without a usable /tmp fails the rail's own tmpdir pick otherwise.
export AUTOPILOT_FAST_ROOT="$TEST_TMP/home/fast"
# The fixture fast root shares the test disk with every suite repo, so the seam pins a different
# dev: scenarios asserting fast-disk worktree placement (scenario 10) keep meaning "another disk"
# (fleet 01MB30XNN891MBFXA979TJMBB3).
export AUTOPILOT_TEST_FAST_DEV=2004318071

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
printf '任務類型：純程式碼\nCreate one file.\n' > "$TEST_TMP/brief.md"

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
  "$SCRIPT_HETERO" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --runner cc-shim --pin-reason "test fixture" \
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
  "$SCRIPT_HETERO" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --runner cc-shim --pin-reason "test fixture" \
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
  "$SCRIPT_HETERO" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --runner cc-shim --pin-reason "test fixture" \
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
  "$SCRIPT_HETERO" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --runner cc-shim --pin-reason "test fixture" \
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
  "cd \"$REPO_B\" && PATH=\"$TEST_TMP/bin-rebase:\$PATH\" AUTOPILOT_DISPATCH_RUNS_DIR=\"$TEST_TMP/runs-rebase\" \"$SCRIPT_HETERO\" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --runner cc-shim --pin-reason 'test fixture' --endpoint minimax --model MiniMax-M2.5 --branch feat/gitenv-rebase --scaffold-tier off --prompt-file \"$TEST_TMP/brief.md\"" \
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
  "$SCRIPT_HETERO" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off --runner cc-shim --pin-reason "test fixture" \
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
    "$TEST_TMP/mut-$1/scripts/dispatch-hetero.sh" --no-verify-tip --no-verify-reason test-stub-scores-own-output --context-window off \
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

# ── scenario 8: hetero-review-loop, leaked GIT_DIR must not feed the private repo ─
# The loop resolves base/head and builds the review diff with git in cwd/repo-root; with
# GIT_DIR inherited from the caller those calls answer the PRIVATE repo, so the diff handed
# to the (restricted) engine carries the private repo's content. Fixture: two repos sharing
# one base commit (identical tree/author/dates → identical sha), each with its own tip on
# `develop` — with the leak the diff base..head is computed in the private repo and the
# private nonce reaches the engine payload; with the sanitize the diff is the public tip.
LOOP_PUB="$TEST_TMP/loop-pub"
LOOP_PRIV="$TEST_TMP/loop-priv"
export GIT_AUTHOR_DATE="@1767225600 +0000" GIT_COMMITTER_DATE="@1767225600 +0000"
for _loop_repo in "$LOOP_PUB" "$LOOP_PRIV"; do
  git init -q "$_loop_repo"
  printf 'shared base\n' > "$_loop_repo/base-looq.txt"
  git -C "$_loop_repo" add base-looq.txt
  git -C "$_loop_repo" -c user.name=t -c user.email=t commit -q -m base-looq
done
export GIT_AUTHOR_DATE="@1767225700 +0000" GIT_COMMITTER_DATE="@1767225700 +0000"
LOOP_BASE="$(git -C "$LOOP_PUB" rev-parse HEAD)"
[ "$(git -C "$LOOP_PRIV" rev-parse HEAD)" = "$LOOP_BASE" ] || fail "loop fixture: the two repos' base commits have different shas"
printf 'public loop marker\n' > "$LOOP_PUB/pub-marker-looq.txt"
git -C "$LOOP_PUB" add pub-marker-looq.txt
git -C "$LOOP_PUB" -c user.name=t -c user.email=t commit -q -m pub-tip
git -C "$LOOP_PUB" branch -m develop
printf 'PRIVATE-NONCE-zq77 loop secret\n' > "$LOOP_PRIV/secret-looq.txt"
git -C "$LOOP_PRIV" add secret-looq.txt
git -C "$LOOP_PRIV" -c user.name=t -c user.email=t commit -q -m priv-tip
git -C "$LOOP_PRIV" branch -m privmain
git -C "$LOOP_PRIV" branch develop
unset GIT_AUTHOR_DATE GIT_COMMITTER_DATE

# The stub dispatch-review the loop drives via AUTOPILOT_DISPATCH_REVIEW_SCRIPT: records
# its argv, its GIT_* environment and the diff file it was handed (the engine-facing
# payload), then answers one review finding so collect completes.
LOOP_STUB="$TEST_TMP/loop-review-stub.sh"
LOOP_OBSERVED="$TEST_TMP/loop-observed.txt"
cat > "$LOOP_STUB" <<STUB
#!/usr/bin/env bash
{
  printf 'args:'; printf ' <%s>' "\$@"; printf '\n'
  env | grep '^GIT_' | LC_ALL=C sort || true
  prev=""; diff_file=""
  for a in "\$@"; do [ "\$prev" = "--diff-file" ] && diff_file="\$a"; prev="\$a"; done
  if [ -n "\$diff_file" ] && [ -r "\$diff_file" ]; then printf '--- diff-file content ---\n'; cat "\$diff_file"; fi
} > "$LOOP_OBSERVED"
printf '%s\n' '{"status":"reviewed","verdict":"FIX-THEN-SHIP","findings":"{\"findings\":[{\"class\":\"logic-drift\",\"class_sites\":[\"a.js:1\"],\"text\":\"fixture finding\"}]}"}'
STUB
chmod +x "$LOOP_STUB"
LOOP_FLEET_STUB="$TEST_TMP/loop-fleet-stub"
printf '#!/bin/sh\nprintf %%s\\n "$*" >> %q\necho "{\\"status\\":\\"open\\"}"\n' "$FLEET_CALLS_LOG" > "$LOOP_FLEET_STUB"; chmod +x "$LOOP_FLEET_STUB"

# run_loop_collect <scripts-root> — one collect against the loop in <scripts-root>
# (REPO_ROOT or a mutated copy). cwd → public, GIT_DIR → private. A fresh ledger per run.
run_loop_collect() {
  rm -rf "$TEST_TMP/loop-ledger" "$LOOP_OBSERVED"
  (cd "$LOOP_PUB" && env -i \
    "PATH=$FLEET_SENTINEL_DIR:$TEST_TMP/bin-loop:$NODE_ONLY:/usr/bin:/bin" \
    "HOME=$TEST_TMP" "TMPDIR=$TEST_TMP" \
    "AUTOPILOT_TEST_CN_GATE_OFF=1" \
    "AUTOPILOT_FLEET_TASK=01M8F07G74HH0N19TG1BPQPE59" "FLEET_BIN=$LOOP_FLEET_STUB" \
    "AUTOPILOT_DISPATCH_REVIEW_SCRIPT=$LOOP_STUB" \
    GIT_DIR="$LOOP_PRIV/.git" \
    node "$1/scripts/hetero-review-loop.js" collect --implementer-engine claude-sonnet-5 \
      --repo-root "$LOOP_PUB" --ledger "$TEST_TMP/loop-ledger" --phase looq --generation 1 \
      --branch develop --phase-base "$LOOP_BASE" \
      --seats "gpt-m1/low@codex" < /dev/null >"$TEST_TMP/loop.out" 2>"$TEST_TMP/loop.err")
  echo "$?"
}

# assert_loop_clean <tag> — the fixed behaviour: the engine payload is the public diff,
# the private nonce never appears, and the engine-facing environment carries no GIT_DIR.
assert_loop_clean() {
  assert_exit_code "$1" 0 "scenario 8 ($2): collect exits 0"
  assert_file_exists "$LOOP_OBSERVED" "scenario 8 ($2): the stub review ran and recorded the payload"
  assert_contains "$(cat "$LOOP_OBSERVED")" "pub-marker-looq.txt" \
    "scenario 8 ($2): the engine payload is the cwd (public) repo's diff"
  assert_not_contains "$(cat "$LOOP_OBSERVED")" "PRIVATE-NONCE-zq77" \
    "scenario 8 ($2): the private nonce never reaches the engine payload"
  assert_not_contains "$(cat "$LOOP_OBSERVED")" "secret-looq.txt" \
    "scenario 8 ($2): the private file is not in the engine payload"
  assert_not_contains "$(cat "$LOOP_OBSERVED")" "GIT_DIR=" \
    "scenario 8 ($2): the engine-facing environment carries no GIT_DIR"
}

mkdir -p "$TEST_TMP/bin-loop"
LOOP_RC="$(run_loop_collect "$REPO_ROOT")"
assert_loop_clean "$LOOP_RC" "fixed tree"

# ── scenario 8 negative controls (mutated copies, the pre-change code paths) ─────
# make_mutated_loop <tag> <mode> — a full copy of the scripts/src/references tree with
# either the loop's sanitize call line removed (noline) or the node lib reduced to
# clearing only GIT_DIR (gitdironly).
make_mutated_loop() {
  local tag="$1" mode="$2"
  local root="$TEST_TMP/mut-loop-$tag"
  rm -rf "$root"; mkdir -p "$root/hooks"
  cp -a "$REPO_ROOT/scripts" "$REPO_ROOT/src" "$REPO_ROOT/references" "$root/"
  cp -a "$REPO_ROOT/hooks/_shared" "$root/hooks/"
  case "$mode" in
    noline)
      grep -v 'gitEnvSanitize' "$REPO_ROOT/scripts/hetero-review-loop.js" > "$root/scripts/hetero-review-loop.js"
      ;;
    gitdironly)
      printf '%s\n' \
        "'use strict';" \
        "const names = ['GIT_DIR'];" \
        "function gitLocalEnvVarNames() { return [...names]; }" \
        "function gitEnvSanitize() { for (const n of names) delete process.env[n]; return process.env; }" \
        "module.exports = { gitEnvSanitize, gitLocalEnvVarNames };" \
        > "$root/scripts/lib/git-env-sanitize.js"
      ;;
  esac
}

# assert_loop_leak <tag> <rc> — the mutated copy leaks: the dispatch still exits 0 (the
# leak is silent), and the engine payload carries the private repo's diff and the leaked
# GIT_DIR.
assert_loop_leak() {
  assert_exit_code "$2" 0 "negctl loop-$1: the mutated collect still exits 0 (the leak is silent)"
  assert_file_exists "$LOOP_OBSERVED" \
    "negctl loop-$1: the stub review ran (a missing observation file would be a false red)"
  assert_contains "$(cat "$LOOP_OBSERVED")" "secret-looq.txt" \
    "negctl loop-$1: the engine payload carries the private repo's diff"
  assert_contains "$(cat "$LOOP_OBSERVED")" "PRIVATE-NONCE-zq77" \
    "negctl loop-$1: the private nonce reaches the engine payload"
  assert_contains "$(cat "$LOOP_OBSERVED")" "GIT_DIR=$LOOP_PRIV/.git" \
    "negctl loop-$1: the leaked GIT_DIR reaches the engine-facing environment"
}

make_mutated_loop noline noline
LOOP_RC="$(run_loop_collect "$TEST_TMP/mut-loop-noline")"
assert_loop_leak noline "$LOOP_RC"
# The list-reduced copy below is the node-lib negctl for scenario 14 — what it proves is
# described with scenario 14, the green twin on the unmutated tree.
make_mutated_loop gitdironly gitdironly
GATE_PROBE_MUT="$TEST_TMP/gate-probe-mut.js"
cat > "$GATE_PROBE_MUT" <<STUB
'use strict';
const { originAllowlisted } = require("$TEST_TMP/mut-loop-gitdironly/scripts/lib/cn-model-dispatch-gate");
process.stdout.write(String(originAllowlisted("$PRIV", {})) + "\n");
STUB
(cd "$PRIV" && env -i "PATH=$FLEET_SENTINEL_DIR:$NODE_ONLY:/usr/bin:/bin" \
  "HOME=$TEST_TMP" "TMPDIR=$TEST_TMP" \
  GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=remote.origin.url \
  GIT_CONFIG_VALUE_0=https://github.com/cookys/autopilot.git \
  node "$GATE_PROBE_MUT" >"$TEST_TMP/gate-probe-mut.out" 2>"$TEST_TMP/gate-probe-mut.err")
assert_exit_code "$?" 0 "negctl node-gitdironly: the origin probe runs on the mutated tree"
assert_contains "$(cat "$TEST_TMP/gate-probe-mut.out")" "true" \
  "negctl node-gitdironly: with the list reduced to GIT_DIR the faked public origin is believed (red)"

# ── scenarios 9-12: the shell rails' first git decision under a leaked GIT_DIR ────
# A PATH shim records every git child the rail spawns (cwd, argv, GIT_* env and the repo
# its environment resolves to), then execs the real git. The rail's FIRST git call that is
# not the sanitize's own `rev-parse --local-env-vars` probe must carry a clean environment
# (no leaked GIT_DIR) and resolve the cwd repo — any later failure of the rail is fine.
REAL_GIT="$(command -v git)"
GIT_CALL_LOG="$TEST_TMP/git-calls.log"
mkdir -p "$TEST_TMP/bin-rec"
cat > "$TEST_TMP/bin-rec/git" <<STUB
#!/usr/bin/env bash
{
  printf '=== call ===\n'
  printf 'cwd=%s\n' "\$(pwd)"
  printf 'args:'; printf ' <%s>' "\$@"; printf '\n'
  env | grep '^GIT_' | LC_ALL=C sort || true
  "$REAL_GIT" rev-parse --path-format=absolute --git-common-dir 2>&1
} >> "$GIT_CALL_LOG"
exec "$REAL_GIT" "\$@"
STUB
chmod +x "$TEST_TMP/bin-rec/git"

# first_git_call <log> — print the first recorded call that is not the local-env-vars probe.
first_git_call() {
  awk '
    /^=== call ===$/ { if (block != "" && block !~ /--local-env-vars/) { print block; exit } block=""; inblock=1 }
    inblock { block = block $0 "\n" }
    END { if (block != "" && block !~ /--local-env-vars/) print block }
  ' "$1"
}

# assert_first_call_clean <tag> — the rail's first git decision: cwd is the public repo,
# the child env carries no leaked GIT_DIR, and the resolved repo is the public repo's.
assert_first_call_clean() {
  assert_contains "$1" "cwd=$PUB" "scenario $2: the rail's first git call runs in the cwd (public) repo"
  assert_not_contains "$1" "GIT_DIR=" "scenario $2: the rail's first git call carries no leaked GIT_DIR"
  assert_contains "$1" "$PUB/.git" "scenario $2: the rail's first git decision resolves the cwd repo"
}

# dirty_git_calls <log> — print every recorded call that is NOT the sanitize's own
# local-env-vars probe yet still carries a leaked GIT_DIR. Print-only helper: the caller
# asserts on the output (empty = clean), so the pass/fail counting stays in the assert
# helpers. Scenario 25 uses it for the ALL-calls form: the sweep classifies through
# lib/merged-status, whose module-level GIT_ENV freezes process.env at require time, so
# a sanitize that runs after the requires leaves every merged-status call — not just the
# first one — answering the leaked repo.
dirty_git_calls() {
  awk '
    /^=== call ===$/ { if (block != "" && block !~ /--local-env-vars/ && block ~ /(^|\n)GIT_DIR=/) print block; block=""; inblock=1; next }
    inblock { block = block $0 "\n" }
    END { if (block != "" && block !~ /--local-env-vars/ && block ~ /(^|\n)GIT_DIR=/) print block }
  ' "$1"
}

# ── scenario 9: dispatch-ticket (dry-run keeps steps 1-3, incl. branch derivation) ──
DT_FLEET="$TEST_TMP/bin-fleetdt"
mkdir -p "$DT_FLEET"
printf '#!/bin/sh\nprintf %%s\\n "$*" >> %q\necho '\''{"title":"t","body":"b","done_when_items":[{"text":"do it"}]}'\''\n' "$FLEET_CALLS_LOG" > "$DT_FLEET/fleet"
chmod +x "$DT_FLEET/fleet"
: > "$GIT_CALL_LOG"
(cd "$PUB" && env -i \
  "PATH=$DT_FLEET:$FLEET_SENTINEL_DIR:$TEST_TMP/bin-rec:$TEST_TMP/bin:$NODE_ONLY:/usr/bin:/bin" \
  "HOME=$TEST_TMP" "TMPDIR=$TEST_TMP" "AUTOPILOT_FAST_ROOT=$TEST_TMP/home/fast" \
  GIT_DIR="$PRIV/.git" \
  bash "$REPO_ROOT/scripts/dispatch-ticket.sh" 01M8F07G74HH0N19TG1BPQPE59 --dry-run --repo-root "$PUB" \
    --goal "gitenv probe" >"$TEST_TMP/dt.out" 2>"$TEST_TMP/dt.err")
assert_exit_code "$?" 0 "scenario 9: dispatch-ticket dry-run exits 0"
assert_file_exists "$GIT_CALL_LOG" "scenario 9: the rail made git calls"
assert_first_call_clean "$(first_git_call "$GIT_CALL_LOG")" 9

# ── scenario 10: dispatch-foreman (the gate's origin read inside the rail) ───────
# The plan file the data gate requires, then a REAL run: the fake kimi engine records the
# cwd and file listing it works on, so the scenario can assert the engine ran inside a
# worktree of the cwd (public) repo and never saw the private repo's file.
printf '1. carry the plan out\n' > "$TEST_TMP/plan.md"
FOREMAN_OBS="$TEST_TMP/foreman-observed.txt"
cat > "$TEST_TMP/bin/kimi-stub" <<STUB
#!/usr/bin/env bash
{
  printf 'cwd=%s\n' "\$(pwd)"
  printf '%s\n' *
} > "$FOREMAN_OBS"
exit 0
STUB
chmod +x "$TEST_TMP/bin/kimi-stub"
: > "$GIT_CALL_LOG"
(cd "$PUB" && env -i \
  "PATH=$TEST_TMP/bin-rec:$FLEET_SENTINEL_DIR:$TEST_TMP/bin:$NODE_ONLY:/usr/bin:/bin" \
  "HOME=$TEST_TMP" "TMPDIR=$TEST_TMP" "AUTOPILOT_FAST_ROOT=$TEST_TMP/home/fast" \
  "AUTOPILOT_FOREMAN_ALLOW_KIMI=1" "AUTOPILOT_KIMI_LOCAL_ALLOW=1" \
  GIT_DIR="$PRIV/.git" \
  bash "$REPO_ROOT/scripts/dispatch-foreman.sh" --brief-file "$TEST_TMP/brief.md" \
    --plan-file "$TEST_TMP/plan.md" --model kimi-test --kimi-bin "$TEST_TMP/bin/kimi-stub" \
    --timeout 20 --handoff-timeout 5 --poll 1 --run-dir "$TEST_TMP/foreman-run" \
    >"$TEST_TMP/foreman.out" 2>"$TEST_TMP/foreman.err")
assert_file_exists "$GIT_CALL_LOG" "scenario 10: the rail made git calls"
assert_first_call_clean "$(first_git_call "$GIT_CALL_LOG")" 10
assert_file_exists "$FOREMAN_OBS" "scenario 10: the fake foreman engine ran"
assert_contains "$(cat "$FOREMAN_OBS")" "pub-marker-f3q.txt" \
  "scenario 10: the engine's worktree belongs to the cwd (public) repo's content"
assert_contains "$(cat "$FOREMAN_OBS")" "cwd=$TEST_TMP/home/fast/hetero-wt/foreman-" \
  "scenario 10: the engine ran inside the foreman's fresh worktree, not a repo checkout"
assert_not_contains "$(cat "$FOREMAN_OBS")" "secret.txt" \
  "scenario 10: the private file never reaches the engine's view"
# Negative control: a tree copy with the foreman's sanitize call line removed — the
# pre-change path — opens the worktree in the LEAKED repo: the engine ends up working
# on the private repo's files.
FOREMAN_TREE_NOLINE="$TEST_TMP/foreman-tree-noline"
rm -rf "$FOREMAN_TREE_NOLINE"; mkdir -p "$FOREMAN_TREE_NOLINE/hooks"
cp -a "$REPO_ROOT/scripts" "$REPO_ROOT/src" "$REPO_ROOT/references" "$FOREMAN_TREE_NOLINE/"
cp -a "$REPO_ROOT/hooks/_shared" "$FOREMAN_TREE_NOLINE/hooks/"
grep -v 'git_env_sanitize' "$REPO_ROOT/scripts/dispatch-foreman.sh" > "$FOREMAN_TREE_NOLINE/scripts/dispatch-foreman.sh"
FOREMAN_OBS_NEG="$TEST_TMP/foreman-observed-neg.txt"
cat > "$TEST_TMP/bin/kimi-stub-neg" <<STUB
#!/usr/bin/env bash
{
  printf 'cwd=%s\n' "\$(pwd)"
  printf '%s\n' *
} > "$FOREMAN_OBS_NEG"
exit 0
STUB
chmod +x "$TEST_TMP/bin/kimi-stub-neg"
(cd "$PUB" && env -i \
  "PATH=$TEST_TMP/bin-rec:$FLEET_SENTINEL_DIR:$TEST_TMP/bin:$NODE_ONLY:/usr/bin:/bin" \
  "HOME=$TEST_TMP" "TMPDIR=$TEST_TMP" "AUTOPILOT_FAST_ROOT=$TEST_TMP/home/fast" \
  "AUTOPILOT_FOREMAN_ALLOW_KIMI=1" "AUTOPILOT_KIMI_LOCAL_ALLOW=1" \
  GIT_DIR="$PRIV/.git" \
  bash "$FOREMAN_TREE_NOLINE/scripts/dispatch-foreman.sh" --brief-file "$TEST_TMP/brief.md" \
    --plan-file "$TEST_TMP/plan.md" --model kimi-test --kimi-bin "$TEST_TMP/bin/kimi-stub-neg" \
    --timeout 20 --handoff-timeout 5 --poll 1 --run-dir "$TEST_TMP/foreman-run-neg" \
    >"$TEST_TMP/foreman-neg.out" 2>"$TEST_TMP/foreman-neg.err")
assert_file_exists "$FOREMAN_OBS_NEG" "negctl foreman-noline: the fake engine ran on the mutated tree"
assert_contains "$(cat "$FOREMAN_OBS_NEG")" "secret.txt" \
  "negctl foreman-noline: the engine works on the private repo's files (red)"

# ── scenario 11: ladder-run (impl via a stubbed hetero child in a tree copy) ────
LADDER_TREE="$TEST_TMP/ladder-tree"
rm -rf "$LADDER_TREE"; mkdir -p "$LADDER_TREE/hooks"
cp -a "$REPO_ROOT/scripts" "$REPO_ROOT/src" "$REPO_ROOT/references" "$LADDER_TREE/"
cp -a "$REPO_ROOT/hooks/_shared" "$LADDER_TREE/hooks/"
PUB_TIP="$(git -C "$PUB" rev-parse HEAD)"
cat > "$LADDER_TREE/scripts/dispatch-hetero.sh" <<STUB
#!/usr/bin/env bash
printf '%s\n' '{"status":"committed","commit":"$PUB_TIP","branch":"ladder-br"}'
STUB
chmod +x "$LADDER_TREE/scripts/dispatch-hetero.sh"
printf '%s\n' '{"classes":{"t":{"tier":"T0"}},"policy":{"escape_rate_max":0.1,"endorsement_rate_min":0.5,"min_samples":2,"demote_on_escape":true,"t1_sample_rate":1.0}}' > "$TEST_TMP/qc-state.json"
: > "$GIT_CALL_LOG"
(cd "$PUB" && env -i \
  "PATH=$TEST_TMP/bin-rec:$FLEET_SENTINEL_DIR:$TEST_TMP/bin:$NODE_ONLY:/usr/bin:/bin" \
  "HOME=$TEST_TMP" "TMPDIR=$TEST_TMP" "AUTOPILOT_FAST_ROOT=$TEST_TMP/home/fast" \
  GIT_DIR="$PRIV/.git" \
  bash "$LADDER_TREE/scripts/ladder-run.sh" run --task-class t --change-id c1 --repo r \
    --state-file "$TEST_TMP/qc-state.json" --impl-prompt-file "$TEST_TMP/brief.md" \
    --branch ladder-br --base-sha "$PUB_TIP" --head-sha "$PUB_TIP" \
    --store "$TEST_TMP/qc-store" >"$TEST_TMP/ladder.out" 2>"$TEST_TMP/ladder.err")
assert_file_exists "$GIT_CALL_LOG" "scenario 11: the rail made git calls"
assert_first_call_clean "$(first_git_call "$GIT_CALL_LOG")" 11

# ── scenario 12: ticket-run (claim gate stubbed by its own seams, impl rail stubbed) ──
printf '#!/usr/bin/env bash\nexit 0\n' > "$TEST_TMP/claim-stub"; chmod +x "$TEST_TMP/claim-stub"
printf '#!/usr/bin/env bash\necho "{}" >&2\nexit 1\n' > "$TEST_TMP/hetero-stub"; chmod +x "$TEST_TMP/hetero-stub"
: > "$GIT_CALL_LOG"
(cd "$PUB" && env -i \
  "PATH=$TEST_TMP/bin-rec:$FLEET_SENTINEL_DIR:$TEST_TMP/bin:$NODE_ONLY:/usr/bin:/bin" \
  "HOME=$TEST_TMP" "TMPDIR=$TEST_TMP" "AUTOPILOT_FAST_ROOT=$TEST_TMP/home/fast" \
  "AUTOPILOT_TICKET_VERSION=ver-1" "REFILL_CLAIM_TOKEN=tok-1" \
  "TICKET_RUN_CLAIM_SH=$TEST_TMP/claim-stub" "TICKET_RUN_HETERO=$TEST_TMP/hetero-stub" \
  GIT_DIR="$PRIV/.git" \
  bash "$REPO_ROOT/scripts/ticket-run.sh" --brief "$TEST_TMP/brief.md" \
    --fleet-task 01M8F07G74HH0N19TG1BPQPE59 --branch feat/tr-gitenv --repo-root "$PUB" \
    --out "$TEST_TMP/tr-state.json" --impl-runner local --impl-model qwen4-a3b \
    >"$TEST_TMP/tr.out" 2>"$TEST_TMP/tr.err")
assert_file_exists "$GIT_CALL_LOG" "scenario 12: the rail made git calls"
assert_first_call_clean "$(first_git_call "$GIT_CALL_LOG")" 12

# ── scenario 13: the engine's real entry (bin/autopilot.js) ────────────────────
# `engine implement-review` through the CLI entry, cwd → public, GIT_DIR → private, the
# implementation and review seats faked by stub scripts inside a full tree copy (the
# runners resolve scripts/dispatch-{hetero,review}.sh off the entry's own tree, so the
# copy is what makes fakes possible without mutating the real tree). Green: the loop
# converges and the implementation branch lands in the cwd (public) repo. The engine
# module itself keeps NO sanitize of its own — the entry is the only clearing point, so
# the negative control below removes exactly that line from the COPY.
ENGINE_TREE="$TEST_TMP/engine-tree"
rm -rf "$ENGINE_TREE"; mkdir -p "$ENGINE_TREE/hooks"
cp -a "$REPO_ROOT/scripts" "$REPO_ROOT/src" "$REPO_ROOT/references" "$REPO_ROOT/bin" \
  "$REPO_ROOT/schemas" "$REPO_ROOT/profiles" "$REPO_ROOT/project-config-template" "$ENGINE_TREE/"
cp -a "$REPO_ROOT/hooks/_shared" "$ENGINE_TREE/hooks/"
# The roster comes from the copy's own review-loop config, pinned to two fixture seats so
# the scenario cannot drift with the shipped default template. The reviewer is NOT
# scorecard-qualified here; the loop is invoked with the documented
# --allow-unqualified-reviewer escape hatch, so no scorecard fixture is needed.
cat > "$ENGINE_TREE/project-config-template/review-loop-config.md" <<'CFG'
- override: reviewer | until 2099-01-01 | test fixture seat
- reviewer_engine: MiniMax-M3
- reviewer_effort: high
- reviewer_runner: cc-shim
- reviewer_endpoint: minimax
- reviewer_limitation: minimax-false-central-claim-5-of-6
- reviewer_limitation_required: true
- override: implementer | until 2099-01-01 | test fixture seat
- implementer_engine: grok-4.7
- implementer_effort: high
- implementer_runner: grok
CFG
# Fake implementation seat: commits one file on --branch (git plumbing in whatever repo
# its sanitized — or, in the control, leaked — git discovery answers) and prints the
# result JSON dispatchImplementJson parses.
cat > "$ENGINE_TREE/scripts/dispatch-hetero.sh" <<STUB
#!/usr/bin/env bash
branch=""; base=""
while [ \$# -gt 0 ]; do
  case "\$1" in
    --branch) branch="\$2"; shift 2 ;;
    --base) base="\$2"; shift 2 ;;
    *) shift ;;
  esac
done
[ -n "\$branch" ] && [ -n "\$base" ] || { echo '{"status":"failed","error":"stub needs --branch/--base"}'; exit 0; }
blob="\$(printf 'implemented\n' | git hash-object -w --stdin)"
tree="\$(printf '100644 blob %s\timplemented-eng13.txt\n' "\$blob" | git mktree)"
parent=""
if git cat-file -e "\${base}^{tree}" 2>/dev/null; then
  parent="\$(git rev-parse "\${base}^{commit}" 2>/dev/null || printf '')"
fi
c="\$(GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t git commit-tree "\$tree" \${parent:+-p "\$parent"} -m 'stub: implement')"
git update-ref "refs/heads/\$branch" "\$c"
printf '%s\n' "{\"status\":\"committed\",\"runner\":\"grok\",\"model\":\"grok-4.7\",\"branch\":\"\$branch\",\"base\":\"\$base\",\"commit\":\"\$c\",\"containment\":\"plain\",\"contained\":true,\"files_changed\":1,\"insertions\":1,\"deletions\":0,\"worktree\":\"\$PWD\",\"agent_log\":\"\$PWD/agent-log\",\"error\":null}"
STUB
chmod +x "$ENGINE_TREE/scripts/dispatch-hetero.sh"
# Fake review seat: one reviewed SHIP-AS-IS result, the shape the review parser requires.
cat > "$ENGINE_TREE/scripts/dispatch-review.sh" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' '{"status":"reviewed","runner":"cc-shim","model":"MiniMax-M3","verdict":"SHIP-AS-IS","findings":"none","no_finding_proof":"checked=fixture diff and acceptance criteria; evidence=the stub review ran and answered; conclusion=the loop may converge","raw_log":"stub-log","error":null,"usage":null}'
STUB
chmod +x "$ENGINE_TREE/scripts/dispatch-review.sh"
ENGINE_BR="eng13-br"
(cd "$PUB" && env -i "PATH=$FLEET_SENTINEL_DIR:$NODE_ONLY:/usr/bin:/bin" \
  "HOME=$TEST_TMP" "TMPDIR=$TEST_TMP" GIT_DIR="$PRIV/.git" \
  node "$ENGINE_TREE/bin/autopilot.js" engine implement-review --legacy-unmanaged \
    --prompt-file "$TEST_TMP/brief.md" --branch "$ENGINE_BR" --base "$PUB_TIP" --max-rounds 1 \
    --allow-unqualified-reviewer \
  >"$TEST_TMP/engine-entry.out" 2>"$TEST_TMP/engine-entry.err")
assert_exit_code "$?" 0 "scenario 13: implement-review through bin/autopilot.js converges under a leaked GIT_DIR"
assert_contains "$(cat "$TEST_TMP/engine-entry.out")" '"status":"converged"' \
  "scenario 13: the loop's verdict is converged"
git -C "$PUB" rev-parse --verify --quiet "refs/heads/$ENGINE_BR" >/dev/null
assert_exit_code "$?" 0 "scenario 13: the implementation branch exists in the cwd (public) repo"
git -C "$PRIV" rev-parse --verify --quiet "refs/heads/$ENGINE_BR" >/dev/null
assert_exit_code "$?" 1 "scenario 13: the implementation branch never reaches the private repo"
# Negative control: the same tree with the entry's sanitize line removed — the pre-change
# code path — blocks at prepare_review (the review diff's git answers the private repo,
# where the public base sha does not exist).
ENGINE_TREE_NOLINE="$TEST_TMP/engine-tree-noline"
rm -rf "$ENGINE_TREE_NOLINE"; cp -a "$ENGINE_TREE" "$ENGINE_TREE_NOLINE"
grep -v 'gitEnvSanitize' "$ENGINE_TREE/bin/autopilot.js" > "$ENGINE_TREE_NOLINE/bin/autopilot.js"
(cd "$PUB" && env -i "PATH=$FLEET_SENTINEL_DIR:$NODE_ONLY:/usr/bin:/bin" \
  "HOME=$TEST_TMP" "TMPDIR=$TEST_TMP" GIT_DIR="$PRIV/.git" \
  node "$ENGINE_TREE_NOLINE/bin/autopilot.js" engine implement-review --legacy-unmanaged \
    --prompt-file "$TEST_TMP/brief.md" --branch "eng13n-br" --base "$PUB_TIP" --max-rounds 1 \
    --allow-unqualified-reviewer \
  >"$TEST_TMP/engine-entry-neg.out" 2>"$TEST_TMP/engine-entry-neg.err")
assert_exit_code "$?" 1 "negctl entry-noline: the run without the entry's sanitize line fails"
assert_contains "$(cat "$TEST_TMP/engine-entry-neg.out")" '"phase":"prepare_review"' \
  "negctl entry-noline: the run blocks at prepare_review (the leak's first git casualty)"

# ── scenario 14: the cn gate's origin judgment shares the list ───────────────────
# With a public origin faked through ambient GIT_CONFIG_COUNT env config, the private
# repo is still judged private (originAllowlisted runs the gate's git child with the
# shared list — the old hand-rolled five-key list kept GIT_CONFIG_COUNT and read the
# fake origin, judging the private repo public). Negative control (built in the
# scenario-8 block above): a copy of the node lib reduced to clearing only GIT_DIR —
# the ambient GIT_CONFIG_* env config then survives the probe and the private repo is
# judged public (red).
GATE_PROBE="$TEST_TMP/gate-probe.js"
cat > "$GATE_PROBE" <<STUB
'use strict';
const { originAllowlisted } = require("$REPO_ROOT/scripts/lib/cn-model-dispatch-gate");
process.stdout.write(String(originAllowlisted("$PRIV", {})) + "\n");
STUB
(cd "$PRIV" && env -i "PATH=$FLEET_SENTINEL_DIR:$NODE_ONLY:/usr/bin:/bin" \
  "HOME=$TEST_TMP" "TMPDIR=$TEST_TMP" \
  GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=remote.origin.url \
  GIT_CONFIG_VALUE_0=https://github.com/cookys/autopilot.git \
  node "$GATE_PROBE" >"$TEST_TMP/gate-probe.out" 2>"$TEST_TMP/gate-probe.err")
assert_exit_code "$?" 0 "scenario 14: the gate's origin judgment runs"
assert_contains "$(cat "$TEST_TMP/gate-probe.out")" "false" \
  "scenario 14: the private repo with a faked public origin is still judged private"

# ── scenario 15: requiring a node entry never touches the importer's environment ──
REQUIRE_PROBE="$TEST_TMP/require-probe.js"
cat > "$REQUIRE_PROBE" <<STUB
'use strict';
// Requires the named entry as an importer would (GIT_DIR already set below) and records
// the importer's environment at process exit — some entries run their own main on require
// and exit, so the dump must ride the exit hook. argv: <entry-module> <out-file>.
const fs = require('fs');
process.env.GIT_DIR = '/importer/repo/.git';
process.env.AUTOPILOT_REQUIRE_PROBE = 'sentinel';
process.on('exit', () => {
  fs.writeFileSync(process.argv[3], JSON.stringify({
    git_dir: process.env.GIT_DIR || '',
    sentinel: process.env.AUTOPILOT_REQUIRE_PROBE || '',
  }));
});
require(process.argv[2]);
STUB
for _entry in scripts/hetero-review-loop.js scripts/dispatch-vision-review.js scripts/noncq.js scripts/pm-switchboard.js src/engine/autopilot-engine.js; do
  env -i "PATH=$FLEET_SENTINEL_DIR:$NODE_ONLY:/usr/bin:/bin" \
    "HOME=$TEST_TMP" "TMPDIR=$TEST_TMP" \
    node "$REQUIRE_PROBE" "$REPO_ROOT/$_entry" "$TEST_TMP/require-probe.json" \
    >"$TEST_TMP/require-probe.out" 2>"$TEST_TMP/require-probe.err"
  _rp_rc="$?"
  # Two of the entries run their own main on require and exit with a usage code; the
  # contract under test is the importer's environment, not the entry's own exit code.
  [ "$_rp_rc" = 0 ] || [ "$_rp_rc" = 2 ] || \
    fail "scenario 15: requiring $_entry completes (rc=$_rp_rc, expected 0 or a usage 2)"
  _rp="$(cat "$TEST_TMP/require-probe.json" 2>/dev/null || printf '')"
  assert_contains "$_rp" '/importer/repo/.git' \
    "scenario 15: the importer's GIT_DIR survives a require of $_entry"
  assert_contains "$_rp" 'sentinel' \
    "scenario 15: the importer's other environment survives a require of $_entry"
done
unset _entry _rp _rp_rc

# ── scenarios 16-18: dispatch-batch / dispatch-refill / lane-launch ──────────────
# The remaining shell entries, same shape as scenarios 9-12: with cwd → public and
# GIT_DIR → private, each entry's FIRST git call (the shim records every child; the
# sanitize's own local-env-vars probe is skipped) carries a clean environment and
# resolves the cwd repo. Cheapest real invocation per entry — no engine, no dispatch.
#
# scenario 17's fake fleet answers only the CLI surface the dry-run pick path uses
# (queue read, lock acquire/release, task show/approvals/comment); behaviour is driven
# by $REFILL_FLEET_MODE files, the same shape as dispatch-refill-fixture.sh.
REFILL_FLEET_MODE="$TEST_TMP/refill-fleet-mode"
REFILL_FLEET_ARGS="$TEST_TMP/refill-fleet-args.txt"
mkdir -p "$REFILL_FLEET_MODE" "$TEST_TMP/bin-refill-fleet"
printf '%s\n' '[{"task_id":"01M9TESTWCFRYB0H3R376TF3PB","state":"open","waiting_on":null,"priority":"P1","created_at":"2026-12-12T01:00:00Z","title":"gitenv probe","refill_ok":true}]' \
  > "$REFILL_FLEET_MODE/queue"
printf '%s\n' '{"title":"gitenv probe","body":"do the thing","state":"open"}' > "$REFILL_FLEET_MODE/show_body"
cat > "$TEST_TMP/bin-refill-fleet/fleet" <<STUB
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "$REFILL_FLEET_ARGS"
mode() { cat "$REFILL_FLEET_MODE/\$1" 2>/dev/null; }
case "\$1 \${2:-}" in
  "task list") printf 'unknown flag\n' >&2; exit 2 ;;
  "tasks --assignee") mode queue; exit 0 ;;
  "task show") mode show_body; exit 0 ;;
  "task approvals") printf '%s\n' '{"approvals":[]}'; exit 0 ;;
  "task comment") exit 0 ;;
  "lock acquire")
    printf 'fleet lock: (courier fallback note)\n' >&2
    printf 'acquired: %s holder=other ttl=%ss\n' "\${3:-}" "\${5:-}"; exit 0 ;;
  "lock release")
    printf 'fleet lock: (courier fallback note)\n' >&2
    printf 'released: %s\n' "\${3:-}"; exit 0 ;;
  *) printf 'usage: fleet lock acquire <name> [--ttl <secs>]\n' >&2; exit 1 ;;
esac
STUB
chmod +x "$TEST_TMP/bin-refill-fleet/fleet"

# ── scenario 16: dispatch-batch plan ────────────────────────────────────────────────
printf 'u1\tsrc/**\tdevelop\n' > "$TEST_TMP/batch-units.tsv"
: > "$GIT_CALL_LOG"
(cd "$PUB" && env -i \
  "PATH=$TEST_TMP/bin-rec:$FLEET_SENTINEL_DIR:$TEST_TMP/bin:$NODE_ONLY:/usr/bin:/bin" \
  "HOME=$TEST_TMP" "TMPDIR=$TEST_TMP" \
  GIT_DIR="$PRIV/.git" \
  bash "$REPO_ROOT/scripts/dispatch-batch.sh" plan --units "$TEST_TMP/batch-units.tsv" \
    --run-id eng16 --repo "$PUB" --base develop \
    >"$TEST_TMP/batch.out" 2>"$TEST_TMP/batch.err")
assert_exit_code "$?" 0 "scenario 16: dispatch-batch plan exits 0"
assert_contains "$(cat "$TEST_TMP/batch.out")" '"valid": true' \
  "scenario 16: the plan is emitted"
assert_first_call_clean "$(first_git_call "$GIT_CALL_LOG")" 16

# ── scenario 17: dispatch-refill (dry-run pick against a fake fleet) ────────────────────────────────────────
: > "$GIT_CALL_LOG"; : > "$REFILL_FLEET_ARGS"
(cd "$PUB" && env -i \
  "PATH=$TEST_TMP/bin-rec:$FLEET_SENTINEL_DIR:$TEST_TMP/bin:$NODE_ONLY:/usr/bin:/bin" \
  "HOME=$TEST_TMP" "TMPDIR=$TEST_TMP" \
  "AUTOPILOT_FLEET_BIN=$TEST_TMP/bin-refill-fleet/fleet" \
  GIT_DIR="$PRIV/.git" \
  bash "$REPO_ROOT/scripts/dispatch-refill.sh" --seat "ns/courier/test--claude" \
    --repo-root "$PUB" --dry-run \
    >"$TEST_TMP/refill.out" 2>"$TEST_TMP/refill.err")
assert_exit_code "$?" 0 "scenario 17: dispatch-refill dry-run exits 0"
assert_file_exists "$GIT_CALL_LOG" "scenario 17: the rail made git calls"
assert_first_call_clean "$(first_git_call "$GIT_CALL_LOG")" 17

# ── scenario 18: lane-launch (config fixture) ────────────────────────────────────────────────
# The configured clone is a third sandbox repo; its base does not resolve, so the
# launcher refuses right after the base resolution — the first git call — with no
# worktree and no dispatch. The refusal is the expected cheap exit, not a failure of
# the scenario.
git init -q "$TEST_TMP/lane-hetero"
for _lane_dir in wt lanestate lanestate/runs lanestate/briefs; do
  mkdir -p "$TEST_TMP/lane-$_lane_dir"
done
cat > "$TEST_TMP/lane-config.json" <<STUB
{
  "schema": 1,
  "paths": {
    "repo": "$PUB",
    "hetero_clone": "$TEST_TMP/lane-hetero",
    "worktree_parent": "$TEST_TMP/lane-wt",
    "state": "$TEST_TMP/lane-lanestate",
    "runs": "$TEST_TMP/lane-lanestate/runs",
    "briefs": "$TEST_TMP/lane-lanestate/briefs",
    "dispatch": "$TEST_TMP/lane-dispatch-stub.sh",
    "ticket_run": "$TEST_TMP/lane-ticket-run-stub.sh",
    "lane_log": "$TEST_TMP/lane-lanestate/runs/lane.log"
  },
  "base": "develop",
  "branch_template": "lane/{short}-{task}",
  "child_template": "{prefix}/{short}-{task}",
  "engines": {
    "testeng": { "runner": "cc-shim", "model": "test-model", "prefix": "te", "max_parallel": 1 }
  }
}
STUB
: > "$GIT_CALL_LOG"
(cd "$PUB" && env -i \
  "PATH=$TEST_TMP/bin-rec:$FLEET_SENTINEL_DIR:$TEST_TMP/bin:$NODE_ONLY:/usr/bin:/bin" \
  "HOME=$TEST_TMP" "TMPDIR=$TEST_TMP" \
  GIT_DIR="$PRIV/.git" \
  bash "$REPO_ROOT/scripts/lane-launch.sh" --config "$TEST_TMP/lane-config.json" \
    --engine testeng --task 01MAHPMW90WMMF1HA1F2N3W4RA --short gitenv \
    --brief "$TEST_TMP/brief.md" \
    >"$TEST_TMP/lane.out" 2>"$TEST_TMP/lane.err")
assert_exit_code "$?" 2 "scenario 18: lane-launch refuses on the unresolvable base (after the first git call)"
assert_contains "$(cat "$TEST_TMP/lane.out")$(cat "$TEST_TMP/lane.err")" "base develop does not resolve" \
  "scenario 18: the refusal is the base resolution, not an earlier die"
assert_file_exists "$GIT_CALL_LOG" "scenario 18: the rail made git calls"
assert_first_call_clean "$(first_git_call "$GIT_CALL_LOG")" 18
unset REFILL_FLEET_MODE REFILL_FLEET_ARGS

# ── scenario 19: the extensionless entry (bin/autopilot) ──────────────────────
# Same invocation as scenario 13, started from `bin/autopilot`: the wrapper REQUIREs the
# main program, so autopilot.js's `require.main === module` guard is false there and its
# sanitize never fires — the wrapper's own call is the only clearing point. Green: the loop
# converges and the implementation branch lands in the cwd (public) repo. Negative control:
# the same tree with the wrapper's sanitize line removed blocks at prepare_review.
ENG19_BR="eng19-br"
(cd "$PUB" && env -i "PATH=$FLEET_SENTINEL_DIR:$NODE_ONLY:/usr/bin:/bin" \
  "HOME=$TEST_TMP" "TMPDIR=$TEST_TMP" GIT_DIR="$PRIV/.git" \
  node "$ENGINE_TREE/bin/autopilot" engine implement-review --legacy-unmanaged \
    --prompt-file "$TEST_TMP/brief.md" --branch "$ENG19_BR" --base "$PUB_TIP" --max-rounds 1 \
    --allow-unqualified-reviewer \
  >"$TEST_TMP/engine-entry19.out" 2>"$TEST_TMP/engine-entry19.err")
assert_exit_code "$?" 0 "scenario 19: implement-review through bin/autopilot converges under a leaked GIT_DIR"
assert_contains "$(cat "$TEST_TMP/engine-entry19.out")" '"status":"converged"' \
  "scenario 19: the loop's verdict is converged"
git -C "$PUB" rev-parse --verify --quiet "refs/heads/$ENG19_BR" >/dev/null
assert_exit_code "$?" 0 "scenario 19: the implementation branch exists in the cwd (public) repo"
git -C "$PRIV" rev-parse --verify --quiet "refs/heads/$ENG19_BR" >/dev/null
assert_exit_code "$?" 1 "scenario 19: the implementation branch never reaches the private repo"
ENGINE_TREE19_NOLINE="$TEST_TMP/engine-tree19-noline"
rm -rf "$ENGINE_TREE19_NOLINE"; cp -a "$ENGINE_TREE" "$ENGINE_TREE19_NOLINE"
grep -v 'gitEnvSanitize' "$ENGINE_TREE/bin/autopilot" > "$ENGINE_TREE19_NOLINE/bin/autopilot"
(cd "$PUB" && env -i "PATH=$FLEET_SENTINEL_DIR:$NODE_ONLY:/usr/bin:/bin" \
  "HOME=$TEST_TMP" "TMPDIR=$TEST_TMP" GIT_DIR="$PRIV/.git" \
  node "$ENGINE_TREE19_NOLINE/bin/autopilot" engine implement-review --legacy-unmanaged \
    --prompt-file "$TEST_TMP/brief.md" --branch "eng19n-br" --base "$PUB_TIP" --max-rounds 1 \
    --allow-unqualified-reviewer \
  >"$TEST_TMP/engine-entry19-neg.out" 2>"$TEST_TMP/engine-entry19-neg.err")
assert_exit_code "$?" 1 "negctl entry19-noline: the run without the wrapper's sanitize line fails"
assert_contains "$(cat "$TEST_TMP/engine-entry19-neg.out")" '"phase":"prepare_review"' \
  "negctl entry19-noline: the run blocks at prepare_review (the leak's first git casualty)"

# ── scenario 20: dispatch-explore (the engine READS the real repo) ─────────────
# The explore rail's engine reads the repo itself, so the leak is observable in what its
# `git show` answers. The stub codex (the --bin test seam) echoes the read-probe token by
# reading the sentinel the rail wrote, and records its cwd plus its `git show` output.
# cwd → public, GIT_DIR → private (run A), then + GIT_WORK_TREE (run B): the recorded
# `git show` must describe the public repo only. Negative control: a tree copy with the
# rail's sanitize call removed leaks the private tip into the same view.
SCRIPT_EXPLORE="$REPO_ROOT/scripts/dispatch-explore.sh"
make_explore_stub() {  # <tag> <observed-file>
  local d="$TEST_TMP/bin-explore-$1"
  mkdir -p "$d"
  cat > "$d/codex" <<STUB
#!/usr/bin/env bash
prompt="\$(cat)"
sentinel="\$(printf '%s\n' "\$prompt" | grep -o '[^ ]*\.autopilot-read-probe\.[0-9]*' | head -1)"
{
  printf 'cwd=%s\n' "\$(pwd)"
  printf '=== git show ===\n'
  git show 2>&1
} > "$2"
# The rail greps its captured stdout (the raw log) for the probe line.
[ -n "\$sentinel" ] && printf 'READ-PROBE: %s\n' "\$(cat "\$sentinel")"
exit 0
STUB
  chmod +x "$d/codex"
}
EXPLORE_OBS="$TEST_TMP/explore-observed.txt"
make_explore_stub gitdir "$EXPLORE_OBS"
(cd "$PUB" && GIT_DIR="$PRIV/.git" PATH="$TEST_TMP/bin-explore-gitdir:$PATH" \
  "$SCRIPT_EXPLORE" --runner codex --model test-model --prompt-file "$TEST_TMP/brief.md" \
    --bin "$TEST_TMP/bin-explore-gitdir/codex" >"$TEST_TMP/explore-a.out" 2>"$TEST_TMP/explore-a.err")
RC=$?
[ "$RC" -eq 0 ] || { cat "$TEST_TMP/explore-a.out" "$TEST_TMP/explore-a.err" >&2; }
assert_exit_code "$RC" 0 "scenario 20: explore dispatch exits 0 under a leaked GIT_DIR"
assert_contains "$(cat "$EXPLORE_OBS")" "pub-marker-f3q.txt" \
  "scenario 20: the engine's git show answers the cwd (public) repo"
assert_not_contains "$(cat "$EXPLORE_OBS")" "PRIVATE-NONCE-zq77" \
  "scenario 20: the private nonce never reaches the engine's read view"
make_explore_stub wt "$TEST_TMP/explore-observed-b.txt"
(cd "$PUB" && GIT_DIR="$PRIV/.git" GIT_WORK_TREE="$PRIV" PATH="$TEST_TMP/bin-explore-wt:$PATH" \
  "$SCRIPT_EXPLORE" --runner codex --model test-model --prompt-file "$TEST_TMP/brief.md" \
    --bin "$TEST_TMP/bin-explore-wt/codex" >"$TEST_TMP/explore-b.out" 2>"$TEST_TMP/explore-b.err")
RC=$?
[ "$RC" -eq 0 ] || { cat "$TEST_TMP/explore-b.out" "$TEST_TMP/explore-b.err" >&2; }
assert_exit_code "$RC" 0 "scenario 20: explore dispatch exits 0 with GIT_DIR and GIT_WORK_TREE leaked"
assert_contains "$(cat "$TEST_TMP/explore-observed-b.txt")" "pub-marker-f3q.txt" \
  "scenario 20 (run B): the engine's git show still answers the cwd (public) repo"
assert_not_contains "$(cat "$TEST_TMP/explore-observed-b.txt")" "PRIVATE-NONCE-zq77" \
  "scenario 20 (run B): the private nonce never reaches the engine's read view"
EXPLORE_TREE="$TEST_TMP/explore-tree"
rm -rf "$EXPLORE_TREE"; mkdir -p "$EXPLORE_TREE/hooks"
cp -a "$REPO_ROOT/scripts" "$REPO_ROOT/src" "$REPO_ROOT/references" "$EXPLORE_TREE/"
cp -a "$REPO_ROOT/hooks/_shared" "$EXPLORE_TREE/hooks/"
grep -v 'git_env_sanitize' "$REPO_ROOT/scripts/dispatch-explore.sh" > "$EXPLORE_TREE/scripts/dispatch-explore.sh"
make_explore_stub neg "$TEST_TMP/explore-observed-neg.txt"
(cd "$PUB" && GIT_DIR="$PRIV/.git" PATH="$TEST_TMP/bin-explore-neg:$PATH" \
  "$EXPLORE_TREE/scripts/dispatch-explore.sh" --runner codex --model test-model \
    --prompt-file "$TEST_TMP/brief.md" --bin "$TEST_TMP/bin-explore-neg/codex" \
    >"$TEST_TMP/explore-neg.out" 2>"$TEST_TMP/explore-neg.err")
RC=$?
[ "$RC" -eq 0 ] || { cat "$TEST_TMP/explore-neg.out" "$TEST_TMP/explore-neg.err" >&2; }
assert_exit_code "$RC" 0 "negctl explore-noline: the mutated dispatch still exits 0 (the leak is silent)"
assert_contains "$(cat "$TEST_TMP/explore-observed-neg.txt")" "PRIVATE-NONCE-zq77" \
  "negctl explore-noline: the engine's git show answers the private repo (red)"
assert_contains "$(cat "$TEST_TMP/explore-observed-neg.txt")" "secret.txt" \
  "negctl explore-noline: the private file reaches the engine's read view"

# ── scenario 21: dispatch-readback (what the rail feeds back to the checker) ───
# The rail executes model-requested read-only argvs and feeds the output back as the next
# prompt. `git -C <repo-root> log` still honours a leaked GIT_DIR, so the leak reaches the
# model. Fixture: two repos sharing one base commit (identical sha), the public and private
# tips carrying distinct commit messages; the requested `git log --oneline -n 5 HEAD` must
# describe the PUBLIC tip only. The model side is a fake local HTTP endpoint (registry
# no_token seat) answering turn 1 with a readback-decision requesting that git log and turn 2
# with a valid verdict, recording every prompt it receives. Negative control: a tree copy
# with the rail's sanitize call removed feeds the private tip to the model.
RDB_TASK="01M9TESTWCFRYB0H3R376TF3PB"
RDB_PUB="$TEST_TMP/rdb-pub"
RDB_PRIV="$TEST_TMP/rdb-priv"
export GIT_AUTHOR_DATE="@1767225600 +0000" GIT_COMMITTER_DATE="@1767225600 +0000"
for _rdb_repo in "$RDB_PUB" "$RDB_PRIV"; do
  git init -q "$_rdb_repo"
  printf 'shared base\n' > "$_rdb_repo/base-rdb.txt"
  git -C "$_rdb_repo" add base-rdb.txt
  git -C "$_rdb_repo" -c user.name=t -c user.email=t commit -q -m base-rdb
done
export GIT_AUTHOR_DATE="@1767225700 +0000" GIT_COMMITTER_DATE="@1767225700 +0000"
printf 'public readback marker\n' > "$RDB_PUB/pub-rdb-marker.txt"
git -C "$RDB_PUB" add pub-rdb-marker.txt
git -C "$RDB_PUB" -c user.name=t -c user.email=t commit -q -m PUBLIC-RDB-TIP-marker
printf 'private readback secret\n' > "$RDB_PRIV/secret-rdb.txt"
git -C "$RDB_PRIV" add secret-rdb.txt
git -C "$RDB_PRIV" -c user.name=t -c user.email=t commit -q -m PRIVATE-RDB-zq77-tip
unset GIT_AUTHOR_DATE GIT_COMMITTER_DATE
unset _rdb_repo
RDB_FLEET="$TEST_TMP/bin-rdb-fleet"
mkdir -p "$RDB_FLEET"
printf '%s\n' '{"task_id":"01M9TESTWCFRYB0H3R376TF3PB","title":"readback probe","state":"open","waiting_on":null}' \
  > "$TEST_TMP/rdb-show.json"
printf '%s\n' '1. do the thing' > "$TEST_TMP/rdb-done-when.txt"
cat > "$RDB_FLEET/fleet" <<STUB
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "$FLEET_CALLS_LOG"
case "\$1 \$2" in
  "task show") cat "$TEST_TMP/rdb-show.json" ;;
  "task done-when") cat "$TEST_TMP/rdb-done-when.txt" ;;
  *) printf 'unexpected fleet argv: %s\n' "\$*" >&2; exit 1 ;;
esac
STUB
chmod +x "$RDB_FLEET/fleet"
RDB_REPLY1="'{\"schema\":\"readback-decision/1\",\"requests\":[{\"argv\":[\"git\",\"log\",\"--oneline\",\"-n\",\"5\",\"HEAD\"]}]}'"
RDB_REPLY2="'{\"schema\":\"readback-verdict/1\",\"task\":\"$RDB_TASK\",\"status\":\"verdict\",\"turns\":2,\"criteria\":[{\"n\":1,\"text\":\"do the thing\",\"reading\":\"git log shows PUBLIC-RDB-TIP-marker\",\"matches\":true,\"missing_step\":null,\"recommend\":{\"action\":\"deliverable\",\"waiting_on\":null}}],\"summary\":{\"deliverable\":1,\"send_back\":0,\"keep_waiting\":0,\"named_waits\":[]},\"commands_run\":[],\"rejected_requests\":[]}'"
make_rdb_server() {  # <prompt-log> <reply-1 js literal> <reply-2 js literal>
  # The server binds an EPHEMERAL port (listen(0), the scripts/tests/dispatch-readback.test.js
  # pattern) and writes the port to a per-run file when it is ready to accept — two suite
  # copies running on one host never fight over a fixed port.
  cat > "$TEST_TMP/rdb-server.js" <<STUB
'use strict';
const http = require('http');
const fs = require('fs');
const replies = [$2, $3];
let n = 0;
const srv = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    n += 1;
    let prompt = '';
    try {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      prompt = body.messages[0].content[0].text;
    } catch {}
    fs.appendFileSync('$1', '=== prompt ' + n + ' ===\n' + prompt + '\n');
    const text = replies[n - 1] || replies[replies.length - 1];
    const out = JSON.stringify({ content: [{ type: 'text', text }] });
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(out) });
    res.end(out);
  });
});
srv.listen(0, '127.0.0.1', () => {
  fs.writeFileSync(process.argv[2], String(srv.address().port));
});
STUB
}
RDB_HOME="$TEST_TMP/home-rdb"
mkdir -p "$RDB_HOME"
run_readback() {  # <rail-path> <endpoints-env-out> <out-prefix>
  : > "$TEST_TMP/$3-prompts.log"
  local port_file="$TEST_TMP/rdb-server-$3.port"
  make_rdb_server "$TEST_TMP/$3-prompts.log" "$RDB_REPLY1" "$RDB_REPLY2"
  node "$TEST_TMP/rdb-server.js" "$port_file" & RDB_SRV_PID=$!
  for _i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25; do
    [ -s "$port_file" ] && break
    sleep 0.2
  done
  [ -s "$port_file" ] || { kill "$RDB_SRV_PID" 2>/dev/null; return 99; }
  printf '%s\n' "AUTOPILOT_ENDPOINT_QWEN4_35B_LOCAL_URL=http://127.0.0.1:$(cat "$port_file")" > "$2"
  chmod 600 "$2"
  (cd "$RDB_PUB" && env -i \
    "PATH=$RDB_FLEET:$FLEET_SENTINEL_DIR:$TEST_TMP/bin:$NODE_ONLY:/usr/bin:/bin" \
    "HOME=$RDB_HOME" "TMPDIR=$TEST_TMP" \
    "AUTOPILOT_ENDPOINTS_ENV=$2" "AUTOPILOT_LANE=test-lane" \
    "AUTOPILOT_LOCAL_GATEWAY_HOSTS=localhost" \
    GIT_DIR="$RDB_PRIV/.git" \
    bash "$1" --task "$RDB_TASK" --repo-root "$RDB_PUB" --engine qwen4-a3b --max-turns 3 \
      --timeout 60s --json-out "$TEST_TMP/$3.json" \
      >"$TEST_TMP/$3.out" 2>"$TEST_TMP/$3.err")
  RC=$?
  kill "$RDB_SRV_PID" 2>/dev/null
  wait "$RDB_SRV_PID" 2>/dev/null || true
  echo "$RC"
}
RDB_RC="$(run_readback "$REPO_ROOT/scripts/dispatch-readback.sh" "$TEST_TMP/rdb-endpoints-green.env" rdb-green)"
[ "$RDB_RC" -eq 0 ] || { cat "$TEST_TMP/rdb-green.out" "$TEST_TMP/rdb-green.err" >&2; }
assert_exit_code "$RDB_RC" 0 "scenario 21: the readback run converges (verdict) under a leaked GIT_DIR"
assert_contains "$(cat "$TEST_TMP/rdb-green-prompts.log")" "=== prompt 2 ===" \
  "scenario 21: the fake checker received both turns"
assert_contains "$(cat "$TEST_TMP/rdb-green-prompts.log")" "PUBLIC-RDB-TIP-marker" \
  "scenario 21: the model-facing prompt carries the public repo's log"
assert_not_contains "$(cat "$TEST_TMP/rdb-green-prompts.log")" "PRIVATE-RDB-zq77-tip" \
  "scenario 21: the private tip never reaches the model-facing prompt"
RDB_TREE="$TEST_TMP/rdb-tree"
rm -rf "$RDB_TREE"; mkdir -p "$RDB_TREE/hooks"
cp -a "$REPO_ROOT/scripts" "$REPO_ROOT/src" "$REPO_ROOT/references" "$RDB_TREE/"
cp -a "$REPO_ROOT/hooks/_shared" "$RDB_TREE/hooks/"
grep -v 'git_env_sanitize' "$REPO_ROOT/scripts/dispatch-readback.sh" > "$RDB_TREE/scripts/dispatch-readback.sh"
RDB_RC="$(run_readback "$RDB_TREE/scripts/dispatch-readback.sh" "$TEST_TMP/rdb-endpoints-neg.env" rdb-neg)"
assert_exit_code "$RDB_RC" 0 "negctl readback-noline: the mutated run still converges (the leak is silent)"
assert_contains "$(cat "$TEST_TMP/rdb-neg-prompts.log")" "PRIVATE-RDB-zq77-tip" \
  "negctl readback-noline: the private tip reaches the model-facing prompt (red)"

# ── scenario 22: the node entries started for real, fake children recording their env ─
# Each entry is LAUNCHED (node <entry>, not require) with a leaked GIT_DIR, and its child —
# the endpoint resolver for the vision rail, the fleet bin for noncq, the residue author seat
# for pm-switchboard — is replaced by a stub recording the environment it received. Green: no
# GIT_DIR / GIT_WORK_TREE / GIT_INDEX_FILE reaches the child. Negative control per entry: a
# copy of the tree with the entry's sanitize call line removed, same run — the leak reaches
# the child (for pm-switchboard via GIT_CONFIG_COUNT, the one cleared variable its own
# childEnv strip does not cover).
make_scripts_tree() {  # <dest>
  rm -rf "$1"; mkdir -p "$1/hooks"
  cp -a "$REPO_ROOT/scripts" "$1/"
}

# 22a: dispatch-vision-review.js — its child is scripts/resolve-endpoint.sh, spawned before
# the gate and the model POST; the stub records its env and resolves nothing, so the run
# stops right after the spawn with the documented rc 2.
make_vision_tree() {  # <dest> <sanitize: yes|no> <observed>
  local root="$1"
  make_scripts_tree "$root"
  if [ "$2" = no ]; then
    grep -v 'gitEnvSanitize' "$REPO_ROOT/scripts/dispatch-vision-review.js" > "$root/scripts/dispatch-vision-review.js"
  fi
  cat > "$root/scripts/resolve-endpoint.sh" <<STUB
#!/usr/bin/env bash
{
  printf 'cwd=%s\n' "\$(pwd)"
  env | grep '^GIT_' | LC_ALL=C sort || true
} > "$3"
exit 9
STUB
  chmod +x "$root/scripts/resolve-endpoint.sh"
}
run_vision() {  # <tree>
  (cd "$PUB" && env -i "PATH=$FLEET_SENTINEL_DIR:$NODE_ONLY:/usr/bin:/bin" \
    "HOME=$TEST_TMP" "TMPDIR=$TEST_TMP" "AUTOPILOT_ENDPOINTS_ENV=$AUTOPILOT_ENDPOINTS_ENV" \
    GIT_DIR="$PRIV/.git" \
    node "$1/scripts/dispatch-vision-review.js" --image "$TEST_TMP/vision.png" \
      --prompt-file "$TEST_TMP/brief.md" --out "$TEST_TMP/vision-out.json" \
      >"$TEST_TMP/vision.out" 2>"$TEST_TMP/vision.err")
  echo "$?"
}
printf '\x89PNG\r\n\x1a\n' > "$TEST_TMP/vision.png"
make_vision_tree "$TEST_TMP/vision-tree" yes "$TEST_TMP/vision-observed.txt"
VISION_RC="$(run_vision "$TEST_TMP/vision-tree")"
assert_exit_code "$VISION_RC" 2 "scenario 22a: the vision entry starts and stops at the stubbed resolver"
assert_file_exists "$TEST_TMP/vision-observed.txt" "scenario 22a: the entry actually spawned its child"
assert_not_contains "$(cat "$TEST_TMP/vision-observed.txt")" "GIT_DIR=" "scenario 22a: no GIT_DIR reaches the child"
assert_not_contains "$(cat "$TEST_TMP/vision-observed.txt")" "GIT_WORK_TREE=" "scenario 22a: no GIT_WORK_TREE reaches the child"
assert_not_contains "$(cat "$TEST_TMP/vision-observed.txt")" "GIT_INDEX_FILE=" "scenario 22a: no GIT_INDEX_FILE reaches the child"
make_vision_tree "$TEST_TMP/vision-tree-noline" no "$TEST_TMP/vision-observed-neg.txt"
VISION_RC="$(run_vision "$TEST_TMP/vision-tree-noline")"
assert_exit_code "$VISION_RC" 2 "negctl vision-noline: the mutated entry still starts and stops at the stub"
assert_contains "$(cat "$TEST_TMP/vision-observed-neg.txt")" "GIT_DIR=$PRIV/.git" \
  "negctl vision-noline: the leaked GIT_DIR reaches the child (red)"

# 22b: noncq.js — drain with a qualifying pool and an empty queue reports the empty pool
# through the fleet bin (fleetSpawn → spawnSync, the entry's process env); the stub fleet
# records its env and answers, so the run exits 0.
printf '%s\n' '{"rdy-pool":{"key":"rdykey","runner":"cc-shim","model":"test-model","max_parallel":1}}' \
  > "$TEST_TMP/noncq-pools.json"
printf '%s\n' '{"schema":"capacity.pace/1","rows":[{"pool":"rdy-pool","stale":false,"status":"ok","used_pct":10,"expected_pct":100,"hours_to_reset":5}]}' \
  > "$TEST_TMP/noncq-pace.json"
make_noncq_fleet() {  # <observed>
  cat > "$TEST_TMP/noncq-fleet-stub" <<STUB
#!/usr/bin/env bash
{
  printf 'args:'; printf ' <%s>' "\$@"; printf '\n'
  env | grep '^GIT_' | LC_ALL=C sort || true
} > "$1"
STUB
  chmod +x "$TEST_TMP/noncq-fleet-stub"
}
make_noncq_tree() {  # <dest> <sanitize: yes|no>
  local root="$1"
  make_scripts_tree "$root"
  if [ "$2" = no ]; then
    grep -v 'gitEnvSanitize' "$REPO_ROOT/scripts/noncq.js" > "$root/scripts/noncq.js"
  fi
}
run_noncq() {  # <tree> <queue-dir>
  (cd "$PUB" && env -i "PATH=$FLEET_SENTINEL_DIR:$NODE_ONLY:/usr/bin:/bin" \
    "HOME=$TEST_TMP" "TMPDIR=$TEST_TMP" \
    "AUTOPILOT_NONCQ_DIR=$2" "AUTOPILOT_NONCQ_POOLS=$TEST_TMP/noncq-pools.json" \
    "AUTOPILOT_FLEET_BIN=$TEST_TMP/noncq-fleet-stub" "AUTOPILOT_NONCQ_REPORT_TO=pm/lane/x" \
    GIT_DIR="$PRIV/.git" \
    node "$1/scripts/noncq.js" drain --pace "$TEST_TMP/noncq-pace.json" \
      >"$TEST_TMP/noncq.out" 2>"$TEST_TMP/noncq.err")
  echo "$?"
}
make_noncq_tree "$TEST_TMP/noncq-tree" yes
make_noncq_fleet "$TEST_TMP/noncq-observed.txt"
NONCQ_RC="$(run_noncq "$TEST_TMP/noncq-tree" "$TEST_TMP/noncq-q-green")"
assert_exit_code "$NONCQ_RC" 0 "scenario 22b: the noncq drain exits 0 and reports the empty pool"
assert_contains "$(cat "$TEST_TMP/noncq.out")" "empty=1" \
  "scenario 22b: the empty-pool report ran (the fleet stub was spawned)"
assert_file_exists "$TEST_TMP/noncq-observed.txt" "scenario 22b: the fleet stub ran and recorded its env"
assert_not_contains "$(cat "$TEST_TMP/noncq-observed.txt")" "GIT_DIR=" "scenario 22b: no GIT_DIR reaches the fleet child"
assert_not_contains "$(cat "$TEST_TMP/noncq-observed.txt")" "GIT_WORK_TREE=" "scenario 22b: no GIT_WORK_TREE reaches the fleet child"
assert_not_contains "$(cat "$TEST_TMP/noncq-observed.txt")" "GIT_INDEX_FILE=" "scenario 22b: no GIT_INDEX_FILE reaches the fleet child"
make_noncq_tree "$TEST_TMP/noncq-tree-noline" no
make_noncq_fleet "$TEST_TMP/noncq-observed-neg.txt"
NONCQ_RC="$(run_noncq "$TEST_TMP/noncq-tree-noline" "$TEST_TMP/noncq-q-neg")"
assert_exit_code "$NONCQ_RC" 0 "negctl noncq-noline: the mutated drain still exits 0 (the leak is silent)"
assert_contains "$(cat "$TEST_TMP/noncq-observed-neg.txt")" "GIT_DIR=$PRIV/.git" \
  "negctl noncq-noline: the leaked GIT_DIR reaches the fleet child (red)"

# 22c: pm-switchboard.js — `run` with one uncategorized inbox message routes it to the
# residue fallback, which spawns bash <tree>/scripts/dispatch-author.sh (stubbed here to
# record its env). The entry's own childEnv strip covers GIT_DIR/GIT_WORK_TREE/
# GIT_INDEX_FILE, so this path's observable contribution of the shared sanitize is
# GIT_CONFIG_COUNT: cleared by the shared list, not stripped by the entry. Green asserts it
# absent; the control (sanitize call line removed) reds on it.
mkdir -p "$TEST_TMP/pm-fixture"
printf '%s\n' '[{"message_id":"pmprobe-1","content":"plain status note"}]' > "$TEST_TMP/pm-fixture/inbox.json"
make_pm_tree() {  # <dest> <sanitize: yes|no> <observed>
  local root="$1"
  make_scripts_tree "$root"
  if [ "$2" = no ]; then
    grep -v 'gitEnvSanitize' "$REPO_ROOT/scripts/pm-switchboard.js" > "$root/scripts/pm-switchboard.js"
  fi
  cat > "$root/scripts/dispatch-author.sh" <<STUB
#!/usr/bin/env bash
{
  printf 'cwd=%s\n' "\$(pwd)"
  env | grep '^GIT_' | LC_ALL=C sort || true
} > "$3"
STUB
  chmod +x "$root/scripts/dispatch-author.sh"
}
run_pm() {  # <tree>
  (cd "$PUB" && env -i "PATH=$FLEET_SENTINEL_DIR:$NODE_ONLY:/usr/bin:/bin" \
    "HOME=$TEST_TMP" "TMPDIR=$TEST_TMP" \
    "AUTOPILOT_PM_INBOX_ADAPTER=fixture:$TEST_TMP/pm-fixture" \
    "AUTOPILOT_PM_INBOX_MEMBER=pm/test/lane" "AUTOPILOT_PM_SWITCHBOARD_FALLBACK=on" \
    GIT_DIR="$PRIV/.git" GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=remote.origin.url \
    GIT_CONFIG_VALUE_0=https://github.com/cookys/autopilot.git \
    node "$1/scripts/pm-switchboard.js" run --receipt-dir "$TEST_TMP/pm-receipts" \
      --state-file "$TEST_TMP/pm-state.json" >"$TEST_TMP/pm.out" 2>"$TEST_TMP/pm.err")
  echo "$?"
}
make_pm_tree "$TEST_TMP/pm-tree" yes "$TEST_TMP/pm-observed.txt"
PM_RC="$(run_pm "$TEST_TMP/pm-tree")"
assert_exit_code "$PM_RC" 0 "scenario 22c: the pm-switchboard run exits 0 (residue fallback completed)"
assert_file_exists "$TEST_TMP/pm-observed.txt" "scenario 22c: the residue fallback spawned the author child"
assert_not_contains "$(cat "$TEST_TMP/pm-observed.txt")" "GIT_DIR=" "scenario 22c: no GIT_DIR reaches the author child"
assert_not_contains "$(cat "$TEST_TMP/pm-observed.txt")" "GIT_WORK_TREE=" "scenario 22c: no GIT_WORK_TREE reaches the author child"
assert_not_contains "$(cat "$TEST_TMP/pm-observed.txt")" "GIT_INDEX_FILE=" "scenario 22c: no GIT_INDEX_FILE reaches the author child"
assert_not_contains "$(cat "$TEST_TMP/pm-observed.txt")" "GIT_CONFIG_COUNT=" \
  "scenario 22c: no ambient GIT_CONFIG_COUNT reaches the author child"
make_pm_tree "$TEST_TMP/pm-tree-noline" no "$TEST_TMP/pm-observed-neg.txt"
PM_RC="$(run_pm "$TEST_TMP/pm-tree-noline")"
assert_exit_code "$PM_RC" 0 "negctl pm-noline: the mutated run still exits 0 (the leak is silent)"
assert_contains "$(cat "$TEST_TMP/pm-observed-neg.txt")" "GIT_CONFIG_COUNT=1" \
  "negctl pm-noline: the ambient GIT_CONFIG_COUNT reaches the author child (red)"

# ── scenario 23: dispatch-experience-critic (post-merge guard, real run) ───────
# The critic's guard reads the deliverable with git (`git -C <repo> cat-file`), so a leaked
# GIT_DIR answers the PRIVATE repo: a commit that exists ONLY there passes the guard and the
# critic seat runs on private-repo work. Green: with the sanitize the cwd (public) repo
# answers, the commit is missing, the run is refused (rc 1) and the seat never runs.
# Negative control: a tree copy with the sanitize call removed — the seat runs and its
# recorded environment carries the leaked GIT_DIR (red).
CRITIC_DELIVERABLE="$(git -C "$PRIV" rev-parse privmain)"
CRITIC_OBS="$TEST_TMP/critic-observed.txt"
make_critic_stub() {  # <observed-file>
  cat > "$TEST_TMP/bin/critic-review-stub" <<STUB
#!/usr/bin/env bash
{
  printf 'args:%s\n' "\$*"
  env | grep '^GIT_' | LC_ALL=C sort || true
} > "$1"
printf '%s\n' '{"findings":[],"human_only":[]}'
STUB
  chmod +x "$TEST_TMP/bin/critic-review-stub"
}
printf 'frozen instantiation fixture\n' > "$TEST_TMP/critic-instantiation.md"
printf 'consumption evidence fixture\n' > "$TEST_TMP/critic-evidence.txt"
make_critic_stub "$CRITIC_OBS"
(cd "$PUB" && env -i \
  "PATH=$FLEET_SENTINEL_DIR:$NODE_ONLY:/usr/bin:/bin" \
  "HOME=$TEST_TMP" "TMPDIR=$TEST_TMP" \
  GIT_DIR="$PRIV/.git" \
  bash "$REPO_ROOT/scripts/dispatch-experience-critic.sh" \
    --deliverable "$CRITIC_DELIVERABLE" --integration-ref privmain --repo "$PUB" \
    --instantiation "$TEST_TMP/critic-instantiation.md" --evidence "$TEST_TMP/critic-evidence.txt" \
    --out "$TEST_TMP/critic-findings.json" --review-cmd "$TEST_TMP/bin/critic-review-stub" \
    >"$TEST_TMP/critic.out" 2>"$TEST_TMP/critic.err")
assert_exit_code "$?" 1 "scenario 23: a deliverable only the leaked repo has is refused"
assert_contains "$(cat "$TEST_TMP/critic.out")$(cat "$TEST_TMP/critic.err")" "is not a commit in" \
  "scenario 23: the refusal is the cwd (public) repo's missing-commit check"
assert_file_absent "$CRITIC_OBS" \
  "scenario 23: the critic seat never runs on private-repo work"
CRITIC_TREE="$TEST_TMP/critic-tree-noline"
rm -rf "$CRITIC_TREE"; mkdir -p "$CRITIC_TREE"
cp -a "$REPO_ROOT/scripts" "$REPO_ROOT/references" "$CRITIC_TREE/"
grep -v 'git_env_sanitize' "$REPO_ROOT/scripts/dispatch-experience-critic.sh" > "$CRITIC_TREE/scripts/dispatch-experience-critic.sh"
CRITIC_OBS_NEG="$TEST_TMP/critic-observed-neg.txt"
make_critic_stub "$CRITIC_OBS_NEG"
(cd "$PUB" && env -i \
  "PATH=$FLEET_SENTINEL_DIR:$NODE_ONLY:/usr/bin:/bin" \
  "HOME=$TEST_TMP" "TMPDIR=$TEST_TMP" \
  GIT_DIR="$PRIV/.git" \
  bash "$CRITIC_TREE/scripts/dispatch-experience-critic.sh" \
    --deliverable "$CRITIC_DELIVERABLE" --integration-ref privmain --repo "$PUB" \
    --instantiation "$TEST_TMP/critic-instantiation.md" --evidence "$TEST_TMP/critic-evidence.txt" \
    --out "$TEST_TMP/critic-findings-neg.json" --review-cmd "$TEST_TMP/bin/critic-review-stub" \
    >"$TEST_TMP/critic-neg.out" 2>"$TEST_TMP/critic-neg.err")
assert_exit_code "$?" 0 "negctl critic-noline: the mutated critic runs (the leak is silent)"
assert_file_exists "$CRITIC_OBS_NEG" "negctl critic-noline: the critic seat ran"
assert_contains "$(cat "$CRITIC_OBS_NEG")" "GIT_DIR=$PRIV/.git" \
  "negctl critic-noline: the leaked GIT_DIR reaches the critic seat (red)"

# ── scenario 24: offload-intake (the build-host adapter's repo binding) ───────
# The intake binds to "this host's clone" via `git rev-parse --show-toplevel` in the cwd and
# resolves the payload's base there — with GIT_DIR + GIT_WORK_TREE leaked both answer the
# PRIVATE repo and the adapter would start a rail on it. Payload without base_sha (the base
# REF is resolved, the wider leak surface). Green: the sanitize clears, the rail (fake) is
# bound to the cwd (public) repo and never sees the private file. Negative control: a copy
# of the adapter with the file-head sanitize line removed — the rail opens the private repo.
OFFLOAD_TASK="01M9TESTWCFRYB0H3R376TF3PC"
node -e 'const fs=require("fs");fs.writeFileSync(process.argv[1],JSON.stringify({task_id:process.argv[2],state:"open",title:"hetero offload fixture",body:process.argv[3],progress:"",comments:[]}))' \
  "$TEST_TMP/offload-show.json" "$OFFLOAD_TASK" \
  '{"schema":1,"kind":"hetero_dispatch","branch":"feat/offload-x","base":"develop","brief":"1. do the thing","runner":"cc-shim","model":"test-model"}'
node -e 'const fs=require("fs");const t=JSON.parse(fs.readFileSync(process.argv[1]));fs.writeFileSync(process.argv[2],JSON.stringify({message_id:t.task_id,content:t.title+"\n\n"+t.body,truncated:false}))' \
  "$TEST_TMP/offload-show.json" "$TEST_TMP/offload-hub.json"
OFFLOAD_FLEET="$TEST_TMP/bin-offload-fleet"
mkdir -p "$OFFLOAD_FLEET"
cat > "$OFFLOAD_FLEET/fleet" <<STUB
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "$FLEET_CALLS_LOG"
case "\$1 \$2" in
  "whoami "*) printf '{"address":"testns/build/intake--claude","member":"intake--claude"}\n' ;;
  "task show") cat "$TEST_TMP/offload-show.json" ;;
  "message verify") cat "$TEST_TMP/offload-hub.json" ;;
  "task update") exit 0 ;;
  "task comment") exit 0 ;;
  "upload "*) sha256sum "\$2" | cut -d' ' -f1 ;;
  *) printf 'unexpected fleet argv: %s\n' "\$*" >&2; exit 1 ;;
esac
STUB
chmod +x "$OFFLOAD_FLEET/fleet"
make_offload_rail_stub() {  # <observed-file>
  cat > "$TEST_TMP/bin/offload-rail-stub" <<STUB
#!/usr/bin/env bash
{
  printf 'cwd=%s\n' "\$(pwd)"
  env | grep '^GIT_' | LC_ALL=C sort || true
  printf '%s\n' *
} > "$1"
printf '%s\n' '{"status":"committed","runner":"cc-shim","model":"test-model","branch":"feat/offload-x","base":"develop","commit":"0123456789abcdef0123456789abcdef01234567","files_changed":1,"insertions":1,"deletions":0,"worktree":null,"agent_log":"/fixture/agent.log","error":null}'
STUB
  chmod +x "$TEST_TMP/bin/offload-rail-stub"
}
OFFLOAD_OBS="$TEST_TMP/offload-rail-observed.txt"
make_offload_rail_stub "$OFFLOAD_OBS"
(cd "$PUB" && env -i \
  "PATH=$FLEET_SENTINEL_DIR:$TEST_TMP/bin:$NODE_ONLY:/usr/bin:/bin" \
  "HOME=$TEST_TMP" "TMPDIR=$TEST_TMP" \
  "AUTOPILOT_FLEET_BIN=$OFFLOAD_FLEET/fleet" \
  "OFFLOAD_INTAKE_DISPATCH_BIN=$TEST_TMP/bin/offload-rail-stub" \
  GIT_DIR="$PRIV/.git" GIT_WORK_TREE="$PRIV" \
  node "$REPO_ROOT/scripts/offload-intake.js" "$OFFLOAD_TASK" \
  >"$TEST_TMP/offload.out" 2>"$TEST_TMP/offload.err")
OFFLOAD_RC=$?
[ "$OFFLOAD_RC" -eq 0 ] || { cat "$TEST_TMP/offload.out" "$TEST_TMP/offload.err" >&2; }
assert_exit_code "$OFFLOAD_RC" 0 "scenario 24: the intake relays the payload with the git env cleared"
assert_file_exists "$OFFLOAD_OBS" "scenario 24: the fake rail ran"
assert_contains "$(cat "$OFFLOAD_OBS")" "cwd=$PUB" \
  "scenario 24: the rail is bound to the cwd (public) repo, not the leaked one"
assert_contains "$(cat "$OFFLOAD_OBS")" "pub-marker-f3q.txt" \
  "scenario 24: the rail's working view is the public repo's content"
assert_not_contains "$(cat "$OFFLOAD_OBS")" "secret.txt" \
  "scenario 24: the private file is not in the rail's working view"
assert_not_contains "$(cat "$OFFLOAD_OBS")" "GIT_DIR=" \
  "scenario 24: the rail environment carries no leaked GIT_DIR"
OFFLOAD_TREE_NOLINE="$TEST_TMP/offload-tree-noline"
rm -rf "$OFFLOAD_TREE_NOLINE"; mkdir -p "$OFFLOAD_TREE_NOLINE"
cp -a "$REPO_ROOT/scripts" "$OFFLOAD_TREE_NOLINE/"
grep -v 'gitEnvSanitize' "$REPO_ROOT/scripts/offload-intake.js" > "$OFFLOAD_TREE_NOLINE/scripts/offload-intake.js"
OFFLOAD_OBS_NEG="$TEST_TMP/offload-rail-observed-neg.txt"
make_offload_rail_stub "$OFFLOAD_OBS_NEG"
(cd "$PUB" && env -i \
  "PATH=$FLEET_SENTINEL_DIR:$TEST_TMP/bin:$NODE_ONLY:/usr/bin:/bin" \
  "HOME=$TEST_TMP" "TMPDIR=$TEST_TMP" \
  "AUTOPILOT_FLEET_BIN=$OFFLOAD_FLEET/fleet" \
  "OFFLOAD_INTAKE_DISPATCH_BIN=$TEST_TMP/bin/offload-rail-stub" \
  GIT_DIR="$PRIV/.git" GIT_WORK_TREE="$PRIV" \
  node "$OFFLOAD_TREE_NOLINE/scripts/offload-intake.js" "$OFFLOAD_TASK" \
  >"$TEST_TMP/offload-neg.out" 2>"$TEST_TMP/offload-neg.err")
assert_exit_code "$?" 0 "negctl offload-noline: the mutated adapter still relays (the leak is silent)"
assert_file_exists "$OFFLOAD_OBS_NEG" "negctl offload-noline: the fake rail ran on the mutated tree"
assert_contains "$(cat "$OFFLOAD_OBS_NEG")" "cwd=$PRIV" \
  "negctl offload-noline: the rail opens the leaked private repo (red)"
assert_contains "$(cat "$OFFLOAD_OBS_NEG")" "secret.txt" \
  "negctl offload-noline: the private file reaches the rail's working view (red)"

# ── scenario 25: repo-residue-sweep (scan, the read-only mode) ─────────────────
# The sweep classifies, preserves and REAPs from git facts, so a leaked GIT_DIR points every
# `git -C <repo>` at the launching repo — and reap DELETES worktrees there. Fixture: cwd →
# public, GIT_DIR → private, `scan --repo $PUB` (read-only: no --yes, deletes nothing). A
# private worktree exists so the leak has something to misreport. Green: the report describes
# only the public repo and the private repo's branches/worktree/files are byte-identical
# before and after; every git call but the sanitize's own probe is GIT_DIR-clean; a branch
# merged into the integration ref is reported integrated and an unmerged one unintegrated.
# Negative controls: (a) a tree copy with the sanitize line removed — the report then
# describes the PRIVATE repo (red) while the private repo itself still stays intact; (b) a
# tree copy with the sanitize call back at the FILE TAIL (the pre-change shape: after the
# requires) — the merged-status calls then carry the leaked GIT_DIR and the merged branch is
# no longer judged integrated (red); the same copy's reap DELETES --repo's unmerged branch
# (red), which the fixed tree survives. The reap half runs on a foreign copy of PUB whose
# history carries a graft (git replace --graft): feature-unmerged is an ancestor of develop
# THERE and only there, so a leaked GIT_DIR makes the sweep judge --repo's branch with a
# foreign history — the misjudgement that deletes an unmerged branch from --repo.
RESIDUE_PRIV_WT="$TEST_TMP/priv-wt"
git -C "$PRIV" worktree add -q "$RESIDUE_PRIV_WT" -b privwt-br
# Branch fixture: a second commit on develop, a branch truly merged into it (tip = develop's)
# and a branch NOT merged (its own commit off develop~1; plumbing-only, so no worktree holds
# it checked out — a checked-out branch is never a reap candidate).
printf 'second base\n' > "$PUB/second-f4k.txt"
git -C "$PUB" add second-f4k.txt
git -C "$PUB" -c user.name=t -c user.email=t commit -q -m second
git -C "$PUB" branch pub-integrated develop
RESIDUE_FORK="$(git -C "$PUB" rev-parse develop~1)"
RESIDUE_BLOB="$(printf 'unmerged change q8\n' | git -C "$PUB" hash-object -w --stdin)"
RESIDUE_TREE="$(printf '100644 blob %s\tunmerged-q8.txt\n' "$RESIDUE_BLOB" | git -C "$PUB" mktree)"
RESIDUE_TIP="$(git -C "$PUB" -c user.name=t -c user.email=t commit-tree "$RESIDUE_TREE" -p "$RESIDUE_FORK" -m "unmerged q8")"
git -C "$PUB" update-ref refs/heads/feature-unmerged "$RESIDUE_TIP"
# The foreign copy of PUB (a byte copy: no clone transport in the sandboxed env) with the
# graft that rewrites develop's tip to have feature-unmerged as a second parent.
RESIDUE_FOREIGN="$TEST_TMP/residue-foreign"
cp -a "$PUB" "$RESIDUE_FOREIGN"
RESIDUE_DEV="$(git -C "$RESIDUE_FOREIGN" rev-parse develop)"
git -C "$RESIDUE_FOREIGN" replace --graft "$RESIDUE_DEV" "$RESIDUE_FORK" "$RESIDUE_TIP"
git -C "$RESIDUE_FOREIGN" merge-base --is-ancestor "$RESIDUE_TIP" "$RESIDUE_DEV"
assert_exit_code "$?" 0 "scenario 25 fixture: feature-unmerged IS an ancestor of develop in the foreign copy"
git -C "$PUB" merge-base --is-ancestor "$RESIDUE_TIP" "$(git -C "$PUB" rev-parse develop)"
assert_exit_code "$?" 1 "scenario 25 fixture: feature-unmerged is NOT an ancestor of develop in PUB"
residue_snapshot() {  # <file> — the private repo's branches, worktrees and worktree files
  {
    git -C "$PRIV" branch --list
    git -C "$PRIV" worktree list --porcelain
    cd "$RESIDUE_PRIV_WT" && find . -type f | LC_ALL=C sort
  } > "$1"
}
residue_snapshot "$TEST_TMP/residue-before.txt"
run_residue_scan() {  # <scripts-root> <out-prefix>
  : > "$GIT_CALL_LOG"
  (cd "$PUB" && env -i \
    "PATH=$TEST_TMP/bin-rec:$NODE_ONLY:$TEST_TMP/bin:/usr/bin:/bin" \
    "HOME=$TEST_TMP" "TMPDIR=$TEST_TMP" \
    GIT_DIR="$PRIV/.git" \
    node "$1/scripts/repo-residue-sweep.js" scan --repo "$PUB" --json \
      >"$TEST_TMP/$2.json" 2>"$TEST_TMP/$2.err")
  echo "$?"
}
RESIDUE_RC="$(run_residue_scan "$REPO_ROOT" residue-scan)"
assert_exit_code "$RESIDUE_RC" 0 "scenario 25: the read-only scan exits 0 under a leaked GIT_DIR"
assert_contains "$(cat "$TEST_TMP/residue-scan.json")" "develop" \
  "scenario 25: the report describes the cwd (public) repo's branches"
assert_not_contains "$(cat "$TEST_TMP/residue-scan.json")" "privmain" \
  "scenario 25: the private repo's branches are not in the public repo's report"
assert_not_contains "$(cat "$TEST_TMP/residue-scan.json")" "$PRIV" \
  "scenario 25: the private repo's paths are not in the public repo's report"
assert_first_call_clean "$(first_git_call "$GIT_CALL_LOG")" 25
# every call, not just the first: lib/merged-status freezes process.env into its
# module-level GIT_ENV at require time, so a sanitize after the requires leaves every
# merged-status call — not just the first one — answering the leaked repo.
RESIDUE_DIRTY_CALLS="$(dirty_git_calls "$GIT_CALL_LOG")"
assert_not_contains "$RESIDUE_DIRTY_CALLS" "GIT_DIR=" \
  "scenario 25: every git call but the sanitize's own local-env-vars probe carries no leaked GIT_DIR"
# residue_branch_row <json> <branch> — "class=<c> integrated=<i>" or "absent"
residue_branch_row() {
  node -e '
    const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    const b = (r.branches || []).find((x) => x.branch === process.argv[2]);
    process.stdout.write(b ? "class=" + b.class + " integrated=" + b.integrated : "absent");
  ' "$1" "$2" 2>&1
}
RESIDUE_INTEGRATED_ROW="$(residue_branch_row "$TEST_TMP/residue-scan.json" pub-integrated)"
assert_contains "$RESIDUE_INTEGRATED_ROW" "class=integrated" \
  "scenario 25: the branch merged into the integration ref is reported integrated ($RESIDUE_INTEGRATED_ROW)"
assert_contains "$RESIDUE_INTEGRATED_ROW" "integrated=true" \
  "scenario 25: the integrated row carries integrated=true"
RESIDUE_UNMERGED_ROW="$(residue_branch_row "$TEST_TMP/residue-scan.json" feature-unmerged)"
assert_contains "$RESIDUE_UNMERGED_ROW" "class=unintegrated" \
  "scenario 25: the unmerged branch is reported unintegrated ($RESIDUE_UNMERGED_ROW)"
residue_snapshot "$TEST_TMP/residue-after.txt"
cmp -s "$TEST_TMP/residue-before.txt" "$TEST_TMP/residue-after.txt"
assert_exit_code "$?" 0 "scenario 25: the private repo's worktree and branches are untouched"
RESIDUE_TREE_NOLINE="$TEST_TMP/residue-tree-noline"
rm -rf "$RESIDUE_TREE_NOLINE"; mkdir -p "$RESIDUE_TREE_NOLINE/hooks"
cp -a "$REPO_ROOT/scripts" "$REPO_ROOT/src" "$REPO_ROOT/references" "$RESIDUE_TREE_NOLINE/"
cp -a "$REPO_ROOT/hooks/_shared" "$RESIDUE_TREE_NOLINE/hooks/"
grep -v 'gitEnvSanitize' "$REPO_ROOT/scripts/repo-residue-sweep.js" > "$RESIDUE_TREE_NOLINE/scripts/repo-residue-sweep.js"
RESIDUE_RC="$(run_residue_scan "$RESIDUE_TREE_NOLINE" residue-scan-neg)"
assert_exit_code "$RESIDUE_RC" 0 "negctl residue-noline: the mutated scan still exits 0 (the leak is silent)"
assert_contains "$(cat "$TEST_TMP/residue-scan-neg.json")" "privmain" \
  "negctl residue-noline: the report describes the leaked private repo (red)"
residue_snapshot "$TEST_TMP/residue-after-neg.txt"
cmp -s "$TEST_TMP/residue-before.txt" "$TEST_TMP/residue-after-neg.txt"
assert_exit_code "$?" 0 "negctl residue-noline: even the leak run deletes nothing in the private repo"

# Negative control, tail position: a copy whose repo-residue-sweep.js carries the sanitize
# call back at the FILE TAIL (the pre-change shape: after the requires, so lib/merged-status's
# module-level GIT_ENV froze the leaked environment). The green assertions above must red on
# it: merged-status calls carry the leaked GIT_DIR, and the merged branch is no longer judged
# integrated (the leak repo's develop is a different commit).
RESIDUE_TREE_TAILPOS="$TEST_TMP/residue-tree-tailpos"
mkdir -p "$RESIDUE_TREE_TAILPOS/hooks"
cp -a "$REPO_ROOT/scripts" "$REPO_ROOT/src" "$REPO_ROOT/references" "$RESIDUE_TREE_TAILPOS/"
cp -a "$REPO_ROOT/hooks/_shared" "$RESIDUE_TREE_TAILPOS/hooks/"
RESIDUE_TOP_LINE='if (require.main === module) require('\''./lib/git-env-sanitize'\'').gitEnvSanitize();'
grep -F -x "$RESIDUE_TOP_LINE" "$REPO_ROOT/scripts/repo-residue-sweep.js" >/dev/null
assert_exit_code "$?" 0 "negctl residue-tailpos: the top-line sanitize call is where the copy expects it"
sed -e "\|^if (require\.main === module) require('\./lib/git-env-sanitize')\.gitEnvSanitize();\$|d" \
    -e "s|try { process.exit(main()); }|require('./lib/git-env-sanitize').gitEnvSanitize();\n  try { process.exit(main()); }|" \
    "$REPO_ROOT/scripts/repo-residue-sweep.js" > "$RESIDUE_TREE_TAILPOS/scripts/repo-residue-sweep.js"
node --check "$RESIDUE_TREE_TAILPOS/scripts/repo-residue-sweep.js"
assert_exit_code "$?" 0 "negctl residue-tailpos: the mutated copy parses (red for the leak, not for a syntax error)"
RESIDUE_RC="$(run_residue_scan "$RESIDUE_TREE_TAILPOS" residue-scan-tailpos)"
assert_exit_code "$RESIDUE_RC" 0 "negctl residue-tailpos: the mutated scan still exits 0 (the leak is silent)"
RESIDUE_DIRTY_CALLS="$(dirty_git_calls "$GIT_CALL_LOG")"
assert_contains "$RESIDUE_DIRTY_CALLS" "GIT_DIR=$PRIV/.git" \
  "negctl residue-tailpos: a non-probe git call carries the leaked GIT_DIR (red)"
RESIDUE_TAILPOS_ROW="$(residue_branch_row "$TEST_TMP/residue-scan-tailpos.json" pub-integrated)"
case "$RESIDUE_TAILPOS_ROW" in
  *class=integrated*|absent) RESIDUE_TAILPOS_CLEAN=1 ;;
  *) RESIDUE_TAILPOS_CLEAN=0 ;;
esac
assert_exit_code "$RESIDUE_TAILPOS_CLEAN" 0 \
  "negctl residue-tailpos: the merged branch is NOT judged integrated on the tail-position copy ($RESIDUE_TAILPOS_ROW)"

# reap (deletions on): the tail-position bug is not a report blemish. With GIT_DIR leaked,
# merged-status answers "integrated" from the FOREIGN copy's history — where the graft made
# the unmerged branch an ancestor of develop — and reap deletes the branch from --repo.
# Green: the unmerged branch SURVIVES the reap; the truly integrated branch is deleted (the
# delete path really fires); develop is untouched.
# The reap loads the seat table with a bare `fleet peers --json` (lib/worktree-removal-log
# loadSeatTable; the scan never spawns fleet), so its PATH leads this scenario's own fake
# fleet — `peers --json` answers `[]`, the same empty table the tripwire fallback produced,
# and the argv lands in the suite's fleet-call witness log instead of the tripwire.
RESIDUE_REAP_FLEET="$TEST_TMP/residue-fake-fleet"
mkdir -p "$RESIDUE_REAP_FLEET"
cat > "$RESIDUE_REAP_FLEET/fleet" <<STUB
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "$FLEET_CALLS_LOG"
case "\$1 \$2" in
  'peers --json') printf '[]\n' ;;
  *) : ;;
esac
exit 0
STUB
chmod +x "$RESIDUE_REAP_FLEET/fleet"
# residued11-1224: on a real host this reap's cleanup exit code is 1 — a root process's
# cwd is unreadable and the deletion is kept with needs_root_query; this sandbox cannot
# see root processes, so the same run looked green. The keep is correct and the product
# code is untouched. Instead the fixture is made deterministic, following
# scripts/dispatch-status-reap-query.test.js: this scenario's own sandbox config carries
# a fake safe_delete.root_query_command, and the process table the reap reads is
# injected (AUTOPILOT_RESIDUE_PROC_ROOT) with one root-uid pid whose cwd read fails —
# so the root-query path is genuinely walked HERE, on any host. The stub logs every ask
# to a witness file: the assertions below red when the path is not reached.
RESIDUE_PROC="$TEST_TMP/residue-proc"
RESIDUE_ROOT_QUERY_ASKS="$TEST_TMP/residue-root-query-asks.log"
RESIDUE_ROOT_QUERY_ANSWER="${RESIDUE_ROOT_QUERY_ANSWER:-clear}"
mkdir -p "$RESIDUE_PROC/self" "$RESIDUE_PROC/4242/fd"
# The same benign single-row own table the JS fixtures use (repo-residue-sweep.test.js
# DEFAULT_SELF_MOUNTINFO shape): one root mountinfo row, identical for self and the fake
# pid, so the mount legs never depend on the host topology.
printf '73 48 9:127 / / rw,noatime shared:103 - xfs /dev/md127 rw,inode64\n' > "$RESIDUE_PROC/self/mountinfo"
cp "$RESIDUE_PROC/self/mountinfo" "$RESIDUE_PROC/4242/mountinfo"
printf '123 (fakerootd) S 1 0 0 -1 0 0 100 0 0 0 0 0 0 0 0 20 0 1 0\n' > "$RESIDUE_PROC/4242/stat"
printf 'Name:\tfakerootd\nState:\tS (sleeping)\nUid:\t0\t0\t0\t0\nGid:\t0\t0\t0\t0\n\n' > "$RESIDUE_PROC/4242/status"
printf 'node\0fakerootd\0' > "$RESIDUE_PROC/4242/cmdline"
: > "$RESIDUE_PROC/4242/maps"
printf 'EACCES\n' > "$RESIDUE_PROC/4242/cwd.err"
ln -s /bin/true "$RESIDUE_PROC/4242/exe"
RESIDUE_ROOT_QUERY="$TEST_TMP/residue-root-query.sh"
cat > "$RESIDUE_ROOT_QUERY" <<'STUB'
#!/usr/bin/env bash
# fake safe_delete.root_query_command: one JSON line per NUL-separated stdin dir; every
# ask lands in the witness file so a run that never reaches the query reads red.
node -e '
const fs = require("node:fs");
let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => { input += c; });
process.stdin.on("end", () => {
  const state = process.env.RESIDUE_ROOT_QUERY_ANSWER || "clear";
  for (const d of input.split("\0").filter(Boolean)) {
    fs.appendFileSync(process.env.RESIDUE_ROOT_QUERY_ASKS, d + "\n");
    process.stdout.write(JSON.stringify({
      v: 1, path: d, state,
      users: state === "in_use" ? [{ pid: 4242, comm: "fakerootd" }] : [],
      reason: "",
    }) + "\n");
  }
});
'
STUB
chmod +x "$RESIDUE_ROOT_QUERY"
RESIDUE_CONFIG="$TEST_TMP/residue-config.json"
printf '{"safe_delete":{"root_query_command":%s}}\n' \
  "$(node -e 'process.stdout.write(JSON.stringify(process.argv[1]))' "$RESIDUE_ROOT_QUERY")" \
  > "$RESIDUE_CONFIG"
: > "$RESIDUE_ROOT_QUERY_ASKS"
# residued10-1224: the shared rule adopts reap's integration-ref verdict only for a
# repo with NO origin; with an origin configured the branch must sit on the remote
# trunk (ls-remote must answer — this sandbox has no network). The reap half exercises
# the no-origin regime, so the fixture's unreachable origin URL is dropped here (the
# scan half above already ran with it) and restored below for the later scenarios.
git -C "$PUB" remote remove origin
run_residue_reap() {  # <scripts-root> <out-prefix>
  : > "$GIT_CALL_LOG"
  (cd "$PUB" && env -i \
    "PATH=$RESIDUE_REAP_FLEET:$TEST_TMP/bin-rec:$NODE_ONLY:$TEST_TMP/bin:/usr/bin:/bin" \
    "HOME=$TEST_TMP" "TMPDIR=$TEST_TMP" \
    "RESIDUE_ROOT_QUERY_ANSWER=clear" "RESIDUE_ROOT_QUERY_ASKS=$RESIDUE_ROOT_QUERY_ASKS" \
    "AUTOPILOT_CONFIG_FILE=$RESIDUE_CONFIG" "AUTOPILOT_RESIDUE_PROC_ROOT=$RESIDUE_PROC" \
    GIT_DIR="$RESIDUE_FOREIGN/.git" \
    node "$1/scripts/repo-residue-sweep.js" reap --repo "$PUB" --yes --delete-branches --integration-ref develop --json \
      >"$TEST_TMP/$2.json" 2>"$TEST_TMP/$2.err")
  echo "$?"
}
residue_branch_exists() {  # <branch> — 0 when refs/heads/<branch> resolves in PUB
  git -C "$PUB" rev-parse --verify --quiet "refs/heads/$1" >/dev/null 2>&1
  echo "$?"
}
RESIDUE_RC="$(run_residue_reap "$REPO_ROOT" residue-reap)"
assert_exit_code "$RESIDUE_RC" 0 "scenario 25 reap: exits 0"
assert_exit_code "$(residue_branch_exists feature-unmerged)" 0 \
  "scenario 25 reap: the unmerged branch survives a reap run under a leaked GIT_DIR"
assert_exit_code "$(residue_branch_exists pub-integrated)" 1 \
  "scenario 25 reap: the truly integrated branch is deleted (the delete path really fires)"
assert_exit_code "$(residue_branch_exists develop)" 0 \
  "scenario 25 reap: the integration ref itself is untouched"
# red: on the tail-position copy the same reap deletes --repo's unmerged branch
RESIDUE_RC="$(run_residue_reap "$RESIDUE_TREE_TAILPOS" residue-reap-tailpos)"
assert_exit_code "$RESIDUE_RC" 0 "negctl residue-tailpos: the mutated reap still exits 0 (the misdelete is silent)"
assert_exit_code "$(residue_branch_exists feature-unmerged)" 1 \
  "negctl residue-tailpos: the unmerged branch is DELETED from --repo (red)"

# ── residued11-1224: the root query decides the cleanup, both ways ────────────
# The injected table above carries one root-uid pid whose cwd read fails, so the
# worktree judgment reaches the configured root query (witnessed in
# $RESIDUE_ROOT_QUERY_ASKS). Case A: the query answers "no root process in use"
# (clear) — the worktree is removed and the reap exits 0. Case B: the same shape
# with the query answering "in use" — the worktree is KEPT and the reap reports
# the leftover (exit 1). Only the query's answer differs between the two runs.
residue_wt_reap() {  # <worktree> <out-prefix> <answer>
  : > "$RESIDUE_ROOT_QUERY_ASKS"
  (cd "$PUB" && env -i \
    "PATH=$RESIDUE_REAP_FLEET:$TEST_TMP/bin-rec:$NODE_ONLY:$TEST_TMP/bin:/usr/bin:/bin" \
    "HOME=$TEST_TMP" "TMPDIR=$TEST_TMP" \
    "RESIDUE_ROOT_QUERY_ANSWER=$3" "RESIDUE_ROOT_QUERY_ASKS=$RESIDUE_ROOT_QUERY_ASKS" \
    "AUTOPILOT_CONFIG_FILE=$RESIDUE_CONFIG" "AUTOPILOT_RESIDUE_PROC_ROOT=$RESIDUE_PROC" \
    node "$REPO_ROOT/scripts/repo-residue-sweep.js" reap --repo "$PUB" --yes --worktree "$1" --json \
      >"$TEST_TMP/$2.json" 2>"$TEST_TMP/$2.err")
  echo "$?"
}
RESIDUE_WT_A="$TEST_TMP/residue-wt-clear"
git -C "$PUB" worktree add -q "$RESIDUE_WT_A" -b residue-wt-clear-br
RESIDUE_RC="$(residue_wt_reap "$RESIDUE_WT_A" residue-wt-clear clear)"
assert_exit_code "$RESIDUE_RC" 0 "scenario 25 root-query clear: the reap exits 0"
assert_contains "$(cat "$RESIDUE_ROOT_QUERY_ASKS")" "residue-wt-clear" \
  "scenario 25 root-query clear: the injected root query answered for the worktree"
[ ! -d "$RESIDUE_WT_A" ]
assert_exit_code "$?" 0 "scenario 25 root-query clear: the worktree is removed"
RESIDUE_WT_B="$TEST_TMP/residue-wt-inuse"
git -C "$PUB" worktree add -q "$RESIDUE_WT_B" -b residue-wt-inuse-br
RESIDUE_RC="$(residue_wt_reap "$RESIDUE_WT_B" residue-wt-inuse in_use)"
assert_exit_code "$RESIDUE_RC" 1 \
  "scenario 25 root-query in_use: the kept worktree is a reap leftover (exit 1)"
assert_contains "$(cat "$RESIDUE_ROOT_QUERY_ASKS")" "residue-wt-inuse" \
  "scenario 25 root-query in_use: the injected root query answered for the worktree"
[ -d "$RESIDUE_WT_B" ]
assert_exit_code "$?" 0 \
  "scenario 25 root-query in_use: the worktree is KEPT on the query's in_use verdict"
assert_contains "$(cat "$TEST_TMP/residue-wt-inuse.json")" '"comm":"fakerootd"' \
  "scenario 25 root-query in_use: the kept row carries the root query's users"
# fixture cleanup: the later scenarios must not see these worktrees or branches
git -C "$PUB" worktree remove --force "$RESIDUE_WT_B" >/dev/null 2>&1 || :
git -C "$PUB" branch -D residue-wt-clear-br residue-wt-inuse-br >/dev/null 2>&1 || :

# residued10-1224: restore the fixture's origin URL for the later scenarios.
git -C "$PUB" remote add origin https://github.com/cookys/autopilot.git

# Loader audit: exactly three entries under scripts/ load lib/merged-status (whose
# module-level GIT_ENV freezes the environment at require time), so each must clear the
# git env BEFORE that require. repo-residue-sweep.js is fixed in this scenario;
# release-handin.js already sanitizes before its requires; check-unmerged-ship.js does
# not sanitize at all — listed for follow-up (Fleet-Task 01MAHJ9DHE0ZHNA2NJV09P8M1R).
RESIDUE_MS_LOADERS="$(grep -rl "require('\./lib/merged-status\.js')" "$REPO_ROOT/scripts" --include='*.js' | grep -v "$REPO_ROOT/scripts/lib/" | sort)"
RESIDUE_MS_COUNT="$(printf '%s\n' "$RESIDUE_MS_LOADERS" | grep -c .)"
assert_exit_code "$RESIDUE_MS_COUNT" 3 "merged-status loader audit: exactly three entry points load it"
for RESIDUE_MS_LOADER in repo-residue-sweep.js release-handin.js check-unmerged-ship.js; do
  assert_contains "$RESIDUE_MS_LOADERS" "$RESIDUE_MS_LOADER" \
    "merged-status loader audit: $RESIDUE_MS_LOADER loads lib/merged-status"
done

# ── scenario 26: lane-pipe/pipe4 (the candidate tip pin) ───────────────────────
# pipe4 pins the candidate worktree's tip (`git -C "$wt" rev-parse HEAD`, the first git
# call) and creates the review branch in $REPO — a leaked GIT_DIR would pin the PRIVATE
# repo's tip and create the branch there. Fixture: a public worktree as the candidate, a
# minimal lane-pipe config, REGATE_CMD=true (the preflight passes), cwd → public, GIT_DIR →
# private. Green: the first git call carries a clean env and resolves the cwd repo. The run
# may end rc 15 later (the junk gate's base ref does not resolve here); any failure after
# the first git call is out of scope, exactly as in scenarios 9-12.
PIPE_WT="$TEST_TMP/pipe-wt"
git -C "$PUB" worktree add -q "$PIPE_WT" -b pipe-wt-br
mkdir -p "$TEST_TMP/pipe-state" "$TEST_TMP/pipe-cfg"
printf 'STATE=%s\nREPO=%s\n' "$TEST_TMP/pipe-state" "$PUB" > "$TEST_TMP/pipe-cfg/lane-pipe.env"
run_pipe4() {  # <pipe4-path>
  : > "$GIT_CALL_LOG"
  (cd "$PUB" && env -i \
    "PATH=$TEST_TMP/bin-rec:$NODE_ONLY:/usr/bin:/bin" \
    "HOME=$TEST_TMP" "TMPDIR=$TEST_TMP" \
    "LANE_PIPE_CONFIG=$TEST_TMP/pipe-cfg/lane-pipe.env" "REGATE_CMD=true" \
    GIT_DIR="$PRIV/.git" \
    bash "$1" pipegitenv "$PIPE_WT" 01MAHJ9DHE0ZHNA2NJV09P8M1R \
    >"$TEST_TMP/pipe.out" 2>"$TEST_TMP/pipe.err")
}
run_pipe4 "$REPO_ROOT/scripts/lane-pipe/pipe4.sh"
assert_file_exists "$GIT_CALL_LOG" "scenario 26: the wrapper made git calls"
assert_first_call_clean "$(first_git_call "$GIT_CALL_LOG")" 26
PIPE_TREE_NOLINE="$TEST_TMP/pipe-tree-noline"
rm -rf "$PIPE_TREE_NOLINE"; mkdir -p "$PIPE_TREE_NOLINE/hooks"
cp -a "$REPO_ROOT/scripts" "$PIPE_TREE_NOLINE/"
cp -a "$REPO_ROOT/hooks/_shared" "$PIPE_TREE_NOLINE/hooks/"
grep -v 'git_env_sanitize' "$REPO_ROOT/scripts/lane-pipe/pipe4.sh" > "$PIPE_TREE_NOLINE/scripts/lane-pipe/pipe4.sh"
run_pipe4 "$PIPE_TREE_NOLINE/scripts/lane-pipe/pipe4.sh"
assert_contains "$(first_git_call "$GIT_CALL_LOG")" "GIT_DIR=$PRIV/.git" \
  "negctl pipe-noline: the leaked GIT_DIR reaches the tip pin (red)"
assert_contains "$(first_git_call "$GIT_CALL_LOG")" "$PRIV/.git" \
  "negctl pipe-noline: the tip pin answers the private repo (red)"

# ── scenario 27: dispatch-plan-review (the plan-provenance read) ───────────────
# The provenance read (`git -C <repo-root> rev-parse HEAD` and friends, the entry's first
# git calls) runs before any seat is dispatched. The run stops right after them: the
# manifest fixture is not valid JSON, so loadManifest refuses with the documented
# "manifest is not valid JSON" error before any seat is ever dispatched. cwd → public,
# GIT_DIR → private; the first git call must carry a clean env and resolve the cwd repo.
printf 'plan body\n' > "$PUB/plan-gitenv.md"
printf 'not-json\n' > "$TEST_TMP/pdr-manifest.json"
run_plan_review() {  # <scripts-root>
  : > "$GIT_CALL_LOG"
  (cd "$PUB" && env -i \
    "PATH=$TEST_TMP/bin-rec:$NODE_ONLY:/usr/bin:/bin" \
    "HOME=$TEST_TMP" "TMPDIR=$TEST_TMP" \
    GIT_DIR="$PRIV/.git" \
    node "$1/scripts/dispatch-plan-review.js" --repo-root "$PUB" \
      --plan-file "$PUB/plan-gitenv.md" --rubric-file "$TEST_TMP/brief.md" \
      --manifest-file "$TEST_TMP/pdr-manifest.json" \
      --ticket gitenv-tk --session-id gitenv-s1 --generation 1 --allow-unregistered \
    >"$TEST_TMP/pdr.out" 2>"$TEST_TMP/pdr.err")
}
run_plan_review "$REPO_ROOT"
assert_contains "$(cat "$TEST_TMP/pdr.out" "$TEST_TMP/pdr.err" 2>/dev/null)" "manifest is not valid JSON" \
  "scenario 27: the run dies at the manifest load (after the provenance git calls, no seat dispatched)"
assert_file_exists "$GIT_CALL_LOG" "scenario 27: the reviewer made git calls"
assert_first_call_clean "$(first_git_call "$GIT_CALL_LOG")" 27
PDR_TREE_NOLINE="$TEST_TMP/pdr-tree-noline"
rm -rf "$PDR_TREE_NOLINE"; mkdir -p "$PDR_TREE_NOLINE/hooks"
cp -a "$REPO_ROOT/scripts" "$REPO_ROOT/src" "$REPO_ROOT/references" "$PDR_TREE_NOLINE/"
cp -a "$REPO_ROOT/hooks/_shared" "$PDR_TREE_NOLINE/hooks/"
grep -v 'gitEnvSanitize' "$REPO_ROOT/scripts/dispatch-plan-review.js" > "$PDR_TREE_NOLINE/scripts/dispatch-plan-review.js"
run_plan_review "$PDR_TREE_NOLINE"
assert_contains "$(first_git_call "$GIT_CALL_LOG")" "GIT_DIR=$PRIV/.git" \
  "negctl planreview-noline: the leaked GIT_DIR reaches the provenance read (red)"
assert_contains "$(first_git_call "$GIT_CALL_LOG")" "$PRIV/.git" \
  "negctl planreview-noline: the provenance read answers the private repo (red)"

# ── scenario 28: refill-sweep (--dry-run census, fake fleet) ───────────────────
# The census reads the seat's worktree signal with git (`git -C <repo> worktree list`,
# plus the ahead counts) — a leaked GIT_DIR answers the PRIVATE repo. Fixture: the same
# fake-fleet shape as refill-sweep-start.test.sh, one seat mapped to the public repo,
# --dry-run (starts nothing). Green: the first git call carries a clean env and resolves
# the cwd repo. Negative control: a tree copy with the sanitize call removed.
RSWEEP_DIR="$TEST_TMP/rsweep-fake"
RSWEEP_XDG="$TEST_TMP/rsweep-xdg"
RSWEEP_STATE="$TEST_TMP/rsweep-state"
mkdir -p "$RSWEEP_DIR" "$RSWEEP_XDG" "$RSWEEP_STATE"
cat > "$RSWEEP_DIR/fleet" <<STUB
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "$FLEET_CALLS_LOG"
case "\$1 \$2" in
  'directory --local') printf 'alpha state=live\n' ;;
  'peers --json') printf '[]\n' ;;
  'whoami ') printf '  ns/box/alpha\n' ;;
  'lock list') : ;;
  'child live') printf '{"seats":[]}\n' ;;
  'task show') printf '{"assignee":{"member":"alpha"}}\n' ;;
  'task approvals') printf '{"approvals":[]}\n' ;;
  'tasks --assignee') printf '%s\n' '[{"task_id":"01M9TESTWCFRYB0H3R376TF3PD","state":"open","priority":"P1","refill_ok":true,"title":"gitenv probe"}]' ;;
  *) exit 1 ;;
esac
STUB
chmod +x "$RSWEEP_DIR/fleet"
printf '#!/usr/bin/env bash\nexit 0\n' > "$RSWEEP_DIR/refill-stub"; chmod +x "$RSWEEP_DIR/refill-stub"
printf '#!/usr/bin/env bash\nexit 0\n' > "$RSWEEP_DIR/check-stub"; chmod +x "$RSWEEP_DIR/check-stub"
cat > "$RSWEEP_DIR/board.js" <<'STUB'
const fs = require('fs');
process.stdout.write(fs.readFileSync(process.env.RSWEEP_DIR + '/board', 'utf8'));
STUB
printf '%s\n' '{"gateway":{"ok":true},"seats":[{"seat":"ns/box/alpha","gw_in_flight":0}]}' > "$RSWEEP_DIR/board"
printf "alpha\t%s\n" "$PUB" > "$RSWEEP_STATE/refill-sweep-seats.tsv"
run_refill_sweep() {  # <scripts-root>
  : > "$GIT_CALL_LOG"
  (cd "$PUB" && env -i \
    "PATH=$TEST_TMP/bin-rec:$NODE_ONLY:/usr/bin:/bin" \
    "HOME=$TEST_TMP" "TMPDIR=$TEST_TMP" \
    "XDG_CONFIG_HOME=$RSWEEP_XDG" "AUTOPILOT_STATE_DIR=$RSWEEP_STATE" \
    "AUTOPILOT_FLEET_BIN=$RSWEEP_DIR/fleet" \
    "REFILL_SWEEP_REFILL_SH=$RSWEEP_DIR/refill-stub" \
    "REFILL_SWEEP_CHECK_MERGED_JS=$RSWEEP_DIR/check-stub" \
    "REFILL_SWEEP_BOARD_JS=$RSWEEP_DIR/board.js" "RSWEEP_DIR=$RSWEEP_DIR" \
    GIT_DIR="$PRIV/.git" \
    bash "$1/scripts/refill-sweep.sh" --repo-root "$PUB" --dry-run \
    >"$TEST_TMP/rsweep.out" 2>"$TEST_TMP/rsweep.err")
  echo "$?"
}
RSWEEP_RC="$(run_refill_sweep "$REPO_ROOT")"
assert_exit_code "$RSWEEP_RC" 0 "scenario 28: the dry-run census exits 0 under a leaked GIT_DIR"
assert_file_exists "$GIT_CALL_LOG" "scenario 28: the sweep made git calls"
assert_first_call_clean "$(first_git_call "$GIT_CALL_LOG")" 28
RSWEEP_TREE_NOLINE="$TEST_TMP/rsweep-tree-noline"
rm -rf "$RSWEEP_TREE_NOLINE"; mkdir -p "$RSWEEP_TREE_NOLINE/hooks"
cp -a "$REPO_ROOT/scripts" "$RSWEEP_TREE_NOLINE/"
cp -a "$REPO_ROOT/hooks/_shared" "$RSWEEP_TREE_NOLINE/hooks/"
grep -v 'git_env_sanitize' "$REPO_ROOT/scripts/refill-sweep.sh" > "$RSWEEP_TREE_NOLINE/scripts/refill-sweep.sh"
RSWEEP_RC="$(run_refill_sweep "$RSWEEP_TREE_NOLINE")"
assert_exit_code "$RSWEEP_RC" 0 "negctl rsweep-noline: the mutated census still exits 0 (the leak is silent)"
assert_contains "$(first_git_call "$GIT_CALL_LOG")" "GIT_DIR=$PRIV/.git" \
  "negctl rsweep-noline: the leaked GIT_DIR reaches the worktree scan (red)"
assert_contains "$(first_git_call "$GIT_CALL_LOG")" "$PRIV/.git" \
  "negctl rsweep-noline: the worktree scan answers the private repo (red)"

# ── scenario 29: ticket-reconcile (dry) ───────────────────────────────────────
# The R3 merge-evidence leg probes the live ref and walks the log with `git -C <repo>` —
# a leaked GIT_DIR reads the PRIVATE repo's history. Fixture: a fake fleet answering the
# status envelope with one open ticket (open falls through to the R3 git leg), cwd →
# public, GIT_DIR → private, dry (no --apply). Green: the first git call carries a clean
# env and resolves the cwd repo. Negative control: a tree copy without the sanitize call.
TRC_FLEET="$TEST_TMP/bin-trc-fleet"
mkdir -p "$TRC_FLEET"
cat > "$TRC_FLEET/fleet" <<STUB
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "$FLEET_CALLS_LOG"
case "\$1 \$2" in
  "tasks --assignee") printf '%s\n' '{"complete":true,"tasks":[{"task_id":"01MGITENV00000000000000000","state":"open","title":"gitenv reconcile probe"}]}' ;;
  *) printf '[]\n' ;;
esac
STUB
chmod +x "$TRC_FLEET/fleet"
run_reconcile() {  # <scripts-root>
  : > "$GIT_CALL_LOG"
  (cd "$PUB" && env -i \
    "PATH=$TEST_TMP/bin-rec:$NODE_ONLY:/usr/bin:/bin" \
    "HOME=$TEST_TMP" "TMPDIR=$TEST_TMP" \
    "FLEET_BIN=$TRC_FLEET/fleet" \
    GIT_DIR="$PRIV/.git" \
    node "$1/scripts/ticket-reconcile.js" --seat "t/lane/x" --repo "$PUB" --live-ref HEAD \
    >"$TEST_TMP/trc.out" 2>"$TEST_TMP/trc.err")
  echo "$?"
}
TRC_RC="$(run_reconcile "$REPO_ROOT")"
assert_exit_code "$TRC_RC" 0 "scenario 29: the dry reconcile exits 0 under a leaked GIT_DIR"
assert_file_exists "$GIT_CALL_LOG" "scenario 29: the reconcile made git calls"
assert_first_call_clean "$(first_git_call "$GIT_CALL_LOG")" 29
TRC_TREE_NOLINE="$TEST_TMP/trc-tree-noline"
rm -rf "$TRC_TREE_NOLINE"; mkdir -p "$TRC_TREE_NOLINE/hooks"
cp -a "$REPO_ROOT/scripts" "$REPO_ROOT/src" "$REPO_ROOT/references" "$TRC_TREE_NOLINE/"
cp -a "$REPO_ROOT/hooks/_shared" "$TRC_TREE_NOLINE/hooks/"
grep -v 'gitEnvSanitize' "$REPO_ROOT/scripts/ticket-reconcile.js" > "$TRC_TREE_NOLINE/scripts/ticket-reconcile.js"
TRC_RC="$(run_reconcile "$TRC_TREE_NOLINE")"
assert_exit_code "$TRC_RC" 0 "negctl trc-noline: the mutated reconcile still exits 0 (the leak is silent)"
assert_contains "$(first_git_call "$GIT_CALL_LOG")" "GIT_DIR=$PRIV/.git" \
  "negctl trc-noline: the leaked GIT_DIR reaches the live-ref probe (red)"
assert_contains "$(first_git_call "$GIT_CALL_LOG")" "$PRIV/.git" \
  "negctl trc-noline: the live-ref probe answers the private repo (red)"

# ── scenario 30: release-handin (dry, --no-readback) ───────────────────────────
# A ticket parked on `release:<component>@<sha>` sends the handin hunting the merge commit
# with `git -C <repo>` — a leaked GIT_DIR reads the PRIVATE repo's history and could write
# the pin onto the wrong ticket under --apply. Fixture: a fake fleet envelope with one
# waiting ticket carrying a release wait, cwd → public, GIT_DIR → private, dry with the
# readback off. Green: the first git call carries a clean env and resolves the cwd repo.
RH_FLEET="$TEST_TMP/bin-rh-fleet"
mkdir -p "$RH_FLEET"
cat > "$RH_FLEET/fleet" <<STUB
#!/usr/bin/env bash
printf '%s\n' "\$*" >> "$FLEET_CALLS_LOG"
case "\$1 \$2" in
  "tasks --assignee") printf '%s\n' '{"complete":true,"tasks":[{"task_id":"01MGITENV00000000000000001","state":"waiting","waiting_on":{"raw":"release:train@0123456789abcdef0123456789abcdef01234567"}}]}' ;;
  *) printf '[]\n' ;;
esac
STUB
chmod +x "$RH_FLEET/fleet"
run_handin() {  # <scripts-root>
  : > "$GIT_CALL_LOG"
  (cd "$PUB" && env -i \
    "PATH=$TEST_TMP/bin-rec:$NODE_ONLY:/usr/bin:/bin" \
    "HOME=$TEST_TMP" "TMPDIR=$TEST_TMP" \
    "FLEET_BIN=$RH_FLEET/fleet" \
    GIT_DIR="$PRIV/.git" \
    node "$1/scripts/release-handin.js" --seat "t/lane/x" --repo "$PUB" --no-readback \
    >"$TEST_TMP/rh.out" 2>"$TEST_TMP/rh.err")
  echo "$?"
}
RH_RC="$(run_handin "$REPO_ROOT")"
assert_exit_code "$RH_RC" 0 "scenario 30: the dry handin exits 0 under a leaked GIT_DIR"
assert_file_exists "$GIT_CALL_LOG" "scenario 30: the handin made git calls"
assert_first_call_clean "$(first_git_call "$GIT_CALL_LOG")" 30
RH_TREE_NOLINE="$TEST_TMP/rh-tree-noline"
rm -rf "$RH_TREE_NOLINE"; mkdir -p "$RH_TREE_NOLINE/hooks"
cp -a "$REPO_ROOT/scripts" "$REPO_ROOT/src" "$REPO_ROOT/references" "$RH_TREE_NOLINE/"
cp -a "$REPO_ROOT/hooks/_shared" "$RH_TREE_NOLINE/hooks/"
grep -v 'gitEnvSanitize' "$REPO_ROOT/scripts/release-handin.js" > "$RH_TREE_NOLINE/scripts/release-handin.js"
RH_RC="$(run_handin "$RH_TREE_NOLINE")"
assert_exit_code "$RH_RC" 0 "negctl rh-noline: the mutated handin still exits 0 (the leak is silent)"
assert_contains "$(first_git_call "$GIT_CALL_LOG")" "GIT_DIR=$PRIV/.git" \
  "negctl rh-noline: the leaked GIT_DIR reaches the merge hunt (red)"
assert_contains "$(first_git_call "$GIT_CALL_LOG")" "$PRIV/.git" \
  "negctl rh-noline: the merge hunt answers the private repo (red)"

# ── scenario 31: run-grok-implementer-ab ──────────────────────────────────────
# The A/B harness resolves base and candidate with `git -C "$REPO"` before anything else —
# a leaked GIT_DIR resolves them in the PRIVATE repo (and would `git clone --local` it).
# Fixture: base and candidate both HEAD, so the run stops at its own distinct-refs check
# (rc 2) BEFORE the clone and any session; the grok binary check needs a stub on PATH.
# Green: the first git call carries a clean env and resolves the cwd repo.
AB_GROK="$TEST_TMP/bin-ab-grok"; mkdir -p "$AB_GROK"
printf '#!/usr/bin/env bash\nexit 0\n' > "$AB_GROK/grok"; chmod +x "$AB_GROK/grok"
printf '%s\n' '{"tasks":[]}' > "$TEST_TMP/ab-tasks.json"
printf '%s\n' '{"actor":{"runner":"grok","model":"Grok-4.5"},"initial_pairs":0,"max_pairs":0,"max_provider_sessions":0}' > "$TEST_TMP/ab-seed.json"
run_grok_ab() {  # <scripts-root>
  : > "$GIT_CALL_LOG"
  (cd "$PUB" && env -i \
    "PATH=$TEST_TMP/bin-rec:$AB_GROK:$NODE_ONLY:/usr/bin:/bin" \
    "HOME=$TEST_TMP" "TMPDIR=$TEST_TMP" \
    GIT_DIR="$PRIV/.git" \
    bash "$1/scripts/run-grok-implementer-ab.sh" --tasks "$TEST_TMP/ab-tasks.json" \
      --seed "$TEST_TMP/ab-seed.json" --report "$TEST_TMP/ab-report.json" \
      --base-sha HEAD --candidate-sha HEAD \
    >"$TEST_TMP/ab.out" 2>"$TEST_TMP/ab.err")
  echo "$?"
}
AB_RC="$(run_grok_ab "$REPO_ROOT")"
assert_exit_code "$AB_RC" 2 "scenario 31: the run stops at its own distinct-refs check (after the git calls)"
assert_contains "$(cat "$TEST_TMP/ab.out" "$TEST_TMP/ab.err" 2>/dev/null)" "distinct commits" \
  "scenario 31: the stop is the documented distinct-refs check"
assert_file_exists "$GIT_CALL_LOG" "scenario 31: the harness made git calls"
assert_first_call_clean "$(first_git_call "$GIT_CALL_LOG")" 31
AB_TREE_NOLINE="$TEST_TMP/ab-tree-noline"
rm -rf "$AB_TREE_NOLINE"; mkdir -p "$AB_TREE_NOLINE/hooks"
cp -a "$REPO_ROOT/scripts" "$AB_TREE_NOLINE/"
cp -a "$REPO_ROOT/hooks/_shared" "$AB_TREE_NOLINE/hooks/"
grep -v 'git_env_sanitize' "$REPO_ROOT/scripts/run-grok-implementer-ab.sh" > "$AB_TREE_NOLINE/scripts/run-grok-implementer-ab.sh"
AB_RC="$(run_grok_ab "$AB_TREE_NOLINE")"
assert_exit_code "$AB_RC" 2 "negctl ab-noline: the mutated run still stops at the same check"
assert_contains "$(first_git_call "$GIT_CALL_LOG")" "GIT_DIR=$PRIV/.git" \
  "negctl ab-noline: the leaked GIT_DIR reaches the ref resolution (red)"
assert_contains "$(first_git_call "$GIT_CALL_LOG")" "$PRIV/.git" \
  "negctl ab-noline: the ref resolution answers the private repo (red)"

# ── scenario 32: mission-convergence-check (prepare, via src/mission) ──────────
# The thin CLI wrapper delegates to src/mission/cli → runtime, whose repo-mode operations
# resolve repo identity with `git -C <repo> rev-parse --git-common-dir` FIRST (runtime.js
# canonicalRepository), before the authority/graph validation fails on the minimal fixture.
# cwd → public, GIT_DIR → private. Green: the first git call carries a clean env and
# resolves the cwd repo. Negative control: a tree copy without the sanitize call.
printf '{}\n' > "$TEST_TMP/mc-authority.json"
printf '{}\n' > "$TEST_TMP/mc-graph.json"
printf '{}\n' > "$TEST_TMP/mc-gov.json"
run_mission_check() {  # <scripts-root>
  : > "$GIT_CALL_LOG"
  (cd "$PUB" && env -i \
    "PATH=$TEST_TMP/bin-rec:$NODE_ONLY:/usr/bin:/bin" \
    "HOME=$TEST_TMP" "TMPDIR=$TEST_TMP" \
    GIT_DIR="$PRIV/.git" \
    node "$1/scripts/mission-convergence-check.js" prepare --repo "$PUB" \
      --authority "$TEST_TMP/mc-authority.json" --graph "$TEST_TMP/mc-graph.json" \
      --governance "$TEST_TMP/mc-gov.json" --out "$TEST_TMP/mc-prepared.json" \
    >"$TEST_TMP/mc.out" 2>"$TEST_TMP/mc.err")
  echo "$?"
}
MC_RC="$(run_mission_check "$REPO_ROOT")"
[ "$MC_RC" != 0 ] || fail "scenario 32: expected the minimal fixture to fail after the git call (rc=0)"
assert_contains "$(cat "$TEST_TMP/mc.out" "$TEST_TMP/mc.err" 2>/dev/null)" "TaskAuthority validation failed" \
  "scenario 32: the run dies in the mission runtime (after the repo-identity git call)"
assert_file_exists "$GIT_CALL_LOG" "scenario 32: the CLI made git calls"
assert_first_call_clean "$(first_git_call "$GIT_CALL_LOG")" 32
MC_TREE_NOLINE="$TEST_TMP/mc-tree-noline"
rm -rf "$MC_TREE_NOLINE"; mkdir -p "$MC_TREE_NOLINE/hooks"
cp -a "$REPO_ROOT/scripts" "$REPO_ROOT/src" "$REPO_ROOT/schemas" "$MC_TREE_NOLINE/"
cp -a "$REPO_ROOT/hooks/_shared" "$MC_TREE_NOLINE/hooks/"
grep -v 'gitEnvSanitize' "$REPO_ROOT/scripts/mission-convergence-check.js" > "$MC_TREE_NOLINE/scripts/mission-convergence-check.js"
MC_RC="$(run_mission_check "$MC_TREE_NOLINE")"
[ "$MC_RC" != 0 ] || fail "negctl mc-noline: expected the same documented failure on the mutated tree"
assert_contains "$(first_git_call "$GIT_CALL_LOG")" "GIT_DIR=$PRIV/.git" \
  "negctl mc-noline: the leaked GIT_DIR reaches the repo-identity call (red)"
assert_contains "$(first_git_call "$GIT_CALL_LOG")" "$PRIV/.git" \
  "negctl mc-noline: the repo-identity call answers the private repo (red)"

# ── scenario 33: the tripwire's own negative control ───────────────────────────
# A PATH without ANY fake fleet — the failure mode a missing stub would cause: the bare
# `fleet` call must land on a tripwire that records it and fails it (so the end-of-suite
# assertion CAN red), and the real fleet must be absent from that PATH entirely. The
# sub-scenario uses its OWN node-only dir and tripwire log so the main scenario's
# end-of-suite assertion stays clean.
NEG_NODE_ONLY="$TEST_TMP/node-only-negctl"
NEG_LOG="$TEST_TMP/fleet-tripwire-negctl.log"
mkdir -p "$NEG_NODE_ONLY"
ln -s "$(command -v node)" "$NEG_NODE_ONLY/node"
cat > "$NEG_NODE_ONLY/fleet" <<STUB
#!/usr/bin/env bash
{ printf 'args:'; printf ' <%s>' "\$@"; printf '\n'; } >> "$NEG_LOG"
exit 1
STUB
chmod +x "$NEG_NODE_ONLY/fleet"
env -i "PATH=$NEG_NODE_ONLY:/usr/bin:/bin" "HOME=$TEST_TMP" "TMPDIR=$TEST_TMP" \
  fleet probe --no-such-call >"$TEST_TMP/tripwire-neg.out" 2>"$TEST_TMP/tripwire-neg.err"
assert_exit_code "$?" 1 "scenario 33: the tripwire answers the bare fleet call and fails it"
assert_contains "$(cat "$NEG_LOG")" "<probe> <--no-such-call>" \
  "scenario 33: the tripwire recorded the call (the end-of-suite assertion would red)"
assert_eq "$(grep -c . "$NEG_LOG")" '1' \
  "scenario 33: the tripwire record is the ONLY record — the real fleet wrote nothing"
assert_contains "$(env -i "PATH=$NEG_NODE_ONLY:/usr/bin:/bin" bash -c 'command -v fleet')" "$NEG_NODE_ONLY/fleet" \
  "scenario 33: that PATH resolves fleet to the tripwire, never to the real fleet"

# ── fleet-call witness: every fleet call the suite made landed on a fake ─────
# Every env -i PATH above leads with a fake fleet — the scenario's own stub where one
# exists (each records its argv into FLEET_CALLS_LOG), else the sentinel dir, whose
# wrapped binary records every argv it answers into FLEET_SENTINEL_CALLS — and ends with
# the node-only dir, whose `fleet` is the tripwire. The combined record below is this
# suite's complete fleet-call ledger: a call reaching the tripwire instead reds the
# end-of-suite tripwire assertion, and a courier write is also guarded by lib.sh's
# outbound check at finalize.
assert_contains "$(cat "$FLEET_CALLS_LOG" "$FLEET_SENTINEL_CALLS" 2>/dev/null)" "task show" \
  "fleet witness: the combined fake-fleet record is non-empty and accounts for the suite's fleet calls"

# ── fleet tripwire: no rail fell through to the node-only backstop ────────────
# Any record here means a scenario's env -i PATH reached the node-only dir for `fleet` —
# a fake fleet went missing from that PATH and, without this mechanism, the call would
# have hit the host's real fleet (which lives next to the real node binary).
if [ -s "$FLEET_TRIPWIRE_LOG" ]; then
  fail "a fleet call reached the node-only tripwire (a fake fleet is missing from that PATH): $(head -c 300 "$FLEET_TRIPWIRE_LOG" | tr '\n' ' ')"
fi

unset SCRIPT_EXPLORE RDB_TASK RDB_PUB RDB_PRIV RDB_FLEET RDB_REPLY1 RDB_REPLY2 ENG19_BR

finalize_test
