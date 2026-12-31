````bash
#!/usr/bin/env bash
# dispatch-hetero — heterogeneous implementer dispatch (Claude Code → agy
# headless) with MANDATORY git-worktree isolation.
#
# Why a script (not prose): the safety rails must be impossible to skip.
# agy has no `--allowedTools`-grade granular allowlist — its
# `--dangerously-skip-permissions` is all-or-nothing — so mutation work MUST
# run in a throwaway worktree, never the main checkout. And the agent's
# self-report is not evidence: this script verifies by artifacts (commit
# presence, diff stats, tree cleanliness). Empirical basis:
# references/multi-agent-portability.md § "Verified by Spike (agy 1.0.5
# headless dispatch, 2026-06-11)".
#
# Contract: this script only IMPLEMENTS. Verdict stays at depth 0 — the
# dispatching session reviews the branch diff (quality-pipeline) before any
# merge. Committed rounds touching BACKLOG.md or .hippo/ also run
# scripts/check-backlog-single-writer.js --range <base>..<tip> (hand commits
# bypass pre-commit hooks, so single-writer drift is boundary_rejected with
# boundary_code backlog_single_writer). See references/hetero-dispatch.md.
#
# BENCH WINDOW: while fleet lock strix-bench-window is ACTIVE, a dispatch that may run on the Strix GPU
# (runner local, runner auto which can resolve to the local model, or cc-shim / pi with a listed local endpoint) waits
# (max 50 min, exit 75; the wait line names the lock, its holder and its expiry). A cloud runner (codex, agy,
# grok, cursor, opencode, kimi, claude-native, qoderclicn) does not query the lock (fleet 01M9BB6PEJ).
# `--wait-bench-window` (first argument only) runs just that wait; no dispatch.
#
# USAGE:
#   scripts/dispatch-hetero.sh --branch <name> --prompt-file <file>
#       [--fleet-task <id>]                   # 26-character ULID. Wins over AUTOPILOT_FLEET_TASK,
#                                             #   AUTOPILOT_UPSTREAM_TASK_ID, and a Fleet-Task line in the brief.
#                                             #   Passed to fleet-task-ref.js resolve-parent.
#                                             #   The per-ticket lock is taken on the FINAL resolved ticket
#                                             #   (after the fill list), before any worktree is created.
#       [--allow-parallel]                    # bypass the per-ticket implementation lock
#                                             #   (a second run of the same ticket prints lane_busy and exits 75)
#                                             #   and the digest:<ticket> fleet lock (the refill-sweep half of
#                                             #   the same per-ticket lock: refill-sweep only sees the fleet's
#                                             #   ACTIVE digest:<id> locks, so a direct lane holding no digest
#                                             #   lock is invisible to it and gets re-dispatched on top of this
#                                             #   one). Bypassing is the operator's explicit parallel claim.
#                                             #   Passed to fleet-task-ref.js resolve-parent and pm-check.
#                                             #   Before any worktree: check-fleet-task-merged.js
#                                             #   (--repo-root this checkout, --target origin/develop, --json).
#                                             #   A merged task exits 3 (status refused, reason already_merged)
#                                             #   unless --allow-merged. Checker failure adds preflight_warning.
#       [--reclaim]                          # disk-cleanup dispatch (fleet 01MA23GEBJB80Y5WMR4PRWKKKK):
#                                             #   the disk guard then needs only 1 GiB free instead of
#                                             #   the 20% / 100 GiB rules, so a P0 cleanup ticket still
#                                             #   dispatches on a nearly full disk. Also inferred from a
#                                             #   whole line "Reclaim: disk" in the --prompt-file brief.
#       [--allow-merged]                      # Dispatch a --fleet-task that is already on origin/develop.
#                                             #   Result JSON includes allow_merged:true.
#       [--allow-umbrella]                    # 已無作用，保留相容。
#       [--pin-reason <text>]                 # 1..200 characters, one line; explain an explicit engine pin
#       [--model <id>]                        # no built-in model. An implementer call with no --runner,
#                                             # and no pace selection or strict-contract pin, uses runner local
#                                             # and, when --model is omitted, the routing table's qualified
#                                             # implementer model (scripts/lib/routing-table.json
#                                             # roles.implementer.model) on the endpoint that lists it.
#                                             # --runner grok with
#                                             # no --model is still grok-4.7 at effort low; --runner codex -> gpt-6.1-terra low,
#                                             # --runner agy -> the fleet pool default (gemini-helium-low builtin) low (never carbon),
#                                             # --runner opencode -> opencode-go/beam-free (no variant),
#                                             # cursor/kimi use broker defaults; other runners REQUIRE --model.
#                                             # A gemini-flash[-tier] alias still resolves against the live
#                                             # `agy models` inventory. Explicit --model/--effort always win.
#       [--runner auto|codex|agy|grok|cc-shim|local|pi|cursor|opencode|kimi|claude-native|qoderclicn] # implementer default (no --runner, no pace selection or contract pin): local only when qwen_local resolves ready and the cn gate allows that seat; otherwise grok-4.7.
#                                              #   Other roles stay auto: *gpt*/*codex*→codex,
#                                              #   local: shorthand for cc-shim + --sandbox bwrap + an endpoint that
#                                              #   is the endpoint whose models/aliases list --model
#                                              #   (qwen_local when none), or --endpoint when that name is listed
#                                              #   in scripts/lib/local-sandbox-endpoints.json. An unlisted
#                                              #   --endpoint is refused (exit 2). A --sandbox other than bwrap
#                                              #   is a precondition conflict. Result and manifest record runner
#                                              #   local, resolved_runner cc-shim, and the endpoint actually used
#                                              #   (the endpoint whose models/aliases list --model, qwen_local when
#                                              #   none, or the listed --endpoint).
#                                              #   A local run with no --worktree-parent uses a 0700 per-user directory
#                                              #   under $XDG_RUNTIME_DIR if set, else ${TMPDIR:-/tmp}, never inside the repo.
#                                              #   Child env sets ENABLE_TOOL_SEARCH=false, does not set
#                                              #   CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, and sets
#                                              #   ANTHROPIC_CUSTOM_HEADERS to the caller's existing headers
#                                              #   plus an x-lane line after them (AUTOPILOT_LANE first; when it
#                                              #   is unset, a `Lane: <slug>` line in the --prompt-file brief's
#                                              #   header block — the lines before the first blank one; then the
#                                              #   seat name; then the account name (id -un) when none of those
#                                              #   is set). A lane
#                                              #   that is empty, "." or
#                                              #   "..", or that contains "/" or any character outside
#                                              #   [A-Za-z0-9._-] (including CR or LF) is refused (exit 2).
#                                              #   After the x-lane line an x-fleet-seat line rides when the
#                                              #   shared seat lib (lib/fleet-task-header.js --seat, the
#                                              #   dispatch-board-publish.js ownSeatNames order) resolves a seat;
#                                              #   an unknown seat sends no line (the header is then byte-
#                                              #   identical to the x-lane-only form). Only the listed-local
#                                              #   (x-lane) paths send it; external endpoints send neither.
#                                              #   The check runs once and is reused for the token path and
#                                              #   the x-lane header. A non-empty file
#                                              #   $AUTOPILOT_GATEWAY_TOKEN_DIR/<lane> (default
#                                              #   $HOME/.config/local-llm-gateway/tokens) overrides
#                                              #   ANTHROPIC_AUTH_TOKEN with its trimmed contents. Result and
#                                              #   manifest record gateway_token as lane-file, endpoint or
#                                              #   no_token (registry no_token endpoint: no bearer carried),
#                                              #   never the token value.
#                                              #   *grok*/*composer*→grok, no --model→grok, else agy (*qwen*/*qwq* refused; use cc-shim + --endpoint).
#                                              #   qoderclicn (EXPLICIT only, never auto): Qoder CLI CN.
#                                              #   Explicit wins (don't rely on name luck).
#                                              #   grok: default grok-4.7 (effort low); also grok-4.5 (ex-grok-build), grok-composer-2.5-fast
#                                              #   cc-shim (EXPLICIT only): Claude Code CLI
#                                              #   driving an Anthropic-compatible endpoint —
#                                              #   needs ANTHROPIC_BASE_URL + ANTHROPIC_AUTH_TOKEN
#                                              #   in env (e.g. MiniMax-M3, GLM-*).
#                                              #   opencode (EXPLICIT only): OpenCode CLI
#                                              #   `opencode run` headless; --model is a
#                                              #   provider/model id from `opencode models`
#                                              #   (e.g. opencode-go/muse-spark-1.3-contributor).
#                                              #   kimi: shared Unix-socket broker; pace eligible.
#                                              #   Default kimi-code/kimi-for-coding; configurable
#                                              #   model grammar. No model-name auto inference.
#                                              #   --kimi-bin selects the local CLI fixture seam.
#                                              #   pi (EXPLICIT only): pi coding agent over RPC
#                                              #   (duplex supervisor scripts/lib/pi-rpc-run.js;
#                                              #   provider default minimax via PI_RPC_PROVIDER).
#                                              #   cursor: broker when present, otherwise local cursor-agent.
#                                              #   Default composer-2.5. The broker arm takes composer
#                                              #   models and grok-4.7-low/medium/high; the local
#                                              #   cursor-agent arm also accepts the full ids from
#                                              #   scripts/lib/cursor-model.sh.
#                                              #   Pace may select it; the model-name guard remains.
#       [--pace-role <role>]                   # override the default implementer quota-selection role.
#                                              #   No named runner/model: pace-select chooses by quota
#                                              #   among four cheap seats only (grok-4.7/low,
#                                              #   gpt-6.1-terra/low, gemini-helium-low/low,
#                                              #   opencode-go/beam-free/default). Records engine_choice
#                                              #   + pace_choice; pace_unknown retains the existing default.
#                                              #   Named seats win and warn at the ceiling. An explicit
#                                              #   --model/--effort always wins.
#       [--effort xhigh]                       # reasoning effort (low|medium|high|xhigh|max; unpinned codex/grok/agy→low, opencode→none)
#       [--endpoint <name>]                    # cc-shim only (also --endpoint=<name>; last one
#                                              #   wins; @none clears; empty is refused): resolve
#                                              #   creds via resolve-endpoint.sh
#                                              #   (AUTOPILOT_ENDPOINT_<NAME>_*) into
#                                              #   ANTHROPIC_BASE_URL/AUTH_TOKEN; raw env still
#                                              #   used when omitted (byte-identical)
#       [--allow-cloud-fallback]               # opt-in to one-shot cloud fallback when --endpoint
#                                              #   pre-probe is unreachable/busy (also
#                                              #   AUTOPILOT_ALLOW_CLOUD_FALLBACK=1). Default off:
#                                              #   unavailable endpoints fail closed (exit 1,
#                                              #   engine_unavailable) without switching to cloud.
#       LOCAL-BUSY FALLBACK (Fleet 01MAEC9WN3): the unpinned implementer takes the local
#                                              #   seat (published list, then in-code endpoints). When
#                                              #   every local candidate fails or is full (no_free_slot
#                                              #   / draining) the run switches once off the local seat to
#                                              #   the published model-pool role_pools.implementer.cloud
#                                              #   list in its published order (the built-in list when the
#                                              #   list is unreadable; the source is printed). Every listed
#                                              #   candidate runs the same executable/endpoint, CN-gate,
#                                              #   data-class and fresh quota-record checks; any refusal
#                                              #   records the reason and moves to the next candidate.
#                                              #   Local candidates are never retried. Each handover is
#                                              #   recorded in the manifest/result JSON fell_back and on
#                                              #   stderr with the skipped candidates and reasons. No
#                                              #   local-slot queue exists, so there is no wait. When no
#                                              #   candidate can be used: engine_unavailable, exit 1.
#       [--fleet-readonly]                    # expose only read-only fleet commands through a host broker
#                                             #   (bwrap only). Also the pair-flag for --sandbox read-only: a
#                                             #   read-only readback that must not write.
#       [--sandbox off|bwrap|read-only]        # off: no sandbox. bwrap: cc-shim, or opencode (sealed
#                                              #   key proxy; any other runner is refused). read-only: --runner codex only, and only together
#                                              #   with --fleet-readonly (any other runner, or read-only without
#                                              #   --fleet-readonly, is refused). read-only replaces the worker's
#                                              #   write bypass with the codex CLI's own policy: the rail
#                                              #   feature-detects `--sandbox <MODE>` in `codex exec --help` and
#                                              #   puts `--sandbox read-only` on the argv instead of
#                                              #   --dangerously-bypass-approvals-and-sandbox (every other
#                                              #   SANDBOX keeps that flag). The ticket read captures STDOUT
#                                              #   ONLY, so a fleet stderr warning can never become ticket
#                                              #   text; a non-zero exit stays precondition_failed. The rail also
#                                              #   PREFETCHES the ticket outside the worker for BOTH read-only
#                                              #   seats — a codex seat has no broker socket, and a cc-shim hand
#                                              #   (explicit --runner cc-shim or --runner local, under --sandbox
#                                              #   bwrap) gets the same head-of-prompt copy so the worker never
#                                              #   spends a turn calling fleet — (fleet task show <id>, plus
#                                              #   fleet task done-when <id> show when that subcommand exists)
#                                              #   and puts it at the head of the prompt under
#                                              #   `## 原單內容（派工端預先取得，唯讀）`; a ticket that cannot be
#                                              #   read is precondition_failed (exit 2) with a "; hint:" line,
#                                              #   never a dispatch. No config, credential or transcript file is
#                                              #   read for it.
#                                              #   bwrap: the worker runs inside bubblewrap with `/` read-only, so a write outside
#                                              #   the worker's own directories fails BEFORE it lands (EROFS) instead of
#                                              #   being found afterwards by the main-checkout fingerprint (which still
#                                              #   runs, second layer). Writable, and nothing else: (1) the worktree,
#                                              #   (2) this dispatch's own scratch dir (TMPDIR, the throwaway
#                                              #   CLAUDE_CONFIG_DIR, the result envelope; made and removed per run),
#                                              #   (3) /dev and /proc as bwrap's minimal device/proc mounts. The real
#                                              #   ~/.claude and ~/.claude.json are masked, never writable. Network as
#                                              #   before. Fails closed: no bwrap, bwrap cannot start, or the worktree
#                                              #   sits inside any repo's working tree => precondition_failed, never a
#                                              #   silent run without the sandbox. Result JSON + manifest carry
#                                              #   `sandbox: {mode, writable, denied_writes}`. Default off.
#                                              #   A local implementer seat (scripts/lib/local-sandbox-endpoints.json,
#                                              #   today qwen_local) on cc-shim — and on --runner auto, which
#                                              #   re-resolves to cc-shim when that endpoint is listed — is refused
#                                              #   at runner resolution, BEFORE resolve-endpoint and before any
#                                              #   model call, unless this flag is bwrap
#                                              #   (boundary_code local_implementer_sandbox_required, PM 01M748P8G8).
#                                              #   Read-only rails are not this script. No unsandboxed fallback.
#                                              #   The worktree's `.git` gitfile is bound read-only; the rail also
#                                              #   checks it is unchanged before any git against the worktree
#                                              #   (else boundary_rejected, worktree_gitfile_tampered), sandbox or not; any nested `.git` below the
#                                              #   worktree root is refused too (worktree_nested_repo), except under the `.scratch/` engine-scratch
#                                              #   dir, which the rail removes before the scan; the rail's git runs with fsmonitor and hooksPath off.
#                                              #   references/hetero-dispatch.md § Write sandbox.
#       [--worktree-parent <abs dir>]          # place the new worktree under this directory instead of
#                                              #   <main checkout>/.claude/worktrees (required with --sandbox bwrap
#                                              #   unless --reuse-worktree, except --runner local, which fills this
#                                              #   with a 0700 per-user dir outside the repo when the flag is omitted)
#       [--repo-root <dir>]                    # main repo to fetch the committed candidate branch back into
#                                              #   (non-force git fetch <clone> refs/heads/<branch>:refs/heads/<branch>;
#                                              #   never touches HEAD, working tree, checked-out branch, or remotes;
#                                              #   omitted or equal to clone => skipped, repo_root_branch: null).
#                                              #   The offload path honors the same contract: the readback fetches
#                                              #   origin INTO --repo-root and syncs the verified candidate branch
#                                              #   there (MUST-FIX offload-repo-root).
#       [env AUTOPILOT_CLONE_POOL_CONFIG <file>]  # clone-pool config (pools[name] with root/source/trunk/size).
#                                              #   When set together with AUTOPILOT_CLONE_POOL_NAME, every dispatch
#                                              #   first borrows a fixed clone via `clone-pool.js acquire`; if all
#                                              #   clones are busy, clone-pool automatically creates an overflow clone.
#                                              #   The inner run gets --repo-root $CLONE appended when omitted.
#                                              #   A missing/unreadable/invalid config or pool warns on stderr and
#                                              #   falls back to the normal dispatch (fail-open).
#       [env AUTOPILOT_CLONE_POOL_NAME <pool>]   # pool name in AUTOPILOT_CLONE_POOL_CONFIG.
#       [env AUTOPILOT_CLONE_POOL_OFF=1]         # disable the clone-pool borrow above (no re-exec).
#       [--context-window off|warn|block]      # pre-dispatch context-window gate (default:
#                                              #   block; also AUTOPILOT_CONTEXT_WINDOW_GATE).
#                                              #   Over budget ⇒ fail closed BEFORE the runner
#                                              #   spawns and before the worktree exists.
#                                              #   See references/hetero-dispatch.md
#                                              #   § Context-window gate.
#       [--skill-mode off|prompt|native|auto]  # skill transport mode (default: off)
#       [--skill <name>]                       # repeatable skill name (0+)
#       [--approved-sha <sha>]                 # require base to resolve to this commit
#       [--base develop]                       # default; a repo without develop falls back to its
#                                              #   own default branch (origin/HEAD, then main, then master)
#       [--timeout 9m]                         # wall deadline (default 9m). It kills the worker
#                                              #   unless --idle-timeout was also passed and progress
#                                              #   (output bytes or process-tree CPU) is still inside
#                                              #   that idle window — then one "extend:" line per idle
#                                              #   window and the run continues until idle or --hard-timeout.
#                                              #   Local runner with NO limit flags: the wall becomes
#                                              #   the local hard cap and progress extends past it
#                                              #   (see --idle-timeout / --hard-timeout below).
#       [--idle-timeout 5m]                    # no output-byte or process-tree CPU growth for
#                                              #   this long kills the worker group (default 5m;
#                                              #   local runner with no limit flags: 5m). Broker
#                                              #   runs (cursor/kimi via broker) ignore it: the
#                                              #   client sees no output until the broker replies,
#                                              #   so only --timeout + 60s grace (or a shorter
#                                              #   --hard-timeout) ends the run.
#                                              #   AUTOPILOT_HETERO_SAMPLE_S is the sample period
#                                              #   (default 15; tests set it lower).
#       [--hard-timeout 4h]                    # wall cap even while progress continues
#                                              #   (default 4h, or AUTOPILOT_HETERO_HARD_TIMEOUT;
#                                              #   local runner with no limit flags: 40m).
#       [--publish-branch <remote>]             # after status=committed and BEFORE the closeout
#                                              #   terminal line, non-force push the committed
#                                              #   candidate branch to <remote>. A same-name remote
#                                              #   branch that diverged, or a failed push, is a
#                                              #   refused receipt — committed is never reported
#                                              #   when the push did not land (plan
#                                              #   2026-12-20-ctl-dispatch-offload.md P2).
#       [--gate-rules <file>]                  # claude-native / cc-shim only (any other runner is refused):
#                                              #   per-turn gate for THIS hand. Mints a fresh session id, arms
#                                              #   scripts/per-turn-gate-arm.js (gate-verify --check first; nothing
#                                              #   is written for a bad list) and starts claude with a per-run
#                                              #   --settings file whose Stop hook is hooks/per-turn-gate.js. The gate
#                                              #   file and the settings file are removed when the worker ends
#                                              #   (success, failure, timeout) and by the exit/abort traps. Off unless given.
#       [--role-kit <dir>]                     # claude-native / cc-shim (including local; any other runner is
#                                              #   refused): the child
#                                              #   gets <dir>/role.md as --system-prompt, <dir>/plugin as
#                                              #   --plugin-dir (when present) and the one-line <dir>/tools
#                                              #   allowlist as --tools. Validated before anything is created
#                                              #   (references/hetero-dispatch.md "Role kit"). Off unless given.
#       [--commit-quiet-secs 120]              # implement stage: stop the runner once the branch has
#                                              #   advanced past base, the worktree is clean and the log
#                                              #   has not grown and the agent has no child process for N s (0 disables); ledger note
#                                              #   ended_after_commit_quiet, status committed
#       [--needs <a,b>]                        # capabilities this hand requires. Union
#                                              #   with a brief "Needs:" line. Adds only;
#                                              #   -name, none, or covering a brief need
#                                              #   is refused (exit 6, capability_refused)
#                                              #   before the worktree exists.
#       [--prefetch-ref <ref>]                 # repeatable. Fetch <ref> from origin into
#                                              #   the main repo before the worktree.
#                                              #   A fetch failure exits 6 and does not dispatch.
#       [--agy-bin agy]                        # alternate binary (test seam)
#       [--grok-bin grok]                      # alternate binary (test seam)
#       [--codex-bin codex]                    # alternate/pinned codex (test seam; avoids a
#                                              #   stale codex earlier in PATH lacking the flag)
#       [--pi-bin pi]                          # alternate/pinned pi executable (test seam)
#       [--cursor-bin cursor-agent]            # retained legacy option; refused by the broker
#       [--opencode-bin opencode]              # alternate/pinned OpenCode CLI (test seam)
#       [--kimi-bin kimi]                      # explicit local Kimi CLI fixture seam; default broker
#       [--qoder-bin qoderclicn]               # alternate/pinned Qoder CLI CN (test seam)
#       [--qoder-config-dir <dir>]             # passed as --config-dir only when set
#       [--agy-edit-only]                      # agy only: forbid shell and git in the worker turn
#                                              #   (edit files only; the wrapper commits). Default
#                                              #   off since 2026-12-09: agy runs a short
#                                              #   foreground test and its own local git commit
#                                              #   reliably (4/4, PM 01M9BER2FK). Use it when the
#                                              #   task would start a long-running or background
#                                              #   command (a full suite, a server, a watcher).
#                                              #   Also AUTOPILOT_AGY_EDIT_ONLY=1.
#       [--no-campaign]                        # ordinary backlog work outside any campaign.
#                                              #   Under Mission enforce this admits the dispatch
#                                              #   and records campaign_scope=none_declared plus
#                                              #   the enforcement_mode seen. Refused together
#                                              #   with any --campaign-* flag, and refused while
#                                              #   an active l5/l6 session marker says a campaign
#                                              #   is in scope for this repo (PM 01M794CK).
#       [--campaign-contract <path>]            # sealed ICC boundary, prepended to prompt
#       [--campaign-contract-sha256 <digest>]    # intake-bound digest for private snapshot
#       [--campaign-seal <path>]                # intake-validated seal, rechecked at leaf admission
#       [--base-preflight]                      # run the resolved acceptance
#                                               #   commands at the base before
#                                               #   dispatching (base_preflight);
#                                               #   a red base refuses as an
#                                               #   environment failure. Under
#                                               #   --strict-contract the
#                                               #   preflight is explicitly
#                                               #   skipped (skipped_strict_contract).
#       [--strict-contract]                     # required together with --contract-file
#                                               #   Does not run base preflight
#                                               #   (strict contract has its own
#                                               #   acceptance checks).
#       [--contract-file <path>]                # required together with --strict-contract
#       [--write-scope <comma-separated paths>] # the worker may create or modify ONLY these
#                                               #   paths. When absent, the scope is derived
#                                               #   from the --prompt-file brief's
#                                               #   "SCOPE: You may create or modify ONLY these
#                                               #   paths: ..." line or a bare "Scope: a, b"
#                                               #   line (scripts/lib/write-scope.js).
#                                               #   Neither given: the run is NOT blocked —
#                                               #   it just logs scope=absent.
#                                               #   A change outside the scope refuses the
#                                               #   round: status scope_violation, worktree
#                                               #   kept (fail closed). Both commit paths are
#                                               #   checked over the round's base..HEAD diff:
#                                               #   the wrapper's staged delta before its
#                                               #   capture commit, and the implementer's own
#                                               #   committed range in classify_outcome.
#       [--conformance-intent <path>]           # REQUIRED when the contract carries
#                                               #   frozen_four_tuple: the round's declared
#                                               #   intent, gated pre-spawn by
#                                               #   check-blueprint-conformance.js preflight
#       [--verify-cmd <shell command>]         # repeatable. Re-run this command at the
#                                               #   committed tip (bash -c). First source
#                                               #   that yields a command wins; see
#                                               #   "Tip verification" below.
#       [--verify-timeout <seconds>]           # per-command tip-verify timeout (positive
#                                               #   integer; default 1800). GNU timeout's
#                                               #   exit 124 is recorded as timeout.
#       [--no-verify-tip]                      # skip tip verification. Result JSON is
#                                               #   "tip_verify": "skipped_by_flag".
#                                               #   Exam/eval dispatches that carry
#                                               #   their own scoring only; other
#                                               #   dispatches must not add it.
#                                               #   Refused together with --verify-cmd.
#                                               #   Ignored under --strict-contract
#                                               #   (that path does not emit tip_verify).
#       [--no-verify-reason <text>]            # advised with --no-verify-tip: why the
#                                               #   tip is not re-verified (exam/eval
#                                               #   dispatches that score their own
#                                               #   output). Recorded as
#                                               #   "tip_verify_reason" in the result
#                                               #   JSON and the manifest. Omitting it
#                                               #   does not refuse: the run goes on
#                                               #   and records "not_given". A blank
#                                               #   reason refuses (exit 2) before the
#                                               #   worktree is built; giving it
#                                               #   without --no-verify-tip also
#                                               #   refuses.
#       [--gate-host <ns/courier/member>]      # build-host seat that runs tip-verify /
#                                               #   suite gates when this host is ctl.
#                                               #   Wins over FLEET_TRAIN_BUILD_HOST /
#                                               #   dispatch.train_build_host. Ctl never
#                                               #   runs those gates locally; missing host
#                                               #   refuses. No flag re-enables local gates
#                                               #   on ctl.
#       [env AUTOPILOT_TIP_VERIFY_REQUIRE=1]   # when no source yields a command,
#                                               #   refuse before the worker starts
#                                               #   (the die_precondition text below).
#                                               #   Unset: a non-empty grace list
#                                               #   (scripts/lib/tip-verify-grace.json)
#                                               #   is "tip_verify": "no_source";
#                                               #   an empty list refuses the same way.
#       [env AUTOPILOT_TIP_VERIFY_GRACE_FILE]  # test-only path of that grace list.
#                                               #   Unset reads the file next to
#                                               #   this script. Not a user knob.
#       [--keep-worktree]                      # keep worktree even on success
#       [--sibling-ref-prefix refs/heads/x/]   # repeatable: a ref namespace the CALLER owns
#                                              #   (e.g. refs/heads/hands/kr1/). Must start with
#                                              #   refs/heads/ and end with /; refs/heads/ alone
#                                              #   is refused. The round fingerprint (fleet
#                                              #   01M788GD) already ignores every other
#                                              #   refs/heads/*, so two dispatch-hetero runs no
#                                              #   longer reject each other for each other's
#                                              #   branches. The flag still drops that namespace
#                                              #   from whatever is measured (the checkout's
#                                              #   branch, --base, and — for a caller that leaves
#                                              #   the scope unset — every ref).
#       [--sibling-path-prefix <dir>/]         # repeatable: a checkout-relative directory the
#                                              #   CALLER writes its own rail I/O into (hand
#                                              #   stderr/result under the checkout, 308-8f).
#                                              #   Pruned from the fingerprint's stat walk only;
#                                              #   refs/diffs/config/hooks/index there still
#                                              #   count. The directory must exist BEFORE the
#                                              #   round (creating it touches the root mtime).
#                                              #   Rail I/O should live OUTSIDE the checkout —
#                                              #   this is the declared exception.
#       [env AUTOPILOT_DISPATCH_SIBLING_REF_PREFIX / _PATH_PREFIX]  # colon-separated defaults
#                                              #   for the two flags above, ADDED to whatever the
#                                              #   CLI gave (never replacing it); a parent rail can
#                                              #   set these in a hand's environment instead of
#                                              #   the hand's own prompt having to pass the flag
#                                              #   (308 BACKLOG #46 — dispatch-foreman.sh sets
#                                              #   AUTOPILOT_DISPATCH_SIBLING_REF_PREFIX to its
#                                              #   own hands/<run>/ namespace for every hand).
#       [--retain-owner <id> --retain-reason <text> --retain-until <epoch>]
#       [--reuse-worktree <absolute-path>]      # campaign repair: reuse an exact retained
#       [--resume-on-timeout]                   # depth0-H (c): a timeout that left a clean
#                                                # candidate commit re-dispatches ONCE on the
#                                                # same branch from candidate_ref (worktree
#                                                # HEAD); the final result carries
#                                                # resumed_from_run + resume_count. A second
#                                                # timeout is terminal (cap: one resume).
#       [--reuse-branch]                        # re-dispatch onto a branch the branch owner
#                                                # already created (ticket-run's round-2 ladder
#                                                # and timeout re-dispatch; env
#                                                # AUTOPILOT_HETERO_REUSE_BRANCH=1 also enables
#                                                # it). The rail attaches a worktree to the
#                                                # existing branch WITHOUT re-creating it, and
#                                                # the per-attempt base becomes the branch tip the
#                                                # previous attempt left, so the wrapper-commit
#                                                # detection, shortstat and tip_verify judge only
#                                                # THIS attempt's commits. The content gates
#                                                # (check-hands-commit, secret scan, disjointness
#                                                # postcheck, target pre-commit) keep scanning
#                                                # from the caller's --base, so an inherited
#                                                # commit never escapes them.
#                                                # The pre-existing tip is never deleted.
#                                                # When another worktree holds the branch
#                                                # checked out, the rail NEVER touches that
#                                                # checkout: it continues on a NEW branch
#                                                # `<BRANCH>-c<nonce>` (the nonce is mktemp's
#                                                # per-call random suffix — a deterministic
#                                                # -c1/-c2 scan would let two parallel
#                                                # re-dispatches race the same name),
#                                                # created at the branch's current tip, and
#                                                # prints one stderr line naming the holder,
#                                                # the new branch and the merge-back command.
#       [--scratch]                             # restricted operators work in a fresh private directory;
#                                                # captured edits are committed through the disposable worktree
#       [--exam]                                # (cwd must be an engine-qualify exam repo) synthetic qualification exam only: the CN gate still runs in full on the
#                                                # brief (tier, scan, template, shingle) but from a fresh empty non-git
#                                                # directory, because the worker sits in a synthetic exam repo; requires
#                                                # --source-repo to be a placeholder source (else restricted_operator_exam_real_source)
#       [--expected-worktree-instance <sha256>] # required identity fence for retained reuse
#       [--resume-session <uuid>]               # Grok repair: resume the exact prior session
#   (`--gc`, `--reap-unmarked`, `--yes` and the `stale_reaper_age_days` setting were removed at 3.0.0;
#    the automatic residue time-points are list-only (`scripts/repo-residue-sweep.js reap --auto --dry-run` via scripts/residue-list-only.js).)
#   ⏳ TIMEOUT: the implementer run can take MANY minutes. Under Claude Code's Bash tool,
#   pass a generous `timeout` — the 120s tool default SIGTERMs long runs (exit 143). Persist
#   once with BASH_DEFAULT_TIMEOUT_MS (and BASH_MAX_TIMEOUT_MS) in ~/.claude/settings.json `env`.
#
# OUTPUT: one JSON object on stdout (agent stdout goes to a log file, never
# stdout — keeps the JSON parseable):
#   { "status": "committed" | "no_op" | "question_suspected" | "dirty"
#               | "failure" | "precondition_failed" | "verify_failed" | "verify_timeout" | "no_matching_test" | "verify_env_error" | "verify_inconclusive" | "capability_refused" | "secret_in_diff" | "scope_violation",
#     "runner": "codex"|"agy"|"grok"|"cc-shim"|"local"|"pi"|"cursor"|"opencode"|"kimi"|"claude-native"|"qoderclicn", "model": "...",   # engine provenance (model = --model)
#     "resolved_runner": "cc-shim", "endpoint": "<the endpoint whose models/aliases list --model (the routing-table implementer endpoint when none), or the listed --endpoint>",   # only when --runner local
#     "gateway_token": "lane-file"|"endpoint"|"no_token",   # only when --runner local; which auth source won (no_token = registry no_token endpoint, no bearer), never the secret
#     "containment": "...", "contained": true|false,  # teardown-hygiene provenance
#     "branch": "...", "base": "...", "commit": "...|null",
#     "files_changed": N, "insertions": N, "deletions": N,
#     "worktree": "...|null", "agent_log": "..." , "error": "...|null",
#     "timed_out": true|false, "timeout_enforced": true|false,
#     "timeout_kind": "idle"|"hard"            # only when this rail killed the worker
#     "candidate_ref": "<sha>|null"            # worktree HEAD when it moved past base, on a kill
#     "killed_at": {"elapsed_s": N, "last_progress_s_ago": N, "signal": "idle"|"hard"}
#     "timeout_source": "caller"|"contract_wall"|"caller_within_wall"
#       (when present; caller = no-contract --timeout, caller_within_wall = within
#        a Mission contract wall, contract_wall = contract-supplied). The run
#        manifest additionally uses default for an unenforced run.
#     "idle_timeout_seconds": N, "idle_timeout_source": "flag"|"default_local"|"env"|"default"|"broker_disabled",
#     "hard_timeout_seconds": N, "hard_timeout_source": "flag"|"default_local"|"env"|"default"|"broker"
#       (the limits actually adopted; default_local = the local runner's progress-based
#        defaults. One stderr line records the same three: "watch limits: idle=… hard=… wall=…".)
#     "skill_mode_effective": "...", "skills_injected": [...],
#     "orphan_worktree": "...|null",           # non-null iff remove failed and dir remains
#     "repo_root_branch": "<branch>|null",     # on status=committed: branch fetched back to --repo-root, else null
#     "repo_root_branch_error": "..." }        # only when fetching back to --repo-root failed (e.g. non-fast-forward)
#     "no_op_kind": "already_equivalent"|"refused"|"unclassified"   # only when status=no_op
#
# OUTCOME states (the no-commit case is split by HOW the worker ended so a legit
# no-op task is not confused with a stalled/paused one — see
# references/hetero-dispatch.md § "Outcome states"):
#   committed          — new commit + clean tree + agent exit 0 → success.
#   dirty              — new commit but tree left uncommitted-dirty → failure.
#   no_op              — exit 0, no new commit → agent legitimately judged
#                        nothing was needed; NOT a failure of the dispatch.
#                        error_category agent_declined + agent_last_message
#                        (<= 500 chars); log text is not classified.
#                        The JSON also carries no_op_kind (only on no_op):
#                        already_equivalent (sealed zero-diff receipt, or the
#                        worker marked NO_OP: already_equivalent in its evidence
#                        notes / last message), refused (the worker marked
#                        NO_OP: refused — it declined or judged the task wrong),
#                        unclassified (neither marker found).
#   question_suspected — timeout or non-zero exit, no new commit → worker likely
#                        paused on a clarifying question (auto-approve does NOT
#                        silence the model's own question — see
#                        references/blind-dispatch.md § "Clarifying questions
#                        survive auto-approve") or otherwise stalled.
#   CLI-agnostic: reuses the git read + the already-captured AGENT_EXIT, adds
#   ZERO stream parsing.
#
# EXIT: 0 = committed (new commit + clean tree + agent exit 0; the worktree is KEPT until
#           the merge (post-merge hook / repo-residue-sweep) or the lane's own end
#           (lane-pipe/after-run.sh, closeout --phase lane-end) removes it; the result
#           JSON carries "kept": true, "path": <worktree>; no_op / no-commit outcomes
#           still remove it at closeout. Fleet 01MA5P31X7ZBGZS5WVABSE8FGR), or
#           verify_timeout (same commit, clean tree and agent exit 0, but a
#           tip-verify command timed out: the work landed and the check was cut
#           short, so the run is not a failure. Commit and worktree are KEPT),
#           or one of no_matching_test / verify_env_error / verify_inconclusive
#           (same commit, clean tree and agent exit 0, and every red tip-verify
#           command proves nothing about the commit — no test maps to the
#           change, the environment never ran the test, or the base is red the
#           same way. Same shape as verify_timeout: exit 0, commit and worktree
#           KEPT, "unverified": {kind, line} rides the result JSON.)
#       1 = ran but did not yield a reviewable clean commit — one of: failure,
#           dirty, no_op, question_suspected, secret_in_diff, scope_violation (worktree KEPT for inspection — clean up
#           with `git worktree remove`)
#           A kept worktree's marker carries `retention_reason=<token>` and
#           `retention_expires_at=<now + residue.lease_hours (default 72 h)>` (also on boundary_rejected,
#           main_checkout_mutated and the detach-forced keep); an explicit --keep-worktree lease keeps its own
#           expiry. repo-residue-sweep.js reap --auto reads these.
#       2 = precondition failure (nothing was created)
#       6 = capability refusal (nothing was created)
#       75 = lane_busy: the ticket/digest lock is held by another live dispatch
#           (temporary, retryable later; nothing was created). Same 75 as the
#           bench-window / rc-alarm "temporarily unavailable" exits — callers
#           must judge lane_busy by the result JSON status, never by rc alone.
#       3 = verify_failed (a commit exists and the tree was clean and the agent
#           exited 0, but a tip-verify command exited non-zero, or moved HEAD or
#           refs/heads/<branch> off the committed sha).
#           Distinct from 0. The commit stays on the branch for inspection and
#           the worktree is kept. Not a success. A command that TIMED OUT is not
#           this: it is verify_timeout, exit 0. A red that proves nothing about
#           the commit (every red command classified by lib/tip-verify-verdict.js)
#           is one of no_matching_test / verify_env_error / verify_inconclusive,
#           exit 0.
#
# Tip verification (default on; --strict-contract does not use this path and
# does not emit tip_verify):
# After the rail commits the worker's edits, and only on the path that would
# otherwise be status committed, each command is re-run at that commit. The
# worker's own "green" is not evidence (ADR-0001).
#
# Command source, first that yields at least one command:
#   1. every --verify-cmd <shell command>, in flag order (source "flag");
#   2. the brief (--prompt-file) ## Acceptance section (source "brief");
#   3. the consuming checkout's .claude/quality-gate-config.md:
#      ## Tip Verify Command when that section yields a command, else
#      ## Test Command (source "repo_config"), via
#      scripts/lib/tip-verify-repo-default.js. ## Tip Verify Command is the
#      narrower affected-range command; ## Test Command is the full suite. A
#      section that parses to no command never masks the other one.
#   4. none. AUTOPILOT_TIP_VERIFY_REQUIRE=1 refuses before the worker starts
#      (die_precondition, naming --verify-cmd, ## Acceptance, and ## Test Command).
#      Otherwise, if scripts/lib/tip-verify-grace.json has a non-empty repos
#      list, one stderr line is printed before the worker starts:
#      dispatch-hetero: tip verify: <repo> has no default test command; add a fenced bash block under ## Test Command in .claude/quality-gate-config.md (or a fenced block under ## Acceptance in the brief); the tip is not re-verified
#      <repo> is the basename of `git remote get-url origin` minus a trailing
#      .git, else the toplevel directory basename. TIP_VERIFY_SKIP is set and
#      the result is tip_verify:"no_source" (no commands run). An empty grace
#      list refuses with the same die_precondition text.
#      AUTOPILOT_TIP_VERIFY_GRACE_FILE is a test-only path override of the grace
#      list (unset reads the file next to this script; not a user knob).
#      --no-verify-tip opts out and records tip_verify:"skipped_by_flag"
#      (no commands run). Exam/eval dispatches that carry their own scoring
#      only; other dispatches must not add it. --no-verify-tip advises
#      --no-verify-reason <text> naming why the tip is not re-verified; the
#      reason is recorded as "tip_verify_reason" next to tip_verify in the
#      result JSON and the manifest. Omitting it passes and records
#      "not_given"; a blank reason still refuses (exit 2).
#      Host-level default: env AUTOPILOT_DISPATCH_TIP_VERIFY or config
#      dispatch.tip_verify=skip (nested under "dispatch" in
#      ${AUTOPILOT_CONFIG_FILE:-$HOME/.autopilot/config.json}; env wins) skips
#      tip verification when no --verify-cmd is given, records
#      tip_verify:"skipped_by_host" and prints one stderr line. An explicit
#      --verify-cmd still runs. Any other value behaves as unset.
#
# Acceptance extraction (deterministic; the original brief, before skill-pack):
#   put acceptance commands in a fenced block under ## Acceptance.
#   The section is the lines after a line matching ^## Acceptance[[:space:]]*$
#   until the next line matching ^##[[:space:]] or EOF. A longer heading
#   (## Acceptance criteria) does not open the section.
#   Only lines inside a fenced code block directly under that heading are
#   commands. The opener is a trimmed line ``` or ```bash or ```sh; any other
#   ``` line toggles a non-command fence. Inline code in prose is ignored.
#   A fenced line containing a <word> placeholder (<[A-Za-z_][A-Za-z0-9_-]*>)
#   fails extraction with a precondition error naming that line, before the
#   worker starts. Other fenced lines are kept when, after trim, they are
#   non-empty, do not start with #, and the first whitespace-separated token
#   is executable-looking: it starts with ./ or ../ or /, OR it matches
#   ^[A-Za-z][A-Za-z0-9_+-]*$ (no dot, so tip_verify.status is not a command;
#   true, false, sleep, bash, cargo, npm, node, make, pytest, go, env,
#   timeout match). Kept text is the trimmed line, in document order.
#   ## Test Command: lines after ^## Test Command[[:space:]]*$ until the next
#   ^##[[:space:]] or EOF. Read by scripts/lib/tip-verify-repo-default.js.
#   A command counts only inside a fenced code block
#   (a line whose trim starts with ``` opens or closes it; ```bash and ```sh
#   count, other languages do not) or when the whole trimmed line is one
#   inline span `...`. It must pass the same executable-looking check and
#   contain no <word> placeholder (a <[A-Za-z_][A-Za-z0-9_-]*> token). Anything
#   else is not a repo_config source. Prose and a numbered step with an inline
#   span are not commands. A placeholder here is skipped, not a precondition.
#
# Run: `timeout <secs> bash -c <cmd>` in the dispatch worktree, stdin from
# /dev/null, environment without AUTOPILOT_SESSION_ID. --verify-timeout is a
# positive integer (default 1800). GNU timeout exit 124, or a spawn error
# ETIMEDOUT, is tip_verify status "timeout" (a command that itself exits 124
# is also recorded as timeout). Any other non-zero rc is "fail" unless
# baseline comparison accepts it. A spawn
# error other than ETIMEDOUT or ENOENT is "fail" and is decided before the
# exit status; that error's code is included in the command tail. stdout and
# stderr are kept up to 64 MiB (maxBuffer). All commands
# are recorded. If any command times out, tip_verify.status is "timeout"; else
# if any rc is non-zero and was not baseline-accepted, "fail"; else "pass".
# Every command also sees the affected range of this dispatch, so a repo can
# scope its own command instead of running the whole suite at every tip:
#   AUTOPILOT_TIP_VERIFY_BASE         this path's diff base sha (DIFF_BASE_SHA)
#   AUTOPILOT_TIP_VERIFY_HEAD         the committed tip sha (HEAD_SHA)
#   AUTOPILOT_TIP_VERIFY_CHANGED_FILE path of a temp file, one changed path per
#                                     line for `git diff --name-only <base>..<head>`
#                                     (empty file when the diff cannot be read).
# None of the three is a gate: a command that ignores them runs what it always
# ran. They are exported only for the tip-verify commands.
# A missing `timeout` binary is
# fail with rc 127. After each command, `git -C <worktree> rev-parse HEAD` and
# `git -C <worktree> rev-parse --verify refs/heads/<branch>` must both still
# equal the committed sha. If either differs, that command is "fail" (rc 1
# when the command itself exited 0) and its tail names the command, the
# expected sha, and both observed shas. A moved tip is not baseline-compared.
# Untracked or modified files left by the command are not a failure.
# Baseline comparison: a normal non-zero exit (not timeout, spawn error,
# signal, or a moved tip) is re-run with the same env and timeout in a
# temporary detached worktree of DIFF_BASE_SHA, created under mktemp and
# always removed with `git worktree remove --force`. Failing-case ids come
# from the full ANSI-stripped stdout+stderr. Shapes, with durations
# stripped: `not ok N - name` or `not ok N name` (drop N; also drop a TAP directive
# `# TODO`, `# SKIP`, or `# time=`); `FAIL: name`;
# `FAIL [suite] message`; `--- FAIL: Name (0.01s)`; `test x ... FAILED`;
# `FAILED path::name - msg`; a line starting with ✖ ✗ × ✘ or ❌. Summary
# lines are not ids (`N passed, M failed`, `test result: FAILED`,
# `FAILED (failures=N)`), including a summary after a `FAIL [suite] `
# prefix. Accepted only when the tip id set is non-empty,
# the base run exited normally with the same rc, no id occurs more
# times on the tip than on the base, every crash signature on the tip is
# covered by the base, and summary lines are not fewer on the tip with a
# total failed count that is not higher. Crash signatures are ANSI-stripped
# stdout+stderr lines matching Segmentation fault, core dumped,
# Bus error, Illegal instruction, Floating point exception,
# Traceback (most recent call last), panic:, panicked at, a JS `Error: `
# or `Uncaught ` line, bash `: line N:` (command not found, syntax error,
# or unbound variable), syntax error, Aborted, Killed, or out of memory.
# Each signature drops volatile numbers (line, pid, address, duration) and absolute temp or worktree paths; a line
# already parsed as a failing-case id is not a signature. Summary lines are
# `N passed, M failed`, including after `FAIL [suite] `, or
# `PASS [suite] N assertions` (zero failed). A changed pass
# count alone stays accepted. The baseline object adds "unnamed": short
# reason strings, empty when none. Otherwise, including no parsable ids
# or any error creating or running the base, the command stays a failure.
# An accepted command counts as passed for tip_verify status and keeps its
# real rc and tail. Each compared command records
# "baseline": {base, base_rc, tip_reds, base_reds, new_reds, accepted, unnamed, note?}.
# Accepted baselines include note `基線原本 N 紅`, counting base_reds.
# When the base worktree cannot be created, or the base run does not exit
# normally, baseline is still recorded with base_rc null, base_reds [],
# new_reds equal to tip_reds, accepted false, and a short error string.
# "Not verified" versus tested: beside tip_verify the result JSON (and the run manifest,
# and dispatch-status) carries "verify_verdict": { "kind": "tested"|"syntax_only"|
# "not_verified", "cause", "count", "text" }, absent on a real failure. cause "not_run"
# (tests were wanted and did not start: nested bwrap refused, isolation failed, missing
# program) is the only one an offload ctl does not accept. It covers a run where only
# SOME tests did not start, even with rc 0 or a baseline-accepted red (the tool says so
# itself, or a refused sandbox beside other tests with no failure and no skip reported);
# the text then adds how many ran. A ctl gate pass carries no
# verdict (the gate host returns only an rc).
# Before any worker starts, one stderr line may say which repo default came along, or
# that the flag/brief/default commands only read or parse text and a test command is
# still wanted. A reminder only: nothing is added, changed or refused.
# Result JSON, when this path runs:
#   "tip_verify": { "status": "pass"|"fail"|"timeout", "commit": "<sha>",
#     "source": "flag"|"brief"|"repo_config",
#     "commands": [ { "cmd", "rc", "duration_s", "tail", "baseline"? } ] }
#   tail is the last 40 lines of stdout followed by stderr (one trailing empty
#   line from a final newline is dropped). duration_s is integer seconds.
#   When no source yields a command and the grace list is non-empty,
#   "tip_verify" is the string "no_source" (not an object). An empty grace
#   list, and AUTOPILOT_TIP_VERIFY_REQUIRE=1, refuse that case instead (exit 2).
#   --no-verify-tip sets the string "skipped_by_flag" (exam/eval dispatches
#   that carry their own scoring only; other dispatches must not add it); the
#   advised --no-verify-reason <text> rides next to it as the string
#   "tip_verify_reason" ("not_given" when the reason is omitted; absent on
#   every run that does not skip); a
#   host setting
#   AUTOPILOT_DISPATCH_TIP_VERIFY / dispatch.tip_verify=skip (with no
#   --verify-cmd) sets "skipped_by_host".
# A non-zero rc that baseline comparison did not accept → dispatch status
# verify_failed, exit 3 — unless scripts/lib/tip-verify-verdict.js classifies every
# red command as proving nothing about the commit (no_matching_test, env_error,
# inconclusive): then the status is that kind with exit 0, like verify_timeout.
# A timeout instead → dispatch status verify_timeout,
# error_category "environment", exit 0: the commit already landed and the tree
# is clean, so a slow verification is the environment's fault, not the work's.
# The commit and the worktree are kept on both paths.
# no_source is neither verify_failed nor verify_timeout.
# The same write_manifest that stamps final_status records compact
# "tip_verify" (the object's status pass|fail|timeout, the string
# no_source|skipped_by_flag, or null when this path never computed one),
# "tip_verify_source" (flag|brief|repo_config, else null), and
# "tip_verify_baseline" (array of {cmd, rc, base_rc, tip_reds, base_reds,
# new_reds, accepted, unnamed, note?, error?} for each compared command,
# or null when nothing was compared). Values come from masked result JSON.
# Source is null for no_source, skipped_by_flag, and when tip verify was
# not computed. Command tails stay in the result JSON.

````
