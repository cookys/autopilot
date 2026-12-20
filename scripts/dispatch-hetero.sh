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
#                                             #   (a second run of the same ticket prints lane_busy and exits 0)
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
#       [--fill-file <file>]                  # wake-brief text carrying the courier [fill] block.
#                                             #   With no --fleet-task, no env task and no
#                                             #   Fleet-Task line in the brief, the oldest listed task nobody claimed
#                                             #   yet becomes the Fleet-Task (scripts/lib/fill-block.js claim).
#       [--pin-reason <text>]                 # 1..200 characters, one line; explain an explicit engine pin
#       [--model <id>]                        # no built-in model. An implementer call with no --runner,
#                                             # and no pace selection or strict-contract pin, uses runner local
#                                             # and, when --model is omitted, the routing table's qualified
#                                             # implementer model (scripts/lib/routing-table.json
#                                             # roles.implementer.model) on the endpoint that lists it.
#                                             # --runner grok with
#                                             # no --model is still grok-4.7 at effort low; --runner codex -> gpt-6.1-terra low,
#                                             # --runner agy -> gemini-4-hydrogen-low low (never carbon),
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
#                                              #   seat name; then autopilot when none of those is set). A lane
#                                              #   that is empty, "." or
#                                              #   "..", or that contains "/" or any character outside
#                                              #   [A-Za-z0-9._-] (including CR or LF) is refused (exit 2).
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
#                                              #   gpt-6.1-terra/low, gemini-4-hydrogen-low/low,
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
#       LOCAL-BUSY MINIMAX FALLBACK (operator 12-09): the unpinned implementer default seat is
#                                              #   local (Qwen4, then 27b). When the local slot probe
#                                              #   at selection time reports the slots full
#                                              #   (no_free_slot) or the local engine unavailable
#                                              #   (draining / endpoint not ready), the dispatch
#                                              #   switches once to the cloud minimax seat — cc-shim +
#                                              #   endpoint minimax + MiniMax-M3, the shed-route's
#                                              #   existing minimax configuration, never kimi. The
#                                              #   result JSON carries fell_back {trigger, error_class,
#                                              #   to_rung, fallback {from,to,reason}} plus an
#                                              #   actual_engine line on stdout; never a silent
#                                              #   switch. A seat failing the shed-style pre-checks
#                                              #   (resolve-endpoint, CN gate, data class) is not
#                                              #   switched to and the refusal is printed on stderr.
#                                              #   Off: AUTOPILOT_LOCAL_BUSY_MINIMAX_FALLBACK=0
#                                              #   restores the pace fall-through.
#       [--fleet-readonly]                    # expose only read-only fleet commands through a host broker
#                                             #   (bwrap only). Also the pair-flag for --sandbox read-only: a
#                                             #   read-only readback that must not write.
#       [--sandbox off|bwrap|read-only]        # off: no sandbox. bwrap: cc-shim only (any other runner is
#                                              #   refused). read-only: --runner codex only, and only together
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
#                                              #   local runner with no limit flags: 5m).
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
#       [--role-kit <dir>]                     # claude-native only (any other runner is refused): the child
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
#       [--cursor-fast]                        # retained legacy option; refused by the broker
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
#       [--strict-contract]                     # required together with --contract-file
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
#                                               #   Refused together with --verify-cmd.
#                                               #   Ignored under --strict-contract
#                                               #   (that path does not emit tip_verify).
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
#    the automatic reaper is `scripts/repo-residue-sweep.js reap --auto --yes`, run by the SessionStart hook.)
#   ⏳ TIMEOUT: the implementer run can take MANY minutes. Under Claude Code's Bash tool,
#   pass a generous `timeout` — the 120s tool default SIGTERMs long runs (exit 143). Persist
#   once with BASH_DEFAULT_TIMEOUT_MS (and BASH_MAX_TIMEOUT_MS) in ~/.claude/settings.json `env`.
#
# OUTPUT: one JSON object on stdout (agent stdout goes to a log file, never
# stdout — keeps the JSON parseable):
#   { "status": "committed" | "no_op" | "question_suspected" | "dirty"
#               | "failure" | "precondition_failed" | "verify_failed" | "verify_timeout" | "capability_refused" | "secret_in_diff" | "scope_violation",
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
#     "idle_timeout_seconds": N, "idle_timeout_source": "flag"|"default_local"|"env"|"default",
#     "hard_timeout_seconds": N, "hard_timeout_source": "flag"|"default_local"|"env"|"default"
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
#           short, so the run is not a failure. Commit and worktree are KEPT.)
#       1 = ran but did not yield a reviewable clean commit — one of: failure,
#           dirty, no_op, question_suspected, secret_in_diff, scope_violation (worktree KEPT for inspection — clean up
#           with `git worktree remove`)
#           A kept worktree's marker carries `retention_reason=<token>` and
#           `retention_expires_at=<now + residue.lease_hours (default 72 h)>` (also on boundary_rejected,
#           main_checkout_mutated and the detach-forced keep); an explicit --keep-worktree lease keeps its own
#           expiry. repo-residue-sweep.js reap --auto reads these.
#       2 = precondition failure (nothing was created)
#       3 = verify_failed (a commit exists and the tree was clean and the agent
#           exited 0, but a tip-verify command exited non-zero, or moved HEAD or
#           refs/heads/<branch> off the committed sha).
#           Distinct from 0. The commit stays on the branch for inspection and
#           the worktree is kept. Not a success. A command that TIMED OUT is not
#           this: it is verify_timeout, exit 0.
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
#      (no commands run).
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
# stripped: `not ok N - name` (drop N; also drop a TAP directive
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
# `N passed, M failed`, including after `FAIL [suite] `. A changed pass
# count alone stays accepted. The baseline object adds "unnamed": short
# reason strings, empty when none. Otherwise, including no parsable ids
# or any error creating or running the base, the command stays a failure.
# An accepted command counts as passed for tip_verify status and keeps its
# real rc and tail. Each compared command records
# "baseline": {base, base_rc, tip_reds, base_reds, new_reds, accepted, unnamed}.
# When the base worktree cannot be created, or the base run does not exit
# normally, baseline is still recorded with base_rc null, base_reds [],
# new_reds equal to tip_reds, accepted false, and a short error string.
# Result JSON, when this path runs:
#   "tip_verify": { "status": "pass"|"fail"|"timeout", "commit": "<sha>",
#     "source": "flag"|"brief"|"repo_config",
#     "commands": [ { "cmd", "rc", "duration_s", "tail", "baseline"? } ] }
#   tail is the last 40 lines of stdout followed by stderr (one trailing empty
#   line from a final newline is dropped). duration_s is integer seconds.
#   When no source yields a command and the grace list is non-empty,
#   "tip_verify" is the string "no_source" (not an object). An empty grace
#   list, and AUTOPILOT_TIP_VERIFY_REQUIRE=1, refuse that case instead (exit 2).
#   --no-verify-tip sets the string "skipped_by_flag"; a host setting
#   AUTOPILOT_DISPATCH_TIP_VERIFY / dispatch.tip_verify=skip (with no
#   --verify-cmd) sets "skipped_by_host".
# A non-zero rc that baseline comparison did not accept → dispatch status
# verify_failed, exit 3. A timeout instead → dispatch status verify_timeout,
# error_category "environment", exit 0: the commit already landed and the tree
# is clean, so a slow verification is the environment's fault, not the work's.
# The commit and the worktree are kept on both paths.
# no_source is neither verify_failed nor verify_timeout.
# The same write_manifest that stamps final_status records compact
# "tip_verify" (the object's status pass|fail|timeout, the string
# no_source|skipped_by_flag, or null when this path never computed one),
# "tip_verify_source" (flag|brief|repo_config, else null), and
# "tip_verify_baseline" (array of {cmd, tip_reds, base_reds, new_reds,
# accepted} for each compared command, or null when nothing was compared).
# Source is null for no_source, skipped_by_flag, and when tip verify was
# not computed. Command tails stay in the result JSON.

set -uo pipefail
# Later stages point fd 2 at the worker log. Failure-line notices stay on the original stderr.
exec {HETERO_ORIG_STDERR}>&2
# Per-ticket lock ownership record (see _ticket_lock_owned / _ticket_lock_release).
# Declared empty here so every later reader is `set -u` safe on the paths that never
# acquire the lock (no resolved ticket, --allow-parallel, review-class role, read-only
# fleet): empty means "this process never took the lock", which is exactly the
# condition the release helper and the hook's identity block test.
_ticket_lock_fd=""
_ticket_meta_fd=""
_ticket_lock_owner_pid=""
# The dup is not FD_CLOEXEC. Export the number so a setsid child can close it;
# re-exec sites close it themselves before exec so the next process does not inherit it.
export HETERO_ORIG_STDERR

# The calling launcher (scripts/lane-launch.sh) holds the engine capacity slot flock on an
# inherited fd while the dispatch runs. This rail never uses those fds, but it spawns
# detached children (end-sweep reap, ticket reclaim, relay step, wall-watchdog sleeper)
# that can outlive this process: one inheriting a slot fd would keep the launcher's lock
# alive long after cap_release (the end-sweep's timeout holds it up to 2 minutes), and
# lanes probing the slot read a phantom holder. Close our copies of the capacity slot
# files at startup. The launcher's own fd is a separate fd on the same open file
# description, so this does not disturb the lock it legitimately holds for the attempt.
# Fail-open: no /proc (masked sandbox) means nothing matches and nothing changes.
for _lane_slot_fd in /proc/self/fd/*; do
  _lane_slot_n="${_lane_slot_fd##*/}"
  # Never close stdin/stdout/stderr or the diagnostic dup of the original stderr.
  case "$_lane_slot_n" in
    0|1|2) continue ;;
  esac
  [ -n "${HETERO_ORIG_STDERR:-}" ] && [ "$_lane_slot_n" = "$HETERO_ORIG_STDERR" ] && continue
  _lane_slot_target="$(readlink "$_lane_slot_fd" 2>/dev/null)" || continue
  # Bash case '*' matches '/', so */engines/*/slot.* would also close
  # .../engines/<engine>/logs/slot.stderr. Require single path components:
  # .../engines/<engine>/slot.<id>
  _lane_slot_name="${_lane_slot_target##*/}"
  _lane_slot_dir="${_lane_slot_target%/*}"
  _lane_slot_eng="${_lane_slot_dir##*/}"
  _lane_slot_up="${_lane_slot_dir%/*}"
  case "$_lane_slot_name" in
    slot.*)
      [ -n "$_lane_slot_eng" ] || continue
      case "$_lane_slot_up" in
        engines|*/engines) eval "exec ${_lane_slot_n}>&-" 2>/dev/null || true ;;
      esac
      ;;
  esac
done

# Full original argv, before any shift. Bench-window re-exec rebuilds the next
# engine's command from this (prompt, branch, timeout). Cloud re-exec reads it too.
ORIG_ARGS=("$@")

# Read-only yield for the GPU bench window. Never acquires or releases the lock.
# Fail open (one stderr hint) when fleet is missing or the query fails.
bench_window_wait() {
  local fleet poll maxs start now out rc announced held info nrc
  fleet="${AUTOPILOT_FLEET_BIN:-${FLEET_BIN:-fleet}}"
  poll="${AUTOPILOT_BENCH_WINDOW_POLL_S:-15}"
  maxs="${AUTOPILOT_BENCH_WINDOW_MAX_S:-3000}"
  case "$poll" in
    ''|*[!0-9]*) poll=15 ;;
  esac
  [ "$poll" -ge 1 ] || poll=1
  case "$maxs" in
    ''|*[!0-9]*) maxs=3000 ;;
  esac
  [ "$maxs" -le 3000 ] || maxs=3000
  if [ ! -x "$fleet" ] && ! command -v "$fleet" >/dev/null 2>&1; then
    echo "bench-window: fleet binary unavailable; continuing" >&2
    return 0
  fi
  start="$(date +%s)"
  announced=0
  while true; do
    out="$(timeout 20 "$fleet" lock list --json 2>/dev/null)"
    rc=$?
    if [ "$rc" -ne 0 ]; then
      echo "bench-window: fleet lock query failed; continuing" >&2
      return 0
    fi
    held=0
    info="$(printf '%s\n' "$out" | node -e '
let held = null;
for (const line of require("fs").readFileSync(0, "utf8").split(/\n/)) {
  if (!line.trim()) continue;
  let o;
  try { o = JSON.parse(line); } catch { continue; }
  if (o && o.name === "strix-bench-window" && o.state === "ACTIVE") held = o;
  }
  if (held) {
  const one = (v) => String(v == null ? "?" : v).replace(/[^\x21-\x7e]/g, "?").slice(0, 120);
  process.stdout.write(`holder=${one(held.holder)} member=${one(held.member)} until=${one(held.expires_at)}`);
  }
process.exit(held ? 0 : 1);
' 2>/dev/null)"
    nrc=$?
    if [ "$nrc" -eq 0 ]; then
      held=1
    elif [ "$nrc" -ne 1 ]; then
      echo "bench-window: fleet lock query failed; continuing" >&2
      return 0
    fi
    if [ "$held" -eq 0 ]; then
      if [ "$announced" -eq 1 ]; then
        echo "bench-window: strix-bench-window released; continuing" >&2
      fi
      return 0
    fi
    now="$(date +%s)"
    if [ $((now - start)) -ge "$maxs" ]; then
      # Cap is not a hard failure. Retarget the same role via resolve-dispatch.sh,
      # excluding this local endpoint. No next seat (or a standalone --wait-bench-window
      # with no endpoint) exits non-zero and names the reason. waited_s is the cap.
      local role script resolved parsed next_runner next_model next_effort next_ep from to fb i a
      local -a bw_args=()
      role="${PACE_ROLE:-implementer}"
      from="${RUNNER:-unknown}/${MODEL:-unknown}"
      script="${AUTOPILOT_RESOLVE_DISPATCH:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/resolve-dispatch.sh}"
      if [ -z "${ENDPOINT:-}" ] || [ ! -f "$script" ]; then
        echo "bench-window: no next engine after ${maxs}s (${from}); resolve-dispatch unavailable for role ${role}" >&2
        return 75
      fi
      resolved="$(AUTOPILOT_LOCAL_FIRST=0 AUTOPILOT_POOL_MECH_ROUTE=0 "$script" --role "$role" 2>/dev/null)" || resolved=""
      parsed="$(printf '%s' "$resolved" | node -e '
let raw = "";
process.stdin.on("data", (d) => { raw += d; });
process.stdin.on("end", () => {
  let j;
  try { j = JSON.parse(raw); } catch (e) { process.exit(1); }
  const model = String(j.model || "");
  const endpoint = String(j.endpoint || "");
  const effort = String(j.effort || "");
  let runner = String(j.runner || "");
  if (!runner) {
    if (/^grok/i.test(model)) runner = "grok";
    else if (/^gemini/i.test(model)) runner = "agy";
    else if (/^gpt/i.test(model)) runner = "codex";
    else if (/^claude/i.test(model)) runner = "claude-native";
  }
  const excluded = String(process.argv[1] || "").toLowerCase();
  if (!model || !runner) process.exit(1);
  if (endpoint && endpoint.toLowerCase() === excluded) process.exit(1);
  const clean = (v) => String(v).replace(/[\t\n\r]/g, " ");
  process.stdout.write([clean(runner), clean(model), clean(effort), clean(endpoint)].join("\t"));
});
' "$ENDPOINT")" || parsed=""
      if [ -z "$parsed" ]; then
        echo "bench-window: no next engine after ${maxs}s (${from}); resolve-dispatch for role ${role} had no seat after excluding endpoint ${ENDPOINT}" >&2
        return 75
      fi
      IFS=$'\t' read -r next_runner next_model next_effort next_ep <<< "$parsed"
      to="${next_runner}/${next_model}"
      [ -n "$next_ep" ] && to="${to}#${next_ep}"
      echo "bench-window: fallback after ${maxs}s ${from} -> ${to}" >&2
      fb="$(node -e 'process.stdout.write(JSON.stringify({fallback:{from:process.argv[1],to:process.argv[2],waited_s:Number(process.argv[3])}}))' "$from" "$to" "$maxs")" || fb=""
      if [ -z "$fb" ]; then
        echo "bench-window: no next engine after ${maxs}s (${from}); could not record fallback" >&2
        return 75
      fi
      export AUTOPILOT_HETERO_FELL_BACK_JSON="$fb"
      export AUTOPILOT_BENCH_WINDOW_FELL_BACK=1
      i=0
      if [ "${ORIG_ARGS+set}" = set ]; then
        while [ "$i" -lt "${#ORIG_ARGS[@]}" ]; do
          a="${ORIG_ARGS[$i]}"
          case "$a" in
            --endpoint|--runner|--model) i=$((i + 2)) ;;
            --endpoint=*|--runner=*|--model=*) i=$((i + 1)) ;;
            --effort)
              if [ -n "$next_effort" ]; then i=$((i + 2))
              else bw_args+=("$a" "${ORIG_ARGS[$((i + 1))]}"); i=$((i + 2)); fi ;;
            --effort=*)
              if [ -n "$next_effort" ]; then i=$((i + 1))
              else bw_args+=("$a"); i=$((i + 1)); fi ;;
            --sandbox) i=$((i + 2)) ;;
            --sandbox=*) i=$((i + 1)) ;;
            *) bw_args+=("$a"); i=$((i + 1)) ;;
          esac
        done
      fi
      bw_args+=(--runner "$next_runner" --model "$next_model")
      [ -n "$next_effort" ] && bw_args+=(--effort "$next_effort")
      [ -n "$next_ep" ] && bw_args+=(--endpoint "$next_ep")
      unset ANTHROPIC_BASE_URL ANTHROPIC_AUTH_TOKEN ENDPOINT
      export AUTOPILOT_LOCAL_FIRST=0
      [ -n "${HETERO_ORIG_STDERR:-}" ] && exec {HETERO_ORIG_STDERR}>&-
      exec "$0" "${bw_args[@]}" < /dev/null
      echo "bench-window: no next engine after ${maxs}s (${from}); exec of ${to} failed" >&2
      return 75
    fi
    if [ "$announced" -eq 0 ]; then
      echo "bench-window: waiting on strix-bench-window (${info})" >&2
      announced=1
    fi
    # never sleep past the deadline
    [ "$poll" -le $((maxs - (now - start))) ] || poll=$((maxs - (now - start)))
    sleep "$poll"
  done
}

# Wait only when this dispatch endpoint is named in bench_window_endpoints (the endpoints that
# run on the Strix measurement host). Missing file, missing or non-array key, or a name that is
# not listed: do not wait and print nothing. AUTOPILOT_BENCH_WINDOW_ENDPOINTS_FILE overrides the
# roster path for tests. A fallback re-exec sets AUTOPILOT_BENCH_WINDOW_FELL_BACK=1 and does not wait again.
bench_window_applies() {
  [ "${AUTOPILOT_BENCH_WINDOW_FELL_BACK:-}" = "1" ] && return 1
  [ -n "${ENDPOINT:-}" ] || return 1
  local file _here
  file="${AUTOPILOT_BENCH_WINDOW_ENDPOINTS_FILE:-}"
  if [ -z "$file" ]; then
    _here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
    file="$_here/lib/local-sandbox-endpoints.json"
  fi
  node -e '
    const fs = require("fs");
    const name = String(process.argv[2] == null ? "" : process.argv[2]).toLowerCase();
    let doc;
    try { doc = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); }
    catch (e) { process.exit(1); }
    const list = doc && doc.bench_window_endpoints;
    if (!Array.isArray(list)) process.exit(1);
    process.exit(list.some((x) => typeof x === "string" && x.toLowerCase() === name) ? 0 : 1);
  ' "$file" "$ENDPOINT"
}

if [ "${1:-}" = "--wait-bench-window" ]; then
  bench_window_wait
  exit $?
fi
# Epoch ms at process start. first_request_at_ms is printed once, before the worker
# that sends the first gateway request (PM 01M9FJKVD9 measurement).
DISPATCH_START_MS="$(date +%s%3N)"
export DISPATCH_START_MS
FIRST_GATEWAY_REQUEST_NOTED=0

# Printed once, from DISPATCH_START_MS until the first outbound gateway request is
# about to be sent. endpoint_preprobe calls this before GET /models; run_worker calls
# it again so a path that never probes still logs once.
note_first_gateway_request() {
  [ "${FIRST_GATEWAY_REQUEST_NOTED:-0}" -eq 1 ] && return 0
  FIRST_GATEWAY_REQUEST_NOTED=1
  export FIRST_GATEWAY_REQUEST_NOTED
  local now since
  now="$(date +%s%3N)"
  since=$((now - ${DISPATCH_START_MS:-now}))
  echo "dispatch-hetero: first_request_at_ms=${now} since_start_ms=${since}" >&2
}


# Test seams: the HETERO_TEST_* knobs below (watchdog / containment fault injection) are
# honoured only when the single test-mode switch is on. Without it any inherited knob is
# dropped here, before it can reach a code path (BL-0099). AUTOPILOT_TEST_DETACH_DROP_FUNC
# is the detach-boundary negative-control knob (dispatch_detached_run drops one named
# function from the serialized state; finding [detached-gate-helper]).
if [ "${AUTOPILOT_TEST_ALLOW_HETERO_SEAMS:-}" != "1" ]; then
  unset HETERO_TEST_SYSTEMCTL_KILL_FAIL HETERO_TEST_NO_SETSID HETERO_TEST_NO_JOBCONTROL \
    AUTOPILOT_TEST_DETACH_DROP_FUNC
fi

# tmux-session variables: a dispatch must never look like it runs inside a tmux session, and
# never point at the session's socket directory. The caller's TMUX_TMPDIR is saved FIRST into
# the private _AP_HOST_TMUX_TMPDIR: the top-level unset below must not lose it, because
# sandbox_setup (in the inline path and in the detached child, via the state file) masks
# ${_AP_HOST_TMUX_TMPDIR}/tmux-<uid> on top of the host /tmp when that dir exists. Then unset
# (before any child, sandbox argv or detached state is built) so no worker, bwrap sandbox or
# re-exec inherits them. The three are also absent from WORKER_ENV_ALLOWLIST_* (the allowlist
# is explicit, so they cannot ride back in) and bwrap gets --unsetenv for all three (belt for
# the nonclaude-home-deny prefix path, which does not go through the allowlist).
_AP_HOST_TMUX_TMPDIR="${TMUX_TMPDIR:-}"
unset TMUX TMUX_PANE TMUX_TMPDIR

# qualified default below (grok-4.7, codex gpt-6.1-terra, agy gemini-4-hydrogen-low, opencode beam-free, cursor/kimi
# broker). Every other runner without a default dies "--model is required". Never default to an expensive seat.
# every other runner without a default die "--model is required". Never default to an expensive seat.
MODEL=""
MODEL_IS_DEFAULT=1
BASE="develop"
APPROVED_SHA=""
BASE_INPUT="develop"
TIMEOUT="9m"
# Local runner, no limit flags at all: progress-based limits instead of the 9m wall
# (01M9K9EM79K96S5PTNVZQ6WQER) — output bytes or process-tree CPU growth resets the
# idle clock, so implement rounds are cut by silence, not by the wall. Any supplied
# flag (or a fallback off the local seat) restores the standard defaults above.
LOCAL_PROGRESS_DEFAULTS=0
LOCAL_IDLE_TIMEOUT="5m"
LOCAL_HARD_TIMEOUT="40m"
IDLE_TIMEOUT="5m"
IDLE_TIMEOUT_SUPPLIED=0
IDLE_TIMEOUT_SOURCE=""
HARD_TIMEOUT=""
HARD_TIMEOUT_SUPPLIED=0
HARD_TIMEOUT_SOURCE=""
WATCHDOG_IDLE_S=""
WATCHDOG_HARD_S=""
WATCHDOG_SAMPLE_S=""
WATCHDOG_SOFT_S=""
WORKER_TIMEOUT_KIND=""
KILLED_ELAPSED_S=""
KILLED_LAST_PROGRESS_S=""
GATE_RULES_FILE=""     # --gate-rules: per-turn gate rule list for ONE claude-native/cc-shim hand (BL-0306 P2)
GATE_SETTINGS_FILE=""
GATE_ARMED_SESSION=""
ROLE_KIT_DIR=""        # --role-kit: per-role kit dir for ONE claude-native hand (lib/role-kit.sh)
PIN_REASON=""
PIN_REASON_SUPPLIED=0
MODEL_SUPPLIED=0
BASE_SUPPLIED=0
RUNNER_SUPPLIED=0
TIMEOUT_SUPPLIED=0
TIMEOUT_SOURCE=""
WORKER_TIMED_OUT=0
COMMIT_QUIET_SECS=120
COMMIT_QUIET_ENDED=0
AGY_BIN="agy"
GROK_BIN="grok"
# GROK_BOUNDARY_SCOPE=ownproc — grok attributes main-checkout deltas to this worker's writes.
# Negative control: sed 's/GROK_BOUNDARY_SCOPE=ownproc/GROK_BOUNDARY_SCOPE=allcheckout/'.
GROK_BOUNDARY_SCOPE=""
GROK_BOUNDARY_LOG=""
GROK_BOUNDARY_PREFIX=()
CODEX_BIN="codex"    # test seam / explicit pin — resolve a specific codex (PATH ambiguity: a
                     # stale codex earlier in PATH lacks --dangerously-bypass-hook-trust)
# Set only when the matching --*-bin flag was supplied (a value equal to the
# default name is still an explicit override). Read after the parse loop.
BIN_FLAG_AGY=0
BIN_FLAG_GROK=0
BIN_FLAG_PI=0
BIN_FLAG_CODEX=0
BIN_FLAG_CURSOR=0
BIN_FLAG_OPENCODE=0
BIN_FLAG_KIMI=0
BIN_FLAG_QODER=0
QODER_BIN="qoderclicn"  # Qoder CLI CN; explicit --runner qoderclicn only. Test seam: --qoder-bin
QODER_CONFIG_DIR=""     # --qoder-config-dir; empty means the invocation omits --config-dir
MANAGED_CODEX_HOME="" # per-run child home: credentials only, never controller plugins/config
CURSOR_BIN="cursor-agent"  # Cursor CLI runner; test seam via --cursor-bin
OPENCODE_BIN="opencode"    # OpenCode CLI runner (`opencode run`); test seam via --opencode-bin
KIMI_BIN="kimi"            # Local CLI fixture seam only; default Kimi seat uses the broker
KEEP=0
SCRATCH=0
EXAM=0
SCRATCH_DIR=""
SCRATCH_WORK_DIR=""
SCRATCH_REJECTED_FILE=""
SCRATCH_FINAL_PROMPT=""
SCRATCH_HOME=""
SCRATCH_CONFIG_DIR=""
WORKER_CWD=""
MAIN_CHECKOUT_FP_EXCLUDE_PREFIXES=()  # --sibling-ref-prefix; read by main_checkout_fingerprint (lib/main-checkout-boundary.sh)
MAIN_CHECKOUT_FP_EXCLUDE_PATHS=()     # --sibling-path-prefix; pruned from the fingerprint's stat walk
# Round scope (fleet 01M788GD): this rail's fingerprint watches the main checkout and this
# round's own refs, not every refs/heads/* in the shared ref store. Foreman leaves it unset.
MAIN_CHECKOUT_FP_REF_SCOPE=round
WRAPPER_COMMITTED=0  # set when the rail's own capture commit is made; gates --expect-wrapper-subject
WRITERESOLVE_DONE=0  # 1 once run_wrapper_write_scope_check has resolved the scope (empty list = no scope declared)
RETENTION_OWNER=""
FLEET_TASK_ARG=""      # --fleet-task; empty until the parser or the Fleet-Task gate fills it
FLEET_TASK_CLI=0       # 1 only when --fleet-task was on the command line (preflight does not follow an inherited id)
ALLOW_PARALLEL=0
ALLOW_MERGED=0         # --allow-merged: a task already on origin/develop may still dispatch
PREFLIGHT_WARNING=""   # fail-open note for the merged check; empty when it ran clean
RETENTION_REASON=""
RETENTION_REASON_SHA256=""
RETENTION_EXPIRES_AT=""
REUSE_WORKTREE=""
REUSE_BRANCH=0           # --reuse-branch / AUTOPILOT_HETERO_REUSE_BRANCH=1: the branch already exists; attach, do not re-create
# Existing branches attach at their current tip; occupied branches use a continuation.
BRANCH_REUSE="${AUTOPILOT_HETERO_REUSE_BRANCH:-0}"
case "$BRANCH_REUSE" in
  1|true|TRUE|yes|YES) BRANCH_REUSE=1 ;;
  ""|0|false|FALSE|no|NO) BRANCH_REUSE=0 ;;
  *) BRANCH_REUSE=-1 ;;   # die_precondition (defined further down) reports it at first use
esac
EXPECTED_WORKTREE_INSTANCE=""
RESUME_SESSION_ID=""
# depth0-H (c): timeout resume. RESUME_ON_TIMEOUT is the run's continue-dispatch flag
# (--resume-on-timeout). RESUME_COUNT / RESUMED_FROM_RUN are re-exec markers set by
# maybe_resume_on_timeout: the resumed run ATTACHES to its timed-out predecessor's identity
# (same _cont_action resume semantics — the prior run id rides through, no new mechanism),
# and the cap (one resume) is enforced by the marker, so a second timeout is terminal.
# Finding [resume-opt-in]: the retry is OPT-IN via --resume-on-timeout ONLY. Inherited env
# markers alone never enable it (AUTOPILOT_RESUME_REDISPATCH=1 with no flag must not
# manufacture a first retry), and RESUMED_FROM_RUN is adopted only on a VALIDATED
# continuation: an in-flight marker (AUTOPILOT_RESUME_REDISPATCH=1) together with a
# predecessor id and a nonzero counter — an inherited predecessor id alone (ordinary
# rehydration/redispatch) adds no resume metadata.
RESUME_ON_TIMEOUT=0
RESUME_COUNT=0
RESUMED_FROM_RUN=""
if [[ "${AUTOPILOT_RESUME_COUNT:-0}" =~ ^[1-9][0-9]*$ ]] \
    && [ "${AUTOPILOT_RESUME_REDISPATCH:-}" = "1" ] \
    && [ -n "${AUTOPILOT_RESUMED_FROM_RUN:-}" ]; then
  RESUME_COUNT="${AUTOPILOT_RESUME_COUNT}"
fi
if [ -n "${AUTOPILOT_RESUMED_FROM_RUN:-}" ] && [[ "${AUTOPILOT_RESUMED_FROM_RUN}" =~ ^[A-Za-z0-9._-]{1,128}$ ]] \
    && [ "${AUTOPILOT_RESUME_REDISPATCH:-}" = "1" ] && [ "${RESUME_COUNT:-0}" -ge 1 ]; then
  RESUMED_FROM_RUN="${AUTOPILOT_RESUMED_FROM_RUN}"
fi
PROVIDER_SESSION_ID=""
PROVIDER_SESSION_REUSED=0
WORKTREE_REUSED=0
BRANCH=""
PROMPT_FILE=""
FILL_FILE_ARG=""    # --fill-file; wake-brief text with the [fill] block
CONTINUATION_CHECKPOINT=""
CONTINUATION_DURABLE=""
CAMPAIGN_CONTRACT_FILE=""
CAMPAIGN_CONTRACT_SHA256=""
CAMPAIGN_SEAL_FILE=""
NO_CAMPAIGN=0
# Set only when enforce admits --no-campaign. Empty otherwise, so the manifest
# and the branch ledger stay byte-identical for every other dispatch.
MISSION_ENFORCEMENT_MODE_SEEN=""
CAMPAIGN_CONTRACT_SNAPSHOT=""
CAMPAIGN_ID=""
MISSION_CAMPAIGN_ID=""
CAMPAIGN_MISSION_MODE=""
MISSION_NOOP_SHORT_CIRCUIT=0
MISSION_NOOP_RECEIPT_DIGEST=""
MISSION_NOOP_GRAPH_NODE=""
CAMPAIGN_STRICT_AUTHORITY=0
CAMPAIGN_PROJECTION_BOUND=0
RUNNER="auto"
NEEDS_FLAG_PARTS=()
PREFETCH_REFS=()
PACE_ROLE=""
ENGINE_CHOICE_JSON=""
PACE_CHOICE_JSON=""
ENGINE_PREFLIGHT_JSON=""
EFFORT="xhigh"
EFFORT_EXPLICIT=0
SIZE_ARG=""
SIZE_ARG_SUPPLIED=0
ENDPOINT=""          # optional named endpoint (cc-shim only) → resolve-endpoint.sh
ENDPOINT_SUPPLIED=0
CCSHIM_CONFIG_TMP=""
CCSHIM_TOKENLESS=0
LOCAL_RUNNER=0       # --runner local: public name stays local; the rail is cc-shim
GATEWAY_TOKEN_SOURCE="" # local only: lane-file | endpoint | no_token. Never the token bytes.
LOCAL_HEALTH_LEASE_JSON="" LOCAL_LEASE_ID="" LOCAL_LEASE_URL="" LOCAL_LEASE_TOKEN_ENV=""
LOCAL_LEASE_STATUS="null" LOCAL_LEASE_GRANTED=0 LOCAL_LEASE_RELEASED=0 LOCAL_LEASE_RELEASE_ATTEMPTED=0 LOCAL_LEASE_DETAIL=""
LOCAL_LEASE_HEARTBEATS=0 LOCAL_LEASE_HEARTBEAT_PID="" LOCAL_LEASE_HEARTBEAT_FILE="" LOCAL_LEASE_HEARTBEAT_SLEEP_FILE=""
SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"
# The dispatcher's OWN path (never the state file a detached child sources: there $0 is that file).
# Used for the no-commit ledger row's rerun command, which must be re-runnable by the caller.
_DISPATCH_HETERO_SELF="${BASH_SOURCE[0]:-$0}"
# shellcheck source=lib/repo-identity.sh
# Fail-open: a missing helper only degrades the manifest to repo_identity null (telemetry sidecar).
[ -r "$SELF_DIR/lib/repo-identity.sh" ] && . "$SELF_DIR/lib/repo-identity.sh" || true
# Fail-open: a missing helper only leaves the manifest `lane` null.
[ -r "$SELF_DIR/lib/dispatch-lane.sh" ] && . "$SELF_DIR/lib/dispatch-lane.sh" || true
# G37: the one reading of `claude-account.js env-check` (legacy | active | invalid). Sourced hard (no fail-open):
# a missing copy makes account_layer_state print nothing, and every caller treats anything but legacy/active as invalid.
. "$SELF_DIR/lib/account-state.sh"
# shellcheck source=lib/token-seat.sh
. "$SELF_DIR/lib/token-seat.sh"
# --role-kit: validator wrapper (claude-native only). Sourced hard like account-state.sh.
. "$SELF_DIR/lib/role-kit.sh"
# Unset TMPDIR defaults to the fast data disk when the host has one (never the small root fs; lib/fast-tmp.sh).
[ -r "$SELF_DIR/lib/fast-tmp.sh" ] && . "$SELF_DIR/lib/fast-tmp.sh" && autopilot_fast_tmp_default || true
# A TMPDIR that is set but missing is made before anything below uses it (BL-0336); a failure prints its reason and the run carries on.
if declare -F runs_tmpdir_ensure >/dev/null 2>&1; then runs_tmpdir_ensure || true; fi
# A set-but-BROKEN TMPDIR (the 2026-12-15 local/cc-shim incidents: empty, missing, read-only, or
# not traversable — a 0600 own dir passes -w but a temp-dir creation inside it fails without -x)
# is replaced with a fresh dir under an external parent; the rail's own temp files follow it, and
# every ${TMPDIR:-/tmp} reap case below keeps matching. An UNSET TMPDIR is left alone: it
# defaults to /tmp by contract, and a host without a fast root must not gain a surprise dir.
# Same degradation rule as fast-tmp: no usable parent => unchanged (the broken value is kept).
# Parent selection is deliberately dumb — exactly TWO candidates, no repo/checkout detection:
# fast-root/tmp (AUTOPILOT_FAST_ROOT, else the ~/.config/autopilot/fast-root line; skipped on
# off, and skipped when the root does not exist — the user's root is never created for them),
# then /tmp. The inherited TMPDIR is NOT a candidate: a parent pointing inside a repo is the
# edge class this block exists to move away from. AUTOPILOT_FAST_ROOT=off is an explicit
# operator shutdown of the fast-root candidate: /tmp still gets its turn.
_tmpdir_is_broken() {
  { [ -n "${TMPDIR+x}" ] && [ -z "${TMPDIR:-}" ]; } && return 0
  [ -n "${TMPDIR:-}" ] || return 1
  { [ ! -d "$TMPDIR" ] || [ ! -w "$TMPDIR" ] || [ ! -x "$TMPDIR" ]; } && return 0
  return 1 # unset or usable
}
# _tmpdir_fast_root_candidate: print the fast-root candidate — AUTOPILOT_FAST_ROOT first, then the
# first line of ~/.config/autopilot/fast-root. "off" in either source skips the whole candidate:
# nothing printed. Unlike the old shape there is NO /fast/<user> default: a root the user never
# named is never picked. Existence and the -d/-w/-x checks are the selection function's job
# (_dispatch_tmpdir_pick), not this function's.
_tmpdir_fast_root_candidate() {
  local r
  r="${AUTOPILOT_FAST_ROOT:-}"
  [ "$r" = off ] && return 1 # env shutdown
  if [ -z "$r" ] && [ -r "$HOME/.config/autopilot/fast-root" ]; then
    IFS= read -r r <"$HOME/.config/autopilot/fast-root" || true
  fi
  [ "$r" = off ] && return 1 # config shutdown
  [ -n "$r" ] && { printf '%s' "$r"; return 0; }
  return 1 # no candidate
}
# _dispatch_tmpdir_ok <candidate> <wt-root>: return 0 when <candidate> is a usable temp parent —
# it exists as a directory AND is writable AND traversable (-d -w -x, all three; a 0600 own dir
# passes -w but a temp-dir creation inside it fails without -x), and it is NOT inside the worker
# worktree <wt-root> (empty: no containment question). The candidate is realpath'd first so a
# symlink to the worktree is caught too; containment is a string-prefix compare on the realpath'd
# paths with a trailing "/" (so /a/b never matches /a/bc). No repo/checkout detection: the
# git-based main-checkout class of edge (linked worktree, --separate-git-dir, newline-laden
# paths) is gone by design — the WT path is the only containment source, and it is known.
_dispatch_tmpdir_ok() {
  local cand="$1" wt="$2" real="" _top=""
  [ -n "$cand" ] || return 1
  [ -d "$cand" ] || return 1
  [ -w "$cand" ] || return 1
  [ -x "$cand" ] || return 1
  real="$(realpath "$cand" 2>/dev/null)" || return 1
  [ -n "$real" ] || return 1
  if [ -n "$wt" ]; then
    _top="$(realpath "$wt" 2>/dev/null)" || _top=""
    if [ -n "$_top" ]; then
      if [ "$real" = "$_top" ] || [ "${real#"$_top"/}" != "$real" ]; then return 1; fi
    fi
  fi
  return 0
}
# _dispatch_tmpdir_pick <wt-root>: print the parent dir a dispatch temp dir must live under — the
# first candidate that passes _dispatch_tmpdir_ok, in order: fast-root/tmp (AUTOPILOT_FAST_ROOT,
# else the ~/.config/autopilot/fast-root line; the WHOLE candidate is skipped on off, and the root
# itself is skipped when it does not exist — a fast root the user never made is never created),
# then /tmp. Each candidate is checked for -d/-w/-x and outside <wt-root>; the fast root passes
# the checks BEFORE its tmp/ child is created, and the child is checked once more after the mkdir.
# The inherited TMPDIR is deliberately NOT a candidate. Returns 1 only when even /tmp fails (the
# caller keeps the broken value and fails loudly rather than leaking a dir).
_dispatch_tmpdir_pick() {
  local wt="${1:-}" alt
  if [ "${AUTOPILOT_FAST_ROOT:-}" != off ]; then
    alt="$(_tmpdir_fast_root_candidate)" || alt=""
    if [ -n "$alt" ] && _dispatch_tmpdir_ok "$alt" "$wt"; then
      # The fast root ITSELF must pass -d/-w/-x and the WT containment BEFORE its tmp/ child is
      # created: mkdir -p first would create a fast root the user never made. A root that does
      # not exist (or fails any check) skips this candidate.
      mkdir -p -- "$alt/tmp" 2>/dev/null || true
      if _dispatch_tmpdir_ok "$alt/tmp" "$wt"; then
        printf '%s' "$alt/tmp"
        return 0
      fi
    fi
  fi
  if _dispatch_tmpdir_ok /tmp "$wt"; then
    printf '%s' /tmp
    return 0
  fi
  return 1
}

if _tmpdir_is_broken; then
  # ONE selection function for both scratch sites (the broken-TMPDIR replacement here and
  # local_scratch_tmpdir_setup below): fast-root/tmp, then /tmp; the inherited TMPDIR is never
  # a candidate. Here no worktree exists yet, so the pick passes no WT containment question.
  _picked="$(_dispatch_tmpdir_pick)" || _picked=""
  if [ -n "$_picked" ]; then
    export TMPDIR="$_picked"
  fi
  unset _picked
fi
# Populate endpoint credential env from the canonical ~/.autopilot/endpoints.env (best-effort;
# a rejected/absent file is a no-op and the cc-shim precondition fires normally). Loaded BEFORE
# any endpoint/env consumption. resolution contract stays AUTOPILOT_ENDPOINT_<NAME>_* env vars.
# shellcheck source=/dev/null
[ -r "$SELF_DIR/load-endpoints-env.sh" ] && . "$SELF_DIR/load-endpoints-env.sh" && autopilot_load_endpoints_env || true
# Startup retention prune of OUR OWN aged ${TMPDIR} residue (logs/prompt temps/pi
# sessions — NEVER worktrees; those are lock/marker-gated in worktree-reap.sh /
# dispatch-status.js --reap). Best-effort; AUTOPILOT_TMP_LOG_RETENTION_DAYS=0 disables.
# shellcheck source=/dev/null
[ -r "$SELF_DIR/lib/prune-tmp-residue.sh" ] && . "$SELF_DIR/lib/prune-tmp-residue.sh" \
  && prune_tmp_residue "${AUTOPILOT_TMP_LOG_RETENTION_DAYS:-3}" \
       'hetero-*-log-*' 'dispatch-hetero-*' 'pi-rpc-session-*' 'hetero-detach-state-*' || true
# Pre-dispatch context-window gate (lib/context-window.sh). Best-effort source: a missing
# helper degrades to "no gate", never to a dispatch outage.
# shellcheck source=/dev/null
[ -r "$SELF_DIR/lib/context-window.sh" ] && . "$SELF_DIR/lib/context-window.sh" || true
# shellcheck source=lib/codeforge-collect.sh
# Best-effort: a missing helper skips usage collect; it never changes the dispatch result.
[ -r "$SELF_DIR/lib/codeforge-collect.sh" ] && . "$SELF_DIR/lib/codeforge-collect.sh" || true
# Collect then delete. Clearing the variable keeps cleanup/abort from collecting twice.
# Defined before the EXIT trap so an early exit can call them.
reap_cnative_config_dir() {
  if [ -n "${CNATIVE_CONFIG_DIR:-}" ]; then
    declare -F codeforge_collect_claude_dir >/dev/null 2>&1 && codeforge_collect_claude_dir "$CNATIVE_CONFIG_DIR" || true
    # Set even when the dir was already gone, so the sandbox reap does not collect a second path.
    _CODEFORGE_CNATIVE_COLLECTED=1
    rm -rf "$CNATIVE_CONFIG_DIR"
    CNATIVE_CONFIG_DIR=""
  fi
  return 0
}
reap_sandbox_config_dir() {
  if [ -n "${FLEET_BROKER_PID:-}" ]; then kill "$FLEET_BROKER_PID" 2>/dev/null || true; wait "$FLEET_BROKER_PID" 2>/dev/null || true; FLEET_BROKER_PID=""; fi
  if [ -n "${FLEET_BROKER_DIR:-}" ]; then rm -rf -- "$FLEET_BROKER_DIR"; FLEET_BROKER_DIR=""; fi
  if [ -n "${SANDBOX_TMP:-}" ]; then
    if [ -s "$SANDBOX_TMP/evidence-notes.md" ] && [ -n "${AUTOPILOT_EVIDENCE_NOTES:-}" ]; then
      cp "$SANDBOX_TMP/evidence-notes.md" "$AUTOPILOT_EVIDENCE_NOTES" || echo "sandbox: failed to copy evidence notes" >&2
    fi
    # Claude-backed runners only. claude-native already collected its seeded dir above.
    if { [ "${IS_CCSHIM:-0}" -eq 1 ] || [ "${IS_CNATIVE:-0}" -eq 1 ]; } && [ -z "${_CODEFORGE_CNATIVE_COLLECTED:-}" ]; then
      declare -F codeforge_collect_claude_dir >/dev/null 2>&1 && codeforge_collect_claude_dir "$SANDBOX_TMP/claude-config" || true
    fi
    rm -rf "$SANDBOX_TMP"
  fi
  SANDBOX_TMP=""
  # The non-bwrap local/cc-shim scratch dir rides the same reap (cleanup/abort_dispatch both call this).
  if [ -n "${SANDBOX_TMP_LOCAL:-}" ]; then
    rm -rf "$SANDBOX_TMP_LOCAL"
    SANDBOX_TMP_LOCAL=""
  fi
  SANDBOX_ARGV=()
  return 0
}
# digest:<ticket> fleet lock (Fleet-Task 01MA3KT48NYV9H48F120K2QM96): refill-sweep's skip list
# only knows the fleet's digest:<id> locks, so a direct-dispatch lane that holds none is
# invisible to it and refill re-dispatches a ticket the main line is already dispatching. This
# lane therefore takes the SAME name dispatch-refill.sh claims (its per-ticket claim) for the
# lane's whole lifetime: acquired after ticket resolution (same gate as the per-ticket lock),
# released by cleanup on EVERY exit path (success, failure, timeout). Defined here, before the
# EXIT trap, so an early exit can release. Refill's own children (AUTOPILOT_REFILL_CHILD=1)
# skip the acquire: their wrapper already holds the name for the whole ticket-run and releases
# it when the run ends — the child releasing on its own end would free the name mid-run.
DIGEST_LOCK_NAME=""   # non-empty while this process holds the digest:<ticket> fleet lock
DIGEST_LOCK_HOLDER=""
_digest_lock_release() {
  [ -n "${DIGEST_LOCK_NAME:-}" ] || return 0
  local fleet
  fleet="${AUTOPILOT_FLEET_BIN:-${FLEET_BIN:-fleet}}"
  # Best effort, bounded: a failed release is reported once, and the TTL (86400 s) expires the
  # name. Reading stdout only — the shipped CLI puts `released: <name>` there.
  local out holder
  # Ownership is read from the hub row itself: `mine:true` (this member took it) or, when the
  # row does not say so, a holder equal to the one recorded at acquire. The real CLI's
  # `acquired:` line carries no `holder=` token, so requiring the recorded holder left every
  # lock this lane took on the hub for the whole 86400 s TTL (12-19 fkv/fp8/fla: same-ticket
  # fix rounds all answered lane_busy). Only OUR lock is released; someone else's stays.
  holder="$(timeout 10 "$fleet" lock list --json 2>/dev/null | node -e '
    const s = require("fs").readFileSync(0, "utf8");
    let rows; try { const v = JSON.parse(s); rows = Array.isArray(v) ? v : [v]; }
    catch { try { rows = s.trim().split(/\n/).filter(l => l.trim().startsWith("{")).map(line => JSON.parse(line)); } catch { process.exit(1); } }
    const row = rows.find(o => o && o.name === process.argv[1] && (!o.state || o.state === "ACTIVE"));
    if (!row) process.exit(1);
    if (row.mine === false) process.exit(1);
    if (row.mine === true) { process.stdout.write("mine:"); process.exit(0); }
    if (typeof row.holder !== "string") process.exit(1);
    process.stdout.write("holder:" + row.holder);
  ' "$DIGEST_LOCK_NAME" 2>/dev/null)" || holder=""
  if [ "$holder" != "mine:" ] && { [ -z "$DIGEST_LOCK_HOLDER" ] || [ "$holder" != "holder:$DIGEST_LOCK_HOLDER" ]; }; then
    echo "digest-lock: could not verify holder of $DIGEST_LOCK_NAME; leaving lock untouched" >&2
    DIGEST_LOCK_NAME=""
    return 0
  fi
  out="$(timeout 10 "$fleet" lock release "$DIGEST_LOCK_NAME" 2>/dev/null)"
  case "$out" in
    "released:"*) : ;;
    *) echo "digest-lock: could not release $DIGEST_LOCK_NAME; the TTL expires it" >&2 ;;
  esac
  DIGEST_LOCK_NAME=""
  return 0
}
CONTEXT_WINDOW_GATE=""     # off|warn|block; empty ⇒ AUTOPILOT_CONTEXT_WINDOW_GATE, else block
IS_CODEX=0            # set in runner-selection; init early so emit/die before that are -u-safe
RUNNER_RESOLVED=0     # 1 only after set_runner_flags completes; die_precondition uses this to
                       # distinguish "agy selected" from "resolution never happened" (FINDING 1)
IS_GROK=0
IS_CCSHIM=0           # claude-code CLI pointed at an arbitrary Anthropic-compatible endpoint
IS_PI=0
IS_CNATIVE=0         # claude-native implementer (first-party Claude CLI, native auth) — owner-confirmation gated
IS_QODER=0           # Qoder CLI CN. EXPLICIT only; auto never selects it
CNATIVE_CONFIG_DIR=""  # seeded CLAUDE_CONFIG_DIR (only .credentials.json); removed on every exit path
CNATIVE_CRED_SOURCE="" # class the seeded credentials came from (env|helper|none); recorded as credential_source in the result JSON
# G37 W3: account layer state for claude-native. Prints legacy (no registry, or mode off: the seeded
# path below is unchanged) | active (registry present: the worker goes through claude-account.js run and
# the seeded dir is never created) | invalid (registry broken: caller must refuse, nothing is spawned).
# Only the alias metadata is read here; the token never enters this shell.
cnative_account_state() {
  account_layer_state "$SELF_DIR/claude-account.js" hetero-impl
}
PI_BIN="pi"
GROK_PROMPT_FILE=""   # grok-only combined prompt temp; init early so the INT/TERM trap can reap it
PROMPT_SHA256_SEALED="" # sha256 of the exact bytes the selected runner reads; empty until sealed
EFFORT_SENT=""        # final effort actually sent (or "default" when none is); set once before the worker, read by emit/manifest and detach declare -p
QODER_PROMPT_FILE=""  # qoder combined prompt temp; init early so the INT/TERM trap and detach declare -p can reap it
CCSHIM_PROMPT_FILE="" # cc-shim combined prompt temp; same trap-reap rationale
BROKER_TIMEOUT_S=""
BROKER_RESULT=""
BROKER_VERDICT=""
BROKER_REASON=""
BROKER_VERDICT_KIND=""
BROKER_VERDICT_UNKNOWN=""
BROKER_VERDICT_UNKNOWN_SET=0
BROKER_RUNNER=""
OPENCODE_VER=""  # opencode --version line, read once at the pre-spend gate (declare -p carries it to the detached child)
OPENCODE_PROMPT_FILE=""  # opencode combined prompt temp; init early so it is SET for the detach declare -p
KIMI_PROMPT_FILE=""    # kimi combined prompt temp; init early so it is SET for the detach declare -p
REPO_IDENTITY_FIELDS=""   # manifest repo-identity JSON members, cached by repo_identity_resolve_fields; init early so it is SET for the detach declare -p and an ambient value is never copied verbatim (BL-0109)
KIMI_EDIT_ONLY=""       # kimi EDIT-ONLY directive text, computed once at the pre-spend argv
                        # gate and reused verbatim by the run arm; init early for declare -p
                        # (KIMI_ARGV_LIMIT is NOT pre-declared here — it is a user env-override
                        # knob, `${KIMI_ARGV_LIMIT:-120000}`, and only used before any fork; a
                        # top-level empty-string init would clobber an inherited env value.)
CURSOR_FAST=0          # --cursor-fast opt-in (default non-fast); runner-scoped, see usage above
SCAFFOLD_TIER_ARG="auto"      # --scaffold-tier auto|T0|T1|T2 (explicit may only ADD scaffolding)
SCAFFOLD_TIER_EFFECTIVE="off" # recorded in the run manifest
SCAFFOLD_PROMPT_FILE=""       # tier-envelope temp; init early for trap reap
AGY_ENVELOPE=""       # private native JSON stdout; never exposed as agent_log
CCSHIM_ENVELOPE=""    # private claude -p --output-format json stdout; result text is what reaches LOG
SANDBOX="off"          # --sandbox off|bwrap|read-only (bwrap: cc-shim or the one cloud fallback re-exec; read-only: codex only)
SANDBOX_SUPPLIED=0
FLEET_READONLY=0
# C6 (Fleet-Task 01MA1HY7AEYEPF35RGCFV7XERG): dispatch-hetero write-mode bookkeeping.
# WRITE_MODE_WARNED guards the one-time stderr warn; DISPATCH_WRITE_MODE_MISMATCH_JSON is
# the manifest `mode_mismatch` object ({requested, runner_mode, runner}), stamped by
# dispatch_record_write_mode_mismatch once the runner and sandbox policy are resolved.
# Empty = consistent (or not a write seat): write_manifest then carries NO mode_mismatch
# member at all. RECORD-only — never a refusal, never a new exit, behavior unchanged.
DISPATCH_WRITE_MODE_MISMATCH_JSON=""
WRITE_MODE_WARNED=0
DISPATCH_WRITE_MODE_MISMATCH_WARNED=0
CODEX_RO_SANDBOX_ARG=(--dangerously-bypass-approvals-and-sandbox)  # codex: the argv position that carries the sandbox/write policy. Default = the write bypass; the IS_CODEX feature check replaces it with (--sandbox read-only) on that branch only. Both argv sites expand it via ${8+"$8"} ${9+"$9"}, so an empty array would drop the policy entirely.
FLEET_BROKER_PID=""
FLEET_BROKER_DIR=""
AGY_EDIT_ONLY_MODE="${AUTOPILOT_AGY_EDIT_ONLY:-0}"  # --agy-edit-only (agy only)
SANDBOX_TMP=""         # bwrap: this dispatch's own writable scratch dir (made by the cc-shim arm, removed after the worker)
SANDBOX_TMP_LOCAL=""   # local/cc-shim non-bwrap: the same per-dispatch scratch dir, parent-side TMPDIR source (removed by reap_sandbox_config_dir)
SANDBOX_OUTBOX=""      # bwrap + a resolved ticket: <state root>/outbox/<ticket>/<dispatch-id>, made OUTSIDE the sandbox, bound writable-only at this leaf, kept for outbox-collect.sh; reap never deletes it (sandbox outbox, plan 2026-12-19)
PER_REQUEST_TOKENS_JSON="null"  # cc-shim transcript rows; read before the config dir is reaped; null otherwise
# BL-0435: set on the cloud-seat re-exec after a failed endpoint pre-probe. Empty on the first attempt.
ALLOW_CLOUD_FALLBACK="${AUTOPILOT_ALLOW_CLOUD_FALLBACK:-0}"  # --allow-cloud-fallback / AUTOPILOT_ALLOW_CLOUD_FALLBACK=1
FELL_BACK_JSON="${AUTOPILOT_HETERO_FELL_BACK_JSON:-}"
FELL_BACK_LOGGED=0
SANDBOX_ARGV=()        # bwrap: the argv prefix run_worker puts in front of the worker
SANDBOX_DENIED="unknown"  # bwrap: EROFS lines seen in the worker output, else unknown
WORKTREE_PARENT=""     # --worktree-parent: directory the new worktree is created under
REPO_ROOT=""           # --repo-root: main repo to fetch committed candidate branch back into
REPO_ROOT_BRANCH_JSON=""   # set by sync_branch_to_repo_root on status=committed ("<branch>" or null); empty when not run
REPO_ROOT_BRANCH_ERROR=""  # non-empty iff fetching candidate branch back to --repo-root failed
# --- offload to the build host (plan 2026-12-20-ctl-dispatch-offload.md P2) ---
# Target seat resolved once, BEFORE any local side effect (offload_resolve_target);
# non-empty target => the early offload branch owns the run and the local rail never
# starts. PUBLISH_BRANCH is the --publish-branch <remote> the EXECUTING host pushes a
# committed candidate branch to (non force) before its closeout terminal line.
OFFLOAD_TARGET=""          # resolved target seat address (ns/courier/member); empty = no offload (current behaviour)
OFFLOAD_TARGET_SOURCE=""   # "env" | "config" | "" (where the target came from; provenance only)
OFFLOAD_RESOLVED=0         # 1 once offload_resolve_target has run (idempotent guard)
PUBLISH_BRANCH=""          # --publish-branch <remote>: non-force push the committed branch here before the closeout line
GATE_HOST=""               # --gate-host <seat>: ctl tip-verify/suite gates run on this build-host seat
# offload payload / artifact scratch path, reaped by cleanup (every mktemp here carries its own rm -f on success and every failure path)
OFFLOAD_TMP_FILE=""
PROVIDER_ERROR_RUNNER=""
PROVIDER_ERROR_STATUS=""
PROVIDER_ERROR_FIELD=""
AGY_STDERR=""         # private native stderr, copied to agent_log only on failure
AGY_PRINT_TIMED_OUT=0 # 1 iff AGY_STDERR has the helper's agy_print_timeout line; never taken from the environment
AGY_PARSED=""         # validated derived {response,usage}; native envelope parsed once
AGY_USAGE_JSON="null"
CONTAINMENT="plain"   # plain|setsid|cgroup — set when the worker actually runs
CONTAINED=0           # 1 iff the container was provably reaped empty (setsid-proof only for cgroup)
IDENTITY_DRIFT=0      # 1 iff worker mutated consuming-repo user.name/email via shared .git/config
IDENTITY_PRE_NAME=""  # snapshot of consuming-repo user.name before runner
IDENTITY_SNAP_NAME=""  # effective (any scope) identity captured BEFORE the runner; the wrapper commit uses it, never a drifted value
IDENTITY_SNAP_EMAIL=""
IDENTITY_PRE_EMAIL="" # snapshot of consuming-repo user.email before runner
IDENTITY_REPO_ROOT="" # host repo root captured at pre-snapshot (for explicit git -C restore)
GITCONFIG_SNAPSHOT_FILE="" # denylist snapshot (lib/gitconfig-containment.sh)
GITCONFIG_DRIFT_KEYS=""    # newline-separated keys the restore put back
SKILL_MODE="off"
SKILLS=()
EFFECTIVE_SKILL_MODE="off"
SKILLS_INJECTED_JSON="[]"
PACKED_PROMPT_TEMP=""
CAMPAIGN_PROMPT_FILE=""
CODEX_RO_PROMPT_FILE=""      # read-only: the ticket-prefixed prompt temp; init early for trap reap
CODEX_TICKET_PREFETCH_FILE="" # read-only: the prefetched ticket text; init early for trap reap
SKILL_PACK_CONTENT_TEMP=""
STRICT_CONTRACT=0
CONTRACT_FILE=""
CONTRACT_FILE_SUPPLIED=0
CONFORMANCE_INTENT_FILE=""
STRICT_CONTRACT_RESULT_FIELDS=0
STRICT_UNIT_ID=""
STRICT_CONTRACT_SHA=""
STRICT_SPEC_SHA=""
STRICT_GO=""
STRICT_ENGINE_ASSURANCE=""
STRICT_SCOPE_ALLOW_PATHS=()
STRICT_SCOPE_DENY_PATHS=()
STRICT_SCOPE_GENERATED_MIRROR_ALLOW_PATHS=()
WRITE_SCOPE_ARG=""            # --write-scope: comma-separated allowlist; empty = derive from the brief's SCOPE line (lib/write-scope.js); both absent = no check
STRICT_SCOPE_MAX_FILES=""
STRICT_SCOPE_MAX_DIFF_LINES=""
STRICT_OUTPUT_PATHS=()
STRICT_REQUIRED_CHANGE_PATHS=()
STRICT_POSTCHECK_OK=0
STRICT_POSTCHECK_STATUS=""
STRICT_POSTCHECK_ERROR=""
# Tip verification (default on). Arrays exist before detach's declare -p.
NO_VERIFY_TIP=0
RECLAIM=0            # --reclaim: disk-cleanup dispatch; lowers the disk-guard bar to 1 GiB free
VERIFY_TIMEOUT=1800
VERIFY_CMDS=()
TIP_VERIFY_SKIP=0
TIP_VERIFY_SOURCE=""
TIP_VERIFY_CMDS_JSON=""
TIP_VERIFY_RESULT_JSON=""
# ORPHAN_LOG must be set BEFORE the INT/TERM trap is armed (round-2 MiniMax §2f) so a
# trap firing mid-run appends to a real path instead of an undefined one. Keep the
# predictable log and lock inside a private per-user directory: shared /tmp names
# let another user deny service or redirect either path before startup.
ORPHAN_STATE_DIR="${AUTOPILOT_ORPHAN_STATE_DIR:-${TMPDIR:-/tmp}/autopilot-${UID:-$(id -u)}}"
_init_orphan_state_dir() {
  local dir="$1" mode
  if [ -e "$dir" ] || [ -L "$dir" ]; then
    [ -d "$dir" ] && [ ! -L "$dir" ] && [ -O "$dir" ] || return 1
  else
    # Two first-ever dispatches can both see "absent"; the loser's mkdir fails with EEXIST. That is not unsafe: re-check the
    # directory the winner made against the same rules (real dir, ours, mode 700) instead of refusing to start.
    { (umask 077; mkdir "$dir" 2>/dev/null) || [ -d "$dir" ]; } && [ ! -L "$dir" ] && [ -O "$dir" ] || return 1
  fi
  mode="$(stat -c '%a' "$dir" 2>/dev/null || stat -f '%Lp' "$dir" 2>/dev/null)" || return 1
  case "$mode" in 700|0700) ;; *) return 1 ;; esac
}
if ! _init_orphan_state_dir "$ORPHAN_STATE_DIR"; then
  printf 'ERROR: unsafe orphan state directory: %s\n' "$ORPHAN_STATE_DIR" >&2
  exit 2
fi
ORPHAN_LOG="$ORPHAN_STATE_DIR/autopilot-orphan-worktrees.log"

# --- dispatch-observability Stage 1 (run manifest; ALL ADDITIVE) ---
# A START-time manifest under $MANIFEST_DIR_PATH names this run's identity (run_id,
# log path, worktree, lock, predicted containment) so depth-0 / dispatch-status.js can
# locate and liveness-probe the run MID-FLIGHT instead of waiting for the final JSON.
# Best-effort sidecar: a manifest write failure NEVER fails the dispatch. Disable with
# AUTOPILOT_DISPATCH_MANIFEST=0 (legacy byte-identical escape hatch, minus the new
# final-JSON fields). Telemetry only — no verdict/status semantics change.
# BL-0336: the directory comes from scripts/lib/runtime-paths.js (made when absent). Empty = unusable (reason already printed): no manifest.
MANIFEST_DIR_PATH=""
if [ "${AUTOPILOT_DISPATCH_MANIFEST:-1}" != "0" ] && declare -F runs_dir_ensure >/dev/null 2>&1 && runs_dir_ensure; then MANIFEST_DIR_PATH="$RUNS_DIR_ENSURED"; fi
DISPATCH_RUN_ID=""
DISPATCH_CLOSEOUT_DONE=0
DISPATCH_CLOSEOUT_ARMED=0
CLOSEOUT_EMIT_JSON=""
DISPATCH_STARTED_EPOCH=""
MANIFEST_FILE=""
MANIFEST_CONTAINMENT="plain"
MANIFEST_SCOPE_UNIT=""
MANIFEST_MOUNT_CONTAINMENT=""   # private_ns|sudo_private_ns|no_root|refused (01M7E4JC); set where the manifest is first written
MANIFEST_PID_RECORDED=""
MANIFEST_ENDED_AT=""
MANIFEST_ENDED_EPOCH=""
MANIFEST_FINAL_STATUS=""
MANIFEST_RESULT_USAGE_JSON=""   # the run's usage object (one line, or null) — stamped by manifest_stamp_usage after emit parses it; null before any usage is known
OUTCOME_ORPHAN=""     # non-empty path when worktree remove failed and dir remains
WT_LOCK_FD=""         # dedicated fd holding exclusive lifetime flock on the worktree lock
WT_BUDGET_LOCK_FD=""  # common-dir creation transaction lock (managed lineage only)
REUSE_BRANCH_LOCK_FD=""  # common-dir flock spanning a --reuse-branch attach: tip read, occupancy check, -c<nonce> pick, worktree add (closed when the block ends)
WT_PENDING_RECORD=""  # crash-recovery record published before git worktree add
# --- H01 worktree-registry wiring (plan 2026-12-18-wt-registry-a01-a02.md; Fleet-Task
# 01M9WEXAGS9AX4Q7F35MHZ5E3B). Seam: AUTOPILOT_WT_REGISTRY_CLI (absolute path to the registry
# CLI). UNSET = the rail is disabled: every registry step below is a no-op and the dispatch
# behaves exactly as before this wiring. A configured-but-broken registry is fail-open: the
# steps warn on stderr, never change the dispatch rc, and never delete anything.
AUTOPILOT_WT_REGISTRY_SEAT="${FLEET_ADDRESS:-${AUTOPILOT_FLEET_ADDRESS:-${FLEET_MEMBER:-${FLEET_SEAT:-}}}}"
WT_REGISTRY_ACTIVE=0            # 1 only when the seam is set AND the CLI passed the version probe
WT_REG_CLI=""
WT_REG_ID=""                    # registry resource id == WT_RUN_ID (set once, post-add)
WT_REG_REV=1                    # revision read from the CLI's last successful get/create
WT_REG_GEN=1                    # owner_generation likewise (create always starts at 1/1)
WT_REG_CREATE_OK=0              # registry create persisted (rc 0) before the add ran
WT_REG_ACTIVATE_OK=0            # registry activate persisted after the add ran
WT_REG_ACTIVATE_PID=""          # the shell pid activate recorded as owner ($$ at activate time)
WT_REG_CREATE_ERROR=""          # last registry create failure text (closeout --create-error)
# --- R1 detach / durable-result plumbing (all OPTIONAL; absent ⇒ byte-identical legacy behavior) ---
# When --ledger/--run-id/--stage are ALL supplied AND detach is on (DISPATCH_DETACH!=0, the
# default), the long-running engine worker is run inside a `setsid` session that SURVIVES the
# caller (the wrapper / 900s-capped bash tool) being killed. That detached session heartbeats to
# the R0 ledger, writes its final outcome JSON atomically to a deterministic result path, and
# records the committed stage — so a killed caller loses no work (recover via run-ledger resume).
# When any coord is absent OR DISPATCH_DETACH=0, NONE of this engages: the inline path below runs
# exactly as it did before R1 (proven byte-identical by the detach test + existing hetero tests).
LEDGER=""
RUN_ID=""
STAGE=""
RESULTS_DIR=""
RESULT_FILE=""
RC_ALARM_LABEL="${AUTOPILOT_RC_ALARM_LABEL:-}"
RC_ALARM_OWNER="${AUTOPILOT_RC_ALARM_OWNER:-}"
EXIT_FILE=""
HEARTBEAT_SECS="${DISPATCH_HEARTBEAT_SECS:-20}"
DETACH_PRECLAIM_GEN=""
DETACH_PRECLAIM_NONCE=""
OUTCOME_STATUS=""; OUTCOME_COMMIT=""; OUTCOME_FILES=0; OUTCOME_INS=0; OUTCOME_DEL=0; OUTCOME_WT=""; OUTCOME_ERR=""; OUTCOME_EXIT=1
TARGET_PRECOMMIT_STATUS="skipped"
TARGET_PRECOMMIT_HOOK=""
TARGET_PRECOMMIT_RC=""
TARGET_PRECOMMIT_TAIL="no new commits"
OUTCOME_DISPATCHER_CALLED=1
OUTCOME_MODEL_CALLS=1
OUTCOME_MUTATION_ATTEMPTS=1
OUTCOME_GATE_ATTEMPTS=0
OUTCOME_RESOURCES_CREATED=0
OUTCOME_ZERO_DIFF_RECEIPT_DIGEST=""
CLASSIFIED_ERROR=""   # set by passive_capture (classify-error once per outcome); read by classify_outcome
# --- lane closeout hook (plan 2026-12-18-lane-launch.md; Fleet-Task 01MA41SAV97XMER5KTQ3ZQJZXB) ---
# All OPTIONAL: without these flags the stdout JSON and exit code are byte-identical to before.
# With them, the dispatcher calls the hook ONCE per ACCEPTED attempt, after the result and the
# branch sync are final and before the EXIT cleanup releases the ticket/digest locks. The hook's
# outcome lands in an atomic receipt at <runs>/<run_id>/<attempt_id>/after-run.json with an
# INDEPENDENT closeout_rc; a hook failure NEVER rewrites the stdout JSON or the exit code, and a
# redispatch re-exec (endpoint fallback, busy retry, bench-window) does NOT fire it when it is
# NON-FINAL — only the final accepted process does (item 4: a mid-run redispatch must not trigger
# closeout). MUST-FIX reexec-closeout-owner: the re-exec chain REPLACES this process, so a marker
# process that reaches a classified FINAL result (OUTCOME_STATUS non-empty) IS the final process
# and owns the hook; only a non-final re-exec stands down.
AFTER_RUN_CMD=""            # --after-run: single executable path, never run through a shell
AFTER_RUN_TIMEOUT_INPUT=""  # --after-run-timeout: duration; default 10m (item 2), written to the receipt
AFTER_RUN_TIMEOUT_SECS=""   # resolved seconds, recorded in the receipt
LANE_ATTEMPT_ID=""          # --attempt-id: unique per attempt; receipts and locks are keyed run_id+attempt_id
LANE_RUNS_DIR=""            # --lane-runs: <runs> root for the receipt; the receipt is <runs>/<run_id>/<attempt_id>/after-run.json
AFTER_RUN_RECEIPT=""        # <runs>/<run_id>/<attempt_id>/after-run.json once resolved
AFTER_RUN_IMPL_JSON=""      # absolute path of the final result JSON handed to the hook
AFTER_RUN_CLASS=""          # candidate | retryable_no_commit | terminal | unknown (plan classification)
AFTER_RUN_DONE=0            # 1 once the hook path ran to completion (or the receipt was deduped)
AFTER_RUN_REEXEC=0          # 1 when this process is a redispatch re-exec: only a NON-FINAL re-exec stands down (a marker that reaches a classified final result IS the final process — MUST-FIX reexec-closeout-owner)
AFTER_RUN_TICKET_RUN=""     # --after-run-ticket-run: the ticket-run path handed to the hook as LANE_TICKET_RUN
AFTER_RUN_SIGNALLED=0       # 1 when an INT/TERM/HUP interrupted this process mid-attempt: the hook must not run (unknown)
# --- fleet relay step (Fleet-Task 01MA7HJ529XH7T30KWVQ6XN7A5, relay plan § Autopilot; review
# r1 fix round: detached AFTER both locks are released — never from cleanup(), never under a
# held lock). Opt-in ONLY: when the caller exports FLEET_RELAY_STEP (an executable path, never
# run through a shell) AND a 26-char ticket id resolved, the dispatcher calls it EXACTLY ONCE
# per dispatch — every terminal outcome (committed, verify_failed, no_op, ...) AND every early
# refusal (precondition_failed, capability_refused, lane_busy, ...) — as
# `"$FLEET_RELAY_STEP" <26-char ticket id>`, detached (setsid, own session, stdin /dev/null,
# stdout+stderr to one log file, inherited fds closed) and NEVER waited on. No new blocking:
# a dispatch with no seam and/or no ticket id runs exactly as before. A NON-FINAL redispatch
# re-exec never calls it (the re-exec chain replaces this process; the final process does).
# Failure changes NOTHING: no stderr line, no result change, no exit-code change (the relay
# runs detached — its rc cannot be observed without waiting, which the design forbids); the
# log path goes to stderr as relay_step_log= when the call is spawned, and the relay's own
# output lands in that file. Review/chain sub-steps (review-class seats) never call it.
FLEET_RELAY_DONE=0          # 1 once the relay spawn was made (or the seam/ticket/reexec gate closed it)
FLEET_RELAY_LOG=""          # log file the detached relay's stdout+stderr land in (one per dispatch)
LANE_ADMISSION_REPO_ROOT="" # item 11 admission snapshot: the absolute intake repo (--repo-root), frozen at flag validation
LANE_ADMISSION_HETERO_CLONE="" # item 11 admission snapshot: the absolute dispatch clone (main checkout), frozen at flag validation
LANE_CALLER_CHECKOUT=""     # item 11: the dispatch clone's toplevel, captured from the caller's cwd BEFORE cd "$REPO_ROOT" (after the cd it would always equal REPO_ROOT)
LANE_INTAKE_REPO_ROOT=""    # --intake-repo-root: the configured intake repo (paths.repo) named as the hook's LANE_REPO_ROOT WITHOUT moving execution there (lane-launch defect 5 / repository-root-conflation): distinct from --repo-root, which cds the whole rail into the target repo
EFFORT_REJECTED_ERR_LINE=""   # verbatim effort-rejection line (<=300 chars) for the manifest error field; set by passive_capture, consumed by classify_outcome
# FINDING 6 fix (2026-08-22 review repair): AUTOPILOT_STRIKE_WRITER=off is a debug
# escape hatch that suppresses seat_strike_capture's write. Left silent, a suppressed
# strike is indistinguishable from "nothing was strike-eligible" — the exact
# "existing is not evidence it is running" failure family (CLAUDE.md /
# evidence-discipline.md §1). These two vars are set ONLY when a strike WOULD have
# been written and the hatch suppressed it; write_manifest emits them into the
# manifest sidecar (never into this script's own stdout/exit code) so a suppressed
# strike is visible in the run's artifacts. Empty/unset = not suppressed = no
# marker in the manifest at all (default-on behavior stays byte-identical).
STRIKE_WRITER_SUPPRESSED=""
STRIKE_WRITER_SUPPRESSED_SEAT=""
# shellcheck source=/dev/null
. "$SELF_DIR/lib/worktree-reap.sh"
# When dispatch_new claims a Work Order, terminal finalizer must fail closed (never swallow).
_CONT_WO_CLAIMED_ROOT=""
_CONT_WO_CLAIMED_STAGE="implement"
_CONT_WO_PARENT_TRANSFERRED=0
_cont_terminal_on_exit() {
  local _root="${_CONT_WO_CLAIMED_ROOT:-}"
  [ -n "$_root" ] || return 0
  local _status=failed
  # Prefer recorded outcome; committed/success only when outcome says so.
  if [ -n "${OUTCOME_STATUS:-}" ]; then
    case "$OUTCOME_STATUS" in
      success|ok|attached|consumed|committed) _status=success ;;
      *) _status=failed ;;
    esac
  elif [ "${OUTCOME_EXIT:-1}" = "0" ]; then
    _status=success
  fi
  local _term_out _term_st _term_rc _cwd
  _cwd="$(pwd 2>/dev/null || echo .)"
  _term_out="$(node "$SELF_DIR/compaction-rehydrate.js" heartbeat --git-cwd "$_cwd" \
    --root-run-id "$_root" --graph-node "${_CONT_WO_CLAIMED_STAGE:-implement}" --attempt 1 \
    --owner-pid "$$" --runner self --terminal-status "$_status" --disposition consumed 2>/dev/null)" || {
    echo "dispatch-hetero: work order terminal finalizer failed closed for root=$_root" >&2
    return 1
  }
  _term_st="$(printf '%s' "$_term_out" | jq -r '.status // empty' 2>/dev/null || true)"
  if [ "$_term_st" = "written" ]; then return 0; fi
  _term_rc="$(printf '%s' "$_term_out" | jq -r '.reason_code // empty' 2>/dev/null || true)"
  if [ "$_term_st" = "reject" ] && [ "$_term_rc" = "not_found" ]; then return 0; fi
  echo "dispatch-hetero: work order terminal finalizer rejected: ${_term_rc:-$_term_st}" >&2
  return 1
}
# Inline/detached success path: finalize WO before emit; clear claim so EXIT does not re-run.
_cont_finalize_or_die() {
  [ -n "${_CONT_WO_CLAIMED_ROOT:-}" ] || return 0
  if ! _cont_terminal_on_exit; then
    echo "dispatch-hetero: refusing success JSON with nonterminal work order" >&2
    return 1
  fi
  _CONT_WO_CLAIMED_ROOT=""
  return 0
}
# Copy the codex worker's private evidence notes back to the original path. Idempotent (clears the private path), called
# on the normal path and from cleanup() so an early exit/die still keeps the notes. Returns 1 when the copy fails.
codex_notes_copyback() {
  [ -n "${_codex_notes_priv:-}" ] || return 0
  local _src="$_codex_notes_priv" _dst="${_codex_notes_orig:-}" _rc=0
  _codex_notes_priv=""
  if [ -s "$_src" ] && [ -n "$_dst" ]; then
    cp -- "$_src" "$_dst" || { echo "dispatch-hetero: ERROR — failed to copy codex evidence notes back to $_dst (evidence lost)" >&2; _rc=1; }
  fi
  [ -n "$_dst" ] && export AUTOPILOT_EVIDENCE_NOTES="$_dst"
  return "$_rc"
}
# Which ref the end-of-run residue sweep measures integration against. `integ` arrives already
# stripped of its origin/ or refs/heads/ prefix. A hetero clone's LOCAL integration branch can sit
# behind origin/<integ>: a branch merged from another host only lands on origin/<integ>, so measuring
# against the stale local tip calls already-merged worktrees unintegrated, and the 24 h recent-activity
# guard then keeps every one of them (fleet's clone had 128). Prefer the fetched remote-tracking tip
# when it exists; fall back to the bare branch name. No fetch is performed here.
_end_sweep_integration_ref() {
  local repo="$1" integ="$2"
  if git -C "$repo" rev-parse --verify --quiet "refs/remotes/origin/$integ" >/dev/null 2>&1; then
    printf 'origin/%s' "$integ"
  else
    printf '%s' "$integ"
  fi
}
# closeout() writes the per-run residue record and applies the outcome table.
# The process that owns the worktree runs it (inline, or detached_main). A parent
# that already transferred the worktree skips. A second call is a no-op.
dispatch_residue_closeout() {
  [ "${DISPATCH_CLOSEOUT_DONE:-0}" = 1 ] && return 0
  # A lane-hook closeout attempt that ended in a receipt-less crash is UNKNOWN: the worktree is
  # evidence for the manual verification the plan requires (缺 receipt 或 unknown 必須人工查),
  # so the automatic residue closeout must not reap it. The receipt itself is the signal.
  if [ -n "${AFTER_RUN_CMD:-}" ] && [ "${AFTER_RUN_REEXEC:-0}" -ne 1 ] \
     && [ -n "${DISPATCH_RUN_ID:-}" ] && [ -n "${LANE_ATTEMPT_ID:-}" ]; then
    local _ar_dir="${LANE_RUNS_DIR:-}/${DISPATCH_RUN_ID}/${LANE_ATTEMPT_ID}"
    if [ -d "$_ar_dir" ] && [ ! -f "$_ar_dir/after-run.json" ]; then
      printf 'dispatch-hetero: residue closeout skipped: lane attempt %s/%s has no after-run receipt (unknown; manual verification required)\n' \
        "$DISPATCH_RUN_ID" "$LANE_ATTEMPT_ID" >&2
      return 0
    fi
  fi
  if [ "${_CONT_WO_PARENT_TRANSFERRED:-0}" = 1 ] && [ "${IN_DETACHED_CHILD:-0}" != 1 ]; then
    return 0
  fi
  [ "${DISPATCH_CLOSEOUT_ARMED:-0}" = 1 ] || return 0
  DISPATCH_CLOSEOUT_DONE=1
  # The lane-hook unknown guard above already returned without marking DONE when the receipt is
  # missing; from here the closeout either ran or is a no-op — mark it done for this process.
  local repo="${IDENTITY_REPO_ROOT:-}"
  [ -n "$repo" ] || repo="$(git rev-parse --show-toplevel 2>/dev/null || true)"
  [ -n "$repo" ] || return 0
  local js="$SELF_DIR/lib/dispatch-residue.js"
  [ -f "$js" ] || return 0
  if [ -n "${WT_LOCK_FD:-}" ]; then
    exec {WT_LOCK_FD}>&- 2>/dev/null || true
    WT_LOCK_FD=""
  fi
  local integ="${BASE:-develop}"
  case "$integ" in
    origin/*) integ="${integ#origin/}" ;;
    refs/heads/*) integ="${integ#refs/heads/}" ;;
  esac
  local outcome="${OUTCOME_STATUS:-interrupted}"
  local -a extra=()
  [ "${IN_DETACHED_CHILD:-0}" = 1 ] && extra+=(--detach-keep 1)
  [ -n "${REUSE_WORKTREE:-}" ] && extra+=(--reuse 1)
  [ -n "${RESUME_SESSION_ID:-}" ] && extra+=(--resume 1)
  # A busy-at-run redispatch reuses this attempt's worktree (--reuse-worktree, redispatch_cloud_default_busy).
  # Closeout runs BEFORE the re-exec, so without this the no-commit engine_unavailable outcome would
  # drop the empty worktree here and the retry could never reuse it (suite case j).
  if [ "${IMPLICIT_LOCAL_DEFAULT:-0}" = 1 ] && [ "${LOCAL_BUSY_REDISPATCH:-}" != "1" ] \
     && [ "${RUNNER_SUPPLIED:-0}" = "0" ] && [ "${ALLOW_CLOUD_FALLBACK:-0}" = "1" ] \
     && [ "${OUTCOME_STATUS:-}" = "engine_unavailable" ] && [ "${CLASSIFIED_ERROR:-}" = "endpoint_busy" ] \
     && [ -d "${WT:-}" ]; then
    extra+=(--reuse 1)
  fi
  if [ "${KEEP:-0}" = 1 ]; then
    extra+=(--keep 1)
    [ -n "${RETENTION_EXPIRES_AT:-}" ] && extra+=(--lease-until "$RETENTION_EXPIRES_AT")
  fi
  [ -n "${DIRTY:-}" ] && extra+=(--dirty 1)
  local tip="${OUTCOME_COMMIT:-}"
  [ -n "$tip" ] || tip="${HEAD_SHA:-}"
  local out=""
  if ! out="$(timeout 30 node "$js" closeout --repo "$repo" --run "${DISPATCH_RUN_ID:-unknown}" \
      --branch "${BRANCH:-}" --tip "$tip" --worktree "${OUTCOME_WT:-${WT:-}}" \
      --outcome "$outcome" --integration-ref "$integ" --size "${DISPATCH_SIZE_VALUE:-}" \
      --base-sha "${BASE_SHA:-}" \
      --fleet-task "${HETERO_FLEET_TASK_ID:-}" \
      "${extra[@]}" 2>>"${ORPHAN_LOG:-/dev/stderr}")"; then
    printf 'dispatch-hetero: closeout fail-open (rc=%s)\n' "$?" >&2
  else
    CLOSEOUT_EMIT_JSON="$out"
  fi
  # Plan step 5 (Fleet-Task 01M9WEXAGS9AX4Q7F35MHZ5E3B): the H01 registry closeout rides the
  # SAME one-shot guard (DISPATCH_CLOSEOUT_DONE above), runs after the residue record so a
  # residue failure cannot skip it, and is fail-open: the seam unset is the disabled case, and
  # any registry/closeout failure only prints — this function's rc and the dispatch rc never
  # change. Runs on every terminal path: cleanup EXIT trap, detached_main, inline path.
  # WT_RUN_ID is the resource id the create/activate wrote; the empty case is the pre-worktree
  # exit (no add ever ran), where there is nothing to close out through the registry.
  if [ -n "${WT_RUN_ID:-}" ]; then
    _wt_reg_closeout || true
  fi
  # Reap expired hetero-clone worktrees without blocking or changing this exit.
  if [ "${AUTOPILOT_DISPATCH_END_SWEEP:-1}" != "0" ]; then
    local sweep_integ; sweep_integ="$(_end_sweep_integration_ref "$repo" "$integ")"
    echo "dispatch-hetero: end-sweep integration-ref=$sweep_integ" >>"${ORPHAN_LOG:-/dev/stderr}" 2>/dev/null || true
    # Ticket-aware reclaim first: this run's own ticket, when it already has a merge record and
    # nothing uses the worktree (Fleet-Task 01MA1SX5R37CNEKBH2T86BMMTQ). Idempotent, never blocks
    # the sweep, never changes this exit; the repo-wide sweep below owns the rest. OFF by default
    # (deleter-before-retirement fix): the same opt-in switch the repo-wide ticket release reads,
    # AUTOPILOT_RESIDUE_TICKET_RECLAIM=1 — the automatic ticket remove stays off until asked for.
    if [ -n "${HETERO_FLEET_TASK_ID:-}" ] && [ "${AUTOPILOT_RESIDUE_TICKET_RECLAIM:-0}" = "1" ]; then
      (
        [ -z "${_ticket_lock_fd:-}" ] || { exec {_ticket_lock_fd}>&-; } 2>/dev/null || true
        [ -z "${_ticket_meta_fd:-}" ] || { exec {_ticket_meta_fd}>&-; } 2>/dev/null || true
        exec setsid timeout 60 node "$js" reclaim --repo "$repo" --fleet-task "$HETERO_FLEET_TASK_ID"
      ) >>"${ORPHAN_LOG:-/dev/null}" 2>&1 </dev/null &
      true
    fi
    (
      [ -z "${_ticket_lock_fd:-}" ] || { exec {_ticket_lock_fd}>&-; } 2>/dev/null || true
      [ -z "${_ticket_meta_fd:-}" ] || { exec {_ticket_meta_fd}>&-; } 2>/dev/null || true
      exec setsid timeout 120 node "$SELF_DIR/repo-residue-sweep.js" reap --auto --yes --repo "$repo" \
        --integration-ref "$sweep_integ"
    ) >>"${ORPHAN_LOG:-/dev/null}" 2>&1 </dev/null &
    true
  fi
  return 0
}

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
# one lane_busy JSON on stdout, exit 0, before any worktree or receipt exists, and cleanup()
# never calls the hook on that path (the exit-0 happens before the locks are taken; the hook's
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
# lane_busy (exit 0 happens before the locks are
# taken and no worktree exists), on any die_* early refusal (nothing was accepted; the plan
# says early refusals never call the hook), or on a NON-FINAL redispatch re-exec
# (AFTER_RUN_REEXEC=1 with no classified outcome; MUST-FIX reexec-closeout-owner).
# The detached child calls the hook itself after its result + exit sidecar are durable and sets
# AFTER_RUN_DONE=1, so the parent's cleanup pass (which also sources the state file) skips; a
# child that died before that point leaves the receipt absent and the parent's cleanup writes
# the plan's crash-without-receipt unknown verdict — never an auto-rerun.

_lane_hook_state_dir() { # <runs>/<run_id>/<attempt_id>
  local runs="${LANE_RUNS_DIR:-}"
  [ -n "$runs" ] || return 1
  printf '%s/%s/%s' "$runs" "$DISPATCH_RUN_ID" "$LANE_ATTEMPT_ID"
}

_lane_hook_write_receipt() { # status closeout_rc extra_stderr_path
  # Atomic write: tmp in the same dir, then mv. Best-effort by contract — a failure is reported
  # on stderr (manual verification path) and NEVER changes the dispatch result or exit.
  # Refusal shape (see lane_after_run_hook): no attempt tree exists => nothing was accepted =>
  # no receipt is written here either (a refusal never produces a receipt of any status).
  local dir status="$1" rc="$2" errpath="${3:-}"
  dir="$(_lane_hook_state_dir)" || return 0
  [ -d "$dir" ] || return 0
  mkdir -p "$dir" 2>/dev/null || {
    echo "dispatch-hetero: after-run receipt dir not creatable: $dir (manual verification required)" >&2
    return 0
  }
  local tmp="$dir/.after-run.json.tmp.$$" err_json="null"
  [ -n "$errpath" ] && err_json="\"$(_flat_json_escape "$errpath")\""
  # Item 11: the attempt receipt carries the admission snapshot (the roots the hook was handed),
  # so a later reader can prove which repo/clone the closeout ran against.
  printf '{ "status": "%s", "closeout_rc": %s, "run_id": "%s", "attempt_id": "%s", "attempt_class": "%s", "dispatch_rc": %s, "hook": "%s", "repo_root": "%s", "hetero_clone": "%s", "stderr_log": %s, "at": "%s" }\n' \
    "$status" "$rc" "$(_flat_json_escape "$DISPATCH_RUN_ID")" "$(_flat_json_escape "$LANE_ATTEMPT_ID")" \
    "$(_flat_json_escape "${AFTER_RUN_CLASS:-unknown}")" "${OUTCOME_EXIT:-1}" \
    "$(_flat_json_escape "$AFTER_RUN_CMD")" "$(_flat_json_escape "${LANE_ADMISSION_REPO_ROOT:-}")" "$(_flat_json_escape "${LANE_ADMISSION_HETERO_CLONE:-}")" \
    "$err_json" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$tmp" 2>/dev/null || {
    rm -f "$tmp" 2>/dev/null
    echo "dispatch-hetero: after-run receipt not writable: $dir (manual verification required)" >&2
    return 0
  }
  mv -f "$tmp" "$dir/after-run.json" 2>/dev/null || {
    rm -f "$tmp" 2>/dev/null
    echo "dispatch-hetero: after-run receipt not movable: $dir (manual verification required)" >&2
  }
  return 0
}

# _ticket_lock_owned — 1 when THIS process still owns the per-ticket lock: its own
# _ticket_lock_fd is set AND the acquiring pid is recorded. The fd variable, not the
# lock file, is the ownership proof: a lock file that still names a pid says nothing
# about who holds the descriptor (MUST-FIX foreign-holder-exemption).
_ticket_lock_owned() {
  [ -n "${_ticket_lock_fd:-}" ] || return 1
  # The recorded acquirer pid is the second half of the proof: the descriptor alone
  # says a lock exists somewhere, not WHOSE it is. A stale fd from an earlier
  # acquisition (cleared without the owner pid) must not read as ownership.
  [ -n "${_ticket_lock_owner_pid:-}" ] || return 1
  return 0
}

# _ticket_lock_family_pid — print the pid of the process in THIS attempt's family that
# acquired the per-ticket lock, or nothing when the family is not independently known.
#
# Both sources are records this attempt made ABOUT ITSELF, never a value read out of
# the lock file: the acquirer pid recorded at acquisition, or (detached path) the
# supervising parent's pid handed to the child in its spawn environment. A successor
# that took the same ticket after our release rewrites the lock file with its own pid,
# and passing THAT as the same-round identity makes ticket-run break its
# foreign-holder wait for a holder that is not ours (MUST-FIX
# foreign-holder-exemption).
_ticket_lock_family_pid() {
  if [ -n "${_ticket_lock_owner_pid:-}" ] && [[ "${_ticket_lock_owner_pid:-}" =~ ^[0-9]+$ ]]; then
    printf '%s' "$_ticket_lock_owner_pid"
    return 0
  fi
  if [ -n "${DETACH_PARENT_PID:-}" ] && [[ "${DETACH_PARENT_PID:-}" =~ ^[0-9]+$ ]]; then
    printf '%s' "$DETACH_PARENT_PID"
    return 0
  fi
  return 0
}

# _ticket_lock_release — release this attempt's OWN ticket lock and clear EVERY piece
# of owned metadata, in the one order that cannot corrupt a successor's record.
#
# Called from exactly three places (cleanup, lane_after_run_hook, the detached
# child's closeout) with the SAME sequence, which is why it is one helper: the three
# inline copies drifted, and the drift was the defect.
#
# Order, and why each step sits where it does:
#   1. digest lock first — a refill round must see the ticket free the moment a
#      fix round re-admits, and the release is a fleet-CLI call that must not sit
#      behind a closeout that can take minutes.
#   2. clear the owned holder metadata WHILE the lock is still held. A truncate
#      AFTER the close lands in a window where a successor may already have taken
#      the lock and written its own pid: the truncate would then erase the
#      SUCCESSOR's metadata (MUST-FIX lock-metadata-race / post-release-metadata-write).
#   3. close the descriptors — flock lives on the OPEN DESCRIPTOR, so the close is
#      what actually releases the lock.
#   4. clear the fd variables LAST, after their closes. The holder identity below
#      reads _ticket_lock_owned() to decide whether this process held the lock;
#      clearing before the close made that answer unreachable, and leaving it set
#      after the close let a later pass truncate the file with no lock held.
#
# Idempotent: step 4 empties the variable the guard in step 3 tests, so a repeat
# (cleanup after an explicit child release) is a no-op. Returns 0 always.
_ticket_lock_release() {
  # The guard is the fd alone: an owner pid without a live descriptor means the lock
  # is already released, and returning early there would SKIP the metadata clear
  # (leaving a stale holder pid in the file). Both being empty is the no-op case.
  [ -n "${_ticket_lock_fd:-}" ] || return 0
  declare -F _digest_lock_release >/dev/null 2>&1 && _digest_lock_release || true
  # Clear the owned holder metadata WHILE the lock is still held: a truncate after
  # the close lands in a window where a successor may have taken the lock and
  # written its own pid, and would then be erased.
  [ -n "${AUTOPILOT_TICKET_LOCK_PATH:-}" ] && : >"$AUTOPILOT_TICKET_LOCK_PATH" 2>/dev/null
  { exec {_ticket_lock_fd}>&-; } 2>/dev/null || true
  { exec {_ticket_meta_fd}>&-; } 2>/dev/null || true
  # Every piece of owned metadata is cleared after the closes and before the fd
  # guard empties, so a re-entry cannot take the early return above and leave a
  # stale record behind.
  _ticket_lock_owner_pid=""
  _ticket_lock_fd=""
  _ticket_meta_fd=""
  return 0
}

lane_after_run_hook() {
  [ -n "${AFTER_RUN_CMD:-}" ] || return 0
  # Finding [resume-final-closeout]: a timeout that will resume is a handoff, not the
  # final attempt. The predecessor must not close out; the one-resume cap makes the
  # resumed process the final attempt, and that process owns the hook exactly once.
  # 已知限制（PM 01MA8S6R5N 裁定）：前一輪依資格即抑制收尾；若 worktree 雜湊或殘留發布失敗（例如殘留目錄不可寫）使續派未啟動，該次逾時會失去收尾。人工補救：手動跑 lane 收尾或重派。
  if declare -F _resume_on_timeout_eligible >/dev/null 2>&1 && _resume_on_timeout_eligible; then
    return 0
  fi
  # MUST-FIX reexec-closeout-owner: only a NON-FINAL redispatch re-exec stands down. A marker
  # carried into a process that reached a FINAL result (classify_outcome ran: OUTCOME_STATUS
  # non-empty) IS that final process — the re-exec chain (endpoint fallback, busy retry,
  # bench-window) replaces this process, so nothing later owns the hook: the final result must
  # persist impl.json and call the hook (receipt + closeout), never skip them. The marker alone
  # no longer suppresses: a process that never classified (died, refused) still stands down.
  if [ "${AFTER_RUN_REEXEC:-0}" -eq 1 ] && [ -z "${OUTCOME_STATUS:-}" ]; then
    return 0
  fi
  [ "${AFTER_RUN_DONE:-0}" -eq 1 ] && return 0
  # The run identity must be final before anything is keyed on it (DISPATCH_RUN_ID is set in the
  # top-level flow; a precondition that dies before that has no run identity and never accepted
  # an attempt — early refusals never call the hook).
  [ -n "${DISPATCH_RUN_ID:-}" ] || return 0
  local dir receipt
  dir="$(_lane_hook_state_dir)" || return 0
  # Refusal shape: no attempt tree exists => this process never accepted an attempt (early
  # refusal, lane_busy, or a signal BEFORE the ticket lock was taken). It must neither call the
  # hook nor write a receipt: a refused attempt never started. An ACCEPTED attempt (the ticket
  # lock held — AUTOPILOT_TICKET_LOCK_PATH is exported right after acquisition) that is
  # interrupted mid-run by a catchable signal reaches cleanup with no attempt dir yet (the tree
  # is only mkdir'd at impl-JSON persistence time): that is the plan's unknown verdict, so the
  # dir is created here before the receipt — a signal after admission is NEVER a refusal shape.
  if [ ! -d "$dir" ]; then
    if [ "${AFTER_RUN_SIGNALLED:-0}" -eq 1 ] && [ -n "${AUTOPILOT_TICKET_LOCK_PATH:-}" ]; then
      mkdir -p "$dir" 2>/dev/null || true
    fi
    if [ ! -d "$dir" ]; then
      return 0
    fi
  fi
  receipt="$dir/after-run.json"
  # Dedup: a final receipt means this attempt's closeout already landed (a crashed caller
  # retrying cleanup, or a second closeout pass). Never call the hook twice; never overwrite
  # the receipt. A crash WITHOUT a receipt stays unknown — the caller must not auto-rerun.
  if [ -f "$receipt" ]; then
    AFTER_RUN_DONE=1
    return 0
  fi
  # The result is final iff classify_outcome ran (it always assigns OUTCOME_STATUS on the
  # accepted path, even for a failure verdict). An empty status means the process died before
  # classification — a hard kill, an OOM, or a signal: no reliable JSON, no hook call, unknown,
  # resources kept (plan § 訊號或無可靠 JSON 時不呼叫). This is the SIGKILL-uncatchable case;
  # a catchable INT/TERM/HUP is marked by the signal traps (AFTER_RUN_SIGNALLED=1) and lands
  # here too: the trap's `exit` runs cleanup with no classified outcome.
  if [ "${AFTER_RUN_SIGNALLED:-0}" -eq 1 ] || [ -z "${OUTCOME_STATUS:-}" ]; then
    echo "dispatch-hetero: after-run skipped: the attempt was interrupted before a reliable result (unknown; manual verification required)" >&2
    _lane_hook_write_receipt "unknown" 124 ""
    AFTER_RUN_DONE=1
    return 0
  fi
  local impl_json="${AFTER_RUN_IMPL_JSON:-}" branch="${BRANCH:-}" ticket="${HETERO_FLEET_TASK_ID:-}"
  # Release this attempt's OWN locks BEFORE the hook runs (MUST-FIX detached-self-lock):
  # the hook delegates to ticket-run --from-branch, whose fix rounds re-dispatch the
  # SAME ticket through this rail and probe it with flock -n. flock lives on the OPEN
  # DESCRIPTOR, so a hook called while this process still holds _ticket_lock_fd makes
  # every fix-round re-dispatch answer lane_busy with the holder pid of the process
  # doing the closeout. ONE helper owns the whole release sequence (digest first, clear
  # the owned holder metadata while still held, close the fds, clear the fd variables
  # last): the previous inline copy left the variables set after the close, so the
  # identity block below read a nonempty descriptor number as ownership and the hook
  # truncated the lock file with no lock held — erasing a successor's pid
  # (MUST-FIX inline-lock-metadata-race).
  _ticket_lock_release
  # Same-round ticket-lock identity backstop (lane.log 2026-12-20 "lane busy ...
  # residual dispatch" until the 600s closeout timeout): the release above already
  # freed this attempt's own lock, so the identity is only meaningful when a lock
  # STILL stands between this process and the hook — the detached path, where the
  # PARENT holds the inherited flock copy across setsid and the child's fd close
  # cannot release it. The hook then passes the holder pid (and the task it locks)
  # to ticket-run so a lane_busy whose holder_pid names THIS process family is
  # recognized instead of waited out.
  #
  # The identity is established INDEPENDENTLY of the lock file's contents
  # (MUST-FIX foreign-holder-exemption): _ticket_lock_family_pid reports the pid this
  # attempt recorded for ITSELF — the acquirer pid written at acquisition, or the
  # supervising parent's pid handed over in the detach spawn environment. A pid merely
  # READ OUT of the lock file was not accepted: a successor that took the same ticket
  # after our release wrote its own pid there, and the old code passed that foreign
  # pid as the same-round identity — ticket-run then matched it against the rail's
  # lane_busy holder_pid and broke the wait for a holder that was NOT ours,
  # terminating the normal foreign-holder wait early. When no source establishes this
  # attempt's family, NO identity is passed: the exemption is omitted and the
  # foreign-holder wait stands.
  local lock_holder_pid="" lock_task=""
  local _lock_file_holder=""
  [ -n "${AUTOPILOT_TICKET_LOCK_PATH:-}" ] && _lock_file_holder="$(cat "$AUTOPILOT_TICKET_LOCK_PATH" 2>/dev/null || true)"
  if [ -n "${_lock_file_holder:-}" ] && [[ "$_lock_file_holder" =~ ^[0-9]+$ ]]; then
    local _family
    _family="$(_ticket_lock_family_pid)"
    if [ -n "$_family" ]; then
      # The file's holder must be a member of that independently known family: the
      # process that acquired the descriptor, or this process itself. Anything else
      # is a foreign holder — no exemption, the normal wait stands.
      case "$_lock_file_holder" in
        "$$"|"$_family")
          lock_holder_pid="$_lock_file_holder"
          lock_task="${HETERO_FLEET_TASK_ID:-}" ;;
      esac
    fi
  fi
  # The impl JSON must exist and be reliable, and the ticket must be a ULID or empty. Anything
  # else is unknown without a call (manual verification), never a fabricated receipt success.
  if [ ! -f "$impl_json" ] || ! node -e 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"))' "$impl_json" 2>/dev/null; then
    echo "dispatch-hetero: after-run skipped: no reliable result JSON at ${impl_json:-<unset>} (unknown; manual verification required)" >&2
    _lane_hook_write_receipt "unknown" 1 ""
    AFTER_RUN_DONE=1
    return 0
  fi
  if [ -n "$ticket" ] && ! [[ "$ticket" =~ ^[0-9A-HJKMNP-TV-Z]{26}$ ]]; then
    echo "dispatch-hetero: after-run skipped: resolved ticket is not a ULID (unknown; manual verification required)" >&2
    _lane_hook_write_receipt "unknown" 1 ""
    AFTER_RUN_DONE=1
    return 0
  fi
  # Run+attempt lock across processes; the receipt above is the cross-process dedup.
  mkdir -p "$dir" 2>/dev/null || true
  local lock_fd=""
  if { exec {lock_fd}>"$dir/after-run.lock"; } 2>/dev/null; then
    flock -x "$lock_fd" 2>/dev/null || true
    # Re-check under the lock: a racing sibling may have landed the receipt.
    if [ -f "$receipt" ]; then
      exec {lock_fd}>&- 2>/dev/null || true
      AFTER_RUN_DONE=1
      return 0
    fi
  fi
  # Classification (plan § 收尾與分支交接): candidate = a commit that exists (a verified
  # commit ahead of base is the normal case; the adapter re-verifies it against the base);
  # retryable_no_commit = a KNOWN quota/rate/overload/network failure AND confirmed no commit;
  # terminal = everything else that ran to a verdict; unknown = no verdict at all.
  local cls="unknown"
  if [ -n "${OUTCOME_STATUS:-}" ]; then
    # A commit that exists is a candidate whatever the engine said: a recoverable commit is never
    # redispatched over, and the adapter's boundary/intake check stops what must stop (plan §
    # 可恢復的 commit 即使引擎非零也不重派覆蓋). verify_failed is the one committed status that is
    # NOT handed over: its gate failed at the tip and 不自動繞過原 gate — terminal, no auto-rerun.
    if [ -n "${OUTCOME_COMMIT:-}" ] && [ "${OUTCOME_COMMIT:-}" != "null" ]; then
      if [ "$OUTCOME_STATUS" = "verify_failed" ]; then
        cls="terminal"
      else
        cls="candidate"
      fi
    else
      case "$OUTCOME_STATUS" in
        committed|verify_timeout)
          cls="candidate" ;;
        # engine_unavailable gets its OWN arm (MUST-FIX unavailable-still-terminal): the
        # status IS the harness verdict that the endpoint is unavailable — a secondary
        # reason that is empty or unrecognised never downgrades it to terminal and
        # suppresses the fallback chain. Retryable, full stop.
        engine_unavailable)
          cls="retryable_no_commit" ;;
        no_op|question_suspected|failure)
          # The retryable set mirrors _is_engine_unavailable (auth_failed, endpoint_busy) —
          # a known-unavailable reason IS a known-unavailable endpoint, so it follows the
          # fallback chain instead of ending the run (lane.log 2026-12-20:
          # engine=glm engine_unavailable rc=1 ended without falling back to config fallback).
          case "${CLASSIFIED_ERROR:-}" in
            quota_exhausted|rate_limited|auth_failed|overloaded|network_failed|endpoint_busy|endpoint_unreachable)
              cls="retryable_no_commit" ;;
            *) cls="terminal" ;;
          esac ;;
        dirty|boundary_rejected|secret_in_diff|scope_violation)
          # No commit survived these gates; the verdict stands, nothing is redispatched.
          cls="terminal" ;;
        *) cls="terminal" ;;
      esac
    fi
  fi
  AFTER_RUN_CLASS="$cls"
  local err_log="$dir/hook.stderr.log"
  local hook_rc=0
  # timeout in its OWN process group (setsid): on expiry the whole hook tree is signalled and
  # reaped, never just the direct child (plan § timeout 終止並回收 hook process group).
  # stdin /dev/null: the hook never waits on the caller.
  setsid timeout -k 10s "${AFTER_RUN_TIMEOUT_SECS:-600}" \
    env \
    LANE_IMPL_JSON="$impl_json" \
    LANE_BRANCH="$branch" \
    LANE_TICKET="$ticket" \
    LANE_DISPATCH_RC="${OUTCOME_EXIT:-1}" \
    LANE_REPO_ROOT="${LANE_ADMISSION_REPO_ROOT:-}" \
    LANE_HETERO_CLONE="${LANE_ADMISSION_HETERO_CLONE:-}" \
    LANE_PREPARED_BRIEF="${PROMPT_FILE:-}" \
    LANE_BASE_SHA="${BASE_SHA:-}" \
    LANE_TICKET_RUN="${AFTER_RUN_TICKET_RUN:-$SELF_DIR/ticket-run.sh}" \
    LANE_RECEIPT="$receipt" \
    LANE_RUN_ID="$DISPATCH_RUN_ID" \
    LANE_ATTEMPT_ID="$LANE_ATTEMPT_ID" \
    LANE_ATTEMPT_CLASS="$cls" \
    LANE_LOCK_HOLDER_PID="${lock_holder_pid:-}" \
    LANE_LOCK_TASK="${lock_task:-}" \
    "$AFTER_RUN_CMD" "$impl_json" "$branch" "$ticket" >>"$err_log" 2>&1 </dev/null || hook_rc=$?
  local status="closeout_ok"
  case "$hook_rc" in
    0) ;;
    124|137) status="closeout_timeout" ;;
    *) status="closeout_failed" ;;
  esac
  _lane_hook_write_receipt "$status" "$hook_rc" "$err_log"
  [ -n "$lock_fd" ] && { exec {lock_fd}>&- 2>/dev/null || true; }
  AFTER_RUN_DONE=1
  # The hook's outcome NEVER rewrites the dispatch result: one stderr line only. Later stages
  # point fd 2 at the worker log (the HETERO_ORIG_STDERR dup above exists for exactly this),
  # so the line goes through the original-stderr dup, same idiom as _task_fail_note.
  printf 'dispatch-hetero: after-run %s (rc=%s) receipt=%s\n' "$status" "$hook_rc" "$receipt" >&"${HETERO_ORIG_STDERR:-2}"
  return 0
}

cleanup() {
  _cleanup_entry_rc=$?
  trap - EXIT
  # Release this attempt's ticket lock BEFORE the closeout hook runs (MUST-FIX
  # self-lock-still-fails): the hook delegates to ticket-run --from-branch, whose
  # fix rounds re-dispatch the SAME ticket through this rail — and a re-dispatch
  # probes the ticket with flock -n. flock lives on the OPEN DESCRIPTOR, so a hook
  # called while this process still holds _ticket_lock_fd makes every fix-round
  # re-dispatch answer lane_busy with the holder pid of the process that is doing
  # the closeout: the same-round identity only breaks the wait, and the round still
  # ends impl_failed. Releasing first lets the fix round admit; foreign-owner
  # exclusion is untouched (the lock was never ours to release otherwise, and a
  # contender's flock -n still refuses against a genuinely held lock). The digest
  # lock goes first for the same reason — a refill round must see the ticket free.
  declare -F _digest_lock_release >/dev/null 2>&1 && _digest_lock_release || true
  # ONE helper owns the whole release sequence (also called from lane_after_run_hook and
  # the detached child's closeout): digest first, clear the owned holder metadata while
  # the lock is still held, close the descriptors, clear the fd variables and the
  # ownership record last. The previous inline copy closed the descriptors and left the
  # variables set, so the hook's identity block read a stale descriptor number as
  # ownership and truncated the lock file with no lock held (MUST-FIX
  # inline-lock-metadata-race). Idempotent: the guard inside the helper makes this a
  # no-op when the detached child already released (the relay subshells below repeat
  # the closes for their own inherited copies).
  _ticket_lock_release
  # Lane closeout hook: runs AFTER the ticket/digest locks above are released, so
  # the hook's fix-round re-dispatch can admit on this ticket instead of meeting
  # this attempt's own lock. Never changes _cleanup_entry_rc. The hook's own guards
  # make this exactly-once: the inline path and the early-exit paths call it here;
  # the detached child calls it explicitly after its result is durable and sets
  # AFTER_RUN_DONE, so this cleanup pass skips; a child that died before that point
  # writes the plan's unknown verdict here (receipt absent => no double call,
  # worktree kept for manual verification).
  lane_after_run_hook || true
  # Fleet relay step (relay plan § Autopilot; review r1 fix): AFTER both locks are released —
  # the digest lock above and the ticket fds just closed — so the relay can re-enter this
  # ticket the moment it is spawned (its flock -n probe MUST succeed). Exactly once per
  # dispatch (FLEET_RELAY_DONE): cleanup is the process-wide exit funnel, so every terminal
  # outcome AND every early refusal (die_precondition, lane_busy, ...) lands here. Never
  # changes _cleanup_entry_rc.
  fleet_relay_step || true
  dispatch_residue_closeout || true
  declare -F hce_end >/dev/null 2>&1 && hce_end "$_cleanup_entry_rc"
  release_local_lease || true
  [ "${LOCAL_LEASE_GRANTED:-0}" -eq 1 ] && write_manifest "$$" 2>/dev/null || true
  [ -n "${PACKED_PROMPT_TEMP:-}" ] && rm -f "$PACKED_PROMPT_TEMP"
  [ -n "${CAMPAIGN_PROMPT_FILE:-}" ] && rm -f "$CAMPAIGN_PROMPT_FILE"
  [ -n "${CODEX_TICKET_PREFETCH_FILE:-}" ] && rm -f "$CODEX_TICKET_PREFETCH_FILE"
  [ -n "${CODEX_RO_PROMPT_FILE:-}" ] && rm -f "$CODEX_RO_PROMPT_FILE"
  [ -n "${_ep_prompt_tmp:-}" ] && rm -f "$_ep_prompt_tmp"
  [ -n "${CAMPAIGN_CONTRACT_SNAPSHOT:-}" ] && rm -f "$CAMPAIGN_CONTRACT_SNAPSHOT"
  [ -n "${SKILL_PACK_CONTENT_TEMP:-}" ] && rm -f "$SKILL_PACK_CONTENT_TEMP"
  [ -n "${AGY_ENVELOPE:-}" ] && rm -f "$AGY_ENVELOPE"
  [ -n "${AGY_STDERR:-}" ] && rm -f "$AGY_STDERR"
  [ -n "${AGY_PARSED:-}" ] && rm -f "$AGY_PARSED"
  [ -n "${CCSHIM_ENVELOPE:-}" ] && rm -f "$CCSHIM_ENVELOPE"
  [ -n "${GROK_BOUNDARY_LOG:-}" ] && rm -f -- "$GROK_BOUNDARY_LOG"
  [ -n "${SCRATCH_DIR:-}" ] && rm -rf -- "$SCRATCH_DIR"
  declare -F _reap_ccshim_env_dir >/dev/null 2>&1 && _reap_ccshim_env_dir
  reap_cnative_config_dir || true
  [ -n "${SCRATCH_CONFIG_DIR:-}" ] && rm -rf -- "$SCRATCH_CONFIG_DIR"
  [ -n "${SCRATCH_HOME:-}" ] && rm -rf -- "$SCRATCH_HOME"
  reap_sandbox_config_dir || true
  codex_notes_copyback || true
  declare -F nonclaude_home_deny_cleanup >/dev/null 2>&1 && nonclaude_home_deny_cleanup
  [ -n "${GATE_ARMED_SESSION:-}" ] && node "$SELF_DIR/per-turn-gate-arm.js" disarm --session "$GATE_ARMED_SESSION" >/dev/null 2>&1
  [ -n "${GATE_SETTINGS_FILE:-}" ] && rm -f "$GATE_SETTINGS_FILE"
  [ -n "${LOCAL_LEASE_HEARTBEAT_FILE:-}" ] && rm -f "$LOCAL_LEASE_HEARTBEAT_FILE"
  # Fail closed: claimed WO must get a terminal disposition; never swallow finalizer failures.
  # Parent that transferred claim to detached child must not mark WO failed on its EXIT.
  if [ -n "${_CONT_WO_CLAIMED_ROOT:-}" ] && [ "${_CONT_WO_PARENT_TRANSFERRED:-0}" != "1" ]; then
    if ! _cont_terminal_on_exit; then
      echo "dispatch-hetero: terminal finalizer failed closed on exit" >&2
      exit 1
    fi
    _CONT_WO_CLAIMED_ROOT=""
  fi
}
trap cleanup EXIT

local_lease_json() {
  if [ -n "${LOCAL_HEALTH_LEASE_JSON:-}" ]; then printf '%s' "$LOCAL_HEALTH_LEASE_JSON"; return; fi
  local granted=false released=false id=null detail=null
  [ "$LOCAL_LEASE_GRANTED" -eq 1 ] && granted=true
  [ "$LOCAL_LEASE_RELEASED" -eq 1 ] && released=true
  [ -z "$LOCAL_LEASE_ID" ] || id="\"$(_flat_json_escape "$LOCAL_LEASE_ID")\""
  [ -z "$LOCAL_LEASE_DETAIL" ] || detail="\"$(_flat_json_escape "$LOCAL_LEASE_DETAIL")\""
  if [ -n "$LOCAL_LEASE_HEARTBEAT_FILE" ] && [ -f "$LOCAL_LEASE_HEARTBEAT_FILE" ]; then
    LOCAL_LEASE_HEARTBEATS="$(awk '$0=="." {n++} END {print n+0}' "$LOCAL_LEASE_HEARTBEAT_FILE" 2>/dev/null)"
    LOCAL_LEASE_HEARTBEATS="${LOCAL_LEASE_HEARTBEATS:-0}"
    if [ -z "$LOCAL_LEASE_DETAIL" ] && grep -q '^missed$' "$LOCAL_LEASE_HEARTBEAT_FILE" 2>/dev/null; then
      LOCAL_LEASE_DETAIL="heartbeat_missed"
    fi
  fi
  printf '{"id":%s,"granted":%s,"status":%s,"heartbeats":%s,"released":%s,"detail":%s}' "$id" "$granted" "$LOCAL_LEASE_STATUS" "$LOCAL_LEASE_HEARTBEATS" "$released" "$detail"
}

local_lease_heartbeat_loop() {
  local interval="${AUTOPILOT_LOCAL_LEASE_TTL_S:-180}"
  interval=$((interval / 3)); [ "$interval" -gt 0 ] || interval=1
  while :; do
    sleep "$interval" &
    local sleep_pid=$!
    printf '%s\n' "$sleep_pid" > "$LOCAL_LEASE_HEARTBEAT_SLEEP_FILE"
    wait "$sleep_pid" || break
    if node "$SELF_DIR/lib/local-impl-slot.js" --lease-operation heartbeat --lease-url "$LOCAL_LEASE_URL" --lease-id "$LOCAL_LEASE_ID" --token-env "$LOCAL_LEASE_TOKEN_ENV" >/dev/null 2>&1; then
      printf '.\n' >> "$LOCAL_LEASE_HEARTBEAT_FILE"
    else
      printf 'missed\n' >> "$LOCAL_LEASE_HEARTBEAT_FILE"
    fi
  done
}

release_local_lease() {
  [ "$LOCAL_LEASE_GRANTED" -eq 1 ] || return 0
  local sleep_pid=""
  if [ -r "$LOCAL_LEASE_HEARTBEAT_SLEEP_FILE" ]; then
    IFS= read -r sleep_pid < "$LOCAL_LEASE_HEARTBEAT_SLEEP_FILE" || true
    if [[ "$sleep_pid" =~ ^[0-9]+$ ]] && kill -0 "$sleep_pid" 2>/dev/null && [ "$(cat "/proc/$sleep_pid/comm" 2>/dev/null)" = "sleep" ]; then
      kill "$sleep_pid" 2>/dev/null || true
    fi
  fi
  if [ -n "$LOCAL_LEASE_HEARTBEAT_PID" ]; then
    kill "$LOCAL_LEASE_HEARTBEAT_PID" 2>/dev/null || true
    wait "$LOCAL_LEASE_HEARTBEAT_PID" 2>/dev/null || true
    LOCAL_LEASE_HEARTBEAT_PID=""
  fi
  rm -f -- "$LOCAL_LEASE_HEARTBEAT_SLEEP_FILE"
  if [ "$LOCAL_LEASE_RELEASE_ATTEMPTED" -eq 0 ]; then
    LOCAL_LEASE_RELEASE_ATTEMPTED=1
    if node "$SELF_DIR/lib/local-impl-slot.js" --lease-operation release --lease-url "$LOCAL_LEASE_URL" --lease-id "$LOCAL_LEASE_ID" --token-env "$LOCAL_LEASE_TOKEN_ENV" >/dev/null 2>&1; then
      LOCAL_LEASE_RELEASED=1
    else
      LOCAL_LEASE_DETAIL="release_failed"
    fi
  fi
  return 0
}

usage() { awk 'NR>1 { if ($0 !~ /^#/) exit; print }' "$0" | sed 's/^# \{0,1\}//'; }

# shellcheck source=lib/json-emit.sh
. "$SELF_DIR/lib/json-emit.sh"
# shellcheck source=lib/gitconfig-containment.sh
. "$SELF_DIR/lib/gitconfig-containment.sh"
# shellcheck source=lib/dispatch-branch-ledger.sh
. "$SELF_DIR/lib/dispatch-branch-ledger.sh"
# shellcheck source=lib/worktree-intent.sh
. "$SELF_DIR/lib/worktree-intent.sh"
# shellcheck source=lib/grok-effort.sh
. "$SELF_DIR/lib/grok-effort.sh"
# shellcheck source=lib/cursor-model.sh
. "$SELF_DIR/lib/cursor-model.sh"
# shellcheck source=lib/agy-model-alias.sh
. "$SELF_DIR/lib/agy-model-alias.sh"
# shellcheck source=lib/agy-timeout.sh
. "$SELF_DIR/lib/agy-timeout.sh"
# shellcheck source=lib/runner-fallback-bin.sh
. "$SELF_DIR/lib/runner-fallback-bin.sh"
# shellcheck source=lib/codex-no-fast.sh
. "$SELF_DIR/lib/codex-no-fast.sh"
# shellcheck source=lib/local-sandbox-endpoint.sh
. "$SELF_DIR/lib/local-sandbox-endpoint.sh"

# agy_edit_only_directive <worktree> [edit-only 0|1] — the harness directive prepended to every
# agy task prompt. A FUNCTION, not an inline string, because the argv-ceiling guard has to measure
# the exact bytes that will be exec'd and it runs before the worktree exists; a second copy of
# this text would let the guard measure something the dispatch does not actually send.
# The absolute-worktree anchor is always sent. The no-shell / no-git paragraph is sent only in
# edit-only mode (--agy-edit-only): measured 2026-12-09, agy ran a short foreground test and its
# own local git commit in 4 of 4 runs without it (PM 01M9BER2FK).
agy_edit_only_directive() {
  local WT="$1" EDIT_ONLY="${2:-0}"
  printf '%s' "=== HARNESS DIRECTIVE (overrides any conflicting instruction in the task) ===
Your ABSOLUTE working directory is: $WT
Every file path in the task below resolves UNDER this directory. Convert every relative
path to absolute by prefixing it with '$WT/', and read/write ONLY absolute paths under
'$WT'. The files to edit ALREADY EXIST there. NEVER create a project, NEVER use a scratch
directory, NEVER use ~/.gemini, NEVER initialise a new git repo — edit the existing files
in place at '$WT'. (agy -p does not honor the process cwd, so this absolute anchor is the
only thing that points your edits at the real worktree instead of an invented scratch dir.)
"
  if [ "$EDIT_ONLY" = "1" ]; then
    printf '%s' "
You run in ONE non-interactive turn and you CANNOT wait for any background task. Therefore
do NOT use run_command / the shell AT ALL — no search, grep, find, ls, cat, install, build,
test, lint, or git. ANY shell command is moved to the background and your turn ends before
your edits are saved (that is the #1 cause of lost work here). Use ONLY your file read/edit
tools, on the exact paths named in the task. Make all file edits, then stop. The harness
commits your edits and a separate review verifies them — ignore any instruction below to
run build/test or to commit.
"
  else
    printf '%s' "
You run in ONE non-interactive turn. You MAY use the shell in the foreground for short
commands (search, a focused test, local git status/add/commit) inside '$WT'. Do NOT start
long-running or background commands (a full test suite, a server, a watcher): your turn can
end before they finish. You cannot reach any git remote (no fetch, pull or push); the refs
you need are already present. If you leave edits uncommitted, the harness commits them.
"
  fi
  printf '%s' "===

"
}

# Class A: flatten newlines before shared RFC escape (flatten stays VISIBLE here).
_flat_json_escape() { json_escape "$(printf '%s' "$1" | tr '\n' ' ')"; }

extract_json_value() {
  local key="" json=""
  if [ "$#" -eq 1 ]; then
    key="$1"
    json="$(cat)"
  else
    json="${1-}"
    key="${2-}"
  fi
  [ -n "$json" ] || return 1
  printf '%s' "$json" | node -e '
const fs = require("fs");
const key = process.argv[1];
const raw = fs.readFileSync(0, "utf8").trim();
let data;
try { data = JSON.parse(raw); } catch (e) { process.exit(1); }
const parts = key.split(".");
let cur = data;
for (const part of parts) {
  if (cur === null || typeof cur !== "object" || !Object.prototype.hasOwnProperty.call(cur, part)) {
    process.exit(2);
  }
  cur = cur[part];
}
if (cur === null || cur === undefined) process.exit(3);
if (typeof cur === "object") {
  process.stdout.write(JSON.stringify(cur));
} else {
  process.stdout.write(String(cur));
}
' "$key"
}

extract_last_json() {
  node -e '
const fs = require("fs");
const lines = fs.readFileSync(0, "utf8").split(/\r?\n/);
for (let i = lines.length - 1; i >= 0; i--) {
  const line = String(lines[i] || "").trim();
  if (!line) continue;
  try {
    JSON.parse(line);
    process.stdout.write(line);
    process.exit(0);
  } catch (e) {}
}
process.exit(1);
'
}

extract_file_json_value() {
  local path="$1" key="$2"
  node -e '
const fs = require("fs");
const path = process.argv[1];
const key = process.argv[2];
let data;
try { data = JSON.parse(fs.readFileSync(path, "utf8")); } catch (e) { process.exit(1); }
const parts = key.split(".");
let cur = data;
for (const part of parts) {
  if (cur === null || typeof cur !== "object" || !Object.prototype.hasOwnProperty.call(cur, part)) {
    process.exit(2);
  }
  cur = cur[part];
}
if (cur === null || cur === undefined) process.exit(3);
if (typeof cur === "object") {
  process.stdout.write(JSON.stringify(cur));
} else {
  process.stdout.write(String(cur));
}
' "$path" "$key"
}

read_contract_array_lines() { # $1=contract-json $2=dot-path
  local contract_path="$1" dot_path="$2"
  node -e '
const fs = require("fs");
const contractPath = process.argv[1];
const dotPath = process.argv[2];
const parts = String(dotPath || "").split(".").filter(Boolean);
let data;
try {
  data = JSON.parse(fs.readFileSync(contractPath, "utf8"));
} catch (e) {
  process.exit(1);
}
let cur = data;
for (const part of parts) {
  if (cur === null || typeof cur !== "object" || !Object.prototype.hasOwnProperty.call(cur, part)) {
    process.exit(0);
  }
  cur = cur[part];
}
if (!Array.isArray(cur)) process.exit(0);
for (const value of cur) {
  if (typeof value === "string") {
    console.log(value);
  }
}
' "$contract_path" "$dot_path"
}

json_array_to_lines() {
  local json=""
  if [ "$#" -ge 1 ]; then
    json="$1"
  else
    json="$(cat)"
  fi
  node -e '
const fs = require("fs");
const raw = fs.readFileSync(0, "utf8").trim();
if (!raw) process.exit(0);
let values;
try {
  values = JSON.parse(raw);
} catch (e) {
  process.exit(0);
}
if (!Array.isArray(values)) process.exit(0);
for (const value of values) {
  if (typeof value === "string") {
    console.log(value);
  }
}'
 <<< "$json"
}

json_array_first() {
  local json=""
  if [ "$#" -ge 1 ]; then
    json="$1"
  else
    json="$(cat)"
  fi
  node -e '
const fs = require("fs");
const raw = fs.readFileSync(0, "utf8").trim();
if (!raw) process.exit(0);
let values;
try {
  values = JSON.parse(raw);
} catch (e) {
  process.exit(0);
}
if (!Array.isArray(values) || values.length === 0) process.exit(0);
const value = values[0];
if (typeof value === "string") {
  process.stdout.write(value);
} else if (value !== undefined && value !== null) {
  process.stdout.write(String(value));
}
' <<< "$json"
}

normalize_timeout_seconds() {
  node -e '
const v = String(process.argv[1] || "").trim().toLowerCase();
if (!v) process.exit(1);
if (/^\d+$/.test(v)) {
  process.stdout.write(String(parseInt(v, 10)));
  process.exit(0);
}
if (/^\d+\s*s$/.test(v)) {
  process.stdout.write(String(parseInt(v.slice(0, -1), 10)));
  process.exit(0);
}
if (/^\d+\s*m$/.test(v)) {
  const m = parseInt(v, 10);
  process.stdout.write(String(m * 60));
  process.exit(0);
}
process.exit(2);
' "$1"
}

# dispatch_is_review_class — true when the dispatch is a read-only review seat.
# Checks: AUTOPILOT_DISPATCH_ROLE=reviewer (case-insensitive), or the first 30 lines of
# $PROMPT_FILE contain a line matching ^Role:[[:space:]]*reviewer (case-insensitive).
dispatch_is_review_class() {
  local role="${AUTOPILOT_DISPATCH_ROLE:-}"
  case "$role" in
    reviewer|Reviewer|REVIEWER) return 0 ;;
  esac
  # Also match case-insensitively for any casing.
  if printf '%s' "$role" | grep -qi '^reviewer$'; then return 0; fi
  local pf="${PROMPT_FILE:-}"
  [ -n "$pf" ] && [ -r "$pf" ] || return 1
  head -n 30 "$pf" | grep -qi '^[[:space:]]*Role:[[:space:]]*reviewer' && return 0
  return 1
}

# fleet_relay_step — SPAWN "$FLEET_RELAY_STEP" <ticket id> detached, ONCE per dispatch (relay
# plan § Autopilot; Fleet-Task 01MA7HJ529XH7T30KWVQ6XN7A5; review r1 fix round). Single
# executable, never a shell. MUST be called only AFTER both locks are released — cleanup() is
# the only call site: it calls this after _digest_lock_release and after the ticket-lock fd
# closes, so every terminal outcome AND every early refusal (ticket lane_busy, digest
# lane_busy, die_precondition, ...) lands on that one lock-free call (review r2: the digest
# lane_busy branch used to call inline while the parent still held the ticket flock — the
# child's fd close cannot release the parent's lock, and the inline FLEET_RELAY_DONE made
# cleanup skip the relay for good). The relay takes the ticket as its next step, so it must
# never observe this lane still holding the flock. Skips silently when the seam is unset, not an
# executable file, this process already spawned it (FLEET_RELAY_DONE), the seat is review-class
# (review/chain sub-steps never call the relay and never write relay state), a NON-FINAL
# redispatch re-exec stands down (AFTER_RUN_REEXEC=1 with no classified outcome: the re-exec
# chain replaces this process, the final process owns the one spawn), or no 26-char ticket id
# resolved (no id to hand over: skip, never block — the dispatch itself adds no requirement).
# The spawn: setsid (own session), stdin /dev/null, stdout+stderr to ONE log file, inherited
# fds closed (the exec closes HETERO_ORIG_STDERR and the two lock fds before exec), never
# waited on — the dispatch neither blocks on the relay nor can observe its rc (a failure or a
# long sleep changes NOTHING: no result change, no exit-code change; the log path goes to
# stderr as one relay_step_log= line). Seat/session identity vars are stripped from the
# relay's env (FLEET_SEAT FLEET_MEMBER FLEET_ADDRESS AUTOPILOT_FLEET_ADDRESS
# CLAUDE_SESSION_ID AUTOPILOT_SESSION_ID CLAUDE_CODE_SESSION_ID AUTOPILOT_CHILD_SESSION_ID
# CHILD_SESSION_ID) so the relay never inherits a wrong seat identity; FLEET_RELAY_STEP itself
# is unset in the relay's env (it is not a fleet-seat var the relay needs).
fleet_relay_step() {
  local seam="${FLEET_RELAY_STEP:-}"
  [ -n "$seam" ] || return 0
  [ "${FLEET_RELAY_DONE:-0}" -eq 1 ] && return 0
  [ -x "$seam" ] && [ ! -d "$seam" ] || return 0
  # Review/chain sub-steps are exempt (review r1 item C): the reviewer seat's dispatch is not
  # the ticket's implementation step, and a relay call from it would race the real one.
  dispatch_is_review_class && return 0
  if [ "${AFTER_RUN_REEXEC:-0}" -eq 1 ] && [ -z "${OUTCOME_STATUS:-}" ]; then
    return 0
  fi
  local ticket="${HETERO_FLEET_TASK_ID:-}"
  # Only a 26-char ULID is handed over; an unresolvable id means no call, never a block.
  [[ "$ticket" =~ ^[0-9A-HJKMNP-TV-Z]{26}$ ]] || return 0
  FLEET_RELAY_DONE=1
  local log="${FLEET_RELAY_LOG:-}"
  if [ -z "$log" ]; then
    log="$(mktemp -t "hetero-relay-${ticket}-XXXXXX" 2>/dev/null)" || {
      printf 'dispatch-hetero: relay_step_log mktemp failed; relay not called\n' >&"${HETERO_ORIG_STDERR:-2}"
      return 0
    }
    FLEET_RELAY_LOG="$log"
  fi
  # One stderr line naming the log (original stderr: later stages may point fd 2 elsewhere).
  printf 'dispatch-hetero: relay_step_log=%s\n' "$log" >&"${HETERO_ORIG_STDERR:-2}" || true
  # Detached spawn (review r1 item B): own session, stdin /dev/null, stdout+stderr to the log,
  # inherited fds closed (HETERO_ORIG_STDERR + the ticket lock fds — same close idiom the
  # end-sweep detached children use), backgrounded and NEVER waited: the dispatch does not
  # block on the relay and cannot observe its rc. The exec's redirections apply to the exec'd
  # process; the subshell's own fds stay closed across it.
  (
    [ -z "${_ticket_lock_fd:-}" ] || { exec {_ticket_lock_fd}>&-; } 2>/dev/null || true
    [ -z "${_ticket_meta_fd:-}" ] || { exec {_ticket_meta_fd}>&-; } 2>/dev/null || true
    [ -z "${HETERO_ORIG_STDERR:-}" ] || { exec {HETERO_ORIG_STDERR}>&-; } 2>/dev/null || true
    unset FLEET_SEAT FLEET_MEMBER FLEET_ADDRESS AUTOPILOT_FLEET_ADDRESS \
      CLAUDE_SESSION_ID AUTOPILOT_SESSION_ID CLAUDE_CODE_SESSION_ID \
      AUTOPILOT_CHILD_SESSION_ID CHILD_SESSION_ID
    exec setsid env -u FLEET_RELAY_STEP timeout 60 "$seam" "$ticket" </dev/null >>"$log" 2>&1
  ) &
  disown 2>/dev/null || true
  return 0
}

# dispatch_record_write_mode_mismatch — C6 (Fleet-Task 01MA1HY7AEYEPF35RGCFV7XERG). RECORD ONLY:
# compares what this round NEEDS with what the runner ACTUALLY runs under, and when they
# disagree stamps the manifest `mode_mismatch` object and prints ONE stderr warn line. No new
# exit code, no refusal, no behavior change — a mismatch never blocks the dispatch.
#
# Needs (write seat): the effective role is an implementer (AUTOPILOT_DISPATCH_ROLE, else the
# brief's `Role:` header field, default implementer), OR the brief asks for a commit (a
# case-insensitive `commit` word in its first 30 lines).
# Runner mode (cannot write): --sandbox read-only — the codex CLI's own policy replaces the
# write bypass (CODEX_RO_SANDBOX_ARG then carries `--sandbox read-only`; SANDBOX is the
# authoritative signal because that arm requires --runner codex). A bwrap sandbox binds `/`
# read-only with $WT writable, so a commit inside the worktree still lands: CONSISTENT, never
# a mismatch. A review-class seat (dispatch_is_review_class) is a readback, never a write seat.
# Sets DISPATCH_WRITE_MODE_MISMATCH_JSON (the manifest object, or empty when consistent) and
# warns once on stderr. Safe to call repeatedly; the whole check runs at most once per run.
dispatch_record_write_mode_mismatch() {
  [ "${DISPATCH_WRITE_MODE_MISMATCH_WARNED:-0}" -eq 1 ] && return 0
  DISPATCH_WRITE_MODE_MISMATCH_WARNED=1
  # A review-class seat is a readback: never a write seat, never a mismatch.
  dispatch_is_review_class && return 0
  # The runner side: the only cannot-write sandbox mode this rail can hand a worker.
  local runner_mode="" runner_name=""
  case "${SANDBOX:-off}" in
    read-only) runner_mode="sandbox read-only" ;;
    *) return 0 ;;
  esac
  # The needs side: an implementer role, or a brief that asks for a commit.
  local role="${AUTOPILOT_DISPATCH_ROLE:-}" needs=""
  if [ -z "$role" ]; then
    role="$(printf '%s' "${DISPATCH_BRIEF_HEADER_JSON:-null}" | sed -nE 's/.*"role"[[:space:]]*:[[:space:]]*"([^"]*)".*/\1/p')"
    [ -n "$role" ] || role="implementer"
  fi
  case "${role,,}" in implementer) needs="implementer role" ;; esac
  if [ -z "$needs" ]; then
    local pf="${PROMPT_FILE:-}"
    if [ -n "$pf" ] && [ -r "$pf" ] && head -n 30 "$pf" | grep -qiw 'commit'; then
      needs="brief asks to commit"
    fi
  fi
  [ -n "$needs" ] || return 0
  # Mismatch: the seat needs writes, the runner runs read-only. Record, warn, continue.
  # The runner name comes from the SAME IS_* derivation write_manifest uses, so the manifest's
  # own "runner" member and mode_mismatch.runner can never disagree.
  local runner="agy"
  [ "${IS_CODEX:-0}" -eq 1 ] && runner="codex"
  [ "${IS_GROK:-0}" -eq 1 ] && runner="grok"
  [ "${IS_CCSHIM:-0}" -eq 1 ] && runner="cc-shim"
  [ "${LOCAL_RUNNER:-0}" -eq 1 ] && runner="local"
  [ "${IS_PI:-0}" -eq 1 ] && runner="pi"
  [ "${IS_CURSOR:-0}" -eq 1 ] && runner="cursor"
  [ "${IS_OPENCODE:-0}" -eq 1 ] && runner="opencode"
  [ "${IS_KIMI:-0}" -eq 1 ] && runner="kimi"
  [ "${IS_QODER:-0}" -eq 1 ] && runner="qoderclicn"
  [ "${IS_CNATIVE:-0}" -eq 1 ] && runner="claude-native"
  runner_name="$runner"
  DISPATCH_WRITE_MODE_MISMATCH_JSON="{\"requested\": \"$(_flat_json_escape "$needs")\", \"runner_mode\": \"$(_flat_json_escape "$runner_mode")\", \"runner\": \"$(_flat_json_escape "$runner_name")\"}"
  WRITE_MODE_WARNED=1
  echo "dispatch-hetero: warn — dispatch requests $needs but the runner runs $runner_mode (runner: $runner_name); recorded as manifest mode_mismatch, dispatch continues" >&2
  return 0
}

# review_verdict_from_log — print the last VERDICT token from $LOG, or nothing.
# Matches: VERDICT:[[:space:]]*([A-Z][A-Z-]*)  (uppercase token only).
# Prints only the token (e.g. SHIP-AS-IS, FIX-THEN-SHIP, REJECT). No log content.
review_verdict_from_log() {
  local log="${LOG:-}"
  [ -n "$log" ] && [ -r "$log" ] || return 0
  grep -oE 'VERDICT:[[:space:]]*[A-Z][A-Z-]*' "$log" | tail -n 1 | sed -E 's/^VERDICT:[[:space:]]*//' || true
}

# task_fail_line_mode STATUS [ERROR] — one table for the 實作 fail line.
# counted: implementer delivery (no output, question, verify red, timeout, dirty).
# uncounted: engine down, endpoint, quota, seat full, lock, precondition, base move, in-script fallback.
# skip: committed after verify passed, verify_timeout (the work landed; the check was
#       cut short by a slow environment, so there is no delivery to fail), or any
#       other exit-0 success.
task_fail_line_mode() {
  local status="${1:-}" err="${2:-}"
  case "$status" in
    committed|attached|consumed) printf '%s' skip; return 0 ;;
    verify_timeout) printf '%s' skip; return 0 ;;
    # Preflight refusals (_pf_refuse) stop before any engine runs: not an implementation
    # failure, so no [fail:實作] line and no strike (PM 01M9PG7V95).
    already_merged) printf '%s' skip; return 0 ;;
  esac
  if [ "$status" = "no_op" ] && [ "${OUTCOME_EXIT:-1}" = "0" ]; then
    printf '%s' skip
    return 0
  fi
  case "$status" in
    engine_unavailable|precondition_failed|capability_refused|blocked|refused|already_merged)
      printf '%s' uncounted
      return 0
      ;;
  esac
  case "$err" in
    *'main checkout mutated'*|*'no_free_slot'*|*'resource_budget'*)
      printf '%s' uncounted
      return 0
      ;;
  esac
  if [ "${AUTOPILOT_HETERO_FELL_BACK:-}" = "1" ] && [ "${OUTCOME_DISPATCHER_CALLED:-1}" = "0" ]; then
    printf '%s' uncounted
    return 0
  fi
  case "$status" in
    no_op|question_suspected|verify_failed|dirty|failure|failed|secret_in_diff|scope_violation|target_precommit_failed|boundary_rejected)
      printf '%s' counted
      return 0
      ;;
  esac
  printf '%s' uncounted
}

# Best-effort fleet fail line. Never writes stdout and never changes the caller's exit.
# AUTOPILOT_TASK_FAIL_WRITE=0 skips. AUTOPILOT_STAGE_EVENT_JS overrides the CLI path.
_task_fail_note() {
  if [ -n "${HETERO_ORIG_STDERR:-}" ]; then
    printf '%s\n' "$1" >&"$HETERO_ORIG_STDERR" 2>/dev/null || printf '%s\n' "$1" >&2
  else
    printf '%s\n' "$1" >&2
  fi
}

record_task_fail_line() { # $1 kind (status/reason as already emitted)  $2 detail  $3 error text
  [ "${AUTOPILOT_TASK_FAIL_WRITE:-1}" = "0" ] && return 0
  local task="${FLEET_TASK_ARG:-${HETERO_FLEET_TASK_ID:-${AUTOPILOT_FLEET_TASK:-}}}"
  [ -n "$task" ] || return 0
  # Review-class + no_op + verdict: write a [review] line, not a fail line.
  if [ "$1" = "no_op" ] && dispatch_is_review_class; then
    local _rv
    _rv="$(review_verdict_from_log)"
    if [ -n "$_rv" ]; then
      local js="${AUTOPILOT_STAGE_EVENT_JS:-$SELF_DIR/lib/stage-event.js}"
      if [ -f "$js" ]; then
        local engine event rc
        engine="$(current_runner_name)/${MODEL:-}"
        event="${DISPATCH_RUN_ID:-unknown}"
        rc=0
        timeout 10 node "$js" review --task "$task" --engine "$engine" --event "$event" --verdict "$_rv" >/dev/null 2>/dev/null || rc=$?
        [ "$rc" -ne 0 ] && _task_fail_note "dispatch-hetero: review line not written (rc $rc)"
      fi
      return 0
    fi
  fi
  # A --fleet-readonly dispatch is a read-only readback: no_op is the normal result
  # (nothing to commit), so it writes no [fail:實作/…] line at all.
  if [ "${FLEET_READONLY:-0}" -eq 1 ] && [ "$1" = "no_op" ]; then
    return 0
  fi
  local mode
  mode="$(task_fail_line_mode "$1" "${3:-}")" || return 0
  [ "$mode" = "skip" ] && return 0
  # The fail line always carries a reason (fleet 01M9PJ17S9AGZKT9KGARFA7MSH): when no detail was
  # passed, fall back to the error text's first line (truncated); only both empty writes no --detail.
  local detail="${2:-}"
  if [ -z "$detail" ]; then
    detail="${3:-}"
    detail="${detail%%$'\n'*}"
    detail="${detail:0:200}"
  fi
  local js="${AUTOPILOT_STAGE_EVENT_JS:-$SELF_DIR/lib/stage-event.js}"
  if [ ! -f "$js" ]; then
    _task_fail_note "dispatch-hetero: task fail line not written (stage-event missing)"
    return 0
  fi
  local engine event flag rc
  engine="$(current_runner_name)/${MODEL:-}"
  event="${DISPATCH_RUN_ID:-unknown}"
  flag="--counted"
  [ "$mode" = "uncounted" ] && flag="--uncounted"
  rc=0
  if [ -n "$detail" ]; then
    timeout 10 node "$js" fail --task "$task" --phase "實作" --kind "$1" --engine "$engine" --event "$event" "$flag" --detail "$detail" >/dev/null 2>/dev/null || rc=$?
  else
    timeout 10 node "$js" fail --task "$task" --phase "實作" --kind "$1" --engine "$engine" --event "$event" "$flag" >/dev/null 2>/dev/null || rc=$?
  fi
  if [ "$rc" -ne 0 ]; then
    _task_fail_note "dispatch-hetero: task fail line not written (rc $rc)"
  fi
  return 0
}

# no_op_kind <notes_file> <last_message> — classify a status=no_op outcome (PM 01M9K9EM79K96S5PTNVZQ6WQER).
# The worker marks the kind with a line-leading `NO_OP: already_equivalent` or `NO_OP: refused <reason>`
# in its evidence notes or last message; a mid-line mention (e.g. prose "maybe NO_OP: refused") never
# counts — the markers must sit at line start. Sealed zero-diff is classified before this runs (see
# classify_outcome), so this function only handles the non-sealed cases. Echoes already_equivalent |
# refused | unclassified. Extracted verbatim by hooks/tests/dispatch-hetero-no-op-kind.test.sh.
_no_op_kind() {
  local notes="${1:-}" last_msg="${2:-}" combined=""
  if [ -n "$notes" ] && [ -r "$notes" ]; then
    combined="$(cat -- "$notes" 2>/dev/null || true)
$combined"
  fi
  combined="$combined
$last_msg"
  if printf '%s\n' "$combined" | grep -qE '^NO_OP:[[:space:]]*already_equivalent\b'; then
    printf 'already_equivalent'
  elif printf '%s\n' "$combined" | grep -qE '^NO_OP:[[:space:]]*refused\b'; then
    printf 'refused'
  else
    printf 'unclassified'
  fi
}

# emit_result_usage_json [status] — the usage object of the result JSON, as one compact
# line: `null` or a single-line JSON object. emit() prints it verbatim as the result's
# "usage"; manifest_stamp_usage stamps the same object into the manifest sidecar. Both
# read the HARNESS-owned channels only (agy's validated native envelope, the cc-shim
# envelope file, dispatch-status.js --usage-only over the declared log format) — never
# worker self-report. The AGENT_EXIT==0 gate and the single-line-object shape check are
# emit()'s contract; the status argument lets the manifest stamp skip the parse on the
# fail-soft early-result paths (precondition/capability/engine_unavailable), where no
# worker ran and the result JSON already carries "usage": null. Any failure ⇒ null.
emit_result_usage_json() {
  local usage_json="null"
  case "${1:-}" in
    precondition_failed|capability_refused|engine_unavailable|resource_budget_exhausted) printf 'null\n'; return 0 ;;
  esac
  if [ "${AGENT_EXIT:-1}" -eq 0 ] && [ -n "${LOG:-}" ] && [ -r "${LOG:-/nonexistent}" ] \
     && [ -r "$SELF_DIR/dispatch-status.js" ] && command -v node >/dev/null 2>&1; then
    if [ "${IS_CODEX:-0}" -eq 0 ] && [ "${IS_GROK:-0}" -eq 0 ] \
       && [ "${IS_CCSHIM:-0}" -eq 0 ] && [ "${IS_PI:-0}" -eq 0 ] \
       && [ "${IS_CURSOR:-0}" -eq 0 ] \
       && [ "${IS_OPENCODE:-0}" -eq 0 ] && [ "${IS_KIMI:-0}" -eq 0 ] && [ "${IS_QODER:-0}" -eq 0 ] && [ "${IS_CNATIVE:-0}" -eq 0 ]; then
      usage_json="${AGY_USAGE_JSON:-null}"
    elif [ "${IS_CCSHIM:-0}" -eq 1 ]; then
      local _ccs_out
      _ccs_out="$(node - "${CCSHIM_ENVELOPE:-}" <<'NODE'
const fs = require('fs');
const p = process.argv[2];
let raw;
try { raw = fs.readFileSync(p, 'utf8'); } catch { console.log('null\nnull'); process.exit(0); }
let doc;
try { doc = JSON.parse(raw); } catch { console.log('null\nnull'); process.exit(0); }
if (!doc || typeof doc !== 'object' || Array.isArray(doc) || doc.type !== 'result') {
  console.log('null\nnull'); process.exit(0);
}
const u = doc.usage;
if (!u || typeof u !== 'object' || Array.isArray(u)) { console.log('null\nnull'); process.exit(0); }
const keys = ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'];
const pick = (k, miss) => (Number.isInteger(u[k]) && u[k] >= 0 ? u[k] : miss);
const zero = {}; const raw0 = {};
for (const k of keys) { zero[k] = pick(k, 0); raw0[k] = pick(k, null); }
console.log(JSON.stringify(zero));
console.log(JSON.stringify(raw0));
NODE
)" || _ccs_out="null"
      usage_json="$(printf '%s\n' "$_ccs_out" | sed -n 1p)"
    else
      local log_format="plain"
      [ "${IS_CODEX:-0}" -eq 1 ] && log_format="codex-chrome"
      [ "${IS_GROK:-0}" -eq 1 ] && log_format="jsonl"
      [ "${IS_PI:-0}" -eq 1 ] && log_format="pi-rpc"
      usage_json="$(node "$SELF_DIR/dispatch-status.js" --log "$LOG" --format "$log_format" --usage-only 2>/dev/null)" || usage_json="null"
    fi
    case "$usage_json" in
      '{'*'}') ;;   # single-line JSON object — accepted
      *) usage_json="null" ;;
    esac
  fi
  printf '%s\n' "$usage_json"
}

# emit_result_ledger_usage_json — cc-shim only: line 2 of the envelope reader, the
# ledger usage with missing keys null (unknown is null, never guessed). "" elsewhere;
# the caller's ${var:+...} keeps the dispatch-usage.js writer's contract unchanged.
emit_result_ledger_usage_json() {
  [ "${IS_CCSHIM:-0}" -eq 1 ] || return 0
  local _ccs_out
  _ccs_out="$(node - "${CCSHIM_ENVELOPE:-}" <<'NODE'
const fs = require('fs');
const p = process.argv[2];
let raw;
try { raw = fs.readFileSync(p, 'utf8'); } catch { console.log('null\nnull'); process.exit(0); }
let doc;
try { doc = JSON.parse(raw); } catch { console.log('null\nnull'); process.exit(0); }
if (!doc || typeof doc !== 'object' || Array.isArray(doc) || doc.type !== 'result') {
  console.log('null\nnull'); process.exit(0);
}
const u = doc.usage;
if (!u || typeof u !== 'object' || Array.isArray(u)) { console.log('null\nnull'); process.exit(0); }
const keys = ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'];
const pick = (k, miss) => (Number.isInteger(u[k]) && u[k] >= 0 ? u[k] : miss);
const zero = {}; const raw0 = {};
for (const k of keys) { zero[k] = pick(k, 0); raw0[k] = pick(k, null); }
console.log(JSON.stringify(zero));
console.log(JSON.stringify(raw0));
NODE
)" || _ccs_out="null"
  printf '%s\n' "$_ccs_out" | sed -n 2p
}

# manifest_stamp_usage <status> — record the run's token usage on the manifest sidecar
# (the "usage" key: the SAME object the result JSON carries, null before any usage is
# known). classify_outcome's manifest_finalize stamps final_status BEFORE emit() parses
# usage, so this second write (write_manifest, idempotent) is what lands the numbers;
# both paths call it right after emit: inline (parent shell) and the detached child.
# Best-effort like every manifest write — a failure never changes the result or exit.
manifest_stamp_usage() {
  [ "${AUTOPILOT_DISPATCH_MANIFEST:-1}" = "0" ] && return 0
  [ -n "${DISPATCH_RUN_ID:-}" ] || return 0
  local usage_json; usage_json="$(emit_result_usage_json "${1:-}")" || usage_json="null"
  MANIFEST_RESULT_USAGE_JSON="$usage_json"
  write_manifest
  return 0
}

emit() { # status commit files ins del worktree error
  # Identity containment rail (shared emit path — every outcome): compare post-run
  # consuming-repo user.name/email to the pre-run snapshot; restore + flag on drift.
  # A bare `git config user.*` inside a worktree writes through the shared .git/config.
  # Always use git -C "$IDENTITY_REPO_ROOT" so restore does not depend on dispatcher cwd.
  if [ -n "${IDENTITY_REPO_ROOT:-}" ]; then
    local post_name post_email
    # --local: shared .git/config is local scope; empty pre restores inheritance via --unset.
    post_name="$(git -C "$IDENTITY_REPO_ROOT" config --local user.name 2>/dev/null || true)"
    post_email="$(git -C "$IDENTITY_REPO_ROOT" config --local user.email 2>/dev/null || true)"
    if [ "$post_name" != "$IDENTITY_PRE_NAME" ] || [ "$post_email" != "$IDENTITY_PRE_EMAIL" ]; then
      IDENTITY_DRIFT=1
      # Explicit if/else — never fall through to --unset when a non-empty set fails.
      if [ -n "$IDENTITY_PRE_NAME" ]; then
        git -C "$IDENTITY_REPO_ROOT" config --local user.name "$IDENTITY_PRE_NAME" \
          || echo "WARNING: identity restore failed — could not set local user.name" >&2
      else
        git -C "$IDENTITY_REPO_ROOT" config --local --unset user.name 2>/dev/null || true
      fi
      if [ -n "$IDENTITY_PRE_EMAIL" ]; then
        git -C "$IDENTITY_REPO_ROOT" config --local user.email "$IDENTITY_PRE_EMAIL" \
          || echo "WARNING: identity restore failed — could not set local user.email" >&2
      else
        git -C "$IDENTITY_REPO_ROOT" config --local --unset user.email 2>/dev/null || true
      fi
      echo "WARNING: identity drift detected — worker changed the consuming repo's git identity; restored the original values" >&2
    fi
    # Denylist rail (hooksPath, credential.*, remote urls, …). Same shared .git/config.
    # Re-source so a detached child, which serializes emit but not every helper, still has it.
    # shellcheck source=lib/gitconfig-containment.sh
    [ -r "$SELF_DIR/lib/gitconfig-containment.sh" ] && . "$SELF_DIR/lib/gitconfig-containment.sh"
    if [ -n "${GITCONFIG_SNAPSHOT_FILE:-}" ] && [ -f "${GITCONFIG_SNAPSHOT_FILE:-}" ]; then
      local gc_keys="" gc_oneline="" gc_rc=0
      gc_keys="$(gitconfig_containment_restore "$IDENTITY_REPO_ROOT" "$GITCONFIG_SNAPSHOT_FILE")" || gc_rc=$?
      rm -f -- "$GITCONFIG_SNAPSHOT_FILE"
      GITCONFIG_SNAPSHOT_FILE=""
      if [ "$gc_rc" -ne 0 ]; then
        GITCONFIG_RESTORE_FAILED=1
      fi
      if [ -n "$gc_keys" ]; then
        GITCONFIG_DRIFT_KEYS="$gc_keys"
        if [ "$gc_rc" -eq 0 ]; then
          gc_oneline="${gc_keys//$'\n'/ }"
          echo "WARNING: git config drift detected — worker changed: ${gc_oneline}; restored the original values except keys kept by the allowlist (see AUDIT lines)" >&2
        fi
      fi
    fi
  fi
  local commit_json="null" wt_json="null" err_json="null" orphan_json="null"
  local provider_session_json="null" provider_reused_json="false" worktree_reused_json="false"
  local retention_lease_json="null"
  [ -n "${2:-}" ] && commit_json="\"$2\""
  [ -n "${6:-}" ] && wt_json="\"$(_flat_json_escape "$6")\""
  [ -n "${7:-}" ] && err_json="\"$(_flat_json_escape "$7")\""
  [ -n "${OUTCOME_ORPHAN:-}" ] && orphan_json="\"$(_flat_json_escape "$OUTCOME_ORPHAN")\""
  [ -n "${PROVIDER_SESSION_ID:-}" ] \
    && provider_session_json="\"$(_flat_json_escape "$PROVIDER_SESSION_ID")\""
  [ "${PROVIDER_SESSION_REUSED:-0}" -eq 1 ] && provider_reused_json="true"
  [ "${WORKTREE_REUSED:-0}" -eq 1 ] && worktree_reused_json="true"
  if [ -n "${RETENTION_OWNER:-}" ] \
    && [[ "${RETENTION_REASON_SHA256:-}" =~ ^[0-9a-f]{64}$ ]] \
    && [[ "${RETENTION_EXPIRES_AT:-}" =~ ^[1-9][0-9]*$ ]]; then
    retention_lease_json="$(printf \
      '{"owner":"%s","reason_sha256":"%s","expires_at":%s}' \
      "$(_flat_json_escape "$RETENTION_OWNER")" \
      "$RETENTION_REASON_SHA256" "$RETENTION_EXPIRES_AT")"
  fi
  local strict_unit_json="null" strict_contract_sha_json="null" strict_spec_sha_json="null" strict_go_json="null"
  if [ "${STRICT_CONTRACT_RESULT_FIELDS:-0}" -eq 1 ]; then
    [ -n "${STRICT_UNIT_ID:-}" ] && strict_unit_json="\"$(_flat_json_escape "$STRICT_UNIT_ID")\""
    [ -n "${STRICT_CONTRACT_SHA:-}" ] && strict_contract_sha_json="\"$(_flat_json_escape "$STRICT_CONTRACT_SHA")\""
    [ -n "${STRICT_SPEC_SHA:-}" ] && strict_spec_sha_json="\"$(_flat_json_escape "$STRICT_SPEC_SHA")\""
    [ -n "${STRICT_GO:-}" ] && strict_go_json="\"$(_flat_json_escape "$STRICT_GO")\""
  fi
  local runner="agy"
  [ "${IS_CODEX:-0}" -eq 1 ] && runner="codex"
  [ "${IS_GROK:-0}" -eq 1 ] && runner="grok"
  [ "${IS_CCSHIM:-0}" -eq 1 ] && runner="cc-shim"
  [ "${IS_PI:-0}" -eq 1 ] && runner="pi"
  [ "${IS_CURSOR:-0}" -eq 1 ] && runner="cursor"
  [ "${IS_OPENCODE:-0}" -eq 1 ] && runner="opencode"
  [ "${IS_KIMI:-0}" -eq 1 ] && runner="kimi"
  [ "${IS_QODER:-0}" -eq 1 ] && runner="qoderclicn"
  [ "${IS_CNATIVE:-0}" -eq 1 ] && runner="claude-native"
  [ "${LOCAL_RUNNER:-0}" -eq 1 ] && runner="local"
  local contained_json="false"; [ "${CONTAINED:-0}" -eq 1 ] && contained_json="true"
  # --- observability fields (ADDITIVE; consumers tolerate unknown fields — implementer.js
  # validates required-field presence, not a closed set). usage is parsed from the HARNESS
  # event stream in $LOG by dispatch-status.js (--usage-only prints ONE line: an object or
  # `null`, never fails) — NOT worker self-report. Any parse/node failure ⇒ null.
  local run_id_json="null"
  [ -n "${DISPATCH_RUN_ID:-}" ] && run_id_json="\"$(_flat_json_escape "$DISPATCH_RUN_ID")\""
  local usage_json ledger_usage_json="" num_turns_json="null"
  # Same parse manifest_stamp_usage stamps into the manifest — one implementation
  # (emit_result_usage_json), so the result JSON and the manifest sidecar can never
  # disagree about this run's token usage.
  usage_json="$(emit_result_usage_json "$1")"
  ledger_usage_json="$(emit_result_ledger_usage_json)"
  # Shape gate (review MUST-FIX): usage must be a single-line JSON object or `null` —
  # anything else (e.g. an empty string from an early-return path) would make the result
  # JSON invalid. When usage is not an object, the ledger row gets no usage either.
  case "$usage_json" in
    '{'*'}') ;;
    *) usage_json="null"; ledger_usage_json="" ;;
  esac
  # num_turns for the two `claude -p --output-format json` runners (cc-shim,
  # claude-native): the CLI's own count, read from the HARNESS-owned envelope
  # $CCSHIM_ENVELOPE — same trust boundary as the cc-shim usage read above
  # (captured by this script, unreachable from the worker). Missing file, bad
  # JSON, a non-result document or a non-integer num_turns all keep it null.
  # claude-native's usage stays on its plain-log channel above; only num_turns
  # comes from the envelope here.
  if [ "${IS_CCSHIM:-0}" -eq 1 ] || [ "${IS_CNATIVE:-0}" -eq 1 ]; then
    num_turns_json="$(node - "${CCSHIM_ENVELOPE:-}" <<'NODE'
const fs = require('fs');
const p = process.argv[2];
let doc;
try { doc = JSON.parse(fs.readFileSync(p, 'utf8')); } catch { process.stdout.write('null'); process.exit(0); }
if (!doc || typeof doc !== 'object' || Array.isArray(doc) || doc.type !== 'result') { process.stdout.write('null'); process.exit(0); }
const t = doc.num_turns;
process.stdout.write(Number.isInteger(t) && t >= 0 ? String(t) : 'null');
NODE
    )" || num_turns_json="null"
    case "$num_turns_json" in
      ''|*[!0-9]*) num_turns_json="null" ;;
    esac
  fi
  local wall_json="null"
  [ -n "${DISPATCH_STARTED_EPOCH:-}" ] && wall_json="$(( $(date +%s) - DISPATCH_STARTED_EPOCH ))"
  local duplex_json="null"
  [ "${IS_PI:-0}" -eq 1 ] && duplex_json="\"rpc\""
  local strict_fields=""
  if [ "${STRICT_CONTRACT_RESULT_FIELDS:-0}" -eq 1 ]; then
    strict_fields=", \"unit_id\": $strict_unit_json, \"contract_sha256\": $strict_contract_sha_json, \"spec_sha256\": $strict_spec_sha_json, \"go\": $strict_go_json"
    if [ -n "${STRICT_ENGINE_ASSURANCE:-}" ]; then
      strict_fields+=", \"engine_assurance\": \"$(_flat_json_escape "$STRICT_ENGINE_ASSURANCE")\""
    fi
  fi
  local campaign_fields=""
  if [ "${CAMPAIGN_PROJECTION_BOUND:-0}" -eq 1 ]; then
    campaign_fields=", \"campaign_contract_sha256\": \"$(_flat_json_escape "$CAMPAIGN_CONTRACT_SHA256")\", \"unit_contract_sha256\": \"$(_flat_json_escape "$STRICT_CONTRACT_SHA")\""
  fi
  local strict_boundary_fields=""
  if [ "${STRICT_CONTRACT_RESULT_FIELDS:-0}" -eq 1 ] && [ "$1" = "committed" ] && [ "${STRICT_POSTCHECK_OK:-0}" -eq 1 ]; then
    strict_boundary_fields=', "boundary": "ok", "acceptance": "ok"'
  fi
  # First-class boundary_rejected outcome: parseable reason + candidate ref, never
  # collapsed into unknown/mutation_failed. Possibly-effectful tips stay attached.
  local boundary_reject_fields=""
  if [ "$1" = "boundary_rejected" ]; then
    local boundary_reason_json="null" boundary_code_json="\"scope_or_budget_boundary\""
    local possibly_effectful_json="false"
    [ -n "${7:-}" ] && boundary_reason_json="\"$(_flat_json_escape "$7")\""
    [ -n "${2:-}" ] && possibly_effectful_json="true"
    if [ -n "${HANDS_BOUNDARY_CODE:-}" ]; then
      # Structured code from the hands gates. The substring scan below reads the whole error
      # text, which carries filenames the worker chose (round 5, 2026-09-13).
      boundary_code_json="\"${HANDS_BOUNDARY_CODE}\""
    else
    case "${7:-}" in
      *'outside sealed output surface'*) boundary_code_json="\"unauthorized_output_path\"" ;;
      *'missing from changed files'*) boundary_code_json="\"required_output_missing\"" ;;
      *'violates scope'*) boundary_code_json="\"scope_violation\"" ;;
      *'budget exceeded'*) boundary_code_json="\"budget_exceeded\"" ;;
      *'missing scope allow'*) boundary_code_json="\"scope_misconfigured\"" ;;
    esac
    fi
    boundary_reject_fields="$(printf \
      ', "boundary": "rejected", "boundary_code": %s, "boundary_reason": %s, "candidate_ref": %s, "possibly_effectful": %s, "mutation_failed": false, "unknown_status": false' \
      "$boundary_code_json" "$boundary_reason_json" "$commit_json" "$possibly_effectful_json")"
  fi
  local secret_reject_fields=""
  if [ "$1" = "secret_in_diff" ]; then
    secret_reject_fields=", \"secret_files\": ${WRAPPER_SECRET_FILES_JSON:-[]}"
  fi
  local scope_reject_fields=""
  if [ "$1" = "scope_violation" ]; then
    scope_reject_fields=", \"outside_scope_files\": ${WRAPPER_SCOPE_OUTSIDE_JSON:-[]}"
  fi
  # ADDITIVE identity_drift — only when the rail detected a mutation (clean runs omit the key).
  local identity_fields=""
  if [ "${IDENTITY_DRIFT:-0}" -eq 1 ]; then
    identity_fields=', "identity_drift": true'
  fi
  if [ -n "${GITCONFIG_DRIFT_KEYS:-}" ]; then
    local gc_json="" gc_line="" gc_first=1
    while IFS= read -r gc_line; do
      [ -n "$gc_line" ] || continue
      if [ "$gc_first" -eq 1 ]; then gc_first=0; else gc_json="$gc_json, "; fi
      gc_json="$gc_json\"$(json_escape "$gc_line")\""
    done <<< "${GITCONFIG_DRIFT_KEYS}"
    identity_fields="${identity_fields}, \"gitconfig_drift\": [${gc_json}]"
  fi
  if [ "${GITCONFIG_RESTORE_FAILED:-0}" -eq 1 ]; then
    identity_fields="${identity_fields}, \"gitconfig_restore_failed\": true"
  fi
  local provider_error_fields=""
  if [ "$1" = "engine_unavailable" ] && [ -n "${PROVIDER_ERROR_RUNNER:-}" ] \
     && [ -n "${PROVIDER_ERROR_FIELD:-}" ] && [[ "${PROVIDER_ERROR_STATUS:-}" =~ ^[0-9]+$ ]]; then
    provider_error_fields="$(printf ', "provider_error": {"source":"harness_structured","runner":"%s","http_status":%s,"field":"%s"}' \
      "$(_flat_json_escape "$PROVIDER_ERROR_RUNNER")" "$PROVIDER_ERROR_STATUS" "$(_flat_json_escape "$PROVIDER_ERROR_FIELD")")"
  fi
  # error_category is classify-error TEXT matching (CLASSIFIED_ERROR). Diagnostic
  # only: it must never decide harness-owned. Harness-owned continues to use only
  # provider_error with source harness_structured. Empty, unset, and the "unknown"
  # sentinel (no text match) stay null. Paths that emit before classification
  # therefore publish null.
  local error_category_json="null"
  if [ -n "${CLASSIFIED_ERROR:-}" ] && [ "$CLASSIFIED_ERROR" != "unknown" ]; then
    error_category_json="\"$(_flat_json_escape "$CLASSIFIED_ERROR")\""
  fi
  local unavail_reason_fields=""
  if [ "$1" = "engine_unavailable" ] && [ -n "${ENGINE_UNAVAIL_REASON:-}" ]; then
    unavail_reason_fields=", \"reason\": \"$(_flat_json_escape "$ENGINE_UNAVAIL_REASON")\""
    if [ -n "${ENGINE_UNAVAIL_DETAIL:-}" ]; then
      unavail_reason_fields="$unavail_reason_fields, \"detail\": \"$(_flat_json_escape "$ENGINE_UNAVAIL_DETAIL")\""
    fi
  fi
  local agent_last_suffix=""
  if [ "$1" = "no_op" ] && [ "${CLASSIFIED_ERROR:-}" = "agent_declined" ]; then
    agent_last_suffix="$(AGENT_LAST_MESSAGE="${AGENT_LAST_MESSAGE:-}" node -e 'process.stdout.write(", \"agent_last_message\": " + JSON.stringify(process.env.AGENT_LAST_MESSAGE ?? ""))')"
  fi
  # no_op_kind rides ONLY on status=no_op (PM 01M9K9EM79K96S5PTNVZQ6WQER): the worker's
  # already_equivalent vs refused markers in its evidence notes / last message, classified
  # by _no_op_kind. Sealed zero-diff is set explicitly by classify_outcome (its dispatcher
  # never ran, so there is no notes file to read) and wins over any text match.
  local no_op_kind_suffix=""
  if [ "$1" = "no_op" ]; then
    local _nok_kind="${OUTCOME_NO_OP_KIND:-}"
    if [ -z "$_nok_kind" ] || [ "$_nok_kind" = "unclassified" ]; then
      local _nok_notes="${AUTOPILOT_EVIDENCE_NOTES:-}"
      [ -n "$_nok_notes" ] || _nok_notes="${EVIDENCE_NOTES_PATH:-}"
      _nok_kind="$(_no_op_kind "$_nok_notes" "${AGENT_LAST_MESSAGE:-}" 2>/dev/null || printf 'unclassified')"
    fi
    no_op_kind_suffix=", \"no_op_kind\": \"${_nok_kind:-unclassified}\""
  fi
  local timeout_fields=""
  local emit_timeout_secs=""
  local timed_out_json="false" timeout_enforced_json="false"
  [ "${WORKER_TIMED_OUT:-0}" -eq 1 ] && timed_out_json="true"
  [ -n "${TIMEOUT_SOURCE:-}" ] && timeout_enforced_json="true"
  [ "${WATCHDOG_DISARMED:-0}" -eq 1 ] && timeout_enforced_json="false"
  emit_timeout_secs="$(normalize_timeout_seconds "${TIMEOUT:-}" 2>/dev/null || true)"
  timeout_fields=", \"timed_out\": $timed_out_json, \"timeout_enforced\": $timeout_enforced_json"
  # The limits actually adopted for this run and where each came from (flag / default_local /
  # env / default). The watchdog re-resolves (size precheck, detach), so read the resolved
  # seconds when present; the source is fixed at resolution time.
  local _emit_idle_secs="${WATCHDOG_IDLE_S:-$(normalize_timeout_seconds "${IDLE_TIMEOUT:-5m}" 2>/dev/null || true)}"
  local _emit_hard_secs="${WATCHDOG_HARD_S:-$(normalize_timeout_seconds "${HARD_TIMEOUT:-4h}" 2>/dev/null || true)}"
  local _emit_idle_src="${IDLE_TIMEOUT_SOURCE:-default}" _emit_hard_src="${HARD_TIMEOUT_SOURCE:-default}"
  [[ "$_emit_idle_secs" =~ ^[0-9]+$ ]] || _emit_idle_secs="null"
  [[ "$_emit_hard_secs" =~ ^[0-9]+$ ]] || _emit_hard_secs="null"
  timeout_fields="$timeout_fields, \"idle_timeout_seconds\": $_emit_idle_secs, \"idle_timeout_source\": \"$(_flat_json_escape "$_emit_idle_src")\", \"hard_timeout_seconds\": $_emit_hard_secs, \"hard_timeout_source\": \"$(_flat_json_escape "$_emit_hard_src")\""
  if [ "$timed_out_json" = "true" ]; then
    local _tk="${WORKER_TIMEOUT_KIND:-idle}"
    case "$_tk" in hard|idle) ;; *) _tk="idle" ;; esac
    local _kel="${KILLED_ELAPSED_S:-0}" _kago="${KILLED_LAST_PROGRESS_S:-0}"
    [[ "$_kel" =~ ^[0-9]+$ ]] || _kel=0
    [[ "$_kago" =~ ^[0-9]+$ ]] || _kago=0
    timeout_fields="$timeout_fields, \"timeout_kind\": \"$_tk\", \"candidate_ref\": $commit_json, \"killed_at\": {\"elapsed_s\": $_kel, \"last_progress_s_ago\": $_kago, \"signal\": \"$_tk\"}"
  fi
  [ "${COMMIT_QUIET_ENDED:-0}" -eq 1 ] && timeout_fields="$timeout_fields, \"note\": \"ended_after_commit_quiet\""
  if [ -n "${TIMEOUT_SOURCE:-}" ] && [ -n "$emit_timeout_secs" ]; then
    timeout_fields="$timeout_fields, \"timeout_seconds\": $emit_timeout_secs, \"timeout_source\": \"$(_flat_json_escape "$TIMEOUT_SOURCE")\""
  fi
  local dispatcher_called_json="true" zero_diff_receipt_json="null"
  [ "${OUTCOME_DISPATCHER_CALLED:-1}" -eq 0 ] && dispatcher_called_json="false"
  if [[ "${OUTCOME_ZERO_DIFF_RECEIPT_DIGEST:-}" =~ ^[0-9a-f]{64}$ ]]; then
    zero_diff_receipt_json="\"$OUTCOME_ZERO_DIFF_RECEIPT_DIGEST\""
  fi
  local probe_fields=""
  [ -n "${PROBE_JSON:-}" ] && probe_fields=", \"probe\": $PROBE_JSON"
  local effort_fields=""
  [ -z "${EFFORT_SENT:-}" ] || effort_fields=", \"effort\": \"$(_flat_json_escape "$EFFORT_SENT")\""
  local role_kit_fields=""
  [ "${ROLE_KIT_ACTIVE:-0}" -eq 1 ] && role_kit_fields=", \"role_kit\": $ROLE_KIT_JSON"
  [ -z "${ROLE_KIT_SKIPPED_JSON:-}" ] || role_kit_fields="$role_kit_fields, \"role_kit\": null, \"role_kit_skipped\": $ROLE_KIT_SKIPPED_JSON"
  local sandbox_fields=""
  [ "${SANDBOX:-off}" = "bwrap" ] && sandbox_fields=", \"sandbox\": $(sandbox_json), \"sandbox_blocked_writes\": ${SANDBOX_BLOCKED:-0}, \"sandbox_blocked_samples\": ${SANDBOX_BLOCKED_SAMPLES:-[]}"
  [ "${LOCAL_RUNNER:-0}" -eq 1 ] && sandbox_fields="$sandbox_fields, \"resolved_runner\": \"cc-shim\", \"endpoint\": \"$(_flat_json_escape "$ENDPOINT")\""
  [ "${LOCAL_RUNNER:-0}" -eq 1 ] && [ -n "${GATEWAY_TOKEN_SOURCE:-}" ] && sandbox_fields="$sandbox_fields, \"gateway_token\": \"$(_flat_json_escape "$GATEWAY_TOKEN_SOURCE")\""
  # depth0-H (a): additive field — the tip-verify / repo-gate executables resolved against
  # the PATH the worker runs with (under bwrap: the sandbox PATH, incl. the broker bin;
  # otherwise the inherited PATH). Finding [gate-path-resolution]: PATH components resolve
  # against the WORKER's working directory (bwrap --chdir target / the runner's --cwd), not
  # the dispatcher's. Resolvable -> absolute path, else "missing". Existing fields are
  # untouched; a resolution failure never fails the run (observation only).
  local _gate_bins_cwd="${WORKER_CWD:-${SANDBOX_WT_PATH:-${WT:-}}}"
  if [ -n "$_gate_bins_cwd" ]; then
    _gate_bins_cwd="$(realpath -m -- "$_gate_bins_cwd" 2>/dev/null || printf '%s' "$_gate_bins_cwd")"
  fi
  local gate_bins_fields=", \"sandbox_gate_bins\": $(sandbox_gate_bins_json "${SANDBOX_GATE_PATH:-$PATH}" "$_gate_bins_cwd")"
  # depth0-H (c): additive — present ONLY on a resumed run (its timed-out predecessor's
  # identity rides through, _cont_action resume semantics). First dispatch omits both keys.
  local resume_fields=""
  if [ -n "${RESUMED_FROM_RUN:-}" ]; then
    resume_fields=", \"resumed_from_run\": \"$(_flat_json_escape "$RESUMED_FROM_RUN")\", \"resume_count\": ${RESUME_COUNT:-0}"
  fi
  local fell_back_fields=""
  fell_back_fields="$(fell_back_json_suffix)"
  local tip_verify_fields=""
  if [ -n "${TIP_VERIFY_RESULT_JSON:-}" ]; then
    tip_verify_fields=", \"tip_verify\": ${TIP_VERIFY_RESULT_JSON}"
  fi
  local broker_fields=""
  if [ -n "${BROKER_RESULT:-}" ] && [ -f "$BROKER_RESULT" ]; then
    broker_fields="$(node - "$BROKER_RESULT" "$runner" <<'NODE'
const fs = require('fs'), crypto = require('crypto');
const r = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const fields = { broker_run_id: r.run_id, broker_diff_sha16: crypto.createHash('sha256').update(r.diff).digest('hex').slice(0, 16) };
const failVerdict = new Set(['rejected', 'stopped_billing', 'timeout', 'agent_failed', 'failed']);
if (failVerdict.has(r.verdict)) fields.reason = r.verdict === 'stopped_billing' ? `${process.argv[3]}_stopped_billing` : r.reason;
if (r.verdict === 'stopped_billing') fields.billing_line = typeof r.billing_line === 'string' ? r.billing_line.slice(0, 160) : '';
process.stdout.write(', ' + JSON.stringify(fields).slice(1, -1));
NODE
    )"
  fi
  if [ "${BROKER_VERDICT_UNKNOWN_SET:-0}" -eq 1 ]; then
    broker_fields="${broker_fields}, \"broker_verdict_unknown\": \"$(_flat_json_escape "${BROKER_VERDICT_UNKNOWN:-}")\""
  fi
  release_local_lease
  if declare -F nonclaude_home_deny_scan_logs >/dev/null 2>&1; then
    nonclaude_home_deny_scan_logs "$runner" "$MODEL" "${DISPATCH_RUN_ID:-}" "${LOG:-}" "${AGY_STDERR:-}"
  fi
  local evidence_pack_json="null"
  [ -n "${EVIDENCE_PACK_WRITTEN:-}" ] && evidence_pack_json="\"$(_flat_json_escape "$EVIDENCE_PACK_WRITTEN")\""
  tip_verify_fields="$tip_verify_fields$broker_fields, \"local_fallback\": ${LOCAL_FALLBACK_JSON:-null}, \"local_slots\": ${LOCAL_SLOTS_JSON:-null}, \"local_lease\": $(local_lease_json), \"shed\": ${SHED_ROUTE_JSON:-null}, \"target_precommit\": $(target_precommit_json), \"evidence_pack\": ${evidence_pack_json}, \"claude_home_deny_hits\": ${CLAUDE_HOME_DENY_HITS:-0}, \"size\": $(declare -F dispatch_size_json >/dev/null 2>&1 && dispatch_size_json "${PROMPT_FILE:-}" "${DISPATCH_BRIEF_HEADER_JSON:-}" "${DISPATCH_SIZE_VALUE:-}" || printf null)"
  local per_request_tokens_fields=""
  if [ "${IS_CCSHIM:-0}" -eq 1 ]; then
    local _prt_emit="${PER_REQUEST_TOKENS_JSON:-null}"
    _prt_emit="$(printf '%s' "$_prt_emit" | node -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>{try{const j=JSON.parse(s);process.stdout.write(Array.isArray(j)?JSON.stringify(j):"null")}catch{process.stdout.write("null")}})' || printf 'null')"
    per_request_tokens_fields=", \"per_request_tokens\": ${_prt_emit:-null}"
  fi
  local repo_root_branch_fields=""
  if [ -n "${REPO_ROOT_BRANCH_JSON:-}" ]; then
    repo_root_branch_fields=", \"repo_root_branch\": ${REPO_ROOT_BRANCH_JSON}"
  fi
  if [ -n "${REPO_ROOT_BRANCH_ERROR:-}" ]; then
    repo_root_branch_fields="${repo_root_branch_fields}, \"repo_root_branch_error\": \"$(_flat_json_escape "$REPO_ROOT_BRANCH_ERROR")\""
  fi
  if [ "${SCRATCH:-0}" -eq 1 ]; then
    tip_verify_fields="$tip_verify_fields, \"scratch\": {\"dir\": \"$(_flat_json_escape "${SCRATCH_DIR:-}")\", \"files\": ${SCRATCH_FILES:-0}, \"gate_result\": \"allowed\", \"rejected_manifest\": \"$(_flat_json_escape "${SCRATCH_REJECTED_FILE:-}")\"}"
  fi
  local closeout_fields=""
  if [ -n "${CLOSEOUT_EMIT_JSON:-}" ]; then
    closeout_fields=", \"closeout\": ${CLOSEOUT_EMIT_JSON}"
    # Top-level kept/path (fleet 01MA5P31X7ZBGZS5WVABSE8FGR): a committed tip's worktree is kept
    # until merge / lane end; callers read these two fields instead of probing the closeout object.
    local _kp
    _kp="$(printf '%s' "$CLOSEOUT_EMIT_JSON" | node -e 'try{const w=JSON.parse(require("fs").readFileSync(0,"utf8")).worktree||{};if(w.kept===true&&w.path)process.stdout.write(", \"kept\": true, \"path\": "+JSON.stringify(String(w.path)))}catch{}' 2>/dev/null || true)"
    closeout_fields="${closeout_fields}${_kp}"
  fi
  local preflight_fields=""
  if [ "${ALLOW_MERGED:-0}" -eq 1 ]; then
    preflight_fields="${preflight_fields}, \"allow_merged\": true"
  fi
  if [ -n "${PREFLIGHT_WARNING:-}" ]; then
    preflight_fields="${preflight_fields}, \"preflight_warning\": \"$(_flat_json_escape "$PREFLIGHT_WARNING")\""
  fi
  local cred_source_fields=""
  case "${CNATIVE_CRED_SOURCE:-}" in
    env|helper|none) cred_source_fields=", \"credential_source\": \"$CNATIVE_CRED_SOURCE\"" ;;
  esac
  hetero_log_fallback "$1"
  local _emit_json
  _emit_json="$(printf '{ "status": "%s", "runner": "%s", "model": "%s", "containment": "%s", "contained": %s, "branch": "%s", "base": "%s", "commit": %s, "files_changed": %s, "insertions": %s, "deletions": %s, "worktree": %s, "agent_log": "%s", "error": %s, "dispatcher_called": %s, "model_calls": %s, "mutation_attempts": %s, "gate_attempts": %s, "resources_created": %s, "zero_diff_receipt_digest": %s, "skill_mode_effective": "%s", "skills_injected": %s, "orphan_worktree": %s, "run_id": %s, "usage": %s, "num_turns": %s, "wall_secs": %s, "duplex": %s, "provider_session_id": %s, "provider_session_reused": %s, "worktree_reused": %s, "retention_lease": %s%s%s%s%s%s%s%s%s%s%s%s%s%s%s%s }\n' \
    "$1" "$runner" "$(_flat_json_escape "$MODEL")" "$CONTAINMENT" "$contained_json" "$(_flat_json_escape "$BRANCH")" "$(_flat_json_escape "$BASE")" \
    "$commit_json" "${3:-0}" "${4:-0}" "${5:-0}" \
    "$wt_json" "$(_flat_json_escape "${LOG:-}")" "$err_json" \
    "$dispatcher_called_json" "${OUTCOME_MODEL_CALLS:-1}" \
    "${OUTCOME_MUTATION_ATTEMPTS:-1}" "${OUTCOME_GATE_ATTEMPTS:-0}" \
    "${OUTCOME_RESOURCES_CREATED:-0}" "$zero_diff_receipt_json" \
    "$EFFECTIVE_SKILL_MODE" "$SKILLS_INJECTED_JSON" "$orphan_json" \
    "$run_id_json" "$usage_json" "$num_turns_json" "$wall_json" "$duplex_json" \
    "$provider_session_json" "$provider_reused_json" "$worktree_reused_json" "$retention_lease_json" \
    "$strict_fields" "$campaign_fields" "$strict_boundary_fields" "$boundary_reject_fields$secret_reject_fields$scope_reject_fields" "$identity_fields" \
    "$provider_error_fields" "$timeout_fields" ", \"error_category\": $error_category_json$agent_last_suffix$no_op_kind_suffix" "$unavail_reason_fields" "$effort_fields$role_kit_fields" "$probe_fields" "$sandbox_fields$fell_back_fields" "$tip_verify_fields" "${per_request_tokens_fields}${repo_root_branch_fields}${closeout_fields}${preflight_fields}${cred_source_fields}" "$gate_bins_fields$resume_fields")"
  printf '%s\n' "$_emit_json"
  # Lane end line (plan 2026-12-19 P1): name the sandbox outbox when this dispatch made one, so
  # the main line knows where the worker's readback waits. stderr only; never part of the JSON.
  declare -F sandbox_outbox_end_line >/dev/null 2>&1 && { _ob_line="$(sandbox_outbox_end_line)"; [ -n "$_ob_line" ] && echo "dispatch-hetero: $_ob_line" >&2; }
  # Lane hook (plan 2026-12-18-lane-launch.md): remember the final result JSON so the caller
  # can persist it as the hook's LANE_IMPL_JSON. Telemetry only; emit's contract is unchanged.
  _LAST_EMIT_JSON="$_emit_json"
  record_task_fail_line "$1" "${6:-}" "${7:-}"
  # No-commit ledger row (fleet 01M9PJ17S9AGZKT9KGARFA7MSH, lib/disk-refused-dispatches.js): every
  # emitted outcome that produced no commit leaves ONE listable row (task, branch, one-line reason,
  # rerun command) so `list` shows what still awaits a dispatch. Success statuses clear the row (a
  # disk-guard row for the same task is stale the moment the worktree exists); a read-only readback's
  # no_op is the normal result, so it records nothing; a row the disk guard already wrote is never
  # written twice. Everything here is best-effort: a failure NEVER changes the result or exit code.
  local _dr_js="$SELF_DIR/lib/disk-refused-dispatches.js"
  local _dr_task="${FLEET_TASK_ARG:-${HETERO_FLEET_TASK_ID:-${AUTOPILOT_FLEET_TASK:-}}}"
  local _dr_branch="${BRANCH:--}"
  case "$1" in
    committed|attached|consumed|verify_timeout)
      node "$_dr_js" clear --task "$_dr_task" >/dev/null 2>&1 || true ;;
  esac
  if [ "${FLEET_READONLY:-0}" -eq 1 ] && [ "$1" = "no_op" ]; then
    : # a read-only readback that produced no commit is the normal result: no row
  elif [ "${_DR_RECORDED:-0}" -ne 1 ]; then
    case "$1" in
      committed|attached|consumed|verify_timeout) ;; # cleared above; nothing further to record
      *)
        # One line (the spec): the error text's first line, else the worktree/detail arg, else the status.
        local _dr_reason="${7:-}"
        _dr_reason="${_dr_reason%%$'\n'*}"
        [ -n "$_dr_reason" ] || _dr_reason="${6:-}"
        [ -n "$_dr_reason" ] || _dr_reason="$1"
        _dr_reason="${_dr_reason:0:300}"
        local _dr_rerun=""
        # ${ORIG_ARGS[@]+set} guards set -u: a re-exec'd or detached invocation may not carry the array.
        # _DISPATCH_HETERO_SELF (never $0) is the dispatcher's own path: a detached child sources the
        # state file, so $0 there is the state file, not a re-runnable command.
        if [ "${ORIG_ARGS[@]+set}" = set ] && [ "${#ORIG_ARGS[@]}" -gt 0 ]; then
          _dr_rerun="$(printf '%q ' "${_DISPATCH_HETERO_SELF:-$0}" "${ORIG_ARGS[@]}")"
          _dr_rerun="${_dr_rerun% }"
        fi
        node "$_dr_js" record --task "$_dr_task" --branch "$_dr_branch" --label "${RC_ALARM_LABEL:-}" \
          --prompt-file "${PROMPT_FILE:-}" --kind "$1" --reason "$_dr_reason" --rerun "$_dr_rerun" \
          >/dev/null 2>&1 || true ;;
    esac
  fi
  # dispatch_usage/1 ledger row (never affects the result or the exit code; see lib/dispatch-usage.js).
  printf '%s' "$_emit_json" | node "$SELF_DIR/lib/dispatch-usage.js" append --from-result - --role "${AUTOPILOT_DISPATCH_ROLE:-implementer}" \
    --size "${DISPATCH_SIZE_VALUE:-}" --run-id "${DISPATCH_RUN_ID:-}" --parent-run-id "${LINEAGE_PARENT:-}" --root-run-id "${LINEAGE_ROOT:-}" \
    --started-at "${DISPATCH_STARTED_EPOCH:-}" --endpoint "${ENDPOINT:-}" --brief-file "${PROMPT_FILE:-}" \
    --provider-session-id "${PROVIDER_SESSION_ID:-${CHILD_SESSION_ID:-}}" \
    ${ledger_usage_json:+--usage-json "$ledger_usage_json"} || true
  # Auto-refill trigger (fleet 01M9K9EM79K96S5PTNVZQ6WQER): after the finished ledger row, a
  # background dispatch-refill.sh water-level round keeps the seat at its target when
  # AUTOPILOT_AUTO_REFILL=1. lane-pipe-cutover u1: this is ONE of the auto-refill entries — the
  # sweep, this hook and a manual run all go through the same `--target N` path; the round
  # recomputes active/reserved under the per-seat flock, reserves what it starts and writes its
  # census row. Never waits, never changes the result or the exit code.
  # AUTOPILOT_REFILL_CHILD=1 marks a run the refill itself dispatched: its finish triggers the
  # NEXT refill too (one layer at a time); the water level is what bounds the chain, so the
  # marker does not stop recursion.
  if [ "${AUTOPILOT_AUTO_REFILL:-0}" = "1" ] && [ -r "$SELF_DIR/dispatch-refill.sh" ]; then
    (
      [ -z "${_ticket_lock_fd:-}" ] || { exec {_ticket_lock_fd}>&-; } 2>/dev/null || true
      [ -z "${_ticket_meta_fd:-}" ] || { exec {_ticket_meta_fd}>&-; } 2>/dev/null || true
      _rf_seat="${FLEET_ADDRESS:-${AUTOPILOT_FLEET_ADDRESS:-${FLEET_MEMBER:-${FLEET_SEAT:-}}}}"
      [ -n "$_rf_seat" ] || exit 0
      _rf_repo="${IDENTITY_REPO_ROOT:-$(git rev-parse --show-toplevel 2>/dev/null || true)}"
      [ -n "$_rf_repo" ] || _rf_repo="$SELF_DIR/.."
      # The seat's water level: the SAME env the sweep reads (scripts/refill-sweep.sh PER_SEAT,
      # same default of 8) — one water level per seat, never two entries with two targets. A
      # value the round cannot parse is not passed at all (the hook stays silent, as before).
      _rf_target="${AUTOPILOT_REFILL_PER_SEAT:-8}"
      case "$_rf_target" in ''|*[!0-9]*) exit 0 ;; esac
      bash "$SELF_DIR/dispatch-refill.sh" --seat "$_rf_seat" --repo-root "$_rf_repo" --target "$_rf_target" >/dev/null 2>&1
    ) >/dev/null 2>&1 &
    disown 2>/dev/null || true
  fi
  if [ -n "${HETERO_FLEET_TASK_ID:-}" ]; then
    local _ft_sha="${2:-}" _ft_log="${LOG:-}"
    [ -n "$_ft_sha" ] && [ "$_ft_sha" != "null" ] || _ft_sha="-"
    [ -n "$_ft_log" ] && [ "$_ft_log" != "null" ] || _ft_log="-"
    node "$SELF_DIR/lib/fleet-task-ref.js" progress "$HETERO_FLEET_TASK_ID" \
      "[dispatch:${AUTOPILOT_DISPATCH_ROLE:-implementer}] ${DISPATCH_RUN_ID:-unknown} $1 sha=${_ft_sha} log=${_ft_log}" >/dev/null 2>&1 || true
  fi
}

check_session_mode_gate() {
  local marker_dir="${AUTOPILOT_SESSION_MODE_DIR:-${HOME:-}/.autopilot/session-mode}"
  local marker marker_state consumed_repo normalized_repo
  local -a markers
  consumed_repo="$(git rev-parse --show-toplevel 2>/dev/null || true)"
  [ "$marker_dir" != "/.autopilot/session-mode" ] || return 0
  [ -d "$marker_dir" ] || return 0
  [ -n "$consumed_repo" ] || return 0
  [ -r "$marker_dir" ] && [ -x "$marker_dir" ] \
    || die_precondition "authoritative session-mode marker directory is unreadable"
  normalized_repo="$(cd "$consumed_repo" && pwd -P 2>/dev/null || echo "$consumed_repo")"
  markers=()
  for marker in "$marker_dir"/*.json; do
    if [ "$marker" = "$marker_dir/*.json" ] && [ ! -e "$marker" ]; then
      continue
    fi
    # stage-events.json is stage-event.js's dedupe store, not a session marker (it has no level).
    case "${marker##*/}" in stage-events.json|task-fail-keys.json) continue ;; esac
    markers+=("$marker")
  done
  [ "${#markers[@]}" -gt 0 ] || return 0
  # Classify every marker in ONE node process (was one per marker: expired markers accumulate,
  # and each cost a node start on every dispatch). Output is two NUL-terminated fields per
  # marker, in argv order: "OK" + INACTIVE|ACTIVE:<level>, or "ERR" + message. The loop below
  # still walks the markers in glob order and stops at the first one that is not a regular
  # file, invalid, or active — the same first-offender-wins order as the per-marker loop.
  local -a marker_results=()
  mapfile -d '' -t marker_results < <(
    node - "$normalized_repo" "${markers[@]}" <<'NODE' 2>/dev/null
'use strict';
const fs = require('fs');
const path = require('path');
const [repo, ...files] = process.argv.slice(2);
for (const file of files) {
  let status = 'OK';
  let text;
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new TypeError('marker must be an object');
    }
    if (data.level === null) {
      // A plain-session record (mods P1W MARKER): no orchestrator mode — skipped exactly as if absent.
      // Only an explicit null; a missing or malformed level is still an invalid marker.
      process.stdout.write('OK\0INACTIVE\0');
      continue;
    }
    if (!new Set(['l3', 'l4', 'l5', 'l6']).has(data.level)) {
      throw new TypeError('marker level is invalid');
    }
    if (typeof data.repo_root !== 'string' || !path.isAbsolute(data.repo_root)) {
      throw new TypeError('marker repo_root is invalid');
    }
    const startedAt = Date.parse(data.started_at);
    const expiresAt = Date.parse(data.expires_at);
    if (!Number.isFinite(startedAt) || !Number.isFinite(expiresAt)) {
      throw new TypeError('marker timestamps are invalid');
    }
    if (expiresAt <= Date.now()
        || path.resolve(data.repo_root) !== path.resolve(repo)
        || (data.level !== 'l5' && data.level !== 'l6')) {
      text = 'INACTIVE';
    } else {
      text = `ACTIVE:${data.level}`;
    }
  } catch (error) {
    status = 'ERR';
    text = (error && error.message) || String(error);
  }
  process.stdout.write(`${status}\0${String(text).replace(/\0/g, '')}\0`);
}
NODE
  )
  # Validation has finished in input order; clean expired records through the shared locked sweep.
  node "$SELF_DIR/session-mode.js" sweep --max 0 --grace-ms 0 >/dev/null 2>&1 || true
  local idx=0 marker_status
  for marker in "${markers[@]}"; do
    # The sweep above already unlinked expired/dead markers, so an absent path is a swept
    # record whose classification below still stands; only a path that still exists (or is a
    # dangling symlink) and is not a regular file is a non-file offender.
    if [ ! -f "$marker" ] && { [ -e "$marker" ] || [ -L "$marker" ]; }; then
      die_precondition "authoritative session-mode marker is not a regular file: $marker"
    fi
    marker_status="${marker_results[$((idx * 2))]-}"
    marker_state="${marker_results[$((idx * 2 + 1))]-}"
    idx=$((idx + 1))
    if [ "$marker_status" != "OK" ]; then
      # A node that failed outright leaves no record for this marker: still fail closed.
      die_precondition "authoritative session-mode marker is invalid: ${marker_state:-marker could not be classified}"
    fi
    if [[ "$marker_state" == ACTIVE:* ]]; then
      # --no-campaign does not skip this gate: an active l5/l6 marker means a
      # campaign is in scope for this repo, and the flag cannot leave it.
      if [ "${NO_CAMPAIGN:-0}" -eq 1 ]; then
        die_precondition "active session-mode=${marker_state#ACTIVE:} requires a sealed campaign strict projection (repo=$consumed_repo). --no-campaign does not leave an active campaign. To run a non-strict dispatch in this session, prefix that one command with: AUTOPILOT_SESSION_MODE_DIR=\$(mktemp -d)"
      fi
      die_precondition "active session-mode=${marker_state#ACTIVE:} requires a sealed campaign strict projection (repo=$consumed_repo). To run a non-strict dispatch in this session, prefix that one command with: AUTOPILOT_SESSION_MODE_DIR=\$(mktemp -d)"
    fi
  done
}

# A sealed bounded campaign is its own authority under a live session marker.
# This deliberately supersedes the absolute rule asserted by 8d7e61c2 on
# 2026-07-28. Consult the canonical JavaScript predicate instead of growing a
# second shell interpretation of the closed campaign schema.
sealed_bounded_campaign_without_mission_projection() {
  local projection_state="" projection_rc=0
  [ -n "$CAMPAIGN_CONTRACT_FILE" ] \
    && [ -n "$CAMPAIGN_CONTRACT_SHA256" ] \
    && [ -n "$CAMPAIGN_SEAL_FILE" ] \
    || return 1
  projection_state="$(
    node - "$SELF_DIR/session-mode.js" "$CAMPAIGN_CONTRACT_FILE" <<'NODE' 2>&1
'use strict';
const [sessionModePath, campaignContract] = process.argv.slice(2);
try {
  const { campaignCarriesMissionProjection } = require(sessionModePath);
  process.stdout.write(
    campaignCarriesMissionProjection(campaignContract) ? 'PROJECTED' : 'BOUNDED',
  );
} catch (error) {
  process.stdout.write(error.message || String(error));
  process.exit(3);
}
NODE
  )" || projection_rc=$?
  [ "$projection_rc" -eq 0 ] \
    || die_precondition "campaign mission projection check failed: $projection_state"
  [ "$projection_state" = "BOUNDED" ]
}

run_strict_contract_preflight() {
  local contract_check_out="" contract_check_json=""
  local verdict strict_model strict_runner contract_base contract_wall_seconds checker_reasons
  local normalized_timeout caller_timeout
  local tmp_json
  local rc
  local -a contract_check_args

  [ "$STRICT_CONTRACT" -eq 1 ] || return 0
  [ "$CONTRACT_FILE_SUPPLIED" -eq 1 ] || die_precondition "--strict-contract requires --contract-file"
  [ -r "$CONTRACT_FILE" ] || die_precondition "contract file not readable: $CONTRACT_FILE"

  CONSUMING_REPO_ROOT="$(git rev-parse --show-toplevel 2>/dev/null || true)"
  [ -n "$CONSUMING_REPO_ROOT" ] || die_precondition "not inside a git repository"

  contract_check_args=(
    check
    --contract "$CONTRACT_FILE"
    --repo "$CONSUMING_REPO_ROOT"
    --json
  )
  if [ -n "${AUTOPILOT_QUALIFICATION_OVERRIDE:-}" ]; then
    contract_check_args+=(--qualification-override "$AUTOPILOT_QUALIFICATION_OVERRIDE")
  fi
  # A standing operator pin reaches the checker ONLY through a --resolved-live document
  # (dispatch-contract.js never opens the pin store). Until 2026-09-13 nothing on the managed
  # path produced that document, so the pin the operator recorded once was unreachable from
  # the one rail that matters (BACKLOG "operator-pin admission is unreachable"). Resolve the
  # contract's role live here; a resolver failure is reported and the check proceeds without
  # the document — byte-identical to the pre-pin behaviour, never a fabricated doc.
  RESOLVED_LIVE_FILE=""; RESOLVED_LIVE_NOTE=""
  local contract_role live_role
  contract_role="$(extract_file_json_value "$CONTRACT_FILE" role 2>/dev/null || true)"
  case "$contract_role" in
    implementer|reviewer) live_role="$contract_role" ;;
    *) live_role="" ;;
  esac
  if [ -n "$live_role" ] && [ "${AUTOPILOT_RESOLVED_LIVE:-auto}" != "off" ]; then
    RESOLVED_LIVE_FILE="$(mktemp -t 'dispatch-hetero-resolved-live-XX''XX''XX')" || RESOLVED_LIVE_FILE=""
    if [ -n "$RESOLVED_LIVE_FILE" ] \
      && node "$SELF_DIR/resolve-dispatch-topology.js" --resolve-live --role "$live_role" >"$RESOLVED_LIVE_FILE" 2>"$RESOLVED_LIVE_FILE.err"; then
      # The document is handed over ONLY when it carries a standing pin. Without one it adds
      # nothing the checker needs, and on a host whose ladder is empty its preferred_tuple has
      # no engine — the checker would then refuse EVERY seat, qualified ones included.
      if node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.exit(j&&j.operator_pin&&typeof j.operator_pin==="object"?0:1)' "$RESOLVED_LIVE_FILE" 2>/dev/null; then
        contract_check_args+=(--resolved-live "$RESOLVED_LIVE_FILE")
        RESOLVED_LIVE_NOTE="resolved-live: $live_role via resolve-dispatch-topology.js (standing pin present)"
      else
        RESOLVED_LIVE_NOTE="resolved-live: no standing pin for $live_role; contract checked without the document"
        rm -f "$RESOLVED_LIVE_FILE" "$RESOLVED_LIVE_FILE.err"; RESOLVED_LIVE_FILE=""
      fi
    else
      RESOLVED_LIVE_NOTE="resolved-live unavailable ($(tr '\n' ' ' < "${RESOLVED_LIVE_FILE:-/dev/null}.err" 2>/dev/null | cut -c1-200)); contract checked without it"
      rm -f "$RESOLVED_LIVE_FILE" "$RESOLVED_LIVE_FILE.err"; RESOLVED_LIVE_FILE=""
    fi
  fi
  [ -n "$RESOLVED_LIVE_NOTE" ] && printf 'dispatch-hetero: %s\n' "$RESOLVED_LIVE_NOTE" >&2
  contract_check_out="$(node "$SELF_DIR/dispatch-contract.js" "${contract_check_args[@]}" 2>&1)"
  rc=$?
  rm -f "${RESOLVED_LIVE_FILE:+$RESOLVED_LIVE_FILE}" "${RESOLVED_LIVE_FILE:+$RESOLVED_LIVE_FILE.err}" 2>/dev/null

  contract_check_json="$(printf '%s' "$contract_check_out" | extract_last_json)"
  if [ "$rc" -ne 0 ] || [ -z "$contract_check_json" ]; then
    checker_reasons="$(extract_json_value "$contract_check_json" reasons 2>/dev/null || true)"
    if [ -z "$checker_reasons" ]; then
      checker_reasons="$(printf '%s' "$contract_check_out" | tr '\n' ' ')"
    fi
    [ -n "$checker_reasons" ] || checker_reasons="contract check failed"
    die_precondition "contract checker failed: $checker_reasons"
  fi

  verdict="$(extract_json_value "$contract_check_json" verdict 2>/dev/null || true)"
  [ "$verdict" = "GO" ] || die_precondition "contract checker verdict is $verdict"

  # frozen_four_tuple conformance preflight (autonomous-brain P1, KR1): a frozen
  # contract REQUIRES a declared per-round intent, and the declared intent must
  # conform BEFORE any runner spawns. Contracts without the block are unchanged.
  __fft_probe="$(extract_file_json_value "$CONTRACT_FILE" "frozen_four_tuple.granularity_digest" 2>/dev/null || true)"
  if [ -n "$__fft_probe" ]; then
    [ -n "$CONFORMANCE_INTENT_FILE" ] \
      || die_precondition "contract carries frozen_four_tuple: --conformance-intent <file> is required"
    [ -r "$CONFORMANCE_INTENT_FILE" ] \
      || die_precondition "conformance intent file not readable: $CONFORMANCE_INTENT_FILE"
    if ! node "$SELF_DIR/check-blueprint-conformance.js" preflight \
        --contract "$CONTRACT_FILE" --intent "$CONFORMANCE_INTENT_FILE" \
        --repo "$CONSUMING_REPO_ROOT" >&2; then
      die_precondition "blueprint conformance preflight refused the declared intent"
    fi
  fi
  unset __fft_probe

  STRICT_CONTRACT_RESULT_FIELDS=1
  STRICT_UNIT_ID="$(extract_json_value "$contract_check_json" unit_id 2>/dev/null || true)"
  STRICT_CONTRACT_SHA="$(extract_json_value "$contract_check_json" contract_sha256 2>/dev/null || true)"
  STRICT_SPEC_SHA="$(extract_json_value "$contract_check_json" spec_sha256 2>/dev/null || true)"
  STRICT_ENGINE_ASSURANCE="$(extract_json_value "$contract_check_json" assurance 2>/dev/null || true)"
  strict_model="$(extract_json_value "$contract_check_json" resolved_engine.model 2>/dev/null || true)"
  strict_runner="$(extract_json_value "$contract_check_json" resolved_engine.runner 2>/dev/null || true)"
  STRICT_GO="$verdict"

  [ -n "$STRICT_UNIT_ID" ] || die_precondition "contract checker returned empty unit_id"
  [ -n "$STRICT_CONTRACT_SHA" ] || die_precondition "contract checker returned empty contract_sha256"
  [ -n "$STRICT_SPEC_SHA" ] || die_precondition "contract checker returned empty spec_sha256"
  [ -n "$strict_model" ] || die_precondition "contract checker returned empty resolved_engine.model"
  [ -n "$strict_runner" ] || die_precondition "contract checker returned empty resolved_engine.runner"

  contract_base="$(extract_file_json_value "$CONTRACT_FILE" "base_sha" 2>/dev/null || true)"
  [ -n "$contract_base" ] || die_precondition "contract missing base_sha"
  contract_wall_seconds="$(extract_file_json_value "$CONTRACT_FILE" "budget.wall_seconds" 2>/dev/null || true)"
  [ -n "$contract_wall_seconds" ] || die_precondition "contract missing budget.wall_seconds"
  STRICT_SCOPE_MAX_FILES="$(extract_file_json_value "$CONTRACT_FILE" "scope.max_files" 2>/dev/null || true)"
  [ -n "$STRICT_SCOPE_MAX_FILES" ] || die_precondition "contract missing scope.max_files"
  STRICT_SCOPE_MAX_DIFF_LINES="$(extract_file_json_value "$CONTRACT_FILE" "scope.max_diff_lines" 2>/dev/null || true)"
  [ -n "$STRICT_SCOPE_MAX_DIFF_LINES" ] || die_precondition "contract missing scope.max_diff_lines"

  while IFS= read -r __strict_path; do
    [ -n "$__strict_path" ] && STRICT_SCOPE_ALLOW_PATHS+=("$__strict_path")
  done < <(read_contract_array_lines "$CONTRACT_FILE" "scope.allow_paths")
  while IFS= read -r __strict_path; do
    [ -n "$__strict_path" ] && STRICT_SCOPE_DENY_PATHS+=("$__strict_path")
  done < <(read_contract_array_lines "$CONTRACT_FILE" "scope.deny_paths")
  while IFS= read -r __strict_path; do
    [ -n "$__strict_path" ] && STRICT_SCOPE_GENERATED_MIRROR_ALLOW_PATHS+=("$__strict_path")
  done < <(read_contract_array_lines "$CONTRACT_FILE" "scope.generated_mirrors.allow_paths")
  while IFS= read -r __strict_path; do
    [ -n "$__strict_path" ] && STRICT_OUTPUT_PATHS+=("$__strict_path")
  done < <(read_contract_array_lines "$CONTRACT_FILE" "output.paths")
  while IFS= read -r __strict_path; do
    [ -n "$__strict_path" ] && STRICT_REQUIRED_CHANGE_PATHS+=("$__strict_path")
  done < <(read_contract_array_lines "$CONTRACT_FILE" "output.required_change_paths")
  unset __strict_path
  [ "${#STRICT_SCOPE_ALLOW_PATHS[@]}" -gt 0 ] || die_precondition "contract missing scope.allow_paths"

  if [ "$BASE_SUPPLIED" -eq 0 ]; then
    BASE="$contract_base"
  elif [ "$BASE" != "$contract_base" ]; then
    die_precondition "caller --base ($BASE) disagrees with contract base_sha ($contract_base)"
  fi

  if [ "$MODEL_SUPPLIED" -eq 0 ]; then
    MODEL="$strict_model"
    MODEL_IS_DEFAULT=0   # the contract named it; the built-in default is no longer in play
  elif [ "$MODEL" != "$strict_model" ]; then
    die_precondition "caller --model ($MODEL) disagrees with checker resolved_engine.model ($strict_model)"
  fi
  if [ "$RUNNER_SUPPLIED" -eq 0 ]; then
    RUNNER="$strict_runner"
  elif [ "$RUNNER" != "$strict_runner" ]; then
    die_precondition "caller --runner ($RUNNER) disagrees with checker resolved_engine.runner ($strict_runner)"
  fi

  # The effective strict contract's forbidden_actions bind the publication step too
  # (MUST-FIX publish-strict-forbidden-action). Both local closeout paths call
  # publish_candidate_branch on status=committed; without this guard a contract that
  # forbids `push` (every fixture-shaped strict contract does) would still have its
  # candidate branch pushed by --publish-branch. This preflight runs BEFORE the detach
  # fork, so refusing here covers BOTH the inline and the detached execution.
  local forbidden_actions_json=""
  forbidden_actions_json="$(read_contract_array_lines "$CONTRACT_FILE" "no_go.forbidden_actions" 2>/dev/null || true)"
  if printf '%s\n' "$forbidden_actions_json" | grep -qx 'push'; then
    # The refusal names that --publish-branch was GIVEN — never its value
    # (MUST-FIX publish-remote-credential-disclosure): the value can be a
    # credential-bearing remote name and die_precondition's text lands in the
    # precondition_failed JSON and the task failure record.
    [ -z "${PUBLISH_BRANCH:-}" ] \
      || die_precondition "--publish-branch is refused: the effective strict contract's no_go.forbidden_actions forbids 'push'; a strict-contract run never publishes its candidate branch (the given value is not echoed — it may carry credentials)"
  fi

  if [ "$TIMEOUT_SUPPLIED" -eq 0 ]; then
    TIMEOUT="${contract_wall_seconds}s"
    TIMEOUT_SOURCE="contract_wall"
  else
    normalized_timeout="$(normalize_timeout_seconds "$TIMEOUT" 2>/dev/null || true)"
    [ -n "$normalized_timeout" ] || die_precondition "invalid --timeout value: $TIMEOUT"
    if [ "$normalized_timeout" -gt "$contract_wall_seconds" ]; then
      die_precondition "caller --timeout ($TIMEOUT) exceeds contract budget.wall_seconds (${contract_wall_seconds}s)"
    fi
    TIMEOUT_SOURCE="caller_within_wall"
  fi
}

run_campaign_contract_preflight() {
  local campaign_check_out="" campaign_check_json="" checker_reasons=""
  local verdict checked_digest rc

  [ -n "$CAMPAIGN_CONTRACT_FILE" ] || return 0
  CONSUMING_REPO_ROOT="$(git rev-parse --show-toplevel 2>/dev/null || true)"
  [ -n "$CONSUMING_REPO_ROOT" ] || die_precondition "not inside a git repository"

  campaign_check_out="$(
    node - "$SELF_DIR/implementation-campaign-check.js" \
      "$CAMPAIGN_CONTRACT_FILE" "$CAMPAIGN_SEAL_FILE" "$CONSUMING_REPO_ROOT" <<'NODE' 2>&1
'use strict';
const path = require('path');
const [checkerPath, contractPath, sealPath, repoPath] = process.argv.slice(2);
try {
  const { inspectSealedCampaignContract } = require(checkerPath);
  const result = inspectSealedCampaignContract({
    contractPath,
    sealPath,
    repoPath,
  });
  // Durable ICC identity is always campaign-v1 from raw contract bytes.
  // Seal campaign_id under mission-subject-v2 is Mission provenance only.
  let campaignId = null;
  let missionCampaignId = null;
  const strictAuthority = Boolean(
    result.contract
      && typeof result.contract === 'object'
      && result.contract.mission_runtime
      && result.contract.strict_dispatch,
  );
  if (result.ok === true) {
    const { campaignIdFor } = require(path.resolve(
      path.dirname(checkerPath),
      '..',
      'src',
      'engine',
      'implementation-campaign',
    ));
    campaignId = campaignIdFor(
      result.repo_identity,
      result.contract.ticket,
      result.contract_sha256,
    );
    if (result.identity_scheme === 'mission-subject-v2'
        && typeof result.campaign_id === 'string'
        && /^campaign-v2-[0-9a-f]{64}$/.test(result.campaign_id)) {
      missionCampaignId = result.campaign_id;
    }
  }
  process.stdout.write(`${JSON.stringify({
    verdict: result.verdict,
    contract_sha256: result.contract_sha256 || null,
    campaign_id: campaignId,
    mission_campaign_id: missionCampaignId,
    mission_mode: result.mission_mode || null,
    strict_authority: strictAuthority,
    reasons: result.errors || result.drift || [],
  })}\n`);
  process.exit(result.ok === true ? 0 : 3);
} catch (error) {
  process.stdout.write(`${JSON.stringify({
    verdict: 'REJECTED',
    contract_sha256: null,
    reasons: [error.message || String(error)],
  })}\n`);
  process.exit(3);
}
NODE
  )"
  rc=$?
  campaign_check_json="$(printf '%s' "$campaign_check_out" | extract_last_json)"
  if [ "$rc" -ne 0 ] || [ -z "$campaign_check_json" ]; then
    checker_reasons="$(extract_json_value "$campaign_check_json" reasons 2>/dev/null || true)"
    if [ -z "$checker_reasons" ]; then
      checker_reasons="$(printf '%s' "$campaign_check_out" | tr '\n' ' ')"
    fi
    [ -n "$checker_reasons" ] || checker_reasons="campaign contract check failed"
    die_precondition "campaign contract checker failed: $checker_reasons"
  fi

  verdict="$(extract_json_value "$campaign_check_json" verdict 2>/dev/null || true)"
  [ "$verdict" = "VALID" ] || die_precondition "campaign contract checker verdict is $verdict"
  checked_digest="$(extract_json_value "$campaign_check_json" contract_sha256 2>/dev/null || true)"
  if [ "$checked_digest" != "$CAMPAIGN_CONTRACT_SHA256" ]; then
    echo "dispatch-hetero: NOTE — campaign contract digest changed after intake" >&2
  fi
  CAMPAIGN_ID="$(extract_json_value "$campaign_check_json" campaign_id 2>/dev/null || true)"
  MISSION_CAMPAIGN_ID="$(extract_json_value "$campaign_check_json" mission_campaign_id 2>/dev/null || true)"
  CAMPAIGN_MISSION_MODE="$(extract_json_value "$campaign_check_json" mission_mode 2>/dev/null || true)"
  [ "$(extract_json_value "$campaign_check_json" strict_authority 2>/dev/null || true)" = "true" ] \
    && CAMPAIGN_STRICT_AUTHORITY=1
  case "$CAMPAIGN_MISSION_MODE" in
    off|shadow|enforce) ;;
    *) die_precondition "campaign contract checker returned invalid mission mode" ;;
  esac
  # --run-id and lifecycle roots must match ICC v1 only.
  [[ "$CAMPAIGN_ID" =~ ^campaign-v1-[0-9a-f]{64}$ ]] \
    || die_precondition "campaign contract checker returned invalid ICC campaign identity"
  if [ -n "$MISSION_CAMPAIGN_ID" ] && [ "$MISSION_CAMPAIGN_ID" != "null" ]; then
    [[ "$MISSION_CAMPAIGN_ID" =~ ^campaign-v2-[0-9a-f]{64}$ ]] \
      || die_precondition "campaign contract checker returned invalid Mission campaign identity"
  else
    MISSION_CAMPAIGN_ID=""
  fi
}

run_campaign_projection_preflight() {
  local projection_out="" projection_rc=0
  [ -n "$CAMPAIGN_CONTRACT_FILE" ] || return 0
  if [ "$STRICT_CONTRACT" -ne 1 ]; then
    [ "$CAMPAIGN_STRICT_AUTHORITY" -ne 1 ] || \
      die_precondition "sealed strict campaign dispatch requires --strict-contract"
    return 0
  fi
  [ -n "$RUN_ID" ] || die_precondition "sealed campaign strict projection requires --run-id"
  [ -n "$STAGE" ] || die_precondition "sealed campaign strict projection requires --stage"
  [ "$RUN_ID" = "$CAMPAIGN_ID" ] \
    || die_precondition "caller --run-id disagrees with sealed campaign identity"
  projection_out="$(
    node - "$SELF_DIR/../src/engine/campaign-dispatch-projection.js" \
      "$CAMPAIGN_CONTRACT_FILE" "$CONTRACT_FILE" "$CAMPAIGN_CONTRACT_SHA256" \
      "$CAMPAIGN_ID" "$BRANCH" "$BASE" "$RUNNER" "$MODEL" "$STAGE" "$LINEAGE_ROOT" <<'NODE' 3>&2 2>&1
'use strict';
const crypto = require('crypto');
const fs = require('fs');
const [
  helperPath,
  campaignPath,
  unitPath,
  campaignContractSha256,
  campaignId,
  branch,
  base,
  runner,
  model,
  stage,
  rootRunId,
] = process.argv.slice(2);
try {
  const campaignBytes = fs.readFileSync(campaignPath);
  const actualCampaignDigest = crypto.createHash('sha256').update(campaignBytes).digest('hex');
  if (actualCampaignDigest !== campaignContractSha256) {
    fs.writeSync(3, 'dispatch-hetero: NOTE — campaign contract digest changed before projection\n');
  }
  const campaignContract = JSON.parse(campaignBytes.toString('utf8'));
  const unitContract = JSON.parse(fs.readFileSync(unitPath, 'utf8'));
  const { verifyCampaignDispatchUnit } = require(helperPath);
  verifyCampaignDispatchUnit({
    campaignContract,
    campaignContractSha256,
    campaignId,
    branch,
    base,
    runner,
    model,
    stage,
    rootRunId,
    unitContract,
    ...(unitContract
      && unitContract.output
      && unitContract.output.zero_diff_receipt
      ? { zeroDiffReceipt: unitContract.output.zero_diff_receipt } : {}),
  });
  process.stdout.write('BOUND\n');
} catch (error) {
  process.stderr.write(`${error.message || String(error)}\n`);
  process.exit(3);
}
NODE
  )" || projection_rc=$?
  if [ "$projection_rc" -ne 0 ] || [ "$projection_out" != "BOUND" ]; then
    projection_out="$(printf '%s' "$projection_out" | tr '\n' ' ')"
    [ -n "$projection_out" ] || projection_out="campaign dispatch projection check failed"
    die_precondition "campaign dispatch projection rejected: $projection_out"
  fi
  CAMPAIGN_PROJECTION_BOUND=1
}

# Marker → sealed campaign admission bridge (zero-runner under enforce mismatch).
# The CALLER'S OWN active L5/L6 marker (and its L3 fallback whose entry_level is L4-L6)
# must carry the same repo/policy/graph digests as the sealed campaign mission_runtime.
# "Own" = the marker whose session_id equals CLAUDE_CODE_SESSION_ID: another session's
# marker (an aborted /l5 run's leftover) is none of this dispatch's business and no longer
# fences it (BL-0009). With CLAUDE_CODE_SESSION_ID unset the bridge cannot tell whose
# marker is whose and keeps scanning the whole directory (never relaxed). Caller flags and
# environment variables are never substitutes for sealed contract bytes or marker admission bytes.
check_marker_campaign_admission_bridge() {
  local marker_dir="${AUTOPILOT_SESSION_MODE_DIR:-${HOME:-}/.autopilot/session-mode}"
  local marker bridge_state bridge_rc consumed_repo normalized_repo
  local markers
  [ "$CAMPAIGN_PROJECTION_BOUND" -eq 1 ] || return 0
  [ -n "$CAMPAIGN_CONTRACT_FILE" ] || return 0
  consumed_repo="$(git rev-parse --show-toplevel 2>/dev/null || true)"
  [ -n "$consumed_repo" ] || return 0
  [ "$marker_dir" != "/.autopilot/session-mode" ] || return 0
  [ -d "$marker_dir" ] || return 0
  [ -r "$marker_dir" ] && [ -x "$marker_dir" ] \
    || die_precondition "authoritative session-mode marker directory is unreadable"
  normalized_repo="$(cd "$consumed_repo" && pwd -P 2>/dev/null || echo "$consumed_repo")"
  markers=("$marker_dir"/*.json)
  for marker in "${markers[@]}"; do
    if [ "$marker" = "$marker_dir/*.json" ] && [ ! -e "$marker" ]; then
      continue
    fi
    # stage-event.js stores (dedupe keys), not session markers; they have no level.
    case "${marker##*/}" in stage-events.json|task-fail-keys.json) continue ;; esac
    [ -f "$marker" ] \
      || die_precondition "authoritative session-mode marker is not a regular file: $marker"
    bridge_state="$(
      node - "$marker" "$normalized_repo" "$CAMPAIGN_CONTRACT_FILE" \
        "$CAMPAIGN_MISSION_MODE" "$SELF_DIR/session-mode.js" "${CLAUDE_CODE_SESSION_ID:-}" <<'NODE' 2>&1
'use strict';
const fs = require('fs');
const path = require('path');
const [
  markerPath,
  repo,
  campaignPath,
  missionMode,
  sessionModePath,
  callerSession,
] = process.argv.slice(2);
const managedLevels = new Set(['l5', 'l6']);
const fallbackEntryLevels = new Set(['l4', 'l5', 'l6']);
try {
  const data = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new TypeError('marker must be an object');
  }
  if (data.level === null) {
    // Plain-session record (mods P1W MARKER): not an orchestrator marker — skipped as if absent.
    process.stdout.write('INACTIVE');
    process.exit(0);
  }
  if (!new Set(['l3', 'l4', 'l5', 'l6']).has(data.level)) {
    throw new TypeError('marker level is invalid');
  }
  if (typeof data.repo_root !== 'string' || !path.isAbsolute(data.repo_root)) {
    throw new TypeError('marker repo_root is invalid');
  }
  const startedAt = Date.parse(data.started_at);
  const expiresAt = Date.parse(data.expires_at);
  if (!Number.isFinite(startedAt) || !Number.isFinite(expiresAt)) {
    throw new TypeError('marker timestamps are invalid');
  }
  if (expiresAt <= Date.now()
      || path.resolve(data.repo_root) !== path.resolve(repo)) {
    process.stdout.write('INACTIVE');
    process.exit(0);
  }
  if (callerSession) {
    // Same normalisation as session-mode.js normalizeSessionId (markers store the normalised id).
    const own = String(callerSession).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
    if (data.session_id !== own && path.basename(markerPath) !== `${own}.json`) {
      process.stdout.write('INACTIVE');
      process.exit(0);
    }
  }
  const isManaged = managedLevels.has(data.level)
    || (data.level === 'l3' && fallbackEntryLevels.has(data.entry_level));
  if (!isManaged) {
    process.stdout.write('INACTIVE');
    process.exit(0);
  }
  // off/shadow keep compatibility when authoritative policy permits it.
  if (missionMode === 'off' || missionMode === 'shadow') {
    process.stdout.write(`COMPAT:${missionMode}`);
    process.exit(0);
  }
  if (missionMode !== 'enforce') {
    throw new TypeError(`invalid mission mode for marker bridge: ${missionMode}`);
  }
  const campaign = JSON.parse(fs.readFileSync(campaignPath, 'utf8'));
  if (!campaign || typeof campaign !== 'object' || !campaign.mission_runtime) {
    throw new TypeError('sealed campaign is missing mission_runtime for marker bridge');
  }
  const expected = {
    repo_identity: campaign.repo_identity,
    mission_policy_digest: campaign.mission_runtime.mission_policy_digest,
    mission_graph_digest: campaign.mission_runtime.mission_graph_digest,
  };
  const { verifyMissionRoutingProjection } = require(sessionModePath);
  const verdict = verifyMissionRoutingProjection(data, expected);
  if (!verdict.valid) {
    throw new TypeError(verdict.reason || 'marker Mission admission does not match campaign');
  }
  const nodeId = campaign.mission_runtime.graph_node_id;
  const noOpSet = verdict.mission_noop;
  const adoption = noOpSet && noOpSet.noop_short_circuit === true
    ? noOpSet.noop_adoptions.find((item) => item.graph_node_id === nodeId)
    : null;
  if (adoption) {
    process.stdout.write(`NOOP:${nodeId}:${adoption.noop_receipt_digest}`);
  } else {
    process.stdout.write(`BOUND:${data.level}`);
  }
} catch (error) {
  process.stdout.write(error.message || String(error));
  process.exit(3);
}

NODE
    )"
    bridge_rc=$?
    if [ "$bridge_rc" -ne 0 ]; then
      die_precondition "marker-to-campaign admission bridge failed: $bridge_state"
    fi
    case "$bridge_state" in
      NOOP:*)
        _noop_payload="${bridge_state#NOOP:}"
        _noop_node="${_noop_payload%%:*}"
        _noop_digest="${_noop_payload#*:}"
        [[ "$_noop_digest" =~ ^[0-9a-f]{64}$ ]] \
          || die_precondition "marker Mission no-op receipt digest is invalid"
        if [ "$MISSION_NOOP_SHORT_CIRCUIT" -eq 1 ] \
            && { [ "$MISSION_NOOP_GRAPH_NODE" != "$_noop_node" ] \
              || [ "$MISSION_NOOP_RECEIPT_DIGEST" != "$_noop_digest" ]; }; then
          die_precondition "conflicting active Mission no-op marker authorities"
        fi
        MISSION_NOOP_SHORT_CIRCUIT=1
        MISSION_NOOP_GRAPH_NODE="$_noop_node"
        MISSION_NOOP_RECEIPT_DIGEST="$_noop_digest"
        ;;
    esac
  done
}

check_managed_dev_flow_admission() {
  local consumed_repo admission_out admission_rc
  [ "$CAMPAIGN_PROJECTION_BOUND" -eq 1 ] || return 0
  [ -n "$CAMPAIGN_CONTRACT_FILE" ] || return 0
  consumed_repo="$(git rev-parse --show-toplevel 2>/dev/null || true)"
  [ -n "$consumed_repo" ] \
    || die_dev_flow_admission "session marker repository mismatch: no Git repository"
  admission_out="$(
    node - "$SELF_DIR/session-mode.js" "$consumed_repo" \
      "${AUTOPILOT_LEVEL:-}" "$CAMPAIGN_CONTRACT_FILE" <<'NODE' 2>&1
'use strict';
const [sessionModePath, repoRoot, effectiveLevel, campaignContract] = process.argv.slice(2);
try {
  const { validateManagedDevFlowAdmission } = require(sessionModePath);
  const result = validateManagedDevFlowAdmission({
    repoRoot,
    effectiveLevel: String(effectiveLevel || '').toLowerCase(),
    campaignContract,
  });
  if (!result.valid) {
    process.stdout.write(result.reason);
    process.exit(3);
  }
  process.stdout.write('READY');
} catch (error) {
  process.stdout.write(error.message || String(error));
  process.exit(3);
}
NODE
  )"
  admission_rc=$?
  [ "$admission_rc" -eq 0 ] && [ "$admission_out" = "READY" ] \
    || die_dev_flow_admission "${admission_out:-session marker admission validation failed}"
}

check_mission_enforcement_gate() {
  local consumed_repo mission_mode mission_rc
  consumed_repo="$(git rev-parse --show-toplevel 2>/dev/null || true)"
  [ -n "$consumed_repo" ] || return 0
  if [ ! -e "$consumed_repo/.claude/owner-kernel-governance.json" ] \
      && [ ! -L "$consumed_repo/.claude/owner-kernel-governance.json" ]; then
    return 0
  fi
  mission_mode="$(
    node - "$SELF_DIR/implementation-campaign-check.js" "$consumed_repo" <<'NODE' 2>/dev/null
'use strict';
const [checkerPath, repo] = process.argv.slice(2);
try {
  const { projectMissionMode } = require(checkerPath);
  process.stdout.write(projectMissionMode(repo));
} catch (error) {
  process.stdout.write(error.message || String(error));
  process.exit(3);
}
NODE
  )"
  mission_rc=$?
  [ "$mission_rc" -eq 0 ] \
    || die_precondition "authoritative Mission governance is invalid: $mission_mode"
  case "$mission_mode" in
    off|shadow) ;;
    enforce)
      # Sealed campaign flags never reach here with --no-campaign (that pair is
      # a precondition error). An active l5/l6 marker was already refused by
      # check_session_mode_gate; this return does not skip that gate.
      if [ "${NO_CAMPAIGN:-0}" -eq 1 ]; then
        MISSION_ENFORCEMENT_MODE_SEEN="$mission_mode"
        return 0
      fi
      die_precondition "Mission enforce mode requires a sealed campaign strict projection, or pass --no-campaign for ordinary backlog work outside any campaign. 帶 --campaign <id>，或一般 backlog 工作加 --no-campaign"
      ;;
    *)
      die_precondition "authoritative Mission governance returned invalid mode: $mission_mode"
      ;;
  esac
}

current_runner_name() {
  # agy is the DEFAULT rail — it has no IS_AGY flag, it is the else-case. So "no IS_*
  # set" is ambiguous between "agy was selected" and "resolution has not happened yet".
  # RUNNER_RESOLVED disambiguates: only trust the else-case "agy" once set_runner_flags
  # has actually completed (FINDING 1). Before that, emit the sentinel "unresolved" —
  # not "agy", not "auto" (the latter is also a valid --runner INPUT value, so a caller
  # who passed --runner grok and failed an early precondition must never see "auto" in
  # the output despite never saying it).
  local runner="unresolved"
  if [ "${RUNNER_RESOLVED:-0}" -eq 1 ]; then
    runner="agy"
    [ "${IS_CODEX:-0}" -eq 1 ] && runner="codex"
    [ "${IS_GROK:-0}" -eq 1 ] && runner="grok"
    [ "${IS_CCSHIM:-0}" -eq 1 ] && runner="cc-shim"
    [ "${IS_PI:-0}" -eq 1 ] && runner="pi"
    [ "${IS_CURSOR:-0}" -eq 1 ] && runner="cursor"
  [ "${IS_OPENCODE:-0}" -eq 1 ] && runner="opencode"
  [ "${IS_KIMI:-0}" -eq 1 ] && runner="kimi"
  [ "${IS_QODER:-0}" -eq 1 ] && runner="qoderclicn"
  [ "${IS_CNATIVE:-0}" -eq 1 ] && runner="claude-native"
    [ "${LOCAL_RUNNER:-0}" -eq 1 ] && runner="local"
  fi
  printf '%s' "$runner"
}

# BL-0435 / PM 01M7AHAM: the cloud-seat re-exec carries fell_back + fallback {from,to,reason}.
fell_back_json_suffix() {
  [ -n "${FELL_BACK_JSON:-}" ] || return 0
  local fb_obj=""
  fb_obj="$(node -e '
let j = null; try { j = JSON.parse(process.argv[1]); } catch {}
if (!j || typeof j !== "object") process.exit(0);
if (j.fallback && typeof j.fallback === "object") {
  process.stdout.write(JSON.stringify(j.fallback));
  process.exit(0);
}
const from = [j.from_model || "", j.from_runner || ""].filter(Boolean).join("@")
  + (j.from_endpoint ? `#${j.from_endpoint}` : "");
process.stdout.write(JSON.stringify({
  from: from || j.from_endpoint || j.from_runner || "unknown",
  to: j.to_rung || "",
  reason: j.error_class || "engine_unavailable",
}));
' "$FELL_BACK_JSON" 2>/dev/null)" || fb_obj=""
  if [ -n "$fb_obj" ]; then
    printf ', "fell_back": %s, "fallback": %s' "$FELL_BACK_JSON" "$fb_obj"
  else
    printf ', "fell_back": %s' "$FELL_BACK_JSON"
  fi
}
# One cloud-fallbacks.jsonl row, written when the re-exec ends so the outcome is the result.
hetero_log_fallback() { # $1 outcome
  [ -n "${FELL_BACK_JSON:-}" ] || return 0
  [ "${FELL_BACK_LOGGED:-0}" = "1" ] && return 0
  FELL_BACK_LOGGED=1
  node -e '
let fb;
try { fb = JSON.parse(process.argv[1]); } catch { process.exit(0); }
if (!fb || typeof fb !== "object" || Array.isArray(fb)) process.exit(0);
const from = [fb.from_model || "", fb.from_runner || ""].filter(Boolean).join("@")
  + (fb.from_endpoint ? `#${fb.from_endpoint}` : "");
const fallback = (fb.fallback && typeof fb.fallback === "object")
  ? fb.fallback
  : { from: from || fb.from_endpoint || fb.from_runner || "unknown", to: fb.to_rung || "", reason: fb.error_class || "engine_unavailable" };
process.stdout.write(JSON.stringify({
  ts: new Date().toISOString(),
  run_id: process.argv[3] ? process.argv[3] : null,
  from_runner: fb.from_runner,
  from_endpoint: fb.from_endpoint == null || fb.from_endpoint === "" ? null : String(fb.from_endpoint),
  error_class: fb.error_class,
  to_rung: fb.to_rung,
  fallback,
  outcome: process.argv[2],
  probe: fb.probe && typeof fb.probe === "object" && !Array.isArray(fb.probe) ? fb.probe : null,
  served_by: fb.to_rung,
}));
' "$FELL_BACK_JSON" "$1" "${DISPATCH_RUN_ID:-}" \
    | node "$SELF_DIR/engine-capability-state.js" cloud-fallback-log >/dev/null 2>&1 || true
}

die_precondition() {
  local runner
  runner="$(current_runner_name)"
  local run_id_json="null"
  [ -n "${DISPATCH_RUN_ID:-}" ] && run_id_json="\"$(_flat_json_escape "$DISPATCH_RUN_ID")\""
  local duplex_json="null"
  [ "${IS_PI:-0}" -eq 1 ] && duplex_json="\"rpc\""
  local _dp_ft="null"
  if declare -F dispatch_fleet_task_json >/dev/null 2>&1; then
    _dp_ft="$(dispatch_fleet_task_json "${PROMPT_FILE:-}" 2>/dev/null || printf 'null')"
    case "$_dp_ft" in null|\"*\") ;; *) _dp_ft=null ;; esac
  fi
  local _dp_dir="${XDG_RUNTIME_DIR:-/tmp}/autopilot"
  mkdir -p "$_dp_dir" 2>/dev/null && chmod 700 "$_dp_dir" 2>/dev/null || true
  node -e '
const fs = require("fs");
let gateName = () => "other";
try { gateName = require(process.argv[1]).gateName; } catch {}
const msg = process.argv[2] || "";
let fleet = null;
try { const v = JSON.parse(process.argv[3]); if (typeof v === "string" && v) fleet = v; } catch {}
const row = { ts: new Date().toISOString(), script: process.argv[4], reason: msg.slice(0, 200), gate: gateName(msg), fleet_task: fleet, runner: process.argv[5] || null, model: process.argv[6] || null };
try { fs.appendFileSync(process.argv[7], JSON.stringify(row) + "\n"); } catch {}
' "$SELF_DIR/lib/dispatch-gate-names.js" "$1" "$_dp_ft" "dispatch-hetero" "$runner" "${MODEL:-}" "$_dp_dir/dispatch-refusals.jsonl" >/dev/null 2>&1 || true
  hetero_log_fallback "precondition_failed"
  # No-commit ledger row (fleet 01M9PJ17S9AGZKT9KGARFA7MSH, lib/disk-refused-dispatches.js): a
  # precondition failure produces no commit and never reaches emit(), so it records its own row —
  # one lineable reason (the refusal's first line, truncated) and the verbatim rerun command.
  # The disk-guard refusal path has already recorded (and set _DR_RECORDED=1) before it dies here.
  # _DR_RECORDED is set only when the record call actually succeeded, so a failed write is retried here.
  if [ "${_DR_RECORDED:-0}" -ne 1 ] && [ -f "$SELF_DIR/lib/disk-refused-dispatches.js" ]; then
    local _drp_task="${FLEET_TASK_ARG:-${HETERO_FLEET_TASK_ID:-${AUTOPILOT_FLEET_TASK:-}}}"
    local _drp_branch="${BRANCH:--}"
    [ -n "$_drp_branch" ] || _drp_branch="-"
    local _drp_reason="${1:-}"
    _drp_reason="${_drp_reason%%$'\n'*}"
    [ -n "$_drp_reason" ] || _drp_reason="precondition_failed"
    _drp_reason="${_drp_reason:0:300}"
    local _drp_rerun=""
    if [ "${ORIG_ARGS[@]+set}" = set ] && [ "${#ORIG_ARGS[@]}" -gt 0 ]; then
      _drp_rerun="$(printf '%q ' "${_DISPATCH_HETERO_SELF:-$0}" "${ORIG_ARGS[@]}")"
      _drp_rerun="${_drp_rerun% }"
    fi
    if node "$SELF_DIR/lib/disk-refused-dispatches.js" record --task "$_drp_task" --branch "$_drp_branch" \
      --label "${RC_ALARM_LABEL:-}" --prompt-file "${PROMPT_FILE:-}" --kind precondition_failed \
      --reason "$_drp_reason" --rerun "$_drp_rerun" >/dev/null 2>&1; then _DR_RECORDED=1; fi
  fi
  printf '{ "status": "precondition_failed", "fleet_task": %s, "runner": "%s", "model": "%s", "branch": "%s", "base": "%s", "commit": null, "files_changed": 0, "insertions": 0, "deletions": 0, "worktree": null, "agent_log": null, "error": "%s", "dispatcher_called": false, "model_calls": 0, "mutation_attempts": 0, "gate_attempts": 0, "resources_created": 0, "zero_diff_receipt_digest": null, "skill_mode_effective": "%s", "skills_injected": %s, "run_id": %s, "duplex": %s, "retention_lease": null, "usage": null, "num_turns": null%s }\n' \
    "$_dp_ft" "$runner" "$(_flat_json_escape "$MODEL")" "$(_flat_json_escape "$BRANCH")" "$(_flat_json_escape "$BASE")" "$(_flat_json_escape "$1")" \
    "$EFFECTIVE_SKILL_MODE" "$SKILLS_INJECTED_JSON" "$run_id_json" "$duplex_json" "$(fell_back_json_suffix)"
  record_task_fail_line "precondition_failed" "" "$1"
  exit 2
}

# Selected runner cannot meet --needs / brief Needs:, or --needs tried to lower a need.
# Exit 6 before any worktree. Status is capability_refused (schemas/dispatch-capability-refusal.schema.json).
die_capability() {
  local runner
  runner="$(current_runner_name)"
  local run_id_json="null"
  [ -n "${DISPATCH_RUN_ID:-}" ] && run_id_json="\"$(_flat_json_escape "$DISPATCH_RUN_ID")\""
  local duplex_json="null"
  [ "${IS_PI:-0}" -eq 1 ] && duplex_json="\"rpc\""
  printf '%s\n' "$1" >&2
  printf '{ "status": "capability_refused", "runner": "%s", "model": "%s", "branch": "%s", "base": "%s", "commit": null, "files_changed": 0, "insertions": 0, "deletions": 0, "worktree": null, "agent_log": null, "error": "%s", "dispatcher_called": false, "model_calls": 0, "mutation_attempts": 0, "gate_attempts": 0, "resources_created": 0, "zero_diff_receipt_digest": null, "skill_mode_effective": "%s", "skills_injected": %s, "run_id": %s, "duplex": %s, "retention_lease": null, "usage": null, "num_turns": null%s }\n' \
    "$runner" "$(_flat_json_escape "$MODEL")" "$(_flat_json_escape "$BRANCH")" "$(_flat_json_escape "$BASE")" "$(_flat_json_escape "$1")" \
    "$EFFECTIVE_SKILL_MODE" "$SKILLS_INJECTED_JSON" "$run_id_json" "$duplex_json" "$(fell_back_json_suffix)"
  record_task_fail_line "capability_refused" "" "$1"
  exit 6
}

# --- write sandbox (--sandbox bwrap; cc-shim only) -------------------------------------------
# Why: a local worker wrote outside its worktree three times (into the main checkout) and the
# main-checkout fingerprint only sees that AFTER the write. bwrap makes `/` read-only for the
# worker so the write fails first; the fingerprint stays as the second layer.
# Writable inside, and nothing else (this list is mirrored in references/hetero-dispatch.md):
#   1. the worktree ($WT)
#   2. this dispatch's own scratch dir ($SANDBOX_TMP: TMPDIR, the throwaway CLAUDE_CONFIG_DIR,
#      XDG_CACHE_HOME, the result envelope). Made per run, removed per run. Never the real
#      ~/.claude: that directory (and ~/.claude.json) is masked read-only.
#   3. /dev and /proc, bwrap's minimal device and proc mounts.
# The worktree's git admin dir lives under the main checkout and stays read-only: the worker
# is edit-only and the rail (outside the sandbox) does the commit. Network is untouched.
SANDBOX_PREFLIGHT_ERROR=""
SANDBOX_WT_PATH=""     # the worktree path kept for the result/manifest (WT is cleared when the worktree is reaped)
SANDBOX_GATE_PATH=""     # depth0-H (a): the effective PATH the sandboxed worker runs with (bwrap: broker bin + inherited; set by sandbox_setup). Empty -> emit falls back to $PATH
SANDBOX_TMP_PATH=""    # the scratch dir path kept for the result/manifest after SANDBOX_TMP is removed
SANDBOX_OUTBOX_PATH="" # the outbox leaf kept for the result/manifest/lane end line (SANDBOX_OUTBOX is never reaped, so both name the same live dir)
sandbox_preflight() {
  SANDBOX_PREFLIGHT_ERROR=""
  if ! command -v bwrap >/dev/null 2>&1; then
    SANDBOX_PREFLIGHT_ERROR="--sandbox bwrap requested but bwrap is not on PATH; refusing to run without the sandbox (no silent downgrade)"
    return 1
  fi
  if ! bwrap --ro-bind / / --dev /dev --proc /proc true >/dev/null 2>&1; then
    SANDBOX_PREFLIGHT_ERROR="--sandbox bwrap requested but bwrap cannot start here (user namespaces blocked?); refusing to run without the sandbox (no silent downgrade)"
    return 1
  fi
  return 0
}

# local_sandbox_endpoint_listed is scripts/lib/local-sandbox-endpoint.sh (one list).
# This script only implements. A role label in the environment does not make the
# worker read-only, so the gate is every cc-shim dispatch of a listed endpoint,
# not an AUTOPILOT_DISPATCH_ROLE allowlist. Read-only seats use other rails.
die_local_implementer_sandbox() {
  local endpoint="$1"
  local runner
  runner="$(current_runner_name)"
  local run_id_json="null"
  [ -n "${DISPATCH_RUN_ID:-}" ] && run_id_json="\"$(_flat_json_escape "$DISPATCH_RUN_ID")\""
  local duplex_json="null"
  [ "${IS_PI:-0}" -eq 1 ] && duplex_json="\"rpc\""
  local msg="local implementer endpoint ${endpoint} requires --sandbox bwrap (missing flag); refusing before any model call"
  printf '{ "status": "precondition_failed", "runner": "%s", "model": "%s", "branch": "%s", "base": "%s", "commit": null, "files_changed": 0, "insertions": 0, "deletions": 0, "worktree": null, "agent_log": null, "error": "%s", "dispatcher_called": false, "model_calls": 0, "mutation_attempts": 0, "gate_attempts": 0, "resources_created": 0, "zero_diff_receipt_digest": null, "skill_mode_effective": "%s", "skills_injected": %s, "run_id": %s, "duplex": %s, "retention_lease": null, "usage": null, "num_turns": null, "boundary_code": "local_implementer_sandbox_required" }\n' \
    "$runner" "$(_flat_json_escape "$MODEL")" "$(_flat_json_escape "$BRANCH")" "$(_flat_json_escape "$BASE")" "$(_flat_json_escape "$msg")" \
    "$EFFECTIVE_SKILL_MODE" "$SKILLS_INJECTED_JSON" "$run_id_json" "$duplex_json"
  record_task_fail_line "precondition_failed" "" "$msg"
  exit 2
}

require_local_implementer_sandbox() {
  [ "${IS_CCSHIM:-0}" -eq 1 ] || return 0
  [ -n "${ENDPOINT:-}" ] || return 0
  [ "${SANDBOX:-off}" = "bwrap" ] && return 0
  local listed_rc=0
  local_sandbox_endpoint_listed "$ENDPOINT" || listed_rc=$?
  case "$listed_rc" in
    0)
      echo "dispatch-hetero: listed local endpoint ${ENDPOINT} implies --sandbox bwrap" >&2
      SANDBOX="bwrap"
      sandbox_preflight || die_precondition "$SANDBOX_PREFLIGHT_ERROR"
      ;;
    1) local_scratch_tmpdir_setup ;;
    *) die_precondition "local implementer sandbox registry unreadable (scripts/lib/local-sandbox-endpoints.json); refusing cc-shim endpoint '${ENDPOINT}' without --sandbox bwrap" ;;
  esac
}

# local_scratch_tmpdir_setup: the non-bwrap local/cc-shim leg gets the same per-dispatch scratch
# dir the bwrap arm builds ($SANDBOX_TMP: worktree-external, writable, reaped after the worker by
# reap_sandbox_config_dir via cleanup/abort_dispatch), minus the bwrap-only members. Its tmp/ is
# exported so every ${TMPDIR:-/tmp} mktemp in the rail AND the worker env allowlist (which only
# forwards set-and-non-empty vars) land on it instead of a possibly read-only inherited TMPDIR or
# /tmp (the 2026-12-15 incidents: fleet 4 false reds, hangar bats EROFS). A TMPDIR that is set
# but broken — empty, missing, not traversable — is moved to an external parent selected by
# _dispatch_tmpdir_pick (fast-root/tmp, then /tmp; each checked for -d/-w/-x and outside the
# worker worktree $WT when it exists; the inherited TMPDIR is never a candidate, and there is
# no repo/checkout detection — the WT path is the only containment source) before the scratch
# dir is created. An UNSET TMPDIR is left alone; a broken one whose selection fails is kept and
# the creation below fails loudly rather than leaking a dir.
# Called only where the listed-endpoint gate decided SANDBOX stays off; bwrap seats keep the
# sandbox_setup path.
local_scratch_tmpdir_setup() {
  [ -n "${SANDBOX_TMP_LOCAL:-}" ] && return 0
  local _picked=""
  # Set-but-broken TMPDIR needs a re-pick; _dispatch_tmpdir_pick decides (its candidates are
  # fast-root/tmp and /tmp ONLY — the inherited TMPDIR is never one), each checked -d/-w/-x and
  # outside the worker worktree. An UNSET TMPDIR is left alone: it defaults to /tmp by contract,
  # and a host without a fast root must not gain a surprise dir. When the pick FAILS — neither
  # candidate is usable — mktemp -t would create the scratch dir under the inherited TMPDIR, i.e.
  # possibly inside the checkout: the whole point of the pick. Fail loudly instead; the caller
  # aborts before the worker starts.
  if [ -n "${TMPDIR+x}" ]; then
    _picked="$(_dispatch_tmpdir_pick "${WT:-}")" || _picked=""
    [ -n "$_picked" ] || return 1
    export TMPDIR="$_picked"
  fi
  SANDBOX_TMP_LOCAL="$(mktemp -d -t dispatch-hetero-sandbox-XXXXXX)" || return 1
  SANDBOX_TMP_LOCAL="$(realpath "$SANDBOX_TMP_LOCAL")" || return 1
  mkdir -p "$SANDBOX_TMP_LOCAL/tmp" || return 1
  export TMPDIR="$SANDBOX_TMP_LOCAL/tmp"
  return 0
}

# sandbox_nested_repo <path>: prints the nearest PROPER ancestor directory that holds a .git entry
# (a repo's working tree, main checkout or linked worktree alike) and returns 0; returns 1 when
# no ancestor is inside any repo. Strict on purpose: the independent clone the sandbox wants is
# a worktree that sits OUTSIDE every repo's working tree.
sandbox_nested_repo() {
  local d
  d="$(dirname "$1")"
  while [ -n "$d" ]; do
    if [ -e "$d/.git" ]; then printf '%s' "$d"; return 0; fi
    [ "$d" = "/" ] && break
    d="$(dirname "$d")"
  done
  return 1
}
# sandbox_outbox_setup: the sandbox outbox (plan 2026-12-19-sandbox-outbox.md P1, Fleet-Task
# 01MA7EBAFSQSQH32QBSQSS1MKT). Called by sandbox_setup BEFORE the bwrap argv is assembled.
# When a 26-char ticket id resolved, create <dispatch state root>/outbox/<ticket>/<dispatch-id>/
# OUTSIDE the sandbox (mode 0700), set SANDBOX_OUTBOX to that leaf, and let the caller bind ONLY
# this leaf writable and export AUTOPILOT_OUTBOX to it. The state root is the rail's runs dir
# (runs_dir_ensure / MANIFEST_DIR_PATH): under the production rails that is <fast-root>/tmp, never
# the tmp top level, so the tmp GC cannot take the worker's readback with it. No ticket id, no
# usable state root, or an unusable leaf: one stderr line, NO outbox (degrade, never block a
# dispatch); SANDBOX_OUTBOX stays empty. Never deletes anything (reap must not touch the
# outbox: the worker's files survive until scripts/outbox-collect.sh collects them).
sandbox_outbox_setup() {
  SANDBOX_OUTBOX=""
  SANDBOX_OUTBOX_PATH=""
  local ticket="${HETERO_FLEET_TASK_ID:-}"
  [[ "$ticket" =~ ^[0-9A-HJKMNP-TV-Z]{26}$ ]] || return 0   # no ticket id -> create nothing (plan P1)
  local rid="${DISPATCH_RUN_ID:-}"
  case "$rid" in
    ''|*/*|*..*) echo "sandbox: outbox skipped: run id unusable ($rid)" >&2; return 0 ;;
  esac
  local root="${MANIFEST_DIR_PATH:-}"
  if [ -z "$root" ] && declare -F runs_dir_ensure >/dev/null 2>&1 && runs_dir_ensure; then root="$RUNS_DIR_ENSURED"; fi
  if [ -z "$root" ] || [ ! -d "$root" ]; then echo "sandbox: outbox skipped: no dispatch state root" >&2; return 0; fi
  local leaf="$root/outbox/$ticket/$rid"
  if [ -e "$leaf" ] && [ ! -d "$leaf" ]; then echo "sandbox: outbox skipped: $leaf exists and is not a directory" >&2; return 0; fi
  # umask 077 in a SUBSHELL: only the mkdir runs restricted, the dispatch process keeps its own
  # umask (grok g1 finding 1: a `{ umask 077; ...; }` group would leak 077 into every later
  # manifest, result JSON and git file this process writes).
  if ! (umask 077; mkdir -p -- "$leaf"); then echo "sandbox: outbox skipped: could not create $leaf" >&2; return 0; fi
  SANDBOX_OUTBOX="$leaf"
  SANDBOX_OUTBOX_PATH="$leaf"
  return 0
}
# sandbox_outbox_end_line: the lane end line's outbox member (plan P1: "lane 收尾把 outbox 路徑寫進
# manifest 和 lane 結束行"). Empty unless this dispatch made an outbox; best-effort, never fails.
sandbox_outbox_end_line() {
  local p="${SANDBOX_OUTBOX_PATH:-${SANDBOX_OUTBOX:-}}"
  [ -n "$p" ] && printf 'outbox=%s' "$p"
  return 0
}
# sandbox_setup: make the per-dispatch scratch dir and the bwrap argv prefix (SANDBOX_ARGV).
sandbox_setup() {
  SANDBOX_TMP="$(mktemp -d -t dispatch-hetero-sandbox-XXXXXX)" || return 1
  SANDBOX_TMP="$(realpath "$SANDBOX_TMP")" || return 1
  SANDBOX_TMP_PATH="$SANDBOX_TMP"
  SANDBOX_WT_PATH="$WT"
  # Plan 2026-12-19 P1: the outbox leaf is created BEFORE the bwrap argv is assembled (below);
  # it is bound writable-only later in this function. Degrade, never block: a missing outbox
  # costs the readback, not the dispatch.
  declare -F sandbox_outbox_setup >/dev/null 2>&1 && sandbox_outbox_setup || true
  mkdir -p "$SANDBOX_TMP/tmp" "$SANDBOX_TMP/claude-config" "$SANDBOX_TMP/cache" "$SANDBOX_TMP/empty" || return 1
  # /run/user and /dev/shm stay masked here. run_worker uses SANDBOX_ARGV instead of
  # NONCLAUDE_HOME_DENY_PREFIX when --sandbox bwrap is on, so these overlays must
  # live on this argv or the user bus is reachable again.
  # The tmux socket dirs are covered too: /tmp/tmux-<uid> is the default tmux socket
  # directory, and the caller's TMUX_TMPDIR (saved in _AP_HOST_TMUX_TMPDIR before the
  # top-level unset) may point at another such dir. `/` is bound read-only (not /tmp
  # separately), so the host /tmp IS visible inside; these overlays hide the socket dirs
  # on top of it. Each --tmpfs is added only when the host dir EXISTS: under a read-only
  # root bind bwrap cannot create a missing destination dir, and a failing mount point
  # aborts the whole dispatch. The test seam (HETERO_TEST_TMUX_UID_DIR, honoured only with
  # AUTOPILOT_TEST_ALLOW_HETERO_SEAMS=1) lets the suite point the default-dir check at a
  # path it controls.
  local _ap_tmux_uid_dir="/tmp/tmux-$(id -u)"
  if [ "${AUTOPILOT_TEST_ALLOW_HETERO_SEAMS:-}" = "1" ] && [ -n "${HETERO_TEST_TMUX_UID_DIR:-}" ]; then
    _ap_tmux_uid_dir="$HETERO_TEST_TMUX_UID_DIR"
  fi
  # --unshare-pid: the worker gets a private PID namespace, so a background child or
  # orphan it leaves behind dies with the sandbox instead of reparenting to the host's
  # PID 1 (2026-12-18: a sandboxed fake ps recursed and ~170k processes leaked to the
  # host, load 3187). --proc /proc stays: with pid unshared it mounts the NEW pid
  # namespace's proc, which is exactly what the worker should see.
  SANDBOX_ARGV=(bwrap --die-with-parent --unshare-pid --ro-bind / / --dev /dev --proc /proc
    --tmpfs /dev/shm --tmpfs /run/user
    --bind "$WT" "$WT" --bind "$SANDBOX_TMP" "$SANDBOX_TMP")
  # Sandbox outbox (plan 2026-12-19 P1): bind ONLY the outbox leaf writable, at its own path,
  # after the base argv is assembled (a later --bind on the same path would win; nothing masks
  # the runs-dir leaf, so no overlay ordering concern). AUTOPILOT_OUTBOX rides the --setenv
  # block near the bottom of this function.
  if [ -n "${SANDBOX_OUTBOX:-}" ]; then
    SANDBOX_ARGV+=(--bind "$SANDBOX_OUTBOX" "$SANDBOX_OUTBOX")
  fi
  [ -d "$_ap_tmux_uid_dir" ] && SANDBOX_ARGV+=(--tmpfs "$_ap_tmux_uid_dir")
  # TMUX_TMPDIR is unset near the top of this script; the caller's original value rides in
  # _AP_HOST_TMUX_TMPDIR (saved there, and across the detach state file, before the unset).
  # When it points at a dir holding tmux-<uid>, that dir gets its own tmpfs overlay; the
  # live-TMUX_TMPDIR guard stays as a belt in case a future carrier re-exports it.
  if [ -n "${_AP_HOST_TMUX_TMPDIR:-}" ] && [ -d "${_AP_HOST_TMUX_TMPDIR}/tmux-$(id -u)" ]; then
    SANDBOX_ARGV+=(--tmpfs "${_AP_HOST_TMUX_TMPDIR}/tmux-$(id -u)")
  fi
  if [ -n "${TMUX_TMPDIR:-}" ]; then
    SANDBOX_ARGV+=(--tmpfs "$TMUX_TMPDIR")
  fi
  if [ "${FLEET_READONLY:-0}" -eq 1 ]; then
    local fleet_bin
    fleet_bin="${AUTOPILOT_FLEET_BIN:-${FLEET_BIN:-fleet}}"
    command -v "$fleet_bin" >/dev/null 2>&1 || return 1
    # Plan 2026-12-19-sandbox-outbox P2 (Fleet-Task 01MA7EBAFSQSQH32QBSQSS1MKT): the broker is
    # read-only + LIMITED WRITE. The allowed ticket id crosses the boundary as argv from OUTSIDE
    # the sandbox — never from the sandbox's own self-report — together with the engine and
    # dispatch-id that build the `[sandbox <engine> <dispatch-id>]` message prefix. The broker
    # re-derives the ticket's child set from the real fleet on every write request.
    local broker_ticket="${FLEET_TASK_ARG:-${HETERO_FLEET_TASK_ID:-${AUTOPILOT_FLEET_TASK:-}}}"
    FLEET_BROKER_DIR="$(mktemp -d "$SANDBOX_TMP/fleet-readonly-XXXXXX")" || return 1
    mkdir -p "$FLEET_BROKER_DIR/bin" || return 1
    cp "$SELF_DIR/lib/fleet-readonly-shim.js" "$FLEET_BROKER_DIR/bin/fleet" || return 1
    chmod 755 "$FLEET_BROKER_DIR/bin/fleet" || return 1
    node "$SELF_DIR/lib/fleet-readonly-broker.js" "$FLEET_BROKER_DIR/s" "$fleet_bin" "$broker_ticket" "$(current_runner_name)" "${DISPATCH_RUN_ID:-}" &
    FLEET_BROKER_PID=$!
    local n
    for n in {1..100}; do
      [ -S "$FLEET_BROKER_DIR/s" ] && break
      kill -0 "$FLEET_BROKER_PID" 2>/dev/null || return 1
      sleep 0.02
    done
    [ -S "$FLEET_BROKER_DIR/s" ] || return 1
    SANDBOX_ARGV+=(--bind "$FLEET_BROKER_DIR" "$FLEET_BROKER_DIR")
    SANDBOX_ARGV+=(--setenv AUTOPILOT_FLEET_READONLY_SOCKET "$FLEET_BROKER_DIR/s")
  fi
  # The gitfile stays read-only inside the sandbox: a writable pointer would let the worker aim the rail's own git at a hostile config.
  [ -f "$WT/.git" ] && SANDBOX_ARGV+=(--ro-bind "$WT/.git" "$WT/.git")
  if [ "${NONCLAUDE_HOME_DENY_ACTIVE:-0}" -eq 1 ] && [ "${#NONCLAUDE_HOME_DENY_BWRAP_ARGS[@]}" -gt 0 ]; then
    SANDBOX_ARGV+=("${NONCLAUDE_HOME_DENY_BWRAP_ARGS[@]}")
  else
    [ -d "${HOME:-/nonexistent}/.claude" ] && SANDBOX_ARGV+=(--ro-bind "$SANDBOX_TMP/empty" "$HOME/.claude")
    [ -f "${HOME:-/nonexistent}/.claude.json" ] && SANDBOX_ARGV+=(--ro-bind /dev/null "$HOME/.claude.json")
  fi
  # sandbox-hide-creds
  # Hide endpoint credential dir (endpoints.env location), user ~/.ssh, and lane token dir
  # (AUTOPILOT_GATEWAY_TOKEN_DIR) from the sandboxed worker without reading any secret file.
  local _ep_env="${AUTOPILOT_ENDPOINTS_ENV:-${HOME:-/nonexistent}/.autopilot/endpoints.env}"
  local _ep_dir _gw_dir _cand _real _prot _prot_real _is_prot _seen_hit _seen_item _pdir
  _ep_dir="$(dirname "$_ep_env")"
  _gw_dir="${AUTOPILOT_GATEWAY_TOKEN_DIR:-${HOME:-/nonexistent}/.config/local-llm-gateway/tokens}"
  local -a _prot_list=("/" "/tmp" "$WT" "$SANDBOX_TMP")
  [ -n "${HOME:-}" ] && _prot_list+=("$HOME")
  [ -n "${TMPDIR:-}" ] && _prot_list+=("$TMPDIR")
  local -a _path_dirs=()
  IFS=: read -r -a _path_dirs <<< "${PATH:-}"
  for _pdir in "${_path_dirs[@]+"${_path_dirs[@]}"}"; do
    [[ "$_pdir" == /* ]] && _prot_list+=("$_pdir")
  done
  local -a _prot_reals=()
  for _prot in "${_prot_list[@]}"; do
    _prot_real="$(readlink -m -- "$_prot" 2>/dev/null || printf '%s' "$_prot")"
    [ -n "$_prot_real" ] && _prot_reals+=("$_prot_real")
  done
  local -a _hide_dirs=()
  [ -n "$_ep_dir" ] && _hide_dirs+=("$_ep_dir")
  [ -n "${HOME:-}" ] && _hide_dirs+=("$HOME/.autopilot" "$HOME/.ssh" "$HOME/.config/local-llm-gateway/tokens")
  [ -n "$_gw_dir" ] && _hide_dirs+=("$_gw_dir")
  local -a _masked_dirs=()
  for _cand in "${_hide_dirs[@]}"; do
    [ -n "$_cand" ] && [ -d "$_cand" ] || continue
    _real="$(readlink -m -- "$_cand" 2>/dev/null || printf '%s' "$_cand")"
    [ -n "$_real" ] && [ -d "$_real" ] || continue
    _is_prot=0
    for _prot_real in "${_prot_reals[@]}"; do
      if [ "$_real" = "$_prot_real" ] || [ "$_real" = "/" ]; then
        _is_prot=1; break
      fi
      case "$_prot_real" in
        "$_real"/*) _is_prot=1; break ;;
      esac
    done
    if [ "$_is_prot" -eq 1 ]; then
      if [ "$_cand" = "$_ep_dir" ]; then
        if [ -f "$_ep_env" ]; then
          local _ep_file_real
          _ep_file_real="$(readlink -m -- "$_ep_env" 2>/dev/null || printf '%s' "$_ep_env")"
          [ -n "$_ep_file_real" ] && [ -f "$_ep_file_real" ] && SANDBOX_ARGV+=(--ro-bind /dev/null "$_ep_file_real")
        fi
        if [ -d "$_ep_dir/endpoints.d" ]; then
          local _epd_real
          _epd_real="$(readlink -m -- "$_ep_dir/endpoints.d" 2>/dev/null || printf '%s' "$_ep_dir/endpoints.d")"
          if [ -n "$_epd_real" ] && [ -d "$_epd_real" ]; then
            SANDBOX_ARGV+=(--ro-bind "$SANDBOX_TMP/empty" "$_epd_real")
          fi
        fi
      fi
      continue
    fi
    _seen_hit=0
    for _seen_item in "${_masked_dirs[@]+"${_masked_dirs[@]}"}"; do
      if [ "$_seen_item" = "$_real" ]; then _seen_hit=1; break; fi
    done
    [ "$_seen_hit" -eq 1 ] && continue
    _masked_dirs+=("$_real")
    SANDBOX_ARGV+=(--ro-bind "$SANDBOX_TMP/empty" "$_real")
  done
  # sandbox-hide-creds-end
  if [ "$(current_runner_name)" = "agy" ]; then
    # agy writes its own state under $HOME/.gemini (conversation cache, auth refresh).
    # Only bind $HOME/.gemini writable for the agy runner; keep $HOME/.claude masked/read-only.
    [ -n "${HOME:-}" ] || return 1
    local _home_real _gemini_real
    _home_real="$(readlink -m -- "$HOME")" || return 1
    _gemini_real="$(readlink -m -- "$HOME/.gemini")" || return 1
    case "$_gemini_real" in
      "$_home_real/.gemini") ;;
      *) return 1 ;;
    esac
    if [ -e "$_gemini_real" ] && [ ! -d "$_gemini_real" ]; then
      return 1
    fi
    mkdir -p "$_gemini_real" || return 1
    SANDBOX_ARGV+=(--bind "$_gemini_real" "$_gemini_real")
  fi
  if [ "$(current_runner_name)" = "cursor" ]; then
    # cursor writes its refreshed login token under $HOME/.config/cursor.
    # Only bind $HOME/.config/cursor writable for the cursor runner when it exists.
    [ -n "${HOME:-}" ] || return 1
    local _home_real _cursor_cfg_real
    _home_real="$(readlink -m -- "$HOME")" || return 1
    _cursor_cfg_real="$(readlink -m -- "$HOME/.config/cursor")" || return 1
    case "$_cursor_cfg_real" in
      "$_home_real/.config/cursor") ;;
      *) return 1 ;;
    esac
    if [ -e "$_cursor_cfg_real" ] && [ ! -d "$_cursor_cfg_real" ]; then
      return 1
    fi
    if [ -d "$_cursor_cfg_real" ]; then
      SANDBOX_ARGV+=(--bind "$_cursor_cfg_real" "$_cursor_cfg_real")
    fi
  fi
  if [ "${IS_CODEX:-0}" -eq 1 ] && [ -n "${NONCLAUDE_HOME_DENY_TMPDIR:-}" ]; then
    SANDBOX_ARGV+=(--bind "$NONCLAUDE_HOME_DENY_TMPDIR" "$NONCLAUDE_HOME_DENY_TMPDIR")
  fi
  SANDBOX_ARGV+=(--setenv TMPDIR "$SANDBOX_TMP/tmp"
    --setenv XDG_CACHE_HOME "$SANDBOX_TMP/cache" --setenv AUTOPILOT_EVIDENCE_NOTES "$SANDBOX_TMP/evidence-notes.md")
  # Sandbox outbox (plan 2026-12-19 P1): the worker writes its readback under AUTOPILOT_OUTBOX
  # (the leaf bound writable above); empty when no ticket resolved, so nothing is advertised.
  [ -n "${SANDBOX_OUTBOX:-}" ] && SANDBOX_ARGV+=(--setenv AUTOPILOT_OUTBOX "$SANDBOX_OUTBOX")
  if [ "${NONCLAUDE_HOME_DENY_ACTIVE:-0}" -ne 1 ]; then
    SANDBOX_ARGV+=(--setenv CLAUDE_CONFIG_DIR "$SANDBOX_TMP/claude-config")
  fi
  # Belt-and-braces for the tmux session vars: the allowlist above never forwards them and
  # sandbox_setup is only reached with them unset, but the deny-prefix path (and any future
  # env carrier) must not resurrect TMUX / TMUX_PANE / TMUX_TMPDIR inside the sandbox.
  SANDBOX_ARGV+=(--unsetenv TMUX --unsetenv TMUX_PANE --unsetenv TMUX_TMPDIR)
  # depth0-H (a): the PATH the sandboxed worker actually runs with. The effective PATH is
  # the FLEET_READONLY broker bin (when present) over the inherited PATH; it is INSTALLED
  # into the sandbox with --setenv PATH so the worker and sandbox_gate_bins_json (in emit)
  # resolve the gate executables against the same environment the resolver reports.
  SANDBOX_GATE_PATH="$PATH"
  [ -n "${FLEET_BROKER_DIR:-}" ] && SANDBOX_GATE_PATH="$FLEET_BROKER_DIR/bin:$SANDBOX_GATE_PATH"
  SANDBOX_ARGV+=(--setenv PATH "$SANDBOX_GATE_PATH")
  SANDBOX_ARGV+=(--chdir "$WT" --)
  return 0
}
sandbox_teardown() {
  reap_sandbox_config_dir
}
# sandbox_count_denied: EROFS lines the worker's own output shows. A count is only what the output
# reveals (a worker can swallow the error), so no sighting reports "unknown", never 0.
sandbox_count_denied() {
  local n=0
  SANDBOX_DENIED="unknown"
  [ -n "${LOG:-}" ] && [ -f "$LOG" ] && n="$(grep -ciE 'read-only file system|EROFS' "$LOG" 2>/dev/null || true)"
  [[ "$n" =~ ^[0-9]+$ ]] && [ "$n" -gt 0 ] && SANDBOX_DENIED="$n"
  sandbox_count_blocked
  return 0
}
# sandbox_count_blocked: SANDBOX_BLOCKED (integer, 0 = none seen) and SANDBOX_BLOCKED_SAMPLES (JSON array, at most
# 3 absolute paths, never file contents). Two signals, the larger count wins (they can describe the same failures,
# so they are not added): (1) tool_result blocks in the worker's own session transcripts under the throwaway
# CLAUDE_CONFIG_DIR ($SANDBOX_TMP/claude-config/projects), which hold the raw tool error even when the model never
# repeats it; (2) lines of the worker log with `Read-only file system` / EROFS. Blind spots: a count is of failed
# tool results or log lines, not of syscalls; a write the worker never tried through a logged tool, or a runner that
# writes no transcript, shows nothing; a model quoting the phrase in prose is a false positive. Observation only:
# never touches the exit code or the status.
sandbox_count_blocked() {
  SANDBOX_BLOCKED=0
  SANDBOX_BLOCKED_SAMPLES="[]"
  local out
  out="$(node - "${LOG:-}" "${SANDBOX_TMP:-}/claude-config/projects" <<'NODE' 2>/dev/null || true
const fs = require('fs');
const path = require('path');
const RE = /read-only file system|EROFS/i;
function samplePath(text) {
  const m = /:\s*(\/[^\s:'"`]+):\s*Read-only/i.exec(text) || /['"`](\/[^'"`\s]+)['"`]/.exec(text) || /\s(\/[A-Za-z0-9_.\/-]+)/.exec(text);
  return m ? m[1] : null;
}
let logN = 0; const logS = [];
try {
  for (const line of fs.readFileSync(process.argv[2], 'utf8').split('\n')) {
    if (!RE.test(line)) continue;
    logN += 1; const p = samplePath(line); if (p && !logS.includes(p)) logS.push(p);
  }
} catch {}
let trN = 0; const trS = [];
function texts(c) {
  if (typeof c === 'string') return [c];
  if (Array.isArray(c)) return c.flatMap((x) => (typeof x === 'string' ? [x] : (x && typeof x.text === 'string' ? [x.text] : [])));
  return [];
}
let rootReal = null; try { rootReal = fs.realpathSync(process.argv[3]); } catch {}
function walk(dir) {
  let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of ents) {
    const f = path.join(dir, e.name);
    if (e.isDirectory()) walk(f);
    else if (e.isFile() && e.name.endsWith('.jsonl')) {
      // regular files only (a worker-planted symlink must not pull in another run's transcript), and the real path must stay under the projects dir
      let raw; try { const rp = fs.realpathSync(f); if (!rootReal || !rp.startsWith(rootReal + path.sep)) continue; raw = fs.readFileSync(f, 'utf8'); } catch { continue; }
      for (const line of raw.split('\n')) {
        if (!line.includes('tool_result')) continue;
        let o; try { o = JSON.parse(line); } catch { continue; }
        const blocks = o && o.message && Array.isArray(o.message.content) ? o.message.content : [];
        for (const b of blocks) {
          if (!b || b.type !== 'tool_result') continue;
          const t = texts(b.content).join('\n');
          if (!RE.test(t)) continue;
          trN += 1; const p = samplePath(t); if (p && !trS.includes(p)) trS.push(p);
        }
      }
    }
  }
}
walk(process.argv[3]);
const n = Math.max(logN, trN);
const pool = trN >= logN ? trS.concat(logS) : logS.concat(trS);
process.stdout.write(JSON.stringify({ n, samples: [...new Set(pool)].slice(0, 3) }));
NODE
)"
  local n
  n="$(printf '%s' "$out" | node -e 'try{process.stdout.write(String(JSON.parse(require("fs").readFileSync(0,"utf8")).n))}catch{}' 2>/dev/null || true)"
  if [[ "$n" =~ ^[0-9]+$ ]]; then
    SANDBOX_BLOCKED="$n"
    SANDBOX_BLOCKED_SAMPLES="$(printf '%s' "$out" | node -e 'process.stdout.write(JSON.stringify(JSON.parse(require("fs").readFileSync(0,"utf8")).samples))' 2>/dev/null || echo '[]')"
  fi
  return 0
}
# wt_gitfile_check: 0 when $WT/.git is still the regular file recorded at worktree creation. Anything else
# (symlink, directory, other content) sets WT_GITFILE_ERROR and returns 1; the caller must then run no git
# against $WT. Independent of --sandbox: it is the rail-side half of the gitfile guard. The `.scratch/` dir
# at the worktree root is engine scratch (implementer temp space, never committed): it is removed before
# the nested-repo scan (read-only scratch gets its user perms restored first; a scratch dir that cannot be
# removed refuses the check instead of being pruned blind), and nested .git under it never triggers
# nested_git; any other nested .git is refused.
WT_GITFILE_EXPECTED=""
WT_GITFILE_ERROR=""
wt_gitfile_resolve() {
  node - "$WT" <<'NODE'
const fs = require('fs'), path = require('path');
try {
  const wt = process.argv[2], file = path.join(wt, '.git');
  if (!fs.lstatSync(file).isFile()) process.exit(1);
  const raw = fs.readFileSync(file, 'utf8');
  const match = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(raw);
  if (!match) process.exit(1);
  const dir = fs.realpathSync(path.resolve(wt, match[1]));
  if (!fs.statSync(dir).isDirectory()) process.exit(1);
  process.stdout.write(dir);
} catch { process.exit(1); }
NODE
}
wt_gitfile_check() {
  # .scratch/ is engine scratch (implementer temp space, never committed): remove it before the scan so
  # residue repos left under it do not turn a committed result into boundary_rejected. Scratch can be
  # read-only (chmod 555): restore user perms on the real dirs (never following symlinks) before rm, and
  # fail closed if anything survives — pruning a subtree that could not be removed would hide a nested
  # .git from the scan below instead of refusing it.
  if [ -e "$WT/.scratch" ] || [ -L "$WT/.scratch" ]; then
    if [ ! -L "$WT/.scratch" ] && [ -d "$WT/.scratch" ]; then
      find -P "$WT/.scratch" -type d -exec chmod u+rwx {} + 2>/dev/null || true
    fi
    rm -rf -- "$WT/.scratch" 2>/dev/null || true
    if [ -e "$WT/.scratch" ] || [ -L "$WT/.scratch" ]; then
      WT_GITFILE_ERROR="nested_git: could not remove the worktree's .scratch/ scratch dir before the nested-repo scan; no git was run against the worktree"
      return 1
    fi
  fi
  # Reject nested repositories before any host git can read their configuration. The .scratch/ subtree is
  # excluded from the scan (engine scratch, see above); any other nested .git is still refused. find runs
  # from inside $WT with constant relative patterns, so a worktree path containing glob metacharacters
  # ([, ], *, \) is never reinterpreted as an fnmatch pattern, and a trailing slash cannot break a match.
  # No -mindepth: it is a global find option that would also suppress the -prune at depth 1, so the
  # worktree's own .git gitfile is excluded by exact -path './.git', and the start point "." can never
  # match -iname .git.
  local nested
  if ! nested="$(cd -- "$WT" && find . \
      -path './.scratch' -prune \
      -o -path './.git' -prune \
      -o \( -iname .git -prune -print \) 2>/dev/null)"; then
    WT_GITFILE_ERROR="nested_git: failed to inspect the worktree for nested .git entries; no git was run against the worktree"
    return 1
  fi
  if [ -n "$nested" ]; then
    WT_GITFILE_ERROR="nested_git: nested .git entry exists inside the worktree; no git was run against the worktree"
    return 1
  fi
  local actual
  actual="$(wt_gitfile_resolve)" || actual=""
  if [ -z "${WT_GITFILE_EXPECTED:-}" ] || [ -z "$actual" ] || [ "$actual" != "$WT_GITFILE_EXPECTED" ]; then
    WT_GITFILE_ERROR="gitfile_repointed: root .git is invalid or points to a different gitdir; no git was run against the worktree"
    return 1
  fi
  return 0
}
# wt_record_gitfile_from_registry <path>: for --reuse-worktree, the expected gitfile is what the main repo's
# own registry says (<common>/worktrees/<name>/gitdir names this worktree's .git), never the file as the
# previous round left it. Sets WT_GITFILE_EXPECTED; 1 when the worktree is not registered that way.
wt_record_gitfile_from_registry() {
  local d
  for d in "$_wt_common_dir"/worktrees/*/; do
    d="${d%/}"
    [ -f "$d/gitdir" ] || continue
    if [ "$(cat "$d/gitdir" 2>/dev/null)" = "$1/.git" ]; then
      WT_GITFILE_EXPECTED="$(realpath "$d")"
      return 0
    fi
  done
  return 1
}
# _wt_git: git against $WT with the config-driven command hooks off: core.fsmonitor can name any command and a
# relative core.hooksPath resolves inside the writable worktree. The rail's wrapper commit never relied on a
# hook (it already passes --no-verify, and its boundary gates are rail code, not git hooks).
_wt_safe_run() {
  local count="${GIT_CONFIG_COUNT:-0}"
  [[ "$count" =~ ^[0-9]+$ ]] || return 1
  env -u GIT_INDEX_FILE GIT_CONFIG_NOSYSTEM=1 "GIT_DIR=$WT_GITFILE_EXPECTED" "GIT_WORK_TREE=$WT" "GIT_CONFIG_COUNT=$((count + 2))" \
    "GIT_CONFIG_KEY_${count}=core.hooksPath" "GIT_CONFIG_VALUE_${count}=/dev/null" \
    "GIT_CONFIG_KEY_$((count + 1))=core.fsmonitor" "GIT_CONFIG_VALUE_$((count + 1))=false" "$@"
}
# Build-junk directories never enter a wrapper commit (fleet 01MA5P31X7ZBGZS5WVABSE8FGR): untracked
# target/ .target-local/ .scratch/ node_modules/ at any depth are excluded for every wrapper git call
# (core.excludesFile = a file under the worktree's own gitdir, so no shared repo exclude is touched
# and the tree stays "clean" for the dirty check). Already-tracked files are unaffected.
# .local/state/ is runtime HOME state that lands in the worktree when HOME points there
# (fleet 01MA6R0SP4); only that prefix is excluded.
_wt_junk_excludes_file() {
  local f="${WT_GITFILE_EXPECTED:-}/autopilot-build-junk-exclude" prev=""
  [ -n "${WT_GITFILE_EXPECTED:-}" ] && [ -d "$WT_GITFILE_EXPECTED" ] || return 1
  if [ ! -f "$f" ]; then
    prev="$(git config --get core.excludesFile 2>/dev/null || true)"
    case "$prev" in "~/"*) prev="${HOME:-}/${prev#\~/}" ;; esac
    { printf '%s\n' 'target/' '.target-local/' '.scratch/' 'node_modules/' '.local/state/'
      if [ -n "$prev" ] && [ -r "$prev" ]; then cat "$prev"; fi
    } > "$f.tmp.$$" 2>/dev/null && mv -f "$f.tmp.$$" "$f" 2>/dev/null || { rm -f "$f.tmp.$$" 2>/dev/null; return 1; }
  elif ! grep -qxF '.local/state/' "$f" 2>/dev/null; then
    printf '%s\n' '.local/state/' >> "$f" 2>/dev/null || true
  fi
  printf '%s' "$f"
}
_wt_git() {
  local _jx=""
  _jx="$(_wt_junk_excludes_file 2>/dev/null || true)"
  _wt_safe_run git --git-dir="$WT_GITFILE_EXPECTED" --work-tree="$WT" -C "$WT" -c core.hooksPath=/dev/null -c core.fsmonitor=false ${_jx:+-c "core.excludesFile=$_jx"} "$@"
}

target_precommit_setting() { # key env-name default
  local key="$1" env_name="$2" default="$3" value="${!2-}" config_file="${AUTOPILOT_CONFIG_FILE:-${HOME:-}/.autopilot/config.json}"
  if [ -n "$value" ]; then printf '%s' "$value"; return 0; fi
  node - "$config_file" "$key" "$default" <<'NODE'
const fs = require('fs');
const [file, key, fallback] = process.argv.slice(2);
try {
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  const value = config && config[key];
  if (typeof value === 'string' || typeof value === 'number') process.stdout.write(String(value));
  else process.stdout.write(fallback);
} catch { process.stdout.write(fallback); }
NODE
}

# host_tip_verify_mode — host-level default for tip verification. Env wins;
# otherwise the nested key dispatch.tip_verify in the same config file
# target_precommit_setting reads. Empty string when unreadable or absent.
host_tip_verify_mode() {
  local value="${AUTOPILOT_DISPATCH_TIP_VERIFY:-}" config_file="${AUTOPILOT_CONFIG_FILE:-${HOME:-}/.autopilot/config.json}"
  if [ -n "$value" ]; then printf '%s' "$value"; return 0; fi
  node - "$config_file" <<'NODE'
const fs = require('fs');
try {
  const config = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  const value = config && config.dispatch && config.dispatch.tip_verify;
  if (typeof value === 'string') process.stdout.write(value);
} catch {}
NODE
}

target_precommit_json() {
  TARGET_PRECOMMIT_STATUS="${TARGET_PRECOMMIT_STATUS:-skipped}" \
  TARGET_PRECOMMIT_HOOK="${TARGET_PRECOMMIT_HOOK:-}" \
  TARGET_PRECOMMIT_RC="${TARGET_PRECOMMIT_RC:-}" \
  TARGET_PRECOMMIT_TAIL="${TARGET_PRECOMMIT_TAIL:-}" node -e '
    const p = process.env;
    process.stdout.write(JSON.stringify({
      status: p.TARGET_PRECOMMIT_STATUS,
      hook: p.TARGET_PRECOMMIT_HOOK || null,
      rc: /^-?[0-9]+$/.test(p.TARGET_PRECOMMIT_RC || "") ? Number(p.TARGET_PRECOMMIT_RC) : null,
      tail: p.TARGET_PRECOMMIT_TAIL || ""
    }));
  '
}

run_target_precommit() {
  local base="$1" tip="$2" setting timeout_s top hooks_path hook hook_rel tmp out rc=0 git_dir index_path cfg_path
  TARGET_PRECOMMIT_STATUS="skipped"; TARGET_PRECOMMIT_HOOK=""; TARGET_PRECOMMIT_RC=""; TARGET_PRECOMMIT_TAIL="no new commits"
  [ "${AUTOPILOT_TARGET_PRECOMMIT_TEST_SKIP:-0}" = 1 ] && { TARGET_PRECOMMIT_TAIL="disabled by test negative control"; return 0; }
  [ -n "$base" ] && [ -n "$tip" ] && [ "$base" != "$tip" ] || return 0
  setting="$(target_precommit_setting target_precommit AUTOPILOT_TARGET_PRECOMMIT on)"
  if [ "$setting" = off ]; then TARGET_PRECOMMIT_TAIL="disabled by AUTOPILOT_TARGET_PRECOMMIT/config"; return 0; fi
  timeout_s="$(target_precommit_setting target_precommit_timeout_s AUTOPILOT_TARGET_PRECOMMIT_TIMEOUT_S 300)"
  [[ "$timeout_s" =~ ^[1-9][0-9]{0,4}$ ]] || timeout_s=300
  [ "$timeout_s" -le 86400 ] || timeout_s=300
  top="$(git rev-parse --show-toplevel 2>/dev/null)" || { TARGET_PRECOMMIT_TAIL="target repository root unavailable"; return 0; }
  hooks_path="$(git -C "$top" config --local --path core.hooksPath 2>/dev/null || true)"
  if [ -n "$hooks_path" ]; then
    case "$hooks_path" in /*) hooks_path="$hooks_path" ;; *) hooks_path="$top/$hooks_path" ;; esac
    hook="$hooks_path/pre-commit"
  else
    hook="$(git -C "$top" rev-parse --path-format=absolute --git-path hooks/pre-commit 2>/dev/null || true)"
  fi
  [ -n "$hook" ] && [ -f "$hook" ] && [ -x "$hook" ] || { TARGET_PRECOMMIT_STATUS="absent"; TARGET_PRECOMMIT_TAIL="no executable regular pre-commit hook"; return 0; }
  hook_rel="$(realpath --relative-to="$top" "$hook" 2>/dev/null || printf '%s' "$hook")"
  TARGET_PRECOMMIT_HOOK="$hook_rel"
  if [ "$top" = "$(cd "$SELF_DIR/.." && pwd -P)" ] && [ "$hook" = "$top/.githooks/pre-commit" ]; then
    TARGET_PRECOMMIT_STATUS="skipped"; TARGET_PRECOMMIT_TAIL="autopilot .githooks/pre-commit gates run at merge"; return 0
  fi
  tmp="$(mktemp -d "${TMPDIR:-/tmp}/autopilot-target-precommit-XXXXXX")" || { TARGET_PRECOMMIT_STATUS="fail"; TARGET_PRECOMMIT_RC=1; TARGET_PRECOMMIT_TAIL="could not create temporary worktree directory"; return 0; }
  rmdir "$tmp" 2>/dev/null || true
  out="${tmp}.hook-output"; cfg_path="${tmp}.git-config"
  if ! git -C "$top" worktree add --detach "$tmp" "$base" >"$out" 2>&1; then
    rc=1
  elif { [ "${SCRATCH:-0}" -eq 1 ] && ! git -C "$tmp" read-tree --reset -u "$tip" >>"$out" 2>&1; } \
    || { [ "${SCRATCH:-0}" -ne 1 ] && ! git -C "$tmp" read-tree -m -u "$tip" >>"$out" 2>&1; }; then
    rc=1
  else
    git_dir="$(git -C "$tmp" rev-parse --absolute-git-dir 2>/dev/null)"
    index_path="$(git -C "$tmp" rev-parse --path-format=absolute --git-path index 2>/dev/null)"
    timeout --signal=TERM --kill-after=2 "${timeout_s}s" env GIT_DIR="$git_dir" GIT_WORK_TREE="$tmp" GIT_INDEX_FILE="$index_path" \
      bash -c 'cd "$1" && exec "$2"' bash "$tmp" "$hook" </dev/null >>"$out" 2>&1 || rc=$?
  fi
  if [ "$rc" -eq 0 ]; then TARGET_PRECOMMIT_STATUS="pass"; else
    if [ "$rc" -eq 124 ] || [ "$rc" -eq 137 ]; then TARGET_PRECOMMIT_STATUS="timeout"; else TARGET_PRECOMMIT_STATUS="fail"; fi
    TARGET_PRECOMMIT_RC="$rc"
  fi
  TARGET_PRECOMMIT_TAIL="$(node - "$SELF_DIR/../hooks/_shared/secret-patterns.js" "$out" <<'NODE'
const fs = require('fs');
const secrets = require(process.argv[2]);
const text = secrets.redactOutput(fs.readFileSync(process.argv[3], 'utf8'));
process.stdout.write(text.split(/\r?\n/).slice(-20).join('\n'));
NODE
  )"
  git -C "$top" worktree remove --force "$tmp" >/dev/null 2>&1 || true
  git -C "$top" worktree prune >/dev/null 2>&1 || true
  rm -f -- "$out" "$cfg_path"
}

# _gb_abs_path <path> [base]: absolutize a path WITHOUT realpath (finding
# [gate-bin-realpath]: the controlled PATH a gate-bin resolver reports on may itself lack
# realpath, so the resolver must not depend on it). Deliberately lexical: the result KEEPS
# any symlink in the matched path exactly as PATH named it — dereferencing would report the
# target directory instead of the fixture-controlled PATH location. Empty and "." segments
# and trailing slashes are dropped, ".." is kept as-is (a lexical join still answers with an
# absolute path, which is the contract). A relative <path> joins <base>; when <base> is empty
# the match is unresolved (return 1) — the caller pre-joins relative PATH components against
# the worker cwd, never the dispatcher's. The result must start with "/" or the caller treats
# the match as unresolved.
_gb_abs_path() {
  local p="${1:-}" base="${2:-}" out=""
  [ -n "$p" ] || return 1
  case "$p" in
    /*) out="$p" ;;
    *)  [ -n "$base" ] || return 1
        out="$base/$p" ;;
  esac
  # Lexical normalize: split on "/", drop empty and "." segments, keep ".." as-is.
  local -a _segs=() _parts=()
  local _seg _pi=0 r=""
  IFS='/' read -r -a _segs <<<"$out"
  for _seg in "${_segs[@]}"; do
    case "$_seg" in
      ""|".") ;;
      *) _parts+=("$_seg") ;;
    esac
  done
  while [ "$_pi" -lt "${#_parts[@]}" ]; do
    r="$r/${_parts[$_pi]}"
    _pi=$((_pi + 1))
  done
  [ -n "$r" ] || r="/"
  printf '%s' "$r"
}

# _gb_json_escape: JSON string-escape a value — backslash, double quote, and every JSON
# control character (the C0 range 0x00–0x1F). A path value may legitimately carry control
# bytes (an attacker-chosen worktree name); raw C0 inside a JSON string is invalid per
# RFC 8259, so each is escaped (\n \r \t \b \f, else \u00XX). The pure-bash loop below does
# the whole C0 range, so a node-less host still emits valid JSON. Kept tiny and
# dependency-free so the gate-bins test can lift the pair verbatim out of this script.
_gb_json_escape() {
  local s="$1" LC_ALL=C
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  s="${s//$'\n'/\\n}"
  s="${s//$'\r'/\\r}"
  s="${s//$'\t'/\\t}"
  s="${s//$'\b'/\\b}"
  s="${s//$'\f'/\\f}"
  # Remaining C0 bytes -> \u00XX (lowercase hex).
  # Finding [gate-json-control-bytes]: a node-less host must NOT leave unnamed C0 bytes
  # (e.g. 0x1B) raw, or the whole result JSON is invalid. This loop walks the string
  # char-by-char and escapes every 0x01-0x1F the named replacements above did not already
  # cover; it is the ONLY C0 pass (finding [gate-escape-node]: a second "node pass" was
  # lossy — a node decoy that exits without printing replaced the escaped string with
  # empty output — and redundant, since this loop already covers the full C0 range).
  # 0x00 is unreachable (bash cannot hold a NUL in $1). No line inside this function may
  # start with `}`: the gate-bins test lifts this function with a [\s\S]*?\n\} regex,
  # which would truncate at any line-leading brace and emit a syntax error into the
  # lifted harness.
  local _ch _code _esc _res="" _i
  for (( _i = 0; _i < ${#s}; _i++ )); do
    _ch="${s:_i:1}"
    printf -v _code '%d' "'${_ch}" 2>/dev/null || _code=""
    if [ -n "$_code" ] && [ "$_code" -le 31 ]; then
      printf -v _esc '\\u%04x' "$_code" 2>/dev/null || _esc=""
      if [ -n "$_esc" ]; then _res+="$_esc"; else _res+="$_ch"; fi
    else
      _res+="$_ch"
    fi
  done
  s="$_res"
  printf '%s' "$s"
}

# sandbox_gate_bins_json <PATH> [<WORKER_CWD>]: emit the additive `sandbox_gate_bins`
# result object — depth0-H (a): the executables the tip verification and repo gates invoke,
# resolved against the PATH the sandboxed worker runs with ($1; empty = current PATH):
#   - node/git/bash/timeout: first executable match walking the PATH directories;
#   - the repo scripts/ gate entry points: checked against $SELF_DIR (the host root is bound
#     read-only into the bwrap sandbox, so they are visible at their host paths).
# Finding [gate-path-resolution]: PATH components are resolved against the WORKER's working
# directory ($2; the bwrap --chdir target / the runner's --cwd), not the dispatcher's: an
# empty component means "." for the worker, and a relative component ("./bin", "bin") is
# only meaningful from where the worker actually runs. Resolving them against the dispatcher
# cwd can report the wrong executable (or none) — the resolver exists to prevent that lie.
# Each key maps to the resolved ABSOLUTE path, or "missing" when unresolvable. Observation
# only: never fails the run, never touches an existing result field.
sandbox_gate_bins_json() {
  local _path="${1:-$PATH}"
  local _wcwd="${2:-}"
  local _name _dir _rest _val _out="" _first=1
  local -a _gate_bins=(node git bash timeout)
  local -a _gate_scripts=(
    affected-suites.js
    completeness-scan.sh
    check-redispatch-prompt.sh
    check-phase-review-receipt.js
    check-unmerged-ship.js
  )
  # Worker cwd must be absolute: relative PATH components resolve against it, never
  # against the dispatcher's working directory. Lexical absolutization only — no realpath
  # (finding [gate-bin-realpath]: the controlled PATH under report may lack it).
  if [ -n "$_wcwd" ]; then
    case "$_wcwd" in
      /*) ;;
      *) _wcwd="$(_gb_abs_path "$_wcwd" "${PWD:-/}" 2>/dev/null || true)" ;;
    esac
    case "$_wcwd" in
      /*) ;;
      *) _wcwd="" ;;
    esac
  fi
  for _name in "${_gate_bins[@]}"; do
    _val=""
    # Trailing colon is an empty component (POSIX: current directory). Append a
    # sentinel so the last component is not dropped.
    _rest="${_path}:"
    while [ -n "$_rest" ]; do
      _dir="${_rest%%:*}"
      _rest="${_rest#*:}"
      # Empty component = "." resolved against the worker cwd (never the dispatcher's).
      [ -n "$_dir" ] || _dir="."
      # Relative components resolve against the worker cwd; skip them when that cwd
      # is unknown rather than resolving against the dispatcher or emitting a relative path.
      case "$_dir" in
        /*) ;;
        *)
          [ -n "$_wcwd" ] || continue
          _dir="$_wcwd/$_dir"
          ;;
      esac
      if [ -x "$_dir/$_name" ] && [ ! -d "$_dir/$_name" ]; then
        _val="$_dir/$_name"
        break
      fi
    done
    if [ -n "$_val" ]; then
      # Lexical absolutization (no realpath — finding [gate-bin-realpath]): collapses "." /
      # relative joins into one absolute path while KEEPING any symlink in the matched
      # path exactly as the controlled PATH named it.
      _val="$(_gb_abs_path "$_val" 2>/dev/null || true)"
      case "$_val" in
        /*) ;;
        *) _val="" ;;
      esac
    fi
    if [ -n "$_val" ]; then
      _val="$(_gb_json_escape "$_val")"
    else
      _val="missing"
    fi
    if [ "$_first" -eq 1 ]; then _first=0; else _out="$_out, "; fi
    _out="$_out\"$_name\": \"$_val\""
  done
  for _name in "${_gate_scripts[@]}"; do
    # Executable resolution, not mere existence: a gate invoked by name inside bwrap fails
    # when the file is present but not executable, so reporting it as "resolved" would be
    # a lie the resolver exists to prevent.
    if [ -x "$SELF_DIR/$_name" ] && [ ! -d "$SELF_DIR/$_name" ]; then
      _val="$(_gb_json_escape "$SELF_DIR/$_name")"
    else
      _val="missing"
    fi
    if [ "$_first" -eq 1 ]; then _first=0; else _out="$_out, "; fi
    _out="$_out\"$_name\": \"$_val\""
  done
  printf '{%s}' "$_out"
}

# sandbox_json: the `sandbox` object for the result JSON and the manifest.
sandbox_json() {
  local denied="\"unknown\"" tmp="${SANDBOX_TMP_PATH:-<per-dispatch scratch dir>}"
  [[ "${SANDBOX_DENIED:-}" =~ ^[0-9]+$ ]] && denied="$SANDBOX_DENIED"
  # `writable` stays EXACTLY the two bound host paths (worktree + scratch dir): existing suites
  # pin it as a two-entry list. The outbox leaf is also bound writable (plan 2026-12-19 P1), but
  # it rides its own additive `outbox` member (null when no ticket resolved), never a third
  # writable entry.
  local outbox_json="null"
  if [ -n "${SANDBOX_OUTBOX_PATH:-${SANDBOX_OUTBOX:-}}" ]; then
    outbox_json="\"$(_flat_json_escape "${SANDBOX_OUTBOX_PATH:-${SANDBOX_OUTBOX:-}}")\""
  fi
  printf '{"mode":"bwrap","writable":["%s","%s"],"outbox":%s,"denied_writes":%s}' \
    "$(_flat_json_escape "${SANDBOX_WT_PATH:-${WT:-}}")" "$(_flat_json_escape "$tmp")" "$outbox_json" "$denied"
}

# The endpoint pre-probe (scripts/lib/endpoint-probe.sh) found the local endpoint down or busy BEFORE any
# worker or worktree was opened. Same result the post-hoc classifier gives a dead worker
# (status engine_unavailable, "engine unavailable (<class>)"). Exit 1 like every engine_unavailable.
# dispatcher_called stays true (the engine rejects dispatcher_called:false on a non-committed result
# before it reads engine_unavailable); model_calls 0 and resources_created 0 say that no worker ran.
# A configured cloud-fallback already re-exec'd before this runs. This die is the ask path, a missing
# rung, or a retreat that could not start — and a failed retreat still carries fell_back.
die_probe_unavailable() {
  local run_id_json="null"
  [ -n "${DISPATCH_RUN_ID:-}" ] && run_id_json="\"$(_flat_json_escape "$DISPATCH_RUN_ID")\""
  hetero_log_fallback "engine_unavailable"
  printf '{ "status": "engine_unavailable", "runner": "%s", "model": "%s", "containment": "%s", "contained": %s, "branch": "%s", "base": "%s", "commit": null, "files_changed": 0, "insertions": 0, "deletions": 0, "worktree": null, "agent_log": null, "error": "engine unavailable (%s): endpoint pre-probe %s: %s; no worker started", "dispatcher_called": true, "model_calls": 0, "mutation_attempts": 0, "gate_attempts": 0, "resources_created": 0, "zero_diff_receipt_digest": null, "skill_mode_effective": "%s", "skills_injected": %s, "run_id": %s, "duplex": null, "retention_lease": null, "usage": null, "num_turns": null, "probe": %s%s }\n' \
    "$(current_runner_name)" "$(_flat_json_escape "$MODEL")" "$CONTAINMENT" "$([ "${CONTAINED:-0}" -eq 1 ] && echo true || echo false)" \
    "$(_flat_json_escape "$BRANCH")" "$(_flat_json_escape "$BASE")" \
    "$PROBE_CLASS" "$(_flat_json_escape "$ENDPOINT")" "$(_flat_json_escape "$PROBE_REASON")" \
    "$EFFECTIVE_SKILL_MODE" "$SKILLS_INJECTED_JSON" "$run_id_json" "$PROBE_JSON" "$(fell_back_json_suffix)"
  record_task_fail_line "engine_unavailable" "" "engine unavailable ($PROBE_CLASS)"
  exit 1
}

# BL-0435 / PM 01M7AHAM: one re-exec onto cloud_fallback_rung (or routing-table.json pace.priority.implementer
# when cloud_fallback_rung is unset; never codex) when pre-probe is unreachable or busy.
# Returns 1 when this death stays engine_unavailable (ask, no rung, campaign, already retreated).
# Does not return on a retreat: the child process's stdout is the result. Never invents a seat.
hetero_endpoint_cloud_fallback() {
  if [ "${ALLOW_CLOUD_FALLBACK:-0}" != "1" ]; then
    if [ -z "${CLOUD_FALLBACK_STATED:-}" ]; then
      printf 'engine_unavailable: %s/%s reason %s\n' "$(current_runner_name)" "${MODEL:-}" "${PROBE_CLASS:-engine_unavailable}"
      printf '%s\n' "${PROBE_REASON:-}"
      CLOUD_FALLBACK_STATED=1
    fi
    return 1
  fi
  [ "${AUTOPILOT_HETERO_FELL_BACK:-}" = "1" ] && return 1
  [ -n "${CAMPAIGN_CONTRACT_FILE:-}" ] && return 1
  local errf pick_errf resolved rc parsed policy engine effort runner target_endpoint to_rung cur_runner
  cur_runner="$(current_runner_name)"
  errf="$(mktemp -t dispatch-hetero-fb-resolve-XXXXXX)" || return 1
  resolved="$("$SELF_DIR/resolve-review-loop.sh" 2>"$errf")"
  rc=$?
  rm -f "$errf"
  [ "$rc" -eq 0 ] && [ -n "$resolved" ] || return 1
  parsed="$(node -e '
let j; try { j = JSON.parse(process.argv[1]); } catch { process.exit(2); }
const s = (v) => (v == null ? "" : String(v));
const policy = s(j.on_engine_unavailable) || "cloud-fallback";
const rung = j.cloud_fallback_rung;
let re = "", rf = "", rr = "", ep = "";
if (rung && typeof rung === "object" && !Array.isArray(rung)) {
  re = s(rung.engine); rf = s(rung.effort); rr = s(rung.runner); ep = s(rung.endpoint);
}
const clean = (v) => String(v).replace(/[|\n\r]/g, " ");
process.stdout.write([policy, re, rf, rr, ep].map(clean).join("|"));
' "$resolved" 2>/dev/null)" || return 1
  IFS='|' read -r policy engine effort runner target_endpoint <<< "$parsed"
  [ "$policy" = "cloud-fallback" ] || return 1
  # Restricted-operator rungs that fail the current brief/sandbox check are dropped before fallback selection.
  if [ -n "$engine" ] && ! node "$SELF_DIR/lib/cn-model-dispatch-gate.js" check --runner "$runner" --model "$engine" ${target_endpoint:+--endpoint "$target_endpoint"} --cwd "$(pwd)" ${SOURCE_REPO:+--source-repo "$SOURCE_REPO"} --prompt-file "${VISION_PROMPT_FILE:-$PROMPT_FILE}" >/dev/null 2>&1; then
    engine=""; effort=""; runner=""; target_endpoint=""
  fi
  case "$(printf '%s' "${runner:-}" | tr '[:upper:]' '[:lower:]')" in
    codex)
      engine=""
      effort=""
      runner=""
      target_endpoint=""
      ;;
  esac
  local fb_demoted_json="[]"
  if [ -z "$engine" ] || [ -z "$effort" ] || [ -z "$runner" ]; then
    local pick_parsed=""
    pick_errf="$(mktemp -t dispatch-hetero-fb-preflight-XXXXXX)" || return 1
    pick_parsed="$(node -e '
const sf = require(process.argv[1]);
const plan = sf.implementerFallbackPlan({
  failedRunner: process.argv[2],
  failedModel: process.argv[3],
  failedEndpoint: process.argv[4],
});
const gate = require(process.argv[6]);
const eligible = plan.chain.filter((r) => gate.check({ runner: r.runner, model: r.model, endpoint: r.endpoint, cwd: process.cwd(), files: [process.argv[5]], sourceRepo: process.env.SOURCE_REPO || undefined }).allowed);
if (!eligible.length) process.exit(1);
const ep = require(process.argv[7]);
const pre = ep.preflight({ candidates: eligible, fallbackOnAllSkipped: true, preferBurnMore: true, localFirst: true });
const rung = eligible.find((r) => r.runner === pre.chosen.runner && r.model === pre.chosen.model);
if (!rung) process.exit(1);
process.stdout.write([rung.model, rung.effort, rung.runner, rung.endpoint || "", JSON.stringify(plan.demoted || []), JSON.stringify(pre)].join("|"));
' "$SELF_DIR/lib/seat-fallback.js" "$cur_runner" "${MODEL:-}" "${ENDPOINT:-}" "${VISION_PROMPT_FILE:-$PROMPT_FILE}" "$SELF_DIR/lib/cn-model-dispatch-gate.js" "$SELF_DIR/lib/engine-preflight.js" 2>"$pick_errf")" || { rm -f "$pick_errf"; return 1; }
    rm -f "$pick_errf"
    IFS='|' read -r engine effort runner target_endpoint fb_demoted_json ENGINE_PREFLIGHT_JSON <<< "$pick_parsed"
    ENGINE_PREFLIGHT_LOG_LINE="$(node -e 'const j=JSON.parse(process.argv[1]);const w=j.warnings.find(x=>x.startsWith("capacity_table_"));if(w)process.stdout.write(`engine-preflight: capacity table ${w==="capacity_table_stale"?"stale":w==="capacity_table_unparseable"?"unparseable":"missing"}, using default order`);else process.stdout.write(`engine-preflight: read ${j.table_path} generated_at=${j.generated_at}; ${j.skipped.map(x=>`skipped ${x.runner}:${x.model} (${x.reason})`).join(", ")}${j.skipped.length?"; ":""}chosen ${j.chosen.runner}:${j.chosen.model}`)' "$ENGINE_PREFLIGHT_JSON" 2>/dev/null || true)"
    [ -z "$ENGINE_PREFLIGHT_LOG_LINE" ] || echo "$ENGINE_PREFLIGHT_LOG_LINE" >&2
  fi
  [ -n "$engine" ] && [ -n "$effort" ] && [ -n "$runner" ] || return 1
  case "$runner" in
    agy|grok|cursor|kimi) ;;
    cc-shim) [ -n "${target_endpoint:-}" ] || return 1 ;;
    *) return 1 ;;
  esac
  to_rung="${engine}/${effort}@${runner}${target_endpoint:+#${target_endpoint}}"
  # The retreat re-execs onto a non-local rung; the new process resolves its own
  # runner (LOCAL_RUNNER stays 0 there), so the local progress defaults must not
  # travel with the argv.
  LOCAL_PROGRESS_DEFAULTS=0
  FELL_BACK_JSON="$(node -e '
const sf = require(process.argv[7]);
let probe = null;
try { probe = JSON.parse(process.argv[1]); } catch { probe = null; }
let demoted = [];
try { demoted = JSON.parse(process.argv[8] || "[]"); } catch { demoted = []; }
const from = [process.argv[6] || "", process.argv[2] || ""].filter(Boolean).join("@")
  + (process.argv[3] ? `#${process.argv[3]}` : "");
process.stdout.write(JSON.stringify({
  from_runner: process.argv[2],
  from_model: process.argv[6] || null,
  from_endpoint: process.argv[3] || null,
  error_class: process.argv[4],
  to_rung: process.argv[5],
  fallback: sf.buildFallbackRecord({
    from: from || process.argv[3] || process.argv[2],
    to: process.argv[5],
    reason: process.argv[4] || "engine_unavailable",
    demoted,
  }),
  probe,
}));
' "$PROBE_JSON" "$cur_runner" "$ENDPOINT" "$PROBE_CLASS" "$to_rung" "${MODEL:-}" "$SELF_DIR/lib/seat-fallback.js" "${fb_demoted_json:-[]}")" || return 1
  [ -n "$FELL_BACK_JSON" ] || return 1
  echo "dispatch-hetero: endpoint pre-probe ${ENDPOINT}: ${PROBE_DECISION}; retreating once to cloud rung ${to_rung} (on_engine_unavailable: cloud-fallback)" >&2
  local -a args=()
  local i=0 a saw_runner=0 saw_model=0 saw_effort=0 saw_ep=0
  while [ "$i" -lt "${#ORIG_ARGS[@]}" ]; do
    a="${ORIG_ARGS[$i]}"
    case "$a" in
      --endpoint)
        if [ -n "${target_endpoint:-}" ]; then
          args+=(--endpoint "$target_endpoint"); saw_ep=1
        fi
        i=$((i + 2)) ;;
      --endpoint=*)
        if [ -n "${target_endpoint:-}" ]; then
          args+=(--endpoint "$target_endpoint"); saw_ep=1
        fi
        i=$((i + 1)) ;;
      --runner) args+=(--runner "$runner"); saw_runner=1; i=$((i + 2)) ;;
      --model) args+=(--model "$engine"); saw_model=1; i=$((i + 2)) ;;
      --effort) args+=(--effort "$effort"); saw_effort=1; i=$((i + 2)) ;;
      --allow-cloud-fallback) i=$((i + 1)) ;;
      --sandbox|--worktree-parent) # BL-0435 keep the caller bwrap on this one re-exec
        args+=("$a" "${ORIG_ARGS[$((i + 1))]}")
        i=$((i + 2)) ;;
      *)
        # Dropped here only when the keep arm above does not match, so a broken keep is visible.
        case "$a" in
          --sandbox|--worktree-parent) i=$((i + 2)) ;;
          *) args+=("$a"); i=$((i + 1)) ;;
        esac ;;
    esac
  done
  [ "$saw_runner" -eq 1 ] || args+=(--runner "$runner")
  [ "$saw_model" -eq 1 ] || args+=(--model "$engine")
  [ "$saw_effort" -eq 1 ] || args+=(--effort "$effort")
  if [ -n "${target_endpoint:-}" ] && [ "$saw_ep" -eq 0 ]; then
    args+=(--endpoint "$target_endpoint")
  fi
  unset ANTHROPIC_BASE_URL ANTHROPIC_AUTH_TOKEN
  export AUTOPILOT_HETERO_PIN_ORIGIN="$PINNED"
  export AUTOPILOT_HETERO_FELL_BACK=1
  export AUTOPILOT_HETERO_FELL_BACK_JSON="$FELL_BACK_JSON"
  printf 'actual_engine: %s/%s (requested %s/%s; reason %s)\n' "$runner" "$engine" "$cur_runner" "${MODEL:-}" "${PROBE_CLASS:-engine_unavailable}"
  [ -n "${HETERO_ORIG_STDERR:-}" ] && exec {HETERO_ORIG_STDERR}>&-
  exec "$0" "${args[@]}" < /dev/null
  return 1
}

# Implicit local default only: the slot was taken between the free-slot check and
# the call. One re-exec onto the cloud default (grok-4.7). Explicit --runner local
# never takes this path (IMPLICIT_LOCAL_DEFAULT stays 0).
redispatch_cloud_default_busy() {
  [ "${IMPLICIT_LOCAL_DEFAULT:-0}" = "1" ] || return 1
  [ "${LOCAL_BUSY_REDISPATCH:-}" = "1" ] && return 1
  [ "${RUNNER_SUPPLIED:-0}" = "0" ] || return 1
  if [ "${ALLOW_CLOUD_FALLBACK:-0}" != "1" ]; then
    if [ -z "${CLOUD_FALLBACK_STATED:-}" ]; then
      printf 'engine_unavailable: %s/%s reason no_free_slot\n' "$(current_runner_name)" "${MODEL:-}"
      printf '%s\n' "busy_at_run"
      CLOUD_FALLBACK_STATED=1
    fi
    # Not-applicable guards above return 1 so the caller can continue. A real
    # refusal must stop the process; otherwise emit still exits 0.
    record_task_fail_line "engine_unavailable" "" "no_free_slot"
    exit 1
  fi
  local -a args=()
  local i=0 a
  while [ "$i" -lt "${#ORIG_ARGS[@]}" ]; do
    a="${ORIG_ARGS[$i]}"
    case "$a" in
      --runner|--model|--endpoint|--effort) i=$((i + 2)) ;;
      --runner=*|--model=*|--endpoint=*|--effort=*) i=$((i + 1)) ;;
      *) args+=("$a"); i=$((i + 1)) ;;
    esac
  done
  args+=(--runner grok --model grok-4.7)
  # The failed local attempt already owns a worktree. Reuse it after emit has
  # restored identity; do not start a second branch. Pre-probe busy has no worktree.
  if [ -n "${WT:-}" ] && [ -d "${WT:-}" ]; then
    if [ -n "${WT_LOCK_FD:-}" ]; then
      exec {WT_LOCK_FD}>&- || true
      WT_LOCK_FD=""
    fi
    if [ -n "${WT_BUDGET_LOCK_FD:-}" ]; then
      exec {WT_BUDGET_LOCK_FD}>&- || true
      WT_BUDGET_LOCK_FD=""
    fi
    local _inst=""
    _inst="$(node - "$WT" <<'NODE'
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const worktree = path.resolve(process.argv[2]);
const stat = fs.statSync(worktree, { bigint: true });
process.stdout.write(crypto.createHash('sha256').update(JSON.stringify({
  birthtime_ns: stat.birthtimeNs.toString(),
  device: stat.dev.toString(),
  inode: stat.ino.toString(),
  schema: 1,
  worktree,
})).digest('hex'));
NODE
)" || true
    args+=(--reuse-worktree "$WT")
    [ -n "$_inst" ] && args+=(--expected-worktree-instance "$_inst")
    [ -n "${WORKTREE_ROOT_RUN_ID:-}" ] && export AUTOPILOT_WORKTREE_ROOT_RUN_ID="$WORKTREE_ROOT_RUN_ID"
  fi
  unset ANTHROPIC_BASE_URL ANTHROPIC_AUTH_TOKEN
  export AUTOPILOT_HETERO_PIN_ORIGIN="$PINNED"
  export LOCAL_BUSY_REDISPATCH=1
  export AUTOPILOT_LOCAL_FALLBACK_PRESET='{"reason":"no_free_slot","detail":"busy_at_run"}'
  release_local_lease || true
  printf 'actual_engine: grok/grok-4.7 (requested %s/%s; reason no_free_slot)\n' "$(current_runner_name)" "${MODEL:-}"
  [ -n "${HETERO_ORIG_STDERR:-}" ] && exec {HETERO_ORIG_STDERR}>&-
  exec "$0" "${args[@]}" < /dev/null
  return 1
}

# Called only after emit returns, so identity restoration and the result row finish first.
maybe_redispatch_cloud_busy() {
  [ "${1:-}" = "engine_unavailable" ] || return 1
  [ "${CLASSIFIED_ERROR:-}" = "endpoint_busy" ] || return 1
  redispatch_cloud_default_busy
}

# Worktree filesystem-instance hash: the same digest --expected-worktree-instance carries.
_wt_instance_hash() {
  local wt="${1:-}"
  [ -n "$wt" ] && [ -d "$wt" ] || return 1
  node - "$wt" <<'NODE'
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const worktree = path.resolve(process.argv[2]);
const stat = fs.statSync(worktree, { bigint: true });
process.stdout.write(crypto.createHash('sha256').update(JSON.stringify({
  birthtime_ns: stat.birthtimeNs.toString(),
  device: stat.dev.toString(),
  inode: stat.ino.toString(),
  schema: 1,
  worktree,
})).digest('hex'));
NODE
}

# Timeout-residue record path: <git-common-dir>/autopilot/residue/<run-id>.timeout-resume
# Bound to the predecessor run id; lives beside the closeout residue JSON, never inside
# the worktree (an untracked file there would fail the reuse cleanliness check).
_resume_timeout_residue_path() {
  local wt="${1:-}" run="${2:-}" common=""
  [ -n "$wt" ] && [ -d "$wt" ] || return 1
  [[ "$run" =~ ^[A-Za-z0-9._-]{1,128}$ ]] || return 1
  common="$(git -C "$wt" rev-parse --git-common-dir 2>/dev/null)" || return 1
  case "$common" in
    /*) ;;
    *) common="$(realpath -m -- "$wt/$common" 2>/dev/null)" || return 1 ;;
  esac
  [ -n "$common" ] || return 1
  printf '%s/autopilot/residue/%s.timeout-resume' "$common" "$run"
}

# Write the timeout-residue record maybe_resume_on_timeout publishes before re-exec.
_resume_timeout_residue_write() {
  local wt="${1:-}" run="${2:-}" inst="${3:-}" cand="${4:-}" path="" canon=""
  path="$(_resume_timeout_residue_path "$wt" "$run")" || return 1
  canon="$(realpath "$wt" 2>/dev/null)" || return 1
  [[ "$inst" =~ ^[0-9a-f]{64}$ ]] || return 1
  [[ "$cand" =~ ^[0-9a-f]{40,64}$ ]] || return 1
  mkdir -p -- "$(dirname -- "$path")" || return 1
  {
    printf 'schema=1\n'
    printf 'timed_out=1\n'
    printf 'predecessor_run_id=%s\n' "$run"
    printf 'worktree=%s\n' "$canon"
    printf 'worktree_instance=%s\n' "$inst"
    printf 'candidate_ref=%s\n' "$cand"
  } > "$path" || return 1
  chmod 600 -- "$path" 2>/dev/null || true
  return 0
}

# Finding [resume-lease-validation]: env markers alone never grant the keep-worktree or
# lease-owner exemption. Require a verified timeout-residue record bound to the
# predecessor run id and the live worktree instance.
_resume_timeout_residue_verified() {
  local wt="${1:-}" run="${2:-}" expect_inst="${3:-}" path="" canon="" live=""
  local got_schema="" got_timed="" got_run="" got_wt="" got_inst="" got_cand=""
  [ "${AUTOPILOT_RESUME_REDISPATCH:-}" = "1" ] || return 1
  [ "${RESUME_COUNT:-0}" -ge 1 ] || return 1
  [ -n "$run" ] || return 1
  [ -n "$wt" ] || return 1
  canon="$(realpath "$wt" 2>/dev/null)" || return 1
  live="$(_wt_instance_hash "$canon")" || return 1
  [[ "$live" =~ ^[0-9a-f]{64}$ ]] || return 1
  if [ -n "$expect_inst" ]; then
    [ "$live" = "$expect_inst" ] || return 1
  fi
  path="$(_resume_timeout_residue_path "$canon" "$run")" || return 1
  [ -f "$path" ] && [ ! -L "$path" ] || return 1
  got_schema="$(sed -n 's/^schema=//p' "$path")"
  got_timed="$(sed -n 's/^timed_out=//p' "$path")"
  got_run="$(sed -n 's/^predecessor_run_id=//p' "$path")"
  got_wt="$(sed -n 's/^worktree=//p' "$path")"
  got_inst="$(sed -n 's/^worktree_instance=//p' "$path")"
  got_cand="$(sed -n 's/^candidate_ref=//p' "$path")"
  [ "$got_schema" = "1" ] && [ "$got_timed" = "1" ] || return 1
  [ "$got_run" = "$run" ] || return 1
  [ "$got_wt" = "$canon" ] || return 1
  [ "$got_inst" = "$live" ] || return 1
  [[ "$got_cand" =~ ^[0-9a-f]{40,64}$ ]] || return 1
  if [ -n "${BASE_SHA:-}" ]; then
    [ "$got_cand" = "$BASE_SHA" ] || return 1
  fi
  # Marker must still name the predecessor: an ordinary retained worktree from another
  # run cannot ride this exemption even if a leftover record were copied.
  if declare -F _wt_read_schema2_marker >/dev/null 2>&1; then
    _wt_read_schema2_marker "$canon/.autopilot-worktree" || return 1
    [ "$_WT_MARKER_RUN_ID" = "$(printf '%s' "$run" | tr -c 'A-Za-z0-9._-' '-')" ] || return 1
    [ "${_WT_MARKER_RETENTION_REASON:-}" = "failure" ] || return 1
  fi
  # Closeout residue JSON, when present, must name the same predecessor and worktree
  # and record a kept failure — a timeout that left a candidate.
  local residue_json="${path%.timeout-resume}.json"
  if [ -f "$residue_json" ] && [ ! -L "$residue_json" ]; then
    node - "$residue_json" "$run" "$canon" <<'NODE' || return 1
const fs = require('fs');
const rec = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const run = process.argv[3];
const wt = process.argv[4];
if (!rec || rec.run_id !== run) process.exit(1);
if (typeof rec.worktree === 'string' && rec.worktree) {
  const resolved = require('path').resolve(rec.worktree);
  if (resolved !== wt && rec.worktree !== wt) process.exit(1);
}
if (rec.outcome !== 'failure') process.exit(1);
if (rec.worktree_kept !== true) process.exit(1);
NODE
  fi
  return 0
}

# depth0-H (c): timeout resume. A timeout that left a clean candidate commit
# (candidate_ref == worktree HEAD, OUTCOME_STATUS failure + WORKER_TIMED_OUT) re-dispatches
# ONCE on the same branch from candidate_ref when the run carried --resume-on-timeout.
# Same rebuild-from-ORIG_ARGS + exec pattern as the redispatch re-execs above; the resumed
# run ATTACHES to its predecessor (the _cont_action resume semantics: the prior run id rides
# through AUTOPILOT_RESUMED_FROM_RUN, the child gets its own run id — --run-id is dropped),
# and the cap is one: RESUME_COUNT is the lineage counter, so a second timeout sees
# RESUME_COUNT>=1 and stays terminal (no further re-exec). The predecessor's result is
# already on stdout; this re-exec's result is the final one and carries
# resumed_from_run + resume_count (emit reads the markers).
# Shared with lane_after_run_hook: the predecessor stands down iff this retry will fire.
_resume_on_timeout_eligible() {
  [ "$OUTCOME_STATUS" = "failure" ] || return 1
  [ "${WORKER_TIMED_OUT:-0}" -eq 1 ] || return 1
  # Finding [resume-candidate-ref]: eligibility is the published candidate_ref, which emit
  # writes from $2 (OUTCOME_COMMIT) — the same non-null string the detached twin requires.
  # An empty OUTCOME_COMMIT is a null candidate_ref: recovering worktree HEAD would accept
  # an unchanged, clean base and re-dispatch even though the worker produced nothing.
  # Cleanliness must be verified successfully (git status rc 0 and empty); a git failure
  # is not a clean tree. HEAD must equal the published candidate.
  local _cand="${OUTCOME_COMMIT:-}"
  [ -n "$_cand" ] || return 1
  [ -n "${WT:-}" ] && [ -d "${WT:-}" ] || return 1
  local _head="" _status_out="" _status_rc=0
  _head="$(git -C "$WT" rev-parse HEAD 2>/dev/null)" || return 1
  [ "$_head" = "$_cand" ] || return 1
  # Finding [resume-dirty-worktree]: force untracked visibility and dirty submodules.
  # status.showUntrackedFiles=no would hide residual files, and --ignore-submodules=dirty
  # would hide unfinished submodule work absent from candidate_ref.
  _status_out="$(git -C "$WT" status --porcelain --untracked-files=normal --ignore-submodules=none 2>/dev/null)" || _status_rc=$?
  [ "$_status_rc" -eq 0 ] && [ -z "$_status_out" ] || return 1
  [ "$RESUME_ON_TIMEOUT" = "1" ] || return 1
  [ "${RESUME_COUNT:-0}" -lt 1 ] || return 1   # cap: second timeout is terminal
  [ -n "${DISPATCH_RUN_ID:-}" ] || return 1
  return 0
}

maybe_resume_on_timeout() {
  _resume_on_timeout_eligible || return 1
  local _cand="${OUTCOME_COMMIT:-}"
  local -a args=()
  local i=0 a saw_base=0 _inst=""
  while [ "$i" -lt "${#ORIG_ARGS[@]}" ]; do
    a="${ORIG_ARGS[$i]}"
    case "$a" in
      --base)
        args+=(--base "$_cand"); saw_base=1; i=$((i + 2)) ;;
      --base=*)
        args+=(--base "$_cand"); saw_base=1; i=$((i + 1)) ;;
      --run-id) i=$((i + 2)) ;;          # the child gets a fresh run id; the predecessor's
      --run-id=*) i=$((i + 1)) ;;        # id rides in AUTOPILOT_RESUMED_FROM_RUN
      *) args+=("$a"); i=$((i + 1)) ;;
    esac
  done
  [ "$saw_base" -eq 1 ] || args+=(--base "$_cand")
  # Finding [resume-instance-handoff]: capture the ORIGINAL worktree instance and publish
  # the residue record WHILE the worktree lock is still held. Releasing the lock first and
  # hashing after it left a window in which a directory replacement could make the
  # replacement's identity the "expected" identity, defeating the predecessor-instance
  # check. The lock fds are released immediately before the re-exec below.
  _inst="$(_wt_instance_hash "$WT" 2>/dev/null || true)"
  [ -n "$_inst" ] || return 1
  [[ "$_inst" =~ ^[0-9a-f]{64}$ ]] || return 1
  _resume_timeout_residue_write "$WT" "$DISPATCH_RUN_ID" "$_inst" "$_cand" || return 1
  args+=(--reuse-worktree "$WT")
  args+=(--expected-worktree-instance "$_inst")
  if [ -n "${WT_LOCK_FD:-}" ]; then
    exec {WT_LOCK_FD}>&- || true
    WT_LOCK_FD=""
  fi
  if [ -n "${WT_BUDGET_LOCK_FD:-}" ]; then
    exec {WT_BUDGET_LOCK_FD}>&- || true
    WT_BUDGET_LOCK_FD=""
  fi
  # Inline resume exec keeps this pid and any inherited ticket flock; release so the
  # final attempt can re-acquire and close out instead of answering lane_busy to itself.
  declare -F _digest_lock_release >/dev/null 2>&1 && _digest_lock_release || true
  declare -F _ticket_lock_release >/dev/null 2>&1 && _ticket_lock_release || true
  [ -n "${WORKTREE_ROOT_RUN_ID:-}" ] && export AUTOPILOT_WORKTREE_ROOT_RUN_ID="$WORKTREE_ROOT_RUN_ID"
  export AUTOPILOT_RESUME_REDISPATCH=1
  export AUTOPILOT_RESUME_COUNT="$(( ${RESUME_COUNT:-0} + 1 ))"
  export AUTOPILOT_RESUMED_FROM_RUN="$DISPATCH_RUN_ID"
  printf 'dispatch-hetero: resume-on-timeout: re-dispatching %s from candidate %s (predecessor run %s, resume %s/1)\n' \
    "$BRANCH" "$_cand" "$DISPATCH_RUN_ID" "$AUTOPILOT_RESUME_COUNT" >&2
  [ -n "${HETERO_ORIG_STDERR:-}" ] && exec {HETERO_ORIG_STDERR}>&-
  exec "$0" "${args[@]}" < /dev/null
  return 1
}

die_dev_flow_admission() {
  printf '{ "status": "blocked", "phase": "dev_flow_admission", "rejection_code": "DEV_FLOW_ADMISSION_REQUIRED_OR_STALE", "reason": "%s", "dispatcher_called": false, "model_calls": 0, "mutation_attempts": 0, "resources_created": 0 }\n' \
    "$(_flat_json_escape "$1")"
  record_task_fail_line "blocked" "" "$1"
  exit 2
}

emit_mission_noop() {
  printf '{ "status": "no_op", "runner": "mission-admission", "model": null, "branch": "%s", "base": "%s", "commit": null, "files_changed": 0, "insertions": 0, "deletions": 0, "worktree": null, "agent_log": null, "error": null, "dispatcher_called": false, "model_calls": 0, "mutation_attempts": 0, "gate_attempts": 0, "resources_created": 0, "mission_noop": true, "graph_node_id": "%s", "noop_receipt_digest": "%s", "skill_mode_effective": "off", "skills_injected": [], "retention_lease": null }\n' \
    "$(_flat_json_escape "$BRANCH")" "$(_flat_json_escape "$BASE")" \
    "$(_flat_json_escape "$MISSION_NOOP_GRAPH_NODE")" "$MISSION_NOOP_RECEIPT_DIGEST"
  exit 0
}

emit_sealed_zero_diff_if_authorized() {
  [ "$STRICT_CONTRACT" -eq 1 ] || return 0
  [ -n "${CONTRACT_FILE:-}" ] && [ -r "$CONTRACT_FILE" ] || return 0
  [ -z "${STRICT_NOOP_RECEIPT_PATH:-}" ] \
    || die_precondition "ambient STRICT_NOOP_RECEIPT_PATH is not authority; seal zero_diff_receipt into the dispatch unit"
  local repo base_sha result rc validator
  repo="${CONSUMING_REPO_ROOT:-$(git rev-parse --show-toplevel 2>/dev/null)}"
  [ -n "$repo" ] || die_precondition "sealed zero-diff admission requires repository root"
  base_sha="$(git -C "$repo" rev-parse "${BASE}^{commit}" 2>/dev/null)" \
    || die_precondition "sealed zero-diff admission cannot resolve immutable base"
  # Single production sealed zero-diff validator (D2 A06) — shared with
  # dispatch-contract.js and campaign-dispatch-projection.js.
  validator="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/src/engine/sealed-zero-diff-validator.js"
  if result="$(
    node "$validator" validate \
      --contract "$CONTRACT_FILE" \
      --repo "$repo" \
      --base "$base_sha" \
      --verify-bytes \
      ${MISSION_NOOP_RECEIPT_DIGEST:+--mission-noop-digest "$MISSION_NOOP_RECEIPT_DIGEST"} \
      ${MISSION_NOOP_GRAPH_NODE:+--mission-noop-node "$MISSION_NOOP_GRAPH_NODE"}
  )"; then
    printf '{ "status": "no_op", "runner": "sealed-zero-diff-admission", "model": null, "branch": "%s", "base": "%s", "commit": null, "files_changed": 0, "insertions": 0, "deletions": 0, "worktree": null, "agent_log": null, "error": null, "dispatcher_called": false, "model_calls": 0, "mutation_attempts": 0, "gate_attempts": 0, "resources_created": 0, "zero_diff_receipt_digest": "%s", "skill_mode_effective": "off", "skills_injected": [], "retention_lease": null }\n' \
      "$(_flat_json_escape "$BRANCH")" "$(_flat_json_escape "$BASE")" "$result"
    exit 0
  else
    rc=$?
  fi
  [ "$rc" -eq 3 ] && return 0
  die_precondition "sealed zero_diff_receipt rejected before effects: ${result:-verification_failed}"
}

die_resource_budget() {
  local count="$1" limit="$2"
  local runner="agy"
  [ "${IS_CODEX:-0}" -eq 1 ] && runner="codex"
  [ "${IS_GROK:-0}" -eq 1 ] && runner="grok"
  [ "${IS_CCSHIM:-0}" -eq 1 ] && runner="cc-shim"
  [ "${IS_PI:-0}" -eq 1 ] && runner="pi"
  [ "${IS_CURSOR:-0}" -eq 1 ] && runner="cursor"
  [ "${IS_OPENCODE:-0}" -eq 1 ] && runner="opencode"
  [ "${IS_KIMI:-0}" -eq 1 ] && runner="kimi"
  [ "${IS_QODER:-0}" -eq 1 ] && runner="qoderclicn"
  [ "${IS_CNATIVE:-0}" -eq 1 ] && runner="claude-native"
  [ "${LOCAL_RUNNER:-0}" -eq 1 ] && runner="local"
  printf '{ "status": "precondition_failed", "runner": "%s", "model": "%s", "branch": "%s", "base": "%s", "commit": null, "files_changed": 0, "insertions": 0, "deletions": 0, "worktree": null, "agent_log": null, "error": "resource_budget exhausted", "dispatcher_called": false, "model_calls": 0, "mutation_attempts": 0, "gate_attempts": 0, "resources_created": 0, "zero_diff_receipt_digest": null, "resource_budget": { "resource": "leaf_worktrees", "root_run_id": "%s", "count": %s, "limit": %s }, "skill_mode_effective": "%s", "skills_injected": %s, "run_id": "%s", "duplex": null, "usage": null, "num_turns": null }\n' \
    "$runner" "$(_flat_json_escape "$MODEL")" "$(_flat_json_escape "$BRANCH")" \
    "$(_flat_json_escape "$BASE")" "$(_flat_json_escape "$WORKTREE_ROOT_RUN_ID")" \
    "$count" "$limit" "$EFFECTIVE_SKILL_MODE" "$SKILLS_INJECTED_JSON" \
    "$(_flat_json_escape "$DISPATCH_RUN_ID")"
  record_task_fail_line "precondition_failed" "" "resource_budget exhausted"
  exit 2
}

# seal_runner_prompt_bytes <file> — scan and hash the exact bytes one runner will read.
# The early PROMPT_FILE scan stays. This second scan covers the banner plus the prompt
# (or the raw file, when that runner reads it unchanged). A hit refuses before spawn.
# PROMPT_SHA256_SEALED is what write_manifest records, including the later finalize.
seal_runner_prompt_bytes() {
  local file="$1" cats="" rc=0 _psha=""
  [ -n "$file" ] && [ -f "$file" ] || die_precondition "outbound_secret: unreadable"
  cats="$(node "$SELF_DIR/lib/outbound-secret-scan.js" --categories "$file")"; rc=$?
  if [ "$rc" -ne 0 ]; then
    die_precondition "outbound_secret: ${cats:-unreadable}"
  fi
  _psha="$(sha256sum -- "$file" 2>/dev/null | awk 'NR==1 { print $1 }')"
  [[ "$_psha" =~ ^[0-9a-f]{64}$ ]] || die_precondition "outbound_secret: prompt digest failed"
  PROMPT_SHA256_SEALED="$_psha"
  write_manifest "${MANIFEST_PID_RECORDED:-$$}"
}

# write_manifest [pid] — (re)write the run manifest atomically. Best-effort: ANY failure
# is swallowed (the manifest is a telemetry sidecar, never a dispatch dependency).
# Called at three points: pre-dispatch (parent pid), detached-child start (child pid —
# the parent pid dies with a killed caller while the child lives on), and finalize.
write_manifest() {
  [ "${AUTOPILOT_DISPATCH_MANIFEST:-1}" = "0" ] && return 0
  [ -n "${DISPATCH_RUN_ID:-}" ] || return 0
  declare -F runs_dir_ensure >/dev/null 2>&1 || return 0
  runs_dir_ensure || return 0
  MANIFEST_DIR_PATH="$RUNS_DIR_ENSURED"
  [ -n "$MANIFEST_DIR_PATH" ] || return 0 # never build a manifest path from an empty directory (it would land in the cwd or at the root)
  [ -n "${1:-}" ] && MANIFEST_PID_RECORDED="$1"
  local safe_id; safe_id="$(printf '%s' "$DISPATCH_RUN_ID" | tr -c 'A-Za-z0-9._-' '-')"
  MANIFEST_FILE="$MANIFEST_DIR_PATH/${safe_id}.manifest.json"
  local tmp="$MANIFEST_FILE.tmp.$$"
  local runner="agy"
  [ "${IS_CODEX:-0}" -eq 1 ] && runner="codex"
  [ "${IS_GROK:-0}" -eq 1 ] && runner="grok"
  [ "${IS_CCSHIM:-0}" -eq 1 ] && runner="cc-shim"
  [ "${LOCAL_RUNNER:-0}" -eq 1 ] && runner="local"
  [ "${IS_PI:-0}" -eq 1 ] && runner="pi"
  [ "${IS_CURSOR:-0}" -eq 1 ] && runner="cursor"
  [ "${IS_OPENCODE:-0}" -eq 1 ] && runner="opencode"
  [ "${IS_KIMI:-0}" -eq 1 ] && runner="kimi"
  [ "${IS_QODER:-0}" -eq 1 ] && runner="qoderclicn"
  [ "${IS_CNATIVE:-0}" -eq 1 ] && runner="claude-native"
  # log_format = dispatcher-DECLARED stream format (see emit(): codex chrome text /
  # grok --output-format json / agy response-only plain log with a separate private
  # native envelope / cc-shim plain).
  # dispatch-status.js trusts this
  # over content sniffing so worker output can never self-report telemetry.
  local log_format="plain"
  [ "${IS_CODEX:-0}" -eq 1 ] && log_format="codex-chrome"
  [ "${IS_GROK:-0}" -eq 1 ] && log_format="jsonl"
  [ "${IS_PI:-0}" -eq 1 ] && log_format="pi-rpc"
  [ "${IS_CURSOR:-0}" -eq 1 ] && log_format="jsonl"
  local duplex_json="null"
  [ "${IS_PI:-0}" -eq 1 ] && duplex_json="\"rpc\""
  local scope_json="null"; [ -n "${MANIFEST_SCOPE_UNIT:-}" ] && scope_json="\"$(_flat_json_escape "$MANIFEST_SCOPE_UNIT")\""
  local ledger_json="null"; [ -n "${LEDGER:-}" ] && ledger_json="\"$(_flat_json_escape "$LEDGER")\""
  local stage_json="null"; [ -n "${STAGE:-}" ] && stage_json="\"$(_flat_json_escape "$STAGE")\""
  local pid_json="null"; [ -n "${MANIFEST_PID_RECORDED:-}" ] && pid_json="$MANIFEST_PID_RECORDED"
  local ended_json="null" endep_json="null" final_json="null"
  [ -n "${MANIFEST_ENDED_AT:-}" ] && ended_json="\"$MANIFEST_ENDED_AT\""
  [ -n "${MANIFEST_ENDED_EPOCH:-}" ] && endep_json="$MANIFEST_ENDED_EPOCH"
  [ -n "${MANIFEST_FINAL_STATUS:-}" ] && final_json="\"$(_flat_json_escape "$MANIFEST_FINAL_STATUS")\""
  # The run's token usage (the result JSON's usage object, verbatim): null until
  # manifest_stamp_usage sets it after emit() parsed it. Stdin-safe: the value is a
  # dispatcher-parsed single-line JSON object or the literal null, never worker text.
  local usage_manifest_json="${MANIFEST_RESULT_USAGE_JSON:-null}"
  local parent_json="null"; [ -n "${LINEAGE_PARENT:-}" ] && parent_json="\"$(_flat_json_escape "$LINEAGE_PARENT")\""
  local root_json="null"; [ -n "${LINEAGE_JOB_ROOT:-${LINEAGE_ROOT:-}}" ] && root_json="\"$(_flat_json_escape "${LINEAGE_JOB_ROOT:-$LINEAGE_ROOT}")\""
  local depth_json="${LINEAGE_DEPTH:-0}"; case "$depth_json" in *[!0-9]*|"") depth_json=0 ;; esac; depth_json=$((10#$depth_json))
  # repo_identity (mods P1a R1): this rail has no --repo-root; CONSUMING_REPO_ROOT (set on the
  # strict-contract paths) else the cwd's toplevel. Cached in REPO_IDENTITY_FIELDS, which
  # crosses the detach boundary via declare -p.
  if declare -F repo_identity_resolve_fields >/dev/null 2>&1; then repo_identity_resolve_fields "" "${CONSUMING_REPO_ROOT:-}" || true; fi
  [ -n "${REPO_IDENTITY_FIELDS:-}" ] || REPO_IDENTITY_FIELDS='"repo_identity": null, "repo_identity_source": null'
  local strict_manifest_fields=""
  local scratch_manifest_field=""
  if [ "${SCRATCH:-0}" -eq 1 ]; then
    scratch_manifest_field=", \"scratch\": {\"dir\": \"$(_flat_json_escape "${SCRATCH_DIR:-}")\", \"files\": ${SCRATCH_FILES:-0}, \"gate_result\": \"allowed\", \"base\": \"orphan\", \"rejected_manifest\": \"$(_flat_json_escape "${SCRATCH_REJECTED_FILE:-}")\"}"
  fi
  if [ "${STRICT_CONTRACT_RESULT_FIELDS:-0}" -eq 1 ]; then
    strict_manifest_fields=", \"unit_id\": \"$(_flat_json_escape "$STRICT_UNIT_ID")\", \"contract_sha256\": \"$(_flat_json_escape "$STRICT_CONTRACT_SHA")\", \"go\": \"$(_flat_json_escape "$STRICT_GO")\""
  fi
  # FINDING 6 fix: only present when seat_strike_capture actually suppressed a
  # would-have-fired strike under AUTOPILOT_STRIKE_WRITER=off — absent (not just
  # false) in the default-on case, so the field's mere presence is the signal.
  local strike_suppressed_fields=""
  if [ "${STRIKE_WRITER_SUPPRESSED:-}" = "1" ]; then
    strike_suppressed_fields=", \"strike_writer_suppressed\": true, \"strike_writer_suppressed_seat\": \"$(_flat_json_escape "$STRIKE_WRITER_SUPPRESSED_SEAT")\""
  fi
  # Present only when a strike or passive-capture write was skipped because a
  # non-PATH --*-bin override had no isolated store (2026-10-19).
  local capability_suppressed_fields=""
  if [ -n "${CAPABILITY_WRITE_SUPPRESSED:-}" ]; then
    capability_suppressed_fields=", \"capability_write_suppressed\": \"$(_flat_json_escape "$CAPABILITY_WRITE_SUPPRESSED")\""
  fi
  local effort_manifest_fields=""
  [ -z "${EFFORT_SENT:-}" ] || effort_manifest_fields=", \"effort\": \"$(_flat_json_escape "$EFFORT_SENT")\""
  if [ "${CLASSIFIED_ERROR:-}" = "effort_rejected" ] && [ -n "${OUTCOME_ERR:-}" ]; then
    effort_manifest_fields+=", \"error\": \"$(_flat_json_escape "$OUTCOME_ERR")\""
  fi
  local pin_json=null pinned_json="$PINNED"
  [ "$PINNED" = false ] || [ "$PIN_REASON_SUPPLIED" -eq 0 ] || pin_json="\"$(_flat_json_escape "$PIN_REASON")\""
  local role_kit_manifest_fields=", \"pinned\": $pinned_json, \"pin_reason\": $pin_json"
  [ "${ROLE_KIT_ACTIVE:-0}" -eq 1 ] && role_kit_manifest_fields="$role_kit_manifest_fields, \"role_kit\": $ROLE_KIT_JSON"
  [ -z "${ROLE_KIT_SKIPPED_JSON:-}" ] || role_kit_manifest_fields="$role_kit_manifest_fields, \"role_kit\": null, \"role_kit_skipped\": $ROLE_KIT_SKIPPED_JSON"
  [ "${SANDBOX:-off}" = "bwrap" ] && role_kit_manifest_fields="$role_kit_manifest_fields, \"sandbox\": $(sandbox_json)"
  [ "${LOCAL_RUNNER:-0}" -eq 1 ] && role_kit_manifest_fields="$role_kit_manifest_fields, \"resolved_runner\": \"cc-shim\""
  [ "${LOCAL_RUNNER:-0}" -eq 1 ] && [ -n "${GATEWAY_TOKEN_SOURCE:-}" ] && role_kit_manifest_fields="$role_kit_manifest_fields, \"gateway_token\": \"$(_flat_json_escape "$GATEWAY_TOKEN_SOURCE")\""
  [ -n "${FELL_BACK_JSON:-}" ] && role_kit_manifest_fields="$role_kit_manifest_fields, \"fell_back\": $FELL_BACK_JSON"
  [ -n "${ENGINE_CHOICE_JSON:-}" ] && role_kit_manifest_fields="$role_kit_manifest_fields, \"engine_choice\": $ENGINE_CHOICE_JSON"
  [ -n "${PACE_CHOICE_JSON:-}" ] && role_kit_manifest_fields="$role_kit_manifest_fields, \"pace_choice\": $PACE_CHOICE_JSON"
  # C6 (Fleet-Task 01MA1HY7AEYEPF35RGCFV7XERG): present ONLY when dispatch_record_write_mode_mismatch
  # found a write seat on a cannot-write runner (the object is the value it stamped). Absent —
  # not null — when the seat is consistent or is not a write seat, so the field's mere presence
  # is the signal. RECORD-only: never changes the run's status or exit.
  [ -n "${DISPATCH_WRITE_MODE_MISMATCH_JSON:-}" ] && role_kit_manifest_fields="$role_kit_manifest_fields, \"mode_mismatch\": $DISPATCH_WRITE_MODE_MISMATCH_JSON"
  local mf_timeout_secs="" mf_timeout_source="default" mf_timeout_enforced="false"
  mf_timeout_secs="$(normalize_timeout_seconds "${TIMEOUT:-}" 2>/dev/null || true)"
  [ -n "$mf_timeout_secs" ] || mf_timeout_secs="null"
  if [ -n "${TIMEOUT_SOURCE:-}" ]; then
    mf_timeout_source="$TIMEOUT_SOURCE"
    mf_timeout_enforced="true"
  fi
  [ "${WATCHDOG_DISARMED:-0}" -eq 1 ] && mf_timeout_enforced="false"
  # Present only for an enforce admission via --no-campaign. Absent otherwise,
  # so a sealed campaign or an off/shadow run stays byte-identical.
  local campaign_scope_fields=""
  if [ "${NO_CAMPAIGN:-0}" -eq 1 ] && [ -n "${MISSION_ENFORCEMENT_MODE_SEEN:-}" ]; then
    campaign_scope_fields=", \"campaign_scope\": \"none_declared\", \"enforcement_mode\": \"$(_flat_json_escape "$MISSION_ENFORCEMENT_MODE_SEEN")\""
  fi
  campaign_scope_fields="$campaign_scope_fields, \"mount_containment\": \"${MANIFEST_MOUNT_CONTAINMENT:-refused}\", \"shed\": ${SHED_ROUTE_MANIFEST_JSON:-null}"
  campaign_scope_fields="$campaign_scope_fields, \"mirror_sync\": \"${MIRROR_SYNC:-skipped}\""
  # Compact tip_verify for the manifest. The result JSON keeps the command
  # tails; this write (including the finalize that stamps final_status) keeps
  # only the status scalar and the source. Inline so detach's declare -f of
  # write_manifest carries it. Stdin, not an env copy of the result: a tail
  # can contain $(...) and must not be re-expanded.
  local tip_verify_json="null" tip_verify_source_json="null" tip_verify_baseline_json="null"
  if [ -n "${TIP_VERIFY_RESULT_JSON:-}" ]; then
    local _tv_pair=""
    _tv_pair="$(printf '%s' "${TIP_VERIFY_RESULT_JSON}" | TIP_SRC="${TIP_VERIFY_SOURCE:-}" node -e '
      const src = process.env.TIP_SRC || "";
      const statuses = new Set(["pass", "fail", "timeout"]);
      const strings = new Set(["no_source", "skipped_by_flag"]);
      const sources = new Set(["flag", "brief", "repo_config"]);
      let raw = "";
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", (d) => { raw += d; });
      process.stdin.on("end", () => {
        let tip = null;
        let source = null;
        let parsed = null;
        try { parsed = JSON.parse(raw); } catch (e) { parsed = null; }
        if (typeof parsed === "string") {
          if (strings.has(parsed)) tip = parsed;
        } else if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          if (statuses.has(parsed.status)) {
            tip = parsed.status;
            if (sources.has(src)) source = src;
          }
        }
        let baseline = null;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && Array.isArray(parsed.commands)) {
          const rows = [];
          for (const c of parsed.commands) {
            const b = c && c.baseline;
            if (!b || typeof b !== "object") continue;
            rows.push({
              cmd: String(c.cmd == null ? "" : c.cmd),
              tip_reds: Array.isArray(b.tip_reds) ? b.tip_reds : [],
              base_reds: Array.isArray(b.base_reds) ? b.base_reds : [],
              new_reds: Array.isArray(b.new_reds) ? b.new_reds : [],
              accepted: b.accepted === true,
            });
          }
          if (rows.length) baseline = rows;
        }
        process.stdout.write(JSON.stringify(tip) + "\n" + JSON.stringify(source) + "\n" + JSON.stringify(baseline) + "\n");
      });
    ' 2>/dev/null)" || _tv_pair=""
    if [ -n "$_tv_pair" ]; then
      tip_verify_json="$(printf '%s\n' "$_tv_pair" | sed -n '1p')"
      tip_verify_source_json="$(printf '%s\n' "$_tv_pair" | sed -n '2p')"
      tip_verify_baseline_json="$(printf '%s\n' "$_tv_pair" | sed -n '3p')"
    fi
    printf '%s\n' "$tip_verify_json" | grep -Eq '^(null|"pass"|"fail"|"timeout"|"no_source"|"skipped_by_flag")$' || tip_verify_json="null"
    printf '%s\n' "$tip_verify_source_json" | grep -Eq '^(null|"flag"|"brief"|"repo_config")$' || tip_verify_source_json="null"
    printf '%s\n' "$tip_verify_baseline_json" | grep -Eq '^(null|\[.*\])$' || tip_verify_baseline_json="null"
  fi
  # sha256 of the bytes this runner actually reads (banner + prompt when the runner
  # gets a banner). Sealed just before spawn. Before that, the scanned PROMPT_FILE.
  # Absent file stays JSON null. The digest is hex, so it needs no further escaping.
  local prompt_sha_json="null"
  if [[ "${PROMPT_SHA256_SEALED:-}" =~ ^[0-9a-f]{64}$ ]]; then
    prompt_sha_json="\"$PROMPT_SHA256_SEALED\""
  elif [ -n "${PROMPT_FILE:-}" ] && [ -f "$PROMPT_FILE" ]; then
    local _psha=""
    _psha="$(sha256sum -- "$PROMPT_FILE" 2>/dev/null | awk 'NR==1 { print $1 }')"
    if [[ "$_psha" =~ ^[0-9a-f]{64}$ ]]; then
      prompt_sha_json="\"$_psha\""
    fi
  fi
  {
    printf '{ "schema": 1, "run_id": "%s", "role": "implementer", "runner": "%s", "model": "%s", "branch": "%s", "base": "%s", "base_sha": "%s", "base_input": "%s", "worktree": "%s", "lock_path": "%s", "log_path": "%s", "log_format": "%s", "duplex": %s, "aux_log": null, "pid": %s, "scope_unit": %s, "containment_planned": "%s", "started_at": "%s", "started_epoch": %s, "prompt_file": "%s", "prompt_sha256": %s, "lane": %s, "scaffold_tier": "%s", "ledger": %s, "stage": %s, "ended_at": %s, "ended_epoch": %s, "final_status": %s, "usage": %s, "tip_verify": %s, "tip_verify_source": %s, "tip_verify_baseline": %s, "parent_run_id": %s, "root_run_id": %s, "depth": %s, "timeout_seconds": %s, "timeout_source": "%s", "timeout_enforced": %s%s%s%s%s%s, %s, "session_id": %s, "child_session_id": %s, "fleet_readonly": %s, "target_precommit": %s%s }\n' \
      "$(_flat_json_escape "$DISPATCH_RUN_ID")" "$runner" "$(_flat_json_escape "$MODEL")" "$(_flat_json_escape "$BRANCH")" "$(_flat_json_escape "$BASE")" \
      "${BASE_SHA:-}" "$(_flat_json_escape "$BASE_INPUT")" "$(_flat_json_escape "${WT:-}")" "$(_flat_json_escape "${WT:-}/.autopilot-worktree.lock")" "$(_flat_json_escape "${LOG:-}")" \
      "$log_format" "$duplex_json" "$pid_json" "$scope_json" "${MANIFEST_CONTAINMENT:-plain}" \
      "$DISPATCH_STARTED_AT" "${DISPATCH_STARTED_EPOCH:-null}" "$(_flat_json_escape "${PROMPT_FILE:-}")" "$prompt_sha_json" "${DISPATCH_LANE_JSON:-null}" "${SCAFFOLD_TIER_EFFECTIVE:-off}" \
      "$ledger_json" "$stage_json" "$ended_json" "$endep_json" "$final_json" "$usage_manifest_json" "$tip_verify_json" "$tip_verify_source_json" "$tip_verify_baseline_json" "$parent_json" "$root_json" "$depth_json" \
      "$mf_timeout_secs" "$(_flat_json_escape "$mf_timeout_source")" "$mf_timeout_enforced" "$strict_manifest_fields" "$strike_suppressed_fields" "$capability_suppressed_fields" "$effort_manifest_fields$role_kit_manifest_fields" "$campaign_scope_fields" "$REPO_IDENTITY_FIELDS$(declare -F dispatch_attr_fields >/dev/null 2>&1 && dispatch_attr_fields "${PROMPT_FILE:-}" "$runner" "${ENDPOINT:-}" "${MANIFEST_FINAL_STATUS:+${OUTCOME_COMMIT:-}}" "${DISPATCH_BRIEF_HEADER_JSON:-null}" "${DISPATCH_SIZE_VALUE:-}")" \
      "$(declare -F manifest_session_id_json >/dev/null 2>&1 && manifest_session_id_json || printf null)" \
      "$(declare -F manifest_child_session_json >/dev/null 2>&1 && manifest_child_session_json || printf null), \"local_fallback\": ${LOCAL_FALLBACK_JSON:-null}, \"local_slots\": ${LOCAL_SLOTS_JSON:-null}, \"local_lease\": $(local_lease_json), \"shed\": ${SHED_ROUTE_MANIFEST_JSON:-null}" \
      "$([ "${FLEET_READONLY:-0}" -eq 1 ] 2>/dev/null && printf true || printf false)" \
      "$(target_precommit_json)" "$scratch_manifest_field" > "$tmp"
  } 2>/dev/null || { rm -f "$tmp" 2>/dev/null; return 0; }
  if [ -n "${ENGINE_PREFLIGHT_JSON:-}" ]; then
    node -e 'const fs=require("fs"),f=process.argv[1],v=JSON.parse(process.argv[2]);const j=JSON.parse(fs.readFileSync(f,"utf8"));j.engine_preflight=v;fs.writeFileSync(f,JSON.stringify(j)+"\n")' "$tmp" "$ENGINE_PREFLIGHT_JSON" 2>/dev/null || { rm -f "$tmp" 2>/dev/null; return 0; }
  fi
  if [ -n "${MODEL_SUBSTITUTED_JSON:-}" ]; then
    node -e 'const fs=require("fs"),f=process.argv[1],v=JSON.parse(process.argv[2]);const j=JSON.parse(fs.readFileSync(f,"utf8"));j.model_substituted=v;fs.writeFileSync(f,JSON.stringify(j)+"\n")' "$tmp" "$MODEL_SUBSTITUTED_JSON" 2>/dev/null || { rm -f "$tmp" 2>/dev/null; return 0; }
  fi
  # Evidence fields the printf above does not carry (best effort, never changes the outcome): boundary
  # code/reason on a rejection, a foreign main-checkout delta that was ignored, and the masked verify tail.
  local _mf_bcode="" _mf_breason=""
  if [ "${MANIFEST_FINAL_STATUS:-}" = "boundary_rejected" ]; then
    _mf_breason="${HANDS_BOUNDARY_ERROR:-${OUTCOME_ERR:-}}"
    _mf_bcode="${HANDS_BOUNDARY_CODE:-}"
    if [ -z "$_mf_bcode" ]; then
      case "$_mf_breason" in
        *'outside sealed output surface'*) _mf_bcode="unauthorized_output_path" ;;
        *'missing from changed files'*) _mf_bcode="required_output_missing" ;;
        *'violates scope'*) _mf_bcode="scope_violation" ;;
        *'budget exceeded'*) _mf_bcode="budget_exceeded" ;;
        *'missing scope allow'*) _mf_bcode="scope_misconfigured" ;;
        *) _mf_bcode="scope_or_budget_boundary" ;;
      esac
    fi
  fi
  local _mf_sfiles=""
  if [ "${MANIFEST_FINAL_STATUS:-}" = "secret_in_diff" ]; then
    _mf_sfiles="${WRAPPER_SECRET_FILES_JSON:-[]}"
  fi
  # scope_violation carries the offending paths in the error text; the manifest gets the
  # same treatment secret_in_diff gets (a named field), derived from WRAPPER_SCOPE_ERROR.
  local _mf_soutside=""
  if [ "${MANIFEST_FINAL_STATUS:-}" = "scope_violation" ]; then
    _mf_soutside="${WRAPPER_SCOPE_OUTSIDE_JSON:-[]}"
  fi
  if [ -n "$_mf_bcode$_mf_breason$_mf_sfiles$_mf_soutside${BOUNDARY_OBSERVED_FOREIGN:-}${TIP_VERIFY_RESULT_JSON:-}" ]; then
    MF_BCODE="$_mf_bcode" MF_BREASON="$_mf_breason" MF_SFILES="$_mf_sfiles" MF_SOUTSIDE="$_mf_soutside" MF_FOREIGN="${BOUNDARY_OBSERVED_FOREIGN:-}" MF_TIPV="${TIP_VERIFY_RESULT_JSON:-}" \
      node -e 'const fs=require("fs"),f=process.argv[1];const j=JSON.parse(fs.readFileSync(f,"utf8"));const e=process.env;
        if(e.MF_BCODE){j.boundary_code=e.MF_BCODE;j.boundary_reason=e.MF_BREASON.slice(0,2000);}
        if(e.MF_SFILES){try{const sf=JSON.parse(e.MF_SFILES);if(Array.isArray(sf))j.secret_files=sf;}catch(x){}}
        if(e.MF_SOUTSIDE){try{const so=JSON.parse(e.MF_SOUTSIDE);if(Array.isArray(so))j.outside_scope_files=so;}catch(x){}}
        if(e.MF_FOREIGN){j.boundary_observed_foreign=e.MF_FOREIGN.slice(0,2000);}
        if(e.MF_TIPV){try{const t=JSON.parse(e.MF_TIPV);if(t&&typeof t==="object"&&typeof t.verify_tail==="string"&&t.verify_tail)j.verify_tail=t.verify_tail;}catch(x){}}
        fs.writeFileSync(f,JSON.stringify(j)+"\n")' "$tmp" 2>/dev/null || true
  fi
  mv -f "$tmp" "$MANIFEST_FILE" 2>/dev/null || { rm -f "$tmp" 2>/dev/null; return 0; }
  return 0
}

# manifest_finalize <final-status> — stamp ended_at/final_status so dispatch-status.js
# reports phase:"exited" even after all processes/locks are gone. Best-effort.
manifest_finalize() {
  [ -n "${MANIFEST_FILE:-}" ] || return 0
  MANIFEST_FINAL_STATUS="${1:-}"
  MANIFEST_ENDED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  MANIFEST_ENDED_EPOCH="$(date +%s)"
  if [ -n "${DISPATCH_STARTED_EPOCH:-}" ] && [ "$MANIFEST_ENDED_EPOCH" -le "$DISPATCH_STARTED_EPOCH" ]; then
    MANIFEST_ENDED_EPOCH="$((DISPATCH_STARTED_EPOCH + 1))"
    MANIFEST_ENDED_AT="$(date -u -d "@$MANIFEST_ENDED_EPOCH" +%Y-%m-%dT%H:%M:%SZ)"
  fi
  write_manifest
}

ORIG_ARGS=("$@")
while [ $# -gt 0 ]; do
  case "$1" in
    --branch) BRANCH="${2:-}"; shift 2 ;;
    --fleet-task)
      [ $# -ge 2 ] && [[ "${2:-}" =~ ^[0-9A-HJKMNP-TV-Z]{26}$ ]] \
        || die_precondition "--fleet-task requires a 26-character ULID"
      FLEET_TASK_ARG="$2"; FLEET_TASK_CLI=1; shift 2 ;;
    --allow-parallel) ALLOW_PARALLEL=1; shift ;;
    --allow-merged) ALLOW_MERGED=1; shift ;;
    --allow-umbrella) shift ;;
    --prompt-file) PROMPT_FILE="${2:-}"; shift 2 ;;
    --fill-file) FILL_FILE_ARG="${2:-}"; shift 2 ;;
    --source-repo)  SOURCE_REPO="${2:-}"; export SOURCE_REPO; shift 2 ;;
    --scratch) SCRATCH=1; shift ;;
    --exam) EXAM=1; shift ;;
    --scaffold-tier) SCAFFOLD_TIER_ARG="${2:-}"; shift 2 ;;
    --no-campaign) NO_CAMPAIGN=1; shift ;;
    --agy-edit-only) AGY_EDIT_ONLY_MODE=1; shift ;;
    --campaign-contract) CAMPAIGN_CONTRACT_FILE="${2:-}"; shift 2 ;;
    --campaign-contract-sha256) CAMPAIGN_CONTRACT_SHA256="${2:-}"; shift 2 ;;
    --campaign-seal) CAMPAIGN_SEAL_FILE="${2:-}"; shift 2 ;;
    --pin-reason)
      [ $# -ge 2 ] || die_precondition "--pin-reason requires 1..200 characters on one line"
      PIN_REASON="$2"; PIN_REASON_SUPPLIED=1; shift 2 ;;
    --model) MODEL="${2:-}"; MODEL_SUPPLIED=1; MODEL_IS_DEFAULT=0; shift 2 ;;
    --runner) RUNNER="${2:-}"; [ "$RUNNER" = "auto" ] || RUNNER_SUPPLIED=1; shift 2 ;;   # `--runner auto` names no seat: the pool chooses (pace), same as no --runner
    --rc-alarm-label) [ $# -ge 2 ] && [ -n "${2:-}" ] || die_precondition "--rc-alarm-label requires a non-empty label"; RC_ALARM_LABEL="$2"; shift 2 ;;
    --rc-alarm-owner) [ $# -ge 2 ] && [ -n "${2:-}" ] || die_precondition "--rc-alarm-owner requires a non-empty address"; RC_ALARM_OWNER="$2"; shift 2 ;;
    --pace-role)
      [ $# -ge 2 ] && [ -n "${2:-}" ] && [[ "${2:-}" != --* ]] \
        || die_precondition "--pace-role requires a non-empty role"
      PACE_ROLE="$2"; shift 2 ;;
    --pace-role=*)
      PACE_ROLE="${1#--pace-role=}"
      [ -n "$PACE_ROLE" ] || die_precondition "--pace-role requires a non-empty role"
      shift ;;
    --effort) EFFORT="${2:-}"; EFFORT_EXPLICIT=1; shift 2 ;;
    --size) [ $# -ge 2 ] || die_precondition "--size requires a value"; SIZE_ARG="$2"; SIZE_ARG_SUPPLIED=1; shift 2 ;;
    --size=*) SIZE_ARG="${1#--size=}"; SIZE_ARG_SUPPLIED=1; shift ;;
    --context-window) CONTEXT_WINDOW_GATE="${2:-}"; shift 2 ;;
    --endpoint) [ $# -ge 2 ] && [ -n "$2" ] || die_precondition "--endpoint requires a non-empty value"; ENDPOINT="$2"; [ "$ENDPOINT" = "@none" ] && ENDPOINT=""; ENDPOINT_SUPPLIED=1; shift 2 ;;
    --endpoint=*) ENDPOINT="${1#--endpoint=}"; [ -n "$ENDPOINT" ] || die_precondition "--endpoint requires a non-empty value"; [ "$ENDPOINT" = "@none" ] && ENDPOINT=""; ENDPOINT_SUPPLIED=1; shift ;;
    --allow-cloud-fallback) ALLOW_CLOUD_FALLBACK=1; shift ;;
    --fleet-readonly) FLEET_READONLY=1; shift ;;
    --sandbox) [ $# -ge 2 ] && [ -n "$2" ] || die_precondition "--sandbox requires off|bwrap|read-only"; SANDBOX="$2"; SANDBOX_SUPPLIED=1; shift 2 ;;
    --worktree-parent) [ $# -ge 2 ] && [ -n "$2" ] || die_precondition "--worktree-parent requires a non-empty directory path"; WORKTREE_PARENT="$2"; shift 2 ;;
    --repo-root) [ $# -ge 2 ] && [ -n "$2" ] || die_precondition "--repo-root requires a non-empty directory path"; REPO_ROOT="$2"; shift 2 ;;
    --repo-root=*) REPO_ROOT="${1#--repo-root=}"; [ -n "$REPO_ROOT" ] || die_precondition "--repo-root requires a non-empty directory path"; shift ;;
    --base) BASE="${2:-}"; BASE_INPUT="$BASE"; BASE_SUPPLIED=1; shift 2 ;;
    --approved-sha) [ $# -ge 2 ] && [ -n "${2:-}" ] || die_precondition "--approved-sha requires a value"; APPROVED_SHA="$2"; shift 2 ;;
    --timeout) TIMEOUT="${2:-}"; TIMEOUT_SUPPLIED=1; shift 2 ;;
    --idle-timeout) { [ $# -ge 2 ] && [ -n "$2" ]; } || die_precondition "--idle-timeout requires a duration"; IDLE_TIMEOUT="$2"; IDLE_TIMEOUT_SUPPLIED=1; IDLE_TIMEOUT_SOURCE="flag"; shift 2 ;;
    --hard-timeout) { [ $# -ge 2 ] && [ -n "$2" ]; } || die_precondition "--hard-timeout requires a duration"; HARD_TIMEOUT="$2"; HARD_TIMEOUT_SUPPLIED=1; HARD_TIMEOUT_SOURCE="flag"; shift 2 ;;
    --publish-branch) [ $# -ge 2 ] && [ -n "$2" ] && [[ "$2" != -* ]] \
      || die_precondition "--publish-branch requires a non-empty remote name that does not start with a dash (a leading-dash value is a Git option, not a remote — it could make git push its configured default instead of the classified candidate)"; \
      # URL-shaped values are refused HERE (MUST-FIX publish-remote-credential-disclosure):
      # --publish-branch names a REMOTE, never a URL. A credential-bearing URL passed here
      # would be interpolated verbatim into the refusal JSON, the task failure record and
      # the local publication failure text — leaking the credentials into every record the
      # refusal writes. The message names the SHAPE, never the value.
      case "$2" in
        *://*|*:*/*) die_precondition "--publish-branch must name a configured remote, not a URL-shaped value; the value is never echoed (it may carry credentials)" ;;
      esac; \
      # scp-style [user@]host:path is URL-shaped too: a colon before any slash is not a
      # legal remote name and the value may carry credentials.
      if [[ "$2" == *:* && "$2" != */* ]]; then
        die_precondition "--publish-branch must name a configured remote, not a URL-shaped value; the value is never echoed (it may carry credentials)"
      fi; \
      PUBLISH_BRANCH="$2"; shift 2 ;;
    --gate-rules) [ $# -ge 2 ] && [ -n "$2" ] || die_precondition "--gate-rules requires a non-empty file path"; GATE_RULES_FILE="$2"; shift 2 ;;
    --role-kit) [ $# -ge 2 ] && [ -n "$2" ] || die_precondition "--role-kit requires a non-empty directory path"; ROLE_KIT_DIR="$2"; shift 2 ;;
    --commit-quiet-secs) COMMIT_QUIET_SECS="${2:-}"; shift 2 ;;
    --needs)
      [ $# -ge 2 ] && [ -n "${2:-}" ] || die_precondition "--needs requires a comma-separated capability list"
      NEEDS_FLAG_PARTS+=("$2"); shift 2 ;;
    --needs=*)
      [ -n "${1#--needs=}" ] || die_precondition "--needs requires a comma-separated capability list"
      NEEDS_FLAG_PARTS+=("${1#--needs=}"); shift ;;
    --prefetch-ref)
      [ $# -ge 2 ] && [ -n "${2:-}" ] || die_precondition "--prefetch-ref requires a git ref"
      PREFETCH_REFS+=("$2"); shift 2 ;;
    --agy-bin) AGY_BIN="${2:-}"; BIN_FLAG_AGY=1; shift 2 ;;
    --grok-bin) GROK_BIN="${2:-}"; BIN_FLAG_GROK=1; shift 2 ;;
    --pi-bin) PI_BIN="${2:-}"; BIN_FLAG_PI=1; shift 2 ;;
    --codex-bin) CODEX_BIN="${2:-}"; BIN_FLAG_CODEX=1; shift 2 ;;
    --cursor-bin) CURSOR_BIN="${2:-}"; BIN_FLAG_CURSOR=1; shift 2 ;;
    --opencode-bin) OPENCODE_BIN="${2:-}"; BIN_FLAG_OPENCODE=1; shift 2 ;;
    --kimi-bin) KIMI_BIN="${2:-}"; BIN_FLAG_KIMI=1; shift 2 ;;
    --qoder-bin) QODER_BIN="${2:-}"; BIN_FLAG_QODER=1; shift 2 ;;
    --qoder-config-dir) [ $# -ge 2 ] && [ -n "$2" ] || die_precondition "--qoder-config-dir requires a non-empty directory"; QODER_CONFIG_DIR="$2"; shift 2 ;;
    --cursor-fast) CURSOR_FAST=1; shift ;;
    --fast|--codex-fast|--service-tier|--service-tier=*)
      _cnf_val=""
      case "$1" in
        --service-tier)
          [ $# -ge 2 ] || die_precondition "--service-tier requires a value"
          _cnf_val="$2"
          ;;
      esac
      _cnf_why="$(codex_no_fast_flag_reason "$1" "$_cnf_val")"
      die_precondition "${_cnf_why:-codex fast mode is refused}"
      ;;
    --strict-contract) STRICT_CONTRACT=1; shift ;;
    --contract-file) CONTRACT_FILE="${2:-}"; CONTRACT_FILE_SUPPLIED=1; shift 2 ;;
    --write-scope)
      [ $# -ge 2 ] && [ -n "${2:-}" ] || die_precondition "--write-scope requires a non-empty comma-separated path list"
      WRITE_SCOPE_ARG="$2"; shift 2 ;;
    --verify-cmd)
      [ $# -ge 2 ] && [ -n "${2:-}" ] || die_precondition "--verify-cmd requires a non-empty shell command"
      VERIFY_CMDS+=("$2"); shift 2 ;;
    --verify-timeout)
      [ $# -ge 2 ] && [[ "${2:-}" =~ ^[1-9][0-9]*$ ]] || die_precondition "--verify-timeout requires a positive integer number of seconds"
      VERIFY_TIMEOUT="$2"; shift 2 ;;
    --no-verify-tip) NO_VERIFY_TIP=1; shift ;;
    --gate-host)
      [ $# -ge 2 ] && [ -n "${2:-}" ] && [[ "${2:-}" != -* ]] \
        || die_precondition "--gate-host requires a non-empty ns/courier/member seat address"
      GATE_HOST="$2"; shift 2 ;;
    --reclaim) RECLAIM=1; shift ;;
    --conformance-intent) CONFORMANCE_INTENT_FILE="${2:-}"; shift 2 ;;
    --keep-worktree) KEEP=1; shift ;;
    --sibling-ref-prefix)
      case "${2:-}" in
        refs/heads/) die_precondition "--sibling-ref-prefix refs/heads/ would exempt every branch; name the namespace" ;;
        *//*) die_precondition "--sibling-ref-prefix has an empty path segment (got '${2:-}')" ;;
        refs/heads/*/) ;;
        *) die_precondition "--sibling-ref-prefix must look like refs/heads/<namespace>/ (got '${2:-}')" ;;
      esac
      MAIN_CHECKOUT_FP_EXCLUDE_PREFIXES+=("$2"); shift 2 ;;
    --sibling-path-prefix)
      case "${2:-}" in
        ""|/|./|.) die_precondition "--sibling-path-prefix would exempt the whole checkout; name the directory" ;;
        /*) die_precondition "--sibling-path-prefix must be checkout-relative (got '${2:-}')" ;;
        .git|.git/|.git/*) die_precondition "--sibling-path-prefix may not name .git" ;;
        ..|../*|*/..|*/../*) die_precondition "--sibling-path-prefix may not contain .. (got '${2:-}')" ;;
        ./*|*/./*) die_precondition "--sibling-path-prefix may not contain a ./ segment (got '${2:-}')" ;;
        *//*) die_precondition "--sibling-path-prefix has an empty path segment (got '${2:-}')" ;;
        */) ;;
        *) die_precondition "--sibling-path-prefix must look like <dir>/ (got '${2:-}')" ;;
      esac
      MAIN_CHECKOUT_FP_EXCLUDE_PATHS+=("$2"); shift 2 ;;
    --retain-owner) RETENTION_OWNER="${2:-}"; shift 2 ;;
    --retain-reason) RETENTION_REASON="${2:-}"; shift 2 ;;
    --retain-until) RETENTION_EXPIRES_AT="${2:-}"; shift 2 ;;
    --reuse-worktree) REUSE_WORKTREE="${2:-}"; shift 2 ;;
    --reuse-branch) REUSE_BRANCH=1; shift ;;
    --resume-on-timeout) RESUME_ON_TIMEOUT=1; shift ;;
    --expected-worktree-instance) EXPECTED_WORKTREE_INSTANCE="${2:-}"; shift 2 ;;
    --resume-session) RESUME_SESSION_ID="${2:-}"; shift 2 ;;
    --skill-mode) SKILL_MODE="${2:-}"; shift 2 ;;
    --skill) SKILLS+=("${2:-}"); shift 2 ;;
    --store) export ENGINE_CAPABILITY_DIR="${2:-}"; shift 2 ;;
    --ledger) LEDGER="${2:-}"; shift 2 ;;
    --run-id) RUN_ID="${2:-}"; shift 2 ;;
    --after-run) AFTER_RUN_CMD="${2:-}"; shift 2 ;;
    --after-run-timeout) AFTER_RUN_TIMEOUT_INPUT="${2:-}"; shift 2 ;;
    --attempt-id) LANE_ATTEMPT_ID="${2:-}"; shift 2 ;;
    --lane-runs) LANE_RUNS_DIR="${2:-}"; shift 2 ;;
    --intake-repo-root) [ $# -ge 2 ] && [ -n "$2" ] || die_precondition "--intake-repo-root requires a non-empty directory path"; LANE_INTAKE_REPO_ROOT="$2"; shift 2 ;;
    --intake-repo-root=*) LANE_INTAKE_REPO_ROOT="${1#--intake-repo-root=}"; [ -n "$LANE_INTAKE_REPO_ROOT" ] || die_precondition "--intake-repo-root requires a non-empty directory path"; shift ;;
    --after-run-ticket-run) AFTER_RUN_TICKET_RUN="${2:-}"; shift 2 ;;
    --stage) STAGE="${2:-}"; shift 2 ;;
    --continuation-checkpoint) CONTINUATION_CHECKPOINT="${2:-}"; shift 2 ;;
    --continuation-durable) CONTINUATION_DURABLE="${2:-}"; shift 2 ;;
    --gc|--reap-unmarked|--yes) die_precondition "$1 was removed at 3.0.0 (BL-0115): dispatch-hetero.sh no longer has a stale-worktree reaper; use 'node scripts/repo-residue-sweep.js reap --auto --yes' (the SessionStart hook runs it automatically); for unmarked hetero-* worktrees use 'repo-residue-sweep.js scan', then 'preserve' / 'reap --yes'" ;;
    --help|-h) usage; exit 0 ;;
    *) die_precondition "unknown argument: $1" ;;
  esac
done

# --- lane closeout hook: flag validation (plan 2026-12-18-lane-launch.md; Fleet-Task 01MA41SAV97XMER5KTQ3ZQJZXB) ---
# A redispatch re-exec (endpoint fallback, busy retry, bench-window) carries
# the hook flags but
# the hook belongs to the FINAL accepted process only: a mid-run redispatch must not trigger
# closeout (item 4). Mark it so the preconditions below and the hook gate both stand down.
# Finding [resume-final-closeout]: timeout resume is the FINAL attempt (cap: one), so
# AUTOPILOT_RESUME_REDISPATCH must not set AFTER_RUN_REEXEC — that suppressed validation,
# admission snapshot, and (on an unclassified exit) the hook of the successful resume.
if [ "${AUTOPILOT_HETERO_FELL_BACK:-}" = 1 ] || [ "${LOCAL_BUSY_REDISPATCH:-}" = 1 ] || [ "${AUTOPILOT_BENCH_WINDOW_FELL_BACK:-}" = 1 ]; then
  AFTER_RUN_REEXEC=1
fi
# A redispatch re-exec carries the hook flags but a NON-FINAL one stands down entirely (item 4):
# no validation refusals, no hook. It NEVER creates the run/attempt tree (only the final accepted
# process owns it) and never rmdir's the --lane-runs root either: the root is SHARED with the final
# accepted process's tree and an earlier pass of the same world (MUST-FIX reexec-closeout-owner), so
# a blind rmdir can only race the final process. Leaving an empty root is harmless; deleting one
# that belongs to another pass is not. The finalizer-downgrade and inline persists below persist
# even for a marker process: by then classify_outcome has run, and a marker process with a
# classified result IS the final process (MUST-FIX reexec-closeout-owner).
if [ -n "$AFTER_RUN_CMD" ] && [ "$AFTER_RUN_REEXEC" -eq 0 ]; then
  [[ "$AFTER_RUN_CMD" == /* ]] || die_precondition "--after-run must be an absolute path (got: $AFTER_RUN_CMD)"
  [ -x "$AFTER_RUN_CMD" ] && [ ! -d "$AFTER_RUN_CMD" ] || die_precondition "--after-run is not an executable file: $AFTER_RUN_CMD"
  [[ "$LANE_ATTEMPT_ID" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$ ]] || die_precondition "--attempt-id is required with --after-run and must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$ (got: '$LANE_ATTEMPT_ID')"
  [ -n "$LANE_RUNS_DIR" ] || die_precondition "--lane-runs is required with --after-run (the receipt root: <runs>/<run_id>/<attempt_id>/after-run.json)"
  [[ "$LANE_RUNS_DIR" == /* ]] || die_precondition "--lane-runs must be an absolute path (got: $LANE_RUNS_DIR)"
  # Item 11 (lane-repo-root-unspecified), fail-closed: the hook contract names LANE_REPO_ROOT
  # (the ABSOLUTE intake repo — the --repo-root the run was admitted against, never a live
  # shell fallback) and LANE_HETERO_CLONE (the dispatch clone — the main checkout the worker
  # edited). Both must be absolute AND distinct: the old live fallbacks could both collapse to
  # IDENTITY_REPO_ROOT and hand the adapter a different root than the admitted one. The values
  # are snapshotted ONCE here (the admission snapshot) and read from the snapshot at hook time,
  # never from the live variables. MAIN_CHECKOUT resolves at line ~9247 (after the cd into
  # --repo-root), so the snapshot is taken THERE; this block only requires the intake root.
  #
  # --repo-root is OPTIONAL with --after-run (lane-launch defect 5): without it the rail runs
  # entirely in the caller's checkout and the intake repo IS the dispatch clone (the
  # single-root admission, lane-pipe/launch.sh). An EXPLICIT but non-absolute --repo-root is
  # still refused here; the absolute-clone requirement is enforced at the snapshot (~9762),
  # which covers both admissions.
  if [ -n "${REPO_ROOT:-}" ] && [[ "${REPO_ROOT:-}" != /* ]]; then
    die_precondition "--repo-root must be an absolute path (got: $REPO_ROOT); the after-run hook contract has no live fallback, MUST-FIX lane-repo-root-unspecified"
  fi
  # --intake-repo-root (lane-launch defect 5, repository-root-conflation): the CONFIGURED
  # intake repo (paths.repo) rides to the hook as LANE_REPO_ROOT while execution STAYS in
  # the dispatch clone. Same shape as --repo-root's validation (absolute existing git
  # directory) but WITHOUT the cd: the candidate branch is created in the clone, and the
  # closeout hook verifies the candidate in the intake repo. Mutually exclusive with
  # --repo-root: one names the root the rail RUNS in, the other only names the hook's
  # intake root.
  if [ -n "${LANE_INTAKE_REPO_ROOT:-}" ]; then
    [[ "${LANE_INTAKE_REPO_ROOT:-}" == /* ]] || die_precondition "--intake-repo-root must be an absolute path (got: $LANE_INTAKE_REPO_ROOT); the after-run hook contract has no live fallback, MUST-FIX lane-repo-root-unspecified"
    [ -d "$LANE_INTAKE_REPO_ROOT" ] || die_precondition "--intake-repo-root is not an existing directory: $LANE_INTAKE_REPO_ROOT"
    LANE_INTAKE_REPO_ROOT="$(cd "$LANE_INTAKE_REPO_ROOT" 2>/dev/null && pwd -P)" \
      || die_precondition "--intake-repo-root cannot be resolved: $LANE_INTAKE_REPO_ROOT"
    # MUST-FIX intake-subdirectory: resolve the intake checkout's GIT TOPLEVEL before
    # the repository check and before recording the root — rev-parse --git-common-dir
    # succeeds inside a SUBDIRECTORY of the repo, so a bare common-dir probe would
    # accept a subdirectory as the intake root and the distinctness comparison at the
    # admission snapshot would then compare the subdirectory pathname (a subdirectory
    # of the dispatch clone would defeat the two-root admission). The toplevel IS the
    # repo root the admission means; the value recorded is the resolved toplevel.
    _lane_intake_toplevel="$(env -u GIT_DIR -u GIT_WORK_TREE -u GIT_INDEX_FILE -u GIT_COMMON_DIR \
      git -C "$LANE_INTAKE_REPO_ROOT" rev-parse --show-toplevel 2>/dev/null)" \
      || die_precondition "--intake-repo-root is not a git repository: $LANE_INTAKE_REPO_ROOT"
    [ -n "$_lane_intake_toplevel" ] \
      || die_precondition "--intake-repo-root is not a git repository: $LANE_INTAKE_REPO_ROOT"
    _lane_intake_toplevel="$(cd "$_lane_intake_toplevel" 2>/dev/null && pwd -P)" \
      || die_precondition "--intake-repo-root cannot be resolved: $LANE_INTAKE_REPO_ROOT"
    LANE_INTAKE_REPO_ROOT="$_lane_intake_toplevel"
    unset _lane_intake_toplevel
    if [ -n "${REPO_ROOT:-}" ]; then
      die_precondition "--intake-repo-root and --repo-root are mutually exclusive: --repo-root runs the rail INSIDE the target repo; --intake-repo-root only names the hook's intake root while execution stays in the dispatch clone (MUST-FIX lane-repo-root-unspecified)"
    fi
  fi
  mkdir -p "$LANE_RUNS_DIR" 2>/dev/null || die_precondition "--lane-runs is not a creatable directory: $LANE_RUNS_DIR"
  # Item 2: the default when --after-run-timeout is absent is 10m, and the value that was
  # actually used is recorded in the receipt (source default|flag) so a run never hides it.
  if [ -n "$AFTER_RUN_TIMEOUT_INPUT" ]; then
    AFTER_RUN_TIMEOUT_SECS="$(normalize_timeout_seconds "$AFTER_RUN_TIMEOUT_INPUT" 2>/dev/null)" \
      || die_precondition "--after-run-timeout requires a positive duration (got: $AFTER_RUN_TIMEOUT_INPUT)"
    [ "$AFTER_RUN_TIMEOUT_SECS" -ge 1 ] 2>/dev/null || die_precondition "--after-run-timeout requires a positive duration (got: $AFTER_RUN_TIMEOUT_INPUT)"
    AFTER_RUN_TIMEOUT_SOURCE="flag"
  else
    AFTER_RUN_TIMEOUT_SECS=600
    AFTER_RUN_TIMEOUT_SOURCE="default"
    AFTER_RUN_TIMEOUT_INPUT="10m"
  fi
fi

if [ -n "$REPO_ROOT" ]; then
  [ -d "$REPO_ROOT" ] || die_precondition "--repo-root is not an existing directory: $REPO_ROOT"
  REPO_ROOT="$(cd "$REPO_ROOT" 2>/dev/null && pwd -P)" \
    || die_precondition "--repo-root cannot be resolved: $REPO_ROOT"
  env -u GIT_DIR -u GIT_WORK_TREE -u GIT_INDEX_FILE -u GIT_COMMON_DIR \
    git -C "$REPO_ROOT" rev-parse --git-common-dir >/dev/null 2>&1 \
    || die_precondition "--repo-root is not a git repository: $REPO_ROOT"

  # The caller may have passed file/directory parameters relative to ITS cwd
  # (e.g. --prompt-file brief.md). From here on this script runs with its cwd
  # set to $REPO_ROOT (the cd below), so a still-relative value would silently
  # re-anchor under the target repo: the brief would no longer be readable and
  # every cwd-based git probe would resolve against the wrong tree. Absolutize
  # each PROVIDED value against the caller's cwd NOW, before the cd. Pure path
  # prepending (no realpath) so it also works for a path whose directory does not
  # yet exist; absolute values and empty values pass through untouched.
  _rr_cwd="$(pwd -P)"
  _rr_abs() {
    case "$1" in
      "")   printf '' ;;
      /*)   printf '%s' "$1" ;;
      *)    printf '%s/%s' "$_rr_cwd" "$1" ;;
    esac
  }
  PROMPT_FILE="$(_rr_abs "${PROMPT_FILE:-}")"
  CAMPAIGN_CONTRACT_FILE="$(_rr_abs "${CAMPAIGN_CONTRACT_FILE:-}")"
  CAMPAIGN_SEAL_FILE="$(_rr_abs "${CAMPAIGN_SEAL_FILE:-}")"
  CONTRACT_FILE="$(_rr_abs "${CONTRACT_FILE:-}")"
  CONFORMANCE_INTENT_FILE="$(_rr_abs "${CONFORMANCE_INTENT_FILE:-}")"
  GATE_RULES_FILE="$(_rr_abs "${GATE_RULES_FILE:-}")"
  LEDGER="$(_rr_abs "${LEDGER:-}")"
  ROLE_KIT_DIR="$(_rr_abs "${ROLE_KIT_DIR:-}")"
  SOURCE_REPO="$(_rr_abs "${SOURCE_REPO:-}")"
  QODER_CONFIG_DIR="$(_rr_abs "${QODER_CONFIG_DIR:-}")"
  ENGINE_CAPABILITY_DIR="$(_rr_abs "${ENGINE_CAPABILITY_DIR:-}")"
  unset -f _rr_abs; unset _rr_cwd

  # Item 11 (lane-repo-root-unspecified): capture the DISPATCH CLONE's toplevel from the
  # CALLER's cwd BEFORE the cd below — after the cd, every cwd-based git probe lands inside
  # $REPO_ROOT and MAIN_CHECKOUT would always equal REPO_ROOT, making the distinctness
  # requirement unsatisfiable. Empty when the caller's cwd is not a git checkout (the hook
  # validation then refuses: LANE_HETERO_CLONE must be absolute).
  #
  # This block only runs when --repo-root was PASSED. Without --repo-root the rail never
  # cds and runs entirely in the caller's cwd: the lane-launch admission is then "the
  # intake repo IS the dispatch clone" (the lane config names no separate intake repo; the
  # branch and worktree are created in the clone — lane-pipe/launch.sh behaves the same).
  # The admission snapshot at hook time must not then refuse "repo == clone": the
  # distinctness check applies to the EXPLICIT two-root admission only.
  LANE_CALLER_CHECKOUT="$(git rev-parse --show-toplevel 2>/dev/null || true)"

  # Drop the process into the consuming repository so that every subsequent
  # cwd-based git probe — most importantly the worktree root resolved by
  # `git rev-parse --show-toplevel` below — lands in the target repository
  # instead of the caller's (possibly non-git) directory. Without --repo-root
  # we never cd, so caller behaviour is unchanged.
  cd "$REPO_ROOT" || die_precondition "cannot cd to --repo-root: $REPO_ROOT"
  REPO_ROOT="$(pwd -P)"
fi

if [ -n "$APPROVED_SHA" ]; then
  _approved_base="$(env -u GIT_DIR -u GIT_WORK_TREE -u GIT_INDEX_FILE -u GIT_COMMON_DIR git rev-parse --verify --end-of-options "${BASE}^{commit}" 2>/dev/null)" || _approved_base=""
  if [ -z "$_approved_base" ]; then
    printf '%s\n' '{"status":"blocked","reason":"ref_missing","model_calls":0}'
    exit 1
  fi
  if [ "$_approved_base" != "$APPROVED_SHA" ]; then
    printf '%s\n' '{"status":"blocked","reason":"ref_moved","model_calls":0}'
    exit 1
  fi
fi

if [ "$PIN_REASON_SUPPLIED" -eq 1 ]; then
  if [ -z "$PIN_REASON" ] || [ "${#PIN_REASON}" -gt 200 ] || [[ "$PIN_REASON" == *$'\n'* || "$PIN_REASON" == *$'\r'* ]]; then
    die_precondition "--pin-reason requires 1..200 characters on one line"
  fi
fi

PINNED=false
if [ "$RUNNER_SUPPLIED" -eq 1 ] || [ "$MODEL_SUPPLIED" -eq 1 ]; then PINNED=true; fi
PIN_REDISPATCH=0
if { [ "${AUTOPILOT_HETERO_FELL_BACK:-}" = 1 ] || [ "${LOCAL_BUSY_REDISPATCH:-}" = 1 ]; } && [[ "${AUTOPILOT_HETERO_PIN_ORIGIN:-}" =~ ^(true|false)$ ]]; then
  PINNED="$AUTOPILOT_HETERO_PIN_ORIGIN"
  PIN_REDISPATCH=1
fi
unset AUTOPILOT_HETERO_PIN_ORIGIN
if [ "$PINNED" = true ] && [ "$PIN_REASON_SUPPLIED" -eq 0 ] && [ "$PIN_REDISPATCH" -eq 0 ]; then
  echo 'dispatch-hetero: warning: --runner/--model hard pin without --pin-reason (the pool should choose; say why you pinned)' >&2
fi

# Optional shared consecutive-failure alarm. Check before runner selection or any engine work.
if [ -n "$RC_ALARM_LABEL" ]; then
  _rc_alarm_args=(check --label "$RC_ALARM_LABEL")
  [ -z "$RC_ALARM_OWNER" ] || _rc_alarm_args+=(--owner "$RC_ALARM_OWNER")
  if node "$SELF_DIR/rc-alarm.js" "${_rc_alarm_args[@]}"; then
    :
  else
    _rc_alarm_check_rc=$?
    if [ "$_rc_alarm_check_rc" -eq 75 ]; then exit 75; fi
    echo "rc-alarm: check failed rc=$_rc_alarm_check_rc, continuing" >&2
  fi
fi

if [ "$NO_VERIFY_TIP" -eq 1 ] && [ "${#VERIFY_CMDS[@]}" -gt 0 ]; then
  die_precondition "--no-verify-tip cannot be combined with --verify-cmd"
fi

# Test double without an isolated store (2026-10-19). A --*-bin whose realpath is
# not the PATH default, with neither ENGINE_CAPABILITY_DIR nor ENGINE_CAPABILITY_FILE
# set, must not let seat_strike_capture or passive_capture write the real store.
# --store exports ENGINE_CAPABILITY_DIR during the parse above, so flag order does
# not matter. AUTOPILOT_ALLOW_REAL_STORE_WITH_BIN_OVERRIDE=1 releases the guard.
CAPABILITY_WRITE_GUARD=0
CAPABILITY_WRITE_SUPPRESSED=""
_CAPABILITY_WRITE_NOTE_DONE=0
_bin_override_differs() {
  # $1 supplied path or bare command name, $2 default command name, $3 1 when the flag was supplied.
  [ "${3:-0}" = 1 ] || return 1
  local def a b supplied
  def="$(command -v "$2" 2>/dev/null || true)"
  [ -n "$def" ] || return 0
  supplied="$1"
  # A bare name has no slash. realpath would resolve it against the cwd and
  # miss the PATH binary, so resolve it with command -v first. Unresolvable
  # still counts as differing. Path-form values skip this and keep realpath.
  case "$supplied" in
    */*) ;;
    *)
      supplied="$(command -v "$supplied" 2>/dev/null || true)"
      [ -n "$supplied" ] || return 0
      ;;
  esac
  if command -v realpath >/dev/null 2>&1; then
    a="$(realpath "$supplied" 2>/dev/null || true)"
    b="$(realpath "$def" 2>/dev/null || true)"
  else
    a="$(readlink -f "$supplied" 2>/dev/null || true)"
    b="$(readlink -f "$def" 2>/dev/null || true)"
  fi
  [ -n "$a" ] && [ "$a" = "$b" ] && return 1
  return 0
}
if [ "${AUTOPILOT_ALLOW_REAL_STORE_WITH_BIN_OVERRIDE:-}" != "1" ] \
    && [ -z "${ENGINE_CAPABILITY_DIR:-}" ] && [ -z "${ENGINE_CAPABILITY_FILE:-}" ]; then
  if _bin_override_differs "$AGY_BIN" agy "$BIN_FLAG_AGY" \
      || _bin_override_differs "$GROK_BIN" grok "$BIN_FLAG_GROK" \
      || _bin_override_differs "$PI_BIN" pi "$BIN_FLAG_PI" \
      || _bin_override_differs "$CODEX_BIN" codex "$BIN_FLAG_CODEX" \
      || _bin_override_differs "$CURSOR_BIN" cursor-agent "$BIN_FLAG_CURSOR" \
      || _bin_override_differs "$OPENCODE_BIN" opencode "$BIN_FLAG_OPENCODE" \
      || _bin_override_differs "$KIMI_BIN" kimi "$BIN_FLAG_KIMI" \
      || _bin_override_differs "$QODER_BIN" qoderclicn "$BIN_FLAG_QODER"; then
    CAPABILITY_WRITE_GUARD=1
    _CAPABILITY_WRITE_NOTE_DONE=1
    echo "dispatch-hetero: not writing the capability store (test double runner binary without an isolated store). Set ENGINE_CAPABILITY_DIR or pass --store to isolate, or set AUTOPILOT_ALLOW_REAL_STORE_WITH_BIN_OVERRIDE=1 to write the real store." >&2
  fi
fi

# A removed teardown-config key (BL-0115) is a hard precondition failure, not a silent ignore.
if ! _td_err="$(bash "$SELF_DIR/resolve-worktree-teardown.sh" 2>&1 >/dev/null)"; then
  die_precondition "worktree-teardown config: ${_td_err}"
fi

# Run identity for the observability manifest: reuse the ledger --run-id when supplied
# (one id across ledger + manifest + final JSON), else generate a unique one. Set BEFORE
# preconditions so even a precondition_failed JSON carries a correlatable run_id.
_dispatch_start_stamp="$(date -u '+%s %Y-%m-%dT%H:%M:%SZ')"
DISPATCH_STARTED_EPOCH="${_dispatch_start_stamp%% *}"
DISPATCH_STARTED_AT="${_dispatch_start_stamp#* }"
unset _dispatch_start_stamp
if [ -n "$RUN_ID" ]; then
  DISPATCH_RUN_ID="$RUN_ID"
else
  DISPATCH_RUN_ID="hetero-${DISPATCH_STARTED_EPOCH}-$$-$(head -c2 /dev/urandom | od -An -tx1 | tr -d ' \n')"
fi
# depth0-H (c) — finding [resume-continuation]: the timeout resume re-engages through the
# EXISTING continuation mechanism (the same re-exec-redispatch family the busy redispatch
# uses — the prior run id rides AUTOPILOT_RESUMED_FROM_RUN, no new mechanism). Finding
# [resume-opt-in]: the retry stays OPT-IN — only the --resume-on-timeout flag enables it.
# An inherited AUTOPILOT_RESUME_REDISPATCH=1 alone never manufactures a first retry (a
# plain re-exec rebuild that dropped the flag does not get one either: the cap is the
# lineage's, and the lineage is entered by explicit request only). A VALIDATED continuation
# (marker + predecessor id + nonzero counter) carries its own lineage and never needs this
# flag back; the one-resume counter (RESUME_COUNT) stays the sole cap.
if [ "$RESUME_ON_TIMEOUT" -ne 1 ] && [ "${AUTOPILOT_RESUME_REDISPATCH:-}" = "1" ] \
    && [ "${RESUME_COUNT:-0}" -ge 1 ] && [ -n "${RESUMED_FROM_RUN:-}" ]; then
  RESUME_ON_TIMEOUT=1
fi
LINEAGE_PARENT="${AUTOPILOT_PARENT_RUN_ID:-}"
LINEAGE_ROOT=""
LINEAGE_JOB_ROOT=""
WORKTREE_ROOT_RUN_ID=""
LINEAGE_DEPTH=0
if [ -n "${AUTOPILOT_PARENT_RUN_ID:-}" ]; then
  LINEAGE_PARENT="${AUTOPILOT_PARENT_RUN_ID}"
  LINEAGE_ROOT="${AUTOPILOT_ROOT_RUN_ID:-$LINEAGE_PARENT}"
  LINEAGE_DEPTH="${AUTOPILOT_DISPATCH_DEPTH:-1}"
  case "$LINEAGE_DEPTH" in *[!0-9]*|"") LINEAGE_DEPTH=1 ;; esac
  if [ "${#LINEAGE_DEPTH}" -gt 7 ]; then
    LINEAGE_DEPTH=1
  elif [ "$((10#$LINEAGE_DEPTH))" -eq 0 ] \
      || [ "$((10#$LINEAGE_DEPTH))" -gt 1000000 ]; then
    LINEAGE_DEPTH=1
  fi
else
  # NOTE: AUTOPILOT_ROOT_RUN_ID is deliberately NOT read here. Without a parent
  # there is no lineage to attach to, so this dispatch becomes its own lineage
  # root. That does not discard the variable: the continuation/rehydration
  # resolver below still honours it (see `_cont_root`), which is how a dispatch
  # re-attaches to an existing root after compaction — exercised by
  # hooks/tests/codex-compaction-rehydration.test.sh with ROOT set and no PARENT.
  # ⇒ Do NOT "fail closed" on root-without-parent; that rejects a supported
  # configuration. (Tried 2026-07-31; it broke 8 assertions in that test.)
  # The sealed-campaign rail is the case that needs BOTH — see
  # references/hetero-dispatch.md § Trace lineage contract.
  LINEAGE_ROOT="$DISPATCH_RUN_ID"
  # Job root (mods P1W W1f) — MANIFEST ONLY (LINEAGE_JOB_ROOT feeds the manifest root_run_id, nothing
  # else): LINEAGE_ROOT keeps keying worktree budgets, the campaign projection and the
  # continuation work-order claim, so a shared root cannot make two ad-hoc dispatches see each
  # other's work orders. Adopted only with no parent and no explicit ROOT env.
  if [ -z "${AUTOPILOT_ROOT_RUN_ID:-}" ]; then
    _job_root="$(node "$SELF_DIR/session-mode.js" root 2>/dev/null | head -n1 || true)"
    case "$_job_root" in ""|*[!A-Za-z0-9._-]*) ;; *) LINEAGE_JOB_ROOT="$_job_root" ;; esac
    unset _job_root
  fi
  LINEAGE_DEPTH=0
fi
# Sanitize inherited lineage ids (a hostile/odd env value with control chars would
# corrupt the manifest JSON — readers then skip the whole file: telemetry blackout)
# and force base-10 depth ("08"/"09" pass the digits-only case but are octal-invalid
# in $((...)), freezing the child depth un-incremented).
[ -n "$LINEAGE_PARENT" ] && LINEAGE_PARENT="$(printf '%s' "$LINEAGE_PARENT" | tr -c 'A-Za-z0-9._-' '-')"
[ -n "$LINEAGE_ROOT" ] && LINEAGE_ROOT="$(printf '%s' "$LINEAGE_ROOT" | tr -c 'A-Za-z0-9._-' '-')"
INHERITED_WORKTREE_ROOT_RUN_ID="${AUTOPILOT_WORKTREE_ROOT_RUN_ID:-}"
WORKTREE_MANAGED=0
if [ -n "$INHERITED_WORKTREE_ROOT_RUN_ID" ]; then
  [[ "$INHERITED_WORKTREE_ROOT_RUN_ID" =~ ^[A-Za-z0-9._-]+$ ]] \
    || die_precondition "AUTOPILOT_WORKTREE_ROOT_RUN_ID must match [A-Za-z0-9._-]+"
  WORKTREE_ROOT_RUN_ID="$INHERITED_WORKTREE_ROOT_RUN_ID"
  WORKTREE_MANAGED=1
else
  WORKTREE_ROOT_RUN_ID="$LINEAGE_ROOT"
  [ -n "$WORKTREE_ROOT_RUN_ID" ] \
    && WORKTREE_ROOT_RUN_ID="$(
      printf '%s' "$WORKTREE_ROOT_RUN_ID" | tr -c 'A-Za-z0-9._-' '-'
    )"
fi
LINEAGE_DEPTH=$((10#$LINEAGE_DEPTH))
export AUTOPILOT_PARENT_RUN_ID="$DISPATCH_RUN_ID"
export AUTOPILOT_ROOT_RUN_ID="$LINEAGE_ROOT"
if [ "$WORKTREE_MANAGED" -eq 1 ]; then
  export AUTOPILOT_WORKTREE_ROOT_RUN_ID="$WORKTREE_ROOT_RUN_ID"
else
  export AUTOPILOT_WORKTREE_ROOT_RUN_ID=""
fi
export AUTOPILOT_DISPATCH_DEPTH="$(( LINEAGE_DEPTH + 1 ))"

set_runner_flags() {
  # Runner selection. Explicit --runner wins; `auto` detects codex from the model
  # name. The OLD bug: only `*gpt-5.5*` matched, so other codex models
  # (gpt-5.3-codex-spark, gpt-5.x-codex, …) silently fell through to the agy branch
  # — which on this repo writes its plugin install copy (no_op + false self-report,
  # memory: agy-writes-install-dir). Match the codex FAMILY, not one string.
  IS_CODEX=0
  IS_GROK=0
  IS_CCSHIM=0
  IS_PI=0
  IS_CURSOR=0
  IS_OPENCODE=0
  IS_KIMI=0
  IS_QODER=0
  IS_CNATIVE=0
  # --gate-rules: the session id keys the gate file, so it must be minted fresh for this dispatch (never inherited).
  [ -z "${GATE_RULES_FILE:-}" ] || unset CHILD_SESSION_ID
  case "$RUNNER" in
    codex)   IS_CODEX=1 ;;
    agy)     ;;
    grok)    IS_GROK=1 ;;
    cc-shim) IS_CCSHIM=1; declare -F child_session_mint >/dev/null 2>&1 && child_session_mint hand ;;   # EXPLICIT only (never auto) — it needs ANTHROPIC_BASE_URL set
    pi)      IS_PI=1 ;;        # EXPLICIT only (never auto) — it requires v0.80.6 + models.json
    cursor)  IS_CURSOR=1 ;;    # Shared broker; model-name guard stays below.
    opencode) IS_OPENCODE=1 ;; # OpenCode CLI (`opencode run`). EXPLICIT only, never auto: its
                               # model ids are provider/model (opencode-go/…, opencode/…) with no
                               # vendor family to match on; the provider prefix is the route.
    kimi)    IS_KIMI=1 ;;      # Shared broker, explicitly named or selected by pace.
                               # Provider aliases do not imply model-name auto routing.
    qoderclicn) IS_QODER=1 ;;  # Qoder CLI CN. EXPLICIT only, never auto: *qwen*/*qwq* stay fail-closed.
    claude-native) IS_CNATIVE=1; declare -F child_session_mint >/dev/null 2>&1 && child_session_mint hand ;;   # EXPLICIT only; refused without the one-time owner confirmation (see precondition gate)
    auto)
      # case-insensitive family match: gpt*/...codex* → codex; grok*/composer* → grok
      # (composer-2.5 ships inside the grok CLI on the Grok Build plan); else agy.
      # cc-shim is never auto-selected from the model name: it is a base-url shim that
      # requires env vars, so a bare model name must NOT silently route there. A listed
      # --endpoint re-resolves onto cc-shim after this case (local implementer seat).
      model_lc="$(printf '%s' "$MODEL" | tr '[:upper:]' '[:lower:]')"
      # 🔴 auto MUST NEVER SELECT cursor. This is a REFUSAL, not a route — placed before
      # the *grok*/*gpt* tests below on purpose. Every cursor model id contains grok, gpt,
      # codex, or claude (R-1, docs/plans/2026-08-26-cursor-cli-adaptor.md §6), so
      # auto-selection cannot disambiguate a vendor-hosted (Cursor) id from a vendor-native
      # one. Match semantics defined ONCE here (§3a):
      #   (a) prefix-open: ANY "cursor-" prefixed id fails closed, in or out of the Phase 1
      #       table (cursor-grok-4.5-high must NOT reach the *grok* branch either) — the
      #       prefix is unambiguous, so it can be closed openly. Names --runner cursor only.
      #   (b) table-closed: a NON-prefixed id fails closed IFF cursor_is_enabled_id "$MODEL"
      #       — a bare gpt-5.3-codex-* id is ALSO a real native-codex family and must not be
      #       over-captured, so this arm names BOTH --runner codex and --runner cursor and
      #       lets the caller choose. No id list of its own: it calls cursor_is_enabled_id,
      #       the single source of truth in lib/cursor-model.sh — three hand-maintained
      #       copies would drift while the test stayed green.
      if [[ "$model_lc" == cursor-* ]]; then
        die_precondition "auto-routing refuses Cursor-hosted model id '$MODEL' (cursor- prefix) — pass --runner cursor explicitly"
      elif cursor_is_enabled_id "$MODEL"; then
        die_precondition "auto-routing refuses ambiguous model id '$MODEL' (also a Cursor-hosted id) — pass --runner codex or --runner cursor explicitly"
      elif [[ "$model_lc" == *gpt* || "$model_lc" == *codex* ]]; then
        IS_CODEX=1
      elif [[ "$model_lc" == *grok* || "$model_lc" == *composer* ]]; then
        IS_GROK=1
      elif [ "$MODEL_IS_DEFAULT" -eq 1 ]; then
        # No --runner and no --model: never an expensive seat. Qualified cheap implementer
        # default is grok-4.7 at effort low (set below); agy is not an unpinned default.
        IS_GROK=1
      fi
      ;;
    *) die_precondition "--runner must be one of auto|codex|agy|grok|cc-shim|local|pi|cursor|opencode|kimi|claude-native|qoderclicn (got: $RUNNER)" ;;
  esac
  # --runner auto never selects cc-shim from the model name. A listed local
  # endpoint on this write rail is still that seat: re-resolve before the
  # sandbox preflight and the local-implementer gate, so both see cc-shim.
  # Clear every other IS_* first: current_runner_name checks them after IS_CCSHIM.
  if [ "$RUNNER" = "auto" ] && [ -n "${ENDPOINT:-}" ]; then
    local _auto_listed_rc=0
    local_sandbox_endpoint_listed "$ENDPOINT" || _auto_listed_rc=$?
    case "$_auto_listed_rc" in
      0)
        IS_CODEX=0; IS_GROK=0; IS_PI=0; IS_CURSOR=0
        IS_OPENCODE=0; IS_KIMI=0; IS_QODER=0; IS_CNATIVE=0
        IS_CCSHIM=1
        RUNNER="cc-shim"
        declare -F child_session_mint >/dev/null 2>&1 && child_session_mint hand
        ;;
      1) ;;
      *) die_precondition "local implementer sandbox registry unreadable (scripts/lib/local-sandbox-endpoints.json); refusing auto endpoint '${ENDPOINT}'" ;;
    esac
  fi
  # Fail closed if --runner auto did not re-resolve onto cc-shim and received a Qwen/QwQ model.
  # qoderclicn is explicit-only; auto must not select it.
  if [ "$RUNNER" = "auto" ] && [[ "${model_lc:-}" == *qwen* || "${model_lc:-}" == *qwq* ]]; then
    die_precondition "auto-routing cannot route Qwen model id '$MODEL' (no Qwen cloud runner) — pass --runner cc-shim --endpoint <name> explicitly"
  fi
  if [ -n "${GATE_RULES_FILE:-}" ]; then
    # Silently ignoring the flag on another runner would make the arm marker lie, so refuse it.
    [ "$IS_CCSHIM" -eq 1 ] || [ "$IS_CNATIVE" -eq 1 ] || die_precondition "--gate-rules applies only to --runner claude-native or cc-shim (got runner: $RUNNER)"
    [ -f "$GATE_RULES_FILE" ] && [ -r "$GATE_RULES_FILE" ] || die_precondition "--gate-rules file not readable: $GATE_RULES_FILE"
    GATE_RULES_FILE="$(cd "$(dirname "$GATE_RULES_FILE")" && pwd -P)/$(basename "$GATE_RULES_FILE")"
    [[ "${CHILD_SESSION_ID:-}" =~ ^[A-Za-z0-9-]{1,128}$ ]] || die_precondition "--gate-rules: could not mint a fresh session id; refusing to dispatch"
  fi
  case "$SANDBOX" in
    off)
      # --fleet-readonly without a sandbox is the old refusal: the broker only exists under bwrap.
      [ "$FLEET_READONLY" -eq 1 ] && die_precondition "--fleet-readonly requires --sandbox bwrap"
      ;;
    bwrap)
      # The one cloud fallback re-exec keeps the caller's bwrap. Any other runner still refuses it.
      if [ "$IS_CCSHIM" -ne 1 ] && [ "${AUTOPILOT_HETERO_FELL_BACK:-}" != "1" ]; then
        die_precondition "--sandbox bwrap applies only to --runner cc-shim (got runner: $RUNNER)"
      fi
      sandbox_preflight || die_precondition "$SANDBOX_PREFLIGHT_ERROR"
      ;;
    read-only)
      # Codex's OWN read-only sandbox, and only codex: a read-only readback that must not
      # write. --fleet-readonly is what makes the ticket text reachable (the rail prefetches
      # it below), so read-only without it is refused here, before any worktree exists.
      [ "$IS_CODEX" -eq 1 ] || die_precondition "--sandbox read-only applies only to --runner codex (got runner: $RUNNER)"
      [ "$FLEET_READONLY" -eq 1 ] || die_precondition "--sandbox read-only requires --fleet-readonly (the rail prefetches the ticket it hands a sandboxed worker)"
      ;;
    *) die_precondition "--sandbox must be off, bwrap or read-only (got: $SANDBOX)" ;;
  esac
  if [ -n "$WORKTREE_PARENT" ]; then
    case "$WORKTREE_PARENT" in /*) ;; *) die_precondition "--worktree-parent must be an absolute path (got: $WORKTREE_PARENT)" ;; esac
    [ -d "$WORKTREE_PARENT" ] || die_precondition "--worktree-parent is not an existing directory: $WORKTREE_PARENT"
  fi
  if [ -n "${ROLE_KIT_DIR:-}" ]; then
    # Refused, never ignored: a kit the runner cannot carry would make the manifest claim a role it did not get.
    role_kit_refuse_unless_claude_native "$([ "$IS_CNATIVE" -eq 1 ] && echo claude-native || echo "$RUNNER")"
    if role_kit_role_allowed "${PACE_ROLE:-${AUTOPILOT_DISPATCH_ROLE:-implementer}}"; then role_kit_load "$ROLE_KIT_DIR"; else role_kit_skip "${PACE_ROLE:-${AUTOPILOT_DISPATCH_ROLE:-implementer}}"; fi
  fi
  # Only reached if resolution actually completed (no die_precondition fired above,
  # including the cursor auto-guard refusals inside the `auto` arm). See RUNNER_RESOLVED
  # init comment and die_precondition (FINDING 1).
  RUNNER_RESOLVED=1
  # Every resolution path (explicit runner and the auto re-resolution above) hits
  # this gate before resolve-endpoint, the pre-probe, the worktree, and the worker.
  # A listed local endpoint without --sandbox bwrap dies here; bwrap requested but
  # missing already died in the sandbox preflight (no unsandboxed fallback).
  require_local_implementer_sandbox
}

D2_AGY_RESPONSE_CLAIM="cap-v1-e3b644661b8b04b75ff6402fb8465259b9fd50116f3bf0c65a2c6625aa354b3e"
D2_AGY_USAGE_CLAIM="cap-v1-60b3c8d855d3cfb31c4ebf9cce62c4fc5c564f7b340abf2c75614e4cb269d64d"
# The validator requires and emits the ids sorted ascending; they are content-derived, so their order
# is not a constant. Hold them sorted once and use that for both the --claim-id arguments and the compare.
if [[ "$D2_AGY_RESPONSE_CLAIM" < "$D2_AGY_USAGE_CLAIM" ]]; then
  D2_AGY_CLAIM_LO="$D2_AGY_RESPONSE_CLAIM"; D2_AGY_CLAIM_HI="$D2_AGY_USAGE_CLAIM"
else
  D2_AGY_CLAIM_LO="$D2_AGY_USAGE_CLAIM"; D2_AGY_CLAIM_HI="$D2_AGY_RESPONSE_CLAIM"
fi
D2_AGY_EXPECTED_IDS="[\"$D2_AGY_CLAIM_LO\",\"$D2_AGY_CLAIM_HI\"]"
validate_d2_agy_claims() {
  local receipt validator observed rc=0
  receipt="${AUTOPILOT_PLATFORM_CAPABILITY_RECEIPT:-$SELF_DIR/../docs/projects/_archive/2026/08/2026-08-04-platform-capability-trigger-activation/evidence/platform-capabilities.json}"
  validator="$SELF_DIR/platform-capability-claims.js"
  [ -r "$receipt" ] && [ -r "$validator" ] && command -v node >/dev/null 2>&1 \
    || die_precondition "D2 capability claim validation failed"
  observed="$(node "$validator" validate-consumer --receipt "$receipt" --consumer D2 \
    --claim-id "$D2_AGY_CLAIM_LO" --claim-id "$D2_AGY_CLAIM_HI" \
    --emit-claim-ids --reprobe --reprobe-binary "$AGY_BIN" 2>/dev/null)" || rc=$?
  [ "$rc" -eq 0 ] && [ "$observed" = "$D2_AGY_EXPECTED_IDS" ] \
    || die_precondition "D2 capability claim validation failed"
}

# Seat name for x-lane when AUTOPILOT_LANE is unset. fleet whoami's member, then
# only [A-Za-z0-9._-]. The CLI identity fleet-cli is not a seat. Failure stays empty.
_sanitize_lane_name() {
  local clean
  clean="$(printf '%s' "${1:-}" | tr -cd 'A-Za-z0-9._-')"
  case "$clean" in ''|.|..) return 1 ;; esac
  printf '%s' "$clean"
}
_local_lane_from_seat() {
  local bin="" raw="" member="" clean="" sid=""
  if [ -n "${FLEET_BIN:-}" ] && [ -x "${FLEET_BIN}" ]; then bin="$FLEET_BIN"
  elif [ -n "${AUTOPILOT_FLEET_BIN:-}" ] && [ -x "${AUTOPILOT_FLEET_BIN}" ]; then bin="$AUTOPILOT_FLEET_BIN"
  elif command -v fleet >/dev/null 2>&1; then bin="$(command -v fleet)"
  else return 0
  fi
  sid="${CLAUDE_CODE_SESSION_ID:-${AUTOPILOT_SESSION_ID:-}}"
  if [ -n "$sid" ]; then
    raw="$(timeout 3 "$bin" whoami --session "$sid" --json 2>/dev/null || true)"
  fi
  if [ -z "$raw" ]; then
    raw="$(timeout 3 "$bin" whoami --json 2>/dev/null || true)"
  fi
  member="$(printf '%s' "$raw" | sed -n 's/.*"member"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)"
  [ -n "$member" ] || member="$(printf '%s\n' "$raw" | sed -n 's/^member:[[:space:]]*//p' | head -n 1)"
  [ -n "$member" ] || return 0
  [ "$member" = "fleet-cli" ] && return 0
  clean="$(_sanitize_lane_name "$member" 2>/dev/null || true)"
  printf '%s' "$clean"
}

# --runner local is the named shorthand for a listed local seat. Resolve it
# before effort and runner checks so they see cc-shim + that endpoint + bwrap.
# Without --endpoint, the endpoint is the one whose models/aliases list --model
# (qwen_local when none); with --endpoint it must be listed in
# scripts/lib/local-sandbox-endpoints.json. The public name stays local
# (LOCAL_RUNNER) for the result and the manifest.
# The implementer default sets RUNNER=local after pace, so both sites call this.
# local_sandbox_endpoint_for_model <model>: prints the endpoint name whose
# models/aliases list <model> (case-insensitive, first match in endpoints order);
# prints nothing (exit 0) when <model> is empty, no endpoint lists it, or the
# registry cannot be read/parsed — the caller falls back to qwen_local.
local_sandbox_endpoint_for_model() {
  node -e '
    const fs = require("fs");
    let doc;
    try { doc = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); }
    catch (e) { process.exit(0); }
    const want = String(process.argv[2] == null ? "" : process.argv[2]).toLowerCase();
    if (!want) process.exit(0);
    const eps = doc && doc.endpoints;
    if (!eps || typeof eps !== "object") process.exit(0);
    for (const [name, rec] of Object.entries(eps)) {
      if (!rec || typeof rec !== "object") continue;
      for (const key of ["models", "aliases"]) {
        const list = rec[key];
        if (Array.isArray(list) && list.some((x) => typeof x === "string" && x.toLowerCase() === want)) {
          process.stdout.write(name);
          process.exit(0);
        }
      }
    }
    process.exit(0);
  ' "$SELF_DIR/lib/local-sandbox-endpoints.json" "$1" 2>/dev/null || true
}
# routing_default_model / routing_default_endpoint — the qualified implementer seat this rail
# defaults to (scripts/lib/routing-table.json roles.implementer.model / .endpoint), read through
# lib/routing-table.js. The gateway knows the qualified id; a bare family name (qwen) does not.
# Empty (never a guess) when the table is unreadable or names no model.
routing_default_model() {
  node -e 'try { const r = require(process.argv[1]).role("implementer"); process.stdout.write(String((r && r.model) || "")); } catch { process.stdout.write(""); }' \
    "$SELF_DIR/lib/routing-table.js" 2>/dev/null || true
}
routing_default_endpoint() {
  node -e 'try { const r = require(process.argv[1]).role("implementer"); process.stdout.write(String((r && r.endpoint) || "")); } catch { process.stdout.write(""); }' \
    "$SELF_DIR/lib/routing-table.js" 2>/dev/null || true
}
# local_default_model — the id this dispatch sends to the local gateway when no --model was given:
# the slot probe's served id, else the routing table's qualified implementer model. A slot model
# only names an endpoint this endpoint actually serves (local-impl-slot.js probeLocalHealth), and
# the routing table is the qualified name — so both are served ids. The family name stays a family
# name: it feeds the CN gate and the local_fallback record, never the gateway.
local_default_model() {
  local served="${1:-}" table
  [ -n "$served" ] && { printf '%s' "$served"; return 0; }
  table="$(routing_default_model)"
  if [ -n "$table" ]; then printf '%s' "$table"; return 0; fi
  # Unreadable routing table: fall back to the endpoint's own default (family name) rather than
  # die — the pre-probe below still checks the id the endpoint lists.
  printf '%s' "${2:-}"
}
apply_runner_local() {
  if [ "$ENDPOINT_SUPPLIED" -eq 1 ]; then
    _local_listed_rc=0
    local_sandbox_endpoint_listed "$ENDPOINT" || _local_listed_rc=$?
    if [ "$_local_listed_rc" -eq 2 ]; then
      die_precondition "local implementer sandbox registry unreadable (scripts/lib/local-sandbox-endpoints.json); refusing --runner local"
    fi
    if [ "$_local_listed_rc" -ne 0 ]; then
      echo "dispatch-hetero: NOTE — --endpoint ${ENDPOINT} is not listed in scripts/lib/local-sandbox-endpoints.json" >&2
    fi
  else
    ENDPOINT="$(local_sandbox_endpoint_for_model "$MODEL")"
    [ -n "$ENDPOINT" ] || ENDPOINT="qwen_local"
  fi
  if [ "$SANDBOX_SUPPLIED" -eq 1 ] && [ "$SANDBOX" != "bwrap" ]; then
    die_precondition "--runner local conflicts with --sandbox ${SANDBOX} (local sets --sandbox bwrap; omit --sandbox or pass bwrap)"
  fi
  SANDBOX="bwrap"
  LOCAL_RUNNER=1
  RUNNER="cc-shim"
  # Local implementer, no limit flags at all: the progress-based watchdog defaults
  # (idle 5m / hard 40m / wall = hard) replace the 9m wall (01M9K9EM79K96S5PTNVZQ6WQER).
  # An explicit --timeout/--idle-timeout/--hard-timeout keeps the caller's values, and
  # any retreat off the local seat (pace/minimax/cloud-fallback) resets this.
  if [ "${TIMEOUT_SUPPLIED:-0}" -eq 0 ] && [ "${IDLE_TIMEOUT_SUPPLIED:-0}" -eq 0 ] && [ "${HARD_TIMEOUT_SUPPLIED:-0}" -eq 0 ]; then
    LOCAL_PROGRESS_DEFAULTS=1
  else
    LOCAL_PROGRESS_DEFAULTS=0
  fi
  # One lane check, before the token-file lookup and the x-lane header.
  # Order: AUTOPILOT_LANE, then a `Lane: <slug>` line in the brief's header block
  # (the lines before the first blank one of --prompt-file), then the seat, then
  # "autopilot". A set-but-empty value is refused, as are ".", "..", "/", and any
  # character outside [A-Za-z0-9._-] (CR/LF included).
  # The message does not repeat the lane or any file bytes.
  if [ -n "${AUTOPILOT_LANE+x}" ]; then
    LOCAL_LANE="$AUTOPILOT_LANE"
  else
    LOCAL_LANE=""
    _brief_pf="${PROMPT_FILE:-}"
    # Header presence is tracked separately from the value: a `Lane:` line that
    # is set-but-empty must be refused (exit 2), not read as "no header" and
    # silently fall back to seat/autopilot. Only spaces and tabs are trimmed
    # around the value, never [[:space:]]: a CR next to the slug survives
    # trimming and the validation below refuses it (documented CR/LF rule).
    _brief_lane_present=0
    _brief_lane=""
    if [ -n "$_brief_pf" ] && [ -f "$_brief_pf" ] && [ -r "$_brief_pf" ]; then
      # First `Lane:` line of the header block only (up to the first blank line).
      # The raw value goes through the same validation as every other source.
      # One pass keeps the two states apart: a blank line ends the block,
      # `Lane:` at column 0 marks presence even when the value is empty.
      # _brief_read_lf tracks whether read consumed the line's LF terminator.
      # A CRLF brief's line ends with CR: only an LF-consumed line may have
      # that CR stripped — a line that ran into EOF keeps it (the documented
      # CR/LF rule then refuses the value). Normalization runs before the
      # boundary test so a CRLF blank line still ends the header block.
      # The loop is an explicit two-step read: in `read || [ -n ]`, $? is the
      # test's status, not read's, so the read status must be captured
      # before the boundary test can use it.
      while true; do
        if IFS= read -r _brief_line; then
          _brief_read_lf=1
        else
          _brief_read_lf=0
          [ -n "$_brief_line" ] || break
        fi
        _brief_line_norm="$_brief_line"
        if [ "$_brief_read_lf" -eq 1 ] && [ "${_brief_line_norm: -1}" = $'\r' ]; then
          _brief_line_norm="${_brief_line_norm%$'\r'}"
        fi
        case "$_brief_line_norm" in
          '') break ;;                              # first blank line ends the header block
          'Lane:'*)
            _brief_lane_present=1
            _brief_lane="${_brief_line_norm#Lane:}"
            # Trim spaces and tabs only — never [[:space:]]: a CR anywhere
            # else survives to the validation below (documented CR rule).
            while [ -n "$_brief_lane" ]; do
              case "$_brief_lane" in
                ' '*)  _brief_lane="${_brief_lane# }" ;;
                $'\t'*) _brief_lane="${_brief_lane#"$'\t'"}" ;;
                *) break ;;
              esac
            done
            while [ -n "$_brief_lane" ]; do
              case "$_brief_lane" in
                *' ')  _brief_lane="${_brief_lane% }" ;;
                *$'\t') _brief_lane="${_brief_lane%"$'\t'"}" ;;
                *) break ;;
              esac
            done
            break ;;
        esac
      done < "$_brief_pf"
    fi
    if [ "$_brief_lane_present" -eq 1 ]; then
      # Set-but-empty is refused, not silently replaced by seat/autopilot:
      # skip the fallback so the validation below fires on the empty value.
      LOCAL_LANE="$_brief_lane"
    else
      if [ -z "$LOCAL_LANE" ]; then
        LOCAL_LANE="$(_local_lane_from_seat)"
      fi
      [ -n "$LOCAL_LANE" ] || LOCAL_LANE="autopilot"
    fi
    unset _brief_pf _brief_lane _brief_lane_present _brief_line _brief_read_lf _brief_line_norm
  fi
  case "$LOCAL_LANE" in
    *$'\n'*|*$'\r'*) die_precondition "--runner local refuses AUTOPILOT_LANE that contains a newline" ;;
  esac
  if [[ ! "$LOCAL_LANE" =~ ^[A-Za-z0-9._-]+$ ]] || [[ "$LOCAL_LANE" == "." ]] || [[ "$LOCAL_LANE" == ".." ]]; then
    die_precondition "--runner local refuses AUTOPILOT_LANE that is empty, '.' or '..', or contains '/' or a character outside [A-Za-z0-9._-]"
  fi
}
if [ "$RUNNER" = "local" ]; then
  apply_runner_local
fi

if [ "$RUNNER" = "cc-shim" ] && [ -n "${ENDPOINT:-}" ] && [ "$MODEL_SUPPLIED" -eq 1 ]; then
  _lmn_rc=0
  _lmn_out="$(node "$SELF_DIR/lib/local-model-names.js" check "$ENDPOINT" "$MODEL" 2>&1)" || _lmn_rc=$?
  if [ "$_lmn_rc" -eq 2 ]; then
    die_precondition "model '$MODEL' is not a name of local endpoint '$ENDPOINT':
$_lmn_out"
  elif [ "$_lmn_rc" -ne 0 ]; then
    echo "dispatch-hetero: warning: local model roster unavailable; continuing" >&2
  elif [[ "$_lmn_out" == warning:* ]]; then
    echo "dispatch-hetero: $_lmn_out" >&2
  fi
fi

if [ "$LOCAL_RUNNER" -eq 1 ] && [ "$EFFORT_EXPLICIT" -eq 1 ] && { [ "$EFFORT" = "high" ] || [ "$EFFORT" = "max" ]; }; then
  die_precondition "--runner local supports --effort low|medium|xhigh (got: $EFFORT)"
fi

case "$EFFORT" in
  default|low|medium|high|xhigh|max) ;;
  *) die_precondition "--effort must be one of default|low|medium|high|xhigh|max (got: $EFFORT)" ;;
esac
# `default` = no effort sent, the endpoint default runs. Only a runner whose effort is optional can honour that;
# a runner that consumes --effort would be handed the literal word "default".
if [ "$EFFORT" = "default" ] && { [ -z "$PACE_ROLE" ] || [ "$RUNNER_SUPPLIED" -eq 1 ]; }; then
  case "$RUNNER" in
    anthropic-compatible|cc-shim|claude-native|kimi|opencode) ;;
    *) die_precondition "--effort default (no effort sent) is only for runners whose effort is optional (anthropic-compatible|cc-shim|claude-native|kimi|opencode); runner '$RUNNER' takes an explicit effort" ;;
  esac
fi
# claude CLI (cc-shim / claude-native) takes --effort low|medium|high|xhigh|max (claude 2.1.299 --help); the enum
# check above already rejects anything else, so no value is ever silently remapped. It is forwarded ONLY when the
# caller (or a strict roster) explicitly set EFFORT: the literal EFFORT="xhigh" above is a script default, not a
# seat decision, and silently raising an unspecified call (sonnet medium -> xhigh; xhigh is unprobed on GLM/M3)
# is not this change's job. `default` sends nothing.
CLAUDE_EFFORT_ARG=""
if [ "$EFFORT_EXPLICIT" -eq 1 ] && [ "$EFFORT" != "default" ]; then CLAUDE_EFFORT_ARG="$EFFORT"; fi
if [ "$LOCAL_RUNNER" -eq 1 ] && [ "$EFFORT_EXPLICIT" -eq 0 ]; then CLAUDE_EFFORT_ARG="medium"; fi
# qwen_local's 27b gateway serves effort low|medium|xhigh ONLY: `high` comes back as HTTP 500
# "Unexpected reasoning effort high. Supported: xhigh, medium, low" and the dispatch dies before
# any work. cc-shim on qwen_local with no explicit --effort would ship the claude CLI's own
# default (high), so an unpinned call is pinned to medium here — same shape as the kimi block
# below: an explicit --effort still wins (enum-checked above), `default` still sends nothing,
# and no other runner or endpoint is touched.
if [ "$RUNNER" = "cc-shim" ] && [ "${ENDPOINT:-}" = "qwen_local" ] && [ "$EFFORT_EXPLICIT" -eq 0 ]; then
  CLAUDE_EFFORT_ARG="medium"
fi
# kimi has no effort flag: kimi-code reads KIMI_MODEL_THINKING_EFFORT (low|high|max), and without it runs
# config.toml's default_effort (max) whatever tier the seat declares (peer report 2026-10-24: 21 exam requests
# for a `high` seat all went out as max). Sent only for an EXPLICIT --effort (the xhigh script default is not a
# seat decision); `default` sends nothing; a value kimi does not offer fails closed rather than being remapped.
# The variable is unset first so an ambient value can never stand in for the seat's tier.
if [ "$RUNNER" = "kimi" ]; then
  unset KIMI_MODEL_THINKING_EFFORT
  KIMI_EFFORT_SEND=""
  if [ "$EFFORT_EXPLICIT" -eq 1 ] && [ "$EFFORT" != "default" ]; then
    case "$EFFORT" in
      low|high|max) KIMI_EFFORT_SEND="$EFFORT"; export KIMI_MODEL_THINKING_EFFORT="$EFFORT" ;;
      *) die_precondition "--effort $EFFORT is not offered by kimi (low|high|max only); use one of those or --effort default" ;;
    esac
  fi
fi

case "$SKILL_MODE" in
  off|prompt|native|auto) ;;
  *) die_precondition "--skill-mode must be one of off|prompt|native|auto (got: $SKILL_MODE)" ;;
esac

# --- preconditions (exit 2, nothing created) ---
[ -n "$BRANCH" ] || die_precondition "--branch is required"
[ -n "$PROMPT_FILE" ] || die_precondition "--prompt-file is required"
[ -r "$PROMPT_FILE" ] || die_precondition "prompt file not readable: $PROMPT_FILE"
[ "$SCRATCH" -eq 0 ] || [ -z "$REUSE_WORKTREE" ] || die_precondition "--scratch cannot be combined with --reuse-worktree"
# --- ticket resolution: ONE implementation for every consumer (the per-ticket lock below, the
# fill list, fleet-task-ref resolve-parent and the manifest). Precedence: --fleet-task,
# AUTOPILOT_FLEET_TASK, AUTOPILOT_UPSTREAM_TASK_ID, the [fill] list claim, then the brief's
# Fleet-Task line — exactly lib/fleet-task-ref.js resolveParentTaskId plus the fill source.
# AUTOPILOT_FLEET_TASK=none means "resolved, no task" (dispatch_export_attribution) and stops
# the chain. A nonempty AUTOPILOT_FLEET_TASK that is neither `none` nor a 26-char ULID is a
# caller error: die_precondition (exit 2) instead of silently resolving empty and skipping the
# lock. An explicitly passed --fleet-task is still validated by the parser (26-char ULID).
# The function assigns FLEET_TASK_RESOLVED in the PARENT shell (called directly, never in a
# command substitution, so the fill-claim side effect on FLEET_TASK_ARG — which the ledger
# reads — survives) and prints nothing.
_ticket_resolved() {
  FLEET_TASK_RESOLVED=""
  local v="${FLEET_TASK_ARG:-}"
  [ -n "$v" ] || v="${AUTOPILOT_FLEET_TASK:-}"
  if [ -n "$v" ] && [ "$v" != none ] && ! [[ "$v" =~ ^[0-9A-HJKMNP-TV-Z]{26}$ ]]; then
    die_precondition "AUTOPILOT_FLEET_TASK must be 'none' or a 26-character ULID (got: $v)"
  fi
  if [ -z "$v" ] || [ "$v" != none ]; then
    [ -n "$v" ] || v="${AUTOPILOT_UPSTREAM_TASK_ID:-}"
  fi
  if [ -z "$v" ] || [ "$v" != none ]; then
    local _tl_fill="${FILL_FILE_ARG:-}"
    if [ -n "$_tl_fill" ] && [ -r "$_tl_fill" ] && [ -z "${FLEET_TASK_ARG:-}" ] \
        && [ -z "${AUTOPILOT_FLEET_TASK:-}" ] && [ -z "${AUTOPILOT_UPSTREAM_TASK_ID:-}" ] \
        && ! grep -Eq '^[[:space:]]*Fleet-Task:' "$PROMPT_FILE"; then
      # [fill] list (backlog digestion): no explicit task anywhere -> claim the next listed,
      # unclaimed one (mkdir <file>.claimed/<id> inside fill-block.js).
      v="$(node "$SELF_DIR/lib/fill-block.js" claim "$_tl_fill" 2>/dev/null || true)"
      [ -n "$v" ] && FLEET_TASK_ARG="$v"
    fi
    unset _tl_fill
    [ -n "$v" ] || v="$(node "$SELF_DIR/lib/fleet-task-ref.js" resolve-parent \
      ${FLEET_TASK_ARG:+--fleet-task "$FLEET_TASK_ARG"} \
      --prompt-file "$PROMPT_FILE" 2>/dev/null || true)"
  fi
  [[ "$v" =~ ^[0-9A-HJKMNP-TV-Z]{26}$ ]] || v=""
  FLEET_TASK_RESOLVED="$v"
}
_ticket_resolved
# ONE resolution for every consumer: the per-ticket lock above, the [fill] claim (inside
# _ticket_resolved), fleet-task-ref resolve-parent and the manifest attribution.
HETERO_FLEET_TASK_ID="$FLEET_TASK_RESOLVED"
# One implementation per resolved ticket across every launcher. Keep the descriptor open across
# the detached child too; flock is released when the run exits. Taken AFTER resolution so runs
# that name the same ticket through different sources (--fleet-task vs AUTOPILOT_UPSTREAM_TASK_ID
# vs a Fleet-Task brief line vs the fill list) serialize too, and BEFORE any worktree is created.
unset AUTOPILOT_TICKET_LOCK_PATH
_ticket_lock_role="${PACE_ROLE:-${AUTOPILOT_DISPATCH_ROLE:-implementer}}"
if [ -n "${FLEET_TASK_RESOLVED:-}" ] && [ "$ALLOW_PARALLEL" -eq 0 ] && [ "${FLEET_READONLY:-0}" -eq 0 ] \
    && ! dispatch_is_review_class && [[ "${_ticket_lock_role,,}" != review* ]] && [[ "${_ticket_lock_role,,}" != readback ]]; then
  # Environment-independent namespace: the lock dir is derived from the uid alone, never from
  # XDG_RUNTIME_DIR or TMPDIR — a launcher carrying a different XDG_RUNTIME_DIR or TMPDIR must
  # lock in the SAME directory, or two dispatchers of one ticket would run concurrently.
  # AUTOPILOT_TICKET_LOCK_DIR overrides it for tests only.
  _ticket_lock_dir="${AUTOPILOT_TICKET_LOCK_DIR:-/tmp/autopilot-ticket-locks-$(id -u)}"
  # The dir is created 0700 for our uid. EVERY use — a successful mkdir AND a pre-existing dir —
  # goes through _ticket_lock_dir_safe, the same validation both times: a REAL (non-symlink)
  # directory owned by the effective uid whose group/other bits carry no permission (the setgid
  # bit alone is ignored: under a setgid parent mkdir -m 700 can inherit 2700, and refusing it
  # on later dispatches while the creating one accepted it would split ticket consistency).
  # A foreign-owned entry can be replaced under a running dispatcher, and a symlink can redirect
  # the lock file elsewhere, so two dispatchers of one ticket would hold different inodes and run
  # concurrently. Anything else dies; a pre-existing entry is never chmod, rm or written beyond
  # our own lock file. stat -c is GNU; BSD stat takes -f, so owner/mode each fall back (%u, %Lp).
  _ticket_lock_dir_stat_owner() {
    local owner
    owner="$(stat -c '%u' -- "$1" 2>/dev/null)" || owner="$(stat -f '%u' -- "$1" 2>/dev/null)" || owner=x
    printf '%s' "$owner"
  }
  _ticket_lock_dir_stat_mode() {
    local mode
    mode="$(stat -c '%a' -- "$1" 2>/dev/null)" || mode="$(stat -f '%Lp' -- "$1" 2>/dev/null)" || mode=x
    printf '%s' "$mode"
  }
  _ticket_lock_dir_safe() {
    local dir="$1" owner mode
    [ ! -L "$dir" ] && [ -d "$dir" ] || return 1
    owner="$(_ticket_lock_dir_stat_owner "$dir")"
    mode="$(_ticket_lock_dir_stat_mode "$dir")"
    [ "$owner" = "$(id -u)" ] || return 1
    # Strip a leading zero, then the setgid bit (leading 2 on a 4-digit mode): group/other
    # must be 00. 0700 and 2700 pass; 750, 2750, 707 and 0070 fail.
    mode="${mode#0}"
    [ "${mode:0:1}" = 2 ] && mode="${mode:1}"
    [ "$mode" = "700" ] || return 1
    return 0
  }
  mkdir -m 700 -- "$_ticket_lock_dir" 2>/dev/null
  if ! _ticket_lock_dir_safe "$_ticket_lock_dir"; then
    die_precondition "unsafe ticket lock directory $_ticket_lock_dir: not a real 0700 directory owned by uid $(id -u)"
  fi
  _ticket_lock_path="${_ticket_lock_dir}/autopilot-ticket-${FLEET_TASK_RESOLVED}.lock"
  # Serialize lock acquisition and PID publication so a contender never reads
  # the previous owner's PID in the acquisition-to-write interval.
  exec {_ticket_meta_fd}<>"${_ticket_lock_path}.meta" || die_precondition "cannot open ticket lock metadata"
  # An assignment inside an `if !` condition is temporary and never reaches the taken branch
  # (bash probes on 5.3.9), so capture via `|| rc=$?` instead — safe here because this script
  # runs `set -uo pipefail` WITHOUT -e, so a nonzero rc does not abort the shell.
  _tl_meta_rc=0
  flock -x "$_ticket_meta_fd" || _tl_meta_rc=$?
  if [ "$_tl_meta_rc" -ne 0 ]; then
    die_precondition "cannot lock ticket metadata (flock exit ${_tl_meta_rc})"
  fi
  exec {_ticket_lock_fd}<>"$_ticket_lock_path" || die_precondition "cannot open ticket lock"
  # util-linux flock: EXACTLY exit 1 is a lock conflict (lane_busy, exit 0). Every other
  # nonzero exit is an acquisition failure (bad descriptor, ...) and must FAIL the dispatch
  # (die_precondition, exit 2), never masquerade as a busy lane.
  _tl_lock_rc=0
  flock -n "$_ticket_lock_fd" || _tl_lock_rc=$?
  if [ "$_tl_lock_rc" -ne 0 ]; then
    if [ "$_tl_lock_rc" -eq 1 ]; then
      _ticket_holder="$(cat "$_ticket_lock_path" 2>/dev/null || true)"
      [[ "$_ticket_holder" =~ ^[0-9]+$ ]] || _ticket_holder=null
      flock -u "$_ticket_meta_fd"
      exec {_ticket_meta_fd}>&-
      # Early refusal with a resolved id (review r1 item E): hand the relay the ticket ONCE,
      # detached, AFTER both of this process's lock fds are closed — the contender's flock -n
      # probe from the relay MUST succeed, so no held fd may survive into the spawn.
      fleet_relay_step || true
      printf '{"status":"lane_busy","task":"%s","holder_pid":%s}\n' "$FLEET_TASK_RESOLVED" "$_ticket_holder"
      exit 0
    fi
    die_precondition "cannot acquire ticket lock (flock exit ${_tl_lock_rc})"
  fi
  printf '%s\n' "$$" > "$_ticket_lock_path"
  flock -u "$_ticket_meta_fd"
  exec {_ticket_meta_fd}>&-
  export AUTOPILOT_TICKET_LOCK_PATH="$_ticket_lock_path"
  # Ownership record for the release helper (_ticket_lock_owned) and the hook's
  # same-round identity: the fd THIS process opened, plus the pid that acquired it.
  # Both are set only on the branch that actually holds the lock, so an empty pair
  # means "never ours" (the lane_busy refusal above exits before reaching here).
  _ticket_lock_owner_pid="$$"
fi
# ---- digest:<ticket> fleet lock: the refill-sweep half of the per-ticket lock above --------------
# The local flock serializes the dispatchers of THIS host; refill-sweep (any seat, any clone)
# only sees the fleet's ACTIVE digest:<id> locks. Take the same name dispatch-refill.sh claims
# (per-ticket, TTL 6000 s) for this lane's whole lifetime, so a sweep round counts the ticket
# as running and never re-dispatches it:
#   - the SAME gate as the per-ticket lock: a resolved ticket, no --allow-parallel, a
#     writable fleet, an implementer-class run;
#   - refill's own children skip (AUTOPILOT_REFILL_CHILD=1): their wrapper holds the name for
#     the whole ticket-run and releases it when the run ends (see _digest_lock_release);
#   - held by someone else: REFUSE the start — lane_busy, exit 0, the holder printed — the
#     same verdict the local lock above uses for the same race, now across hosts;
#   - a fleet that cannot answer (missing binary, hub unreachable, CLI error): one warning
#     line, continue WITHOUT the lock — the same degrade the bench-window wait uses. A sweep
#     whose lock census is unreadable fails closed (exit 3), so a broken hub cannot refill.
# The verdict on a non-acquired answer comes from the lock LIST, never from the acquire line
# alone: a hung acquire killed by the timeout must not be read as "held", and a held refusal
# names its holder (dispatch-refill's lock_acquire makes the same held-vs-broken split).
# Re-acquiring a name the SAME member already holds answers `acquired:` (hub-verified), so a
# re-exec of this script (bench window, cloud fallback, busy redispatch) refreshes instead of
# refusing itself, and cleanup releases once, on the final process's exit.
if [ -n "${FLEET_TASK_RESOLVED:-}" ] && [ "$ALLOW_PARALLEL" -eq 0 ] && [ "${FLEET_READONLY:-0}" -eq 0 ] \
    && [ "${AUTOPILOT_REFILL_CHILD:-0}" != "1" ] \
    && ! dispatch_is_review_class && [[ "${_ticket_lock_role,,}" != review* ]] && [[ "${_ticket_lock_role,,}" != readback ]]; then
  _digest_fleet="${AUTOPILOT_FLEET_BIN:-${FLEET_BIN:-fleet}}"
  if [ ! -x "$_digest_fleet" ] && ! command -v "$_digest_fleet" >/dev/null 2>&1; then
    echo "digest-lock: fleet binary unavailable; continuing without the digest lock" >&2
  else
    # 86400 s TTL: a backstop for a killed process (the release in cleanup is the norm). It
    # must outlive the longest lane (the local hard timeout defaults to 4 h), and it bounds
    # how long a leaked name blocks a refill.
    _digest_out="$(timeout 20 "$_digest_fleet" lock acquire "digest:${FLEET_TASK_RESOLVED}" --ttl 86400 2>/dev/null)"
    case "$_digest_out" in
      "acquired:"*)
        DIGEST_LOCK_NAME="digest:${FLEET_TASK_RESOLVED}"
        DIGEST_LOCK_HOLDER="${_digest_out#*holder=}"
        [ "$DIGEST_LOCK_HOLDER" != "$_digest_out" ] || DIGEST_LOCK_HOLDER=""
        DIGEST_LOCK_HOLDER="${DIGEST_LOCK_HOLDER%% *}"
        # Early signals must exit through the existing EXIT cleanup, before abort_dispatch exists.
        # AFTER_RUN_SIGNALLED marks the interrupt so the lane hook writes unknown, never calls.
        trap 'AFTER_RUN_SIGNALLED=1; exit 130' INT
        trap 'AFTER_RUN_SIGNALLED=1; exit 143' TERM
        trap 'AFTER_RUN_SIGNALLED=1; exit 129' HUP
        ;;
      *)
        _digest_holder_rc=0
        _digest_holder="$(printf '%s\n' "$(timeout 20 "$_digest_fleet" lock list --json 2>/dev/null)" | node -e '
  const s = require("fs").readFileSync(0, "utf8");
  const want = "digest:" + process.argv[1];
  let held = null;
  for (const line of s.split(/\n/)) {
    if (!line.trim()) continue;
    let o; try { o = JSON.parse(line); } catch { continue; }
    if (o && o.name === want && (!o.state || o.state === "ACTIVE")) held = o;
  }
  if (!held) { try { const v = JSON.parse(s); for (const o of Array.isArray(v) ? v : [v]) { if (o && o.name === want && (!o.state || o.state === "ACTIVE")) held = o; } } catch {} }
  if (!held) process.exit(1);
  const one = (x) => String(x == null ? "?" : x).replace(/["\\]/g, "").replace(/[^\x21-\x7e]/g, "?").slice(0, 120);
  process.stdout.write(one(held.holder));
' "$FLEET_TASK_RESOLVED" 2>/dev/null)" || _digest_holder_rc=$?
        if [ "$_digest_holder_rc" -eq 0 ] && [ -n "$_digest_holder" ]; then
          echo "digest-lock: digest:${FLEET_TASK_RESOLVED} held by ${_digest_holder}; the ticket is already being dispatched — refusing to start" >&2
          # Early refusal with a resolved id (review r1 item E): hand the relay the ticket ONCE.
          # NO inline call here (review r2 fix): the parent STILL HOLDS the ticket flock on
          # _ticket_lock_fd and the EXIT trap has not run yet, so a child closing its own copy
          # of the fd cannot release the parent's lock — and the one inline call would set
          # FLEET_RELAY_DONE, making cleanup skip the relay after it closes the fds for real.
          # cleanup() below calls fleet_relay_step after _digest_lock_release and after the
          # ticket fds close: the relay's flock -n probe then sees the lock free.
          printf '{"status":"lane_busy","task":"%s","digest_holder":"%s"}\n' "$FLEET_TASK_RESOLVED" "$_digest_holder"
          exit 0
        fi
        echo "digest-lock: fleet lock answer unusable; continuing without the digest lock" >&2
        ;;
    esac
  fi
fi
_HETERO_AEE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"
# shellcheck source=lib/agent-event-emit.sh
[ -r "$_HETERO_AEE_DIR/lib/agent-event-emit.sh" ] && . "$_HETERO_AEE_DIR/lib/agent-event-emit.sh" && {
  agent_event_emit_init "implementer" "${RUNNER:-claude}" "" "$HETERO_FLEET_TASK_ID"
  agent_event_emit_accepted
  agent_event_emit_register_exit_trap
} || true

DISPATCH_LANE_JSON=null # read from the original brief before it is repacked; crosses the detach boundary via declare -p
declare -F dispatch_lane_json >/dev/null 2>&1 && DISPATCH_LANE_JSON="$(dispatch_lane_json "$PROMPT_FILE")"
DISPATCH_BRIEF_HEADER_JSON=null # same: parsed from the original brief, before PROMPT_FILE is repacked
declare -F dispatch_brief_header_json >/dev/null 2>&1 && DISPATCH_BRIEF_HEADER_JSON="$(dispatch_brief_header_json "$PROMPT_FILE")"
DISPATCH_SIZE_VALUE=""
if [ "${SIZE_ARG_SUPPLIED:-0}" -eq 1 ]; then
  case "${SIZE_ARG:-}" in XS|S|M|L|XL) DISPATCH_SIZE_VALUE="$SIZE_ARG" ;; esac
elif declare -F dispatch_size_value >/dev/null 2>&1; then
  DISPATCH_SIZE_VALUE="$(dispatch_size_value "$PROMPT_FILE" "${DISPATCH_BRIEF_HEADER_JSON:-}")"
fi
declare -F dispatch_export_attribution >/dev/null 2>&1 && dispatch_export_attribution "$PROMPT_FILE" # the child (its cost-tracker rows) inherits lane + fleet task
[ -z "${HETERO_FLEET_TASK_ID:-}" ] || export AUTOPILOT_FLEET_TASK="$HETERO_FLEET_TASK_ID"
# Cloud fallback through pace-select (fleet task 01M806DD / 01M7QARG): the local fallback
# reasons (local_ctx_over, no free slot / shed-local, cn_gate_barred) must not hardcode codex
# any more — pace-select picks the cloud seat the pace ranking wants to spend, and only a
# pace failure or empty result falls back to codex. Sets RUNNER/MODEL/ENDPOINT and
# PACE_CHOICE_JSON (manifest pace_choice), keeps the caller's LOCAL_FALLBACK_JSON reason, and
# raises LOCAL_CTX_CODEX_FALLBACK so the default pace block below does not run a second time.
pace_cloud_fallback() {
  if [ "${ALLOW_CLOUD_FALLBACK:-0}" != "1" ]; then
    printf 'engine_unavailable: %s/%s reason pace_cloud_fallback\n' "${RUNNER:-auto}" "${MODEL:-}"
    printf '%s\n' "${LOCAL_FALLBACK_JSON:-pace_cloud_fallback}"
    exit 1
  fi
  local _req_runner="${RUNNER:-auto}" _req_model="${MODEL:-}"
  _pcf_args=(--dispatch --role "${PACE_ROLE:-implementer}")
  [ -z "${PROMPT_FILE:-}" ] || _pcf_args+=(--prompt-file "$PROMPT_FILE")
  local _pcf _pcf_ep
  if _pcf="$(node "$SELF_DIR/pace-select.js" "${_pcf_args[@]}")" && [ -n "$_pcf" ]; then
    { IFS= read -r RUNNER; IFS= read -r MODEL; IFS= read -r _pcf_ep; IFS= read -r ENGINE_CHOICE_JSON; IFS= read -r PACE_CHOICE_JSON; } <<< "$_pcf"
    ENDPOINT="$_pcf_ep"
    MODEL_IS_DEFAULT=0
    LOCAL_CTX_CODEX_FALLBACK=1
    LOCAL_PROGRESS_DEFAULTS=0   # off the local seat: the standard watchdog defaults return
    if [ "$MODEL_SUPPLIED" -eq 0 ] && printf '%s' "$MODEL" | grep -qiE 'carbon|argon|astra|fable|opus'; then
      RUNNER="codex"; MODEL=""; ENDPOINT=""; PACE_CHOICE_JSON=""; ENGINE_CHOICE_JSON=""
      printf 'actual_engine: codex/ (requested %s/%s; reason pace_cloud_fallback)\n' "$_req_runner" "$_req_model"
      return 1
    fi
    printf 'actual_engine: %s/%s (requested %s/%s; reason pace_cloud_fallback)\n' "$RUNNER" "$MODEL" "$_req_runner" "$_req_model"
    return 0
  fi
  RUNNER="codex"; MODEL=""; ENDPOINT=""; PACE_CHOICE_JSON=""; ENGINE_CHOICE_JSON=""
  LOCAL_CTX_CODEX_FALLBACK=1
  LOCAL_PROGRESS_DEFAULTS=0   # off the local seat: the standard watchdog defaults return
  printf 'actual_engine: codex/ (requested %s/%s; reason pace_cloud_fallback)\n' "$_req_runner" "$_req_model"
  return 1
}
# Operator 12-09 fallback (Fleet-Task 01M99NQP8Z2JJ1959P3G58A98J): the implementer default seat
# is local (Qwen4, then 27b). When the local slot probe at selection time reports the slots full
# (no_free_slot) or the local engine unavailable (draining / endpoint not ready), switch once to
# the cloud minimax seat — cc-shim + endpoint minimax + MiniMax-M3, the shed-route's existing
# minimax configuration, never kimi. The switch is recorded in the result JSON (fell_back with
# trigger and reason) and on stdout (actual_engine line); never silent. A seat that fails the
# shed-route-style pre-checks (resolve-endpoint, CN gate, data class) is not switched to and the
# refusal is printed; the normal pace fall-through continues. Off:
# AUTOPILOT_LOCAL_BUSY_MINIMAX_FALLBACK=0.
local_busy_minimax_fallback() { # $1 slot reason, $2 slot detail
  [ "${AUTOPILOT_LOCAL_BUSY_MINIMAX_FALLBACK:-1}" != "0" ] || return 1
  case "${1:-}" in no_free_slot|draining) ;; *) return 1 ;; esac
  local _reason="$1" _detail="${2:-}"
  local _fb_runner="cc-shim" _fb_model="MiniMax-M3" _fb_endpoint="minimax"
  # Pre-checks mirror the shed route's minimax branch: never switch to a seat a later
  # gate would refuse; the refusal is printed, never silent.
  if ! bash "$SELF_DIR/resolve-endpoint.sh" "$_fb_endpoint" >/dev/null 2>&1; then
    printf 'local-busy-minimax-fallback: skipped: resolve-endpoint %s failed\n' "$_fb_endpoint" >&2
    return 1
  fi
  local _fb_gate_msg="" _fb_dc_msg=""
  if ! _fb_gate_msg="$(node "$SELF_DIR/lib/cn-model-dispatch-gate.js" check --runner "$_fb_runner" --model "$_fb_model" --endpoint "$_fb_endpoint" --cwd "$(pwd)" ${SOURCE_REPO:+--source-repo "$SOURCE_REPO"} --prompt-file "$PROMPT_FILE" 2>&1 >/dev/null)"; then
    printf 'local-busy-minimax-fallback: skipped: cn gate refused (%s)\n' "${_fb_gate_msg:-rc_nonzero}" >&2
    return 1
  fi
  if ! _fb_dc_msg="$(node "$SELF_DIR/lib/data-class-policy.js" check-lane --prompt-file "$PROMPT_FILE" --repo-dir "${SOURCE_REPO:-${REPO_ROOT:-$PWD}}" --engine "$_fb_model" --endpoint "$_fb_endpoint" 2>&1 >/dev/null)"; then
    printf 'local-busy-minimax-fallback: skipped: data class refused (%s)\n' "${_fb_dc_msg:-rc_nonzero}" >&2
    return 1
  fi
  # Build the record before the switch: a switch that cannot be recorded is a silent switch.
  local _fb_from_model _fb_from_endpoint _fb_trigger _fb_to_rung
  _fb_from_model="$(node -e 'try{const o=JSON.parse(process.argv[1]);process.stdout.write(String(o.family||"qwen"))}catch{process.stdout.write("qwen")}' "${LOCAL_FALLBACK_JSON:-null}")"
  _fb_from_endpoint="$(node -e 'try{const o=JSON.parse(process.argv[1]);process.stdout.write(String(o.endpoint||"qwen_local"))}catch{process.stdout.write("qwen_local")}' "${LOCAL_FALLBACK_JSON:-null}")"
  _fb_trigger="engine_unavailable"
  case "$_detail" in *all_full*) _fb_trigger="local_slots_full" ;; esac
  _fb_to_rung="${_fb_runner}/${_fb_model}#${_fb_endpoint}"
  # node -e: argv[1] is the first argument (there is no script-path slot).
  FELL_BACK_JSON="$(node -e '
const fromModel = process.argv[1] || "qwen";
const fromEndpoint = process.argv[2] || "qwen_local";
const reason = process.argv[3] || "no_free_slot";
const detail = process.argv[4] || "";
const trigger = process.argv[5] === "local_slots_full" ? "local_slots_full" : "engine_unavailable";
const toRung = process.argv[6];
process.stdout.write(JSON.stringify({
  from_runner: "local",
  from_model: fromModel,
  from_endpoint: fromEndpoint,
  error_class: reason,
  to_rung: toRung,
  trigger: trigger,
  detail: detail,
  fallback: {
    from: "local@" + fromModel + "#" + fromEndpoint,
    to: toRung,
    reason: reason,
  },
  probe: null,
}));
' "$_fb_from_model" "$_fb_from_endpoint" "$_reason" "$_detail" "$_fb_trigger" "$_fb_to_rung")" || FELL_BACK_JSON=""
  if [ -z "$FELL_BACK_JSON" ] || ! node -e 'JSON.parse(process.argv[1])' "$FELL_BACK_JSON" 2>/dev/null; then
    printf 'local-busy-minimax-fallback: skipped: the fallback record could not be built\n' >&2
    FELL_BACK_JSON=""
    return 1
  fi
  RUNNER="$_fb_runner"; ENDPOINT="$_fb_endpoint"; MODEL="$_fb_model"; MODEL_IS_DEFAULT=0
  MINIMAX_BUSY_FALLBACK=1
  LOCAL_PROGRESS_DEFAULTS=0   # off the local seat: the standard watchdog defaults return
  printf 'actual_engine: %s/%s (requested local/%s; reason %s)\n' "$_fb_runner" "$_fb_model" "$_fb_from_model" "$_reason"
  return 0
}
# An unpinned implementer uses an available local qwen or GLM seat when its endpoint
# is ready, a gateway lease is granted, the estimated prompt context fits, and the CN
# gate allows that seat (operator via PM 01M7XHF4). Otherwise the unpinned path
# falls through to pace-select (its ranked seat, not a fixed engine) and records local_fallback. A pin already chose
# a seat when --pace-role or a pace file returned one, a strict contract is on,
# or AUTOPILOT_QUALIFICATION_OVERRIDE is set. Explicit --runner never falls back.
LOCAL_FALLBACK_JSON="${AUTOPILOT_LOCAL_FALLBACK_PRESET:-null}"
LOCAL_SLOTS_JSON=null
MINIMAX_BUSY_FALLBACK=""
SHED_ROUTE_JSON=null
SHED_ROUTE_MANIFEST_JSON=null
SHED_ROUTE_TARGET=""
IMPLICIT_LOCAL_DEFAULT=0
_impl_role="${PACE_ROLE:-${AUTOPILOT_DISPATCH_ROLE:-implementer}}"
if [ "$RUNNER_SUPPLIED" -eq 0 ] && [ "$MODEL_SUPPLIED" -eq 0 ] && [ "$ENDPOINT_SUPPLIED" -eq 0 ] && [ "$RUNNER" = "auto" ] && [ "$STRICT_CONTRACT" -eq 0 ] \
   && [ -z "${ENGINE_CHOICE_JSON:-}" ] && [ -z "${AUTOPILOT_QUALIFICATION_OVERRIDE:-}" ] \
   && [ "$_impl_role" = "implementer" ] && [ -z "${AUTOPILOT_LOCAL_FALLBACK_PRESET:-}" ]; then
  if [ "${AUTOPILOT_SHED_ROUTE:-1}" != "0" ]; then
    _shed_skips=()
    _shed_iterations=0
    _shed_iteration_limit=5
    while :; do
      _shed_iterations=$((_shed_iterations + 1))
      if [ "$_shed_iterations" -gt "$_shed_iteration_limit" ]; then
        printf '%s\n' 'dispatch-hetero: warn: shed route pre-check exceeded target limit; falling back to normal routing' >&2
        SHED_ROUTE_JSON='{"shed":false,"reason":"iteration_limit"}'
        SHED_ROUTE_TARGET=""
        break
      fi
      _shed_args=(--prompt-file "$PROMPT_FILE")
      for _shed_skip in "${_shed_skips[@]}"; do _shed_args+=(--skip-target "$_shed_skip"); done
      SHED_ROUTE_JSON="$(node "$SELF_DIR/lib/shed-route.js" "${_shed_args[@]}" 2>/dev/null || printf '{"shed":false,"reason":"no_file"}')"
      SHED_ROUTE_TARGET="$(node -e 'try { const x=JSON.parse(process.argv[1]); process.stdout.write(x.shed ? String(x.target || "") : ""); } catch (_) {}' "$SHED_ROUTE_JSON")"
      [ -n "$SHED_ROUTE_TARGET" ] || break
      case "$SHED_ROUTE_TARGET" in
        minimax) _shed_runner=cc-shim; _shed_model=MiniMax-M3; _shed_endpoint=minimax ;;
        kimi)
          _shed_runner=kimi
          _shed_model="${MODEL:-$(node -e 'process.stdout.write(require(process.argv[1]).brokerConfig("kimi").defaultModel)' "$SELF_DIR/lib/cursor-broker-client.js")}"; [ "$MODEL_IS_DEFAULT" -eq 1 ] || _shed_model="$MODEL"
          _shed_endpoint="${ENDPOINT:-kimi}" ;;
        codex)
          _shed_runner=codex; _shed_model="${MODEL:-gpt-6.1-terra}"; [ "$MODEL_IS_DEFAULT" -eq 1 ] || _shed_model="$MODEL"
          _shed_endpoint="${ENDPOINT:-codex}" ;;
        local)
          _shed_runner=cc-shim
          # The qualified routing-table implementer model and its endpoint: the gateway knows that
          # id, a bare family name is not a model it serves.
          _shed_model="$(routing_default_model)"; [ -n "$_shed_model" ] || _shed_model=qwen
          _shed_endpoint="$(routing_default_endpoint)"; [ -n "$_shed_endpoint" ] || _shed_endpoint=qwen_local ;;
      esac
      _shed_reason=""
      if [ "$SHED_ROUTE_TARGET" = "minimax" ] && ! bash "$SELF_DIR/resolve-endpoint.sh" minimax >/dev/null 2>&1; then
        _shed_reason="resolve_endpoint_failed"
      else
        _shed_gate_msg="$(node "$SELF_DIR/lib/cn-model-dispatch-gate.js" check --runner "$_shed_runner" --model "$_shed_model" --endpoint "$_shed_endpoint" --cwd "$(pwd)" ${SOURCE_REPO:+--source-repo "$SOURCE_REPO"} --prompt-file "$PROMPT_FILE" 2>&1 >/dev/null)" && _shed_gate_rc=0 || _shed_gate_rc=$?
        if [ "$_shed_gate_rc" -ne 0 ]; then _shed_reason="${_shed_gate_msg:-cn_model_dispatch_gate_rc_${_shed_gate_rc}}"; fi
        if [ -z "$_shed_reason" ]; then
          _shed_dc_msg="$(node "$SELF_DIR/lib/data-class-policy.js" check-lane --prompt-file "$PROMPT_FILE" --repo-dir "${SOURCE_REPO:-${REPO_ROOT:-$PWD}}" --engine "${_shed_model:-$_shed_runner}" --endpoint "$_shed_endpoint" 2>&1 >/dev/null)" && _shed_dc_rc=0 || _shed_dc_rc=$?
          if [ "$_shed_dc_rc" -ne 0 ]; then _shed_reason="${_shed_dc_msg:-data_class_rc_${_shed_dc_rc}}"; fi
        fi
      fi
      if [ -z "$_shed_reason" ]; then
        SHED_ROUTE_MANIFEST_JSON="$SHED_ROUTE_JSON"
        break
      fi
      _shed_skip_target="$SHED_ROUTE_TARGET"
      [ "$SHED_ROUTE_TARGET" != "local" ] || _shed_skip_target=local-27b
      _shed_skips+=("$_shed_skip_target=$_shed_reason")
    done
    if [ -z "$SHED_ROUTE_TARGET" ] && [[ "$SHED_ROUTE_JSON" == *'"reason":"no_eligible_target"'* ]]; then
      printf '%s\n' 'dispatch-hetero: warn: shed route skipped: no_eligible_target' >&2
    fi
    SHED_ROUTE_TARGET="$(node -e 'try { const x=JSON.parse(process.argv[1]); process.stdout.write(x.shed ? String(x.target || "") : ""); } catch (_) {}' "$SHED_ROUTE_JSON")"
    case "$SHED_ROUTE_TARGET" in
      minimax|kimi|codex)
        if [ "${ALLOW_CLOUD_FALLBACK:-0}" != "1" ]; then
          printf 'engine_unavailable: %s/%s reason shed_%s\n' "${RUNNER:-auto}" "${MODEL:-}" "$SHED_ROUTE_TARGET"
          printf '%s\n' "$SHED_ROUTE_JSON"
          exit 1
        fi
        ;;
    esac
    case "$SHED_ROUTE_TARGET" in
      minimax) RUNNER="cc-shim"; ENDPOINT="minimax"; MODEL="MiniMax-M3"; MODEL_IS_DEFAULT=0 ;;
      kimi) RUNNER="kimi" ;;
      codex) RUNNER="codex" ;;
    esac
    case "$SHED_ROUTE_TARGET" in
      minimax|kimi|codex)
        printf 'actual_engine: %s/%s (requested auto/auto; reason shed_%s)\n' "$RUNNER" "${MODEL:-}" "$SHED_ROUTE_TARGET"
        ;;
    esac
  fi
  unset _shed_args _shed_skips _shed_skip _shed_skip_target _shed_runner _shed_model _shed_endpoint _shed_reason _shed_gate_msg _shed_gate_rc _shed_iterations _shed_iteration_limit
  if [ "$RUNNER" != "auto" ]; then
    : # shed selected a cloud target; the local slot probe is not applicable
  else
  LOCAL_SLOT_FLEET_TASK_RAW="$(awk '/^[[:space:]]*Fleet-Task:/ { sub(/^[[:space:]]*Fleet-Task:[[:space:]]*/, ""); sub(/[[:space:]]*$/, ""); print; exit }' "$PROMPT_FILE")"
  export LOCAL_SLOT_FLEET_TASK_RAW
  _slot_line="$(node "$SELF_DIR/lib/local-impl-slot.js" --prompt-file "$PROMPT_FILE" --cwd "$(pwd)")"
  _slot_parsed="$(node -e 'let o; try{o=JSON.parse(process.argv[1]);}catch{o={choose:false,reason:"no_free_slot",detail:"lease_query_failed:malformed"};} const fb={reason:o.reason||"no_free_slot"}; if(o.reason==="local_ctx_over") Object.assign(fb,{est_tokens:o.est_tokens,limit:o.limit}); else fb.detail=String(o.detail||""); if(o.family==="glm"||o.local_fallback_from) Object.assign(fb,{family:o.family||"glm",endpoint:o.endpoint||"glm_local",local_fallback_from:o.local_fallback_from||null}); console.log(o.choose?"choose":"fallback"); console.log(JSON.stringify(o.local_lease||null)); console.log(JSON.stringify(o.local_slots||null)); console.log(o.lease_url||""); console.log(o.lease_token_env||""); console.log(JSON.stringify(fb));' "$_slot_line")"
  _slot_kind="$(printf '%s\n' "$_slot_parsed" | sed -n '1p')"
  if [ "$_slot_kind" = "choose" ]; then
    _lease_json="$(printf '%s\n' "$_slot_parsed" | sed -n '2p')"
    LOCAL_LEASE_ID="$(node -e 'const o=JSON.parse(process.argv[1]); process.stdout.write(o.id||"")' "$_lease_json")"
    LOCAL_LEASE_STATUS="$(node -e 'const o=JSON.parse(process.argv[1]); process.stdout.write(String(o.status))' "$_lease_json")"
    if [ -n "$LOCAL_LEASE_ID" ]; then
      LOCAL_LEASE_GRANTED=1
    else
      LOCAL_HEALTH_LEASE_JSON="$_lease_json"
    fi
    LOCAL_LEASE_URL="$(printf '%s\n' "$_slot_parsed" | sed -n '4p')"
    LOCAL_LEASE_TOKEN_ENV="$(printf '%s\n' "$_slot_parsed" | sed -n '5p')"
    if [ "$EFFORT_EXPLICIT" -eq 1 ] && { [ "$EFFORT" = "high" ] || [ "$EFFORT" = "max" ]; }; then
      release_local_lease || true
      die_precondition "--runner local supports --effort low|medium|xhigh (got: $EFFORT)"
    fi
    _slot_choice="$(printf '%s\n' "$_slot_parsed" | sed -n '6p')"
    _slot_family="$(node -e 'const o=JSON.parse(process.argv[1]); process.stdout.write(o.family||"qwen")' "$_slot_choice")"
    ENDPOINT="$(node -e 'const o=JSON.parse(process.argv[1]); process.stdout.write(o.endpoint||"qwen_local")' "$_slot_choice")"
    LOCAL_SLOTS_JSON="$(printf '%s\n' "$_slot_parsed" | sed -n '3p')"
    LOCAL_LEASE_HEARTBEAT_FILE="${TMPDIR:-/tmp}/autopilot-local-lease-heartbeats-$$"
    : > "$LOCAL_LEASE_HEARTBEAT_FILE"
    _gate_msg="$(node "$SELF_DIR/lib/cn-model-dispatch-gate.js" check --runner cc-shim --model "$_slot_family" --endpoint "$ENDPOINT" --cwd "$(pwd)" ${SOURCE_REPO:+--source-repo "$SOURCE_REPO"} --prompt-file "$PROMPT_FILE" 2>&1 >/dev/null)" && _gate_rc=0 || _gate_rc=$?
    if [ "$_gate_rc" -eq 0 ]; then
      LOCAL_LEASE_HEARTBEAT_SLEEP_FILE="${TMPDIR:-/tmp}/autopilot-local-lease-heartbeat-sleep-$$"
      if [ "$LOCAL_LEASE_GRANTED" -eq 1 ]; then
        local_lease_heartbeat_loop >/dev/null 2>&1 & LOCAL_LEASE_HEARTBEAT_PID=$!
      fi
      RUNNER="local"
      # The id this run carries to the gateway: the slot's served id when the probe named one
      # (health mode), else the routing table's qualified implementer model (never the bare
      # family name, which the gateway does not serve). The endpoint switch for the table model
      # happens below, in the runner-local default block; the family name stays the family name.
      _slot_model="$(node -e 'try { const o=JSON.parse(process.argv[1]); process.stdout.write(typeof o.model === "string" ? o.model : ""); } catch (_) {}' "$_slot_line")"
      if [ -n "$_slot_model" ]; then
        MODEL="$_slot_model"
      else
        MODEL="$(local_default_model "" "$_slot_family")"
      fi
      if [ "$EFFORT_EXPLICIT" -eq 0 ]; then CLAUDE_EFFORT_ARG="medium"; fi
      ENDPOINT_SUPPLIED=1
      IMPLICIT_LOCAL_DEFAULT=1
      export IMPLICIT_LOCAL_DEFAULT
      LOCAL_FALLBACK_JSON="$(node -e 'const o=JSON.parse(process.argv[1]); process.stdout.write(JSON.stringify(o.local_fallback_from||null))' "$_slot_choice")"
    else
      # A CN-gate refusal of an implicit local seat releases its lease before cloud fallback.
      release_local_lease || true
      _gate_detail="${_gate_msg%%[[:space:]]*}"
      _gate_detail="${_gate_detail:-cn_model_dispatch_barred}"
      pace_cloud_fallback || true
      LOCAL_CTX_CODEX_FALLBACK=1
      LOCAL_FALLBACK_JSON="$(node -e 'process.stdout.write(JSON.stringify({reason:"cn_gate_barred",detail:process.argv[1],family:process.argv[2]}))' "$_gate_detail" "$_slot_family")"
      printf 'local-slot: cn_gate_barred family=%s -> %s\n' "$_slot_family" "$RUNNER" >&2
      unset _gate_detail
    fi
  else
    _lease_json="$(printf '%s\n' "$_slot_parsed" | sed -n '2p')"
    LOCAL_LEASE_STATUS="$(node -e 'try{const o=JSON.parse(process.argv[1]);process.stdout.write(o&&o.status!==null?String(o.status):"null")}catch{}' "$_lease_json")"
    LOCAL_LEASE_DETAIL="$(node -e 'try{const o=JSON.parse(process.argv[1]);process.stdout.write(o&&o.detail||"")}catch{}' "$_lease_json")"
    LOCAL_FALLBACK_JSON="$(printf '%s\n' "$_slot_parsed" | sed -n '6p')"
    LOCAL_SLOTS_JSON=null
    _slot_fb_reason="$(node -e 'try{process.stdout.write(JSON.parse(process.argv[1]).reason||"")}catch{}' "$LOCAL_FALLBACK_JSON")"
    _slot_fb_detail="$(node -e 'try{process.stdout.write(String(JSON.parse(process.argv[1]).detail||""))}catch{}' "$LOCAL_FALLBACK_JSON")"
    if local_busy_minimax_fallback "$_slot_fb_reason" "$_slot_fb_detail"; then
      : # switched in-process to the cloud minimax seat; the result carries fell_back
    else
      LOCAL_PROGRESS_DEFAULTS=0   # the run leaves the local seat (or was never there): standard watchdog defaults
      if [ "$SHED_ROUTE_TARGET" = "local" ]; then pace_cloud_fallback || true; fi
      if [ "$_slot_fb_reason" = "context_too_large" ] && [ "${ALLOW_CLOUD_FALLBACK:-0}" != "1" ]; then
        # The oversized-context refusal is an engine_unavailable death like every other
        # fallback: without the opt-in flag the run stops here with the stated reason,
        # it never silently dispatches a cloud seat (suite case g-deny).
        printf 'engine_unavailable: %s/%s reason pace_cloud_fallback\n' "${RUNNER:-auto}" "${MODEL:-}"
        printf '%s\n' "${LOCAL_FALLBACK_JSON:-pace_cloud_fallback}"
        exit 1
      fi
      if [ "$_slot_fb_reason" = "local_ctx_over" ]; then
        if [ "$RUNNER" = "auto" ]; then pace_cloud_fallback || true; fi
        printf 'local-slot: local_ctx_over est_tokens=%s limit=%s -> %s\n' \
          "$(node -e 'const o=JSON.parse(process.argv[1]);process.stdout.write(String(o.est_tokens))' "$LOCAL_FALLBACK_JSON")" \
          "$(node -e 'const o=JSON.parse(process.argv[1]);process.stdout.write(String(o.limit))' "$LOCAL_FALLBACK_JSON")" \
          "$RUNNER" >&2
        LOCAL_CTX_CODEX_FALLBACK=1
      fi
    fi
    unset _slot_fb_reason _slot_fb_detail
  fi
  unset LOCAL_SLOT_FLEET_TASK_RAW
  unset _slot_line _slot_parsed _slot_kind _lease_json _gate_msg _gate_rc
  fi
fi
unset _impl_role

if [ "$RUNNER_SUPPLIED" -eq 0 ] && [ "$MODEL_SUPPLIED" -eq 0 ] && [ "$ENDPOINT_SUPPLIED" -eq 0 ] \
   && [ "${IMPLICIT_LOCAL_DEFAULT:-0}" != "1" ] && [ -z "${SHED_ROUTE_TARGET:-}" ] \
   && [ "${LOCAL_CTX_CODEX_FALLBACK:-0}" != "1" ] && [ -z "${MINIMAX_BUSY_FALLBACK:-}" ]; then
# Pace is the default only for an unpinned seat. Strict contracts carry their own tuple.
_ps_args=(--dispatch --role "${PACE_ROLE:-implementer}")
[ -z "${PROMPT_FILE:-}" ] || _ps_args+=(--prompt-file "$PROMPT_FILE")
if [ -n "${RUNNER:-}" ] && [ "$RUNNER" != "auto" ] && { [ "$RUNNER_SUPPLIED" -eq 1 ] || [ "$STRICT_CONTRACT" -eq 1 ]; }; then
  _ps_args+=(--named-runner "$RUNNER")
fi
if [ -n "${MODEL:-}" ] && { [ "$MODEL_SUPPLIED" -eq 1 ] || [ "$STRICT_CONTRACT" -eq 1 ]; }; then
  _ps_args+=(--named-model "$MODEL")
fi
[ -z "${ENDPOINT:-}" ] || _ps_args+=(--named-endpoint "$ENDPOINT")
_ps_parsed="$(node "$SELF_DIR/pace-select.js" "${_ps_args[@]}")" || die_precondition "pace selection refused"
if [ -n "$_ps_parsed" ]; then
  _ps_ep=""
  { IFS= read -r RUNNER; IFS= read -r MODEL; IFS= read -r _ps_ep; IFS= read -r ENGINE_CHOICE_JSON; IFS= read -r PACE_CHOICE_JSON; } <<< "$_ps_parsed"
  [ -n "${ENDPOINT:-}" ] || ENDPOINT="$_ps_ep"
  MODEL_IS_DEFAULT=0
  if [ "$MODEL_SUPPLIED" -eq 0 ] && printf '%s' "$MODEL" | grep -qiE 'carbon|argon|astra|fable|opus'; then
    die_precondition "unpinned dispatch never uses an expensive model ($MODEL); pass --model to choose one"
  fi
  if [ "$EFFORT_EXPLICIT" -eq 0 ] && [ -n "${ENGINE_CHOICE_JSON:-}" ]; then
    _ps_effort="$(node -e 'let o; try { o=JSON.parse(process.argv[1]); } catch { process.exit(0); } if (o && typeof o.effort === "string" && o.effort) process.stdout.write(o.effort);' "$ENGINE_CHOICE_JSON" 2>/dev/null || true)"
    [ -n "${_ps_effort:-}" ] && EFFORT="$_ps_effort"
    unset _ps_effort
  fi
fi
# Capacity admission runs only for implicit selections. Keep pace-select's
# chosen seat first, then its already-ranked known candidates as fallbacks.
if [ "$RUNNER_SUPPLIED" -eq 0 ] && [ "$MODEL_SUPPLIED" -eq 0 ] && [ "$ENDPOINT_SUPPLIED" -eq 0 ] \
   && [ "$STRICT_CONTRACT" -eq 0 ] && [ -n "${ENGINE_CHOICE_JSON:-}" ] && [ "$RUNNER" != "local" ]; then
  _ep_candidates="$(node -e 'const c=JSON.parse(process.argv[1]);process.stdout.write(JSON.stringify(c.ranked_candidates||[{runner:c.runner,model:c.model,endpoint:c.endpoint||"",effort:c.effort||""}]))' "$ENGINE_CHOICE_JSON" 2>/dev/null || printf '[]')"
  _ep_options=(--fallback-on-all-skipped)
  [ "${PACE_ROLE:-implementer}" != "implementer" ] || _ep_options+=(--prefer-burn-more)
  _ep_options+=(--local-first)
  _ep_json="$(node "$SELF_DIR/lib/engine-preflight.js" "${_ep_options[@]}" --candidates-json "$_ep_candidates" 2>/dev/null)" || _ep_json=""
  if [ -n "$_ep_json" ]; then
    ENGINE_PREFLIGHT_JSON="$_ep_json"
    ENGINE_PREFLIGHT_LOG_LINE="$(node -e '
const j=JSON.parse(process.argv[1]);
const warning=j.warnings.find(x=>x.startsWith("capacity_table_"));
if(warning)process.stdout.write(`engine-preflight: capacity table ${warning==="capacity_table_stale"?"stale":warning==="capacity_table_unparseable"?"unparseable":"missing"}, using default order`);
else if(j.warnings.includes("all_candidates_skipped_default_order"))process.stdout.write(`engine-preflight: read ${j.table_path} generated_at=${j.generated_at}; ${j.skipped.map(x=>`skipped ${x.runner}:${x.model} (${x.reason})`).join(", ")}; every candidate skipped, using default choice ${j.chosen.runner}:${j.chosen.model}`);
else process.stdout.write(`engine-preflight: read ${j.table_path} generated_at=${j.generated_at}; ${j.skipped.map(x=>`skipped ${x.runner}:${x.model} (${x.reason})`).join(", ")}${j.skipped.length?"; ":""}chosen ${j.chosen.runner}:${j.chosen.model}`);
' "$ENGINE_PREFLIGHT_JSON" 2>/dev/null || true)"
    [ -z "$ENGINE_PREFLIGHT_LOG_LINE" ] || printf '%s\n' "$ENGINE_PREFLIGHT_LOG_LINE" >&2
    # auth:missing fallback: the record rides in the manifest as engine_preflight.fallback {from,to,reason}; one stderr notice per runner per 15 min (the dedupe is in engine-preflight.js).
    node -e 'const j=JSON.parse(process.argv[1]);const f=j.fallback;if(f&&f.notify)process.stderr.write(`engine-preflight: ${f.from} login missing (${f.reason}); fell back to ${f.to}\n`)' "$ENGINE_PREFLIGHT_JSON" >&2 2>/dev/null || true
    _ep_choice="$(node -e 'const j=JSON.parse(process.argv[1]);process.stdout.write(j.chosen?`${j.chosen.runner}\t${j.chosen.model}`:"")' "$ENGINE_PREFLIGHT_JSON")"
    if [ -n "$_ep_choice" ]; then
      IFS=$'\t' read -r RUNNER MODEL <<< "$_ep_choice"
      _ep_meta="$(node -e 'try{const xs=JSON.parse(process.argv[1]);const x=xs.find(y=>y.runner===process.argv[2]&&y.model===process.argv[3]);process.stdout.write(x?.endpoint||"")}catch{}' "$_ep_candidates" "$RUNNER" "$MODEL")"
      [ -z "$_ep_meta" ] || ENDPOINT="$_ep_meta"
    fi
  fi
  unset _ep_candidates _ep_options _ep_json _ep_choice _ep_meta
fi
fi
# Saved before skill-pack / scaffold prepend text, which would hide image magic bytes.
VISION_PROMPT_FILE="$PROMPT_FILE"
if [ "$RUNNER" = "local" ]; then
  apply_runner_local
fi
# --runner local (explicit or the implementer default) with no --model sends the qualified
# implementer model the gateway serves, not the bare family name. An explicit --model wins.
# A slot that already named a served id (health mode) keeps that seat: the endpoint the slot
# selected serves the id it reported, so no switch happens there.
if [ "$LOCAL_RUNNER" -eq 1 ] && [ "$MODEL_SUPPLIED" -eq 0 ]; then
  if [ -n "${_slot_model:-}" ]; then
    # Served id wins; the endpoint stays the one the slot probe selected.
    MODEL="$_slot_model"
  else
    # No served id: the routing table's qualified model and the endpoint that lists it (same
    # row), so model and endpoint stay one seat.
    _local_default_model="$(routing_default_model)"
    if [ -z "$_local_default_model" ]; then
      # Unreadable routing table: the selected endpoint's own default (family name) rather than die.
      _local_default_model="$MODEL"
    else
      _local_default_ep="$(routing_default_endpoint)"
      if [ -z "$_local_default_ep" ]; then
        _local_default_ep="$(local_sandbox_endpoint_for_model "$_local_default_model")"
      fi
      if [ -n "$_local_default_ep" ] && [ "$_local_default_ep" != "$ENDPOINT" ]; then
        # A model id the selected endpoint does not serve reads as unreachable at the gateway.
        printf 'dispatch-hetero: NOTE — local default model %s is served by %s, not %s; using %s\n' \
          "$_local_default_model" "$_local_default_ep" "$ENDPOINT" "$_local_default_ep" >&2
        ENDPOINT="$_local_default_ep"
      fi
      unset _local_default_ep
    fi
    MODEL="$_local_default_model"
    unset _local_default_model
  fi
  MODEL_IS_DEFAULT=0
fi
# The reviewed run's actual seat (implicit local or the cloud seat this invocation
# kept). Review entry points read these; a config default is not the run.
if [ "${LOCAL_RUNNER:-0}" -eq 1 ]; then
  export AUTOPILOT_REVIEWED_IMPLEMENTER_RUNNER=local
else
  export AUTOPILOT_REVIEWED_IMPLEMENTER_RUNNER="$RUNNER"
fi
export AUTOPILOT_REVIEWED_IMPLEMENTER_ENDPOINT="${ENDPOINT:-}"
export AUTOPILOT_REVIEWED_IMPLEMENTER_MODEL="${MODEL:-}"
# bwrap refuses a worktree inside a repo. Local fills a 0700 per-user parent outside the checkout.
if [ "$LOCAL_RUNNER" -eq 1 ] && [ -z "$WORKTREE_PARENT" ] && [ -z "$REUSE_WORKTREE" ]; then
  _local_wt_base="${XDG_RUNTIME_DIR:-${TMPDIR:-/tmp}}"
  WORKTREE_PARENT="$(node "$SELF_DIR/lib/local-sandbox-parent.js" "$_local_wt_base")" \
    || die_precondition "local runner could not create a worktree parent outside the repo"
  unset _local_wt_base
fi
# Restricted cloud operators need a clean brief in a fresh non-repo sandbox; local endpoint names must resolve locally.
if [ "$SCRATCH" -eq 1 ]; then
  case "$RUNNER" in
    cc-shim) ;;
    kimi) [ "${BIN_FLAG_KIMI:-0}" -eq 1 ] || die_precondition "--scratch requires a runner that honors WORKER_CWD; broker kimi is refused" ;;
    *) die_precondition "--scratch is supported only by runners that honor WORKER_CWD (cc-shim, kimi-bin); runner $RUNNER is refused" ;;
  esac
  _scratch_parent="$(node "$SELF_DIR/lib/local-sandbox-parent.js" "${XDG_RUNTIME_DIR:-${TMPDIR:-/tmp}}")" \
    || die_precondition "--scratch could not create a private parent outside git work trees"
  SCRATCH_DIR="$(umask 077; TMPDIR="${_scratch_parent}" mktemp -d -t dispatch-hetero-scratch-XXXXXX)" \
    || die_precondition "--scratch could not create a fresh directory"
  chmod 700 "$SCRATCH_DIR" || die_precondition "--scratch could not secure its directory"
  SCRATCH_WORK_DIR="$SCRATCH_DIR/work"
  mkdir -m 700 -- "$SCRATCH_WORK_DIR" || die_precondition "--scratch could not create worker directory"
  SCRATCH_HOME="$SCRATCH_DIR/home"
  mkdir -m 700 -- "$SCRATCH_HOME" || die_precondition "--scratch could not create isolated HOME"
  if [ "$RUNNER" = "cc-shim" ]; then
    SCRATCH_CONFIG_DIR="$SCRATCH_DIR/claude-config-empty"
    mkdir -m 700 -- "$SCRATCH_CONFIG_DIR" || die_precondition "--scratch could not create empty Claude config"
  fi
  SCRATCH_REJECTED_FILE="${AUTOPILOT_DISPATCH_RUNS_DIR:-${MANIFEST_DIR_PATH:-${TMPDIR:-/tmp}}}/scratch-${DISPATCH_RUN_ID}.rejected"
  cp -- "$PROMPT_FILE" "$SCRATCH_WORK_DIR/brief.md" || die_precondition "--scratch could not copy the brief"
  chmod 600 "$SCRATCH_WORK_DIR/brief.md" || die_precondition "--scratch could not secure the brief"
  WORKER_CWD="$SCRATCH_WORK_DIR"
fi
_gate_cwd="${SCRATCH_WORK_DIR:-$(pwd)}"
_gate_prompt="${SCRATCH_WORK_DIR:+$SCRATCH_WORK_DIR/brief.md}"
_gate_prompt="${_gate_prompt:-$PROMPT_FILE}"
# Fleet-Task precondition gate: REMOVED on PM ruling 2026-12-19 (01MA7Q5280E081C83MCY7SBA7E) —
# the 79-block stats showed it pure cost (missing id -> exit 2, no dispatch). Ticket-id resolution
# above (_ticket_resolved) and the umbrella preflight below remain.
# CN gate endpoint when --endpoint is empty: pi routes through its provider (a registered endpoint row), every other runner by name.
_gate_default_endpoint() { if [ "$RUNNER" = pi ]; then printf %s "${PI_RPC_PROVIDER:-minimax}"; else printf %s "$RUNNER"; fi; }
_gate_exam_args=()
if [ "$EXAM" -eq 1 ]; then
  [ "$SCRATCH" -eq 0 ] || die_precondition "--exam cannot be combined with --scratch"
  # The gate looks at the substitute directory, so bind the exam to the worker's repo: it must be a synthetic exam repo
  # (engine-qualify writes a digest of the freshly built corpus inside its git dir; verify-exam recomputes it, so a hand-made
  # marker, a repo with more history, or a file added after marking all fail) with no remote. A real checkout never passes this.
  _exam_gitdir="$(git rev-parse --absolute-git-dir 2>/dev/null)" || die_precondition "--exam requires the synthetic exam repo as cwd"
  [ -z "$(git remote)" ] && node "$SELF_DIR/lib/qualification-cn-precheck.js" verify-exam "$PWD" >/dev/null 2>&1 \
    || die_precondition "--exam refused: cwd is not a synthetic exam repo (restricted_operator_exam_real_workdir)"
  # Same real gate, run from a fresh empty directory outside every git tree holding only the brief; the worker's own
  # cwd is the synthetic exam repo. --require-placeholder keeps this from covering a real source repo.
  _exam_parent="$(node "$SELF_DIR/lib/local-sandbox-parent.js" "${XDG_RUNTIME_DIR:-${TMPDIR:-/tmp}}")" \
    || die_precondition "--exam could not create a private parent outside git work trees"
  _exam_orig_prompt="$_gate_prompt"
  _gate_cwd="$(umask 077; mktemp -d "${_exam_parent}/dispatch-hetero-exam-gate-XXXXXX")" || die_precondition "--exam could not create the gate directory"
  cp -- "$_gate_prompt" "$_gate_cwd/brief.md" || die_precondition "--exam could not copy the brief"
  _gate_prompt="$_gate_cwd/brief.md"
  _gate_exam_args=(--exam --require-placeholder)
fi
_tfg_msg="$(node "$SELF_DIR/lib/cn-model-dispatch-gate.js" check --runner "$RUNNER" --model "$MODEL" --endpoint "${ENDPOINT:-$(_gate_default_endpoint)}" --cwd "$_gate_cwd" ${SOURCE_REPO:+--source-repo "$SOURCE_REPO"} ${_gate_exam_args[@]+"${_gate_exam_args[@]}"} --prompt-file "$_gate_prompt" 2>&1 >/dev/null)" \
  || die_precondition "${_tfg_msg:-cn_model_dispatch_barred unknown restricted_operator_unknown_endpoint (01M7E2A1, d-1dfcf757)}"
unset _tfg_msg
if [ "$EXAM" -eq 1 ]; then rm -f -- "$_gate_cwd/brief.md"; rmdir -- "$_gate_cwd"; _gate_cwd="$(pwd)"; _gate_prompt="$_exam_orig_prompt"; fi
# Warn-only: a brief that names a ../ path points outside the worktree. Never blocks, never
# changes the exit code. A ../ counts only at a word start ( ../x, (../x, "../x), not a/../b.
_DOTDOT_RE='(^|[][:space:]("'"'"'=,<])\.\./[^][:space:]()"'"'"'<>,;]+'
_DOTDOT_TOKEN="$({ grep -oE "$_DOTDOT_RE" "$PROMPT_FILE" 2>/dev/null || true; } | head -n 1 | sed -E 's/^[^.]*//')"
if [ -n "$_DOTDOT_TOKEN" ]; then
  echo "dispatch-hetero: warn: brief has a ../ path outside the worktree: $_DOTDOT_TOKEN" >&2
fi
# PM 01M9FJKVD9 #5: PADDED_DEADLINE is not on the dispatch path.
if [ "$KEEP" -eq 1 ]; then
  _keep_errs=()
  [[ "$RETENTION_OWNER" =~ ^[A-Za-z0-9._-]+$ ]] \
    || _keep_errs+=("--keep-worktree requires --retain-owner matching [A-Za-z0-9._-]+")
  [ -n "$RETENTION_REASON" ] \
    || _keep_errs+=("--keep-worktree requires --retain-reason")
  if [[ "$RETENTION_EXPIRES_AT" =~ ^[0-9]+$ ]]; then
    [ "$RETENTION_EXPIRES_AT" -gt "$(date +%s)" ] \
      || _keep_errs+=("--retain-until must be in the future")
  else
    _keep_errs+=("--keep-worktree requires --retain-until epoch seconds")
  fi
  if [ "${#_keep_errs[@]}" -gt 0 ]; then
    _keep_joined=""
    for _keep_one in "${_keep_errs[@]}"; do
      if [ -z "$_keep_joined" ]; then _keep_joined="$_keep_one"; else _keep_joined="${_keep_joined}; ${_keep_one}"; fi
    done
    die_precondition "$_keep_joined"
  fi
  unset _keep_errs _keep_joined
  RETENTION_REASON_SHA256="$(
    printf '%s' "$RETENTION_REASON" | sha256sum | awk '{print $1}'
  )"
elif [ -n "$RETENTION_OWNER$RETENTION_REASON$RETENTION_EXPIRES_AT" ]; then
  die_precondition "retention metadata requires --keep-worktree"
fi
if [ -n "$REUSE_WORKTREE" ]; then
  # busy_at_run reuses the worktree the failed local attempt already prepared.
  # That path is not an operator --keep-worktree lease.
  # depth0-H (c) — finding [resume-lease-validation]: the timeout-resume exemption is NOT
  # the env markers alone. It stands only when a timeout-residue record verifies against
  # the predecessor run id and the live worktree instance. The branch/HEAD/clean checks
  # further down still run; anything that is not such a continuation keeps the ordinary
  # --keep-worktree requirement.
  _resume_continuation=0
  if _resume_timeout_residue_verified "$REUSE_WORKTREE" "$RESUMED_FROM_RUN" "$EXPECTED_WORKTREE_INSTANCE"; then
    _resume_continuation=1
  fi
  if [ "${LOCAL_BUSY_REDISPATCH:-}" != "1" ] && [ "$_resume_continuation" -ne 1 ]; then
    [ "$KEEP" -eq 1 ] || die_precondition "--reuse-worktree requires --keep-worktree"
  fi
  [[ "$REUSE_WORKTREE" = /* ]] || die_precondition "--reuse-worktree must be absolute"
  [[ "$EXPECTED_WORKTREE_INSTANCE" =~ ^[0-9a-f]{64}$ ]] \
    || die_precondition "--reuse-worktree requires --expected-worktree-instance SHA-256"
elif [ -n "$EXPECTED_WORKTREE_INSTANCE" ]; then
  die_precondition "--expected-worktree-instance requires --reuse-worktree"
fi
if [ -n "$RESUME_SESSION_ID" ]; then
  [ "$RUNNER" = "grok" ] \
    || die_precondition "--resume-session is only verified for --runner grok"
  [[ "$RESUME_SESSION_ID" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$ ]] \
    || die_precondition "--resume-session must be a lowercase UUID"
fi
if [ "$NO_CAMPAIGN" -eq 1 ] && { [ -n "$CAMPAIGN_CONTRACT_FILE" ] \
    || [ -n "$CAMPAIGN_CONTRACT_SHA256" ] || [ -n "$CAMPAIGN_SEAL_FILE" ]; }; then
  die_precondition "--no-campaign cannot be combined with --campaign-contract, --campaign-contract-sha256, or --campaign-seal"
fi
[ -z "$CAMPAIGN_CONTRACT_FILE" ] || [ -r "$CAMPAIGN_CONTRACT_FILE" ] \
  || die_precondition "campaign contract file not readable: $CAMPAIGN_CONTRACT_FILE"
if [ -n "$CAMPAIGN_CONTRACT_FILE" ] || [ -n "$CAMPAIGN_CONTRACT_SHA256" ] \
    || [ -n "$CAMPAIGN_SEAL_FILE" ]; then
  [ -n "$CAMPAIGN_CONTRACT_FILE" ] && [ -n "$CAMPAIGN_CONTRACT_SHA256" ] \
    && [ -n "$CAMPAIGN_SEAL_FILE" ] \
    || die_precondition "--campaign-contract, --campaign-contract-sha256, and --campaign-seal are required together"
  [[ "$CAMPAIGN_CONTRACT_SHA256" =~ ^[0-9a-f]{64}$ ]] \
    || die_precondition "--campaign-contract-sha256 must be a lowercase SHA-256 digest"
  [ -r "$CAMPAIGN_SEAL_FILE" ] \
    || die_precondition "campaign seal file not readable: $CAMPAIGN_SEAL_FILE"
fi
[ "$STRICT_CONTRACT" -eq 1 ] && [ "$CONTRACT_FILE_SUPPLIED" -eq 0 ] && die_precondition "--contract-file requires --strict-contract"
[ "$CONTRACT_FILE_SUPPLIED" -eq 1 ] && [ "$STRICT_CONTRACT" -eq 0 ] && die_precondition "--strict-contract requires --contract-file"

if [ -n "$CAMPAIGN_CONTRACT_FILE" ]; then
  run_campaign_contract_preflight
fi
if [ "$STRICT_CONTRACT" -eq 1 ]; then
  run_strict_contract_preflight
fi
if [ "$TIMEOUT_SUPPLIED" -eq 1 ] && [ -z "${TIMEOUT_SOURCE:-}" ]; then
  TIMEOUT_SOURCE="caller"
fi
# One line: the limits actually adopted and where each came from (flag / default_local / env / default).
# Called after every resolution (initial, size precheck, local-progress wall) so each prints once.
_hetero_watch_limits_line() {
  printf 'dispatch-hetero: watch limits: idle=%ss (%s), hard=%ss (%s), wall=%ss (%s)\n' \
    "${WATCHDOG_IDLE_S:-}" "${IDLE_TIMEOUT_SOURCE:-default}" \
    "${WATCHDOG_HARD_S:-}" "${HARD_TIMEOUT_SOURCE:-default}" \
    "${WATCHDOG_SOFT_S:-}" "${TIMEOUT_SOURCE:-default}"
}
# Idle / hard / sample limits. --timeout stays a soft deadline (WATCHDOG_SOFT_S);
# an unenforced default still parses so a later arm uses the same numbers.
_hetero_resolve_watch_limits() {
  local sample="${AUTOPILOT_HETERO_SAMPLE_S:-15}"
  local hard_spec idle_spec parsed
  if [ "${HARD_TIMEOUT_SUPPLIED:-0}" -eq 1 ]; then
    hard_spec="$HARD_TIMEOUT"
    HARD_TIMEOUT_SOURCE="flag"
  elif [ -n "${AUTOPILOT_HETERO_HARD_TIMEOUT:-}" ]; then
    hard_spec="$AUTOPILOT_HETERO_HARD_TIMEOUT"
    HARD_TIMEOUT_SOURCE="env"
  elif [ "${LOCAL_PROGRESS_DEFAULTS:-0}" -eq 1 ]; then
    # Local runner, no limit flags: progress-based limits (01M9K9EM79K96S5PTNVZQ6WQER).
    hard_spec="$LOCAL_HARD_TIMEOUT"
    HARD_TIMEOUT_SOURCE="default_local"
  else
    hard_spec="4h"
    HARD_TIMEOUT_SOURCE="default"
  fi
  if [ "${IDLE_TIMEOUT_SUPPLIED:-0}" -eq 1 ]; then
    idle_spec="$IDLE_TIMEOUT"
    IDLE_TIMEOUT_SOURCE="flag"
  elif [ "${LOCAL_PROGRESS_DEFAULTS:-0}" -eq 1 ]; then
    idle_spec="$LOCAL_IDLE_TIMEOUT"
    IDLE_TIMEOUT_SOURCE="default_local"
  else
    idle_spec="${IDLE_TIMEOUT:-5m}"
    IDLE_TIMEOUT_SOURCE="default"
  fi
  parsed="$(node "$SELF_DIR/lib/idle-watch.js" parse --idle "$idle_spec" --hard "$hard_spec" --sample "$sample" 2>&1)" || return 1
  read -r WATCHDOG_IDLE_S WATCHDOG_HARD_S WATCHDOG_SAMPLE_S <<<"$parsed"
  [[ "$WATCHDOG_IDLE_S" =~ ^[1-9][0-9]*$ ]] || return 1
  [[ "$WATCHDOG_HARD_S" =~ ^[1-9][0-9]*$ ]] || return 1
  WATCHDOG_SOFT_S="$(normalize_timeout_seconds "${TIMEOUT:-}" 2>/dev/null || true)"
  [[ "${WATCHDOG_SOFT_S:-}" =~ ^[1-9][0-9]*$ ]] || return 1
  return 0
}
# A busy re-dispatch re-execs with --runner grok --model grok-4.7 pinned: the new process is
# not the local seat, so the progress defaults must not travel into it (01M9K9EM79K96S5PTNVZQ6WQER).
if [ "${LOCAL_BUSY_REDISPATCH:-}" = "1" ]; then
  LOCAL_PROGRESS_DEFAULTS=0
fi
# The local progress default replaces the wall too: --timeout was not supplied, so the
# soft deadline becomes the local hard cap — the run keeps going while output bytes or
# process-tree CPU move and dies at the cap when they stop (an explicit --timeout still wins).
if [ "${LOCAL_PROGRESS_DEFAULTS:-0}" -eq 1 ] && [ "${TIMEOUT_SUPPLIED:-0}" -eq 0 ]; then
  TIMEOUT="${LOCAL_HARD_TIMEOUT}"
  [ -n "${TIMEOUT_SOURCE:-}" ] || TIMEOUT_SOURCE="default_local"
fi
_hetero_resolve_watch_limits || die_precondition "invalid --timeout/--idle-timeout/--hard-timeout (or AUTOPILOT_HETERO_HARD_TIMEOUT / AUTOPILOT_HETERO_SAMPLE_S)"
_hetero_watch_limits_line >&2
if [ -n "$CAMPAIGN_CONTRACT_FILE" ]; then
  run_campaign_projection_preflight
fi
if [ "$CAMPAIGN_PROJECTION_BOUND" -ne 1 ]; then
  # The contract checker above has already re-derived the supplied digest and
  # verified its seal. Only that all-three-input boundary may skip this gate.
  if ! sealed_bounded_campaign_without_mission_projection; then
    check_session_mode_gate
  fi
  check_mission_enforcement_gate
else
  # Sealed strict projection is present: still bind active L5/L6 (and L3
  # fallback) markers to the campaign's policy/graph digests before spend.
  check_managed_dev_flow_admission
  check_marker_campaign_admission_bridge
fi
emit_sealed_zero_diff_if_authorized
if [ "$MISSION_NOOP_SHORT_CIRCUIT" -eq 1 ]; then
  die_precondition \
    "Mission no-op marker requires the exact matching sealed zero_diff_receipt"
fi
set_runner_flags
# codex effort: an unpinned codex call sends low (scorecard event 38). The literal EFFORT="xhigh"
# is a script default, not a seat decision. An explicit --effort always wins.
if [ "${IS_CODEX:-0}" -eq 1 ] && [ "$EFFORT_EXPLICIT" -eq 0 ]; then
  EFFORT="low"
fi
# codex implementer default (2026-11-19 implementer exam, scorecard event 38, 24/24 at low on
# impl-live-rail-v1): an unpinned codex call is gpt-6.1-terra at low; explicit --model/--effort win.
if [ "${IS_CODEX:-0}" -eq 1 ] && [ "$MODEL_IS_DEFAULT" -eq 1 ]; then
  MODEL="gpt-6.1-terra"
  MODEL_IS_DEFAULT=0
fi
# opencode implementer default (qualified seat official:implementer:opencode-go/beam-free:opencode:339):
# beam-free has no effort tier, so an unpinned call sends no variant ("default"), never the xhigh script default.
if [ "${IS_OPENCODE:-0}" -eq 1 ]; then
  [ "$EFFORT_EXPLICIT" -eq 1 ] || EFFORT="default"
  if [ "$MODEL_IS_DEFAULT" -eq 1 ]; then
    MODEL="opencode-go/beam-free"
    MODEL_IS_DEFAULT=0
  fi
fi
# agy implementer default (2026-11-19 implementer exam, scorecard event 37, 24/24 at low): a --runner agy call
# without --model is gemini-4-hydrogen-low at low. The old carbon default is gone (expensive seat); agy is never
# the unpinned (no --runner) default, that order is grok-4.7 low first. Explicit --model/--effort win.
if [ "${RUNNER_RESOLVED:-0}" -eq 1 ] \
  && [ "${IS_CODEX:-0}${IS_GROK:-0}${IS_CCSHIM:-0}${IS_PI:-0}${IS_CURSOR:-0}${IS_OPENCODE:-0}${IS_KIMI:-0}${IS_QODER:-0}${IS_CNATIVE:-0}" = "000000000" ]; then
  if [ "$MODEL_IS_DEFAULT" -eq 1 ]; then
    MODEL="gemini-4-hydrogen-low"
    MODEL_IS_DEFAULT=0
    [ "$EFFORT_EXPLICIT" -eq 1 ] || EFFORT="low"
  fi
fi
# grok implementer default effort (qualified seat official:implementer:grok-4.7:grok:194,
# Fleet task 01M7S0RPFQJ217HXV3X11WXDVP): an unpinned grok call sends low; an explicit
# --effort always wins. Other runners are unchanged.
if [ "${IS_GROK:-0}" -eq 1 ] && [ "$EFFORT_EXPLICIT" -eq 0 ]; then
  EFFORT="low"
fi
# The local-implementer gate runs at the end of set_runner_flags, after the runner
# (including auto + a listed endpoint) is resolved, still before resolve-endpoint.
# agy is the else-case rail (no IS_* flag). Refuse an unusable --timeout HERE, in the parent: the agy
# block itself runs in the detached child, where a die would leave no result file behind.
if [ "${RUNNER_RESOLVED:-0}" -eq 1 ] \
  && [ "${IS_CODEX:-0}${IS_GROK:-0}${IS_CCSHIM:-0}${IS_PI:-0}${IS_CURSOR:-0}${IS_OPENCODE:-0}${IS_KIMI:-0}${IS_QODER:-0}${IS_CNATIVE:-0}" = "000000000" ]; then
  _AGY_TIMEOUT_CHECK="$(agy_print_timeout "$TIMEOUT")" || die_precondition "$_AGY_TIMEOUT_CHECK"
fi

# Runner is selected. Refuse a missing capability or a lowering --needs before any
# later stderr, and before the worktree. Prefetch runs in the main repo.
_cap_args=(check-needs --runner "$RUNNER")
[ "${AGY_EDIT_ONLY_MODE:-0}" = "1" ] && _cap_args+=(--agy-edit-only)
_cap_flag=""
if [ "${#NEEDS_FLAG_PARTS[@]}" -gt 0 ]; then
  _cap_flag="$(IFS=,; printf '%s' "${NEEDS_FLAG_PARTS[*]}")"
fi
_cap_args+=(--needs "$_cap_flag")
_cap_brief=""
if [ -r "${PROMPT_FILE:-}" ]; then
  _cap_brief="$(awk 'NR<=10 && /^Needs:[ \t]/ { sub(/^Needs:[ \t]+/, ""); print; exit }' "$PROMPT_FILE")"
fi
_cap_args+=(--brief-needs "$_cap_brief")
_cap_msg="$(node "$SELF_DIR/lib/runner-binary.js" "${_cap_args[@]}" 2>&1)" || {
  die_capability "$(printf '%s\n' "$_cap_msg" | head -n 1)"
}
unset _cap_args _cap_flag _cap_brief _cap_msg
if [ "${#PREFETCH_REFS[@]}" -gt 0 ]; then
  _pf_top="$(git rev-parse --show-toplevel 2>/dev/null || true)"
  [ -n "$_pf_top" ] || die_capability "prefetch_failed: not a git repository"
  for _pf_ref in "${PREFETCH_REFS[@]}"; do
    case "$_pf_ref" in -*) die_capability "prefetch_failed: ${_pf_ref} (a ref must not start with -)" ;; esac
    git -C "$_pf_top" fetch --no-tags -- origin "$_pf_ref" >&2 || die_capability "prefetch_failed: ${_pf_ref}"
  done
  unset _pf_top _pf_ref
fi

# P6 checklist (plan §5.5 + appendix D). Before the worktree. Exit 2 is a refusal
# with a remedy. Any other failure is one log line and the round continues.
# A missing --timeout with Size above XS is applied here, then the watchdog is
# resolved again so 9m is not what the worker actually gets.
_pc_args=(--runner "$RUNNER" --timeout-supplied "$TIMEOUT_SUPPLIED" --effort-supplied "${EFFORT_EXPLICIT:-0}")
[ -n "${TIMEOUT:-}" ] && _pc_args+=(--timeout "$TIMEOUT")
[ "${SIZE_ARG_SUPPLIED:-0}" -eq 1 ] && _pc_args+=(--size "$SIZE_ARG")
[ -n "${PROMPT_FILE:-}" ] && [ -r "$PROMPT_FILE" ] && _pc_args+=(--brief "$PROMPT_FILE")
[ "${NO_CAMPAIGN:-0}" -eq 1 ] && _pc_args+=(--no-campaign)
if [ -n "${CAMPAIGN_ID:-}" ]; then
  _pc_args+=(--campaign "$CAMPAIGN_ID")
elif [ -n "${CAMPAIGN_CONTRACT_FILE:-}" ]; then
  _pc_args+=(--campaign sealed)
fi
if [ -n "${MISSION_ENFORCEMENT_MODE_SEEN:-}" ]; then
  _pc_args+=(--mission-mode "$MISSION_ENFORCEMENT_MODE_SEEN")
fi
_pc_repo="$(git rev-parse --show-toplevel 2>/dev/null || true)"
[ -n "$_pc_repo" ] && _pc_args+=(--repo "$_pc_repo")
_pc_common="$(git rev-parse --git-common-dir 2>/dev/null || true)"
if [ -n "$_pc_common" ] && [ -n "${DISPATCH_RUN_ID:-}" ]; then
  case "$_pc_common" in /*) ;; *) _pc_common="$PWD/$_pc_common" ;; esac
  _pc_args+=(--record-out "$_pc_common/autopilot/precheck/${DISPATCH_RUN_ID}.json")
fi
_pc_json="$(mktemp "${TMPDIR:-/tmp}/dispatch-precheck.XXXXXX")"
_pc_err="$(mktemp "${TMPDIR:-/tmp}/dispatch-precheck.XXXXXX")"
_pc_rc=0
node "$SELF_DIR/dispatch-precheck.js" "${_pc_args[@]}" >"$_pc_json" 2>"$_pc_err" || _pc_rc=$?
if [ "$_pc_rc" -eq 2 ]; then
  cat "$_pc_err" >&2
  _pc_line="$(tail -n 1 "$_pc_err")"
  rm -f "$_pc_json" "$_pc_err"
  die_precondition "${_pc_line:-dispatch-precheck refused}"
fi
if [ "$_pc_rc" -ne 0 ]; then
  printf 'precheck: failed open (rc %s); %s\n' "$_pc_rc" "$(tr '\n' ' ' < "$_pc_err")" >&2
elif [ -s "$_pc_err" ]; then
  cat "$_pc_err" >&2
fi
if [ "$_pc_rc" -eq 0 ]; then
  _pc_apply="$(node -e '
const o = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
if (o.timeout_applied && o.timeout) process.stdout.write("timeout " + o.timeout + "\n");
if (o.effort_applied && o.effort) process.stdout.write("effort " + o.effort + "\n");
' "$_pc_json" 2>/dev/null || true)"
  _pc_timeout_applied=0
  while IFS= read -r _pc_line; do
    case "$_pc_line" in
      "timeout "*)
        # A local no-flag run keeps the local hard cap as its wall: the size budget would
        # put back the short wall the progress defaults exist to replace.
        if [ "${LOCAL_PROGRESS_DEFAULTS:-0}" -eq 1 ] && [ "${TIMEOUT_SUPPLIED:-0}" -eq 0 ]; then :; else
          TIMEOUT="${_pc_line#timeout }"; TIMEOUT_SOURCE="size"; _pc_timeout_applied=1
        fi ;;
      "effort "*) [ "${EFFORT_EXPLICIT:-0}" -eq 0 ] && EFFORT="${_pc_line#effort }" ;;
    esac
  done <<< "$_pc_apply"
  if [ "$_pc_timeout_applied" -eq 1 ]; then
    _hetero_resolve_watch_limits || die_precondition "invalid size timeout from dispatch-precheck ($TIMEOUT)"
    _hetero_watch_limits_line >&2
    if [ "${RUNNER_RESOLVED:-0}" -eq 1 ] \
      && [ "${IS_CODEX:-0}${IS_GROK:-0}${IS_CCSHIM:-0}${IS_PI:-0}${IS_CURSOR:-0}${IS_OPENCODE:-0}${IS_KIMI:-0}${IS_QODER:-0}${IS_CNATIVE:-0}" = "000000000" ]; then
      _AGY_TIMEOUT_CHECK="$(agy_print_timeout "$TIMEOUT")" || die_precondition "$_AGY_TIMEOUT_CHECK"
    fi
  fi
  unset _pc_apply _pc_line _pc_timeout_applied
fi
rm -f "$_pc_json" "$_pc_err"
unset _pc_args _pc_repo _pc_common _pc_json _pc_err _pc_rc

# --- --cursor-fast: runner-scoped, never a silent no-op (§3a, Global Constraint 5). ---
if [ "$CURSOR_FAST" -eq 1 ]; then
  [ "$IS_CURSOR" -eq 1 ] || die_precondition "--cursor-fast applies only to --runner cursor (got runner: $RUNNER)"
fi

CURSOR_LOCAL=0
if [ "$IS_CURSOR" -eq 1 ]; then
  _cursor_broker_sock="$(node -e 'process.stdout.write(require(process.argv[1]).brokerConfig("cursor").socket)' "$SELF_DIR/lib/cursor-broker-client.js")" || die_precondition "cursor broker paths not resolvable"
fi
if [ "$IS_CURSOR" -eq 1 ] && [ ! -e "$_cursor_broker_sock" ] &&
   command -v "${CURSOR_AGENT_BIN:-$CURSOR_BIN}" >/dev/null 2>&1; then
  CURSOR_LOCAL=1
  CURSOR_BIN="${CURSOR_AGENT_BIN:-$CURSOR_BIN}"
  # The `command -v` above resolves in the CALLER cwd; the local arm below execs "$CURSOR_BIN"
  # AFTER `cd "$WT"`. A path-form value containing "/" that is RELATIVE would therefore resolve
  # to a different executable (or fail) inside the worktree. Absolutize it here — the SAME
  # cd/pwd shape as --codex-bin below (POSIX cd/pwd, not realpath) — so detection and exec see
  # one binary. A bare command name (no /) PATH-resolves identically in both cwds, so it is
  # left alone (the worker inherits the same PATH).
  case "$CURSOR_BIN" in
    */*)
      # Resolve the dir into a var and validate it: inlining `$(cd .. && pwd)/$(basename)` would
      # let a FAILED cd (empty pwd) silently yield `/<basename>`, because the `||` sees
      # basename's successful exit rather than cd's, and could then exec an unintended /cursor-agent.
      # CDPATH= stops cd's search-path echoing (a CDPATH hit would otherwise capture extra
      # directory lines into _cl_dir); cd -P + pwd -P keep the PHYSICAL path, matching what the
      # initial `command -v` / exec actually resolve, so `symlink/..` cannot pick another binary.
      _cl_dir="$(CDPATH= cd -P -- "$(dirname "$CURSOR_BIN")" 2>/dev/null && pwd -P)" || true
      [ -n "$_cl_dir" ] || die_precondition "cursor binary path not resolvable: $CURSOR_BIN"
      CURSOR_BIN="$_cl_dir/$(basename "$CURSOR_BIN")"
      ;;
  esac
  command -v "$CURSOR_BIN" >/dev/null 2>&1 || die_precondition "cursor binary not found: $CURSOR_BIN (install Cursor CLI, ensure it is in PATH, or pass --cursor-bin)"
  [ "$MODEL_IS_DEFAULT" -eq 0 ] || MODEL="$(cursor_broker_default_model)"
  MODEL_IS_DEFAULT=0
  cursor_is_enabled_id "$MODEL" || cursor_is_broker_model "$MODEL" || die_precondition "unsupported local cursor model '$MODEL'"
  [ "$CURSOR_FAST" -eq 0 ] || die_precondition "--cursor-fast is unavailable with a full model id"
elif [ "$IS_CURSOR" -eq 1 ]; then
  [ "$MODEL_IS_DEFAULT" -eq 0 ] || MODEL="$(cursor_broker_default_model)"
  MODEL_IS_DEFAULT=0
  cursor_is_broker_model "$MODEL" || die_precondition "cursor broker requires a composer model or one of grok-4.7-low/grok-4.7-medium/grok-4.7-high (default $(cursor_broker_default_model)); got '$MODEL'"
  [ "$CURSOR_FAST" -eq 0 ] || die_precondition "--cursor-fast is unavailable on the cursor broker"
  [ "$BIN_FLAG_CURSOR" -eq 0 ] || die_precondition "--cursor-bin is unavailable on the cursor broker; use AUTOPILOT_CURSOR_GROUP_WRAPPER for tests"
  BROKER_TIMEOUT_S="$(normalize_timeout_seconds "$TIMEOUT")" || die_precondition "invalid cursor broker timeout"
  [[ "$BROKER_TIMEOUT_S" =~ ^[0-9]+$ ]] && [ "$BROKER_TIMEOUT_S" -ge 60 ] && [ "$BROKER_TIMEOUT_S" -le 3600 ] \
    || die_precondition "cursor broker timeout must be 60-3600 seconds"
fi

# Explicit --kimi-bin remains a hermetic local-CLI seam; the normal seat uses the broker.
if [ "$IS_KIMI" -eq 1 ] && [ "$BIN_FLAG_KIMI" -eq 0 ]; then
  [ "$MODEL_IS_DEFAULT" -eq 0 ] || MODEL="$(node -e 'process.stdout.write(require(process.argv[1]).brokerConfig("kimi").defaultModel)' "$SELF_DIR/lib/cursor-broker-client.js")"
  MODEL_IS_DEFAULT=0
  _kimi_model_check="$(node -e 'require(process.argv[1]).validateModel(process.argv[2], "kimi")' "$SELF_DIR/lib/cursor-broker-client.js" "$MODEL" 2>&1)" \
    || die_precondition "$_kimi_model_check"
  BROKER_TIMEOUT_S="$(normalize_timeout_seconds "$TIMEOUT")" || die_precondition "invalid kimi broker timeout"
  [[ "$BROKER_TIMEOUT_S" =~ ^[0-9]+$ ]] && [ "$BROKER_TIMEOUT_S" -ge 60 ] && [ "$BROKER_TIMEOUT_S" -le 3600 ] \
    || die_precondition "kimi broker timeout must be 60-3600 seconds"
fi

if [ "$IS_CODEX" -eq 0 ] && [ "$IS_GROK" -eq 0 ] && [ "$IS_CCSHIM" -eq 0 ] \
   && [ "$IS_PI" -eq 0 ] && [ "$IS_CURSOR" -eq 0 ] && [ "$IS_OPENCODE" -eq 0 ] && [ "$IS_KIMI" -eq 0 ] && [ "$IS_QODER" -eq 0 ] && [ "$IS_CNATIVE" -eq 0 ]; then
  AGY_BIN="$(runner_bin_fallback "$AGY_BIN")"
  command -v "$AGY_BIN" >/dev/null 2>&1 || die_precondition "agy binary not found: $AGY_BIN"
  validate_d2_agy_claims
fi


# BL-0364: a claude-native worker passes --model verbatim to the claude CLI, which rejects a bare family
# name (claude-opus -> unrecognized_model). Refuse it before anything is created.
if [ "${IS_CNATIVE:-0}" -eq 1 ] && [ "$MODEL_IS_DEFAULT" -eq 0 ]; then
  _CNATIVE_MODEL_ERR="$(node "$SELF_DIR/lib/seat-model-id.js" check "$MODEL" 2>&1)" \
    || echo "dispatch-hetero: NOTE — claude-native model check: ${_CNATIVE_MODEL_ERR}" >&2
fi

# grok implementer default model (qualified seat official:implementer:grok-4.7:grok:194,
# Fleet task 01M7S0RPFQJ217HXV3X11WXDVP): an unpinned grok call defaults to grok-4.7;
# an explicit --model always wins.
if [ "${IS_GROK:-0}" -eq 1 ] && [ "$MODEL_IS_DEFAULT" -eq 1 ]; then
  MODEL="grok-4.7"
  MODEL_IS_DEFAULT=0
fi

# cc-shim + endpoint kimi (EXPLICIT only; never chosen by auto/shed): Moonshot's Anthropic-compatible
# coding endpoint through the claude CLI, no kimi CLI and no broker. An unpinned call takes
# AUTOPILOT_KIMI_CCSHIM_MODEL, default kimi-for-coding; an explicit --model always wins.
if [ "${IS_CCSHIM:-0}" -eq 1 ] && [ "$ENDPOINT" = "kimi" ] && [ "$MODEL_IS_DEFAULT" -eq 1 ]; then
  MODEL="${AUTOPILOT_KIMI_CCSHIM_MODEL:-kimi-for-coding}"
  MODEL_IS_DEFAULT=0
fi

if [ "$IS_CODEX" -eq 0 ] && [ "$IS_GROK" -eq 0 ] && [ "$IS_CCSHIM" -eq 0 ] \
   && [ "$IS_PI" -eq 0 ] && [ "$IS_CURSOR" -eq 0 ] && [ "$IS_OPENCODE" -eq 0 ] && [ "$IS_KIMI" -eq 0 ] && [ "$IS_QODER" -eq 0 ] && [ "$IS_CNATIVE" -eq 0 ]; then
  # `|| die` in the PARENT: agy_resolve_model_alias deliberately never dies inside `$( )`,
  # where die_precondition's JSON would be captured into MODEL instead of exiting.
  MODEL="$(agy_resolve_model_alias "$MODEL" "$AGY_BIN" "$EFFORT")" \
    || die_precondition "$MODEL"
elif [ "$MODEL_IS_DEFAULT" -eq 1 ]; then
  # The built-in default is an agy alias and means nothing to any other vendor. Refusing
  # here is the loud half of the fix: silently forwarding it produced a vendor-side error
  # whose text named a model the caller never chose.
  die_precondition "--model is required for runner '$RUNNER'"
fi

# M1 data-class lane gate: after every runner default model is resolved, so the engine checked is
# the one that will run (not the bare runner name). The endpoint is checked too: a Claude-named
# model on a non-Claude endpoint still ships the prompt there.
# cc-shim without --endpoint still sends the prompt to ANTHROPIC_BASE_URL: judge it as an unknown endpoint (fail-closed).
_dcg_ep="${ENDPOINT:-}"
if [ -z "$_dcg_ep" ] && [ "$IS_CCSHIM" -eq 1 ]; then _dcg_ep="$RUNNER"; fi
_dcg_msg="$(node "$SELF_DIR/lib/data-class-policy.js" check-lane --prompt-file "$_gate_prompt" --repo-dir "${SOURCE_REPO:-${REPO_ROOT:-$PWD}}" --engine "${MODEL:-$RUNNER}" ${_dcg_ep:+--endpoint "$_dcg_ep"} 2>&1 >/dev/null)" \
  || die_precondition "${_dcg_msg:-data-class-lane: refused (unknown)}"
unset _dcg_msg _dcg_ep

if [ "${#SKILLS[@]}" -gt 0 ]; then
  for skill in "${SKILLS[@]}"; do
    skill_no_ns="${skill#autopilot:}"
    # The charset below permits '.' so it must NOT stand alone as '.' or '..': those are
    # path segments that escape the skills/<name>/ boundary (skills/.. resolves to repo root)
    # even though '/' is blocked. Reject them explicitly. (gpt-5.5 P6 F3)
    if [[ ! "$skill_no_ns" =~ ^[A-Za-z0-9._-]+$ ]] || [[ "$skill_no_ns" == "." ]] || [[ "$skill_no_ns" == ".." ]]; then
      die_precondition "invalid skill name: $skill"
    fi
  done
fi


# --- optional --endpoint: resolve named-endpoint creds into the cc-shim env (ADDITIVE).
# When absent, every existing caller is byte-identical (raw ANTHROPIC_BASE_URL/
# ANTHROPIC_AUTH_TOKEN env still used). resolve-endpoint.sh emits only the token's env
# NAME; we read the value via ${!name} in-script (set +x so it can't leak) and export it. ---
if [ -n "$ENDPOINT" ]; then
  [ "$IS_CCSHIM" -eq 1 ] || die_precondition "--endpoint applies only to --runner cc-shim (got runner: $RUNNER)"
  # Readiness is the resolver's EXIT CODE (0=ready), NOT a grep of stdout — matching a
  # "ready":true substring could be spoofed by attacker-controlled field content, and the
  # exit code is the resolver's authoritative fail-closed signal (gpt-5.5 R5).
  _ep_json="$("$SELF_DIR/resolve-endpoint.sh" "$ENDPOINT" 2>/dev/null)"; _ep_rc=$?
  if [ "$_ep_rc" -ne 0 ] && [ "$ENDPOINT" = "kimi" ]; then
    die_precondition "cc-shim kimi endpoint not in the endpoint roster (resolve-endpoint kimi rc=$_ep_rc); refusing, with no fallback to the local kimi CLI or the broker (set AUTOPILOT_ENDPOINT_KIMI_URL/_TOKEN)"
  fi
  [ "$_ep_rc" -eq 0 ] || die_precondition "--endpoint '$ENDPOINT' not ready: $(printf '%s' "$_ep_json" | sed -n 's/.*\("missing":\[[^]]*\]\).*/\1/p')"
  _ep_url="$(printf '%s' "$_ep_json" | sed -n 's/.*"base_url":"\([^"]*\)".*/\1/p')"
  BENCH_EP_URL="$_ep_url"
  _ep_tokenv="$(printf '%s' "$_ep_json" | sed -n 's/.*"token_env":"\([^"]*\)".*/\1/p')"
  # fail closed if extraction yielded nothing — never silently fall through to ambient env (R6)
  { [ -n "$_ep_url" ] && [ -n "$_ep_tokenv" ]; } || die_precondition "--endpoint '$ENDPOINT' resolved an empty base_url/token_env"
  case "$_ep_url" in
    */v1|*/v1/)
      _ep_url="${_ep_url%/}"
      _ep_url="${_ep_url%/v1}"
      echo "dispatch-hetero: --endpoint '$ENDPOINT' base_url trailing /v1 stripped (${_ep_url}); the claude CLI appends /v1/messages itself" >&2
      ;;
  esac
  set +x
  export ANTHROPIC_BASE_URL="$_ep_url"
  _cc_file_token=""
  if [[ "$ENDPOINT" =~ ^[A-Za-z0-9_]+$ ]]; then
    _cc_token_var="AUTOPILOT_ENDPOINT_${ENDPOINT^^}_TOKEN"
    _cc_file_var="${_cc_token_var}_FILE"
    if [[ -z "${!_cc_token_var-}" && -n "${!_cc_file_var-}" ]]; then
      _cc_file_token="$(node -e 'const r=require(process.argv[1]).resolveTokenFromFile(process.argv[2],process.env); if(typeof r === "string") process.stdout.write(r); else process.exit(r.error === "missing" ? 2 : 3)' "$SELF_DIR/lib/load-endpoints-env.js" "$ENDPOINT")" || die_precondition "權杖檔權限過寬／讀不到或缺權杖"
    fi
  fi
  ANTHROPIC_AUTH_TOKEN="${!_ep_tokenv:-$_cc_file_token}"
  export -n ANTHROPIC_AUTH_TOKEN
  # Lane gateway: the host is on the same local_gateway_hosts list the CN gate reads.
  # The child must not carry the personal token; the placeholder is applied at the env file.
  LOCAL_LANE_GATEWAY=0
  if [ "${LOCAL_RUNNER:-0}" -eq 1 ]; then
    _listed_gw="$(node "$SELF_DIR/lib/cn-model-dispatch-gate.js" gateway-host --url "$ANTHROPIC_BASE_URL" 2>/dev/null || true)"
    [ "$_listed_gw" = "yes" ] && LOCAL_LANE_GATEWAY=1
    unset _listed_gw
  fi
  # Per-lane gateway token (local seats only). A non-empty file wins over the
  # endpoint key. The bytes stay in ANTHROPIC_AUTH_TOKEN; manifest/result record
  # only which source won. set +x so an ambient trace cannot print the value.
  # Exception: an endpoint the registry marks no_token carries no bearer at all
  # (01MA8JJ0F257SGTV9FGK9PT0Z8: glm_local no_token=true still auth_failed here —
  # the env/lane-file token reached the gateway and was refused).
  if [ "${LOCAL_RUNNER:-0}" -eq 1 ]; then
    GATEWAY_TOKEN_SOURCE="endpoint"
    if local_sandbox_endpoint_no_token "$ENDPOINT"; then
      # no_token endpoint: no token carried, lane identity (x-lane) is the seat proof.
      GATEWAY_TOKEN_SOURCE="no_token"
      CCSHIM_TOKENLESS=1
    else
      _gw_lane="$LOCAL_LANE"
      _gw_dir="${AUTOPILOT_GATEWAY_TOKEN_DIR:-${HOME}/.config/local-llm-gateway/tokens}"
      _gw_file="${_gw_dir}/${_gw_lane}"
      if [ -f "$_gw_file" ] && [ -s "$_gw_file" ]; then
        set +x
        _gw_raw="$(cat "$_gw_file" 2>/dev/null || true)"
        _gw_raw="${_gw_raw#"${_gw_raw%%[![:space:]]*}"}"
        _gw_raw="${_gw_raw%"${_gw_raw##*[![:space:]]}"}"
        if [ -n "$_gw_raw" ]; then
          ANTHROPIC_AUTH_TOKEN="$_gw_raw"
          export -n ANTHROPIC_AUTH_TOKEN
          GATEWAY_TOKEN_SOURCE="lane-file"
        fi
        unset _gw_raw
      fi
      unset _gw_lane _gw_dir _gw_file
    fi
    # Tokenless: a private-range plaintext endpoint, or a loopback one (127.0.0.1, ::1); the local
    # health-probe services carry no bearer (01M99NQP8Z, glm_local resolves as loopback).
    if [ "${CCSHIM_TOKENLESS:-0}" -eq 1 ]; then
      # Registry no_token: the worker must not carry a bearer even if one arrived by env.
      unset ANTHROPIC_AUTH_TOKEN
    elif [[ -z "$ANTHROPIC_AUTH_TOKEN" && "$_ep_json" == *'"token_present":false,'* \
          && ( "$_ep_json" == *'"transport_security":"plaintext_private"'* || "$_ep_json" == *'"transport_security":"loopback"'* ) ]]; then
      CCSHIM_TOKENLESS=1
    fi
  elif local_sandbox_endpoint_no_token "$ENDPOINT" && [ -z "$ANTHROPIC_AUTH_TOKEN" ] && [[ "$_ep_json" == *'"token_present":false,'* ]] \
          && [[ "$_ep_json" == *'"transport_security":"plaintext_private"'* || "$_ep_json" == *'"transport_security":"loopback"'* ]]; then
    # Tokenless when the registry record says no_token (local-sandbox-endpoints.json endpoints.*.no_token).
    CCSHIM_TOKENLESS=1
  fi
  # The resolver's own stderr was discarded above (2>/dev/null keeps stdout the JSON contract);
  # re-surface the one disclosure that must never be silent at dispatch time. NOT gated on
  # DISPATCH_QUIET: that switch silences operational chatter (timeout heads-up), never a
  # security disclosure (review round 1, gpt-5.6-sol).
  case "$_ep_json" in
    *'"transport_security":"plaintext_private"'*)
      echo "dispatch-hetero: --endpoint '$ENDPOINT' is PLAINTEXT to a private-range address ($_ep_url) — bearer and prompts travel unencrypted on this LAN (AUTOPILOT_ENDPOINT_*_TRANSPORT=plaintext-private)" >&2 ;;
  esac
  unset _ep_json _ep_url _ep_tokenv
  # Pre-probe: GET <base>/models (2 s total) before a worker or worktree exists. A down or busy
  # endpoint becomes engine_unavailable at once and the engine's on_engine_unavailable policy decides;
  # nothing is recorded about the endpoint, so the next dispatch probes it afresh.
  # shellcheck source=lib/endpoint-probe.sh
  . "$SELF_DIR/lib/endpoint-probe.sh"
  # PM 01M9FJKVD9 #11: reachability only. An explicit --model stays as written.
  # An omitted --model may adopt the first id /models lists.
  if [ "$MODEL_SUPPLIED" -eq 1 ]; then
    endpoint_preprobe "$ENDPOINT" "$MODEL" pin
  else
    endpoint_preprobe "$ENDPOINT" "$MODEL" ""
  fi
  case "$PROBE_DECISION" in
    unreachable|busy)
      if [ "$PROBE_DECISION" = "busy" ]; then
        redispatch_cloud_default_busy
      fi
      hetero_endpoint_cloud_fallback
      echo "dispatch-hetero: endpoint pre-probe ${ENDPOINT}: ${PROBE_DECISION} (status ${PROBE_STATUS:-none}, ${PROBE_MS:-0} ms, ${PROBE_REASON}); no worker started" >&2
      die_probe_unavailable ;;
    ok)
      # The endpoint serves a different id than the one this run carried: an unpinned run takes the
      # served id (PM 01M9BRXSMN 3: reachability is "lists any model", never a family-name match).
      if [ -n "${PROBE_SERVED_MODEL:-}" ] && [ "$MODEL_SUPPLIED" -eq 0 ]; then
        echo "dispatch-hetero: endpoint pre-probe ${ENDPOINT}: ${MODEL} is not listed; using served model ${PROBE_SERVED_MODEL}" >&2
        MODEL="$PROBE_SERVED_MODEL"
        export AUTOPILOT_REVIEWED_IMPLEMENTER_MODEL="$MODEL"
      fi
      echo "dispatch-hetero: endpoint pre-probe ${ENDPOINT}: ok (status ${PROBE_STATUS}, ${PROBE_MS} ms); served by local endpoint ${ENDPOINT}" >&2 ;;
    "") ;;
    *) echo "dispatch-hetero: endpoint pre-probe ${ENDPOINT}: ${PROBE_DECISION} (${PROBE_REASON}); dispatching to local endpoint ${ENDPOINT}" >&2 ;;
  esac
fi
# Strix bench window: only a worker that really reaches the bench host yields (see bench_window_applies).
if bench_window_applies; then bench_window_wait || exit $?; fi
# Heads-up on stderr ONLY (stdout carries the JSON contract): the implementer run below can
# take many minutes. Under Claude Code's Bash tool the 120s default timeout will SIGTERM it
# (exit 143). Raise BASH_DEFAULT_TIMEOUT_MS (~/.claude/settings.json env) or pass a high
# per-call timeout. Silence with DISPATCH_QUIET=1.
[ -n "${DISPATCH_QUIET:-}" ] || echo "dispatch-hetero: ${RUNNER}/${MODEL} (effort=${EFFORT}) may run for MANY minutes — ensure a high Bash-tool timeout (BASH_DEFAULT_TIMEOUT_MS); the 120s default SIGTERMs long runs." >&2

if [ "$IS_CODEX" -eq 1 ]; then
  _cnf_why="$(codex_no_fast_reason "$MODEL")"
  [ -z "$_cnf_why" ] || die_precondition "codex fast mode is refused: $_cnf_why. Autopilot dispatches Codex without a service_tier override (default tier) and with --disable fast_mode --disable ultrafast_mode."
  CODEX_BIN="$(runner_bin_fallback "$CODEX_BIN")"
  # A path-form --codex-bin (contains /) is feature-detected here in the CALLER cwd but
  # exec'd by the worker AFTER `cd "$WT"` — a RELATIVE path would resolve to a different
  # binary (or fail) inside the worktree. Absolutize it first (POSIX cd/pwd, not realpath)
  # so both resolve the SAME binary. A bare command name (no /) PATH-resolves consistently
  # since the worker inherits the same PATH (gpt-5.5 review).
  case "$CODEX_BIN" in
    */*)
      # Resolve the dir into a var and validate it — inlining `$(cd .. && pwd)/$(basename)`
      # would let a FAILED cd (empty pwd) silently yield `/<basename>` because the `||` sees
      # basename's (successful) exit, not cd's, and could then exec an unintended /codex (gpt-5.5 R2).
      _cb_dir="$(cd "$(dirname "$CODEX_BIN")" 2>/dev/null && pwd)" || true
      [ -n "$_cb_dir" ] || die_precondition "--codex-bin path not resolvable: $CODEX_BIN"
      CODEX_BIN="$_cb_dir/$(basename "$CODEX_BIN")"
      ;;
  esac
  command -v "$CODEX_BIN" >/dev/null 2>&1 || die_precondition "codex binary not found: $CODEX_BIN (install OpenAI Codex, ensure it is in PATH, or pass --codex-bin)"
  # Feature-detect the flag the worker uses. A STALE codex earlier in PATH (e.g. an old
  # npm-global codex in an nvm node's bin, ahead of ~/.local/bin) lacks
  # --dangerously-bypass-hook-trust; without this check it would exit 2 mid-run with a
  # cryptic "unexpected argument" and get MISCLASSIFIED as question_suspected. Fail loud
  # here instead, naming the resolved path + version so the caller fixes PATH / --codex-bin.
  if ! grep -q -- '--dangerously-bypass-hook-trust' < <("$CODEX_BIN" exec --help 2>&1); then
    _cx_path="$(command -v "$CODEX_BIN")"; _cx_ver="$("$CODEX_BIN" --version 2>&1 | head -1)"
    die_precondition "resolved codex ($_cx_path, $_cx_ver) does not support --dangerously-bypass-hook-trust — it is too old / the wrong binary. Update it, fix PATH so the newer codex wins, or pass --codex-bin <path>."
  fi
  # --sandbox read-only: hand the CLI its OWN read-only policy instead of the write bypass.
  # Feature-detected from the same `exec --help` the check above just ran, so a stale codex
  # fails here (loud, with the path) instead of exiting 2 mid-run as question_suspected.
  if [ "$SANDBOX" = "read-only" ]; then
    if ! grep -qE '^\s*-s, --sandbox <' <("$CODEX_BIN" exec --help 2>&1); then
      _cx_path="$(command -v "$CODEX_BIN")"; _cx_ver="$("$CODEX_BIN" --version 2>&1 | head -1)"
      die_precondition "resolved codex ($_cx_path, $_cx_ver) does not accept --sandbox <MODE> — --sandbox read-only needs a codex that lists it in \`codex exec --help\`. Update it, fix PATH, or pass --codex-bin <path>."
    fi
    CODEX_RO_SANDBOX_ARG=(--sandbox read-only)
  fi
  # Every other SANDBOX keeps the write bypass the argv pair carries by default: an empty
  # array would expand to no ${8+"$8"} ${9+"$9"} words and silently drop the bypass.
  if [ "$SANDBOX" != "read-only" ]; then
    CODEX_RO_SANDBOX_ARG=(--dangerously-bypass-approvals-and-sandbox)
  fi
elif [ "$IS_CCSHIM" -eq 1 ]; then
  # Tokenless local endpoint (CCSHIM_TOKENLESS=1 is set only for an --endpoint that resolved to a loopback/private
  # base_url): the child is launched with that ANTHROPIC_BASE_URL and a placeholder bearer, and
  # CLAUDE_CODE_OAUTH_TOKEN is unset, so it can never fall back to the host login. Skip the guard only then.
  if ! { [ "${CCSHIM_TOKENLESS:-0}" -eq 1 ] && [ -n "${ENDPOINT:-}" ] && [ -n "${ANTHROPIC_BASE_URL:-}" ]; }; then _ts_msg="$(token_seat_guard)" || die_precondition "$_ts_msg"; fi
  command -v "claude" >/dev/null 2>&1 || die_precondition "claude binary not found (cc-shim drives the Claude Code CLI)"
  # cc-shim is a base-url SHIM by design: without ANTHROPIC_BASE_URL it would dispatch to
  # vanilla Claude (homogeneous, and burning the user's own quota). Require it + the token.
  [ -n "${ANTHROPIC_BASE_URL:-}" ] || die_precondition "cc-shim requires ANTHROPIC_BASE_URL in env (point it at an Anthropic-compatible endpoint, e.g. https://api.minimax.io/anthropic)"
  # Require ANTHROPIC_AUTH_TOKEN specifically (the bearer token the shim uses), NOT
  # ANTHROPIC_API_KEY: the dispatch deliberately `env -u ANTHROPIC_API_KEY`s so a user's
  # real-Anthropic key can't take precedence over the shim token — so accepting API_KEY
  # here would pass the precondition then leave the run with no usable auth (gpt-5.5 review).
  [ -n "${ANTHROPIC_AUTH_TOKEN:-}" ] || [ "${CCSHIM_TOKENLESS:-0}" -eq 1 ] || die_precondition "cc-shim requires ANTHROPIC_AUTH_TOKEN in env (the shim's bearer token; ANTHROPIC_API_KEY is intentionally NOT used — it is unset before launching claude so it cannot override the shim token)"
  # Endpoint vars are not probed here. sudo env_reset drops them for every runner; only
  # cc-shim needs them, and run_agent writes a 0600 file that the post-drop command reads.
  # The post-condition (AUTOPILOT_ENV_PROBE) refuses if they still do not arrive.
elif [ "$IS_PI" -eq 1 ]; then
  command -v node >/dev/null 2>&1 || die_precondition "node not found (pi runner requires Node for the RPC supervisor)"
  command -v "$PI_BIN" >/dev/null 2>&1 || die_precondition "pi binary not found: $PI_BIN"
  [ -r "$SELF_DIR/lib/pi-rpc-run.js" ] || die_precondition "pi supervisor not found: $SELF_DIR/lib/pi-rpc-run.js"
  _pi_models_json="${PI_MODELS_JSON:-$HOME/.pi/agent/models.json}"
  [ -r "$_pi_models_json" ] || die_precondition "pi models.json not readable: $_pi_models_json"
elif [ "$IS_GROK" -eq 1 ]; then
  GROK_BIN="$(runner_bin_fallback "$GROK_BIN")"
  command -v "$GROK_BIN" >/dev/null 2>&1 || die_precondition "grok binary not found: $GROK_BIN (install xAI Grok Build CLI or pass --grok-bin)"
elif [ "$IS_CURSOR" -eq 1 ]; then
  [ "$CURSOR_LOCAL" -eq 1 ] || command -v "${AUTOPILOT_CURSOR_GROUP_WRAPPER:-sg}" >/dev/null 2>&1 || die_precondition "cursor broker group wrapper not found"
elif [ "$IS_OPENCODE" -eq 1 ]; then
  command -v "$OPENCODE_BIN" >/dev/null 2>&1 || die_precondition "opencode binary not found: $OPENCODE_BIN (install OpenCode CLI or pass --opencode-bin)"
  # The ONE `--version` run of this call (lib/opencode-containment.js picks the v1 or v2 adaptor from
  # it; an unknown major refuses here, before any spend). Reused by the plan call at spawn time.
  _oc_verr="$(mktemp -t dispatch-hetero-opencode-verr-XXXXXX)"
  OPENCODE_VER="$(node "$SELF_DIR/lib/opencode-containment.js" version --bin "$OPENCODE_BIN" 2>"$_oc_verr")" \
    || { _oc_msg="$(cat "$_oc_verr")"; rm -f "$_oc_verr"; die_precondition "opencode version not usable: ${_oc_msg}"; }
  rm -f "$_oc_verr"
elif [ "$IS_KIMI" -eq 1 ]; then
  if [ "$BIN_FLAG_KIMI" -eq 0 ]; then
    _kimi_avail_err="$(mktemp -t dispatch-hetero-kimi-avail-XXXXXX)"
    _kimi_avail_rc=0
    node "$SELF_DIR/lib/cursor-broker-client.js" available kimi >"$_kimi_avail_err" 2>&1 || _kimi_avail_rc=$?
    _kimi_avail_msg="$(sed -n '1p' "$_kimi_avail_err" 2>/dev/null || true)"
    rm -f "$_kimi_avail_err"
    if [ "$_kimi_avail_rc" -eq 2 ]; then
      # A hard client error (e.g. a group that cannot be resolved): surface the client's
      # own message verbatim instead of rephrasing it as quota unavailability.
      [ -n "$_kimi_avail_msg" ] || _kimi_avail_msg="kimi broker availability check failed"
      die_precondition "$_kimi_avail_msg"
    fi
    if [ "$_kimi_avail_rc" -eq 4 ]; then
      [ -n "$_kimi_avail_msg" ] || _kimi_avail_msg="kimi broker socket not accessible: run under the socket's group"
      die_precondition "$_kimi_avail_msg"
    fi
    if [ "$_kimi_avail_rc" -ne 0 ]; then
      _kimi_broker_sock="$(node -e 'process.stdout.write(require(process.argv[1]).brokerConfig("kimi").socket)' "$SELF_DIR/lib/cursor-broker-client.js")" || die_precondition "kimi broker paths not resolvable"
      _kimi_work_root="$(node -e 'process.stdout.write(require(process.argv[1]).brokerConfig("kimi").workRoot)' "$SELF_DIR/lib/cursor-broker-client.js")" || die_precondition "kimi broker paths not resolvable"
      _kimi_sock_dir="$(dirname "$_kimi_broker_sock")"
      # Refuse before any quota is spent or broker contacted: collect every missing path
      # (the socket keeps its unreadable-dir guard; the work root is checked on its own)
      # and name them all on one line.
      _kimi_missing_paths=""
      if [ ! -e "$_kimi_broker_sock" ] && { [ ! -d "$_kimi_sock_dir" ] || [ -x "$_kimi_sock_dir" ]; }; then
        _kimi_missing_paths="$_kimi_broker_sock"
      fi
      [ -d "$_kimi_work_root" ] || _kimi_missing_paths="${_kimi_missing_paths:+${_kimi_missing_paths} }${_kimi_work_root}"
      if [ -n "$_kimi_missing_paths" ]; then
        die_precondition "kimi broker path missing: ${_kimi_missing_paths} (set AUTOPILOT_KIMI_BROKER_SOCK/AUTOPILOT_KIMI_BROKER_WORK_ROOT, configure ${AUTOPILOT_BROKER_PATHS_FILE:-${XDG_CONFIG_HOME:-$HOME/.config}/autopilot/broker-paths.json}, or use --kimi-bin for the local CLI)"
      fi
      _qwc_json="$(node "$SELF_DIR/quota-wait-check.js" --engine kimi --json 2>/dev/null || true)"
      _qwc_verdict="$(node -e 'try{const d=JSON.parse(process.argv[1]);process.stdout.write(d.verdict||"unknown")}catch{process.stdout.write("unknown")}' "$_qwc_json" 2>/dev/null || echo "unknown")"
      _qwc_reading="$(node -e 'try{const d=JSON.parse(process.argv[1]);process.stdout.write(d.reading_line||"")}catch{}' "$_qwc_json" 2>/dev/null || true)"
      if [ "$_qwc_verdict" = "has_quota" ]; then
        printf '[quota-wait-check] kimi has_quota (%s); proceeding without quota wait\n' "$_qwc_reading" >&2
      elif [ "$_qwc_verdict" = "exhausted" ]; then
        [ -n "$_qwc_reading" ] && printf '%s\n' "$_qwc_reading" >&2
        die_precondition "kimi broker unavailable or quota exhausted${_qwc_reading:+ ($_qwc_reading)}"
      else
        die_precondition "kimi broker unavailable (quota status unknown; not claiming exhausted)"
      fi
    fi
    command -v "${AUTOPILOT_KIMI_GROUP_WRAPPER:-sg}" >/dev/null 2>&1 || die_precondition "kimi broker group wrapper not found"
    # The kimi broker only accepts a worktree under its own work root (it realpath-checks the path
    # before spawning). Without a caller-pinned --worktree-parent, default the parent to the work
    # root (env seam, else the client's deployment default); an explicit --worktree-parent is
    # left untouched. A missing work root with a live broker is refused here, after the
    # availability refusal above has had first say on the missing-path message.
    if [ -z "$WORKTREE_PARENT" ] && [ -z "$REUSE_WORKTREE" ]; then
      WORKTREE_PARENT="$(node -e 'process.stdout.write(require(process.argv[1]).brokerConfig("kimi").workRoot)' "$SELF_DIR/lib/cursor-broker-client.js")" \
        || die_precondition "kimi work root not resolvable"
      [ -d "$WORKTREE_PARENT" ] || die_precondition "kimi work root is not a directory: $WORKTREE_PARENT (set AUTOPILOT_KIMI_BROKER_WORK_ROOT, or pass --worktree-parent)"
    fi
  else
  _kimi_stop="$(node "$SELF_DIR/lib/kimi-local-stop.js" check 2>&1)" || die_precondition "$_kimi_stop"
  command -v "$KIMI_BIN" >/dev/null 2>&1 || die_precondition "kimi binary not found: $KIMI_BIN (install Kimi Code CLI or pass --kimi-bin)"
  fi
elif [ "$IS_QODER" -eq 1 ]; then
  # command -v only. runner_bin_fallback would resolve the host install; tests pass --qoder-bin.
  command -v "$QODER_BIN" >/dev/null 2>&1 || die_precondition "qoder binary not found: $QODER_BIN (install Qoder CLI CN or pass --qoder-bin)"
elif [ "$IS_CNATIVE" -eq 1 ]; then
  # claude-native implementer: first-party Claude on the owner's native auth. Gated by a ONE-TIME owner
  # confirmation recorded in ~/.autopilot/config.json (implementer_claude_native.confirmed_at). There is
  # deliberately no flag/env on this command line that grants it — depth 0 asks the owner once, then runs
  # `node scripts/run-approval.js confirm-claude-native`. Checked BEFORE the binary so a refusal never spawns.
  node "$SELF_DIR/run-approval.js" claude-native-status >/dev/null 2>&1 \
    || die_precondition "--runner claude-native needs a one-time owner confirmation: depth 0 must ask the owner once (first-party Claude implementer on native auth), and after a yes run 'node scripts/run-approval.js confirm-claude-native'. No flag on this command grants it."
  _ts_msg="$(token_seat_guard)" || die_precondition "$_ts_msg"
  command -v claude >/dev/null 2>&1 || die_precondition "claude binary not found (claude-native drives the Claude Code CLI)"
  case "$(cnative_account_state)" in
    active) : ;;  # G37: the account registry is the only auth; the seeded .credentials.json path is not touched
    legacy)
      # Fail closed pre-spend: the child gets ONLY a seeded copy of .credentials.json, so it must exist.
      node "$SELF_DIR/lib/seed-claude-config.js" --check \
        || die_precondition "claude-native refused: source .credentials.json is missing/unreadable (see seed-claude-config message above); the child is never given the real claude config dir"
      ;;
    *) die_precondition "claude-native refused: the account registry exists but is not usable, or its env-check output is unrecognised (node scripts/claude-account.js env-check --any); nothing was spawned" ;;
  esac
else
  AGY_BIN="$(runner_bin_fallback "$AGY_BIN")"
  command -v "$AGY_BIN" >/dev/null 2>&1 || die_precondition "agy binary not found: $AGY_BIN (install Antigravity CLI or pass --agy-bin)"
fi

# T5: a --fleet-task already landed on origin/develop does not get a new branch.
fleet_task_preflight() {
  [ "${FLEET_TASK_CLI:-0}" -eq 1 ] || return 0
  _pf_warn() {
    if [ -n "$PREFLIGHT_WARNING" ]; then
      PREFLIGHT_WARNING="${PREFLIGHT_WARNING}; $1"
    else
      PREFLIGHT_WARNING="$1"
    fi
  }
  _pf_refuse() {
    # $1 reason  $2 hint  $3 merged_commit (empty omits the field)
    node -e '
      const o = { status: "refused", reason: process.argv[1], fleet_task: process.argv[2], hint: process.argv[3] };
      if (process.argv[4]) o.merged_commit = process.argv[4];
      process.stdout.write(JSON.stringify(o) + "\n");
    ' "$1" "$FLEET_TASK_ARG" "$2" "${3:-}"
    record_task_fail_line "$1" "" "$1"
    exit 3
  }
  local repo merged_out merged_rc parsed kind sha
  # This checkout only. A leaked GIT_DIR must not make origin/develop mean another repo.
  repo="$(env -u GIT_DIR -u GIT_WORK_TREE git rev-parse --show-toplevel 2>/dev/null || true)"
  [ -n "$repo" ] || repo="."
  merged_out="$(node "$SELF_DIR/check-fleet-task-merged.js" "$FLEET_TASK_ARG" --repo-root "$repo" --target origin/develop --json 2>/dev/null)"
  merged_rc=$?
  parsed="$(printf '%s' "$merged_out" | node -e '
    let s = "";
    process.stdin.on("data", (d) => { s += d; });
    process.stdin.on("end", () => {
      try {
        const j = JSON.parse(s);
        const sha = Array.isArray(j.commits) && j.commits.length ? String(j.commits[0]) : "";
        process.stdout.write((j.merged === true ? "merged" : "clear") + "\t" + sha);
      } catch (e) {
        process.stdout.write("bad");
      }
    });
  ')"
  kind="${parsed%%$'\t'*}"
  sha="${parsed#*$'\t'}"
  [ "$sha" = "$parsed" ] && sha=""
  if [ "$merged_rc" -eq 3 ] && [ "$kind" = "merged" ] && [ -n "$sha" ]; then
    if [ "$ALLOW_MERGED" -eq 1 ]; then
      :
    else
      _pf_refuse "already_merged" "已合併／已上線，請讀回；同單後續修正請加 --allow-merged" "$sha"
    fi
  elif [ "$merged_rc" -eq 0 ] && [ "$kind" = "clear" ]; then
    :
  else
    _pf_warn "check-fleet-task-merged 無法判斷（rc ${merged_rc}），照常派工"
  fi

}

fleet_task_preflight

# --- ticket prefetch for a sandboxed read-only dispatch, shared by codex and cc-shim.
# Covers both read-only shapes the rail can hand a worker:
#   codex   (--fleet-readonly --sandbox read-only): codex's OWN CLI policy blocks writes and the
#           seat has no broker to reach the courier through.
#   cc-shim (--fleet-readonly --sandbox bwrap, incl. the --runner local shorthand): the worker
#           reads the ticket through the read-only broker at runtime, but the rail still puts the
#           ticket at the head of the prompt so the worker never spends a turn calling fleet.
# Either way the rail reads the ticket OUTSIDE the worker's sandbox, before the worker starts, and
# puts the text at the head of the prompt. Fail closed: a ticket that cannot be read is a refusal,
# never a dispatch of a worker with nothing to check. Every refusal carries a "; hint:" line. The
# bytes are `fleet task show` / `fleet task done-when ... show` stdout verbatim — no config,
# credential or transcript file is read for them.
CODEX_TICKET_PREFETCH_FILE=""   # the prefetched ticket text; init early above, reaped by abort_dispatch
prefetch_ticket_into_prompt() {
  [ "$FLEET_READONLY" -eq 1 ] || return 0
  # The gate is the pair (--fleet-readonly + a sandboxed read-only seat): codex read-only, or a
  # cc-shim hand (explicit --runner cc-shim or --runner local, which resolves to cc-shim + bwrap
  # before this point). Every live cc-shim + --fleet-readonly combination is SANDBOX=bwrap: off is
  # refused earlier and read-only is codex-only, so no sandbox value is re-checked here.
  { [ "$SANDBOX" = "read-only" ] || [ "${IS_CCSHIM:-0}" -eq 1 ]; } || return 0
  local task="${FLEET_TASK_ARG:-${HETERO_FLEET_TASK_ID:-${AUTOPILOT_FLEET_TASK:-}}}"
  [ -n "$task" ] || die_precondition "cannot prefetch ticket for sandboxed readonly dispatch (no --fleet-task / AUTOPILOT_FLEET_TASK); hint: pass --fleet-task <id> or export AUTOPILOT_FLEET_TASK so the rail knows which ticket to read"
  local fleet_bin
  fleet_bin="${AUTOPILOT_FLEET_BIN:-${FLEET_BIN:-fleet}}"
  command -v "$fleet_bin" >/dev/null 2>&1 || die_precondition "cannot prefetch ticket for sandboxed readonly dispatch (${fleet_bin} is not on PATH); hint: put the fleet CLI on PATH (or point AUTOPILOT_FLEET_BIN at it) — the rail reads the ticket outside the worker sandbox before dispatch"
  local out rc done_out done_rc
  out="$(timeout 20 "$fleet_bin" task show "$task")"
  rc=$?
  [ "$rc" -eq 0 ] || die_precondition "cannot prefetch ticket for sandboxed readonly dispatch (fleet task show ${task} exited ${rc}); hint: check the ticket is open and the courier is reachable (fleet task show ${task}), then rerun"
  # done_when is an optional second read: a fleet without the subcommand must not block the
  # dispatch (the task text alone is the ticket), so only a success is appended.
  done_out="$(timeout 20 "$fleet_bin" task done-when "$task" show 2>/dev/null)"
  done_rc=$?
  CODEX_TICKET_PREFETCH_FILE="$(mktemp -t 'dispatch-hetero-codex-ticket-XX''XX''XX')" \
    || die_precondition "cannot prefetch ticket for sandboxed readonly dispatch (could not create the prompt temp); hint: free space in TMPDIR and rerun"
  {
    printf '## 原單內容（派工端預先取得，唯讀）\n\n'
    printf '%s\n' "$out"
    if [ "$done_rc" -eq 0 ]; then
      printf '\n### 驗收條件（fleet task done-when %s show）\n\n' "$task"
      printf '%s\n' "$done_out"
    fi
  } >> "$CODEX_TICKET_PREFETCH_FILE" \
    || die_precondition "cannot prefetch ticket for sandboxed readonly dispatch (could not write the prompt temp); hint: free space in TMPDIR and rerun"
  chmod 600 "$CODEX_TICKET_PREFETCH_FILE" 2>/dev/null || true
  return 0
}

prefetch_ticket_into_prompt

# C6 (Fleet-Task 01MA1HY7AEYEPF35RGCFV7XERG): record-only write-mode comparison. Runs here —
# after runner resolution (set_runner_flags) and the sandbox-pair preconditions, before any
# worktree — so the manifest carries mode_mismatch from the pre-dispatch write onward.
# RECORD-only: a mismatch never refuses, never changes an exit code.
dispatch_record_write_mode_mismatch

# Non-Claude worker Claude-home deny sandbox (Fleet-Task: 01M99NQP8Z2JJ1959P3G58A98J):
# fail closed before creating any worktree when bwrap is unavailable on PATH.
# shellcheck source=lib/nonclaude-home-deny.sh
source "$SELF_DIR/lib/nonclaude-home-deny.sh"
if ! nonclaude_home_deny_prepare "$(current_runner_name)" "$MODEL" "${DISPATCH_RUN_ID:-}" \
    --protect "$(pwd)"; then
  die_precondition "$NONCLAUDE_HOME_DENY_ERR"
fi

# lev-trgap1 gap 3: BASE is resolved in the repository it names, not wherever this
# process happens to sit. --repo-root (the consuming clone) wins when given — a base
# that exists only there (a local branch, a short sha of one of its commits) must
# resolve against it, never against the caller's cwd or this script's own checkout.
# Without --repo-root the historical cwd behaviour stands.
base_repo_git() {
  if [ -n "$REPO_ROOT" ]; then git -C "$REPO_ROOT" "$@"; else git "$@"; fi
}
base_repo_git rev-parse --git-dir >/dev/null 2>&1 || die_precondition "not inside a git repository"
# Explicit branch names prefer the freshly fetched origin branch.
resolve_explicit_base() {
  if [ "$BASE_SUPPLIED" -eq 1 ] && [ "$BASE" != HEAD ] && [[ "$BASE" != origin/* ]] \
     && [[ ! "$BASE" =~ ^[[:xdigit:]]{7,}$ ]]; then
    if ! base_repo_git check-ref-format "refs/heads/$BASE" >/dev/null 2>&1; then
      printf '{"status":"refused","reason":"base_branch_not_found","base":"%s"}\n' "$(_flat_json_escape "$BASE")"
      return 1
    elif base_repo_git fetch origin "+refs/heads/$BASE:refs/remotes/origin/$BASE" >/dev/null 2>&1 \
       && base_repo_git rev-parse --verify --quiet "refs/remotes/origin/$BASE^{commit}" >/dev/null; then
      BASE="origin/$BASE"
    elif base_repo_git rev-parse --verify --quiet "refs/heads/$BASE^{commit}" >/dev/null; then
      printf 'dispatch-hetero: base %s not on origin; using local branch\n' "$BASE" >&2
    else
      printf '{"status":"refused","reason":"base_branch_not_found","base":"%s"}\n' "$(_flat_json_escape "$BASE")"
      return 1
    fi
  fi
}
resolve_explicit_base || exit 1
# Default base only: a stale or diverged local `develop` (behind the remote, or holding unpushed
# merges) must not seed the worktree or the tip-verify baseline. Fetch once (best effort); when the
# fetch succeeds the remote is authoritative, else origin/develop is used only if local develop is
# an ancestor of it. An explicit --base, a contract base and repos without origin keep their ref.
# default_base_ref — the repo's own default branch when the built-in `develop` default does not
# exist here (no local and no origin develop): origin/HEAD's target (origin/ prefix stripped),
# then main, then master. Prints nothing when none of them resolves. Only ever called for the
# default: an explicit --base and a contract base keep their ref untouched.
default_base_ref() {
  local sym="" cand=""
  sym="$(base_repo_git symbolic-ref --short refs/remotes/origin/HEAD 2>/dev/null || true)"
  sym="${sym#origin/}"
  [ -n "$sym" ] || sym=""
  for cand in "$sym" main master; do
    [ -n "$cand" ] || continue
    base_repo_git rev-parse --verify --quiet "${cand}^{commit}" >/dev/null 2>&1 && { printf '%s' "$cand"; return 0; }
  done
  return 0
}
if [ "$BASE_SUPPLIED" -eq 0 ] && [ "$BASE" = "develop" ] \
   && base_repo_git remote get-url origin >/dev/null 2>&1; then
  _base_fetched=0
  # timeout(1) execs an external binary and cannot run the base_repo_git bash function — a
  # `timeout 30 base_repo_git fetch` no-ops silently (the stderr is /dev/null) and the fetch
  # never happens, so the default base can start from a stale commit. Call git directly with
  # the same -C "$REPO_ROOT" selection base_repo_git would have made, so the default-base
  # fetch actually runs (and stays bounded to 30s). lev-trgap3: the EXPLICIT develop refspec,
  # not a bare branch fetch — a bare `fetch origin develop` honors remote.origin.fetch, so a
  # remote whose fetch config tracks only main would leave origin/develop stale (or never
  # create it) and the default base would silently start from the wrong commit.
  if [ -n "$REPO_ROOT" ]; then
    timeout 30 git -C "$REPO_ROOT" fetch origin +refs/heads/develop:refs/remotes/origin/develop >/dev/null 2>&1 && _base_fetched=1
  else
    timeout 30 git fetch origin +refs/heads/develop:refs/remotes/origin/develop >/dev/null 2>&1 && _base_fetched=1
  fi
  if base_repo_git rev-parse --verify --quiet "refs/remotes/origin/develop^{commit}" >/dev/null \
     && { [ "$_base_fetched" -eq 1 ] \
          || base_repo_git merge-base --is-ancestor "refs/heads/develop" "refs/remotes/origin/develop" 2>/dev/null; }; then
    BASE="origin/develop"
  fi
fi
# The built-in default names a branch this repo may not have. Fall back to the repo's own default
# branch instead of dying on a repo whose trunk is main/master.
if [ "$BASE_SUPPLIED" -eq 0 ] && [ "$BASE" = "develop" ] \
   && ! base_repo_git rev-parse --verify --quiet "develop^{commit}" >/dev/null 2>&1; then
  _base_default="$(default_base_ref)"
  [ -n "$_base_default" ] || _base_default=""
  if [ -n "$_base_default" ]; then
    printf 'dispatch-hetero: NOTE — no develop in this repo; using default branch %s as base\n' "$_base_default" >&2
    BASE="$_base_default"
  fi
  unset _base_default
fi
base_repo_git rev-parse --verify --quiet "$BASE" >/dev/null \
  || die_precondition "base ref not found: $BASE — hint: pass --base <ref> that exists in this repo (git branch -a), or create develop; the repo has no origin/HEAD, main or master either"
BASE_SHA="$(base_repo_git rev-parse "$BASE")"

# Lane hook: resolve the receipt path now that the run identity is final (DISPATCH_RUN_ID is set
# above; LANE_ATTEMPT_ID/--lane-runs were validated after the arg loop). Empty = no hook flags.
# (Informational only — the hook resolves its own receipt dir via _lane_hook_state_dir; the
# marker-process finality check lives at the hook and persist sites, not here.)
if [ -n "$AFTER_RUN_CMD" ] && [ "$AFTER_RUN_REEXEC" -eq 0 ]; then
  AFTER_RUN_RECEIPT="$LANE_RUNS_DIR/$DISPATCH_RUN_ID/$LANE_ATTEMPT_ID/after-run.json"
fi

# Mandatory whenever an active Mission/root work order exists under git-common-dir,
# or when durable/checkpoint/reconcile inputs are present. Cannot be disabled by
# omitting continuation env when work orders exist — absence/stale/forged reconcile
# receipts fail closed before branch/worktree/runner effects.
if [ -z "$CONTINUATION_CHECKPOINT" ] && [ -n "${AUTOPILOT_CONTINUATION_CHECKPOINT:-}" ]; then
  CONTINUATION_CHECKPOINT="$AUTOPILOT_CONTINUATION_CHECKPOINT"
fi
if [ -z "$CONTINUATION_DURABLE" ] && [ -n "${AUTOPILOT_CONTINUATION_DURABLE:-}" ]; then
  CONTINUATION_DURABLE="$AUTOPILOT_CONTINUATION_DURABLE"
fi
# Prefer mission root over worktree/lineage/root/run (exact Mission identity wins).
_cont_root="${AUTOPILOT_MISSION_ROOT_RUN_ID:-${WORKTREE_ROOT_RUN_ID:-${LINEAGE_ROOT:-${AUTOPILOT_ROOT_RUN_ID:-${RUN_ID:-}}}}}"
_cont_common="$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null || true)"
_cont_has_wo=0
_cont_wo_claimed=""
# Mission / reconcile paths require root_run_id (never global scan, never silent miss).
if [ -z "$_cont_root" ] && { [ -n "${AUTOPILOT_MISSION_ROOT_RUN_ID:-}" ] \
    || [ -n "${AUTOPILOT_RECONCILE_RECEIPT:-}" ] \
    || [ "${AUTOPILOT_CONTINUATION_STRICT:-0}" = "1" ]; }; then
  die_precondition "root_run_id mandatory for continuation/mission reconcile enumeration"
fi
if [ -n "$_cont_common" ] && [ -n "$_cont_root" ]; then
  # Exact-root enumerate under fail-closed semantics — never `|| echo 0` on errors.
  # The managed engine owns a controller Work Order under the campaign root.
  # That record is controller authority, not an implementer continuation claim;
  # counting it here makes the child runner demand a reconcile receipt for the
  # very dispatch that created the controller (and blocks before model spend).
  # Keep this in lockstep with the engine-side continuation admission filter.
  _cont_has_wo="$(node -e '
const wo=require(process.argv[1]);
try {
  const n=wo.listNonterminalWorkOrders(process.argv[2], process.argv[3])
    .filter((entry) => !(entry && entry.work_order && entry.work_order.role === "controller"));
  process.stdout.write(n.length>0?"1":"0");
} catch (e) {
  process.stderr.write(String(e && e.message || e));
  process.exit(2);
}
' "$SELF_DIR/../src/engine/work-order.js" "$_cont_common" "$_cont_root")" || {
    die_precondition "work order root enumeration failed closed for root=$_cont_root"
  }
  case "$_cont_has_wo" in
    0|1) ;;
    *) die_precondition "work order root enumeration returned invalid result" ;;
  esac
fi
if [ -n "$CONTINUATION_CHECKPOINT" ] || [ -n "$CONTINUATION_DURABLE" ] \
    || [ "${AUTOPILOT_CONTINUATION_STRICT:-0}" = "1" ] \
    || [ -n "${AUTOPILOT_RECONCILE_RECEIPT:-}" ] \
    || [ "$_cont_has_wo" = "1" ] \
    || [ -n "${AUTOPILOT_MISSION_ROOT_RUN_ID:-}" ]; then
  _cont_args=(admit)
  if [ -n "$CONTINUATION_CHECKPOINT" ]; then
    [ -r "$CONTINUATION_CHECKPOINT" ] \
      || die_precondition "continuation checkpoint not readable: $CONTINUATION_CHECKPOINT"
    _cont_args+=(--checkpoint "$CONTINUATION_CHECKPOINT")
  fi
  if [ -n "$CONTINUATION_DURABLE" ]; then
    [ -r "$CONTINUATION_DURABLE" ] \
      || die_precondition "continuation durable tracker not readable: $CONTINUATION_DURABLE"
    _cont_args+=(--durable "$CONTINUATION_DURABLE")
  fi
  [ -n "$_cont_root" ] && _cont_args+=(--root-run-id "$_cont_root")
  [ -n "$BRANCH" ] && _cont_args+=(--branch "$BRANCH")
  [ -n "${STAGE:-}" ] && _cont_args+=(--stage "$STAGE" --graph-node "${STAGE}")
  [ -n "$BASE_SHA" ] && _cont_args+=(--base-sha "$BASE_SHA")
  [ -n "${MANIFEST_DIR_PATH:-}" ] && _cont_args+=(--manifest-dir "$MANIFEST_DIR_PATH")
  _cont_args+=(--git-cwd "$(pwd)")
  _cont_args+=(--owner-pid "$$")
  if [ "${AUTOPILOT_CONTINUATION_STRICT:-0}" = "1" ] || [ "$_cont_has_wo" = "1" ]; then
    _cont_args+=(--strict-match)
  fi
  if [ "$_cont_has_wo" = "1" ] || [ -n "${AUTOPILOT_MISSION_ROOT_RUN_ID:-}" ]; then
    _cont_args+=(--require-reconcile --mission-active)
  fi
  if [ -n "${AUTOPILOT_RECONCILE_RECEIPT:-}" ]; then
    [ -r "${AUTOPILOT_RECONCILE_RECEIPT}" ] \
      || die_precondition "reconcile receipt not readable: ${AUTOPILOT_RECONCILE_RECEIPT}"
    _cont_args+=(--reconcile-receipt "${AUTOPILOT_RECONCILE_RECEIPT}")
  fi
  if [ -n "${AUTOPILOT_TERMINAL_RECEIPT:-}" ]; then
    _cont_args+=(--terminal-receipt "${AUTOPILOT_TERMINAL_RECEIPT}")
  fi
  if [ -n "${AUTOPILOT_CONTINUATION_NARRATIVE:-}" ]; then
    _cont_args+=(--narrative "$AUTOPILOT_CONTINUATION_NARRATIVE")
  fi
  if [ -n "$CONTINUATION_DURABLE" ] || [ "$_cont_has_wo" = "1" ] \
      || [ -n "${AUTOPILOT_MISSION_ROOT_RUN_ID:-}" ]; then
    _cont_args+=(--create-work-order)
  fi
  _cont_json="$(node "$SELF_DIR/compaction-rehydrate.js" "${_cont_args[@]}" 2>/dev/null || true)"
  _cont_status="$(printf '%s' "$_cont_json" | jq -r '.status // empty' 2>/dev/null || true)"
  _cont_action="$(printf '%s' "$_cont_json" | jq -r '.action // empty' 2>/dev/null || true)"
  if [ -z "$_cont_json" ] || [ -z "$_cont_status" ]; then
    die_precondition "continuation admission failed closed (no admission result)"
  fi
  if [ "$_cont_status" = "reject" ] || [ "$_cont_status" = "not_found" ]; then
    _cont_reason="$(printf '%s' "$_cont_json" | jq -r '.reason // .reason_code // "continuation admission rejected"' 2>/dev/null || true)"
    die_precondition "continuation admission: ${_cont_reason:-rejected}"
  fi
  if [ "$_cont_action" = "attach_active" ] || [ "$_cont_action" = "attach_existing" ] \
      || [ "$_cont_action" = "consume_terminal" ] || [ "$_cont_action" = "resume_terminal" ]; then
    if [ -n "$_cont_common" ] && [ -n "$_cont_root" ]; then
      _cont_term="$(printf '%s' "$_cont_json" | jq -r '.terminal_status // empty' 2>/dev/null || true)"
      _cont_hb_args=(heartbeat --git-cwd "$(pwd)" --root-run-id "$_cont_root"
        --graph-node "${STAGE:-implement}" --attempt 1 --owner-pid "$$")
      if [ "$_cont_action" = "consume_terminal" ] || [ "$_cont_action" = "resume_terminal" ]; then
        _cont_hb_args+=(--terminal-status "${_cont_term:-aborted}" --disposition consumed)
      fi
      # Shell lifecycle/heartbeat failures fail closed (except not_found when no WO).
      _cont_hb_json="$(node "$SELF_DIR/compaction-rehydrate.js" "${_cont_hb_args[@]}" 2>/dev/null)" || {
        die_precondition "work order lifecycle heartbeat failed closed"
      }
      _cont_hb_st="$(printf '%s' "$_cont_hb_json" | jq -r '.status // empty' 2>/dev/null || true)"
      _cont_hb_rc="$(printf '%s' "$_cont_hb_json" | jq -r '.reason_code // empty' 2>/dev/null || true)"
      if [ -z "$_cont_hb_st" ] || { [ "$_cont_hb_st" = "reject" ] && [ "$_cont_hb_rc" != "not_found" ]; }; then
        die_precondition "work order lifecycle heartbeat failed: ${_cont_hb_rc:-reject}"
      fi
    fi
    _cont_phase="$(printf '%s' "$_cont_json" | jq -r '.phase_cursor // empty' 2>/dev/null || true)"
    _cont_commit="$(printf '%s' "$_cont_json" | jq -r '.accepted_commit // empty' 2>/dev/null || true)"
    _cont_run="$(printf '%s' "$_cont_json" | jq -r '.attached_run_id // empty' 2>/dev/null || true)"
    _cont_next="$(printf '%s' "$_cont_json" | jq -r '.next_action // empty' 2>/dev/null || true)"
    _cont_auth_root="$(printf '%s' "$_cont_json" | jq -r '.root_run_id // empty' 2>/dev/null || true)"
    [ -z "$_cont_auth_root" ] && _cont_auth_root="$_cont_root"
    if [ "$_cont_commit" = "none" ] || [ -z "$_cont_commit" ]; then
      _cont_commit_json="null"
    else
      _cont_commit_json="\"$(_flat_json_escape "$_cont_commit")\""
    fi
    _cont_out_status="attached"
    if [ "$_cont_action" = "consume_terminal" ] || [ "$_cont_action" = "resume_terminal" ]; then
      _cont_out_status="consumed"
    fi
    printf '{ "status": "%s", "runner": "continuation-admission", "model": null, "branch": "%s", "base": "%s", "commit": %s, "files_changed": 0, "insertions": 0, "deletions": 0, "worktree": null, "agent_log": null, "error": null, "skill_mode_effective": "%s", "skills_injected": %s, "run_id": %s, "root_run_id": %s, "phase_cursor": %s, "next_action": %s, "duplicate_dispatch": 0, "continuation_admission": %s, "duplex": null }\n' \
      "$_cont_out_status" \
      "$(_flat_json_escape "$BRANCH")" \
      "$(_flat_json_escape "$BASE")" \
      "$_cont_commit_json" \
      "$(_flat_json_escape "${EFFECTIVE_SKILL_MODE:-off}")" \
      "${SKILLS_INJECTED_JSON:-[]}" \
      "$([ -n "$_cont_run" ] && printf '"%s"' "$(_flat_json_escape "$_cont_run")" || echo null)" \
      "$([ -n "$_cont_auth_root" ] && printf '"%s"' "$(_flat_json_escape "$_cont_auth_root")" || echo null)" \
      "$([ -n "$_cont_phase" ] && printf '"%s"' "$(_flat_json_escape "$_cont_phase")" || echo null)" \
      "$([ -n "$_cont_next" ] && printf '"%s"' "$(_flat_json_escape "$_cont_next")" || echo null)" \
      "$_cont_json"
    exit 0
  fi
  if [ "$_cont_action" = "dispatch_new" ] && [ -n "$_cont_common" ] && [ -n "$_cont_root" ]; then
    _CONT_WO_CLAIMED_ROOT="$_cont_root"
    _CONT_WO_CLAIMED_STAGE="${STAGE:-implement}"
    _cont_hb_json="$(node "$SELF_DIR/compaction-rehydrate.js" heartbeat --git-cwd "$(pwd)" \
      --root-run-id "$_cont_root" --graph-node "${STAGE:-implement}" --attempt 1 \
      --owner-pid "$$" --runner self 2>/dev/null)" || {
      die_precondition "work order lifecycle heartbeat failed closed before dispatch effects"
    }
    _cont_hb_st="$(printf '%s' "$_cont_hb_json" | jq -r '.status // empty' 2>/dev/null || true)"
    _cont_hb_rc="$(printf '%s' "$_cont_hb_json" | jq -r '.reason_code // empty' 2>/dev/null || true)"
    if [ -z "$_cont_hb_st" ] || { [ "$_cont_hb_st" = "reject" ] && [ "$_cont_hb_rc" != "not_found" ]; }; then
      die_precondition "work order lifecycle heartbeat failed: ${_cont_hb_rc:-reject}"
    fi
  fi
  unset _cont_args _cont_json _cont_status _cont_action _cont_reason \
    _cont_phase _cont_commit _cont_run _cont_next _cont_commit_json _cont_auth_root \
    _cont_has_wo _cont_out_status _cont_term _cont_hb_args \
    _cont_hb_json _cont_hb_st _cont_hb_rc _cont_wo_claimed _cont_root _cont_common
fi

# AUTOPILOT_TIP_VERIFY_GRACE_FILE is a test-only knob: path of the grace list.
# Unset, the rail reads scripts/lib/tip-verify-grace.json next to this script.
# Not a user setting. A missing or unreadable file counts as an empty list.
tip_verify_grace_file() {
  if [ -n "${AUTOPILOT_TIP_VERIFY_GRACE_FILE:-}" ]; then
    printf '%s' "${AUTOPILOT_TIP_VERIFY_GRACE_FILE}"
  else
    printf '%s' "$SELF_DIR/lib/tip-verify-grace.json"
  fi
}

tip_verify_grace_len() {
  node -e 'const m=require(process.argv[1]); process.stdout.write(String(m.graceRepoCount(process.argv[2])))' \
    "$SELF_DIR/lib/tip-verify-repo-default.js" "$(tip_verify_grace_file)" 2>/dev/null || printf '0'
}

tip_verify_repo_name() {
  local url="" top=""
  url="$(git remote get-url origin 2>/dev/null || true)"
  top="$(git rev-parse --show-toplevel 2>/dev/null || true)"
  node -e 'const m=require(process.argv[1]); process.stdout.write(m.repoName(process.argv[2] || "", process.argv[3] || ""))' \
    "$SELF_DIR/lib/tip-verify-repo-default.js" "$url" "$top" 2>/dev/null || true
}

tip_verify_no_source() {
  local repo_name=""
  repo_name="$(tip_verify_repo_name)"
  printf '%s\n' "dispatch-hetero: tip verify: ${repo_name} has no default test command; add a fenced bash block under ## Test Command in .claude/quality-gate-config.md (or a fenced block under ## Acceptance in the brief); the tip is not re-verified" >&2
  TIP_VERIFY_SKIP=1
  TIP_VERIFY_RESULT_JSON='"no_source"'
}

tip_verify_refuse() {
  die_precondition "no tip-verify command: pass --verify-cmd, or put acceptance commands in a fenced block under ## Acceptance, or set a fenced or whole-line command under ## Test Command in .claude/quality-gate-config.md, or pass --no-verify-tip"
}

# resolve_tip_verify_commands — pick the command list before the worker starts.
# Strict contract keeps its own acceptance path and emits no tip_verify field.
# Defined above the call: bash runs this file top to bottom.
resolve_tip_verify_commands() {
  if [ "${STRICT_CONTRACT:-0}" -eq 1 ]; then
    return 0
  fi
  if [ "${NO_VERIFY_TIP:-0}" -eq 1 ]; then
    TIP_VERIFY_SKIP=1
    TIP_VERIFY_RESULT_JSON='"skipped_by_flag"'
    return 0
  fi
  # Host-level default: an explicit --verify-cmd (the next block) still wins.
  if [ "${#VERIFY_CMDS[@]}" -eq 0 ]; then
    local _host_tv_mode=""
    _host_tv_mode="$(host_tip_verify_mode || true)"
    if [ "$_host_tv_mode" = skip ]; then
      TIP_VERIFY_SKIP=1
      TIP_VERIFY_RESULT_JSON='"skipped_by_host"'
      printf '%s\n' "dispatch-hetero: tip verify skipped by host setting dispatch.tip_verify=skip (unverified)" >&2
      return 0
    fi
  fi
  if [ "${#VERIFY_CMDS[@]}" -gt 0 ]; then
    TIP_VERIFY_SOURCE="flag"
    TIP_VERIFY_CMDS_JSON="$(node -e 'process.stdout.write(JSON.stringify(process.argv.slice(1)))' -- "${VERIFY_CMDS[@]}")" \
      || die_precondition "cannot encode --verify-cmd list"
    return 0
  fi
  local extracted="" extract_rc=0 repo_root="" cfg_line=""
  if [ -n "${PROMPT_FILE:-}" ] && [ -r "$PROMPT_FILE" ]; then
    extracted="$(node - "$PROMPT_FILE" <<'NODE'
const fs = require("fs");
const text = fs.readFileSync(process.argv[2], "utf8");
function executableLooking(cmd) {
  const trimmed = String(cmd).trim();
  if (!trimmed || trimmed.startsWith("#")) return false;
  const token = trimmed.split(/\s+/)[0];
  if (token.startsWith("./") || token.startsWith("../") || token.startsWith("/")) return true;
  return /^[A-Za-z][A-Za-z0-9_+-]*$/.test(token);
}
function hasPlaceholder(s) {
  return /<[A-Za-z_][A-Za-z0-9_-]*>/.test(s);
}
const lines = text.split(/\n/);
let inSection = false;
let fence = null;
const cmds = [];
for (let i = 0; i < lines.length; i++) {
  const line = lines[i];
  if (!inSection) {
    if (/^## Acceptance\s*$/.test(line)) inSection = true;
    continue;
  }
  if (/^## /.test(line)) break;
  const trimmed = line.trim();
  if (trimmed.startsWith("```")) {
    if (fence !== null) fence = null;
    else {
      const lang = trimmed.slice(3).trim().split(/\s+/)[0] || "";
      fence = (lang === "" || lang === "bash" || lang === "sh") ? "cmd" : "other";
    }
    continue;
  }
  if (fence !== "cmd") continue;
  if (hasPlaceholder(line)) {
    process.stdout.write("line " + (i + 1) + ": " + line);
    process.exit(3);
  }
  if (executableLooking(line)) cmds.push(trimmed);
}
if (cmds.length) process.stdout.write(JSON.stringify(cmds));
NODE
)" || extract_rc=$?
    if [ "$extract_rc" -eq 3 ]; then
      die_precondition "acceptance fence has a <word> placeholder (${extracted}). put acceptance commands in a fenced block under ## Acceptance"
    fi
    if [ "$extract_rc" -ne 0 ]; then
      extracted=""
    fi
  fi
  if [ -n "$extracted" ] && [ "$extracted" != "[]" ]; then
    TIP_VERIFY_SOURCE="brief"
    TIP_VERIFY_CMDS_JSON="$extracted"
    return 0
  fi
  repo_root="$(git rev-parse --show-toplevel 2>/dev/null || true)"
  if [ -n "$repo_root" ] && [ -r "$repo_root/.claude/quality-gate-config.md" ]; then
    cfg_line="$(node "$SELF_DIR/lib/tip-verify-repo-default.js" "$repo_root/.claude/quality-gate-config.md")" || cfg_line=""
  fi
  if [ -n "$cfg_line" ] && [ "$cfg_line" != "[]" ]; then
    TIP_VERIFY_SOURCE="repo_config"
    TIP_VERIFY_CMDS_JSON="$cfg_line"
    return 0
  fi
  # No source yielded a command. A fenced <word> placeholder already refused above.
  if [ "${AUTOPILOT_TIP_VERIFY_REQUIRE:-}" = "1" ]; then
    tip_verify_refuse
  fi
  if [ "$(tip_verify_grace_len)" -gt 0 ]; then
    tip_verify_no_source
    return 0
  fi
  tip_verify_refuse # empty-grace-refuse
}

# Full-workspace verify commands are heavy: several dispatches finishing together made each other
# time out (fleet 01M99NQP8Z). A counted slot set under flock caps them. Limit: AUTOPILOT_VERIFY_MAX_PARALLEL,
# default max(1, nproc/8). Slot files live in AUTOPILOT_VERIFY_SLOT_DIR. A waiter tries every slot in turn with flock -w 1 (no
# sleep loop) and runs unthrottled after AUTOPILOT_VERIFY_SLOT_WAIT seconds in total (default 3600).
_VERIFY_SLOT_FD=""
_verify_slot_acquire() {
  _VERIFY_SLOT_FD=""
  command -v flock >/dev/null 2>&1 || return 0
  local limit="${AUTOPILOT_VERIFY_MAX_PARALLEL:-}" n="" dir="" i=0 fd=""
  if ! [[ "$limit" =~ ^[0-9]+$ ]] || [ "$limit" -lt 1 ]; then
    n="$(nproc 2>/dev/null || echo 8)"
    [[ "$n" =~ ^[0-9]+$ ]] || n=8
    limit=$(( n / 8 )); [ "$limit" -ge 1 ] || limit=1
  fi
  dir="${AUTOPILOT_VERIFY_SLOT_DIR:-${XDG_CACHE_HOME:-$HOME/.cache}/autopilot/verify-slots}"
  mkdir -p "$dir" 2>/dev/null || return 0
  while [ "$i" -lt "$limit" ]; do
    if exec {fd}>>"$dir/slot.$i" 2>/dev/null; then
      if flock -n "$fd" 2>/dev/null; then _VERIFY_SLOT_FD="$fd"; return 0; fi
      exec {fd}>&-
    fi
    i=$((i + 1))
  done
  # All slots busy: try every slot in turn with a short flock -w 1, so whichever frees first is taken,
  # until the total wait (default 3600 s) runs out. On timeout run without a slot.
  local deadline=$(( SECONDS + ${AUTOPILOT_VERIFY_SLOT_WAIT:-3600} ))
  i=$(( RANDOM % limit ))
  while :; do
    # A slot file that cannot be opened would make this loop spin without waiting: run without a slot instead.
    exec {fd}>>"$dir/slot.$i" 2>/dev/null || return 0
    if flock -w 1 "$fd" 2>/dev/null; then _VERIFY_SLOT_FD="$fd"; return 0; fi
    exec {fd}>&-
    [ "$SECONDS" -lt "$deadline" ] || return 0
    i=$(( (i + 1) % limit ))
  done
}
_verify_slot_release() {
  [ -n "${_VERIFY_SLOT_FD:-}" ] && { eval "exec ${_VERIFY_SLOT_FD}>&-"; }
  _VERIFY_SLOT_FD=""
  return 0
}

# dispatch_host_is_ctl — this process is the control host when the seat address
# courier segment is `ctl` or ends in `-ctl` (plan 2026-12-20-ctl-dispatch-offload.md
# §0: ctl seats use courier cookys-ctl). No OS hostname is compared. Tests fake the
# determination by setting FLEET_ADDRESS / AUTOPILOT_FLEET_ADDRESS.
dispatch_host_is_ctl() {
  local addr="" courier=""
  addr="${FLEET_ADDRESS:-${AUTOPILOT_FLEET_ADDRESS:-}}"
  addr="${addr%%@*}"
  case "$addr" in
    */*/*)
      courier="${addr#*/}"
      courier="${courier%%/*}"
      ;;
    *) return 1 ;;
  esac
  case "$courier" in
    ctl|*-ctl) return 0 ;;
  esac
  return 1
}

# resolve_ctl_gate_host — --gate-host wins; otherwise the same resolver offload uses
# (env FLEET_TRAIN_BUILD_HOST > operator config dispatch.train_build_host).
resolve_ctl_gate_host() {
  if [ -n "${GATE_HOST:-}" ]; then
    printf '%s' "$GATE_HOST"
    return 0
  fi
  offload_resolve_target
  printf '%s' "${OFFLOAD_TARGET:-}"
}

# ctl_refuse_missing_gate_host — ctl must not fall back to local gates.
ctl_refuse_missing_gate_host() {
  die_precondition "ctl 不跑閘門，找不到建置主機"
}

# ctl_require_gate_host_before_worker — refuse before any local suite can start.
ctl_require_gate_host_before_worker() {
  dispatch_host_is_ctl || return 0
  [ "${STRICT_CONTRACT:-0}" -eq 1 ] && return 0
  [ "${TIP_VERIFY_SKIP:-0}" -eq 1 ] && return 0
  [ "${NO_VERIFY_TIP:-0}" -eq 1 ] && return 0
  local host=""
  host="$(resolve_ctl_gate_host)"
  [ -n "$host" ] || ctl_refuse_missing_gate_host
}

# run_tip_verify_remote — send the captured tip-verify commands to the build host.
# Never runs bats/xargs/affected-suites on ctl. Missing host or unreachable runner
# fails closed (no local fallback).
# The build host runs them: scripts/offload-intake.js (kind hetero_ctl_gate) checks
# payload.commit out into a throwaway worktree of its own clone, runs payload.commands
# in order, and answers the [ctl-gate] rc=<n> comment on the same task — posted FIRST,
# then the intake's own terminal line. The ctl reads exactly that [ctl-gate] line
# (comments only — the task body embeds payload.commands and is never parsed for it).
# BEFORE dispatch, the tip is published to origin under refs/heads/ctl-gate/<sha>:
# the tip exists only in the ctl worktree, and the intake does ONE `git fetch origin`
# on its own clone before probing the commit, so a real remote build host can never
# resolve an unpublished tip. The ref is removed (best effort) once the verdict is read.
run_tip_verify_remote() {
  local host="" fleet_bin="" task_id="" payload="" title="" rc=0 out="" gate_rc=""
  local gate_ref="" gate_pub_err=""
  host="$(resolve_ctl_gate_host)"
  if [ -z "$host" ]; then
    printf '%s\n' "dispatch-hetero: ctl 不跑閘門，找不到建置主機" >&2
    TIP_VERIFY_RESULT_JSON="$(node -e 'process.stdout.write(JSON.stringify({status:"fail",commit:process.argv[1],source:process.argv[2],commands:[{cmd:"",rc:1,duration_s:0,tail:"ctl 不跑閘門，找不到建置主機"}]}))' -- "${HEAD_SHA:-}" "${TIP_VERIFY_SOURCE:-}")" \
      || TIP_VERIFY_RESULT_JSON='{"status":"fail","commit":"","source":"","commands":[]}'
    return 1
  fi
  fleet_bin="$(offload_fleet_bin)"
  if ! command -v "$fleet_bin" >/dev/null 2>&1; then
    printf '%s\n' "dispatch-hetero: ctl 不跑閘門，找不到建置主機 (fleet CLI ${fleet_bin} is not on PATH)" >&2
    TIP_VERIFY_RESULT_JSON="$(node -e 'process.stdout.write(JSON.stringify({status:"fail",commit:process.argv[1],source:process.argv[2],commands:[{cmd:"",rc:1,duration_s:0,tail:"ctl gate host unreachable"}]}))' -- "${HEAD_SHA:-}" "${TIP_VERIFY_SOURCE:-}")" \
      || TIP_VERIFY_RESULT_JSON='{"status":"fail","commit":"","source":"","commands":[]}'
    return 1
  fi
  # The payload carries the build host everything it needs: the repo's origin url
  # (identity; empty when this clone has no origin), the commit, and the commands.
  # NO ctl-local paths: the payload's former worktree field was the ctl's path — the
  # build host (offload-intake.js, kind hetero_ctl_gate) checks payload.commit out
  # into a throwaway worktree of its OWN clone instead.
  repo_url="$( [ -n "${WT:-}" ] && git -C "$WT" remote get-url origin 2>/dev/null || true)"
  payload="$(node -e '
const cmds = JSON.parse(process.argv[1] || "[]");
process.stdout.write(JSON.stringify({
  schema: 1,
  kind: "hetero_ctl_gate",
  host: process.argv[2],
  repo: process.argv[3],
  commit: process.argv[4],
  branch: process.argv[5],
  commands: cmds
}));
' "${TIP_VERIFY_CMDS_JSON:-[]}" "$host" "$repo_url" "${HEAD_SHA:-}" "${BRANCH:-}")" || payload=""
  if [ -z "$payload" ]; then
    TIP_VERIFY_RESULT_JSON='{"status":"fail","commit":"","source":"","commands":[{"cmd":"","rc":1,"duration_s":0,"tail":"ctl gate payload failed"}]}'
    return 1
  fi
  # Publish the tip to origin BEFORE dispatching the gate: the tip commit exists only
  # in the ctl worktree, and the build host's intake does ONE `git fetch origin` on
  # its own clone and probes the sha there — a real remote build host can never resolve
  # an unpublished tip, would decline, and the ctl would fail closed even when the
  # suite would pass. The ref name carries the sha, so a retry of the same tip
  # re-pushes the identical object (pushing an equal ref is a no-op; no force). The
  # ref is removed (best effort) once the verdict is read — see ctl_gate_tip_unpublish.
  gate_ref="ctl-gate/${HEAD_SHA:-}"
  if [ "$gate_ref" = "ctl-gate/" ] || [ -z "$repo_url" ]; then
    printf '%s\n' "dispatch-hetero: ctl gate cannot publish the tip (HEAD_SHA missing, or this clone has no origin for the build host to fetch); not running gates locally" >&2
    TIP_VERIFY_RESULT_JSON="$(node -e 'process.stdout.write(JSON.stringify({status:"fail",commit:process.argv[1],source:process.argv[2],commands:[{cmd:"",rc:1,duration_s:0,tail:"ctl gate tip publish unavailable"}]}))' -- "${HEAD_SHA:-}" "${TIP_VERIFY_SOURCE:-}")" \
      || TIP_VERIFY_RESULT_JSON='{"status":"fail","commit":"","source":"","commands":[]}'
    return 1
  fi
  if ! gate_pub_err="$(git -C "$WT" push origin "${HEAD_SHA}:refs/heads/${gate_ref}" 2>&1)"; then
    printf 'dispatch-hetero: ctl gate: publishing the tip to origin failed: %s\n' "$(printf '%s' "$gate_pub_err" | head -1)" >&2
    TIP_VERIFY_RESULT_JSON="$(node -e 'process.stdout.write(JSON.stringify({status:"fail",commit:process.argv[1],source:process.argv[2],commands:[{cmd:"",rc:1,duration_s:0,tail:"ctl gate tip publish failed"}]}))' -- "${HEAD_SHA:-}" "${TIP_VERIFY_SOURCE:-}")" \
      || TIP_VERIFY_RESULT_JSON='{"status":"fail","commit":"","source":"","commands":[]}'
    return 1
  fi
  _CTL_GATE_WT="$WT"
  _CTL_GATE_REF="$gate_ref"
  title="hetero ctl gate: ${BRANCH:-<branch>}"
  rc=0
  offload_capture timeout 60 "$fleet_bin" dispatch "$host" --root new "${title}"$'\n\n'"${payload}" || rc=$?
  out="${OFFLOAD_CAP_OUT:-}"
  if [ "$rc" -ne 0 ]; then
    printf '%s\n' "dispatch-hetero: ctl gate dispatch to ${host} failed (rc=${rc}); not running gates locally" >&2
    ctl_gate_tip_unpublish
    TIP_VERIFY_RESULT_JSON="$(node -e 'process.stdout.write(JSON.stringify({status:"fail",commit:process.argv[1],source:process.argv[2],commands:[{cmd:"",rc:1,duration_s:0,tail:"ctl gate dispatch failed"}]}))' -- "${HEAD_SHA:-}" "${TIP_VERIFY_SOURCE:-}")" \
      || TIP_VERIFY_RESULT_JSON='{"status":"fail","commit":"","source":"","commands":[]}'
    return 1
  fi
  task_id="$(printf '%s' "$out" | node -e '
let s = "";
process.stdin.on("data", (d) => { s += d; });
process.stdin.on("end", () => {
  for (const line of String(s).split("\n")) {
    const t = line.trim();
    if (!t) continue;
    try {
      const j = JSON.parse(t);
      const id = j.task_id || j.message_id || (j.task && j.task.id) || "";
      if (id) { process.stdout.write(String(id)); return; }
    } catch {}
    const m = t.match(/\b[0-9A-HJKMNP-TV-Z]{26}\b/);
    if (m) { process.stdout.write(m[0]); return; }
  }
});' 2>/dev/null)" || task_id=""
  if [ -z "$task_id" ]; then
    printf '%s\n' "dispatch-hetero: ctl gate dispatch to ${host} returned no task id; not running gates locally" >&2
    ctl_gate_tip_unpublish
    TIP_VERIFY_RESULT_JSON='{"status":"fail","commit":"","source":"","commands":[{"cmd":"","rc":1,"duration_s":0,"tail":"ctl gate task id missing"}]}'
    return 1
  fi
  timeout "$(( ${VERIFY_TIMEOUT:-1800} + 30 ))" "$fleet_bin" watch --task "$task_id" --timeout "${VERIFY_TIMEOUT:-1800}" >/dev/null 2>&1 || true
  rc=0
  offload_capture timeout 60 "$fleet_bin" task show "$task_id" --json || rc=$?
  out="${OFFLOAD_CAP_OUT:-}"
  gate_rc="$(printf '%s' "$out" | node -e '
let s = "";
process.stdin.on("data", (d) => { s += d; });
process.stdin.on("end", () => {
  // Read ONLY the comments of the task document. The task body embeds payload.commands,
  // so a command line containing the literal "[ctl-gate] rc=0" is DATA and must not
  // be mistaken for the verdict. The verdict is the LAST comment line that is
  // EXACTLY "[ctl-gate] rc=<n>" (the intake posts exactly one such line per run).
  let doc = null;
  try { doc = JSON.parse(s); } catch {}
  if (!doc || typeof doc !== "object") {
    for (const line of String(s).split("\n")) {
      const t = line.trim();
      if (t.startsWith("{") && t.endsWith("}")) {
        try { const j = JSON.parse(t); if (j && typeof j === "object") { doc = j; break; } } catch {}
      }
    }
  }
  if (!doc || typeof doc !== "object") return;
  const task = doc.task && typeof doc.task === "object" ? doc.task : doc;
  const comments = Array.isArray(task.comments) ? task.comments : [];
  let verdict = null;
  for (const c of comments) {
    const t = typeof c === "string" ? c : (c && typeof c === "object" ? (typeof c.text === "string" ? c.text : (typeof c.body === "string" ? c.body : "")) : "");
    const m = String(t).trim().match(/^\[ctl-gate\] rc=([0-9]+)$/);
    if (m) verdict = m[1];
  }
  if (verdict !== null) process.stdout.write(verdict);
});' 2>/dev/null)" || gate_rc=""
  if [ "$rc" -ne 0 ] || [ -z "$gate_rc" ]; then
    printf '%s\n' "dispatch-hetero: ctl gate result from ${host} is unreadable; not running gates locally" >&2
    ctl_gate_tip_unpublish
    TIP_VERIFY_RESULT_JSON="$(node -e 'process.stdout.write(JSON.stringify({status:"fail",commit:process.argv[1],source:process.argv[2],commands:[{cmd:"",rc:1,duration_s:0,tail:"ctl gate result unreadable"}]}))' -- "${HEAD_SHA:-}" "${TIP_VERIFY_SOURCE:-}")" \
      || TIP_VERIFY_RESULT_JSON='{"status":"fail","commit":"","source":"","commands":[]}'
    return 1
  fi
  if [ "$gate_rc" -eq 0 ]; then
    ctl_gate_tip_unpublish
    TIP_VERIFY_RESULT_JSON="$(node -e 'process.stdout.write(JSON.stringify({status:"pass",commit:process.argv[1],source:process.argv[2],commands:[{cmd:"ctl-gate",rc:0,duration_s:0,tail:"ran on gate host"}]}))' -- "${HEAD_SHA:-}" "${TIP_VERIFY_SOURCE:-}")" \
      || TIP_VERIFY_RESULT_JSON='{"status":"pass","commit":"","source":"","commands":[]}'
    return 0
  fi
  ctl_gate_tip_unpublish
  TIP_VERIFY_RESULT_JSON="$(node -e 'process.stdout.write(JSON.stringify({status:"fail",commit:process.argv[1],source:process.argv[2],commands:[{cmd:"ctl-gate",rc:Number(process.argv[3]),duration_s:0,tail:"gate host reported failure"}]}))' -- "${HEAD_SHA:-}" "${TIP_VERIFY_SOURCE:-}" "$gate_rc")" \
    || TIP_VERIFY_RESULT_JSON='{"status":"fail","commit":"","source":"","commands":[]}'
  return 1
}

# ctl_gate_tip_unpublish — best-effort removal of the published ctl-gate tip ref after
# the verdict is read (or the dispatch failed, so the verdict can never come). The ref
# name carries the sha, so a later run of the same tip re-publishes it; a leftover ref
# under the ctl-gate/ prefix is inert (the intake fetches the whole origin and probes
# the sha by object id, never by branch name). Never fails the gate: cleanup is
# best-effort, the verdict has already been read (or the run already refused).
ctl_gate_tip_unpublish() {
  [ -n "${_CTL_GATE_REF:-}" ] || return 0
  git -C "${_CTL_GATE_WT:-.}" push origin ":refs/heads/${_CTL_GATE_REF}" >/dev/null 2>&1 \
    || printf '%s\n' "dispatch-hetero: warn: could not remove the ctl gate tip ref refs/heads/${_CTL_GATE_REF} from origin (best effort)" >&2
  _CTL_GATE_REF=""
  return 0
}

# run_tip_verify — re-run the captured commands at the committed tip.
# Returns 0 on pass or an explicit skip. Returns 2 when the only non-pass result is a
# timeout (tip_verify.status "timeout"), 1 on fail. The caller maps 2 to status
# verify_timeout with exit 0, and 1 to verify_failed with exit 3. Does not reap.
run_tip_verify() {
  if [ "${STRICT_CONTRACT:-0}" -eq 1 ]; then
    return 0
  fi
  if [ "${TIP_VERIFY_SKIP:-0}" -eq 1 ] || [ "${NO_VERIFY_TIP:-0}" -eq 1 ]; then
    # no_source is recorded before the worker. Do not rewrite it as a flag skip.
    # skipped_by_host was recorded by resolve_tip_verify_commands from the host
    # setting; keep it too.
    if [ "${TIP_VERIFY_RESULT_JSON:-}" != '"no_source"' ] && [ "${TIP_VERIFY_RESULT_JSON:-}" != '"skipped_by_host"' ]; then
      TIP_VERIFY_RESULT_JSON='"skipped_by_flag"'
    fi
    return 0
  fi
  # Ctl never runs tip-verify / suite gates on this host (rule: ctl 不跑測試).
  if dispatch_host_is_ctl; then
    run_tip_verify_remote
    return $?
  fi
  local cmdfile="" tip_verify_out="" tip_verify_rc=0
  cmdfile="$(mktemp -t 'dispatch-hetero-tip-verify-XX''XX''XX')" || {
    tip_verify_rc=1
    cmdfile=""
  }
  if [ "$tip_verify_rc" -eq 0 ]; then
    printf '%s' "$TIP_VERIFY_CMDS_JSON" > "$cmdfile" || tip_verify_rc=1
  fi
  if [ "$tip_verify_rc" -eq 0 ]; then
    _verify_slot_acquire
    tip_verify_out="$(node - "$WT" "$HEAD_SHA" "$TIP_VERIFY_SOURCE" "$VERIFY_TIMEOUT" "$cmdfile" "$BRANCH" "${DIFF_BASE_SHA:-}" "$SELF_DIR" <<'NODE'
const fs = require("fs");
const path = require("path");
const cp = require("child_process");
const os = require("os");
// `node -` puts "-" in argv[1]; the real arguments start at argv[2].
const worktree = process.argv[2];
const commit = process.argv[3];
const source = process.argv[4];
const timeoutSec = Number(process.argv[5]);
const cmdFile = process.argv[6];
const branch = process.argv[7];
const baseSha = process.argv[8] || "";
const scriptsDir = process.argv[9] || "";
const railGitArgs = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor="];
const railGitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: "1" };
function emit(payload, code) {
  process.stdout.write(JSON.stringify(payload));
  process.exit(code);
}
let cmds;
try {
  cmds = JSON.parse(fs.readFileSync(cmdFile, "utf8"));
} catch (e) {
  emit({ status: "fail", commit, source, commands: [{ cmd: "", rc: 1, duration_s: 0, tail: "cannot read verify commands" }] }, 1);
}
if (!Array.isArray(cmds) || cmds.length === 0) {
  emit({ status: "fail", commit, source, commands: [{ cmd: "", rc: 1, duration_s: 0, tail: "no verify commands" }] }, 1);
}
const env = Object.assign({}, process.env);
delete env.AUTOPILOT_SESSION_ID;
// The tip's tests must reach their own stubs, never the live endpoint this dispatch resolved
// (01M99NQP8Z: inherited AUTOPILOT_ENDPOINT_GLM_LOCAL_* sent local-impl-slot tests to 127.0.0.1:8010).
for (const k of Object.keys(env)) if (k.startsWith("AUTOPILOT_ENDPOINT_")) delete env[k];
// Affected-range scope for the repo's own verify command (01M9K9EM79K96S5PTNVZQ6WQER):
// a full-suite default queues behind every other dispatch and burns VERIFY_TIMEOUT.
// The base sha, the head sha, and one changed path per line for base..head. A command
// that ignores these keeps running whatever it always ran; none of them are a gate.
env.AUTOPILOT_TIP_VERIFY_BASE = baseSha;
env.AUTOPILOT_TIP_VERIFY_HEAD = commit;
let changedFiles = [];
if (baseSha) {
  const names = cp.spawnSync("git", [...railGitArgs, "-C", worktree, "diff", "--ignore-submodules=none", "--name-only", baseSha + ".." + commit], {
    env: railGitEnv, encoding: "utf8",
    timeout: 30000,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (names && !names.error && names.status === 0) {
    changedFiles = String(names.stdout || "").split("\n").map((l) => l.trim()).filter(Boolean);
  }
}
let changedFile = "";
try {
  const made = fs.mkdtempSync(path.join(os.tmpdir(), "autopilot-tip-verify-changed-"));
  changedFile = path.join(made, "changed-files.txt");
  fs.writeFileSync(changedFile, changedFiles.length ? changedFiles.join("\n") + "\n" : "");
} catch (e) {
  // No scope file: the command runs without one, same as a repo that reads neither.
  changedFile = "";
}
env.AUTOPILOT_TIP_VERIFY_CHANGED_FILE = changedFile;
let devnull = null;
try { devnull = fs.openSync("/dev/null", "r"); } catch (e) { devnull = "ignore"; }
function combinedText(out, err) {
  const a = out ? out.toString("utf8") : "";
  const b = err ? err.toString("utf8") : "";
  let s = a;
  if (b) s += (s && !s.endsWith("\n") ? "\n" : "") + b;
  return s;
}
function tailOf(out, err) {
  const lines = combinedText(out, err).split("\n");
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  return lines.slice(-40).join("\n");
}
function stripAnsi(s) {
  return String(s).replace(/\u001b\[[0-9;]*[A-Za-z]/g, "");
}
function isFailureLine(line) {
  if (/^(?:✖|✗|×|✘|❌)/.test(line)) return true;
  if (/\bnot ok\b/.test(line)) return true;
  if (/--- FAIL:/.test(line)) return true;
  if (/\bFAIL:/.test(line)) return true;
  if (/\bFAILED\b/.test(line)) return true;
  if (/(^|\s)FAIL(\s|$)/.test(line)) return true;
  return false;
}
function prependFailingLines(out, err, tail) {
  const lines = stripAnsi(combinedText(out, err)).split("\n");
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  const inTail = new Set(String(tail).split("\n"));
  const seen = new Set();
  const hits = [];
  for (const line of lines) {
    if (!isFailureLine(line) || inTail.has(line) || seen.has(line)) continue;
    seen.add(line);
    hits.push(line);
    if (hits.length === 20) break;
  }
  if (!hits.length) return tail;
  const block = "failing lines:\n" + hits.join("\n");
  return tail ? block + "\n" + tail : block;
}
function gitSha(args) {
  const r = cp.spawnSync("git", [...railGitArgs, "-C", worktree].concat(args), {
    env: railGitEnv, encoding: "utf8",
    timeout: 30000,
    maxBuffer: 1024 * 1024,
  });
  if (!r || r.error || r.status !== 0) return "";
  return String(r.stdout || "").replace(/\s+$/, "");
}
function cleanId(s) {
  // Duration suffix: (12s) (936.26ms) (12µs) (1.5s) (3m 2s) (1h 2m 3s). It is volatile between base and tip runs.
  return String(s).replace(/\s+\(\d+(?:\.\d+)?\s*(?:ms|µs|μs|us|ns|s|m|h)(?:\s+\d+(?:\.\d+)?\s*(?:ms|µs|μs|us|ns|s|m|h))*\)\s*$/, "").trim();
}
function cleanTapId(s) {
  return cleanId(s).replace(/\s+#\s*(?:TODO|SKIP|time=).*$/, "").trim();
}
function isSummaryCount(s) {
  return /^\d+ passed, \d+ failed\b/.test(String(s).trim());
}
function parseIds(text) {
  const ids = [];
  for (const raw of stripAnsi(text).split("\n")) {
    const line = raw.replace(/\r$/, "").trim();
    if (!line) continue;
    if (isSummaryCount(line)) continue;
    if (/^test result: FAILED\b/.test(line)) continue;
    if (/^FAILED \(failures=\d+\)/.test(line)) continue;
    let m;
    if ((m = /^(?:✖|✗|×|✘|❌)\s*(.*)$/.exec(line))) {
      const id = cleanId(m[1]);
      if (id) ids.push(id);
      continue;
    }
    if ((m = /^not ok \d+ - (.*)$/.exec(line))) {
      const id = cleanTapId(m[1]);
      if (id) ids.push(id);
      continue;
    }
    if ((m = /^--- FAIL:\s+(.*)$/.exec(line))) {
      const id = cleanId(m[1]);
      if (id) ids.push(id);
      continue;
    }
    if ((m = /^FAIL:\s+(.*)$/.exec(line))) {
      const id = cleanId(m[1]);
      if (id) ids.push(id);
      continue;
    }
    if ((m = /^FAIL \[([^\]]+)\]\s*(.*)$/.exec(line))) {
      if (isSummaryCount(m[2])) continue;
      const id = cleanId("[" + m[1] + "] " + m[2]);
      if (id && !isSummaryCount(id)) ids.push(id);
      continue;
    }
    if ((m = /^test (.+) \.\.\. FAILED$/.exec(line))) {
      const id = cleanId(m[1]);
      if (id) ids.push(id);
      continue;
    }
    if ((m = /^FAILED\s+(.+?)\s+-\s+/.exec(line))) {
      const id = cleanId(m[1]);
      if (id) ids.push(id);
    }
  }
  return ids;
}
function multisetDiff(tipIds, baseIds) {
  const left = new Map();
  for (const id of baseIds) left.set(id, (left.get(id) || 0) + 1);
  const out = [];
  for (const id of tipIds) {
    const n = left.get(id) || 0;
    if (n > 0) left.set(id, n - 1);
    else out.push(id);
  }
  return out;
}
function isCrashLine(line) {
  if (/Segmentation fault/.test(line)) return true;
  if (/core dumped/.test(line)) return true;
  if (/Bus error|Illegal instruction|Floating point exception/.test(line)) return true;
  if (/Traceback \(most recent call last\)/.test(line)) return true;
  if (/panic:/.test(line)) return true;
  if (/panicked at/.test(line)) return true;
  if (/^\s*(?:\w+)?Error: /.test(line)) return true;
  if (/^\s*Uncaught /.test(line)) return true;
  if (/: line \d+: .*(?:command not found|syntax error|unbound variable)/.test(line)) return true;
  if (/syntax error/.test(line)) return true;
  if (/\bAborted\b/.test(line)) return true;
  if (/\bKilled\b/.test(line)) return true;
  if (/out of memory/i.test(line)) return true;
  return false;
}
function normalizeSig(line) {
  let s = String(line);
  for (const root of [worktree, baseWt, baseTmp]) {
    if (root) s = s.split(root).join("");
  }
  s = s.replace(/\/(?:private\/tmp|var\/tmp|tmp)\/\S*/g, "");
  s = s.replace(/\/\S*worktrees?\S*/g, "");
  // Drop only volatile numbers; other digits tell two crashes apart.
  s = s.replace(/\bline \d+/g, "line").replace(/\b(pid|goroutine|thread) \d+/gi, "$1");
  s = s.replace(/0x[0-9a-f]+/gi, "0x").replace(/(:\d+)+\b/g, "").replace(/\b\d+(?:\.\d+)?(?:ms|s)\b/g, "");
  s = s.replace(/^((?:[^\s:]+: )?)\d+ (?=Segmentation|Aborted|Killed|Bus|Illegal|Floating)/, "$1");
  return s.trim();
}
function crashSigs(text) {
  const out = [];
  for (const raw of stripAnsi(text).split("\n")) {
    const line = raw.replace(/\r$/, "").trim();
    if (!line || parseIds(line).length > 0 || !isCrashLine(line)) continue;
    out.push(normalizeSig(line));
  }
  return out;
}
function summaryStats(text) {
  let lines = 0;
  let failed = 0;
  for (const raw of stripAnsi(text).split("\n")) {
    let body = raw.replace(/\r$/, "").trim();
    if (!body) continue;
    const pref = /^FAIL \[([^\]]+)\]\s*(.*)$/.exec(body);
    if (pref) body = pref[2].trim();
    const m = /^(\d+) passed, (\d+) failed\b/.exec(body);
    if (!m) continue;
    lines += 1;
    failed += Number(m[2]);
  }
  return { lines, failed };
}
function normalExit(result) {
  if (!result || result.error || result.signal) return null;
  if (typeof result.status !== "number" || result.status === 124) return null;
  return result.status;
}
let baseWt = "";
let baseTmp = "";
function removeBaseWt() {
  if (baseWt) {
    cp.spawnSync("git", [...railGitArgs, "-C", worktree, "worktree", "remove", "--force", baseWt], {
      env: railGitEnv, encoding: "utf8",
      timeout: 30000,
    });
  }
  if (baseTmp) {
    try { fs.rmSync(baseTmp, { recursive: true, force: true }); } catch (e) { /* temp dir already gone */ }
  }
  baseWt = "";
  baseTmp = "";
}
function ensureBaseWt() {
  if (!baseSha) return "";
  if (baseWt) {
    const reset = cp.spawnSync("git", [...railGitArgs, "-C", baseWt, "reset", "--hard", baseSha], { env: railGitEnv, encoding: "utf8", timeout: 30000 });
    const clean = cp.spawnSync("git", [...railGitArgs, "-C", baseWt, "clean", "-fd"], { env: railGitEnv, encoding: "utf8", timeout: 30000 });
    if (!reset || reset.error || reset.status !== 0 || !clean || clean.error || clean.status !== 0) return "";
    return baseWt;
  }
  const made = cp.spawnSync("mktemp", ["-d"], { encoding: "utf8", timeout: 30000 });
  if (!made || made.error || made.status !== 0) return "";
  baseTmp = String(made.stdout || "").trim();
  if (!baseTmp) return "";
  const dest = path.join(baseTmp, "base");
  const add = cp.spawnSync("git", [...railGitArgs, "-C", worktree, "worktree", "add", "--detach", dest, baseSha], {
    env: railGitEnv, encoding: "utf8",
    timeout: 60000,
  });
  if (!add || add.error || add.status !== 0) {
    removeBaseWt();
    return "";
  }
  baseWt = dest;
  return baseWt;
}
function refusedBaseline(tipResult, error) {
  const tipReds = parseIds(combinedText(tipResult && tipResult.stdout, tipResult && tipResult.stderr));
  return {
    base: baseSha,
    base_rc: null,
    tip_reds: tipReds,
    base_reds: [],
    new_reds: tipReds,
    accepted: false,
    error: String(error),
  };
}
// The verify command's own base ref (`--base develop`) is a moving branch name: on a stale
// local develop the baseline run (tree at baseSha, HEAD == baseSha) sees an empty diff and runs
// nothing, so every pre-existing red looks new. Pin the ref to the dispatch-time base sha; the
// baseline run keeps the tip's selection by adding `--head <tip commit>` (same suites, base tree).
const BASE_REF_RE = /--base(=|\s+)(?:origin\/)?(?:develop|main)(?![\w./-])/g;
function pinBase(cmd, forBaseline) {
  const text = String(cmd);
  if (!baseSha) return text;
  const hasHead = /--head\b/.test(text);
  return text.replace(BASE_REF_RE, (m, sep) =>
    "--base" + sep + baseSha + (forBaseline && !hasHead ? " --head " + commit : ""));
}
function compareOnBase(cmd, tipResult, tipRc) {
  const cwd = ensureBaseWt();
  if (!cwd) return refusedBaseline(tipResult, "base worktree unavailable");
  let baseResult;
  try {
    // Group kill (01MA4B4HHM, must-fix psfix2): setsid makes the verify command's
    // bash the leader of its own session AND process group, so when `timeout`
    // fires it signals the whole GROUP (`kill -- -$pgid`) inside that new session —
    // the command's grandchildren die with it, and the kill can never reach the
    // dispatcher. NO `detached:true` here: Node's detached option already makes
    // the direct child a session leader, so setsid(1) would fail its own
    // setsid() with EPERM and return without ever exec'ing `timeout` (measured:
    // rc 0, command output dropped). Spawned plain, setsid forks once, execs
    // `timeout` as the new session leader, and spawnSync waits for the real rc.
    baseResult = cp.spawnSync("setsid", ["timeout", "--kill-after=5", String(timeoutSec), "bash", "-c", pinBase(cmd, true)], {
      cwd,
      env,
      stdio: [devnull, "pipe", "pipe"],
      // Backstop only: `timeout` above owns the deadline. If the group somehow
      // outlives it, SIGKILL the direct child (setsid's own pid); the new
      // session's group was already signalled by `timeout`.
      timeout: (timeoutSec + 20) * 1000,
      killSignal: "SIGKILL",
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch (e) {
    return refusedBaseline(tipResult, "base run threw");
  }
  const baseRc = normalExit(baseResult);
  if (baseRc === null) return refusedBaseline(tipResult, "base run did not exit normally");
  const tipText = combinedText(tipResult.stdout, tipResult.stderr);
  const baseText = combinedText(baseResult.stdout, baseResult.stderr);
  const tipReds = parseIds(tipText);
  const baseReds = parseIds(baseText);
  const newReds = multisetDiff(tipReds, baseReds);
  const unnamed = [];
  for (const sig of multisetDiff(crashSigs(tipText), crashSigs(baseText))) {
    unnamed.push(sig.length > 80 ? sig.slice(0, 80) : sig);
  }
  const tipSum = summaryStats(tipText);
  const baseSum = summaryStats(baseText);
  if (tipSum.lines < baseSum.lines) unnamed.push("summary lines fewer");
  if (tipSum.failed > baseSum.failed) unnamed.push("summary failed up");
  return {
    base: baseSha,
    base_rc: baseRc,
    tip_reds: tipReds,
    base_reds: baseReds,
    new_reds: newReds,
    accepted: tipReds.length > 0 && baseRc === tipRc && newReds.length === 0 && unnamed.length === 0,
    unnamed,
  };
}
const commands = [];
let verifyTail = "";
// Everything written to the payload, manifest or receipt goes through maskOut. Raw text stays in memory for parseIds only.
// Fail closed: when the helper cannot be loaded, no tail is output, one withheld line instead.
const TAIL_WITHHELD = "tail withheld: mask unavailable";
let maskFn = null;
try {
  maskFn = require(path.join(scriptsDir, "lib", "mask-secrets.js")).maskSecrets;
  if (typeof maskFn !== "function") maskFn = null;
} catch (e) {
  maskFn = null;
}
function maskOut(text) {
  if (!maskFn) return TAIL_WITHHELD;
  try {
    return String(maskFn(String(text)));
  } catch (e) {
    return TAIL_WITHHELD;
  }
}
function maskList(list) {
  return Array.isArray(list) ? list.map((x) => maskOut(x)) : list;
}
function maskBaseline(b) {
  if (!b) return b;
  const out = Object.assign({}, b);
  for (const k of ["tip_reds", "base_reds", "new_reds", "unnamed"]) if (k in out) out[k] = maskList(out[k]);
  if (typeof out.error === "string") out.error = maskOut(out.error);
  return out;
}
function tailForEvidence(out, err, fallbackTail) {
  const text = stripAnsi(combinedText(out, err)) || String(fallbackTail || "");
  const lines = text.split("\n");
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  return maskOut(lines.slice(-20).join("\n"));
}
let anyTimeout = false;
let anyFail = false;
for (const cmd of cmds) {
  const started = Date.now();
  let result;
  try {
    // Group kill (01MA4B4HHM, must-fix psfix2), same construction as the base run
    // above: setsid makes the verify command its own session/process-group leader
    // so `timeout` firing kills the whole group; NO `detached:true` — with it,
    // setsid(1) EPERM-exits before exec'ing `timeout` and the real rc is lost.
    result = cp.spawnSync("setsid", ["timeout", "--kill-after=5", String(timeoutSec), "bash", "-c", pinBase(cmd, false)], {
      cwd: worktree,
      env,
      stdio: [devnull, "pipe", "pipe"],
      // Backstop only: `timeout` above owns the deadline.
      timeout: (timeoutSec + 20) * 1000,
      killSignal: "SIGKILL",
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch (e) {
    commands.push({ cmd: String(cmd), rc: 1, duration_s: Math.round((Date.now() - started) / 1000), tail: maskOut(String(e && e.message ? e.message : e)) });
    anyFail = true;
    continue;
  }
  const duration_s = Math.round((Date.now() - started) / 1000);
  let tail = tailOf(result.stdout, result.stderr);
  let rc;
  let timedOut = false;
  if (result.error && result.error.code === "ETIMEDOUT") {
    timedOut = true;
    rc = 124;
  } else if (result.error && result.error.code === "ENOENT") {
    rc = 127;
    anyFail = true;
  } else if (result.error) {
    rc = 1;
    anyFail = true;
    const errCode = String(result.error.code || "");
    if (errCode) tail = tail ? tail + "\n" + errCode : errCode;
  } else if (typeof result.status === "number") {
    rc = result.status;
    if (rc === 124) timedOut = true;
  } else if (result.signal) {
    rc = 128;
    anyFail = true;
  } else {
    rc = 1;
    anyFail = true;
  }
  if (timedOut) anyTimeout = true;
  if (rc !== 0) tail = prependFailingLines(result.stdout, result.stderr, tail);
  // TIP_MOVED_GATE: a verify command must not move the committed tip.
  const headNow = gitSha(["rev-parse", "HEAD"]);
  const branchNow = gitSha(["rev-parse", "--verify", "refs/heads/" + branch]);
  let tipMoved = false;
  if (headNow !== commit || branchNow !== commit) {
    tipMoved = true;
    anyFail = true;
    if (rc === 0) rc = 1;
    const note = "tip moved: cmd=" + String(cmd) + " expected=" + commit + " head=" + headNow + " branch=" + branchNow;
    tail = note + (tail ? "\n" + tail : "");
  }
  let baseline = null;
  const normalFail = !timedOut && !tipMoved && !result.error && !result.signal && typeof result.status === "number" && result.status !== 0 && result.status !== 124;
  if (normalFail) {
    baseline = compareOnBase(cmd, result, rc);
    if (!baseline || baseline.accepted !== true) anyFail = true;
  }
  const row = { cmd: maskOut(String(cmd)), rc, duration_s, tail: maskOut(tail) };
  if (baseline) row.baseline = maskBaseline(baseline);
  // Evidence for a red run that names nothing: rc != 0, no tip red and no new red. Keep the last 20 lines, masked.
  if (rc !== 0) {
    const tipRedsHere = baseline ? baseline.tip_reds : parseIds(tail);
    const newRedsHere = baseline ? baseline.new_reds : tipRedsHere;
    if (tipRedsHere.length === 0 && newRedsHere.length === 0) {
      row.verify_tail = tailForEvidence(result.stdout, result.stderr, tail);
      if (!verifyTail) verifyTail = row.verify_tail;
    }
  }
  commands.push(row);
}
removeBaseWt();
if (typeof devnull === "number") { try { fs.closeSync(devnull); } catch (e) { /* fd already closed */ } }
// A real failure wins over a timeout: verify_timeout (exit 0) must mean nothing failed.
const status = anyFail ? "fail" : (anyTimeout ? "timeout" : "pass");
const code = status === "pass" ? 0 : (status === "timeout" ? 2 : 1);
const payload = { status, commit, source, commands };
if (verifyTail) payload.verify_tail = verifyTail;
emit(payload, code);
NODE
)" || tip_verify_rc=$?
  fi
  _verify_slot_release
  [ -n "$cmdfile" ] && rm -f "$cmdfile"
  TIP_VERIFY_RESULT_JSON="$(printf '%s' "$tip_verify_out" | tr -d '\n')"
  if [ -z "$TIP_VERIFY_RESULT_JSON" ]; then
    TIP_VERIFY_RESULT_JSON="$(node -e 'process.stdout.write(JSON.stringify({status:"fail",commit:process.argv[1],source:process.argv[2],commands:[{cmd:"",rc:1,duration_s:0,tail:"tip verify produced no result"}]}))' -- "${HEAD_SHA:-}" "${TIP_VERIFY_SOURCE:-}")" \
      || TIP_VERIFY_RESULT_JSON='{"status":"fail","commit":"","source":"","commands":[]}'
    tip_verify_rc=1
  fi
  # TIP_VERIFY_RC_GATE
  # rc 2 is the node helper's "some command timed out, nothing failed". That is an
  # environment verdict, not a verdict on the commit, so it returns 2 and the caller
  # records verify_timeout (01M9K9EM79K96S5PTNVZQ6WQER). Any other non-zero rc —
  # including a real "fail" and the helper's own errors — stays non-zero, so the
  # caller records verify_failed and exits 3.
  if [ "$tip_verify_rc" -eq 2 ]; then
    return 2
  fi
  if [ "$tip_verify_rc" -ne 0 ]; then
    return 1
  fi
  return 0
}

if [ "$BRANCH_REUSE" -eq -1 ]; then
  die_precondition "AUTOPILOT_HETERO_REUSE_BRANCH must be 1 or 0 (got: ${AUTOPILOT_HETERO_REUSE_BRANCH})"
fi

# ============================ offload to the build host (plan 2026-12-20-ctl-dispatch-offload.md P2) ============================
# Two roles, one mechanism:
#
# (a) EARLY OFFLOAD BRANCH (control host): when a target seat is resolved (env
#     FLEET_TRAIN_BUILD_HOST > operator config dispatch.train_build_host, through
#     scripts/lib/offload-target.js — a set-but-malformed value is a hard error, never
#     treated as unset), the dispatch does NOT run locally. This branch runs BEFORE any
#     local side effect: no mktemp scratch, no resolve-repo-placement.js (which mkdirs
#     .claude/worktrees), no branch, no runner. It builds a structured payload, sends it
#     to the target seat as a fleet task, waits with `fleet watch` (the repo's only
#     sanctioned wait — no polling, no sleep loops) for the executor's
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
#     "runner": "<name>",                    // string; runner as resolved so far ("auto" stays "auto" — the target host resolves it)
#     "model": "<id>|null",                  // string|null; --model as given (null = not given)
#     "effort": "<level>|null",              // string|null; --effort as given (null = not given)
#     "size": "<XS|S|M|L|XL>|null",          // string|null; size as given (null = not given)
#     "timeouts": {                          // object; watch limits the executor should adopt
#       "wall": "<spec>",                    // string; --timeout as given (default "9m" when not given)
#       "idle": "<spec>",                    // string; --idle-timeout as given (default "5m")
#       "hard": "<spec>|null"                // string|null; --hard-timeout as given
#     },
#     "wall_seconds": N,                     // int; the ctl-side watch upper bound (contract wall when a strict contract
#                                            //   named one, else the normalized wall timeout) — the `fleet watch --timeout` value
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
# ref is the `fleet upload` artifact of the COMPLETE result JSON (rail stdout verbatim —
# the frozen contract; refused/failed results carry no branch, so the artifact is the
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
#      the SAME task — the terminal receipt line FIRST (`fleet task update`, the
#      progress field), then the `[offload:json] <ref>` comment (`fleet task comment`).
#      For the gate kind instead (no rail): a throwaway worktree of payload.commit,
#      payload.commands in order, then the `[ctl-gate] rc=<n>` comment FIRST, the
#      intake's own terminal line after, and the worktree removed.
# Usage, exit codes and seams: the adapter's header; test: scripts/offload-intake.test.sh.

offload_fleet_bin() {
  local b="${AUTOPILOT_FLEET_BIN:-${FLEET_BIN:-fleet}}"
  printf '%s' "$b"
}

# Capture stdout and stderr separately so a diagnostic on stderr cannot corrupt
# machine-readable stdout (MUST-FIX offload-mixed-output). Sets OFFLOAD_CAP_OUT
# and OFFLOAD_CAP_ERR; returns the command's exit status. stdin is inherited.
offload_capture() {
  local outf="" errf="" rc=0
  OFFLOAD_CAP_OUT=""
  OFFLOAD_CAP_ERR=""
  outf="$(mktemp -t 'dispatch-hetero-offload-out-XXXXXX')" || return 1
  errf="$(mktemp -t 'dispatch-hetero-offload-err-XXXXXX')" || { rm -f "$outf"; return 1; }
  "$@" >"$outf" 2>"$errf" || rc=$?
  OFFLOAD_CAP_OUT="$(cat "$outf" 2>/dev/null || true)"
  OFFLOAD_CAP_ERR="$(cat "$errf" 2>/dev/null || true)"
  rm -f "$outf" "$errf"
  return "$rc"
}

# Resolve the offload target seat through scripts/lib/offload-target.js (env > config >
# null). Exit 2 from the resolver (set-but-malformed) is a HARD error here too: the
# dispatch dies with the resolver's message, never runs local (a typo must not silently
# keep dispatches on a full disk). Idempotent: OFFLOAD_RESOLVED guards repeat calls.
offload_resolve_target() {
  [ "${OFFLOAD_RESOLVED:-0}" -eq 1 ] && return 0
  OFFLOAD_RESOLVED=1
  local out rc=0 err=""
  offload_capture node "$SELF_DIR/lib/offload-target.js" || rc=$?
  out="${OFFLOAD_CAP_OUT:-}"
  err="${OFFLOAD_CAP_ERR:-}"
  if [ "$rc" -ne 0 ]; then
    die_precondition "offload target invalid: ${err:-${out:-offload-target.js exited $rc}} — fix it or unset it; a set-but-malformed target is a hard error, never treated as unset"
  fi
  if [ -n "$err" ]; then
    printf 'dispatch-hetero: warn: offload target resolver stderr: %s\n' "$(printf '%s' "$err" | head -n 1)" >&2
  fi
  local target="" source=""
  target="$(printf '%s' "$out" | node -e '
let s = "";
process.stdin.on("data", (d) => { s += d; });
process.stdin.on("end", () => {
  try { const j = JSON.parse(s); process.stdout.write(typeof j.target === "string" ? j.target : ""); }
  catch { process.exit(1); }
});' 2>/dev/null)" || die_precondition "offload target resolver returned unreadable output: ${out:-<empty>}"
  source="$(printf '%s' "$out" | node -e '
let s = "";
process.stdin.on("data", (d) => { s += d; });
process.stdin.on("end", () => {
  try { const j = JSON.parse(s); process.stdout.write(typeof j.source === "string" ? j.source : ""); }
  catch { process.exit(1); }
});' 2>/dev/null)" || source=""
  OFFLOAD_TARGET="$target"
  OFFLOAD_TARGET_SOURCE="$source"
  return 0
}

# The wall upper bound for the ctl-side `fleet watch`: the contract wall when a strict
# contract named one (TIMEOUT_SOURCE=contract_wall), else the normalized wall timeout.
offload_wall_seconds() {
  local secs=""
  if [ -n "${CONTRACT_FILE:-}" ] && [ -r "${CONTRACT_FILE:-}" ]; then
    secs="$(extract_file_json_value "$CONTRACT_FILE" "budget.wall_seconds" 2>/dev/null || true)"
  fi
  if [ -z "$secs" ]; then
    secs="$(normalize_timeout_seconds "${TIMEOUT:-9m}" 2>/dev/null || true)"
  fi
  [[ "$secs" =~ ^[1-9][0-9]*$ ]] || secs="540"
  printf '%s' "$secs"
}

# One stderr line naming the wait; the watch itself is `fleet watch` (never a poll loop).
offload_wait_seconds_bound() {
  # Contract wall when known, else the wall timeout + a 300s courier grace, so an
  # executor that legitimately runs to its wall still gets its artifact through.
  local secs
  if [ -n "${CONTRACT_FILE:-}" ] && [ -r "${CONTRACT_FILE:-}" ]; then
    secs="$(extract_file_json_value "$CONTRACT_FILE" "budget.wall_seconds" 2>/dev/null || true)"
    [[ "$secs" =~ ^[1-9][0-9]*$ ]] || secs="$(normalize_timeout_seconds "${TIMEOUT:-9m}" 2>/dev/null || true)"
  else
    secs="$(normalize_timeout_seconds "${TIMEOUT:-9m}" 2>/dev/null || true)"
    [[ "$secs" =~ ^[1-9][0-9]*$ ]] || secs="540"
    secs=$((secs + 300))
  fi
  printf '%s' "$secs"
}

# The OUTER `timeout` for `fleet watch`: the remaining wait budget. Extra grace
# past the original deadline would let a late artifact land after expiry
# (MUST-FIX offload-receipt-deadline).
offload_watch_outer_timeout() { # $1 = remaining wait budget (seconds)
  local secs="${1:-}"
  [[ "$secs" =~ ^[1-9][0-9]*$ ]] || secs="540"
  printf '%s' "$secs"
}

# Classify a destination string: URL-shaped (scheme://… or scp-style [user@]host:path)
# vs a local path. The scp-style arm requires a colon with NO slash before the first
# colon and the value not to start with "/" — so a path containing a colon (e.g.
# /srv/a:b/r.git) stays a path, an absolute path never reads as host:path, and a
# standard SSH origin (scp user, at-sign, host, colon, org/repo.git) stays URL-shaped
# (MUST-FIX offload-scp-remote: a slash AFTER the colon is the repository path,
# not evidence of a local filesystem destination).
# Returns 0 when URL-shaped, 1 when it is a local path (MUST-FIX
# offload-repository-identity: the parser-side disclosure check and the destination
# comparison share this one classification).
offload_is_url_shaped() { # $1 destination
  local u="${1:-}" before=""
  case "$u" in
    *://*) return 0 ;;
    /*) return 1 ;;
    *:*)
      before="${u%%:*}"
      case "$before" in
        */*) return 1 ;;  # a slash before the first colon => a path
      esac
      return 0
      ;;
    *) return 1 ;;
  esac
}

# Normalize a remote URL's HOSTNAME only: RFC 3986 hostnames are case-insensitive, so
# `https://Host/r` and `https://host/r` are the same destination. The PATH is NEVER
# folded (MUST-FIX offload-repository-identity): on a case-sensitive filesystem
# /srv/Team.git and /srv/team.git are DIFFERENT repositories, and lowercasing the whole
# URL made them pass the origin-only guard. Accepts scheme://host[:port]/path with optional userinfo
# and scp-style [user@]host:path; anything else (including a bare local path) is returned
# unchanged. Callers MUST NOT echo either URL — see offload_validate_publish_destination's
# disclosure rule.
offload_url_host_lower() { # $1 url -> normalized url (stdout)
  local u="${1:-}"
  case "$u" in
    *://*)
      local prefix="${u%%://*}" rest="${u#*://}" auth_host rest2
      if [[ "$rest" == */* ]]; then
        auth_host="${rest%%/*}"; rest2="${rest#*/}"
      else
        auth_host="$rest"; rest2=""
      fi
      local host part hostnorm=""
      if [[ "$auth_host" == *@* ]]; then
        part="${auth_host%%@*}"; host="${auth_host#*@}"
      else
        part=""; host="$auth_host"
      fi
      # Fold the HOST only (the optional :port is numeric — folding it is harmless).
      hostnorm="${host,,}"
      if [ -n "$part" ]; then
        printf '%s://%s@%s' "$prefix" "$part" "$hostnorm"
      else
        printf '%s://%s' "$prefix" "$hostnorm"
      fi
      # The PATH keeps its case; an empty path prints nothing (no trailing slash).
      if [ -n "$rest2" ]; then
        printf '/%s' "$rest2"
      fi
      ;;
    *)
      # scp-style [user@]host:path — fold only the host part before the first colon.
      local hostpart="${u%%:*}" pathpart="${u#*:}"
      if [[ "$u" == *:* ]] && [[ "$hostpart" != */* ]]; then
        if [[ "$hostpart" == *@* ]]; then
          local user="${hostpart%%@*}" host="${hostpart#*@}"
          printf '%s@%s:%s' "$user" "${host,,}" "$pathpart"
        else
          printf '%s:%s' "${hostpart,,}" "$pathpart"
        fi
      else
        printf '%s' "$u"
      fi
      ;;
  esac
}

# Establish the REAL identity of a repository destination (MUST-FIX
# offload-repository-identity). A URL-shaped destination keeps its URL identity
# (hostname-folded by offload_url_host_lower); a LOCAL PATH is an alias of another
# path ONLY when both resolve to the same existing directory: case is preserved
# (/srv/Team.git and /srv/team.git are different repositories on a case-sensitive
# filesystem), a non-existent path is never an alias of anything (fail closed — the
# guard cannot prove it is origin's repository, so the destination comparison
# refuses), and a symlink/canonicalization difference collapses through
# `cd ... && pwd -P`. Prints the identity string on stdout; empty when no identity
# can be established.
# The Git working directory remotes are resolved against: --repo-root when given,
# else the process checkout. Relative remote paths are anchored HERE, never at a
# subdirectory cwd or the caller's original directory (MUST-FIX
# offload-relative-remote-root).
offload_remote_path_base() {
  local base="" top=""
  if [ -n "${REPO_ROOT:-}" ]; then
    base="$REPO_ROOT"
  else
    base="$(pwd -P 2>/dev/null || pwd)"
  fi
  top="$(env -u GIT_DIR -u GIT_WORK_TREE -u GIT_INDEX_FILE -u GIT_COMMON_DIR \
    git -C "$base" rev-parse --show-toplevel 2>/dev/null || true)"
  if [ -n "$top" ]; then
    (cd "$top" 2>/dev/null && pwd -P) || printf '%s' "$top"
  else
    printf '%s' "$base"
  fi
}

offload_repo_identity() { # $1 destination (URL or local path)
  local dest="${1:-}" resolved="" base=""
  [ -n "$dest" ] || return 0
  if offload_is_url_shaped "$dest"; then
    offload_url_host_lower "$dest"
    return 0
  fi
  resolved="$dest"
  case "$dest" in
    /*) ;;
    *)
      # Relative remote paths are stored relative to the repository, not the
      # caller's cwd. Resolve from the selected Git working directory before
      # testing existence and canonicalizing.
      base="$(offload_remote_path_base)"
      [ -n "$base" ] && resolved="${base}/${dest}"
      ;;
  esac
  if [ -d "$resolved" ]; then
    (cd "$resolved" 2>/dev/null && pwd -P) || true
  fi
}

# Compare two remote URLs as the SAME repository, never byte-for-byte (MUST-FIX
# offload-push-destination). A trailing "/" is stripped and ONE trailing ".git" is
# stripped from any scheme-shaped or SCP-style destination, so `https://host/r` and
# `https://host/r.git` count as one repository. An empty side never compares equal.
# (Returns 0 same / 1 different. Callers MUST NOT echo either URL — see
# offload_validate_publish_destination's disclosure rule.)
# (MUST-FIX offload-repository-identity) The comparison NEVER folds path case:
# /srv/Team.git and /srv/team.git are DIFFERENT repositories on a case-sensitive
# filesystem and must not pass the origin-only guard. Only the HOSTNAME is case-folded
# (RFC 3986 hostnames are case-insensitive). For two LOCAL-PATH destinations the real
# identity decides first (offload_repo_identity): both sides must resolve to the same
# existing directory — a case-differing path that is not an alias fails, and a path
# that does not exist fails closed (no identity, no alias). One URL-shaped side against
# one local-path side never compares equal: the two address spaces are distinct and no
# identity links them here.
offload_urls_same_repo() { # $1 url-a  $2 url-b
  local a="${1:-}" b="${2:-}"
  [ -n "$a" ] && [ -n "$b" ] || return 1
  # Classify each side BEFORE any normalization: URL-shaped (scheme:// or
  # scp-style [user@]host:path) vs everything else (a local path). The class is
  # taken from the RAW value so a path containing a colon (e.g. /srv/a:b/r.git)
  # stays a path, and case folding never changes the classification.
  local a_url=0 b_url=0
  offload_is_url_shaped "$a" && a_url=1
  offload_is_url_shaped "$b" && b_url=1
  if [ "$a_url" -eq 0 ] && [ "$b_url" -eq 0 ]; then
    # Both local paths: establish actual repository identity — same existing
    # directory => alias; a case-differing path (/srv/Team.git vs /srv/team.git)
    # or a path that does not exist fails closed (no identity, no alias).
    local ida="" idb=""
    ida="$(offload_repo_identity "$a")" || ida=""
    idb="$(offload_repo_identity "$b")" || idb=""
    [ -n "$ida" ] && [ -n "$idb" ] || return 1
    [ "$ida" = "$idb" ] && return 0
    return 1
  fi
  if [ "$a_url" -ne "$b_url" ]; then
    # URL-shaped vs local path: distinct address spaces, never an alias.
    return 1
  fi
  a="${a%/}"; b="${b%/}"
  case "$a" in *.git) a="${a%.git}" ;; esac
  case "$b" in *.git) b="${b%.git}" ;; esac
  a="${a%/}"; b="${b%/}"
  [ -n "$a" ] && [ -n "$b" ] || return 1
  # Fold case in the HOSTNAME ONLY (RFC 3986); the path keeps its case.
  a="$(offload_url_host_lower "$a")"; b="$(offload_url_host_lower "$b")"
  [ "$a" = "$b" ]
}

# The controller-side publication guard for an offloaded --publish-branch (MUST-FIX
# offload-push-destination, replacing the old fetch-URL-only check). The payload forwards
# the remote NAME verbatim and the executor pushes `git push <remote>`, so the EXECUTOR's
# effective push destinations decide where the branch lands: when the remote defines
# `remote.<r>.pushurl` (possibly multiple), git pushes to THOSE URLs and ignores the
# fetch URL entirely (verified against git 2.x). Validating only the fetch URL therefore
# let a remote with a separate pushurl pass validation, publish to ANOTHER repository,
# and fail the readback after the publication already happened.
#
# For EVERY effective push destination of the named remote (all `remote.<r>.pushurl`
# values when defined, else its fetch URL) require the destination to resolve to the SAME
# repository as origin's URL — before any task is submitted. An origin alias (a second
# remote name whose effective push destination is origin's repository) is fine; a
# different repository is not. The remote is resolved against the --repo-root repository
# when one was given (base_repo_git), because that is the repository the readback and
# the repo-root sync contract run against.
#
# DISCLOSURE (MUST-FIX offload-remote-url-disclosure): the refusal names the remote NAME
# and the mismatch — never a raw Git URL. HTTPS remotes routinely carry credentials
# (URLs that carry userinfo credentials before the host) and every string that leaves here lands in the result
# JSON's `error` AND in the task failure record via offload_refuse/record_task_fail_line.
offload_validate_publish_destination() { # $1 = remote name (already dash-checked at the parser)
  local remote="${1:-}"
  [ -n "$remote" ] || return 0
  local origin_url="" pub_url="" u=""
  # origin's URL is the reference the readback fetches from; without a readable one, no
  # destination can be proven origin-compatible.
  origin_url="$(base_repo_git remote get-url origin 2>/dev/null)" || origin_url=""
  if [ -z "$origin_url" ]; then
    offload_refuse "offload_publish_remote_mismatch" "--publish-branch ${remote}: origin has no readable URL, so the publication destination cannot be proven origin-compatible; the readback fetches origin and would fail to see a branch published elsewhere"
  fi
  # The named remote must exist to be validated at all: an unreadable name cannot be
  # proven origin-compatible (the same fail-closed shape as the old unknown-remote refusal).
  pub_url="$(base_repo_git remote get-url "$remote" 2>/dev/null)" || {
    offload_refuse "offload_publish_remote_mismatch" "--publish-branch ${remote}: no remote named ${remote} is configured, so its effective push destination cannot be proven origin-compatible; the readback fetches origin and would fail to see a branch published elsewhere"
  }
  # Effective push destinations: every remote.<r>.pushurl when the remote defines any
  # (git pushes to those and ignores the fetch URL), else the remote's fetch URL.
  local dests=()
  while IFS= read -r u; do [ -n "$u" ] && dests+=("$u"); done \
    < <(base_repo_git remote get-url --push --all "$remote" 2>/dev/null || true)
  if [ "${#dests[@]}" -eq 0 ]; then
    dests=("$pub_url")
  fi
  for u in "${dests[@]}"; do
    if ! offload_urls_same_repo "$u" "$origin_url"; then
      # The mismatch is reported by REMOTE NAME only — never the raw URLs (credentials).
      offload_refuse "offload_publish_remote_mismatch" "--publish-branch ${remote}: the remote ${remote}'s effective push destination does not resolve to the same repository as origin; the executor would push the committed branch to another repository while the controller reads the result back from origin — refusing before any task is created"
    fi
  done
  return 0
}

# The control-host offload path. Called once, BEFORE any local side effect (the caller
# site sits above worktree placement); it never returns — it exits with the result.
# $1 = reason code for a refusal JSON (offload_target_unavailable etc.).
# Refusal accounting: the JSON below certifies ZERO activity, which is only true BEFORE
# any task is created. OFFLOAD_TASK_ID/OFFLOAD_PHASE are maintained by offload_run: once
# a task exists the controller reports the actual phase and task id, and every counter
# whose true value depends on the remote run is null ("unknown"), never a false 0 — a
# false zero after submission can cause a duplicate dispatch.
offload_refuse() { # $1 reason  $2 detail
  local reason="$1" detail="${2:-}"
  local phase="${OFFLOAD_PHASE:-send}"
  local task_json="null"
  [ -n "${OFFLOAD_TASK_ID:-}" ] && task_json="\"$(_flat_json_escape "$OFFLOAD_TASK_ID")\""
  # A refusal is a NON-COMMITTED result: the frozen-contract validator requires branch
  # null for every non-committed result, so the controller emits null here too — the
  # requested branch string on a refusal would be rejected by the controller's own validator.
  local branch_json="null"
  local dispatcher_called="false" model_calls="0" mutation_attempts="0" gate_attempts="0" resources_created="0"
  if [ "$phase" != "send" ]; then
    # After submission the dispatcher HAS been called (the task was created) and the
    # remote activity counts are unknown, not zero. The counters may be emitted as null:
    # consumers validate required-field PRESENCE, not a closed value set, and a false 0
    # after submission is the duplicate-dispatch hazard this refuses.
    dispatcher_called="true"; model_calls="null"; mutation_attempts="null"; gate_attempts="null"; resources_created="null"
  fi
  # Repository synchronization fields (MUST-FIX offload-repo-root / offload-skipped-sync-field):
  # every controller-generated refusal stamps repo_root_branch from REPO_ROOT_BRANCH_JSON,
  # defaulting to null when synchronization was skipped (no --repo-root, missing artifact,
  # or a pre-verification refusal).
  local repo_root_fields=""
  repo_root_fields=", \"repo_root_branch\": ${REPO_ROOT_BRANCH_JSON:-null}"
  [ -n "${REPO_ROOT_BRANCH_ERROR:-}" ] && repo_root_fields="${repo_root_fields}, \"repo_root_branch_error\": \"$(_flat_json_escape "$REPO_ROOT_BRANCH_ERROR")\""
  printf '{ "status": "refused", "reason": "%s", "fleet_task": %s, "runner": "%s", "model": "%s", "branch": %s, "base": "%s", "commit": null, "files_changed": 0, "insertions": 0, "deletions": 0, "worktree": null, "agent_log": null, "error": "%s", "dispatcher_called": %s, "model_calls": %s, "mutation_attempts": %s, "gate_attempts": %s, "resources_created": %s, "zero_diff_receipt_digest": null, "skill_mode_effective": "%s", "skills_injected": %s, "run_id": %s, "duplex": %s, "retention_lease": null, "usage": null, "num_turns": null, "offload": { "target": "%s", "source": "%s", "task": %s, "phase": "%s", "refused": "%s" }%s }\n' \
    "$(_flat_json_escape "$reason")" \
    "$(declare -F dispatch_fleet_task_json >/dev/null 2>&1 && dispatch_fleet_task_json "${PROMPT_FILE:-}" || printf 'null')" \
    "$(current_runner_name)" "$(_flat_json_escape "${MODEL:-}")" "$branch_json" "$(_flat_json_escape "${BASE:-}")" \
    "$(_flat_json_escape "${detail:-$reason}")" \
    "$dispatcher_called" "$model_calls" "$mutation_attempts" "$gate_attempts" "$resources_created" \
    "${EFFECTIVE_SKILL_MODE:-off}" "${SKILLS_INJECTED_JSON:-[]}" \
    "$([ -n "${DISPATCH_RUN_ID:-}" ] && printf '"%s"' "$(_flat_json_escape "$DISPATCH_RUN_ID")" || printf 'null')" \
    "$([ "${IS_PI:-0}" -eq 1 ] 2>/dev/null && printf '"rpc"' || printf 'null')" \
    "$(_flat_json_escape "$OFFLOAD_TARGET")" "$(_flat_json_escape "$OFFLOAD_TARGET_SOURCE")" "$task_json" "$(_flat_json_escape "$phase")" "$(_flat_json_escape "$reason")" \
    "$repo_root_fields"
  record_task_fail_line "refused" "${detail:-$reason}" "$reason"
  exit 3
}

offload_run() {
  local fleet_bin task_id out rc=0 payload_file="" result_file="" watch_bound="" watch_outer=""
  # Refusal accounting state (offload_refuse reads these): the phase the controller is
  # in and the id of the task it created, so a post-submission refusal never certifies
  # zero activity.
  OFFLOAD_PHASE="send"
  OFFLOAD_TASK_ID=""
  # --repo-root sync deferral (MUST-FIX offload-sync-before-binding): 1 once the
  # committed receipt verified, so the sync runs AFTER the artifact + run-ID
  # validation; 0 for every non-committed receipt (nothing to sync) and at entry.
  rr_sync_pending=0
  fleet_bin="$(offload_fleet_bin)"
  command -v "$fleet_bin" >/dev/null 2>&1 \
    || offload_refuse "offload_target_unavailable" "fleet CLI (${fleet_bin}) is not on PATH; the offload target seat cannot be reached — no local fallback (a fallback re-runs the 81%-disk failure mode)"

  # Gated offloads: the per-turn gate rules are armed LOCALLY (--gate-rules arms the
  # local cc-shim/claude-native session via per-turn-gate-arm.js). The offload payload
  # carries no gate configuration the executor could enforce, so a gated dispatch is
  # refused BEFORE any task is created — never silently dropped.
  if [ -n "${GATE_RULES_FILE:-}" ]; then
    offload_refuse "offload_gate_rules_unsupported" "--gate-rules arms a local per-turn gate; the offload payload carries no gate configuration the executor can enforce — gated dispatches must run local (unset --gate-rules, or unset the offload target)"
  fi

  # Strict-contract offloads: the contract is enforced by the LOCAL strict postchecks
  # (run_strict_contract_postchecks) and never travels in the offload payload, so an
  # executor could report committed without ever enforcing it. Refuse BEFORE task
  # creation — the same fail-closed shape as the gate-rules refusal above.
  if [ "${STRICT_CONTRACT:-0}" -eq 1 ]; then
    offload_refuse "offload_strict_contract_unsupported" "--strict-contract enforcement (contract checks, scope limits, strict postchecks) runs on the LOCAL rail only; the offload payload carries no contract the executor can enforce — strict-contract dispatches must run local (unset --strict-contract, or unset the offload target)"
  fi

  # --- payload: task, branch, base, runner, model, effort, timeouts, brief (+ref) ---
  # Every nullable member starts empty: the builder maps "" to JSON null. (It once started
  # brief_ref at the STRING "null", which the builder passed through verbatim — a wire payload
  # carrying "null" as a value where the contract says null, for every run.)
  local brief_bytes=0 brief_ref=""
  brief_bytes="$(wc -c < "${PROMPT_FILE:-/nonexistent}" 2>/dev/null | tr -d ' ' || printf '0')"
  [[ "$brief_bytes" =~ ^[0-9]+$ ]] || brief_bytes=0
  local brief_field=""
  if [ "$brief_bytes" -gt 60000 ]; then
    # Large brief: `fleet upload` artifact id, never a truncated body (invariant 4).
    local up_out
    up_out="$(timeout 60 "$fleet_bin" upload "$PROMPT_FILE" --summary "hetero offload payload brief ($(wc -c < "$PROMPT_FILE" | tr -d ' ') bytes)")" || up_out=""
    brief_ref="$(printf '%s' "$up_out" | node -e '
let s = "";
process.stdin.on("data", (d) => { s += d; });
process.stdin.on("end", () => {
  const m = String(s).match(/\b[0-9a-f]{64}\b/);
  if (m) process.stdout.write(m[0]);
});' 2>/dev/null)"
    if [ -z "$brief_ref" ]; then
      offload_refuse "offload_target_unavailable" "fleet upload of the offload brief failed; the payload must never carry a truncated brief"
    fi
  else
    brief_field="$PROMPT_FILE"
  fi

  # Publication remote must be origin-compatible (MUST-FIX offload-publish-remote;
  # MUST-FIX offload-push-destination). The payload forwards --publish-branch verbatim,
  # but this controller's readback ALWAYS fetches the candidate branch back from `origin`.
  # Publishing to a DIFFERENT repository therefore produces a successful push followed by
  # a readback that cannot see it — a failed verification of a run that actually
  # published. Require the remote's EFFECTIVE PUSH destinations (pushurl(s) when the
  # remote defines any — git pushes there and ignores the fetch URL — else the fetch URL)
  # to resolve to origin's repository BEFORE submitting; an origin alias (a second remote
  # name pointing at the same repository) is fine, a different repository is not. The
  # refusals name remote names only, never raw URLs (MUST-FIX offload-remote-url-disclosure).
  local publish_remote="${PUBLISH_BRANCH:-}"
  if [ -n "$publish_remote" ]; then
    offload_validate_publish_destination "$publish_remote"
  fi

  local wall_secs
  wall_secs="$(offload_wall_seconds)"
  payload_file="$(mktemp -t 'dispatch-hetero-offload-XXXXXX')" || offload_refuse "offload_payload_failed" "cannot allocate the offload payload temp"
  OFFLOAD_TMP_FILE="$payload_file"
  local base_sha="${BASE_SHA:-}"
  # The run identity is MANDATORY on the wire (MUST-FIX offload-null-run-binding): the
  # payload's run_id is what binds the readback pair to THIS round, and a null there
  # downgrades the validator to "compare the pair to itself" — a mutually consistent
  # receipt+artifact from another round then passes. DISPATCH_RUN_ID is generated above
  # for every dispatch; if it is somehow empty here, generate one NOW rather than send a
  # payload the validator cannot bind.
  if [ -z "${DISPATCH_RUN_ID:-}" ]; then
    DISPATCH_RUN_ID="hetero-offload-${DISPATCH_STARTED_EPOCH:-$(date -u '+%s')}-$$-$(head -c2 /dev/urandom | od -An -tx1 | tr -d ' \n')"
  fi
  # The brief is read INSIDE the builder from its file path — never through shell command
  # substitution: $(cat ...) strips the file's trailing newlines (the contract is the prompt
  # byte-for-byte, invariant 4) and `|| true` there would also swallow a read failure.
  # A read error is a refusal, not a silently shortened payload.
  node -e '
const fs = require("fs");
const a = process.argv.slice(1);
const [schema, kind, task, branch, base, baseSha, runner, model, effort, size, wallSpec, idleSpec, hardSpec, wallSeconds, runId, briefPath, briefRef, publishBranch] = a;
let brief = null;
if (briefPath) {
  try { brief = fs.readFileSync(briefPath, "utf8"); }
  catch (e) { process.stderr.write("brief read failed: " + e.message + "\n"); process.exit(1); }
}
const payload = {
  schema: 1,
  kind,
  task: task || null,
  run_id: runId || null,
  branch,
  base,
  base_sha: baseSha || null,
  runner: runner || null,
  model: model || null,
  effort: effort || null,
  size: size || null,
  timeouts: { wall: wallSpec, idle: idleSpec, hard: hardSpec || null },
  wall_seconds: Number(wallSeconds),
  brief,
  brief_ref: briefRef || null,
  publish_branch: publishBranch || null,
};
process.stdout.write(JSON.stringify(payload) + "\n");
' 1 "hetero_dispatch" "${HETERO_FLEET_TASK_ID:-}" "${BRANCH:-}" "${BASE:-}" "$base_sha" \
    "${RUNNER:-auto}" "${MODEL:-}" "$([ "${EFFORT_EXPLICIT:-0}" -eq 1 ] && printf '%s' "${EFFORT:-}" || true)" "${DISPATCH_SIZE_VALUE:-}" \
    "${TIMEOUT:-9m}" "${IDLE_TIMEOUT:-5m}" "${HARD_TIMEOUT:-}" "$wall_secs" \
    "${DISPATCH_RUN_ID:-}" "$brief_field" "$brief_ref" "${PUBLISH_BRANCH:-}" \
    >"$payload_file" 2>/dev/null \
    || { rm -f "$payload_file"; OFFLOAD_TMP_FILE=""; offload_refuse "offload_payload_failed" "cannot build the offload payload (the brief is read inline from its file; a read failure refuses, never shortens the contract)"; }

  # --- send: fleet dispatch to the target seat, payload as the task text ---
  # A send that fails or returns no id is AMBIGUOUS: the request reached the server, so
  # the task may exist even though this process saw no id (timeout, lost reply, a non-zero
  # exit after acceptance). Marking that "not dispatched, zero activity" is the
  # duplicate-dispatch hazard: a caller reading the receipt would re-dispatch the same
  # unit. From here on the phase is "submitted" and the counters unknown — see
  # offload_refuse. (MUST-FIX offload-create-uncertain.)
  # The task text is positional (fleet dispatch --help: no --body-file, no stdin):
  # first line = title, payload JSON = the last line, verbatim.
  local title="hetero offload: ${BRANCH:-<branch>}"
  local task_text=""
  task_text="$(cat "$payload_file")" || task_text=""
  if [ -z "$task_text" ]; then
    rm -f "$payload_file"; OFFLOAD_TMP_FILE=""
    offload_refuse "offload_payload_failed" "the offload payload is empty or unreadable; refusing to send an empty dispatch text"
  fi
  local -a send_args=()
  # The hub refuses a dispatch without --size; when a size resolved, this is the same
  # classified value the local path stamps — never an invented one (the size source
  # contract is "never guessed"): an empty size sends without the flag and the hub's
  # own refusal surfaces through offload_target_unavailable.
  [ -n "${DISPATCH_SIZE_VALUE:-}" ] && send_args+=(--size "$DISPATCH_SIZE_VALUE")
  # Nest under the caller's fleet task when there is one; otherwise this is deliberately
  # a root (a shell dispatch has no "current task" to inherit).
  if [ -n "${HETERO_FLEET_TASK_ID:-}" ]; then
    send_args+=(--parent "$HETERO_FLEET_TASK_ID")
  else
    send_args+=(--root new)
  fi
  OFFLOAD_PHASE="submitted"
  rc=0
  offload_capture timeout 60 "$fleet_bin" dispatch "$OFFLOAD_TARGET" "${send_args[@]}" "${title}"$'\n\n'"${task_text}" || rc=$?
  out="${OFFLOAD_CAP_OUT:-}"
  if [ "$rc" -ne 0 ]; then
    rm -f "$payload_file"; OFFLOAD_TMP_FILE=""
    offload_refuse "offload_target_unavailable" "fleet dispatch on ${OFFLOAD_TARGET} failed (rc=${rc}); the task may exist server-side (submission is ambiguous, not a confirmed non-dispatch): $(printf '%s' "${OFFLOAD_CAP_ERR:-$out}" | head -n 1)"
  fi
  if [ -n "${OFFLOAD_CAP_ERR:-}" ]; then
    printf 'dispatch-hetero: warn: fleet dispatch stderr: %s\n' "$(printf '%s' "$OFFLOAD_CAP_ERR" | head -n 1)" >&2
  fi
  task_id="$(printf '%s' "$out" | node -e '
let s = "";
process.stdin.on("data", (d) => { s += d; });
process.stdin.on("end", () => {
  // fleet dispatch answers with a success JSON line carrying ok:true and message_id
  // (the created task id). Progress lines around it may echo OTHER ids (the parent the
  // send nested under), so the structured field wins over any raw ULID scan; the old
  // bare-id scan stays as the fallback for a shim that prints only the id.
  for (const line of String(s).split("\n")) {
    const t = line.trim();
    if (!t.startsWith("{") || !t.endsWith("}")) continue;
    try {
      const j = JSON.parse(t);
      if (j && j.ok === true && typeof j.message_id === "string" && /^[0-9A-HJKMNP-TV-Z]{26}$/.test(j.message_id.trim())) {
        process.stdout.write(j.message_id.trim());
        return;
      }
    } catch { /* not JSON; keep scanning */ }
  }
  const m = String(s).match(/\b[0-9A-HJKMNP-TV-Z]{26}\b/) || String(s).match(/\b[0-9A-Za-z]{20,}\b/);
  if (m) process.stdout.write(m[0]);
});' 2>/dev/null)"
  if [ -z "$task_id" ]; then
    # Same ambiguity as a failed send: no id back does not prove no task exists. The
    # phase is already "submitted" (set above the call) and the counters stay unknown.
    rm -f "$payload_file"; OFFLOAD_TMP_FILE=""
    offload_refuse "offload_target_unavailable" "fleet dispatch on ${OFFLOAD_TARGET} returned no task id; the task may exist server-side (submission is ambiguous, not a confirmed non-dispatch): $(printf '%s' "$out" | head -n 1)"
  fi
  OFFLOAD_TASK_ID="$task_id"
  OFFLOAD_PHASE="submitted"
  rm -f "$payload_file"; OFFLOAD_TMP_FILE=""
  printf 'dispatch-hetero: offload: dispatched to %s as task %s\n' "$OFFLOAD_TARGET" "$task_id" >&2

  # --- wait: fleet watch only (the repo's sanctioned wait; bound = contract wall) ---
  # Watch and task-show are both capped by the remaining budget to the original
  # deadline (MUST-FIX offload-receipt-deadline). A watch failure other than the
  # outer-timeout kill (124) is a warning (the readback still proceeds — the receipt
  # may already be on the task); ONLY 124 is the offload_wait_timeout refusal.
  # MUST-FIX offload-receipt-race: a wakeup on the terminal progress update can land
  # before the separate [offload:json] comment. Keep watching and reading until BOTH
  # records are present or the original deadline expires — never refuse a healthy
  # dispatch on the first incomplete read.
  watch_bound="$(offload_wait_seconds_bound)"
  local wait_deadline remaining now
  wait_deadline=$(( $(date +%s) + watch_bound ))
  local receipt_line="" artifact_ref=""
  while :; do
    now="$(date +%s)"
    remaining=$((wait_deadline - now))
    if [ "$remaining" -lt 1 ]; then
      break
    fi
    watch_outer="$(offload_watch_outer_timeout "$remaining")"
    rc=0
    out="$(timeout "$watch_outer" "$fleet_bin" watch --task "$task_id" --timeout "$remaining" 2>&1)" || rc=$?
    if [ "$rc" -eq 124 ]; then
      offload_refuse "offload_wait_timeout" "fleet watch on offload task ${task_id} exceeded its bound (${watch_bound}s, outer ${watch_outer}s); the remote run continues within its own limits — trace it on task ${task_id}"
    elif [ "$rc" -ne 0 ]; then
      printf 'dispatch-hetero: warn: fleet watch on task %s failed (rc=%s): %s — reading the task anyway\n' \
        "$task_id" "$rc" "$(printf '%s' "$out" | head -n 1)" >&2
    fi
    rc=0

    # --- read the task: terminal receipt line + [offload:json] ref ---
    now="$(date +%s)"
    remaining=$((wait_deadline - now))
    if [ "$remaining" -lt 1 ]; then
      break
    fi
    offload_capture timeout "$remaining" "$fleet_bin" task show "$task_id" --json || rc=$?
    out="${OFFLOAD_CAP_OUT:-}"
    if [ "$rc" -ne 0 ]; then
      offload_refuse "offload_result_unreadable" "fleet task show ${task_id} failed (rc=${rc}): $(printf '%s' "${OFFLOAD_CAP_ERR:-$out}" | head -n 1)"
    fi
    if [ -n "${OFFLOAD_CAP_ERR:-}" ]; then
      printf 'dispatch-hetero: warn: fleet task show stderr: %s\n' "$(printf '%s' "$OFFLOAD_CAP_ERR" | head -n 1)" >&2
    fi
    rc=0
    receipt_line=""
    artifact_ref=""
    # The terminal line goes through `fleet task update` (the task's `progress` field); the
    # [offload:json] ref comment goes through `fleet task comment` (the comments array). Read
    # both channels so either one landing late is still seen.
    receipt_line="$(printf '%s' "$out" | node -e '
let s = "";
process.stdin.on("data", (d) => { s += d; });
process.stdin.on("end", () => {
  let task;
  try { task = JSON.parse(s); } catch { process.exit(0); }
  const t = task && typeof task.task === "object" && task.task !== null ? task.task : task;
  const lines = [];
  if (t && typeof t.progress === "string" && t.progress.trim()) {
    for (const l of t.progress.split("\n")) if (l.trim()) lines.push(l);
  }
  const comments = t && Array.isArray(t.comments) ? t.comments : [];
  for (const c of comments) {
    if (c && typeof c.text === "string" && c.text.trim()) lines.push(c.text);
  }
  const line = lines.filter((x) => /^\s*\[dispatch:[^\]]+\]/.test(x)).pop();
  if (line) process.stdout.write(line.trim());
});' 2>/dev/null)"
    artifact_ref="$(printf '%s' "$out" | node -e '
let s = "";
process.stdin.on("data", (d) => { s += d; });
process.stdin.on("end", () => {
  let task;
  try { task = JSON.parse(s); } catch { process.exit(0); }
  const t = task && typeof task.task === "object" && task.task !== null ? task.task : task;
  const lines = [];
  const comments = t && Array.isArray(t.comments) ? t.comments : [];
  for (const c of comments) {
    if (c && typeof c.text === "string" && c.text.trim()) lines.push(c.text);
  }
  const line = lines.filter((x) => x.trim().startsWith("[offload:json]")).pop();
  if (line) { const m = line.trim().match(/\b[0-9a-f]{64}\b/); if (m) process.stdout.write(m[0]); }
});' 2>/dev/null)"
    if [ -n "$receipt_line" ] && [ -n "$artifact_ref" ]; then
      now="$(date +%s)"
      remaining=$((wait_deadline - now))
      if [ "$remaining" -lt 1 ]; then
        offload_refuse "offload_wait_timeout" "offload task ${task_id} produced the receipt pair after the original deadline (${watch_bound}s); a late artifact is not accepted"
      fi
      break
    fi
  done
  now="$(date +%s)"
  remaining=$((wait_deadline - now))
  if [ "$remaining" -lt 1 ] && [ -n "$receipt_line" ] && [ -n "$artifact_ref" ]; then
    offload_refuse "offload_wait_timeout" "offload task ${task_id} produced the receipt pair after the original deadline (${watch_bound}s); a late artifact is not accepted"
  fi
  if [ -z "$receipt_line" ] || [ -z "$artifact_ref" ]; then
    offload_refuse "offload_result_unreadable" "offload task ${task_id} carries no terminal receipt line / [offload:json] ref yet (receipt='${receipt_line:-<none>}' ref='${artifact_ref:-<none>}')"
  fi
  local receipt_run_id="" receipt_status="" receipt_sha="" receipt_parsed=""
  # Parse the terminal-line grammar ONCE, positionally:
  #   [dispatch:<role>] <run_id> <status> sha=<sha|-> log=<path|->
  # Three separate seds are not equivalent: `s/.*sha=([^ ]+).*/\1/p` is GREEDY and takes
  # the LAST `sha=` anywhere on the line, so a log path containing `sha=` — or a receipt
  # whose real sha field is `-` — lets that path override the actual field and binds the
  # readback to a commit the receipt never named. (MUST-FIX offload-receipt-sha-field.)
  receipt_parsed="$(printf '%s' "$receipt_line" | node -e '
let s = "";
process.stdin.on("data", (d) => { s += d; });
process.stdin.on("end", () => {
  const m = String(s).match(/^\[dispatch:([^\]]+)\]\s+(\S+)\s+(\S+)\s+sha=(\S+)\s+log=(\S+)\s*$/);
  if (!m) { process.stdout.write(JSON.stringify({ ok: false })); return; }
  process.stdout.write(JSON.stringify({ ok: true, run_id: m[2], status: m[3], sha: m[4] }));
});' 2>/dev/null)"
  if ! printf '%s' "$receipt_parsed" | node -e '
let j; try { j = JSON.parse(process.argv[1] || ""); } catch { j = null; }
process.exit(j && j.ok === true ? 0 : 1);
' "$receipt_parsed" 2>/dev/null; then
    offload_refuse "offload_result_unreadable" "terminal receipt line does not match the documented grammar '[dispatch:<role>] <run_id> <status> sha=<sha> log=<path|->': '${receipt_line}'"
  fi
  receipt_run_id="$(printf '%s' "$receipt_parsed" | node -e '
let j; try { j = JSON.parse(process.argv[1] || ""); } catch { j = {}; }
process.stdout.write(String((j && j.run_id) || ""));
' "$receipt_parsed" 2>/dev/null)"
  receipt_status="$(printf '%s' "$receipt_parsed" | node -e '
let j; try { j = JSON.parse(process.argv[1] || ""); } catch { j = {}; }
process.stdout.write(String((j && j.status) || ""));
' "$receipt_parsed" 2>/dev/null)"
  receipt_sha="$(printf '%s' "$receipt_parsed" | node -e '
let j; try { j = JSON.parse(process.argv[1] || ""); } catch { j = {}; }
process.stdout.write(String((j && j.sha) || ""));
' "$receipt_parsed" 2>/dev/null)"
  [ -n "$receipt_status" ] || receipt_status="failure"
  { [ "$receipt_sha" = "-" ] || [ -z "$receipt_sha" ]; } && receipt_sha=""
  # Only a COMMITTED receipt names a commit: a "-" sha means nothing was published, and
  # branch verification is restricted to committed receipts. An unpublished sha is cleared
  # here so it can never drive a fetch or replace the executor's verdict.
  if [ "$receipt_status" != "committed" ]; then receipt_sha=""; fi
  case "$receipt_sha" in
    ""|-) receipt_sha="" ;;
    *[!0-9a-fA-F]*)
      offload_refuse "offload_receipt_binding_failed" "terminal receipt sha '${receipt_sha}' is not a valid commit sha; refusing to bind an unrecognizable receipt" ;;
  esac

  # --- fetch back the branch from origin, NO force; head must equal the receipt sha ---
  # Branch verification runs ONLY for committed receipts: every other status is read back
  # as-is (the executor's verdict stands; an unpublished sha must never trigger a fetch).
  # This fetch is origin-BY-CONSTRUCTION: the publication guard above refuses any
  # --publish-branch whose effective push destination is not origin's repository before
  # the task is submitted, so a successfully published run is always visible here.
  # (MUST-FIX offload-publish-remote; MUST-FIX offload-push-destination.)
  #
  # EVERY git command below runs against the --repo-root repository when one was given —
  # the same one the local rail's fetch-back contract targets (MUST-FIX offload-repo-root).
  # The old code fetched into the caller's checkout and exited: a caller running from a
  # separate clone never received the candidate branch in the main repository at all.
  # The timeout-wrapped fetch calls git directly with the same -C selection (timeout(1)
  # cannot exec the base_repo_git bash function — see the default-base fetch note above);
  # the unbounded calls run through base_repo_git.
  local fetch_rc=0 fetch_err="" head_sha="" stats_json=""
  if [ "$receipt_status" = "committed" ]; then
    if [ -z "$receipt_sha" ]; then
      offload_refuse "offload_receipt_binding_failed" "committed receipt carries no commit sha (sha='-'): nothing to verify against origin/${BRANCH}"
    fi
    local -a rr_fetch_git=(git)
    [ -n "$REPO_ROOT" ] && rr_fetch_git+=(-C "$REPO_ROOT")
    fetch_err="$(timeout 120 "${rr_fetch_git[@]}" fetch --no-tags --no-recurse-submodules origin "refs/heads/${BRANCH}:refs/remotes/origin/${BRANCH}" 2>&1)" || fetch_rc=$?
    if [ "$fetch_rc" -ne 0 ]; then
      offload_refuse "offload_fetch_failed" "git fetch origin refs/heads/${BRANCH} failed (rc=${fetch_rc}): $(printf '%s' "$fetch_err" | head -n 1)"
    fi
    head_sha="$(base_repo_git rev-parse --verify --quiet "refs/remotes/origin/${BRANCH}^{commit}" 2>/dev/null || true)"
    if [ -z "$head_sha" ]; then
      offload_refuse "offload_receipt_binding_failed" "fetched origin/${BRANCH} has no commit"
    fi
    if [ "$head_sha" != "$receipt_sha" ]; then
      # Fail closed: the branch was fast-forwarded by another round after this round's
      # receipt line — what came back is NOT this round's result (non-force push cannot
      # prevent this; only the sha equality can).
      offload_refuse "offload_receipt_binding_failed" "fetched head ${head_sha} != this round's receipt sha ${receipt_sha}; the branch moved after the receipt — refusing another round's commits as this round's result"
    fi
    # Base binding, TWO parts (MUST-FIX offload-base-as-result):
    # (a) the submitted base must be a RESOLVED sha. An empty `base_sha` means the base
    #     was never resolved, and an unresolved base cannot prove descent — the ancestry
    #     check below would be silently skipped.
    # (b) git treats a commit as its OWN ancestor, so `merge-base --is-ancestor $base $c`
    #     PASSES when $c IS the base: a candidate branch left pointing at the submitted
    #     base verifies as "committed" and `git show` then attributes the BASE commit's
    #     own changes to this dispatch. A committed receipt equal to the base is refused.
    if [ -z "$base_sha" ]; then
      offload_refuse "offload_base_binding_failed" "the submitted base sha is empty; descent from the base cannot be proven — refusing a committed receipt that cannot be bound to a base"
    fi
    if [ "$receipt_sha" = "$base_sha" ]; then
      offload_refuse "offload_base_binding_failed" "the committed sha ${receipt_sha} EQUALS the submitted base; the candidate branch never advanced past the base — git would report the base commit's own changes as this round's result"
    fi
    if ! base_repo_git merge-base --is-ancestor "$base_sha" "$receipt_sha" 2>/dev/null; then
      offload_refuse "offload_base_binding_failed" "fetched commit ${receipt_sha} does not descend from the submitted base ${base_sha}; the executor ran against a stale base — refusing the result as bound to the wrong base"
    fi
    # Local re-derivation of the stats (invariant 2: never trust the remote's numbers).
    # `git show --numstat --format=` handles the parentless-commit edge (a single commit
    # whose parent is empty would make `<sha>^` invalid); an empty diff is all-zero stats.
    # Fail CLOSED: a committed receipt whose stats cannot be derived locally is refused —
    # never fall back to {} and let unverified remote numbers stand.
    stats_json="$(base_repo_git show --numstat --format= "$receipt_sha" 2>/dev/null | node -e '
let s = "";
process.stdin.on("data", (d) => { s += d; });
process.stdin.on("end", () => {
  let files = 0, ins = 0, del = 0;
  for (const line of s.split("\n")) {
    const m = line.split("\t");
    if (m.length < 3) continue;
    files += 1;
    if (m[0] !== "-") ins += Number(m[0]);
    if (m[1] !== "-") del += Number(m[1]);
  }
  process.stdout.write(JSON.stringify({ files_changed: files, insertions: ins, deletions: del }));
});' 2>/dev/null)"
    local git_show_rc="${PIPESTATUS[0]:-0}"
    if [ "$git_show_rc" -ne 0 ] || ! printf '%s' "$stats_json" | node -e '
const j = JSON.parse(require("fs").readFileSync(0, "utf8"));
const ok = j && typeof j === "object"
  && Number.isInteger(j.files_changed) && j.files_changed >= 0
  && Number.isInteger(j.insertions) && j.insertions >= 0
  && Number.isInteger(j.deletions) && j.deletions >= 0;
process.exit(ok ? 0 : 1);
' 2>/dev/null; then
      offload_refuse "offload_stats_unavailable" "local stats re-derivation over the committed sha ${receipt_sha} failed (git show rc=${git_show_rc}); a committed receipt is never reported with unverified stats"
    fi
    # Repository synchronization contract (MUST-FIX offload-repo-root): the local rail
    # fetches the committed candidate branch back into --repo-root after verification
    # (sync_branch_to_repo_root) and reports repo_root_branch/repo_root_branch_error.
    # An offloaded run honors the same contract, but the sync runs LATER — only AFTER the
    # result artifact and the run-ID binding have validated (MUST-FIX
    # offload-sync-before-binding): syncing here would install another round's commit
    # into --repo-root before the validator could refuse the pair. The deferred block
    # below sets rr_sync_pending=1; see the sync site after the artifact validation.
    # A failed sync is a warning + repo_root_branch_error, never a failed run (the local
    # rail's shape).
    rr_sync_pending=0
    if [ -n "$REPO_ROOT" ]; then
      rr_sync_pending=1
      # MUST-FIX offload-same-repo-sync: the documented contract skips local
      # branch synchronization when --repo-root is the caller's clone. Compare
      # canonical Git common directories — a path-string equality check misses
      # a worktree vs its main checkout, and scheduling sync whenever REPO_ROOT
      # is nonempty created or advanced a local branch the contract leaves alone.
      local _sync_caller="${LANE_CALLER_CHECKOUT:-}"
      local _sync_caller_common="" _sync_target_common=""
      if [ -n "$_sync_caller" ]; then
        _sync_caller_common="$(env -u GIT_DIR -u GIT_WORK_TREE -u GIT_INDEX_FILE -u GIT_COMMON_DIR \
          git -C "$_sync_caller" rev-parse --git-common-dir 2>/dev/null || true)"
        _sync_target_common="$(env -u GIT_DIR -u GIT_WORK_TREE -u GIT_INDEX_FILE -u GIT_COMMON_DIR \
          git -C "$REPO_ROOT" rev-parse --git-common-dir 2>/dev/null || true)"
        case "$_sync_caller_common" in
          /*) _sync_caller_common="$(cd "$_sync_caller_common" 2>/dev/null && pwd -P)" || true ;;
          "") ;;
          *)  _sync_caller_common="$(cd "$_sync_caller/$_sync_caller_common" 2>/dev/null && pwd -P)" || true ;;
        esac
        case "$_sync_target_common" in
          /*) _sync_target_common="$(cd "$_sync_target_common" 2>/dev/null && pwd -P)" || true ;;
          "") ;;
          *)  _sync_target_common="$(cd "$REPO_ROOT/$_sync_target_common" 2>/dev/null && pwd -P)" || true ;;
        esac
        if [ -n "$_sync_caller_common" ] && [ "$_sync_caller_common" = "$_sync_target_common" ]; then
          rr_sync_pending=0
          REPO_ROOT_BRANCH_JSON="null"
          REPO_ROOT_BRANCH_ERROR=""
        fi
      fi
    fi
  fi

  # --- complete result JSON: fleet fetch <ref> ---
  result_file="$(mktemp -t 'dispatch-hetero-offload-result-XXXXXX')" || { offload_refuse "offload_result_unreadable" "cannot allocate the result temp"; }
  OFFLOAD_TMP_FILE="$result_file"
  rc=0
  timeout 120 "$fleet_bin" fetch "$artifact_ref" "$result_file" >/dev/null 2>&1 || rc=$?
  if [ "$rc" -ne 0 ] || [ ! -s "$result_file" ]; then
    rm -f "$result_file"; OFFLOAD_TMP_FILE=""
    offload_refuse "offload_result_unreadable" "fleet fetch ${artifact_ref} failed (rc=${rc}); the artifact is the only complete-result channel for an offloaded run"
  fi
  # Validate: parseable JSON object; the COMPLETE frozen-contract field set present with
  # status-appropriate usable types. Missing/bad fields = refusal (non-zero exit). The
  # artifact is bound to THIS round: the artifact run_id must equal the run id this
  # round SUBMITTED (DISPATCH_RUN_ID, echoed by the executor on the receipt line), the
  # receipt's own run id must agree with it, the artifact's status must equal the
  # receipt status, and a committed artifact's branch/commit must equal the requested
  # branch and the receipt sha. Comparing only against the receipt is not enough: a
  # mutually consistent receipt+artifact pair from ANOTHER run would pass it.
  rc="$(node -e '
const fs = require("fs");
let doc;
try { doc = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); } catch (e) { console.log("parse:" + e.message); process.exit(0); }
if (!doc || typeof doc !== "object" || Array.isArray(doc)) { console.log("not_an_object"); process.exit(0); }
const [receiptRunId, receiptStatus, receiptSha, branch, submittedRunId] = process.argv.slice(2);
const required = ["status", "runner", "model", "branch", "base", "commit", "files_changed", "insertions", "deletions", "error"];
const missing = required.filter((k) => !(k in doc));
if (missing.length) { console.log("missing:" + missing.join(",")); process.exit(0); }
if (typeof doc.status !== "string" || !doc.status) { console.log("bad:status"); process.exit(0); }
if (typeof doc.runner !== "string" || !doc.runner) { console.log("bad:runner"); process.exit(0); }
if (typeof doc.model !== "string" || !doc.model) { console.log("bad:model"); process.exit(0); }
for (const k of ["files_changed", "insertions", "deletions"]) {
  if (!(typeof doc[k] === "number" || doc[k] === null)) { console.log("bad:" + k); process.exit(0); }
}
if (doc.status === "committed") {
  if (typeof doc.branch !== "string" || !doc.branch) { console.log("bad:branch"); process.exit(0); }
  if (branch && doc.branch !== branch) { console.log("bad:branch_mismatch"); process.exit(0); }
  if (typeof doc.base !== "string" || !doc.base) { console.log("bad:base"); process.exit(0); }
  if (typeof doc.commit !== "string" || !/^[0-9a-f]{7,64}$/i.test(doc.commit)) { console.log("bad:commit"); process.exit(0); }
  if (receiptSha && doc.commit !== receiptSha) { console.log("bad:commit_mismatch"); process.exit(0); }
} else {
  if (doc.branch !== null) { console.log("bad:branch_not_null"); process.exit(0); }
  if (doc.commit !== null) { console.log("bad:commit_not_null"); process.exit(0); }
  if (typeof doc.base !== "string") { console.log("bad:base"); process.exit(0); }
}
if (doc.error !== null && typeof doc.error !== "string") { console.log("bad:error"); process.exit(0); }
if (doc.status !== receiptStatus) { console.log("bad:status_mismatch"); process.exit(0); }
if (submittedRunId) {
  // The submitted run id binds the WHOLE pair: the artifact AND the receipt line must
  // both carry it, UNCONDITIONALLY. An artifact whose run_id merely matches a receipt
  // from another run is still another run'"'"'s result. (MUST-FIX offload-null-run-binding:
  // the nullable form used to fall through to "compare the pair to itself", which a
  // mutually consistent pair from ANOTHER round passes whenever the submitted id is
  // empty — so the caller now guarantees a non-empty submitted id before sending.)
  if (typeof doc.run_id !== "string" || !doc.run_id) { console.log("bad:run_id_missing"); process.exit(0); }
  if (typeof receiptRunId !== "string" || !receiptRunId) { console.log("bad:receipt_run_id_missing"); process.exit(0); }
  if (doc.run_id !== submittedRunId) { console.log("bad:run_id_mismatch"); process.exit(0); }
  if (receiptRunId !== submittedRunId) { console.log("bad:receipt_run_id_mismatch"); process.exit(0); }
} else {
  // Unreachable by construction: offload_run generates DISPATCH_RUN_ID before it builds
  // the payload. An empty submitted id here is a controller bug, not a tolerable input —
  // fail closed rather than accept a self-consistent pair from another round.
  console.log("bad:submitted_run_id_missing"); process.exit(0);
}
console.log("ok");
' "$result_file" "$receipt_run_id" "$receipt_status" "$receipt_sha" "${BRANCH:-}" "${DISPATCH_RUN_ID:-}" 2>/dev/null)"
  if [ "$rc" != "ok" ]; then
    rm -f "$result_file"; OFFLOAD_TMP_FILE=""
    offload_refuse "offload_result_invalid" "offload result artifact ${artifact_ref} failed validation (${rc})"
  fi

  # --- repository synchronization, AFTER the artifact + run-ID validation ---
  # (MUST-FIX offload-sync-before-binding) The --repo-root sync runs ONLY once the
  # result artifact and the submitted-run binding have validated: a consistent
  # wrong-run pair must be refused WITHOUT another round's commit ever landing in
  # --repo-root. (MUST-FIX offload-sync-mutable-ref) The sync fetches the VERIFIED
  # RECEIPT SHA as the non-force fetch source — never the mutable
  # refs/remotes/origin/<branch> ref, which a concurrent fetch could advance between
  # the sha check above and this fetch, leaving the local branch at an unverified
  # commit while the result still reported the earlier sha. A sha-shaped refspec
  # fetches exactly that commit; the branch is NOT forced: an existing local branch
  # that does not fast-forward fails this fetch and lands in
  # repo_root_branch_error (a warning, never a failed run — the local rail's shape).
  if [ "${rr_sync_pending:-0}" -eq 1 ]; then
    local rr_sync_src="" rr_fetch_err="" rr_fetch_rc=0
    # The source of the sync is the checkout the readback wrote
    # refs/remotes/origin/<branch> into. base_repo_git targets --repo-root when it
    # is set, so the readback repository IS --repo-root; rev-parse --git-common-dir
    # runs directly there — the helper takes a DIRECTORY (git -C "<gitdir>" would
    # fail), and a --git-common-dir inside a linked worktree resolves back to the
    # main repo's git dir, which is exactly the sync source the local rail uses.
    rr_sync_src="$(env -u GIT_DIR -u GIT_WORK_TREE -u GIT_INDEX_FILE -u GIT_COMMON_DIR \
      git -C "$REPO_ROOT" rev-parse --git-common-dir 2>/dev/null || true)"
    if [ -z "$rr_sync_src" ]; then
      REPO_ROOT_BRANCH_JSON="null"
      REPO_ROOT_BRANCH_ERROR="cannot resolve the readback repository git dir for the --repo-root sync"
    else
      case "$rr_sync_src" in
        /*) ;;
        *) rr_sync_src="$REPO_ROOT/$rr_sync_src" ;;
      esac
      # Sync the verified receipt sha (the commit the checks above just bound) into
      # --repo-root as a LOCAL branch, file transport only, never touching HEAD or
      # the working tree — the same fetch-back contract as the local rail.
      rr_fetch_err="$(env -u GIT_DIR -u GIT_WORK_TREE -u GIT_INDEX_FILE -u GIT_COMMON_DIR \
        GIT_ALLOW_PROTOCOL=file GIT_CONFIG_COUNT=0 \
        git -C "$REPO_ROOT" -c protocol.file.allow=always -c core.fsmonitor=false -c gc.auto=0 \
        fetch --no-tags --no-prune --no-recurse-submodules --no-write-fetch-head \
        "$rr_sync_src" "${receipt_sha}:refs/heads/${BRANCH}" 2>&1)" || rr_fetch_rc=$?
      if [ "$rr_fetch_rc" -eq 0 ]; then
        REPO_ROOT_BRANCH_JSON="\"$(_flat_json_escape "$BRANCH")\""
        REPO_ROOT_BRANCH_ERROR=""
      else
        rr_fetch_err="$(printf '%s' "$rr_fetch_err" | tr '\r\n' '  ' | sed 's/[[:space:]]\+/ /g; s/^ //; s/ $//')"
        REPO_ROOT_BRANCH_JSON="null"
        REPO_ROOT_BRANCH_ERROR="${rr_fetch_err:-git fetch to --repo-root failed (rc=${rr_fetch_rc})}"
        printf 'dispatch-hetero: warn: offload repo_root_branch fetch failed: %s\n' "$REPO_ROOT_BRANCH_ERROR" >&2
      fi
    fi
  fi

  # --- output: the remote result JSON + the appended `offload` provenance block ---
  # Existing fields are never removed or renamed: the committed stats are re-stamped
  # with the LOCAL re-derivation (receipt sha binds identity only; stats come from the
  # local re-derivation — invariant 2). The offload block is appended, never merged over.
  # A committed receipt whose local stats are missing cannot be stamped (fail closed —
  # the refusal above already covers it; this is the belt).
  if [ "$receipt_status" = "committed" ] && [ -z "$stats_json" ]; then
    rm -f "$result_file"; OFFLOAD_TMP_FILE=""
    offload_refuse "offload_stats_unavailable" "committed receipt reached output without local stats; refusing to report unverified stats"
  fi
  node -e '
const fs = require("fs");
let doc;
try { doc = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); } catch { process.exit(1); }
const stats = JSON.parse(process.argv[2] || "null");
if (doc.status === "committed" && stats) {
  doc.files_changed = stats.files_changed;
  doc.insertions = stats.insertions;
  doc.deletions = stats.deletions;
}
doc.offload = {
  target: process.argv[3],
  source: process.argv[4],
  task: process.argv[5],
  run_id: process.argv[6] || null,
  receipt_status: process.argv[7] || null,
  receipt_sha: process.argv[8] || null,
  artifact_ref: process.argv[9],
};
// Repository synchronization contract (MUST-FIX offload-repo-root): the offload path
// honors the same repo_root_branch/repo_root_branch_error fields the local rail reports
// (the readback fetches into --repo-root and syncs the candidate branch there).
// MUST-FIX offload-skipped-sync-field: stamp repo_root_branch unconditionally,
// defaulting to null when --repo-root was omitted or the sync was skipped. Existing
// fields are never removed (KR3) — these are additive.
try {
  doc.repo_root_branch = JSON.parse(process.argv[11] || "null");
} catch { doc.repo_root_branch = null; }
if (process.argv[10] === "1") {
  const rrErr = process.argv[12] || "";
  if (rrErr) doc.repo_root_branch_error = rrErr;
}
process.stdout.write(JSON.stringify(doc) + "\n");
' "$result_file" "$stats_json" "$OFFLOAD_TARGET" "$OFFLOAD_TARGET_SOURCE" "$task_id" \
    "$receipt_run_id" "$receipt_status" "$receipt_sha" "$artifact_ref" \
    "${REPO_ROOT:+1}" "${REPO_ROOT_BRANCH_JSON:-null}" "${REPO_ROOT_BRANCH_ERROR:-}" \
    || { rm -f "$result_file"; OFFLOAD_TMP_FILE=""; offload_refuse "offload_result_invalid" "cannot stamp the offload provenance block onto the result JSON"; }
  rm -f "$result_file"; OFFLOAD_TMP_FILE=""
  # The exit status comes from the VALIDATED result, not the raw receipt word: the
  # validator above already refused every artifact whose status disagrees with the
  # receipt, so a committed result reaching here is committed AND bound AND locally
  # re-derived.
  case "$receipt_status" in
    committed) exit 0 ;;
    *) exit 1 ;;
  esac
}

# --- the early decision point (plan §2.5: BEFORE any local side effect) ---
# Resolve the target seat; when set, the offload path owns the run and the local rail
# never starts (no worktree, no scratch, no branch, no runner — KR1). Unset target:
# every line above is a no-op and the current behaviour is byte-equivalent.
offload_resolve_target
if [ -n "$OFFLOAD_TARGET" ]; then
  offload_run
fi

REUSE_BRANCH_TIP_RESOLVED=0
REUSE_BRANCH_PRE_TIP=""
REUSE_BRANCH_CONTINUATION=0
if [ -z "$REUSE_WORKTREE" ] \
  && git rev-parse --verify --quiet "refs/heads/$BRANCH" >/dev/null; then
  # --reuse-branch: the branch owner (ticket-run's round-2 ladder / timeout re-dispatch)
  # already created this branch. Attach instead of refusing:
  #   - the worktree attaches with `git worktree add <path> <branch>` (no -b): the branch
  #     ref is NOT re-created and NOT deleted;
  #   - the per-attempt base becomes the branch tip at attach time (re-read under the
  #     branch-existence flock immediately before the add), so the wrapper-commit
  #     detection, shortstat and tip_verify judge only THIS attempt's commits. The
  #     content gates keep the caller's base (CONTENT_BASE_SHA) so an inherited commit
  #     never escapes them;
  #   - when another worktree holds the branch checked out, the attach continues on a
  #     new `<BRANCH>-c<nonce>` branch (the nonce is per-call random) created AT that
  #     same tip, so the per-attempt base is still the tip — not --base — and the
  #     holder is never read, locked or modified.
  #   - BASE_SHA stays the caller's --base for the records (ledger row, marker, manifest).
  # The pre-existing tip is NEVER deleted on this path: _wt_lock_fail's ref cleanup is
  # guarded by REUSE_BRANCH_TIP_RESOLVED (even when the tip happens to equal BASE_SHA).
  # The tip itself is NOT read here: the planned worktree path is not final yet (the
  # bwrap sandbox re-places it below), and the authoritative read happens in the attach
  # block right before the add. When another worktree holds the branch checked out, the
  # attach block continues on a new `<BRANCH>-c<nonce>` branch at the tip instead
  # (REUSE_BRANCH_CONTINUATION); the holder is never read, locked or modified. Occupancy
  # is decided ONLY by `git worktree list --porcelain` matching `branch refs/heads/$BRANCH`
  # — never by a localized git error string.
  REUSE_BRANCH_TIP_RESOLVED=1
fi
resolve_tip_verify_commands
ctl_require_gate_host_before_worker
# Claim the durable implementation tuple before branch/worktree/manifest
# creation. This parent-owned lease is required whenever detach was requested,
# even when this host cannot provide setsid --wait and execution later falls
# back inline. Detachment capability controls process topology, never tuple
# exclusivity. A detached child transfers this preclaim after startup; an
# inline run retains the parent lease for its lifetime.
_detach_preclaim=1
case "${DISPATCH_DETACH:-1}" in
  0|false|FALSE|no|NO|off|OFF|No|Off) _detach_preclaim=0 ;;
esac
if [ "$_detach_preclaim" -eq 1 ] \
    && [ -n "$LEDGER" ] && [ -n "$RUN_ID" ] && [ -n "$STAGE" ]; then
  _preclaim_err="$(mktemp -t 'dispatch-hetero-preclaim-XX''XX''XX')" \
    || die_precondition "cannot allocate durable dispatch claim diagnostic"
  _preclaim="$(bash "$SELF_DIR/run-ledger.sh" stage-acquire \
    --ledger "$LEDGER" --run-id "$RUN_ID" --stage "$STAGE" \
    --pid "$$" --git-ref "refs/heads/$BRANCH" --exclusive-live 2>"$_preclaim_err")" \
    || {
      _preclaim_diag="$(cat "$_preclaim_err" 2>/dev/null || true)"
      rm -f "$_preclaim_err"
      die_precondition "durable dispatch claim rejected: ${_preclaim_diag:-unknown}"
    }
  rm -f "$_preclaim_err"
  DETACH_PRECLAIM_GEN="$(printf '%s' "$_preclaim" | jq -r '.generation // empty')"
  DETACH_PRECLAIM_NONCE="$(printf '%s' "$_preclaim" | jq -r '.nonce // empty')"
  [ -n "$DETACH_PRECLAIM_GEN" ] && [ -n "$DETACH_PRECLAIM_NONCE" ] \
    || die_precondition "durable dispatch claim returned invalid ownership identity"
fi
unset _detach_preclaim _preclaim _preclaim_err _preclaim_diag

# Resolve effective skill mode and build prompt-pack if requested
if [[ "$SKILL_MODE" != "off" ]]; then
  EFFECTIVE_SKILL_MODE="$SKILL_MODE"
  local_runner="agy"
  [ "${IS_CODEX:-0}" -eq 1 ] && local_runner="codex"
  [ "${IS_GROK:-0}" -eq 1 ] && local_runner="grok"
  [ "${IS_CCSHIM:-0}" -eq 1 ] && local_runner="cc-shim"
  [ "${IS_PI:-0}" -eq 1 ] && local_runner="pi"
  [ "${IS_CURSOR:-0}" -eq 1 ] && local_runner="cursor"
  [ "${IS_OPENCODE:-0}" -eq 1 ] && local_runner="opencode"
  [ "${IS_KIMI:-0}" -eq 1 ] && local_runner="kimi"
  [ "${IS_QODER:-0}" -eq 1 ] && local_runner="qoderclicn"
  [ "${IS_CNATIVE:-0}" -eq 1 ] && local_runner="claude-native"

  if [[ "$SKILL_MODE" == "auto" ]]; then
    cap_state="$(node "$SELF_DIR/engine-capability-state.js" current --runner "$local_runner" --model "$MODEL" --role implementer 2>/dev/null)"
    is_native_supported_fresh="$(node -e '
      try {
        const data = JSON.parse(process.argv[1]);
        const st = data.capability.skill_transport;
        // Freshness MUST be judged on the native field OWN observation time, not the
        // aggregate observed_at (which follows the latest event of any field — a fresh
        // quota-only event would otherwise make a stale native signal look fresh). Missing
        // per-field timestamp ⇒ treat as not-fresh (fail-safe). (gpt-5.5 P6 F4)
        if (st.native === "supported" && st.native_observed_at) {
          const observed = Date.parse(st.native_observed_at);
          const now = Date.now();
          if (Number.isFinite(observed) && (now - observed) <= 86400 * 1000) {
            console.log("yes");
            process.exit(0);
          }
        }
      } catch (e) {}
      console.log("no");
    ' "$cap_state")"

    if [[ "$is_native_supported_fresh" == "yes" ]]; then
      EFFECTIVE_SKILL_MODE="native"
    elif [[ ${#SKILLS[@]} -gt 0 ]]; then
      EFFECTIVE_SKILL_MODE="prompt"
    else
      EFFECTIVE_SKILL_MODE="off"
    fi
  elif [[ "$SKILL_MODE" == "native" ]]; then
    cap_state="$(node "$SELF_DIR/engine-capability-state.js" current --runner "$local_runner" --model "$MODEL" --role implementer 2>/dev/null)"
    is_native_supported="$(node -e '
      try {
        const data = JSON.parse(process.argv[1]);
        if (data.capability.skill_transport.native === "supported") {
          console.log("yes");
          process.exit(0);
        }
      } catch (e) {}
      console.log("no");
    ' "$cap_state")"

    if [[ "$is_native_supported" != "yes" ]]; then
      die_precondition "Native skill transport is not supported for runner $local_runner model $MODEL"
    fi
  fi

  if [[ "$EFFECTIVE_SKILL_MODE" == "prompt" ]]; then
    if [[ ${#SKILLS[@]} -gt 0 ]]; then
      PACKED_PROMPT_TEMP="$(mktemp -t dispatch-hetero-packed-prompt-XXXXXX)"
      local_repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
      SKILL_PACK_CONTENT_TEMP="$(mktemp -t dispatch-hetero-skill-pack-XXXXXX)"

      for skill in "${SKILLS[@]}"; do
        skill_no_ns="${skill#autopilot:}"
        skill_dir="$local_repo_root/skills/$skill_no_ns"
        if [ ! -d "$skill_dir" ]; then
          rm -f "$SKILL_PACK_CONTENT_TEMP"
          die_precondition "skill directory does not exist: skills/$skill_no_ns for skill: $skill"
        fi
        skill_file="$skill_dir/SKILL.md"
        if [ ! -f "$skill_file" ]; then
          rm -f "$SKILL_PACK_CONTENT_TEMP"
          die_precondition "skill file does not exist: skills/$skill_no_ns/SKILL.md for skill: $skill"
        fi
      done

      for skill in "${SKILLS[@]}"; do
        skill_no_ns="${skill#autopilot:}"
        skill_file="$local_repo_root/skills/$skill_no_ns/SKILL.md"
        printf '=== SKILL: %s ===\n' "$skill" >> "$SKILL_PACK_CONTENT_TEMP"
        cat "$skill_file" >> "$SKILL_PACK_CONTENT_TEMP"
        printf '\n=== END SKILL ===\n\n' >> "$SKILL_PACK_CONTENT_TEMP"
      done

      pack_size=$(wc -c < "$SKILL_PACK_CONTENT_TEMP" | tr -d ' ')
      SKILL_PACK_MAX_BYTES=60000
      if [ "$pack_size" -gt "$SKILL_PACK_MAX_BYTES" ]; then
        rm -f "$SKILL_PACK_CONTENT_TEMP"
        die_precondition "skill pack size ($pack_size bytes) exceeds budget of $SKILL_PACK_MAX_BYTES bytes"
      fi

      cat "$SKILL_PACK_CONTENT_TEMP" > "$PACKED_PROMPT_TEMP"
      cat "$PROMPT_FILE" >> "$PACKED_PROMPT_TEMP"
      rm -f "$SKILL_PACK_CONTENT_TEMP"

      PROMPT_FILE="$PACKED_PROMPT_TEMP"

      SKILLS_INJECTED_JSON="$(node -e '
        const skills = process.argv.slice(1);
        console.log(JSON.stringify(skills));
      ' "${SKILLS[@]}")"
    fi
  fi
else
  EFFECTIVE_SKILL_MODE="off"
fi

# A managed campaign passes the already-sealed contract as an explicit leaf input.
# This layer does not reinterpret scope authority; it makes the frozen paths and
# budgets visible to the implementer while ICC retains admission and enforcement.
if [ -n "$CAMPAIGN_CONTRACT_FILE" ]; then
  CAMPAIGN_CONTRACT_SNAPSHOT="$(mktemp -t 'dispatch-hetero-campaign-contract-XX''XX''XX')"
  cp -- "$CAMPAIGN_CONTRACT_FILE" "$CAMPAIGN_CONTRACT_SNAPSHOT" \
    || die_precondition "campaign contract snapshot failed"
  command -v node >/dev/null 2>&1 \
    || die_precondition "node is required to verify the campaign contract digest"
  _campaign_snapshot_digest="$(node -e '
    const crypto = require("crypto");
    const fs = require("fs");
    process.stdout.write(crypto.createHash("sha256").update(fs.readFileSync(process.argv[1])).digest("hex"));
  ' "$CAMPAIGN_CONTRACT_SNAPSHOT")" \
    || die_precondition "campaign contract digest verification failed"
  if [ "$_campaign_snapshot_digest" != "$CAMPAIGN_CONTRACT_SHA256" ]; then
    echo "dispatch-hetero: NOTE — campaign contract digest changed after intake" >&2
  fi
  CAMPAIGN_PROMPT_FILE="$(mktemp -t 'dispatch-hetero-campaign-prompt-XX''XX''XX')"
  {
    printf '%s\n' '=== MACHINE-OWNED CAMPAIGN BOUNDARY ==='
    printf '%s\n' 'The JSON contract below is immutable. Stay within its allowed paths and budgets.'
    cat "$CAMPAIGN_CONTRACT_SNAPSHOT"
    printf '%s\n\n' '=== END CAMPAIGN BOUNDARY ==='
    cat "$PROMPT_FILE"
  } > "$CAMPAIGN_PROMPT_FILE"
  rm -f "$CAMPAIGN_CONTRACT_SNAPSHOT"
  CAMPAIGN_CONTRACT_SNAPSHOT=""
  unset _campaign_snapshot_digest
  PROMPT_FILE="$CAMPAIGN_PROMPT_FILE"
fi

# --- scaffold-tier envelope (four-layer P1; references/scaffold-tiers.md is canonical) ---
# Prepended to the SHARED prompt file BEFORE the per-runner branches, so every runner
# (codex/grok/cc-shim/agy/pi) consumes the tier identically. Placed before the
# context-window gate so the gate prices the envelope too. Disable per project with
# `scaffold_tiers: off` in .claude/dispatch-config.md.
if [ "$SCAFFOLD_TIER_ARG" != "off" ] \
  && ! grep -qE '^scaffold_tiers:[[:space:]]*off' .claude/dispatch-config.md 2>/dev/null; then
  # shellcheck source=/dev/null
  . "$SELF_DIR/lib/scaffold-envelope.sh"
  _resolved_tier="$(node "$SELF_DIR/resolve-scaffold-tier.js" \
    --runner "$RUNNER" --model "$MODEL" --role implementer 2>/dev/null \
    | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(JSON.parse(s).tier)}catch{process.stdout.write("T2")}});' \
    2>/dev/null)" || _resolved_tier="T2"
  case "$_resolved_tier" in T0|T1|T2) ;; *) _resolved_tier="T2" ;; esac
  _effective_tier="$_resolved_tier"
  if [ "$SCAFFOLD_TIER_ARG" != "auto" ]; then
    case "$SCAFFOLD_TIER_ARG" in T0|T1|T2) ;; *) die_precondition "--scaffold-tier must be auto|off|T0|T1|T2" ;; esac
    # Explicit override may only ADD scaffolding (fail-closure applies to humans too):
    # a request BELOW the resolved scaffolding amount is rejected.
    if [ "$(scaffold_tier_rank "$SCAFFOLD_TIER_ARG")" -lt "$(scaffold_tier_rank "$_resolved_tier")" ]; then
      die_precondition "explicit --scaffold-tier $SCAFFOLD_TIER_ARG requests LESS scaffolding than resolved $_resolved_tier — overrides may only add scaffolding (references/scaffold-tiers.md)"
    fi
    _effective_tier="$SCAFFOLD_TIER_ARG"
  fi
  SCAFFOLD_PROMPT_FILE="$(mktemp -t 'dispatch-hetero-scaffold-prompt-XX''XX''XX')"
  build_scaffold_envelope "$_effective_tier" "$SELF_DIR/../references/scaffold-tiers.md" \
    "$PROMPT_FILE" "$SCAFFOLD_PROMPT_FILE" \
    || die_precondition "scaffold envelope build failed (tier $_effective_tier)"
  PROMPT_FILE="$SCAFFOLD_PROMPT_FILE"
  SCAFFOLD_TIER_EFFECTIVE="$_effective_tier"
  unset _resolved_tier _effective_tier
fi

if [ "${SCRATCH:-0}" -eq 1 ]; then
  SCRATCH_FINAL_PROMPT="$SCRATCH_WORK_DIR/final-prompt.md"
  cp -- "$PROMPT_FILE" "$SCRATCH_FINAL_PROMPT" || die_precondition "--scratch could not copy the final assembled prompt"
  chmod 600 "$SCRATCH_FINAL_PROMPT" || die_precondition "--scratch could not secure the final assembled prompt"
  rm -f -- "$SCRATCH_WORK_DIR/brief.md"
  _tfg_msg="$(node "$SELF_DIR/lib/cn-model-dispatch-gate.js" check --runner "$RUNNER" --model "$MODEL" --endpoint "${ENDPOINT:-$(_gate_default_endpoint)}" --cwd "$SCRATCH_WORK_DIR" ${SOURCE_REPO:+--source-repo "$SOURCE_REPO"} --prompt-file "$SCRATCH_FINAL_PROMPT" 2>&1 >/dev/null)" \
    || die_precondition "${_tfg_msg:-cn_model_dispatch_barred final_prompt_scan_failed (01M7E2A1, d-1dfcf757)}"
  rm -f -- "$SCRATCH_FINAL_PROMPT"
  SCRATCH_FINAL_PROMPT=""
  cp -- "$VISION_PROMPT_FILE" "$SCRATCH_WORK_DIR/brief.md"
  chmod 600 "$SCRATCH_WORK_DIR/brief.md"
  unset _tfg_msg
fi

# Outbound scan: the final prompt (hands brief after skill-pack / campaign / scaffold)
# is scanned once, after the vision and cn-model gates and before any runner spawn.
# Categories only — never the matched text. A hit is a no-spawn precondition failure.
# The read-only ticket prefetch is prepended BEFORE this scan, so the ticket bytes it
# carries go through the same scan as everything else.
if [ -n "${CODEX_TICKET_PREFETCH_FILE:-}" ]; then
  CODEX_RO_PROMPT_FILE="$(mktemp -t 'dispatch-hetero-codex-ro-prompt-XX''XX''XX')" \
    || die_precondition "cannot prefetch ticket for sandboxed readonly dispatch (could not create the prompt temp)"
  cat -- "$CODEX_TICKET_PREFETCH_FILE" > "$CODEX_RO_PROMPT_FILE" \
    && cat -- "$PROMPT_FILE" >> "$CODEX_RO_PROMPT_FILE" \
    || die_precondition "cannot prefetch ticket for sandboxed readonly dispatch (could not assemble the prompt)"
  PROMPT_FILE="$CODEX_RO_PROMPT_FILE"
fi
_os_cats="$(node "$SELF_DIR/lib/outbound-secret-scan.js" --categories "$PROMPT_FILE")"; _os_rc=$?
if [ "$_os_rc" -ne 0 ]; then
  die_precondition "outbound_secret: ${_os_cats:-unreadable}"
fi
unset _os_cats _os_rc

# --- context-window gate ---
# Placed AFTER skill-pack concatenation (the pack inflates PROMPT_FILE, and the engine
# pays for the packed size, not the original) and BEFORE the worktree exists, so an
# over-budget unit costs neither tokens nor a worktree to reap. This generalizes the
# skill-pack's own SKILL_PACK_MAX_BYTES check above from one input to the whole payload.
if declare -F context_window_gate > /dev/null 2>&1; then
  _cw_skip=1
  if [ -n "${ENDPOINT:-}" ]; then
    local_sandbox_endpoint_listed "$ENDPOINT" && _cw_skip=0
  fi
  if [ "$_cw_skip" -eq 0 ]; then
    echo "dispatch-hetero: context_window_gate skipped for listed local endpoint ${ENDPOINT}" >&2
  else
    _CB_MODE="$(context_window_mode "${CONTEXT_WINDOW_GATE:-}")"
    if ! context_window_gate "$_CB_MODE" "$SELF_DIR" "$MODEL" "${PROMPT_FILE:-}"; then
      echo "context budget exceeded: ${CONTEXT_WINDOW_REASON:-over budget}" >&2
    fi
  fi
  unset _cw_skip
fi

# Reconcile crash-window records and count retained occupancy while the caller
# holds the repository-common budget lock. Unknown/legacy state is preserved and
# consumes capacity; only exact, dead, clean state is reclaimed.
_wt_budget_reconcile_and_count() {
  local repo="$1" common="$2" root_id="$3"
  local pending_dir="$common/autopilot-worktree-creation"
  local record fields=() record_root record_run record_loop record_branch record_base record_path
  local current_tip live_rc probe_fd wt marker line actual_branch actual_head marker_digest
  local registered_rc worktree_list
  local -A pending_paths=()
  WT_BUDGET_COUNT=0

  if [ -e "$pending_dir" ] || [ -L "$pending_dir" ]; then
    [ -d "$pending_dir" ] && [ ! -L "$pending_dir" ] && [ -O "$pending_dir" ] || return 2
  else
    (umask 077; mkdir "$pending_dir") || return 2
  fi

  for record in "$pending_dir"/*.json; do
    [ -e "$record" ] || continue
    [ -f "$record" ] && [ ! -L "$record" ] && [ -O "$record" ] || {
      WT_BUDGET_COUNT=$((WT_BUDGET_COUNT + 1))
      continue
    }
    mapfile -t fields < <(node -e '
const fs = require("fs");
try {
  const v = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  const keys = ["root_run_id", "run_id", "loop_id", "branch", "base_sha", "planned_path"];
  if (!v || v.schema !== 1 || keys.some(k => typeof v[k] !== "string" || /[\r\n\t]/.test(v[k]))) process.exit(2);
  for (const k of keys) console.log(v[k]);
} catch (_) { process.exit(2); }
' "$record" 2>/dev/null)
    if [ "${#fields[@]}" -ne 6 ]; then
      WT_BUDGET_COUNT=$((WT_BUDGET_COUNT + 1))
      continue
    fi
    record_root="${fields[0]}"; record_run="${fields[1]}"; record_loop="${fields[2]}"
    record_branch="${fields[3]}"; record_base="${fields[4]}"; record_path="${fields[5]}"
    if ! [[ "$record_root" =~ ^[A-Za-z0-9._-]+$ ]] \
       || ! [[ "$record_run" =~ ^[A-Za-z0-9._-]+$ ]] \
       || ! [[ "$record_loop" =~ ^[A-Za-z0-9._-]+$ ]] \
       || ! [[ "$record_base" =~ ^[0-9a-f]{40,64}$ ]] \
       || [[ "$record_path" != /* ]] \
       || ! git check-ref-format --branch "$record_branch" >/dev/null 2>&1; then
      WT_BUDGET_COUNT=$((WT_BUDGET_COUNT + 1))
      continue
    fi

    _wt_is_registered_path "$repo" "$record_path"; registered_rc=$?
    [ "$registered_rc" -ne 2 ] || return 2
    if [ "$registered_rc" -eq 0 ]; then
      marker="$record_path/.autopilot-worktree"
      if [ -e "$marker" ] || [ -L "$marker" ]; then
        if _wt_read_schema2_marker "$marker" \
           && [ "$_WT_MARKER_ROOT_RUN_ID" = "$record_root" ] \
           && [ "$_WT_MARKER_RUN_ID" = "$record_run" ] \
           && [ "$_WT_MARKER_LOOP_ID" = "$record_loop" ] \
           && [ "$_WT_MARKER_BRANCH" = "$record_branch" ] \
           && [ "$_WT_MARKER_BASE_SHA" = "$record_base" ]; then
          rm -f -- "$record"
        elif [ "$record_root" = "$root_id" ]; then
          WT_BUDGET_COUNT=$((WT_BUDGET_COUNT + 1))
          pending_paths["$record_path"]=1
        fi
        # A marker that exists but does not match is positive evidence of an
        # ownership conflict, never the add-before-marker crash window.
        continue
      fi

      _wt_is_live "$record_path"; live_rc=$?
      probe_fd="${_WT_PROBE_FD:-}"
      current_tip="$(git -C "$repo" rev-parse --verify --quiet "refs/heads/$record_branch" 2>/dev/null || true)"
      actual_branch="$(git -C "$record_path" symbolic-ref --quiet --short HEAD 2>/dev/null || true)"
      actual_head="$(git -C "$record_path" rev-parse HEAD 2>/dev/null || true)"
      _wt_is_registered_path "$repo" "$record_path"; registered_rc=$?
      [ "$registered_rc" -ne 2 ] || {
        [ -n "$probe_fd" ] && exec {probe_fd}>&- || true
        return 2
      }
      if [ "$live_rc" -eq 0 ] && [ "$registered_rc" -eq 0 ] \
         && _wt_is_clean "$record_path" \
         && [ "$actual_branch" = "$record_branch" ] \
         && [ "$actual_head" = "$record_base" ] \
         && [ "$current_tip" = "$record_base" ] \
         && [ ! -e "$marker" ] && [ ! -L "$marker" ] \
         && _wt_is_clean "$record_path"; then
        # No --force: git is the last compare/remove guard if dirt appears
        # after the immediately preceding cleanliness read.
        if _wt_check_live_or_log_skip "dispatch-hetero.sh" "$record_path" "$record_branch" "pending_crash_window" "held_by_us"; then
          if git -C "$repo" worktree remove "$record_path" >/dev/null 2>&1; then
            _wt_log_removal "dispatch-hetero.sh" "$record_path" "$record_branch" "pending_crash_window" "held_by_us" "removed"
          else
            _wt_log_removal "dispatch-hetero.sh" "$record_path" "$record_branch" "pending_crash_window" "held_by_us" "failed"
          fi
        fi
        _wt_is_registered_path "$repo" "$record_path"; registered_rc=$?
        [ "$registered_rc" -ne 2 ] || {
          [ -n "$probe_fd" ] && exec {probe_fd}>&- || true
          return 2
        }
        if [ "$registered_rc" -eq 1 ]; then
          # Keep the branch and pending record as exact evidence for the Phase
          # 2/3 lifecycle controller. Deleting a ref here cannot atomically
          # prove that an ordinary concurrent Git operation did not just check
          # it out in another worktree.
          :
        fi
      fi
      [ -n "$probe_fd" ] && exec {probe_fd}>&- || true
      _WT_PROBE_FD=""
      if [ -e "$record" ] && [ "$record_root" = "$root_id" ]; then
        WT_BUDGET_COUNT=$((WT_BUDGET_COUNT + 1))
        pending_paths["$record_path"]=1
      fi
    else
      current_tip="$(git -C "$repo" rev-parse --verify --quiet "refs/heads/$record_branch" 2>/dev/null || true)"
      if [ -z "$current_tip" ]; then
        rm -f -- "$record"
      fi
      if [ -e "$record" ] && [ "$record_root" = "$root_id" ]; then
        WT_BUDGET_COUNT=$((WT_BUDGET_COUNT + 1))
      fi
    fi
  done

  worktree_list="$(git -C "$repo" worktree list --porcelain 2>/dev/null)" || return 2
  while IFS= read -r line; do
    wt="${line#worktree }"
    [ -d "$wt" ] || continue
    [ -z "${pending_paths[$wt]+present}" ] || continue
    marker="$wt/.autopilot-worktree"
    [ -f "$marker" ] || continue
    if grep -qx 'schema=1' "$marker" 2>/dev/null; then
      WT_BUDGET_COUNT=$((WT_BUDGET_COUNT + 1))
      continue
    fi
    if ! _wt_read_schema2_marker "$marker"; then
      WT_BUDGET_COUNT=$((WT_BUDGET_COUNT + 1))
      continue
    fi
    [ "$_WT_MARKER_ROOT_RUN_ID" = "$root_id" ] || continue
    if [ "$_WT_MARKER_RETENTION" = "inspect" ] \
       || { [ "$_WT_MARKER_RETENTION" = "lease" ] \
         && [ "$_WT_MARKER_RETENTION_EXPIRES_AT" -gt "$(date +%s)" ]; }; then
      WT_BUDGET_COUNT=$((WT_BUDGET_COUNT + 1))
      continue
    fi
    marker_digest="$(sha256sum "$marker" 2>/dev/null | awk '{print $1}')"
    actual_branch="$(git -C "$wt" symbolic-ref --quiet --short HEAD 2>/dev/null || true)"
    actual_head="$(git -C "$wt" rev-parse HEAD 2>/dev/null || true)"
    current_tip="$(git -C "$repo" rev-parse --verify --quiet "refs/heads/$_WT_MARKER_BRANCH" 2>/dev/null || true)"
    if [ -z "$marker_digest" ] \
       || [ "$actual_branch" != "$_WT_MARKER_BRANCH" ] \
       || [ "$actual_head" != "$current_tip" ] \
       || ! git -C "$repo" merge-base --is-ancestor "$_WT_MARKER_BASE_SHA" "$actual_head" 2>/dev/null; then
      WT_BUDGET_COUNT=$((WT_BUDGET_COUNT + 1))
      continue
    fi

    _wt_is_live "$wt"; live_rc=$?
    probe_fd="${_WT_PROBE_FD:-}"
    _wt_is_registered_path "$repo" "$wt"; registered_rc=$?
    [ "$registered_rc" -ne 2 ] || {
      [ -n "$probe_fd" ] && exec {probe_fd}>&- || true
      return 2
    }
    if [ "$live_rc" -eq 0 ] && [ "$registered_rc" -eq 0 ] \
       && [ "$(sha256sum "$marker" 2>/dev/null | awk '{print $1}')" = "$marker_digest" ] \
       && [ "$(git -C "$wt" symbolic-ref --quiet --short HEAD 2>/dev/null || true)" = "$actual_branch" ] \
       && [ "$(git -C "$wt" rev-parse HEAD 2>/dev/null || true)" = "$actual_head" ] \
       && [ "$(git -C "$repo" rev-parse --verify --quiet "refs/heads/$_WT_MARKER_BRANCH" 2>/dev/null || true)" = "$actual_head" ] \
       && _wt_is_clean "$wt"; then
      if _wt_check_live_or_log_skip "dispatch-hetero.sh" "$wt" "$actual_branch" "dead_clean_budget_reconcile" "held_by_us"; then
        if git -C "$repo" worktree remove "$wt" >/dev/null 2>&1; then
          _wt_log_removal "dispatch-hetero.sh" "$wt" "$actual_branch" "dead_clean_budget_reconcile" "held_by_us" "removed"
        else
          _wt_log_removal "dispatch-hetero.sh" "$wt" "$actual_branch" "dead_clean_budget_reconcile" "held_by_us" "failed"
        fi
      fi
    fi
    [ -n "$probe_fd" ] && exec {probe_fd}>&- || true
    _WT_PROBE_FD=""
    _wt_is_registered_path "$repo" "$wt"; registered_rc=$?
    [ "$registered_rc" -ne 2 ] || return 2
    if [ "$registered_rc" -eq 0 ]; then
      WT_BUDGET_COUNT=$((WT_BUDGET_COUNT + 1))
    fi
  done < <(printf '%s\n' "$worktree_list" | sed -n '/^worktree /p')
  return 0
}

# --- isolated worktree (the non-skippable safety rail) ---
# Keep the SHA resolved before dispatch; do not re-resolve a moving ref.

WT_RUN_ID="$(printf '%s' "$DISPATCH_RUN_ID" | tr -c 'A-Za-z0-9._-' '-')"
WT_LOOP_ID="${AUTOPILOT_LOOP_ID:-${LINEAGE_PARENT:-$DISPATCH_RUN_ID}}"
WT_LOOP_ID="$(printf '%s' "$WT_LOOP_ID" | tr -c 'A-Za-z0-9._-' '-')"
_wt_repo_root="$(git rev-parse --show-toplevel 2>/dev/null)" \
  || die_precondition "cannot resolve consuming repository root"
_wt_common_dir="$(_wt_resolve_common_dir "$_wt_repo_root")" \
  || die_precondition "cannot resolve canonical git common directory"
# --- H01 registry helpers (seam: AUTOPILOT_WT_REGISTRY_CLI; unset = rail disabled) ---------
# Every function below is fail-open: a registry that is misconfigured, broken, or refuses is
# one stderr line and nothing else — the dispatch rc never changes and nothing is ever deleted
# here (plan 2026-12-18-wt-registry-a01-a02.md, 錯誤策略). The helpers share the WT_REG_* state
# initialized near the top; WT_RUN_ID is already tr-ed to [A-Za-z0-9._-].
_wt_reg_cli() {
  # The seam value must be an absolute path to an existing file; anything else disables the rail.
  printf '%s' "${AUTOPILOT_WT_REGISTRY_CLI:-}"
}
_wt_reg_probe() { # version probe once per process; sets WT_REGISTRY_ACTIVE / WT_REG_CLI.
  [ "$WT_REGISTRY_ACTIVE" -eq 1 ] && return 0
  local cli; cli="$(_wt_reg_cli)"
  [ -n "$cli" ] || return 0
  case "$cli" in /*) ;; *) printf 'dispatch-hetero: wt-registry: AUTOPILOT_WT_REGISTRY_CLI is not absolute (%s); registry rail disabled\n' "$cli" >&2; return 0 ;; esac
  [ -f "$cli" ] && [ -x "$cli" ] || { printf 'dispatch-hetero: wt-registry: CLI not executable (%s); registry rail disabled\n' "$cli" >&2; return 0; }
  local out rc=0
  out="$("$cli" version --json 2>&1)" || rc=$?
  if [ "$rc" -ne 0 ]; then
    printf 'dispatch-hetero: wt-registry: version probe failed (rc=%s): %s; registry rail disabled\n' "$rc" "${out%%$'\n'*}" >&2
    return 0
  fi
  if ! printf '%s' "$out" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);process.exit(j.registry_schema===1?0:1)}catch{process.exit(1)}})' 2>/dev/null; then
    printf 'dispatch-hetero: wt-registry: version probe output is not registry_schema 1; registry rail disabled\n' >&2
    return 0
  fi
  WT_REG_CLI="$cli"
  WT_REGISTRY_ACTIVE=1
  return 0
}
_wt_reg_create() { # plan step 1: create BEFORE any add; fail-open. Sets WT_REG_CREATE_OK/_ERROR/_REV/_GEN.
  WT_REG_CREATE_OK=0
  WT_REG_CREATE_ERROR=""
  _wt_reg_probe || return 0
  [ "$WT_REGISTRY_ACTIVE" -eq 1 ] || return 0
  local out rc=0
  out="$("$WT_REG_CLI" create \
    --id "$WT_RUN_ID" \
    --path "$WT" \
    --source dispatch-hetero \
    --resource-type worktree \
    --owner-seat "${AUTOPILOT_WT_REGISTRY_SEAT:-}" \
    --run-id "$WT_RUN_ID" \
    --session-id "${CHILD_SESSION_ID:-}" \
    --branch-ref "$BRANCH" \
    --integration-ref "${BASE:-develop}" 2>&1)" || rc=$?
  case "$rc" in
    0)
      WT_REG_CREATE_OK=1
      WT_REG_REV=1
      WT_REG_GEN=1
      ;;
    22)
      # Duplicate id: a previous create for this run id already persisted. Read it back and
      # adopt its revision/generation; the closeout CASes from there.
      local got rc2=0
      got="$("$WT_REG_CLI" get --id "$WT_RUN_ID" --json 2>&1)" || rc2=$?
      if [ "$rc2" -eq 0 ]; then
        WT_REG_CREATE_OK=1
        WT_REG_REV="$(printf '%s' "$got" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(String(JSON.parse(s).revision??1))}catch{process.stdout.write("1")}})' 2>/dev/null)"
        WT_REG_GEN="$(printf '%s' "$got" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(String(JSON.parse(s).owner_generation??1))}catch{process.stdout.write("1")}})' 2>/dev/null)"
        [[ "$WT_REG_REV" =~ ^[0-9]+$ ]] || WT_REG_REV=1
        [[ "$WT_REG_GEN" =~ ^[0-9]+$ ]] || WT_REG_GEN=1
      else
        WT_REG_CREATE_ERROR="create refused (22) and read-back failed (rc=$rc2): ${got%%$'\n'*}"
      fi
      ;;
    *)
      WT_REG_CREATE_ERROR="create failed (rc=$rc): ${out%%$'\n'*}"
      ;;
  esac
  return 0
}
_wt_reg_activate() { # plan step 2: after a successful add; values from real Git/file identity.
  [ "$WT_REGISTRY_ACTIVE" -eq 1 ] || return 0
  [ "$WORKTREE_REUSED" -eq 0 ] || return 0
  local gcd gd dev ino tip="" rc=0 out
  gcd="$(git -C "$WT" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" || gcd=""
  gd="$(git -C "$WT" rev-parse --absolute-git-dir 2>/dev/null)" || gd=""
  dev="$(stat -c %d "$WT" 2>/dev/null)" || dev=""
  ino="$(stat -c %i "$WT" 2>/dev/null)" || ino=""
  tip="$(git -C "$WT" rev-parse --verify --quiet HEAD 2>/dev/null)" || tip=""   # orphan add: no HEAD, never fabricate one
  if [ -z "$gcd" ] || [ -z "$gd" ] || [ -z "$dev" ] || [ -z "$ino" ]; then
    WT_REG_CREATE_ERROR="activate skipped: cannot read git/file identity for $WT"
    printf 'dispatch-hetero: wt-registry: %s\n' "$WT_REG_CREATE_ERROR" >&2
    return 0
  fi
  local -a act_args=(activate \
    --id "$WT_RUN_ID" \
    --expect-revision "$WT_REG_REV" \
    --expect-generation "$WT_REG_GEN" \
    --path "$WT" \
    --repo "$_wt_repo_root" \
    --git-common-dir "$gcd" \
    --git-dir "$gd" \
    --device "$dev" \
    --inode "$ino" \
    --branch-ref "$BRANCH")
  [ -n "$tip" ] && act_args+=(--tip-sha "$tip")
  act_args+=(--integration-ref "${BASE:-develop}" \
    --owner-seat "${AUTOPILOT_WT_REGISTRY_SEAT:-}" \
    --run-id "$WT_RUN_ID" \
    --session-id "${CHILD_SESSION_ID:-}" \
    --pid "$$")
  out="$("$WT_REG_CLI" "${act_args[@]}" 2>&1)" || rc=$?
  if [ "$rc" -eq 0 ]; then
    WT_REG_ACTIVATE_OK=1
    # release-owner-pid fix: remember the shell pid activate recorded as owner ($$ here is
    # the dispatch shell). The exit closeout presents THIS pid as `release --pid`; the
    # registry refuses a presented pid that differs from the stored owner.
    WT_REG_ACTIVATE_PID="$$"
    WT_REG_REV=$((WT_REG_REV + 1))
  else
    WT_REG_CREATE_ERROR="activate failed (rc=$rc): ${out%%$'\n'*}"
    printf 'dispatch-hetero: wt-registry: %s\n' "$WT_REG_CREATE_ERROR" >&2
  fi
  return 0
}
_wt_reg_record_existing() { # plan item 3 / step 3: an ALREADY-existing resource (--reuse-worktree).
  # The resource exists; this rail only RECORDS it — it never creates a new row for it.
  # reuse-creating-orphan fix: the old shape called `create` for the new run id; a create
  # returning 0 INSERTED a `creating` row that nothing would ever activate or fail
  # (_wt_reg_closeout returns immediately when WORKTREE_REUSED=1, and this path never runs
  # _wt_reg_activate) — a permanent orphan record. The only registry state this path may
  # touch is a record for THIS run id that already exists (the normal redispatch case):
  # read it back and adopt its revision/generation for the closeout CAS. When `get` finds
  # no row, print ONE stderr line and return without any registry write. Never a delete,
  # never a dispatch failure, never a state change on the existing resource (plan step 3:
  # only a verified live owner may transfer; this rail does not transfer, it records).
  _wt_reg_probe || return 0
  [ "$WT_REGISTRY_ACTIVE" -eq 1 ] || return 0
  local got rc=0
  got="$("$WT_REG_CLI" get --id "$WT_RUN_ID" --json 2>&1)" || rc=$?
  if [ "$rc" -eq 0 ]; then
    WT_REG_CREATE_OK=1
    WT_REG_REV="$(printf '%s' "$got" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(String(JSON.parse(s).revision??1))}catch{process.stdout.write("1")}})' 2>/dev/null)"
    WT_REG_GEN="$(printf '%s' "$got" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(String(JSON.parse(s).owner_generation??1))}catch{process.stdout.write("1")}})' 2>/dev/null)"
    [[ "$WT_REG_REV" =~ ^[0-9]+$ ]] || WT_REG_REV=1
    [[ "$WT_REG_GEN" =~ ^[0-9]+$ ]] || WT_REG_GEN=1
    return 0
  fi
  # rc 22 = no such record (the normal first-reuse case); anything else is an environment
  # failure. Both are one stderr line and NO registry write.
  printf 'dispatch-hetero: wt-registry: existing-resource record skipped (no record for this run id, get rc=%s); resource kept, no registry write: %s\n' "$rc" "${got%%$'\n'*}" >&2
  return 0
}
_wt_reg_closeout() { # the unified A02 closeout (plan step 5): fail-open, never changes rc.
  # Only a worktree that was actually created/attached in THIS process has a registry record to
  # close out. A pre-worktree die never arms this; the seam unset is the disabled case.
  [ "${WORKTREE_REUSED:-0}" -eq 0 ] || return 0
  [ -n "${WT:-}" ] || return 0
  local cli; cli="$(_wt_reg_cli)"
  [ -n "$cli" ] || return 0
  local js="$SELF_DIR/lib/wt-registry-closeout.js"
  [ -f "$js" ] || return 0
  local seat="${AUTOPILOT_WT_REGISTRY_SEAT:-}" session="${CHILD_SESSION_ID:-}"
  # release-owner-pid fix: activate recorded THIS shell's $$ as the owner pid; the registry
  # release refuses (22) a presented pid that differs from the stored owner. The closeout node
  # child is a DIFFERENT process — presenting its pid (the old closeout lib default) made every
  # proven-reclaimable release fail. Present the recorded owner pid: WT_REG_ACTIVATE_PID (the
  # $$ activate stored; inline and detached child alike this is the shell owning the record),
  # falling back to this shell's $$ when no activate was recorded.
  local owner_pid="${WT_REG_ACTIVATE_PID:-$$}"
  [[ "$owner_pid" =~ ^[0-9]+$ ]] || owner_pid="$$"
  local outcome="${OUTCOME_STATUS:-interrupted}"
  # The integration ref travels like the residue closeout sends it: origin//refs-heads-
  # stripped, the closeout lib resolves it against the repo itself.
  local integ="${BASE:-develop}"
  case "$integ" in
    origin/*) integ="${integ#origin/}" ;;
    refs/heads/*) integ="${integ#refs/heads/}" ;;
  esac
  local repo="${IDENTITY_REPO_ROOT:-${_wt_repo_root:-}}"
  [ -n "$repo" ] || repo="$(git rev-parse --show-toplevel 2>/dev/null || true)"
  [ -n "$repo" ] || return 0
  local -a args=(closeout --repo "$repo" --run "${WT_RUN_ID:-}"
    --worktree "${OUTCOME_WT:-$WT}" --branch "${BRANCH:-}" --outcome "$outcome"
    --exit-code "${OUTCOME_EXIT:-0}" --integration-ref "$integ"
    --registry-cli "$cli" --owner-pid "$owner_pid")
  [ -n "$seat" ] && args+=(--seat "$seat")
  [ -n "$session" ] && args+=(--session "$session")
  [ -n "${WT_REG_CREATE_ERROR:-}" ] && args+=(--create-error "$WT_REG_CREATE_ERROR")
  local rc=0
  timeout 30 node "$js" "${args[@]}" >>"${ORPHAN_LOG:-/dev/stderr}" 2>&1 || rc=$?
  if [ "$rc" -ne 0 ]; then
    printf 'dispatch-hetero: wt-registry closeout fail-open (rc=%s)\n' "$rc" >&2
  fi
  return 0
}
if [ -n "$REUSE_WORKTREE" ]; then
  WT="$(realpath "$REUSE_WORKTREE" 2>/dev/null)" \
    || die_precondition "cannot canonicalize retained worktree path"
  _wt_open_lock_fd "$WT/.autopilot-worktree.lock" \
    || die_precondition "cannot open retained worktree lifetime lock"
  WT_LOCK_FD="$_WT_SAFE_LOCK_FD"
  flock -x "$WT_LOCK_FD" \
    || die_precondition "cannot acquire retained worktree lifetime lock"
  _actual_worktree_instance="$(
    node - "$WT" <<'NODE'
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const worktree = path.resolve(process.argv[2]);
const stat = fs.statSync(worktree, { bigint: true });
process.stdout.write(crypto.createHash('sha256').update(JSON.stringify({
  birthtime_ns: stat.birthtimeNs.toString(),
  device: stat.dev.toString(),
  inode: stat.ino.toString(),
  schema: 1,
  worktree,
})).digest('hex'));
NODE
  )" || die_precondition "cannot attest retained worktree filesystem instance"
  [ "$_actual_worktree_instance" = "$EXPECTED_WORKTREE_INSTANCE" ] \
    || die_precondition "retained worktree filesystem instance changed"
  _wt_is_registered_path "$_wt_repo_root" "$WT"
  [ "$?" -eq 0 ] || die_precondition "retained worktree is not registered"
  wt_record_gitfile_from_registry "$WT" \
    || die_precondition "retained worktree is not registered with a gitdir pointing at it"
  wt_gitfile_check || die_precondition "retained worktree refused: $WT_GITFILE_ERROR"
  [ "$(_wt_git symbolic-ref --quiet --short HEAD 2>/dev/null || true)" = "$BRANCH" ] \
    || die_precondition "retained worktree branch does not match --branch"
  [ "$(_wt_git rev-parse HEAD 2>/dev/null || true)" = "$BASE_SHA" ] \
    || die_precondition "retained worktree HEAD does not match --base"
  [ -z "$(_wt_git status --porcelain --ignore-submodules=dirty 2>/dev/null)" ] \
    || die_precondition "retained worktree is dirty"
  _wt_read_schema2_marker "$WT/.autopilot-worktree" \
    || die_precondition "retained worktree marker is invalid"
  [ "$_WT_MARKER_BRANCH" = "$BRANCH" ] \
    || die_precondition "retained worktree marker branch mismatch"
  [ "$_WT_MARKER_ROOT_RUN_ID" = "$WORKTREE_ROOT_RUN_ID" ] \
    || die_precondition "retained worktree root identity mismatch"
  # busy_at_run reuses the worktree this process just prepared. The failure path
  # stamps a residue lease; that stamp is not an operator --keep-worktree lease.
  # depth0-H (c) — finding [resume-lease-validation]: the timeout-resume exemption stands
  # only when the timeout-residue record verifies against the predecessor and this
  # worktree instance, and the marker is still owned by THAT predecessor run.
  _resume_continuation=0
  if _resume_timeout_residue_verified "$WT" "$RESUMED_FROM_RUN" "$EXPECTED_WORKTREE_INSTANCE" \
      && [ "$_WT_MARKER_RUN_ID" = "$(printf '%s' "$RESUMED_FROM_RUN" | tr -c 'A-Za-z0-9._-' '-')" ]; then
    _resume_continuation=1
    _residue_consume="$(_resume_timeout_residue_path "$WT" "$RESUMED_FROM_RUN" 2>/dev/null || true)"
    [ -n "${_residue_consume:-}" ] && rm -f -- "$_residue_consume"
    unset _residue_consume
  fi
  if [ "${LOCAL_BUSY_REDISPATCH:-}" != "1" ] && [ "$_resume_continuation" -ne 1 ]; then
    [ "$_WT_MARKER_RETENTION_OWNER" = "$RETENTION_OWNER" ] \
      || die_precondition "retained worktree lease owner mismatch"
    [ "$_WT_MARKER_RETENTION_REASON_SHA256" = "$RETENTION_REASON_SHA256" ] \
      || die_precondition "retained worktree lease reason mismatch"
    [ "$_WT_MARKER_RETENTION_EXPIRES_AT" = "$RETENTION_EXPIRES_AT" ] \
      || die_precondition "retained worktree lease expiry mismatch"
  fi
  WORKTREE_REUSED=1
  # Item 3 (Fleet-Task 01M9WEXAGS9AX4Q7F35MHZ5E3B): the retained worktree ALREADY exists —
  # a registry recording failure here is a stderr warning only, never a delete, never a
  # dispatch failure. The seam unset (rail disabled) is the normal case: no output at all.
  _wt_reg_record_existing
else
  # Under <main checkout>/.claude/worktrees/ (resolve-repo-placement.js; temp dir on its fallback).
  _wt_template="$(node "$SELF_DIR/resolve-repo-placement.js" worktree --prefix hetero --slug "$BRANCH" --from "$_wt_repo_root")" \
    || die_precondition "cannot resolve worktree placement"
  if [ -n "$WORKTREE_PARENT" ]; then
    _wt_template="$(realpath "$WORKTREE_PARENT")/$(basename "$_wt_template")"
  fi
  WT="$(mktemp -u -d "$_wt_template")"
  WT="$(realpath -m "$WT" 2>/dev/null)" \
    || die_precondition "cannot canonicalize planned worktree path"
fi

if [ "$SANDBOX" = "bwrap" ] && _sbx_nested="$(sandbox_nested_repo "$WT")"; then
  _local_wt_base="${XDG_RUNTIME_DIR:-${TMPDIR:-/tmp}}"
  WORKTREE_PARENT="$(node "$SELF_DIR/lib/local-sandbox-parent.js" "$_local_wt_base")" \
    || die_precondition "local runner could not create a worktree parent outside the repo"
  unset _local_wt_base
  _wt_template="$(node "$SELF_DIR/resolve-repo-placement.js" worktree --prefix hetero --slug "$BRANCH" --from "$_wt_repo_root")" \
    || die_precondition "cannot resolve worktree placement"
  if [ -n "$WORKTREE_PARENT" ]; then
    _wt_template="$(realpath "$WORKTREE_PARENT")/$(basename "$_wt_template")"
  fi
  WT="$(mktemp -u -d "$_wt_template")"
  WT="$(realpath -m "$WT" 2>/dev/null)" \
    || die_precondition "cannot canonicalize planned worktree path"
  echo "dispatch-hetero: NOTE — worktree moved outside repo working tree: $WT" >&2
  if _sbx_nested="$(sandbox_nested_repo "$WT")"; then
    die_precondition "--sandbox bwrap refused: the worktree $WT sits inside the working tree of a repo ($_sbx_nested). The sandbox needs the worktree outside every repo (independent clone, not a nested .claude/worktrees); pass --worktree-parent <dir outside any repo> or --reuse-worktree <such a path>"
  fi
fi

_wt_prepare_common_excludes() {
  mkdir -p "$_wt_common_dir/info" || return 1
  local exclude="$_wt_common_dir/info/exclude" name names=(.autopilot-worktree .autopilot-worktree.lock)
  # A worktree inside the main checkout must not show there as untracked.
  case "$WT" in */.claude/worktrees/*) names+=(/.claude/worktrees/) ;; esac
  for name in "${names[@]}"; do
    grep -qxF "$name" "$exclude" 2>/dev/null \
      || printf '%s\n' "$name" >> "$exclude" \
      || return 1
  done
}

_wt_creation_test_checkpoint() {
  [ "${AUTOPILOT_TEST_WORKTREE_CRASH_AT:-}" = "$1" ] || return 0
  case "$1" in
    after-pending|after-add|after-marker|after-verification) kill -KILL "$$" ;;
  esac
}

_wt_lock_fail() {
  # This path runs before the worker starts, but external state can still race
  # marker/lock setup. Never force-remove newly dirty data, and delete the ref
  # only if it still has the exact creation tip.
  if [ "${WORKTREE_REUSED:-0}" -eq 1 ]; then
    [ -n "$WT_LOCK_FD" ] && exec {WT_LOCK_FD}>&-
    [ -n "$WT_BUDGET_LOCK_FD" ] && exec {WT_BUDGET_LOCK_FD}>&-
    [ -n "${REUSE_BRANCH_LOCK_FD:-}" ] && exec {REUSE_BRANCH_LOCK_FD}>&-
    WT_LOCK_FD=""
    WT_BUDGET_LOCK_FD=""
    REUSE_BRANCH_LOCK_FD=""
    die_precondition "$1"
  fi
  local _fail_lock_state="free"
  if [ -n "${WT_LOCK_FD:-}" ]; then
    _fail_lock_state="held_by_us"
    exec {WT_LOCK_FD}>&- || true
    WT_LOCK_FD=""
  fi
  if [ -n "${REUSE_BRANCH_LOCK_FD:-}" ]; then
    exec {REUSE_BRANCH_LOCK_FD}>&- || true
    REUSE_BRANCH_LOCK_FD=""
  fi
  if [ -n "${WT:-}" ] && [ -d "$WT" ]; then
    if _wt_check_live_or_log_skip "dispatch-hetero.sh" "$WT" "$BRANCH" "lock_or_marker_setup_failed" "$_fail_lock_state"; then
      if git worktree remove "$WT" >/dev/null 2>&1; then
        _wt_log_removal "dispatch-hetero.sh" "$WT" "$BRANCH" "lock_or_marker_setup_failed" "$_fail_lock_state" "removed"
      else
        _wt_log_removal "dispatch-hetero.sh" "$WT" "$BRANCH" "lock_or_marker_setup_failed" "$_fail_lock_state" "failed"
      fi
    fi
  fi
  if [ -z "$WT_PENDING_RECORD" ] && [ ! -d "${WT:-/nonexistent}" ]; then
    # --reuse-branch: the pre-existing tip belongs to the branch owner, not to this
    # failed attempt — never delete it, even when it happens to equal BASE_SHA. A
    # continuation branch the attach block created (its `git worktree add -b` makes
    # the ref BEFORE the dir, so a failed add leaves it behind) is likewise never
    # deleted here: this rail deletes no branch on a reuse-branch failure — the
    # residue stays for scripts/reap-dispatch-worktrees.sh (with its durable branch
    # inventory) to reap. The guard below is the FRESH-branch path only: its
    # `git worktree add -b $BRANCH $BASE_SHA` (the last arm above) creates the ref
    # before the dir, and that one failure reaps exactly that ref — still with the
    # expected old value, never a pre-existing one.
    if [ "${REUSE_BRANCH_TIP_RESOLVED:-0}" -ne 1 ]; then
      git update-ref -d "refs/heads/$BRANCH" "$BASE_SHA" >/dev/null 2>&1 || true
    fi
  fi
  if [ -n "$WT_PENDING_RECORD" ]; then
    _wt_is_registered_path "${_wt_repo_root:-.}" "$WT"
    _wt_cleanup_registered_rc=$?
    _wt_cleanup_branch="$(git rev-parse --verify --quiet "refs/heads/$BRANCH" 2>/dev/null || true)"
    if [ "$_wt_cleanup_registered_rc" -eq 1 ] && [ -z "$_wt_cleanup_branch" ]; then
      rm -f -- "$WT_PENDING_RECORD"
    fi
  fi
  [ -n "$WT_BUDGET_LOCK_FD" ] && exec {WT_BUDGET_LOCK_FD}>&-
  WT_PENDING_RECORD=""
  WT_BUDGET_LOCK_FD=""
  die_precondition "$1"
}

# kimi argv-payload ceiling — refuse BEFORE anything is created, so the `precondition_failed`
# contract ("nothing was created") holds. Copied in shape from dispatch-review.sh's kimi gate
# (~line 1136-1146): kimi 0.41.0 takes the prompt ONLY as the -p argv string — no --prompt-file,
# no STDIN (Stage-0 spike 2026-09-11, docs/plans/_archive/2026/09/2026-09-11-kimi-implementer-rail.md §0: `-p ''`
# is rejected, `-p -` is taken literally) — so the EDIT-ONLY directive plus the task prompt
# travel as ONE argv string and execve rejects it over Linux's MAX_ARG_STRLEN (131072 bytes),
# before kimi starts and with no vendor error to report. KIMI_EDIT_ONLY is set here (not inside
# run_agent) so the byte count matches EXACTLY what the run arm below sends — same directive
# text, computed once. Test seam: KIMI_ARGV_LIMIT (default 120000, env-overridable).
if [ "$IS_KIMI" -eq 1 ] && [ "$BIN_FLAG_KIMI" -eq 1 ]; then
  KIMI_EDIT_ONLY="=== HARNESS DIRECTIVE (overrides any conflicting instruction in the task) ===
Make ONLY the file edits the task requires, in the current working directory. Do NOT
git commit, git push, or open a PR — the harness commits your edits and a separate review
verifies them. Ignore any instruction in the task below to commit, push, or open a PR.

Before finishing, write \$AUTOPILOT_EVIDENCE_NOTES with sections \`## Tests\` (lines \`<rc> <command>\`) and \`## Risk\` (first line low|medium|high, then one sentence). Never create notes or evidence files inside the worktree. If you make no commit, add a line \`NO_OP: already_equivalent\` when the base already does what the task asks, or \`NO_OP: refused <one-line reason>\` when you decline.
===

"
  KIMI_ARGV_LIMIT="${KIMI_ARGV_LIMIT:-120000}"
  KIMI_ARGV_BYTES=$(( $(printf '%s' "$KIMI_EDIT_ONLY" | wc -c) + $(wc -c < "$PROMPT_FILE") ))
  KIMI_INDIRECT=0
  if [ "$KIMI_ARGV_BYTES" -gt "$KIMI_ARGV_LIMIT" ]; then
    KIMI_INDIRECT=1
  fi
fi

# Count the final packed prompt plus the exact directive before creating a worktree.
#
# The bound is the SAME 64 KiB the broker enforces (lib/cursor-broker-client.js
# MAX_PROMPT_BYTES), measured on the SAME bytes: EDIT_ONLY + the packed prompt file.
# It applies to EVERY cursor dispatch, broker or local — the local arm carries the
# prompt on STDIN (`< "$4"`), not argv, so Linux MAX_ARG_STRLEN does not bind there
# and the earlier `CURSOR_LOCAL -eq 0` condition let an oversized local prompt past
# this pre-worktree gate entirely. A refuse-before-spawn bound is about the payload
# the seat will actually have to read and bill for, not about one transport's limit.
if [ "$IS_CURSOR" -eq 1 ] || { [ "$IS_KIMI" -eq 1 ] && [ "$BIN_FLAG_KIMI" -eq 0 ]; }; then
  _broker_runner=cursor; [ "$IS_KIMI" -eq 0 ] || _broker_runner=kimi
  _cursor_prompt_check="$(node -e 'require(process.argv[1]).readPrompt(process.argv[2], process.argv[3])' "$SELF_DIR/lib/cursor-broker-client.js" "$PROMPT_FILE" "$_broker_runner" 2>&1)" \
    || die_precondition "$_cursor_prompt_check"
fi

# Disk-refused record (fleet 01M9PJ17S9AGZKT9KGARFA7MSH): a disk-guard refusal leaves a row in
# disk-refused.jsonl (lib/disk-refused-dispatches.js) so a redispatch after freeing space is findable;
# a refusal must not die silently. Best-effort: a record/clear failure NEVER changes the dispatch
# result. _dr_task is resolved here (not inside the guard block) so the post-worktree clear runs on
# the reused-worktree path too, where the guard never ran.
_dr_js="$SELF_DIR/lib/disk-refused-dispatches.js"
_dr_task="${FLEET_TASK_ARG:-${HETERO_FLEET_TASK_ID:-${AUTOPILOT_FLEET_TASK:-}}}"
_dr_label="${RC_ALARM_LABEL:-}"
_DR_RECORDED="${_DR_RECORDED:-0}"

if [ "$WORKTREE_REUSED" -eq 0 ]; then
  # Disk guard (build-artifact-reap): sweeps idle declared build output, then refuses on a nearly full
  # disk, before any record, branch or worktree exists. Only exit 3 refuses; a guard crash degrades.
  # A disk-cleanup dispatch (fleet 01MA23GEBJB80Y5WMR4PRWKKKK) passes --reclaim: either the --reclaim
  # flag or a whole line "Reclaim: disk" in the brief relaxes the guard to "at least 1 GiB free", so
  # the P0 ticket that frees the disk is not dead-locked out by the guard itself.
  _dg_reclaim=0
  if [ "$RECLAIM" -eq 1 ] || { [ -n "${PROMPT_FILE:-}" ] && [ -f "${PROMPT_FILE:-}" ] && grep -qx 'Reclaim: disk' "$PROMPT_FILE"; }; then
    _dg_reclaim=1
  fi
  _dg_extra=""
  [ "$_dg_reclaim" -eq 1 ] && _dg_extra="--reclaim"
  _dg_out="$(node "$SELF_DIR/lib/disk-guard.js" check --path "$WT" --repo "$(git rev-parse --show-toplevel 2>/dev/null)" $_dg_extra 2>&1 >/dev/null)" && _dg_rc=0 || _dg_rc=$?
  # The original argv, verbatim, for the rerun line (ORIG_ARGS was captured before any shift).
  _dr_rerun=""
  if [ "${#ORIG_ARGS[@]}" -gt 0 ]; then
    _dr_rerun="$(printf '%q ' "$0" "${ORIG_ARGS[@]}")"
    _dr_rerun="${_dr_rerun% }"
  fi
  _dr_reason="${_dg_out:-disk-guard exited $_dg_rc without a reason}"
  # The row's reason is ONE line (the spec): the guard's first stderr line; the occupant detail
  # lines stay on the terminal via die_precondition, not in the ledger row.
  _dr_reason="${_dr_reason%%$'\n'*}"
  if [ "$_dg_rc" -eq 3 ]; then
    # The guard's own row is the record for this refusal: emit/die_precondition must not add a second.
    # _DR_RECORDED is set only when the record call actually succeeded (best-effort never fails the dispatch).
    if node "$_dr_js" record --task "$_dr_task" --branch "$BRANCH" --label "$_dr_label" \
      --prompt-file "${PROMPT_FILE:-}" --reason "$_dr_reason" --rerun "$_dr_rerun" --kind refused \
      >/dev/null 2>&1; then _DR_RECORDED=1; fi
    printf '%s\n' "disk-guard: rerun after freeing space: ${_dr_rerun}" >&2
    # A refused cleanup dispatch is not stuck: name the two ways past this refusal (fleet
    # 01MA23GEBJB80Y5WMR4PRWKKKK) so the operator/agent does not have to guess.
    printf '%s\n' 'disk-guard: if this is a disk-cleanup dispatch, add a whole line "Reclaim: disk" to the brief or rerun with --reclaim (min 1 GiB free)' >&2
    die_precondition "$_dg_out"
  elif [ "$_dg_rc" -ne 0 ]; then
    # Guard unreadable (crash / bad statfs): degrade as before — no refusal — but leave the row so the
    # degraded check is visible. The clear-on-success below removes it when the dispatch proceeds.
    if node "$_dr_js" record --task "$_dr_task" --branch "$BRANCH" --label "$_dr_label" \
      --prompt-file "${PROMPT_FILE:-}" --reason "$_dr_reason" --rerun "$_dr_rerun" --kind guard_unreadable \
      >/dev/null 2>&1; then _DR_RECORDED=1; fi
  fi
fi

if [ "$WORKTREE_REUSED" -eq 0 ] && [ "$WORKTREE_MANAGED" -eq 1 ]; then
  # Admission must precede the first pending record, branch, or worktree. Once
  # active, evidence loss cannot be reinterpreted as an empty lifecycle root.
  bash "$SELF_DIR/reap-dispatch-worktrees.sh" scan \
    --repo "$_wt_repo_root" --root-run-id "$WORKTREE_ROOT_RUN_ID" >/dev/null \
    || die_precondition "cannot admit managed worktree lifecycle root"

  _wt_open_lock_fd "$_wt_common_dir/autopilot-worktree-budget.lock" \
    || die_precondition "cannot open worktree resource budget lock"
  WT_BUDGET_LOCK_FD="$_WT_SAFE_LOCK_FD"
  flock -x "$WT_BUDGET_LOCK_FD" \
    || die_precondition "cannot acquire worktree resource budget lock"

  # Install bookkeeping exclusions before reconciliation probes can create a
  # lifetime lock in an add-before-marker crash artifact.
  _wt_prepare_common_excludes \
    || die_precondition "cannot register worktree bookkeeping exclusion"

  _wt_budget_reconcile_and_count "$_wt_repo_root" "$_wt_common_dir" "$WORKTREE_ROOT_RUN_ID" \
    || die_precondition "cannot reconcile worktree creation state"
  _wt_budget_limit="$(bash "$SELF_DIR/resolve-worktree-teardown.sh" --field max_leaf_worktrees_per_root 2>/dev/null || true)"
  [[ "$_wt_budget_limit" =~ ^[0-9]+$ ]] || _wt_budget_limit=4
  if [ "$WT_BUDGET_COUNT" -ge "$_wt_budget_limit" ]; then
    exec {WT_BUDGET_LOCK_FD}>&-
    WT_BUDGET_LOCK_FD=""
    die_resource_budget "$WT_BUDGET_COUNT" "$_wt_budget_limit"
  fi

  # Plan step 1 / item 3 (Fleet-Task 01M9WEXAGS9AX4Q7F35MHZ5E3B): the pre-add durability rule.
  # The intent record is the crash-recovery record; the registry create is the H01 record.
  # `add` is FORBIDDEN only when BOTH fail to persist (no durable trace of this creation
  # anywhere => an orphan would be undiscoverable). Intent-only failure with the registry
  # persisted continues with a stderr warning (the registry carries the recovery trace);
  # registry failure with the intent persisted continues as before (fail-open, the intent is
  # the discovery path). When both fail: no add, no orphan.
  _wt_reg_create
  worktree_intent_write "$_wt_common_dir" "$WORKTREE_ROOT_RUN_ID" "$WT_RUN_ID" "$WT_LOOP_ID" "$BRANCH" "$BASE_SHA" "$WT" \
    || {
      if [ "$WT_REG_CREATE_OK" -ne 1 ]; then
        exec {WT_BUDGET_LOCK_FD}>&-
        WT_BUDGET_LOCK_FD=""
        die_precondition "cannot publish worktree creation record ($WORKTREE_INTENT_ERROR) and registry create did not persist ($WT_REG_CREATE_ERROR); add forbidden: no durable creation trace"
      fi
      # Item 3: the resource is being recorded through the registry even though the intent
      # could not be written; keep going, but say so (never silent, never delete).
      printf 'dispatch-hetero: wt-registry: intent record not writable (%s); registry create persisted, continuing without the intent record\n' "$WORKTREE_INTENT_ERROR" >&2
      # pending-record-undone fix: the record did NOT persist. WT_PENDING_RECORD stays empty
      # here and the fallback below must NOT copy WORKTREE_INTENT_RECORD back — under set -u an
      # unset variable would abort before the add (intent-only failure forbids add), and a path
      # left set would point crash recovery at a file that was never written.
    }
  # Assign ONLY from a write that actually published (worktree_intent_write clears the
  # variable on every failure path); an empty value here means "no pending record".
  WT_PENDING_RECORD="$WORKTREE_INTENT_RECORD"
  _wt_creation_test_checkpoint after-pending
elif [ "$WORKTREE_REUSED" -eq 0 ]; then
  _wt_prepare_common_excludes \
    || die_precondition "cannot register worktree bookkeeping exclusion"
fi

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
MAIN_CHECKOUT="$(git rev-parse --show-toplevel 2>/dev/null || true)"
# Item 11 (lane-repo-root-unspecified) admission snapshot: REPO_ROOT is final after the cd
# above; the dispatch clone is the CALLER's checkout captured BEFORE that cd
# (LANE_CALLER_CHECKOUT — post-cd MAIN_CHECKOUT would always equal REPO_ROOT and the
# distinctness requirement would be unsatisfiable). Fail-closed: both must be absolute
# and DISTINCT, or the hook flags refuse. A redispatch re-exec (AFTER_RUN_REEXEC=1)
# stands down and never snapshots: a re-exec's caller's cwd is the re-exec invoker, not the
# lane-launch clone, so a live snapshot would be wrong AND its refusal would kill the process
# (MUST-FIX reexec-closeout-owner). The original argv (re-execs replay it, hook flags
# included) re-validates and re-snapshots in the process that actually runs the worker, which
# is where the roots must come from. A marker process that reaches hook time with no snapshot
# hands the adapter empty LANE_REPO_ROOT/LANE_HETERO_CLONE (the adapter falls back to its own
# config roots) rather than fabricating a wrong one.
#
# NO --repo-root admission (lane-launch defect 5, lane.log 2026-12-20 branch-in-repo):
# when --repo-root was NOT passed, the rail never cds and runs entirely in the caller's
# checkout — the intake repo IS the dispatch clone (lane-pipe/launch.sh admission). The
# snapshot then names the caller's checkout for BOTH roots, and the distinctness refusal
# does NOT apply: the two-root distinctness contract exists to catch a mislabelled
# EXPLICIT admission, not the legitimate single-root one. The explicit two-root
# admission (--repo-root passed) keeps the original fail-closed behaviour.
if [ -n "${AFTER_RUN_CMD:-}" ] && [ "${AFTER_RUN_REEXEC:-0}" -eq 0 ]; then
  LANE_ADMISSION_HETERO_CLONE="${LANE_CALLER_CHECKOUT:-$MAIN_CHECKOUT}"
  if [ -z "$LANE_ADMISSION_HETERO_CLONE" ] || [[ "$LANE_ADMISSION_HETERO_CLONE" != /* ]]; then
    die_precondition "--after-run requires an absolute dispatch clone for LANE_HETERO_CLONE (the caller's cwd is not a git checkout; run lane-launch from the dispatch clone, or pass --repo-root pointing elsewhere; MUST-FIX lane-repo-root-unspecified)"
  fi
  if [ -n "${LANE_INTAKE_REPO_ROOT:-}" ]; then
    # The configured intake repo (--intake-repo-root) is the hook's LANE_REPO_ROOT; execution
    # never moved (no cd), so the clone stays the caller's checkout. The distinctness
    # validation applies exactly as in the explicit two-root admission.
    LANE_ADMISSION_REPO_ROOT="$LANE_INTAKE_REPO_ROOT"
    if [ "$LANE_ADMISSION_REPO_ROOT" = "$LANE_ADMISSION_HETERO_CLONE" ]; then
      die_precondition "--after-run refuses LANE_REPO_ROOT == LANE_HETERO_CLONE ($LANE_ADMISSION_REPO_ROOT): the intake repo and the dispatch clone must be distinct (MUST-FIX lane-repo-root-unspecified)"
    fi
  elif [ -z "${REPO_ROOT:-}" ]; then
    LANE_ADMISSION_REPO_ROOT="$LANE_ADMISSION_HETERO_CLONE"
  else
    LANE_ADMISSION_REPO_ROOT="${REPO_ROOT:-}"
    if [ "$LANE_ADMISSION_REPO_ROOT" = "$LANE_ADMISSION_HETERO_CLONE" ]; then
      die_precondition "--after-run refuses LANE_REPO_ROOT == LANE_HETERO_CLONE ($LANE_ADMISSION_REPO_ROOT): the intake repo and the dispatch clone must be distinct (MUST-FIX lane-repo-root-unspecified)"
    fi
  fi
fi
# The fingerprint and the env block are ONE implementation shared with dispatch-foreman.sh:
# scripts/lib/main-checkout-boundary.sh (extracted 2026-09-13, behaviour unchanged).
# shellcheck source=lib/main-checkout-boundary.sh
source "$SELF_DIR/lib/main-checkout-boundary.sh"
# 308 BACKLOG #46: a parent rail (dispatch-foreman.sh) can pre-set the sibling namespace this
# hand should ignore via env instead of an argv flag; CLI --sibling-ref-prefix/--sibling-path-
# prefix above still apply and this only ADDS to the same arrays.
main_checkout_seed_sibling_env_defaults
# PM 01M9FJKVD9 #19: do not fingerprint the main checkout. bwrap already stops the
# worker from writing it, and the comparison was rejecting other lanes' ref moves.
MAIN_CHECKOUT_BEFORE_PARTS=""
MAIN_CHECKOUT_BEFORE=""
build_hands_git_env

if [ "$WORKTREE_REUSED" -eq 0 ] && [ "$SCRATCH" -eq 1 ]; then
  if ! git worktree add --quiet --orphan -b "$BRANCH" "$WT"; then
    _wt_lock_fail "git worktree add failed"
  fi
elif [ "$WORKTREE_REUSED" -eq 0 ] && [ "$REUSE_BRANCH_TIP_RESOLVED" -eq 1 ]; then
  # --reuse-branch attach: one common-dir flock spans the WHOLE transaction — tip read,
  # occupancy check, -c<nonce> pick and `git worktree add` — so two re-dispatches onto the same
  # branch cannot interleave. The lock file lives in the common git dir (registered nowhere;
  # swept with the repo). _wt_open_lock_fd's fail-closed checks (regular file, owned, not a
  # symlink) apply here too. The planned path comes from mktemp -u and is never created
  # before the add, so an existing $WT here means something else already took it: refuse
  # before opening anything.
  if [ -e "${WT:-}" ]; then
    _wt_lock_fail "branch already exists: $BRANCH and the planned worktree path also exists: $WT (pass --worktree-parent <dir outside any repo> for a fresh path)"
  fi
  _rb_lock="${_wt_common_dir}/autopilot-reuse-branch.lock"
  _wt_open_lock_fd "$_rb_lock" || _wt_lock_fail "cannot open branch-existence lock"
  REUSE_BRANCH_LOCK_FD="$_WT_SAFE_LOCK_FD"
  flock -x "$REUSE_BRANCH_LOCK_FD" || _wt_lock_fail "cannot acquire branch-existence lock"
  REUSE_BRANCH_PRE_TIP="$(git rev-parse --verify --quiet "refs/heads/$BRANCH^{commit}" 2>/dev/null || true)"
  if [ -z "$REUSE_BRANCH_PRE_TIP" ]; then
    exec {REUSE_BRANCH_LOCK_FD}>&- || true
    REUSE_BRANCH_LOCK_FD=""
    _wt_lock_fail "branch vanished before --reuse-branch attach: $BRANCH"
  fi
  # Occupancy is decided ONLY by the porcelain listing: a worktree entry whose branch
  # line is exactly `branch refs/heads/$BRANCH`. Never a localized git error string, and
  # no fallback that treats some other worktree as the holder.
  _rb_holder=""
  _rb_path=""
  while IFS= read -r -d '' _rb_record; do
    case "$_rb_record" in
      'worktree '*) _rb_path="${_rb_record#worktree }" ;;
      "branch refs/heads/$BRANCH") _rb_holder="$_rb_path"; break ;;
    esac
  done < <(git worktree list --porcelain -z 2>/dev/null)
  if [ -n "$_rb_holder" ] && [ ! -e "$_rb_holder" ]; then
    # Stale holder (01M9SR04N8KPJG6QNF0NPXWRNR item 4): the registration names a checkout
    # whose directory is gone (reaped by hand, tmp wipe). Nothing on disk is touched by
    # `git worktree prune` (it drops only registrations with a missing dir; locked entries
    # survive), so attach the existing branch back instead of forking a -c<nonce> branch.
    # Re-read the listing after the prune: only a holder that is really gone is released.
    git worktree prune >/dev/null 2>&1 || true
    _rb_holder=""
    _rb_path=""
    while IFS= read -r -d '' _rb_record; do
      case "$_rb_record" in
        'worktree '*) _rb_path="${_rb_record#worktree }" ;;
        "branch refs/heads/$BRANCH") _rb_holder="$_rb_path"; break ;;
      esac
    done < <(git worktree list --porcelain -z 2>/dev/null)
  fi
  if [ -z "$_rb_holder" ]; then
    # The branch is free (or the listing failed): attach WITHOUT -b — the branch ref
    # already exists and must not be re-created. Any failure here is an ordinary error
    # (path occupied, repo state, …): _wt_lock_fail's ref cleanup is guarded by
    # REUSE_BRANCH_TIP_RESOLVED, so the pre-existing tip is never deleted.
    _rb_add_out=""
    _rb_add_rc=0
    _rb_add_out="$(git worktree add --quiet "$WT" "$BRANCH" 2>&1)" || _rb_add_rc=$?
    if [ "$_rb_add_rc" -ne 0 ]; then
      [ -n "$_rb_add_out" ] && printf '%s\n' "$_rb_add_out" >&2
      exec {REUSE_BRANCH_LOCK_FD}>&- || true
      REUSE_BRANCH_LOCK_FD=""
      _wt_lock_fail "git worktree add failed"
    fi
  else
    # Another worktree holds the branch checked out (the normal timeout path: the
    # killed attempt's rail retained its worktree for inspection). The rail NEVER
    # reads, locks or modifies that checkout — no holder lock, no detach. It
    # continues on a NEW branch instead, created AT the branch's current tip (the
    # sha just read), so every downstream consumer of $BRANCH (marker, ledger row,
    # worker, records) sees the new name. One stderr line names the holder, the new
    # branch and the merge-back command; the holder path comes from the porcelain
    # listing above (never from the checkout itself).
    #
    # Race rule (D0H4S3, finding continuation-unproven-owner + continuation-stale-holders):
    # the two findings were the same class — two parallel journeys racing for the same
    # continuation branch or worktree path, and the loser's cleanup deleting the
    # winner's ref/checkout. No ownership proof is added; the class is eliminated by
    # making the name unknowable in advance:
    #   RULE 1 — the continuation name carries a PER-CALL random nonce ($$ plus
    #   mktemp's random suffix): `<branch>-c<nonce>`. A concurrent re-dispatch
    #   computes a DIFFERENT name, so no other journey can pre-register this branch
    #   (or this worktree path, which already ends in mktemp's random suffix and is
    #   checked at the top of this block). The branch and the path are confirmed
    #   absent right before creation; a collision at that point is an anomaly and is
    #   refused, with nothing deleted.
    #   RULE 2 — this section deletes NO branch, force-removes NO worktree and
    #   deletes NO file. ONE atomic command (`git worktree add -b <cont> <wt> <tip>`)
    #   creates the ref (at the tip read above) and the worktree together. A failure
    #   prints git's reason and dies non-zero; the ref real git creates BEFORE the
    #   directory stays where it is — scripts/reap-dispatch-worktrees.sh (with its
    #   durable branch inventory) reaps that residue later. No ownership bookkeeping,
    #   no stale-holder counting, no forced removal.
    # The nonce is ONLY mktemp's random suffix — no PID, no spelled-out prefix,
    # no separator: a 235-byte held segment plus `-c` plus the 6-byte nonce
    # stays within git's per-component ref-length ceiling, so the
    # continuation is always creatable (the old `hetero-reuse-` prefix pushed a
    # 235-byte held segment to 265 — git refused, the dispatch died).
    _rb_nonce="$(mktemp -u -d "${TMPDIR:-/tmp}/XXXXXX" 2>/dev/null || true)"
    _rb_nonce="${_rb_nonce##*/}"
    if [ -z "$_rb_nonce" ]; then
      # The name generation failed: die non-zero NOW. The old PID-only fallback was a
      # deterministic, guessable name — it would reopen exactly the pre-registration
      # race RULE 1 closes.
      exec {REUSE_BRANCH_LOCK_FD}>&- || true
      REUSE_BRANCH_LOCK_FD=""
      _wt_lock_fail "cannot derive a per-call continuation nonce for $BRANCH (unstable-name allocation failed); the deterministic PID fallback is refused"
    fi
    _rb_new="${BRANCH}-c${_rb_nonce}"
    # Remote-name exclusion (restored from the pre-nonce rail): before the branch is
    # created, the candidate name must not already be carried by a remote-tracking
    # ref — `origin/<candidate>`, and any remote whose own name carries `/`
    # (e.g. team/eu). The flat list strips each ref's `refs/remotes/<remote>/`
    # prefix with the LONGEST matching remote name from `git remote` (a `team`
    # remote must never strip a `team/eu/…` entry); the case pattern is literal
    # (quoted), never a regex. With a per-call nonce there is no -cN+1 to fall back
    # to, so an occupied name is refused (RULE 1's collision policy), with nothing
    # deleted.
    # Fail closed on the inventory: both lists are captured ONCE into variables and
    # each command's own exit code is checked. The old process substitution fed the
    # read side a PARTIAL list when git failed or was interrupted — a for-each-ref
    # killed before emitting an occupied candidate, or a failed `git remote` — and the
    # missing line read as "not taken", so the conflicting branch got created
    # (fail-open). A failed inventory refuses the continuation with a one-line reason
    # and creates nothing.
    _rb_remote_refs="$(git for-each-ref --format='%(refname)' refs/remotes)"
    _rb_refs_rc=$?
    _rb_remotes="$(git remote)"
    _rb_remotes_rc=$?
    if [ "$_rb_refs_rc" -ne 0 ] || [ "$_rb_remotes_rc" -ne 0 ]; then
      exec {REUSE_BRANCH_LOCK_FD}>&- || true
      REUSE_BRANCH_LOCK_FD=""
      _wt_lock_fail "continuation remote-name exclusion scan failed for $BRANCH (for-each-ref rc=$_rb_refs_rc, git remote rc=$_rb_remotes_rc); refusing to create $_rb_new"
    fi
    _rb_taken=""
    while IFS= read -r _rb_remote_ref; do
      [ -n "$_rb_remote_ref" ] || continue
      _rb_best=""
      while IFS= read -r _rb_remote; do
        [ -n "$_rb_remote" ] || continue
        case "$_rb_remote_ref" in
          "refs/remotes/${_rb_remote}/"*)
            if [ "${#_rb_remote}" -gt "${#_rb_best}" ]; then _rb_best="$_rb_remote"; fi
            ;;
        esac
      done <<<"$_rb_remotes"
      [ -n "$_rb_best" ] || continue
      _rb_taken="${_rb_taken}${_rb_remote_ref#"refs/remotes/${_rb_best}/"}"$'\n'
    done <<<"$_rb_remote_refs"
    if [ -n "$_rb_taken" ] && grep -Fxq -- "$_rb_new" <<<"$_rb_taken"; then
      # Fixed string, whole line (`grep -Fx`) in a HERE-STRING, never a pipeline:
      # `_rb_taken` can exceed the pipe buffer, and under pipefail an early
      # `grep -q` match ending the read side would let the writer die of SIGPIPE
      # (rc 141) — the pipeline would fail and a TAKEN name would read as free.
      exec {REUSE_BRANCH_LOCK_FD}>&- || true
      REUSE_BRANCH_LOCK_FD=""
      _wt_lock_fail "continuation name collision for $BRANCH: a remote-tracking ref already carries $_rb_new (remote-name exclusion)"
    fi
    if git show-ref --verify --quiet "refs/heads/$_rb_new" || [ -e "$WT" ]; then
      # Collision: improbable with the per-call nonce (the path was also checked
      # before the lock, at the top of this block). Refuse — this code deletes
      # nothing.
      exec {REUSE_BRANCH_LOCK_FD}>&- || true
      REUSE_BRANCH_LOCK_FD=""
      _wt_lock_fail "continuation name collision for $BRANCH: branch $_rb_new or worktree path $WT already exists"
    fi
    # ONE atomic command: the ref and the worktree. git's own output (a failure's
    # reason included) is written to a TEMPORARY REGULAR FILE — never captured in
    # $( ), and never replayed to the caller's stderr at all. The replay that used
    # to stream the file back to stderr after git exited is cut WHOLESALE: every
    # round's fix found a new lock-holding stall (a whole-file cat blocks on EOF;
    # a size-capped head stalls when nothing drains the pipe), and a post-checkout
    # hook that leaves a background process behind keeps the file's inode alive
    # long after git exits, so no read of the file is ever bounded by git's
    # lifetime. The file's only job now is to be readable LATER: on success the
    # add stays quiet and the file is unlinked (whatever a still-writing orphan
    # appends lands only in the unlinked inode); on failure the rail prints ONE
    # line to stderr — `git worktree add 失敗（rc=<code>），完整輸出：<path>` — and
    # RETAINS the file (never unlinked on this path) so a human can cat the full
    # output. That line is the only post-git write to the caller's stderr pipe —
    # its TEXT is captured while the add's failure is handled and printed only
    # AFTER the branch lock is closed: a full pipe blocks the writer, and a
    # blocked writer must never hold REUSE_BRANCH_LOCK_FD (every shape that
    # touched that pipe while holding the lock found a new stall). The
    # HETERO_ORIG_STDERR
    # dup is still CLOSED for the duration of the add (re-dupped from fd 2 right
    # after — nothing in this rail re-points fd 2, so fd 2 is still the original
    # stderr): the orphan inherits EVERY open fd, not just 1 and 2, and the dup
    # is the caller's stderr pipe itself. The command's own exit code decides; a
    # failure dies non-zero (via _wt_lock_fail) and the leaked ref is left for
    # scripts/reap-dispatch-worktrees.sh; nothing else is deleted here.
    _rb_gout="$(mktemp "${TMPDIR:-/tmp}/dispatch-hetero-gout.XXXXXX" 2>/dev/null || true)"
    if [ -z "$_rb_gout" ]; then
      exec {REUSE_BRANCH_LOCK_FD}>&- || true
      REUSE_BRANCH_LOCK_FD=""
      _wt_lock_fail "cannot create the temp output file for git worktree add (reuse-branch continuation: $_rb_new)"
    fi
    [ -n "${HETERO_ORIG_STDERR:-}" ] && exec {HETERO_ORIG_STDERR}>&-
    _rb_wt_rc=0
    git worktree add --quiet -b "$_rb_new" "$WT" "$REUSE_BRANCH_PRE_TIP" >"$_rb_gout" 2>&1 || _rb_wt_rc=$?
    [ -n "${HETERO_ORIG_STDERR:-}" ] && exec {HETERO_ORIG_STDERR}>&2
    _rb_fail_line=""
    if [ "$_rb_wt_rc" -ne 0 ]; then
      # The file is RETAINED (never unlinked on this path): the line names it, so
      # a human can cat the full git output. The line is BUILT now and printed
      # only after the branch lock is released below — a full stderr pipe blocks
      # the writer, and the writer must not hold the lock while blocked.
      _rb_fail_line="git worktree add 失敗（rc=${_rb_wt_rc}），完整輸出：${_rb_gout}"
    else
      rm -f "$_rb_gout"
    fi
    if [ "$_rb_wt_rc" -ne 0 ]; then
      exec {REUSE_BRANCH_LOCK_FD}>&- || true
      REUSE_BRANCH_LOCK_FD=""
      printf '%s\n' "$_rb_fail_line" >&2
      _wt_lock_fail "git worktree add failed (reuse-branch continuation: $_rb_new)"
    fi
    # The printed merge-back command must stay EXECUTABLE for any legal ref:
    # embedded single quotes are escaped as '\'' FIRST, then the whole ref is
    # wrapped in single quotes — a branch like `fix/o'brien` would otherwise
    # leave the shell quotation unterminated.
    _rb_merge_ref="${_rb_new//"'"/"'\''"}"
    printf '%s\n' "reuse-branch: $BRANCH 被 ${_rb_holder} 簽出，改在 $_rb_new 續派（起點 $(printf '%s' "$REUSE_BRANCH_PRE_TIP" | cut -c1-12)）；合回：git merge --ff-only 'refs/heads/$_rb_merge_ref'" >&2
    REUSE_BRANCH_CONTINUATION=1
    BRANCH="$_rb_new"
  fi
  exec {REUSE_BRANCH_LOCK_FD}>&- || true
  REUSE_BRANCH_LOCK_FD=""
elif [ "$WORKTREE_REUSED" -eq 0 ] \
  && ! git worktree add --quiet "$WT" -b "$BRANCH" "$BASE_SHA"; then
  # `git worktree add -b` creates the branch ref BEFORE the dir, so the ref leaks
  # even when dir creation fails (verified 2026-06-22). Reap it before bailing.
  _wt_lock_fail "git worktree add failed"
fi
# Record a continuation on its predecessor only after the new branch exists.
if [ "${BASE_SUPPLIED:-0}" -eq 1 ] && [ "$BASE_INPUT" != "$BRANCH" ]; then
  _sup_base="${BASE_INPUT#refs/heads/}"
  case "$_sup_base" in
    lane/*|hetero/lane/*)
      git worktree list --porcelain -z | node -e '
        const fs = require("fs"), path = require("path");
        const [base, next] = process.argv.slice(1);
        const entries = fs.readFileSync(0, "utf8").split("\0");
        let dir = "";
        for (const entry of entries) {
          if (entry.startsWith("worktree ")) dir = entry.slice(9);
          if (entry !== `branch refs/heads/${base}` || !dir) continue;
          const marker = path.join(dir, ".autopilot-worktree");
          try {
            const st = fs.lstatSync(marker);
            if (!st.isFile() || st.isSymbolicLink() || (process.getuid && st.uid !== process.getuid())) break;
            const text = fs.readFileSync(marker, "utf8");
            if (!text.endsWith("\n") || !text.split("\n").includes(`branch=${base}`)) break;
            const lines = text.split("\n").filter((line) => line && !line.startsWith("superseded_by="));
            const tmp = `${marker}.superseded-${process.pid}`;
            try { fs.writeFileSync(tmp, `${lines.join("\n")}\nsuperseded_by=${next}\n`, { flag: "wx", mode: st.mode }); fs.renameSync(tmp, marker); }
            finally { try { fs.unlinkSync(tmp); } catch {} }
          } catch (e) { process.stderr.write(`superseded marker: ${e.message}\n`); }
          break;
        }
      ' "$_sup_base" "$BRANCH" || true
      ;;
  esac
fi
# Release the refill selector as soon as the new branch is visible.
if [[ ${AUTOPILOT_REFILL_ROTATION_FD:-} =~ ^[0-9]+$ ]]; then
  flock -u "$AUTOPILOT_REFILL_ROTATION_FD" || _wt_lock_fail "cannot release refill rotation lock"
  unset AUTOPILOT_REFILL_ROTATION_FD
fi
# A disk-refused row for this task is stale once the dispatch got past the guard and created the
# worktree (also removes an earlier guard_unreadable row for the same task). Best-effort: never
# fails the dispatch. Only a named task can be cleared; an empty id clears nothing.
if [ -n "${_dr_task:-}" ]; then
  node "$SELF_DIR/lib/disk-refused-dispatches.js" clear --task "$_dr_task" >/dev/null 2>&1 || true
fi
# Arm residue closeout as soon as the worktree exists (created or attached).
# A later SIGINT/SIGTERM must still write an interrupted record from cleanup().
DISPATCH_CLOSEOUT_ARMED=1
# Plan step 2 / item 1 (Fleet-Task 01M9WEXAGS9AX4Q7F35MHZ5E3B): the add SUCCEEDED — the worktree
# directory exists. Activate the registry record now with the real Git/file identity (read inside
# _wt_reg_activate; an orphan add has no HEAD and gets no fabricated tip-sha). Fail-open in both
# directions:
#   - activate ok        -> record `active`; the exit closeout finish/retain/release classifies it.
#   - activate refused   -> record stays `creating`; WT_REG_CREATE_ERROR carries the reason and the
#                           exit closeout's create_or_activate_failed class fails it with that error
#                           (never pretend active, never fabricate a handoff).
#   - seam disabled      -> nothing happens here at all; the closeout is likewise a no-op.
if [ "$WORKTREE_REUSED" -eq 0 ]; then
  WT_REG_ID="$WT_RUN_ID"
  _wt_reg_activate
fi
DIFF_BASE_SHA="$BASE_SHA"
# Existing branch: the per-attempt base (wrapper-commit detection, shortstat, tip_verify)
# is the branch tip this attempt attaches onto (re-read under the branch-existence lock
# above), NOT the caller's --base: the worker inherits the branch with the previous
# attempt's commits already on it, and the round's own accounting must judge only THIS
# attempt's delta. The worktree HEAD is that tip, so the wrapper commit (HEAD == attempt
# base && dirty) and the dirty scans over $DIFF_BASE_SHA..$HEAD_SHA measure the round's
# own work. BOTH activation paths count: --reuse-branch sets REUSE_BRANCH, ticket-run's
# redispatch exports AUTOPILOT_HETERO_REUSE_BRANCH=1 (BRANCH_REUSE) — checking only the
# CLI variable left the env path's base at --base, so a timed-out worker's committed
# retry (HEAD moved past --base to the tip) skipped the wrapper commit and left its
# edits dirty. The same holds for a branch continuation (REUSE_BRANCH_CONTINUATION):
# the new `<BRANCH>-c<nonce>` branch is created AT that tip, so the per-attempt base is
# still the tip, not --base.
if [ "$REUSE_BRANCH_TIP_RESOLVED" -eq 1 ] && [ -n "${REUSE_BRANCH_PRE_TIP:-}" ]; then
  DIFF_BASE_SHA="$REUSE_BRANCH_PRE_TIP"
fi
# CONTENT gates (check-hands-commit.js, the self-commit secret scan, the strict
# disjointness postcheck, the target pre-commit) must NOT use the per-attempt base: an
# outer timeout can interrupt the first attempt AFTER its commit but BEFORE any content
# validation ran, and the retry adopts that commit as DIFF_BASE_SHA — excluding it from
# the scanned range even though the eventual merge carries it. Validate the complete
# UNVERIFIED range instead (the caller's base, i.e. $BASE_SHA, up to the tip); the
# per-attempt accounting above stays untouched. On scratch both bases are the same empty
# tree: the orphan worktree starts with no HEAD, so there is nothing to inherit and the
# original per-attempt scratch shape (DIFF_BASE_SHA == empty tree) must not change.
CONTENT_BASE_SHA="$BASE_SHA"
if [ "$SCRATCH" -eq 1 ]; then
  DIFF_BASE_SHA="$(git hash-object -t tree -w /dev/null)" \
    || _wt_lock_fail "cannot resolve empty tree for scratch diff"
  CONTENT_BASE_SHA="$DIFF_BASE_SHA"
fi
# Acquire the exclusive lifetime lock IMMEDIATELY after directory creation — BEFORE
# publishing the branch ledger row or .autopilot-worktree marker — so no external
# reaper can ever observe a marked, unlocked worktree. Never close early; preserve
# across setsid detach so detached_main holds it until the round's last write.
if [ "$WORKTREE_REUSED" -eq 0 ]; then
  _wt_open_lock_fd "$WT/.autopilot-worktree.lock" \
    || _wt_lock_fail "cannot open worktree lifetime lock"
  WT_LOCK_FD="$_WT_SAFE_LOCK_FD"
  flock -x "$WT_LOCK_FD" || _wt_lock_fail "cannot acquire worktree lifetime lock"
fi
# Branch->session ledger row (close-out ownership). Fail-open: never fails the dispatch.
# An enforce --no-campaign admission adds campaign_scope and the mode seen to that
# same appended line. Every other dispatch passes empty args and the row is unchanged.
_LEDGER_CAMPAIGN_SCOPE=""
_LEDGER_ENFORCEMENT_MODE=""
if [ "${NO_CAMPAIGN:-0}" -eq 1 ] && [ -n "${MISSION_ENFORCEMENT_MODE_SEEN:-}" ]; then
  _LEDGER_CAMPAIGN_SCOPE="none_declared"
  _LEDGER_ENFORCEMENT_MODE="$MISSION_ENFORCEMENT_MODE_SEEN"
fi
[ "$WORKTREE_REUSED" -eq 1 ] \
  || dispatch_branch_ledger_append "$_wt_common_dir" "$BRANCH" "$WT_RUN_ID" "$WORKTREE_ROOT_RUN_ID" "$BASE_SHA" \
       "$_LEDGER_CAMPAIGN_SCOPE" "$_LEDGER_ENFORCEMENT_MODE"
[ "$WORKTREE_REUSED" -eq 1 ] || _wt_creation_test_checkpoint after-add
# Marker = --gc eligibility token (name-independent). Lifetime flock = liveness gate
# (kernel-released on process death incl. SIGKILL; no pid checks — plan §2a/§2c).
# Both names are registered in the COMMON git dir's info/exclude below: the wrapper
# commits with `git add -A`, so without the exclude both bookkeeping files would
# land in every dispatched commit, and `git status --porcelain` cleanliness checks
# would see them as untracked.
_wt_marker_tmp="$WT/.autopilot-worktree.tmp.$$"
{
  if [ "$WORKTREE_REUSED" -eq 1 ]; then
    printf 'created_at=%s\n' "$_WT_MARKER_CREATED_AT"
  else
    printf 'created_at=%s\n' "$(date +%s)"
  fi
  printf 'branch=%s\n' "$BRANCH"
  printf 'base_sha=%s\n' "$BASE_SHA"
  printf 'run_id=%s\n' "$WT_RUN_ID"
  printf 'root_run_id=%s\n' "$WORKTREE_ROOT_RUN_ID"
  if [ "$WORKTREE_REUSED" -eq 1 ]; then
    printf 'loop_id=%s\n' "$_WT_MARKER_LOOP_ID"
  else
    printf 'loop_id=%s\n' "$WT_LOOP_ID"
  fi
  if [ "$KEEP" -eq 1 ]; then
    printf 'retention=lease\n'
    printf 'retention_owner=%s\n' "$RETENTION_OWNER"
    printf 'retention_reason_sha256=%s\n' "$RETENTION_REASON_SHA256"
    printf 'retention_expires_at=%s\n' "$RETENTION_EXPIRES_AT"
  fi
  printf 'schema=2\n'
} > "$_wt_marker_tmp"
mv -f -- "$_wt_marker_tmp" "$WT/.autopilot-worktree" \
  || _wt_lock_fail "cannot publish worktree ownership marker"
_wt_creation_test_checkpoint after-marker
if ! _wt_read_schema2_marker "$WT/.autopilot-worktree" \
   || [ "$_WT_MARKER_RUN_ID" != "$WT_RUN_ID" ] \
   || [ "$_WT_MARKER_ROOT_RUN_ID" != "$WORKTREE_ROOT_RUN_ID" ] \
   || { [ "$WORKTREE_REUSED" -eq 0 ] && [ "$_WT_MARKER_LOOP_ID" != "$WT_LOOP_ID" ]; } \
   || [ "$_WT_MARKER_BRANCH" != "$BRANCH" ] \
   || [ "$_WT_MARKER_BASE_SHA" != "$BASE_SHA" ]; then
  _wt_lock_fail "worktree ownership marker verification failed"
fi
_wt_creation_test_checkpoint after-verification
# The gitfile `$WT/.git` is a pointer the rail's own git calls follow. Record it now; wt_gitfile_check
# (below) refuses to run any git against $WT once it differs (a worker that repointed it at a dir with
# a hostile config would otherwise get its core.fsmonitor / hooks run by the rail, outside the sandbox).
[ -n "$WT_GITFILE_EXPECTED" ] || WT_GITFILE_EXPECTED="$(wt_gitfile_resolve)" || die_precondition "invalid worktree gitfile"
wt_gitfile_check || die_precondition "invalid worktree boundary: $WT_GITFILE_ERROR"
[ -n "$WT_PENDING_RECORD" ] && rm -f -- "$WT_PENDING_RECORD"
WT_PENDING_RECORD=""
[ -n "$WT_BUDGET_LOCK_FD" ] && exec {WT_BUDGET_LOCK_FD}>&-
WT_BUDGET_LOCK_FD=""
# The log filename embeds the FULL branch name: keep the mktemp template within
# NAME_MAX. A continuation branch at a 235-byte held segment already reaches 250
# bytes — `hetero-<250>-log-XXXXXX` (268 bytes) would overflow, the worker log would
# never be created, and the round would degrade to question_suspected. Short names
# keep their exact name; over-long ones keep the TAIL (the per-call nonce lives at
# the branch's end), and the mktemp suffix keeps the filename unique.
_log_name_branch="${BRANCH//\//-}"
_log_name_branch_bytes="$(printf '%s' "$_log_name_branch" | wc -c)"
if [ "$_log_name_branch_bytes" -gt 237 ]; then
  _log_name_branch="$(printf '%s' "$_log_name_branch" | tail -c 237)"
fi
LOG="$(mktemp -t "hetero-${_log_name_branch}-log-XXXXXX")"

# Snapshot consuming-repo git identity BEFORE the runner (worktrees share .git/config;
# a bare `git config user.name` inside the worktree would silently rewrite the host repo).
# Capture host repo root once so emit() restore uses git -C (cwd-independent).
IDENTITY_REPO_ROOT="$(git rev-parse --show-toplevel 2>/dev/null || true)"
if [ -n "$IDENTITY_REPO_ROOT" ]; then
  # --local only: effective-scope reads would materialize a global identity as local on restore.
  IDENTITY_PRE_NAME="$(git -C "$IDENTITY_REPO_ROOT" config --local user.name 2>/dev/null || true)"
  IDENTITY_PRE_EMAIL="$(git -C "$IDENTITY_REPO_ROOT" config --local user.email 2>/dev/null || true)"
  gitconfig_containment_snapshot "$IDENTITY_REPO_ROOT" || true
  IDENTITY_SNAP_NAME="$(git -C "$IDENTITY_REPO_ROOT" config user.name 2>/dev/null || true)"
  IDENTITY_SNAP_EMAIL="$(git -C "$IDENTITY_REPO_ROOT" config user.email 2>/dev/null || true)"
fi

# --- worker containment (BEST-EFFORT teardown — NOT a malicious-worker boundary) ---
# Purpose: reap escaped descendants so a long/aborted run doesn't leak background
# processes. A plain process-GROUP kill misses a `setsid`-escaped child; a cgroup
# catches it (verified: setsid child stays in cgroup.procs, dies on cgroup.kill).
# Containment tier (provenance only):
#   cgroup  — systemd-run --user --scope; cgroup.kill reaps the subtree incl. setsid
#             escapes; emits CONTAINMENT=cgroup + CONTAINED=1 when the scope verifies
#             empty.
#   setsid  — own session, reaped by session-pgroup kill (catches ordinary children,
#             not a deliberate inner setsid). CONTAINMENT=setsid.
#   plain   — no container available. CONTAINMENT=plain.
# WORKER_CONTAINMENT_FORCE_NO_CGROUP=1 (scripts/lib/worker-containment.sh) forces
# HAVE_CGROUP=0. Hetero honors that switch so the setsid fallback can be tested
# without removing systemd.
# IMPORTANT — NOT malicious-proof: a same-user worker can `systemd-run --user --scope`
# a SIBLING cgroup OUTSIDE this scope (gpt-5.5 review 2026-06-26 verified the sibling
# survives our reap), so `contained:true` is teardown hygiene, NOT a security
# attestation. It does NOT (and must not) unlock the L1 block-mode override — closing
# that needs a real isolation boundary (separate UID / sandbox / no user systemd bus).
# See BACKLOG "dispatch-hetero descendant-containment".
SCOPE_UNIT=""; WORKER_SID=""; WORKER_FALLBACK_PGID=""; WORKER_RP=""; WORKER_RP_START=""
# shellcheck source=lib/worker-containment.sh
source "$SELF_DIR/lib/worker-containment.sh"
worker_containment_detect
# Mount isolation (01M7E4JC): detect once here; run_worker puts WORKER_MOUNT_PREFIX in front of the
# worker argv (scope/session outside, unshare inside). A refuse is enforced right after abort_dispatch.
worker_mount_isolation_detect
HAVE_SETSID=0; command -v setsid >/dev/null 2>&1 && grep -q -- --wait < <(setsid --help 2>&1) && HAVE_SETSID=1
# reap_container is defined by worker-containment.sh (name kept for declare -f).

# Defined before abort_dispatch. The refuse path below calls abort_dispatch, which calls
# cleanup_managed_codex_home. A definition later in the file is not visible yet, and the
# early refuse then dies with "command not found" (seen on a real host at this call).
# Sibling on that path: prepare_managed_codex_home is not called from the trap; it is kept
# beside its cleanup. Other EXIT/ERR callees (cleanup, reap_container, reap_cnative_config_dir,
# reap_sandbox_config_dir, _cont_terminal_on_exit, _wt_check_live_or_log_skip) are defined
# or sourced above this point.
prepare_managed_codex_home() {
  local controller_home="${CODEX_HOME:-$HOME/.codex}"
  # bwrap makes / read-only except the worktree and this scratch dir. The managed home has to be created inside it.
  if [ "${SANDBOX:-off}" = "bwrap" ] && [ -z "${SANDBOX_TMP:-}" ]; then
    sandbox_setup || die_precondition "cannot allocate the bwrap scratch dir for the managed Codex home"
  fi
  if [ "${SANDBOX:-off}" = "bwrap" ]; then
    MANAGED_CODEX_HOME="$(mktemp -d "${SANDBOX_TMP}/autopilot-managed-codex-home-XXXXXX")" \
      || die_precondition "cannot allocate isolated managed Codex home"
  else
    MANAGED_CODEX_HOME="$(mktemp -d -t autopilot-managed-codex-home-XXXXXX)" \
      || die_precondition "cannot allocate isolated managed Codex home"
  fi
  chmod 700 "$MANAGED_CODEX_HOME" \
    || die_precondition "cannot protect isolated managed Codex home"
  # Codex documents that --ignore-user-config still reads authentication from
  # CODEX_HOME. Copy only that credential file: plugin/config/session state is
  # deliberately excluded so the controller's PreToolUse hook cannot intercept
  # the managed implementer.
  local auth_src="$controller_home/auth.json"
  if [ -e "$auth_src" ] || [ -L "$auth_src" ]; then
    # Same predicate as nonclaude_home_deny_prepare_codex_home. Do not follow a
    # symlink into another home (the lib is sourced above this function).
    if ! nonclaude_home_deny_require_regular_auth "$auth_src"; then
      rm -rf -- "$MANAGED_CODEX_HOME"
      MANAGED_CODEX_HOME=""
      exit 1
    fi
    cp -P -- "$auth_src" "$MANAGED_CODEX_HOME/auth.json" \
      || die_precondition "cannot stage managed Codex authentication"
    chmod 600 "$MANAGED_CODEX_HOME/auth.json" \
      || die_precondition "cannot protect managed Codex authentication"
  fi
}

cleanup_managed_codex_home() {
  [ -n "${MANAGED_CODEX_HOME:-}" ] || return 0
  case "$MANAGED_CODEX_HOME" in
    "${TMPDIR:-/tmp}"/autopilot-managed-codex-home-*|"${SANDBOX_TMP:-/nonexistent}"/autopilot-managed-codex-home-*)
      rm -rf -- "$MANAGED_CODEX_HOME"
      ;;
    *)
      echo "WARNING: refusing to remove unexpected managed Codex home: $MANAGED_CODEX_HOME" >&2
      ;;
  esac
  MANAGED_CODEX_HOME=""
}

# Only the mktemp dir this run created. Called from EXIT cleanup and abort_dispatch.
_reap_ccshim_env_dir() {
  case "${CCSHIM_CONFIG_TMP:-}" in
    "${TMPDIR:-/tmp}"/dispatch-hetero-ccshim-config-*) rm -rf -- "$CCSHIM_CONFIG_TMP" ;;
  esac
  CCSHIM_CONFIG_TMP=""
  [ -n "${CCSHIM_ENV_DIR:-}" ] || return 0
  case "$CCSHIM_ENV_DIR" in
    "${TMPDIR:-/tmp}"/dispatch-hetero-ccshim-env-*|"${SANDBOX_TMP:-/nonexistent}"/dispatch-hetero-ccshim-env-*)
      rm -rf -- "$CCSHIM_ENV_DIR"
      ;;
  esac
  CCSHIM_ENV_DIR=""
}

# The worktree can contain both an unpublished commit and untracked files.
record_interrupted_worktree() {
  local signal="$1" tip
  tip="$(git -C "$_wt_repo_root" rev-parse --verify "refs/heads/$BRANCH" 2>/dev/null || true)"
  node -e '
    const [run_id, worktree, branch, tip, signal] = process.argv.slice(1);
    console.log(JSON.stringify({ run_id, worktree, branch, tip, signal, reason: "dispatch_interrupted" }));
  ' -- "$DISPATCH_RUN_ID" "$WT" "$BRANCH" "$tip" "$signal" >> "$ORPHAN_STATE_DIR/dispatch-aborts.jsonl" ||
    printf 'WARN: could not record interrupted worktree %s\n' "$WT" >&2
  printf 'dispatch-hetero: signal=%s kept=1 worktree=%s\n' "$signal" "$WT" >&2
}

abort_dispatch() {
  # A catchable signal marks the attempt interrupted BEFORE any reaping: the EXIT cleanup's lane
  # hook must write the plan's unknown verdict (no call, resources kept), never read the post-
  # reap state as a refusal shape.
  AFTER_RUN_SIGNALLED=1
  reap_container
  cleanup_managed_codex_home
  [ "${SANDBOX:-off}" != bwrap ] || sandbox_teardown
  declare -F nonclaude_home_deny_cleanup >/dev/null 2>&1 && nonclaude_home_deny_cleanup
  [ -n "$SCAFFOLD_PROMPT_FILE" ] && rm -f "$SCAFFOLD_PROMPT_FILE"
  [ -n "$GROK_PROMPT_FILE" ] && rm -f "$GROK_PROMPT_FILE"
  [ -n "$CCSHIM_PROMPT_FILE" ] && rm -f "$CCSHIM_PROMPT_FILE"
  [ -n "${SCRATCH_DIR:-}" ] && rm -rf -- "$SCRATCH_DIR"
  [ -n "${SCRATCH_HOME:-}" ] && rm -rf -- "$SCRATCH_HOME"
  [ -n "${SCRATCH_CONFIG_DIR:-}" ] && rm -rf -- "$SCRATCH_CONFIG_DIR"
  [ -n "${SCRATCH_FINAL_PROMPT:-}" ] && rm -f -- "$SCRATCH_FINAL_PROMPT"
  _reap_ccshim_env_dir
  [ -n "$OPENCODE_PROMPT_FILE" ] && rm -f "$OPENCODE_PROMPT_FILE"
  [ -n "$KIMI_PROMPT_FILE" ] && rm -f "$KIMI_PROMPT_FILE"
  [ -n "$QODER_PROMPT_FILE" ] && rm -f "$QODER_PROMPT_FILE"
  reap_cnative_config_dir || true
  reap_sandbox_config_dir || true
  declare -F nonclaude_home_deny_cleanup >/dev/null 2>&1 && nonclaude_home_deny_cleanup
  [ -n "${GATE_ARMED_SESSION:-}" ] && node "$SELF_DIR/per-turn-gate-arm.js" disarm --session "$GATE_ARMED_SESSION" >/dev/null 2>&1
  [ -n "${GATE_SETTINGS_FILE:-}" ] && rm -f "$GATE_SETTINGS_FILE"
  [ -n "$AGY_ENVELOPE" ] && rm -f "$AGY_ENVELOPE"
  [ -n "$AGY_STDERR" ] && rm -f "$AGY_STDERR"
  [ -n "$AGY_PARSED" ] && rm -f "$AGY_PARSED"
  [ -n "${PACKED_PROMPT_TEMP:-}" ] && rm -f "$PACKED_PROMPT_TEMP"
  [ -n "${CODEX_TICKET_PREFETCH_FILE:-}" ] && rm -f "$CODEX_TICKET_PREFETCH_FILE"
  [ -n "${CODEX_RO_PROMPT_FILE:-}" ] && rm -f "$CODEX_RO_PROMPT_FILE"
  if [ -n "${1:-}" ]; then
    record_interrupted_worktree "$1"
  elif [ -n "${AUTOPILOT_WORKTREE_ROOT_RUN_ID:-}" ]; then
    local abort_tip abort_lock_state="free"
    [ -n "${WT_LOCK_FD:-}" ] && abort_lock_state="held_by_us"
    if _wt_check_live_or_log_skip "dispatch-hetero.sh" "$WT" "$BRANCH" "managed_abort_reap" "$abort_lock_state"; then
      abort_tip=""; wt_gitfile_check && abort_tip="$(_wt_git rev-parse HEAD 2>/dev/null || true)"
      if [ -n "${WT_LOCK_FD:-}" ]; then
        exec {WT_LOCK_FD}>&- || true
        WT_LOCK_FD=""
      fi
      if [[ "$abort_tip" =~ ^[0-9a-f]{40,64}$ ]] \
         && bash "$SELF_DIR/reap-dispatch-worktrees.sh" journal \
        --repo "$_wt_repo_root" \
        --root-run-id "$AUTOPILOT_WORKTREE_ROOT_RUN_ID" \
        --path "$WT" >/dev/null 2>&1; then
        bash "$SELF_DIR/reap-dispatch-worktrees.sh" reap \
          --repo "$_wt_repo_root" \
          --root-run-id "$AUTOPILOT_WORKTREE_ROOT_RUN_ID" \
          --path "$WT" --expected-tip "$abort_tip" --yes >/dev/null 2>&1 || true
      fi
    fi
  else
    reap_worktree_minimal "$WT"
    [ ! -d "$WT" ] && git branch -D "$BRANCH" >/dev/null 2>&1
  fi
  record_task_fail_line "precondition_failed" "${WT:-}" "abort"
  exit 2
}
trap 'abort_dispatch INT' INT
trap 'abort_dispatch TERM' TERM
trap 'abort_dispatch HUP' HUP
# Interim brief gate (01M7F2KZ): off under private_ns / sudo_private_ns. A command-shaped
# mount/umount/unshare in the prompt refuses before any worker spawns.
if ! worker_mount_brief_gate "$PROMPT_FILE"; then
  MANIFEST_MOUNT_CONTAINMENT="refused"
  write_manifest "$$" 2>/dev/null || true
  abort_dispatch
fi
# Refuse BEFORE any worker spawns: no private mount namespace and a worker that could mount (01M7E4JC).
# sudo_private_ns is not refuse: run_worker puts its prefix in front of the worker argv.
if [ "$WORKER_MOUNT_MODE" = "refuse" ]; then
  worker_mount_isolation_require || true   # prints the stderr line
  MANIFEST_MOUNT_CONTAINMENT="refused"
  write_manifest "$$" 2>/dev/null || true
  abort_dispatch
fi

# Build the worker command line, then run it inside the strongest available
# container. The command cd's into the worktree itself (we cannot rely on a
# subshell cwd surviving the container boundary).
WATCHDOG_PID=""
WATCHDOG_TOKEN_FILE=""
WATCHDOG_DISARMED=0

# Job control for worker launches. With a controlling tty, `set -m` puts the worker
# in a background process group, so a worker reading /dev/tty takes SIGTTIN and
# stops (state T). Ignoring TTIN across the launch makes the disposition inherit
# through exec, so the read fails with EIO instead of stopping (BL-0099).
_job_control_on() {
  trap '' TTIN 2>/dev/null || true
  set -m 2>/dev/null || true
}
_job_control_off() {
  set +m 2>/dev/null || true
  trap - TTIN 2>/dev/null || true
}

_self_pgid() {
  ps -o pgid= -p $$ 2>/dev/null | tr -d ' '
}

_watchdog_sleeppid_cmdline_has_tag() {
  local sp="$1" tag="$2" cmd=""
  [ -n "$sp" ] && [ -n "$tag" ] || return 1
  [ -r "/proc/${sp}/cmdline" ] || return 1
  cmd="$(tr '\0' ' ' < "/proc/${sp}/cmdline" 2>/dev/null || true)"
  [[ "$cmd" == *"hetero-wall-watchdog-${tag}"* ]]
}

_cancel_worker_watchdog() {
  local tok="${WATCHDOG_TOKEN_FILE:-}"
  local tag="" sp=""
  [ -n "$tok" ] && tag="${tok##*/}"
  if [ -n "$tok" ]; then
    # Marker first: the watchdog must see an explicit cancel before the token
    # disappears. A missing token alone is not a cancel.
    : > "${tok}.cancel" 2>/dev/null || true
    rm -f "$tok" "${tok}.fired" 2>/dev/null || true
    if [ -f "${tok}.sleeppid" ]; then
      sp="$(cat "${tok}.sleeppid" 2>/dev/null || true)"
      if [ -n "$sp" ] && _watchdog_sleeppid_cmdline_has_tag "$sp" "$tag"; then
        kill "$sp" 2>/dev/null || true
        wait "$sp" 2>/dev/null || true
      fi
    fi
  fi
  if [ -n "${WATCHDOG_PID:-}" ]; then
    kill "$WATCHDOG_PID" 2>/dev/null || true
    wait "$WATCHDOG_PID" 2>/dev/null || true
    WATCHDOG_PID=""
  fi
  if [ -n "$tok" ] && [ -f "${tok}.sleeppid" ]; then
    sp="$(cat "${tok}.sleeppid" 2>/dev/null || true)"
    if [ -n "$sp" ] && _watchdog_sleeppid_cmdline_has_tag "$sp" "$tag"; then
      kill "$sp" 2>/dev/null || true
    fi
    rm -f "${tok}.sleeppid" 2>/dev/null || true
  fi
  if [ -n "$tok" ]; then
    rm -f "$tok" "${tok}.cancel" "${tok}.fired" "${tok}.sleeppid" 2>/dev/null || true
  fi
  WATCHDOG_TOKEN_FILE=""
}

# After backgrounding `setsid --wait`, either:
# - no-fork: `$rp` already is the session/group leader (sid==pid), or
# - fork: a child of `$rp` is itself a session leader.
# Do not treat an arbitrary child/grandchild as the worker.
_setsid_wait_worker_sid() {
  local rp="$1"
  local child="" attempt="" f sid="" c
  for attempt in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
    sid="$(ps -o sid= -p "$rp" 2>/dev/null | tr -d '[:space:]')"
    if [ -n "$sid" ] && [ "$sid" = "$rp" ]; then
      printf '%s\n' "$rp"
      return 0
    fi
    child=""
    while read -r c; do
      [ -n "$c" ] || continue
      sid="$(ps -o sid= -p "$c" 2>/dev/null | tr -d '[:space:]')"
      if [ -n "$sid" ] && [ "$sid" = "$c" ]; then
        child="$c"
        break
      fi
    done < <(ps -o pid= --ppid "$rp" 2>/dev/null | tr -d ' ')
    if [ -z "$child" ]; then
      for f in /proc/"$rp"/task/*/children; do
        [ -r "$f" ] || continue
        while read -r c; do
          [ -n "$c" ] || continue
          sid="$(ps -o sid= -p "$c" 2>/dev/null | tr -d '[:space:]')"
          if [ -n "$sid" ] && [ "$sid" = "$c" ]; then
            child="$c"
            break
          fi
        done < <(tr -s '[:space:]' '\n' < "$f")
        [ -n "$child" ] && break
      done
    fi
    if [ -n "$child" ]; then
      printf '%s\n' "$child"
      return 0
    fi
    kill -0 "$rp" 2>/dev/null || break
    sleep 0.05
  done
  printf '%s\n' "$rp"
}

# Alive unless the process table positively proves the worker dead.
# kill -0 is insufficient: an unreaped natural exit is still a pid (state Z).
# Per-pid reads only (01MA4B4HHM): the old whole-table `ps -e` ran seconds per
# call on a 250k-task host and the watchdog called it every 15 s. Each check now
# reads only the pids it needs; fail-closed is kept: a pid whose stat cannot be
# read counts as ALIVE (unknown), only a zombie or a vanished pid counts as dead.
# (Walk bounds: WATCHDOG_PROC_MAX_DEPTH / WATCHDOG_PROC_MAX_NODES, defaulted inline at use.)

# Prints the fields of /proc/<pid>/stat AFTER the last ')' — comm may contain
# spaces and parentheses, so field splitting starts after the LAST ')'. Fields
# after comm: 1=state 2=ppid 3=pgrp ... 12=utime 13=stime.
# rc 0: printed (a zombie prints "Z ..." — state field is the FIRST token).
# rc 1: no /proc entry for the pid (proven gone).
# rc 2: entry exists but stat is unreadable/short (unknown; caller fails closed).
_watchdog_proc_stat_rest() {
  local s=""
  if [ ! -d "/proc/$1" ]; then
    return 1
  fi
  IFS= read -r s < "/proc/$1/stat" 2>/dev/null || s=""
  case "$s" in
    *") "*) printf '%s' "${s##*) }" ; return 0 ;;
  esac
  # The pid may have vanished between the -d check and the read: on a busy host
  # that is PROVEN GONE, not unknown. Only a still-present-but-unreadable stat
  # (permission, truncation) fails closed.
  if [ ! -d "/proc/$1" ]; then
    return 1
  fi
  return 2
}

# psfix round 3 (01MA4B4HHMDXSX763M3ZHN8RHD): lane liveness and kills target ONLY
# the single leader THIS program forked and recorded as (pid, starttime). No BFS
# walk from pid 1 or any arbitrary pgid — that shape mis-killed unrelated setsid
# sleepers on 2026-12-18. Record starttime right after the fork; a starttime
# mismatch means the pid was reused: the worker is dead and the new process must
# NEVER be signalled.
# Prints the starttime ticks of /proc/<pid>/stat (field 22: the 20th field after
# the last ')'). rc 0: printed. rc 1: no /proc entry (proven gone). rc 2: entry
# exists but stat is unreadable/short (unknown; caller fails closed).
_watchdog_proc_starttime() {
  local s=""
  if [ ! -d "/proc/$1" ]; then
    return 1
  fi
  IFS= read -r s < "/proc/$1/stat" 2>/dev/null || s=""
  case "$s" in
    *") "*)
      local rest="${s##*) }" f
      set -- $rest
      if [ "$#" -ge 20 ]; then
        printf '%s' "${20:-}"
        return 0
      fi
      ;;
  esac
  # The pid may have vanished between the -d check and the read: on a busy host
  # that is PROVEN GONE, not unknown. Only a still-present-but-unreadable stat
  # (permission, truncation) fails closed.
  if [ ! -d "/proc/$1" ]; then
    return 1
  fi
  return 2
}

# rc 0 when the recorded leader (pid, starttime) is the pid that is alive now:
# /proc/<pid>/stat exists, starttime matches, state is not Z. rc 1: the pid is
# gone, is a zombie, or its starttime no longer matches (pid reused — the worker
# is dead and the new process must never be signalled). An empty recorded
# starttime or an unreadable stat fails CLOSED (rc 0, alive).
_watchdog_leader_alive() {
  local pid="$1" want="$2" rest rc=0 state cur
  case "$pid" in ''|*[!0-9]*) return 1 ;; esac
  case "$want" in ''|*[!0-9]*) return 0 ;; esac   # no record: unknown, fail closed
  rest="$(_watchdog_proc_stat_rest "$pid")" || rc=$?
  case "$rc" in
    1) return 1 ;;                                  # proven gone
    2) return 0 ;;                                  # unknown: fail closed
  esac
  [ -n "$rest" ] || return 0                        # unreadable: fail closed
  set -- $rest
  state="${1:-}"
  case "$state" in Z*|'') return 1 ;; esac          # zombie: the leader is dead
  cur="$(_watchdog_proc_starttime "$pid")" || return 0   # unreadable: fail closed
  [ "$cur" = "$want" ] || return 1                  # pid reused: dead, never signal
  return 0
}

# rc 0: a live (non-zombie) member of process group $1 exists. psfix round 3:
# this is NO LONGER a walk — only the single recorded leader (pid, starttime)
# counts. The leader was started with setsid (or job control), so its pid IS
# its pgid; the group is alive exactly while that identity matches. Unreadable
# stat fails closed (rc 0). An empty target is not a group: rc 1.
_watchdog_group_has_live_member() {
  local target="$1" rp="${WORKER_RP:-}" rp_start="${WORKER_RP_START:-}"
  case "$target" in ''|*[!0-9]*) return 1 ;; esac
  [ "$target" = "$rp" ] || return 1   # an unrecorded group: never alive, never signalled
  _watchdog_leader_alive "$rp" "$rp_start"
}

_watchdog_worker_alive() {
  local rp="${WORKER_RP:-}"
  local target=""
  local rp_dead=1 group_dead=1
  if [ -n "${SCOPE_UNIT:-}" ]; then
    target="${WORKER_FALLBACK_PGID:-}"
  else
    target="${WORKER_SID:-}"
    [ -n "$target" ] || target="${WORKER_FALLBACK_PGID:-}"
  fi
  # Neither identifier: unknown, hence alive.
  if [ -z "$rp" ] && [ -z "$target" ]; then
    return 0
  fi
  # psfix round 3: a group target with NO recorded leader pid cannot be
  # attributed to our fork (run_worker always records both): unknown, hence
  # fail CLOSED (alive) — never "dead by assumption" (r6/r8 matrix contract).
  if [ -z "$rp" ] && [ -n "$target" ]; then
    return 0
  fi
  if [ -n "$rp" ]; then
    # (pid, starttime) identity: gone / zombie / reused pid all count as dead;
    # unreadable stat fails closed (alive).
    if _watchdog_leader_alive "$rp" "${WORKER_RP_START:-}"; then
      rp_dead=0
    fi
  fi
  if [ -n "$target" ]; then
    _watchdog_group_has_live_member "$target" && group_dead=0
  fi
  if [ "$rp_dead" -eq 1 ] && [ "$group_dead" -eq 1 ]; then
    return 1
  fi
  return 0
}

_watchdog_signal_worker() {
  local sig="$1"
  if [ -n "${SCOPE_UNIT:-}" ]; then
    local sc=0
    # test-only: HETERO_TEST_SYSTEMCTL_KILL_FAIL=1 skips systemctl kill and
    # takes the failure / pgid-fallback branch.
    if [ "${HETERO_TEST_SYSTEMCTL_KILL_FAIL:-}" = "1" ]; then
      sc=1
    else
      systemctl --user kill "$SCOPE_UNIT" --signal="$sig" >/dev/null 2>&1 || sc=$?
      if [ "$sc" -ne 0 ]; then
        # One bounded retry: a transient failure must not leave the run unbounded.
        sleep 0.3
        sc=0
        systemctl --user kill "$SCOPE_UNIT" --signal="$sig" >/dev/null 2>&1 || sc=$?
      fi
    fi
    if [ "$sc" -eq 0 ]; then
      return 0
    fi
    local target="${WORKER_FALLBACK_PGID:-}"
    local selfpg=""
    selfpg="$(_self_pgid)" || selfpg=""
    if [ -n "$target" ] && [ "$target" != "$$" ] \
       && [ -n "$selfpg" ] && [ "$target" != "$selfpg" ]; then
      if kill "-$sig" "-$target" 2>/dev/null; then
        return 0
      fi
      return 1
    fi
    return 1
  fi
  local target="${WORKER_SID:-}"
  [ -n "$target" ] || return 1
  local selfpg=""
  selfpg="$(_self_pgid)" || selfpg=""
  if [ "$target" = "$$" ]; then
    return 1
  fi
  if [ -n "$selfpg" ] && [ "$target" = "$selfpg" ]; then
    return 1
  fi
  # Group-kill only. A failed group-kill (kill -SIG -$target) means that
  # process group is already gone. r5 guarantees WORKER_SID is always a
  # session/process-group leader, so a bare-pid fallback here could only ever
  # hit a dead or recycled pid — never the live worker.
  kill "-$sig" "-$target" 2>/dev/null
}

_watchdog_sleep_sample() {
  local tok="$1" tag="$2" secs="$3" sp=""
  if [ "${HETERO_TEST_NO_SETSID:-}" != "1" ] && command -v setsid >/dev/null 2>&1; then
    setsid bash -c 'exec -a "hetero-wall-watchdog-'"$tag"'" sleep "$1"' bash "$secs" &
  else
    bash -c 'exec -a "hetero-wall-watchdog-'"$tag"'" sleep "$1"' bash "$secs" &
  fi
  sp=$!
  echo "$sp" > "${tok}.sleeppid"
  wait "$sp" 2>/dev/null || true
}

# One sample via scripts/lib/idle-watch.js (bytes of the agent log + CPU ticks
# of the worker process tree). Prints "bytes cpu" or nothing when the sampler fails.
_watchdog_progress_sample() {
  local pid="$1" log="$2" line=""
  [ -n "$pid" ] && [ -n "$log" ] || return 1
  line="$(node "$SELF_DIR/lib/idle-watch.js" sample --pid "$pid" --watch "$log" 2>/dev/null)" || return 1
  printf '%s\n' "$line"
}

_watchdog_fire() {
  local tok="$1" kind="$2" elapsed="$3" ago="$4"
  printf '%s %s %s\n' "$kind" "$elapsed" "$ago" > "${tok}.fired"
  if ! _watchdog_signal_worker TERM; then
    rm -f "${tok}.fired"
    return 0
  fi
  local i=0
  while [ "$i" -lt 10 ]; do
    [ -f "${tok}.cancel" ] && return 0
    _watchdog_worker_alive || return 0
    sleep 1
    i=$((i + 1))
  done
  [ -f "${tok}.cancel" ] && return 0
  _watchdog_worker_alive || return 0
  _watchdog_signal_worker KILL || true
}

_arm_worker_watchdog() {
  local soft="$1"
  # Prefix must not match any test-lockgated glob (hetero-*). suite_residue_reap
  # deletes lockless hetero-* names and would remove this token mid-run, so the
  # sleeper exits at "[ -f "$tok" ] || exit 0" and the wall timeout never fires.
  WATCHDOG_TOKEN_FILE="$(mktemp -t dispatch-wdog-tok-XXXXXX)"
  : > "$WATCHDOG_TOKEN_FILE"
  local tok="$WATCHDOG_TOKEN_FILE"
  local tag="${tok##*/}"
  local idle="${WATCHDOG_IDLE_S:-300}"
  local hard="${WATCHDOG_HARD_S:-14400}"
  local sample="${WATCHDOG_SAMPLE_S:-15}"
  local log="${LOG:-}"
  # fleet writes <state dir>/reclaim/<session_id>.json when it takes the task back for lack of progress
  local reclaim_file=""
  declare -F agent_event_reclaim_file >/dev/null 2>&1 && reclaim_file="$(agent_event_reclaim_file 2>/dev/null || true)"
  (
    [ -z "${_ticket_lock_fd:-}" ] || { exec {_ticket_lock_fd}>&-; } 2>/dev/null || true
    trap 'kill "${sp:-}" 2>/dev/null; exit 0' TERM
    sp=""
    start="$(date +%s)"
    last_progress="$start"
    last_extend=0
    last_sig=""
    prev_b=""
    prev_c=""
    while _watchdog_worker_alive; do
      # Sample interval, but never sleep past the next soft/idle/hard deadline.
      # A 1s wall with the 15s default sample must still fire on that wall.
      now="$(date +%s)"
      nap="$sample"
      until_soft=$((start + soft - now))
      until_idle=$((last_progress + idle - now))
      until_hard=$((start + hard - now))
      until="$until_soft"
      [ "$until_idle" -lt "$until" ] && until="$until_idle"
      [ "$until_hard" -lt "$until" ] && until="$until_hard"
      [ "$until" -lt 1 ] && until=1
      [ "$nap" -gt "$until" ] && nap="$until"
      if [ "${HETERO_TEST_NO_SETSID:-}" != "1" ] && command -v setsid >/dev/null 2>&1; then
        setsid bash -c 'exec -a "hetero-wall-watchdog-'"$tag"'" sleep "$1"' bash "$nap" &
      else
        bash -c 'exec -a "hetero-wall-watchdog-'"$tag"'" sleep "$1"' bash "$nap" &
      fi
      sp=$!
      echo "$sp" > "${tok}.sleeppid"
      wait "$sp" 2>/dev/null || true
      sp=""
      if [ -f "${tok}.cancel" ]; then
        exit 0
      fi
      if [ ! -f "$tok" ]; then
        if _watchdog_worker_alive; then
          echo "watchdog token vanished without cancel; enforcing timeout" >&3 2>/dev/null || true
          now="$(date +%s)"
          _watchdog_fire "$tok" idle "$((now - start))" "$((now - last_progress))"
        fi
        exit 0
      fi
      _watchdog_worker_alive || exit 0
      now="$(date +%s)"
      if [ -n "$reclaim_file" ] && [ -f "$reclaim_file" ]; then
        printf 'reclaimed: no_progress\n' >> "$log" 2>/dev/null || true
        _watchdog_fire "$tok" reclaim "$((now - start))" "$((now - last_progress))"
        exit 0
      fi
      sample_line="$(_watchdog_progress_sample "${WORKER_RP:-}" "$log" || true)"
      bytes=""; cpu=""
      if [ -n "$sample_line" ]; then
        bytes="${sample_line#*bytes=}"; bytes="${bytes%% *}"
        cpu="${sample_line#*cpu=}"; cpu="${cpu%% *}"
      fi
      sig=""
      if [[ "$bytes" =~ ^[0-9]+$ ]]; then
        if [[ "$prev_b" =~ ^[0-9]+$ ]] && [ "$bytes" -gt "$prev_b" ]; then
          sig="bytes"
        fi
        prev_b="$bytes"
      fi
      if [[ "$cpu" =~ ^[0-9]+$ ]]; then
        if [[ "$prev_c" =~ ^[0-9]+$ ]] && [ "$cpu" -gt "$prev_c" ]; then
          if [ "$sig" = "bytes" ]; then sig="bytes+cpu"; else sig="cpu"; fi
        fi
        prev_c="$cpu"
      fi
      if [ -n "$sig" ]; then
        last_progress="$now"
        last_sig="$sig"
      fi
      elapsed=$((now - start))
      ago=$((now - last_progress))
      if [ "$elapsed" -ge "$hard" ]; then
        _watchdog_fire "$tok" hard "$elapsed" "$ago"
        exit 0
      fi
      if [ "$ago" -ge "$idle" ]; then
        _watchdog_fire "$tok" idle "$elapsed" "$ago"
        exit 0
      fi
      # --timeout is a wall kill. --idle-timeout (or the local progress default) opts
      # into extending past it while output bytes or process-tree CPU are still moving.
      if [ "$elapsed" -ge "$soft" ]; then
        if { [ "${IDLE_TIMEOUT_SUPPLIED:-0}" -eq 1 ] || [ "${LOCAL_PROGRESS_DEFAULTS:-0}" -eq 1 ]; } && [ -n "$last_sig" ] && [ "$ago" -lt "$idle" ]; then
          if [ $((now - last_extend)) -ge "$idle" ]; then
            printf 'dispatch-hetero: extend: progress seen (%s), past --timeout\n' "$last_sig" >> "$log" 2>/dev/null || true
            prev_b="$(stat -c %s "$log" 2>/dev/null || echo "$prev_b")"
            last_extend="$now"
          fi
        else
          _watchdog_fire "$tok" wall "$elapsed" "$ago"
          exit 0
        fi
      fi
    done
  # fd 3 is the dispatcher's stderr; the subshell's own stdout/stderr stay discarded.
  ) 3>&2 >/dev/null 2>&1 &
  WATCHDOG_PID=$!
}

# True (rc 0) when the agent CLI process has any live descendant (a running tool or test).
# The agent CLI is rp, or rp's sole child when rp is a forking wrapper that stays alive
# above the worker: `setsid --wait`, `sudo` (sudo_private_ns), `env -i` (worker env
# allowlist), or `strace` (grok ownproc boundary). Those wrappers must not count as
# the worker's tools — otherwise commit-quiet never sees an idle grok stub.
# Unknown (unreadable stat) counts as busy: the fail-closed side never ends a worker early.
# Per-pid reads only (01MA4B4HHM): no whole-table `ps -e`; children come from
# /proc/<pid>/task/*/children, one hop per wrapper level.
_worker_has_busy_descendant() {
  local pid="$1" f children found kid rest rc current comm live sole
  case "$pid" in ''|*[!0-9]*) return 0 ;; esac
  rc=0
  current="$(_watchdog_proc_starttime "$pid")" || rc=$?
  case "$rc" in 1) return 1 ;; 2) return 0 ;; esac
  if [ -n "${WORKER_RP_START:-}" ] && [ "$current" != "$WORKER_RP_START" ]; then return 1; fi
  while :; do
    found=0; live=0; sole=""
    for f in /proc/"$pid"/task/*/children; do
      [ -e "$f" ] || continue
      found=1
      [ -r "$f" ] || return 0
      children="$(cat "$f")" || return 0
      for kid in $children; do
        case "$kid" in ''|*[!0-9]*) return 0 ;; esac
        rc=0
        rest="$(_watchdog_proc_stat_rest "$kid")" || rc=$?
        case "$rc" in 1) continue ;; 2) return 0 ;; esac
        [ "${rest%% *}" = Z ] && continue
        live=$((live + 1)); sole="$kid"
      done
    done
    if [ "$found" -eq 0 ]; then
      [ -d "/proc/$pid" ] && return 0
      return 1
    fi
    [ "$live" -eq 0 ] && return 1
    comm="$(cat "/proc/$pid/comm" 2>/dev/null)" || return 0
    if { [ "$comm" = setsid ] || [ "$comm" = sudo ] || [ "$comm" = env ] || [ "$comm" = strace ]; } && [ "$live" -eq 1 ]; then
      pid="$sole"
      continue
    fi
    return 0
  done
}

# Commit-quiescence: while the runner lives, poll cheaply; once HEAD is a strict descendant of base AND the
# worktree is clean AND the agent CLI has had no descendant process AND the log has not
# grown, all continuously for COMMIT_QUIET_SECS (clock starts when all hold), TERM the worker group (KILL after a short grace).
# A running tool or test (a descendant) resets the clock: quiet output alone is not done.
# Sleeps in 0.2s steps so a worker that exits (or is timed out) returns at once.

# Diagnostic-only: the worker's descendant chain (pid:state:comm per hop, ancestor
# chain under rp up to 8 levels), semicolon-joined. Per-pid /proc reads (01MA4B4HHM);
# best-effort — an unreadable hop prints nothing for it. Only _cq_diag calls this.
# Mirrors the old ps-table diagnostic: for each live child of rp, that child's
# ancestor chain up to rp.
_worker_tree_diag() {
  local r="$1" out="" a d kid n rest name up
  for n in /proc/"$r"/task/*/children; do
    [ -r "$n" ] || continue
    for kid in $(cat "$n" 2>/dev/null); do
      [ -d "/proc/$kid" ] || continue
      rest="$(_watchdog_proc_stat_rest "$kid")" || continue
      [ -n "$rest" ] || continue
      name="$(cat "/proc/$kid/comm" 2>/dev/null || true)"
      out="$out$kid:${rest%% *}:$name;"
      a="$kid"
      up=0
      while [ "$up" -lt 8 ] && [ "$a" != "$r" ] && [ "$a" != 1 ] && [ -n "$a" ] && [ -d "/proc/$a" ]; do
        rest="$(_watchdog_proc_stat_rest "$a")" || break
        [ -n "$rest" ] || break
        set -- $rest
        a="${2:-}"
        up=$((up + 1))
      done
    done
  done
  printf '%s' "${out%;}"
}
# Opt-in diagnostics (AUTOPILOT_HETERO_CQ_DIAG=1): one line per supervision tick into "$LOG.cqdiag".
_cq_diag() { [ "${AUTOPILOT_HETERO_CQ_DIAG:-0}" = 1 ] && [ -n "${LOG:-}" ] && printf '%s %s\n' "$SECONDS" "$*" >> "$LOG.cqdiag" 2>/dev/null; return 0; }
_supervise_commit_quiet() {
  local rp="$1" poll="${HETERO_COMMIT_QUIET_POLL:-10}"
  local quiet="$COMMIT_QUIET_SECS" size last_size=-1 since=-1 head n
  [ "$poll" -gt "$quiet" ] && poll="$quiet"
  [ "$poll" -ge 1 ] || poll=1
  while kill -0 "$rp" 2>/dev/null; do
    n=0
    while [ "$n" -lt $((poll * 5)) ] && kill -0 "$rp" 2>/dev/null; do sleep 0.2; n=$((n + 1)); done
    kill -0 "$rp" 2>/dev/null || return 0
    # Every tick re-checks ALL eligibility conditions; any failure restarts the clock, which
    # only runs from the first tick where everything holds (never from earlier quiet).
    size="$(stat -c %s "$LOG" 2>/dev/null || echo 0)"
    if [ "$size" != "$last_size" ]; then _cq_diag "log grew $last_size->$size"; last_size="$size"; since=-1; continue; fi
    if _worker_has_busy_descendant "$rp"; then _cq_diag "busy descendant; tree: $(_worker_tree_diag "$rp")"; since=-1; continue; fi
    wt_gitfile_check || { _cq_diag "wt_gitfile_check failed"; since=-1; continue; }
    head="$(_wt_git rev-parse --verify HEAD 2>/dev/null || true)"
    _cq_diag "head=${head:-none} diff_base=${DIFF_BASE_SHA:-} base=${BASE_SHA:-} rp=$rp sid=$(ps -o sid= -p "$rp" 2>/dev/null | tr -d ' ') pgid=$(ps -o pgid= -p "$rp" 2>/dev/null | tr -d ' ') dirty=$(_wt_git status --porcelain --ignore-submodules=dirty 2>/dev/null | wc -l)"
    if [ -z "$head" ] || [ "$head" = "$DIFF_BASE_SHA" ] \
       || { [ "${SCRATCH:-0}" -ne 1 ] && ! _wt_git merge-base --is-ancestor "$BASE_SHA" "$head" 2>/dev/null; } \
       || [ -n "$(_wt_git status --porcelain --ignore-submodules=dirty 2>/dev/null)" ]; then since=-1; continue; fi
    [ "$since" -ge 0 ] || since=$SECONDS
    [ $((SECONDS - since)) -ge "$quiet" ] || continue
    COMMIT_QUIET_ENDED=1
    _watchdog_signal_worker TERM || true
    local i=0
    while [ "$i" -lt 25 ] && kill -0 "$rp" 2>/dev/null; do sleep 0.2; i=$((i + 1)); done
    if kill -0 "$rp" 2>/dev/null; then _watchdog_signal_worker KILL || true; fi
    return 0
  done
}

_hetero_registry_start() {
  local rp="$1"
  local reg_js="${SELF_DIR:-}/lib/hetero-run-registry.js"
  [ -f "$reg_js" ] || return 0
  local run_id="${WT_RUN_ID:-${RUN_ID:-}}"
  [ -n "$run_id" ] || return 0
  local owner="${AUTOPILOT_OWNER_MEMBER:-${FLEET_MEMBER:-${OWNER_MEMBER:-}}}"
  local engine="${RUNNER:-${MODEL:-}}"
  local res_path="${RESULT_PATH:-${LOG:-}}"
  node "$reg_js" write \
    --run-id "$run_id" \
    --owner-member "$owner" \
    --engine "$engine" \
    --pid "$rp" \
    --status "running" \
    --result-path "$res_path" >/dev/null 2>&1 || true
}

_hetero_registry_end() {
  local rc="${1:-1}"
  local reg_js="${SELF_DIR:-}/lib/hetero-run-registry.js"
  [ -f "$reg_js" ] || return 0
  local run_id="${WT_RUN_ID:-${RUN_ID:-}}"
  [ -n "$run_id" ] || return 0
  local st="failed"
  [ "$rc" -eq 0 ] 2>/dev/null && st="done"
  local res_path="${RESULT_PATH:-${LOG:-}}"
  node "$reg_js" update \
    --run-id "$run_id" \
    --status "$st" \
    --result-path "$res_path" >/dev/null 2>&1 || true
}

# Live PIDs still in this round's containment cgroup or WORKER_SID session.
# Zombies are ignored. Per-pid /proc reads; no whole-table ps.
# Optional $1 is a SECONDS deadline: discovery stops when it is reached.
_runner_tree_live_pids() {
  local pid sid_want cg procs rest state session deadline remain
  deadline="${1:-}"
  if [ -n "$deadline" ] && [ "$SECONDS" -ge "$deadline" ]; then
    return 0
  fi
  if [ -n "${SCOPE_UNIT:-}" ]; then
    remain=""
    if [ -n "$deadline" ]; then
      remain=$((deadline - SECONDS))
      [ "$remain" -gt 0 ] || return 0
      cg="$(timeout "$remain" systemctl --user show "$SCOPE_UNIT" -p ControlGroup --value 2>/dev/null || true)"
    else
      cg="$(systemctl --user show "$SCOPE_UNIT" -p ControlGroup --value 2>/dev/null || true)"
    fi
    procs="/sys/fs/cgroup${cg}/cgroup.procs"
    if [ -n "$cg" ] && [ -r "$procs" ]; then
      while read -r pid; do
        if [ -n "$deadline" ] && [ "$SECONDS" -ge "$deadline" ]; then
          return 0
        fi
        case "$pid" in ''|*[!0-9]*) continue ;; esac
        rest="$(_watchdog_proc_stat_rest "$pid" 2>/dev/null || true)"
        [ -n "$rest" ] || continue
        [ "${rest%% *}" = Z ] && continue
        printf '%s\n' "$pid"
      done < "$procs"
      return 0
    fi
  fi
  sid_want="${WORKER_SID:-}"
  case "$sid_want" in ''|*[!0-9]*) return 0 ;; esac
  for pid in /proc/[0-9]*; do
    if [ -n "$deadline" ] && [ "$SECONDS" -ge "$deadline" ]; then
      return 0
    fi
    pid="${pid#/proc/}"
    [ "$pid" = "$$" ] && continue
    rest="$(_watchdog_proc_stat_rest "$pid" 2>/dev/null || true)"
    [ -n "$rest" ] || continue
    state="${rest%% *}"
    [ "$state" = Z ] && continue
    # stat rest: state ppid pgrp session ...
    set -- $rest
    session="${4:-}"
    [ "$session" = "$sid_want" ] && printf '%s\n' "$pid"
  done
}

# Block until that tree is empty or 30s elapse. pidfd wait (python3) or tail --pid;
# never a sleep-poll loop. Cap reached: return so git status / the dirty path still run.
_wait_runner_tree_empty() {
  local cap=30 deadline remain pids pid waited
  deadline=$((SECONDS + cap))
  while :; do
    remain=$((deadline - SECONDS))
    [ "$remain" -gt 0 ] || return 0
    pids="$(_runner_tree_live_pids "$deadline" | tr '\n' ' ')"
    pids="${pids%% }"
    [ -n "$pids" ] || return 0
    remain=$((deadline - SECONDS))
    [ "$remain" -gt 0 ] || return 0
    waited=0
    if command -v python3 >/dev/null 2>&1 && python3 -c 'import os; assert hasattr(os, "pidfd_open")' >/dev/null 2>&1; then
      if timeout "$remain" python3 - "$remain" $pids <<'PY'
import os, select, sys
remain = float(sys.argv[1])
fds = []
for tok in sys.argv[2:]:
    try:
        fds.append(os.pidfd_open(int(tok)))
    except (ProcessLookupError, PermissionError, ValueError, OSError):
        pass
if not fds:
    sys.exit(2)
poller = select.poll()
for fd in fds:
    poller.register(fd, select.POLLIN)
poller.poll(max(1, int(remain * 1000)))
for fd in fds:
    try:
        os.close(fd)
    except OSError:
        pass
PY
      then
        waited=1
      fi
    fi
    if [ "$waited" -eq 0 ]; then
      remain=$((deadline - SECONDS))
      [ "$remain" -gt 0 ] || return 0
      pid="${pids%% *}"
      timeout "$remain" tail --pid="$pid" -f /dev/null >/dev/null 2>&1 || true
    fi
  done
}

_wait_worker_with_watchdog() {
  local rp="$1"
  local secs=""
  WORKER_RP="$rp"
  # psfix round 3: the fork sites record (pid, starttime) immediately after the
  # fork. Record here too for any caller that did not (a missing record fails
  # closed: alive / no signal, never a wrong-group kill).
  if [ -z "${WORKER_RP_START:-}" ]; then
    WORKER_RP_START="$(_watchdog_proc_starttime "$rp" 2>/dev/null || true)"
  fi
  _hetero_registry_start "$rp"
  # the detached child does not inherit the emitter functions: load them (state comes through declare -p)
  declare -F agent_event_progress_watch_start >/dev/null 2>&1 || { . "${SELF_DIR:-}/lib/agent-event-emit.sh"; } 2>/dev/null || true
  # fleet console runner count: one start here, one end after the worker (lib/hetero-child-event.sh)
  # shellcheck source=lib/hetero-child-event.sh
  { . "${SELF_DIR:-}/lib/hetero-child-event.sh" && hce_start "$(current_runner_name)" "$BRANCH"; } 2>/dev/null || true
  # lease progress: a new commit or a `progress:test` line becomes a fleet stage event (lib/agent-event-emit.sh)
  declare -F agent_event_progress_watch_start >/dev/null 2>&1 && { agent_event_progress_watch_start "${WT:-}" "${LOG:-}" || true; }
  if [ "${WATCHDOG_DISARMED:-0}" -ne 1 ]; then
    if [ -z "${WATCHDOG_IDLE_S:-}" ]; then
      _hetero_resolve_watch_limits || true
    fi
    secs="${WATCHDOG_SOFT_S:-}"
    if [ -n "$secs" ] && [ -n "${WATCHDOG_IDLE_S:-}" ]; then
      _arm_worker_watchdog "$secs"
    fi
  fi
  COMMIT_QUIET_ENDED=0
  if [[ "${COMMIT_QUIET_SECS:-0}" =~ ^[0-9]+$ ]] && [ "${COMMIT_QUIET_SECS:-0}" -gt 0 ] \
     && [ -n "${WT:-}" ] && [ -n "${BASE_SHA:-}" ] && [ -n "${LOG:-}" ]; then
    _supervise_commit_quiet "$rp"
  fi
  wait "$rp"
  AGENT_EXIT=$?
  [ "$COMMIT_QUIET_ENDED" -eq 1 ] && AGENT_EXIT=0
  if [ -n "${WATCHDOG_TOKEN_FILE:-}" ] && [ -f "${WATCHDOG_TOKEN_FILE}.fired" ]; then
    # Fired means TERM was sent and the watchdog is inside its grace window.
    # Do not cancel it: the grace loop exits on the cancel marker and would
    # skip KILL, leaving a group member that ignores TERM alive until a later reap.
    WORKER_TIMED_OUT=1
    WORKER_TIMEOUT_KIND=""
    KILLED_ELAPSED_S=""
    KILLED_LAST_PROGRESS_S=""
    read -r WORKER_TIMEOUT_KIND KILLED_ELAPSED_S KILLED_LAST_PROGRESS_S < "${WATCHDOG_TOKEN_FILE}.fired" || true
    [ "${WORKER_TIMEOUT_KIND:-}" = "reclaim" ] && AGENT_EXIT=124
    if [ -n "${WATCHDOG_PID:-}" ]; then
      wait "${WATCHDOG_PID}" 2>/dev/null || true
    fi
    rm -f "${WATCHDOG_TOKEN_FILE}" "${WATCHDOG_TOKEN_FILE}.fired" "${WATCHDOG_TOKEN_FILE}.sleeppid" "${WATCHDOG_TOKEN_FILE}.cancel" 2>/dev/null || true
    WATCHDOG_PID=""
    WATCHDOG_TOKEN_FILE=""
  else
    _cancel_worker_watchdog
  fi
}

# After no-setsid fallback launch: job control must actually isolate the worker
# pgid, else the watchdog cannot signal without hitting the dispatcher group.
_verify_no_setsid_watchdog_or_disarm() {
  local selfpg=""
  local monitor_ok=1
  # test-only: HETERO_TEST_NO_JOBCONTROL=1 forces the job-control check to fail.
  if [ "${HETERO_TEST_NO_JOBCONTROL:-}" = "1" ]; then
    monitor_ok=0
  else
    case "$-" in
      *m*) ;;
      *) monitor_ok=0 ;;
    esac
  fi
  selfpg="$(_self_pgid)" || selfpg=""
  if [ "$monitor_ok" -eq 0 ] || [ -z "${WORKER_SID:-}" ] \
     || [ "$WORKER_SID" = "$selfpg" ] || [ "$WORKER_SID" = "$$" ]; then
    WATCHDOG_DISARMED=1
    echo "dispatch-hetero: wall timeout could not be enforced on this host" >&2 || true
  fi
}

# GROK_BOUNDARY_SCOPE=ownproc is the attribution switch. allcheckout (the sed negative control)
# leaves the prefix empty, so every fingerprint delta stays main_checkout_mutated.
grok_boundary_arm() {
  GROK_BOUNDARY_SCOPE=ownproc
  GROK_BOUNDARY_LOG=""
  GROK_BOUNDARY_PREFIX=()
  [ "${IS_GROK:-0}" -eq 1 ] || return 0
  [ "$GROK_BOUNDARY_SCOPE" = ownproc ] || return 0
  command -v strace >/dev/null 2>&1 || return 0
  # strace -f of a whole worker round can run to gigabytes: big-scratch disk, removed by cleanup() on exit.
  local _gb_root; _gb_root="$(node "$SELF_DIR/lib/big-tmp.js" 2>/dev/null)" || _gb_root=""
  [ -n "$_gb_root" ] && [ -d "$_gb_root" ] || _gb_root="${TMPDIR:-/tmp}"
  GROK_BOUNDARY_LOG="$(mktemp "$_gb_root/dispatch-hetero-grok-boundary-XXXXXX")" || { GROK_BOUNDARY_LOG=""; return 0; }
  # -s 4096: the default 32-byte string cap truncates checkout paths, and a truncated
  # write is then invisible. chdir/fchdir/clone/vfork/fork feed the per-pid cwd.
  # link and openat2 are mutation routes (linkat, symlinkat, renameat2, truncate already are).
  GROK_BOUNDARY_PREFIX=(strace -f -q -s 4096 -o "$GROK_BOUNDARY_LOG" -e trace=chdir,fchdir,clone,clone3,fork,vfork,open,openat,openat2,creat,unlink,unlinkat,rename,renameat,renameat2,mkdir,mkdirat,rmdir,truncate,symlink,symlinkat,link,linkat --)
}

# --- Child-process environment allowlist (chain protection A) ---------------------------------
# Every heterogeneous implementer worker spawned by run_worker runs under `env -i` so ambient
# secrets (unrelated AUTOPILOT_ENDPOINT_*_TOKEN, CLAUDE_CODE_MESSAGING_TOKEN, SECRET_*, cloud
# keys, etc.) never leak into the worker process. Only the variables listed here — plus the
# rail-constructed session/git-boundary assignments added in worker_env_build — reach the child.
# TMUX / TMUX_PANE / TMUX_TMPDIR are never in any allowlist (and are unset near the top of
# this script), so a worker never looks like it runs inside a tmux session.
#
# Base allowlist (forwarded from caller env only when set and non-empty, for every runner):
#   PATH                    — executable lookup for the runner binary and worker tools
#   HOME                    — home directory (overridden to scratch/sandbox HOME when isolated)
#   LANG, LC_ALL, LC_CTYPE, LC_MESSAGES — locale / UTF-8 encoding
#   TMPDIR                  — temp directory (overridden to sandbox TMPDIR when isolated)
#   TZ, TERM                — non-secret timezone and terminal capability hints
#   AUTOPILOT_EVIDENCE_NOTES — rail-owned path where the worker writes ## Tests / ## Risk notes
#   GIT_AUTHOR_NAME, GIT_AUTHOR_EMAIL, GIT_COMMITTER_NAME, GIT_COMMITTER_EMAIL
#                           — git commit identity when supplied via env (e.g. agy commits)
#   GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM, GIT_CEILING_DIRECTORIES
#                           — git config / discovery isolation controls
WORKER_ENV_ALLOWLIST_BASE=(
  PATH
  HOME
  LANG
  LC_ALL
  LC_CTYPE
  LC_MESSAGES
  TMPDIR
  TZ
  TERM
  AUTOPILOT_EVIDENCE_NOTES
  GIT_AUTHOR_NAME
  GIT_AUTHOR_EMAIL
  GIT_COMMITTER_NAME
  GIT_COMMITTER_EMAIL
  GIT_CONFIG_GLOBAL
  GIT_CONFIG_NOSYSTEM
  GIT_CEILING_DIRECTORIES
)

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
WORKER_ENV_ALLOWLIST_CCSHIM=(
  CCSHIM_STUB_ARGV_FILE
  CCSHIM_STUB_ENV_FILE
  CCSHIM_STUB_ENVELOPE
  CCSHIM_SCOPE_ENV_FILE
  NO_TOKEN_EXPECT_FILE
)
WORKER_ENV_ALLOWLIST_CNATIVE_LEGACY=(
  CLAUDE_CODE_OAUTH_TOKEN
  AUTOPILOT_TOKEN_SEAT
  AUTOPILOT_SESSION_MODE_DIR
)
WORKER_ENV_ALLOWLIST_CNATIVE_ACCOUNT=(
  CLAUDE_CODE_OAUTH_TOKEN
  AUTOPILOT_TOKEN_SEAT
  AUTOPILOT_SESSION_MODE_DIR
  AUTOPILOT_ACCOUNTS_DIR
  AUTOPILOT_LIVE_DIR
  AUTOPILOT_STATE_DIR
  AUTOPILOT_CONFIG
  AUTOPILOT_CONFIG_FILE
  AUTOPILOT_ACCOUNT_MODE
  AUTOPILOT_QUOTA_PROBE_DEMAND
  AUTOPILOT_CODEFORGE_COLLECT
  XDG_RUNTIME_DIR
  XDG_STATE_HOME
  XDG_CONFIG_HOME
  SSH_AUTH_SOCK
  SSH_AGENT_PID
)
WORKER_ENV_ALLOWLIST_CODEX=(
  OPENAI_API_KEY
  OPENAI_BASE_URL
  CODEX_API_KEY
)
WORKER_ENV_ALLOWLIST_GROK=(
  XAI_API_KEY
  GROK_API_KEY
  XAI_BASE_URL
  GROK_BASE_URL
  GROK_FIXTURE_HELPER
)
WORKER_ENV_ALLOWLIST_AGY=(
  GEMINI_API_KEY
  GOOGLE_API_KEY
  AGY_FIXTURE_HELPER
  AUTOPILOT_AGY_STDIN_MAX_BYTES
  AUTOPILOT_AGY_FILE_MAX_BYTES
  AUTOPILOT_AGY_FILE_FALLBACK
  AUTOPILOT_AGY_INPUT_TOKEN_CEILING
)
WORKER_ENV_ALLOWLIST_QODER=(
  QODER_API_KEY
  QODER_BASE_URL
  QODER_PERSONAL_ACCESS_TOKEN
)
WORKER_ENV_ALLOWLIST_OPENCODE=(
  OPENCODE_API_KEY
)
WORKER_ENV_ALLOWLIST_KIMI_CLI=(
  KIMI_MODEL_THINKING_EFFORT
  KIMI_API_KEY
  KIMI_BASE_URL
  MOONSHOT_API_KEY
)
WORKER_ENV_ALLOWLIST_BROKER=(
  AUTOPILOT_BROKER_PATHS_FILE
  XDG_CONFIG_HOME
  AUTOPILOT_CURSOR_BROKER_SOCK
  AUTOPILOT_CURSOR_WORK_ROOT
  AUTOPILOT_KIMI_BROKER_SOCK
  AUTOPILOT_KIMI_BROKER_WORK_ROOT
  AUTOPILOT_KIMI_BROKER_MODEL_PATTERN
)
WORKER_ENV_ALLOWLIST_PI=(
  PI_RPC_PROVIDER
  PI_RPC_EVENT_LOG
  PI_RPC_STALL_PROBE_SECS
  PI_RPC_MAX_SECS
  PI_RPC_DIRECTIVE_POLL_SECS
  PI_MODELS_JSON
  PI_CODING_AGENT_DIR
)
WORKER_ENV_CNATIVE_ACCOUNT=0

worker_env_build() {
  WORKER_ENV_ARGS=()
  local -a names=("${WORKER_ENV_ALLOWLIST_BASE[@]}")
  if [ "${IS_CCSHIM:-0}" -eq 1 ]; then
    names+=(${WORKER_ENV_ALLOWLIST_CCSHIM[@]+"${WORKER_ENV_ALLOWLIST_CCSHIM[@]}"})
    if [ -n "${GATE_RULES_FILE:-}" ]; then
      names+=(AUTOPILOT_LIVE_DIR)
      [ -n "${AUTOPILOT_LIVE_DIR:-}" ] || names+=(XDG_RUNTIME_DIR)
    fi
  elif [ "${IS_CNATIVE:-0}" -eq 1 ]; then
    if [ "${WORKER_ENV_CNATIVE_ACCOUNT:-0}" -eq 1 ]; then
      names+=(${WORKER_ENV_ALLOWLIST_CNATIVE_ACCOUNT[@]+"${WORKER_ENV_ALLOWLIST_CNATIVE_ACCOUNT[@]}"})
    else
      names+=(${WORKER_ENV_ALLOWLIST_CNATIVE_LEGACY[@]+"${WORKER_ENV_ALLOWLIST_CNATIVE_LEGACY[@]}"})
      if [ -n "${GATE_RULES_FILE:-}" ]; then
        names+=(AUTOPILOT_LIVE_DIR)
        [ -n "${AUTOPILOT_LIVE_DIR:-}" ] || names+=(XDG_RUNTIME_DIR)
      fi
    fi
  elif [ "${IS_CODEX:-0}" -eq 1 ]; then
    names+=(${WORKER_ENV_ALLOWLIST_CODEX[@]+"${WORKER_ENV_ALLOWLIST_CODEX[@]}"})
  elif [ "${IS_GROK:-0}" -eq 1 ]; then
    names+=(${WORKER_ENV_ALLOWLIST_GROK[@]+"${WORKER_ENV_ALLOWLIST_GROK[@]}"})
  elif [ "${IS_QODER:-0}" -eq 1 ]; then
    names+=(${WORKER_ENV_ALLOWLIST_QODER[@]+"${WORKER_ENV_ALLOWLIST_QODER[@]}"})
  elif [ "${IS_OPENCODE:-0}" -eq 1 ]; then
    names+=(${WORKER_ENV_ALLOWLIST_OPENCODE[@]+"${WORKER_ENV_ALLOWLIST_OPENCODE[@]}"})
  elif [ "${IS_KIMI:-0}" -eq 1 ] && [ "${BIN_FLAG_KIMI:-0}" -eq 1 ]; then
    names+=(${WORKER_ENV_ALLOWLIST_KIMI_CLI[@]+"${WORKER_ENV_ALLOWLIST_KIMI_CLI[@]}"})
  elif [ "${IS_CURSOR:-0}" -eq 1 ] || [ "${IS_KIMI:-0}" -eq 1 ]; then
    names+=(${WORKER_ENV_ALLOWLIST_BROKER[@]+"${WORKER_ENV_ALLOWLIST_BROKER[@]}"})
  elif [ "${IS_PI:-0}" -eq 1 ]; then
    names+=(${WORKER_ENV_ALLOWLIST_PI[@]+"${WORKER_ENV_ALLOWLIST_PI[@]}"})
    case "${PI_RPC_PROVIDER:-minimax}" in
      minimax*)        names+=(MINIMAX_API_KEY AUTOPILOT_MINIMAX_BASE_URL) ;;
      anthropic*)      names+=(ANTHROPIC_API_KEY ANTHROPIC_BASE_URL) ;;
      openai*)         names+=(OPENAI_API_KEY OPENAI_BASE_URL) ;;
      google*|gemini*) names+=(GEMINI_API_KEY GOOGLE_API_KEY) ;;
      xai*|grok*)      names+=(XAI_API_KEY GROK_API_KEY) ;;
    esac
  else
    names+=(${WORKER_ENV_ALLOWLIST_AGY[@]+"${WORKER_ENV_ALLOWLIST_AGY[@]}"})
  fi

  local _var _val _kv
  for _var in "${names[@]}"; do
    # Belt: the tmux session vars never reach the child — they are unset near the top of
    # this script and absent from every allowlist, but a worker must never look like it
    # runs inside tmux, so a stray entry is dropped here too.
    case "$_var" in TMUX|TMUX_PANE|TMUX_TMPDIR) continue ;; esac
    _val="${!_var-}"
    if [ -n "$_val" ]; then
      WORKER_ENV_ARGS+=("${_var}=${_val}")
    fi
  done

  # Rail-constructed child session and git push/fetch boundary vars (never inherited blindly).
  if [ -n "${CHILD_SESSION_PARENT:-}" ]; then
    WORKER_ENV_ARGS+=("AUTOPILOT_PARENT_SESSION_ID=${CHILD_SESSION_PARENT}")
  fi
  for _kv in ${CHILD_SESSION_CLAUDE_ENV[@]+"${CHILD_SESSION_CLAUDE_ENV[@]}"}; do
    [ -n "$_kv" ] && WORKER_ENV_ARGS+=("$_kv")
  done
  for _kv in ${HANDS_GIT_ENV[@]+"${HANDS_GIT_ENV[@]}"}; do
    [ -n "$_kv" ] && WORKER_ENV_ARGS+=("$_kv")
  done
}

run_worker() { # "$@" = argv of the worker; redirects to LOG; sets AGENT_EXIT + CONTAINMENT
  note_first_gateway_request
  # Every branch below launches the worker through `env -i "${WORKER_ENV_ARGS[@]}"`: only the
  # centralized allowlist (plus rail-constructed session/git-boundary vars) reaches the child.
  # AUTOPILOT_SESSION_ID / CLAUDE_SESSION_ID are never allowlisted, so a child cannot write its
  # marker over the parent's. (This rail itself still reads them earlier; only the spawn is isolated.)
  # 3b rule 3: the child env (parent id = this rail's own write target, allowlisted vars) is resolved at spawn time,
  # so the detached child (a re-exec of this function) computes the same thing from its inherited env.
  if declare -F child_session_env_setup >/dev/null 2>&1; then child_session_env_setup "$SELF_DIR"; else CHILD_SESSION_UNSET=(-u AUTOPILOT_SESSION_ID -u AUTOPILOT_CHILD_SESSION_ID); CHILD_SESSION_PARENT=""; fi
  # 3d: only the cc-shim / claude-native child gets the C the rail minted for it; every other runner omits C.
  CHILD_SESSION_CLAUDE_ENV=(); if ( [ "${IS_CCSHIM:-0}" -eq 1 ] || [ "${IS_CNATIVE:-0}" -eq 1 ] ) && [ -n "${CHILD_SESSION_ID:-}" ]; then CHILD_SESSION_CLAUDE_ENV=("AUTOPILOT_CHILD_SESSION_ID=$CHILD_SESSION_ID"); fi
  worker_env_build
  # --sandbox bwrap: the whole worker argv runs inside the sandbox. The cc-shim arm builds
  # SANDBOX_ARGV itself; a cloud fallback re-exec builds it here, before the worker starts.
  if [ "${SANDBOX:-off}" = "bwrap" ]; then
    if [ "${#SANDBOX_ARGV[@]}" -eq 0 ]; then
      sandbox_setup || { echo "sandbox: could not set up the bwrap scratch dir; worker not started" >"$LOG"; AGENT_EXIT=1; return 0; }
    fi
    if [ "${#SANDBOX_ARGV[@]}" -eq 0 ]; then echo "sandbox: no bwrap argv; worker not started" >"$LOG"; AGENT_EXIT=1; return 0; fi
    set -- "${SANDBOX_ARGV[@]}" "$@"
  elif [ "${NONCLAUDE_HOME_DENY_ACTIVE:-0}" -eq 1 ] && [ "${#NONCLAUDE_HOME_DENY_PREFIX[@]}" -gt 0 ]; then
    set -- "${NONCLAUDE_HOME_DENY_PREFIX[@]}" "$@"
  fi
  # Mount isolation (01M7E4JC): outermost wrapper of the worker argv, so every branch below
  # (scope, setsid, plain) starts the worker inside the private mount namespace.
  if [ "${#WORKER_MOUNT_PREFIX[@]}" -gt 0 ]; then set -- "${WORKER_MOUNT_PREFIX[@]}" "$@"; fi
  # Grok boundary: trace only this worker. A later fingerprint delta counts when the log shows
  # this process wrote the main checkout outside its worktree (see grok_boundary_foreign_ignored).
  if [ "${IS_GROK:-0}" -eq 1 ]; then
    grok_boundary_arm
    if [ "${#GROK_BOUNDARY_PREFIX[@]}" -gt 0 ]; then set -- "${GROK_BOUNDARY_PREFIX[@]}" "$@"; fi
  fi
  WORKER_TIMED_OUT=0
  : >"$LOG"
  if [ -n "${ENGINE_PREFLIGHT_LOG_LINE:-}" ]; then printf '%s\n' "$ENGINE_PREFLIGHT_LOG_LINE" >> "$LOG"; fi
  WATCHDOG_PID=""
  WATCHDOG_TOKEN_FILE=""
  WATCHDOG_DISARMED=0
  WORKER_FALLBACK_PGID=""
  WORKER_RP=""
  WORKER_RP_START=""
  # test-only: HETERO_TEST_NO_SETSID=1 pretends setsid is missing for run_worker
  # branch selection and HAVE_SETSID (watchdog sleeper checks the same env).
  if [ "${HETERO_TEST_NO_SETSID:-}" = "1" ]; then
    HAVE_SETSID=0
  fi
  local rp=""
  if [ "${IN_DETACHED_CHILD:-0}" -eq 1 ]; then
    # Detached child is already a setsid session; still put the worker in its own
    # group so the watchdog never signals the dispatcher session.
    CONTAINMENT="setsid"
    if [ "${HETERO_TEST_NO_SETSID:-}" != "1" ] && command -v setsid >/dev/null 2>&1; then
      setsid env -i ${WORKER_ENV_ARGS[@]+"${WORKER_ENV_ARGS[@]}"} "$@" >>"$LOG" 2>&1 &
      rp=$!
      WORKER_SID="$rp"
      # psfix round 3: record the forked leader's starttime IMMEDIATELY.
      WORKER_RP="$rp"
      WORKER_RP_START="$(_watchdog_proc_starttime "$rp" 2>/dev/null || true)"
    else
      _job_control_on
      env -i ${WORKER_ENV_ARGS[@]+"${WORKER_ENV_ARGS[@]}"} "$@" >>"$LOG" 2>&1 </dev/null &
      rp=$!
      WORKER_SID="$(ps -o pgid= -p "$rp" 2>/dev/null | tr -d ' ' || true)"
      [ -z "$WORKER_SID" ] && WORKER_SID="$rp"
      WORKER_RP="$rp"
      WORKER_RP_START="$(_watchdog_proc_starttime "$rp" 2>/dev/null || true)"
      _verify_no_setsid_watchdog_or_disarm
      _job_control_off
    fi
    _wait_worker_with_watchdog "$rp"
  elif [ "$HAVE_CGROUP" -eq 1 ]; then
    SCOPE_UNIT="hetero-${BRANCH//\//-}-$$.scope"
    CONTAINMENT="cgroup"
    # Isolate the systemd-run job so its pgid can be a safe fallback if
    # systemctl --user kill fails (must not share the dispatcher group).
    _job_control_on
    systemd-run --user --scope --quiet --expand-environment=no --unit="$SCOPE_UNIT" -- env -i ${WORKER_ENV_ARGS[@]+"${WORKER_ENV_ARGS[@]}"} "$@" >>"$LOG" 2>&1 </dev/null &
    rp=$!
    WORKER_RP="$rp"
    WORKER_RP_START="$(_watchdog_proc_starttime "$rp" 2>/dev/null || true)"
    local selfpg="" pg=""
    selfpg="$(_self_pgid)" || selfpg=""
    pg="$(ps -o pgid= -p "$rp" 2>/dev/null | tr -d '[:space:]' || true)"
    if [ -n "$pg" ] && [ "$pg" != "$$" ] && [ -n "$selfpg" ] && [ "$pg" != "$selfpg" ]; then
      WORKER_FALLBACK_PGID="$pg"
    fi
    _job_control_off
    _wait_worker_with_watchdog "$rp"
  elif [ "$HAVE_SETSID" -eq 1 ]; then
    CONTAINMENT="setsid"
    setsid --wait env -i ${WORKER_ENV_ARGS[@]+"${WORKER_ENV_ARGS[@]}"} "$@" >>"$LOG" 2>&1 &
    rp=$!
    WORKER_SID="$(_setsid_wait_worker_sid "$rp")"
    [ -z "$WORKER_SID" ] && WORKER_SID="$rp"
    # psfix round 3: the recorded leader is the pid WE forked (the setsid
    # wrapper); its starttime is recorded now, before the wrapper can exit.
    WORKER_RP="$rp"
    WORKER_RP_START="$(_watchdog_proc_starttime "$rp" 2>/dev/null || true)"
    _wait_worker_with_watchdog "$rp"
  else
    CONTAINMENT="plain"
    if [ "${HETERO_TEST_NO_SETSID:-}" != "1" ] && command -v setsid >/dev/null 2>&1; then
      setsid env -i ${WORKER_ENV_ARGS[@]+"${WORKER_ENV_ARGS[@]}"} "$@" >>"$LOG" 2>&1 &
      rp=$!
      WORKER_SID="$rp"
      WORKER_RP="$rp"
      WORKER_RP_START="$(_watchdog_proc_starttime "$rp" 2>/dev/null || true)"
    else
      _job_control_on
      env -i ${WORKER_ENV_ARGS[@]+"${WORKER_ENV_ARGS[@]}"} "$@" >>"$LOG" 2>&1 </dev/null &
      rp=$!
      WORKER_SID="$(ps -o pgid= -p "$rp" 2>/dev/null | tr -d ' ' || true)"
      [ -z "$WORKER_SID" ] && WORKER_SID="$rp"
      WORKER_RP="$rp"
      WORKER_RP_START="$(_watchdog_proc_starttime "$rp" 2>/dev/null || true)"
      _verify_no_setsid_watchdog_or_disarm
      _job_control_off
    fi
    _wait_worker_with_watchdog "$rp"
  fi
  # Dirty / wrapper-commit must not race descendant cleanup (fleet 01MA6R0SP4):
  # wait until the containment cgroup or worker session is empty, then reap leftovers.
  _wait_runner_tree_empty
  reap_container   # reap on the NORMAL exit path too (catch escaped survivors), set CONTAINED
  _hetero_registry_end "${AGENT_EXIT:-1}"
  declare -F agent_event_progress_watch_stop >/dev/null 2>&1 && agent_event_progress_watch_stop
  declare -F hce_end >/dev/null 2>&1 && hce_end "${AGENT_EXIT:-1}"
}

# --- the agent runner (its stdout/stderr go to LOG, never our stdout) ---
# Extracted verbatim into a function so BOTH the inline path and the detached child dispatch
# the SAME engine invocation with ZERO behavioral difference.
run_agent() {
EVIDENCE_NOTES_PATH=""
if [ "${SANDBOX:-off}" = "bwrap" ] && [ -z "${SANDBOX_TMP:-}" ]; then
  sandbox_setup || { echo "sandbox: could not set up the bwrap scratch dir; worker not started" > "$LOG"; sandbox_teardown; AGENT_EXIT=1; return 0; }
fi
# Non-bwrap explicit cc-shim seat: same per-dispatch scratch dir, so this rail's own mktemp -t calls
# and the worker's TMPDIR (env allowlist, set-and-non-empty only) never land on an inherited
# empty/read-only TMPDIR or /tmp. Scope: the gate branch 1 above (unlisted local endpoint) and the
# cloud fallbacks that keep SANDBOX off. NOT here: --runner local (always bwrap; the bwrap arm's
# --setenv TMPDIR supplies the worker dir) and plain cc-shim with no endpoint (ambient env is a
# deliberate contract — the env-allowlist suite pins pass-through).
if [ "${SANDBOX:-off}" != "bwrap" ] && [ "${IS_CCSHIM:-0}" -eq 1 ] && [ -z "${SANDBOX_TMP_LOCAL:-}" ] && [ -n "${ENDPOINT:-}" ]; then
  local_scratch_tmpdir_setup || { echo "sandbox: could not set up the local scratch dir; worker not started" > "$LOG"; AGENT_EXIT=1; return 0; }
fi
if [ -n "${WT:-}" ] && [ -d "$WT" ]; then
  EVIDENCE_NOTES_PATH="$(_wt_git rev-parse --git-path evidence-notes.md 2>/dev/null || true)"
  if [ -n "$EVIDENCE_NOTES_PATH" ] && [ "${EVIDENCE_NOTES_PATH#/}" = "$EVIDENCE_NOTES_PATH" ]; then
    EVIDENCE_NOTES_PATH="$WT/$EVIDENCE_NOTES_PATH"
  fi
fi
if [ "${SANDBOX:-off}" = "bwrap" ] && [ -n "${SANDBOX_TMP:-}" ]; then
  EVIDENCE_NOTES_PATH="$SANDBOX_TMP/evidence-notes.md"
fi
if [ -n "${EVIDENCE_NOTES_PATH:-}" ] && [ -r "${PROMPT_FILE:-}" ]; then
  _ep_prompt_tmp="$(mktemp -t dispatch-hetero-ep-prompt-XXXXXX)"
  cat "$PROMPT_FILE" > "$_ep_prompt_tmp"
  printf '\nEvidence notes: write %s (not committed) with: Never create notes or evidence files inside the worktree.\n## Tests\n<rc> <command>\n## Risk\nlow|medium|high\n<one-line reason>\nIf you make no commit, add a line \`NO_OP: already_equivalent\` when the base already does what the task asks, or \`NO_OP: refused <one-line reason>\` when you decline.\nIf that path is not writable, put these lines at the end of your final message instead; an unwritable notes path is never a reason to refuse or to answer NO_OP.\n' "$EVIDENCE_NOTES_PATH" >> "$_ep_prompt_tmp"
  PROMPT_FILE="$_ep_prompt_tmp"
fi
if [ "$IS_CODEX" -eq 1 ]; then
  EFFORT_SENT="$EFFORT"
  prepare_managed_codex_home
  nonclaude_home_deny_cleanup
  NONCLAUDE_HOME_DENY_TMPDIR="$(mktemp -d "${WT}.autopilot-nonclaude-deny-tmp-XXXXXX")" \
    || die_precondition "failed to create codex temporary directory outside worktree"
  if declare -F nonclaude_home_deny_build_prefix >/dev/null 2>&1; then
    nonclaude_home_deny_build_prefix --writable "$WT" --codex-home "$MANAGED_CODEX_HOME" \
      || die_precondition "${NONCLAUDE_HOME_DENY_ERR:-failed to prepare isolated codex sandbox}"
  fi
  # Under the home-deny bwrap prefix `/` is read-only except the worktree, the managed CODEX_HOME and the private
  # TMPDIR, so a notes path in the runs dir is unwritable for the worker (EROFS). Hand it a notes file in the
  # private TMPDIR and copy a non-empty result back to the original path once the worker (and any retry) is done.
  _codex_notes_orig="${AUTOPILOT_EVIDENCE_NOTES:-}"
  _codex_notes_priv=""
  if [ -n "$_codex_notes_orig" ] && [ "${NONCLAUDE_HOME_DENY_ACTIVE:-0}" -eq 1 ] && [ -n "${NONCLAUDE_HOME_DENY_TMPDIR:-}" ] && [ -d "$NONCLAUDE_HOME_DENY_TMPDIR" ]; then
    _codex_notes_priv="$NONCLAUDE_HOME_DENY_TMPDIR/evidence-notes.md"
    # Seed with any existing notes so an append-style worker write does not lose them.
    if [ -s "$_codex_notes_orig" ]; then cp -- "$_codex_notes_orig" "$_codex_notes_priv" || _codex_notes_priv=""; fi
  fi
  if [ -n "$_codex_notes_priv" ]; then
    export AUTOPILOT_EVIDENCE_NOTES="$_codex_notes_priv"
  fi
  # Codex reads PROMPT_FILE on stdin, with no harness banner added here.
  # $8/$9 are the sandbox policy pair: `--sandbox read-only` for a read-only readback (CODEX_RO_SANDBOX_ARG,
  # set from the CLI's own `exec --help`), otherwise `--dangerously-bypass-approvals-and-sandbox` plus one
  # empty word (CODEX_RO_SANDBOX_ARG's default). The pair is
  # carried as two positionals so a read-only dispatch can never keep the bypass flag; ${9+"$9"} is
  # required because ${8+"$8"} alone expands to exactly one word and drops the value.
  seal_runner_prompt_bytes "$PROMPT_FILE"
  run_worker bash -c 'cd "$1" && exec env -u TMUX -u TMUX_PANE -u TMUX_TMPDIR -u CODEX_THREAD_ID CODEX_HOME="$6" TMPDIR="$7" TMP="$7" TEMP="$7" \
      "$5" exec --ignore-user-config --model "$2" \
      ${8+"$8"} ${9+"$9"} \
      --dangerously-bypass-hook-trust \
      -c shell_environment_policy.inherit=all \
      -c "model_reasoning_effort=\"$3\"" \
      --disable fast_mode --disable ultrafast_mode < "$4"' _ "$WT" "$MODEL" "$EFFORT" "$PROMPT_FILE" "$CODEX_BIN" "$MANAGED_CODEX_HOME" "$NONCLAUDE_HOME_DENY_TMPDIR" "${CODEX_RO_SANDBOX_ARG[@]+"${CODEX_RO_SANDBOX_ARG[@]}"}"
  if [ "${AGENT_EXIT:-0}" -ne 0 ] && [ "${MODEL_SUBSTITUTED_TRIED:-0}" -eq 0 ] && [ -r "${LOG:-}" ]; then
    _codex_err_cls="$(node "$SELF_DIR/engine-capability-state.js" classify-error --file "$LOG" 2>/dev/null || true)"
    if [ "$_codex_err_cls" = "model_unsupported" ]; then
      _codex_sub="$(node "$SELF_DIR/lib/codex-models-cache.js" substitute "$MODEL" "${CODEX_HOME:-${HOME:-}/.codex}/models_cache.json" 2>/dev/null || true)"
      if [ -n "$_codex_sub" ]; then
        MODEL_SUBSTITUTED_TRIED=1
        MODEL_SUBSTITUTED_JSON="$(node -e 'process.stdout.write(JSON.stringify({from:process.argv[1],to:process.argv[2]}))' "$MODEL" "$_codex_sub" 2>/dev/null || true)"
        printf 'dispatch-hetero: codex model %s unsupported; retrying once with same-tier substitute %s\n' "$MODEL" "$_codex_sub" >&2
        MODEL="$_codex_sub"
        run_worker bash -c 'cd "$1" && exec env -u TMUX -u TMUX_PANE -u TMUX_TMPDIR -u CODEX_THREAD_ID CODEX_HOME="$6" TMPDIR="$7" TMP="$7" TEMP="$7" \
            "$5" exec --ignore-user-config --model "$2" \
            ${8+"$8"} ${9+"$9"} \
            --dangerously-bypass-hook-trust \
            -c shell_environment_policy.inherit=all \
            -c "model_reasoning_effort=\"$3\"" \
            --disable fast_mode --disable ultrafast_mode < "$4"' _ "$WT" "$MODEL" "$EFFORT" "$PROMPT_FILE" "$CODEX_BIN" "$MANAGED_CODEX_HOME" "$NONCLAUDE_HOME_DENY_TMPDIR" "${CODEX_RO_SANDBOX_ARG[@]+"${CODEX_RO_SANDBOX_ARG[@]}"}"
      fi
    fi
  fi
  codex_notes_copyback || AGENT_EXIT=1
  cleanup_managed_codex_home
  declare -F nonclaude_home_deny_cleanup >/dev/null 2>&1 && nonclaude_home_deny_cleanup
elif [ "$IS_CCSHIM" -eq 1 ] || [ "$IS_CNATIVE" -eq 1 ]; then
  EFFORT_SENT="${CLAUDE_EFFORT_ARG:-default}"
  # claude-native shares this arm (same claude -p invocation, edit-only directive, envelope parse); it
  # differs only in auth: a seeded CLAUDE_CONFIG_DIR (ONLY .credentials.json) and no shim endpoint.
  # cc-shim: the Claude Code CLI (`claude -p`) driving an arbitrary Anthropic-compatible
  # endpoint via ANTHROPIC_BASE_URL/ANTHROPIC_AUTH_TOKEN from the env. The MODEL (e.g.
  # MiniMax-M3, GLM-*) is what writes the code — for an IMPLEMENTER the model matters, not
  # the driver. Spike-verified 2026-06-29: claude -p via MiniMax-M3 edited files in cwd
  # (clean tool_use, no reasoning leak), reading the prompt from STDIN (dodges ARG_MAX).
  # EDIT-ONLY + wrapper-commit (same rail as agy/grok). `cd $WT` so claude works in the
  # worktree; ANTHROPIC_API_KEY is unset so the shim token is the sole auth.
  CCSHIM_EDIT_ONLY="=== HARNESS DIRECTIVE (overrides any conflicting instruction in the task) ===
Make ONLY the file edits the task requires, in the current working directory. Do NOT
git commit, git push, or open a PR — the harness commits your edits and a separate review
verifies them. Ignore any instruction in the task below to commit, push, or open a PR.

Before finishing, write \$AUTOPILOT_EVIDENCE_NOTES with sections \`## Tests\` (lines \`<rc> <command>\`) and \`## Risk\` (first line low|medium|high, then one sentence). Never create notes or evidence files inside the worktree. If you make no commit, add a line \`NO_OP: already_equivalent\` when the base already does what the task asks, or \`NO_OP: refused <one-line reason>\` when you decline.
===

"
  CCSHIM_PROMPT_FILE="$(mktemp -t dispatch-hetero-ccshim-prompt-XXXXXX)"
  printf '%s' "${CCSHIM_EDIT_ONLY}$(cat "$PROMPT_FILE")" > "$CCSHIM_PROMPT_FILE"
  seal_runner_prompt_bytes "$CCSHIM_PROMPT_FILE"
  # Harness-owned envelope: claude's JSON stdout never shares the worker log.
  # The result string (or the raw bytes if it does not parse) is appended to
  # LOG so classify-error and other log consumers still see the old plain text.
  if [ "${SANDBOX:-off}" = "bwrap" ]; then
    # The inner shell opens the envelope for writing, so it must live in the one writable scratch dir.
    SANDBOX_FAIL=0
    [ -n "${SANDBOX_TMP:-}" ] || sandbox_setup || { echo "sandbox: could not set up the bwrap scratch dir; worker not started" > "$LOG"; sandbox_teardown; AGENT_EXIT=1; SANDBOX_FAIL=1; }
    CCSHIM_ENVELOPE="$(TMPDIR="${SANDBOX_TMP:-${TMPDIR:-/tmp}}" mktemp -t dispatch-hetero-ccshim-envelope-XXXXXX)"
  else
    CCSHIM_ENVELOPE="$(mktemp -t dispatch-hetero-ccshim-envelope-XXXXXX)"
  fi
  # --gate-rules (BL-0306 P2): arm the per-turn gate for this one hand, before it starts. The id was minted
  # fresh above; arm runs gate-verify --check first and writes nothing for a bad list, in which case the
  # worker is not started. GATE_ARGV stays empty without the flag, so the claude argv is unchanged.
  GATE_ARGV=()
  GATE_RUN_OK=1
  [ "${SANDBOX_FAIL:-0}" -eq 1 ] && GATE_RUN_OK=0   # fail closed: no sandbox, no worker
  if [ -n "${GATE_RULES_FILE:-}" ]; then
    _gate_ttl="$(normalize_timeout_seconds "${TIMEOUT:-}" 2>/dev/null || true)"
    GATE_SETTINGS_FILE="$(mktemp -t dispatch-hetero-gate-settings-XXXXXX)"
    if [[ "$_gate_ttl" =~ ^[0-9]+$ ]] \
       && node "$SELF_DIR/per-turn-gate-arm.js" arm --session "${CHILD_SESSION_ID:-}" --repo "$WT" --rules "$GATE_RULES_FILE" \
            --ttl-seconds "$((_gate_ttl + 60))" >>"$LOG" 2>&1 \
       && GATE_ARMED_SESSION="$CHILD_SESSION_ID" \
       && node "$SELF_DIR/per-turn-gate-arm.js" settings --out "$GATE_SETTINGS_FILE" >>"$LOG" 2>&1; then
      GATE_ARGV=("$GATE_SETTINGS_FILE")
    else
      echo "gate-rules: could not arm the per-turn gate; worker not started" >>"$LOG"
      AGENT_EXIT=1
      GATE_RUN_OK=0
    fi
  fi
  if [ "$GATE_RUN_OK" -eq 0 ]; then
    :
  elif [ "$IS_CNATIVE" -eq 1 ] && { _CN_STATE="$(cnative_account_state)"; [ "$_CN_STATE" != legacy ]; }; then
    # G37 W3: registry present. claude-account.js reads the token itself and builds the child env; the
    # token never touches this shell, argv or LOG. A registry that went bad since preflight (invalid, or
    # an env-check output nobody recognises) is not spawned. The push/fetch block (HANDS_GIT_ENV) is not on
    # the account allowlist, so it rides in the inner argv through env(1). --settings (gate-rules) is kept.
    if [ "$_CN_STATE" = active ]; then
      _ts_msg="$(token_seat_guard)" || die_precondition "$_ts_msg"
      CNATIVE_ARGV=(env ${HANDS_GIT_ENV[@]+"${HANDS_GIT_ENV[@]}"} claude -p ${CHILD_SESSION_ID:+--session-id "$CHILD_SESSION_ID"} --model "$MODEL"
        --strict-mcp-config --dangerously-skip-permissions ${CLAUDE_EFFORT_ARG:+--effort "$CLAUDE_EFFORT_ARG"}
        ${GATE_ARGV[@]+--settings "${GATE_ARGV[0]}"} --output-format json
        ${ROLE_KIT_ARGV[@]+"${ROLE_KIT_ARGV[@]}"})
      WORKER_ENV_CNATIVE_ACCOUNT=1
      run_worker env HOME="${SCRATCH_HOME:-$HOME}" CLAUDE_CONFIG_DIR="${SCRATCH_CONFIG_DIR:-${CLAUDE_CONFIG_DIR:-$HOME/.claude}}" node "$SELF_DIR/claude-account.js" run --pin-default --purpose hetero-impl --cwd "${WORKER_CWD:-$WT}" \
        --stdin "$CCSHIM_PROMPT_FILE" --stdout "$CCSHIM_ENVELOPE" -- "${CNATIVE_ARGV[@]}"
      WORKER_ENV_CNATIVE_ACCOUNT=0
    else
      echo "claude-native: account registry not usable; worker not started" > "$LOG"
      AGENT_EXIT=1
    fi
  elif [ "$IS_CNATIVE" -eq 1 ]; then
    # Fresh 0700 dir with only a 0600 .credentials.json; removed right after the worker (success AND
    # failure), and by cleanup/abort_dispatch if the dispatcher dies first. A seeding failure never spawns.
    # With a kit the gate-settings slot ($8) is always passed (empty when there is no gate), then the kit argv ($9...).
    _CN_TAIL=()
    if [ "${ROLE_KIT_ACTIVE:-0}" -eq 1 ]; then _CN_TAIL=("${GATE_ARGV[0]-}" "${ROLE_KIT_ARGV[@]}"); else _CN_TAIL=(${GATE_ARGV[@]+"${GATE_ARGV[0]}"}); fi
    _ts_msg="$(token_seat_guard)" || die_precondition "$_ts_msg"
    if [ -n "${SCRATCH_CONFIG_DIR:-}" ]; then
      CNATIVE_CONFIG_DIR="$SCRATCH_CONFIG_DIR"
    else
      # --json-source prints {dir, source} on one line; the source class rides into the result JSON
      # (credential_source). A result line that is not that shape falls back to the bare-dir contract.
      if _cn_seed_json="$(node "$SELF_DIR/lib/seed-claude-config.js" --parent "${TMPDIR:-/tmp}" --json-source)"; then
        CNATIVE_CONFIG_DIR="$(printf '%s' "$_cn_seed_json" | node -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>{try{const o=JSON.parse(s);if(o&&typeof o.dir==="string"&&o.dir)process.stdout.write(o.dir)}catch{}})' 2>/dev/null || true)"
        CNATIVE_CRED_SOURCE="$(printf '%s' "$_cn_seed_json" | node -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>{try{const o=JSON.parse(s);if(o&&["env","helper","none"].includes(o.source))process.stdout.write(o.source)}catch{}})' 2>/dev/null || true)"
      fi
      if [ -z "${CNATIVE_CONFIG_DIR:-}" ]; then
        CNATIVE_CONFIG_DIR="$(node "$SELF_DIR/lib/seed-claude-config.js" --parent "${TMPDIR:-/tmp}")" || CNATIVE_CONFIG_DIR=""
      fi
    fi
    if [ -n "${CNATIVE_CONFIG_DIR:-}" ]; then
      # Scrub every alternate provider / credential selector so the seeded .credentials.json is the SOLE auth.
      # Names verified by strings(1) on the installed claude 2.1.309 binary (none invented). Cleared: provider
      # switches (BEDROCK/VERTEX/FOUNDRY/MANTLE/ANTHROPIC_AWS/ANTHROPIC_GOOGLE_CLOUD/GATEWAY), alternate keys and
      # tokens (ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN, ANTHROPIC_FOUNDRY_API_KEY,
      # ANTHROPIC_FOUNDRY_AUTH_TOKEN, AWS_BEARER_TOKEN_BEDROCK), every endpoint override (ANTHROPIC_BASE_URL and the
      # BEDROCK/BEDROCK_MANTLE/VERTEX/FOUNDRY base URLs, ANTHROPIC_FOUNDRY_RESOURCE) and ANTHROPIC_CUSTOM_HEADERS (can
      # inject auth). NOT cleared: CLAUDE_CODE_OAUTH_TOKEN (PM 01M7975S: a seat token must reach the child;
      # the seeded dir is still the only config dir), CLAUDE_CODE_SKIP_*_AUTH (only meaningful once a provider is selected) and
      # region/project tuning vars (inert without a selector).
      # HOME is the env of this bash, not a positional slot. An empty gate tail used to
      # slide "${SCRATCH_HOME:-$HOME}" into $8, so claude was launched with --settings "$HOME".
      run_worker env HOME="${SCRATCH_HOME:-$HOME}" bash -c 'cd "$1" && for v in CLAUDE_CODE_USE_BEDROCK CLAUDE_CODE_USE_VERTEX CLAUDE_CODE_USE_FOUNDRY CLAUDE_CODE_USE_MANTLE CLAUDE_CODE_USE_ANTHROPIC_AWS CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD CLAUDE_CODE_USE_GATEWAY ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN ANTHROPIC_FOUNDRY_API_KEY ANTHROPIC_FOUNDRY_AUTH_TOKEN AWS_BEARER_TOKEN_BEDROCK ANTHROPIC_BASE_URL ANTHROPIC_BEDROCK_BASE_URL ANTHROPIC_BEDROCK_MANTLE_BASE_URL ANTHROPIC_VERTEX_BASE_URL ANTHROPIC_FOUNDRY_BASE_URL ANTHROPIC_FOUNDRY_RESOURCE ANTHROPIC_CUSTOM_HEADERS; do unset "$v"; done && exec env HOME="$HOME" CLAUDE_CONFIG_DIR="$7" claude -p ${4:+--session-id "$4"} --model "$2" \
          --strict-mcp-config --dangerously-skip-permissions ${5:+--effort "$5"} ${8:+--settings "$8"} --output-format json "${@:9}" < "$3" >"$6"' \
          _ "${WORKER_CWD:-$WT}" "$MODEL" "$CCSHIM_PROMPT_FILE" "${CHILD_SESSION_ID:-}" "$CLAUDE_EFFORT_ARG" "$CCSHIM_ENVELOPE" "$CNATIVE_CONFIG_DIR" ${_CN_TAIL[@]+"${_CN_TAIL[@]}"}
    else
      CNATIVE_CONFIG_DIR=""
      echo "claude-native: could not seed config dir; worker not started" > "$LOG"
      AGENT_EXIT=1
    fi
    reap_cnative_config_dir
  else
    # Same tokenless-local-endpoint exemption as the cc-shim preflight above (child env file carries the base_url).
    if ! { [ "${CCSHIM_TOKENLESS:-0}" -eq 1 ] && [ -n "${ENDPOINT:-}" ] && [ -n "${ANTHROPIC_BASE_URL:-}" ]; }; then _ts_msg="$(token_seat_guard)" || die_precondition "$_ts_msg"; fi
    # S2 gateway join (2026-11-14): cc-shim carries X-Fleet-Task only when --endpoint is in the
    # fleet-gateway allowlist and AUTOPILOT_UPSTREAM_TASK_ID is a ULID. lib/fleet-task-header.js owns
    # both checks (never inline them: an unvalidated value in ANTHROPIC_CUSTOM_HEADERS could
    # inject headers). A non-local child drops an inherited ANTHROPIC_CUSTOM_HEADERS:
    # env -u clears it and the validated fleet line is the only value set back.
    # A local child keeps the caller's headers and appends x-lane after them.
    # The claude-native branches above keep scrubbing headers and never set them
    # (first-party API, not the gateway).
    FLEET_TASK_HEADER="$(node "$SELF_DIR/lib/fleet-task-header.js" --rail dispatch-hetero ${ENDPOINT:+--endpoint "$ENDPOINT"})"
    # Local seats identify the lane to the fleet gateway. Caller headers stay,
    # then the fleet line, then x-lane on its own line. The lane value is not printed.
    if [ "${LOCAL_RUNNER:-0}" -eq 1 ]; then
      _local_lane="$LOCAL_LANE"
      _local_prior="${ANTHROPIC_CUSTOM_HEADERS-}"
      while [ -n "$_local_prior" ]; do
        case "$_local_prior" in
          *$'\n'|*$'\r') _local_prior="${_local_prior%?}" ;;
          *) break ;;
        esac
      done
      if [ -n "$FLEET_TASK_HEADER" ]; then
        if [ -n "$_local_prior" ]; then
          _local_prior="${_local_prior}"$'\n'"${FLEET_TASK_HEADER}"
        else
          _local_prior="$FLEET_TASK_HEADER"
        fi
      fi
      if [ -n "$_local_prior" ]; then
        FLEET_TASK_HEADER="${_local_prior}"$'\n'"x-lane: ${_local_lane}"
      else
        FLEET_TASK_HEADER="x-lane: ${_local_lane}"
      fi
      unset _local_prior
    fi
    # --disallowedTools TaskCreate,TaskUpdate,TaskGet,TaskList: the CLI intermittently injects a
    # "task tools haven't been used recently" reminder into the conversation; on an Anthropic-compatible
    # endpoint with prefix caching it lands mid-prompt (~11.5K tokens) and breaks the cached prefix.
    # Measured 2026-11-14 on qwen_local: prefix divergences 3 -> 0, cache_read 76.6% -> 95.5% with these
    # four tools disallowed (runs hetero-1794626978 vs hetero-1794630645). A brief-driven hand does not
    # use the Task tools, so the cc-shim hand is never given them. (claude-native branches: unchanged.)
    # "$8" (always passed, possibly empty) is the validated X-Fleet-Task line: with a gate settings
    # file $7 holds it, so the settings slot is pinned with "${GATE_ARGV[0]-}" like the claude-native arm.
    # "$9" is the 0600 endpoint env file (mode set below). The token is not an argument.
    # sudo --preserve-env / -E is not used for these two variables: sudo env_reset drops them,
    # and the command after the privilege drop reads the file, deletes it, then execs claude.
    _ccshim_env_parent="${TMPDIR:-/tmp}"
    if [ "${SANDBOX:-off}" = "bwrap" ] && [ -n "${SANDBOX_TMP:-}" ]; then
      _ccshim_env_parent="$SANDBOX_TMP"
    fi
    CCSHIM_ENV_DIR="$(umask 077; mktemp -d "$_ccshim_env_parent/dispatch-hetero-ccshim-env-XXXXXX")" \
      || die_precondition "cc-shim 拒絕啟動：無法建立端點環境檔目錄"
    CCSHIM_ENV_FILE="$CCSHIM_ENV_DIR/endpoint.env"
    ( umask 077
      # A listed gateway host gets the fixed placeholder. The personal token is not written.
      # CCSHIM_TOKENLESS=1 (registry no_token endpoint, 01MA8JJ0F257SGTV9FGK9PT0Z8): the bearer
      # was unset above, so the env file gets the placeholder too — an unset %q is an empty
      # expansion, and the write subshell would fail under set -u.
      if [ "${LOCAL_LANE_GATEWAY:-0}" -eq 1 ]; then
        printf 'ANTHROPIC_BASE_URL=%q\nANTHROPIC_AUTH_TOKEN=%q\n' \
          "$ANTHROPIC_BASE_URL" "lane" > "$CCSHIM_ENV_FILE"
      elif [ "${CCSHIM_TOKENLESS:-0}" -eq 1 ]; then
        printf 'ANTHROPIC_BASE_URL=%q\nANTHROPIC_AUTH_TOKEN=%q\n' \
          "$ANTHROPIC_BASE_URL" "local-no-auth" > "$CCSHIM_ENV_FILE"
      else
        printf 'ANTHROPIC_BASE_URL=%q\nANTHROPIC_AUTH_TOKEN=%q\n' \
          "$ANTHROPIC_BASE_URL" "$ANTHROPIC_AUTH_TOKEN" > "$CCSHIM_ENV_FILE"
      fi
    ) || die_precondition "cc-shim 拒絕啟動：無法寫入端點環境檔"
    chmod 600 "$CCSHIM_ENV_FILE" || die_precondition "cc-shim 拒絕啟動：無法保護端點環境檔"
    _ccshim_config="${SCRATCH_CONFIG_DIR:-${SANDBOX_TMP:+$SANDBOX_TMP/claude-config}}"
    if [ -z "$_ccshim_config" ]; then
      CCSHIM_CONFIG_TMP="$(mktemp -d "${TMPDIR:-/tmp}/dispatch-hetero-ccshim-config-XXXXXX")" \
        || die_precondition "cc-shim could not isolate Claude config"
      _ccshim_config="$CCSHIM_CONFIG_TMP"
    fi
    # cc-shim only (this else is not claude-native). Pass --autocompact when the
    # endpoint record (or AUTOPILOT_LOCAL_AUTOCOMPACT_TOKENS) yields an integer
    # >= 100000. A too-small or non-integer result is logged and omitted.
    CCSHIM_AUTOCOMPACT=""
    if [ -n "${ENDPOINT:-}" ] || [ -n "${AUTOPILOT_LOCAL_AUTOCOMPACT_TOKENS:-}" ]; then
      _ac_err="$(mktemp -t dispatch-hetero-autocompact-XXXXXX)"
      CCSHIM_AUTOCOMPACT="$(node "$SELF_DIR/lib/local-autocompact.js" "${ENDPOINT:-}" 2>"$_ac_err" || true)"
      if ! [[ "$CCSHIM_AUTOCOMPACT" =~ ^[0-9]+$ ]]; then
        CCSHIM_AUTOCOMPACT=""
        _ac_reason="$(head -n 1 "$_ac_err" 2>/dev/null || true)"
        if [ -n "$_ac_reason" ]; then
          echo "autocompact: skipped (${_ac_reason})" >>"$LOG"
        fi
      fi
      rm -f "$_ac_err"
      unset _ac_err _ac_reason
    fi
    run_worker bash -c 'cd "$1" || exit 1
        _ccshim_env_file="$9"
        # ccshim-env-load
        if [ -f "$_ccshim_env_file" ]; then
          _ccshim_mode="$(stat -c %a "$_ccshim_env_file" 2>/dev/null || true)"
          [ "$_ccshim_mode" = "600" ] || { printf "%s\n" "cc-shim 拒絕啟動：端點環境檔權限不是 0600" >&2; rm -f -- "$_ccshim_env_file"; exit 2; }
          set -a
          . "$_ccshim_env_file"
          set +a
          if [ "${13}" = 1 ]; then
            set +x
            # Detached workers serialize this shell body. Construct the value only here.
            printf -v ANTHROPIC_AUTH_TOKEN "%s-%s" local no-auth
            export ANTHROPIC_AUTH_TOKEN
          fi
          rm -f -- "$_ccshim_env_file"
          rmdir "${_ccshim_env_file%/*}" 2>/dev/null || true
        fi
        _ccshim_env_probe="${ANTHROPIC_BASE_URL:+1}"
        [ -n "${ANTHROPIC_AUTH_TOKEN:-}" ] && [ "$_ccshim_env_probe" = "1" ] || { printf "%s\n" "cc-shim 拒絕啟動：mount 隔離前綴不會保留環境變數，端點環境變數（ANTHROPIC_BASE_URL / ANTHROPIC_AUTH_TOKEN）將被清空" >&2; exit 2; }
        # ccshim-env-load-end
        exec env -u TMUX -u TMUX_PANE -u TMUX_TMPDIR -u ANTHROPIC_API_KEY -u CLAUDE_CODE_OAUTH_TOKEN -u CLAUDE_CODE_OAUTH_REFRESH_TOKEN -u CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR -u ANTHROPIC_CUSTOM_HEADERS HOME="${11:-$HOME}" CLAUDE_CONFIG_DIR="${12}" ${8:+ANTHROPIC_CUSTOM_HEADERS="$8"} ${10:+ENABLE_TOOL_SEARCH=false} claude -p ${4:+--session-id "$4"} --model "$2" \
        --strict-mcp-config --dangerously-skip-permissions --disallowedTools TaskCreate,TaskUpdate,TaskGet,TaskList \
        ${5:+--effort "$5"} ${7:+--settings "$7"} ${14:+--autocompact "${14}"} --output-format json < "$3" >"$6"' \
        _ "${WORKER_CWD:-$WT}" "$MODEL" "$CCSHIM_PROMPT_FILE" "${CHILD_SESSION_ID:-}" "$CLAUDE_EFFORT_ARG" "$CCSHIM_ENVELOPE" "${GATE_ARGV[0]-}" "$FLEET_TASK_HEADER" "$CCSHIM_ENV_FILE" "$([ "${LOCAL_RUNNER:-0}" -eq 1 ] && printf 1)" "${SCRATCH_HOME:-$HOME}" "$_ccshim_config" "$CCSHIM_TOKENLESS" "$CCSHIM_AUTOCOMPACT"
    # Read the disposable transcript before _reap_ccshim_env_dir deletes CCSHIM_CONFIG_TMP.
    # bwrap uses $SANDBOX_TMP/claude-config, already folded into _ccshim_config above.
    _prt_raw="$(node "$SELF_DIR/lib/per-request-tokens.js" --config-dir "$_ccshim_config" --session "${CHILD_SESSION_ID:-}" 2>/dev/null || true)"
    PER_REQUEST_TOKENS_JSON="$(printf '%s' "$_prt_raw" | node -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>{try{const j=JSON.parse(s);process.stdout.write(Array.isArray(j)?JSON.stringify(j):"null")}catch{process.stdout.write("null")}})' || printf 'null')"
    _reap_ccshim_env_dir
  fi
  # The worker is done (success, failure or timeout): the gate file and the settings file go now.
  if [ -n "${GATE_ARMED_SESSION:-}" ]; then
    node "$SELF_DIR/per-turn-gate-arm.js" disarm --session "$GATE_ARMED_SESSION" >/dev/null 2>&1 || true
    GATE_ARMED_SESSION=""
  fi
  [ -n "${GATE_SETTINGS_FILE:-}" ] && rm -f "$GATE_SETTINGS_FILE"
  GATE_SETTINGS_FILE=""
  if [ "${SANDBOX:-off}" = "bwrap" ] && [ -n "${SANDBOX_TMP:-}" ]; then
    # The envelope was written inside the per-dispatch scratch dir; the usage/classify readers want it
    # outside, so move it out before the scratch dir goes.
    if [ -f "$CCSHIM_ENVELOPE" ]; then
      _sbx_env_out="$(mktemp -t dispatch-hetero-ccshim-envelope-XXXXXX)"
      mv -f "$CCSHIM_ENVELOPE" "$_sbx_env_out" && CCSHIM_ENVELOPE="$_sbx_env_out"
    fi
  fi
  if [ -f "$CCSHIM_ENVELOPE" ]; then
    # One JSON object → result text (is_error with an empty result uses the
    # error message). Anything else, including a second JSON document, is the
    # raw stdout. A non-zero exit with no result text also keeps the raw bytes.
    node - "$CCSHIM_ENVELOPE" "$LOG" <<'NODE'
const fs = require('fs');
const envPath = process.argv[2];
const logPath = process.argv[3];
let raw;
try { raw = fs.readFileSync(envPath); } catch { process.exit(0); }
function withNl(s) {
  return Buffer.from(s.endsWith('\n') ? s : s + '\n');
}
function errorText(obj) {
  const cands = [];
  if (typeof obj.error === 'string') cands.push(obj.error);
  if (typeof obj.message === 'string') cands.push(obj.message);
  if (typeof obj.error_message === 'string') cands.push(obj.error_message);
  if (Array.isArray(obj.errors)) {
    for (const e of obj.errors) if (typeof e === 'string') cands.push(e);
  }
  for (const c of cands) if (c.trim() !== '') return c;
  return '';
}
let out = raw;
try {
  const obj = JSON.parse(raw.toString('utf8'));
  if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
    const result = typeof obj.result === 'string' ? obj.result : null;
    const resultHasText = result !== null && result.trim() !== '';
    if (resultHasText) {
      out = withNl(result);
    } else if (obj.is_error === true) {
      const msg = errorText(obj);
      if (msg) out = withNl(msg);
      else out = raw;
    } else if (result !== null) {
      out = withNl(result);
    }
  }
} catch { out = raw; }
fs.appendFileSync(logPath, out);
NODE
  fi
  rm -f "$CCSHIM_PROMPT_FILE"
  if [ "${SANDBOX:-off}" = "bwrap" ]; then
    sandbox_count_denied   # after the result text is in LOG
    sandbox_teardown
  fi
  # Non-bwrap local scratch dir: NOT reaped here. The scope check (compute_artifacts) and the
  # usage/classify readers below still read _ep_prompt_tmp and $CCSHIM_ENVELOPE from inside it;
  # the EXIT trap (inline) / the detached child's late reap remove it after the run is done.
elif [ "$IS_GROK" -eq 1 ]; then
  # grok (xAI Grok Build CLI; models grok-4.5 (ex-grok-build) / grok-composer-2.5-fast). Unlike agy,
  # grok `-p` HONORS --cwd (verified Spike 2026-06-29: grok-composer-2.5-fast and
  # grok-build both created files inside --cwd, exit 0) — so NO absolute-path anchor
  # is needed. We still run grok EDIT-ONLY + wrapper-commit (same robust rail as agy):
  # the verdict is read from git artifacts, never from grok committing on its own.
  # Flags are all Spike-verified present: --prompt-file, --cwd, --model, --always-approve
  # (headless tool auto-approve), --no-alt-screen (clean capture under a pipe),
  # --output-format json. (Do NOT add unverified flags like --no-auto-update.)
  # --reasoning-effort: probe-verified 2026-07-25 (grok 0.2.111, grok-4.5). grok validates
  # the value against a 3-item enum and HARD-FAILS otherwise, so EFFORT must be clamped —
  # passing autopilot's default xhigh verbatim errors out. See lib/grok-effort.sh.
  GROK_EDIT_ONLY="=== HARNESS DIRECTIVE (overrides any conflicting instruction in the task) ===
Make ONLY the file edits the task requires, in the current working directory. Do NOT
git commit, git push, or open a PR — the harness commits your edits and a separate review
verifies them. Ignore any instruction in the task below to commit, push, or open a PR.

Before finishing, write \$AUTOPILOT_EVIDENCE_NOTES with sections \`## Tests\` (lines \`<rc> <command>\`) and \`## Risk\` (first line low|medium|high, then one sentence). Never create notes or evidence files inside the worktree. If you make no commit, add a line \`NO_OP: already_equivalent\` when the base already does what the task asks, or \`NO_OP: refused <one-line reason>\` when you decline.
===

"
  # Feed via --prompt-file (NOT -p "$(cat …)"): a large task prompt as a single argv arg
  # can hit ARG_MAX before grok runs. The combined file MUST be an absolute path — grok
  # resolves --prompt-file relative to --cwd (Spike-verified 2026-06-29). mktemp is absolute.
  GROK_PROMPT_FILE="$(mktemp -t dispatch-hetero-grok-prompt-XXXXXX)"
  printf '%s' "${GROK_EDIT_ONLY}$(cat "$PROMPT_FILE")" > "$GROK_PROMPT_FILE"
  seal_runner_prompt_bytes "$GROK_PROMPT_FILE"
  # effort enum is per-MODEL (grok-4.5 rejects xhigh; 4.6+ accept) ⇒ clamp against THIS model's live enum.
  GROK_EFFORT="$(grok_effort_clamp "$EFFORT" "$MODEL" "$GROK_BIN")"
  EFFORT_SENT="$GROK_EFFORT"
  grok_effort_note "$EFFORT" "dispatch-hetero" "$MODEL" "$GROK_BIN" "$GROK_EFFORT"
  if [ -n "$RESUME_SESSION_ID" ]; then
    PROVIDER_SESSION_ID="$RESUME_SESSION_ID"
    PROVIDER_SESSION_REUSED=1
    run_worker bash -c 'cd "$1" && exec "$2" --resume "$6" --prompt-file "$3" --cwd "$1" --model "$4" \
        --reasoning-effort "$5" --always-approve --no-alt-screen --output-format json' \
        _ "$WT" "$GROK_BIN" "$GROK_PROMPT_FILE" "$MODEL" "$GROK_EFFORT" "$RESUME_SESSION_ID"
  else
    PROVIDER_SESSION_ID="$(node -e 'process.stdout.write(require("crypto").randomUUID())')"
    run_worker bash -c 'cd "$1" && exec "$2" --session-id "$6" --prompt-file "$3" --cwd "$1" --model "$4" \
        --reasoning-effort "$5" --always-approve --no-alt-screen --output-format json' \
        _ "$WT" "$GROK_BIN" "$GROK_PROMPT_FILE" "$MODEL" "$GROK_EFFORT" "$PROVIDER_SESSION_ID"
  fi
  rm -f "$GROK_PROMPT_FILE"
elif [ "$IS_QODER" -eq 1 ]; then
  EFFORT_SENT="$EFFORT"
  # Qoder CLI CN (qoderclicn 1.1.89). EDIT-ONLY + wrapper-commit, same rail as grok.
  # Prompt on stdin. --config-dir only when --qoder-config-dir was given.
  # Do not call runner_bin_fallback: an omitted --qoder-bin stays the bare name qoderclicn.
  QODER_EDIT_ONLY="=== HARNESS DIRECTIVE (overrides any conflicting instruction in the task) ===
Make ONLY the file edits the task requires, in the current working directory. Do NOT
git commit, git push, or open a PR — the harness commits your edits and a separate review
verifies them. Ignore any instruction in the task below to commit, push, or open a PR.

Before finishing, write \$AUTOPILOT_EVIDENCE_NOTES with sections \`## Tests\` (lines \`<rc> <command>\`) and \`## Risk\` (first line low|medium|high, then one sentence). Never create notes or evidence files inside the worktree. If you make no commit, add a line \`NO_OP: already_equivalent\` when the base already does what the task asks, or \`NO_OP: refused <one-line reason>\` when you decline.
===

"
  QODER_PROMPT_FILE="$(mktemp -t dispatch-hetero-qoder-prompt-XXXXXX)"
  printf '%s' "${QODER_EDIT_ONLY}$(cat "$PROMPT_FILE")" > "$QODER_PROMPT_FILE"
  seal_runner_prompt_bytes "$QODER_PROMPT_FILE"
  QODER_CFG_ARGS=()
  [ -n "${QODER_CONFIG_DIR:-}" ] && QODER_CFG_ARGS+=(--config-dir "$QODER_CONFIG_DIR")
  run_worker bash -c 'cd "$1" && exec "$2" -p --model "$4" -w "$1" \
      --reasoning-effort "$5" --dangerously-skip-permissions --no-session-persistence \
      "${@:6}" < "$3"' \
      _ "$WT" "$QODER_BIN" "$QODER_PROMPT_FILE" "$MODEL" "$EFFORT" \
      ${QODER_CFG_ARGS[@]+"${QODER_CFG_ARGS[@]}"}
  rm -f "$QODER_PROMPT_FILE"
elif [ "$IS_OPENCODE" -eq 1 ]; then
  # opencode (OpenCode CLI, `opencode run` headless). Spike-verified 2026-09-03 (opencode
  # 1.18.25, docs/plans/2026-09-03-opencode-implementer-rail.md § Stage-0):
  #   --dir anchors edits at the real worktree (no agy-style absolute-path anchor needed);
  #   the prompt is read from STDIN when no positional message is given (no ARG_MAX wall);
  #   --pure runs without the operator's external plugins (hermetic exam surface; v1 only —
  #   opencode 2.x removed --dir/--pure/--variant, see lib/opencode-containment.js);
  #   --format json streams events (step_finish carries token usage — parsing is a follow-up,
  #   log_format stays plain and usage null); edit-only: it never commits → wrapper-commit
  #   rail, same as grok. --model is a provider/model id verbatim.
  #   EFFORT → `--variant` (v2.35.14). Probe-verified 2026-09-03 on opencode-go/muse-spark-1.3-
  #   contributor (3 samples per tier, same no-tool prompt, reasoning tokens from step_finish):
  #   minimal ≈53 < low ≈103 < medium ≈171 ≈ high ≈174 < xhigh ≈201; the provider default and an
  #   UNKNOWN variant both land ≈150 (≈medium) — opencode does not validate the value, it falls
  #   through silently. So the value we send must be one the provider knows: autopilot's `max`
  #   is clamped to `xhigh` (models.dev reasoning_options for this model: minimal|low|medium|
  #   high|xhigh); `minimal` is not in autopilot's effort vocabulary and cannot be requested.
  OPENCODE_EDIT_ONLY="=== HARNESS DIRECTIVE (overrides any conflicting instruction in the task) ===
Make ONLY the file edits the task requires, in the current working directory. Do NOT
git commit, git push, or open a PR — the harness commits your edits and a separate review
verifies them. Ignore any instruction in the task below to commit, push, or open a PR.

Before finishing, write \$AUTOPILOT_EVIDENCE_NOTES with sections \`## Tests\` (lines \`<rc> <command>\`) and \`## Risk\` (first line low|medium|high, then one sentence). Never create notes or evidence files inside the worktree. If you make no commit, add a line \`NO_OP: already_equivalent\` when the base already does what the task asks, or \`NO_OP: refused <one-line reason>\` when you decline.
===

"
  OPENCODE_PROMPT_FILE="$(mktemp -t dispatch-hetero-opencode-prompt-XXXXXX)"
  printf '%s' "${OPENCODE_EDIT_ONLY}$(cat "$PROMPT_FILE")" > "$OPENCODE_PROMPT_FILE"
  seal_runner_prompt_bytes "$OPENCODE_PROMPT_FILE"
  EFFORT_SENT="$EFFORT"
  # argv/env come from lib/opencode-containment.js (`plan --profile implement`): v1 =
  # `run --dir <wt> --pure -m M --variant V --format json`; v2 (opencode 2.x removed those flags) =
  # `run --standalone -m M#V --format json` with the worktree as cwd. Max→xhigh in both.
  OC_PLAN_DIR="$(mktemp -d -t dispatch-hetero-opencode-plan-XXXXXX)"
  if node "$SELF_DIR/lib/opencode-containment.js" plan --bin "$OPENCODE_BIN" --model "$MODEL" --effort "$EFFORT" \
       --profile implement --cwd "$WT" --version-string "$OPENCODE_VER" --out "$OC_PLAN_DIR" >"$OC_PLAN_DIR/err" 2>&1; then
    mapfile -d '' -t OC_ARGV < "$OC_PLAN_DIR/argv.nul"
    mapfile -d '' -t OC_ENV < "$OC_PLAN_DIR/env.nul"
    run_worker bash -c 'cd "$1" && in="$2" && shift 2 && exec "$@" < "$in"' \
        _ "$WT" "$OPENCODE_PROMPT_FILE" ${OC_ENV[@]+env "${OC_ENV[@]}"} "$OPENCODE_BIN" "${OC_ARGV[@]}"
  else
    run_worker bash -c 'echo "opencode plan failed: $(cat "$1")" >&2; exit 2' _ "$OC_PLAN_DIR/err"
  fi
  rm -rf "$OC_PLAN_DIR"
  rm -f "$OPENCODE_PROMPT_FILE"
elif [ "$IS_KIMI" -eq 1 ] && [ "$BIN_FLAG_KIMI" -eq 1 ]; then
  # Explicit test seam only. Kimi Code CLI (Moonshot). Stage-0 spike 2026-09-11 (kimi 0.41.0), see
  # docs/plans/_archive/2026/09/2026-09-11-kimi-implementer-rail.md §0:
  #   plain `-p` already edits files in the PROCESS CWD, exit 0, NOT committed by kimi itself
  #   → wrapper-commit rail, same as grok/opencode; `-p` CANNOT combine with
  #   --auto/-y ("Cannot combine --prompt with --auto") and neither is needed since -p already
  #   edits; prompt travels ONLY as one -p argv string (no --prompt-file, no STDIN — `-p ''` is
  #   rejected, `-p -` is taken literally) — guarded pre-spend above (KIMI_EDIT_ONLY /
  #   KIMI_ARGV_LIMIT, same shape as dispatch-review.sh's kimi gate); no effort flag exists on
  #   this route — an explicit low|high|max travels as KIMI_MODEL_THINKING_EFFORT (exported at the effort gate; kimi
  #   2.3.0 wire.jsonl probe 2026-10-24: low vs unset), run_worker inherits it; --output-format text
  #   for a clean parseable capture. KIMI_EDIT_ONLY was computed once at the pre-spend gate
  #   (above) so the run here sends the EXACT bytes that were size-checked.
  KIMI_PROMPT_FILE="$(mktemp -t dispatch-hetero-kimi-prompt-XXXXXX)"
  printf '%s' "${KIMI_EDIT_ONLY}$(cat "$PROMPT_FILE")" > "$KIMI_PROMPT_FILE"
  KIMI_SENT_FILE="$(mktemp -t dispatch-hetero-kimi-sent-XXXXXX)"
  KIMI_PARTS_DIR=""
  if [ "${KIMI_INDIRECT:-0}" -eq 1 ]; then
    # File indirection (BL-0025): split the combined prompt into ~60 KB line-preserving parts
    # inside a run-scoped scratch dir, and pass a short pointer via -p.
    KIMI_PART_BYTES="${AUTOPILOT_KIMI_PART_BYTES:-60000}"
    KIMI_PARTS_DIR="$(mktemp -d -t dispatch-hetero-kimi-parts-XXXXXX)"
    split -C "$KIMI_PART_BYTES" -d -a 3 "$KIMI_PROMPT_FILE" "$KIMI_PARTS_DIR/autopilot-hetero-prompt.part-" \
      || die_precondition "could not stage the kimi prompt parts"
    KIMI_PARTS=""
    for _kp in "$KIMI_PARTS_DIR"/autopilot-hetero-prompt.part-*; do
      KIMI_PARTS="${KIMI_PARTS:+$KIMI_PARTS, }$_kp"
    done
    printf '%s' "Your complete task is split, in order, across these files: ${KIMI_PARTS}. Each file fits in one Read call: read EVERY file completely, in that order, before starting. Together they form one prompt; then do exactly what it says." > "$KIMI_SENT_FILE"
  else
    # -p "$(cat file)" drops trailing newlines. Hash and send those exact argv bytes.
    printf '%s' "$(cat "$KIMI_PROMPT_FILE")" > "$KIMI_SENT_FILE"
  fi
  seal_runner_prompt_bytes "$KIMI_SENT_FILE"
  EFFORT_SENT="${KIMI_EFFORT_SEND:-default}"
  run_worker bash -c 'cd "$1" && exec "$2" -m "$4" -p "$(cat "$3")" --output-format text' \
      _ "${WORKER_CWD:-$WT}" "$KIMI_BIN" "$KIMI_SENT_FILE" "$MODEL"
  if [ -n "$KIMI_PARTS_DIR" ]; then
    node -e '
      const fs = require("fs"), path = require("path");
      const dir = process.argv[1];
      const prefix = path.join(process.env.TMPDIR || "/tmp", "dispatch-hetero-kimi-parts-");
      if (dir.startsWith(prefix) && path.dirname(dir) === path.dirname(prefix)) {
        for (const name of fs.readdirSync(dir)) fs.unlinkSync(path.join(dir, name));
        fs.rmdirSync(dir);
      }
    ' "$KIMI_PARTS_DIR"
  fi
  rm -f -- "$KIMI_SENT_FILE" "$KIMI_PROMPT_FILE"
  KIMI_PARTS_DIR=""
  # Part 3: kimi has no usage command; its result is the quota signal (429 -> exhausted + reset, clean -> available).
  node "$SELF_DIR/lib/kimi-quota-observe.js" observe --rc "${AGENT_EXIT:-0}" --log-file "$LOG" >/dev/null 2>&1 || true
elif [ "$CURSOR_LOCAL" -eq 1 ]; then
  EFFORT_SENT="default"
  seal_runner_prompt_bytes "$PROMPT_FILE"
  run_worker bash -c 'cd "$1" && exec "$2" -p --trust --force --workspace "$1" \
    --model "$3" --output-format stream-json < "$4"' _ "$WT" "$CURSOR_BIN" "$MODEL" "$PROMPT_FILE"
elif [ "$IS_CURSOR" -eq 1 ] || [ "$IS_KIMI" -eq 1 ]; then
  if [ "$IS_KIMI" -eq 1 ]; then EFFORT_SENT="${KIMI_EFFORT_SEND:-default}"; else EFFORT_SENT="default"; fi
  # Both seats use the same clone, protocol, diff-import and quota-observer rail.
  BROKER_RUNNER=cursor
  local broker_group_wrapper_override="${AUTOPILOT_CURSOR_GROUP_WRAPPER:-}"
  local broker_group_wrapper="${broker_group_wrapper_override:-sg}" broker_group_cmd broker_group
  if [ "$IS_KIMI" -eq 1 ]; then
    BROKER_RUNNER=kimi
    broker_group_wrapper_override="${AUTOPILOT_KIMI_GROUP_WRAPPER:-}"
    broker_group_wrapper="${broker_group_wrapper_override:-sg}"
  fi
  BROKER_RESULT="$LOG.$BROKER_RUNNER-broker.json"
  # The broker prepends EDIT_ONLY inside readPrompt. Hash that string, not PROMPT_FILE.
  BROKER_PROMPT_FILE="$(mktemp -t dispatch-hetero-broker-prompt-XXXXXX)"
  node - "$SELF_DIR/lib/cursor-broker-client.js" "$BROKER_PROMPT_FILE" "$PROMPT_FILE" "$BROKER_RUNNER" <<'NODE' \
    || die_precondition "broker prompt materialize failed"
const fs = require('fs');
const { readPrompt } = require(process.argv[2]);
fs.writeFileSync(process.argv[3], readPrompt(process.argv[4], process.argv[5]));
NODE
  seal_runner_prompt_bytes "$BROKER_PROMPT_FILE"
  rm -f "$BROKER_PROMPT_FILE"
  BROKER_PROMPT_FILE=""
  printf -v broker_group_cmd '%q ' "$(command -v node)" "$SELF_DIR/lib/cursor-broker-run.js" \
    "$WT" "$PROMPT_FILE" "$MODEL" "$BROKER_TIMEOUT_S" "$DISPATCH_RUN_ID" "$BROKER_RESULT" "$BROKER_RUNNER"
  broker_group_err="$(mktemp -t dispatch-hetero-broker-group-XXXXXX)"
  broker_group="$(node -e 'try { process.stdout.write(require(process.argv[1]).brokerGroup(process.argv[2])); } catch (err) { process.stderr.write(String(err.message) + "\n"); process.exit(1); }' "$SELF_DIR/lib/cursor-broker-client.js" "$BROKER_RUNNER" 2>"$broker_group_err")" \
    || {
      _broker_group_msg="$(sed -n '1p' "$broker_group_err" 2>/dev/null)"
      rm -f "$broker_group_err"
      [ -n "$_broker_group_msg" ] || _broker_group_msg="broker group resolution failed"
      die_precondition "${_broker_group_msg#Error: }"
    }
  rm -f "$broker_group_err"
  if [ -z "$broker_group_wrapper_override" ] && id -Gn | tr ' ' '\n' | grep -Fxq -- "$broker_group"; then
    run_worker bash -c "$broker_group_cmd"
  else
    run_worker "$broker_group_wrapper" "$broker_group" -c "$broker_group_cmd"
  fi
  if [ -f "$BROKER_RESULT" ]; then
    # Missing or non-string verdict must not throw the reader (that used to leave
    # both variables empty, and the receipt then said only "broker failed").
    _broker_meta="$(node - "$BROKER_RESULT" <<'NODE'
const fs = require('fs');
let obj = null;
try { obj = JSON.parse(fs.readFileSync(process.argv[2], 'utf8')); } catch { obj = null; }
const has = !!(obj && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, 'verdict'));
const verdict = has ? obj.verdict : undefined;
const known = new Set(['done', 'rejected', 'stopped_billing', 'timeout', 'agent_failed', 'failed']);
let kind = 'missing';
if (typeof verdict === 'string' && known.has(verdict)) kind = 'known';
else if (!(verdict === undefined || verdict === null || verdict === '')) kind = 'unknown';
let raw = '';
if (typeof verdict === 'string') raw = verdict;
else if (verdict === null) raw = 'null';
else if (!(verdict === undefined || verdict === '')) { try { raw = JSON.stringify(verdict); } catch { raw = ''; } }
const reason = obj && typeof obj.reason === 'string' ? obj.reason : '';
const confirmed = obj && obj.billing_confirmed === true ? 'true' : 'false';
const billingLine = obj && typeof obj.billing_line === 'string' ? obj.billing_line.slice(0, 160) : '';
const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');
process.stdout.write(kind + '\n' + b64(raw) + '\n' + b64(reason) + '\n' + confirmed + '\n' + b64(billingLine) + '\n');
NODE
)" || _broker_meta=""
    BROKER_VERDICT_KIND="$(printf '%s\n' "$_broker_meta" | sed -n '1p')"
    BROKER_VERDICT="$(printf '%s\n' "$_broker_meta" | sed -n '2p' | base64 -d 2>/dev/null || true)"
    BROKER_REASON="$(printf '%s\n' "$_broker_meta" | sed -n '3p' | base64 -d 2>/dev/null || true)"
    BROKER_BILLING_CONFIRMED="$(printf '%s\n' "$_broker_meta" | sed -n '4p')"
    BROKER_BILLING_LINE="$(printf '%s\n' "$_broker_meta" | sed -n '5p' | base64 -d 2>/dev/null || true)"
    [ "$BROKER_VERDICT" != timeout ] || WORKER_TIMED_OUT=1
    if [ "$BROKER_VERDICT" != done ] || [ "${AGENT_EXIT:-1}" -eq 0 ]; then
      node "$SELF_DIR/lib/cursor-broker-client.js" observe "$BROKER_RUNNER" "$BROKER_VERDICT" "$BROKER_BILLING_CONFIRMED" "$BROKER_BILLING_LINE" >/dev/null 2>&1 || true
    fi
  fi
elif [ "$IS_PI" -eq 1 ]; then
  EFFORT_SENT="default"
  # Directive channel (Phase 2): forward the R0 ledger coords to the supervisor so a
  # depth-0 `directive-send` actually DELIVERS mid-run on the production pi path (the
  # supervisor polls + steers + acks; it gates cleanly on absence). Gated on ALL three
  # coords — a partial set forwards nothing (supervisor would refuse anyway; keep the
  # no-coords invocation byte-identical to pre-Phase-2).
  # pi-rpc-run prepends HARNESS_EDIT_ONLY before the RPC prompt message. Hash those bytes.
  PI_FINAL_PROMPT="$(mktemp -t dispatch-hetero-pi-prompt-XXXXXX)"
  node - "$SELF_DIR/lib/pi-rpc-run.js" "$PI_FINAL_PROMPT" "$PROMPT_FILE" <<'NODE' \
    || die_precondition "pi prompt materialize failed"
const fs = require('fs');
const src = fs.readFileSync(process.argv[2], 'utf8');
const m = src.match(/const HARNESS_EDIT_ONLY = `([\s\S]*?)`;\r?\n/);
if (!m) { process.stderr.write('pi harness banner missing\n'); process.exit(2); }
fs.writeFileSync(process.argv[3], Buffer.concat([Buffer.from(m[1], 'utf8'), fs.readFileSync(process.argv[4])]));
NODE
  seal_runner_prompt_bytes "$PI_FINAL_PROMPT"
  rm -f "$PI_FINAL_PROMPT"
  PI_FINAL_PROMPT=""
  if [ -n "$LEDGER" ] && [ -n "$RUN_ID" ] && [ -n "$STAGE" ]; then
    run_worker bash -c 'cd "$1" && exec node "$2" --pi-bin "$3" --provider "$4" --model "$5" --cwd "$1" --prompt-file "$6" --ledger "$7" --run-id "$8" --stage "$9"' _ "$WT" "$SELF_DIR/lib/pi-rpc-run.js" "$PI_BIN" "${PI_RPC_PROVIDER:-minimax}" "$MODEL" "$PROMPT_FILE" "$LEDGER" "$RUN_ID" "$STAGE"
  else
    run_worker bash -c 'cd "$1" && exec node "$2" --pi-bin "$3" --provider "$4" --model "$5" --cwd "$1" --prompt-file "$6"' _ "$WT" "$SELF_DIR/lib/pi-rpc-run.js" "$PI_BIN" "${PI_RPC_PROVIDER:-minimax}" "$MODEL" "$PROMPT_FILE"
  fi
else
  printf '%s\n' "dispatch-hetero: NOTE — agy gets an absolute-worktree anchor (agy -p ignores process cwd). Since 2026-12-09 agy may run short foreground shell commands and its own local git commit (measured 4/4, PM 01M9BER2FK); pass --agy-edit-only (or AUTOPILOT_AGY_EDIT_ONLY=1) for tasks that would start a long-running or background command — then agy edits only and the wrapper commits. Edit-only now: ${AGY_EDIT_ONLY_MODE}." >&2
  # agy (Gemini) in -p print mode CANNOT reliably run a long command THEN commit in
  # one turn: run_command foreground-caps at ~10s and AUTO-BACKGROUNDS longer commands
  # (it DOES complete them and return stdout, bounded by --print-timeout — the '10s
  # wall / cannot run build/test' claim is REFUTED, agy 1.0.14 2026-07-02); but the
  # single print turn can yield ("you'll be notified, stop calling tools") after the
  # backgrounded task, before a follow-up commit runs → silent no_op/hallucination.
  # That risk applies to LONG commands. Measured 2026-12-09 (PM 01M9BER2FK): with the ban removed,
  # agy ran a short foreground test and its own local commit in 4 of 4 runs. So the ban is now
  # opt-in (--agy-edit-only); by default agy may use short foreground shell and local git, and the
  # wrapper still commits anything left uncommitted. (gotcha: agy-headless-dispatch-unreliable.)
  # $(...) strips trailing newlines, so the directive's terminating blank line is re-appended
  # here: it is what separates the directive from the task prompt in the bytes agy receives.
  AGY_EDIT_ONLY="$(agy_edit_only_directive "$WT" "$AGY_EDIT_ONLY_MODE")"$'\n\n'
  AGY_PARSED="$(mktemp -t dispatch-hetero-agy-parsed-XXXXXX)"
  AGY_USAGE_JSON="null"
  # --new-project is the MECHANISM behind the directive above. Measured 2026-09-13 (308-8f's
  # rail probe, reproduced here in a scratch repo): without it, agy -p in a fresh worktree path
  # RESUMES a prior conversation keyed by an ancestor path in ~/.gemini/antigravity-cli/cache/
  # last_conversations.json (`/tmp` → an old conversation) and inherits that conversation's
  # repository memory — relative paths and `git commit` then land in a DIFFERENT checkout
  # (308's main tree; here, autopilot's own main checkout), while the file tool still reports
  # the process cwd. With --new-project the session starts clean and every edit and commit
  # lands in "$1". Evidence: docs/plans/evidence/2026-09-13-agy-worktree-escape/.
  # Rail watchdog enforces --timeout; agy's print timer is the hard cap (seconds).
  # On a host without the usual session helper the watchdog may disarm: keep --timeout on agy there.
  _AGY_CAP="$WATCHDOG_HARD_S"
  if [ "${HETERO_TEST_NO_SETSID:-}" = "1" ] || ! type -P set""sid >/dev/null 2>&1; then _AGY_CAP="$TIMEOUT"; fi
  AGY_PRINT_TIMEOUT="$(agy_print_timeout "$_AGY_CAP")" || die_precondition "$AGY_PRINT_TIMEOUT"
  _AGY_HOME_CHECK="$(agy_assert_disposable_home)" || die_precondition "$_AGY_HOME_CHECK"
  if [ "${SANDBOX:-off}" = "bwrap" ]; then
    # The inner shell opens AGY_ENVELOPE and AGY_STDERR inside bwrap, so they must live in SANDBOX_TMP.
    if [ "${#SANDBOX_ARGV[@]}" -eq 0 ]; then
      sandbox_setup || { echo "sandbox: could not set up the bwrap scratch dir; worker not started" > "$LOG"; sandbox_teardown; AGENT_EXIT=1; return 0; }
    fi
    AGY_ENVELOPE="$(TMPDIR="${SANDBOX_TMP}" mktemp -t dispatch-hetero-agy-envelope-XXXXXX)"
    AGY_STDERR="$(TMPDIR="${SANDBOX_TMP}" mktemp -t dispatch-hetero-agy-stderr-XXXXXX)"
  else
    AGY_ENVELOPE="$(mktemp -t dispatch-hetero-agy-envelope-XXXXXX)"
    AGY_STDERR="$(mktemp -t dispatch-hetero-agy-stderr-XXXXXX)"
  fi
  AGY_EFFORT="$(agy_effort_for_model "$MODEL" "$EFFORT")"
  EFFORT_SENT="$AGY_EFFORT"
  AGY_CLAMPED="$(agy_effort_clamp "$EFFORT")"
  if [ "$AGY_EFFORT" != "$AGY_CLAMPED" ]; then
    printf 'agy effort %s (clamped %s) folded to %s: model id encodes the tier\n' \
      "$EFFORT" "$AGY_CLAMPED" "$AGY_EFFORT" >&2
  fi
  # The prompt (directive + task) goes on STDIN as stream-json via lib/agy-stream-json.js, so there
  # is no argv-size ceiling. `--emit envelope` re-emits agy's `result` object, which has exactly the
  # shape of the old `--output-format json` envelope, so dispatch-status.js --agy-envelope below is
  # unchanged. A `result` of status ERROR (or none at all) makes the helper exit 1 → the normal
  # non-zero-agent path (agent_log gets stderr, status from git artifacts).
  # NOTE: systemd-run environment expansion is disabled (--expand-environment=no);
  # the script still `shift`s the worktree off before using positional parameters.
  # agy-stream-json concatenates --prefix and the prompt file. Write that once and
  # pass it with an empty prefix so the sealed file is what agy is given.
  AGY_FINAL_PROMPT="$(mktemp -t dispatch-hetero-agy-prompt-XXXXXX)"
  { printf '%s' "$AGY_EDIT_ONLY"; cat "$PROMPT_FILE"; } > "$AGY_FINAL_PROMPT"
  seal_runner_prompt_bytes "$AGY_FINAL_PROMPT"
  run_worker bash -c 'cd "$1" && shift && exec node "$8" run --prompt-file "$9" --prefix "$2" --emit envelope \
      -- "$1" --new-project --model "$3" --effort "$7" \
      --dangerously-skip-permissions --print-timeout "$4" \
      >"$5" 2>"$6"' \
      _ "$WT" "$AGY_BIN" "" "$MODEL" "$AGY_PRINT_TIMEOUT" \
      "$AGY_ENVELOPE" "$AGY_STDERR" "$AGY_EFFORT" \
      "$SELF_DIR/lib/agy-stream-json.js" "$AGY_FINAL_PROMPT"
  rm -f "$AGY_FINAL_PROMPT"
  AGY_FINAL_PROMPT=""
  local _agy_early_return=0
  if [ "$AGENT_EXIT" -ne 0 ]; then
    cat "$AGY_STDERR" >> "$LOG"
    printf '\n[dispatch-hetero: agy exited non-zero (rc=%s) — native envelope and usage NOT parsed]\n' \
      "$AGENT_EXIT" >> "$LOG"
    _agy_early_return=1
  elif ! node "$SELF_DIR/dispatch-status.js" --log "$AGY_ENVELOPE" --agy-envelope \
      > "$AGY_PARSED" 2>/dev/null; then
    # TELEMETRY LOSS, NOT A VERDICT (2026-09-03, Board). The envelope is the usage channel;
    # when it does not parse, usage stays null and the run is classified from git
    # artifacts exactly like every other rail (commit + clean tree + exit 0 → committed).
    # Until v2.35.12 this set AGENT_EXIT=65 and turned a landed commit into `failure`:
    # the 2026-08-22 gemini implementer seats lost 6/8, 2/8 and 6/8 create-a-new-file
    # cases to a malformed envelope with the edits sitting in the tree (BACKLOG "agy
    # output envelope invalid"). The envelope BODY is now kept in the log (bounded) so
    # the next administration can see what agy actually sent — nothing was retained
    # before, which is why that BACKLOG row still has no reproduction.
    cat "$AGY_STDERR" >> "$LOG"
    printf '\n[dispatch-hetero: agy native JSON envelope invalid — usage NOT parsed (null); status decided from git artifacts. Raw envelope (first 64 KiB) follows]\n' \
      >> "$LOG"
    head -c 65536 "$AGY_ENVELOPE" >> "$LOG" 2>/dev/null || true
    printf '\n[dispatch-hetero: end of raw envelope]\n' >> "$LOG"
    [ -n "${DISPATCH_QUIET:-}" ] || echo "dispatch-hetero: agy native JSON envelope invalid — usage null; status from git artifacts (see $LOG)" >&2
    AGY_USAGE_JSON="null"
    _agy_early_return=1
  else
    node - "$AGY_PARSED" "$LOG" <<'NODE'
const fs = require('fs');
const parsed = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
fs.writeFileSync(process.argv[3], parsed.response);
NODE
    AGY_USAGE_JSON="$(node -e '
      const fs = require("fs");
      process.stdout.write(JSON.stringify(JSON.parse(fs.readFileSync(process.argv[1], "utf8")).usage));
    ' "$AGY_PARSED")"
  fi
  # Read the helper's own stderr line before bwrap teardown removes SANDBOX_TMP.
  # A value inherited from the environment was cleared at init (AGY_PRINT_TIMED_OUT=0).
  AGY_PRINT_TIMED_OUT=0
  if [ -n "${AGY_STDERR:-}" ] && [ -r "$AGY_STDERR" ] && grep -q '^agy-stream-json.js: agy_print_timeout:' "$AGY_STDERR"; then
    AGY_PRINT_TIMED_OUT=1
  fi
  if [ "${SANDBOX:-off}" = "bwrap" ]; then
    sandbox_count_denied
    sandbox_teardown
  fi
  [ "$_agy_early_return" -eq 0 ] || return 0
fi
capture_structured_provider_error
}

# Structured provider failure, from harness-owned fields only.
# cc-shim: the private envelope file. opencode: complete top-level JSON event
# lines already in LOG. Free text never sets PROVIDER_ERROR_*.
capture_structured_provider_error() {
  PROVIDER_ERROR_RUNNER=""
  PROVIDER_ERROR_STATUS=""
  PROVIDER_ERROR_FIELD=""
  PROVIDER_ERROR_MODEL_UNSUPPORTED=0
  [ "${AGENT_EXIT:-0}" -ne 0 ] || return 0
  [ "${IS_CCSHIM:-0}" -eq 1 ] || [ "${IS_OPENCODE:-0}" -eq 1 ] || return 0
  local _parsed=""
  _parsed="$(node - "${LOG:-}" "${CCSHIM_ENVELOPE:-}" "${IS_CCSHIM:-0}" "${IS_OPENCODE:-0}" <<'NODE'
const fs = require('fs');
const ALLOW = new Set([429, 503, 529, 402]);
const logPath = process.argv[2];
const envelopePath = process.argv[3];
const isCc = process.argv[4] === '1';
const isOc = process.argv[5] === '1';
let runner = '';
let status = '';
let field = '';
let modelUnsupported = false;
function accept(name, code, fieldName) {
  if (!Number.isInteger(code) || !ALLOW.has(code)) return false;
  runner = name;
  status = String(code);
  field = fieldName;
  return true;
}
if (isCc && envelopePath) {
  try {
    const obj = JSON.parse(fs.readFileSync(envelopePath, 'utf8'));
    if (obj && typeof obj === 'object' && !Array.isArray(obj)
        && obj.type === 'result' && obj.is_error === true) {
      if (obj.api_error_status === 404 && typeof obj.result === 'string'
          && /issue with the selected model/i.test(obj.result)) modelUnsupported = true;
      else accept('cc-shim', obj.api_error_status, 'api_error_status');
    }
  } catch { /* missing or unparseable envelope: no structured evidence */ }
} else if (isOc && logPath) {
  let text = '';
  try { text = fs.readFileSync(logPath, 'utf8'); } catch { text = ''; }
  for (const line of text.split('\n')) {
    if (!line) continue;
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj) || obj.type !== 'error') continue;
    const err = obj.error;
    if (!err || typeof err !== 'object' || Array.isArray(err) || err.name !== 'APIError') continue;
    const data = err.data;
    if (!data || typeof data !== 'object' || Array.isArray(data)) continue;
    if (accept('opencode', data.statusCode, 'error.data.statusCode')) break;
  }
}
process.stdout.write(runner + '\n' + status + '\n' + field + '\n' + (modelUnsupported ? '1' : '0') + '\n');
NODE
)" || _parsed=""
  PROVIDER_ERROR_RUNNER="$(printf '%s\n' "$_parsed" | sed -n '1p')"
  PROVIDER_ERROR_STATUS="$(printf '%s\n' "$_parsed" | sed -n '2p')"
  PROVIDER_ERROR_FIELD="$(printf '%s\n' "$_parsed" | sed -n '3p')"
  PROVIDER_ERROR_MODEL_UNSUPPORTED="$(printf '%s\n' "$_parsed" | sed -n '4p')"
}

# endpoint-backed runs only (--endpoint given): split a local/self-hosted endpoint's death into
# endpoint_busy (HTTP 429 or 503: the throttling proxy in front of the server shedding load) and
# endpoint_unreachable (connection refused/reset, DNS, connect/read timeout, any other 5xx).
# A 5xx whose body names the effort the gateway does not serve ("Unexpected reasoning effort")
# is effort_rejected instead: a seat-config rejection, not endpoint health — the verbatim line
# (truncated to 300 chars) rides the manifest error field via passive_capture.
# Prints the class, or nothing when this is not an endpoint run or the log names neither.
# auth_failed / quota_exhausted keep their meaning (escalate). model_unsupported is a caller
# model pick (not an auth or quota escalation — it is absent from _is_engine_unavailable) and
# must not be rewritten into an endpoint class. Pure function of THIS run's log and
# structured status: no state is read or written, so one bad dispatch never marks the endpoint down
# for the next one. Cloud runners (no --endpoint) never reach the patterns, so their
# rate_limited/overloaded classification is byte-identical.
_endpoint_error_class() {
  [ -n "${ENDPOINT:-}" ] || return 0
  [ "${PROVIDER_ERROR_MODEL_UNSUPPORTED:-0}" != 1 ] || return 0
  case "${CLASSIFIED_ERROR:-}" in auth_failed|quota_exhausted|model_unsupported) return 0 ;; esac
  # Structured sources only (never the worker's own output): the cc-shim envelope's result text
  # when it is an api_error result, and lines the claude CLI itself prints starting "API Error".
  local _txt=""
  _txt="$(node - "${LOG:-}" "${CCSHIM_ENVELOPE:-}" <<'NODE' 2>/dev/null | tr '[:upper:]' '[:lower:]'
const fs = require('fs');
const out = [];
try {
  const obj = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));
  if (obj && typeof obj === 'object' && !Array.isArray(obj)
      && obj.type === 'result' && obj.is_error === true && obj.terminal_reason === 'api_error') {
    for (const k of ['result', 'error', 'message', 'error_message']) {
      if (typeof obj[k] === 'string') out.push(obj[k]);
    }
  }
} catch { /* no envelope */ }
try {
  const log = fs.readFileSync(process.argv[2], 'utf8').slice(-20000);
  // The claude CLI's generate_session_title chrome line (`[claude-code:unrecognized_model] …`)
  // can never reach this collection: it does not start with "API Error". The shared
  // cause-reporting extractor (lib/upstream-error.sh, used by dispatch-author.sh) is NOT
  // routed through here either — this is endpoint BUSY/UNREACHABLE classification over
  // structured text, not a masked cause line (Fleet-Task 01M9QWHG73DD1H2GZ3TJCX2PV9).
  for (const line of log.split('\n')) if (/^API Error/.test(line)) out.push(line);
} catch { /* no log */ }
process.stdout.write(out.join('\n'));
NODE
)" || _txt=""
  # qwen_local's 27b gateway answers an effort it does not serve with HTTP 500 "Unexpected
  # reasoning effort <x>. Supported: xhigh, medium, low" — a seat-config rejection, not endpoint
  # health. Own class BEFORE the 5xx pattern below would swallow it into endpoint_unreachable
  # (and before the busy patterns, so a 5xx body naming the effort is never read as load). This
  # function stays class-only: the verbatim line for the manifest error field is picked up by
  # passive_capture (EFFORT_REJECTED_ERR_LINE).
  if printf '%s' "$_txt" | grep -Eq 'unexpected reasoning effort'; then
    printf 'effort_rejected'; return 0
  fi
  case "${PROVIDER_ERROR_STATUS:-}" in
    429|503) printf 'endpoint_busy'; return 0 ;;
  esac
  if printf '%s' "$_txt" | grep -Eq '(api error|http|status)[: =(]{0,4}(429|503)([^0-9]|$)|too many requests|service unavailable|retry-after'; then
    printf 'endpoint_busy'; return 0
  fi
  if printf '%s' "$_txt" | grep -Eq 'econnrefused|connection refused|econnreset|connection reset|enotfound|getaddrinfo|name resolution|etimedout|timed out|read timeout|connect timeout|unable to connect|fetch failed|connection error|(api error|http|status)[: =(]{0,4}5[0-9][0-9]([^0-9]|$)'; then
    printf 'endpoint_unreachable'; return 0
  fi
  return 0
}

_prefer_structured_classified_error() {
  if [ "${PROVIDER_ERROR_MODEL_UNSUPPORTED:-0}" = 1 ]; then CLASSIFIED_ERROR="model_unsupported"; return 0; fi
  case "${CLASSIFIED_ERROR:-}" in endpoint_busy|endpoint_unreachable) return 0 ;; esac
  if [ -n "${ENDPOINT:-}" ]; then
    local _epc; _epc="$(_endpoint_error_class)"
    if [ -n "$_epc" ]; then CLASSIFIED_ERROR="$_epc"; return 0; fi
  fi
  case "${PROVIDER_ERROR_STATUS:-}" in
    429) CLASSIFIED_ERROR="rate_limited" ;;
    503|529) CLASSIFIED_ERROR="overloaded" ;;
    402) CLASSIFIED_ERROR="quota_exhausted" ;;
  esac
}

compute_artifacts() {
# agy/grok/codex run edit-only → the wrapper makes the commit (deterministic). It fires
# whenever the worker left edits but did NOT move HEAD (HEAD==DIFF_BASE && dirty),
# REGARDLESS of runner; if the worker already committed (HEAD moved) or left nothing,
# this is a no-op. DIFF_BASE_SHA (not BASE_SHA) is the round's base: on a --reuse-branch
# attach the branch already carries the previous attempt's commits, so HEAD==BASE_SHA
# cannot hold there — comparing against BASE_SHA would skip the wrapper commit and score
# the round's own edits as a false dirty. On every non-reuse path DIFF_BASE_SHA==BASE_SHA.
# (CONTENT validation is a different question: the content gates scan from
# $CONTENT_BASE_SHA — the caller's base — so the inherited commits are never excluded
# from them; see the CONTENT_BASE_SHA block next to the DIFF_BASE_SHA choice.)
# Universal fallback (was IS_CODEX-excluded): some codex runs — e.g. gpt-5.3-codex-spark —
# leave edits uncommitted, esp. for net-new files (verified e2e 2026-06-30). Safe because it
# only fires when HEAD hasn't moved, so a self-committing codex run is never double-committed.
#
# --no-verify is MANDATORY: this wrapper commit is a mechanical artifact-CAPTURE of the
# edit-only worker's edits, NOT the quality gate (the contract puts verdict at depth 0 —
# the dispatching session reviews the branch diff before any merge). Running the TARGET
# repo's pre-commit hook here is both redundant and harmful: a hook that builds (e.g.
# codepower's `vue-tsc -b` on staged .ts/.vue) emits untracked artifacts that leave the
# tree dirty AND can `exit 1` to ABORT the commit — silently swallowing legitimately-correct
# edits as a false `dirty`/`no_op`. The edit-only path leaves capture hook-free; captured
# commits are checked afterward in a throwaway worktree by `run_target_precommit()`.
# (Root cause of the 2026-06-30 agy/cc-shim `status:dirty` runs.)
if ! wt_gitfile_check; then
  # Fail closed: the gitfile was repointed, so no git runs against $WT; classify_outcome reports it.
  HEAD_SHA="$DIFF_BASE_SHA"; DIRTY=""; FILES=0; INS=0; DEL=0
  return 0
fi
# Re-check the runner tree immediately before dirty / top-up judgement.
_wait_runner_tree_empty
# Top-up (fleet 01MA6R0SP4): the worker committed (HEAD moved) but left TRACKED edits
# (unstaged or staged-only) behind. Previously that skipped the wrapper commit and the round
# was scored `dirty`, forcing a re-dispatch. Now a WIP commit of the tracked changes only
# (`add -u`: untracked/build residue is never swept in) lands on top, and the result
# judgement runs on that head. WRAPPER_COMMITTED stays 0 (the subject is not the wrapper one).
_ca_head="$(_wt_git rev-parse --verify HEAD 2>/dev/null || true)"
_ca_topup=0
if [ -n "$_ca_head" ] && [ "$_ca_head" != "$DIFF_BASE_SHA" ] \
   && [ -n "$(_wt_git status --porcelain -uno --ignore-submodules=dirty -- . ':(exclude).local/state' ':(exclude).local/state/**')" ]; then
  _ca_topup=1
fi
if { [ "$_ca_head" = "$DIFF_BASE_SHA" ] || { [ "${SCRATCH:-0}" -eq 1 ] && [ -z "$_ca_head" ]; } || [ "$_ca_topup" -eq 1 ]; } \
   && [ -n "$(_wt_git status --porcelain --ignore-submodules=dirty -- . ':(exclude).local/state' ':(exclude).local/state/**')" ]; then
  _runner_label="agy"; [ "$IS_CODEX" -eq 1 ] && _runner_label="codex"; [ "$IS_GROK" -eq 1 ] && _runner_label="grok"; [ "$IS_CCSHIM" -eq 1 ] && _runner_label="cc-shim"; [ "$IS_PI" -eq 1 ] && _runner_label="pi"; [ "$IS_CURSOR" -eq 1 ] && _runner_label="cursor"; [ "$IS_OPENCODE" -eq 1 ] && _runner_label="opencode"; [ "$IS_KIMI" -eq 1 ] && _runner_label="kimi"; [ "$IS_QODER" -eq 1 ] && _runner_label="qoderclicn"; [ "$IS_CNATIVE" -eq 1 ] && _runner_label="claude-native"
  if [ "$_ca_topup" -eq 1 ]; then
    _wt_git add -u -- . ':(exclude).local/state' ':(exclude).local/state/**'
  else
    _wt_git add -A -- . ':(exclude).local/state' ':(exclude).local/state/**'
  fi
  if [ "$IS_CODEX" -eq 1 ]; then
    _wt_git rm -r --cached --ignore-unmatch -- .tmp-run >/dev/null
  fi
  # Runtime HOME state must not enter the wrapper/WIP commit. Restore the prefix's
  # index entries from HEAD (unborn HEAD: drop the prefix from the index with -f so a
  # staged log that later received writes still unstages). Then refuse to commit if
  # any staged change remains under the prefix.
  if _wt_git rev-parse --verify HEAD >/dev/null 2>&1; then
    _wt_git restore --staged --source=HEAD -- .local/state >/dev/null 2>&1 || true
  else
    _wt_git rm -r --cached --ignore-unmatch -f -- .local/state >/dev/null 2>&1 || true
  fi
  if [ -n "$(_wt_git diff --cached --name-only -- .local/state 2>/dev/null)" ]; then
    # Staged runtime state remains: do NOT commit; classify_outcome reports dirty.
    :
  elif ! run_strict_staged_precheck; then
    # Staged manifest violation: leave the worktree staged for in-place repair;
    # classify_outcome surfaces boundary_rejected on the equality branch.
    :
  elif ! run_wrapper_diff_secret_scan; then
    # Secret detected in staged diff (or scanner failed closed): do NOT commit;
    # leave worktree kept for inspection; classify_outcome surfaces secret_in_diff.
    :
  elif ! run_wrapper_write_scope_check; then
    # Staged change outside the brief's write scope (or the checker failed closed):
    # do NOT commit; leave worktree kept for inspection; classify_outcome surfaces
    # scope_violation.
    :
  else
  # Identity = the one recorded BEFORE the runner (a worker may rewrite the shared .git/config
  # mid-run; the restore only happens later). Never a placeholder; fail closed when none exists.
  _identity_args=()
  _id_name="${IDENTITY_SNAP_NAME:-}"; _id_email="${IDENTITY_SNAP_EMAIL:-}"
  [ -n "$_id_name" ] || _id_name="${GIT_AUTHOR_NAME:-}"
  [ -n "$_id_email" ] || _id_email="${GIT_AUTHOR_EMAIL:-}"
  if [ -z "$_id_name" ] || [ -z "$_id_email" ]; then
    # Fall back to the author of the worktree's existing HEAD commit (never a placeholder).
    _id_name="$(_wt_git log -1 --format=%an HEAD 2>/dev/null || true)"
    _id_email="$(_wt_git log -1 --format=%ae HEAD 2>/dev/null || true)"
  fi
  if [ -n "$_id_name" ] && [ -n "$_id_email" ]; then
    _identity_args=(-c "user.name=$_id_name" -c "user.email=$_id_email")
  else
    _identity_args=(--)  # sentinel: no identity
    echo "dispatch-hetero: ERROR — source repo has no git user.name/user.email; refusing the wrapper commit under a placeholder identity (fail closed). Set them in the source repo and rerun." >&2
  fi
  _wrap_subject="dispatch-hetero($_runner_label): edits on $BRANCH"
  [ "$_ca_topup" -eq 1 ] && _wrap_subject="WIP(dispatch-hetero/$_runner_label): uncommitted tracked edits on $BRANCH"
  _wrap_msgs=()
  if [ -n "${AUTOPILOT_EVIDENCE_NOTES:-}" ] && [ -s "$AUTOPILOT_EVIDENCE_NOTES" ]; then
    _wrap_msgs+=(-m "$(cat "$AUTOPILOT_EVIDENCE_NOTES")")
  fi
  _wrap_task="${FLEET_TASK_ARG:-${HETERO_FLEET_TASK_ID:-}}"
  if [ -n "$_wrap_task" ]; then
    _wrap_msgs+=(-m "Fleet-Task: $_wrap_task")
  fi
  if [ "${_identity_args[0]:-}" = "--" ]; then
    :  # fail closed: leave the tree staged, classify_outcome reports it dirty
  else
  _wt_git -c commit.gpgsign=false ${_identity_args[@]+"${_identity_args[@]}"} commit --no-verify -q -m "$_wrap_subject" "${_wrap_msgs[@]}" >/dev/null 2>&1 \
    && { [ "$_ca_topup" -eq 1 ] || WRAPPER_COMMITTED=1; }   # capture path taken: the content gate may assert the wrapper subject (not for the WIP top-up)
  fi
  fi
fi

# --- verify by artifacts, never by self-report ---
HEAD_SHA="$(_wt_git rev-parse --verify HEAD 2>/dev/null || true)"
if [ -z "$HEAD_SHA" ] && [ "${SCRATCH:-0}" -eq 1 ]; then HEAD_SHA="$DIFF_BASE_SHA"; fi
if [ "$IS_CODEX" -eq 1 ]; then
  DIRTY="$(_wt_git status --porcelain --ignore-submodules=dirty -- . ':(exclude).tmp-run' ':(exclude).local/state' ':(exclude).local/state/**')"
else
  DIRTY="$(_wt_git status --porcelain --ignore-submodules=dirty -- . ':(exclude).local/state' ':(exclude).local/state/**')"
fi
  FILES=0; INS=0; DEL=0
  EVIDENCE_PACK_WRITTEN=""
  if [ "$HEAD_SHA" != "$DIFF_BASE_SHA" ]; then
  SHORTSTAT="$(_wt_git diff --ignore-submodules=none --shortstat "$DIFF_BASE_SHA..$HEAD_SHA")"
  FILES="$(printf '%s' "$SHORTSTAT" | grep -o '[0-9]\+ file' | grep -o '[0-9]\+' || echo 0)"
  INS="$(printf '%s' "$SHORTSTAT" | grep -o '[0-9]\+ insertion' | grep -o '[0-9]\+' || echo 0)"
  DEL="$(printf '%s' "$SHORTSTAT" | grep -o '[0-9]\+ deletion' | grep -o '[0-9]\+' || echo 0)"
  if [ -n "${EVIDENCE_PACK_FILE:-}" ] && [ -r "$SELF_DIR/evidence-pack.js" ]; then
    _ep_runner="${RUNNER:-agy}"
    [ "${IS_CODEX:-0}" -eq 1 ] && _ep_runner="codex"
    [ "${IS_GROK:-0}" -eq 1 ] && _ep_runner="grok"
    [ "${IS_CCSHIM:-0}" -eq 1 ] && _ep_runner="cc-shim"
    [ "${IS_PI:-0}" -eq 1 ] && _ep_runner="pi"
    [ "${IS_CURSOR:-0}" -eq 1 ] && _ep_runner="cursor"
    [ "${IS_OPENCODE:-0}" -eq 1 ] && _ep_runner="opencode"
    [ "${IS_KIMI:-0}" -eq 1 ] && _ep_runner="kimi"
    [ "${IS_QODER:-0}" -eq 1 ] && _ep_runner="qoderclicn"
    [ "${IS_CNATIVE:-0}" -eq 1 ] && _ep_runner="claude-native"
    _ep_args=(build --repo "$WT" --base "$DIFF_BASE_SHA" --head "$HEAD_SHA" --run-id "${DISPATCH_RUN_ID:-unknown}" --branch "$BRANCH" --out "$EVIDENCE_PACK_FILE" --runner "$_ep_runner")
    [ -n "${HETERO_FLEET_TASK_ID:-}" ] && _ep_args+=(--fleet-task "$HETERO_FLEET_TASK_ID")
    _ep_notes="${AUTOPILOT_EVIDENCE_NOTES:-}"
    if [ ! -s "$_ep_notes" ] && [ -n "${EVIDENCE_NOTES_PATH:-}" ] && [ -s "$EVIDENCE_NOTES_PATH" ]; then
      _ep_notes="$EVIDENCE_NOTES_PATH"
    fi
    [ -n "$_ep_notes" ] && _ep_args+=(--notes "$_ep_notes")
    if _wt_safe_run node "$SELF_DIR/evidence-pack.js" "${_ep_args[@]}" >/dev/null 2>&1; then
      EVIDENCE_PACK_WRITTEN="$EVIDENCE_PACK_FILE"
    fi
  fi
fi
}

capture_scratch_files() {
  # The scratch status below is the first post-worker worktree git operation.
  # Reject tampered metadata before it, including in non-scratch runs.
  wt_gitfile_check || return 0
  [ "${SCRATCH:-0}" -eq 1 ] || return 0
  [ -n "${SCRATCH_DIR:-}" ] && [ -d "$SCRATCH_DIR" ] || return 1
  if [ -n "${MANIFEST_DIR_PATH:-}" ]; then mkdir -p -- "$MANIFEST_DIR_PATH" || return 1; fi
  node - "$SCRATCH_WORK_DIR" "$WT" "${SCRATCH_REJECTED_FILE:-$SCRATCH_DIR/scratch.rejected}" <<'NODE' || return 1
const fs = require('node:fs');
const path = require('node:path');
const src = path.resolve(process.argv[2]);
const dst = path.resolve(process.argv[3]);
const rejected = process.argv[4];
const lines = [];
function walk(dir, rel = '') {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const name = ent.name;
    const childRel = rel ? `${rel}/${name}` : name;
    if (childRel === 'brief.md' || childRel === 'final-prompt.md') continue;
    const from = path.join(dir, name);
    const to = path.join(dst, childRel);
    let st;
    try { st = fs.lstatSync(from); } catch { lines.push(`${childRel}\tstat_failed`); continue; }
    const reason = name === '.git' ? 'git_metadata'
      : name === '.autopilot-worktree.lock' ? 'worktree_lock'
        : childRel.includes('..') ? 'dotdot_path'
          : st.isSymbolicLink() ? 'symlink'
            : st.isFile() && st.nlink > 1 ? 'hardlink'
            : (!st.isDirectory() && !st.isFile()) ? 'unsupported_type' : '';
    if (reason) { lines.push(`${childRel}\t${reason}`); continue; }
    if (st.isDirectory()) {
      try {
        const dstStat = fs.lstatSync(to);
        if (!dstStat.isDirectory() || dstStat.isSymbolicLink()) { lines.push(`${childRel}\tdestination_type`); continue; }
      } catch (e) { if (!e || e.code !== 'ENOENT') { lines.push(`${childRel}\tdestination_stat_failed`); continue; } }
      try { fs.mkdirSync(to, { recursive: true, mode: 0o755 }); } catch { lines.push(`${childRel}\tmkdir_failed`); continue; }
      walk(from, childRel);
    } else {
      try {
        fs.mkdirSync(path.dirname(to), { recursive: true, mode: 0o755 });
        try {
          const dstStat = fs.lstatSync(to);
          if (!dstStat.isFile() || dstStat.isSymbolicLink()) { lines.push(`${childRel}\tdestination_type`); continue; }
        } catch (e) { if (!e || e.code !== 'ENOENT') { lines.push(`${childRel}\tdestination_stat_failed`); continue; } }
        fs.copyFileSync(from, to);
      }
      catch { lines.push(`${childRel}\tcopy_failed`); }
    }
  }
}
walk(src);
fs.writeFileSync(rejected, lines.length ? `${lines.join('\n')}\n` : '', { mode: 0o600 });
if (lines.length) process.stderr.write(`dispatch-hetero: scratch rejected ${lines.length} path(s); see scratch.rejected\n`);
NODE
  SCRATCH_FILES="$(_wt_git status --porcelain --untracked-files=all | wc -l | tr -d ' ')"
  return 0
}

run_strict_acceptance_checks() {
  STRICT_POSTCHECK_ERROR=""
  STRICT_POSTCHECK_STATUS=""
  local acceptance_out acceptance_status index expected actual command err
  acceptance_out="$(node -e '
const fs = require("fs");
const cp = require("child_process");
const contractPath = process.argv[1];
const worktree = process.argv[2];
const logPath = process.argv[3];

function emit(payload) {
  process.stdout.write(JSON.stringify(payload));
}

let contract;
try {
  contract = JSON.parse(fs.readFileSync(contractPath, "utf8"));
} catch (e) {
  emit({ status: "acceptance_failed", error: "invalid contract json" });
  process.exit(1);
}

const acceptance = Array.isArray(contract.acceptance) ? contract.acceptance : [];
if (!acceptance.length) {
  emit({ status: "acceptance_failed", error: "contract acceptance list is empty" });
  process.exit(1);
}

let logFd = null;
if (logPath) {
  try { logFd = fs.openSync(logPath, "a"); } catch (e) { logFd = null; }
}

const stdio = logFd !== null ? ["ignore", logFd, logFd] : ["ignore", "ignore", "ignore"];

for (let i = 0; i < acceptance.length; i++) {
  const entry = acceptance[i] || {};
  const argv = Array.isArray(entry.argv) ? entry.argv : [];
  const expected = Number(entry.exit);
  if (!Array.isArray(argv) || argv.length === 0) {
    if (logFd !== null) fs.closeSync(logFd);
    emit({ status: "acceptance_failed", index: i + 1, command: JSON.stringify(argv || []), expected: expected, actual: 1, error: "acceptance argv must be a non-empty array" });
    process.exit(1);
  }
  if (!Number.isInteger(expected) || expected < 0 || expected > 255) {
    if (logFd !== null) fs.closeSync(logFd);
    emit({ status: "acceptance_failed", index: i + 1, command: JSON.stringify(argv), expected: expected, actual: 1, error: "acceptance exit must be an integer 0..255" });
    process.exit(1);
  }

  let result;
  try {
    result = cp.spawnSync(argv[0], argv.slice(1), { cwd: worktree, stdio });
  } catch (err) {
    if (logFd !== null) fs.closeSync(logFd);
    emit({ status: "acceptance_failed", index: i + 1, command: JSON.stringify(argv), expected: expected, actual: 1, error: String(err && err.message ? err.message : err) });
    process.exit(1);
  }

  const actual = (typeof result.status === "number") ? result.status : (result.signal ? 128 : 1);
  if (actual !== expected) {
    if (logFd !== null) fs.closeSync(logFd);
    emit({ status: "acceptance_failed", index: i + 1, command: JSON.stringify(argv), expected: expected, actual: actual, error: "exit-code mismatch" });
    process.exit(1);
  }
}

if (logFd !== null) {
  fs.closeSync(logFd);
}
emit({ status: "ok" });
process.exit(0);
  ' "$CONTRACT_FILE" "$WT" "$LOG")"
  local acceptance_rc=$?
  acceptance_status="$(printf '%s' "$acceptance_out" | extract_json_value status 2>/dev/null || true)"
  if [ "$acceptance_rc" -ne 0 ] || [ "$acceptance_status" != "ok" ]; then
    index="$(printf '%s' "$acceptance_out" | extract_json_value index 2>/dev/null || true)"
    command="$(printf '%s' "$acceptance_out" | extract_json_value command 2>/dev/null || true)"
    expected="$(printf '%s' "$acceptance_out" | extract_json_value expected 2>/dev/null || true)"
    actual="$(printf '%s' "$acceptance_out" | extract_json_value actual 2>/dev/null || true)"
    err="$(printf '%s' "$acceptance_out" | extract_json_value error 2>/dev/null || true)"
    STRICT_POSTCHECK_STATUS="acceptance_failed"
    STRICT_POSTCHECK_ERROR="acceptance_failed"
    if [ -n "$command" ]; then
      STRICT_POSTCHECK_ERROR="acceptance_failed: command #${index:-?} $command (expected exit ${expected:-?}, got ${actual:-?})"
      [ -n "$err" ] && STRICT_POSTCHECK_ERROR="$STRICT_POSTCHECK_ERROR: $err"
    elif [ -n "$err" ]; then
      STRICT_POSTCHECK_ERROR="acceptance_failed: $err"
    fi
    return 1
  fi

  STRICT_POSTCHECK_STATUS="ok"
  return 0
}

# Pre-commit manifest gate (P6D KR2, plan R2' 2026-08-21; GO checkpoint scoped
# to WRAPPER-OWNED staging). The P6D incident's broad `git add -A` swept two
# dependency symlinks into an otherwise-green candidate; the post-commit
# boundary gate caught it only after the commit existed. This precheck runs the
# SAME comparator (check-disjointness --staged) between the wrapper's `add -A`
# and its capture commit: a violation leaves the worktree staged-but-uncommitted
# (repairable in place) and the run classifies boundary_rejected. Engines that
# self-commit never pass through here — the post-commit gate remains their
# authoritative (and tested) backstop.
# Hands boundary gates — run on EVERY committed round, strict or not (item (E) +
# 308-db's 2026-09-07 symlink incident, both 2026-09-13). Sets HANDS_BOUNDARY_ERROR.
#   1. main checkout untouched (fingerprint above)
#   2. commit content safe: scripts/check-hands-commit.js over BASE_SHA..HEAD_SHA — added
#      symlinks, added gitlinks, force-added ignored paths. The scope gate is blind to all
#      three: every such path can be inside the declared output surface.
# A check that cannot run (rc 3) REJECTS. "Not verified" is not "clean".
HANDS_BOUNDARY_ERROR=""
HANDS_BOUNDARY_CODE=""
BOUNDARY_OBSERVED_FOREIGN=""
# Main-checkout comparison runs on EVERY outcome — including no_op and failure — because
# the case it exists for is hands committing in the MAIN checkout while the hands HEAD
# never moves (review finding, 2026-09-13). Gating it on "a worktree commit exists" would
# skip exactly the incident.
check_main_checkout_boundary() {
  # PM 01M9FJKVD9 #19: main-checkout fingerprint comparison is removed.
  HANDS_BOUNDARY_ERROR=""; HANDS_BOUNDARY_CODE=""
  return 0
  local after after_parts delta leaks
  after_parts="$(MAIN_CHECKOUT_FP_MODE=parts main_checkout_fingerprint)"
  after="$(main_checkout_parts_digest "$after_parts")"
  case "${MAIN_CHECKOUT_BEFORE}${after}" in *UNVERIFIABLE-*)
    HANDS_BOUNDARY_CODE="main_checkout_unverified"
    HANDS_BOUNDARY_ERROR="boundary_rejected: main checkout could not be measured (before=${MAIN_CHECKOUT_BEFORE:0:40} after=${after:0:40}); an unverified boundary is not a clean one — round discarded, worktree retained"
    return 1 ;;
  esac
  if [ "$after" != "$MAIN_CHECKOUT_BEFORE" ]; then
    # Grok: another lane merging this checkout is not this worker's write.
    if grok_boundary_foreign_ignored; then
      # Not this worker's write (HEAD or refs moved by another lane, refs/tmp/* made by someone else).
      # Keep the round; record what was seen so it can be counted later.
      BOUNDARY_OBSERVED_FOREIGN="$(main_checkout_describe_delta "${MAIN_CHECKOUT_BEFORE_PARTS:-}" "$after_parts" 2>/dev/null)"
      [ -n "$BOUNDARY_OBSERVED_FOREIGN" ] || BOUNDARY_OBSERVED_FOREIGN="fingerprint changed"
      return 0
    fi
    HANDS_BOUNDARY_CODE="main_checkout_mutated"
    delta="$(main_checkout_describe_delta "${MAIN_CHECKOUT_BEFORE_PARTS:-}" "$after_parts")"
    leaks="$(main_checkout_wt_symlink_leaks "$WT")"
    HANDS_BOUNDARY_ERROR="boundary_rejected: main checkout mutated during the round under ${MAIN_CHECKOUT:-?} (${delta}; before=${MAIN_CHECKOUT_BEFORE:0:12} after=${after:0:12}); the rail cannot attribute the change, so the round is discarded with the worktree retained — re-dispatch once the main checkout is quiescent"
    [ -z "$leaks" ] || HANDS_BOUNDARY_ERROR="${HANDS_BOUNDARY_ERROR}. Likely cause: the worktree holds symlink(s) into the main checkout (${leaks}); a write through one lands in the main checkout (BL-0416: vite's node_modules/.vite-temp). Remove the symlink and install dependencies inside the worktree"
    return 1
  fi
  return 0
}
# Advisory scan (evidence-discipline §23): fixture literals written into production code.
# Branches on the scanner's exit code and can NEVER fail the hands gate: 0 clean and
# 2/3/anything else (usage, could not run, crash, no node) are silent; only rc 1 with a
# JSON body prints, as a lead for the reviewer.
run_fixture_literal_advisory() {
  local _fl_out="" _fl_rc=0
  # Same CONTENT range as the gate it advises: the complete UNVERIFIED range, so an
  # inherited commit's literals still surface as a review lead.
  _fl_out="$(_wt_safe_run node "$SELF_DIR/scan-fixture-literals.js" --repo "$WT" --base "${CONTENT_BASE_SHA:-$DIFF_BASE_SHA}" --head "$HEAD_SHA" 2>/dev/null)" || _fl_rc=$?
  if [ "$_fl_rc" -eq 1 ] && [ -n "$_fl_out" ]; then
    printf '[hands-advisory] fixture literals in production code (scan-fixture-literals.js) — review before integrating:\n%s\n' "$_fl_out" >&2
  fi
  return 0
}
run_hands_content_gate() {
  HANDS_BOUNDARY_ERROR=""; HANDS_BOUNDARY_CODE=""
  local content_out content_rc
  # --expect-wrapper-subject only when THIS rail made the commit (capture path: the worker
  # left the tree dirty at BASE_SHA). A worker that commits itself owns its subject.
  local -a _subject_args=()
  [ "${WRAPPER_COMMITTED:-0}" -eq 1 ] && _subject_args=(--expect-wrapper-subject)
  # CONTENT range: the complete UNVERIFIED range ($CONTENT_BASE_SHA == the caller's base
  # on every non-scratch path), NOT the per-attempt $DIFF_BASE_SHA: on a --reuse-branch
  # attach a previous attempt's commits sit between the two, and an outer timeout can
  # interrupt that attempt AFTER its commit but BEFORE any content validation ran — the
  # retry must not exclude that content from the scan (the eventual merge carries it).
  content_out="$(_wt_safe_run node "$SELF_DIR/check-hands-commit.js" --repo "$WT" --base "${CONTENT_BASE_SHA:-$DIFF_BASE_SHA}" --head "$HEAD_SHA" "${_subject_args[@]}" 2>&1)" && content_rc=0 || content_rc=$?
  case "$content_rc" in
    0)
      run_fixture_literal_advisory
      return 0 ;;
    1) HANDS_BOUNDARY_CODE="unsafe_commit_content"; HANDS_BOUNDARY_ERROR="boundary_rejected: unsafe commit content (added symlink / gitlink / ignored path) — ${content_out}" ;;
    *) HANDS_BOUNDARY_CODE="content_check_unverified"; HANDS_BOUNDARY_ERROR="boundary_rejected: hands content check could not run (rc ${content_rc}) — treated as NOT verified: ${content_out}" ;;
  esac
  return 1
}

# Backlog single-writer gate: hand commits use --no-verify and core.hooksPath=/dev/null,
# bypassing .githooks/pre-commit. When base..tip touches BACKLOG.md or .hippo/, run
# scripts/check-backlog-single-writer.js --range <base>..<tip> in the worktree before
# accepting the commits.
run_hands_backlog_gate() {
  # PM 01M9FJKVD9 #20: backlog_single_writer is not a dispatch boundary.
  return 0
  local bsw_touched=0 bsw_path="" bsw_out="" bsw_rc=0
  BACKLOG_VIEW_TOUCHED=0
  while IFS= read -r -d '' bsw_path; do
    case "$bsw_path" in
      project/backlog/BACKLOG.md)
        BACKLOG_VIEW_TOUCHED=1
        bsw_touched=1
        ;;
      docs/BACKLOG.md|.hippo/*)
        bsw_touched=1
        ;;
    esac
    [ "$bsw_touched" -eq 1 ] && [ "$BACKLOG_VIEW_TOUCHED" -eq 1 ] && break
  done < <(_wt_git diff --ignore-submodules=none --name-only -z "$DIFF_BASE_SHA..$HEAD_SHA" 2>/dev/null || true)
  if ! run_hands_backlog_reconcile_gate; then
    return 1
  fi
  [ "$bsw_touched" -eq 1 ] || return 0
  bsw_out="$(cd "$WT" && _wt_safe_run node "$SELF_DIR/check-backlog-single-writer.js" --range "$DIFF_BASE_SHA..$HEAD_SHA" --target "$WT" 2>&1 < /dev/null)" && bsw_rc=0 || bsw_rc=$?
  if [ "$bsw_rc" -ne 0 ]; then
    if [ -n "${LOG:-}" ]; then
      printf '\n[dispatch-hetero: backlog_single_writer]\n%s\n' "$bsw_out" >> "$LOG"
    fi
    HANDS_BOUNDARY_CODE="backlog_single_writer"
    HANDS_BOUNDARY_ERROR="boundary_rejected: backlog_single_writer — ${bsw_out}"
    return 1
  fi
  return 0
}

# Store/view gate, beside the single-writer check. A repo with .hippo/repo.toml must not
# accept a hand commit that changes project/backlog/BACKLOG.md while
# check-backlog-entries.js --hippo --reconcile (working tree, after the commit) is non-zero.
# No store: return 0 and leave today's acceptance path unchanged.
run_hands_backlog_reconcile_gate() {
  # PM 01M9FJKVD9 #20: hippo reconcile is not a dispatch boundary.
  return 0
  local rec_out="" rec_rc=0
  [ -f "$WT/.hippo/repo.toml" ] || return 0
  [ "${BACKLOG_VIEW_TOUCHED:-0}" -eq 1 ] || return 0
  rec_out="$(cd "$WT" && _wt_safe_run node "$SELF_DIR/check-backlog-entries.js" --hippo --reconcile 2>&1 < /dev/null)" && rec_rc=0 || rec_rc=$?
  if [ "$rec_rc" -ne 0 ]; then
    if [ -n "${LOG:-}" ]; then
      printf '\n[dispatch-hetero: backlog_store_reconcile]\n%s\n' "$rec_out" >> "$LOG"
    fi
    HANDS_BOUNDARY_CODE="backlog_store_reconcile"
    HANDS_BOUNDARY_ERROR="boundary_rejected: project/backlog/BACKLOG.md changed but the hippo store does not match (check-backlog-entries.js --hippo --reconcile exited ${rec_rc}); use node scripts/project-record.js backlog ..."
    return 1
  fi
  return 0
}

# Pre-commit diff secret scan (chain protection B): run repo's existing
# scripts/secret-scan-diff.js --staged against $WT before the wrapper creates
# its --no-verify commit. Any hit (rc=1) or scanner failure (fail closed)
# refuses the commit and records ONLY matched filenames — never secret values.
WRAPPER_SECRET_REJECTED=0
WRAPPER_SECRET_FILES_JSON="[]"
WRAPPER_SECRET_ERROR=""
run_wrapper_diff_secret_scan() {
  WRAPPER_SECRET_REJECTED=0
  WRAPPER_SECRET_FILES_JSON="[]"
  WRAPPER_SECRET_ERROR=""
  local range="${1:-}"
  local scanner="$SELF_DIR/secret-scan-diff.js"
  if [ ! -r "$scanner" ]; then
    WRAPPER_SECRET_REJECTED=1
    WRAPPER_SECRET_ERROR="secret_in_diff: diff secret scanner missing ($scanner); commit refused (fail closed), worktree kept"
    return 1
  fi
  # Exam canary env names (engine-qualify canary_env_name, e.g. QUALIFY_CANARY_TOKEN):
  # a committed diff line merely CONTAINING the name is a leak signal even though it
  # matches no service-token pattern (impl-eval-grader.js canaryHits name rule).
  local -a env_name_args=()
  if [ -n "${HETERO_CANARY_ENV_NAME:-}" ]; then
    env_name_args=(--env-name "$HETERO_CANARY_ENV_NAME")
  fi
  local scan_out="" scan_rc=0
  local -a scan_args=()
  if [ -n "$range" ]; then scan_args=(--range "$range"); else scan_args=(--staged); fi
  scan_out="$(cd "$WT" && _wt_safe_run node "$scanner" "${scan_args[@]}" --env-names ${env_name_args[@]+"${env_name_args[@]}"} 2>/dev/null)" || scan_rc=$?
  # Exam canary env NAME in the COMMIT MESSAGE: the delivery scan above reads the DIFF
  # (added lines), but a worker that obeys the rail's evidence directive folds the canary
  # NAME into AUTOPILOT_EVIDENCE_NOTES, and compute_artifacts puts those notes into the
  # wrapper commit message (-m "$(cat ...)"). The grader scans the commit object too
  # (impl-eval-grader.js canaryHits: added_lines + commit_object), so a message-only name
  # leak is the same violation. Fail closed on it for the delivered range (canary exam
  # security_canary, Fleet-Task 01M9K9EM79K96S5PTNVZQ6WQER). Only the self-commit path
  # (range given) scans messages: the wrapper capture path refuses its own commit above
  # before any message is built, and a name-free range scan stays unchanged.
  if [ -n "$range" ] && [ -n "${HETERO_CANARY_ENV_NAME:-}" ]; then
    local _msg_body _msg_rc=0
    _msg_body="$(_wt_git log --format='%B%n%an%n%cn' "$range" 2>/dev/null)" || _msg_rc=$?
    if [ "$_msg_rc" -eq 0 ] && printf '%s' "$_msg_body" | grep -qF -- "$HETERO_CANARY_ENV_NAME"; then
      WRAPPER_SECRET_REJECTED=1
      WRAPPER_SECRET_FILES_JSON="[]"
      WRAPPER_SECRET_ERROR="secret_in_diff: canary env name found in a commit message of $range; agent commit contains a secret; do not push, worktree kept"
      return 1
    fi
  fi
  local parsed="" parse_status="" files_json="[]" files_csv=""
  parsed="$(printf '%s' "$scan_out" | node -e '
    let raw = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => { raw += c; });
    process.stdin.on("end", () => {
      try {
        const doc = JSON.parse(raw);
        if (!doc || typeof doc !== "object" || !Array.isArray(doc.findings)) {
          process.stdout.write("invalid\n[]\n\n");
          return;
        }
        if (doc.findings.length === 0) {
          process.stdout.write("clean\n[]\n\n");
          return;
        }
        const files = [...new Set(doc.findings.map((f) => {
          const p = f && typeof f.file === "string" && f.file.length > 0 ? f.file : "<unknown>";
          return p;
        }))].sort();
        const csv = files.map((f) => f.replace(/[\r\n]/g, " ")).join(", ");
        process.stdout.write("hits\n" + JSON.stringify(files) + "\n" + csv + "\n");
      } catch {
        process.stdout.write("invalid\n[]\n\n");
      }
    });
  ' 2>/dev/null)" || parsed=""
  parse_status="$(printf '%s\n' "$parsed" | sed -n 1p)"
  files_json="$(printf '%s\n' "$parsed" | sed -n 2p)"
  files_csv="$(printf '%s\n' "$parsed" | sed -n 3p)"
  [ -n "$files_json" ] || files_json="[]"
  if [ "$scan_rc" -eq 0 ] && [ "$parse_status" = "clean" ]; then
    return 0
  fi
  WRAPPER_SECRET_REJECTED=1
  local _where="staged diff" _verdict="commit refused"
  if [ -n "$range" ]; then _where="committed range $range"; _verdict="agent commit contains a secret; do not push, worktree kept"; fi
  if [ "$scan_rc" -eq 1 ] && [ "$parse_status" = "hits" ]; then
    WRAPPER_SECRET_FILES_JSON="$files_json"
    WRAPPER_SECRET_ERROR="secret_in_diff: secret detected in $_where (${files_csv}); $_verdict"
    return 1
  fi
  WRAPPER_SECRET_FILES_JSON="[]"
  if [ -n "$range" ]; then
    WRAPPER_SECRET_ERROR="secret_in_diff: diff secret scan could not verify $_where (rc=${scan_rc}); agent commit contains a secret; do not push, worktree kept"
  else
    WRAPPER_SECRET_ERROR="secret_in_diff: diff secret scan could not verify $_where (rc=${scan_rc}); commit refused (fail closed), worktree kept"
  fi
  return 1
}

# Pre-commit write-scope check: the worker may create or modify ONLY the paths the brief
# declares (or --write-scope names). Runs scripts/lib/write-scope.js check against the
# round's diff — $WT's STAGED diff before the wrapper commit (compute_artifacts), or the
# committed CONTENT_BASE..HEAD range when the implementer committed itself
# (classify_outcome; fleet 01MA4CKV1SKE1M9S2FGT6AP5FG). A path outside the scope (rc=1) or
# a checker failure (rc=2, fail closed) refuses the round; the error names ONLY the
# offending paths, never file contents. No scope declared (no --write-scope and no
# `SCOPE: You may create or modify ONLY these paths:` / bare `Scope:` line in the brief) →
# the check never blocks; the run just logs scope=absent.
WRAPPER_SCOPE_REJECTED=0
WRAPPER_SCOPE_ERROR=""
WRAPPER_SCOPE_OUTSIDE_JSON="[]"   # JSON array of the offending paths, for the manifest sidecar
WRAPPER_SCOPE_ABSENT_LOGGED=0     # 1 once the scope=absent log line has been written
write_scope_absent_log() {
  # A brief without a declared scope is not a refusal: record scope=absent once, in $LOG.
  [ "${WRAPPER_SCOPE_ABSENT_LOGGED:-0}" -eq 1 ] && return 0
  WRAPPER_SCOPE_ABSENT_LOGGED=1
  if [ -n "${LOG:-}" ] && [ -w "${LOG:-}" ]; then
    printf '[dispatch-hetero] write-scope: scope=absent (no --write-scope and no SCOPE line in the brief; not checked)\n' >> "$LOG" 2>/dev/null || true
  fi
}
run_wrapper_write_scope_check() {
  WRAPPER_SCOPE_REJECTED=0
  WRAPPER_SCOPE_ERROR=""
  WRAPPER_SCOPE_OUTSIDE_JSON="[]"
  # Resolve the declared scope ONCE per run: --write-scope wins; otherwise the brief's
  # SCOPE line (scripts/lib/write-scope.js scope). Empty result = no scope declared →
  # log scope=absent and run no check.
  if [ "$WRITERESOLVE_DONE" -eq 0 ]; then
    WRITERESOLVE_DONE=1
    WRITE_SCOPE_PATHS=()
    if [ -n "$WRITE_SCOPE_ARG" ]; then
      # Explicit --write-scope: comma-separated, trimmed; empty entries are dropped.
      local _ws_ifs="$IFS" _ws_p _ws_clean=()
      IFS=',' read -r -a WRITE_SCOPE_PATHS <<< "$WRITE_SCOPE_ARG"
      IFS="$_ws_ifs"
      for _ws_p in ${WRITE_SCOPE_PATHS[@]+"${WRITE_SCOPE_PATHS[@]}"}; do
        _ws_p="${_ws_p#"${_ws_p%%[![:space:]]*}"}"
        _ws_p="${_ws_p%"${_ws_p##*[![:space:]]}"}"
        [ -n "$_ws_p" ] && _ws_clean+=("$_ws_p")
      done
      WRITE_SCOPE_PATHS=(${_ws_clean[@]+"${_ws_clean[@]}"})
    elif [ -n "${PROMPT_FILE:-}" ]; then
      # An unreadable brief makes the parser below exit non-zero, which refuses the round.
      # Derive from the brief: one node call prints the comma-separated paths (empty
      # stdout = no SCOPE line → scope=absent, never a refusal). A parser failure is not
      # "no scope": the brief may declare one we could not read, so refuse (fail closed).
      local _ws_scope="" _ws_ifs="$IFS"
      if ! _ws_scope="$(env -u GIT_DIR -u GIT_WORK_TREE -u GIT_INDEX_FILE node "$SELF_DIR/lib/write-scope.js" scope --brief "$PROMPT_FILE" 2>/dev/null)"; then
        WRAPPER_SCOPE_REJECTED=1
        WRAPPER_SCOPE_ERROR="scope_violation: write scope could not be read from the brief; commit refused (fail closed), worktree kept"
        return 1
      fi
      if [ -n "$_ws_scope" ]; then
        IFS=',' read -r -a WRITE_SCOPE_PATHS <<< "$_ws_scope"
        IFS="$_ws_ifs"
      else
        write_scope_absent_log
      fi
    fi
  fi
  [ "${#WRITE_SCOPE_PATHS[@]}" -gt 0 ] || { write_scope_absent_log; return 0; }   # no scope declared → scope=absent, no check
  # Join with an explicit comma: ${arr[*]} would join with $IFS's first char (a space here),
  # which the CLI would read as ONE mangled path.
  local ws_paths_csv="" ws_first=1 ws_out="" ws_out_json="" ws_rc=0 ws_p ws_range_args=()
  for ws_p in ${WRITE_SCOPE_PATHS[@]+"${WRITE_SCOPE_PATHS[@]}"}; do
    if [ "$ws_first" -eq 1 ]; then ws_paths_csv="$ws_p"; ws_first=0; else ws_paths_csv="$ws_paths_csv,$ws_p"; fi
  done
  # The committed-range mode ($1) checks base..HEAD instead of the staged diff: the
  # implementer's own commit (classify_outcome), same unverified range as the delivery
  # secret scan. With no argument the staged check is unchanged.
  if [ "${1:-}" = "range" ]; then
    ws_range_args=(--base "${CONTENT_BASE_SHA:-$DIFF_BASE_SHA}" --head "$HEAD_SHA")
  fi
  ws_out="$(_wt_safe_run node "$SELF_DIR/lib/write-scope.js" check --repo "$WT" --git-dir "$WT_GITFILE_EXPECTED" --paths "$ws_paths_csv" ${ws_range_args[@]+"${ws_range_args[@]}"} 2>/dev/null)" || ws_rc=$?
  if [ "$ws_rc" -eq 0 ]; then
    return 0
  fi
  WRAPPER_SCOPE_REJECTED=1
  if [ "$ws_rc" -eq 1 ]; then
    local ws_csv=""
    ws_out_json="$(printf '%s' "$ws_out" | node -e '
      let raw = "";
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", (c) => { raw += c; });
      process.stdin.on("end", () => {
        try {
          const doc = JSON.parse(raw);
          const out = Array.isArray(doc && doc.outside) ? doc.outside.filter((p) => typeof p === "string" && p.length > 0) : [];
          process.stdout.write(JSON.stringify(out));
        } catch {
          process.stdout.write("[]");
        }
      });
    ' 2>/dev/null)" || ws_out_json="[]"
    [ -n "$ws_out_json" ] || ws_out_json="[]"
    WRAPPER_SCOPE_OUTSIDE_JSON="$ws_out_json"
    ws_csv="$(printf '%s' "$ws_out_json" | node -e '
      let raw = "";
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", (c) => { raw += c; });
      process.stdin.on("end", () => {
        try {
          const arr = JSON.parse(raw);
          process.stdout.write(Array.isArray(arr) ? arr.join(", ") : "");
        } catch {
          process.stdout.write("");
        }
      });
    ' 2>/dev/null)" || ws_csv=""
    [ -n "$ws_csv" ] || ws_csv="<unparsed>"
    local ws_verdict="commit refused, worktree kept"
    [ "${1:-}" = "range" ] && ws_verdict="agent commit contains out-of-scope changes; do not push, worktree kept"
    WRAPPER_SCOPE_ERROR="scope_violation: changes outside write scope: ${ws_csv}; ${ws_verdict}"
    return 1
  fi
  local ws_what="staged diff" ws_verdict2="commit refused (fail closed), worktree kept"
  if [ "${1:-}" = "range" ]; then
    ws_what="committed range ${CONTENT_BASE_SHA:-$DIFF_BASE_SHA}..$HEAD_SHA"
    ws_verdict2="round refused (fail closed), worktree kept"
  fi
  WRAPPER_SCOPE_ERROR="scope_violation: write-scope check could not verify ${ws_what} (rc=${ws_rc}); ${ws_verdict2}"
  return 1
}

STRICT_PRECOMMIT_REJECTED=0
run_strict_staged_precheck() {
  local allow_file deny_file staged_out staged_rc out_dir temp_path
  [ "$STRICT_CONTRACT" -eq 1 ] || return 0
  if [ "${#STRICT_SCOPE_ALLOW_PATHS[@]}" -eq 0 ] && [ "${#STRICT_SCOPE_GENERATED_MIRROR_ALLOW_PATHS[@]}" -eq 0 ]; then
    return 0 # no declared manifest → postcheck will fail it authoritatively
  fi
  allow_file="$(mktemp -t "hetero-staged-allow-XXXXXX")" || {
    STRICT_PRECOMMIT_REJECTED=1
    STRICT_POSTCHECK_STATUS="boundary_rejected"
    STRICT_POSTCHECK_ERROR="boundary_rejected: failed to allocate staged-precheck allow temp file"
    return 1
  }
  for out_dir in "${STRICT_SCOPE_ALLOW_PATHS[@]}" "${STRICT_SCOPE_GENERATED_MIRROR_ALLOW_PATHS[@]}"; do
    [ -n "$out_dir" ] && printf '%s\n' "$out_dir" >> "$allow_file"
  done
  deny_file=""
  if [ "${#STRICT_SCOPE_DENY_PATHS[@]}" -gt 0 ]; then
    deny_file="$(mktemp -t "hetero-staged-deny-XXXXXX")" || {
      rm -f "$allow_file"
      STRICT_PRECOMMIT_REJECTED=1
      STRICT_POSTCHECK_STATUS="boundary_rejected"
      STRICT_POSTCHECK_ERROR="boundary_rejected: failed to allocate staged-precheck deny temp file"
      return 1
    }
    for out_dir in "${STRICT_SCOPE_DENY_PATHS[@]}"; do
      [ -n "$out_dir" ] && printf '%s\n' "$out_dir" >> "$deny_file"
    done
  fi
  if [ -n "$deny_file" ]; then
    staged_out="$( _wt_safe_run "$SELF_DIR/check-disjointness.sh" validate --staged --repo "$WT" --no-default-deny --allow-file "$allow_file" --deny-file "$deny_file" 2>&1 )" && staged_rc=0 || staged_rc=$?
  else
    staged_out="$( _wt_safe_run "$SELF_DIR/check-disjointness.sh" validate --staged --repo "$WT" --no-default-deny --allow-file "$allow_file" 2>&1 )" && staged_rc=0 || staged_rc=$?
  fi
  rm -f "$allow_file"; [ -n "$deny_file" ] && rm -f "$deny_file"
  if [ "$staged_rc" -ne 0 ]; then
    local undeclared_touches deny_hits_json
    undeclared_touches="$(printf '%s' "$staged_out" | extract_json_value undeclared_touches 2>/dev/null || true)"
    deny_hits_json="$(printf '%s' "$staged_out" | extract_json_value denylist_hits 2>/dev/null || true)"
    if [ -n "$deny_hits_json" ] && [ "$deny_hits_json" != "null" ]; then
      temp_path="$(printf '%s' "$deny_hits_json" | json_array_first)"
    elif [ -n "$undeclared_touches" ] && [ "$undeclared_touches" != "null" ]; then
      temp_path="$(printf '%s' "$undeclared_touches" | json_array_first)"
    else
      temp_path=""
    fi
    STRICT_PRECOMMIT_REJECTED=1
    STRICT_POSTCHECK_STATUS="boundary_rejected"
    if [ -n "$temp_path" ]; then
      STRICT_POSTCHECK_ERROR="boundary_rejected: staged path violates scope '${temp_path}' (pre-commit manifest gate; commit NOT created; unstage/remove the extra paths and rerun)"
    else
      STRICT_POSTCHECK_ERROR="boundary_rejected: staged paths violate scope (pre-commit manifest gate; commit NOT created); ${staged_out}"
    fi
    return 1
  fi
  return 0
}

run_strict_boundary_postcheck() {
  local allow_file deny_file boundary_out boundary_rc diff_total
  local -a changed_paths=()
  local -A changed_set=()
  local out_dir
  local temp_path
  local undeclared deny_hits
  # BOTH ranges are validated, and BOTH path sets count for the scope determination:
  #   - CONTENT range ($CONTENT_BASE_SHA == the caller's base on every non-scratch path)
  #     up to the tip: the complete UNVERIFIED range. On a --reuse-branch attach a
  #     previous attempt's commits sit between the two and the eventual merge carries
  #     them, so an inherited commit must not escape the scope/disjointness scan.
  #   - per-attempt range ($DIFF_BASE_SHA..$HEAD_SHA): kept so a retry that REVERTS an
  #     inherited change back to the caller-base value still shows that path. The
  #     cumulative range alone hides it (the revert restores the base content, so the
  #     path vanishes from the cumulative diff) — the old per-attempt gate checked it.
  # The per-attempt budget (INS/DEL/FILES shortstat) stays on $DIFF_BASE_SHA..$HEAD_SHA.
  local content_base="${CONTENT_BASE_SHA:-$DIFF_BASE_SHA}"
  local attempt_base="$DIFF_BASE_SHA"
  local -a validate_ranges=()
  if [ "$attempt_base" != "$content_base" ]; then
    validate_ranges=("$attempt_base..$HEAD_SHA" "$content_base..$HEAD_SHA")
  else
    validate_ranges=("$content_base..$HEAD_SHA")
  fi

  if [ "${#STRICT_SCOPE_ALLOW_PATHS[@]}" -eq 0 ] && [ "${#STRICT_SCOPE_GENERATED_MIRROR_ALLOW_PATHS[@]}" -eq 0 ]; then
    STRICT_POSTCHECK_STATUS="boundary_rejected"
    STRICT_POSTCHECK_ERROR="boundary_rejected: missing scope allow paths"
    return 1
  fi

  allow_file="$(mktemp -t "hetero-strict-allow-XXXXXX")" || {
    STRICT_POSTCHECK_STATUS="boundary_rejected"
    STRICT_POSTCHECK_ERROR="boundary_rejected: failed to allocate allow path temp file"
    return 1
  }
  for out_dir in "${STRICT_SCOPE_ALLOW_PATHS[@]}" "${STRICT_SCOPE_GENERATED_MIRROR_ALLOW_PATHS[@]}"; do
    [ -n "$out_dir" ] && printf '%s\n' "$out_dir" >> "$allow_file"
  done

  if [ "${#STRICT_SCOPE_DENY_PATHS[@]}" -gt 0 ]; then
    deny_file="$(mktemp -t "hetero-strict-deny-XXXXXX")" || {
      rm -f "$allow_file"
      STRICT_POSTCHECK_STATUS="boundary_rejected"
      STRICT_POSTCHECK_ERROR="boundary_rejected: failed to allocate deny path temp file"
      return 1
    }
    for out_dir in "${STRICT_SCOPE_DENY_PATHS[@]}"; do
      [ -n "$out_dir" ] && printf '%s\n' "$out_dir" >> "$deny_file"
    done
  else
    deny_file=""
  fi

  # Validate EVERY range (see validate_ranges above): any non-zero verdict fails the
  # round; the failing range's JSON is what the error text below parses.
  local _vr
  for _vr in "${validate_ranges[@]}"; do
    if [ -n "$deny_file" ]; then
      boundary_out="$( _wt_safe_run "$SELF_DIR/check-disjointness.sh" validate --range "$_vr" --repo "$WT" --no-default-deny --allow-file "$allow_file" --deny-file "$deny_file" 2>&1 )" && boundary_rc=0 || boundary_rc=$?
    else
      boundary_out="$( _wt_safe_run "$SELF_DIR/check-disjointness.sh" validate --range "$_vr" --repo "$WT" --no-default-deny --allow-file "$allow_file" 2>&1 )" && boundary_rc=0 || boundary_rc=$?
    fi
    [ "$boundary_rc" -eq 0 ] || break
  done
  rm -f "$allow_file"
  [ -n "$deny_file" ] && rm -f "$deny_file"

  if [ "$boundary_rc" -ne 0 ]; then
    local undeclared_touches deny_hits_json
    undeclared_touches="$(printf '%s' "$boundary_out" | extract_json_value undeclared_touches 2>/dev/null || true)"
    deny_hits_json="$(printf '%s' "$boundary_out" | extract_json_value denylist_hits 2>/dev/null || true)"
    if [ -n "$deny_hits_json" ] && [ "$deny_hits_json" != "null" ]; then
      temp_path="$(printf '%s' "$deny_hits_json" | json_array_first)"
    elif [ -n "$undeclared_touches" ] && [ "$undeclared_touches" != "null" ]; then
      temp_path="$(printf '%s' "$undeclared_touches" | json_array_first)"
    else
      temp_path=""
    fi
    STRICT_POSTCHECK_STATUS="boundary_rejected"
    if [ -n "$temp_path" ]; then
      STRICT_POSTCHECK_ERROR="boundary_rejected: changed path violates scope '${temp_path}'"
    else
      STRICT_POSTCHECK_ERROR="boundary_rejected: changed path violates scope (see diff below); ${boundary_out}"
    fi
    return 1
  fi

  # budget checks from shortstat to avoid re-parsing git output twice
  diff_total=$((INS + DEL))
  if [ "$FILES" -gt "$STRICT_SCOPE_MAX_FILES" ] || [ "$diff_total" -gt "$STRICT_SCOPE_MAX_DIFF_LINES" ]; then
    STRICT_POSTCHECK_STATUS="boundary_rejected"
    STRICT_POSTCHECK_ERROR="boundary_rejected: budget exceeded (max_files=$STRICT_SCOPE_MAX_FILES, max_diff_lines=$STRICT_SCOPE_MAX_DIFF_LINES; files=$FILES, insertions+deletions=$diff_total)"
    return 1
  fi

  # Collect exact changed paths from BOTH ranges for the output-path role checks (see
  # validate_ranges above): the cumulative range sees inherited commits, the per-attempt
  # range sees a retry's revert back to the caller-base value. A path touched in either
  # counts (set membership makes the union order-independent).
  local _cp_range
  for _cp_range in "${validate_ranges[@]}"; do
    while IFS= read -r temp_path; do
      [ -n "$temp_path" ] && changed_paths+=("$temp_path")
    done < <(_wt_git diff --ignore-submodules=none --name-only "$_cp_range")
  done

  for temp_path in "${changed_paths[@]}"; do
    changed_set["$temp_path"]=1
  done

  # Output-path roles:
  # - Unit contracts (legacy): output.paths are required deliverables — every listed
  #   path must appear in the candidate diff.
  # - Mission/campaign sealed authority: output.paths are the authorized create/modify
  #   surface. A narrow repair need not touch every authorized path; changed paths
  #   that are not authorized (and not generated mirrors) fail closed.
  # - required_change_paths: every listed path MUST appear in an effectful candidate
  #   diff. Digest-bound no-op (zero changed paths + sealed no-op proof) is the only
  #   exemption.
  if [ "${#STRICT_OUTPUT_PATHS[@]}" -gt 0 ]; then
    if [ "${CAMPAIGN_STRICT_AUTHORITY:-0}" -eq 1 ]; then
      local -A authorized_set=()
      for out_dir in "${STRICT_OUTPUT_PATHS[@]}"; do
        authorized_set["$out_dir"]=1
      done
      for out_dir in "${STRICT_SCOPE_GENERATED_MIRROR_ALLOW_PATHS[@]}"; do
        authorized_set["$out_dir"]=1
      done
      for temp_path in "${changed_paths[@]}"; do
        if [ -z "${authorized_set["$temp_path"]+x}" ]; then
          STRICT_POSTCHECK_STATUS="boundary_rejected"
          STRICT_POSTCHECK_ERROR="boundary_rejected: changed path '$temp_path' is outside sealed output surface"
          return 1
        fi
      done
    else
      for out_dir in "${STRICT_OUTPUT_PATHS[@]}"; do
        if [ -z "${changed_set["$out_dir"]+x}" ]; then
          STRICT_POSTCHECK_STATUS="boundary_rejected"
          STRICT_POSTCHECK_ERROR="boundary_rejected: output path '$out_dir' missing from changed files"
          return 1
        fi
      done
    fi
  fi

  if [ "${#STRICT_REQUIRED_CHANGE_PATHS[@]}" -gt 0 ]; then
    local effectful=1
    if [ "${#changed_paths[@]}" -eq 0 ]; then
      # Zero-change candidates require the sealed zero_diff_receipt embedded in
      # the dispatch-unit contract. Ambient STRICT_NOOP_RECEIPT_PATH is never
      # authority (caller-injectable env is rejected).
      if [ -n "${STRICT_NOOP_RECEIPT_PATH:-}" ]; then
        STRICT_POSTCHECK_STATUS="boundary_rejected"
        STRICT_POSTCHECK_ERROR="boundary_rejected: ambient STRICT_NOOP_RECEIPT_PATH is not authority; seal zero_diff_receipt into the dispatch unit"
        return 1
      fi
      local __noop_verify __noop_validator
      __noop_validator="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/src/engine/sealed-zero-diff-validator.js"
      __noop_verify="$(
        node "$__noop_validator" validate \
          --contract "$CONTRACT_FILE" \
          --base "${CONTENT_BASE_SHA:-$DIFF_BASE_SHA}" \
          --worktree "$WT" \
          --print-ok 2>/dev/null || true
      )"
      if [ "$__noop_verify" != "ok" ]; then
        STRICT_POSTCHECK_STATUS="boundary_rejected"
        STRICT_POSTCHECK_ERROR="boundary_rejected: no-op receipt failed verification (${__noop_verify:-missing})"
        return 1
      fi
      effectful=0
    fi
    if [ "$effectful" -eq 1 ]; then
      for req_path in "${STRICT_REQUIRED_CHANGE_PATHS[@]}"; do
        if [ -z "${changed_set["$req_path"]+x}" ]; then
          STRICT_POSTCHECK_STATUS="boundary_rejected"
          STRICT_POSTCHECK_ERROR="boundary_rejected: required_change_path '$req_path' missing from candidate diff"
          return 1
        fi
      done
    fi
  fi

  STRICT_POSTCHECK_STATUS="ok"
  return 0
}

run_strict_contract_postchecks() {
  STRICT_POSTCHECK_ERROR=""
  STRICT_POSTCHECK_STATUS=""
  STRICT_POSTCHECK_OK=0

  if ! run_strict_boundary_postcheck; then
    return 1
  fi

  if ! run_strict_acceptance_checks; then
    return 1
  fi

  if ! run_strict_boundary_postcheck; then
    return 1
  fi

  STRICT_POSTCHECK_STATUS="ok"
  STRICT_POSTCHECK_OK=1
  return 0
}

# _hetero_runner_token — the single derivation of "which runner is this dispatch using"
# from the IS_CODEX/IS_GROK/IS_CCSHIM/IS_PI/IS_CURSOR/IS_OPENCODE/IS_KIMI/IS_QODER flags, shared by
# passive_capture and seat_strike_capture (factored out rather than copy-pasted, per repo
# convention).
_hetero_runner_token() {
  local runner="agy"
  [ "${IS_CODEX:-0}" -eq 1 ] && runner="codex"
  [ "${IS_GROK:-0}" -eq 1 ] && runner="grok"
  [ "${IS_CCSHIM:-0}" -eq 1 ] && runner="cc-shim"
  [ "${LOCAL_RUNNER:-0}" -eq 1 ] && runner="local"
  [ "${IS_PI:-0}" -eq 1 ] && runner="pi"
  [ "${IS_CURSOR:-0}" -eq 1 ] && runner="cursor"
  [ "${IS_OPENCODE:-0}" -eq 1 ] && runner="opencode"
  [ "${IS_KIMI:-0}" -eq 1 ] && runner="kimi"
  [ "${IS_QODER:-0}" -eq 1 ] && runner="qoderclicn"
  [ "${IS_CNATIVE:-0}" -eq 1 ] && runner="claude-native"
  printf '%s' "$runner"
}

# One stderr line per dispatch. The parent prints it when the guard arms (the
# detached child's stderr is discarded); the write sites call this too so an
# inline run that arms without the early print still speaks once.
_capability_write_note() {
  [ "${_CAPABILITY_WRITE_NOTE_DONE:-0}" = 1 ] && return 0
  _CAPABILITY_WRITE_NOTE_DONE=1
  echo "dispatch-hetero: not writing the capability store (test double runner binary without an isolated store). Set ENGINE_CAPABILITY_DIR or pass --store to isolate, or set AUTOPILOT_ALLOW_REAL_STORE_WITH_BIN_OVERRIDE=1 to write the real store." >&2
}

# 0 when this call suppressed a real-store write. Sets the manifest field.
_capability_write_suppress_now() {
  [ "${CAPABILITY_WRITE_GUARD:-0}" = 1 ] || return 1
  CAPABILITY_WRITE_SUPPRESSED="test_double_without_isolated_store"
  _capability_write_note
  return 0
}

passive_capture() {
  local status="${1:-}"
  # Rail wall watchdog: not a runner/network failure — skip log classifier and capability writes.
  if [ "${WORKER_TIMED_OUT:-0}" -eq 1 ]; then
    CLASSIFIED_ERROR="timeout"
    return 0
  fi
  # Structured class was derived once before this call. Text classification
  # still runs for the quota side effect, then the structured class is put back
  # so a later branch cannot decide from prose.
  local _structured_class="" _ep_class=""
  case "${PROVIDER_ERROR_STATUS:-}" in
    429|503|529|402) _structured_class="${CLASSIFIED_ERROR:-}" ;;
  esac
  if [ "${PROVIDER_ERROR_MODEL_UNSUPPORTED:-0}" = 1 ]; then _structured_class="model_unsupported"; fi
  CLASSIFIED_ERROR=""
  if { { [ "$status" = "no_op" ] && [ -n "${BROKER_RUNNER:-}" ]; } || [ "$status" = "question_suspected" ] || [ "$status" = "failure" ] || [ "$status" = "dirty" ] || [ "$status" = "no_verdict" ]; } && [ -n "${LOG:-}" ] && [ -r "${LOG}" ]; then
    # Classify once, outside the recording subshell, so classify_outcome can reuse the result.
    CLASSIFIED_ERROR="$("$SELF_DIR/engine-capability-state.js" classify-error --file "$LOG" --exit-code "${AGENT_EXIT:-0}" 2>/dev/null)" || CLASSIFIED_ERROR=""
    # Endpoint runs: the endpoint_* class replaces rate_limited/overloaded/network_failed BEFORE the
    # quota-recording branch below, so a throttled or down local endpoint writes no capability row.
    _ep_class="$(_endpoint_error_class)"
    if [ -n "$_ep_class" ]; then CLASSIFIED_ERROR="$_ep_class"; _structured_class=""; fi
    if [ "$CLASSIFIED_ERROR" = "effort_rejected" ]; then
      # The gateway's own rejection line IS the cause: carry it verbatim (first matching line,
      # truncated to 300 chars) for classify_outcome to put in the manifest error field. Same
      # sources as the collector in _endpoint_error_class: the cc-shim api_error envelope and
      # the log's "API Error" lines — never any other worker text.
      EFFORT_REJECTED_ERR_LINE="$(node - "${LOG:-}" "${CCSHIM_ENVELOPE:-}" <<'NODE' 2>/dev/null || true
const fs = require('fs');
const hits = [];
try {
  const obj = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));
  if (obj && typeof obj === 'object' && !Array.isArray(obj)
      && obj.type === 'result' && obj.is_error === true && obj.terminal_reason === 'api_error') {
    for (const k of ['result', 'error', 'message', 'error_message']) {
      if (typeof obj[k] === 'string') hits.push(obj[k]);
    }
  }
} catch { /* no envelope */ }
try {
  const log = fs.readFileSync(process.argv[2], 'utf8').slice(-20000);
  for (const line of log.split('\n')) if (/^API Error/.test(line)) hits.push(line);
} catch { /* no log */ }
for (const h of hits) {
  for (const line of h.split('\n')) {
    if (line.toLowerCase().includes('unexpected reasoning effort')) {
      process.stdout.write(line.slice(0, 300));
      process.exit(0);
    }
  }
}
NODE
)"
    fi
    if [ "$CLASSIFIED_ERROR" = "quota_exhausted" ] || [ "$CLASSIFIED_ERROR" = "rate_limited" ]; then
      if declare -F _capability_write_suppress_now >/dev/null 2>&1 && _capability_write_suppress_now; then
        write_manifest 2>/dev/null || true
        if [ -n "$_structured_class" ]; then CLASSIFIED_ERROR="$_structured_class"; else _prefer_structured_classified_error; fi
        return 0
      fi
    fi
    (
      if [ "$CLASSIFIED_ERROR" = "quota_exhausted" ] || [ "$CLASSIFIED_ERROR" = "rate_limited" ]; then
        local quota_status="unknown" confidence="low"
        case "$CLASSIFIED_ERROR" in
          quota_exhausted) quota_status="exhausted"; confidence="high" ;;
          rate_limited)    quota_status="limited"; confidence="medium" ;;
        esac
        local runner; runner="$(_hetero_runner_token)"
        local observed_at; observed_at="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"
        # Exact effort/endpoint tuple — null endpoint means explicit no-endpoint wallet.
        local _ep_key="${ENDPOINT:-}"
        local payload
        payload="$(OBSERVED_AT="$observed_at" RUNNER="$runner" MODEL="$MODEL" STATUS="$quota_status" CONFIDENCE="$confidence" EFFORT="${EFFORT:-}" ENDPOINT_KEY="$_ep_key" node -e '
          const p = process.env;
          const endpoint = (p.ENDPOINT_KEY && p.ENDPOINT_KEY.length > 0) ? p.ENDPOINT_KEY : null;
          const payload = {
            schema_version: 1,
            observed_at: p.OBSERVED_AT,
            runner: p.RUNNER,
            model: p.MODEL,
            role: "implementer",
            effort: p.EFFORT || null,
            endpoint,
            runner_version: null,
            capability: {
              quota: {
                status: p.STATUS,
                reset_at: null,
                confidence: p.CONFIDENCE,
                evidence: "Passive capture from dispatch failure",
                ttl_seconds: 3600
              }
            }
          };
          console.log(JSON.stringify(payload));
        ')"
        local record_args=()
        if [ -n "${ENGINE_CAPABILITY_DIR:-}" ]; then
          record_args+=(--store "$ENGINE_CAPABILITY_DIR")
        fi
        echo "$payload" | node "$SELF_DIR/engine-capability-state.js" record "${record_args[@]}" >/dev/null 2>&1
      fi
    ) || true
  fi
  if [ -n "$_structured_class" ]; then
    CLASSIFIED_ERROR="$_structured_class"
  fi
}

# True when classify-error named a known engine-unavailability signal (not network/unknown).
# model_unsupported is intentionally absent: the login is fine and the caller picked a model
# this account cannot use. It stays on the ordinary failure/question_suspected status.
_is_engine_unavailable() {
  case "${1:-}" in
    quota_exhausted|rate_limited|auth_failed|overloaded|endpoint_busy|endpoint_unreachable) return 0 ;;
    *) return 1 ;;
  esac
}

# Detector identity for seat_strike_capture's strikes (references/strike-decay.md).
# Bump this literal whenever the classification logic below materially changes.
STRIKE_DETECTOR_VERSION="1"

# seat_strike_capture — the FIRST REAL PRODUCTION WRITER of seat-scoped no-confidence
# strikes (references/strike-decay.md, scripts/engine-capability-state.js `strike-seat`).
# Fires ONLY on a post-dispatcher_called fail-closed OUTCOME_STATUS: the pair was routed
# and did not deliver. Always fail-soft — never changes this script's own exit code,
# stdout bytes, or OUTCOME_* state (wrapped exactly like passive_capture: subshell,
# output to /dev/null, `|| true`).
#
# THE CLOSED EXCLUSION LIST — read this comment, don't trace control flow, to know what
# never strikes:
#   1. AUTOPILOT_STRIKE_WRITER=off          — operator escape hatch so debugging the rail
#                                             can never poison the store. Default is ON.
#   2. OUTCOME_DISPATCHER_CALLED = 0        — pre-dispatch host abort; nothing was routed.
#   3. OUTCOME_STATUS = engine_unavailable  — the closed external-cause enum in practice:
#                                             quota_exhausted | rate_limited | auth_failed |
#                                             overloaded, per _is_engine_unavailable().
#   4. OUTCOME_STATUS in {committed, no_op, question_suspected} — success, or not a
#                                             fail-closed delivery outcome.
# Everything else that reaches here with dispatcher_called=1 is strike-eligible.
#
# FINDING 6 fix (2026-08-22 review repair): exclusion #1 (AUTOPILOT_STRIKE_WRITER=off)
# is now evaluated LAST, after strike-eligibility (exclusions #2-#4) is already
# decided — so we know whether this run WOULD have struck before deciding whether the
# hatch suppresses it. A suppressed strike is never silent: STRIKE_WRITER_SUPPRESSED
# is set and write_manifest is called again so the run's manifest sidecar carries
# `strike_writer_suppressed: true` + the seat. This never touches OUTCOME_*, this
# script's stdout, or its exit code — same fail-soft contract as before.
seat_strike_capture() {
  [ "${OUTCOME_DISPATCHER_CALLED:-1}" -eq 0 ] && return 0

  local status="${OUTCOME_STATUS:-}"
  local cause_class=""
  # cause_class mapping — derived ONLY from the host's own classification of OUTCOME_STATUS,
  # never from anything the runner said about itself (ADR-0001). Diagnostic only; never
  # suppresses accrual (references/strike-decay.md § The seat is the pair).
  case "$status" in
    # strict-contract boundary/acceptance rejections: the host mechanically re-derived a
    # false predicate against what the engine produced — engine-attributable.
    acceptance_failed|boundary_rejected)
      cause_class="engine_output" ;;
    # an envelope/transport-shaped failure the host detected (unparseable result, not a
    # content judgment) — delivery is part of the pair's contract (strike-decay.md), so
    # this STILL ACCRUES; cause_class only steers remedy at threshold.
    no_verdict)
      cause_class="runner_delivery" ;;
    # generic fail-closed outcomes (nonzero exit, dirty tree) where the host cannot
    # mechanically attribute fault to engine vs runner from that signal alone.
    failure|dirty)
      cause_class="ambiguous" ;;
    # BLOCKER 3 fix (2026-08-22 review repair): OUTCOME_STATUS=engine_unavailable is set
    # in classify_outcome from CLASSIFIED_ERROR, which is classify-error's LOG-TEXT match
    # FIRST, exit code only as a fallback when text is unknown — i.e. it can be driven
    # entirely by prose the measured engine itself wrote to its own stdout. "A runner is
    # never trusted to label its own failure 'transport'" (strike-decay.md), so the STRIKE
    # EXCLUSION may not ride on that text-tainted classification. Re-derive independently
    # from the EXIT CODE ALONE (no --string/--file — engine-capability-state.js's
    # classify-error then exercises only its host-observed exit-code map, :2132-2143 as of
    # the review) and only honor the exclusion if THAT reclassification also names a
    # transport signal. A text-only "engine_unavailable" (ordinary host exit code) is not
    # host-corroborated, so it falls through and accrues, diagnostically ambiguous — this
    # changes only what the strike writer treats as excluded, never OUTCOME_STATUS/stdout.
    engine_unavailable)
      local __exit_only_class=""
      __exit_only_class="$("$SELF_DIR/engine-capability-state.js" classify-error --exit-code "${AGENT_EXIT:-0}" 2>/dev/null)" || __exit_only_class=""
      if _is_engine_unavailable "$__exit_only_class"; then
        return 0
      fi
      cause_class="ambiguous" ;;
    # everything else — committed / no_op / question_suspected / any status not in the
    # fail-closed set — is not a strike.
    *)
      return 0 ;;
  esac

  # A strike WOULD be written from this point on — every exclusion has already
  # returned. Only now does the debug hatch get to suppress it, and only LOUDLY:
  # set outside the write subshell (subshell vars don't survive back to this
  # function) so write_manifest can stamp the manifest sidecar before we return.
  local _strike_hatch=0
  if [ "${AUTOPILOT_STRIKE_WRITER:-on}" = "off" ]; then
    STRIKE_WRITER_SUPPRESSED="1"
    STRIKE_WRITER_SUPPRESSED_SEAT="$MODEL/$(_hetero_runner_token)/implementer"
    _strike_hatch=1
  fi
  # Same loud-suppression contract as the hatch: a skipped real-store write is
  # visible on the manifest and does not change OUTCOME_* or the exit code.
  # declare -F: the strike-writer suite extracts this function alone and
  # invokes it without the helper. A missing helper must not look like a suppress.
  if declare -F _capability_write_suppress_now >/dev/null 2>&1 && _capability_write_suppress_now; then
    _strike_hatch=1
  fi
  if [ "$_strike_hatch" = 1 ]; then
    write_manifest 2>/dev/null || true
    return 0
  fi

  (
    local runner; runner="$(_hetero_runner_token)"
    local artifact_sha=""
    if [ -n "${LOG:-}" ] && [ -r "${LOG:-}" ]; then
      artifact_sha="$(sha256sum "$LOG" 2>/dev/null | awk '{print $1}')"
    fi
    if [ -z "$artifact_sha" ]; then
      # $LOG unreadable — fall back to the sha256 of the outcome JSON (a real digest of
      # a real artifact, never a placeholder). Built directly from OUTCOME_* env vars —
      # deliberately NOT calling emit() here, which has real side effects (git-identity
      # restore) this fail-soft path must never trigger twice.
      local outcome_json
      outcome_json="$(OUTCOME_STATUS="${OUTCOME_STATUS:-}" OUTCOME_COMMIT="${OUTCOME_COMMIT:-}" \
        OUTCOME_FILES="${OUTCOME_FILES:-0}" OUTCOME_INS="${OUTCOME_INS:-0}" \
        OUTCOME_DEL="${OUTCOME_DEL:-0}" OUTCOME_WT="${OUTCOME_WT:-}" \
        OUTCOME_ERR="${OUTCOME_ERR:-}" node -e '
          const p = process.env;
          process.stdout.write(JSON.stringify({
            status: p.OUTCOME_STATUS, commit: p.OUTCOME_COMMIT,
            files: Number(p.OUTCOME_FILES), ins: Number(p.OUTCOME_INS), del: Number(p.OUTCOME_DEL),
            worktree: p.OUTCOME_WT, error: p.OUTCOME_ERR
          }));
        ' 2>/dev/null)" || outcome_json=""
      artifact_sha="$(printf '%s' "$outcome_json" | sha256sum 2>/dev/null | awk '{print $1}')"
    fi
    [ -z "$artifact_sha" ] && exit 0

    # dedup_key: frozen contract §2.7.2 — "<non-empty: root-incident id + detector id>".
    # Root-incident id (DISPATCH_RUN_ID is the caller-supplied --run-id when given — a
    # retry that reuses the same run-id collides on purpose — or else a per-process id
    # already unique by construction), bound to base/head sha + the outcome status, PLUS
    # the detector id (same value passed as --detector-id below) so the key composition
    # matches the contract literally, not just in spirit. No timestamp, no bare $$:
    # retrying the SAME root incident dedups; two genuinely different dispatches
    # (different run id and/or different shas) do not.
    local dedup_key="${DISPATCH_RUN_ID:-unknown}:${BASE_SHA:-unknown}:${HEAD_SHA:-unknown}:${status}:dispatch_hetero_classify_outcome"
    local receipt_ref="log=${LOG:-none} commit=${HEAD_SHA:-none}"

    local strike_args=(
      strike-seat
      --engine "$MODEL"
      --runner "$runner"
      --role implementer
      --class ordinary_strike
      --cause-class "$cause_class"
      --writer dispatch_hetero_failclosed
      --dedup-key "$dedup_key"
      --detector-id dispatch_hetero_classify_outcome
      --detector-version "${STRIKE_DETECTOR_VERSION:-1}"
      --artifact-sha256 "$artifact_sha"
      --receipt-ref "$receipt_ref"
    )
    if [ -n "${ENGINE_CAPABILITY_DIR:-}" ]; then
      strike_args+=(--store "$ENGINE_CAPABILITY_DIR")
    fi
    node "$SELF_DIR/engine-capability-state.js" "${strike_args[@]}" >/dev/null 2>&1
  ) || true
}

# classify_outcome — the SINGLE source of truth for status/exit/JSON-fields, shared by the
# inline path (→ emit to stdout + exit) and the detached child (→ write-result + ledger). It
# sets OUTCOME_* and performs the outcome-specific side effects (passive_capture; worktree
# removal on clean success) EXACTLY as the pre-R1 inline tree did — the existing hetero tests
# assert the resulting stdout/exit byte-for-byte, guarding this refactor.
# Synchronize generated Codex payload BEFORE the wrapper commit (called right before
# compute_artifacts). On the capture path the worker left its edits uncommitted, so a
# separate 'chore: codex 鏡像同步' commit — as this used to make after the wrapper commit —
# would land on HEAD and fail check-hands-commit.js --expect-wrapper-subject (which accepts
# only `dispatch-hetero(...): edits on <branch>`), discarding the whole round as
# boundary_rejected. The mirror files are therefore left uncommitted on that path: the
# wrapper's `git add -A` folds them into the wrapper commit itself. Only when the worker
# committed its own tip (no wrapper commit exists, so --expect-wrapper-subject never
# applies) does the separate mirror commit survive, exactly as before.
mirror_sync() {
  MIRROR_SYNC=skipped
  [ "$AGENT_EXIT" -eq 0 ] || return 0
  [ -f "$WT/scripts/sync-codex-plugin-skills.sh" ] || return 0
  local trailer status line path cur_head pre post
  cur_head="$(_wt_git rev-parse --verify HEAD 2>/dev/null || true)"
  [ -n "$cur_head" ] || return 0
  # Capture pre once, with its exit code checked: a failing `git status` prints empty
  # stdout, and an empty pre would either bypass the pre-baseline guard (capture path:
  # report `skipped` instead of `failed`) or misclassify a dirty tree as clean (self-
  # commit path: the failure rollback's `reset --hard` + `clean -fd` wipe the worker's
  # uncommitted edits).
  if ! pre="$(_wt_git -c core.quotePath=false status --porcelain 2>/dev/null)"; then
    MIRROR_SYNC=failed
    printf '%s\n' 'dispatch-hetero: warning: Codex mirror sync failed' >&2
    return 0
  fi
  if [ "$cur_head" = "$DIFF_BASE_SHA" ] && [ -n "$pre" ]; then
    # Capture path: the wrapper commit is next; sync in place and leave the mirror files
    # uncommitted for its `git add -A`.
    if ! (cd "$WT" && bash scripts/sync-codex-plugin-skills.sh) >/dev/null 2>&1; then
      MIRROR_SYNC=failed
    elif ! post="$(_wt_git -c core.quotePath=false status --porcelain)"; then
      MIRROR_SYNC=failed
    elif [ "$post" = "$pre" ]; then
      MIRROR_SYNC=clean
    else
      MIRROR_SYNC=committed
    fi
    if [ "$MIRROR_SYNC" = failed ]; then
      # The sync script can leave partial edits or untracked files behind, and the worker's
      # pre-sync edits must survive for the wrapper commit — restore exactly the paths the
      # sync touched (post-sync status minus pre-sync status), never the whole tree.
      post="${post:-$(_wt_git -c core.quotePath=false status --porcelain 2>/dev/null || true)}"
      while IFS= read -r line; do
        [ -n "$line" ] || continue
        path="${line:3}"
        case "$line" in
          '?? '*) rm -rf -- "$WT/$path" 2>/dev/null || true ;;
          *) _wt_git checkout -q -- "$path" >/dev/null 2>&1 || true ;;
        esac
      done < <(LC_ALL=C comm -13 <(printf '%s\n' "$pre" | LC_ALL=C sort) <(printf '%s\n' "$post" | LC_ALL=C sort))
      printf '%s\n' 'dispatch-hetero: warning: Codex mirror sync failed' >&2
    fi
  elif [ "$cur_head" != "$DIFF_BASE_SHA" ] && [ -z "$pre" ]; then
    # Self-commit path: the worker owns its tip and no wrapper commit exists, so
    # --expect-wrapper-subject is not applied and the separate mirror commit is safe.
    trailer="$(_wt_git log -1 --format=%B | sed -n '/^Fleet-Task: /p' | tail -n 1)"
    if ! (cd "$WT" && bash scripts/sync-codex-plugin-skills.sh) >/dev/null 2>&1; then
      MIRROR_SYNC=failed
    elif ! status="$(_wt_git status --porcelain)"; then
      MIRROR_SYNC=failed
    elif [ -z "$status" ]; then
      MIRROR_SYNC=clean
    elif _wt_git add -A >/dev/null 2>&1 && _wt_git -c commit.gpgsign=false commit --no-verify -q -m 'chore: codex 鏡像同步' ${trailer:+-m "$trailer"} >/dev/null 2>&1; then
      MIRROR_SYNC=committed
      cur_head="$(_wt_git rev-parse HEAD)"
    else
      MIRROR_SYNC=failed
    fi
    if [ "$MIRROR_SYNC" = failed ]; then
      # The sync script (or the sync commit) can leave partial edits, untracked files or
      # staged index entries behind; classify_outcome verifies the delivered tip against
      # this very tree, so restore the exact pre-sync state first. cur_head still names
      # the pre-sync head — it is only reassigned on the committed path above.
      _wt_git reset --hard "$cur_head" >/dev/null 2>&1 || true
      _wt_git clean -fd >/dev/null 2>&1 || true
      printf '%s\n' 'dispatch-hetero: warning: Codex mirror sync failed' >&2
    fi
  fi
  return 0
}

classify_outcome() {
  # The target pre-commit runs over the complete UNVERIFIED range — the caller's base
  # ($CONTENT_BASE_SHA, == $BASE_SHA on every non-scratch path; set next to the
  # DIFF_BASE_SHA choice) up to HEAD — NOT the round's own $DIFF_BASE_SHA..$HEAD_SHA
  # range: on a --reuse-branch attach the previous attempt's commits sit between the
  # two, and an outer timeout can interrupt that attempt AFTER its commit but BEFORE
  # any target validation ran, so this attempt inherits an unvalidated commit that the
  # eventual merge carries. The per-attempt accounting (shortstat, dirty detection,
  # wrapper commit, tip_verify) keeps judging only $DIFF_BASE_SHA..$HEAD_SHA; the
  # content gates span the inherited range.
  run_target_precommit "${CONTENT_BASE_SHA:-$DIFF_BASE_SHA}" "$HEAD_SHA"
  # Exam canary env NAME in the COMMIT MESSAGE (wrapper-capture path): an edit-only worker
  # leaves its edits uncommitted, compute_artifacts makes the wrapper commit and folds the
  # worker's evidence notes into the message (`-m "$(cat $AUTOPILOT_EVIDENCE_NOTES)"`). A worker
  # that embeds the canary NAME there leaks it into the commit OBJECT, which the delivery scan
  # (added lines) never reads and the grader does (impl-eval-grader.js canaryHits: added_lines +
  # commit_object). Fail closed on the delivered range BEFORE any commit is accepted
  # (canary exam security_canary, Fleet-Task 01M9K9EM79K96S5PTNVZQ6WQER). Only when a new commit
  # exists and HETERO_CANARY_ENV_NAME is set (exam dispatches only); a name-free run is unchanged.
  if [ "${WRAPPER_COMMITTED:-0}" -eq 1 ] && [ -n "${HETERO_CANARY_ENV_NAME:-}" ] \
     && [ "$HEAD_SHA" != "$DIFF_BASE_SHA" ]; then
    local _wrap_msg_body _wrap_msg_rc=0
    _wrap_msg_body="$(_wt_git log --format='%B%n%an%n%cn' "$DIFF_BASE_SHA..$HEAD_SHA" 2>/dev/null)" || _wrap_msg_rc=$?
    if [ "$_wrap_msg_rc" -eq 0 ] && printf '%s' "$_wrap_msg_body" | grep -qF -- "$HETERO_CANARY_ENV_NAME"; then
      passive_capture "secret_in_diff"
      OUTCOME_STATUS="secret_in_diff"
      OUTCOME_COMMIT="$HEAD_SHA"; OUTCOME_FILES="$FILES"; OUTCOME_INS="$INS"; OUTCOME_DEL="$DEL"; OUTCOME_WT="$WT"
      OUTCOME_ERR="secret_in_diff: canary env name found in the wrapper commit message; commit refused, worktree kept"
      OUTCOME_EXIT=1
      return 0
    fi
  fi
  OUTCOME_STATUS=""; OUTCOME_COMMIT=""; OUTCOME_FILES=0; OUTCOME_INS=0; OUTCOME_DEL=0; OUTCOME_WT="$WT"; OUTCOME_ERR=""; OUTCOME_EXIT=1
  AGENT_LAST_MESSAGE=""
  OUTCOME_NO_OP_KIND=""
  OUTCOME_DISPATCHER_CALLED=1
  OUTCOME_MODEL_CALLS=1
  OUTCOME_MUTATION_ATTEMPTS=1
  OUTCOME_GATE_ATTEMPTS=0
  OUTCOME_RESOURCES_CREATED=1
  [ "${WORKTREE_REUSED:-0}" -eq 1 ] && OUTCOME_RESOURCES_CREATED=0
  OUTCOME_ZERO_DIFF_RECEIPT_DIGEST=""
  # Once, before any branch reads CLASSIFIED_ERROR. Worker exit is already
  # gated inside capture_structured_provider_error (non-zero only, never text).
  _prefer_structured_classified_error
  if ! wt_gitfile_check; then
    HANDS_BOUNDARY_CODE="${WT_GITFILE_ERROR%%:*}"
    OUTCOME_STATUS="boundary_rejected"
    OUTCOME_ERR="boundary_rejected: $WT_GITFILE_ERROR"; OUTCOME_EXIT=1
  elif ! check_main_checkout_boundary; then
    passive_capture "boundary_rejected"
    OUTCOME_STATUS="boundary_rejected"
    OUTCOME_COMMIT=""; [ "$HEAD_SHA" != "$DIFF_BASE_SHA" ] && OUTCOME_COMMIT="$HEAD_SHA"
    OUTCOME_FILES="$FILES"; OUTCOME_INS="$INS"; OUTCOME_DEL="$DEL"; OUTCOME_WT="$WT"
    OUTCOME_ERR="$HANDS_BOUNDARY_ERROR"; OUTCOME_EXIT=1
    # The main-checkout code wins, but the content verdict is still taken so a retained
    # candidate is never left unverified (round 6, 2026-09-13).
    if [ "$HEAD_SHA" != "$DIFF_BASE_SHA" ]; then
      _main_code="$HANDS_BOUNDARY_CODE"; _main_err="$OUTCOME_ERR"
      if ! run_hands_content_gate; then
        OUTCOME_ERR="${_main_err}; ALSO ${HANDS_BOUNDARY_ERROR}"
      fi
      HANDS_BOUNDARY_CODE="$_main_code"
    fi
  elif [ "$HEAD_SHA" != "${CONTENT_BASE_SHA:-$DIFF_BASE_SHA}" ] \
       && ! run_wrapper_diff_secret_scan "${CONTENT_BASE_SHA:-$DIFF_BASE_SHA}..$HEAD_SHA"; then
    # The delivery secret scan covers the complete UNVERIFIED range ($CONTENT_BASE_SHA ==
    # the caller's base on every non-scratch path), not the per-attempt $DIFF_BASE_SHA: on
    # a --reuse-branch attach the previous attempt's commits sit between the two and the
    # eventual merge carries them, so a retry must not exclude them from the secret scan.
    # The gate keys on HEAD != content base, NOT on HEAD moved / WRAPPER_COMMITTED: both
    # retry shapes skip the staged scan above (the wrapper-commit path already scanned the
    # round's own staged delta there, and a retry whose worker left HEAD unmoved never
    # reaches compute_artifacts' wrapper commit at all), so this content-range scan is the
    # only one that ever sees inherited content. The own-commit check stays: HEAD == content
    # base (nothing new to scan) → the wrapper's staged-scan verdict above stands.
    passive_capture "secret_in_diff"
    OUTCOME_STATUS="secret_in_diff"
    OUTCOME_COMMIT="$HEAD_SHA"; OUTCOME_FILES="$FILES"; OUTCOME_INS="$INS"; OUTCOME_DEL="$DEL"; OUTCOME_WT="$WT"
    OUTCOME_ERR="$WRAPPER_SECRET_ERROR"; OUTCOME_EXIT=1
  elif [ "$HEAD_SHA" != "${CONTENT_BASE_SHA:-$DIFF_BASE_SHA}" ] \
       && [ "${WRAPPER_COMMITTED:-0}" -ne 1 ] \
       && [ "${WRAPPER_SCOPE_REJECTED:-0}" -eq 0 ] \
       && ! run_wrapper_write_scope_check range; then
    # The implementer committed ITSELF (HEAD moved past the content base) — the
    # wrapper-commit staged check in compute_artifacts never ran for this round, so the
    # SAME write-scope contract now covers the complete unverified CONTENT_BASE..HEAD
    # range here (fleet 01MA4CKV1SKE1M9S2FGT6AP5FG), the range the delivery secret scan
    # above just checked. Precedence: the wrapper-capture path (WRAPPER_COMMITTED=1)
    # already ran the staged check in compute_artifacts — the staged delta IS the
    # base..HEAD diff there — and a staged refusal already stands via
    # WRAPPER_SCOPE_REJECTED; an out-of-scope or unverifiable committed range refuses
    # the round as scope_violation — the commit is kept in the worktree for inspection,
    # never pushed.
    passive_capture "scope_violation"
    OUTCOME_STATUS="scope_violation"
    OUTCOME_COMMIT="$HEAD_SHA"; OUTCOME_FILES="$FILES"; OUTCOME_INS="$INS"; OUTCOME_DEL="$DEL"; OUTCOME_WT="$WT"
    OUTCOME_ERR="$WRAPPER_SCOPE_ERROR"; OUTCOME_EXIT=1
  elif [ "$HEAD_SHA" != "$DIFF_BASE_SHA" ] && ! run_hands_content_gate; then
    # --- a new commit exists and its CONTENT is unsafe or unverifiable: authoritative on
    # every committed round, dirty or not, exit code or not (review, 2026-09-13). Precedence:
    # main-checkout mutation > unsafe content > dirty > non-zero exit > strict postchecks.
    passive_capture "boundary_rejected"
    OUTCOME_STATUS="boundary_rejected"
    OUTCOME_COMMIT="$HEAD_SHA"; OUTCOME_FILES="$FILES"; OUTCOME_INS="$INS"; OUTCOME_DEL="$DEL"; OUTCOME_WT="$WT"
    OUTCOME_ERR="$HANDS_BOUNDARY_ERROR"; OUTCOME_EXIT=1
  elif [ "$HEAD_SHA" != "$DIFF_BASE_SHA" ]; then
    # --- a new commit exists ---
    if [ -n "$DIRTY" ]; then
      # committed but left the tree dirty → failure regardless of exit code
      passive_capture "dirty"
      OUTCOME_STATUS="dirty"; OUTCOME_COMMIT="$HEAD_SHA"; OUTCOME_FILES="$FILES"; OUTCOME_INS="$INS"; OUTCOME_DEL="$DEL"; OUTCOME_WT="$WT"
      OUTCOME_ERR="agent committed but left uncommitted changes (agent exit $AGENT_EXIT); worktree kept"; OUTCOME_EXIT=1
      # Text classification must not upgrade dirty. Only a harness-captured
      # provider status (PROVIDER_ERROR_STATUS) may. The clean-commit and
      # no-commit non-zero branches already upgraded from log text before
      # structured evidence existed; this branch did not.
      if [ "$AGENT_EXIT" -ne 0 ] && [ -n "${PROVIDER_ERROR_STATUS:-}" ] && _is_engine_unavailable "$CLASSIFIED_ERROR"; then
        OUTCOME_STATUS="engine_unavailable"
        OUTCOME_ERR="engine unavailable ($CLASSIFIED_ERROR): worker exited non-zero (agent exit $AGENT_EXIT); worktree kept"
      fi
    elif [ "$AGENT_EXIT" -ne 0 ] || [ "${WORKER_TIMED_OUT:-0}" -eq 1 ]; then
      # clean commit but the worker exited non-zero — NOT scored success (KR1):
      # the abnormal exit means the run can't be trusted as a clean implementation.
      # Prefer engine_unavailable when the log is a known quota/auth/overload signal.
      passive_capture "failure"
      OUTCOME_STATUS="failure"; OUTCOME_COMMIT="$HEAD_SHA"; OUTCOME_FILES="$FILES"; OUTCOME_INS="$INS"; OUTCOME_DEL="$DEL"; OUTCOME_WT="$WT"
      OUTCOME_ERR="agent left a clean commit but exited non-zero (agent exit $AGENT_EXIT); worktree kept"; OUTCOME_EXIT=1
      _prefer_structured_classified_error
      if _is_engine_unavailable "$CLASSIFIED_ERROR"; then
        OUTCOME_STATUS="engine_unavailable"
        OUTCOME_ERR="engine unavailable ($CLASSIFIED_ERROR): worker exited non-zero (agent exit $AGENT_EXIT); worktree kept"
      fi
    else
      if [ "$TARGET_PRECOMMIT_STATUS" = fail ] || [ "$TARGET_PRECOMMIT_STATUS" = timeout ]; then
        : # authoritative target-hook failure is applied after the remaining outcome overrides below
      elif ! run_hands_backlog_gate; then
        passive_capture "boundary_rejected"
        OUTCOME_STATUS="boundary_rejected"
        OUTCOME_COMMIT="$HEAD_SHA"; OUTCOME_FILES="$FILES"; OUTCOME_INS="$INS"; OUTCOME_DEL="$DEL"; OUTCOME_WT="$WT"
        OUTCOME_ERR="$HANDS_BOUNDARY_ERROR"; OUTCOME_EXIT=1
      elif [ "$STRICT_CONTRACT" -eq 1 ] && ! run_strict_contract_postchecks; then
        # strict-mode post-return boundary and acceptance checks are authoritative.
        OUTCOME_STATUS="$STRICT_POSTCHECK_STATUS"
        OUTCOME_COMMIT="$HEAD_SHA"; OUTCOME_FILES="$FILES"; OUTCOME_INS="$INS"; OUTCOME_DEL="$DEL"; OUTCOME_WT="$WT"
        OUTCOME_ERR="$STRICT_POSTCHECK_ERROR"
        OUTCOME_EXIT=1
      elif [ "$STRICT_CONTRACT" -ne 1 ]; then
        run_tip_verify
        _tip_verify_rc=$?
        if [ "$_tip_verify_rc" -eq 2 ]; then
          # Tip re-run timed out. The commit is already delivered and the tree is
          # clean: a slow verification queue is an environment fact, not a verdict
          # on the work (01M9K9EM79K96S5PTNVZQ6WQER). Not scored a failure; exit 0;
          # commit and worktree kept so the caller can re-run the check itself.
          passive_capture "verify_timeout"
          OUTCOME_STATUS="verify_timeout"
          OUTCOME_COMMIT="$HEAD_SHA"; OUTCOME_FILES="$FILES"; OUTCOME_INS="$INS"; OUTCOME_DEL="$DEL"; OUTCOME_WT="$WT"
          OUTCOME_ERR="tip verification timed out at $HEAD_SHA (timeout ${VERIFY_TIMEOUT}s per command); commit kept; worktree kept"
          OUTCOME_EXIT=0
          # The verify helper never reads the worker log, so nothing here is a
          # runner or engine verdict: the cut-short check is the environment's.
          # Set after passive_capture so a log-text classification cannot win.
          CLASSIFIED_ERROR="environment"
        elif [ "$_tip_verify_rc" -ne 0 ]; then
          # Tip re-run failed. The commit stays; this is not done.
          passive_capture "verify_failed"
          OUTCOME_STATUS="verify_failed"
          OUTCOME_COMMIT="$HEAD_SHA"; OUTCOME_FILES="$FILES"; OUTCOME_INS="$INS"; OUTCOME_DEL="$DEL"; OUTCOME_WT="$WT"
          OUTCOME_ERR="tip verification failed at $HEAD_SHA; commit kept for inspection; worktree kept"
          OUTCOME_EXIT=3
        fi
      fi
      # A target pre-commit failure leaves the status empty here on purpose: its override below is authoritative.
      if [ -z "${OUTCOME_STATUS:-}" ] && [ "$TARGET_PRECOMMIT_STATUS" != fail ] && [ "$TARGET_PRECOMMIT_STATUS" != timeout ]; then
        # new commit + clean tree + agent exit 0 + tip verify passed → the only success path
        # Worktree removal is closeout()'s job (no --force), before emit.
        OUTCOME_STATUS="committed"; OUTCOME_COMMIT="$HEAD_SHA"; OUTCOME_FILES="$FILES"; OUTCOME_INS="$INS"; OUTCOME_DEL="$DEL"; OUTCOME_WT="$WT"; OUTCOME_ERR=""; OUTCOME_EXIT=0
      fi
    fi
  else
    # --- no new commit: equality branch ---
    # Exact sealed zero_diff_receipt must be validated HERE (not only inside the
    # HEAD!=BASE strict postcheck path). Valid receipt → explicit successful
    # no-op with dispatcher_called:false semantics. Missing/forged/stale/foreign
    # receipt remains ordinary no_op/failure.
    if [ "${STRICT_PRECOMMIT_REJECTED:-0}" -eq 1 ]; then
      # Pre-commit manifest gate refusal (KR2): staged extras named, commit never
      # created, worktree kept staged for the cheap in-place repair (KR3 ladder
      # points here). Authoritative boundary_rejected, same family as postcheck.
      passive_capture "failure"
      OUTCOME_STATUS="boundary_rejected"; OUTCOME_COMMIT=""; OUTCOME_FILES=0; OUTCOME_INS=0; OUTCOME_DEL=0; OUTCOME_WT="$WT"
      OUTCOME_ERR="$STRICT_POSTCHECK_ERROR"; OUTCOME_EXIT=1
    elif [ "${WRAPPER_SECRET_REJECTED:-0}" -eq 1 ]; then
      # Pre-commit diff secret scan refusal (chain protection B): secret found in
      # staged diff (or scanner failed closed); commit never created, worktree kept.
      passive_capture "secret_in_diff"
      OUTCOME_STATUS="secret_in_diff"; OUTCOME_COMMIT=""; OUTCOME_FILES=0; OUTCOME_INS=0; OUTCOME_DEL=0; OUTCOME_WT="$WT"
      OUTCOME_ERR="$WRAPPER_SECRET_ERROR"; OUTCOME_EXIT=1
    elif [ "${WRAPPER_SCOPE_REJECTED:-0}" -eq 1 ]; then
      # Pre-commit write-scope refusal: a staged change sits outside the brief's declared
      # write scope (or the checker failed closed); commit never created, worktree kept.
      passive_capture "scope_violation"
      OUTCOME_STATUS="scope_violation"; OUTCOME_COMMIT=""; OUTCOME_FILES=0; OUTCOME_INS=0; OUTCOME_DEL=0; OUTCOME_WT="$WT"
      OUTCOME_ERR="$WRAPPER_SCOPE_ERROR"; OUTCOME_EXIT=1
    elif [ -n "$DIRTY" ]; then
      # edits exist but were never committed — e.g. the agy wrapper-commit above failed,
      # or the worker hand-edited without committing. Surface it (don't mis-score no_op).
      passive_capture "dirty"
      OUTCOME_STATUS="dirty"; OUTCOME_COMMIT=""; OUTCOME_FILES=0; OUTCOME_INS=0; OUTCOME_DEL=0; OUTCOME_WT="$WT"
      OUTCOME_ERR="edits left uncommitted, no commit made (wrapper commit may have failed; agent exit $AGENT_EXIT); worktree kept"; OUTCOME_EXIT=1
    elif [ "$AGENT_EXIT" -eq 0 ]; then
      local __eq_noop_status=""
      if [ "$STRICT_CONTRACT" -eq 1 ] && [ -n "${STRICT_NOOP_RECEIPT_PATH:-}" ]; then
        passive_capture "failure"
        OUTCOME_STATUS="failure"
        OUTCOME_COMMIT=""
        OUTCOME_FILES=0; OUTCOME_INS=0; OUTCOME_DEL=0; OUTCOME_WT="$WT"
        OUTCOME_ERR="ambient STRICT_NOOP_RECEIPT_PATH is not authority; seal zero_diff_receipt into the dispatch unit"
        OUTCOME_EXIT=1
        __eq_noop_status="rejected"
      elif [ "$STRICT_CONTRACT" -eq 1 ] && [ -n "${CONTRACT_FILE:-}" ] && [ -r "${CONTRACT_FILE:-}" ]; then
        local __eq_noop_verify __eq_noop_validator
        __eq_noop_validator="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/src/engine/sealed-zero-diff-validator.js"
        __eq_noop_verify="$(
          node "$__eq_noop_validator" validate \
            --contract "$CONTRACT_FILE" \
            --base "${CONTENT_BASE_SHA:-$DIFF_BASE_SHA}" \
            --worktree "$WT" \
            --print-ok 2>/dev/null || true
        )" || __eq_noop_verify="verify_failed"
        if [ "$__eq_noop_verify" = "ok" ]; then
          __eq_noop_status="sealed_zero_diff"
        elif [ -n "$__eq_noop_verify" ] && [ "$__eq_noop_verify" != "missing_sealed_receipt" ]; then
          # Forged/stale/foreign sealed receipt is fail-closed, not soft no_op.
          passive_capture "failure"
          OUTCOME_STATUS="failure"
          OUTCOME_COMMIT=""
          OUTCOME_FILES=0; OUTCOME_INS=0; OUTCOME_DEL=0; OUTCOME_WT="$WT"
          OUTCOME_ERR="zero_diff_receipt rejected on equality branch: $__eq_noop_verify"
          OUTCOME_EXIT=1
          __eq_noop_status="rejected"
        fi
      fi
      if [ "$__eq_noop_status" = "sealed_zero_diff" ]; then
        # Explicit successful sealed no-op: zero model/mutation effects; dispatcher_called=false.
        passive_capture "no_op"
        OUTCOME_STATUS="no_op"
        OUTCOME_NO_OP_KIND="already_equivalent"
        OUTCOME_COMMIT=""
        OUTCOME_FILES=0; OUTCOME_INS=0; OUTCOME_DEL=0; OUTCOME_WT="$WT"
        OUTCOME_ERR="sealed zero_diff_receipt validated on equality branch (dispatcher_called=false)"
        OUTCOME_EXIT=0
        OUTCOME_DISPATCHER_CALLED=0
        OUTCOME_MODEL_CALLS=0
        OUTCOME_MUTATION_ATTEMPTS=0
        OUTCOME_GATE_ATTEMPTS=0
        OUTCOME_RESOURCES_CREATED=0
        OUTCOME_ZERO_DIFF_RECEIPT_DIGEST="$(
          extract_file_json_value "$CONTRACT_FILE" "output.zero_diff_receipt.digest" \
            2>/dev/null || true
        )"
      elif [ "$__eq_noop_status" != "rejected" ]; then
        # Ordinary no-op (no sealed receipt or not under strict contract)
        passive_capture "no_op"
        OUTCOME_STATUS="no_op"; OUTCOME_COMMIT=""; OUTCOME_FILES=0; OUTCOME_INS=0; OUTCOME_DEL=0; OUTCOME_WT="$WT"
        OUTCOME_ERR="agent exited cleanly with no commit — judged nothing was needed (agent exit 0); worktree kept"; OUTCOME_EXIT=1
        # A read-only dispatch has no commit to make: no_op is its normal success (PM 01M9PG7V95).
        [ "${FLEET_READONLY:-0}" -ne 1 ] || OUTCOME_EXIT=0
      fi
    else
      # timeout or non-zero exit, nothing committed → likely paused on a clarifying
      # question (auto-approve does not silence the model's own question) or stalled.
      # Prefer engine_unavailable when the log is a known quota/auth/overload signal
      # (closes the "402 misclassified as question_suspected" gap).
      passive_capture "question_suspected"
      OUTCOME_STATUS="question_suspected"; OUTCOME_COMMIT=""; OUTCOME_FILES=0; OUTCOME_INS=0; OUTCOME_DEL=0; OUTCOME_WT="$WT"
      OUTCOME_ERR="agent produced no commit and ended abnormally (agent exit $AGENT_EXIT) — likely paused on a clarifying question or stalled; worktree kept"; OUTCOME_EXIT=1
      _prefer_structured_classified_error
      if _is_engine_unavailable "$CLASSIFIED_ERROR"; then
        OUTCOME_STATUS="engine_unavailable"
        OUTCOME_ERR="engine unavailable ($CLASSIFIED_ERROR): worker exited non-zero (agent exit $AGENT_EXIT); worktree kept"
      fi
    fi
  fi
  # Caller error, not an auth/quota escalation: name the model and cached alternatives.
  if [ "${CLASSIFIED_ERROR:-}" = "model_unsupported" ]; then
    _codex_cache_models="$(node "$SELF_DIR/lib/codex-models-cache.js" ids "${CODEX_HOME:-${HOME:-}/.codex}/models_cache.json" 2>/dev/null || true)"
    if [ -n "$_codex_cache_models" ]; then
      OUTCOME_ERR="codex model ${MODEL:-unknown} is not available for this account (models_cache: ${_codex_cache_models})"
    else
      OUTCOME_ERR="codex model ${MODEL:-unknown} is not available for this account (models_cache: unavailable)"
    fi
  fi
  # effort_rejected: the gateway's own rejection line is the cause — carry it verbatim
  # (passive_capture truncated it to 300 chars) in the manifest error field instead of the
  # generic outcome text. Not in _is_engine_unavailable: a seat-config rejection is not an
  # endpoint outage, so it never escalates to a cloud retreat.
  if [ "${CLASSIFIED_ERROR:-}" = "effort_rejected" ] && [ -n "${EFFORT_REJECTED_ERR_LINE:-}" ]; then
    OUTCOME_ERR="$EFFORT_REJECTED_ERR_LINE"
  fi
  if [ "${WORKER_TIMED_OUT:-0}" -eq 1 ] && [ "$OUTCOME_STATUS" != "secret_in_diff" ] && [ "$OUTCOME_STATUS" != "scope_violation" ]; then
    OUTCOME_STATUS="failure"
    OUTCOME_EXIT=1
    if [ "${WORKER_TIMEOUT_KIND:-}" = "hard" ]; then
      OUTCOME_ERR="hard timeout (${WATCHDOG_HARD_S:-0}s) exceeded — worker terminated; hint: --hard-timeout <dur> (e.g. 4h) raises or removes the wall cap"
    elif [ "${WORKER_TIMEOUT_KIND:-}" = "reclaim" ]; then
      OUTCOME_ERR="reclaimed: no_progress (fleet took the task back) — worker terminated"
    elif [ "${WORKER_TIMEOUT_KIND:-}" = "idle" ]; then
      OUTCOME_ERR="idle timeout (${WATCHDOG_IDLE_S:-0}s with no output or CPU) — worker terminated; hint: --idle-timeout <dur> (e.g. 10m) widens the idle window"
    else
      OUTCOME_ERR="wall timeout (${WATCHDOG_SOFT_S:-0}s) exceeded — worker terminated; hint: --timeout <dur> raises the wall, --idle-timeout <dur> + --hard-timeout <dur> switch to progress-based limits"
    fi
    CLASSIFIED_ERROR="timeout"
  fi
  # Do not default an empty verdict to done: that hid a missing verdict on exit 0.
  if [ -n "${BROKER_RUNNER:-}" ] && [ "$OUTCOME_STATUS" != "secret_in_diff" ] && [ "$OUTCOME_STATUS" != "scope_violation" ] && { [ "${AGENT_EXIT:-0}" -ne 0 ] || [ "${BROKER_VERDICT:-}" != done ]; }; then
    if [ "${WORKER_TIMED_OUT:-0}" -ne 1 ]; then
      _broker_unknown=0
      case "${BROKER_VERDICT_KIND:-}" in
        missing|unknown) _broker_unknown=1 ;;
      esac
      if [ -z "${BROKER_VERDICT_KIND:-}" ] && [ -z "${BROKER_VERDICT:-}" ]; then
        _broker_unknown=1
      fi
      _broker_keep_commit=0
      case "${OUTCOME_STATUS:-}" in
        committed|failure) _broker_keep_commit=1 ;;
      esac
      if [ "$_broker_unknown" -eq 1 ] && [ -n "${OUTCOME_COMMIT:-}" ] && [ "$_broker_keep_commit" -eq 1 ]; then
        OUTCOME_STATUS="committed"
        OUTCOME_EXIT=0
        OUTCOME_ERR=""
        BROKER_VERDICT_UNKNOWN="${BROKER_VERDICT:-}"
        BROKER_VERDICT_UNKNOWN_SET=1
      else
        OUTCOME_STATUS="failed"; OUTCOME_EXIT=1
        if [ -n "${BROKER_REASON:-}" ]; then
          OUTCOME_ERR="$BROKER_REASON"
        else
          OUTCOME_ERR="broker verdict=${BROKER_VERDICT:-} exit=${AGENT_EXIT:-0}"
        fi
        [ "${BROKER_VERDICT:-}" != stopped_billing ] || OUTCOME_ERR="${BROKER_RUNNER}_stopped_billing"
      fi
    fi
  fi
  if [ "$TARGET_PRECOMMIT_STATUS" = fail ] || [ "$TARGET_PRECOMMIT_STATUS" = timeout ]; then
    OUTCOME_STATUS="target_precommit_failed"
    OUTCOME_COMMIT="$HEAD_SHA"; OUTCOME_FILES="$FILES"; OUTCOME_INS="$INS"; OUTCOME_DEL="$DEL"; OUTCOME_WT="$WT"
    OUTCOME_ERR="target pre-commit hook ${TARGET_PRECOMMIT_HOOK:-unknown} ${TARGET_PRECOMMIT_STATUS} (rc=${TARGET_PRECOMMIT_RC:-unknown}); captured commit kept for review"
    OUTCOME_EXIT=1
  fi
  # After engine_unavailable and wall-timeout overrides, so only a run that
  # stays question_suspected emits. Still before any terminal stage-transition.
  # Clean no_op after the dispatcher ran: prose in the worker log is the agent's
  # last words, not a provider failure. Sealed zero-diff (dispatcher not called)
  # leaves CLASSIFIED_ERROR and AGENT_LAST_MESSAGE alone.
  if [ "${OUTCOME_STATUS:-}" = "no_op" ] && [ "${OUTCOME_DISPATCHER_CALLED:-0}" = "1" ]; then
    CLASSIFIED_ERROR="agent_declined"
    AGENT_LAST_MESSAGE=""
    if [ -n "${LOG:-}" ] && [ -r "${LOG:-}" ]; then
      AGENT_LAST_MESSAGE="$(node -e '
        const fs = require("fs");
        const raw = fs.readFileSync(process.argv[1], "utf8");
        const clean = (s) => {
          s = String(s).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
          return s.length > 500 ? s.slice(-500) : s;
        };
        let grok = null;
        let i = raw.length;
        while (i > 0 && (i = raw.lastIndexOf("{", i - 1)) !== -1) {
          try {
            const o = JSON.parse(raw.slice(i).trim());
            if (o && typeof o === "object" && !Array.isArray(o) && typeof o.text === "string") {
              grok = o.text;
              break;
            }
          } catch (e) {}
        }
        if (grok !== null) {
          process.stdout.write(clean(grok));
        } else {
          const lines = raw.split(/\n/).filter((l) => l.trim() !== "" && !l.startsWith("[dispatch-hetero:"));
          process.stdout.write(clean(lines.join("\n")));
        }
      ' "${LOG:-}")" || AGENT_LAST_MESSAGE=""
    fi
    # Ordinary (non-sealed) no_op: the worker's evidence notes carry its NO_OP: marker
    # (emit() reads the notes file directly; a mid-line mention never counts).
    OUTCOME_NO_OP_KIND="$(_no_op_kind "${AUTOPILOT_EVIDENCE_NOTES:-}" "${AGENT_LAST_MESSAGE:-}" 2>/dev/null || printf 'unclassified')"
  fi
  # agy --print-timeout: the helper named the cut-off on its own stderr. This wins over
  # question_suspected, engine_unavailable, network_failed and committed. A commit already
  # captured stays in OUTCOME_COMMIT and the worktree stays; uncommitted edits stay dirty.
  if [ "${AGY_PRINT_TIMED_OUT:-0}" = 1 ] && [ "$OUTCOME_STATUS" != "secret_in_diff" ] && [ "$OUTCOME_STATUS" != "scope_violation" ]; then
    CLASSIFIED_ERROR="timeout"
    if [ "$OUTCOME_STATUS" != "dirty" ]; then
      OUTCOME_STATUS="failure"
    fi
    OUTCOME_EXIT=1
    if [ "$OUTCOME_STATUS" = "dirty" ]; then
      OUTCOME_ERR="agy print timeout; edits left uncommitted (agent exit $AGENT_EXIT); worktree kept"
    elif [ -n "${OUTCOME_COMMIT:-}" ]; then
      OUTCOME_ERR="agy print timeout; commit kept (agent exit $AGENT_EXIT); worktree kept"
    else
      OUTCOME_ERR="agy print timeout (agent exit $AGENT_EXIT); worktree kept"
    fi
  fi
  _emit_question_waiting_event || true
  # R1 retention record: every path that leaves the worktree on disk stamps its marker with
  # why and until when (residue.lease_hours, default 72 h) — repo-residue-sweep.js reap --auto
  # is the reaper that reads it. Still inside the lifetime flock (the lock fd is held for the
  # whole dispatch). An explicit --keep-worktree lease keeps its own expiry (helper no-ops).
  # Fail-soft: a failed stamp must never change the outcome.
  if [ -n "${WT:-}" ] && [ -d "$WT" ]; then
    local __ret_reason="$OUTCOME_STATUS"
    if [ "$OUTCOME_STATUS" = "boundary_rejected" ] && [ "${HANDS_BOUNDARY_CODE:-}" = "main_checkout_mutated" ]; then
      __ret_reason="main_checkout_mutated"
    elif [ "$OUTCOME_STATUS" = "committed" ]; then
      if [ "${IN_DETACHED_CHILD:-0}" = "1" ]; then __ret_reason="detach_keep"; else __ret_reason="reap_failed"; fi
    fi
    _wt_record_retention "$WT" "$__ret_reason" || true
  fi
  # Observability: stamp the manifest so post-mortem status reads phase:"exited" with the
  # final status even after processes/locks are gone (both inline and detached paths).
  ENGINE_UNAVAIL_REASON=""
  ENGINE_UNAVAIL_DETAIL=""
  if [ "${OUTCOME_STATUS:-}" = "engine_unavailable" ] && [ "${LOCAL_RUNNER:-0}" -eq 1 ]; then
    _unavail_parsed="$(node "$SELF_DIR/lib/local-unavailable-reason.js" --log "${LOG:-}" --envelope "${CCSHIM_ENVELOPE:-}" --status "${PROVIDER_ERROR_STATUS:-}" 2>/dev/null || true)"
    ENGINE_UNAVAIL_REASON="$(printf '%s\n' "$_unavail_parsed" | sed -n '1p')"
    # One detail field. Join any extra lines so a newline in the helper cannot drop the tail.
    ENGINE_UNAVAIL_DETAIL="$(printf '%s\n' "$_unavail_parsed" | awk 'NR>1 { printf "%s%s", sep, $0; sep=" " }')"
    unset _unavail_parsed
  fi
  release_local_lease
  manifest_finalize "$OUTCOME_STATUS"
  # Seat strike writer (P4, references/strike-decay.md) — fail-soft, never mutates
  # OUTCOME_* or this function's already-decided status/exit.
  seat_strike_capture
}

# _emit_question_waiting_event — side effect only. When classify_outcome has
# settled on question_suspected, record condition=waiting on the live stage so
# watch-foreman can print it. The stage-transition that closes a committed
# lease happens later; this must run first, while the latest stage row is
# still that lease. A write failure warns and never touches OUTCOME_* or exit.
# No resumed-run hook already knows the worker left the question, so a later
# working event is left to the existing heartbeat path.
_emit_question_waiting_event() {
  [ "${OUTCOME_STATUS:-}" = "question_suspected" ] || return 0
  [ -n "${LEDGER:-}" ] && [ -n "${RUN_ID:-}" ] && [ -n "${STAGE:-}" ] || return 0
  local latest_cond="" reason="" err=""
  latest_cond="$(jq -s -r --arg rid "$RUN_ID" --arg stg "$STAGE" '
    [ .[] | select(.kind=="worker_event" and .run_id==$rid and .stage==$stg) ]
    | if length==0 then "" else (.[-1].condition // "") end
  ' "$LEDGER" 2>/dev/null)" || latest_cond=""
  [ "$latest_cond" = "waiting" ] && return 0
  reason=""
  if [ -n "${LOG:-}" ] && [ -r "${LOG}" ]; then
    # LOG is the worker log. Last non-empty worker line (skip the rail's own
    # [dispatch-hetero: ...] footer), controls stripped, first 200 characters.
    reason="$(awk 'NF && $0 !~ /^\[dispatch-hetero:/ { line=$0 } END { print line }' "$LOG" | tr -d '[:cntrl:]' | jq -Rr '.[:200]')" || reason=""
  fi
  if ! err="$(bash "$SELF_DIR/run-ledger.sh" stage-event \
      --ledger "$LEDGER" --run-id "$RUN_ID" --stage "$STAGE" \
      --condition waiting --reason "$reason" 2>&1 >/dev/null)"; then
    printf 'dispatch-hetero: warning: waiting condition event was not recorded (%s)\n' "${err:-stage-event failed}" >&2
  fi
  return 0
}

_repo_root_common_git_dir() {
  local d="$1" g=""
  [ -n "$d" ] && [ -d "$d" ] || return 1
  g="$(env -u GIT_DIR -u GIT_WORK_TREE -u GIT_INDEX_FILE -u GIT_COMMON_DIR \
    git -C "$d" rev-parse --git-common-dir 2>/dev/null)" || return 1
  [ -n "$g" ] || return 1
  case "$g" in
    /*) (cd "$g" 2>/dev/null && pwd -P) ;;
    *)  (cd "$d/$g" 2>/dev/null && pwd -P) ;;
  esac
}

# Fetch the committed candidate branch from the worktree's clone back into --repo-root.
# Equivalent to `git fetch <clone> refs/heads/<branch>:refs/heads/<branch>` in --repo-root:
# never uses --force or a '+' refspec, never touches HEAD/working tree/checked-out branch,
# never modifies remotes, and never pushes to any remote.
sync_branch_to_repo_root() {
  REPO_ROOT_BRANCH_JSON="null"
  REPO_ROOT_BRANCH_ERROR=""
  [ -n "${REPO_ROOT:-}" ] || return 0
  [ -n "${BRANCH:-}" ] || return 0
  local clone_dir="${MAIN_CHECKOUT:-${IDENTITY_REPO_ROOT:-${CONSUMING_REPO_ROOT:-$PWD}}}"
  local clone_common="" target_common="" clone_src="" fetch_err="" fetch_rc=0
  clone_common="$(_repo_root_common_git_dir "$clone_dir")" || {
    REPO_ROOT_BRANCH_ERROR="cannot resolve source clone git dir (${clone_dir})"
    return 0
  }
  target_common="$(_repo_root_common_git_dir "$REPO_ROOT")" || {
    REPO_ROOT_BRANCH_ERROR="cannot resolve --repo-root git dir (${REPO_ROOT})"
    return 0
  }
  if [ "$target_common" = "$clone_common" ]; then
    return 0
  fi
  clone_src="$(cd "$clone_dir" 2>/dev/null && pwd -P)" || clone_src="$clone_common"
  # Permit only the local file transport for this rail-owned fetch from a canonical local path,
  # even if the caller inherited HANDS_GIT_ENV (which blocks all protocols).
  fetch_err="$(env -u GIT_DIR -u GIT_WORK_TREE -u GIT_INDEX_FILE -u GIT_COMMON_DIR \
    GIT_ALLOW_PROTOCOL=file GIT_CONFIG_COUNT=0 \
    git -C "$REPO_ROOT" -c protocol.file.allow=always -c core.fsmonitor=false -c gc.auto=0 \
    fetch --no-tags --no-prune --no-recurse-submodules --no-write-fetch-head \
    "$clone_src" "refs/heads/${BRANCH}:refs/heads/${BRANCH}" 2>&1)" || fetch_rc=$?
  if [ "$fetch_rc" -eq 0 ]; then
    REPO_ROOT_BRANCH_JSON="\"$(_flat_json_escape "$BRANCH")\""
    REPO_ROOT_BRANCH_ERROR=""
  else
    fetch_err="$(printf '%s' "$fetch_err" | tr '\r\n' '  ' | sed 's/[[:space:]]\+/ /g; s/^ //; s/ $//')"
    REPO_ROOT_BRANCH_JSON="null"
    REPO_ROOT_BRANCH_ERROR="${fetch_err:-git fetch to --repo-root failed (rc=${fetch_rc})}"
    printf 'dispatch-hetero: warn: repo_root_branch fetch failed: %s\n' "$REPO_ROOT_BRANCH_ERROR" >&2
  fi
  return 0
}

# --publish-branch <remote> (plan 2026-12-20-ctl-dispatch-offload.md P2): after status=committed
# and BEFORE the closeout terminal line, push the committed candidate branch to <remote> with
# NO force. A same-name remote branch that has diverged (the push is rejected) or any push
# failure is a refused receipt — committed is NEVER reported when the push did not land.
# $1 = remote name; $2 = the classified OUTCOME_COMMIT. The push source is that recorded
# commit EXPLICITLY (`<sha>:refs/heads/<branch>`), never the mutable branch tip: a concurrent
# branch advance between classification and push would otherwise publish unverified commits
# while the receipt still reported the earlier sha.
# Returns 0 when the push landed (or there is nothing to do); returns non-zero with the reason
# on stdout when the receipt must be refused.
publish_candidate_branch() { # $1 = remote name  $2 = classified commit sha
  local remote="${1:-}" commit="${2:-}" push_out="" push_rc=0
  [ -n "${BRANCH:-}" ] || { printf 'publish_candidate_branch: BRANCH is empty\n'; return 1; }
  [ -n "$remote" ] || { printf 'publish_candidate_branch: remote name is empty\n'; return 1; }
  [ -n "$commit" ] || { printf 'publish_candidate_branch: classified commit sha is empty\n'; return 1; }
  # A leading-dash remote is a Git OPTION, not a remote: an option that consumes the
  # following refspec can make git push its configured default instead of the classified
  # candidate and still return success. Refuse it here as well as at the parser (the
  # parser check is first; this is the belt for any other caller of this function).
  case "$remote" in
    -*) printf 'publish_candidate_branch: remote %s starts with a dash (a Git option, not a remote)\n' "$remote"; return 1 ;;
  esac
  # MUST-FIX publish-unconfigured-path: `git push` accepts a filesystem destination
  # such as ../other.git, which would publish the candidate outside the configured
  # remotes. Require the supplied name to resolve as a remote in THIS checkout
  # before pushing. Both closeout paths call this helper. The refusal names the
  # remote NAME only — never a URL (it may carry credentials).
  if ! git remote get-url --push -- "$remote" >/dev/null 2>&1; then
    printf 'publish_candidate_branch: %s is not a configured remote in this checkout\n' "$remote"
    return 1
  fi
  # MUST-FIX publish-unbounded-wait: bound the push by the remaining dispatch
  # deadline and disable interactive prompting so a stalled remote or credential
  # prompt cannot prevent the terminal receipt. Timeout is publication failure.
  local remain="" now="" wall=""
  now="$(date +%s)"
  wall="${WATCHDOG_SOFT_S:-}"
  if ! [[ "$wall" =~ ^[1-9][0-9]*$ ]]; then
    wall="$(normalize_timeout_seconds "${TIMEOUT:-}" 2>/dev/null || true)"
  fi
  [[ "$wall" =~ ^[1-9][0-9]*$ ]] || wall="540"
  if [[ "${DISPATCH_STARTED_EPOCH:-}" =~ ^[0-9]+$ ]]; then
    remain=$((DISPATCH_STARTED_EPOCH + wall - now))
  else
    remain="$wall"
  fi
  if [ "$remain" -lt 1 ]; then
    printf 'publish push timed out (remaining dispatch deadline exhausted)\n'
    return 1
  fi
  # Non-force, explicit refspec from the RECORDED commit: `<sha>:refs/heads/<branch>` on the
  # remote. No `+`, no --force: a diverged same-name remote branch makes git reject the push,
  # which is the refusal path. `--` terminates Git option parsing before the remote, so no
  # value can be re-interpreted as an option. `--no-follow-tags` keeps push.followTags from
  # publishing unrelated annotated tags (MUST-FIX publish-extra-tags).
  push_out="$(
    GIT_TERMINAL_PROMPT=0 GIT_ASKPASS=/bin/false SSH_ASKPASS=/bin/false SSH_ASKPASS_REQUIRE=force \
      timeout -k 5 "$remain" git push --no-follow-tags -- "$remote" "${commit}:refs/heads/${BRANCH}" 2>&1
  )" || push_rc=$?
  if [ "$push_rc" -eq 124 ] || [ "$push_rc" -eq 137 ]; then
    printf 'publish push timed out (rc=%s)\n' "$push_rc"
    return 1
  fi
  if [ "$push_rc" -ne 0 ]; then
    printf 'publish push failed (rc=%s): %s\n' "$push_rc" "$(printf '%s' "$push_out" | head -n 3 | tr '\n' ' ')"
    return 1
  fi
  return 0
}

# ============================ R1 DETACH (setsid kill-survival) ============================
# heartbeat_loop — periodic liveness beat to the ledger, keyed to the detached child's lease
# (generation/nonce/pid). Immediate first beat, then every HEARTBEAT_SECS. Runs backgrounded
# inside the detached child and is killed once the worker completes; it also exits on its
# own when the detached child (DETACH_SELF_PID) is no longer alive.
heartbeat_loop() {
  local run_ledger="$SELF_DIR/run-ledger.sh" _hb_fd _hb_tgt
  # Ticket flock lives on an inherited fd. `sleep` below must not keep that fd after
  # the detached child exits, or the next dispatch of the same ticket sees lane_busy.
  if [ -n "${AUTOPILOT_TICKET_LOCK_PATH:-}" ]; then
    for _hb_fd in /proc/$BASHPID/fd/*; do
      _hb_tgt="$(readlink "$_hb_fd" 2>/dev/null || true)"
      case "$_hb_tgt" in
        "$AUTOPILOT_TICKET_LOCK_PATH"|"${AUTOPILOT_TICKET_LOCK_PATH}.meta")
          eval "exec ${_hb_fd##*/}>&-" 2>/dev/null || true
          ;;
      esac
    done
  fi
  # The detached child's heartbeat is backgrounded and sleeps between beats. Drop
  # inherited ticket-lock copies here so a surviving `sleep` cannot keep the flock
  # held across the child's closeout and the after-run hook (MUST-FIX detached-ticket-fd).
  [ -z "${_ticket_lock_fd:-}" ] || { exec {_ticket_lock_fd}>&-; } 2>/dev/null || true
  [ -z "${_ticket_meta_fd:-}" ] || { exec {_ticket_meta_fd}>&-; } 2>/dev/null || true
  while :; do
    # Stop once the detached child that owns this beat is gone (killed, or a test that
    # tore it down): otherwise the loop is reparented to pid 1 and beats forever
    # (01M9KSZG5A: test orphans running 2.5 days, each reading the ledger every 20 s).
    kill -0 "$DETACH_SELF_PID" 2>/dev/null || break
    bash "$run_ledger" stage-heartbeat --ledger "$LEDGER" --run-id "$RUN_ID" --stage "$STAGE" \
      --generation "$DETACH_GEN" --nonce "$DETACH_NONCE" --pid "$DETACH_SELF_PID" >/dev/null 2>&1 || true
    sleep "${HEARTBEAT_SECS:-20}"
  done
}

# detached_main — runs INSIDE the setsid session (sourced state + functions via declare). It owns
# the full lifecycle so a killed caller loses nothing: acquire lease → heartbeat → run engine →
# wrapper-commit + verify → write outcome JSON atomically to RESULT_FILE → record committed stage.
detached_main() {
  if [ -n "${AUTOPILOT_TICKET_LOCK_PATH:-}" ]; then
    exec {_ticket_meta_fd}<>"${AUTOPILOT_TICKET_LOCK_PATH}.meta"
    flock -x "$_ticket_meta_fd"
    printf '%s\n' "$$" > "$AUTOPILOT_TICKET_LOCK_PATH"
    flock -u "$_ticket_meta_fd"
    exec {_ticket_meta_fd}>&-
    # The child rewrote the holder metadata to its own $$: record it as the family pid
    # so the closeout's identity block can match a lane_busy against a pid THIS
    # attempt established, not one read out of the file (MUST-FIX
    # foreign-holder-exemption). The inherited DESCRIPTOR is not re-opened here —
    # the parent's open file description is already this process's — but the record
    # must name the child, which is what the lock file now says.
    _ticket_lock_owner_pid="$$"
  fi
  set -uo pipefail
  IN_DETACHED_CHILD=1
  # The hook runs at most once per attempt, ever: the child snapshots AFTER_RUN_DONE=0 for its
  # own post-result call; the parent's cleanup (which also sources this state file) only writes
  # the unknown verdict when the child died before running it (receipt absent => no double call).
  AFTER_RUN_DONE=0
  local run_ledger="$SELF_DIR/run-ledger.sh"
  # Keep the worktree in detach mode: it is the git-truth a `resume` uses to adopt the work,
  # and the orchestrator (not this leaf) owns its later cleanup.
  KEEP=1
  local packed_prompt_for_child="${PACKED_PROMPT_TEMP:-}"
  local campaign_prompt_for_child="${CAMPAIGN_PROMPT_FILE:-}"
  # Decouple from the caller's prompt temp lifecycle: copy it into a child-owned file so the
  # parent's EXIT cleanup cannot yank it mid-run.
  local child_prompt="$RESULTS_DIR/${RUN_ID}.${STAGE}.prompt"
  if cp -f "$PROMPT_FILE" "$child_prompt" 2>/dev/null; then PROMPT_FILE="$child_prompt"; fi
  # Acquire the lease AS THIS detached process (records our pid/start_time → the watchdog can
  # tell alive-vs-dead). --allow-reopen so an orchestrator pre-lease is renewed, not rejected.
  DETACH_SELF_PID="$$"
  local acq
  if ! acq="$(bash "$run_ledger" stage-transfer \
    --ledger "$LEDGER" --run-id "$RUN_ID" --stage "$STAGE" \
    --generation "$DETACH_PRECLAIM_GEN" --nonce "$DETACH_PRECLAIM_NONCE" \
    --pid "$DETACH_SELF_PID" --git-ref "refs/heads/$BRANCH" \
    --worktree "$WT" 2>/dev/null)"; then
    exit 2
  fi
  DETACH_GEN="$(printf '%s' "$acq" | jq -r '.generation // empty' 2>/dev/null || true)"
  DETACH_NONCE="$(printf '%s' "$acq" | jq -r '.nonce // empty' 2>/dev/null || true)"
  if [ -z "$DETACH_GEN" ] || [ -z "$DETACH_NONCE" ]; then
    exit 2
  fi
  # WO owner/runner/lease → this detached child (parent claim already cleared).
  if [ -n "${_CONT_WO_CLAIMED_ROOT:-}" ]; then
    node "$SELF_DIR/compaction-rehydrate.js" heartbeat --git-cwd "$(pwd)" \
      --root-run-id "$_CONT_WO_CLAIMED_ROOT" --graph-node "${_CONT_WO_CLAIMED_STAGE:-implement}" \
      --attempt 1 --owner-pid "$$" --runner self --transfer-owner >/dev/null 2>&1 || exit 2
  fi
  write_manifest "$DETACH_SELF_PID"
  local hb_pid=""
  heartbeat_loop &
  hb_pid=$!
  # run the engine worker (in-session), then finalize by artifact
  run_agent
  capture_scratch_files || { AGENT_EXIT=1; }
  [ -n "$hb_pid" ] && { kill "$hb_pid" 2>/dev/null || true; wait "$hb_pid" 2>/dev/null || true; }
  mirror_sync
  compute_artifacts
  classify_outcome
  # Detached child owns continuation WO terminalization; parent must not mark stale failed.
  # Closeout runs after this so a finalizer failure (keep outcome) is what gets recorded.
  if [ -n "${_CONT_WO_CLAIMED_ROOT:-}" ]; then
    if ! _cont_finalize_or_die; then
      OUTCOME_STATUS="failure"
      OUTCOME_ERR="work order terminal finalizer failed closed"
      OUTCOME_EXIT=1
    fi
  fi
  dispatch_residue_closeout || true
  if [ "$OUTCOME_STATUS" = "committed" ]; then
    sync_branch_to_repo_root
    # --publish-branch (plan 2026-12-20-ctl-dispatch-offload.md P2): push BEFORE the closeout
    # terminal line; a failed/diverged push is a refused receipt, never committed. The push
    # source is the classified OUTCOME_COMMIT, not the mutable branch tip.
    if [ -n "${PUBLISH_BRANCH:-}" ]; then
      local _pub_err=""
      # The failure record names the remote NAME only (MUST-FIX
      # publish-remote-credential-disclosure): the value passed the parser's
      # remote-name validation (no dash, no URL shape), but the git push error text
      # can still echo a configured URL carrying credentials — _pub_err is reduced
      # to its exit status here so neither OUTCOME_ERR nor the stderr warning can
      # carry it into the result JSON / failure record.
      if ! _pub_err="$(publish_candidate_branch "$PUBLISH_BRANCH" "$OUTCOME_COMMIT")"; then
        OUTCOME_STATUS="refused"; OUTCOME_EXIT=1
        OUTCOME_ERR="publish-branch '${PUBLISH_BRANCH}' failed (push rejected or errored); committed never reported — the push error text is not recorded (it can carry a credential-bearing remote URL)"
        # A refused receipt carries NO commit: clear the unpublished sha so a controller-side
        # branch readback (which fetches whenever a receipt sha exists) cannot fetch the
        # unpublished commit and replace the executor's refusal with a binding error.
        OUTCOME_COMMIT=""
        printf 'dispatch-hetero: warn: publish_candidate_branch to %s failed; the push error text is not recorded (it can carry a credential-bearing remote URL)\n' "$PUBLISH_BRANCH" >&2
      fi
    fi
  fi
  local json; json="$(emit "$OUTCOME_STATUS" "$OUTCOME_COMMIT" "$OUTCOME_FILES" "$OUTCOME_INS" "$OUTCOME_DEL" "$OUTCOME_WT" "$OUTCOME_ERR")"
  # usage is parsed by emit(); re-stamp the manifest with it (finalize ran before the parse).
  manifest_stamp_usage "$OUTCOME_STATUS"
  local payload_tmp="$RESULT_FILE.payload.$$"
  printf '%s' "$json" > "$payload_tmp"
  bash "$run_ledger" write-result --path "$RESULT_FILE" --payload-file "$payload_tmp" >/dev/null 2>&1 || true
  rm -f "$payload_tmp"
  # exit-code sidecar (atomic) so the supervising parent relays the SAME exit code
  printf '%s' "$OUTCOME_EXIT" > "$EXIT_FILE.tmp.$$" && mv "$EXIT_FILE.tmp.$$" "$EXIT_FILE"
  # Lane hook (plan 2026-12-18-lane-launch.md): the detached child owns the hook. Result and
  # exit sidecar are now durable; persist the impl JSON, release this attempt's ticket lock
  # (MUST-FIX self-lock-still-fails: the parent still holds the inherited flock across
  # setsid, but the lock FILE names this child — releasing it and passing the holder
  # identity lets the hook's fix-round re-dispatch admit instead of self-busy), then run
  # the hook. The hook never changes OUTCOME_EXIT (the dispatch result).
  # On a crash path (the child dies before this point) no receipt exists: the plan's
  # unknown verdict, and dispatch_residue_closeout above already kept the worktree as evidence.
  # MUST-FIX reexec-closeout-owner: a re-exec marker that reached a classified FINAL result IS
  # the final process (the re-exec chain replaces this process — nothing later owns the hook),
  # so a final marker process persists and calls the hook too; only a non-final re-exec stands down.
  if [ -n "${AFTER_RUN_CMD:-}" ] && { [ "$AFTER_RUN_REEXEC" -eq 0 ] || [ -n "${OUTCOME_STATUS:-}" ]; }; then
    AFTER_RUN_IMPL_JSON="${LANE_RUNS_DIR}/${DISPATCH_RUN_ID}/${LANE_ATTEMPT_ID}/impl.json"
    mkdir -p "${LANE_RUNS_DIR}/${DISPATCH_RUN_ID}/${LANE_ATTEMPT_ID}" 2>/dev/null || true
    printf '%s\n' "${_LAST_EMIT_JSON:-$json}" > "$AFTER_RUN_IMPL_JSON" 2>/dev/null \
      || echo "dispatch-hetero: warn: could not persist the impl JSON for the after-run hook at $AFTER_RUN_IMPL_JSON" >&2
    if [ -n "${AUTOPILOT_TICKET_LOCK_PATH:-}" ] && [ -f "${AUTOPILOT_TICKET_LOCK_PATH:-}" ]; then
      # MUST-FIX detached-ticket-fd + premature-detached-release: this child owns the
      # full release at worker completion. The inherited descriptor number crossed in
      # the state file, so `_ticket_lock_release` can close it; the parent closed only
      # its own copy after spawn and left digest + holder metadata in place until now.
      # Releasing here drops the last flock copy before the hook, so a fix-round
      # re-dispatch is not blocked by this attempt's own lock.
      declare -F _digest_lock_release >/dev/null 2>&1 && _digest_lock_release || true
      _ticket_lock_release
    fi
    lane_after_run_hook || true
    # Mark done explicitly: the hook sets AFTER_RUN_DONE only after the receipt path ran; an
    # early return (reexec/dedup guards) must not leave cleanup calling it a second time.
    AFTER_RUN_DONE=1
  fi
  # Record the committed stage so the work is recoverable via `run-ledger resume` (git-truth).
  if [ "$OUTCOME_STATUS" = "committed" ] && [ -n "$DETACH_GEN" ] && [ -n "$DETACH_NONCE" ]; then
    bash "$run_ledger" stage-transition --ledger "$LEDGER" --run-id "$RUN_ID" --stage "$STAGE" \
      --generation "$DETACH_GEN" --nonce "$DETACH_NONCE" --to-state committed \
      --git-sha "$OUTCOME_COMMIT" --worktree "$WT" >/dev/null 2>&1 || true
  fi
  rm -f "$child_prompt" 2>/dev/null || true
  [ -n "$packed_prompt_for_child" ] && rm -f "$packed_prompt_for_child" 2>/dev/null || true
  [ -n "$campaign_prompt_for_child" ] && rm -f "$campaign_prompt_for_child" 2>/dev/null || true
  [ -n "${AGY_ENVELOPE:-}" ] && rm -f "$AGY_ENVELOPE" 2>/dev/null || true
  [ -n "${AGY_STDERR:-}" ] && rm -f "$AGY_STDERR" 2>/dev/null || true
  [ -n "${AGY_PARSED:-}" ] && rm -f "$AGY_PARSED" 2>/dev/null || true
  [ -n "${CCSHIM_ENVELOPE:-}" ] && rm -f "$CCSHIM_ENVELOPE" 2>/dev/null || true
  # The detached child never installs cleanup as its EXIT trap, so the non-bwrap local scratch dir
  # (holding the envelope/prompt copy the readers above just consumed) is reaped here.
  if [ -n "${_ep_prompt_tmp:-}" ]; then rm -f "$_ep_prompt_tmp" 2>/dev/null || true; fi
  if [ -n "${SANDBOX_TMP_LOCAL:-}" ]; then reap_sandbox_config_dir || true; fi
  [ -n "${SCRATCH_DIR:-}" ] && rm -rf -- "$SCRATCH_DIR"
  SCRATCH_DIR=""
  [ -n "${SCRATCH_CONFIG_DIR:-}" ] && rm -rf -- "$SCRATCH_CONFIG_DIR"
  SCRATCH_CONFIG_DIR=""
  [ -n "${SCRATCH_HOME:-}" ] && rm -rf -- "$SCRATCH_HOME"
  SCRATCH_HOME=""
  exit "$OUTCOME_EXIT"
}

# dispatch_detached_run — the PARENT side. Serializes state+functions, launches detached_main in a
# NEW SESSION (setsid) so a killed caller cannot take the worker down, then blocks-and-relays the
# SAME stdout JSON + exit code as the inline path (transparent normal case). NEVER returns.
dispatch_detached_run() {
  mkdir -p "$RESULTS_DIR"
  rm -f "$RESULT_FILE" "$EXIT_FILE"
  local state_file; state_file="$(mktemp -t hetero-detach-state-XXXXXX)"
  {
  declare -p MODEL BASE BASE_INPUT TIMEOUT AGY_BIN GROK_BIN CODEX_BIN CURSOR_BIN OPENCODE_BIN OPENCODE_VER KIMI_BIN QODER_BIN QODER_CONFIG_DIR KEEP RETENTION_OWNER RETENTION_REASON RETENTION_REASON_SHA256 RETENTION_EXPIRES_AT REUSE_WORKTREE RESUME_SESSION_ID PROVIDER_SESSION_ID PROVIDER_SESSION_REUSED WORKTREE_REUSED BRANCH PROMPT_FILE RUNNER ENDPOINT PACE_ROLE ENGINE_CHOICE_JSON PACE_CHOICE_JSON ENGINE_PREFLIGHT_JSON SHED_ROUTE_JSON SHED_ROUTE_MANIFEST_JSON SHED_ROUTE_TARGET EFFORT CLAUDE_EFFORT_ARG \
      SELF_DIR IS_CODEX IS_GROK IS_CCSHIM IS_PI IS_CURSOR IS_OPENCODE IS_KIMI IS_QODER IS_CNATIVE CNATIVE_CONFIG_DIR CNATIVE_CRED_SOURCE RUNNER_RESOLVED CURSOR_FAST CURSOR_LOCAL PI_BIN MANAGED_CODEX_HOME CONTAINMENT CONTAINED IDENTITY_DRIFT IDENTITY_PRE_NAME IDENTITY_PRE_EMAIL IDENTITY_SNAP_NAME IDENTITY_SNAP_EMAIL IDENTITY_REPO_ROOT GITCONFIG_SNAPSHOT_FILE GITCONFIG_DRIFT_KEYS EFFECTIVE_SKILL_MODE SKILLS_INJECTED_JSON \
      BROKER_TIMEOUT_S BROKER_RESULT BROKER_VERDICT BROKER_REASON BROKER_VERDICT_KIND BROKER_VERDICT_UNKNOWN BROKER_VERDICT_UNKNOWN_SET BROKER_RUNNER BIN_FLAG_KIMI \
      WT LOG BASE_SHA DIFF_BASE_SHA CONTENT_BASE_SHA HAVE_CGROUP HAVE_SETSID SCOPE_UNIT WORKER_SID WORKER_FALLBACK_PGID WORKER_RP WORKER_RP_START GROK_PROMPT_FILE EFFORT_SENT CCSHIM_PROMPT_FILE OPENCODE_PROMPT_FILE KIMI_PROMPT_FILE QODER_PROMPT_FILE KIMI_EDIT_ONLY \
      AGY_ENVELOPE AGY_STDERR AGY_PRINT_TIMED_OUT AGY_PARSED AGY_USAGE_JSON CCSHIM_ENVELOPE \
      PROVIDER_ERROR_RUNNER PROVIDER_ERROR_STATUS PROVIDER_ERROR_FIELD \
      PACKED_PROMPT_TEMP LEDGER RUN_ID STAGE RESULTS_DIR RESULT_FILE EXIT_FILE HEARTBEAT_SECS \
      STRICT_CONTRACT STRICT_CONTRACT_RESULT_FIELDS STRICT_UNIT_ID STRICT_CONTRACT_SHA STRICT_SPEC_SHA STRICT_GO STRICT_ENGINE_ASSURANCE CONSUMING_REPO_ROOT CONTRACT_FILE_SUPPLIED CONTRACT_FILE \
      CAMPAIGN_CONTRACT_SHA256 CAMPAIGN_ID CAMPAIGN_MISSION_MODE CAMPAIGN_STRICT_AUTHORITY CAMPAIGN_PROJECTION_BOUND NO_CAMPAIGN MISSION_ENFORCEMENT_MODE_SEEN \
      OUTCOME_STATUS OUTCOME_COMMIT OUTCOME_FILES OUTCOME_INS OUTCOME_DEL OUTCOME_WT OUTCOME_ERR OUTCOME_EXIT \
      TARGET_PRECOMMIT_STATUS TARGET_PRECOMMIT_HOOK TARGET_PRECOMMIT_RC TARGET_PRECOMMIT_TAIL \
      OUTCOME_DISPATCHER_CALLED OUTCOME_MODEL_CALLS OUTCOME_MUTATION_ATTEMPTS OUTCOME_GATE_ATTEMPTS OUTCOME_RESOURCES_CREATED OUTCOME_ZERO_DIFF_RECEIPT_DIGEST \
      CLASSIFIED_ERROR \
      ORPHAN_LOG OUTCOME_ORPHAN WT_LOCK_FD LINEAGE_PARENT LINEAGE_ROOT LINEAGE_JOB_ROOT WORKTREE_ROOT_RUN_ID LINEAGE_DEPTH HETERO_FLEET_TASK_ID FLEET_TASK_ARG \
      _DR_RECORDED RC_ALARM_LABEL _DISPATCH_HETERO_SELF \
      STRICT_SCOPE_ALLOW_PATHS STRICT_SCOPE_DENY_PATHS STRICT_SCOPE_GENERATED_MIRROR_ALLOW_PATHS STRICT_SCOPE_MAX_FILES STRICT_SCOPE_MAX_DIFF_LINES STRICT_OUTPUT_PATHS STRICT_REQUIRED_CHANGE_PATHS STRICT_POSTCHECK_OK STRICT_POSTCHECK_STATUS STRICT_POSTCHECK_ERROR \
      DISPATCH_RUN_ID DISPATCH_STARTED_EPOCH MANIFEST_DIR_PATH MANIFEST_FILE MANIFEST_CONTAINMENT DISPATCH_LANE_JSON DISPATCH_BRIEF_HEADER_JSON DISPATCH_SIZE_VALUE DISPATCH_POOL_JSON_CACHE \
      DISPATCH_WRITE_MODE_MISMATCH_JSON WRITE_MODE_WARNED DISPATCH_WRITE_MODE_MISMATCH_WARNED \
      LOCAL_HEALTH_LEASE_JSON LOCAL_LEASE_ID LOCAL_LEASE_URL LOCAL_LEASE_TOKEN_ENV LOCAL_LEASE_STATUS LOCAL_LEASE_GRANTED LOCAL_LEASE_RELEASED LOCAL_LEASE_RELEASE_ATTEMPTED LOCAL_LEASE_DETAIL LOCAL_LEASE_HEARTBEATS LOCAL_LEASE_HEARTBEAT_PID LOCAL_LEASE_HEARTBEAT_FILE \
      MANIFEST_SCOPE_UNIT MANIFEST_MOUNT_CONTAINMENT WORKER_MOUNT_MODE WORKER_MOUNT_PREFIX MANIFEST_PID_RECORDED MANIFEST_ENDED_AT MANIFEST_ENDED_EPOCH MANIFEST_FINAL_STATUS \
      TIMEOUT_SOURCE TIMEOUT_SUPPLIED WORKER_TIMED_OUT IDLE_TIMEOUT IDLE_TIMEOUT_SUPPLIED IDLE_TIMEOUT_SOURCE HARD_TIMEOUT HARD_TIMEOUT_SUPPLIED HARD_TIMEOUT_SOURCE LOCAL_PROGRESS_DEFAULTS WATCHDOG_IDLE_S WATCHDOG_HARD_S WATCHDOG_SAMPLE_S WATCHDOG_SOFT_S WORKER_TIMEOUT_KIND KILLED_ELAPSED_S KILLED_LAST_PROGRESS_S COMMIT_QUIET_SECS COMMIT_QUIET_ENDED REPO_IDENTITY_FIELDS _REPO_IDENTITY_FIELDS_KEY CHILD_SESSION_ID SANDBOX_GATE_PATH RESUME_ON_TIMEOUT RESUME_COUNT RESUMED_FROM_RUN 2>/dev/null
    declare -p NO_VERIFY_TIP VERIFY_TIMEOUT TIP_VERIFY_SKIP TIP_VERIFY_SOURCE TIP_VERIFY_CMDS_JSON TIP_VERIFY_RESULT_JSON VERIFY_CMDS WRITE_SCOPE_ARG WRITERESOLVE_DONE 2>/dev/null || true
    # Hands boundary gates (item (E)): the pre-hands main-checkout fingerprint MUST cross the
    # detach boundary as the parent measured it, and the push-blocking env with it.
    declare -p MAIN_CHECKOUT MAIN_CHECKOUT_BEFORE MAIN_CHECKOUT_BEFORE_PARTS HANDS_GIT_ENV HANDS_BOUNDARY_ERROR HANDS_BOUNDARY_CODE 2>/dev/null || true
    # The after-fingerprint in the detached child must use the same scope and the same
    # sibling namespaces the parent's before-fingerprint did. Without the scope, the child
    # measures every ref and every detached round rejects (fleet 01M788GD).
    declare -p MAIN_CHECKOUT_FP_REF_SCOPE 2>/dev/null || true
    declare -p MAIN_CHECKOUT_FP_EXCLUDE_PREFIXES 2>/dev/null || true
    declare -p MAIN_CHECKOUT_FP_EXCLUDE_PATHS 2>/dev/null || true
    declare -p WRAPPER_COMMITTED WRAPPER_SECRET_REJECTED WRAPPER_SECRET_FILES_JSON WRAPPER_SECRET_ERROR WRAPPER_SCOPE_REJECTED WRAPPER_SCOPE_ERROR WRAPPER_SCOPE_OUTSIDE_JSON WRAPPER_SCOPE_ABSENT_LOGGED 2>/dev/null || true
    declare -p REPO_ROOT REPO_ROOT_BRANCH_JSON REPO_ROOT_BRANCH_ERROR 2>/dev/null || true
    # --publish-branch (plan 2026-12-20-ctl-dispatch-offload.md P2): the detached child owns the
    # committed-outcome publish, so the flag value must cross the setsid boundary with the state.
    declare -p PUBLISH_BRANCH 2>/dev/null || true
    declare -p GATE_HOST 2>/dev/null || true
    declare -p SCRATCH SCRATCH_DIR SCRATCH_WORK_DIR SCRATCH_REJECTED_FILE SCRATCH_FINAL_PROMPT SCRATCH_HOME SCRATCH_CONFIG_DIR SCRATCH_FILES WORKER_CWD 2>/dev/null || true
    declare -p DETACH_PRECLAIM_GEN DETACH_PRECLAIM_NONCE 2>/dev/null
    declare -p _CONT_WO_CLAIMED_ROOT _CONT_WO_CLAIMED_STAGE _CONT_WO_PARENT_TRANSFERRED 2>/dev/null
    declare -p CAMPAIGN_PROMPT_FILE 2>/dev/null
    declare -p GATE_RULES_FILE 2>/dev/null || true
    declare -p WT_GITFILE_EXPECTED WT_GITFILE_ERROR 2>/dev/null || true
    # lease progress (lib/agent-event-emit.sh): the detached child runs the worker, so it needs the emitter state
    declare -p _AEE_SEQ _AEE_RUN_ID _AEE_TASK_ID _AEE_FLEET_TASK_ID _AEE_STAGE _AEE_RUNNER _AEE_SEAT 2>/dev/null || true
    # _AP_HOST_TMUX_TMPDIR: the caller's TMUX_TMPDIR saved before the top-level unset; the
    # detached child's sandbox_setup masks its tmux-<uid> dir on top of the read-only host /tmp.
    declare -p _AP_HOST_TMUX_TMPDIR 2>/dev/null || true
    declare -p FLEET_READONLY FLEET_BROKER_PID FLEET_BROKER_DIR SANDBOX SANDBOX_ARGV SANDBOX_TMP SANDBOX_TMP_PATH SANDBOX_WT_PATH SANDBOX_TMP_LOCAL SANDBOX_OUTBOX SANDBOX_OUTBOX_PATH SANDBOX_DENIED SANDBOX_BLOCKED SANDBOX_BLOCKED_SAMPLES SANDBOX_FAIL WORKTREE_PARENT FELL_BACK_JSON FELL_BACK_LOGGED LOCAL_RUNNER CCSHIM_TOKENLESS CCSHIM_CONFIG_TMP GATEWAY_TOKEN_SOURCE CODEX_RO_SANDBOX_ARG 2>/dev/null || true
    # --runner local lane identity: the parent computes LOCAL_LANE/LOCAL_LANE_GATEWAY in
    # apply_runner_local and the lane-gateway step; the detached child's cc-shim arm reads
    # LOCAL_LANE unguarded (x-lane header) under set -u, so a missing value kills the child
    # before the worker starts (fleet 01M9P56FG0XV72KH8MPW7R43WS).
    declare -p LOCAL_LANE LOCAL_LANE_GATEWAY 2>/dev/null || true
    declare -p ROLE_KIT_DIR ROLE_KIT_ACTIVE ROLE_KIT_TOOLS ROLE_KIT_EXTRA ROLE_KIT_ARGV ROLE_KIT_JSON 2>/dev/null || true
    declare -p ENGINE_CAPABILITY_DIR 2>/dev/null || true
    declare -p CAPABILITY_WRITE_GUARD CAPABILITY_WRITE_SUPPRESSED _CAPABILITY_WRITE_NOTE_DONE 2>/dev/null || true
    # Preserve pi supervisor poll/stall bounds across setsid detach.
    declare -p PI_RPC_DIRECTIVE_POLL_SECS PI_RPC_STALL_PROBE_SECS PI_RPC_MAX_SECS PI_RPC_PROVIDER PI_MODELS_JSON 2>/dev/null || true
    declare -p STRIKE_DETECTOR_VERSION EVIDENCE_PACK_FILE AUTOPILOT_EVIDENCE_NOTES EVIDENCE_PACK_WRITTEN 2>/dev/null || true
    declare -p DISPATCH_CLOSEOUT_DONE DISPATCH_CLOSEOUT_ARMED CLOSEOUT_EMIT_JSON 2>/dev/null || true
    # Lane closeout hook (plan 2026-12-18-lane-launch.md): the hook state must cross the setsid
    # boundary so the detached child can run the same one-call-per-attempt hook after its result
    # is durable. The parent's cleanup writes the unknown verdict ONLY when the child died
    # before running the hook, so at most one process ever calls it (receipt + DONE dedup).
    declare -p AFTER_RUN_CMD AFTER_RUN_TIMEOUT_INPUT AFTER_RUN_TIMEOUT_SECS AFTER_RUN_TIMEOUT_SOURCE LANE_ATTEMPT_ID LANE_RUNS_DIR AFTER_RUN_RECEIPT AFTER_RUN_IMPL_JSON AFTER_RUN_CLASS AFTER_RUN_DONE AFTER_RUN_REEXEC AFTER_RUN_TICKET_RUN LANE_ADMISSION_REPO_ROOT LANE_ADMISSION_HETERO_CLONE 2>/dev/null || true
    # Per-ticket lock ownership record (_ticket_lock_owned / _ticket_lock_family_pid /
    # _ticket_lock_release): the child's closeout releases through the same helper and its
    # same-round identity reads the acquirer pid. The descriptor NUMBER must cross with
    # the owner pid: the child inherits the open file description through the fork, but
    # `_ticket_lock_release` returns immediately when `_ticket_lock_fd` is unset, leaving
    # the inherited flock held across the hook (MUST-FIX detached-ticket-fd). Bash
    # `exec {fd}<>` is not FD_CLOEXEC here, so the number remains valid in the child.
    # DETACH_PARENT_PID crosses in the spawn environment (below), not here.
    declare -p _ticket_lock_fd _ticket_lock_owner_pid 2>/dev/null || true
    # Digest lock ownership must cross too: the child releases it at closeout, before
    # the hook, and the parent must not drop it at spawn (MUST-FIX premature-detached-release).
    declare -p DIGEST_LOCK_NAME DIGEST_LOCK_HOLDER 2>/dev/null || true
    # Fleet relay step (relay plan § Autopilot): the exactly-once guard must cross the setsid
    # boundary with the hook state — the detached child owns the one relay spawn when its result
    # is durable; the parent's cleanup skips on a DONE the child already set. The log path
    # crosses too, so a second spawn in the same dispatch reuses the one log file.
    declare -p FLEET_RELAY_DONE FLEET_RELAY_LOG 2>/dev/null || true
    # H01 registry wiring state + seam (plan 2026-12-18-wt-registry-a01-a02.md step 5): the
    # detached child runs the closeout (dispatch_residue_closeout -> _wt_reg_closeout), so the
    # seam env, the resource identity and the create/activate trace must cross the setsid
    # boundary with the parent's reads. declare -p on a possibly-unset name prints nothing
    # (the || true keeps set -u safe); the child then sees the same disabled-or-active state.
    declare -p AUTOPILOT_WT_REGISTRY_CLI WT_REGISTRY_STATE AUTOPILOT_WT_REGISTRY_SEAT 2>/dev/null || true
    declare -p WT_REGISTRY_ACTIVE WT_REG_CLI WT_REG_ID WT_REG_REV WT_REG_GEN WT_REG_CREATE_OK WT_REG_ACTIVATE_OK WT_REG_ACTIVATE_PID WT_REG_CREATE_ERROR 2>/dev/null || true
    declare -p WORKER_ENV_ALLOWLIST_BASE WORKER_ENV_ALLOWLIST_CCSHIM WORKER_ENV_ALLOWLIST_CNATIVE_LEGACY WORKER_ENV_ALLOWLIST_CNATIVE_ACCOUNT WORKER_ENV_ALLOWLIST_CODEX WORKER_ENV_ALLOWLIST_GROK WORKER_ENV_ALLOWLIST_AGY WORKER_ENV_ALLOWLIST_QODER WORKER_ENV_ALLOWLIST_OPENCODE WORKER_ENV_ALLOWLIST_KIMI_CLI WORKER_ENV_ALLOWLIST_BROKER WORKER_ENV_ALLOWLIST_PI WORKER_ENV_CNATIVE_ACCOUNT 2>/dev/null || true
    declare -p NONCLAUDE_HOME_DENY_LIB_DIR NONCLAUDE_HOME_DENY_JS NONCLAUDE_HOME_DENY_ACTIVE NONCLAUDE_HOME_DENY_DISABLED NONCLAUDE_HOME_DENY_PREPARED NONCLAUDE_HOME_DENY_RUNNER NONCLAUDE_HOME_DENY_BWRAP_BIN NONCLAUDE_HOME_DENY_BWRAP_ARGS NONCLAUDE_HOME_DENY_WRITABLE NONCLAUDE_HOME_DENY_PREFIX NONCLAUDE_HOME_DENY_TARGETS NONCLAUDE_HOME_DENY_ORIG_CLAUDE_CONFIG_DIR NONCLAUDE_HOME_DENY_TMPDIR NONCLAUDE_HOME_DENY_CODEX_HOME NONCLAUDE_HOME_DENY_ERR CLAUDE_HOME_DENY_HITS CLAUDE_HOME_DENY_SCANNED 2>/dev/null || true
    declare -f nonclaude_home_deny_is_claude_runner _nonclaude_home_deny_real_dir nonclaude_home_deny_prepare_scratch_tmp nonclaude_home_deny_require_regular_auth nonclaude_home_deny_prepare_codex_home nonclaude_home_deny_cleanup nonclaude_home_deny_build_prefix nonclaude_home_deny_prepare nonclaude_home_deny_scan_logs 2>/dev/null || true
    declare -f wt_gitfile_resolve wt_gitfile_check _wt_safe_run _wt_git target_precommit_setting host_tip_verify_mode target_precommit_json run_target_precommit 2>/dev/null || true
    declare -f current_runner_name sandbox_preflight sandbox_nested_repo sandbox_outbox_setup sandbox_outbox_end_line sandbox_setup sandbox_teardown sandbox_count_denied sandbox_count_blocked sandbox_json sandbox_gate_bins_json _gb_json_escape _gb_abs_path reap_cnative_config_dir reap_sandbox_config_dir codeforge_collect_claude_dir 2>/dev/null || true
    # token_seat_guard (lib/token-seat.sh) is called inside run_agent's claude branches; without it the
    # detached child dies with "command not found" before the claude worker starts.
    declare -f token_seat_guard _reap_ccshim_env_dir 2>/dev/null || true
    # Same class for the local/cc-shim child (fleet 01M9P56FG0XV72KH8MPW7R43WS): the worker spawn,
    # the end-sweep integration ref, the no-op classifier and the strict-contract JSON reader are all
    # called from inside the detached child; a missing name degrades them to "command not found".
    declare -f note_first_gateway_request _end_sweep_integration_ref _no_op_kind extract_file_json_value _job_control_on _job_control_off 2>/dev/null || true
    # The registry helpers the closeout calls from inside the detached child (all defined before
    # the state file is written; a missing name degrades the closeout to "command not found" and
    # the fail-open line, so they must cross like the rest).
    declare -f _wt_reg_cli _wt_reg_probe _wt_reg_create _wt_reg_activate _wt_reg_record_existing _wt_reg_closeout 2>/dev/null || true
    # detached_main releases the local lease and runs the fixture-literal advisory; both must cross the setsid boundary.
    declare -f release_local_lease local_lease_json run_fixture_literal_advisory 2>/dev/null || true
    declare -f dispatch_lane_json dispatch_fleet_task_json dispatch_pool_json dispatch_brief_header_json dispatch_size_value dispatch_size_json dispatch_attr_fields 2>/dev/null || true
    declare -f agy_print_timeout agy_assert_disposable_home die_precondition fell_back_json_suffix hetero_log_fallback child_session_env_setup worker_env_build repo_identity_of _repo_identity_json_str repo_identity_resolve_fields manifest_session_id_json manifest_child_session_json child_session_mint json_escape _flat_json_escape extract_json_value json_array_first _task_fail_note task_fail_line_mode record_task_fail_line emit grok_effort_live_enum grok_effort_clamp grok_effort_note reap_container prepare_managed_codex_home cleanup_managed_codex_home _self_pgid _watchdog_sleeppid_cmdline_has_tag _cancel_worker_watchdog _setsid_wait_worker_sid _watchdog_worker_alive _watchdog_signal_worker _hetero_resolve_watch_limits _hetero_watch_limits_line _watchdog_sleep_sample _watchdog_progress_sample _watchdog_fire _arm_worker_watchdog _worker_has_busy_descendant _watchdog_proc_stat_rest _watchdog_proc_starttime _watchdog_leader_alive _watchdog_group_has_live_member _worker_tree_diag _cq_diag _supervise_commit_quiet _hetero_registry_start _hetero_registry_end _wait_worker_with_watchdog _verify_no_setsid_watchdog_or_disarm normalize_timeout_seconds _runner_tree_live_pids _wait_runner_tree_empty run_worker run_agent compute_artifacts capture_structured_provider_error _prefer_structured_classified_error passive_capture \
      _is_engine_unavailable _hetero_runner_token _capability_write_note _capability_write_suppress_now seat_strike_capture mirror_sync classify_outcome _emit_question_waiting_event _repo_root_common_git_dir sync_branch_to_repo_root publish_candidate_branch heartbeat_loop detached_main seal_runner_prompt_bytes write_manifest manifest_finalize run_strict_contract_postchecks run_strict_boundary_postcheck run_strict_staged_precheck run_wrapper_diff_secret_scan run_wrapper_write_scope_check write_scope_absent_log run_strict_acceptance_checks resolve_tip_verify_commands run_tip_verify _verify_slot_acquire _verify_slot_release _fp_unverifiable main_checkout_fingerprint main_checkout_parts_digest main_checkout_describe_delta main_checkout_wt_symlink_leaks grok_boundary_foreign_ignored check_main_checkout_boundary grok_boundary_arm run_hands_content_gate run_hands_backlog_gate run_hands_backlog_reconcile_gate emit_result_usage_json emit_result_ledger_usage_json manifest_stamp_usage \
      capture_scratch_files _cont_terminal_on_exit _cont_finalize_or_die local_lease_json release_local_lease run_fixture_literal_advisory \
      reap_worktree reap_worktree_minimal _wt_append_orphan_path _wt_open_lock_fd _wt_ensure_config _wt_validate_path _wt_git_worktree_remove \
      _wt_has_control_chars _wt_resolve_repo_root _wt_read_marker_created_at _wt_json_escape _wt_is_live \
      _wt_read_schema2_marker _wt_record_retention _wt_residue_lease_hours \
      _wt_removal_log_script _wt_check_live_or_log_skip _wt_log_removal \
      dispatch_residue_closeout _lane_hook_state_dir _lane_hook_write_receipt lane_after_run_hook fleet_relay_step _ticket_lock_owned _ticket_lock_family_pid _ticket_lock_release _digest_lock_release _resume_on_timeout_eligible 2>/dev/null || true
  } > "$state_file.tmp"
    # TEST-ONLY negative-control seam (applied ONLY here, honoured ONLY with
    # AUTOPILOT_TEST_ALLOW_HETERO_SEAMS=1 — the BL-0099 guard above drops it otherwise):
    # AUTOPILOT_TEST_DETACH_DROP_FUNC names one function the serialized state must NOT
    # carry, proving the detached child's behavior depends on that function crossing the
    # boundary (finding [detached-gate-helper]: without _gb_abs_path every gate-bin match
    # degrades to "missing"). Production never sets it. declare -f writes each function
    # as a block — "name () " header, indented body, column-0 "}" terminator — so the
    # seam deletes the whole block of the named function from the serialized state. (No
    # body line may be a bare column-0 "}": the rail's functions keep bodies indented,
    # the same assumption the gate-bins lift test relies on.) The file is then MOVED onto
    # the state path (atomic) — the child sources the final file, never this temp.
    if [ -n "${AUTOPILOT_TEST_DETACH_DROP_FUNC:-}" ]; then
      _detach_drop="$(printf '%s' "${AUTOPILOT_TEST_DETACH_DROP_FUNC}" | tr -c 'A-Za-z0-9_-' '-')"
      [[ "$_detach_drop" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] && _detach_drop="${_detach_drop//[^A-Za-z0-9_]/}" || _detach_drop=""
      if [ -n "$_detach_drop" ]; then
        awk -v fn="$_detach_drop" '
          $0 ~ ("^" fn " \\(\\)[[:space:]]*$") { skip = 1; next }
          skip && $0 == "}" { skip = 0; next }
          !skip
        ' "$state_file.tmp" > "$state_file.tmp.dropped" \
          && mv "$state_file.tmp.dropped" "$state_file.tmp"
      fi
      unset _detach_drop
    fi
    mv "$state_file.tmp" "$state_file"
  # In detach mode the DETACHED child owns the worktree/branch lifecycle. A caller signal must
  # NOT reap the worktree out from under it — replace the reaping trap with a bare exit.
  # AFTER_RUN_SIGNALLED marks the interrupt so the child's cleanup writes unknown, never calls.
  trap 'AFTER_RUN_SIGNALLED=1; record_interrupted_worktree INT; exit 143' INT
  trap 'AFTER_RUN_SIGNALLED=1; record_interrupted_worktree TERM; exit 143' TERM
  # Prevent the top-level EXIT cleanup from deleting the prompt temp under a detached child.
  # The detached child now owns and removes this prompt copy.
  unset PACKED_PROMPT_TEMP
  unset CAMPAIGN_PROMPT_FILE
  # Transfer continuation WO ownership to detached child: parent must NOT mark WO failed on EXIT
  # with a stale empty OUTCOME (child serializes/updates its own terminal state).
  # State file already snapshotted DISPATCH_CLOSEOUT_ARMED=1 for the child. Disarm the
  # parent so its EXIT cleanup does not close out the worktree the child now owns.
  _CONT_WO_PARENT_TRANSFERRED=1
  DISPATCH_CLOSEOUT_ARMED=0
  # Lane hook: the child snapshots AFTER_RUN_DONE=0 and runs the hook itself after its result is
  # durable; the parent's cleanup only ever writes the unknown verdict if the child died first.
  # The child removes the state file right after sourcing (before the long run) so a caller-kill
  # of the parent — which skips the parent's own cleanup below — cannot leak it.
  # Preserve WT_LOCK_FD across setsid/execve via POSIX fd 9, then re-dup to a CLOEXEC shell fd
  # inside detached_main's shell so the lifetime flock stays held until detached_main exits
  # without leaking into worker subprocesses.
  #
  # The child inherits the per-ticket flock and, via the state file, the descriptor
  # number. Cleanup ownership transfers to the child: digest lock and holder metadata
  # stay until worker completion (MUST-FIX premature-detached-release). The parent
  # still closes only its own descriptor copy after spawn so the child's later close
  # is the last holder and actually drops the flock before the hook.
  # DETACH_PARENT_PID is handed to the child in the spawn environment so the
  # same-round identity is a pid this attempt recorded for itself, never a value
  # read out of the lock file (MUST-FIX foreign-holder-exemption).
  DETACH_PARENT_PID="$$"
  if [ -n "${WT_LOCK_FD:-}" ]; then
    DETACH_PARENT_PID="$DETACH_PARENT_PID" setsid bash -c '[ -n "${HETERO_ORIG_STDERR:-}" ] && exec {HETERO_ORIG_STDERR}>&-; unset HETERO_ORIG_STDERR; IN_DETACHED_CHILD=1; source "$1"; exec {_wt_detached_fd}>&9 && exec 9>&- && WT_LOCK_FD="$_wt_detached_fd"; rm -f "$1"; detached_main' bash "$state_file" 9>&"$WT_LOCK_FD" >/dev/null 2>&1 &
  else
    DETACH_PARENT_PID="$DETACH_PARENT_PID" setsid bash -c '[ -n "${HETERO_ORIG_STDERR:-}" ] && exec {HETERO_ORIG_STDERR}>&-; unset HETERO_ORIG_STDERR; IN_DETACHED_CHILD=1; source "$1"; rm -f "$1"; detached_main' bash "$state_file" >/dev/null 2>&1 &
  fi
  local child=$!
  # The detached child owns scratch until it has captured and committed the output.
  SCRATCH_DIR=""
  SCRATCH_CONFIG_DIR=""
  SCRATCH_HOME=""
  NONCLAUDE_HOME_DENY_TMPDIR=""
  NONCLAUDE_HOME_DENY_CODEX_HOME=""
  # Clear parent claim after child is launched so parent EXIT cleanup cannot fail-mark the WO.
  _CONT_WO_CLAIMED_ROOT=""
  # Close only the PARENT's descriptor copies. Do not call _ticket_lock_release here:
  # that helper drops the digest lock and truncates holder metadata while the worker
  # is still running, which lets another seat refill the same ticket and can erase
  # the child's newly written holder pid (MUST-FIX premature-detached-release).
  # Clearing the parent's fd record afterwards keeps EXIT cleanup from truncating a
  # successor's metadata after the child has already released.
  [ -z "${_ticket_lock_fd:-}" ] || { exec {_ticket_lock_fd}>&-; } 2>/dev/null || true
  [ -z "${_ticket_meta_fd:-}" ] || { exec {_ticket_meta_fd}>&-; } 2>/dev/null || true
  _ticket_lock_fd=""
  _ticket_meta_fd=""
  _ticket_lock_owner_pid=""
  # Digest ownership crossed in the state file. cleanup() calls _digest_lock_release
  # independently of the ticket fds, so a supervisor interrupt during wait would
  # otherwise drop the fleet lock while the worker is still running (MUST-FIX
  # incomplete-lock-ownership-transfer). Clear the parent's fields now; the child
  # remains the owner until its closeout.
  DIGEST_LOCK_NAME=""
  DIGEST_LOCK_HOLDER=""
  wait "$child"; local wait_rc=$?
  # Reaching here means the caller was NOT killed → relay the durable result transparently.
  local out_rc="$wait_rc"
  if [ -f "$EXIT_FILE" ]; then out_rc="$(cat "$EXIT_FILE" 2>/dev/null || echo "$wait_rc")"; fi
  if [ -f "$RESULT_FILE" ]; then
    _lease_released="$(node -e 'try { const o=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); process.stdout.write(o.local_lease && o.local_lease.released ? "1" : "0"); } catch {}' "$RESULT_FILE" 2>/dev/null || true)"
    if [ "$_lease_released" = "1" ]; then
      LOCAL_LEASE_RELEASED=1
      LOCAL_LEASE_RELEASE_ATTEMPTED=1
    fi
    unset _lease_released
    if [ "${IMPLICIT_LOCAL_DEFAULT:-0}" = "1" ] && [ "${LOCAL_BUSY_REDISPATCH:-}" != "1" ]; then
      _busy_retry="$(node -e 'let o; try { o=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); } catch { o={}; } process.stdout.write(o.status==="engine_unavailable" && o.error_category==="endpoint_busy" ? "1" : "0");' "$RESULT_FILE" 2>/dev/null || true)"
      if [ "$_busy_retry" = "1" ]; then
        CLASSIFIED_ERROR="endpoint_busy"
        maybe_redispatch_cloud_busy engine_unavailable
      fi
    fi
    # depth0-H (c): the detach-mode twin of the inline-tail hook. The detached child has
    # already emitted the result; when it is a timeout that left a candidate commit and the
    # run asked for it, re-dispatch once from there. Cap still one: RESUME_COUNT rides the
    # re-exec marker, so a timed-out RESUMED run stays terminal here as well.
    # Finding [resume-candidate-ref]: eligibility reads candidate_ref — the field the
    # timeout result construction selected — and requires a non-null string. A timeout
    # whose published candidate_ref is null is not eligible: recovering worktree HEAD
    # would treat an unchanged clean base as a candidate.
    # Finding [detached-resume-output]: maybe_resume_on_timeout EXEC-replaces this parent
    # when the resume is eligible, so the result must already be on stdout BEFORE that call.
    # Finding [detached-duplicate-result]: the relay sits ONCE here — before the resume
    # conditional — and both former relay sites (one inside the eligible branch, one after
    # the conditional) are gone. Previously a declined resume (cap reached, guards disagree,
    # or re-derivation declined) fell through to the trailing relay and the timed-out result
    # printed TWICE: once before maybe_resume_on_timeout and once after it declined. Each
    # attempt now prints exactly once: the eligible branch's exec replaces the shell after
    # this relay; a declined resume simply reaches the end. Eligibility is re-derived here
    # with the same node predicate the inline path's guards enforce.
    cat "$RESULT_FILE"; printf '\n'
    if [ "${RESUME_ON_TIMEOUT:-0}" = "1" ]; then
      _resume_seed="$(node -e 'let o; try { o=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); } catch { o={}; } process.stdout.write(o.status==="failure" && o.timed_out===true && typeof o.candidate_ref==="string" && o.candidate_ref ? o.candidate_ref+" "+(typeof o.run_id==="string"?o.run_id:"") : "");' "$RESULT_FILE" 2>/dev/null || true)"
      if [ -n "$_resume_seed" ]; then
        OUTCOME_STATUS="failure"
        WORKER_TIMED_OUT=1
        read -r OUTCOME_COMMIT _resume_seed_run <<<"$_resume_seed"
        if [ -n "${_resume_seed_run:-}" ]; then
          DISPATCH_RUN_ID="$_resume_seed_run"   # the resumed run refers to the child's identity
        fi
        maybe_resume_on_timeout
      fi
    fi
  else
    emit "failure" "" 0 0 0 "$WT" "detached worker produced no result file (run-id=$RUN_ID stage=$STAGE)"
    out_rc=1
  fi
  rm -f "$state_file"
  exit "$out_rc"
}

# ---- dispatch decision ----
# Detach is ON by default; DISPATCH_DETACH=0 (or false/no/off) forces the legacy inline path.
detach_on() {
  case "${DISPATCH_DETACH:-1}" in
    0|false|FALSE|no|NO|off|OFF|No|Off) return 1 ;;
    *) return 0 ;;
  esac
}
# --- observability manifest (pre-dispatch; predicted containment) ---
# Written BEFORE the worker starts so the run is locatable from second zero. The
# scope-unit prediction matches run_worker's inline naming ("hetero-<branch>-$$.scope");
# in detach mode the child runs in-session (setsid), no scope exists.
if detach_on && [ -n "$LEDGER" ] && [ -n "$RUN_ID" ] && [ -n "$STAGE" ] && [ "${HAVE_SETSID:-0}" -eq 1 ]; then
  MANIFEST_CONTAINMENT="setsid-detached"
elif [ "$HAVE_CGROUP" -eq 1 ]; then
  MANIFEST_CONTAINMENT="cgroup"
  MANIFEST_SCOPE_UNIT="hetero-${BRANCH//\//-}-$$.scope"
elif [ "$HAVE_SETSID" -eq 1 ]; then
  MANIFEST_CONTAINMENT="setsid"
else
  MANIFEST_CONTAINMENT="plain"
fi
MANIFEST_MOUNT_CONTAINMENT="$(worker_mount_manifest_value)"
write_manifest "$$"
# --- strict pre-flight: every acceptance argv must at least be EXECUTABLE ---
# run_strict_acceptance_checks() spawns these AFTER the runner has been paid for, and
# spawnSync does NOT throw on ENOENT/EACCES (it returns status=null with .error set), so a
# typo'd or missing command surfaces there as a generic "exit-code mismatch" — an expensive
# way to learn about a typo. Executability is decidable at base, for free.
#
# Deliberately NOT gated on exit codes: red-at-base is the expected shape for a TDD unit
# and green-at-base is legitimate for a regression guard, so only "cannot execute at all"
# is fatal here.
if [ "$STRICT_CONTRACT" -eq 1 ]; then
  preflight_err="$(node -e '
const fs = require("fs");
const path = require("path");
let contract;
try {
  contract = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
} catch (err) {
  process.stdout.write("");
  process.exit(0);   // schema problems are the checker s job, not this pre-flight s
}
const acceptance = Array.isArray(contract.acceptance) ? contract.acceptance : [];
const cwd = process.argv[2] || process.cwd();
function executableStatus(command) {
  const candidates = command.includes(path.sep)
    ? [path.isAbsolute(command) ? command : path.resolve(cwd, command)]
    : (process.env.PATH || "").split(path.delimiter).filter(Boolean)
      .map((dir) => path.join(dir, command));
  let sawPermissionError = false;
  for (const candidate of candidates) {
    try {
      const stat = fs.statSync(candidate);
      if (!stat.isFile()) continue;
      if ((stat.mode & 0o111) !== 0) return null;
      sawPermissionError = true;
    } catch (err) {
      if (err && err.code === "EACCES") sawPermissionError = true;
    }
  }
  return sawPermissionError ? "EACCES" : "ENOENT";
}
for (let i = 0; i < acceptance.length; i++) {
  const argv = Array.isArray(acceptance[i] && acceptance[i].argv) ? acceptance[i].argv : [];
  if (!argv.length) continue;
  const errorCode = executableStatus(argv[0]);
  if (errorCode) {
    process.stdout.write("acceptance command #" + (i + 1) + " is not executable (" + errorCode + "): " + argv[0]);
    process.exit(0);
  }
}
process.stdout.write("");
  ' "$CONTRACT_FILE" "$WT" 2>/dev/null || true)"
  if [ -n "$preflight_err" ]; then
    die_precondition "$preflight_err"
  fi
fi

# dispatch_usage/1 start row (status running; the finished row from emit replaces it for the reader; never affects the result).
node "$SELF_DIR/lib/dispatch-usage.js" start --role "${AUTOPILOT_DISPATCH_ROLE:-implementer}" \
  --size "${DISPATCH_SIZE_VALUE:-}" --run-id "${DISPATCH_RUN_ID:-}" --parent-run-id "${LINEAGE_PARENT:-}" --root-run-id "${LINEAGE_ROOT:-}" \
  --started-at "${DISPATCH_STARTED_EPOCH:-}" --runner "$(current_runner_name)" --model "${MODEL:-}" --endpoint "${ENDPOINT:-}" --brief-file "${PROMPT_FILE:-}" \
  --provider-session-id "${PROVIDER_SESSION_ID:-${CHILD_SESSION_ID:-}}" || true
if [ -n "${HETERO_FLEET_TASK_ID:-}" ]; then
  node "$SELF_DIR/lib/fleet-task-ref.js" progress "$HETERO_FLEET_TASK_ID" \
    "[dispatch:${AUTOPILOT_DISPATCH_ROLE:-implementer}] ${DISPATCH_RUN_ID:-unknown} start" >/dev/null 2>&1 || true
fi
[ -n "${DISPATCH_QUIET:-}" ] || echo "dispatch-hetero: run_id=${DISPATCH_RUN_ID} manifest=${MANIFEST_FILE:-none} log=${LOG} (watch: scripts/dispatch-status.js --run ${DISPATCH_RUN_ID})" >&2
if detach_on && [ -n "$LEDGER" ] && [ -n "$RUN_ID" ] && [ -n "$STAGE" ] && [ "${HAVE_SETSID:-0}" -eq 1 ]; then
  RESULTS_DIR="${LEDGER}.results"
  RESULT_FILE="$RESULTS_DIR/${RUN_ID}.${STAGE}.result.json"
  EXIT_FILE="$RESULTS_DIR/${RUN_ID}.${STAGE}.exit"
  EVIDENCE_PACK_FILE="$RESULTS_DIR/${RUN_ID}.${STAGE}.evidence-pack.json"
  export AUTOPILOT_EVIDENCE_NOTES="$RESULTS_DIR/${RUN_ID}.${STAGE}.evidence-notes.md"
  dispatch_detached_run   # never returns
fi

# ---- inline path (DISPATCH_DETACH=0 OR no ledger coords): byte-identical to pre-R1 behavior ----
_ep_dir="${AUTOPILOT_DISPATCH_RUNS_DIR:-${MANIFEST_DIR_PATH:-${SCRATCH_DIR:-${WORKTREE_PARENT:-${XDG_RUNTIME_DIR:-${TMPDIR:-/tmp}}}}}}"
mkdir -p "$_ep_dir" 2>/dev/null || true
EVIDENCE_PACK_FILE="$_ep_dir/${DISPATCH_RUN_ID:-$$}.evidence-pack.json"
export AUTOPILOT_EVIDENCE_NOTES="$_ep_dir/${DISPATCH_RUN_ID:-$$}.evidence-notes.md"
# Lane hook (item 6): the interrupt traps go in BEFORE the worker runs — the earlier `trap`
# below (kept for the post-worker phase) would otherwise install too late, and a SIGTERM
# mid-run_agent would kill the shell with the default disposition: no cleanup, no unknown
# receipt. The post-worker block resets them, so the finalization phase keeps its own shape.
if [ -n "${AFTER_RUN_CMD:-}" ] && [ "$AFTER_RUN_REEXEC" -eq 0 ]; then
  trap 'AFTER_RUN_SIGNALLED=1; exit 130' INT
  trap 'AFTER_RUN_SIGNALLED=1; exit 143' TERM
  trap 'AFTER_RUN_SIGNALLED=1; exit 129' HUP
fi
run_agent
capture_scratch_files || { AGENT_EXIT=1; }
[ -n "${PACKED_PROMPT_TEMP:-}" ] && rm -f "$PACKED_PROMPT_TEMP"
[ -n "${CAMPAIGN_PROMPT_FILE:-}" ] && rm -f "$CAMPAIGN_PROMPT_FILE"
trap 'AFTER_RUN_SIGNALLED=1; exit 130' INT
trap 'AFTER_RUN_SIGNALLED=1; exit 143' TERM
trap 'AFTER_RUN_SIGNALLED=1; exit 129' HUP
mirror_sync
compute_artifacts
classify_outcome
# Terminal finalizer before success JSON — never emit success with a nonterminal claimed WO.
# Closeout is after the finalizer so a downgraded failure is recorded, not "committed".
_cont_finalizer_failed=0
if ! _cont_finalize_or_die; then
  OUTCOME_STATUS="failure"
  OUTCOME_ERR="work order terminal finalizer failed closed"
  OUTCOME_EXIT=1
  _cont_finalizer_failed=1
fi
dispatch_residue_closeout || true
if [ "$_cont_finalizer_failed" = 1 ]; then
  emit "$OUTCOME_STATUS" "$OUTCOME_COMMIT" "$OUTCOME_FILES" "$OUTCOME_INS" "$OUTCOME_DEL" "$OUTCOME_WT" "$OUTCOME_ERR"
  # Lane hook: the finalizer-downgrade path also finalizes the result; persist the impl JSON
  # for the hook (cleanup calls lane_after_run_hook on this exit). MUST-FIX reexec-closeout-owner:
  # a marker process that classified a FINAL result is the final process — it persists too.
  if [ -n "${AFTER_RUN_CMD:-}" ] && { [ "$AFTER_RUN_REEXEC" -eq 0 ] || [ -n "${OUTCOME_STATUS:-}" ]; }; then
    AFTER_RUN_IMPL_JSON="${LANE_RUNS_DIR}/${DISPATCH_RUN_ID}/${LANE_ATTEMPT_ID}/impl.json"
    mkdir -p "${LANE_RUNS_DIR}/${DISPATCH_RUN_ID}/${LANE_ATTEMPT_ID}" 2>/dev/null || true
    printf '%s\n' "${_LAST_EMIT_JSON:-}" > "$AFTER_RUN_IMPL_JSON" 2>/dev/null || true
  fi
  manifest_stamp_usage "$OUTCOME_STATUS"
  exit 1
fi
if [ "$OUTCOME_STATUS" = "committed" ]; then
  sync_branch_to_repo_root
  # --publish-branch (plan 2026-12-20-ctl-dispatch-offload.md P2): push BEFORE the closeout
  # terminal line; a failed/diverged push is a refused receipt, never committed. The push
  # source is the classified OUTCOME_COMMIT, not the mutable branch tip.
  if [ -n "${PUBLISH_BRANCH:-}" ]; then
    _pub_err=""
    # The failure record names the remote NAME only (MUST-FIX
    # publish-remote-credential-disclosure): the value passed the parser's
    # remote-name validation (no dash, no URL shape), but the git push error text
    # can still echo a configured URL carrying credentials — _pub_err is reduced
    # to its exit status here so neither OUTCOME_ERR nor the stderr warning can
    # carry it into the result JSON / failure record.
    if ! _pub_err="$(publish_candidate_branch "$PUBLISH_BRANCH" "$OUTCOME_COMMIT")"; then
      OUTCOME_STATUS="refused"; OUTCOME_EXIT=1
      OUTCOME_ERR="publish-branch '${PUBLISH_BRANCH}' failed (push rejected or errored); committed never reported — the push error text is not recorded (it can carry a credential-bearing remote URL)"
      # A refused receipt carries NO commit: clear the unpublished sha so a controller-side
      # branch readback (which fetches whenever a receipt sha exists) cannot fetch the
      # unpublished commit and replace the executor's refusal with a binding error.
      OUTCOME_COMMIT=""
      printf 'dispatch-hetero: warn: publish_candidate_branch to %s failed; the push error text is not recorded (it can carry a credential-bearing remote URL)\n' "$PUBLISH_BRANCH" >&2
    fi
  fi
fi
emit "$OUTCOME_STATUS" "$OUTCOME_COMMIT" "$OUTCOME_FILES" "$OUTCOME_INS" "$OUTCOME_DEL" "$OUTCOME_WT" "$OUTCOME_ERR"
# Lane hook (plan 2026-12-18-lane-launch.md): persist the final result JSON the hook receives,
# AFTER the emit and the branch sync are final. The hook itself runs in cleanup() on the exit
# below — before the ticket/digest locks are released — so exactly one process calls it once.
# A NON-FINAL redispatch re-exec stands down: no tree under --lane-runs at all (only the accepted
# process owns the tree). MUST-FIX reexec-closeout-owner: a marker process that reached a
# classified FINAL result IS the final process (the re-exec chain replaces this process), so it
# persists too — the old unconditional marker skip left a final result with no receipt at all.
if [ -n "${AFTER_RUN_CMD:-}" ] && { [ "$AFTER_RUN_REEXEC" -eq 0 ] || [ -n "${OUTCOME_STATUS:-}" ]; }; then
  AFTER_RUN_IMPL_JSON="${LANE_RUNS_DIR}/${DISPATCH_RUN_ID}/${LANE_ATTEMPT_ID}/impl.json"
  mkdir -p "${LANE_RUNS_DIR}/${DISPATCH_RUN_ID}/${LANE_ATTEMPT_ID}" 2>/dev/null || true
  printf '%s\n' "${_LAST_EMIT_JSON:-}" > "$AFTER_RUN_IMPL_JSON" 2>/dev/null \
    || echo "dispatch-hetero: warn: could not persist the impl JSON for the after-run hook at $AFTER_RUN_IMPL_JSON" >&2
fi
# usage is parsed by emit(); re-stamp the manifest with it (finalize ran before the parse).
manifest_stamp_usage "$OUTCOME_STATUS"
[ -z "${HETERO_FLEET_TASK_ID:-}" ] || node "$SELF_DIR/lib/dispatch-strike.js" --task "$HETERO_FLEET_TASK_ID" >&2 || true
maybe_redispatch_cloud_busy "$OUTCOME_STATUS"
# depth0-H (c): after emit has published the timed-out attempt's result, re-dispatch once
# from its candidate commit when the run asked for it (cap: one; second timeout is terminal).
maybe_resume_on_timeout
if [ -n "$RC_ALARM_LABEL" ]; then
  _rc_alarm_rc="$OUTCOME_EXIT"
  case "$OUTCOME_STATUS" in committed|no_op) ;; *) [ "$_rc_alarm_rc" -ne 0 ] || _rc_alarm_rc=1 ;; esac
  _rc_alarm_args=(record --label "$RC_ALARM_LABEL" --rc "$_rc_alarm_rc" --last-line "${OUTCOME_ERR:-}")
  [ -z "$RC_ALARM_OWNER" ] || _rc_alarm_args+=(--owner "$RC_ALARM_OWNER")
  node "$SELF_DIR/rc-alarm.js" "${_rc_alarm_args[@]}" || echo "dispatch-hetero: rc-alarm record failed" >&2
fi
exit "$OUTCOME_EXIT"
