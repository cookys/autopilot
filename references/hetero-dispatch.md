# Heterogeneous Dispatch — outbound shell-out to non-Claude engines

Claude Code dispatching another coding engine (Antigravity `agy` + Gemini, verified; others by the same pattern once spiked) as a **headless implementer**, via Bash. This is the outbound counterpart of [`multi-agent-portability.md`](multi-agent-portability.md)'s hosting story: autopilot doesn't just *run on* many agents — a Claude Code session can *dispatch across* them.

Empirical basis: [`multi-agent-portability.md`](multi-agent-portability.md) § "Verified by Spike (agy 1.0.5 headless dispatch, 2026-06-11)". First production use: the `_bodies` relocation (merged `a83c04a`), implemented by Gemini 3.5 Flash from a six-element Task Prompt.

| Intent | Rail | When |
|--------|------|------|
| consult | `scripts/dispatch-consult.sh` | Advice only on a bounded question plus artifacts; never a ship verdict. |
| discuss | `scripts/dispatch-discuss.js` | Discussion voice when the discuss seat is on; refuses before any transport when off. |
| explore | `scripts/dispatch-explore.sh` | Hetero engine reads the real repo and answers from what it read. |
| plan-review | `scripts/dispatch-plan-review.js` | Durable multi-seat review of one frozen plan. |
| review | `scripts/dispatch-review.sh` | Read-only review of a diff; packet-only seats also receive the changed files’ full text when available. |
| batch | `scripts/dispatch-batch.sh` | Git and artifact rails for a width fan-out (plan, verify, merge-back, reap). |

Before dispatching a parallel batch, run `scripts/check-batch-overlap.js` on the briefs; exit 1 means re-split. `platforms/**` is exempt (every ticket regenerates those mirrors). An `--allow` clears a pair only when every path in the intersection is exempt. Contract: the script header.
| foreman | `scripts/dispatch-foreman.sh` | Non-Claude foreman holds the loop; the verdict stays at depth 0. |
| author | `scripts/dispatch-author.sh` | Raw-prompt authoring (tests, specs); not a review template. |

## When to reach for it

- **Decorrelated second opinion** — a different model family reviewing or re-deriving reduces same-family blind spots (the same independence logic as [`blind-dispatch.md`](blind-dispatch.md), applied to model choice).
- **Cost arbitrage** — flash-class models for mechanical, well-specified implementation or research fan-out.
- **Engine diversity probing** — checking whether a behavior is model-specific.

Not for: anything needing autopilot skills inside the executor (unverified — see Unverified below), or tasks too fuzzy for a six-element contract (fix the contract first; that's the planner's job).

### Scratch dispatch results

`dispatch-hetero.sh --scratch` captures worker output on an orphan commit whose tree starts
empty and contains only the files captured from the worker's scratch directory. The commit
has no parent from the consuming repository's history, so it cannot be integrated with
`git merge` because the histories are unrelated. Consumers copy the files they want into
their own checkout or branch; the unrelated-history result is intentional.

## Invariants (non-negotiable)

1. **Worktree isolation is mandatory, not advisory.** agy has no `--allowedTools`-grade granular allowlist; `--dangerously-skip-permissions` is all-or-nothing. [`scripts/dispatch-hetero.sh`](../scripts/dispatch-hetero.sh) hard-codes this rail — there is no flag to run in the main checkout.
2. **Verify by artifacts, never by self-report.** Observed failure mode: the agent claimed success while skipping the requested commit-hash output. The script reports commit presence, diff stats, and tree cleanliness from `git`, not from the agent's prose.
3. **Verdict stays at depth 0.** The shelled-out engine implements; the dispatching Claude Code session reviews the branch diff (quality-pipeline) before merge. A hetero implementer never self-certifies — same invariant as [`blind-dispatch.md`](blind-dispatch.md) § Nested dispatch.
4. **The contract is the prompt.** The executor has no autopilot plugin; methodology travels inside the six-element Task Prompt (goal / scope / input / output / acceptance / boundaries). Planner output is the native input format.
5. **Every brief carries a scale budget (gate 5).** The Task Prompt's HOW MUCH element MUST state a LOC-delta / files-touched ceiling (see [`skills/ceo-agent/references/task-prompt-templates.md`](../skills/ceo-agent/references/task-prompt-templates.md) § HOW MUCH). A worker that would exceed it STOPS and returns an `[ESCALATION]` to re-scope — it never silently grinds past the budget. A brief with no budget is incomplete.
6. **No bare multi-hour autonomous loop (gate 4).** A hetero implement/review loop that runs for hours MUST have a named depth-0 clock owner armed with the sensing watcher and the convergence brake ([`scripts/check-loop-convergence.js`](../scripts/check-loop-convergence.js) — gates 1 + 3; see [`skills/ceo-agent/references/level-front-door.md`](../skills/ceo-agent/references/level-front-door.md) § 裸跑禁令). Unwatched hours-long self-directed loops are the banned "bare run" shape.
7. **Input must fit the engine's context window (gate 7).** Every rail runs the context-window gate before spawning a runner; an over-budget unit fails closed rather than letting the engine compact its way through. See § Context-window gate.
8. **A brief that relies on rules in a subdirectory says so.** Codex, agy and OpenCode do not descend into subdirectories, so when a dispatch brief relies on the rules of `scripts/`, `skills/`, `references/`, `platforms/` or `mods/`, it must say "read <subdir>/AGENTS.md first" (the stub names the `CLAUDE.md` to read in full). Mechanised for `dispatch-author.sh` (codex/agy, BL-0387): `scripts/lib/subdir-agents-md.js` prepends the line for every `dir/` mentioned in the brief whose `<dir>/AGENTS.md` is a regular file, before the author wrap; a brief already carrying the line is left alone.

## Runner choice and guidance profile are separate

Heterogeneous dispatch chooses a runner; capability admission decides whether that exact
model/runner/configuration/deployment may hold the requested role; the execution-profile compiler
then chooses `guided` or `autonomous`. A strong model is not admitted merely because its name
appears in a static routing table, and a guided profile cannot turn an unqualified model into an
owner or reviewer. Fallback repeats admission and profile resolution for the replacement identity
instead of inheriting the failed engine's grant.

[`scripts/dispatch-local-openai.js`](../scripts/dispatch-local-openai.js) is a deliberately narrower
adapter. It sends one bounded author/reviewer prompt with no repository tools, under a protected
roster, deny-by-default egress, pre/post identity binding, a one-slot lease, capacity checks, and
cancellation/recovery checks. It is not a `dispatch-hetero.sh --runner`, implementer, owner, or
agentic harness. The generic transport contract has fake-server coverage; no live local runtime
row or local agentic runner is claimed in this release. A `finish_reason=length` reply with no
content fails closed as `output_budget_exhausted`, the same name as the anthropic-compatible rail.

## Cursor broker implementer

`dispatch-hetero.sh --runner cursor` uses the shared broker, with the default model from
`scripts/lib/cursor-model.sh` (`composer-2.5`). A non-composer model is a precondition failure.
The model-name `auto` guard still refuses `cursor-` and the legacy Cursor-hosted IDs; unpinned
pace selection can choose the Cursor implementer. No review or author pool gains Cursor.

All shared-root and socket access runs through one `sg lanegit -c` seam. The helper creates
`/srv/cursor-work/<dispatch-run-id>` exclusively, under umask 007, as a standalone clone of the
dispatch worktree's HEAD with `core.sharedRepository=group`. It sends that clone to the broker,
applies the returned diff onto the real dispatch worktree only on clean success, and removes
only the clone this invocation created. Existing wrapper commit and tip verification still run.
Existing paths are refused and never cleaned. TERM/INT cleanup also removes the owned clone.

The client writes one JSON line to `/srv/cursor-broker/sock` and reads one response line.
Request keys are exactly `worktree`, `prompt`, `model`, `timeout_s` (integer 60–3600).
The edit-only directive is prepended; the final UTF-8 prompt must fit 64 KiB, checked locally
before worktree creation and again by the client. Only `diff`, `log`, `run_id`, `verdict`,
and `reason` survive response projection. Result JSON adds `broker_run_id` and
`broker_diff_sha16` (first 16 hex characters of SHA-256 over the exact returned diff text).
`timeout` uses the existing `failure`/`timed_out: true` outcome; `rejected` and
`agent_failed` become `failed` with the broker reason; `stopped_billing` becomes `failed`
with `reason: cursor_stopped_billing`.

`scripts/lib/cursor-quota-observe.js` records clean done as available and billing stop as an
exhausted quota refusal in `fleet.quota/1` (`quota/cursor/default.json`). Exhaustion lasts one
hour, after which pace may recheck by dispatching again; clean done clears it. Without a quota
reading, an observed-available Cursor is ranked after every usable measured reading, with null
usage/slack, never an invented zero. Existing qualification checks still apply.

Test seams: `AUTOPILOT_CURSOR_BROKER_SOCK`, `AUTOPILOT_CURSOR_WORK_ROOT`, and
`AUTOPILOT_CURSOR_GROUP_WRAPPER` (executable taking `lanegit -c <command>`). The default is
`sg`; tests replace it with a no-op wrapper and use a Node stub socket. Retained
`--cursor-bin` flag has repository consumers, but the broker-backed implementer
refuses it because the broker does not expose that option. Review/author CLI behavior
is unchanged. Rollback: revert this change and regenerate the Codex package; the legacy
local implementer then requires its own CLI login again.

Verification: `hooks/tests/cursor-broker-runner.test.sh` covers wire keys, clone sharing,
commit/hash/cleanup, billing exhaustion, local model/size refusals, auto choice and failure mapping.

## Codex 登入續期空窗

codex 只有在登入到期前不到 5 分鐘（或已到期）時，跑一般指令才會自己續期；派工的登入副本閘門卻要求剩餘時間超過本次上限加 10 分鐘，兩者之間有一段派不出去的空窗。
現在登入副本被拒為剩餘時間不足時，會等到到期前 4 分鐘，再以正本所在帳號跑一次唯讀的 `codex exec` 讓它續期，續好後重試一次副本；等待超過上限就直接拒絕、不等。
最多等多久由 `AUTOPILOT_CODEX_RENEW_WAIT_S`（秒，預設 4500）決定，傳給 `login-copy.js --renew-wait-seconds`；設為 `0` 即關掉等待、回復立即拒絕。

## Kimi broker implementer

