# dispatch-hetero design notes

本檔收存自 scripts/dispatch-hetero.sh 移出的 5 個頂層設計註解區塊（Codex 鏡像
platforms/codex/plugin/scripts/dispatch-hetero.sh 與主副本同文，指標行一律指向本檔）。
每個區塊在腳本原處只留一行指標註解，格式：

    # 設計說明見 references/dispatch-hetero-notes.md（<區塊首行前 40 字>）

以下各節依單 01MAZ2KH0M8PA7RWEECFH80R8E 的列舉順序排列；區塊文字原封不動
（含原有 `# ` 前綴與行序），未做任何內容修改。

## 1. offload to the build host (plan 2026-12-20-ctl-dispatch-offload.md P2)
````bash
# ============================ offload to the build host (plan 2026-12-20-ctl-dispatch-offload.md P2) ============================
# Two roles, one mechanism:
#
# (a) EARLY OFFLOAD BRANCH (control host): when a target seat is resolved (env
#     FLEET_TRAIN_BUILD_HOST > operator config dispatch.train_build_host, through
#     scripts/lib/offload-target.js — a set-but-malformed value is a hard error, never
#     treated as unset), the dispatch does NOT run locally. This branch runs BEFORE any
#     local side effect: no mktemp scratch, no resolve-repo-placement.js (which mkdirs
#     .claude/worktrees), no branch, no runner. It builds a structured payload, sends it
#     to the target seat as a fleet task, polls `fleet task show` (bounded, see
#     offload_wait_for_task) for the executor's
#     `[offload:json] <ref>` comment on that task, reads this round's terminal receipt
#     line `[dispatch:<role>] <run_id> <status> sha=<sha> log=<path|->` from the same
#     task, fetches the candidate branch back from origin WITHOUT force, asserts the
#     fetched head EQUALS this round's receipt sha (a branch fast-forwarded by another
#     round after the receipt line is NOT this round's result — fail closed),
#     re-derives commit stats locally (invariant 2: verify by artifacts, never by
#     self-report), fetches the complete result JSON via `fleet fetch <ref>`, and prints
#     the standard result JSON plus an appended `offload` provenance block. Existing
#     result-JSON fields are never removed or renamed (KR3). An unreachable target is
#     refused (`offload_target_unavailable`) — never a silent local fallback.
#
# (b) --publish-branch <remote> (EXECUTING host): after status=committed and BEFORE the
#     closeout terminal line, the committed candidate branch is pushed to <remote>
#     WITHOUT force. A diverged same-name remote branch or a push failure is a refused
#     receipt — committed is never reported when the push did not land.
#
# Payload JSON shape (the build-host intake adapter implements against this; field names
# and types are the contract — plan §4 P2):
#   {
#     "schema": 1,                          // int; payload shape version
#     "kind": "hetero_dispatch",             // string; intake discriminator
#     "task": "<ULID>|null",                 // the caller's fleet task this dispatch was for (null when none resolved)
#     "run_id": "<id>|null",                 // string|null; this round's DISPATCH_RUN_ID — the executor MUST echo it on the
#                                            //   terminal receipt line so the ctl can bind the artifact to this run
#     "branch": "<name>",                    // string; candidate branch the run must create/attach
#     "base": "<ref>",                       // string; base ref (post-resolution, e.g. origin/develop)
#     "base_sha": "<sha>",                   // string; resolved base commit sha
#     "runner": "<name>",                    // string; runner as resolved so far ("auto" stays "auto" — the target host resolves it).
#                                            //   With an endpoint, only "cc-shim" and the local rail spelling "local" are
#                                            //   accepted, and the runner travels as the user gave it
#     "endpoint": "<name>|null",             // string|null; --endpoint as given, NAME only (never a URL). The executor
#                                            //   judges the name against ITS OWN local-endpoint registry
#     "local_only": <bool>,                  // boolean; true exactly when an endpoint was given ("this endpoint must be
#                                            //   a local endpoint on the executor host")
#     "model": "<id>|null",                  // string|null; --model as given (null = not given)
#     "effort": "<level>|null",              // string|null; --effort as given (null = not given)
#     "size": "<XS|S|M|L|XL>|null",          // string|null; size as given (null = not given)
#     "timeouts": {                          // object; watch limits the executor should adopt
#       "wall": "<spec>",                    // string; --timeout as given (default "9m" when not given)
#       "idle": "<spec>",                    // string; --idle-timeout as given (default "5m")
#       "hard": "<spec>|null"                // string|null; --hard-timeout as given
#     },
#     "wall_seconds": N,                     // int; the ctl-side watch upper bound (contract wall when a strict contract
#                                            //   named one, else the normalized wall timeout) — the offload wait upper bound
#     "brief": "<text>",                     // string; the brief text, INLINE only when <= 60000 bytes
#     "brief_ref": "<sha256>|null",          // string|null; `fleet upload` artifact ref when the brief is larger than 60000 bytes
#                                            //   (never a truncated body — invariant 4: contract is the prompt)
#     "publish_branch": "<remote>|null"      // string|null; --publish-branch as given (the executor pushes the committed
#                                            //   branch here before its closeout terminal line). The controller validated
#                                            //   the remote's EFFECTIVE PUSH destinations against origin on the control
#                                            //   host, but the executor's checkout may differ: the intake adapter must
#                                            //   re-check that `git push <remote>`'s effective destination (pushurl(s)
#                                            //   when defined, else the fetch URL) resolves to the same repository as
#                                            //   origin before pushing, and refuse (refused receipt) when it does not.
#     "repo": "<origin url>"                 // string; this clone's origin url with any user:password userinfo
#                                            //   stripped ("" when there is no origin). The intake uses it only to locate
#                                            //   a same-named clone under OFFLOAD_INTAKE_CLONE_ROOTS when its cwd is
#                                            //   another repo; absent on payloads from older senders.
#   }
# The task is SENT with `fleet dispatch <target> [flags] <text>` — the only task-creating
# verb the fleet CLI actually ships (`fleet task create` does NOT exist: the real CLI
# answers `usage: fleet task list` and exits non-zero, which is how the
# offload_target_unavailable red path was first hit on live). The body rides as the
# positional <text> (`fleet dispatch --help`: no --body-file, no stdin): the first line is
# the title and the payload JSON is the LAST line of the task text, one line, verbatim
# (JSON.stringify; the inline brief is capped at 60000 bytes precisely so the text stays
# inside the OS per-argument limit).
# The executor answers on the SAME task: a terminal line `[dispatch:<role>] <run_id>
# <status> sha=<sha> log=<path|->` first, then one comment `[offload:json] <ref>` whose
# ref is the `fleet upload` artifact of the COMPLETE result JSON (a committed result
# byte-for-byte as the rail wrote it; a non-committed result is normalized to the
# frozen contract shape before upload — branch/commit null, error kept verbatim;
# refused/failed results carry no branch, so the artifact is the
# only complete-result channel for them).
#
# RECEIVING END — scripts/offload-intake.js (the build-host intake adapter; the
# existing scripts/lane-pipe intake supports none of this contract, so the build-host
# lane drives the adapter, not the raw task text). The adapter does, for one fleet
# task id:
#   1. `fleet task show <id> --json`; the payload JSON is the LAST line of the task
#      text (schema 1; kind "hetero_dispatch" or "hetero_ctl_gate") — a mismatching
#      schema/kind, a missing required field, or a payload whose repo is not a known
#      clone on this host is DECLINED (reason written on the task, exit 2; nothing is
#      run and the adapter never clones a repo itself);
#   2. runs scripts/dispatch-hetero.sh with the payload's fields as the corresponding
#      rail flags (--branch, --runner, --model, --effort, --timeout, --idle-timeout,
#      --hard-timeout, --publish-branch, --run-id, …), writing payload.brief (or the
#      fleet-fetched brief_ref artifact) to a prompt file for --prompt-file; unknown
#      payload fields are ignored, never spliced into the command line;
#   3. after the rail ends: `fleet upload <result.json> --summary …`, then answer on
#      the SAME task — the terminal receipt line FIRST, then the `[offload:json] <ref>` line, both as
#      comments (the progress field is replaced by the next report), then the close.
#      A ctl also reads the receipt from the progress field: older intakes put it there.
#      For the gate kind instead (no rail): a throwaway worktree of payload.commit,
#      payload.commands in order, then the `[ctl-gate] rc=<n>` comment FIRST, the
#      intake's own terminal line after, and the worktree removed.
# Usage, exit codes and seams: the adapter's header; test: scripts/offload-intake.test.sh.
````
## 2. lane closeout hook (plan 2026-12-18-lane-launch.md)
````bash
# ============================ lane closeout hook (plan 2026-12-18-lane-launch.md) ============================
# One call per ACCEPTED attempt, after the result JSON and the branch sync are final and BEFORE
# the EXIT cleanup releases the ticket/digest locks. Fleet-Task 01MA41SAV97XMER5KTQ3ZQJZXB.
# Contract (plan § 介面：dispatcher 收尾鉤子):
#   - the hook is a SINGLE executable, never run through a shell:
#       cmd <impl-json-abs-path> <branch> <ticket>   (empty ticket = empty-string argument)
#   - env: LANE_IMPL_JSON LANE_BRANCH LANE_TICKET LANE_DISPATCH_RC LANE_REPO_ROOT LANE_HETERO_CLONE
#     LANE_PREPARED_BRIEF LANE_BASE_SHA LANE_TICKET_RUN LANE_RECEIPT LANE_RUN_ID LANE_ATTEMPT_ID
#     LANE_ATTEMPT_CLASS — all paths absolute and validated. LANE_REPO_ROOT is the absolute
#     intake repo (--repo-root) and LANE_HETERO_CLONE the absolute dispatch clone (main
#     checkout): both frozen at flag validation into the admission snapshot (distinct required;
#     no live fallback, MUST-FIX lane-repo-root-unspecified) and carried on the receipt.
#   - the stdout JSON and the exit code stay the DISPATCH result only: a hook failure, timeout or
#     crash NEVER rewrites them. The hook's own outcome lands in the atomic receipt
#     <runs>/<run_id>/<attempt_id>/after-run.json with an independent closeout_rc.
#   - early refusals (lane_busy, die_precondition, die_probe_unavailable, capability_refused,
#     blocked) never call the hook. A NON-FINAL redispatch re-exec never calls it either: the
#     mid-run attempt is not the accepted attempt (item 4). MUST-FIX reexec-closeout-owner: a
#     marker process that reaches a classified FINAL result IS the final process (the re-exec
#     chain replaces it) and DOES call the hook — the old unconditional skip lost that receipt.
#   - a signal that interrupted the attempt suppresses the hook call (unknown receipt, resources
#     kept); the run+attempt lock and the receipt dedup make the call once-per-attempt even
#     across a crashed-caller retry.
# ADMISSION: the ticket lock is taken NON-BLOCKING (flock -n): a held lock is a refusal shape —
# one lane_busy JSON on stdout, exit 75, before any worktree or receipt exists, and cleanup()
# never calls the hook on that path (the exit-75 happens before the locks are taken; the hook's
# own guards keep it hook-free and receipt-free as a second layer). An attempt that WAS
# accepted (the ticket lock held, the run identity final) and is then interrupted by a
# catchable signal — worktree exists, impl JSON may not — is the plan's unknown verdict: the
# cleanup-pass guard below creates the attempt tree and lands the unknown receipt.
#
# PLACEMENT: cleanup() releases the digest/ticket locks FIRST, THEN calls
# lane_after_run_hook (MUST-FIX self-lock-still-fails): the hook's fix-round
# re-dispatch probes this ticket with flock -n, and the lock lives on the open
# descriptor — a hook called while the descriptor is still held would meet the
# attempt's own lock. cleanup() is the one process-wide exit funnel: it fires after
# the inline path's final emit, after the detached parent relays the child's result,
# and on every early exit and signal path (the re-trapped INT/TERM/HUP traps all
# `exit`, and exit runs the EXIT trap). That gives one call site with NO hook call on
# lane_busy (exit 75 happens before the locks are
# taken and no worktree exists), on any die_* early refusal (nothing was accepted; the plan
# says early refusals never call the hook), or on a NON-FINAL redispatch re-exec
# (AFTER_RUN_REEXEC=1 with no classified outcome; MUST-FIX reexec-closeout-owner).
# The detached child calls the hook itself after its result + exit sidecar are durable and sets
# AFTER_RUN_DONE=1, so the parent's cleanup pass (which also sources the state file) skips; a
# child that died before that point leaves the receipt absent and the parent's cleanup writes
# the plan's crash-without-receipt unknown verdict — never an auto-rerun.
````
## 3. Per-runner allowlists (worker env forwarding)
````bash
# Per-runner allowlists (forwarded ONLY for the active runner, only when set and non-empty):
#   cc-shim       — ANTHROPIC_BASE_URL and ANTHROPIC_AUTH_TOKEN travel via the 0600 endpoint
#                   file read inside the worker shell (never inherited from parent env);
#                   CLAUDE_CONFIG_DIR, HOME, ANTHROPIC_CUSTOM_HEADERS (validated) and
#                   ENABLE_TOOL_SEARCH are set explicitly on the exec env line. When
#                   --gate-rules is armed, AUTOPILOT_LIVE_DIR (or XDG_RUNTIME_DIR) lets
#                   hooks/per-turn-gate.js locate the armed gate file.
#                   CCSHIM_STUB_ARGV_FILE, CCSHIM_STUB_ENV_FILE, CCSHIM_STUB_ENVELOPE and
#                   CCSHIM_SCOPE_ENV_FILE are the cc-shim test-fixture seams (same shape as
#                   GROK_FIXTURE_HELPER / AGY_FIXTURE_HELPER above): the suite's stub claude
#                   records its argv, headers and envelope text through these paths, which the
#                   worker's `env -i` would otherwise drop. NO_TOKEN_EXPECT_FILE is the same
#                   kind of seam: a registry no_token suite's stub compares the worker's bearer
#                   against a sentinel file it must be handed (01MA8JJ0F257SGTV9FGK9PT0Z8).
#                   Set ONLY by test harnesses; production never sets them.
#   claude-native — legacy seeded path needs CLAUDE_CODE_OAUTH_TOKEN (seat token, PM 01M7975S),
#                   AUTOPILOT_TOKEN_SEAT, AUTOPILOT_SESSION_MODE_DIR; active account-registry
#                   path spawns node scripts/claude-account.js run (which applies its own strict
#                   account-env.js allowlist before spawning claude) and needs its locator/config
#                   variables.
#   codex         — OPENAI_API_KEY, OPENAI_BASE_URL, CODEX_API_KEY (CODEX_HOME is set
#                   explicitly by the codex arm).
#   grok          — XAI_API_KEY, GROK_API_KEY, XAI_BASE_URL, GROK_BASE_URL.
#                   GROK_FIXTURE_HELPER is the grok test-fixture seam (same shape as
#                   AGY_FIXTURE_HELPER above): the suite's marker-driven grok double reads
#                   its behaviour file from this path, which the worker's `env -i` would
#                   otherwise drop. Set ONLY by test harnesses; production never sets it.
#   agy           — GEMINI_API_KEY, GOOGLE_API_KEY, AGY_FIXTURE_HELPER plus the agy-stream-json.js
#                   transport bounds listed in WORKER_ENV_ALLOWLIST_AGY. AGY_FIXTURE_HELPER is the
#                   test-fixture seam: the suite stubs (via lib.sh make_agy_stub_versioned) emit
#                   their answer through this helper path, which the worker's `env -i` would
#                   otherwise drop.
#   qoderclicn    — QODER_API_KEY, QODER_BASE_URL, QODER_PERSONAL_ACCESS_TOKEN.
#   opencode      — OPENCODE_API_KEY (opencode-containment.js passes HOME/XDG_*/OPENCODE_CONFIG_*
#                   explicitly via OC_ENV).
#   kimi (CLI)    — KIMI_MODEL_THINKING_EFFORT (exported by the effort gate), KIMI_API_KEY,
#                   KIMI_BASE_URL, MOONSHOT_API_KEY.
#   cursor / kimi (broker) — broker socket / work-root locators read by cursor-broker-run.js.
#   pi            — PI_RPC_* supervisor knobs, PI_MODELS_JSON, PI_CODING_AGENT_DIR, plus only
#                   the active PI_RPC_PROVIDER's token/endpoint variable.
````
## 4. digest_self_held_check (digest-lock self-held takeover)
````bash
# digest_self_held_check <lock-list-json> <ticket> <this-run-id> <runs-dir> [seat-ids]
# Splits a self-held digest:<ticket> (the pre-acquire `lock list` row that says mine:true,
# or whose holder equals one of the newline-separated seat identity candidates in $5 —
# the 12-24 rows carry the seat address as holder while mine stays session-relative) into
# the two cases the acquire answer cannot tell apart:
#   rc 0 — proceed: no self-held row, no live foreign run, or the runs dir is
#          unreadable (degrade; never invent a refusal from a missing read).
#          With a self-held row whose run is DEAD (no live pid, manifest terminal)
#          the scan prints `self-dead <expires_at>` and the caller sets
#          DIGEST_SELF_DEAD_LOCK=1: the name is ours but its run ended without
#          releasing (lane locklk1-1224), so the caller releases the stale name and
#          re-acquires instead of trusting a same-member refresh that the hub may
#          refuse. 12-24 locklk2 tightening: `self-dead` additionally requires the
#          lock to be PROVABLY the one that dead run took — the row carries
#          expires_at (this lane acquires with a fixed --ttl 86400, so the take
#          time is derivable), a terminal manifest whose start..end window covers
#          that take time (120 s slack) and whose recorded process is gone, no
#          same-ticket manifest unreadable or without an end record, and the row's
#          member (when it names one) equal to this seat's identity — mine/holder
#          can resolve at courier level, a sibling seat must not be steamrolled.
#          Anything short of that prints nothing: no takeover, the acquire
#          decides — the same fail-closed lane_busy as before.
#          DIGEST_SELF_DEAD_EXPIRES_AT carries JSON.stringify(expires_at) so the
#          caller can re-verify the same original string or number before releasing.
#   rc 10 — refuse: a *.manifest.json in the runs dir names this ticket, a
#          different run_id, is non-terminal (ended_at and final_status both
#          empty) and its pid is alive (kill -0, EPERM = alive — the same
#          liveness judgment dispatch-refill.sh's live_running_run uses).
#          10, not 1: a node error also exits 1, and the caller must never
#          read a broken check as a busy lock.
#          DIGEST_SELF_BUSY_RUN / _PID / _HOLDER are set for the refusal.
# The lock list itself is parsed with the same tolerant scan the refusal
# branch below uses (JSONL rows or one array), then the runs-dir scan is
# skipped when there is no self-held row, so foreign holders and a missing
# fleet answer keep their existing behaviour.
````
## 5. main-checkout boundary (item (E), 2026-09-13)
````bash
# --- main-checkout boundary (item (E), 2026-09-13) ---------------------------------------
# Hands run in $WT, never here. But a worktree shares refs and remotes with the main
# checkout, and git refuses only `checkout` of a branch held elsewhere: `git -C <main>`,
# `update-ref`, and — the irreversible one — `git push` all work from inside $WT. A peer
# measured agy committing straight to the main branch because a brief said "commit".
# Two layers, neither trusting the prompt's "do not push":
#   prevention — the worker's env sets `protocol.allow=never` (GIT_CONFIG_COUNT env config).
#     git then refuses EVERY remote transport — file, ssh, https — at the core, before any
#     hook: `--no-verify` does not bypass it, a tag push does not bypass it, and a
#     repo-configured pushurl does not bypass it. Measured 2026-09-13 against all three
#     transports; commit, worktree add and the repo's own pre-commit hook are unaffected.
#     Two designs were tried and rejected by measurement first: `remote.<r>.pushurl` is
#     multivalued, so an env value is APPENDED and the push lands on the repo's own pushurl;
#     `core.hooksPath` + a refusing pre-push is skipped by `--no-verify` and shadows every
#     other repo hook. Fetch is blocked too, which is correct: the worktree is pinned at
#     BASE_SHA and hands have no business moving it. Inherited GIT_CONFIG_* entries are
#     preserved by continuing the index. This is an accident guard, not a sandbox: a worker
#     that `env -i`s or unsets the variable is evading, and detection is the backstop.
#   detection — the main checkout is fingerprinted before hands and re-read after, on EVERY
#     outcome (MAIN_CHECKOUT_FP_REF_SCOPE=round, fleet 01M788GD): HEAD sha and symbolic
#     target (rev-parse, whose rc separates "detached" from "could not measure"), the branch
#     that checkout is on, this round's --base when it names a ref, this round's own --branch
#     exempt unless it is that branch or the --base ref, every non-branch ref (tags, remotes,
#     replace, notes), and the index + worktree dirty inventory. Creating, moving or deleting
#     any other refs/heads/* is not a mutation, and adding or removing another worktree is
#     not one either. A real main-checkout change (HEAD moved, its branch moved, the working
#     tree dirtied, a tag/remote/replace/config/hook change) still rejects as
#     `main_checkout_mutated`, except `--runner grok`: that runner rejects only when its own
#     worker process wrote the delta (GROK_BOUNDARY_SCOPE=ownproc). Another lane's merge does
#     not. A measurement that fails yields UNVERIFIABLE-<nonce> and
#     never compares equal. This CANNOT attribute a real change: a concurrent edit of this
#     checkout discards the round with the worktree retained. Re-dispatch once the main
#     checkout is quiescent.
````