Kimi implementers reuse the [Cursor broker](#cursor-broker-implementer) client, shared-clone
lifecycle, exact request keys and response projection. Default model: `kimi-code/kimi-for-coding`.
For both brokers, socket and work root can also come from `AUTOPILOT_BROKER_PATHS_FILE`, defaulting to `${XDG_CONFIG_HOME:-$HOME/.config}/autopilot/broker-paths.json`; environment overrides take precedence, and invalid files fail.
Deployment policy is configurable: `AUTOPILOT_KIMI_BROKER_SOCK` (`/srv/kimi-broker-team/sock`),
`AUTOPILOT_KIMI_BROKER_WORK_ROOT` (`/srv/kimi-work`), and
`AUTOPILOT_KIMI_BROKER_MODEL_PATTERN` (`^kimi-code/[A-Za-z0-9._-]+$`). Invalid patterns and
nonmatching models fail locally. `AUTOPILOT_KIMI_GROUP_WRAPPER` defaults to `sg` with the
same `lanegit -c <command>` test seam. No local login is consulted on the default path.

The existing Kimi edit-only directive is prepended exactly once, within the 64 KiB limit.
The operator-based cloud gate runs before clone creation or a socket connection. Returned diffs are applied to the dispatch worktree and committed by the existing wrapper. Clone deletion uses only the validated dispatch
run-id child path created by this invocation; broker response paths never control cleanup.
Results include `broker_run_id` and `broker_diff_sha16`. Verdict mapping matches Cursor:
`stopped_billing` → `failed` / `kimi_stopped_billing`, `timeout` → `failure` with
`timed_out: true`, and other unsuccessful verdicts → `failed` with the broker reason.

`kimi-quota-observe.js` consumes structured broker verdicts: billing stop blocks selection
for one hour, done clears it. Implementer pace and topology selection require an actual Unix
socket and no exhausted observation, regardless of a local binary or login. Measured quota,
role, CN and qualification rules still apply; no quota percentage is invented. The stock
disabled list retains minimax and permits eligible broker-backed Kimi implementers.
A missing broker never falls back to the local CLI. `kimi-local-stop` still blocks local
reviewer, author, foreman, qualification, version, readiness and capability-probe paths.
Jury review seats use `dispatch-review.sh` and keep that local-stop gate. Explicit `--kimi-bin`
also keeps the gate, its test-only allow seam and argv byte guard. Rollback: revert the Kimi
broker migration and regenerate the Codex mirrors; retain the local-stop gate until local
CLI execution is separately authorized.

**cc-shim route (kimi via an Anthropic-compatible endpoint, Fleet task 01M9CMG9C16WF78HY0GGJSWMSD).** Same shape as minimax: `--runner cc-shim --endpoint kimi` drives the claude CLI at the Moonshot Anthropic-compatible coding endpoint, with no kimi CLI and no broker, so `kimi-local-stop` does not apply. It is explicit only (never chosen by auto or the shed route; the broker path stays the default for hosts with a socket). Roster: `resolve-endpoint.sh kimi` must exit 0 (`AUTOPILOT_ENDPOINT_KIMI_URL` and `_TOKEN`); otherwise dispatch refuses with `cc-shim kimi endpoint not in the endpoint roster` and never falls back to the local CLI or the broker. An unpinned call uses model `kimi-for-coding`, overridable with `AUTOPILOT_KIMI_CCSHIM_MODEL`; an explicit `--model` wins. Operator is moonshot (restricted, `cloud-operators.json`): the CN gate judges it like minimax, so only cookys/autopilot and cookys/fleet origins with a clean code-only brief pass. Test: `hooks/tests/dispatch-hetero-kimi-ccshim.test.sh`. Rollback: revert this change (the broker path is untouched) and regenerate the Codex mirrors, or simply stop using `--endpoint kimi`.

Verification: `hooks/tests/kimi-broker-runner.test.sh` uses a stub socket for commit/hash/cleanup,
structured quota, model/CN refusal with no connection, and every automatic admission source.

### Kimi clean-brief path (`scripts/kimi-clean-dispatch.js`, Fleet task 01M8NB95C6YD00CKJR5AZ8T52T, PM go B)

Why ordinary kimi dispatch rarely lands: the broker clones the dispatch worktree (a full repo checkout) into `AUTOPILOT_KIMI_BROKER_WORK_ROOT`, while the restricted-operator branch of the CN gate admits only a fresh directory outside every git work tree holding only gated files, a declared tier (T0/T1), exactly one `--source-repo` and a `Brief-Class: clean-sandbox` brief. `--scratch` would give that sandbox but refuses broker kimi, so pace's kimi seat is excluded with `cn_gate:restricted_operator_private_workdir`. The gate is unchanged.

The entry builds the one shape the gate accepts: sandbox with only the brief (gate cwd), gate over every file to be sent, then a one-commit send repo whose files equal the gated files by sha256 (read back into `gate_readback`), then the existing `cursor-broker-run.js` through the group-wrapper seam. Hard conditions: non-private lane and mechanical role only (registry data_class private and unregistered lanes are refused at entry), `--no-private-data` attestation, `AUTOPILOT_TEST_CN_GATE_OFF` refused, send repo only under `/run/user/<uid>`, `/dev/shm` or `/tmp` (its path is the clone origin). The result JSON carries `needs_non_cn_review: true` and `auto_merge: false`; the patch goes to `--patch-out` and is never applied to a repo; a non-CN engine reviews it first. `--check-only` prints the gate readback without sending. It is an explicit entry, not a pace selection: pace-select's kimi prompt-file condition is unchanged.

#### From-scratch entry (`--from-scratch`, race lanes)

Same script, off by default (config `kimi_scratch_entry` or `AUTOPILOT_KIMI_SCRATCH=1`; `0` forces off). For a race lane's from-scratch build (game-lead task 01M8NB6MRM). The gate cwd is an empty `scratch-*` directory under `AUTOPILOT_KIMI_BROKER_WORK_ROOT` (`/srv/kimi-work`) holding only the brief; it is never `git init`ed and is refused (`sandbox_git`) when it or any ancestor holds a `.git`. `--source-repo` (the race repo) is required and is only shingle-compared, no file of it is sent; the one-commit send repo is a separate temp directory as before. The gate is unchanged and not skipped. Lane must match `routing-table.json` `kimi_scratch_lanes.patterns` (`^aaa-race-[a-z0-9-]+$`; the game lead may register more race lanes there) after the private-lane exclusions (registry data_class private or unregistered; unreadable registry fails closed) have been applied first. Role may be `implementer` on this entry only; the mechanical-role entry above is unchanged. The result JSON carries `entry: "from-scratch"`, `needs_non_cn_review: true`, `auto_merge: false`: a non-CN engine (the game lead) reviews the patch before anything is committed into the race repo; Kimi touches no repo and the patch exists only at `--patch-out`.

`--engine pi-minimax` (needs `--from-scratch`; tier T0 only, `engine_needs_scratch` / `tier` refusals otherwise; `--pi-bin` defaults to `pi`, model defaults to `MiniMax-M3`) takes the same entry checks, then runs MiniMax through `scripts/lib/pi-rpc-run.js` on this host: the sandbox is a fresh empty `mkdtemp` directory under `XDG_RUNTIME_DIR` (else `TMPDIR`), never git, refused (`sandbox_git`) under any git work tree, and is deleted at the end. The unchanged gate runs with runner `pi` / endpoint `minimax` before pi starts, with no skip path; the result JSON has the same fields (`engine.runner` is `pi`), and the patch of new or changed files lands in `--patch-out`.

With `--from-scratch --engine endpoint --endpoint glm|minimax`, Claude runs in the same clean sandbox after the `cc-shim` gate accepts the brief (GLM T0/T1, MiniMax T0), defaults to `glm-4.6` or `MiniMax-M2` unless `--model` is supplied, and reports `rounds` and `duration_s` alongside the patch.

Run notes for pi-minimax (cuda smoke 2026-11-30): a non-login shell must set `XDG_RUNTIME_DIR=/run/user/<uid>`, else the shingle index throws and the gate reports `restricted_operator_shingle_unavailable`; `--source-repo` must be a git directory with at least one commit (a plain directory gives `restricted_operator_shingle_source_missing`; its text must also hold at least one 8-word window, since a source repo with only a few words builds no index and gives `restricted_operator_shingle_unavailable` too: game-lead 2026-12-01 measured it, a 3-sentence filler txt in the source repo made the gate pass); pi needs its own minimax login on the host (`No API key found for minimax` means the operator has not logged pi in; agents never add credentials).

### Root-scan guard

A kimi job must not start `find`, recursive `grep`/`egrep`/`fgrep`, or `rg` at the filesystem root (`/`, and paths that resolve to it such as `//`, `/.`, `/..`, `/tmp/..`). `scripts/shims/root-scan/` holds `find`, `grep`, `egrep`, `fgrep` and `rg` wrappers that call `scripts/root-scan-shim.js`. On a refusal the shim appends one JSON line (`ts`, `tool`, `argv`, `cwd`, `reason`, `pid`) to `$AUTOPILOT_ROOT_SCAN_AUDIT` when that variable is set (file created mode 0600), writes the same line to stderr prefixed `root-scan-guard: refused: `, and exits 126. Anything else execs the next binary of that name on `PATH` outside the shim directory. The broker deployment must prepend `scripts/shims/root-scan` to the job `PATH`. This tree does not deploy that change. Non-recursive `grep` of a file under `/` is allowed. Every grep token and every find token is checked for a root path. Suite: `hooks/tests/root-scan-guard.test.sh`.

## Pace-aware engine choice

[`scripts/pace-select.js`](../scripts/pace-select.js) reads existing `capacity.pace/1` telemetry
(`$AUTOPILOT_PACE_FILE`, default `$HOME/projects/capacity/out/pace.v1.json`). Quota selection is on by
default in `dispatch-hetero.sh` (implementer), `dispatch-author.sh` (author) and `dispatch-review.sh`
(reviewer). A caller-supplied runner or model, including a strict contract/roster tuple, remains pinned.
Hetero retains `--pace-role <role>` to override the selection role. The review rail's default retreat
picker also uses pace, excluding the failed model and the implementer's family; explicit roster
fallback overrides keep their existing precedence.

```bash
# Standalone: 0 = chosen, 2 = invalid input/config, 3 = no admissible reading
node scripts/pace-select.js --role reviewer --json

# No runner/model: choose by quota
scripts/dispatch-hetero.sh --no-campaign --branch feat/x --prompt-file brief.md
scripts/dispatch-author.sh --prompt-file brief.md
scripts/dispatch-review.sh --diff-file change.diff --spec-file brief.md
```

### Reviewer seat booked before the implementer launches (Fleet task 01MASSMWFWAHW21FTJZ7X6772T)

`dispatch-hetero.sh` books the review seat BEFORE the implementer worker starts (implementer role
only; reviewer dispatches, verifiers and the foreman rail never book). The booking calls
`pace-select.js --dispatch --role reviewer` with the author's family excluded — the family comes
from `lib/cn-model-dispatch-gate.js` `familyOf` (the same judgment the CN gate and
`--exclude-family` compare), plus the implementer choice's own `reviewer_exclude` keys — and with
the same `--prompt-file` cloud gate, reading only the quota table, never calling a model. The
record rides the manifest and result JSON as `reviewer_booked`
(`{engine, runner, model, endpoint, family, implementer_family, booked_at, reason}`; `engine`
null + `reason` + one stderr line when nothing was bookable — selection failure, 10 s timeout
(`AUTOPILOT_REVIEWER_BOOK_TIMEOUT`), or no admissible seat never blocks the dispatch and never
changes its exit code). Every manifest rewrite preserves the field.

`dispatch-review.sh` consumes the booking when no runner/model was named: the matched dispatch
record (the same `seat-fallback.js infer-family` lookup that infers the author family) carries a
booked seat, the review uses it first, and the result records `reviewer_booking:
{used: true, run_id}`. A seat that is same-family, quota-spent, auth-missing, CN-barred or
otherwise unusable falls back to the default selection with `{used: false, reason}` and the booked
key excluded; a caller-named runner/model behaves exactly as before and records
`{used: false, reason: "explicit"}`. `scripts/reviewer-booking-readback.js` reads the run
manifests and prints `讀回1 件數=<n> 開工前訂好=<n> 不同家=<n> 提交=<head12>` (`--json` lists each
record's run_id and fail reasons; `--since <ISO>` scopes to post-launch records).

A one-line dispatch (ordinary backlog work, no sealed campaign) must carry `--no-campaign`; under Mission enforce the rail refuses it with `precondition_failed` (exit 2) otherwise. An active l5/l6 session-mode marker also refuses `--no-campaign` (`precondition_failed`): the flag does not leave an active campaign.

- **Eligibility before ranking**: merge `scripts/lib/noncq-pools.json` with `pools` in
  `scripts/lib/routing-table.json (pace)`, including scarce `codex A` / `codex B`. Remove `_disabled` and
  `--exclude` keys. Eligibility comes from matching runner/model and role in `autopilot.qualified/1`
  (`pass` or `provisional`; `--qualified` / `$AUTOPILOT_QUALIFIED_FILE`, default
  `$HOME/.autopilot/qualified.v1.json`); a missing file uses the role lists in `routing-table.json (pace)`.
  `role_models` applies before qualification, so implementer agy uses hydrogen's qualification.
  The CN dispatch gate receives the task brief, diff and role before endpoint checks or ranking.
  Availability windows, seam dates, endpoint readiness and the DeepSeek pairing requirement still apply.
  `class: "claude"` rows are excluded.
- **Cursor / Kimi behind-pace preference**: for `implementer` dispatches, eligible `cursor` and
  `kimi` seats (`kimi` also requires at least one `--prompt-file` and every `--prompt-file` passing
  `scripts/lib/cn-model-dispatch-gate.js`, else it is excluded with `reason: "cn_gate:<reason>"`;
  with no `--prompt-file`, `kimi` is not preferred and stays on the ordinary rules) get a yes/no
  preference **before** normally-scored candidates whenever behind pace (`selected_by` / `reason` =
  `"behind_pace"`). Behind is never scaled or boosted proportionally by how many points behind a pool
  is. `over_ceiling`, `--exclude`, `_disabled`, broker-unavailable and exhausted-kimi rules apply first
  and are never overridden by behind-pace preference. When a fresh `capacity.pace/1` row with finite
  `used_pct` and `expected_pct` exists for that pool (for `kimi`, reading freshness is judged by row
  `seen_at` within 24 h, never by `reset_at` or file mtime), it wins (`basis: "pace"`, behind iff
  `status` is `ALERT_behind` or `behind_early` in `scripts/lib/pace-reading.js`; any other status is
  not behind). Otherwise `scripts/lib/broker-run-pace.js` counts today's completed `Asia/Taipei` runs
  from `broker_audit` in `scripts/lib/routing-table.json (pace)` (defaults `/srv/cursor-broker/audit.tsv` and
  `~/.local/state/kimi-broker/audit.tsv`, overridable via `AUTOPILOT_CURSOR_BROKER_AUDIT` and
  `AUTOPILOT_KIMI_BROKER_AUDIT`) against `daily_run_targets` (`{ "cursor": 15, "kimi": 12 }` times
  the elapsed fraction of the Taipei day; `basis: "proxy_runs"`). This daily-run proxy measures runs
  per day, not quota percent (`note: "runs per day, not quota percent"`, alongside `runs_today`,
  `daily_target` and `expected_runs` on the winner and in `candidates`), and is retired automatically
  when a fresh `capacity.pace/1` reading exists. Missing or unreadable audit files emit `basis: "none"`,
  never throw, and preserve existing fallback behaviour (`cursor` last fallback when not behind).
- **Quota score**: among eligible fresh keys below the ceiling (when no behind-pace `cursor`/`kimi`
  is preferred), maximize `(100 - used_pct) / max(hours_to_reset, 1)` to use quota before reset.
  Equal scores prefer larger slack (`expected_pct - used_pct`), then the existing `priority.<role>`
  order. Alias pools use the same comparison. Priority, linear pace and `WARN_*_low` no longer
  override the score; `selected_by` is `quota_score`, `low_keys` is diagnostic, and `over_pace`
  reports whether the winner's slack is below -10. `reviewer_exclude` (implementer role only) still reports the winner's
  family keys.
- **Ceiling**: `PACE_CEILING_PCT` in `scripts/lib/routing-table.json (pace)` defaults to **85**; an alternate
  roles config via `$AUTOPILOT_PACE_ROLES` can override it. Readings at or above it are excluded
  from automatic selection and listed with `reason: "over_ceiling"`. A fresh high reading is
  excluded even when its other pace fields are incomplete. If only over-ceiling readings remain,
  dispatch refuses instead of quietly selecting an over-ceiling default.
- **Recent stale readings**: `stale === true` is usable as `status: "stale_recent"` only when
  `used_pct` is finite, `reset_at` is in the future, and `seen_at` is within the preceding 24 hours
  (inclusive). Every fresh reading ranks ahead of every recent stale reading. Older, future-dated,
  missing or incomplete stale observations remain unknown. Fresh readings retain the finite
  `used_pct` / `expected_pct` requirement. Reset hours come from `hours_to_reset`, or a future
  `reset_at` when hours are absent. Missing slack on recent stale rows remains unknown, never zero.
  A schedule-only seat without quota ranks below usable readings. No telemetry file/schema is added.
- **Missing data**: no usable reading yields `pace_unknown`; dispatch prints that reason and keeps
  its existing behavior. Hetero falls back to its agy default; the review fallback picker retains its
  configured chain. Author/review single-seat calls retain their existing required-runner/model
  preconditions when no choice can be made. Missing, unreadable or invalid pace data itself never
  fails dispatch. Invalid qualification/config data still fails closed for automatic selection.
- **Messages and manifests**: selection prints one stderr line such as
  `pace: chose codex (13% used, resets ...) over agy (quota_score; grok: over_ceiling)`.
  All three run manifests record `pace_choice: {engine, used_pct, reset_at, runner_up, reason}`;
  hetero also retains the full `engine_choice`. A named engine with fresh usage above the ceiling
  prints `pace: grok is at 93% of its 7-day window (resets ...); named by caller, dispatching anyway — codex has 87% left`
  and continues. Named seats do not claim an automatic `pace_choice`.

## Outbound secret scan (alfred audit 01M7QZ9T)

`dispatch-review.sh` and `dispatch-author.sh` run [`scripts/lib/outbound-secret-scan.js`](../scripts/lib/outbound-secret-scan.js) over the payload actually sent (review: the assembled prompt file holding diff, spec, pack and checklists; author: the final prompt file, wrap included) right before any runner spawns, for every runner. The operator-based cloud gate runs before it and requires the same fresh-sandbox/clean-brief checks. For `Task-Shape: from-scratch` briefs, [`scripts/dispatch-from-scratch.sh`](../scripts/dispatch-from-scratch.sh) automates the empty non-git sandbox and CN engine routing (minimax first, kimi second).

- Hit or unreadable input: nothing is spawned. Author returns `runner_failed` (exit 3); review has no `runner_failed` status, so it returns its `precondition_failed` (exit 2). On a hit the reason is `outbound_secret：送出檔（任務書|差異檔）第 N 行: <category>`, N being the line in the file about to be sent; at most 5 entries joined by `、`, the rest counted as `（另有 N 筆）`; unreadable input gives `outbound_secret：unreadable`. It carries line numbers and category names only, never the matched text.
- Categories: `pem_key`, `bearer_token`, `token_prefix` (the shared `hooks/_shared/secret-patterns.js` list), `long_base64` / `long_hex` (run of 512 or more), `number_run` (64 or more consecutive comma-separated numbers), `b64_key32` (43 base64 chars, optional `=`). A 43-char candidate must contain one of `0-9+/`; letters-only is an identifier. Non-UTF-8 or NUL input is refused (exit 2).
- `url_credentials` (user:password in a URL authority): exempt only when the host is an RFC 2606 / 6761 reserved name — `example.com`, `example.net`, `example.org` and their subdomains, or any host ending in `.example`, `.invalid` or `.test` (case-insensitive, optional numeric port). The host field must contain only alphanumerics, dots and hyphens (a host with `@`, `%` or a backslash is still flagged); internal addresses, localhost and IPs are still flagged, and other rules still apply to a key-shaped password on a reserved host. Counterexamples in specs should use the `.invalid` domain.
- Allowlist for known-public vectors: `.autopilot/outbound-scan-allow` in the repo root, one line `<sha256 of the exact matched token> <category> <reason>` (`#` comments allowed). The sha is of the token, not the file, so the rest of the file stays scanned. Override path: `AUTOPILOT_OUTBOUND_SCAN_ALLOW`. Get the sha with `printf '%s' "$TOKEN" | sha256sum`.
- Test: [`hooks/tests/outbound-secret-scan.test.sh`](../hooks/tests/outbound-secret-scan.test.sh) (fake tokens built at runtime; stub runners touch a sentinel).

## Context-window gate

[`scripts/check-context-window.js`](../scripts/check-context-window.js) (+ the sourceable wrapper [`scripts/lib/context-window.sh`](../scripts/lib/context-window.sh)) answers one question before anything is spent: **does the input we are about to feed this engine fit its context window?**

Why it exists — measured on this machine, not assumed. A read-only scan of 1231 headless `codex_exec` dispatch sessions (90 days, `~/.codex/sessions`, real `event_msg.token_count` telemetry):

| Signal | Value |
|--------|-------|
| Total dispatch tokens | 788.0M — **98.4% of it input** |
| Sessions that hit a context wall (compaction) | 53 (**4.3%**) |
| Tokens burned by those 53 | **322.9M = 41.0% of the whole corpus** |
| Of those 53, `gpt-5.3-codex-spark` | **52** (observed window 121600) |

The cost driver is oversized input meeting a small window — not output volume, and **not** review-loop round count (a measured 76-round cluster cost 7.9M; a 41-round cluster cost 60.9M because it fed 5.4M/15.9M single-turn inputs). This gate replaces `dispatch-review.sh`'s former hardcoded 96 KB advisory, which was engine-agnostic and therefore meaningless: the same 400 KB diff overflows spark's 121600 window and sits comfortably inside grok-4.5's 500000.

```bash
# Standalone
scripts/check-context-window.js --model gpt-5.3-codex-spark --file prompt.txt --file diff.txt
# → {verdict: OK|OVER_BUDGET|UNKNOWN_WINDOW, window, window_source, estimated_tokens, threshold_tokens, ...}
# exit 0 = may dispatch · 1 = blocked · 2 = usage error

# On any rail (default mode = block)
scripts/dispatch-hetero.sh --model X --prompt-file p.txt --context-window warn
AUTOPILOT_CONTEXT_WINDOW_GATE=off scripts/dispatch-review.sh ...
```

Rules that make it safe to leave on:

- **The estimator rounds UP** (bytes ÷ 3.5, the repo's blended divisor). Under-estimating is the one direction that silently defeats the gate.
- **Window resolution order**: `--window` > a recorded `context_window` capability observation > the built-in observed-default table > unknown. The table is seeded from real runtime telemetry, never vendor claims, and records the **minimum** where a model was observed with more than one window (spark: 121600 and 258400 → 121600 wins).
- **Unknown window never blocks** by default — a new engine must not become undispatchable because nobody has observed it yet. `--strict` flips this for callers that want it.
- **The gate is a cost control, not a security boundary.** If the gate itself cannot run (no node, script missing), it warns and lets the dispatch through rather than turning a tooling fault into a dispatch outage. Only a real `OVER_BUDGET` blocks.
- **Reason strings carry no double quotes** — they are interpolated into shell-assembled JSON by the rails.

Recording an observed window (so the gate stops guessing from the table):

```bash
echo '{"schema_version":1,"observed_at":"...Z","runner":"codex","model":"<id>","role":"implementer",
  "capability":{"quota":{"status":"unknown","confidence":"low","ttl_seconds":0},
                "context_window":{"total_tokens":121600,"evidence":"token_count.model_context_window"}}}' \
  | scripts/engine-capability-state.js record --file /dev/stdin
```

`context_window` merges **role-agnostically** (a window belongs to the model, not the seat) and a `null` reading never clobbers a valid one.

[`scripts/resolve-review-loop.sh --input-bytes N`](../scripts/resolve-review-loop.sh) reports — never rewrites — a roster seat whose window cannot hold `N` bytes, appending to the existing `capability_warnings` array. Same posture as the quota path: the resolver states the fact, the consumer decides per `on_engine_unavailable`. No new contract field exists, so `check-context-window.js` stays the single source of window truth.

### agy `--print-timeout` — a Go duration, normalised by `lib/agy-timeout.sh`

agy rejects a unitless `--print-timeout` (`time: missing unit in duration`). Every rail that forwards its
`--timeout` to agy (author, review, hetero, explore, cleanroom-launch) calls `agy_print_timeout`: digits
become `<n>s`, a value with a unit (`9m`, `900s`, `1h30m`) passes unchanged, anything else is refused
before agy runs. Note: in `dispatch-review.sh` a bare number still means milliseconds for the
`anthropic-compatible` runner only; for agy it is seconds. Test: `hooks/tests/agy-print-timeout.test.sh`.

When the timer fires, agy 1.5.23 still exits 0. The stream-json `result` event keeps `status: SUCCESS` and sets `finished_reason` to `print_timeout`; `response` may be empty or a partial text. `scripts/lib/agy-stream-json.js` treats that structured field (never the response prose) as a failure before the empty-response check: both the default parse and `--text-compat` exit 1 and write one stderr line beginning `agy-stream-json.js: agy_print_timeout:` (`--text-compat` still writes the partial text to stdout). `dispatch-hetero.sh` reads that line from the helper's stderr file (including under `--sandbox bwrap` and in the detached child). The outcome is `error_category: timeout` and an error string containing `agy print timeout`, with status `failure`, or `dirty` when uncommitted edits remain. A commit already captured stays in `commit` and the worktree is kept; the run is not `committed`, `question_suspected`, `engine_unavailable` or `network_failed`. A run whose stderr lacks that line is unchanged.

### agy prompt transport — stdin stream-json, argv wall removed, stdin wall fail-closed

`agy -p <prompt>` puts the whole prompt in ONE argv string, and Linux caps a single argv string at
`MAX_ARG_STRLEN` = 32 × PAGE_SIZE (131071 usable bytes) — a per-string limit unrelated to the far
larger `ARG_MAX`. Over it, `execve` failed before agy started and the seat looked stalled. The old
`agy-argv-ceiling.sh` guard refused such prompts by name.

Since agy 1.2 the prompt travels on **STDIN** instead, so the argv wall is gone and that guard with
it. **The stdin path has its own, silent wall** ([BL-0021](../project/backlog/BACKLOG.md), kept open): a
tail-nonce probe on this host got the nonce back at 175,145 B and not at 200,344 B, and above the
wall agy still returns `status: SUCCESS` with `response: ""` — an empty "review" that reads as a clean
pass. The same binary, model and bytes pass on another host, so the wall is a **deployment property**
no constant can predict. The helper therefore **fails closed**: an encoded stdin line over
`AUTOPILOT_AGY_STDIN_MAX_BYTES` (default **170000** bytes, deliberately below the measured-safe
175,145; a positive integer, anything else falls back to the default) is refused with the typed reason
`agy_stdin_ceiling` on stderr and helper exit **3**, and agy is never spawned. The rails surface it as
their ordinary runner failure (author `runner_failed`, review `no_verdict`, hetero not `committed`,
loop seat unreviewed). The wall is really in **tokens** (agy 1.4.6, 2026-10-24: 87,366 input tokens answered,
97,652 and 97,653 returned `SUCCESS` with `response: ""`), so the byte cap alone cannot fail closed for
token-dense content; the helper also refuses, with the same rail failure types, a `SUCCESS` whose response
is empty (`agy_empty_response`) or whose `result.usage.input_tokens` is at or over
`AUTOPILOT_AGY_INPUT_TOKEN_CEILING` (default **95000**; `agy_input_truncated`). Raise the variable only on a host where you measured it; lifting the cap for
good needs the per-machine measurement or a rail tail-nonce self-check BL-0021 describes. Every agy
prompt rail — `dispatch-review.sh`
(including the blind cleanroom launcher), `dispatch-hetero.sh`, `dispatch-author.sh`,
`dispatch-explore.sh`, and `hetero-review-loop.js` through `dispatch-review.sh` — goes through
[`scripts/lib/agy-stream-json.js`](../scripts/lib/agy-stream-json.js) (the dormant `qc-panel.js`
— ADR-0002 — keeps its own in-process argv path and ceiling):

- argv gets `--input-format stream-json --output-format stream-json --print=` — `--print=` NEEDS the
  `=`; a bare `--print` swallows the next flag as its prompt and exits 2. stream-json input requires
  stream-json output.
- stdin gets one NDJSON line `{"event":"user","message":{"content":"<prompt>"}}`, built with a JSON
  encoder (`message.text` and other event names are silently wrong).
- the `{"event":"result","result":{...}}` event decides: `status:"SUCCESS"` → `result.response` is
  what the rail used to read from stdout (hetero/review/cleanroom use `--emit envelope`, which
  re-emits the `result` object in the legacy `--output-format json` envelope shape so
  `dispatch-status.js --agy-envelope` is unchanged); `status:"ERROR"` or no `result` event → the
  helper exits 1 with the reason on stderr, which each rail already treats as its runner failure.
  An agy that itself exits non-zero is passed through.

Other runners are unaffected (codex/grok take `--prompt-file`; cc-shim takes STDIN; the Cursor implementer sends inline text to its broker).
`kimi` still has its own argv-only wall (`MAX_ARG_STRLEN`), as does the qualification-review provider's
agy/kimi transport — see their own sections.

### Chinese-model dispatch gate (Fleet task 01M7E2A1, operator card d-1dfcf757)

The gate follows the operator that receives the payload. Its operator inventory is `scripts/lib/cloud-operators.json`; names and resolved host suffixes identify the operator, and a Chinese-family endpoint with no inventory match fails closed. Restricted operators are Kimi/Moonshot, Zhipu GLM, Alibaba DashScope/Qwen, DeepSeek API, MiniMax and Qoder. Self-hosted Qwen/GLM endpoints remain unrestricted only when their listed local name resolves to a local host; an external host behind a local name is refused as `local_name_external_host`.

A restricted operator may receive from-scratch work only when the dispatch cwd is a fresh directory outside every Git work tree, contains only dispatcher-created files for that run (including the brief), and every brief passes AR-redact masking and the outbound/leak scan with zero findings. Card d-68d55b35 (2026-12-09) is a narrow exception: moonshot (kimi) and minimax may take a code-only brief when `remote.origin.url` normalizes to exactly `cookys/autopilot` or `cookys/fleet` (ssh `git@<host>:owner/name` or `https://github.com/owner/name`, trailing `.git` stripped); the brief must still pass `scanBrief`, outbound-secret-scan, and the personal-data checks, and a hit is `cls: repo_allowlist` with no bypass flag. Any existing private checkout or work requiring existing code/data is refused. Refusal classes are exactly `restricted_operator_private_workdir`, `restricted_operator_brief_scan`, `restricted_operator_unknown_endpoint`, and `local_name_external_host`. Every rail supplies the resolved endpoint, cwd and brief path before spawning; `filter-ladder` removes refused rungs.

### Cross-family rule for plan review (and consult labelling)

`dispatch-plan-review.js` applies the code-review family gate (`scripts/lib/review-family-gate.js`): READY needs at
least one reviewed seat whose model family is not Claude's (`plan_review auto` falling back to `opus/high@claude-native`
therefore cannot reach READY). A Claude-only panel gets CONDITIONAL with `policy_reason: no_cross_family_seat`
(terminal), and `check-phase-review-receipt.js --plan-artifact` fails. The only exception is
`--same-family-exception "<d-xxxxxxxx|fleet message id>: <reason>"`, recorded as `same_family_exception` in the artifact.
`dispatch-consult.sh` may fall back to `sonnet/high@claude-native`, but a Claude-family consult result carries
`same_family_opinion: true` (JSON, plus a 同家族意見 first stderr line) and is never counted as a review seat
(`isConsultResult`; Mode A refuses such a seat artifact).

### Transport fallback for a frozen plan-review seat

A seat in a `dispatch-plan-review.js` manifest may declare **`transport_fallback`** — a second pipe
to the SAME logical reviewer:

```json
"transport_fallback": { "runner": "cursor", "model": "cursor-grok-4.6-xhigh",
                        "endpoint": "default", "qualification_status": "qualified" }
```

It is not a seat and not a tuple. It carries no `id`, `family`, `role` or `effort` on purpose: the
seat's identity does not change, `minimum_distinct_families` is computed from **logical** families
only, and the effort is inherited. A transport event that could move the decorrelation math would be
a semantic substitution wearing a transport costume — which is what the seat's separate
`fallbacks[]` array already is, openly, and what this is deliberately not.

Rules:

- **Absent ⇒ nothing changes.** The key is optional and is never materialized when absent, so a
  manifest that does not use it keeps its exact canonical bytes.
- **Fires only on a transport-class failure** — the non-`success` runner-envelope outcomes
  (`exit_failure`, `timeout`, `quota`, `unavailable`, `interrupted`). NOT on a parse or semantic
  disagreement over a healthy pipe, and NOT on `identity_mismatch`/`raw_binding_mismatch`: those are
  integrity failures, and retrying elsewhere would paper over exactly what they exist to surface.
- **Costs an attempt, never a generation.** `max_attempts_per_seat: 2` is unchanged and still frozen.
  It arms once; there is no third pipe.
- **`qualification_status: "unqualified"` is never dispatched to.** A transport failure is not an
  override for a manifest that says "do not route here".
- Receipts carry both identities: `logical_identity` on every attempt, plus `actual_transport` only
  on the attempt that used the fallback.

**The freezing authority's obligation, which no code can check**: a transport fallback must actually
reach the *same model*. `cursor-grok-4.6-xhigh` is a legitimate second pipe to Grok 4.6 for an
xAI seat; a codex pipe is not, however "qualified" it is. The schema cannot verify that two vendor
ids denote one model, so whoever freezes the manifest owns it.

**Today no shipped roster names such a pair.** The mechanism is complete and tested; a manifest that
uses it must name a runner+model that is separately qualified for the seat's role. `cursor` is not
(see the § above) — the mechanism exists and is unrouted, which is the honest state.

## What a ladder climb means (v2.36.20)

The implementer ladder is ordered cheapest-first and climbed by index on each red repair round.
Two vendor facts make a naive climb unsound across a family boundary:

- Anthropic: *"effort level names don't correspond to the same amount of thinking across models"*
  (`prompting-claude-fable-5-1`, "Consider all effort levels", read 2026-09-08).
- The vendors disagree on what `low` even does — Anthropic documents it as suppressing search,
  OpenAI documents it as ideal for tool use and search (`guides/reasoning`, read 2026-09-08).

So `medium@openai` and `medium@anthropic` are two different amounts of thinking wearing one label.
The ladder therefore does **not** compare effort labels across families to decide what is "stronger".
It uses the label only as the cost proxy it always was, and enforces one adjacency rule instead:

> Consecutive rungs may share a family **only** when the effort strictly increases.

A same-family rung at the same cost tier is a no-op climb — same model, same tokenizer, same failure
mode — so a repair round spent there learns nothing. `scripts/resolve-dispatch-topology.js` builds
the ladder to satisfy that rule, picking from the cheapest remaining tier every time, and preferring
a same-family rung when the tier already outranks the previous rung so that the scarce
different-family rungs are saved for the ties that need them. On a single-family host nothing
changes. Where a tail has only one family left, the rule is unsatisfiable and the order stands.

Within one effort rank the ladder orders by unit price (input + output micro-USD per Mtok) from the
local price cache written by `scripts/qualification-prices.js fetch` (exact `(engine, runner, model)`
match; unknown, `assumed`, or no cache sorts last, never as free), then explicit-before-legacy, latency
and engine name as before. With no cache the order is identical to the pre-price order. The resolver
only reads the cache; the SessionStart hook refreshes it (detached, at most every 24 h, off with
`AUTOPILOT_PRICES_FETCH=0` or `prices_fetch: false`). Stale prices warn in `qualification-prices.js status`
and are still used. Until model-dyno publishes `model-prices.json` there is no cache and nothing changes.

`scripts/lib/effort-scale.js` is the seam where a measured per-family effort scale would land. It is
identity for every family today, deliberately: the published evidence says the labels are
incomparable, which is not the same as knowing the exchange rate between them, and a fabricated
coefficient would re-create the defect this rule exists to avoid.

## Reviewer idle cap (BL-0293)

`dispatch-review.sh --idle-timeout <dur>` (env `AUTOPILOT_REVIEW_IDLE_TIMEOUT`, flag wins) fails a seat that has gone quiet instead of waiting for the wall-clock `--timeout`. `<dur>` is `Ns`, `Nm` or bare seconds (unlike `--timeout`, where a bare number is milliseconds).

- **Detection.** `scripts/lib/idle-watch.sh` sits between `timeout "$TIMEOUT"` and the runner command. It watches the combined size of the seat's stdout and stderr targets, which are the capture files the rail redirected the runner into; any change resets the idle clock. Output that never reaches a regular file (a cleanroom launcher, a pipe) is not watched, and the command runs unwatched.
- **Kill and verdict.** After `<dur>` without growth the whole process group is killed (SIGKILL), so no descendant survives. The seat runs as leader of its own group (`set -m`), so the kill never reaches the watcher or `timeout`: an idle kill exits 125, and a wall-clock TERM still ends as `timeout`'s own 124. The result is `status: no_verdict`, exit 1, `error` starting `seat_idle_timeout:`. It is never `format_reject`, so no same-seat re-ask.
- **Timing precision.** With bash >= 5 the idle clock is exact (`EPOCHREALTIME`). An older bash only has whole seconds, so the watcher fires only when the integer elapsed is strictly above the window + 1s: it never kills early, and an idle seat dies between the window and the window + 2s.
- **Swap the seat.** `hetero-review-loop.js collect` first walks `qc_panel.codex_quota_substitutes` in order when any seat returns `no_verdict` (quota, 429, 401, empty output, idle timeout). A CN-gate refusal is not substituted. The first substitute that reviews keeps the generation; only when every candidate fails is the generation recorded `aborted` (`seat_gap`) for a manual re-collect. The error text survives in the seat artifact. The loop passes its environment through, so exporting `AUTOPILOT_REVIEW_IDLE_TIMEOUT` before `collect` covers every seat.
- **Endpoint not configured is a skip, not a gap.** `hetero-review-loop.js collect` asks `scripts/resolve-endpoint.sh` about each seat's named endpoint before dispatching; one with no URL and no token on this account (for example `glm` on a host without `AUTOPILOT_ENDPOINT_GLM_URL`/`_TOKEN`) is left out of the generation, printed as `INFO ... endpoint_not_configured`, and recorded in the chain entry as `skipped_seats` (`status: skipped`, `reason: endpoint_not_configured`). `total_seats` and the receipt floor count only the seats that ran, so the other seats decide as usual. A half-configured endpoint, or a configured one whose run fails, is dispatched and still a normal `no_verdict` gap.
- **Quota exhausted is a skip, not a gap.** Before dispatching, `collect` asks the capability store (`engine-capability-state.js current`, exact runner + model + effort + endpoint, role reviewer) about each seat; an unexpired `exhausted` row (written by dispatch-review.sh passive capture, 1 h, or by an operator `record` with a longer `ttl_seconds` and a `reset_at`) leaves the seat out, prints `INFO ... (quota_exhausted)` and records it in `skipped_seats` with `reason: quota_exhausted`. `limited`, expired and absent rows are dispatched as before. If every seat is skipped, `collect` exits 1 with `every seat was skipped`.
- **Default is off.** Unset or `0` keeps today's behaviour exactly. A runner can think silently for a long time, and a runner that buffers its answer (`claude -p` as cc-shim and claude-native, effectively) prints nothing until the end, so any fixed default would kill healthy seats. Pick a value above the longest quiet stretch you have seen for the engine (10 minutes is a safe start for streaming runners such as grok, kimi, opencode and codex); leave it unset for buffered runners.
- **Scope.** Wired for codex (non-cleanroom), grok, qoderclicn, cursor, kimi, opencode, cc-shim and claude-native. agy and the cleanroom launchers keep their own wall cap; anthropic-compatible is a single HTTP call with its own timeout.

## Reviewer output-token budget

`dispatch-review.sh --max-tokens <n>` optionally requests a maximum model response of 1 through
200000 tokens. This is an output-token budget only: it does not limit input context, prompt bytes,
visible characters, wall time, tool turns, reasoning effort, or monetary spend. The flag is mapped
only where the installed runner exposes a verified enforceable surface:

| Reviewer runner | Mapping when `--max-tokens <n>` is supplied |
|-----------------|-----------------------------------------------|
| `anthropic-compatible` | Direct adapter `--max-tokens <n>` (Anthropic API `max_tokens`) |
| `qoderclicn` | `--max-output-tokens <n>` |
| `codex`, `agy`, `grok`, `cc-shim`, `claude-native`, `cursor` | Unsupported: exit 2 with `status=precondition_failed` before runner resolution or spawn |

`claude-native` is also an **implementer** runner (`dispatch-hetero.sh --runner claude-native`: first-party
Claude on the owner's native auth, same worktree, ledger, result JSON, wall timeout and kill-after as every other
runner). It stays EXPLICIT-only and sits behind a **one-time owner confirmation**: without
`implementer_claude_native.confirmed_at` in `<HOME>/.autopilot/config.json` (read only from there; `AUTOPILOT_CONFIG_FILE` and XDG overrides are ignored, so the confirmation is bound to HOME) the dispatch exits 2 with
`status: precondition_failed` and depth 0 must ask the owner once, then run
`node scripts/run-approval.js confirm-claude-native` (no flag on the dispatch command line grants it). The claude
child gets a throwaway `CLAUDE_CONFIG_DIR` seeded by `scripts/lib/seed-claude-config.js` with ONLY a mode-0600
`.credentials.json` (never the real `~/.claude`), removed when the dispatch ends. The result JSON records
`credential_source`: the class of directory that supplied the credentials (`env` the seat's current pool config
dir, `helper` the seat pool resolved through the `poolsDir` resolver in `scripts/lib/seed-claude-config.js` — `claude_pools_dir` /
`AUTOPILOT_CLAUDE_POOLS_DIR`, else `~/.claude-pools` — or `none` for a token seat with no file). There is no
`default` tier: when neither `env` nor `helper` has a readable file the seed fails closed (exit 2) rather than
silently using the host's `$HOME/.claude` login, so a token seat never falls back to a stale default session.
A non-empty `CLAUDE_CODE_OAUTH_TOKEN` (with or without the `AUTOPILOT_TOKEN_SEAT=1` declaration) makes the seat a
token seat: the seed dir is created empty and the child authenticates from the inherited env token. Review,
consult and discuss use of `claude-native` is unchanged.

**Token-seat refusal on a Claude Code seat.** When `AUTOPILOT_TOKEN_SEAT=1` is set but `CLAUDE_CODE_OAUTH_TOKEN` is missing (and no explicit endpoint auth is set), every claude-native spawn rail (`dispatch-author.sh`, `dispatch-hetero.sh`, `dispatch-review.sh`) refuses with `token seat refused: ...` and exit 78 instead of falling back to the host login. The refusal text also says what to do: inside a Claude Code session, use the Agent tool with `model: fable` (or the needed model) instead of a claude-native runner. Do not export a token to get around it.

**Trio / hetero-panel Claude-family seats.** When the chair harness is Claude (`CLAUDECODE=1`), fable and other Claude-family seats stay in-session on the Agent tool (`trio-seat:` in the brief head); the panel script only waits for the reply file. The route line names the full model, `effort` (`unset` when the seat has none), the Agent alias (`agent_model`, or `none` when the id does not map), and `exact=unverified` because the Agent alias is not a pinned model id. A precise id goes through the claude-native CLI (`--model` plus `--effort`). The in-session brief asks the seat to end its reply file with an `actual_model: <full model ID>` line; `dispatch-panel.js` removes that line from the content handed to verdict parsing (the original reply file stays), compares it with the expected id (case-insensitive, trailing bracket tags like `[1m]` ignored), prints `seat-model … source=self_report`, and records `expected_model`/`actual_model`/`model_result` in `panel.json`; the actual value is the seat's own self-report (該席自報), so `mismatch` or `unreported` never blocks its verdict.

**Trio feed.** `resolve-dispatch.sh --role trio` reads `trio` from `fleet.model-pool` (`general` or `hard`, `--trio-type` or `AUTOPILOT_TRIO_TYPE`, default `general`). Seat names stay `fable`, `astra`, `neon`. Sections absent from the published document are filled from builtin before the assembled document and trio block are validated; a present malformed section rejects the whole document, and a document with no `trio` reports `trio_missing`. A bad group, a broken section, a feed timeout, or `absent` falls back to `scripts/lib/routing-table.json` and says why on stderr (`trio: source=builtin reason=…`). A feed `no_source` (or empty payload) reuses a valid cached feed trio marked stale with its cache age (`trio: source=cache version=… state=stale age=…s type=…`), and falls back to builtin with `reason=no_source` when no valid cached trio exists. A feed hit prints `trio: source=feed version=… state=… type=…`. Stdout stays `runner:model available:x`, plus ` effort:<tier>` only when that seat sets effort. The builtin table has no effort, so its stdout is unchanged. `AUTOPILOT_TRIO_SNAPSHOT` freezes the resolved seats for the run: `scripts/lib/model-pool.js` writes it on the first resolve and revalidates it later, `scripts/dispatch-panel.js` reads it, `ticket-run` sets a new path each run and `hetero-panel` inherits or creates one. `panel.json` and the ticket-run state file record `source`, `version`, `type`, and the three seats. `dispatch-plan-review.js` keeps the caller's manifest (frozen at the first generation) and does not read this feed. `astra` as a panel alias follows the snapshot's astra model.

The value must be an unpadded positive base-10 integer in the inclusive range; missing, zero,
negative, fractional, non-numeric, or over-range values fail before spend. Omitting the flag adds no
runner argument, synthesizes no wrapper default, and adds no result field, so each transport keeps
its existing default and the review JSON schema is unchanged. Truncation never authorizes a review:
Anthropic `stop_reason=max_tokens` remains `no_verdict`; a partial `SHIP-AS-IS` is not parsed.

The direct `anthropic-compatible` adapter's own default is `--max-tokens 16384` (thinking plus
verdict; v2.36.111, was 4096). A response that stops at `max_tokens` with no text block is the named
failure `output_budget_exhausted` (surfaced by `dispatch-review.sh`): fail-closed, never a verdict.

## Script

```bash
scripts/dispatch-hetero.sh --branch feat/<task> --prompt-file /tmp/task.md \
    [--model "Gemini 3.5 Flash (High)"] [--base develop] [--timeout 9m]
```

JSON to stdout: `{status, runner, model, containment, contained, branch, base, commit, files_changed, insertions, deletions, worktree, agent_log, error, duplex}` (`runner` is `"codex"`, `"agy"`, `"grok"`, `"cc-shim"`, `"pi"`, `"cursor"`, `"opencode"`, `"kimi"`, `"claude-native"`, `"qoderclicn"`, or `"unresolved"` per `--runner auto|codex|agy|grok|cc-shim|pi|cursor|opencode|kimi|claude-native|qoderclicn` — `"unresolved"` appears only on a `precondition_failed` raised BEFORE runner resolution, meaning no rail was selected (e.g. a `--runner auto` refusal of a Cursor-hosted id, or a missing `--branch`); `auto` routes `*gpt*`/`*codex*` → codex, `*grok*`/`*composer*` → grok, no `--model` → grok, else agy. An implementer call with no `--runner` and no pace selection, strict contract, or `AUTOPILOT_QUALIFICATION_OVERRIDE` does not stay on `auto`: it uses runner `local` and, when `--model` is omitted, the routing table's qualified implementer model (`scripts/lib/routing-table.json` `roles.implementer.model`, on the endpoint that lists it) — never the bare family name, which the gateway does not serve. Explicit `--runner grok` with no `--model` is still grok-4.7 at low. `auto` still fails closed on unroutable models such as `*qwen*`/`*qwq*` (use `--runner cc-shim --endpoint <name>`, or pass `--runner qoderclicn` explicitly; `auto` never selects `qoderclicn`); **Pace can select `cursor` for implementation; model-name routing still refuses Cursor-hosted ids** — a `cursor-` prefixed model id (or a Cursor-hosted `gpt-5.3-codex-*` id) makes `auto` fail closed with exit 2 naming the explicit runner (`--runner cursor` is required); `model` echoes the final model and `effort` the final effort sent (no `--runner` on an implementer call -> runner `local` / the routing table's qualified implementer model; `--runner grok` with no `--model` -> `grok-4.7`/`low`; `--runner codex` -> `gpt-6.1-terra`/`low`; `--runner agy` -> `gemini-4-hydrogen-low`/`low`; `--runner opencode` -> `opencode-go/beam-free`, no variant; explicit `--model`/`--effort` always win; other runners without their own default fail closed with `--model is required for runner '<runner>'`); `containment`/`contained` carry teardown-hygiene provenance; `duplex` is `"rpc"` for `pi` and `null` for all other runners; all **engine provenance** the caller records in its run-summary ledger; consumed by the `/l5` impl row, [`skills/ceo-agent/references/depth0-control-loop.md`](../skills/ceo-agent/references/depth0-control-loop.md)). Exit 0 = committed + clean tree + agent exit 0 (worktree auto-removed; **branch survives** for review/merge). Exit 1 = ran but did not yield a reviewable clean commit (`dirty` / `failure` / `no_op` / `question_suspected` — see Outcome states; worktree **kept** for inspection). Exit 2 = precondition failure. The agent's stdout/stderr are written to a temp file; **`agent_log` contains that file's path, not the log text** — read the file to inspect agent output.

After a non-strict run commits the worker's edits, the rail re-runs acceptance at that commit before it reports success (ADR-0001: an implementer's "green" is not evidence). The command list is the first source that yields at least one command: repeatable `--verify-cmd <shell command>`, else each executable line inside a fenced code block (``` or ```bash or ```sh) directly under the brief's `## Acceptance` section (put acceptance commands in a fenced block under ## Acceptance; inline code is ignored, and a fenced line containing a `<word>` placeholder is a precondition error naming that line; the exact rule is in the `dispatch-hetero.sh` header), else a command inside a fenced code block, or a whole line that is a single inline-code span, under `.claude/quality-gate-config.md` `## Test Command`, when it passes the same executable-looking check and contains no `<word>` placeholder. Each command runs as `timeout <secs> bash -c <cmd>` in the worktree (`--verify-timeout`, default 1800), with stdin from `/dev/null` and `AUTOPILOT_SESSION_ID` unset. The result JSON carries `tip_verify` (`pass`, `fail`, or `timeout`, plus the commit, the source, and each command's rc, duration, and tail). The same manifest write that stamps `final_status` records compact `tip_verify` (`pass`|`fail`|`timeout`|`no_source`|`skipped_by_flag`|null) and `tip_verify_source` (`flag`|`brief`|`repo_config`|null): an object result keeps only its status, a string result is that string, and a run that ended before tip verify (dirty, failure, no_op, question_suspected, boundary_rejected, engine_unavailable) or `--strict-contract` records null. `tip_verify_source` is null for `no_source`, `skipped_by_flag`, and when tip verify was not computed. Command tails stay in the result JSON. A precondition refusal (require=1, empty grace, placeholder fence) exits before any manifest exists. Any non-zero exit or timeout sets status `verify_failed` and exit 3; the commit stays on the branch and the worktree is kept. `--no-verify-tip` records `tip_verify: "skipped_by_flag"` and does not run commands; it is for exam/eval dispatches that carry their own scoring only — other dispatches must not add it (with no acceptance source they are refused, or `no_source` under the grace list). It advises `--no-verify-reason <text>` naming why the tip is not re-verified (for example `exam scores its own output`): a missing reason does not refuse — the run goes on and records `not_given` — while a blank reason refuses before the worktree is built or the engine starts (exit 2), giving the reason without `--no-verify-tip` also refuses, and the reason rides into the result JSON and the manifest as `tip_verify_reason` (absent on every run that does not skip). With no source, `AUTOPILOT_TIP_VERIFY_REQUIRE=1` refuses before the worker starts (exit 2, the same precondition text). Otherwise the rail reads `scripts/lib/tip-verify-grace.json` (`{"repos":[{"name","owner"}]}`; seed `fleet` / `fleet--claude` and `aaa-race-cc-haiku55` / `game-lead--claude`). A non-empty list prints one stderr line (`dispatch-hetero: tip verify: <repo> has no default test command; add a fenced bash block under ## Test Command in .claude/quality-gate-config.md (or a fenced block under ## Acceptance in the brief); the tip is not re-verified`, where `<repo>` is the basename of `git remote get-url origin` minus a trailing `.git`, else the toplevel directory basename) before the worker starts, records `tip_verify: "no_source"`, and does not re-run acceptance. An empty, missing or unreadable list refuses with that same precondition text. The reader is `scripts/lib/tip-verify-repo-default.js`. `scripts/check-tip-verify-default.sh` prints `OK` or `NONE` per repo and, with `--update-grace`, removes listed repos that printed OK (it never adds). `AUTOPILOT_TIP_VERIFY_GRACE_FILE` is a test-only path override of the grace list. `--strict-contract` is unchanged and does not emit `tip_verify`. `dispatch-author.sh` is not covered.

**Mount isolation (01M7E4JC).** Teardown containment (cgroup scope / session) does nothing about mounts, and a worker that runs `mount --rbind /sys` then `umount -l` in the host mount namespace removes `/sys/fs/cgroup` for the whole host (shared propagation). Every worker launch (`dispatch-hetero.sh` run_worker, `dispatch-foreman.sh` kimi turns, the `dispatch-author.sh` every spawning runner: codex, grok, cursor, kimi, cc-shim, claude-native, agy; anthropic-compatible spawns nothing) therefore starts the worker behind `WORKER_MOUNT_PREFIX` from `scripts/lib/worker-containment.sh`, inside the scope or session. Detection order is `private_ns` → `sudo_private_ns` → `no_root` → `refuse`. `private_ns` is `unshare --user --map-current-user --mount --propagation private --` (plain `unshare -m ...` as root). `sudo_private_ns` applies when the dispatcher is not root, unprivileged user namespaces are blocked, `sudo -n true` succeeds, and `sudo -n unshare --mount --propagation private -- true` succeeds: the prefix is `sudo -n --preserve-env unshare --mount --propagation private -- setpriv --reuid=<uid> --regid=<gid> --init-groups --` (uid/gid of the dispatching account, numeric, taken at detect time), so the worker keeps that uid, HOME and env. If `setpriv` is missing or that identity probe fails, the drop is `sudo -n -E -u <user> --` behind the same unshare. A failed unshare probe, or both drops failing, falls through to the old passwordless-sudo refuse. A root dispatcher with no private ns stays refuse. `no_root` is no private ns, but euid != 0, `sudo -n true` fails and CapEff lacks CAP_SYS_ADMIN (accepted while `WORKER_MOUNT_NO_ROOT_OK=1`, the default). Manifest `mount_containment` is `private_ns|sudo_private_ns|no_root|refused`. Refuse prints `mount_containment_unavailable: <reason> (01M7E4JC) — fix: ...` and exits before spawn. Brief text is not scanned for mount words: a `no_root` worker cannot mount at all, and `refuse` is decided by isolation mode alone. Test seams: `WORKER_MOUNT_FORCE_MODE`, `WORKER_MOUNT_PROC_STATUS`. Suite: `hooks/tests/worker-mount-containment.test.sh`. Like cgroup containment, `no_root` is not a boundary against a worker that finds another privilege escalation path.

### Outcome states

The no-commit case is **split by how the worker ended** so a legitimate no-op task is not confused with a stalled/paused one. The split is CLI-agnostic — it reads git artifacts + the already-captured `AGENT_EXIT`, with **zero stream parsing** (no `--output-format` / no question-mark heuristic; a heuristic on the assistant stream would be scrape-equivalent and is out of scope).

| `status` | Condition | Meaning | Exit |
|----------|-----------|---------|------|
| `committed` | new commit + clean tree + agent exit 0 | **success** — the only path that returns 0; branch is ready for review/merge | 0 |
| `failure` | new commit + clean tree but agent **exit ≠ 0** | the worker left a commit but ended abnormally; **not** scored success (a non-zero exit is never `committed`) | 1 |
| `dirty` | new commit but tree left uncommitted-dirty | the worker committed then kept editing; not a reviewable clean state | 1 |
| `no_op` | **no** new commit + agent **exit 0** | the agent legitimately judged nothing was needed; not a dispatch failure. The result carries `error_category: agent_declined` and `agent_last_message` (the agent's last words, at most 500 characters); the log text is not classified and no capability row is written (a sealed zero-diff `no_op` carries neither). **(agy/Gemini, pre-v2.25.9: a `no_op` here usually meant agy invented a scratch project instead of editing the worktree — agy `-p` ignores process cwd. Fixed v2.25.9: the agy directive now PREPENDS an absolute-worktree anchor, so agy edits in place — verified single- and multi-file. A `no_op` from agy now means what it says.)** | 1 |
| `question_suspected` | **no** new commit + (timeout **or** exit ≠ 0) | the worker likely **paused on a clarifying question** (auto-approve / `--dangerously-skip-permissions` does *not* silence the model's own question — see [`blind-dispatch.md`](blind-dispatch.md) § "Clarifying questions survive auto-approve") or otherwise stalled | 1 |
| `engine_unavailable` | worker exit ≠ 0 (would have been `failure` or `question_suspected`) **and** the error log classifies as a known engine-unavailability signal (`quota_exhausted` / `rate_limited` / `auth_failed` / `overloaded`; `model_unsupported` is not in this set — a Codex line such as `model is not supported when using Codex`, `model_not_supported`, or `unsupported model` is a caller model pick, stays on `failure` or `question_suspected`, sets `error_category` to `model_unsupported`, and sets `error` to `codex model <model> is not available for this account; pick another model (e.g. --model gpt-6-luna)`; it wins over `auth_failed` when the log also matches an auth phrase; on a run that carries `--endpoint` also `endpoint_busy` = HTTP 429/503 and `endpoint_unreachable` = refused/reset/DNS/timeout/other 5xx, which replace `rate_limited`/`overloaded` there and write no capability row, so a throttled or down local endpoint is never marked unavailable for the next dispatch; `on_engine_unavailable: cloud-fallback` (now default) re-dispatches once along `scripts/lib/routing-table.json (pace)` `priority.implementer` (`agy` → `glm` → `agyclaude`, never `codex`, or explicit non-`codex` `cloud_fallback_rung`) and records `fallback: {from, to, reason}`, except inside an admitted campaign, which never retreats to the cloud (campaign 不退回雲端, PM 2026-11-08): it escalates with `cloud_fallback_skipped: "campaign"`; the same two classes also come from the endpoint pre-probe before any worker exists, see below) | the runner hit a quota/auth/overload death (e.g. grok HTTP 402), not a clarifying question or code failure; worktree **kept** | 1 |

The caller distinguishes "nothing needed" (`no_op`) from "blind hang" (`question_suspected`) at ~20 lines of shell, surfacing the real pain — a silently hung worker — without any new always-on LLM or stream parser in the dispatch path.

#### Local-busy chain to the next cloud candidate (Fleet-Task 01MAF5TRCK0CETR6Q0D2DNC9CF)

When the local slot is full, `local_busy_fallback` picks the first usable seat from the model pool's `role_pools.implementer.cloud` list, skipping seats whose quota the capability store already marks exhausted and re-running the per-candidate checks (binary, CN gate, data-class, quota) for the rest. From that first pick the dispatch CHAINS: when the chosen seat dies `engine_unavailable` in a retryable class (`quota_exhausted` / `rate_limited` / `overloaded` / `auth_failed`) and left NOTHING behind (no commit — HEAD still at the attempt base — and `git status --porcelain` empty), the rail re-executes itself with the NEXT cloud candidate pinned, the same `--branch` travelling so the final success carries the originally requested branch name. Each hop re-runs the per-candidate checks — the CN gate, the data-class gate (a private-repo refusal is recorded as `data_class_refused`, never bypassed to keep the chain moving) and the quota store — and each engine runs at most once. Every failed rung lands in `fell_back.skipped` as `runner/model=reason`; an emptied worktree is reaped with the existing cleanup pair (`reap_worktree_minimal` plus the BASE_SHA-guarded branch delete), while a hop with a commit or any file change keeps its worktree and stops the chain (the half-done change survives for inspection). Exactly one result JSON is printed for the round; all-fail ends `engine_unavailable` with the remaining candidate reasons joined into `error` and exit 1. The cursor CLI's own quota death — a log line starting `ActionRequiredError:` that also matches `out of usage` — classifies `quota_exhausted` and records the same `runner/model/effort/endpoint` tuple `_fb_quota_exhausted` queries, so the NEXT dispatch skips that seat up front; an implementer merely quoting the phrase never classifies. Pinned dispatches (`--runner`/`--model` supplied), dispatches with no local slot involvement, and background/detached runs keep their previous behavior — the detached parent applies the same chain rule from the child's result file. Tests: `hooks/tests/dispatch-hetero-local-busy-next.test.sh` (negative controls: reverting the cursor-line classification or the chain step turns the chain case red).

#### Closeout hook (`--after-run`, Fleet task 01MA41SAV97XMER5KTQ3ZQJZXB)

An implementer run can hand its finished branch to a closeout adapter without the caller wiring the handoff itself. `--after-run <cmd>` names a single executable (never run through a shell), `--after-run-timeout <duration>` bounds it (default 10m), and `--run-id <id> --attempt-id <id> --lane-runs <dir> [--after-run-ticket-run <path>]` key the run. The rail calls the hook **once per accepted attempt**, after the result JSON and branch are final and before resources are released; early refusals (`lane_busy`, precondition, probe) never call it, and a redispatch re-exec (the fallback/busy/bench-window markers) never calls it either — the final accepted process owns the single hook. The hook runs as `cmd <impl-json-abs> <branch> <ticket>` in its own process group (`setsid timeout -k 10s`), with the env block `LANE_IMPL_JSON LANE_BRANCH LANE_TICKET LANE_DISPATCH_RC LANE_REPO_ROOT LANE_HETERO_CLONE LANE_PREPARED_BRIEF LANE_BASE_SHA LANE_TICKET_RUN LANE_RECEIPT LANE_RUN_ID LANE_ATTEMPT_ID LANE_ATTEMPT_CLASS`. `LANE_REPO_ROOT` is the absolute intake repo (`--repo-root`) and `LANE_HETERO_CLONE` the absolute dispatch clone (the main checkout); both are frozen into an admission snapshot when the flag validation completes, must be absolute and **distinct** (equal roots refuse with a precondition error), and are the ONLY source the hook env reads at call time — no live shell fallback. The same snapshot is carried on the receipt (`repo_root`, `hetero_clone`). An empty ticket passes an empty string. The hook's outcome **never rewrites the dispatch stdout JSON or exit code**: the rail writes an independent receipt at `<lane-runs>/<run-id>/<attempt-id>/after-run.json` carrying its own `closeout_rc` (`closeout_ok` on 0, `closeout_timeout` on 124/137, else `closeout_failed`) and the attempt class; a crash with no receipt is `unknown` and the hook is never auto-re-run. The generic consumer is `scripts/lane-launch.sh` (plan `project/plans/2026-12-18-lane-launch.md`): it classifies from the receipt — `candidate` delegates to `ticket-run --from-branch`, `retryable_no_commit` falls back within the run, `terminal`/`unknown` ends the run. A `closeout_failed`/`unknown` marker for a task+branch also makes the next `lane-launch` refuse a new attempt (manual handling first; fail-closed). The fleet adapter is `scripts/lane-pipe/after-run.sh` (HOOK mode). Interface unchanged with no hook flags. Tests: `scripts/dispatch-hetero-lane.test.js`, `scripts/test-lane-launch.sh`.

#### Endpoint pre-probe (`--endpoint`)

A run that carries `--endpoint` does one `GET <base>/models` before it opens a worker or worktree (`scripts/lib/endpoint-probe.js`, 2 s total, Node built-ins, the token read from the env var the resolver names and never printed; a base ending in `/v1` keeps it, otherwise `/v1` is added). A host that is gone then costs 2 s, not the worker's connect timeout. Outcomes: 200 with the model id listed runs the local worker (the run log prints `served by local endpoint <name>`); refused, reset, no answer in 2 s, any other non-200, a body that is not a model list, or a model id missing from the list is `endpoint_unreachable` (the reason says which); 503 or 429 is `endpoint_busy` (the `Retry-After` goes into the reason); 401/403 is inconclusive and the worker run classifies auth itself; TLS endpoints are skipped. A failed probe prints the same `engine_unavailable` result a dead worker gives (`error: "engine unavailable (<class>): endpoint pre-probe ..."`, plus a `probe` object, no worker started), so `on_engine_unavailable` applies unchanged: `cloud-fallback` (the default) retreats once along `routing-table.json (pace)` `priority.implementer` (or explicit non-`codex` `cloud_fallback_rung`, never `codex`, never inside a campaign), whereas explicit `ask` stops. The `cloud-fallbacks.jsonl` row carries `probe`, `fallback`, and `served_by` (the rung that answered). `AUTOPILOT_ENDPOINT_PREPROBE=off` skips the probe.

`dispatch-consult.sh` with a `cc-shim` seat that has `consult_endpoint` makes the same probe before the question is sent. On a failed probe it applies `on_engine_unavailable`: `cloud-fallback` (now default; explicit `ask` stops) with a non-`codex` `cloud_fallback_rung` sends the question once to that rung (without `--endpoint`; the output carries `probe` and `served_by`, and one `cloud-fallbacks.jsonl` row is written with the consult's final status as `outcome`); explicit `ask` stops with status `engine_unavailable`, exit 5. A request that has started is never re-sent: the probe is the only retreat point.

#### Commit-quiescence (`--commit-quiet-secs N`)

On the implement stage (every runner), once the hands branch HEAD is a strict descendant of base (an orphan or unrelated HEAD does not count) AND the worktree is clean AND the runner log has not grown AND the agent CLI process has no live descendant (no running tool or test) continuously for `N` seconds, the clock starting only once every condition holds (a descendant resets the clock; quiet before the commit does not count) (default 120; `0` disables), the rail TERMs the worker's process group (KILL after a short grace) and reports `committed` with `"note": "ended_after_commit_quiet"` in the result JSON — never `timed_out` or `failure`. A dirty worktree or no new commit keeps the old wall-timeout behaviour exactly. Poll interval is 10 s (`HETERO_COMMIT_QUIET_POLL` overrides). Test: `hooks/tests/dispatch-hetero-commit-quiet.test.sh`.

#### Wrapper commit subject

When the worker leaves the worktree dirty at the base (edit-only workers), the rail captures the edits itself and the commit subject is exactly `dispatch-hetero(<runner label>): edits on <branch>`. A worker that commits its own work owns its subject — so the wrapper subject is present on SOME hands commits, not all. Either way the subject is an IDENTIFIER, never evidence of integration: landed vs not-landed is answered by `scripts/check-containment.js` and `scripts/check-inputs-landed.js`, not by grepping subjects. `check-hands-commit.js --expect-wrapper-subject` asserts that subject; the rail passes it only on the capture path (it made the commit), never for a worker's own commit.

After captured commits exist, `dispatch-hetero.sh` runs the target repo's executable pre-commit in a disposable worktree and records its redacted result; `target_precommit` can opt out and `target_precommit_timeout_s` sets its time limit.

`boundary_rejected` with `boundary_code: main_checkout_mutated` is the main-checkout fingerprint (`scripts/lib/main-checkout-boundary.sh`) disagreeing between the before and after reads. It cannot attribute a real change, so it discards the round. dispatch-hetero sets `MAIN_CHECKOUT_FP_REF_SCOPE=round` (fleet 01M788GD): the digest covers that checkout's HEAD (symbolic target and sha), the branch the checkout is on, this round's `--base` when it names a ref, and the working tree, index, config and hooks as before. This round's own `--branch` stays exempt — the round creates it and commits on it — unless that ref is the checkout's branch or the `--base` ref. Creation, move or deletion of any other `refs/heads/*` is not a mutation, and adding or removing another worktree is not one either, so two dispatch-hetero runs in one repo do not reject each other for each other's branches. A real main-checkout change still rejects: HEAD moved, the checkout's branch moved, the working tree or index dirtied, or a tag, remote, replace ref, config or hook changed. `--sibling-ref-prefix refs/heads/<ns>/` remains (repeatable; `refs/heads/` alone is refused; 308-8f, 2026-09-14) and still drops that namespace from whatever the fingerprint measures. dispatch-foreman leaves the scope unset, so it still fingerprints every ref and a sibling branch there still rejects without the flag. **Rail I/O should land outside the checkout** — a result or stderr file written under the main checkout is a stat-walk delta (also 308-8f); a caller that must write there declares the pre-existing directory with `--sibling-path-prefix <dir>/` (repeatable; `/`, `.git/`, absolute and `..` forms refused), which prunes only the stat walk — refs, diffs, config, hooks and index there still count. For `--runner grok` the same fingerprint is kept, but a delta is `main_checkout_mutated` only when this dispatch's own worker wrote it: the rail traces that process (`GROK_BOUNDARY_SCOPE=ownproc`) and counts a write outside its worktree into the main checkout's working tree, `HEAD`, index, config, or another branch's ref. Another lane merging the main checkout is not that process's write, so the round is kept. A grok worker that itself writes the main checkout still rejects. Foreman and every other runner still reject any fingerprint delta. Negative control: `sed 's/GROK_BOUNDARY_SCOPE=ownproc/GROK_BOUNDARY_SCOPE=allcheckout/'` on `scripts/dispatch-hetero.sh`. Test: `hooks/tests/dispatch-hetero-grok-boundary-ownproc.test.sh`.

### pi (RPC duplex)

`--runner pi` drives `pi --mode rpc` in a dedicated supervisory process
([`scripts/lib/pi-rpc-run.js`](../scripts/lib/pi-rpc-run.js)). The supervisor spawns
`pi --mode rpc --provider <provider> --model <model> --session-dir <dir>`, forwards the
native JSONL event stream verbatim to the dispatch log (`agent_end`, `message_end`,
`tool_execution_*`, ...), and prepends an EDIT-ONLY harness directive to the task prompt. The
dispatch declares `log_format: "pi-rpc"` and emits ADDITIVE `duplex: "rpc"` in both final
JSON and manifest for contract-aware consumers. **pi RPC is a persistent server — it does NOT
exit after `agent_end`** (it waits for the next prompt), so the supervisor proactively shuts it
down on `agent_end` (stdin EOF → SIGTERM → SIGKILL) and scores success on the OBSERVED
`agent_end` + prompt response, never on pi's self-exit code (waiting for that would deadlock —
verified live 2026-07-11).

Usage is derived from declared `pi-rpc` parsing only: `message_end` messages are parsed from
`message.usage` and aggregated (`input`/`output`/`cacheRead`), with `usage_source: "pi-rpc"`.
`pi-rpc` is intentionally separated from the generic JSONL scanner so nested `cost` fields cannot
pollute totals. A stalled stream gets one report-only `supervisor_stall_probe` steer injection
(`no_event_timeout`) and remains report-only by default unless `PI_RPC_MAX_SECS` is set.
Evidence + residuals: [`project/projects/_archive/2026/07/2026-07-11-dispatch-observability-s1/spike-pi-rpc.md`](https://github.com/cookys/autopilot/blob/develop/project/projects/_archive/2026/07/2026-07-11-dispatch-observability-s1/spike-pi-rpc.md). The trust rails
(`worktree` isolation, wrapper-commit, artifact verification) remain unchanged.

### Directive reachability (Phase 2 — advisory nudge channel)

Depth-0 can queue a one-way **advisory** directive to a running stage's lease holder via the R0
ledger ([`scripts/run-ledger.sh`](../scripts/run-ledger.sh) `directive-send` / `directive-poll` /
`directive-ack`): `directive-send` binds the nudge to the target stage's CURRENT lease
(generation+nonce) and **refuses if no stage is leased** — you cannot nudge a stage nobody holds.
Every send is terminalized by exactly one ack row (`directive_delivered`, or `directive_expired`
with reason `run_ended` / `stale_generation` — the stale reason covers BOTH a generation advance
and a same-generation nonce mismatch, i.e. a fenced/replaced writer) — a directive never vanishes
silently. This holds across ledger rotation too: `directive-poll`/`directive-ack` scan the rotated
`<ledger>.N` segments, so a directive whose row rotated out of the live ledger stays visible and
still terminalizes. Delivery is **queue-and-deliver-at-boundary**, never a hard interrupt. How far a directive actually reaches
depends on the runner:

| Runner | Reachability | Mechanism |
|--------|--------------|-----------|
| `pi` (RPC duplex) | **mid-run** | the supervisor ([`pi-rpc-run.js`](../scripts/lib/pi-rpc-run.js)) polls the ledger on its own cadence (`PI_RPC_DIRECTIVE_POLL_SECS`, default 5s), **validates the directive's bound lease (generation+nonce) against the CURRENT lease before steering** — a stale directive is never steered to the current worker, only terminalized as expired — then delivers a native RPC `steer` prefixed `[depth-0 directive] …` and acks `directive_delivered` **from the supervisor** (never the worker; an ack failure is emitted as a `supervisor_directive_ack_failed` log event, not swallowed). At shutdown any still-pending directive is `directive_expired(run_ended)` — the expiry runs AFTER the child teardown ladder is armed, so a lock-contended ledger can't delay worker teardown. Enabled only when `--ledger/--run-id/--stage` are all passed (`dispatch-hetero.sh --runner pi` forwards its own coords automatically) — otherwise byte-identical to before. |
| CC foreman (dev-flow inline) | **stage boundary** | the foreman reads its own run-id **once** at each stage boundary (before `stage-acquire` of the next stage), honors + records, then acks. Not a wait-loop. |
| one-shot batch runners (`codex exec` / `agy -p` / `grok` / `cc-shim`) | **UNREACHABLE mid-run** | no duplex channel — a directive can only shape the **NEXT** round's dispatch prompt. No pretend-channel is offered. |

AUTHORITY LINES (non-negotiable): a directive is **advisory** — the lease holder keeps the stage,
there is **no auto-kill on non-response** (Stage 3 scheduling/steer stays BACKLOG'd), and the
read-only [`watch-foreman.js`](../scripts/watch-foreman.js) NEVER gains a directive-send surface
(its no-`child_process` / report-only invariant is unchanged). The delivering supervisor — not the
worker — writes every ack (worker bytes stay JSON-escaped inside tool events, so a worker can't
forge its own delivery).

### Deferred — stream-json "live question" rail (spike-gated, NOT built)

A richer signal — a *live* "the model is asking a question" event from `--output-format stream-json` — is **deferred behind an existence spike, not committed**. `claude -p --output-format stream-json` is known to emit `assistant` / `tool_use` / `tool_result` / `result`; whether any of `claude` / `codex exec` / `gemini -p` emits a **machine-distinguishable** "asking a question" event is unverified. **Before any parser code**, a spike must capture real runs and answer "does the event even exist." If it does not, the rail is invalid (a question-mark heuristic would be scrape-equivalent) and stays unbuilt. Recorded sample files are the spike deliverable; any future parser is tested against the recording, never a live CLI. Tracked in the plan's §8, not here.

After exit 0: review `git diff <base>..<branch>` through quality-pipeline, then merge or discard the branch.

## Task status and explicit merge closeout

For managed L5/L6 root runs, merge permission and task completion are different facts. Persist the
exact task evidence bundle at
`${AUTOPILOT_TASK_STATUS_DIR:-${TMPDIR:-/tmp}/autopilot-task-status}/<root_run_id>.json`, then
query it without mutating refs or worktrees:

```bash
node "$autopilot_root/bin/autopilot.js" status task --root-run-id "$root_run_id"
task_status_receipt="$(mktemp)"
node "$autopilot_root/bin/autopilot.js" status task \
  --root-run-id "$root_run_id" --json >"$task_status_receipt"
node -e 'const v=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));if(v.can_merge!==true)process.exit(1)' \
  "$task_status_receipt"
```

Human output starts with `DONE` only when the receipt's full `can_close` predicate is true.
Otherwise it starts with `NOT DONE`, the first blocker, and the next action. Always read the four
states independently:

```text
NOT DONE product_merged=true consumer_updated=true pushed=false zero_residue=false
Blocker: pushed_false
Next action: push the required integration ref after explicit approval
```

### Direction is data, not prose

A merge intent names every direction explicitly. For example, this sequence integrates safety
work into the product branch, then advances the consumer branch; it does not imply or permit the
reverse edge:

```json
{
  "edges": [
    {
      "sequence": 1,
      "source_ref": "refs/heads/safety",
      "target_ref": "refs/heads/develop",
      "mode": "no-ff"
    },
    {
      "sequence": 2,
      "source_ref": "refs/heads/develop",
      "source_from_edge": 1,
      "target_ref": "refs/heads/peo",
      "mode": "ff-only"
    }
  ],
  "forbidden_reverse_edges": [
    {
      "source_ref": "refs/heads/peo",
      "target_ref": "refs/heads/develop"
    }
  ]
}
```

`buildMergeIntent()` resolves refs/worktrees and seals this contract.
`preflightMergeIntent()` is strictly read-only: it inventories staged, unstaged, untracked, and
ambiguous target paths; compares incoming paths; and returns `safe`, `overlapping`, `ambiguous`, or
`blocked`. It never checks out, merges, stashes, resets, pushes, or deletes anything.

Mutation has a separate front door. The request file must carry the exact `{manifest, seal}`,
the caller's matching `manifest_seal`, the digest-valid preflight receipt, and exact
`approved_preservation` paths:

```bash
node "$autopilot_root/bin/autopilot.js" merge execute \
  --request /path/to/sealed-merge-request.json --json
```

Execution revalidates every endpoint, target symbolic ref, worktree/repository binding, dirty
inventory, and protected bytes before each edge. It runs only the declared `no-ff` or `ff-only`
mode and emits a content-digested execution receipt. It does not push, delete branches/worktrees,
or drop stashes. Run task status freshly before merge, after merge, and immediately before L5/L6
marker clear; a previously green receipt cannot authorize a later mutation boundary.

### Cleanup (caller's responsibility — both are deliberate persistence)

- `agent_log` file: persists on every path (it is the only record of agent output, including on success). `rm` it after reading. To delete files, use one standalone rm command whose targets are literal paths under the scratchpad or $TMPDIR. Never put rm inside sh -c / bash -c / zsh -c, a heredoc, or a for/while loop. Write briefs and other text files with the Write tool, not a heredoc inside bash -c.
- Kept managed worktrees (exit 1, or `--keep-worktree`): inspect, then immediately use the exact root-run lifecycle below. Do not bypass its write-ahead branch inventory with a manual `git worktree remove --force`, and never use a bare `git branch -D`.
- Interrupt trap: `scripts/dispatch-hetero.sh` installs a `TERM` trap (and an `INT` trap for the atypical parent-only-INT case) that self-reaps its worktree + branch if the run is killed mid-agy, disarming once agy returns. A **Ctrl-C** (INT to the whole process group) does NOT hit the trap — agy dies and the run routes through the normal `question_suspected` exit-1 path with the worktree **kept for inspection** (verified empirically 2026-06-22).

## Managed root-run lifecycle

The stable resource identity is `git-common-dir:<canonical-path>` plus the
campaign `root_run_id`. The canonical campaign controller derives that root
from the sealed `campaign_id` and injects it through
`AUTOPILOT_WORKTREE_ROOT_RUN_ID` on every initial, repair, and resumed
implementation dispatch. This resource channel is deliberately separate from
the manifest's `AUTOPILOT_ROOT_RUN_ID`: the latter remains the current foreman
trace root so `watch-foreman.js --root <foreman-run-id>` continues to observe
its leaves. All schema-2 implementation descendants inherit the worktree root
unchanged. The managed campaign adapter also normalizes dispatch depth to a
positive decimal before spawning the leaf; zero or malformed inherited depth
cannot disable the budget block.
An explicitly managed dispatch admits that root durably before publishing a
pending record or creating a branch/worktree. A direct one-shot dispatch with
no explicit worktree root keeps the legacy cleanup path and does not create
lifecycle authority as a side effect.
`max_leaf_worktrees_per_root` (default `8`) limits simultaneous retained
schema-2 leaves for that identity; repository lifecycle locking serializes
admission, reconciliation, scan, and reap. A budget rejection is a
pre-spend `precondition_failed`, not permission to create another root id.

Once depth 0 has inspected a retained result, disposition it immediately:

```bash
: "${lifecycle_artifact_dir:?set a caller-owned durable artifact directory}"
: "${campaign_id:?bind the admitted sealed campaign_id}"
[[ "$campaign_id" =~ ^campaign-v1-[0-9a-f]{64}$ ]] \
  || { printf '%s\n' 'invalid lifecycle campaign_id' >&2; exit 2; }
root_run_id="$campaign_id"
lifecycle_dir="$(mktemp -d "$lifecycle_artifact_dir/root-$root_run_id.XXXXXX")" \
  || exit 2
worktree_result="$lifecycle_dir/worktrees.json"
branch_result="$lifecycle_dir/branches.json"
receipt="$lifecycle_dir/residue-receipt.json"
bash "$autopilot_root/scripts/reap-dispatch-worktrees.sh" reap \
  --repo "$consumer_repo" --root-run-id "$root_run_id" --yes \
  >"$worktree_result" || exit $?
bash "$autopilot_root/scripts/reap-dispatch-branches.sh" reap \
  --repo "$consumer_repo" --into "$integration_target" \
  --inventory-file "$worktree_result" --yes >"$branch_result" || exit $?
node "$autopilot_root/scripts/lifecycle-residue-receipt.js" issue \
  --repo "$consumer_repo" --root-run-id "$root_run_id" \
  --worktree-result "$worktree_result" --branch-result "$branch_result" \
  --out "$receipt" || exit $?
node "$autopilot_root/scripts/lifecycle-residue-receipt.js" check \
  --repo "$consumer_repo" --root-run-id "$root_run_id" \
  --receipt "$receipt" || exit $?
node -e '
const value = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
if (value.zero_residue !== true) process.exit(1);
' "$receipt" || { printf '%s\n' 'lifecycle residue remains' >&2; exit 1; }
```

The artifact directory belongs to depth 0, must survive leaf cleanup, and is
recorded in the run summary for LSM consumption. Every attempt uses a unique
mode-0700 `root-<id>.*` directory, so a failed step cannot fall through to a
stale receipt. The validated id is prefixed with `root-` before path
construction, so the otherwise valid ids `.` and `..` cannot traverse the
artifact root. `check` exit 0 means the
receipt is structurally valid and fresh; depth 0 must also read
`zero_residue`. A fresh `false` is an exact lifecycle blocker, not a pass.

The worktree controller removes only exact clean/dead owned leaves and writes
durable branch/tip inventory before removal. Dirty, live, malformed, legacy,
unsupported, pending, or raced states remain visible blockers. Resolve the
reported state (for example commit/preserve dirty work or stop a live owner)
and rerun the same exact-root sequence; never force-remove past it. If an
exact branch is not contained, rerun the branch disposition with
`--ack-preserved <branch@tip>` only after an explicit preservation handoff;
never broaden a regex to make it disappear.

Automatic managed success cleanup targets only the completing leaf. An explicit
`--keep-worktree` is a bounded lease and is rejected unless
`--retain-owner`, `--retain-reason`, and future `--retain-until` are all
present. The schema-2 marker stores the owner, reason digest, and expiry.
Later budget reconciliation counts that leaf but cannot remove it before depth
0 dispositions it. Inventory
copy publication is protected by a write-ahead intent: pre-authority copies may
be rolled back and a post-authority trailing intent may be cleared only when
both copies still match. Missing, malformed, or extra evidence never gains
authority during load and still fails closed.
Managed `INT`/`TERM` follows the same journal-before-remove rule and never
deletes the branch in the trap. The final targeted reap is bound to the tip
captured by the first journal step; a hook or race that advances the branch is
preserved for explicit disposition instead of creating a second membership.
Exact branch disposition inherits and verifies the same lifecycle lock fd for
its controller rescan, then holds that lock through validation and destructive
disposition, so a new managed leaf cannot enter between canonical inventory and
branch action.

Managed implementation campaigns keep one branch and one retained worktree
across the initial mutation and every authorized repair. A repair passes the
exact prior commit as `--base` and the exact retained checkout through
`--reuse-worktree` plus the controller-bound `--expected-worktree-instance`
digest; creating a successor branch is not a retry mechanism. Grok
repairs additionally pass the first call's UUID through `--resume-session`.
Runners without a verified resume API may start a new provider conversation in
the same checkout, but the campaign receipt must name
`provider_session_non_reuse_reason`. The retained checkout is removed without
`--force` on terminal success. Dirty or unverifiable state blocks cleanup.

Finding IDs and accepted invariants are carried across repair prompts. The same
normalized finding may authorize one bounded repair; seeing it again stops at
`awaiting_convergence_adjudication` before another runner call. Renamed finding
sets that fail to shrink for two repair rounds stop at the same gate. Durable
`git_candidate` references include the exact repair lineage so a new process
after compaction can restore branch, worktree, provider session, lease, churn,
and input-measurement identity rather than redispatching from transcript memory.

Before first anchor creation, the controller admits the root into a private
repo-level registry (`initializing` then `active`). An active registered root
can never be reinitialized when its per-root evidence disappears. The
controller then cross-binds a random per-root nonce plus the journal
directory's birth-time/device/inode generation between a mode-0600 anchor under the Git
common directory and a mode-0600 sentinel inside the private mode-0700
branch-inventory directory. Each immutable inventory record is also mirrored
under the separate anchor directory and compared byte-for-byte on every load.
The monotonic authority is a canonical JSON Git blob reached through
`refs/autopilot/lifecycle-roots/<root-key>` and advanced with `git update-ref`
compare-and-swap. It carries the generation plus every record key/content
digest, and permanently binds the admitted journal's
nonce/birth-time/device/inode.
Anchor and registry are updated afterward and may only be repaired
forward from that ref; the sentinel keeps immutable directory identity. A kill
after the authority CAS is recoverable, and coordinated stale snapshots of the
ordinary anchor+registry files cannot roll the Git authority back. A copied
sentinel cannot bless a replacement directory, an individual or mirrored pair
cannot disappear silently, and a missing active anchor is never rebuilt from
the sentinel. A pre-anchor journal is imported only when its directory is
owner-private mode 0700 and every imported record is owner-owned mode 0600.
Empty exact inventory is accepted only after these bindings and a fresh
controller scan prove no unresolved journal branch. A same-owner adversary that
can also rewrite the authority ref and Git object database is outside this
local proof boundary.
Crash-recovery claims cover process death and `SIGKILL`. Without explicit host
and filesystem fsync guarantees, power loss may require manual recovery and
must fail closed rather than prove zero residue.

Managed successful leaves use this controller for automatic cleanup: exact
branch/tip evidence is committed before the worktree is removed. The legacy
direct remover remains only for unmanaged depth-zero dispatches.

`LifecycleResidueReceipt` binds the current repository identity, root id,
worktree observation, exact branch inventory, and disposition journal. It is
freshness-checked before handoff to the lifecycle state machine, but it proves
resource disposition only: it never computes task `can_close`, generation
advance, merge authority, or finish authority.

## Repo-branch lifecycle

`scripts/reap-dispatch-branches.sh` is the preserve-first lifecycle rail for dispatch-owned **local** branches. Its built-in anchored grammar is:

* `ceo-integration-candidate-r<N>` — integration candidates.
* `ceo-<task>-r<N>-<YYYYMMDD>` — dated intermediate rounds.
* `agent/<task>-r<N>-<YYYYMMDD>` — dated unit rounds.
* Repeated `--pattern <bash-ere>` adds an explicit local family; an empty ERE is rejected because it would match every local branch. Batch `unit-*` branches are intentionally out of scope and remain owned by `dispatch-batch.sh`.

`scan` emits JSON classification without destructive mutation (it may create
owned coordination lock files). `check` is the finish-flow gate: exit 0 means
no unacknowledged ahead integration candidate; exit 1 means depth 0 must
integrate, explicitly preserve, or discard. `--ack <branch>` records
preservation against the exact current tip; malformed, missing, or moved-tip
acks are pruned fail-closed.

Durable acknowledgement and destructive reap currently support SHA-1 object-format repositories only (40 lowercase hexadecimal object IDs). On SHA-256 repositories `scan` remains available/read-only, but a durable `check --ack` is unavailable (non-40-hex stored acks are pruned and re-arm the gate) and `reap --yes` fails closed during tip validation before any ref deletion.

`scan` reports containment against the authoritative integration target first, otherwise against a canonical maximal live candidate target (one canonical candidate per same-tip group; non-maximal candidate tips cannot become sole containment proof). `reap` is dry-run unless `--yes` is supplied, and it only deletes branches contained by the authoritative integration target. `--reap-superseded` exposes supersession in the preview but never authorizes deletion of an uncontained branch; discard is manual depth-0/human work after preservation. Before deletion the tool creates and verifies one positive-ref full-history bundle, checks every head, and revalidates exact tip + containment + complete worktree occupancy around the compare-delete CAS. If post-delete proof invalidates, exact-ref restoration is attempted only with a prepared `update-ref --stdin` transaction using `option no-deref`; a raced direct ref or symref aborts/fails closed rather than being overwritten, and the verified bundle remains the authoritative recovery artifact. Git has no transaction spanning ref and worktree metadata, so a hostile concurrent actor can still race after the final validation; the script never overclaims stronger serialization.

Exit 2 is a usage/environment failure. Bundles default under the git common dir; a relative `--bundle-dir` resolves against the repo root, never caller CWD. The tool never touches remote refs and never treats a name match alone as deletion authority.

Signal-handler orphan paths use the private state root `${AUTOPILOT_ORPHAN_STATE_DIR:-${TMPDIR:-/tmp}/autopilot-${UID}}`. It must be a real owner-owned mode-0700 directory; unsafe mode, symlink, non-directory, or foreign ownership fails startup closed with exit 2. Orphan cleanup is handled by the residue sweep.

## Offload to the build host

The control host's early offload branch (plan `project/plans/2026-12-20-ctl-dispatch-offload.md`): when the offload target is resolved, `dispatch-hetero.sh` sends the dispatch as a fleet task to the build-host seat — payload JSON (schema 1, kind `hetero_dispatch`) as the LAST line of the task text — and waits with `fleet watch` for the receipt pair on that task. The full contract (payload shape, terminal-line grammar, `[offload:json]` artifact, receipt-sha binding, `--publish-branch`) is the comment block in `scripts/dispatch-hetero.sh` under `# offload to the build host`.

Candidate commits never travel via `git push` to the public origin. Two bundle channels carry them instead:

- **Ctl gate (`hetero_ctl_gate`)**: the ctl bundles the range from the first resolved ancestor (or the whole history when none is known) to the tip into a temp file, uploads it with `fleet upload`, and puts the ref in the payload as `bundle_ref` (+ `bundle_base`). The intake downloads it, runs `git bundle verify`, fetches it into a throwaway `refs/offload/<commit>` ref, requires the landed sha to equal `payload.commit` exactly, runs the gate there, then deletes only that exact ref. Legacy payloads without `bundle_ref` keep the fetch-once probe. A bundle or upload failure is a fail-closed gate refusal — never a push, never a local gate run.
- **Redispatch result**: when the result is `committed`, the intake bundles the candidate (range from the payload `base_sha` when it is an ancestor, else whole history), uploads it, and stamps `offload_bundle: {ref, commit, base}` into the result JSON. The ctl, on reading a committed receipt, downloads it, verifies it, requires `offload_bundle.commit` to equal the receipt sha, fetches it into `refs/remotes/origin/<branch>`, and requires the landed head to equal the receipt sha — no origin fetch. Without `offload_bundle`, the legacy origin-fetch path runs. `--publish-branch` is retained but no longer required: push only when the caller explicitly asks. An explicit `--publish-branch` still never publishes a PUBLIC repository: `publish_public_guard` (data-class policy `internal`, or unregistered with a github.com push destination) refuses with `publish_public_refused` before any task is created or worktree is built, on both the control rail and the local rail, with no bypass flag — the candidate comes back as a bundle instead. An ssh-alias push destination is resolved to its real host through `ssh -G` (config read only, never connects) before the host judgment — `ssh://`, `git+ssh://`, `ssh+git://` and scp-style forms are ssh-shaped, every other `protocol://` URL keeps its textual host — and a destination the policy cannot classify by lane is judged URL by URL: each push destination owned by the pinned owner is looked up by name in both the env-overridden and the built-in lanes tables (the built-in table read from the routing-table module's fixed path, so `AUTOPILOT_ROUTING_TABLE_PATH` cannot swap it), either table calling it public refusing and either registering it private/infra exempting that one URL; a lane-classified repository needs both tables to register it private/infra, and that exemption covers only the push destinations that are that repository.

### Intake adapter (build host) — [`scripts/offload-intake.js`](../scripts/offload-intake.js)

The build host runs the adapter once per offload task (wired into the build-host lane inbox):

```
scripts/offload-intake.js <fleet-task-id>
```

1. `fleet task show <id> --json`; the payload JSON is the LAST line of the task text.
   Unreadable task, no parseable payload line, `schema != 1`, `kind != "hetero_dispatch"`,
   or a missing required field (branch, base, brief) → **declined**: the reason is written
   on the task (terminal line `declined` + one comment), the rail is NOT started, exit 2.
2. Seat proof by a real write (both kinds — the gate kind does it right after its own
   payload validation): one `fleet task update <id> "offload-intake: 已接單 <run_id|task
   id>"` through the same write path as the final report, before any engine or gate
   command. Refused or failed → `fleet 認不出席位，不開始派工` plus fleet's first reply
   line on stderr, exit 2 — the rail never starts and the task carries no record of the
   attempt. The proof is a WRITE, not `fleet whoami`: whoami only reads the registration
   table while a write is judged by the calling process's origin, and the two disagree.
3. Repo binding: the adapter runs in this host's clone of the payload's repo — the git root
   of the cwd (or `OFFLOAD_INTAKE_REPO_ROOT`). The payload's `base_sha` (or the `base` ref
   when base_sha is absent) must resolve in that clone; one `git fetch --no-tags origin`
   happens when an origin remote exists and the sha is not there yet (stale clone of the
   SAME repo). Still unresolvable → declined — the adapter **never clones** a repo itself.
4. The brief is written byte-for-byte to a scratch prompt file (inline `brief`, or
   `fleet fetch` of `brief_ref` for large briefs — a truncated body is never run), then
   `scripts/dispatch-hetero.sh` runs with the payload's fields as rail flags: `--branch`,
   `--base`, `--runner`, `--model`, `--effort`, `--size`, `--timeout` (timeouts.wall),
   `--idle-timeout` (timeouts.idle), `--hard-timeout` (timeouts.hard),
   `--publish-branch`, `--run-id` (payload.run_id, so the result JSON's run_id binds to
   the ctl's submitted round) and `--prompt-file`. The payload's `task` reaches the rail as
   `AUTOPILOT_FLEET_TASK`, so the commit carries the sender's `Fleet-Task` trailer even when the
   brief does not name it. Unknown payload fields are ignored,
   never spliced into the command line.
5. After the rail ends, on the SAME task, in this order: `fleet upload <result.json> --summary …`
   (ref = sha256) → terminal receipt line `[dispatch:offload-intake] <run_id> <status>
   sha=<sha|-> log=<path|->` (sha only for `status=committed`) → `[offload:json] <ref>`, both
   via `fleet task comment`: the progress field holds one value, which the close replaces. A rail crash that
   emits no result JSON publishes a synthetic `failure` document so the artifact channel
   stays complete.
   The close (`fleet task close`: reported, not accepted; a refused close is only a warning) is the
   last write on every path, declined and failed ones too: the ctl takes a closed task as final.
   Once it has verified the result (or read the gate verdict) the ctl accepts the child, which ends
   `done`; a child whose result it refused stays `result_reported` for a person to look at. A result that is not `committed` keeps `commit` and `branch`
   null; when the rail did leave a commit, the separate `kept_result: {commit, branch, host,
   worktree, repo}` says where it is. The ctl prints it and never fetches or merges it: no bundle
   travels for unverified work.

Exit codes: 0 = relayed (the outcome status lives on the task / in the artifact, not in
the exit code) · 1 = post-rail error (upload/terminal-line/comment failed — the reason
is on the task and the ctl refuses; it never falls back to a local run) · 2 = declined (a seat
refusal leaves no record on the task; every other decline writes its reason) · 64 = usage.

Seams (env): `AUTOPILOT_FLEET_BIN`/`FLEET_BIN` · `OFFLOAD_INTAKE_DISPATCH_BIN` ·
`OFFLOAD_INTAKE_REPO_ROOT`. Test: `scripts/offload-intake.test.sh` (fake fleet + fake
rail stubs; happy path, wrong-kind decline, unknown-repo decline).

## Mid-run observability — run manifest + [`scripts/dispatch-status.js`](../scripts/dispatch-status.js)

A dispatch is no longer fire-and-forget (Stage 1, BACKLOG "Dispatch observability"). At START,
`dispatch-hetero.sh` and `dispatch-review.sh` write a **run manifest** to
`$(node scripts/lib/runtime-paths.js runs-dir)/<run-id>.manifest.json`
(run_id, live log path, worktree, lock path, predicted containment, pid) and announce
`run_id=… manifest=…` on stderr — BEFORE blocking on the worker. The worker's event stream was
always streamed live to the log file; the manifest is what makes it findable mid-flight.

```bash
scripts/dispatch-status.js --run <run-id>      # one JSON line: phase/alive/stall/tokens/files
scripts/dispatch-status.js --list              # all manifests (started/ended)
scripts/dispatch-status.js --log <p> --summary # parse-only (events/tool_calls/tokens)
scripts/dispatch-status.js --reap [--days N] [--dry-run]  # retention reaper (see below)
scripts/dispatch-tree.js [--session <id>] [--json]  # read-only session tree (not the dormant task-tree scripts/tree.js, ADR-0002): subagents + nested rails under one session; unconnected branches flagged untracked
```

- **Long work outside a dispatch rail** (e.g. an acceptance script running `bwrap ... codex exec` directly) writes no
  manifest, so the panel cannot see it. Wrap it: `node scripts/register-external-run.js wrap --role verifier --label "<what>" -- <argv...>`
  (or `start --pid <pid>` / `end --run-id <id> --rc <n>` around it). It writes only a `runner:"external"` manifest into the same dir;
  `root_run_id` comes from the session marker (`--session` or `$CLAUDE_CODE_SESSION_ID`). A start with neither `--pid` nor `--lock` is refused (rc 2).
- **Liveness** (advisory ordering): flock probe on the worktree lifetime lock (same contract as
  `_wt_is_live`; survives detach — the child inherits the fd) → cgroup scope → pid. Any positive
  signal ⇒ `alive:true` / `phase:"running"`; finalized manifest (`ended_at`) ⇒ `"exited"`.
- **Stall**: `alive` AND log mtime age > `--stall-secs` (default 180) ⇒ `stall:true`. Report-only —
  Stage 1 has NO auto-kill; killing stays the caller's call (`dispatch-batch.sh reap`).
- **Telemetry honesty**: events/tool_calls/tokens are parsed from the HARNESS event stream
  (codex-chrome `tokens used` footer — empirically fixtured; generic JSONL key scan), NEVER from
  worker self-report. The stream format is **dispatcher-declared** (manifest `log_format` /
  `--format`, derived from the invocation flags the dispatcher itself chose), never content-
  sniffed — a worker printing JSON usage lines into a plain-text log cannot promote its own
  output into telemetry. Production agy dispatches capture `--output-format json` into a private
  envelope, validate its closed response/usage schema, and copy only the response into the framed
  worker log; malformed, duplicate-key, trailing, invalid-number, or nonzero-exit envelopes yield
  `usage:null`. Formats carrying no signal (including cc-shim plain text) likewise yield honest
  `null`, not fabricated numbers. `files_touched` is git-artifact-derived from the worktree.
- **Final JSON**: `dispatch-hetero.sh` emits `run_id` / `usage` / `wall_secs`; agy usage comes only
  from the validated private envelope, while other runners retain their declared-format parser.
  `dispatch-review.sh` now also emits required `usage` (`null` for runners without an admitted
  signal or any failed agy envelope; closed agy usage with `source:"agy-json"` on success).
- **Trust boundary unchanged**: all of this is SCHEDULING telemetry. Verdicts still come from git
  artifacts + fail-closed parsers only. Disable manifests with `AUTOPILOT_DISPATCH_MANIFEST=0`.
- **Trace lineage contract:** dispatchers inherit lineage from incoming env
  (`AUTOPILOT_PARENT_RUN_ID`, `AUTOPILOT_ROOT_RUN_ID`, `AUTOPILOT_DISPATCH_DEPTH`) and stamp
  each manifest with `parent_run_id` + `root_run_id` + `depth` so dispatch trees are auditable.
  - ⚠️ **`AUTOPILOT_ROOT_RUN_ID` alone does not set the LINEAGE root.** It is read only inside
    the has-parent branch, so without `AUTOPILOT_PARENT_RUN_ID` the dispatch becomes its own
    lineage root. It is **not** discarded, though, and passing it alone is **supported**: the
    continuation/rehydration resolver still honours it (`_cont_root`), which is how a run
    re-attaches to an existing root after compaction. Do **not** add a fail-closed guard on
    root-without-parent — tried 2026-07-31, it broke 8 assertions in
    `codex-compaction-rehydration.test.sh`. To set the lineage root, **set both to that id**.
  - ⚠️ **Lineage is telemetry-only ONLY off the sealed-campaign rail.** With
    `--campaign-contract`, `root_run_id` is load-bearing: `deriveCampaignDispatchUnit`
    requires `rootRunId === campaignContract.mission_runtime.root_run_id` and otherwise
    rejects with `caller root_run_id disagrees with campaign mission_runtime` — an error
    that names neither env var, so read this bullet before believing the campaign contract
    is at fault. A Mission leaf therefore dispatches with
    `AUTOPILOT_PARENT_RUN_ID=AUTOPILOT_ROOT_RUN_ID=<mission_runtime.root_run_id>`.
- **HONEST BOUNDARY (observability scope):** lineage spans only layers passing through
  `dispatch-hetero.sh` / `dispatch-review.sh`; engine-internal spawns (e.g. codex `spawn_agent`,
  agy recursion) and depth-0-only tooling do not appear unless they emit one of those
  dispatch manifests.

## Residue retention — startup log prune + manifest reaper

Dispatch residue used to accumulate with NO retention until it exhausted the host's `/tmp`
per-user quota (usrquota) and silently broke every harness Bash call on the machine
(2026-07-13 incident: 1910 `dispatch-review-log-*` + 616 test-fixture logs + 126
`pi-rpc-session-*` + 602 manifests ≈ 21 GiB). Two mechanisms now bound it:

- **dispatch-author logs** live under the dispatch-runs directory in `author-logs/`, keeping
  the newest 200 own-named `dispatch-author-log-XXXXXX` files (only that name format is
  pruned, and only when `residue.tmp_prune` is on — default off); its `raw_log` result field and manifest `log_path` point there. Its scratch
  TMPDIR defaults to the fast scratch disk through `scripts/lib/fast-tmp.sh`.
- **Temp-prefix registry** (`scripts/lib/tmp-residue-registry.json`, reader `scripts/lib/tmp-residue.js`):
  the single statement of which `${TMPDIR}` prefixes exist, their kind (`scratch` · `evidence` ·
  `test-lockgated` · `live` · `lock` · `worktree`) and who cleans them. Only `scratch`/`evidence`
  are ever age-deleted (`tmp-residue.js patterns` emits exactly those). `hooks/tests/run.sh` runs
  the L1 `node --test` pass inside a flock-held `apl1.*` dir (a killed run's dir is recovered by
  `suite-residue-reap.sh`, never a live one's); `node scripts/lib/tmp-residue.js new-since --stamp
  <file> --exclude-kind live,lock --fail-on-entries` lists what a run left behind.
- **Registration gate** (`scripts/check-tmp-residue-registry.js`, allowlist `scripts/tmp-residue-allowlist.json`):
  a new temp prefix cannot ship unregistered. Every temp-root reference in `src/` `bin/` `hooks/`
  `scripts/` must have its prefix in the registry, a guaranteed cleanup (JS: allocation is the first
  statement of a `try` whose `finally` removes it; shell: `trap ... EXIT` before the `mktemp`), or a
  reasoned allowlist entry; `_SRR_PATTERNS` must equal the registry's `test-lockgated` entries. It
  blocks in `.githooks/pre-commit` (staged files) and `scripts/preflight-release.sh` (whole repo).
- **Manifest reaper** (`dispatch-status.js --reap [--days N] [--dry-run]`, default 7 days):
  scans the runs dir; a LIVE run (flock/pid/scope probe) is never touched regardless of age;
  not-live manifests older than `--days` are deleted; a failure-kept worktree is removed only
  when `scripts/lib/safe-delete.js` judges it merged to remote `origin` develop/main
  (ancestor only), clean (root lifetime files and build-junk dirs exempt), and unused
  (lock free, no process cwd/exe/fd/maps inside), re-judged before `git worktree remove`
  without `--force`; kept worktrees are listed with reasons and an existing git worktree
  keeps its manifest for retry. Unparseable manifests are never deleted. Worktree residue is reclaimed by
  `repo-residue-sweep.js reap --worktree <path>` for a named tree (there is no automatic reaper); `dispatch-hetero.sh --gc` was removed at 3.0.0.

## `--runner local`

On `dispatch-hetero.sh`, an implementer call that omits `--runner` (and has no pace selection, strict contract, or `AUTOPILOT_QUALIFICATION_OVERRIDE`) defaults to `--runner local` and, when `--model` is omitted, sends the routing table's qualified implementer model (`scripts/lib/routing-table.json` `roles.implementer.model`, currently `qwen4-a3b`) on the endpoint of that same row (`qwen4_35b_local`) — the family name `qwen` is a family name (CN gate, `local_fallback` record), never the id sent to the gateway. A missing `--worktree-parent` is a mode-0700 per-user directory under `$XDG_RUNTIME_DIR` when that is set, otherwise under `${TMPDIR:-/tmp}`, never inside the repo checkout. An explicit `--runner`, `--model`, or `--worktree-parent` wins. `--runner local` on `dispatch-author.sh` is the shorthand for `--runner cc-shim --endpoint qwen_local --sandbox bwrap`; on `dispatch-hetero.sh` the endpoint is the one that lists the model actually sent (the routing-table implementer endpoint when `--model` is omitted, else the endpoint whose `models`/`aliases` list names it). On `dispatch-review.sh` `--runner local` resolves the endpoint the same way (the endpoint whose `models`/`aliases` list `--model`, via the shared `lib/local-endpoint-for-model.sh`; `qwen_local` when `--model` is omitted) — a model no registered endpoint lists is a precondition refusal naming the model and the registry (a registry that is missing, unparseable or shape-broken is refused as a registry problem instead), and the result JSON carries `served_model` (the responding-model name read back from the executor's own cc-shim transcript — the last assistant message's `message.model` — null when no transcript is kept or nothing qualifies; never an extra request; the name can be an alias such as `GLM-5.3-Flash-NVFP4` and is not byte-comparable with `model`). On either rail a cc-shim launch against `qwen_local` sends `--effort medium` when no effort was explicit (the 27B backend rejects the CLI default `high`); an explicit `--effort` is forwarded unmodified and a cloud-fallback retreat never inherits the medium. Passing `--endpoint` or `--sandbox` with any other value is a precondition conflict; repeating the same default is allowed. The child gets `ENABLE_TOOL_SEARCH=false` and does not get `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`. The result and the manifest record `runner: local`, `resolved_runner: cc-shim` and the `endpoint` actually used, so a usage ledger can tell a local dispatch from a plain cc-shim one. The local operator check allows the endpoint only when its resolved host is local. On the implementer ladder, `local` is a valid rung. There is no built-in default ladder; a mechanical ladder that starts at `local` and then `grok-4.7` at low climbs to grok on the next red round and stays there. **Progress-based watch defaults (01M9K9EM79K96S5PTNVZQ6WQER).** When the run resolves to the local runner and passes NO `--timeout`/`--idle-timeout`/`--hard-timeout`, the 9 m wall becomes progress-based instead of a hard kill: idle window 300 s (5 m), hard cap 2400 s (40 m), and the wall equals the hard cap while output-byte or process-tree-CPU progress keeps extending the run past it; any supplied flag wins over the local defaults, every non-local runner keeps its own defaults, and the result JSON records `idle_timeout_seconds`/`idle_timeout_source`/`hard_timeout_seconds`/`hard_timeout_source` (plus one `dispatch-hetero: watch limits:` line on stderr) so the adopted limits and their source are visible after the fact. On `dispatch-author.sh` only: a local gateway 429 (`concurrency_limit_exceeded` / rate-limit class) is retried per its Retry-After plus 0-30% jitter (`AUTOPILOT_AUTHOR_RATE_LIMIT_RETRIES`, default 4) and ends as `rate_limited` (exit 7), never `unrecognized_model`; a cloud gateway 429 is not retried. The local operator check allows the endpoint only when its resolved host is local. On the implementer ladder, `local` is a valid rung. There is no built-in default ladder; a mechanical ladder that starts at `local` and then `grok-4.7` at low climbs to grok on the next red round and stays there. **Progress-based watch defaults (01M9K9EM79K96S5PTNVZQ6WQER).** When the run resolves to the local runner and passes NO `--timeout`/`--idle-timeout`/`--hard-timeout`, the 9 m wall becomes progress-based instead of a hard kill: idle window 300 s (5 m), hard cap 2400 s (40 m), and the wall equals the hard cap while output-byte or process-tree-CPU progress keeps extending the run past it; any supplied flag wins over the local defaults, every non-local runner keeps its own defaults, and the result JSON records `idle_timeout_seconds`/`idle_timeout_source`/`hard_timeout_seconds`/`hard_timeout_source` (plus one `dispatch-hetero: watch limits:` line on stderr) so the adopted limits and their source are visible after the fact.

Through the fleet gateway (`<gateway>`), only the `local` path adds the `x-lane` header; a hand-written `--runner cc-shim --endpoint <local>` call sends none and the gateway answers 401 (fleet 01M9HS36B8, 2026-12-11). Dispatch a local engine with `--runner local` or omit `--runner`.

**M6 auto-plan (`scripts/m6-autoplan.js`, PM ruling `01MAX1NVKCQS3N9JK7ET64NEJD`).** For fixes touching M6-managed paths (`hooks/`, `scripts/`), the foreman calls `node scripts/m6-autoplan.js plan --brief-file <brief> --id <slug> --fleet-task <id> --base origin/develop` BEFORE `dispatch-hetero.sh --base <plan_sha>` (never mutate main-repo refs while a dispatch is running) and `node scripts/m6-autoplan.js receipt --branch <branch> --plan <path>@<plan_sha> --id <slug> --review-json <file> --base origin/develop --body-file <body> --out-body <new-body> [--impl-run <run_id>]... [--runs-dir <dir>]` AFTER a `SHIP-AS-IS` review before `scripts/land-branch.js --body-file <new-body>`. Engine-agnostic: implementer and reviewer families are derived from dispatch manifests (`scripts/lib/dispatch-runs-manifests.js`), never from flags or plan self-claims. Every code commit on the branch needs an implementer manifest; the review JSON must match a reviewer manifest on runner/model/read_sha/log_path/verdict, the reviewer family must differ from every implementer family, and no code may change after the review head (only tool-owned plan/receipt paths may be added). Enabled via `scripts/lib/m6-autoplan-config.json`; any out-of-scope file exits 3 (`scope_gap`) with nothing written.

## Implementer ladder (unit class + red repair)

A project may set `implementer_ladder` in `.claude/review-loop-config.md` as a comma list of
`engine/effort@runner` rungs (each runner must be a valid `implementer_runner`). When the field is
absent the resolver emits `implementer_ladder: []` and dispatch keeps using the three
`implementer_engine` / `implementer_effort` / `implementer_runner` fields.

When the ladder is present:

- campaign contract `unit_class: mechanical` starts at rung 0; omitted or `judgment` starts at
  rung 1 (a one-rung ladder always uses that rung)
- repair generation `r` (0-based, first dispatch is 0) uses `min(start + r, top)`
- hitting the top rung and going red again is existing `awaiting_convergence_adjudication`, not a
  new state
- `on_engine_unavailable` stays the availability axis and is not reused for this climb (default `cloud-fallback` retreats along `routing-table.json (pace)` `priority.implementer`, never `codex`, via `scripts/lib/seat-fallback.js`; `reviewer_on_engine_unavailable` retreats along `fallback.reviewer`, never `codex`)

The engine records the dispatched tuple plus `implementer_ladder_rung` on the
`dispatch_implementation` ledger row. The same topology resolver (`scripts/resolve-dispatch-topology.js`) also derives `reviewer_ladder`, `consult_ladder`, `discuss_ladder`, and a `plan_review_panel` via `--role`, consumed by `scripts/resolve-review-loop.sh`'s `auto` transitions for `plan_review`, `hetero_review`, and `consult_dispatch`.

## Account layer (G37) — which Claude account a claude spawn runs as

Plan: [`project/plans/2026-11-03-g37-account-switching.md`](../project/plans/2026-11-03-g37-account-switching.md). Operator setup: [`docs/guide/accounts.md`](../docs/guide/accounts.md). Script contracts: [`docs/scripts-inventory.md`](../docs/scripts-inventory.md) (`claude-account.js` and the `lib/account-*` rows). Where this section and the final implementation differ (signal handling, timeouts, the spawn-site gate), the implementation wins.

- **Switch.** `~/.config/autopilot/accounts/registry.json` present: every claude spawn rail goes through `scripts/claude-account.js run` (claude-native arms of `dispatch-review.sh`, `dispatch-author.sh`, `dispatch-hetero.sh`; the probes, the qualification exam, `qc-panel.js`, the hook-latency benchmark, `run-eval-batch.sh`, `run-skill-opt.sh` and the wired evals runners). Registry absent (ENOENT on that path only): every rail behaves exactly as before. The cc-shim arms (third-party endpoint) and `--bare` calls are not subscription calls and stay outside.
- **Child env.** Built from an allowlist: `CLAUDE_CODE_OAUTH_TOKEN` from the alias token file, `CLAUDE_CONFIG_DIR` and `HOME` pointing inside the alias directory, `AUTOPILOT_ACCOUNT=<alias>`. The real `~/.claude` is never read or linked, and an alias config dir never holds `.credentials.json`. `seed-claude-config.js` is no longer called when the layer is active.
- **Escape hatch.** `AUTOPILOT_ACCOUNT_MODE=off` or `accounts.mode: "off"` is the only way to use the legacy path while a registry exists. It is audited as `mode_off`.

| Exit | Meaning | Rail reaction |
|---|---|---|
| 0 | ok | use the result |
| 2 | invalid registry, token, config dir or usage (alias and reason on one stderr line) | no spawn; `die_precondition` / non-zero |
| 3 | no account available (none enabled, all cooling or excluded, pinned alias cooling, `accounts.refuse_all_tight`) | no spawn |
| 4 | every attempt rate limited, or `accounts.max_attempts` reached | rail reports quota |
| 5 | child error (error envelope with child exit 0, or the child could not start) | no switch |
| 6 | auth stop: 401 on the chosen alias, line `STOP_AUTH alias=<A>` | no further alias; same meaning as `auth-stop` |
| 7 | the child printed the token; only scrubbed bytes were written | treat as leak, regenerate the token |
| other | the child's own exit code (124 = timeout) | as before |

- **Rails pin the default alias.** The dispatch rails pass `--pin-default` on every `claude-account.js run`: the enabled alias with the lowest priority number (ties: registry order) runs the call, with no failover and no stale probe, so there is no account switch inside a task. A 429 exits 4 after one spawn and a cooling default exits 3. G41 will add the start-time pick. The 429 switch below applies to the other callers.
- **429 switch.** A 429, or the quota text the classifier recognises (`engine-capability-state.js classify-error`), puts the alias into a local cooldown and `run` tries the next alias. Cooldown ends at the earliest future `resets_at` among the tight windows of the G36 snapshot, else after `accounts.cooldown_default_minutes` (30); a plain throttle uses the shorter of that and 5 minutes. Pick order: usage below 90% first (least used first), then unknown (no fresh snapshot) by priority, then tight. `claude-account.js cooldown --clear <alias>` releases one early.
- **Fail closed.** A broken registry, any enabled alias with a bad token file or config dir (even an alias that would not be picked), a symlinked or foreign-owned path, a credentials file in an alias config dir, an unreadable accounts dir (anything but ENOENT) all exit 2 before any spawn. A 401 never moves to another alias. There is never a fallback to ambient credentials or the seeded path. `run` scrubs the exact token from child output; `exec` (the interactive lane) is not mediated.
- **Audit.** `accounts-audit.jsonl` under `$XDG_STATE_HOME/autopilot/`, alias, purpose, attempt and outcome only. `claude-account.js status` renders it.
- **Quota contract (G40, plan `project/plans/2026-11-03-g40-agent-lane-quota.md`).** One provider-neutral record `fleet.quota/1` per `(provider, alias)`, validated by `scripts/lib/account-observation.js` (`validateRecord`, `buildRecord`, the single `clampUtilization` boundary): epoch seconds only, utilization in [0, 1], closed enums (the record-level `source` has one value, `registry`), no token-shaped string, no `*_ms` key. Its local mirror is `<live_dir>/quota/<provider>/<alias>.json` (view `fleet.quota-view/1`: one row per writer, written only through `writeLocalRow`, read through `readView`, which drops and names invalid rows). Providers are declared by manifests under `scripts/quota-adapters/<provider>.json` (`fleet.quota-adapter/1`) and gated by `check-quota-adapters.js`; the shipped one is `claude.json` (`rolling_5h` required, `weekly` optional). Env-token endpoints (minimax, glm) are mirrored by `scripts/quota-provider-sync.js sync-provider` (one GET, on demand or from the opt-in `scripts/quota-mirror-tick.js` user timer, at most one per hour per alias counted in attempts, failures included, via `claimAttempt`, source `probe`; glm's window mapping is an unconfirmed assumption). The timer also runs `usage-probe --due` and `sync-statusline`. Install is opt-in via `scripts/install-quota-mirror.js` (templates `docs/guide/examples/quota-mirror.service` and `.timer`, every 10 minutes, `Persistent=true`). Autopilot owns the mirror (PM 01M7876Z); codeforge only reads it. The pick path does not read the mirror yet: this layer only defines and stores the record. **Mirror lock (BL-0374).** The per-alias write lock is an OS flock on `<alias>.oslock` taken on a descriptor the writer keeps open (flock(1), then perl, run once; macOS UNVERIFIED for the perl path, stock macOS has no flock(1)); neither tool means `write_failed` / `lock_helper`, shown by `claude-account.js status` as `quota_capture=lock_helper`.
- **`frozen_legacy` runners (PM ruling A).** Eight eval runners are locked byte-for-byte by their pre-registration (`evals/skill-onoff/prereg/FROZEN.json` for the `run-skill-onoff-eval*.sh` family and `run-d0gate-campaign.js`; the manifest wrapper hash for `run-p2-batch.js` and `run-p2-batch-loop.js`). They are replay-only and keep using the logged-in credentials, outside the account layer. The spawn-site registry records them as `frozen_legacy` with the locking file as reason. To bring them under the layer, apply the prepared patch under `evals/` and re-freeze first.
- **Spawn-site gate.** `check-claude-spawn-sites.js` (L12) with `claude-spawn-sites.json`: every place that spawns `claude` must be registered as `wired`, `out_of_scope` (with reason) or `frozen_legacy`. A new unregistered `claude -p` fails (`unregistered_claude_spawn`); a `wired` file without an account-layer call fails (`wired_site_not_wired`). It runs in `validate.sh`.
- **Stream-to-json measurement (BL-0372, plan `project/plans/2026-11-04-bl-ap-streamjson-measurement.md`).** `scripts/lib/claude-stream-envelope.js` `streamToEnvelope()` is the candidate C2 conversion (last `type=result` line of a `stream-json --verbose` run, raw bytes plus `\n`); it is measured, not wired: no dispatch script or `claude-account.js` path calls it yet, and the flag stays off until the measurement passes both layers. The instrument is `scripts/measure-streamjson-equivalence.js` (`plan`, `run`, `analyze`, `selftest`); `run` makes real calls and may only be started on an operator card.

## Role kit (`--role-kit <dir>`) — a per-role system prompt, skill set and tool allowlist for a Claude child

Kits attach only for the `implementer` and `debugger` roles. Any other role is refused before any spawn (`precondition_failed`, exit 2, one line `role-kit unsupported for role <role> (supported roles: implementer, debugger)`; on `dispatch-hetero.sh` before the worktree exists). Unsupported runner refusals still apply.

Direction: [`project/plans/2026-11-05-rolekit-direction.md`](../project/plans/2026-11-05-rolekit-direction.md). The `claude-native` arm of `dispatch-hetero.sh` (the worker), `dispatch-review.sh` and `dispatch-author.sh` takes the knob, and so does the `cc-shim` arm of `dispatch-hetero.sh` (including `--runner local`, which maps onto `cc-shim`); off unless given. Whether a kit makes a weak model better is the A/B's question, not this knob's.

- **Kit layout.** `<dir>/role.md` (the role card), optional `<dir>/plugin/` (a Claude plugin dir, normally the role's skills), `<dir>/tools` (one line, comma-separated allowlist; the single word `none` means no tools). Kits are read from wherever the caller points; the pilot kits live under `evals/rolekit/`.
- **Child argv.** `--system-prompt <exact bytes of role.md>` (claude 2.1.318 has no `--system-prompt-file`), `--plugin-dir <kit>/plugin` when `plugin/` exists, `--tools <list>`. On the review and author rails `--tools <list>` replaces the fixed `--tools ""`; on the hetero worker (claude-native, cc-shim and local) it is added. The same argv goes through `claude-account.js run` when the account layer is active. Without the flag the child argv and env are byte-identical to before (`ROLE_KIT_BASELINE_SCRIPTS=<old scripts dir> bash hooks/tests/role-kit-rails.test.sh` compares them against another tree).
- **No project instruction files on dispatch-hetero.** A role kit on `dispatch-hetero` also sets `CLAUDE_CODE_DISABLE_CLAUDE_MDS=1` for the child, so the project rules the hand needs must be in `role.md` or in the task; `evals/rolekit/slim/implementer` is the slim kit.
- **Refused before any spawn** (one line, `precondition_failed`, exit 2; on `dispatch-hetero.sh` before the worktree exists): an unsupported role; kit dir missing or not a directory; `role.md` missing, empty, not UTF-8, containing NUL, lacking an `A9:` rule line (`/^A9:/m`, case-sensitive at line start: `role.md missing the A9 rule line`), or over 8 KiB (a card is about 2 KiB including its `A9:` line; the cap leaves 4x headroom, stays far below the argv limit and keeps the prompt small, which is the point of a kit); `tools` missing, empty, more than one line, or an entry that is not a tool-name shape (`[A-Za-z][A-Za-z0-9_-]*`); `plugin/` present but not a directory; any symlink under the kit that dangles or resolves outside the kit dir. Any unsupported runner — anything other than `claude-native` on `dispatch-review.sh` and `dispatch-author.sh` (plus kimi on `dispatch-author.sh`, below), or anything other than `claude-native` or `cc-shim` (including `--runner local`) on `dispatch-hetero.sh` (codex, agy, grok, cc-shim on review/author, opencode, ...) — is refused with `role-kit unsupported for runner <r>`; the flag is never ignored.
- **Record.** The result JSON (and the manifest on `dispatch-hetero.sh`) gets an additive `role_kit` object `{path, role_md_sha256, tools_sha256, tools, plugin}`, only when a kit was given. There is no skipped-kit field: an unsupported role is refused rather than recorded.
- **Tools are the kit's choice, not zero.** The review and author rails normally run with no tools at all (`--tools ""`) because the diff is untrusted. A kit whose `tools` line names tools replaces that, so the reviewer is then no longer zero-tool. For a review kit use read-only tools only (`Read`, `Grep`, `Glob`) or `none`.
- **A plugin runs code, not just skills.** `plugin/` is a full Claude plugin dir: its hooks and `.mcp.json` run when the child starts, as the dispatching user. The rail validates the layout and symlinks, not what the plugin does. A kit is written by the caller and is trusted like any script the caller passes; never point `--role-kit` at a directory taken from the diff or from another party.
- **kimi on `dispatch-author.sh` only.** `--runner kimi --role-kit <dir>` turns the kit into a kimi custom agent: the rail writes `<rail temp dir>/agent.md` (frontmatter `name: rk-<kit dir name>`, `description`, `tools: [<list>]`, then the exact bytes of `role.md`; the layout `evals/rolekit/compile-kit.js --runner kimi` documents, pinned byte for byte by `hooks/tests/role-kit-kimi.test.sh`) and appends `--agent-file <path>` to the kimi argv; the dir is removed when the rail exits. Everything else about the kimi arm is unchanged (cwd, env, effort variable, containment). The kit is validated before any spawn with the same refusals as above, plus: a kit with `plugin/` is refused (a custom kimi agent reads neither skills nor `AGENTS.md`, so the method must be in `role.md`), and `role.md` is capped at 4096 bytes here. `tools` maps to the agent's `tools: [...]` allowlist (the spike on kimi-code 2.3.0 saw exactly `[Read, Grep]`); `none` becomes `tools: []`, which that spike did NOT exercise for this layout, so verify it with a real run before relying on it. The kimi CLI must list `--agent-file` in `--help`, else the run fails closed before spawning. The result JSON `role_kit` object additionally carries `agent_file_sha256`. `dispatch-review.sh` and `dispatch-hetero.sh` still refuse kimi with `role-kit unsupported for runner kimi`. Not changed: `dispatch-author.sh --bin` is still not forwarded to the kimi shim (the shim finds `kimi` on PATH, as before).
- **Not covered.** Whether the model follows the card; codex, agy and opencode have no equivalent (no `--tools` flag, different prompt channels). Validation: [`scripts/lib/role-kit.js`](../scripts/lib/role-kit.js), argv glue: [`scripts/lib/role-kit.sh`](../scripts/lib/role-kit.sh), test: `hooks/tests/role-kit-rails.test.sh`.

## Opencode sealed sandbox (`--runner opencode --sandbox bwrap`)

`dispatch-hetero.sh` refuses `--sandbox bwrap` for every runner except cc-shim, opencode, and the four remote engines codex/grok/agy/cursor (Fleet-Task 01MAEA6AGY0KW7Y5V3JM6HWT3K). The four ride the host-root `--ro-bind / /` arm with the resolved `$HOME` masked by a tmpfs: PATH dirs strictly under HOME re-enter read-only (deduped, existing only, never inside the worktree or scratch dir), and the runner's login dir re-enters as a COPY under `$SANDBOX_TMP/home` bound writable at its real path — the real login dir is never bound and never created. codex needs no re-bind (its managed home already lives under `$SANDBOX_TMP`); agy (`.gemini`) and cursor (`.config/cursor`) copy with `cp -a` and fail closed (return 1) when the source is a regular file or a symlink escaping `$HOME`, with an empty copy dir when the source is missing; grok copies only `auth.json`, `config.toml`, `models_cache.json` (chmod 600 after copy) and ro-binds the real `.grok/bin` on top of the copy. In mask mode the `.claude`/`.claude.json` masks and the non-claude deny-args merge skip their HOME-based targets (the tmpfs covers them; the trailing TMUX unsetenvs still run), and the old agy/cursor real-dir bind blocks do not execute. The daily entry `scripts/dispatch.js` passes `--sandbox bwrap` for exactly these four plus `local`. Tests: `scripts/dispatch.test.js`, `scripts/dispatch-hetero-home-hide-0101.test.js`, `hooks/tests/dispatch-hetero-cursor-sandbox-bind.test.sh`. Opencode does not use the cc-shim `--ro-bind / /` profile. It runs in `sealed-read-netless-keyproxy-v1`: no network namespace route, a fake `opencode-go` key inside, and the real key only in `scripts/lib/exam-key-proxy.js` outside the sandbox. Opencode accepts only `opencode-go/*` models; the shared `scripts/lib/exam-sandbox.js opencode-model-ok` predicate refuses every other provider before the host proxy or engine executable starts (qualification-review-provider uses the same predicate). Other providers, a missing `bwrap`, or `--unshare-net` failing refuse the run (exit 2); there is no unsandboxed fallback. Without `--sandbox`, opencode's engine launch args are unchanged. Test: `hooks/tests/dispatch-hetero-opencode-seal.test.sh`.

## Exam sandbox (`--sandbox-root host|exam`)

`dispatch-hetero.sh --sandbox-root host|exam` defaults to `host`; omitting the flag keeps production host behavior and the generated argv unchanged. `--sandbox-root exam` is the qualification/answer-exam profile: it forces `--sandbox bwrap` and runs every exam case in the sealed networkless key-proxy mount set (`sealed-read-netless-keyproxy-v1`). 日常例外（Fleet-Task 01MAEA6AGY）：cc-shim／local 路線掛登記過的本機端點（含模型池發布者）時，省略 `--sandbox-root` 一律走密封沙箱（本機端點日常預設走密封沙箱）；明講 `--sandbox-root host` 或加 `--fleet-readonly` 會被退件（precondition_failed），不留逃生口。 Round 4 replaced the mount-set blacklist with a WHITELIST — the candidate sees only what the list names, everything else "does not exist":

- System tools, read-only: `/usr/bin`, `/usr/sbin`, `/usr/lib`, `/usr/lib64`, `/usr/lib32`, `/usr/libexec`, `/usr/include`, plus the language-runtime directories under `/usr/share` only (`git-core`, `perl`, `python3`, `zoneinfo`, `ca-certificates`, `terminfo`, `locale`, `nodejs` — existing ones only). `/bin`, `/sbin`, `/lib`, `/lib64` follow the host: a host symlink is recreated as a bwrap `--symlink`. `/usr/local`, `/usr/src`, `/opt`, `/srv`, `/var`, `/home`, `/root` and `/run` are never mounted.
- `/etc` per file only: generated minimal `passwd`/`group` (self-produced, never the host's) and an empty `resolv.conf`, plus host copies of `hosts`, `nsswitch.conf`, `ld.so.cache`, `ld.so.conf`, `ld.so.conf.d`, `ssl/certs`, `alternatives`, `localtime`. A host symlink is recreated as a symlink to its resolved target (never a content copy) whenever that target sits inside a mounted system dir — `alternatives/cc` must stay a link into `/usr/bin` or gcc cannot find its own components; a link whose target is not mounted is not built. `scripts/lib/exam-sandbox.js prepare-etc` builds it in the exam's private scratch dir and the seal binds it read-only at `/etc`.
- Engine and language executables enter only as STAGED COPIES: the outer layer copies the engine binary, the node runtime (and any dynamic library outside the allowed system roots) into this exam's private scratch dir (`stage-runtime` / `node-runtime-args`), and the seal binds the copies read-only at fixed locations (`/opt/exam-bin/<engine>`, `/opt/node/bin/node`). Staging copies only the install tree the engine needs, keeps symlinks as links instead of following them out of the tree, and STOPS with an error when a login-file-like name (`auth.json`, `credentials`, …) appears in the copied tree. The host install location is never mounted.
- Toolchains for daily work (Fleet-Task 01MAEA6AGY), read-only at their host paths and admitted through the per-call extra-exam parameter: rustup whole plus cargo's `bin`/`registry`/`git` subdirs (`CARGO_HOME`, `RUSTUP_HOME`, `CARGO_NET_OFFLINE=true`; the cargo home itself, which can hold login files, is never mounted), and npm from node's own install prefix — `<prefix>/lib/node_modules` at `/opt/node/lib/node_modules` with `npm`/`npx` links at `/opt/node/bin`, plus the cargo bin dir on the sandbox `PATH`. The seal has no network, so `npm test` / `npm run` work but package DOWNLOADS DO NOT (`npm install` of anything new fails); the user's own npm config and login files (`~/.npmrc`) are not part of the mounted install tree and never enter. Absent toolchain dirs degrade to no mounts, never an error.
- Build output (`CARGO_TARGET_DIR`, buildout1 2026-12-26; root moved in buildout2; buildout3 2026-12-26): every dispatch creates a per-run leaf directly under the fast-tmp parent picked by `_dispatch_tmpdir_pick` (`<fast-root>/tmp`, else `/tmp`; named `autopilot-build-<run-id>`, no ticket layer, no ticket id required), with a bare `mkdir` so an already-existing name is never reused, binds it writable, and points `CARGO_TARGET_DIR` at `<leaf>/cargo` — in every bwrap seal and on the no-sandbox direct path — so the multi-GB cargo `target/` tree never accumulates in the worktree or on the dispatch state root's disk (`~/.autopilot`); an ambient `CARGO_TARGET_DIR` never wins (seats commonly preset a shared one), and if the parent cannot be picked, the name already exists, or fewer than `AUTOPILOT_BUILD_OUT_MIN_FREE_GB` GiB (default 20) are free there, no leaf is created, `CARGO_TARGET_DIR` is unset, and the build lands in the worktree as before (never forwarding an unmounted path into a `--clearenv` seal); the leaf is deleted at dispatch end (guarded: recorded inode + tmp parent + not a symlink; any mismatch keeps it with one stderr line). To reuse a directory of one's own, set `AUTOPILOT_BUILD_OUT_DIR` to an absolute existing directory: it is bound writable and used as `CARGO_TARGET_DIR`, never created or reaped; a relative, missing, non-directory, or symlink value prints one line and falls back to a per-dispatch leaf. Host-side acceptance runs (tip verify, pre-commit) reuse the dispatch's dir. A test that hardcodes `target/debug/…` is the consumer's side: build artifacts now live under the leaf, not the worktree — this lane does not rewrite such tests.
- This exam's worktree (writable), an empty home (writable), the read-only prompt copy and the proxy socket.

There is no protected-path list and no executable exception any more: every mount source is resolved to its real path and must sit inside an allowed system root or one of this exam's own dirs, else the run stops with an error (`exam sandbox unavailable: … outside the exam allowlist`) — no skip, no downgrade. The real HOME, the autopilot repo, login files, other exams' dirs and execution-log dirs are simply outside the allowlist. No environment variable, argv or file inside the sandbox carries the real key; the host proxy holds it and injects it on the upstream request (opencode-go and Anthropic-compatible `cc-shim`/local endpoints, `exam-key-proxy.js --service anthropic`). The engine reaches only the proxy's Unix socket through the in-sandbox loopback bridge; `--unshare-net` removes every other network route. When the exam temp root is too deep for the 107-char socket limit, the socket moves to a short-path private dir under `/tmp` (`qrp-exam-sock-*`, registered in `scripts/lib/tmp-residue-registry.json`) instead of failing.

Login-bound engines whose login cannot stay outside the sandbox (`codex`, `grok`, `cursor`, `agy`, `kimi`, `pi`, `claude-native`, `qoderclicn`) are refused before any worktree or engine process exists: `precondition_failed`, exit 2, error `這個引擎目前不能在隔離下考 ...` — an execution-environment failure, never a model wrong answer, and the engine executable is never started. There is no exam-only account and no weaker isolation fallback. Any sandbox/proxy startup failure stops with an error (`engine_unavailable`, `exam_sandbox_unavailable` / `opencode_seal_unavailable`), no downgrade. A sealed git dir that cannot be prepared is its own class, `seal_git_setup_failed`: the error field names the failing step and carries the sanitized git error. In exam mode, a host-proxy death or isolation failure detected after a run that also produced a candidate commit still overrides the outcome to `engine_unavailable` (infrastructure failure, not scored); the daily local default that ENTERS the same sandbox without `--sandbox-root exam` keeps a committed result (only a run with no commit is classified `engine_unavailable`), so one upstream hiccup after the worker retried successfully does not discard finished work (Fleet-Task 01MAEA6AGY). Non-exam dispatch behavior is unchanged. `qualification-review-provider.js` watches the host proxy to the END of every CLI exam: a proxy that exits at any point voids the answer as an infrastructure failure (`exam sandbox unavailable: … the answer is void`), whether or not the candidate already handed one in.

Credentials are paired (round 4): the outer layer decides ONE `(url, key source, service kind)` set and hands it to the agent whole; nothing is stitched from env vars, named endpoints and login files any more. For the provider's `claude` path the pairs, in priority order: a named endpoint (`QRP_ENDPOINT` → `AUTOPILOT_ENDPOINT_<NAME>_URL` + `AUTOPILOT_ENDPOINT_<NAME>_TOKEN` from the same record), the exam-explicit pair `QRP_BASE_URL` + `QRP_AUTH_TOKEN` (with `QRP_TOKENLESS=1` as the explicit tokenless declaration), then the ambient pair `ANTHROPIC_BASE_URL` + `ANTHROPIC_AUTH_TOKEN`. Half a pair is an error naming the missing half; the Anthropic kind without an explicit key source and without an explicit tokenless choice is refused and never falls back to OpenCode's login file. Named endpoints at the dispatch level keep the same pairing (`AUTOPILOT_ENDPOINT_<NAME>_TOKEN` only, `no_token: true` registry entries the only keyless runs), and non-exam dispatch endpoint/token behavior is unchanged.

`engine-qualify.js` implementer cases always pass `--sandbox-root exam` for every engine; the containment identity uses the shared tag `impl-exam-sealed-read-netless-keyproxy-v1`. `qualification-review-provider.js` applies the same rule to every CLI candidate: proxy-capable engines (`opencode`; `claude` with a paired HTTP upstream) run in the sealed sandbox, login-bound kinds are refused before spawn; opencode refuses non-`opencode-go/*` models before proxy/executable; pure HTTP no-tool candidates are unchanged. Test temp prefixes `qrp-exam-sock-` and `qrp-exam-` are registered in `scripts/lib/tmp-residue-registry.json`. Tests: `hooks/tests/dispatch-hetero-exam-sandbox.test.sh`, `hooks/tests/dispatch-hetero-exam-whitelist.test.sh`, `scripts/lib/exam-sandbox.test.js`, `scripts/lib/exam-key-proxy.test.js`, `scripts/qualification-review-provider-exam-sandbox.test.js`.

## Exam material path gate (`AUTOPILOT_EXAM_MATERIAL_PATHS`)

- The path list lives off this repo: the JSON file named by `AUTOPILOT_EXAM_MATERIAL_PATHS`, else `~/.config/autopilot/exam-material-paths.json` (format and a fake-path example: `scripts/lib/exam-material-paths.example.json`); a missing list means the check is off.
- A task brief (or review spec) that names a registered exam-material path while the engine is not local is stopped before send (`exam_material_cloud_refused`); re-dispatch to a local engine or drop the path.
- Not caught by this check: files the engine reads on its own after it starts, and answers pasted directly into the brief body — only named paths are compared.

## Write sandbox (`--sandbox bwrap`) — the write is refused before it lands

`dispatch-hetero.sh --runner cc-shim --sandbox bwrap` (default `off`) runs the worker inside bubblewrap with `/` read-only. Why: a local worker (cc-shim, `--endpoint qwen_local`) wrote outside its worktree three times, into the main checkout, and the main-checkout fingerprint ([`scripts/lib/main-checkout-boundary.sh`](../scripts/lib/main-checkout-boundary.sh)) can only see that after the write. The fingerprint still runs on every outcome as the second layer; the sandbox is the first.

**Local implementer seats always sandboxed (PM 01M748P8G8, 2026-11-11).** The opt-in default stays `off` for every other seat. A cc-shim implementer whose `--endpoint` is named in [`scripts/lib/local-sandbox-endpoints.json`](../scripts/lib/local-sandbox-endpoints.json) (today `qwen_local`; no local DeepSeek endpoint name is registered) is refused unless `--sandbox bwrap`. `--runner auto` is the same seat when that endpoint is listed: `set_runner_flags` re-resolves it to cc-shim before the sandbox preflight and the gate, so the refusal is the same one. The refusal is `precondition_failed`, exit 2, `boundary_code` `local_implementer_sandbox_required`, `dispatcher_called` false, and it happens at runner resolution, before `resolve-endpoint.sh`, the pre-probe, the worktree, and any model call. Both `--endpoint v` and `--endpoint=v` are accepted; the last one wins; `@none` clears; an empty value is refused. The predicate is the endpoint name (`scripts/lib/local-sandbox-endpoint.sh`), not `transport_security` (that field is the usage-ledger account alias and needs credentials). This script is the write rail, so an `AUTOPILOT_DISPATCH_ROLE` label does not exempt a call. Read-only rails (`dispatch-review.sh`, consult) are unchanged. `buildImplementationArgs` (engine `implement-review`, the l5/l6 rails, and the implementer ladder) passes `--sandbox bwrap` and `--worktree-parent` for cc-shim and for `implementer_runner` `auto` or empty when the seat endpoint is listed. The parent is one per-uid directory, `autopilot-local-sbx-<uid>`, mode 0700, owner checked. Its base is `os.tmpdir()` only when neither that directory nor any ancestor holds a `.git`; otherwise `/tmp`. The same helper (`local_sandbox_worktree_parent`) is what the qualification sweep's stage-0 probe uses. The builder does not remove that parent; `dispatch-hetero` removes the child worktree. It emits `implementer_endpoint` as `--endpoint` only when the extra args carry no `--endpoint` at all (an empty `--endpoint` or `--endpoint=` does not fall back to the roster name). The last extra `--endpoint` / `--endpoint=` is the seat. `--sandbox` and `--worktree-parent` are reserved on that builder so extra args cannot strip them. A cloud-fallback rung clears the local `implementer_endpoint` (or sets the target pool endpoint such as `glm`) and does not keep `--sandbox bwrap` unless retreating to a listed local endpoint: codex refuses that flag, and cloud `glm`/Cloud cc-shim has no listed local seat to sandbox. `engine-qualify` passes the same flags for cc-shim/local exams and for opencode exams using the networkless key-proxy seal; opencode has a separate sandbox identity and seal failures abort without a score. `scripts/ladder-run.sh` has no `--endpoint` and still cannot select one of these seats. If bwrap is missing or cannot start, the existing preflight still refuses; there is no unsandboxed fallback.

- **Writable, and nothing else.** (1) the worktree; (2) this dispatch's own scratch dir, made per run and removed per run (the worker's `TMPDIR`, a throwaway `CLAUDE_CONFIG_DIR`, `XDG_CACHE_HOME` and the result envelope); (3) `/dev` and `/proc` as bwrap's minimal mounts. Every other path is read-only, including the worktree's git admin dir under the main checkout (the worker is edit-only; the rail commits from outside the sandbox) and a hard-coded `/tmp`. The real `~/.claude` and `~/.claude.json` are masked read-only, never bound writable. The network is untouched, so `qwen_local` still answers.
- **Fail closed.** `bwrap` missing or unable to start (probe `bwrap --ro-bind / / true`), a runner other than `cc-shim` or sealed `opencode`, or a worktree inside any repo's working tree gives `precondition_failed` (exit 2) with the reason; there is no fallback to an unsandboxed run. Opencode's own probe is `bwrap --unshare-net`, not `--ro-bind / /`.
- **Warn on `../` in the brief.** `dispatch-hetero.sh` reads the prompt file once before any runner starts; a `../` token at a word start (` ../x`, `(../x`, `"../x`) writes `dispatch-hetero: warn: brief has a ../ path outside the worktree: <token>` to stderr. Warn-only: no block, no exit-code change, nothing in the result JSON (it has no warnings array); `a/../b` mid-path and absolute paths do not warn.
- **Condition 1: the worktree is outside every repo.** The default place, `<main checkout>/.claude/worktrees/`, is inside the repo and is refused when the sandbox is on. The rule: walk the worktree path's parents; any parent that holds a `.git` entry (main checkout or linked worktree) refuses the dispatch. So the worktree must live in a directory outside all repos: give `--worktree-parent <absolute dir>` (the new worktree is created under it), or `--reuse-worktree <such a path>`. Stricter than "not nested in this repo" on purpose.
- **Condition 3 (the dispatcher's job): every path in the brief is absolute and points inside that worktree.** A relative path or one into the parent checkout lands on a read-only mount or in the wrong place; the rail cannot repair a brief.
- **Record.** The result JSON and the run manifest carry `sandbox: {"mode":"bwrap","writable":[<worktree>,<scratch dir>],"denied_writes":<N|"unknown">}`. `denied_writes` is the number of `Read-only file system` / `EROFS` lines in the worker's output; a worker can swallow the error, so none seen is `"unknown"`, never `0`. A denied write does not change the status by itself.
- **Boundary warning, not discard, when the worker is proven walled (fleet 01MAHB8KFG7CNMDAQT0RBX3Q1Z; refs joined in fleet 01MAWK09CCK6Q6D5X9TJ4MPBHS).** When the round's main-checkout fingerprint changed but `main_checkout_worker_ro_proof` proved at spawn that the applied sandbox prefix (`--sandbox bwrap`, sealed opencode/exam, or the codex nonclaude-home-deny prefix) has a read-only root, no writable bind overlapping the protected set (main checkout, git dirs, resolved hooks dir, `objects/info/alternates` targets, every `--show-origin` config file), and a live probe inside the same prefix confirming all of it, the delta is downgraded: the round is accepted (`committed` stays `committed`) with `boundary_warning: {code, worker_ro_proof, components, changed_total, changed:[≤50], truncated}` in the result JSON and manifest, and one stderr line naming up to 5 paths. What may downgrade: working-tree content (walk, dirty diff, index state, untracked) AND, since 01MAWK09CCK6Q6D5X9TJ4MPBHS, HEAD, the symbolic ref and every ref line — the same protected set that walls the worker off the checkout walls it off the git dirs, so a ref someone else advanced while the round ran is no reason to throw away a delivered commit (2026-12-29/30: 81 dispatches discarded as `main_checkout_mutated`, 65 of them already carrying a commit). `components` names which family actually moved (`walk`, `dirty`, `idx`, `untracked`, `head`, `sym`, `refs`), so a ref-only record is distinguishable from a content-only one. What still discards: an unproven sandbox, and a config or hooks delta even under a proven sandbox. So does a ref that moves only AFTER the worker exits — the warning also requires the closing fingerprint to equal the one taken at worker exit, so a post-exit ref change stays `main_checkout_mutated`. The pre-existing unrelated-ref fast-forward exemption is unchanged and still runs after the warning path. The proof's own note rides stderr as `worker ro-proof not established (<reason>)` when it fails. The rejection and warning messages name the moved relative paths, config key names or hook names (the detail files `<state>/boundary-before|after.*` the rail writes per round); they never print file contents or config values. Proof limits: filesystem writes only — bwrap here does NOT isolate the network, so a worker can still reach local services; the fingerprint was always an accident guard, not a full sandbox.
- **Blocked writes are counted (examsandbox).** The result JSON also carries top-level `sandbox_blocked_writes: <n>` (an integer, `0` = none seen) and `sandbox_blocked_samples: [<up to 3 absolute paths>]` (paths only, never file contents); the `dispatch_usage/1` row carries `sandbox_blocked_writes` (null when the dispatch was not sandboxed). Signal: tool_result blocks that say `Read-only file system` / `EROFS` in the worker's own session transcripts under the throwaway `CLAUDE_CONFIG_DIR` (`<scratch>/claude-config/projects/**/*.jsonl`), and the same phrases in the worker log; the larger of the two counts wins (they can describe the same failure, so they are not added). Blind spots: a count of failed tool results or log lines, not of syscalls; a runner that writes no transcript, or a write that never went through a logged tool, shows nothing; a model quoting the phrase in prose counts once too many. It is observation only: the count never changes the exit code or the status, so a worker that hit EROFS and still produced a clean commit stays `committed`. The qualification exam surfaces it as `quality.sandbox_blocked_writes` ([`skills/engine-onboarding/SKILL.md`](../skills/engine-onboarding/SKILL.md) implementer exam).
- **The gitfile is read-only, and the rail checks it (g1).** The worktree's `.git` pointer file is bound read-only inside the sandbox, and the rail records its content when it creates the worktree. Before it runs any git against the worktree (the commit-quiet poll, the wrapper commit, status, diff), `wt_gitfile_check` requires `$WT/.git` to be the same regular file (not a symlink, not a directory, same bytes); otherwise it runs no git and returns `boundary_rejected` with `worktree_gitfile_tampered` in `error`, worktree retained. The check also runs with `--sandbox off`. The rail's git calls on the worktree add `-c core.fsmonitor=false`. Without this a worker could repoint the gitfile at a directory whose config names a command (`core.fsmonitor`) and have the rail execute it outside the sandbox. **Same class, g2:** every rail git call on the worktree also runs with `core.hooksPath=/dev/null` (a relative hooksPath would resolve inside the writable tree; the wrapper commit already used `--no-verify` and depends on no hook) and an explicit `--ignore-submodules` flag on every status and diff (g2 first set `=all` and g4 corrected it): worktree `status` calls use `=dirty`, which never enters a submodule, so a nested repo's config cannot run, yet still lists a staged or committed gitlink change; every boundary diff (BASE..HEAD `--name-only` and `--shortstat`, the staged precheck's `diff --cached`, the range diffs of `check-disjointness.sh`, and `check-hands-commit.js`'s `diff-tree`) uses `=none`. The explicit flag is needed because a diff with no flag still honours `submodule.<name>.ignore` from `.gitmodules` (the worker-writable worktree copy) and from config: with `ignore = all` on a path, a gitlink change there vanished from the boundary check and the file count. Diffs compare recorded gitlinks only and run no git inside the submodule; `wt_gitfile_check` also refuses any `.git` entry below the worktree root (`boundary_rejected`, `worktree_nested_repo`), because a nested repo's own config, hooks and filters would run when the rail's `add -A` turns it into a gitlink and status recurses into it; `--reuse-worktree` takes its expected gitfile from the main repo's worktree registry (`<common>/worktrees/<name>/gitdir`) before any git runs, not from the retained tree.
- **Test.** [`hooks/tests/dispatch-hetero-sandbox.test.sh`](../hooks/tests/dispatch-hetero-sandbox.test.sh): green (in-worktree write commits); negative control (sandbox off, the same worker writes the main checkout and the fingerprint rejects it; sandbox on, the file does not exist and the denial is recorded); gitfile repoint attack (sandbox on: rewrite denied; sandbox off: the rail refuses to run git); nested worktree refused; nested git repo in the worktree (sandbox on and off: `worktree_nested_repo`, command never runs; positive control: plain `git add -A`/`status` does run it); relative `core.hooksPath` (rail runs git with `core.hooksPath=/dev/null`; positive control: plain `git commit` runs the planted hook); `--reuse-worktree` (gitfile repointed is refused, untouched one is reused); gitlink (mode 160000) added outside the output paths (control: plain diff lists it, `--ignore-submodules=all` hides it; committed and staged gitlinks are counted in `files_changed`); bwrap missing or unable to start fails closed.

## Non-Claude Claude-home deny sandbox (`scripts/lib/nonclaude-home-deny.sh`)

Every non-Claude worker spawned by `dispatch-hetero.sh`, `dispatch-review.sh`, and `dispatch-author.sh` runs inside an outer bubblewrap deny wrapper by default (`AUTOPILOT_NONCLAUDE_HOME_DENY=1`; fail-closed if `bwrap` is absent or cannot start a namespace; `=0` disables with a stderr warning and a `disabled` row in `<state_dir>/claude-home-deny.jsonl`).

- **Masked paths.** Under both `$HOME` and the passwd homedir (`os.userInfo().homedir`), plus `$CLAUDE_CONFIG_DIR` (unset inside the worker): `.claude` (and resolved symlink targets, recursively under `projects/` up to depth 6), `.claude-pools`, `.claude-profiles`, and `.claude.json` plus any sibling matching `/^\.claude\.json(\..*)?$/` (`--ro-bind /dev/null`). Post-run log scans record metadata-only hits (never contents) to `claude-home-deny.jsonl` and expose `claude_home_deny_hits` in dispatch result JSON.
- **Codex outer sandbox scope.** Because nested `--sandbox read-only` userns cannot run inside outer `bwrap`, the outer `bwrap` owns filesystem isolation (`--ro-bind / /`, `--tmpfs /dev/shm`, `--tmpfs /run/user`) while inner codex runs with `--sandbox danger-full-access` (or bypass in hetero). Only the worktree/sidecar dir, a throwaway per-run `CODEX_HOME` (copying only a regular in-home `auth.json`, mode 0600 — never a symlink, never real `~/.codex`), and a dispatcher-created per-run `TMPDIR` (never host `/tmp`) are bound writable.
- **User-bus overlays on every other worker bwrap.** The non-codex deny prefix, the author agy bwrap, the review agy bwrap, the author local bwrap, and `dispatch-hetero.sh --sandbox bwrap` (`SANDBOX_ARGV`, which replaces the deny prefix for that branch) each pass `--tmpfs /dev/shm` and `--tmpfs /run/user` after `--proc`. The tmpfs is writable. Blind cleanroom and blind codex review still run `nonclaude_home_deny_prepare` and refuse before the worker starts when that bwrap is missing.
- **Residual risk (network).** codex 在外層沙箱內仍有網路，屬殘餘風險，待 PM 裁定。
- **Test.** [`hooks/tests/nonclaude-home-deny.test.sh`](../hooks/tests/nonclaude-home-deny.test.sh).

## Dispatch usage ledger (`dispatch_usage/1`) — a start row and a finished row per dispatch

`scripts/lib/dispatch-usage.js` appends a start row when a model dispatch starts and one finished row per finished dispatch to `dispatch-usage-YYYYMM.jsonl` (UTC month of `started_at` for every row of a run, so a run that crosses a month end stays in one file; `ended_at` only when `started_at` is null) in the live dir (`resolveLiveDir`, `$AUTOPILOT_LIVE_DIR` in tests). The write is one O_APPEND `write` at mode 0600; the writer never throws and never changes a rail's result or exit code, a failure only prints `dispatch-usage: warn: ...`. `AUTOPILOT_DISPATCH_USAGE=off` skips the write. An unknown value is `null`, never `0` and never an estimate. A second row for the same `run_id` replaces the first for the reader (last row wins). **Start row** (`dispatch-usage.js start`): same `run_id`, `status` `running`, `ended_at` null, `usage` all null with `usage_source` `none`, plus `provider_session_id` (if known at start), `upstream` and `requester`; the finished row replaces it. Every rail that writes a finished row writes the start row first, once the run is past its early preconditions: `dispatch-hetero.sh` (just before the worker starts), `dispatch-review.sh` and `dispatch-author.sh` (just before the runner branch; a `precondition_failed` after that point still writes its finished row so no start row stays `running`), `dispatch-consult.sh` (before it calls the author transport, which has the ledger off). Sample start and finished rows per rail: [`scripts/lib/fixtures/dispatch-usage-samples.jsonl`](../scripts/lib/fixtures/dispatch-usage-samples.jsonl).

| Field | Meaning |
|-------|---------|
| `schema` | `dispatch_usage/1` |
| `run_id`, `parent_run_id`, `root_run_id` | the rail's run id and its lineage (`AUTOPILOT_PARENT_RUN_ID` / `AUTOPILOT_ROOT_RUN_ID`) |
| `started_at`, `ended_at` | epoch seconds, integers |
| `courier`, `os_user`, `host` | `fleet whoami` courier (`<ns>/<courier>`, null when unavailable), the OS user and host the rail ran on |
| `requester` | `{member, session_id, lane}` from `AUTOPILOT_REQUESTER_MEMBER`, `CLAUDE_CODE_SESSION_ID`, `AUTOPILOT_DISPATCH_LANE` |
| `upstream` | `{task_id, message_id}` from `AUTOPILOT_UPSTREAM_TASK_ID` / `AUTOPILOT_UPSTREAM_MESSAGE_ID` |
| `role`, `runner`, `model` | `AUTOPILOT_DISPATCH_ROLE` (default implementer / reviewer / author / consult per rail), the requested seat |
| `account` | see below; null when unknown |
| `served_by`, `fallbacks` | the seat that answered (defaults to the requested seat) and each retreat (the consult cloud-fallback) |
| `usage` | `{input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens, reasoning_tokens}`, each an integer or null |
| `usage_source` | `provider_response` when the rail's result carried usage, else `none` |
| `status`, `wall_secs`, `timed_out`, `error_category` | copied from the rail's result |
| `provider_session_id` | see below |
| `branch`, `base`, `commit` | hetero only |
| `sandbox_blocked_writes` | writes the `--sandbox bwrap` worker had refused (integer, null when not sandboxed); see Write sandbox |

**Account.** A named endpoint on a private address (`plaintext_private`) is `local:<courier name>`; another named endpoint is the endpoint name; `claude`, `claude-native`, `cc-shim` and `claude-code` without an endpoint get the claude alias of [`scripts/lib/account-alias.js`](../scripts/lib/account-alias.js) (same rule as codeforge `src/usage/alias.rs account_from`; first match wins): (1) `AUTOPILOT_ACCOUNT` when it matches `^[a-z0-9-]{1,24}$`, as is; (2) `acct-<sha8(organizationUuid + "\n" + emailAddress)>` read from `<CLAUDE_CONFIG_DIR>/.claude.json` (else `~/.claude.json`); (3) `acct-<sha8(realpath of the config dir)>`, the dir being `CLAUDE_CONFIG_DIR` else `~/.claude`, the raw string when the path does not exist. `codex` is `codex-<sha8(realpath(CODEX_HOME or ~/.codex))>`, null when that directory does not exist. sha8 is the first 8 hex chars of sha256; only the hash is ever written, never the email or the uuid. **What changed for existing rows:** rows written before this carried `claude:<AUTOPILOT_ACCOUNT>` / `codex:<AUTOPILOT_ACCOUNT>` or null; they stay as written (the ledger is append-only), new rows never use the `claude:` / `codex:` prefix and a claude-family row is no longer null.

**provider_session_id.** For claude-family runners it is `CHILD_SESSION_ID`, the id `child_session_mint` generates and the rail passes as `--session-id`; it is handed to the writer by flag, not read from the result JSON, because the hetero result field `provider_session_id` carries only the grok id. A row that claims usage for a claude-family runner without it is refused (`claude_family_missing_provider_session_id`).

**Wired.** `dispatch-hetero.sh` (all engine implementer runs, including cc-shim and the cloud-fallback retreat), `dispatch-review.sh` (all engine review runs), `dispatch-author.sh` (also plan review, role `plan-review`, and the readiness live probe), `dispatch-consult.sh` (one start and one finished row for the run; it turns the ledger off for the author transport it calls). **Not wired** (no row, no estimate): `dispatch-explore.sh`, `dispatch-foreman.sh`, `dispatch-discuss.js`, `dispatch-anthropic-review.js`, `dispatch-local-openai.js`, `dispatch-author-kimi.js`, `dispatch-experience-critic.sh`, and the qualification provider's direct HTTP calls (`qualification-review-provider.js`). The hetero cc-shim result JSON still writes 0 for a key missing from the envelope; the ledger row takes the raw usage by `--usage-json` instead, so that key is null in the row. The author result carries no usage, so its rows say `usage_source: none`. Tests: `scripts/lib/dispatch-usage.test.js` (writer, account mapping), `hooks/tests/dispatch-usage-ledger.test.sh` (one row per rail with a fake runner, switch-off controls).

## Wired engines (runners) — how to pick one

`--runner` (or `implementer_runner`/`reviewer_runner` in `.claude/review-loop-config.md`):

| Runner | Engine / models | Implementer | Reviewer | How to invoke / notes |
|--------|-----------------|:-:|:-:|------|
| `codex` | OpenAI `gpt-*`/`*codex*` | ✅ self-commits, can run build/test mid-turn | ✅ | default; `--effort` reasoning. Auto-selected for `*gpt*`/`*codex*` models. |
| `agy` | Google Gemini (Antigravity CLI) | ✅ runs short foreground shell, tests and its own local git commit (measured 4/4, 2026-12-09, PM 01M9BER2FK); `--agy-edit-only` (or `AUTOPILOT_AGY_EDIT_ONLY=1`) restores the no-shell / no-git directive for tasks that would start a long-running or background command. No git remote in either mode (the wrapper blocks remote protocols; the dispatcher pre-fetches refs) | ✅ | needs interactive auth; absolute-worktree anchor (agy `-p` ignores cwd). Gotcha: no cross-call `&`/`nohup` bg jobs (each `run_command` = isolated subshell, reaps its children). Keep long verification (a full suite, a build) outside the agy turn: the dispatcher or reviewer runs it after the dispatch. **No `--prompt-file`** — the rails send the prompt on stdin as stream-json, so there is no argv size ceiling (see § agy prompt transport); every other runner here reads a file or STDIN and has no such wall. |
| `grok` | xAI `grok-4.7` (implementer default, effort `low`), `grok-4.5` (upstream renamed from `grok-build`, verified 2026-07-14), `grok-composer-2.5-fast` | ✅ EDIT-ONLY + wrapper-commit | ✅ read-only (scratch cwd) | needs `grok login`. HONORS `--cwd` (no anchor). Implementer default: `grok-4.7` at effort `low` (`official:implementer:grok-4.7:grok:194`); explicit `--model`/`--effort` win. Composer 2.5 lives in the grok CLI on the Grok Build plan. Auto-selected for `*grok*`/`*composer*`. |
| `cc-shim` | Claude Code CLI → **any Anthropic-compatible endpoint** (`MiniMax-M3`, GLM, …) | ✅ EDIT-ONLY + wrapper-commit | ✅ read-only (scratch cwd, no skip-perms) | **EXPLICIT-only**. Set `ANTHROPIC_BASE_URL` + `ANTHROPIC_AUTH_TOKEN` in env (NOT `ANTHROPIC_API_KEY` — it's unset so it can't override the shim token). Prompt via STDIN. For an IMPLEMENTER the MODEL writes the code, not the driver family. **MiniMax-M3:** baseline reviewer calibration is 10/10 known-bad, 0 false-pass-on-critical, 3/3 clean, but its diff-only seat later produced false central claims in 5/6 observations. The exact `MiniMax-M3` + `cc-shim` + `minimax` tuple requires `reviewer_limitation: minimax-false-central-claim-5-of-6`; independently verify its findings. **GLM-5.2**: endpoint verified but 529-overloaded as of 2026-06-30 — full loop unverified. **Local models** (SGLang/vLLM/llama.cpp `/v1/messages`): same rail; define a named endpoint (`autopilot endpoints set`) — `https://` or loopback `http://` by default, or `--transport plaintext-private` for a private-range IP literal (disclosed, notice on every dispatch); qualify with `engine-qualify.sh implementer --endpoint <name>` so exam and routing share one definition (engine-onboarding § "Serving a local model for a team"). |
| `pi` | `pi` coding agent RPC mode (`v0.80.6`), MiniMax provider | ✅ EDIT-ONLY + wrapper-commit + duplex supervision | ❌ NOT wired (implementer-only — `dispatch-review.sh` rejects `--runner pi`; do NOT count pi toward reviewer family coverage (task-tree qc-panel is dormant, ADR-0002)) | **EXPLICIT-only** (declarative via `implementer_runner: pi` in `review-loop-config.md`, or hand-typed `--runner pi`; never auto-routed). `--provider` defaults `minimax` (env `PI_RPC_PROVIDER` override), `--pi-bin` test seam, `PI_MODELS_JSON` precondition path override for auth lookup, native `pi-rpc` stream + report-only stall probe. |
| `qoderclicn` | Qoder CLI CN (`qoderclicn` 1.1.89), Qwen seat | ✅ EDIT-ONLY + wrapper-commit | ✅ read-only (scratch cwd, `--tools ""`, plain text) | **EXPLICIT-only — `auto` does not select it.** `*qwen*`/`*qwq*` stay fail-closed (`--runner cc-shim --endpoint <name>`, or pass `--runner qoderclicn` yourself). Not a roster seat, not an official default, not a blind packet seat. Default binary `qoderclicn`; `--qoder-bin` is the test seam; `--qoder-config-dir <dir>` forwards `--config-dir` only when given. Prompt on stdin. Implementer: `-p --model -w --reasoning-effort --dangerously-skip-permissions --no-session-persistence` (no `--tools ""`). Reviewer: same binary, scratch `-w`, `--tools ""`, optional `--max-output-tokens`, no `-o json`; a model-substitution stderr line is `no_verdict`. Install: `npm install -g @qodercn-ai/qoderclicn`; login via `/login` or `QODERCN_PERSONAL_ACCESS_TOKEN` ([get started](https://help.aliyun.com/en/lingma/qoder-cli-cn-get-started-quickly)). The operator-based gate applies; Qoder cloud work is restricted to fresh, scan-clean standalone sandboxes. |
| `cursor` | Shared broker, `composer-2.5` by default | ✅ EDIT-ONLY + returned diff + wrapper-commit | Legacy explicit CLI only; no automatic reviewer routing | Implementer: [Cursor broker](#cursor-broker-implementer). Review/author wrappers retain their explicit local CLI and legacy family mapper; their cooperative `--mode ask` is not enforced tool containment, so Cursor remains excluded from blind review and exam transport. |
| `opencode` | OpenCode CLI (`opencode run`) → any provider/model id in `opencode models` (e.g. `opencode-go/muse-spark-1.3-contributor` on the OpenCode Go plan, `opencode/*-free`) | ✅ EDIT-ONLY + wrapper-commit | ✅ deny-all (empty scratch `--dir`, `--agent locked` + `OPENCODE_CONFIG_CONTENT`) | **EXPLICIT-only** (never auto — ids are `provider/model`, no vendor family to match). Spike-verified 2026-09-03 on opencode 1.18.25: `--dir <wt>` anchors edits (grok-shaped, no agy anchor); prompt via STDIN when no positional message; `--pure` drops the operator's external plugins (hermetic exam surface); `--format json` streams events (`step_finish.tokens` carries usage — parsing is BACKLOG, `log_format: plain`, usage `null`). No effort flag on this route — the seat's effort is a label. `--opencode-bin` test seam. Plan: `project/plans/2026-09-03-opencode-implementer-rail.md`. **Reviewer rail** (`dispatch-review.sh --runner opencode`, probe-verified 2026-09-07 on 1.18.27): same `--dir`/`--pure`/STDIN/`--format json` shape, plus `--agent locked` under a deny-all config and `--variant` for effort (`max` clamps to `xhigh`). Final assistant text is the last `{"type":"text",...}` NDJSON event's `.part.text`; ANY `tool_use` event in the stream is a containment breach (provider: case voided as a transport failure; `dispatch-review.sh`: `no_verdict`). **Containment is a real deny-all** (live adversarial probe 2026-10-16, opencode 1.19.2, docs https://opencode.ai/docs/permissions/ ): inline `OPENCODE_CONFIG_CONTENT` = global `permission {"*":"deny"}` PLUS a custom primary agent `locked` that is also deny-all, in an EMPTY `--dir` that is not under any git worktree; `OPENCODE_CONFIG`/`OPENCODE_CONFIG_DIR` unset; run under a clean temp HOME/XDG tree holding only `auth.json` so `~/.config/opencode` agents/MCP/plugins are never loaded. Owner `scripts/lib/opencode-containment.js` (`assert` CLI + `auditEvents`). Weaker shapes failed: `OPENCODE_CONFIG` (file) does not override a project `opencode.json`, a global deny alone is overridden by a project agent md, `--agent plan` denies only `edit`. Re-verify on any opencode upgrade: `AUTOPILOT_LIVE_OPENCODE=1 bash hooks/tests/opencode-deny-all-live.test.sh`. **Quota exhaustion** (reviewer rail): a quota / rate-limit error shown by a structured `type:"error"` NDJSON event or an `Error:`-shaped stderr line (free text that merely mentions quota/429 does not count) ends the run at once as `no_verdict` with reason `engine_quota_exhausted`, instead of retry-looping to the timeout. Teardown is per process group: with a session launcher (`setsid`) the seat is its own group; without one (macOS) the rail uses bash job control `set -m` so the seat still gets its own group; `kill -KILL -- -PGID` reaps the whole group. INT and TERM while the seat runs reap the group immediately and exit 130. The implementer rail is write-capable by design and NOT locked. Deliberately excluded from the blind-review allowlist, same tier as `kimi`/`cursor`/`grok`; `qualification-review-provider.js` accepts `opencode` as an exam transport ONLY in the locked shape (re-checked before spawn; deviation refuses). |

LAN `<gateway>` via OpenCode: copy `config/opencode-llmgw-provider.json` (base URL from `AUTOPILOT_ENDPOINT_LLMGW_URL`, lane header `x-lane: gpu-eval`) and dispatch with `--runner opencode --model llmgw/glimmer-1.5` once the URL env is set.

For AUTHORING flows, prefer `anthropic-compatible` when the request is a large single-shot payload where `cc-shim` (Claude Code CLI transport) can stall or fail with 529-style endpoint pathologies. This path runs the same direct `dispatch-anthropic-review.js --raw` transport with `MINIMAX_API_KEY`/`ANTHROPIC_COMPATIBLE_AUTH_TOKEN`, and it resolves credentials by endpoint name the same way as cc-shim when `--endpoint <name>` is supplied.

Full per-runner usage recipes (incl. the cc-shim env setup and which models are clean) live in
[`../project-config-template/review-loop-config.md`](../project-config-template/review-loop-config.md) § Gotchas.
The resolver's `family_of()` recognises openai/anthropic/google/xai/minimax/zhipu for the
decorrelation overlap check.

## Jury when Astra is unavailable - `scripts/review-jury.js`

When codex has no quota, grok, kimi, glm and minimax review together in the Astra seat's place (plan, code and criteria review alike). The jury runs where each credential lives and is merged afterwards:

```
node scripts/review-jury.js run --pack <artifact.txt> --implementer-family <family> --seats grok --out <dir-team>      # team account
node scripts/review-jury.js run --pack <artifact.txt> --implementer-family <family> --seats kimi,glm,minimax --out <dir-other>   # other account
node scripts/review-jury.js merge --out <merged-dir> <dir-team> <dir-other>
```

`--pack` may be a single file, a review-pack directory or a `.tar`/`.tar.xz` (its `FILES.sha256` is mandatory and must list exactly the pack's files, a symlink or special file anywhere refuses the pack, a tar with an absolute or `..` member is refused before extraction, and a mismatch refuses the pack; `--diff` defaults to the one top-level `*.diff` or `*.patch`, `QUESTIONS.md` becomes the spec, other small text files become the context, 300 KB cap). `--seats` is optional (default all four; a seat this account cannot reach is `unavailable`, not a failure). The seat of the implementer's own family is dropped (family is fixed per seat; `--implementer-family` must be a known family id; `merge` refuses run dirs with different implementer families). When the pack's QUESTIONS.md has `Q<n>` lines each seat answers every question (`ANSWER Q<n> | conclusion=.. | basis=<file:line> | counterexample=..` inside FINDINGS); `merged.json` lists the answers per question and `missing_answers`, which never changes `round_valid`. Files left out of the context are listed as `skipped_files` and named on the first line of the context. Seats are blind to each other. `merged.json` holds the union of findings with every source seat, `qualified_seats` / `advisory_seats` (a seat with no qualified reviewer row is advisory and cannot block or release alone), and `round_valid` (>= 2 valid seats, else exit 1). `blocking_candidate` is a mark only: depth-0 verifies each one. Never run another account's seat with this account's credentials or HOME.

## The consult seat — `scripts/dispatch-consult.sh`

A mid-run heterogeneous second opinion used to be hand-typed `dispatch-review.sh` argv:
the operator picked a runner, a model and an effort at the keyboard, so the choice was
invisible to the roster and unreproducible between runs. It is now a **seat** in
`review-loop-config.md`, resolved AND dispatched by one script (plan
`project/plans/_archive/2026/08/2026-08-28-consult-discuss-qualification.md` D8):

```bash
scripts/dispatch-consult.sh --question-file <what to decide> --artifact <diff/file/test-output> [--artifact <more>...]
```

`dispatch-consult.sh` owns switch resolution itself — it reads `consult_dispatch` from the
resolved roster and refuses (exit 2, naming the field) before any transport spawns when the
seat is off. It is **not** `dispatch-review.sh`: that rail only succeeds after parsing a
`SHIP-AS-IS`/`FIX-THEN-SHIP` verdict, which a consult answer must never carry. Consult rides
`dispatch-author.sh`'s raw-prompt rail instead, carrying the frozen consult response schema
(`evals/consult-eval-rubric.md`) with no review-verdict protocol anywhere in the prompt, the
parser, or the output. A response carrying a loop-convergence verdict token is rejected.

**Blind-evidence preflight is structural, not a caller responsibility.** Before any
dispatch, the script runs `scripts/check-blind-evidence.sh` over the question file and every
`--artifact`, and refuses (exit 4) a payload carrying an implementer's self-report, summary,
or self-verdict — only artifacts and the original question ever reach a consult engine
(`references/blind-dispatch.md` § Verifier isolation).

Two properties carry over from the other seats, and both matter here:

- **Qualification still gates it.** Naming a runner with no recorded role qualification
  (today `cursor`) makes the resolver EXIT 3 unless `$AUTOPILOT_QUALIFICATION_OVERRIDE`
  carries an unexpired entry for that engine/runner AND `"role": "consult"`, OR the seat
  holds a recorded, non-demoted `consult` role-qualification row (D7's switch-on
  qualification gate, when `consult_dispatch: on`). `dispatch-consult.sh` surfaces the
  resolver's own refusal message rather than inventing its own.
- **A consult is still ADVICE.** Same trust boundary as the codex-plugin consult channel below:
  it never substitutes qc@depth-0, artifact verification, or the decorrelated review
  rails. Routing it through a seat makes the choice reproducible; it does not promote the
  answer.

The sibling `discuss_*` seat (heterogeneous participation in `think-tank`) now also has an
executable consumer, `scripts/dispatch-discuss.js` (plan D9), called from
`skills/think-tank/SKILL.md`. It resolves and dispatches the same way — own switch
resolution, `dispatch-author.sh`'s raw-prompt rail, a closed production schema, advisory only.

### Hook points — the four canonical unknown-escalation ladder call sites

The consult seat is rung U1 of the unknown-escalation ladder (plan
`project/plans/_archive/2026/09/2026-09-07-unknown-escalation-ladder.md`). It is never called unconditionally: every
site runs `scripts/probe-unknown.js classify` first and acts only on `recommend`; every U1–U4
climb appends one `ladder` row (`dispatch-consult.sh --ladder-receipt` for U1,
`probe-unknown.js receipt` for U2/U3/U4; U5 is the owner and is reached only by the caller's own stop). This list is canonical; the SKILLs spell the same argv.

| Site | classify argv | Rungs it can spawn |
|---|---|---|
| `debug` step 4 (after every refuted `hypothesis` row) | `node scripts/probe-unknown.js classify --ledger <ledger> --work-unit <task> --terms <error nouns>` | U1 `dispatch-consult.sh … --ladder-receipt <ledger> --ladder-terms <terms> --ladder-unknown-type why --ladder-signals S1 --ladder-work-unit <task>`; U2 survey `issue-search` + `receipt --rung U2`; U3 panel (`dispatch-discuss`, else `autopilot:debugger` PUA) + `receipt --rung U3`; U4 spike + `receipt --rung U4 --question --criterion --result` |
| `dev-flow` `intent` node (and `diagnose` for L/XL bugs) probe, the `research` node, and the `plan` node (L, XL consult-before-design) | `node scripts/probe-unknown.js classify --ledger <ledger> --work-unit <task-id or phase> --terms <task / design nouns>` (at `intent` / `diagnose` no phase exists yet: the task id is the work unit; at `plan` and after, the phase id) | U1 `dispatch-consult.sh … --ladder-receipt <ledger> --ladder-terms <terms> --ladder-unknown-type how --ladder-signals <ids> --ladder-work-unit <phase>`; U2 survey + `receipt --rung U2 --work-unit <phase>` |
| `think-tank` Step 5 (consensus LOW) | `node scripts/probe-unknown.js classify --ledger <ledger> --work-unit <decision> --consensus LOW --terms <decision nouns>` | U1 consult (`--ladder-unknown-type whether --ladder-signals S5 --ladder-work-unit <decision>`); U3 panel (`dispatch-discuss`, else `think-tank-dialectic`) + `receipt --rung U3 --signals S5 --work-unit <decision>`; U4 spike + `receipt --rung U4` |
| `ceo-agent` foreman round end (`skills/ceo-agent/references/depth0-control-loop.md`) | `node scripts/probe-unknown.js classify --ledger <round ledger> --work-unit <run> --convergence <convergence.json> --stall <stall.json> --terms <round nouns>` | U1 consult (`--ladder-signals <ids> --ladder-work-unit <run>`); U2 background survey + `receipt --rung U2 --work-unit <run>`; U3 panel (`dispatch-discuss`, else think-tank `whether` / debugger PUA `why`) + `receipt --rung U3 --work-unit <run>`; U4 spike + `receipt --rung U4`; the probe never emits U5 — the stall fuse / DOA stop reaches the owner and attaches `ladder_receipts:` to its `[ESCALATION]` |

- quality-pipeline: never consults a seat that is already sitting in the resolved qc_panel — the resolver's exclusion enforces this mechanically, no extra code needed here.

## Codex-plugin consult (optional)

The seat rail (`scripts/dispatch-consult.sh`, resolved by `consult_dispatch: auto` from topology) is the default way to ask a model a single question; the codex plugin, when installed, is an optional faster transport for the same purpose, not a separate posture.

When the official OpenAI codex plugin (`openai/codex-plugin-cc`) is installed AND the
host is Claude Code, a THIRD posture exists alongside write-rails and review-rails:
a quick, repo-grounded second opinion that lands as advice in
context, not as a verified artifact.

- Channels: the `codex:codex-rescue` subagent via the Agent tool, or
  `codex-companion.mjs task --model <m> --effort <e>` directly. Both ride a shared
  app-server broker (structured protocol — no stdout scraping, no late-flush class;
  threads are resumable across calls).
- Measured profile (first-round spike, 2026-07-05, small-n): a repo-grounded
  technical assessment returned in ~9s vs ~50s–5min for an equivalent question
  through `dispatch-author.sh`/`dispatch-explore.sh`. Use it when the deliverable is
  an OPINION (design sanity check, "am I missing a failure mode", second diagnosis
  pass) and latency matters.
- **Trust boundary (non-negotiable)**: consult output is ADVICE — it never
  substitutes qc@depth-0, artifact verification, or the decorrelated review rails.
  Labor (implementation, harness authoring) stays on the write/authoring rails with
  worktree isolation and artifact verification.
- **The plugin's own review channel is NOT integrated** (`/codex:review` is
  model-locked to GPT-5.3-Codex-Spark with no --model flag, and has not passed the
  `evals/known-bad` calibration bar) — see the BACKLOG entry for the gate. Keep the
  plugin's stop-time review gate DISABLED (it overlaps autopilot's pre-push qc-gate).
- Degradation: plugin absent / non-CC host → fall back to `dispatch-explore.sh`
  (repo-grounded answer with read-probe) or `dispatch-author.sh` (raw authoring
  prompt). The consult posture is optional leverage, never a dependency.

## Reading the repo — [`scripts/dispatch-explore.sh`](../scripts/dispatch-explore.sh)

`dispatch-hetero.sh` (write) and `dispatch-review.sh` (review a diff fed as **text**) both **avoid** letting the engine read the worktree. The opposite posture — you *want* a hetero engine to **read the real repo** and answer grounded (capability discovery, broad-context review, "what does this codebase actually do") — is [`scripts/dispatch-explore.sh`](../scripts/dispatch-explore.sh). The repo is trusted here; reading it is the point.

**Why a script — the silent-guess trap.** Each read path has one non-obvious rail that, if skipped, makes the engine **read nothing and guess instead**, then report confident wrong "facts" (a map-only agy once "fact-checked" the real 24 skills down to an invented 23, and declared an existing skill missing). Both rails are baked in:

| Engine | Failure if naive | Baked-in recipe |
|--------|------------------|-----------------|
| **codex** | `--sandbox read-only` needs **bubblewrap** to exec the file-read commands; when `bwrap` is absent the sandbox fails *before* file access and codex falls back to guessing | detect `bwrap`: present → `--sandbox read-only`; absent → `--dangerously-bypass-approvals-and-sandbox` + a loud stderr note (bypass is OK here — repo trusted, read-only intent — but NEVER in `dispatch-review.sh`'s untrusted-diff path). Always `-C <repo>`. |
| **agy** | `agy -p` **ignores the process cwd** (invents a `~/.gemini` scratch project), so a relative-path prompt reads nothing | the prompt PREPENDS `Your ABSOLUTE working directory is <repo>` + an explicit absolute-path read-list; output captured via `script -qec` pseudo-TTY (the #76/#408 stdout-drop rail). Correct arg order: prompt right after `-p`, `--model` LAST (a `--model` wedged before the prompt makes agy answer "I am running on \<model\>" instead of the task). |

**Fail-loud read probe (the autopilot guard — never trust self-report).** Before any answer is trusted, a fresh unguessable token is written to a sentinel file in the repo and the engine is told to echo it on a `READ-PROBE:` line. No match ⇒ the engine could not read ⇒ `status:read_failed`, exit 3, and the guessed body is **withheld**, never returned as valid. This makes "the engine silently guessed" a hard error instead of a plausible-looking lie — the same fail-closed stance as Invariant 2. (`--no-probe` exists for smoke tests only.)

**Read-INTENT, not write-PROOF.** Only the codex `--sandbox read-only` path (bwrap present) actually *prevents* writes; agy has no read-only mode and the codex bypass path is unsandboxed. So rather than over-claim read-only, the script snapshots `git status --porcelain` before/after and, if the engine touched any tracked or untracked(non-ignored) file, returns `status:explored_dirty` (exit 4) + a loud stderr warning — detect-by-artifact (Invariant 2) applied to "did it stay read-only." (One blind spot: writes confined to already-gitignored paths, which porcelain can't see without an unbounded `--ignored` walk — run on a clean tree.) `sudo apt install bubblewrap` upgrades the codex path to genuinely write-proof.

```bash
scripts/dispatch-explore.sh --runner codex|agy --model <name> --prompt-file <file> \
    [--repo <dir>] [--effort xhigh] [--timeout 9m]
# JSON: {runner, model, status: explored|explored_dirty|read_failed|precondition_failed, read_probe, sandbox, repo_modified, raw_log, error}
# exit 0 = explored (clean) · 4 = explored_dirty (answer present but repo was written — read-intent violated) · 3 = read_failed (body withheld) · 2 = precondition
```

> Optional: `sudo apt install bubblewrap` lets codex read under its proper `--sandbox read-only` instead of the bypass — the script auto-detects and switches; nothing else changes.

## A non-Claude foreman — [`scripts/dispatch-foreman.sh`](../scripts/dispatch-foreman.sh)

Shape B of [`project/plans/_archive/2026/09/2026-09-13-non-claude-foreman-rail-design.md`](../project/plans/_archive/2026/09/2026-09-13-non-claude-foreman-rail-design.md)
(owner ruling: quota is the motive). kimi holds the orchestration loop in a dispatcher-created
worktree and drives hands through the rails above; **the rail, not the prompt, enforces what
`hooks/foreman-guard.js` enforces for a Claude foreman**, and the verdict stays at depth 0.

```bash
scripts/dispatch-foreman.sh --brief-file <file> --plan-file <file> [--model kimi-code/k3] [--base <ref>] \
    [--run-id <id>] [--ledger <path>] [--tool-cap N] [--timeout 3600] [--env-passthrough NAME]...
# resume after an escalation (same worktree — kimi refuses to resume from another cwd):
scripts/dispatch-foreman.sh --resume --run-dir <run_dir> --answer-file <file>
# JSON: status completed|escalated|tool_cap_reached|deadline_expired|foreman_failed|main_checkout_mutated|
#       main_checkout_unverified|foreman_integrated|unsafe_commit_content|content_check_unverified|precondition_failed
#       + foreman_branch foreman_head base_sha hands_branches[] report_path handoff_written stream_log tool_calls …
# exit 0 = completed|escalated · 1 = every other status · 2 = precondition_failed
```

| Rail-owned enforcement | Mechanism |
|---|---|
| Audit log outside the worktree | `<run_dir>/foreman.stream.jsonl` is kimi's stream-json as emitted; brief/plan/protocol/REPORT/HANDOFF/ESCALATION live in the run dir too. kimi's `~/.kimi-code/` store is resume state, not audit |
| Tool cap (ironlaw #6) | Same knob as `foreman-guard` (`foreman_guard.bash_cap` / `AUTOPILOT_FOREMAN_GUARD_BASH_CAP`, default 40). Each stream line is parsed as JSON (a hand's leaked stdout is a non-JSON line and is skipped); assistant `tool_calls` named `Bash` are counted; call N > cap kills the process group and runs ONE `kimi -c` handoff turn (own cap 5). The rail never writes HANDOFF.md itself — `handoff_written=false` is the honest answer |
| Verdict at depth 0 | `scripts/lib/main-checkout-boundary.sh` (the ONE implementation shared with `dispatch-hetero.sh`) fingerprints the main checkout before/after; only `refs/heads/foreman/<run>` and `refs/heads/hands/<run>/*` may move. A merge commit or a non-descendant head on the foreman branch is `foreman_integrated`; foreman commits pass `check-hands-commit.js`. Hands branches are listed from git, never from the report |
| Env | Allowlist (`PATH HOME TERM LANG LC_* TMPDIR XDG_* KIMI_* AUTOPILOT_*` + `--env-passthrough`) plus `HANDS_GIT_ENV` (push/fetch blocked for every child). `egress_policy: "unbounded"` — network egress is not bounded (kimi has MCP http/sse) and the result says so |
| Containment | `setsid` session; the kill targets its process group. Hands dispatched with ledger coords are their own sessions by the detach contract and survive by design |
| Waiting | The protocol tells the foreman to wait with [`scripts/wait-dispatch-results.js`](../scripts/wait-dispatch-results.js) (`--ledger <path> --expect <run_id>.<stage>`), the wait side of the exit-file contract every detached rail already lands — never a shell poll loop |

`/l5` does not route its foreman through this rail automatically; the clone-per-unit recipe for running several foremen at once is in [`skills/l5/references/hetero-impl-loop.md`](../skills/l5/references/hetero-impl-loop.md) (Parallel units).

## Role-prompt reuse (engine-neutral bodies)

[`.opencode/agent-bodies/*.body.md`](../.opencode/agent-bodies/) are frontmatter-free role prompts generated for OpenCode — but plain markdown is engine-neutral. Feeding `reviewer.body.md` + a diff to `agy -p` yields a methodology-carrying heterogeneous reviewer with zero new files. (The directory is named for its primary consumer; this secondary use is intentional.)

## Unverified — spike before asserting

- ~~agy with the autopilot plugin installed: do skills load in `-p` mode?~~ **Resolved 2026-06-11: NO** — verified negative (probe + tool-inventory; see [`multi-agent-portability.md`](multi-agent-portability.md) § agy spike). Invariant 4 ("the contract is the prompt") is therefore a necessity, not a preference. Interactive-mode loading untested.

### Skill transport is now a MEASURED capability, not an assumption (v2.31.2)

Because native skill loading in `-p`/`exec` is a verified negative for the current runners, autopilot no
longer *assumes* anything about skills-inside-the-executor. `dispatch-hetero.sh --skill-mode
off|prompt|native|auto` + `--skill <name>` makes transport explicit: **`prompt`** prepends a bounded
skill pack (selected `SKILL.md` bodies, ≤ a byte budget, path-traversal-guarded) to the implementer
prompt; **`native`** is a **precondition** that consults the capability store and REFUSES unless a bench
has recorded `skill_transport.native = supported` (so it can never silently claim an unavailable
mechanism); **`auto`** uses native only when bench-supported+fresh, else prompt, else off; **`off`**
(default) is byte-identical to prior behavior. `scripts/bench-engine-capability.sh` is the only thing
that may record native/prompt-pack support, and only from an actual passing bench. Reviewers
(`dispatch-review.sh`) NEVER receive a skill pack (verifier isolation). See the `scripts/CLAUDE.md` name list (descriptions: `docs/scripts-inventory.md`) for the
three capability-state scripts.
- agy `-p` exposes `define_subagent` / `invoke_subagent` / `manage_subagents` — a native subagent surface inside the headless executor. Semantics unprobed; could matter if a dispatched phase wants its own fan-out.
- Other engines' headless equivalence (`gemini` CLI, `codex` CLI): same spike shape as the agy one — prove full agentic loop + flags before writing them here. `opencode run` was spiked 2026-09-03 (1.18.25) and is now the `--runner opencode` implementer rail above.

## Shell-level guard for raw agy calls

The guarded installer only protects its own path. For raw `agy plugin install/uninstall` typed in a shell, source [`scripts/agy-shell-guard.zsh`](../scripts/agy-shell-guard.zsh) in your `~/.zshrc` — it blocks plugin operations while any symlink sits in `~/.gemini/config/plugins/` (the agy ≤ 1.0.7 data-loss kill condition; see [`multi-agent-portability.md`](multi-agent-portability.md) § agy spike). Note: `agy -p` dispatch (this doc's subject) was never the dangerous path — the wrapper passes it straight through.

## QC panel judges ride the same recipe

`scripts/qc-panel.js` (task-tree engine) is dormant. Do not dispatch it. See [docs/dev/adr/0002-task-tree-and-qc-panel-dormant.md](../docs/dev/adr/0002-task-tree-and-qc-panel-dormant.md). The `qc_panel` review seat below is a different mechanism.

A terminal `qc_panel` seat is admitted only by (a) the incumbent qualified reviewer tuple, (b) an exact `fallback_ladder` row, or (c) `override_admitted_seats` containing `qc_panel[N]`. Record a standing pin with `node scripts/engine-capability-state.js pin-seat --role qc_panel --engine <model> --runner <runner> --effort <effort> --endpoint <name|@none> --reason <text> --operator <who>`. Campaign intake refuses an unadmitted seat (`final_panel_seat_unqualified`) before any spend.

For reviewer isolation, the engine supports a `--spec-file <file>` flag to pass the original task specification as a trusted baseline. This solves structural reviewer non-convergence by scoping the review against dispatcher-authored bounds, while keeping the diff itself as the only untrusted input.

## No skill yet — deliberately

Two real uses so far. Per the distill philosophy (extract skills from recurring practice, not speculatively), the skill wrapper waits for recurrence — trigger tracked in [`project/backlog/BACKLOG.md`](../project/backlog/BACKLOG.md).

**Review evidence:** `--head-sha` pins a detached worktree; an unreadable commit or failed pin returns `no_verdict` before starting a reviewer. Packet-only seats receive changed-file content from that commit, or from new blob IDs in an indexed diff when no head SHA is supplied. Unreadable content or a total above `AUTOPILOT_REVIEW_FULLTEXT_CAP` (default 600000 bytes) returns `no_verdict`; binary files are identified without their contents and deleted files are omitted. Diffs without index lines retain their previous behavior when no SHA is supplied.
